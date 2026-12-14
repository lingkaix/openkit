import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { WorkspaceBackupIdSchema, WorkspaceMoveW1ReceiptSchema } from '@openkit/app-api-schemas';
import {
  allocateEntityId,
  LIFECYCLE_EDGE_CONTRACTS,
  verifyLifecycleGate,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  copyVerifiedFile,
  removeIdentifiedCanonicalEntry,
  syncCanonicalDirectory,
} from '@openkit/storage';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import type { Actor } from '../auth/identity.js';
import { invalidateWorkspaceMembershipSnapshot } from '../auth/identity-port.js';
import {
  authorizeWorkspace,
  hasWorkspaceDeletionRetryAuthority,
  isCanonicalUserActive,
  isCurrentDeploymentAdministrator,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { commandRequestExpiresAt, type FsStore } from '../lib/store.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readWorkspaceStorageCleanupCensus } from '../runtime/worker-storage-binding-records.js';
import {
  createWorkspaceDeletionClosure,
  listWorkspaceDeletionHoldRecordIds,
  prepareWorkspaceDeletionTerminalAudit,
} from '../workspace-deletion-evidence.js';
import {
  prepareWorkspaceGoalStops,
  prepareWorkspacePendingStops,
  type ReadCheckpointNativeEvidence,
  readWorkspaceTaskCensus,
} from './control-store-recovery.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  type WorkspaceFrozenAdmission,
} from './control-store-worker-client.js';
import type { CoreDb, WorkspaceDb } from './db.js';
import {
  enterWorkspaceLifecycleTransition,
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
  tryOpenImmutableArchivedWorkspaceDb,
} from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath, workspaceGenerationPath } from './fs-layout.js';
import { readSingleFileSnapshot, serverStoragePath } from './lifecycle-commit-p03.js';
import { stoppedChatAgentScopes, workspaceAgentsToDrain } from './workspace-agent-native.js';
import { publishRetainedAgentStart } from './workspace-agent-publication.js';

export type { Actor };
export {
  getControlStoreWorkerClient,
  isCanonicalUserActive,
  readDataRootLayoutMarker,
  readWorkspaceLifecycle,
  workspaceDbPath,
};

import {
  captureArchivedWorkspaceForDeletion,
  readBlockers,
  WORKSPACE_BACKUP_POLICY,
  type WorkspaceBackupCreateInput,
} from './workspace-backup.js';
import { nativeProductScope, WorkspaceSystemRecordSchema } from './workspace-file-records.js';
import { type MoveW1Receipt, verifyMoveW1Receipt } from './workspace-move-receipt.js';
import { isWorkspaceInitializationPending } from './workspace-owner-records.js';
import { listRecoveryExecutions } from './workspace-recovery-journal.js';
import {
  type RestoreInventory,
  RestoreInventorySchema,
  reapRestoreInventory,
  reapRestorePredecessor,
  restoreInventoryCommand,
  restoreInventoryKey,
} from './workspace-restore-inventory.js';

type Edge = 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6' | 'W7' | 'W8' | 'W9';
type Fact = NonNullable<ReturnType<typeof readWorkspaceLifecycle>>;

function resolveWorkspaceEdge(edgeId: Edge) {
  const contract = LIFECYCLE_EDGE_CONTRACTS.find(
    (entry) => entry.object === 'Workspace' && entry.id === edgeId
  );
  if (!contract) throw workspaceLifecycleConflict(`Unknown Workspace lifecycle edge ${edgeId}.`);
  return {
    contract,
    from: contract.from.toLowerCase() as Fact['state'],
    to: contract.to.toLowerCase() as Fact['state'],
  };
}

interface LifecycleOwner {
  coreDb: CoreDb;
  workspaceId: string;
  store?: FsStore;
  deletion?:
    | {
        admission: WorkspaceBackupCreateInput['admission'];
        release: { version: string; buildId: string };
        offlineMove?: {
          rootLockId: string;
          assertCurrent(): void;
          readVolumeRefs(): Promise<string[]>;
        };
      }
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
  actor: Actor | undefined,
  destructive = false,
  openRetention = () => openWorkspaceReadDb(owner.coreDb.dataRoot, owner.workspaceId)
): void {
  const { coreDb, workspaceId } = owner;
  if (!actor && owner.deletion?.offlineMove) owner.deletion.offlineMove.assertCurrent();
  else {
    const authorization =
      actor &&
      authorizeWorkspace(coreDb, actor, workspaceId, {
        policyOperation: 'workspace.lifecycle',
        mutating: true,
      });
    if (
      !actor ||
      !authorization ||
      (!authorization.isOwner && !isCurrentDeploymentAdministrator(coreDb, actor))
    )
      throw new OperationError(
        WORKSPACE_ACCESS_DENIED.code,
        WORKSPACE_ACCESS_DENIED.message,
        WORKSPACE_ACCESS_DENIED.status
      );
  }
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
  command:
    | 'workspace.backup-restore'
    | 'workspace.lifecycle-delete'
    | 'workspace.lifecycle-unarchive';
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

export function readWorkspaceRestoreInventory(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>
): RestoreInventory | undefined {
  const retained = readWorkspaceLifecycleReceipt(owner, restoreInventoryCommand, owner.workspaceId);
  if (!retained) return undefined;
  const inventory = RestoreInventorySchema.parse(JSON.parse(retained));
  if (
    inventory.workspaceId !== owner.workspaceId ||
    inventory.generation !== (inventory.predecessor ?? 0) + 1
  )
    throw workspaceLifecycleConflict('Retained Workspace candidate identity changed.');
  return inventory;
}

function settleRestoreInventory(inventory: RestoreInventory, keepForRetirement = false) {
  const predicate = `FROM idempotency_requests WHERE request_key = ? AND input_hash = ?
    AND json_extract(response_json, '$.requestId') = ?`;
  const parameters = [
    restoreInventoryKey(inventory.workspaceId),
    inventory.inputHash,
    inventory.requestId,
  ];
  return keepForRetirement
    ? {
        mode: 'get' as const,
        sql: `SELECT 1 ${predicate}`,
        parameters,
        expectRow: 'present' as const,
      }
    : { mode: 'run' as const, sql: `DELETE ${predicate}`, parameters, expectChanges: 1 };
}

async function openLifecycleCore(coreDb: CoreDb) {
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
  return { client, database };
}

async function listPublishedWorkspacePredecessors(coreDb: CoreDb) {
  const { client, database } = await openLifecycleCore(coreDb);
  const outcome = await client.write(database, [
    {
      mode: 'get',
      sql: `SELECT json_group_array(workspace_id) AS ids FROM workspace_registry
      WHERE lifecycle_state NOT IN ('restoring', 'deleted') AND EXISTS (
        SELECT 1 FROM idempotency_requests WHERE request_key = json_array(?, workspace_id, workspace_id))`,
      parameters: [restoreInventoryCommand],
    },
  ]);
  const result = outcome.results?.[0];
  if (result?.mode !== 'get' || typeof result.row?.ids !== 'string')
    throw workspaceLifecycleConflict('Workspace restore retirement list is unavailable.');
  return WorkspaceIdSchema.array().parse(JSON.parse(result.row.ids));
}

/** Completes the retirement scheduled by the original W1 under the Workspace freeze. */
export async function reapPublishedWorkspacePredecessor(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>,
  freeze: WorkspaceFrozenAdmission
): Promise<void> {
  const { coreDb, workspaceId } = owner;
  const inventory = readWorkspaceRestoreInventory(owner);
  if (!inventory || inventory.predecessor === null) return;
  const fact = current(owner);
  if (fact.state === 'restoring') return;
  if (
    fact.generation !== inventory.generation ||
    !readWorkspaceLifecycleReceipt(
      owner,
      'workspace.backup-restore',
      inventory.requestId,
      inventory.inputHash
    )
  )
    throw workspaceLifecycleConflict('Workspace restore retirement authority is unavailable.');
  const client = getControlStoreWorkerClient();
  if (!client.ownsWorkspaceFreeze(coreDb.dataRoot, workspaceId, freeze))
    throw workspaceLifecycleConflict('Workspace lifecycle admission changed.');
  const path = workspaceGenerationPath(
    join(coreDb.dataRoot, 'workspaces', workspaceId),
    workspaceId,
    inventory.predecessor
  );
  await client.close(`workspace:${path}`, undefined, path);
  await reapRestorePredecessor(inventory, path);
  const { database } = await openLifecycleCore(coreDb);
  await client.write(
    database,
    [settleRestoreInventory(inventory)],
    client.bindWorkspaceLifecycleWrite(database, workspaceId, freeze, () => {})
  );
}

/** Retains the only candidate proof before any shared destination is published. */
export async function recordWorkspaceRestoreCandidate(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>,
  freeze: WorkspaceFrozenAdmission,
  inventory: RestoreInventory,
  currentAuthority: () => void
): Promise<void> {
  const client = getControlStoreWorkerClient();
  const database = `core:${nativeProductScope(owner.coreDb.dataRoot, { kind: 'server' }).path}`;
  await client.write(
    database,
    [
      {
        mode: 'run',
        sql: `UPDATE idempotency_requests SET response_json = ?
      WHERE request_key = ? AND input_hash = ? AND json_extract(response_json, '$.requestId') = ?
        AND json_extract(response_json, '$.candidate') IS NULL`,
        parameters: [
          JSON.stringify(inventory),
          restoreInventoryKey(owner.workspaceId),
          inventory.inputHash,
          inventory.requestId,
        ],
        expectChanges: 1,
      },
    ],
    client.bindWorkspaceLifecycleWrite(database, owner.workspaceId, freeze, currentAuthority)
  );
}

/** Commits one exact state edge through the existing FULL Core writer. */
export async function commitWorkspaceLifecycle(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  edgeId: Edge,
  fact: Fact,
  options: {
    actor?: Actor;
    currentAuthority?: () => void;
    generation?: number;
    deleteAfter?: boolean;
    receipt?: LifecycleReceipt;
    releaseInventory?: RestoreInventory;
  } = {}
): Promise<Fact> {
  const { coreDb, workspaceId } = owner;
  const releaseProjection = enterWorkspaceLifecycleTransition(coreDb.dataRoot, workspaceId);
  try {
    const { client, database } = await openLifecycleCore(coreDb);
    if (!client.ownsWorkspaceFreeze(coreDb.dataRoot, workspaceId, freeze))
      throw workspaceLifecycleConflict('Workspace lifecycle admission changed.');
    if (options.actor)
      admitWorkspaceLifecycle(owner, options.actor, edgeId === 'W4' && options.deleteAfter);
    const offlineMove = edgeId === 'W8' ? owner.deletion?.offlineMove : undefined;
    if (edgeId === 'W8' && ((!options.actor && !offlineMove) || !options.receipt))
      throw workspaceLifecycleConflict('Required Workspace deletion evidence is unavailable.');
    const { contract, from, to } = resolveWorkspaceEdge(edgeId);
    if (fact.state !== from) throw workspaceLifecycleConflict('Workspace lifecycle changed.');
    verifyLifecycleGate({
      ownerModule: 'Workspace',
      object: 'Workspace',
      edgeId: contract.id,
      originalKey: workspaceId,
      currentState: contract.from,
      nextState: contract.to,
      versionEvidence: {
        kind: 'revision',
        expected: fact.revision,
        actual: fact.revision,
      },
      liveAuthority: true,
    });
    if (
      (edgeId === 'W2' && fact.generation === null) ||
      (edgeId === 'W3' && fact.generation !== null)
    )
      throw workspaceLifecycleConflict('Workspace restore predecessor changed.');
    const expectedNextGeneration = fact.generation === null ? 1 : fact.generation + 1;
    if (edgeId === 'W1' && (!options.receipt || options.generation !== expectedNextGeneration))
      throw workspaceLifecycleConflict('Workspace restore generation changed.');
    if (edgeId === 'W6' && fact.deleteAfter)
      throw workspaceLifecycleConflict('Workspace has a pending archive and delete.');
    if (
      (edgeId === 'W6' || edgeId === 'W7') &&
      listRecoveryExecutions(coreDb, workspaceId).some(
        (entry) =>
          entry.purpose === 'move' && entry.state === 'finished' && entry.proof.result.moveTarget
      )
    )
      throw workspaceLifecycleConflict('Workspace has a sealed MOVE.');
    const deleteAfter =
      options.deleteAfter === undefined ? fact.deleteAfter : Number(options.deleteAfter);
    const now = new Date().toISOString();
    const workspaceRestore =
      edgeId === 'W1' && options.receipt
        ? {
            workspaceId,
            ...options.receipt,
            at: now,
            ownerId: fact.ownerId,
            actorId: options.actor?.userId ?? null,
            revision: fact.revision,
            generation: fact.generation,
            ...(options.releaseInventory?.candidate?.activeTargetMemberIds && {
              activeTargetMemberIds: options.releaseInventory.candidate.activeTargetMemberIds,
            }),
          }
        : undefined;
    const posting = client.bindWorkspaceLifecycleWrite(
      database,
      workspaceId,
      freeze,
      () => {
        options.currentAuthority?.();
        if (options.actor || offlineMove) admitWorkspaceLifecycle(owner, options.actor);
      },
      workspaceRestore
    );
    await client.write(
      database,
      [
        ...(edgeId === 'W8'
          ? [
              {
                mode: 'get' as const,
                sql: `SELECT 1 FROM workspace_registry AS registry
                    JOIN users AS owner ON owner.id = registry.owner_user_id
                    WHERE registry.workspace_id = ? AND owner.id = ? AND owner.status = 'active'`,
                parameters: [workspaceId, fact.ownerId],
                expectRow: 'present' as const,
              },
            ]
          : []),
        ...(!workspaceRestore
          ? [
              {
                mode: 'run' as const,
                sql: `UPDATE workspace_registry
          SET lifecycle_state = ?, active_db_generation = ?, delete_after = ?, revision = revision + 1, updated_at = ?
          WHERE workspace_id = ? AND lifecycle_state = ? AND revision = ?
            AND active_db_generation IS ? AND status = 'active'`,
                parameters: [
                  to,
                  options.generation ?? fact.generation,
                  deleteAfter,
                  now,
                  workspaceId,
                  from,
                  fact.revision,
                  fact.generation,
                ],
                expectChanges: 1,
              },
            ]
          : []),
        ...(options.receipt && !workspaceRestore
          ? [
              {
                mode: 'run' as const,
                sql: `INSERT INTO idempotency_requests
            (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'storage-receipt', ?, ?, ?, ?)`,
                parameters: [
                  JSON.stringify([options.receipt.command, workspaceId, options.receipt.requestId]),
                  options.receipt.command,
                  options.receipt.requestId,
                  JSON.stringify({ coreId: 'server', targetWorkspaceId: workspaceId }),
                  options.receipt.inputHash,
                  workspaceId,
                  options.receipt.result,
                  now,
                  edgeId === 'W6' ? commandRequestExpiresAt(now) : null,
                ],
                expectChanges: 1,
              },
            ]
          : []),
        ...(options.releaseInventory
          ? [
              settleRestoreInventory(
                options.releaseInventory,
                edgeId === 'W1' && fact.generation !== null
              ),
            ]
          : []),
        ...(edgeId === 'W8' && (options.actor || offlineMove) && options.receipt
          ? [
              prepareWorkspaceDeletionTerminalAudit({
                coreDb,
                workspaceId,
                requestId: options.receipt.requestId,
                actorId: options.actor?.userId ?? 'openkit-operator',
                ...(offlineMove ? { rootLockId: offlineMove.rootLockId } : {}),
                revision: fact.revision + 1,
              }),
            ]
          : []),
      ],
      posting
    );
    if (edgeId === 'W1') invalidateWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId);
    if (edgeId === 'W1' && fact.generation !== null) {
      try {
        await reapPublishedWorkspacePredecessor(owner, freeze);
      } catch {
        // The committed W1 and retained inventory let maintenance retry after readers drain.
        console.warn('W1 predecessor retirement requires a retry.');
      }
    }
    return current(owner);
  } finally {
    releaseProjection();
  }
}

/** Verifies an existing generation through a read-only Workspace connection. */
export function preflightWorkspaceGeneration(owner: LifecycleOwner, readStoppedChat = false) {
  const db = openWorkspaceReadDb(owner.coreDb.dataRoot, owner.workspaceId);
  try {
    if (
      db.sqlite.pragma('quick_check', { simple: true }) !== 'ok' ||
      !db.sqlite.prepare('SELECT 1 FROM control_workspaces WHERE id = ?').get(owner.workspaceId)
    )
      throw workspaceLifecycleConflict('Workspace generation is unreadable.');
    return readStoppedChat ? stoppedChatAgentScopes(db.sqlite, owner.workspaceId) : [];
  } finally {
    db.sqlite.close();
  }
}

/** Reads the unsettled objects in the exact Workspace generation admitted by the caller. */
export function readWorkspaceDrainCensus(
  db: WorkspaceDb,
  coreDb?: CoreDb,
  readNativeEvidence?: ReadCheckpointNativeEvidence,
  phase: 'plan' | 'verify' = 'verify'
): string[] {
  const agents = workspaceAgentsToDrain(db.sqlite, db.workspaceId)
    .filter((agent) => phase === 'verify' || !agent.idle)
    .map((agent) => `agent:${agent.scopeKey}`);
  const children = db.db
    .all<{ child: string }>(sql`
    SELECT 'gate:' || request_id AS child FROM pending_requests WHERE state = 'pending'
    UNION ALL
    SELECT 'turn:' || id FROM control_turns WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling')
    UNION ALL
    SELECT 'item:' || id FROM control_product_entries WHERE kind = 'item' AND is_current = 1
      AND COALESCE(json_extract(read_metadata_json, '$.status'), '')
        NOT IN ('completed', 'failed', 'declined')
  `)
    .map((row) => row.child);
  return [
    ...children,
    ...agents,
    ...readWorkspaceTaskCensus(db, coreDb, readNativeEvidence),
  ].sort();
}

/** Counts the original runtime claims without adopting an unqualified cleanup timestamp as stop proof. */
function readWorkspaceRuntimeCensus(
  owner: LifecycleOwner,
  deleting: boolean
): { incarnations: string[]; liveSandboxes: string[]; volumes: string[] } {
  const { coreDb, workspaceId } = owner;
  const native = getControlStoreWorkerClient().readAdmittedNanoHost(coreDb.dataRoot, (sqlite) =>
    readSingleFileSnapshot(sqlite, () => ({
      incarnations: sqlite
        .prepare(
          'SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ? ORDER BY attempt_id'
        )
        .pluck()
        .all(workspaceId) as string[],
      liveSandboxes: drizzle(sqlite)
        .values<string[]>(sql`
          WITH sandbox_owners AS (
            SELECT sandbox.sandbox_runtime_id, session.workspace_id
            FROM sandbox_runtime_records sandbox JOIN worker_backend_sessions session
              ON session.sandbox_binding_ref = sandbox.sandbox_binding_ref
              AND session.runtime_target_id = sandbox.runtime_target_id
              AND session.origin_physical_epoch = sandbox.origin_physical_epoch
            UNION
            SELECT harness.sandbox_runtime_id, binding.workspace_id
            FROM harness_instance_records harness JOIN harness_handles binding
              ON binding.harness_instance_id = harness.harness_instance_id
          )
          SELECT sandbox_runtime_id FROM sandbox_runtime_records sandbox
          WHERE sandbox.lifecycle_state <> 'stopped' AND (NOT EXISTS (
            SELECT 1 FROM sandbox_owners o WHERE o.sandbox_runtime_id = sandbox.sandbox_runtime_id
          ) OR EXISTS (
            SELECT 1 FROM sandbox_owners o WHERE o.sandbox_runtime_id = sandbox.sandbox_runtime_id
              AND o.workspace_id = ${workspaceId}
          ))
          UNION
          SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id = ${workspaceId}
            AND (state <> 'cleaned' OR physical_cleaned_at IS NULL)
          ORDER BY 1
        `)
        .flat(),
      volumes: sqlite
        .prepare(
          deleting
            ? "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state <> 'purged' ORDER BY storage_ref"
            : "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id = ? AND state NOT IN ('idle', 'purged') ORDER BY storage_ref"
        )
        .pluck()
        .all(workspaceId) as string[],
    }))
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

/** Supplies current Workspace authority to the existing native Goal closeout preparation. */
export function planWorkspaceGoalStops(
  owner: LifecycleOwner,
  actor: Actor | undefined,
  db: WorkspaceDb
) {
  return prepareWorkspaceGoalStops(db, () => {
    if (!actor || !owner.store)
      throw workspaceLifecycleConflict('Workspace Goal stop authority is unavailable.');
    return {
      context: { actor },
      administrator: isCurrentDeploymentAdministrator(owner.coreDb, actor)
        ? requireCurrentDeploymentAdmin(owner.coreDb, actor)
        : null,
      resourcePolicy: owner.store.getWorkspaceResourceAccess(owner.workspaceId),
    };
  });
}

/** Builds existing native Goal cancellation and Pending denial tuples from the frozen selected generation. */
function planArchiveChildCommands(owner: LifecycleOwner, actor: Actor) {
  const { coreDb, workspaceId, store } = owner;
  if (!store) throw workspaceLifecycleConflict('Workspace child operations are unavailable.');
  const runtime = readWorkspaceRuntimeCensus(owner, false);
  const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
  try {
    const census = readWorkspaceDrainCensus(db, coreDb, undefined, 'plan');
    // A Turn interrupt can leave its AgentSession and Sandbox resident. U1 has no exact
    // stop command for those live objects. Let their owners settle before retrying W4.
    const unsupported = [
      ...census.filter((row) => !row.startsWith('gate:') && !row.startsWith('goal:')),
      ...runtime.liveSandboxes.map((id) => `sandbox:${id}`),
      ...runtime.volumes.map((id) => `volume:${id}`),
    ];
    if (unsupported.length)
      throw new OperationError(
        'workspace_lifecycle_conflict',
        'Workspace child census includes work without a scoped stop operation. Settle the listed work and retry workspace.archive.',
        409,
        {
          details: { children: unsupported },
        }
      );
    const pendingIds = census.filter((row) => row.startsWith('gate:')).map((row) => row.slice(5));
    const commands = prepareWorkspacePendingStops(db, actor, pendingIds).map((input) => ({
      operation: 'pending' as const,
      input,
    }));
    return { commands, goals: planWorkspaceGoalStops(owner, actor, db) };
  } finally {
    db.sqlite.close();
  }
}

/** Reads the Workspace drain census from an existing read-only Workspace root. */
export function readWorkspaceDrainCensusAtRoot(
  coreDb: CoreDb,
  dataRoot: string,
  workspaceId: string,
  readNativeEvidence?: ReadCheckpointNativeEvidence
): string[] {
  const db = openWorkspaceReadDb(dataRoot, workspaceId);
  try {
    return readWorkspaceDrainCensus(db, coreDb, readNativeEvidence);
  } finally {
    db.sqlite.close();
  }
}

/** Plans native Goal closeout tuples from an existing read-only Workspace root. */
export function planWorkspaceGoalStopsAtRoot(
  owner: LifecycleOwner,
  actor: Actor | undefined,
  dataRoot: string
) {
  const reader = openWorkspaceReadDb(dataRoot, owner.workspaceId);
  try {
    return planWorkspaceGoalStops(owner, actor, reader);
  } finally {
    reader.sqlite.close();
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
    const runtime = readWorkspaceRuntimeCensus(owner, false);
    if (runtime.incarnations.length || runtime.liveSandboxes.length || runtime.volumes.length)
      return fact;
    if (!owner.store || readBlockers({ ...owner, store: owner.store, operation: 'capture' }).length)
      return fact;
    await getControlStoreWorkerClient().checkpointWorkspaceForArchive(
      coreDb.dataRoot,
      workspaceId,
      freeze
    );
    if (readWorkspaceDrainCensusAtRoot(coreDb, coreDb.dataRoot, workspaceId).length) return fact;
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
  volumeRefs: z.array(z.string()).optional(),
  move: z
    .strictObject({ backupId: WorkspaceBackupIdSchema, receipt: WorkspaceMoveW1ReceiptSchema })
    .optional(),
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

function unprovedWorkspaceDeletionStorage(): never {
  throw new OperationError(
    'recovery_required',
    'Worker storage absence cannot be proved and the retained cleanup scope is unverified. Inspect with administration.cleanup-read. ' +
      'Repair ledger-read faults before retrying. worker-environment.purge is available only while the Workspace is Active and existing contributor and idle-storage checks pass. ' +
      'Use workspace.unarchive when eligible to reopen the Workspace. Other retained-target cleanup is unavailable until the after-v0.1.0 #817 lifecycle.',
    409
  );
}

/** Reads the admitted NanoHost ledger for live W8. Missing evidence refuses deletion. */
function readLiveWorkspaceDeletionVolumes(
  client: ReturnType<typeof getControlStoreWorkerClient>,
  dataRoot: string,
  workspaceId: string
): string[] {
  try {
    const evidence = client.readAdmittedNanoHost(dataRoot, (sqlite) =>
      readWorkspaceStorageCleanupCensus({ sqlite }, workspaceId)
    );
    if (evidence.state === 'ready' && evidence.value !== undefined) return evidence.value;
  } catch {
    // A ledger read fault leaves the cleanup scope unproved.
  }
  return unprovedWorkspaceDeletionStorage();
}

/** Verifies the final backup and retained closure before committing W8 and its audit receipt. */
export async function deleteArchived(
  owner: LifecycleOwner,
  freeze: WorkspaceFrozenAdmission,
  fact: Fact,
  actor: Actor | undefined,
  requestId: string,
  move?: { readonly backupId: string; readonly receipt: MoveW1Receipt }
) {
  const { coreDb, workspaceId, deletion } = owner;
  const { dataRoot } = coreDb;
  admitWorkspaceLifecycle(owner, actor);
  await reapPublishedWorkspacePredecessor(owner, freeze);
  if (!deletion || fact.generation === null)
    throw workspaceLifecycleConflict('Required Workspace deletion evidence is unavailable.');
  const sealed = listRecoveryExecutions(coreDb, workspaceId).filter(
    (entry) =>
      entry.purpose === 'move' && entry.state === 'finished' && entry.proof.result.moveTarget
  );
  if (move || sealed.length || deletion.offlineMove) {
    const capture = sealed.length === 1 ? sealed[0] : undefined;
    const target = capture?.proof.result.moveTarget;
    if (
      !move ||
      !capture ||
      !target ||
      capture.backup_id !== move.backupId ||
      capture.proof.result.currentRevision !== fact.revision ||
      !verifyMoveW1Receipt(move.receipt, target, workspaceId, capture.proof.capture.manifestDigest)
    )
      throw workspaceLifecycleConflict(
        'MOVE retirement requires the exact signed target W1 receipt.'
      );
  }
  const readLiveVolumes = () =>
    readLiveWorkspaceDeletionVolumes(getControlStoreWorkerClient(), dataRoot, workspaceId);
  const readVolumes = deletion.offlineMove?.readVolumeRefs ?? readLiveVolumes;
  const volumeRefs = await readVolumes();
  const assertSameVolumes = (current: string[]) => {
    if (current.length !== volumeRefs.length || current.some((ref, i) => ref !== volumeRefs[i]))
      unprovedWorkspaceDeletionStorage();
  };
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
  let capturedSource: { bytes: number; sha256: string } | undefined;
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
      sourceCaptured: (identity) => {
        capturedSource = identity;
      },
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
    volumeRefs,
    ...(move ? { move } : {}),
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
  if (!selected || !capturedSource)
    throw workspaceLifecycleConflict('Workspace deletion cut is unavailable.');
  await copyVerifiedFile({
    sourcePath: workspaceDbPath(dataRoot, workspaceId),
    expectedBytes: capturedSource.bytes,
    expectedSha256: capturedSource.sha256,
  });
  assertSameVolumes(await readVolumes());
  const deleted = await commitWorkspaceLifecycle(owner, freeze, 'W8', fact, {
    ...(actor ? { actor } : {}),
    ...(!deletion.offlineMove
      ? { currentAuthority: () => assertSameVolumes(readLiveVolumes()) }
      : {}),
    receipt: {
      command: 'workspace.lifecycle-delete',
      requestId,
      inputHash: `sha256:${sha256CanonicalJson({ revision: fact.revision })}`,
      result: JSON.stringify(result),
    },
  }).catch((error: unknown) => {
    if (
      error instanceof ControlStoreWorkerError &&
      error.code === 'precondition' &&
      error.commit === 'not-committed' &&
      !isCanonicalUserActive(coreDb, fact.ownerId)
    )
      throw new OperationError(
        'workspace_deletion_blocked',
        'Workspace deletion requires its original owner to remain active.',
        409
      );
    throw error;
  });
  return { deleted, ...result, cleaned: await reapDeletedWorkspace(owner) };
}

type SettleDeletedVolume = (workspaceId: string, storageRef: string) => Promise<boolean>;

/** Reaps the location and Volume scope bound by the matching W8 receipt. */
export async function reapDeletedWorkspace(
  owner: Pick<LifecycleOwner, 'coreDb' | 'workspaceId'>,
  settleVolume?: SettleDeletedVolume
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
      .all(
        workspaceId,
        `sha256:${sha256CanonicalJson({ revision: fact.revision - 1 })}`
      ) as string[];
    if (records.length !== 1) return false;
    const result = deletionResult.parse(JSON.parse(records[0]!));
    if (result.generation !== fact.generation) return false;
    let cleaned = true;
    try {
      const location = await inspectRetiredWorkspace(coreDb.dataRoot, workspaceId, result);
      if (location) {
        const identities = new Map(location.census.map((entry) => [entry.path, entry.identity]));
        identities.set(join(coreDb.dataRoot, 'workspaces'), location.collection);
        for (const entry of location.census) {
          const parent = identities.get(dirname(entry.path));
          if (!parent) throw workspaceLifecycleConflict('Workspace removal parent is unavailable.');
          await removeIdentifiedCanonicalEntry(entry, parent);
        }
        syncCanonicalDirectory(
          dirname(dirname(dirname(workspaceDbPath(coreDb.dataRoot, workspaceId))))
        );
      }
    } catch {
      cleaned = false;
    }
    const volumeRefs = result.volumeRefs ?? [];
    if (!volumeRefs.length) return cleaned;
    const client = getControlStoreWorkerClient();
    // The offline boot reaper can remove files without the Native owner. Its later admitted
    // maintenance pass still owes V5/V6, regardless of whether that tree survives.
    if (client.readAdmittedNanoHost(coreDb.dataRoot, () => true).state !== 'ready') return false;
    await client.harnessLifecycle(
      `server-owner:${serverStoragePath(coreDb.dataRoot, 'nanohost')}`,
      {
        kind: 'volume.wipe-deleted-workspace',
        workspaceId,
        volumeRefs,
        timestamp: new Date().toISOString(),
      }
    );
    if (settleVolume) {
      for (const storageRef of volumeRefs) {
        try {
          if (!(await settleVolume(workspaceId, storageRef))) cleaned = false;
        } catch {
          console.warn('W8 Volume owner requires cleanup retry.');
          cleaned = false;
        }
      }
    }
    return cleaned;
  } catch {
    console.warn('W8 cleanup owner could not complete its decision.');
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
  for (const workspaceId of await listPublishedWorkspacePredecessors(coreDb)) {
    const owner = { coreDb, workspaceId };
    try {
      await runWorkspaceLifecycleExclusive(owner, (freeze) =>
        reapPublishedWorkspacePredecessor(owner, freeze)
      );
    } catch {
      console.warn('W1 predecessor retirement requires a retry.');
    }
  }
}

/** Serializes topology changes with existing scope operations while ordinary admission is held closed. */
export async function runWorkspaceLifecycleExclusive<T>(
  owner: LifecycleOwner,
  execute: (freeze: WorkspaceFrozenAdmission) => Promise<T>
): Promise<T> {
  const { coreDb, workspaceId } = owner;
  return getControlStoreWorkerClient().runWorkspaceDeletionExclusive(
    coreDb.dataRoot,
    workspaceId,
    () => withWorkspaceLifecycleFreeze(owner, execute)
  );
}

/** Acquires the writer drain under the caller's existing Workspace topology lock. */
async function withWorkspaceLifecycleFreeze<T>(
  { coreDb, workspaceId }: LifecycleOwner,
  execute: (freeze: WorkspaceFrozenAdmission) => Promise<T>
): Promise<T> {
  const client = getControlStoreWorkerClient();
  const freeze = await client.tryFreezeWorkspaceAfterDrain(
    coreDb.dataRoot,
    workspaceId,
    async () => [],
    () => []
  );
  if (freeze.status !== 'frozen') throw workspaceLifecycleConflict('Workspace admission is busy.');
  try {
    return await execute(freeze);
  } finally {
    freeze.release();
  }
}

/** Acknowledges W4 and completes an immediately quiescent archive under the same freeze. */
export async function archiveWorkspace(owner: LifecycleOwner, actor: Actor, deleteAfter: boolean) {
  return withWorkerWorkspaceMembership(
    owner.coreDb,
    { mode: 'workspace', workspaceId: owner.workspaceId, memberUserIds: [actor.userId] },
    async () => {
      admitWorkspaceLifecycle(owner, actor);
      return runWorkspaceLifecycleExclusive(owner, async (freeze) => {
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
        const planned = planArchiveChildCommands(owner, actor);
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
        const goals = planned.commands.length
          ? planWorkspaceGoalStopsAtRoot(owner, actor, owner.coreDb.dataRoot)
          : planned.goals;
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
    }
  );
}

/** Reopens Archived or cancels a blocked archive after selecting the same readable generation. */
export async function unarchiveWorkspace(owner: LifecycleOwner, actor: Actor) {
  return withWorkerWorkspaceMembership(
    owner.coreDb,
    { mode: 'workspace', workspaceId: owner.workspaceId, memberUserIds: [actor.userId] },
    async () => {
      admitWorkspaceLifecycle(owner, actor);
      const command = 'workspace.lifecycle-unarchive' as const;
      const { workspaceId, store, coreDb } = owner;
      const delivery = await runWorkspaceLifecycleExclusive(owner, async (freeze) => {
        admitWorkspaceLifecycle(owner, actor);
        const fact = current(owner);
        const requestId = JSON.stringify([
          workspaceId,
          fact.generation,
          fact.revision - (fact.state === 'active' ? 1 : 0),
        ]);
        const result = JSON.stringify({
          workspaceId,
          generation: fact.generation,
          state: 'active',
        });
        const inputHash = sha256CanonicalJson({ requestId });
        if (fact.state === 'active') {
          if (readWorkspaceLifecycleReceipt(owner, command, requestId, inputHash) !== result)
            throw workspaceLifecycleConflict('Workspace must be archived or archiving.');
          return { requestId, agents: preflightWorkspaceGeneration(owner, true) };
        }
        if (fact.state !== 'archived' && fact.state !== 'archiving')
          throw workspaceLifecycleConflict('Workspace must be archived or archiving.');
        const agents = preflightWorkspaceGeneration(owner, fact.state === 'archived');
        if (fact.state === 'archived') {
          await commitWorkspaceLifecycle(owner, freeze, 'W6', fact, {
            actor,
            receipt: { command, requestId, inputHash, result },
          });
          return { requestId, agents };
        }
        await commitWorkspaceLifecycle(owner, freeze, 'W9', fact, { actor, deleteAfter: false });
        return null;
      });
      if (store && delivery) {
        for (const agent of delivery.agents) {
          const mayActivate = () =>
            authorizeWorkspace(coreDb, actor, workspaceId, {
              policyOperation: 'turn.run',
              mutating: true,
            });
          if (!mayActivate()) continue;
          try {
            await publishRetainedAgentStart(
              store,
              workspaceId,
              {
                scopeKey: agent.scopeKey,
                expectedRevision: agent.expectedRevision,
                actorId: actor.userId,
                requestId: `W6:${delivery.requestId}:${agent.threadId}`,
                timestamp: new Date().toISOString(),
              },
              () => {
                if (!mayActivate())
                  throw workspaceLifecycleConflict('Chat Agent admission changed.');
              }
            );
          } catch (error) {
            if (!(error instanceof OperationError || error instanceof ControlStoreWorkerError))
              throw error;
            // W6 is already committed. A refused delivery cannot undo or reactivate it.
          }
        }
      }
      return { workspaceId, state: 'active' as const };
    }
  );
}

/** Deletes an exact Archived generation or resumes reaping its terminal state. */
export async function deleteWorkspaceGeneration(
  owner: LifecycleOwner,
  actor: Actor,
  expectedRevision: number,
  requestId: string
) {
  const { coreDb, workspaceId } = owner;
  return withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId, memberUserIds: [actor.userId] },
    async () => {
      const authorize = () => {
        if (
          readWorkspaceLifecycle(coreDb.sqlite, workspaceId)?.state === 'deleted' &&
          hasWorkspaceDeletionRetryAuthority(coreDb, actor, workspaceId, {
            dataRoot: coreDb.dataRoot,
            requestId,
          })
        )
          return;
        admitWorkspaceLifecycle(owner, actor);
      };
      authorize();
      return getControlStoreWorkerClient().runWorkspaceDeletionExclusive(
        coreDb.dataRoot,
        workspaceId,
        async () => {
          authorize();
          const fact = current(owner);
          if (fact.state === 'active')
            throw workspaceLifecycleConflict(
              'Use workspace.archive with deleteAfter: true to delete an Active Workspace.'
            );
          const replay = readWorkspaceLifecycleReceipt(
            owner,
            'workspace.lifecycle-delete',
            requestId,
            `sha256:${sha256CanonicalJson({ revision: expectedRevision })}`
          );
          if (replay) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(replay);
            } catch {
              throw new OperationError(
                'idempotency_key_conflict',
                'Workspace request changed.',
                409
              );
            }
            const decoded = deletionResult.safeParse(parsed);
            if (
              !decoded.success ||
              decoded.data.move ||
              fact.state !== 'deleted' ||
              fact.revision !== expectedRevision + 1
            )
              throw new OperationError(
                'idempotency_key_conflict',
                'Workspace request changed.',
                409
              );
            // The Deleted gate stays closed while the exact receipt authorizes physical reaping.
            return {
              ...decoded.data,
              cleaned: await reapDeletedWorkspace(owner),
            };
          }
          if (fact.state === 'deleted')
            throw workspaceLifecycleConflict(
              'Retry the exact original workspace.delete request or inspect its retained backup and deletion closure.'
            );
          if (fact.state === 'archived')
            return withWorkspaceLifecycleFreeze(owner, (freeze) => {
              const frozen = current(owner);
              if (frozen.state !== 'archived' || frozen.revision !== expectedRevision)
                throw workspaceLifecycleConflict(
                  'Delete requires the current Archived Workspace revision.'
                );
              return deleteArchived(owner, freeze, frozen, actor, requestId);
            });
          if (fact.state === 'archiving')
            throw workspaceLifecycleConflict(
              'Wait for archive to complete or use workspace.unarchive to return to Active.'
            );
          throw workspaceLifecycleConflict(
            'Delete requires the current Archived Workspace revision.'
          );
        }
      );
    }
  );
}

/** Rejoins durable Workspace work in the existing recovery and maintenance pass. */
export async function reconcileWorkspaceLifecycles(
  coreDb: CoreDb,
  store: FsStore,
  interruptTurn?: (turnId: string) => Promise<void>,
  settleVolume?: SettleDeletedVolume
): Promise<void> {
  const lifecycleWorkspaces = coreDb.sqlite
    .prepare(
      `SELECT workspace_id FROM workspace_registry
     WHERE status = 'active' AND (
       lifecycle_state IN ('archiving', 'restoring', 'deleted')
       OR (lifecycle_state = 'archived' AND delete_after = 1))
     ORDER BY workspace_id`
    )
    .pluck()
    .all() as string[];
  const workspaces = new Set([
    ...lifecycleWorkspaces,
    ...(await listPublishedWorkspacePredecessors(coreDb)),
  ]);
  for (const workspaceId of workspaces) {
    const owner = { coreDb, store, workspaceId };
    try {
      const stillArchiving = await getControlStoreWorkerClient().runWorkspaceDeletionExclusive(
        coreDb.dataRoot,
        workspaceId,
        async () => {
          if (current(owner).state === 'deleted') {
            await reapDeletedWorkspace(owner, settleVolume);
            return false;
          }
          return withWorkspaceLifecycleFreeze(owner, async (freeze) => {
            const fact = current(owner);
            await reapPublishedWorkspacePredecessor(owner, freeze);
            if (fact.state === 'archiving')
              return (await finishArchive(owner, freeze, fact)).state === 'archiving';
            if (fact.state === 'restoring') {
              const inventory = readWorkspaceRestoreInventory(owner);
              if (inventory) {
                if (inventory.predecessor !== fact.generation)
                  throw workspaceLifecycleConflict('Workspace restore predecessor changed.');
                if (
                  readWorkspaceLifecycleReceipt(
                    owner,
                    'workspace.backup-restore',
                    inventory.requestId,
                    inventory.inputHash
                  )
                )
                  return false;
                if (inventory.deadline > Date.now()) return false;
              }
              if (
                !inventory &&
                fact.generation === null &&
                isWorkspaceInitializationPending(getControlStoreWorkerClient(), coreDb.dataRoot)
              )
                return false;
              if (fact.generation !== null) preflightWorkspaceGeneration(owner);
              if (inventory) await reapRestoreInventory(coreDb.dataRoot, inventory, false);
              await commitWorkspaceLifecycle(
                owner,
                freeze,
                fact.generation === null ? 'W3' : 'W2',
                fact,
                {
                  ...(inventory ? { releaseInventory: inventory } : {}),
                  ...(inventory && fact.generation === null
                    ? {
                        receipt: {
                          command: 'workspace.backup-restore' as const,
                          requestId: inventory.requestId,
                          inputHash: inventory.inputHash,
                          result: JSON.stringify({ refusal: 'recovery-required' }),
                        },
                      }
                    : {}),
                }
              );
            }
            return false;
          });
        }
      );
      if (stillArchiving && interruptTurn) {
        const db = openWorkspaceReadDb(coreDb.dataRoot, workspaceId);
        let turns: string[];
        try {
          turns = db.db
            .all<{ id: string }>(
              sql`SELECT id FROM control_turns WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling') ORDER BY id`
            )
            .map((row) => row.id);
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

export * from './workspace-port.js';
