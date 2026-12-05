import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { copyVerifiedFile, syncCanonicalDirectory } from '@openkit/storage';
import { z } from 'zod';
import { prepareAuditEventStatement, prepareServerAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  authorizeWorkspace,
  isCanonicalUserActive,
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import type { FsStore } from '../lib/store.js';
import { OperationError } from '../operation-error.js';
import { ControlGoalCommandInputSchema } from '../runtime/goal-codecs.js';
import { readPendingRequest } from '../runtime/pending-requests.js';
import {
  createWorkspaceDeletionClosure,
  listWorkspaceDeletionHoldRecordIds,
} from '../workspace-deletion-evidence.js';
import type { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandRequestExpiresAt, commandRequestKey } from './command-request-records.js';
import { commandInputHash } from './control-store-input.js';
import {
  getControlStoreWorkerClient,
  type WorkspaceFrozenAdmission,
} from './control-store-worker-client.js';
import type { ControlSqlStatement } from './control-store-worker-protocol.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import {
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
  tryOpenImmutableArchivedWorkspaceDb,
} from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import {
  captureArchivedWorkspaceForDeletion,
  readBlockers,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import { nativeProductScope, WorkspaceSystemRecordSchema } from './workspace-file-records.js';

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

interface LifecycleOwner {
  coreDb: CoreDb;
  workspaceId: string;
  store?: FsStore;
  interruptTurn?: (turnId: string) => Promise<void>;
  deletion?:
    | { admission: FileStorageAdmission; release: { version: string; buildId: string } }
    | undefined;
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

/** Grants lifecycle commands only to current owners or administrators and checks retention before deletion. */
function admitWorkspaceLifecycle(
  owner: LifecycleOwner,
  actor: Actor,
  destructive = false,
  openRetention = () => openWorkspaceReadDb(owner.coreDb.dataRoot, owner.workspaceId)
): void {
  const { coreDb, workspaceId } = owner;
  const authorization = authorizeWorkspace(coreDb, actor, workspaceId, {
    policyOperation: 'workspace.lifecycle',
    mutating: true,
  });
  if (
    !authorization ||
    (!authorization.isOwner && !isCurrentDeploymentAdministrator(coreDb, actor))
  )
    throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
  if (!destructive) return;
  const fact = current(owner);
  const db = openRetention();
  try {
    const record = db.sqlite
      .prepare('SELECT record_json FROM control_workspaces WHERE id = ?')
      .pluck()
      .get(workspaceId);
    if (typeof record !== 'string')
      throw workspaceLifecycleConflict('Workspace product identity is unavailable.');
    const holds = listWorkspaceDeletionHoldRecordIds(db, workspaceId);
    if (
      WorkspaceSystemRecordSchema.parse(JSON.parse(record)).kind === 'personal' ||
      !isCanonicalUserActive(coreDb, fact.ownerId) ||
      holds.length
    )
      throw new OperationError(
        'workspace_deletion_blocked',
        'Workspace deletion is blocked.',
        409,
        {
          details: { holdRecordIds: holds },
        }
      );
  } finally {
    db.sqlite.close();
  }
}

/** The Core command receipt commits with the lifecycle effect it acknowledges. */
interface LifecycleReceipt {
  command: 'workspace.backup-restore' | 'workspace.lifecycle-delete';
  requestId: string;
  inputHash: string;
  result: string;
}

/** Resolves a completed command before checking current lifecycle eligibility. */
export function readWorkspaceLifecycleReceipt(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>,
  command: LifecycleReceipt['command'],
  requestId: string,
  inputHash?: string
): string | undefined {
  const previous = owner.coreDb.sqlite
    .prepare(
      'SELECT input_hash AS inputHash, response_json AS result FROM idempotency_requests WHERE request_key = ? AND response_kind = ?'
    )
    .get(JSON.stringify([command, owner.workspaceId, requestId]), 'storage-receipt') as
    | { inputHash: string; result: string }
    | undefined;
  if (previous && (typeof previous.result !== 'string' || !previous.result))
    throw workspaceLifecycleConflict('Workspace request receipt is unreadable.');
  if (previous && inputHash !== undefined && previous.inputHash !== inputHash)
    throw new OperationError(
      command === 'workspace.backup-restore' ? 'request-conflict' : 'idempotency_key_conflict',
      'Workspace request changed.',
      409
    );
  return previous?.result;
}

/** Commits one exact state edge through the existing FULL Core writer. */
export async function commitWorkspaceLifecycle(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  edgeId: Edge,
  fact: Fact,
  options: {
    actor?: Actor;
    generation?: number;
    deleteAfter?: boolean;
    receipt?: LifecycleReceipt;
    audit?: ControlSqlStatement;
  } = {}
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
  if (options.actor)
    admitWorkspaceLifecycle(owner, options.actor, edgeId === 'W4' && options.deleteAfter);
  if (edgeId === 'W8' && (!options.actor || !options.receipt || !options.audit))
    throw workspaceLifecycleConflict('Required Workspace deletion evidence is unavailable.');
  const { from, to } = edges[edgeId];
  if (fact.state !== from) throw workspaceLifecycleConflict('Workspace lifecycle changed.');
  if (
    (edgeId === 'W2' && fact.generation === null) ||
    (edgeId === 'W3' && fact.generation !== null)
  )
    throw workspaceLifecycleConflict('Workspace restore predecessor changed.');
  if (edgeId === 'W1' && (!options.receipt || options.generation !== (fact.generation ?? 0) + 1))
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
    ...(options.receipt
      ? [
          {
            mode: 'run' as const,
            sql: `INSERT INTO idempotency_requests
            (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, NULL)`,
            parameters: [
              JSON.stringify([options.receipt.command, workspaceId, options.receipt.requestId]),
              options.receipt.command,
              options.receipt.requestId,
              JSON.stringify({ coreId: 'server', targetWorkspaceId: workspaceId }),
              options.receipt.inputHash,
              workspaceId,
              options.receipt.result,
              new Date().toISOString(),
            ],
            expectChanges: 1,
          },
        ]
      : []),
    ...(options.audit ? [options.audit] : []),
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
export function readWorkspaceDrainCensus(sqlite: WorkspaceDb['sqlite']): string[] {
  return sqlite
    .prepare(`
    SELECT 'gate:' || request_id FROM pending_requests WHERE state = 'pending'
    UNION ALL
    SELECT 'turn:' || id FROM control_turns WHERE status NOT IN ('completed', 'interrupted', 'cancelled', 'failed')
    UNION ALL
    SELECT 'agent:' || id FROM control_agent_sessions WHERE status NOT IN ('closed', 'interrupted', 'failed')
    UNION ALL
    SELECT 'goal:' || goal_id FROM goals WHERE COALESCE(json_extract(payload_json, '$.disposition.kind'), '')
      NOT IN ('accepted', 'cancelled')
    UNION ALL
    SELECT 'item:' || id FROM control_product_entries WHERE kind = 'item' AND is_current = 1
      AND COALESCE(json_extract(read_metadata_json, '$.status'), '')
        NOT IN ('completed', 'failed', 'declined')
    ORDER BY 1
  `)
    .pluck()
    .all() as string[];
}

/** Counts the original runtime claims without adopting an unqualified cleanup timestamp as stop proof. */
function readWorkspaceRuntimeCensus(
  owner: LifecycleOwner,
  deleting: boolean
): { incarnations: string[]; liveSandboxes: string[]; volumes: string[] } {
  const { coreDb, workspaceId } = owner;
  const native = getControlStoreWorkerClient().readAdmittedNanoHost(coreDb.dataRoot, (sqlite) =>
    sqlite.transaction(() => ({
      incarnations: sqlite
        .prepare(
          'SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ? ORDER BY attempt_id'
        )
        .pluck()
        .all(workspaceId) as string[],
      liveSandboxes: sqlite
        .prepare(
          "SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ? AND (state <> 'cleaned' OR physical_cleaned_at IS NULL) ORDER BY attempt_id"
        )
        .pluck()
        .all(workspaceId) as string[],
      volumes: sqlite
        .prepare(
          deleting
            ? "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state <> 'purged' ORDER BY storage_ref"
            : "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state NOT IN ('idle', 'purged') ORDER BY storage_ref"
        )
        .pluck()
        .all(workspaceId) as string[],
    }))()
  );
  if (native.state !== 'ready')
    throw workspaceLifecycleConflict('Workspace runtime census is unavailable.');
  const submitted = coreDb.sqlite
    .prepare(`
    SELECT a.attempt_id FROM scheduler_execution_attempts a
    JOIN scheduler_admission_entries q ON q.queue_entry_id = a.queue_entry_id
    WHERE a.workspace_id = ? AND q.backend_id = 'nanohost' AND
      (a.phase <> 'closed' OR a.disposition <> 'not_accepted')
  `)
    .pluck()
    .all(workspaceId) as string[];
  return {
    ...native.value,
    incarnations: [...new Set([...native.value.incarnations, ...submitted])],
  };
}

/** Prepares existing Goal cancellation tuples for an archive or a private restore candidate. */
export function planWorkspaceGoalStops(
  { coreDb, workspaceId, store }: LifecycleOwner,
  actor: Actor | undefined,
  sqlite: WorkspaceDb['sqlite']
) {
  const goals = sqlite
    .prepare(`
      SELECT goal_id AS goalId, thread_id AS threadId,
             json_extract(payload_json, '$.changeRevision') AS expectedRevision
      FROM goals WHERE COALESCE(json_extract(payload_json, '$.disposition.kind'), '')
        NOT IN ('accepted', 'cancelled') ORDER BY goal_id
    `)
    .all() as { goalId: string; threadId: string; expectedRevision: number }[];
  if (!goals.length) return [];
  if (!actor || !store)
    throw workspaceLifecycleConflict('Workspace Goal stop authority is unavailable.');
  const operation = 'goal.cancel';
  return goals.map((goal) => {
    const requestId = randomUUID();
    const createdAt = new Date().toISOString();
    const args = {
      ...goal,
      workspaceId,
      requestId,
      reason: 'Workspace lifecycle requires Goal cancellation.',
    };
    const scope = { workspaceId, threadId: goal.threadId, actorId: actor.userId };
    return ControlGoalCommandInputSchema.parse({
      command: { operation, arguments: args },
      context: { actor },
      administrator: isCurrentDeploymentAdministrator(coreDb, actor)
        ? requireCurrentDeploymentAdmin(coreDb, actor)
        : null,
      resourcePolicy: store.getWorkspaceResourceAccess(workspaceId),
      receipt: {
        key: commandRequestKey(operation, requestId, scope),
        command: operation,
        requestId,
        scope,
        inputHash: commandInputHash(args),
        responseKind: 'goal',
        createdAt,
        expiresAt: commandRequestExpiresAt(createdAt),
      },
      grantAdmission: null,
      externalEvidence: [],
      proposalTurnId: null,
      pendingItem: null,
    });
  });
}

/** Builds existing native Goal cancellation and Pending denial tuples from the frozen selected generation. */
function planArchiveChildCommands(owner: LifecycleOwner, actor: Actor, deleting: boolean) {
  const { coreDb, workspaceId, store } = owner;
  if (!store) throw workspaceLifecycleConflict('Workspace child operations are unavailable.');
  const runtime = readWorkspaceRuntimeCensus(owner, deleting);
  const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
  try {
    const census = readWorkspaceDrainCensus(db.sqlite);
    const turns = census.filter((row) => row.startsWith('turn:')).map((row) => row.slice(5));
    const unsupported = [
      ...census.filter(
        (row) => row.startsWith('agent:') && (!turns.length || !owner.interruptTurn)
      ),
      ...turns
        .filter((id) => !owner.interruptTurn || !store.getTurnById(id).agentSessionId)
        .map((id) => `turn:${id}`),
      ...runtime.liveSandboxes
        .filter(
          (id) =>
            !coreDb.sqlite
              .prepare(
                'SELECT 1 FROM scheduler_execution_attempts WHERE workspace_id = ? AND attempt_id = ?'
              )
              .get(workspaceId, id)
        )
        .map((id) => `sandbox:${id}`),
      ...(deleting ? runtime.volumes.map((id) => `volume:${id}`) : []),
    ];
    if (unsupported.length)
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Workspace child census includes work without a scoped stop operation.',
        409,
        {
          details: { children: unsupported },
        }
      );
    const commands: Array<
      Parameters<
        ReturnType<typeof getControlStoreWorkerClient>['closeWorkspaceArchiveChildren']
      >[4][number]
    > = [];
    for (const label of census) {
      if (!label.startsWith('gate:')) continue;
      const request = readPendingRequest(db.sqlite, label.slice(5));
      if (!request) throw workspaceLifecycleConflict('Workspace Pending request changed.');
      const now = new Date().toISOString();
      const binding = {
        workspaceId,
        threadId: request.threadId,
        requestId: request.requestId,
        now,
        actor: { kind: 'user' as const, id: actor.userId },
        expected: [{ requestId: request.requestId, sourceHash: commandInputHash(request) }],
      };
      commands.push({
        operation: 'pending',
        input: {
          input:
            request.kind === 'approval'
              ? { action: 'deny', ...binding, decisionContext: actor }
              : { action: 'invalidate', ...binding, event: 'workspace.archive' },
          entries: [],
          products: [],
          receipt: null,
        },
      });
    }
    return { commands, turns };
  } finally {
    db.sqlite.close();
  }
}

/** Completes W5 from a closed drain and chains W8 for the original delete intent. */
async function finishArchive(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  fact: Fact,
  actor?: Actor
) {
  const { coreDb, workspaceId } = owner;
  try {
    // U1 has no receiver proof tagged to this generation and frozen membership. A retired
    // incarnation therefore keeps W5 closed until such proof can be consumed.
    const runtime = readWorkspaceRuntimeCensus(owner, Boolean(fact.deleteAfter));
    if (runtime.incarnations.length || runtime.volumes.length) return fact;
    if (!owner.store || readBlockers({ ...owner, store: owner.store, operation: 'capture' }).length)
      return fact;
    const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
    try {
      if (readWorkspaceDrainCensus(db.sqlite).length) return fact;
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
  if (!archived.deleteAfter || !actor) return archived;
  return (await deleteArchived(owner, freeze, archived, actor, randomUUID())).deleted;
}

const deletionResult = z.strictObject({
  recoveryBackupId: z.string(),
  recoveryBackupManifestDigest: z.string(),
  closureId: z.string(),
  closureDigest: z.string(),
  generation: z.number().int().positive(),
  root: z.string(),
  collection: z.string(),
  database: z.string(),
});

const workspaceDirectories = new Set([
  'artifacts',
  'catalog',
  'config',
  'content',
  'data',
  'db',
  'evidence',
  'files',
  'imports',
  'indexes',
  'knowledge',
  'light-apps',
  'logs',
  'projections',
  'records',
  'reviews',
  'runtime',
  'sources',
  'threads',
]);

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Removes a verified leaf from its already opened parent without following a substituted path. */
async function removeRetiredLeaf(
  entry: { path: string; directory: boolean; identity: string },
  expectedParent: string
): Promise<void> {
  const parentPath = dirname(entry.path);
  const parent = await open(parentPath, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await parent.stat();
    const pinned = `/proc/self/fd/${parent.fd}`;
    if (`${stat.dev}:${stat.ino}` !== expectedParent || (await realpath(pinned)) !== parentPath)
      throw workspaceLifecycleConflict('Workspace removal parent identity changed.');
    const path = join(pinned, basename(entry.path));
    const child = await lstat(path);
    if (`${child.dev}:${child.ino}` !== entry.identity || child.isDirectory() !== entry.directory)
      throw workspaceLifecycleConflict('Workspace removal entry identity changed.');
    if (entry.directory) await rmdir(path);
    else await unlink(path);
  } finally {
    await parent.close();
  }
}

/** Checks canonical ancestors and mount boundaries and returns only the verified removal inventory. */
async function inspectRetiredWorkspace(
  dataRoot: string,
  workspaceId: string,
  prior?: z.infer<typeof deletionResult>
) {
  const selected = workspaceDbPath(dataRoot, workspaceId);
  const directory = dirname(selected);
  const root = dirname(directory);
  const collection = dirname(root);
  const base = resolve(dataRoot);
  const identity = (stat: { dev: number; ino: number }) => `${stat.dev}:${stat.ino}`;
  const baseStat = await lstat(base);
  if (
    !baseStat.isDirectory() ||
    (await realpath(base)) !== base ||
    (await realpath(collection)) !== collection
  )
    throw workspaceLifecycleConflict('Workspace storage ancestors changed.');
  const parent = await lstat(collection);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8'))
    .trim()
    .split('\n')
    .map((line) =>
      line
        .split(' ')[4]!
        .replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
    );
  if (
    !parent.isDirectory() ||
    parent.dev !== baseStat.dev ||
    (prior && prior.collection !== identity(parent)) ||
    mounts.some(
      (mount) => mount === collection || mount === root || mount.startsWith(`${root}${sep}`)
    )
  )
    throw workspaceLifecycleConflict('Workspace storage crosses its owned filesystem.');
  const rootStat = await statIfPresent(root);
  if (!rootStat && prior) return;
  if (
    !rootStat?.isDirectory() ||
    rootStat.dev !== baseStat.dev ||
    (prior && prior.root !== identity(rootStat))
  )
    throw workspaceLifecycleConflict('Workspace root identity changed.');
  const database = await statIfPresent(selected);
  if (
    (!database && !prior) ||
    (database && (!database.isFile() || (prior && prior.database !== identity(database))))
  )
    throw workspaceLifecycleConflict('Workspace database identity changed.');
  const sidecars = new Set([selected, `${selected}-wal`, `${selected}-shm`, `${selected}-journal`]);
  const census: { path: string; directory: boolean; identity: string }[] = [];
  const walk = async (path: string) => {
    for (const name of await readdir(path)) {
      const child = join(path, name);
      const stat = await lstat(child);
      if (
        stat.dev !== baseStat.dev ||
        (path === root && (!stat.isDirectory() || !workspaceDirectories.has(name))) ||
        (path === directory && (!sidecars.has(child) || !stat.isFile())) ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) ||
        (child === `${selected}-wal` && stat.size > 32) ||
        (child === `${selected}-journal` && stat.size > 0)
      )
        throw workspaceLifecycleConflict('Workspace storage layout is unexpected.');
      if (stat.isDirectory()) await walk(child);
      census.push({ path: child, directory: stat.isDirectory(), identity: identity(stat) });
    }
  };
  await walk(root);
  census.push({ path: root, directory: true, identity: identity(rootStat) });
  return {
    census,
    root: identity(rootStat),
    collection: identity(parent),
    database: database ? identity(database) : prior!.database,
  };
}

/** Verifies the final backup and retained closure before committing W8 and its audit receipt. */
async function deleteArchived(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  fact: Fact,
  actor: Actor,
  requestId: string
) {
  const { coreDb, workspaceId, deletion } = owner;
  const { dataRoot } = coreDb;
  admitWorkspaceLifecycle(owner, actor);
  if (!deletion || fact.generation === null)
    throw workspaceLifecycleConflict('Required Workspace deletion evidence is unavailable.');
  if (readWorkspaceRuntimeCensus(owner, true).volumes.length)
    throw workspaceLifecycleConflict('Workspace retained volumes must be purged before deletion.');
  const location = await inspectRetiredWorkspace(dataRoot, workspaceId);
  if (!location) throw workspaceLifecycleConflict('Workspace removal location is unavailable.');
  const backupId = allocateEntityId('wsbak');
  const closureId = `closure-${backupId}`;
  // Try the immutable source before preparing a backup. Builds that disable SQLite URI
  // handling read the mandatory backup staging cut and never copy the database twice.
  const first = tryOpenImmutableArchivedWorkspaceDb(dataRoot, workspaceId);
  if (first) {
    try {
      admitWorkspaceLifecycle(owner, actor, true, () => first);
    } finally {
      if (first.sqlite.open) first.sqlite.close();
    }
  }
  const openRetention = (fallback: () => WorkspaceDb) => () =>
    tryOpenImmutableArchivedWorkspaceDb(dataRoot, workspaceId) ?? fallback();
  let closure: ReturnType<typeof createWorkspaceDeletionClosure> | undefined;
  const captured = await captureArchivedWorkspaceForDeletion({
    ...WORKSPACE_BACKUP_POLICY,
    dataRoot,
    workspaceId,
    freeze,
    backupId,
    bundleRoot: join(dataRoot, 'server/backups/workspaces', workspaceId, backupId),
    stagingParent: join(dataRoot, 'server/backups'),
    admission: deletion.admission,
    expectedRelease: deletion.release,
    expectedSourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    retention: {
      checkRetention: (open) => admitWorkspaceLifecycle(owner, actor, true, openRetention(open)),
      sealClosure: (open, manifestDigest) => {
        admitWorkspaceLifecycle(owner, actor, true, openRetention(open));
        closure = createWorkspaceDeletionClosure({
          coreDb,
          dataRoot,
          workspaceId,
          closureId,
          requestId,
          repositoryWorkspaceDb: openRetention(open),
          originalOwnerUserId: fact.ownerId,
          sourceRegistryRevision: fact.revision,
          cutoffTimestamp: new Date().toISOString(),
          recoveryBackupId: backupId,
          recoveryBackupManifestDigest: manifestDigest,
        });
      },
    },
  });
  if (!closure) throw workspaceLifecycleConflict('Workspace retention closure is unavailable.');
  const result = deletionResult.parse({
    root: location.root,
    collection: location.collection,
    database: location.database,
    generation: fact.generation,
    recoveryBackupId: backupId,
    recoveryBackupManifestDigest: captured.report.manifestDigest,
    closureId,
    closureDigest: closure.manifestDigest,
  });
  await inspectRetiredWorkspace(dataRoot, workspaceId, result);
  const selected = captured.manifest.inventory.find(
    (entry) => entry.path === 'db/workspace.sqlite'
  );
  if (!selected) throw workspaceLifecycleConflict('Workspace deletion cut is unavailable.');
  await copyVerifiedFile({
    sourcePath: workspaceDbPath(dataRoot, workspaceId),
    expectedBytes: selected.bytes,
    expectedSha256: selected.sha256,
  });
  const audit = prepareAuditEventStatement(
    prepareServerAuditEvent({
      coreDb,
      workspaceId,
      requestId,
      actor: { id: actor.userId, kind: 'user' },
      category: 'command',
      action: 'workspace.delete',
      resource: `workspace:${workspaceId}`,
      resourceRevision: fact.revision + 1,
      outcome: 'succeeded',
      summary: 'Workspace deleted with a verified operational backup and retention closure.',
    })
  );
  const deleted = await commitWorkspaceLifecycle(owner, freeze, 'W8', fact, {
    actor,
    audit,
    receipt: {
      command: 'workspace.lifecycle-delete',
      requestId,
      inputHash: commandInputHash({ revision: fact.revision }),
      result: JSON.stringify(result),
    },
  });
  return { deleted, ...result, cleaned: await reapDeletedWorkspace(owner) };
}

/** Reaps the location bound by the matching W8 receipt, including a partially removed tree. */
export async function reapDeletedWorkspace(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>
): Promise<boolean> {
  const { coreDb, workspaceId } = owner;
  const fact = current(owner);
  if (fact.state !== 'deleted' || fact.generation === null) return false;
  try {
    const records = coreDb.sqlite
      .prepare(
        "SELECT response_json FROM idempotency_requests WHERE command_name = 'workspace.lifecycle-delete' AND response_id = ? AND input_hash = ?"
      )
      .pluck()
      .all(workspaceId, commandInputHash({ revision: fact.revision - 1 })) as string[];
    if (records.length !== 1) return false;
    const result = deletionResult.parse(JSON.parse(records[0]!));
    if (result.generation !== fact.generation) return false;
    const location = await inspectRetiredWorkspace(coreDb.dataRoot, workspaceId, result);
    if (!location) return true;
    const identities = new Map(location.census.map((entry) => [entry.path, entry.identity]));
    identities.set(join(coreDb.dataRoot, 'workspaces'), location.collection);
    for (const entry of location.census) {
      const parent = identities.get(dirname(entry.path));
      if (!parent) return false;
      await removeRetiredLeaf(entry, parent);
    }
    syncCanonicalDirectory(
      dirname(dirname(dirname(workspaceDbPath(coreDb.dataRoot, workspaceId))))
    );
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
  let turns: string[] = [];
  const response = await runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    admitWorkspaceLifecycle(owner, actor);
    let fact = current(owner);
    if (fact.state === 'archived' && fact.deleteAfter && deleteAfter) {
      await deleteArchived(owner, freeze, fact, actor, randomUUID());
      return { workspaceId: owner.workspaceId, state: 'deleted' as const };
    }
    if (
      fact.state !== 'active' &&
      (fact.state !== 'archiving' || Boolean(fact.deleteAfter) !== deleteAfter)
    )
      throw workspaceLifecycleConflict('Workspace is ineligible for this archive command.');
    const planned = planArchiveChildCommands(owner, actor, deleteAfter);
    turns = planned.turns;
    if (fact.state === 'active')
      fact = await commitWorkspaceLifecycle(owner, freeze, 'W4', fact, { actor, deleteAfter });
    const client = getControlStoreWorkerClient();
    const authorize = () => admitWorkspaceLifecycle(owner, actor);
    await client.closeWorkspaceArchiveChildren(
      owner.coreDb.dataRoot,
      owner.workspaceId,
      freeze,
      authorize,
      planned.commands
    );
    // Pending denial can advance Goal revisions. Read the current Goals after it commits.
    const goals = (() => {
      const reader = openWorkspaceReadDb(owner.coreDb.dataRoot, owner.workspaceId);
      try {
        return planWorkspaceGoalStops(owner, actor, reader.sqlite);
      } finally {
        reader.sqlite.close();
      }
    })();
    await client.closeWorkspaceArchiveChildren(
      owner.coreDb.dataRoot,
      owner.workspaceId,
      freeze,
      authorize,
      goals.map((input) => ({ operation: 'goal', input }))
    );
    const result = await finishArchive(owner, freeze, fact, actor);
    if (result.state === 'restoring')
      throw workspaceLifecycleConflict('Workspace lifecycle changed.');
    return { workspaceId: owner.workspaceId, state: result.state };
  });
  if (response.state === 'archiving' && owner.interruptTurn) {
    for (const turnId of turns) {
      if (current(owner).state !== 'archiving') break;
      await owner.interruptTurn(turnId);
    }
  }
  return response;
}

/** Reopens Archived or cancels a blocked archive after selecting the same readable generation. */
export async function unarchiveWorkspace(owner: LifecycleOwner, actor: Actor) {
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    admitWorkspaceLifecycle(owner, actor);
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
  expectedRevision: number,
  requestId: string
) {
  return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
    admitWorkspaceLifecycle(owner, actor);
    const fact = current(owner);
    if (fact.state === 'active')
      throw workspaceLifecycleConflict(
        'Use workspace.archive with deleteAfter: true to delete an Active Workspace.'
      );
    const replay = readWorkspaceLifecycleReceipt(
      owner,
      'workspace.lifecycle-delete',
      requestId,
      commandInputHash({ revision: expectedRevision })
    );
    if (replay && fact.state === 'deleted' && fact.revision === expectedRevision + 1)
      return {
        ...deletionResult.parse(JSON.parse(replay)),
        cleaned: await reapDeletedWorkspace(owner),
      };
    if (fact.state !== 'archived' || fact.revision !== expectedRevision)
      throw workspaceLifecycleConflict('Delete requires the current Archived Workspace revision.');
    return deleteArchived(owner, freeze, fact, actor, requestId);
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
        else if (fact.state === 'deleted') await reapDeletedWorkspace(owner);
        else if (fact.state === 'restoring') {
          if (fact.generation === null) {
            await commitWorkspaceLifecycle(owner, freeze, 'W3', fact);
            return;
          }
          // After process loss this owner retains the selector. A deterministic path alone
          // cannot prove which process created a leftover stage or next-generation file.
          preflightWorkspaceGeneration(owner);
          await commitWorkspaceLifecycle(owner, freeze, 'W2', fact);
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
