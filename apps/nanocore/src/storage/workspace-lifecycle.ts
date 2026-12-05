import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  assertCanonicalDirectory,
  removeAuthoredFileSync,
  removePrivateTree,
  syncCanonicalDirectory,
} from '@openkit/storage';
import type { Actor } from '../auth/identity.js';
import { authorizeWorkspace } from '../auth/operation-authorizer.js';
import type { FsStore } from '../lib/store.js';
import { OperationError } from '../operation-error.js';
import {
  getControlStoreWorkerClient,
  type WorkspaceFrozenAdmission,
} from './control-store-worker-client.js';
import type { CoreDb } from './db.js';
import { openWorkspaceReadDb, readWorkspaceLifecycle } from './db.js';
import {
  workspaceDbPath,
  workspaceGenerationPath,
  workspaceRestoreStagePath,
} from './fs-layout.js';
import { readBlockers } from './workspace-backup.js';
import { nativeProductScope } from './workspace-file-records.js';

/** Workspace lifecycle changes use only the contract edges below. */
const edges = {
  W1: { from: 'restoring', to: 'active' },
  W2: { from: 'restoring', to: 'archived' },
  W3: { from: 'restoring', to: 'deleted' },
  W4: { from: 'active', to: 'archiving' },
  W5: { from: 'archiving', to: 'archived' },
  W6: { from: 'archived', to: 'active' },
  W7: { from: 'archived', to: 'restoring' },
  W8: { from: 'archived', to: 'deleted' },
  W9: { from: 'archiving', to: 'active' },
} as const;

type Edge = keyof typeof edges;
type Fact = NonNullable<ReturnType<typeof readWorkspaceLifecycle>>;

/** Distinguishes an absent file from a failed filesystem observation. */
async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

interface LifecycleOwner {
  coreDb: CoreDb;
  workspaceId: string;
  store: FsStore;
}

/** Reports the refusal at the Workspace admission boundary. */
export function workspaceLifecycleConflict(message: string): OperationError {
  return new OperationError('workspace_lifecycle_conflict', message, 409);
}

/** Reads the durable state without opening any Workspace writer. */
function current({ coreDb, workspaceId }: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>): Fact {
  const fact = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  if (!fact) throw workspaceLifecycleConflict('Workspace lifecycle is unavailable.');
  return fact;
}

/** Checks current Workspace lifecycle authority at the commit boundary. */
function requireAuthority(owner: LifecycleOwner, actor: Actor): void {
  if (
    !authorizeWorkspace(owner.coreDb, actor, owner.workspaceId, {
      policyOperation: 'workspace.lifecycle',
      mutating: true,
    })
  )
    throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
}

/** Commits one exact state edge through the existing FULL Core writer. */
export async function commitWorkspaceLifecycle(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  edgeId: Edge,
  fact: Fact,
  options: { actor?: Actor; generation?: number; deleteAfter?: boolean } = {}
): Promise<Fact> {
  const { coreDb, workspaceId } = owner;
  const client = getControlStoreWorkerClient();
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
  const database = `core:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  if (!client.ownsWorkspaceFreeze(coreDb.dataRoot, workspaceId, freeze))
    throw workspaceLifecycleConflict('Workspace lifecycle admission changed.');
  if (options.actor) requireAuthority(owner, options.actor);
  const { from, to } = edges[edgeId];
  if (fact.state !== from) throw workspaceLifecycleConflict('Workspace lifecycle changed.');
  if (
    (edgeId === 'W2' && fact.generation === null) ||
    (edgeId === 'W3' && fact.generation !== null)
  )
    throw workspaceLifecycleConflict('Workspace restore predecessor changed.');
  if (edgeId === 'W1' && options.generation !== (fact.generation ?? 0) + 1)
    throw workspaceLifecycleConflict('Workspace restore generation changed.');
  if (edgeId === 'W6' && fact.deleteAfter)
    throw workspaceLifecycleConflict('Workspace has a pending archive and delete.');
  const deleteAfter =
    options.deleteAfter === undefined ? fact.deleteAfter : Number(options.deleteAfter);
  await client.write(database, [
    {
      mode: 'run',
      sql: `UPDATE workspace_registry
          SET lifecycle_state = ?, active_db_generation = ?, delete_after = ?, revision = revision + 1, updated_at = ?
          WHERE workspace_id = ? AND lifecycle_state = ? AND revision = ?
            AND active_db_generation IS ? AND status = 'active'`,
      parameters: [
        to,
        options.generation ?? fact.generation,
        deleteAfter,
        new Date().toISOString(),
        workspaceId,
        from,
        fact.revision,
        fact.generation,
      ],
      expectChanges: 1,
    },
  ]);
  return current(owner);
}

/** Verifies an existing generation through a read-only Workspace connection. */
export function preflightWorkspaceGeneration(owner: LifecycleOwner): void {
  const db = openWorkspaceReadDb(owner.coreDb.dataRoot, owner.workspaceId);
  try {
    if (
      db.sqlite.pragma('quick_check', { simple: true }) !== 'ok' ||
      !db.sqlite.prepare('SELECT 1 FROM control_workspaces WHERE id = ?').get(owner.workspaceId)
    )
      throw workspaceLifecycleConflict('Workspace generation is unreadable.');
  } finally {
    db.sqlite.close();
  }
}

/** Applies W5 only on a proved quiescent Workspace and chains W8 for its original delete intent. */
async function finishArchive(owner: LifecycleOwner, freeze: WorkspaceFrozenAdmission, fact: Fact) {
  const { coreDb, workspaceId } = owner;
  try {
    if (readBlockers({ ...owner, operation: 'restore' }).length) return fact;
    const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
    try {
      const open = db.sqlite
        .prepare(`
        SELECT 1 FROM pending_requests WHERE state = 'pending'
        UNION ALL
        SELECT 1 FROM control_agent_sessions WHERE status NOT IN ('closed', 'interrupted', 'failed')
        UNION ALL
        SELECT 1 FROM goals WHERE COALESCE(json_extract(payload_json, '$.disposition.kind'), '')
          NOT IN ('accepted', 'cancelled')
        UNION ALL
        SELECT 1 FROM control_product_entries WHERE kind = 'item' AND is_current = 1
          AND COALESCE(json_extract(read_metadata_json, '$.status'), '')
            NOT IN ('completed', 'failed', 'declined')
        LIMIT 1
      `)
        .get();
      if (open) return fact;
    } finally {
      db.sqlite.close();
    }
    await getControlStoreWorkerClient().checkpointWorkspaceForArchive(
      coreDb.dataRoot,
      workspaceId,
      freeze
    );
  } catch {
    // The durable W4 commit survives a failed checkpoint and keeps ordinary admission closed.
    return fact;
  }
  const archived = await commitWorkspaceLifecycle(owner, freeze, 'W5', fact);
  if (!archived.deleteAfter) return archived;
  return (await deleteArchived(owner, freeze, archived)).deleted;
}

/** Commits terminal state before any reaping and retains the generation selector for exact retry. */
async function deleteArchived(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  fact: Fact,
  actor?: Actor
) {
  const deleted = await commitWorkspaceLifecycle(owner, freeze, 'W8', fact, actor ? { actor } : {});
  return { deleted, cleaned: await reapDeletedWorkspace(owner) };
}

/** Reaps one retired Workspace root with no surviving generation or writable database. */
export async function reapDeletedWorkspace(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>
): Promise<boolean> {
  const { coreDb, workspaceId } = owner;
  const fact = current(owner);
  if (fact.state !== 'deleted' || fact.generation === null) return false;
  try {
    const path = workspaceDbPath(coreDb.dataRoot, workspaceId);
    const directory = dirname(path);
    const root = dirname(directory);
    const state = await statIfPresent(root);
    if (!state) return true;
    if (!state.isDirectory()) return false;
    assertCanonicalDirectory(root);
    const databaseDirectory = await statIfPresent(directory);
    if (databaseDirectory) assertCanonicalDirectory(directory);
    const sidecars = [`${path}-wal`, `${path}-shm`, `${path}-journal`];
    const allowed = new Set([path, ...sidecars].map((file) => basename(file)));
    for (const entry of databaseDirectory
      ? await readdir(directory, { withFileTypes: true })
      : []) {
      if (!allowed.has(entry.name) || !entry.isFile()) return false;
    }
    for (const file of [path, ...sidecars]) {
      const stat = await statIfPresent(file);
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return false;
      if (stat && file.endsWith('-wal') && stat.size > 32) return false;
      if (stat && file.endsWith('-journal') && stat.size > 0) return false;
    }
    await removePrivateTree(root);
    syncCanonicalDirectory(dirname(root));
    return true;
  } catch {
    return false;
  }
}

/** Resumes terminal cleanup before a restarted App admits Workspace reads. */
export async function resumeDeletedWorkspaceReaping(coreDb: CoreDb): Promise<void> {
  const workspaces = coreDb.sqlite
    .prepare("SELECT workspace_id FROM workspace_registry WHERE lifecycle_state = 'deleted'")
    .pluck()
    .all() as string[];
  for (const workspaceId of workspaces) await reapDeletedWorkspace({ coreDb, workspaceId });
}

/** Serializes topology changes with existing scope operations while ordinary admission is held closed. */
export async function runWorkspaceLifecycleExclusive<T>(
  owner: LifecycleOwner,
  execute: (freeze: WorkspaceFrozenAdmission) => Promise<T>
): Promise<T> {
  const { coreDb, workspaceId } = owner;
  const client = getControlStoreWorkerClient();
  return client.runWorkspaceDeletionExclusive(coreDb.dataRoot, workspaceId, async () => {
    const freeze = await client.tryFreezeWorkspaceAfterDrain(
      coreDb.dataRoot,
      workspaceId,
      async () => [],
      () => []
    );
    if (freeze.status !== 'frozen')
      throw workspaceLifecycleConflict('Workspace admission is busy.');
    try {
      return await execute(freeze);
    } finally {
      freeze.release();
    }
  });
}

/** Acknowledges W4 and completes an immediately quiescent archive under the same freeze. */
export async function archiveWorkspace(owner: LifecycleOwner, actor: Actor, deleteAfter: boolean) {
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    requireAuthority(owner, actor);
    let fact = current(owner);
    if (fact.state === 'active') {
      fact = await commitWorkspaceLifecycle(owner, freeze, 'W4', fact, { actor, deleteAfter });
    } else if (fact.state !== 'archiving' || Boolean(fact.deleteAfter) !== deleteAfter) {
      throw workspaceLifecycleConflict('Workspace is ineligible for this archive command.');
    }
    const result = await finishArchive(owner, freeze, fact);
    if (result.state === 'restoring')
      throw workspaceLifecycleConflict('Workspace lifecycle changed.');
    return { workspaceId: owner.workspaceId, state: result.state };
  });
}

/** Reopens Archived or cancels a blocked archive after selecting the same readable generation. */
export async function unarchiveWorkspace(owner: LifecycleOwner, actor: Actor) {
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    requireAuthority(owner, actor);
    const fact = current(owner);
    if (fact.state !== 'archived' && fact.state !== 'archiving')
      throw workspaceLifecycleConflict('Workspace must be archived or archiving.');
    preflightWorkspaceGeneration(owner);
    if (fact.state === 'archived')
      await commitWorkspaceLifecycle(owner, freeze, 'W6', fact, { actor });
    else await commitWorkspaceLifecycle(owner, freeze, 'W9', fact, { actor, deleteAfter: false });
    return { workspaceId: owner.workspaceId, state: 'active' as const };
  });
}

/** Deletes an exact Archived generation or resumes reaping its terminal state. */
export async function deleteWorkspaceGeneration(
  owner: LifecycleOwner,
  actor: Actor,
  expectedRevision: number
) {
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    requireAuthority(owner, actor);
    const fact = current(owner);
    if (fact.state === 'active')
      throw workspaceLifecycleConflict(
        'Use workspace.archive with deleteAfter: true to delete an Active Workspace.'
      );
    if (fact.state === 'deleted' && fact.revision === expectedRevision + 1)
      return reapDeletedWorkspace(owner);
    if (fact.state !== 'archived' || fact.revision !== expectedRevision)
      throw workspaceLifecycleConflict('Delete requires the current Archived Workspace revision.');
    return (await deleteArchived(owner, freeze, fact, actor)).cleaned;
  });
}

/** Rejoins durable Workspace work in the existing recovery and maintenance pass. */
export async function reconcileWorkspaceLifecycles(
  coreDb: CoreDb,
  store: FsStore,
  interruptTurn?: (turnId: string) => Promise<void>
): Promise<void> {
  const workspaces = coreDb.sqlite
    .prepare(
      `SELECT workspace_id FROM workspace_registry
     WHERE status = 'active' AND (
       lifecycle_state IN ('archiving', 'restoring', 'deleted')
       OR (lifecycle_state = 'archived' AND delete_after = 1))
     ORDER BY workspace_id`
    )
    .pluck()
    .all() as string[];
  for (const workspaceId of workspaces) {
    const owner = { coreDb, store, workspaceId };
    try {
      const stillArchiving = await runWorkspaceLifecycleExclusive(owner, async (freeze) => {
        const fact = current(owner);
        if (fact.state === 'archiving')
          return (await finishArchive(owner, freeze, fact)).state === 'archiving';
        else if (fact.state === 'archived' && fact.deleteAfter)
          await deleteArchived(owner, freeze, fact);
        else if (fact.state === 'deleted') await reapDeletedWorkspace(owner);
        else if (fact.state === 'restoring') {
          if (fact.generation === null) {
            await commitWorkspaceLifecycle(owner, freeze, 'W3', fact);
            await removeWorkspaceRestoreStage(coreDb.dataRoot, workspaceId, 1);
            return;
          }
          preflightWorkspaceGeneration(owner);
          await commitWorkspaceLifecycle(owner, freeze, 'W2', fact);
          const candidate = workspaceGenerationPath(
            join(coreDb.dataRoot, 'workspaces', workspaceId),
            workspaceId,
            fact.generation + 1
          );
          const stat = await statIfPresent(candidate);
          if (stat?.isFile() && stat.nlink === 1) {
            removeAuthoredFileSync(candidate);
            syncCanonicalDirectory(dirname(candidate));
          }
          await removeWorkspaceRestoreStage(coreDb.dataRoot, workspaceId, fact.generation + 1);
        }
      });
      if (stillArchiving && interruptTurn) {
        const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
        let turns: string[];
        try {
          turns = db.sqlite
            .prepare(
              "SELECT id FROM control_turns WHERE status IN ('pending', 'running') ORDER BY id"
            )
            .pluck()
            .all() as string[];
        } finally {
          db.sqlite.close();
        }
        for (const turnId of turns) {
          if (current(owner).state !== 'archiving') break;
          await interruptTurn(turnId);
        }
      }
    } catch {
      // A refused Workspace does not stop reconciliation of other independent scopes.
    }
  }
}

/** Retires only the unpublished stage for the abandoned generation. */
async function removeWorkspaceRestoreStage(
  dataRoot: string,
  workspaceId: string,
  generation: number
) {
  const stage = workspaceRestoreStagePath(dataRoot, workspaceId, generation);
  const parent = dirname(stage);
  const current = await statIfPresent(stage);
  if (!current?.isDirectory()) return;
  assertCanonicalDirectory(parent);
  await removePrivateTree(stage);
  syncCanonicalDirectory(parent);
}
