import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceConfigSchema } from '@openkit/config-schema';
import {
  type ActorRef,
  type ArtifactVersionRecord,
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  type Item,
  isEntityId,
  isRecoveryRewritableTurnStatus,
  isSealedTurnTerminal,
  KnowledgeBaseIdSchema,
  type PolicyDocumentV1,
  RequestIdSchema,
  readRetainedV1,
  type Thread,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceExportIdSchema,
  WorkspaceIdSchema,
  WorkspaceKindSchema,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  WorkspaceBackupIdSchema,
  type WorkspaceInvitation,
  WorkspaceInvitationSchema,
  type WorkspaceMember,
  WorkspaceMemberSchema,
  type WorkspaceRegistryStatus,
} from '@openkit/protocol/retained';
import { readCanonicalTextFile, writeCanonicalFileAtomic } from '@openkit/storage';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import { resolveSessionDeploymentAdminTokenIdInTx } from '../auth/identity-tx.js';
import { evaluateThreadVisibility } from '../auth/policy-port.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
} from '../auth/workspace-membership-context.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { endRequestsOfMember, memberRequestEffects } from '../runtime/gate-membership.js';
import { isUnfinished } from '../runtime/gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from '../runtime/gate-records.js';
import {
  decodeEventBody,
  decodeItemBody,
  type FileBackedEntry,
  listThreadRows,
  listTurnItems,
  listTurnRows,
  type RetainedTurnEvent,
  readThreadRow,
  type TurnMetadata,
} from '../runtime/history-records.js';
import { isEndedTurn } from '../runtime/history-turns.js';
import type { StoredTurnObservation } from '../runtime/turn-observations.js';
import { isTerminalWorkerTurnStage } from '../runtime/worker-stage.js';
import {
  archiveWorkEffects,
  countUnfinishedWorkInTx,
  settleRestoredWork,
  settleWorkspaceWork,
} from '../runtime/workspace-drain.js';
import { lightAppsRoot } from '../storage/app-db.js';
import {
  listArtifactVersions,
  listCurrentArtifacts,
} from '../storage/artifacts/artifact-version-records.js';
import {
  CONTENT_BODY_LIMITS,
  ContentBodySchema,
  contentMount,
  readInlineContentBody,
} from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  defineOwnerStorageOperations,
  type EarlierRequest,
  onlyReceiptTells,
  type SealedStorageOperationBundle,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
  type StorageWriteSpec,
  type StorageWriteTx,
  type StoredIdempotencyReceipt,
  storageIdempotencyKey,
} from '../storage/core-write-operation-table.js';
import {
  ensureWorkspaceLayout,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceProductStatus,
  workspaceRestorePredecessorDir,
} from '../storage/fs-layout.js';
import { readImmutableContentBytes } from '../storage/immutable-content-read.js';
import { goalState, readAgent, readGoal } from '../storage/lifecycle-bindings-agents.js';
import {
  GATE_BINDING,
  ITEM_BINDING,
  SELECT_STORED_ITEM_COLUMNS,
  type StoredGateRow,
  type StoredItemRow,
} from '../storage/lifecycle-bindings-history.js';
import {
  isReservedPersonalWorkspaceInTx,
  type WorkspaceEdgeEvidence,
  type WorkspaceLifecycleState,
} from '../storage/lifecycle-bindings-workspace.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import {
  type RestoredWorkspaceInvitationSeed,
  type RestoredWorkspaceMemberSeed,
  readWorkspaceLegalHoldIdsInGenerationReadOnly,
  readWorkspaceMemberStatusInGenerationReadOnly,
  snapshotSqliteToPortableCopy,
  stageNewWorkspaceGeneration,
  stageRestoredWorkspaceGeneration,
  verifyExistingWorkspaceGeneration,
  verifyPortableSqliteIntegrity,
  withReadOnlySqliteInWorker,
  withReadOnlyTxInWorker,
} from '../storage/migrate.js';
import {
  type RecurringPortableHistory,
  readRecurringPortableHistory,
} from '../storage/recurring-portable-history.js';
import {
  type ExpiredOccurrenceRange,
  ExpiredOccurrenceRangeSchema,
  type RecurringOccurrence,
  readRecurringOccurrence,
  readRecurringSchedule,
} from '../storage/recurring-records.js';
import {
  StoredArtifactV1Schema,
  StoredWorkspaceV1Schema,
  TurnStateSchema,
} from '../storage/retained-work-metadata-v1.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
} from '../storage/storage-caller.js';
import { sealWorkspaceVaultInTx } from '../storage/vault-derived-native.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from '../storage/work-observation-collection.js';
import { readWorkerCheckpointInTx } from '../storage/worker-checkpoint-storage-ops.js';
import {
  ServerWorkspaceBackupPurposeSchema,
  verifyServerWorkspaceBackupSealSync,
} from '../storage/workspace-backup-bundle.js';
import type {
  WorkspaceProductProjectionInput,
  WorkspaceProductProjectionResult,
  WorkspaceProjectionArtifactOriginInput,
} from '../storage/workspace-file-records.js';
import {
  coreTarget,
  nanohostTarget,
  workspaceTargetOperations,
} from '../storage/workspace-target.js';
import {
  createWorkspaceDeletionClosureOffMain,
  existingWorkspaceDeletionClosureRoot,
  verifyWorkspaceDeletionClosure,
  workspaceDeletionClosureRoot,
} from '../workspace-deletion-evidence.js';

const WORKSPACE_INVITATION_DEFAULT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

/** Non-content Core registry lifecycle facts returned by `workspace.core.registry-read`. */
export interface CoreWorkspaceRegistryRecord {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly status: WorkspaceRegistryStatus;
  readonly lifecycleState: 'active' | 'archiving' | 'archived' | 'restoring' | 'deleted';
  readonly activeDbGeneration: number | null;
  readonly deleteAfter: boolean;
  readonly registryRevision: number;
}

/** One deleted Workspace row paired with its committed W8 or W3 terminal original for off-Main victim reaping. */
export type DeletedWorkspaceVictim =
  | {
      readonly kind: 'w8';
      readonly workspaceId: string;
      readonly retiredGeneration: number;
      readonly finalBackupId: string;
      readonly finalManifestDigest: string;
      readonly closureId: string;
      readonly closureDigest: string;
    }
  | { readonly kind: 'w3'; readonly workspaceId: string }
  | { readonly kind: 'hold'; readonly workspaceId: string; readonly reason: string };

/** Closed query union for off-Main Core Workspace registry reads. */
export type CoreWorkspaceRegistryQuery =
  | { readonly kind: 'registry'; readonly workspaceId: string }
  | { readonly kind: 'personal-workspace'; readonly userId: string }
  | { readonly kind: 'active-list' }
  | { readonly kind: 'restoring-list' }
  | { readonly kind: 'archiving-list' }
  | { readonly kind: 'delete-after-list' }
  | { readonly kind: 'deleted-list' }
  | { readonly kind: 'deleted-victims' }
  | { readonly kind: 'email-lookup'; readonly email: string }
  | { readonly kind: 'nanohost-status' };

/** Result union for `workspace.core.registry-read`. */
export type CoreWorkspaceRegistryReadResult =
  | { readonly kind: 'registry'; readonly record: CoreWorkspaceRegistryRecord | null }
  | { readonly kind: 'personal-workspace'; readonly workspaceId: string; readonly bound: boolean }
  | { readonly kind: 'active-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
  | { readonly kind: 'restoring-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
  | { readonly kind: 'archiving-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
  | { readonly kind: 'delete-after-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
  | { readonly kind: 'deleted-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
  | { readonly kind: 'deleted-victims'; readonly victims: readonly DeletedWorkspaceVictim[] }
  | { readonly kind: 'email-lookup'; readonly userId: string | null; readonly active: boolean }
  | {
      readonly kind: 'nanohost-status';
      readonly status: 'never-created' | 'present' | 'unavailable';
    };

const EMPTY_PROJECTION_POLICY_DOCUMENT: PolicyDocumentV1 = {
  schemaVersion: 1,
  statements: [],
};

const LIFECYCLE_STATE_FROM_COLUMN: Readonly<
  Record<CoreWorkspaceRegistryRecord['lifecycleState'], WorkspaceLifecycleState>
> = Object.freeze({
  restoring: 'Restoring',
  active: 'Active',
  archiving: 'Archiving',
  archived: 'Archived',
  deleted: 'Deleted',
});

interface RawWorkspaceRegistryRow {
  readonly workspace_id: string;
  readonly owner_user_id: string;
  readonly status: WorkspaceRegistryStatus;
  readonly lifecycle_state: CoreWorkspaceRegistryRecord['lifecycleState'];
  readonly active_db_generation: number | null;
  readonly delete_after: number;
  readonly revision: number;
}

function projectRegistryRow(row: RawWorkspaceRegistryRow): CoreWorkspaceRegistryRecord {
  return {
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    status: row.status,
    lifecycleState: row.lifecycle_state,
    activeDbGeneration: row.active_db_generation,
    deleteAfter: row.delete_after === 1,
    registryRevision: row.revision,
  };
}

function readRegistryRow(
  tx: StorageReadTx,
  workspaceId: string
): RawWorkspaceRegistryRow | undefined {
  return tx.get<RawWorkspaceRegistryRow>(
    `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
     FROM workspace_registry WHERE workspace_id = ?`,
    workspaceId
  );
}

function resolvePersonalWorkspaceTargetInTx(
  tx: StorageReadTx,
  userId: string
): { readonly workspaceId: string; readonly bound: boolean } {
  const row = tx.get<{ readonly personal_workspace_id: string | null }>(
    'SELECT personal_workspace_id FROM users WHERE id = ?',
    userId
  );
  if (row?.personal_workspace_id) {
    return { workspaceId: WorkspaceIdSchema.parse(row.personal_workspace_id), bound: true };
  }
  const primary = WorkspaceIdSchema.parse(deriveEntityId('ws', ['quick_chat', userId]));
  const primaryRow = readRegistryRow(tx, primary);
  if (!primaryRow || primaryRow.lifecycle_state !== 'deleted') {
    return { workspaceId: primary, bound: false };
  }
  for (let attempt = 1; attempt <= 64; attempt += 1) {
    const candidate = WorkspaceIdSchema.parse(
      deriveEntityId('ws', ['quick_chat', userId, `attempt:${attempt}`])
    );
    const candidateRow = readRegistryRow(tx, candidate);
    if (!candidateRow || candidateRow.lifecycle_state !== 'deleted') {
      return { workspaceId: candidate, bound: false };
    }
  }
  return { workspaceId: primary, bound: false };
}

function nanoHostStoreStatusInCoreTx(
  tx: StorageReadTx,
  dataRoot: string
): 'never-created' | 'present' | 'unavailable' {
  const hostDbPath = nanohostTarget(dataRoot).dbPath;
  const recorded =
    tx.get<{ readonly ok: number }>(
      'SELECT 1 AS ok FROM server_settings WHERE key = ? LIMIT 1',
      'storage.server-owner:nanohost'
    ) !== undefined;
  if (existsSync(hostDbPath)) {
    try {
      return statSync(hostDbPath).size > 0 ? 'present' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
  if (
    recorded ||
    existsSync(`${hostDbPath}-wal`) ||
    existsSync(`${hostDbPath}-shm`) ||
    existsSync(`${hostDbPath}-journal`)
  ) {
    return 'unavailable';
  }
  return 'never-created';
}

const archiveStartKey = (workspaceId: string, revision: number) =>
  `workspace-w4:${workspaceId}:${revision}`;

const ArchiveIntent = z.object({
  object: z.literal('Workspace'),
  subjectId: WorkspaceIdSchema,
  edgeId: z.literal('W4'),
  nextState: z.literal('Archiving'),
  command: z.literal('workspace.archive'),
  requestId: RequestIdSchema,
  actor: z.object({ kind: z.literal('user'), id: UserIdSchema }),
  inputHash: z.string(),
  fromGeneration: z.number().int().positive(),
  toGeneration: z.number().int().positive(),
  fromRevision: z.number().int().positive(),
  toRevision: z.number().int().positive(),
  deleteAfter: z.boolean(),
});
function archiveStart(tx: StorageReadTx, row: RawWorkspaceRegistryRow) {
  const start = readArchiveOriginal(tx, row.workspace_id, row.revision, row.active_db_generation);
  if (start.deleteAfter !== (row.delete_after === 1))
    throw refusal('recovery_required', 'workspace-archive-delete-after', 'execute');
  return start;
}
function readArchiveOriginal(
  tx: StorageReadTx,
  workspaceId: string,
  revision: number,
  generation: number | null
) {
  const originalKey = archiveStartKey(workspaceId, revision - 1);
  const stored = tx.get<{ intent: string; requestId: string | null }>(
    `SELECT intent_json AS intent,request_id AS requestId FROM lifecycle_original_commits WHERE original_key=? AND object_name='Workspace' AND owner_module='Workspace' AND edge_id='W4' AND committed_state='Archiving'`,
    originalKey
  );
  const intent = stored && ArchiveIntent.safeParse(JSON.parse(stored.intent));
  if (
    !intent?.success ||
    intent.data.subjectId !== workspaceId ||
    intent.data.fromGeneration !== generation ||
    intent.data.toGeneration !== generation ||
    intent.data.fromRevision !== revision - 1 ||
    intent.data.toRevision !== revision ||
    intent.data.requestId !== stored?.requestId ||
    intent.data.inputHash !== archiveDigest(workspaceId, intent.data.deleteAfter)
  )
    throw refusal('recovery_required', 'workspace-archive-origin', 'execute');
  return { ...intent.data, originalKey };
}
function archiveDigest(workspaceId: string, deleteAfter: boolean) {
  return `sha256:${sha256CanonicalJson({ workspaceId, deleteAfter })}`;
}
interface DrainInput {
  checkedAt?: number;
  workspaceId: string;
  revision: number;
  caller: StorageCaller;
}
function archiveDrain(ctx: StorageReadContext, input: DrainInput) {
  const core = ctx.coreTx;
  const { workspaceId } = input;
  const row = core && readRegistryRow(core, workspaceId);
  if (
    !core ||
    !row ||
    row.lifecycle_state !== 'archiving' ||
    row.revision !== input.revision ||
    row.active_db_generation !== ctx.generation
  )
    throw refusal('revision_conflict', 'workspace-drain-revision', 'execute');
  const start = archiveStart(core, row);
  const owner = { kind: 'workspace' as const, workspaceId };
  const contentRoot = contentMount(
    requireWorkerDataRoot(ctx.dataRoot, 'workspace-drain-root'),
    owner
  ).root;
  return {
    reader: { tx: ctx.tx, owner, contentRoot },
    drain: {
      workspaceId,
      actorUserId: start.actor.id,
      reason: 'workspace-archived' as const,
      checkedAt: input.checkedAt ?? 0,
    },
    requestId: start.requestId,
  };
}

function liveHostingCount(
  tx: StorageReadTx,
  dataRoot: string,
  workspaceId: string,
  generation: number
) {
  const status = nanoHostStoreStatusInCoreTx(tx, dataRoot);
  if (status === 'never-created') return 0;
  if (status === 'unavailable')
    throw refusal('recovery_required', 'workspace-archive-host-unavailable', 'execute');
  try {
    return withReadOnlyTxInWorker(nanohostTarget(dataRoot).dbPath, (host) =>
      countUnfinishedHostingInTx(host, workspaceId, generation)
    );
  } catch {
    throw refusal('recovery_required', 'workspace-archive-host-read', 'execute');
  }
}

function countActiveUnsettledWorkForCaptureInTx(tx: StorageReadTx, workspaceId: string): number {
  let count = 0;
  for (const row of tx.all<{ threadId: string; workspaceId: string; scopes: string }>(
    `SELECT id AS threadId, workspace_id AS workspaceId, agent_scopes_json AS scopes
     FROM control_threads WHERE agent_scopes_json <> '{}'`
  )) {
    if (row.workspaceId !== workspaceId) {
      throw refusal('recovery_required', 'workspace-backup-agent-scope', 'read');
    }
    const scopes: unknown = JSON.parse(row.scopes);
    if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) {
      throw refusal('recovery_required', 'workspace-backup-agent-scopes', 'read');
    }
    for (const scopeKey of Object.keys(scopes)) {
      const agent = readAgent(tx, { scopeKey, threadId: row.threadId });
      if (!agent || agent.fact.workspaceId !== workspaceId) {
        throw refusal('recovery_required', 'workspace-backup-agent-row', 'read');
      }
      if (agent.fact.state === 'Stopping' || agent.fact.active_turn_id !== null) {
        count += 1;
      }
    }
  }
  for (const { goalId } of tx.all<{ goalId: string }>('SELECT goal_id AS goalId FROM goals')) {
    const goal = readGoal(tx, { workspaceId, goalId });
    if (!goal) {
      throw refusal('recovery_required', 'workspace-backup-goal-row', 'read');
    }
    const st = goalState(goal);
    if (st === 'Active' || st === 'Stopping') {
      count += 1;
    }
  }
  const taskStateSchema = z.enum([
    'Blocked',
    'Active',
    'Stopping',
    'Completed',
    'Failed',
    'Cancelled',
  ]);
  for (const { threadId, entries } of tx.all<{ threadId: string; entries: string }>(
    `SELECT id AS threadId, task_instances_json AS entries
     FROM control_threads WHERE task_instances_json <> '{}'`
  )) {
    const tasks = z
      .record(
        z.string(),
        z.object({
          taskId: z.string(),
          workspaceId: z.string(),
          threadId: z.string(),
          state: taskStateSchema,
          cleanup_unresolved: z.boolean(),
        })
      )
      .parse(JSON.parse(entries));
    for (const [id, task] of Object.entries(tasks)) {
      if (task.taskId !== id || task.threadId !== threadId || task.workspaceId !== workspaceId) {
        throw refusal('recovery_required', 'workspace-backup-task-row', 'read');
      }
      if (task.cleanup_unresolved || task.state === 'Active' || task.state === 'Stopping') {
        count += 1;
      }
    }
  }
  for (const { status, n } of tx.all<{ status: string; n: number }>(
    'SELECT status, count(*) AS n FROM control_turns GROUP BY status'
  )) {
    if (!isEndedTurn(TurnStateSchema.parse(status))) count += n;
  }
  for (const gate of tx.all<StoredGateRow>(`SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests`)) {
    if (gate.workspace_id !== workspaceId) {
      throw refusal('recovery_required', 'workspace-backup-gate-row', 'read');
    }
    if (
      GATE_BINDING.decodeState(gate) === 'Pending' ||
      isUnfinished(gate) ||
      (gate.claim === 'unclaimed' && gate.disposition === null)
    ) {
      count += 1;
    }
  }
  for (const item of tx.all<StoredItemRow>(
    `SELECT ${SELECT_STORED_ITEM_COLUMNS} FROM control_product_entries WHERE kind='item' AND is_current=1`
  )) {
    if (ITEM_BINDING.decodeState(item) === 'Open') count += 1;
  }
  for (const { threadId, turnId, checkpointId } of tx.all<{
    threadId: string;
    turnId: string;
    checkpointId: string;
  }>(
    'SELECT thread_id AS threadId, turn_id AS turnId, checkpoint_id AS checkpointId FROM worker_turn_checkpoints'
  )) {
    const checkpoint = readWorkerCheckpointInTx(tx, workspaceId, threadId, turnId);
    if (!checkpoint || checkpoint.checkpointId !== checkpointId) {
      throw refusal('recovery_required', 'workspace-backup-checkpoint-row', 'read');
    }
    if (!isTerminalWorkerTurnStage(checkpoint.stage)) count += 1;
  }
  const openExecs = tx.get<{ n: number }>(
    `SELECT count(*) AS n FROM control_executions WHERE phase IS NOT 'closed'`
  );
  if (!openExecs) {
    throw refusal('recovery_required', 'workspace-backup-executions-census', 'read');
  }
  return count + openExecs.n;
}

function countUnfinishedHostingInTx(
  tx: StorageReadTx,
  workspaceId: string,
  generation: number
): number {
  // J2 disposes a member. Only S12/S13 stop its incarnation; neither proof implies the other.
  // A backend session is a continuation reference and is not a live claim.
  const row = tx.get<{ count: number }>(
    `SELECT
    (SELECT count(*) FROM sandbox_participants p
     LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
     WHERE p.workspace_id=? AND p.db_generation=?
       AND (p.state IS NOT 'disposed' OR s.lifecycle_state IS NOT 'stopped')) +
    (SELECT count(*) FROM worker_storage_bindings
     WHERE workspace_id=? AND state='purge-pending') +
    -- V1 can reserve the Sandbox before the first participant joins.
    (SELECT count(*) FROM worker_storage_bindings v
     LEFT JOIN sandbox_runtime_records s ON s.sandbox_binding_ref=v.current_sandbox_binding_ref
       AND s.runtime_target_id=v.runtime_target_id
     WHERE v.workspace_id=? AND v.current_sandbox_binding_ref IS NOT NULL
       AND s.lifecycle_state IS NOT 'stopped') AS count`,
    workspaceId,
    generation,
    workspaceId,
    workspaceId
  );
  if (!row) throw refusal('recovery_required', 'workspace-hosting-census', 'read');
  return row.count;
}

/** Scans canonical `artifacts/<id>/artifact.json` metadata off-Main when no caller list is passed. */
function scanWorkspaceArtifactOrigins(
  workspaceRoot: string
): WorkspaceProjectionArtifactOriginInput[] {
  const artifactsRoot = join(workspaceRoot, 'artifacts');
  if (!existsSync(artifactsRoot)) return [];
  const entries = readdirSync(artifactsRoot, { withFileTypes: true });
  const origins: WorkspaceProjectionArtifactOriginInput[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const headPath = join(artifactsRoot, entry.name, 'artifact.json');
    if (!existsSync(headPath)) continue;
    try {
      const parsed = StoredArtifactV1Schema.parse(JSON.parse(readCanonicalTextFile(headPath)));
      origins.push({
        id: parsed.id,
        originKind: parsed.origin.kind,
        threadId: parsed.threadId,
        turnId: parsed.turnId,
        originThreadId: parsed.origin.kind === 'turn-output' ? parsed.origin.threadId : null,
        originTurnId: parsed.origin.kind === 'turn-output' ? parsed.origin.turnId : null,
        updatedAt: parsed.updatedAt,
        summary: parsed.summary,
      });
    } catch {
      // Malformed/uncommitted artifact metadata is excluded from summary counts; direct reads fail closed.
    }
  }
  return origins;
}

function writeWorkspaceConfigFile(configPath: string, config: unknown): void {
  const validated = WorkspaceConfigSchema.parse(config);
  const text = `${JSON.stringify(validated, null, 2)}\n`;
  writeCanonicalFileAtomic(
    configPath,
    text,
    Buffer.byteLength(text),
    undefined,
    undefined,
    'replace'
  );
}

function insertBoundedTop<T>(
  list: T[],
  candidate: T,
  limit: number,
  compare: (left: T, right: T) => number
): void {
  let index = list.length;
  for (let i = 0; i < list.length; i += 1) {
    if (compare(candidate, list[i]!) < 0) {
      index = i;
      break;
    }
  }
  if (index >= limit) return;
  list.splice(index, 0, candidate);
  if (list.length > limit) list.length = limit;
}

/** Evaluates Workspace metadata, list counts, or viewer-filtered read/dashboard projections strictly inside `ctx.tx`. */
function projectWorkspaceInTx(
  tx: StorageReadTx,
  dataRoot: string,
  input: WorkspaceProductProjectionInput,
  reviewArtifactIds: ReadonlySet<string>
): WorkspaceProductProjectionResult {
  const { workspaceId, mode } = input;
  const wsRow = tx.get<{ readonly schemaVersion: unknown; readonly record_json: string }>(
    'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
    workspaceId
  );
  if (!wsRow) return { kind: 'missing' };
  const rawRecord = readRetainedV1(
    wsRow,
    () => JSON.parse(wsRow.record_json) as Record<string, unknown>
  );
  const parsedSystem = StoredWorkspaceV1Schema.parse(rawRecord);
  const { schemaVersion: _schemaVersion, ...system } = parsedSystem;
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
  const rawConfigText = readCanonicalTextFile(configPath);
  const config = WorkspaceConfigSchema.parse(parseJsoncObject(rawConfigText, configPath));
  const metadata = {
    ...system,
    status:
      input.lifecycleState !== undefined
        ? input.lifecycleState === 'archived'
          ? ('archived' as const)
          : ('active' as const)
        : workspaceProductStatus(workspaceRoot, workspaceId),
    name: config.workspace.name,
  };
  if (mode === 'metadata') {
    return { kind: 'ready', metadata };
  }
  if (mode === 'list') {
    const countRow = tx.get<{ readonly count: number }>(
      'SELECT COUNT(*) AS count FROM control_threads WHERE workspace_id = ?',
      workspaceId
    );
    const totalArtifactCount = scanWorkspaceArtifactOrigins(workspaceRoot).filter(
      (artifact) => !reviewArtifactIds.has(artifact.id)
    ).length;
    return {
      kind: 'ready',
      metadata,
      totalThreadCount: countRow?.count ?? 0,
      totalArtifactCount,
    };
  }
  const viewer = input.viewer;
  if (!viewer) {
    throw refusal('invalid_request', 'product-projection-viewer', 'read');
  }
  const owner = { kind: 'workspace' as const, workspaceId };
  const mount = contentMount(dataRoot, owner);
  const authoredPolicy = config.workspace.policy?.mediation ?? EMPTY_PROJECTION_POLICY_DOCUMENT;
  const failClosedAllThreads =
    viewer.policyUnavailable === true ||
    (viewer.policy === null && viewer.hasPolicyProjection && authoredPolicy.statements.length > 0);
  const effectivePolicy: PolicyDocumentV1 =
    viewer.policy !== null ? viewer.policy : EMPTY_PROJECTION_POLICY_DOCUMENT;
  const personalWorkspaceId = metadata.kind === 'personal' ? viewer.personalWorkspaceId : undefined;
  const threadCache = new Map<string, Thread>();
  const getThreadInSnapshot = (targetWorkspaceId: string, threadId: string): Thread => {
    if (targetWorkspaceId !== workspaceId) {
      throw refusal('not_found', 'projection-thread-scope', 'read');
    }
    const cached = threadCache.get(threadId);
    if (cached) return cached;
    const found = readThreadRow(tx, owner, threadId);
    if (!found) throw refusal('not_found', 'projection-thread-missing', 'read');
    threadCache.set(threadId, found.thread);
    return found.thread;
  };

  const artifactOrigins = viewer.artifactOrigins ?? scanWorkspaceArtifactOrigins(workspaceRoot);
  const referencedArtifactThreadIds = new Set<string>();
  for (const artifact of artifactOrigins) {
    if (
      artifact.originKind === 'turn-output' &&
      artifact.originThreadId &&
      artifact.threadId === artifact.originThreadId &&
      artifact.turnId === artifact.originTurnId &&
      !reviewArtifactIds.has(artifact.id)
    ) {
      referencedArtifactThreadIds.add(artifact.originThreadId);
    }
  }
  const visibleArtifactThreadIds = new Set<string>();

  type Ranked<T> = {
    readonly primaryTs: string;
    readonly threadUpdatedAt: string;
    readonly threadId: string;
    readonly tieIndex: number;
    readonly value: T;
  };
  const compareRanked = <T>(left: Ranked<T>, right: Ranked<T>): number =>
    compareCodeUnits(right.primaryTs, left.primaryTs) ||
    compareCodeUnits(right.threadUpdatedAt, left.threadUpdatedAt) ||
    compareCodeUnits(left.threadId, right.threadId) ||
    left.tieIndex - right.tieIndex;

  const recentThreads: Thread[] = [];
  const activeWork: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly status: ReturnType<typeof listTurnRows>[number]['turn']['status'];
    readonly agentId: string | null;
    readonly summary: string | null;
    readonly updatedAt: string;
  }>[] = [];
  const recentCompletions: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly turnId: string;
    readonly completedAt: string;
    readonly artifactCount: number;
    readonly summary: string | null;
  }>[] = [];
  const attentionNeeded: Ranked<{
    readonly threadId: string;
    readonly title: string;
    readonly turnId: string;
    readonly kind: 'approval' | 'question' | 'failed' | 'interrupted' | 'cancelled';
    readonly itemId: string | null;
    readonly summary: string;
    readonly updatedAt: string;
  }>[] = [];

  const artifactsByThreadId = new Map<string, WorkspaceProjectionArtifactOriginInput[]>();
  if (mode === 'dashboard') {
    for (const artifact of artifactOrigins) {
      if (
        artifact.originKind === 'turn-output' &&
        artifact.originThreadId &&
        artifact.threadId === artifact.originThreadId &&
        artifact.turnId === artifact.originTurnId &&
        !reviewArtifactIds.has(artifact.id)
      ) {
        const list = artifactsByThreadId.get(artifact.originThreadId) ?? [];
        list.push(artifact);
        artifactsByThreadId.set(artifact.originThreadId, list);
      }
    }
  }

  const selectNewestOrigin = (
    list: readonly WorkspaceProjectionArtifactOriginInput[]
  ): WorkspaceProjectionArtifactOriginInput | null => {
    let newest: WorkspaceProjectionArtifactOriginInput | null = null;
    for (const item of list) {
      if (newest === null || compareCodeUnits(item.updatedAt, newest.updatedAt) > 0) {
        newest = item;
      }
    }
    return newest;
  };

  let visibleThreadCount = 0;
  if (!failClosedAllThreads) {
    let afterThreadId = '';
    for (;;) {
      const threadRows = listThreadRows(tx, owner, afterThreadId, 128);
      if (threadRows.length === 0) break;
      afterThreadId = threadRows.at(-1)!.thread.id;
      for (const { thread } of threadRows) {
        if (thread.parentThreadId) threadCache.set(thread.id, thread);
        const visible = evaluateThreadVisibility({
          thread,
          workspaceId,
          userId: viewer.userId,
          administratorEligible: viewer.administratorEligible,
          personalWorkspaceId,
          policy: effectivePolicy,
          operation: 'thread.read',
          getThread: getThreadInSnapshot,
        });
        if (!visible) continue;
        visibleThreadCount += 1;
        if (referencedArtifactThreadIds.has(thread.id)) {
          visibleArtifactThreadIds.add(thread.id);
        }
        if (mode !== 'dashboard') continue;

        insertBoundedTop(
          recentThreads,
          thread,
          10,
          (left, right) =>
            compareCodeUnits(right.updatedAt, left.updatedAt) || compareCodeUnits(left.id, right.id)
        );

        const turnRows = [];
        let afterOrder = -1;
        for (;;) {
          const page = listTurnRows(tx, owner, thread.id, afterOrder, 128);
          if (page.length === 0) break;
          afterOrder = page.at(-1)!.admissionOrder;
          turnRows.push(...page);
        }
        const turns = [...turnRows]
          .map((row) => row.turn)
          .sort((left, right) => compareCodeUnits(left.startedAt ?? '', right.startedAt ?? ''));
        const turnIds = new Set(turns.map((turn) => turn.id));
        const items: Item[] = [];
        for (const row of turnRows) {
          let afterSeq = 0;
          for (;;) {
            const itemPage = listTurnItems(tx, owner, row.turn.id, afterSeq);
            for (const entry of itemPage.items) {
              if ('value' in entry) {
                items.push(entry.value);
              } else {
                const rawBytes = readImmutableContentBytes(
                  mount,
                  owner,
                  entry.file.content,
                  CONTENT_BODY_LIMITS.fileBytes
                );
                items.push(
                  decodeItemBody(owner, Buffer.from(rawBytes).toString('utf8'), entry.file)
                );
              }
            }
            if (itemPage.next === null) break;
            afterSeq = itemPage.next;
          }
        }
        const threadArtifacts = artifactsByThreadId.get(thread.id) ?? [];
        const newestArtifact = selectNewestOrigin(threadArtifacts);
        const title = thread.name ?? thread.preview ?? thread.id;

        const activeTurn = [...turns]
          .reverse()
          .find((turn) => isRecoveryRewritableTurnStatus(turn.status));
        if (activeTurn) {
          const updatedAt = activeTurn.startedAt ?? thread.updatedAt;
          insertBoundedTop(
            activeWork,
            {
              primaryTs: updatedAt,
              threadUpdatedAt: thread.updatedAt,
              threadId: thread.id,
              tieIndex: 0,
              value: {
                threadId: thread.id,
                title,
                status: activeTurn.status,
                agentId: activeTurn.agentId ?? null,
                summary: thread.preview ?? null,
                updatedAt,
              },
            },
            5,
            compareRanked
          );
        }

        let completionIndex = 0;
        for (const turn of turns) {
          if (turn.status === 'completed' && turn.completedAt) {
            const turnArtifacts = threadArtifacts.filter((artifact) => artifact.turnId === turn.id);
            const latestTurnArtifact = selectNewestOrigin(turnArtifacts) ?? newestArtifact;
            insertBoundedTop(
              recentCompletions,
              {
                primaryTs: turn.completedAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: completionIndex++,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: turn.id,
                  completedAt: turn.completedAt,
                  artifactCount: turnArtifacts.length,
                  summary: latestTurnArtifact?.summary ?? thread.preview ?? null,
                },
              },
              5,
              compareRanked
            );
          }
        }

        let attentionAdded = false;
        if (viewer.approvalDecisionAuthorized) {
          const decidedApprovalIds = new Set(
            items
              .filter(
                (item): item is Extract<Item, { type: 'approval-decision' }> =>
                  item.type === 'approval-decision'
              )
              .map((item) => item.approvalRequestId)
          );
          const pendingApproval = items.find(
            (item): item is Extract<Item, { type: 'approval-request' }> =>
              item.type === 'approval-request' &&
              item.status === 'completed' &&
              !decidedApprovalIds.has(item.approvalRequestId) &&
              workspaceIdForOwner(item.owner) === workspaceId &&
              item.threadId === thread.id &&
              turnIds.has(item.turnId)
          );
          if (pendingApproval) {
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: pendingApproval.createdAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: pendingApproval.turnId,
                  kind: 'approval',
                  itemId: pendingApproval.id,
                  summary: pendingApproval.title,
                  updatedAt: pendingApproval.createdAt,
                },
              },
              5,
              compareRanked
            );
            attentionAdded = true;
          }
        }

        if (!attentionAdded && viewer.turnDecisionAuthorized) {
          const respondedQuestionIds = new Set(
            items
              .filter(
                (item): item is Extract<Item, { type: 'user-input-response' }> =>
                  item.type === 'user-input-response'
              )
              .map((item) => item.userInputRequestId)
          );
          const pendingQuestion = items.find(
            (item): item is Extract<Item, { type: 'user-input-request' }> => {
              if (item.type !== 'user-input-request') return false;
              const questionIds = item.questions.map((question) => question.id);
              return (
                item.status === 'completed' &&
                item.responsibleUserId === viewer.userId &&
                !respondedQuestionIds.has(item.userInputRequestId) &&
                !item.questions.some((question) => question.isSecret) &&
                new Set(questionIds).size === questionIds.length &&
                workspaceIdForOwner(item.owner) === workspaceId &&
                item.threadId === thread.id &&
                turnIds.has(item.turnId)
              );
            }
          );
          if (pendingQuestion) {
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: pendingQuestion.createdAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: pendingQuestion.turnId,
                  kind: 'question',
                  itemId: pendingQuestion.id,
                  summary: pendingQuestion.prompt,
                  updatedAt: pendingQuestion.createdAt,
                },
              },
              5,
              compareRanked
            );
            attentionAdded = true;
          }
        }

        if (!attentionAdded) {
          const attentionTurn = [...turns]
            .reverse()
            .find((turn) => isSealedTurnTerminal(turn.status) && turn.status !== 'completed');
          if (
            attentionTurn &&
            (attentionTurn.status === 'failed' ||
              attentionTurn.status === 'interrupted' ||
              attentionTurn.status === 'cancelled')
          ) {
            const updatedAt =
              attentionTurn.completedAt ?? attentionTurn.startedAt ?? thread.updatedAt;
            insertBoundedTop(
              attentionNeeded,
              {
                primaryTs: updatedAt,
                threadUpdatedAt: thread.updatedAt,
                threadId: thread.id,
                tieIndex: 0,
                value: {
                  threadId: thread.id,
                  title,
                  turnId: attentionTurn.id,
                  kind: attentionTurn.status,
                  itemId: null,
                  summary:
                    attentionTurn.error?.message ?? `${attentionTurn.status} turn needs review.`,
                  updatedAt,
                },
              },
              5,
              compareRanked
            );
          }
        }
      }
    }
  }

  const visibleOutputArtifactIds: string[] = [];
  for (const artifact of artifactOrigins) {
    if (reviewArtifactIds.has(artifact.id)) continue;
    if (artifact.originKind === 'imported') {
      if (artifact.threadId === null && artifact.turnId === null) {
        visibleOutputArtifactIds.push(artifact.id);
      }
      continue;
    }
    if (
      artifact.originThreadId !== null &&
      artifact.threadId === artifact.originThreadId &&
      artifact.turnId === artifact.originTurnId &&
      visibleArtifactThreadIds.has(artifact.originThreadId)
    ) {
      visibleOutputArtifactIds.push(artifact.id);
    }
  }

  return {
    kind: 'ready',
    metadata,
    visibleThreadCount,
    visibleOutputArtifactIds,
    ...(mode === 'dashboard'
      ? {
          dashboard: {
            recentThreads,
            activeWork: activeWork.map((entry) => entry.value),
            recentCompletions: recentCompletions.map((entry) => entry.value),
            attentionNeeded: attentionNeeded.map((entry) => entry.value),
          },
        }
      : {}),
  };
}

function refusal(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: string
): StorageOperationRefusalError {
  return new StorageOperationRefusalError(code, { owner: 'Workspace', check, stage });
}

function requireWorkspaceId(payload: unknown): string {
  const value = (payload as { workspaceId?: unknown } | null)?.workspaceId;
  const parsed = WorkspaceIdSchema.safeParse(value);
  if (!parsed.success) {
    throw refusal('invalid_request', 'workspaceId', 'validate');
  }
  return parsed.data;
}

function readInvitationRow(
  tx: StorageReadTx,
  workspaceId: string,
  invitationId: string
): WorkspaceInvitationRowData | undefined {
  return tx.get<WorkspaceInvitationRowData>(
    `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
            status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
     FROM workspace_invitations
     WHERE workspace_id = ? AND invitation_id = ?`,
    workspaceId,
    invitationId
  );
}

function readMemberRow(
  tx: StorageReadTx,
  workspaceId: string,
  userId: string
): WorkspaceMemberRowData | undefined {
  return tx.get<WorkspaceMemberRowData>(
    `SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
     FROM workspace_members
     WHERE workspace_id = ? AND user_id = ?`,
    workspaceId,
    userId
  );
}

function upsertActiveMember(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly invitationId: string | null;
    readonly nowIso: string;
    readonly revokePendingInvites?: boolean | undefined;
  }
): void {
  const existing = readMemberRow(tx, input.workspaceId, input.userId);
  if (!existing) {
    tx.run(
      `INSERT INTO workspace_members (
         workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
       ) VALUES (?, ?, 'active', ?, ?, NULL, 1, ?, ?)`,
      input.workspaceId,
      input.userId,
      input.invitationId,
      input.nowIso,
      input.nowIso,
      input.nowIso
    );
  } else if (existing.status !== 'active') {
    tx.run(
      `UPDATE workspace_members
       SET status = 'active', invitation_id = ?, joined_at = ?, removed_at = NULL,
           revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id = ? AND revision = ?`,
      input.invitationId,
      input.nowIso,
      input.nowIso,
      input.workspaceId,
      input.userId,
      existing.revision
    );
  }
  if (input.revokePendingInvites) {
    tx.run(
      `UPDATE workspace_invitations
       SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND invitee_user_id = ? AND status = 'pending'`,
      input.nowIso,
      input.nowIso,
      input.workspaceId,
      input.userId
    );
  }
}

type UserStorageCaller = Extract<StorageCaller, { readonly kind: 'user' }>;

function requireUserCaller(caller: StorageCaller, check: string): UserStorageCaller {
  if (caller.kind !== 'user') {
    throw refusal(WORKSPACE_ACCESS_DENIED.code, check, 'validate');
  }
  return caller;
}

function requireWorkerDataRoot(dataRoot: string | undefined, check: string): string {
  if (!dataRoot) {
    throw refusal('recovery_required', check, 'execute');
  }
  return dataRoot;
}

const InvitationCreatePayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  invitationId: z.string().min(1),
  requestId: RequestIdSchema,
  inviteeUserId: UserIdSchema.nullable(),
  inviteeActive: z.boolean().default(true),
  codeDigest: z.string().regex(CODE_DIGEST_PATTERN).nullable(),
  expiresAt: z.string().datetime().nullable(),
});

const InvitationRedeemPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  invitationId: z.string().min(1),
  requestId: RequestIdSchema,
  codeDigest: z.string().regex(CODE_DIGEST_PATTERN),
});

const InvitationTransitionPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  invitationId: z.string().min(1),
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().positive(),
});

const MemberRemovePayloadSchema = z.strictObject({
  mode: z.enum(['remove', 'leave']),
  workspaceId: WorkspaceIdSchema,
  memberUserId: UserIdSchema,
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().positive(),
});

const MemberAdmitRecoveryPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
});

const WorkspaceRecordUpdatePayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  updatedAt: z.string().datetime(),
  name: z.string().min(1).optional(),
  kind: WorkspaceKindSchema.optional(),
});

const WorkspaceRecordUpdateConfirmPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
});

/**
 * What Audit proves about an earlier workspace.update with this request ID. `unconfirmed`: it
 * committed, and nothing proves that its file work completed (or the records disagree).
 */
function earlierWorkspaceUpdate(
  tx: StorageReadTx,
  workspaceId: string,
  requestId: string
): 'none' | 'unconfirmed' | 'completed' {
  const actions = tx
    .all<{ readonly action: string }>(
      `SELECT DISTINCT action
       FROM audit_events
       WHERE workspace_id = ?
         AND action IN ('workspace.update', 'workspace.update.completed')
         AND request_id = ?
         AND resource = ?`,
      workspaceId,
      requestId,
      `workspace:${workspaceId}`
    )
    .map(({ action }) => action);
  if (actions.length === 0) return 'none';
  return actions.length === 2 ? 'completed' : 'unconfirmed';
}

const CoreRegistryQuerySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('registry'), workspaceId: WorkspaceIdSchema }),
  z.strictObject({ kind: z.literal('personal-workspace'), userId: UserIdSchema }),
  z.strictObject({ kind: z.literal('active-list') }),
  z.strictObject({ kind: z.literal('restoring-list') }),
  z.strictObject({ kind: z.literal('archiving-list') }),
  z.strictObject({ kind: z.literal('delete-after-list') }),
  z.strictObject({ kind: z.literal('deleted-list') }),
  z.strictObject({ kind: z.literal('deleted-victims') }),
  z.strictObject({ kind: z.literal('email-lookup'), email: z.string().min(1) }),
  z.strictObject({ kind: z.literal('nanohost-status') }),
]);

const RestoredWorkspaceMemberSeedSchema = z.strictObject({
  workspace_id: WorkspaceIdSchema,
  user_id: UserIdSchema,
  status: z.enum(['active', 'removed']),
  invitation_id: z.string().min(1).nullable(),
  joined_at: z.string().min(1),
  removed_at: z.string().min(1).nullable(),
  revision: z.number().int().positive(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});

const RestoredWorkspaceInvitationSeedSchema = z.strictObject({
  invitation_id: z.string().min(1),
  workspace_id: WorkspaceIdSchema,
  invitee_user_id: UserIdSchema.nullable(),
  inviter_user_id: UserIdSchema,
  code_digest: z.string().min(1).nullable(),
  status: z.enum(['pending', 'accepted', 'declined', 'revoked']),
  expires_at: z.string().min(1),
  accepted_at: z.string().min(1).nullable(),
  declined_at: z.string().min(1).nullable(),
  revoked_at: z.string().min(1).nullable(),
  revision: z.number().int().positive(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});

const SealedBackupDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const WorkspaceLifecycleArchiveCommitSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  edgeId: z.enum(['W4', 'W5', 'W6', 'W9']),
  expectedRegistryRevision: z.number().int().positive(),
  deleteAfter: z.boolean().optional(),
  requestId: RequestIdSchema,
  actorUserId: UserIdSchema.optional(),
  evidence: z.lazy(() => WorkspaceEdgeEvidenceSchema).optional(),
});

const WorkspaceLifecycleDeleteCommitSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  recoveryBackupId: z.string().min(1),
  recoveryBackupManifestDigest: SealedBackupDigestSchema.optional(),
  closureId: z.string().min(1),
  closureDigest: SealedBackupDigestSchema.optional(),
  evidence: z.strictObject({
    kind: z.literal('closed'),
    workspaceId: WorkspaceIdSchema,
    registryRevision: z.number().int().positive(),
    generation: z.number().int().positive(),
  }),
});

const WorkspaceDeleteW8IntentSchema = z.object({
  object: z.literal('Workspace'),
  edgeId: z.literal('W8'),
  nextState: z.literal('Deleted'),
  subjectId: WorkspaceIdSchema,
  command: z.enum(['workspace.delete', 'workspace.archive']),
  requestId: RequestIdSchema,
  actor: z.object({ kind: z.literal('user'), id: UserIdSchema }),
  fromRevision: z.number().int().positive(),
  toRevision: z.number().int().positive(),
  fromGeneration: z.number().int().positive(),
  toGeneration: z.null(),
  finalBackupId: z.string().min(1),
  finalManifestDigest: SealedBackupDigestSchema,
  closureId: z.string().min(1),
  closureDigest: SealedBackupDigestSchema,
});

function workspaceDeleteW8OriginalKey(
  workspaceId: string,
  actorUserId: string,
  requestId: string
): string {
  return `workspace-w8:${workspaceId}:${actorUserId}:${requestId}`;
}

const WorkspaceDeletionClosureStageSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  closureId: z.string().min(1),
  recoveryBackupId: z.string().min(1),
  recoveryBackupManifestDigest: SealedBackupDigestSchema,
});

const WorkspaceRestoreReceiptReadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  requestId: RequestIdSchema,
  acknowledgeLostSafety: z.literal(true).default(true),
});

const WorkspaceRestorePreflightReadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
});

/** Actor-scoped W7 restore original key so distinct admins sharing a caller-local requestId never collide (review2-n1-b3b95754f B2). */
export function workspaceRestoreW7OriginalKey(
  workspaceId: string,
  actorUserId: string,
  requestId: string
): string {
  return `workspace-w7:${workspaceId}:${actorUserId}:${requestId}`;
}

/** Actor-scoped W1 restore original key matching the Core receipt actor+Workspace scope. */
export function workspaceRestoreW1OriginalKey(
  workspaceId: string,
  generation: number,
  actorUserId: string,
  requestId: string
): string {
  return `workspace-w1-restore:${workspaceId}:gen${generation}:${actorUserId}:${requestId}`;
}

const WorkspaceRestoreOriginalLookupSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  w7Revision: z.number().int().positive().optional(),
  restoreOriginalKey: z.string().min(1).optional(),
  actorUserId: UserIdSchema.optional(),
});

const WorkspaceRestoreStartCommitSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  sourceBackupId: WorkspaceBackupIdSchema,
  sourceManifestDigest: SealedBackupDigestSchema,
  preservationBackupId: WorkspaceBackupIdSchema,
});

const WorkspaceRestorePlacementProofSchema = z.strictObject({
  w7Revision: z.number().int().positive(),
  sourceManifestDigest: SealedBackupDigestSchema,
  placedInventoryDigest: SealedBackupDigestSchema,
  expectedInventoryFileCount: z.number().int().nonnegative(),
  liveDev: z.string().regex(/^\d+$/),
  liveIno: z.string().regex(/^\d+$/),
  dbDev: z.string().regex(/^\d+$/),
  dbIno: z.string().regex(/^\d+$/),
  dbSize: z.number().int().nonnegative(),
  predecessorDbDev: z.string().regex(/^\d+$/),
  predecessorDbIno: z.string().regex(/^\d+$/),
});

const WorkspaceRestoreActivateCommitSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  sourceManifestDigest: SealedBackupDigestSchema,
  preservationBackupId: WorkspaceBackupIdSchema,
  preservationManifestDigest: SealedBackupDigestSchema,
  restoreOriginalKey: z.string().min(1),
  placedInventoryDigest: SealedBackupDigestSchema,
  placementProof: WorkspaceRestorePlacementProofSchema,
  deadlineMonotonicNs: z.string().regex(/^\d+$/).optional(),
  acknowledgeLostSafety: z.literal(true),
  generation: z.number().int().positive(),
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  interruptedTurnIds: z.array(z.string().min(1)).default([]),
});

const WorkspaceBackupWorkerTaskSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('snapshot'),
    sourcePath: z.string().min(1),
    destinationPath: z.string().min(1),
    scrubVault: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('verify'),
    sqlitePath: z.string().min(1),
    expectedScope: z.enum(['workspace', 'app']).optional(),
  }),
  z.strictObject({
    kind: z.literal('stage-restore'),
    actorUserId: UserIdSchema,
    sourcePortablePath: z.string().min(1),
    targetGenPath: z.string().min(1),
    stageDir: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    currentMembers: z.array(RestoredWorkspaceMemberSeedSchema),
    currentInvitations: z.array(RestoredWorkspaceInvitationSeedSchema),
    pauseAutomations: z.boolean(),
    preCopiedUnfinished: z.boolean().optional(),
  }),
]);

const PersonalWorkspaceReservePayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  userId: UserIdSchema,
});

const WorkspaceCreateReservePayloadSchema = z.strictObject({
  requestId: RequestIdSchema,
  name: z.string().min(1),
});

const WorkspaceGenerationStagePayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  ownerUserId: UserIdSchema,
  generation: z.number().int().positive(),
  name: z.string().min(1),
  workspaceKind: WorkspaceKindSchema.optional(),
  verifyOnly: z.boolean().optional(),
});

const WorkspaceLifecycleActivatePayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  generation: z.number().int().positive(),
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema.optional(),
  bindPersonalForUserId: UserIdSchema.optional(),
  auditCreate: z
    .strictObject({
      actorUserId: UserIdSchema,
      requestId: RequestIdSchema,
    })
    .optional(),
});

const WorkspaceLifecycleAbortPayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  expectedRegistryRevision: z.number().int().positive(),
});

const WorkspaceOwnershipTransferPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  targetUserId: UserIdSchema,
  requestId: RequestIdSchema,
  expectedRegistryRevision: z.number().int().positive(),
});

const examinedWorkspaceDatabase = {
  workspaceId: WorkspaceIdSchema,
  registryRevision: z.number().int().positive(),
  generation: z.number().int().positive(),
};

const WorkspaceEdgeEvidenceSchema: z.ZodType<WorkspaceEdgeEvidence> = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('staged'),
    ...examinedWorkspaceDatabase,
    replaces: z.number().int().positive().nullable(),
    workspaceKind: WorkspaceKindSchema,
    ownerActive: z.boolean().optional(),
    legalHoldsCheckedZero: z.boolean().optional(),
    restoreVerified: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('drained'),
    ...examinedWorkspaceDatabase,
    unfinishedWork: z.number().int().nonnegative(),
    unfinishedHosting: z.number().int().nonnegative(),
    databaseClosed: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('readable'),
    ...examinedWorkspaceDatabase,
    legalHoldsCheckedZero: z.boolean().optional(),
    sourceVerified: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('closed'),
    ...examinedWorkspaceDatabase,
    legalHoldsCheckedZero: z.literal(true),
    backupVerified: z.literal(true),
    closureVerified: z.literal(true),
  }),
]);

/** Names the registry row whose database a transition examined in the same step. */
function examinedDatabaseOf(
  row: { readonly workspace_id: string; readonly revision: number },
  generation: number
) {
  return { workspaceId: row.workspace_id, registryRevision: row.revision, generation };
}

const CoreWorkspaceRegistryRecordSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  ownerUserId: UserIdSchema,
  status: z.enum(['active', 'deleting', 'deleted', 'retired']),
  lifecycleState: z.enum(['active', 'archiving', 'archived', 'restoring', 'deleted']),
  activeDbGeneration: z.number().int().positive().nullable(),
  deleteAfter: z.boolean(),
  registryRevision: z.number().int().positive(),
});

function createOwnershipTransferSpec<TOp extends string>(
  op: TOp,
  commandName: 'workspace.ownership.transfer' | 'workspace.access.recover',
  requireAdmin: boolean
) {
  return {
    kind: 'write' as const,
    op,
    families: ['core'] as const,
    lifecycleObjects: ['Workspace'] as const,
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        `${op}-caller`
      );
      const parsed = WorkspaceOwnershipTransferPayloadSchema.safeParse(
        (payload as { transfer?: unknown } | null)?.transfer
      );
      if (!parsed.success) {
        throw refusal('invalid_request', op, 'validate');
      }
      return { caller, transfer: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx: StorageReadContext,
      input: {
        readonly caller: UserStorageCaller;
        readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
      }
    ) => {
      if (requireAdmin && !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const row = readRegistryRow(ctx.tx, input.transfer.workspaceId);
      if (!row) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (
        !requireAdmin &&
        !input.caller.isDeploymentAdministrator &&
        row.owner_user_id !== input.caller.userId
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (
      ctx: StorageReadContext,
      input: { readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema> }
    ): readonly LifecycleEffect[] => {
      const row = readRegistryRow(ctx.tx, input.transfer.workspaceId);
      if (!row || row.lifecycle_state === 'deleted') return [];
      const currentState = LIFECYCLE_STATE_FROM_COLUMN[row.lifecycle_state];
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.transfer.workspaceId },
          endsIn: [currentState],
          expectedVersion: input.transfer.expectedRegistryRevision,
          ...(row.owner_user_id === input.transfer.targetUserId ? { optional: true } : {}),
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx: StorageReadContext,
        input: { readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema> }
      ) => input.transfer.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx: StorageReadTx,
        input: { readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema> },
        { receipt }: { readonly receipt: StoredIdempotencyReceipt | null }
      ): CoreWorkspaceRegistryRecord => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readRegistryRow(tx, stored.responseId);
        if (!row || row.workspace_id !== input.transfer.workspaceId) {
          throw refusal('recovery_required', `${op}-project`, 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required' as const,
      commandName,
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
      }) => ({
        requestId: input.transfer.requestId,
        scope: {
          workspaceId: input.transfer.workspaceId,
          actorId: input.caller.userId,
        },
        semanticInput: {
          targetUserId: input.transfer.targetUserId,
          expectedRegistryRevision: input.transfer.expectedRegistryRevision,
        },
        responseKind: 'workspace_registry',
        responseId: input.transfer.workspaceId,
      }),
      authorizeReplay: (
        ctx: StorageReadContext,
        input: {
          readonly caller: UserStorageCaller;
          readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
        }
      ) => {
        if (requireAdmin && !input.caller.isDeploymentAdministrator) {
          return { allowed: false as const, refusal: 'deployment_admin_required' as const };
        }
        if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx: StorageWriteContext,
      input: {
        readonly caller: UserStorageCaller;
        readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
      }
    ): void => {
      const { transfer, caller } = input;
      const actorUserId = caller.userId;
      const row = readRegistryRow(ctx.tx, transfer.workspaceId);
      if (
        !row ||
        row.status !== 'active' ||
        row.lifecycle_state !== 'active' ||
        row.active_db_generation === null
      ) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, `${op}-missing`, 'execute');
      }
      if (isReservedPersonalWorkspaceInTx(ctx.tx, row)) {
        throw refusal('quick_chat_not_shareable', `${op}-personal`, 'execute');
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, transfer.targetUserId)) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, `${op}-target-inactive`, 'execute');
      }
      if (row.revision !== transfer.expectedRegistryRevision) {
        throw refusal('revision_conflict', `${op}-revision`, 'execute');
      }
      // A-IDN-22: unavoidable cross-DB membership verification inside the single-threaded worker.
      const dataRoot = requireWorkerDataRoot(ctx.dataRoot, `${op}-data-root`);
      const targetGenPath = workspaceGenerationPath(
        resolveDataRootPath(dataRoot, 'workspaces', transfer.workspaceId),
        transfer.workspaceId,
        row.active_db_generation
      );
      const targetMember = readWorkspaceMemberStatusInGenerationReadOnly(
        targetGenPath,
        transfer.workspaceId,
        transfer.targetUserId
      );
      if (targetMember?.status !== 'active') {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, `${op}-target-not-member`, 'execute');
      }
      if (row.owner_user_id !== transfer.targetUserId) {
        runObjectFactWrite(ctx.tx, {
          kind: 'fact',
          object: 'Workspace',
          ownerModule: 'Workspace',
          subjectKey: { workspaceId: transfer.workspaceId },
          expectedVersion: transfer.expectedRegistryRevision,
          originalKey: `${commandName}:${transfer.workspaceId}:${transfer.requestId}`,
          requestId: transfer.requestId,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { ownerUserId: transfer.targetUserId, updatedAt: ctx.now },
          }),
          audit: (tx) => {
            appendAuditEvent(
              tx,
              prepareAuditEvent({
                workspaceId: transfer.workspaceId,
                action:
                  commandName === 'workspace.access.recover'
                    ? 'workspace.access.recover.transfer-ownership-to-self'
                    : commandName,
                category: 'command',
                actor: { kind: 'user', id: actorUserId },
                ...(commandName === 'workspace.access.recover'
                  ? row.owner_user_id !== actorUserId
                    ? { subject: { kind: 'user', id: row.owner_user_id } as ActorRef }
                    : {}
                  : transfer.targetUserId !== actorUserId
                    ? { subject: { kind: 'user', id: transfer.targetUserId } as ActorRef }
                    : {}),
                requestId: transfer.requestId,
                outcome: 'succeeded',
                resource: `workspace:${transfer.workspaceId}`,
                resourceRevision: row.revision + 1,
                severity: 'info',
                summary:
                  commandName === 'workspace.access.recover'
                    ? 'Workspace access recovered.'
                    : 'Workspace ownership transferred.',
              })
            );
          },
        });
      }
    },
  };
}

/** Workspace-owned off-Main storage operations registered in the shared storage worker. */
type ArchiveCommand = 'workspace.archive' | 'workspace.unarchive';
type ArchiveCommit = z.output<typeof WorkspaceLifecycleArchiveCommitSchema>;
type ArchiveInput = { caller: StorageCaller; commit: ArchiveCommit };
const DeleteCut = z.strictObject({
  generation: z.int().positive(),
  revision: z.int().positive(),
  recoveryBackupId: z.string().min(1),
  closureId: z.string().min(1),
});
type ArchiveAttempt = {
  cut?: z.output<typeof DeleteCut> | undefined;
  workspaceId: string;
  requestId: string;
  actorId: string;
  command: ArchiveCommand;
  deleteAfter: boolean;
};

function archiveAttempt(input: ArchiveInput): ArchiveAttempt {
  const { workspaceId, edgeId, requestId, deleteAfter } = input.commit;
  const actorId = input.caller.kind === 'user' ? input.caller.userId : input.commit.actorUserId;
  if (!actorId) throw refusal('invalid_request', 'archive-actor', 'validate');
  return {
    workspaceId,
    requestId,
    actorId,
    command: edgeId === 'W4' || edgeId === 'W5' ? 'workspace.archive' : 'workspace.unarchive',
    deleteAfter: !!deleteAfter,
  };
}
function archiveReceipt({ command, actorId, workspaceId, requestId, deleteAfter }: ArchiveAttempt) {
  return {
    requestId,
    scope: { workspaceId, actorId },
    semanticInput: command === 'workspace.archive' ? { workspaceId, deleteAfter } : { workspaceId },
    responseKind: 'workspace_registry',
    responseId: workspaceId,
  };
}
function archiveResultKey(attempt: ArchiveAttempt) {
  return storageIdempotencyKey(attempt.command, attempt.requestId, archiveReceipt(attempt).scope);
}
function assertArchiveMiss(tx: StorageReadTx, attempt: ArchiveAttempt): EarlierRequest {
  if (
    tx.get(
      'SELECT 1 FROM lifecycle_original_commits WHERE original_key=?',
      archiveResultKey(attempt)
    )
  )
    throw refusal('recovery_required', 'archive-result-without-receipt', 'read');
  return 'never-happened';
}
function verifyArchiveOriginal(tx: StorageReadTx, attempt: ArchiveAttempt) {
  const { command, workspaceId, requestId, actorId } = attempt;
  const original = tx.get<{ edge: string; intent: string }>(
    `SELECT edge_id AS edge,intent_json AS intent FROM lifecycle_original_commits
    WHERE owner_module='Workspace' AND object_name='Workspace' AND original_key=? AND request_id=? AND committed_state=?`,
    archiveResultKey(attempt),
    requestId,
    command === 'workspace.archive' ? 'Archived' : 'Active'
  );
  if (
    !original ||
    (command === 'workspace.archive'
      ? original.edge !== 'W5'
      : original.edge !== 'W6' && original.edge !== 'W9')
  )
    throw refusal('recovery_required', 'archive-result-original', 'read');
  const facts = z
    .object({
      object: z.literal('Workspace'),
      nextState: z.literal(command === 'workspace.archive' ? 'Archived' : 'Active'),
      command: z.literal(command),
      subjectId: z.literal(workspaceId),
      edgeId: z.literal(original.edge),
      requestId: z.literal(requestId),
      actor: z.object({ kind: z.literal('user'), id: z.literal(actorId) }),
      inputHash: z.literal(`sha256:${sha256CanonicalJson(archiveReceipt(attempt).semanticInput)}`),
      fromRevision: z.int().positive(),
      toRevision: z.int().positive(),
      fromGeneration: z.int().positive(),
      toGeneration: z.int().positive(),
      archiveOriginalKey: z.string().optional(),
    })
    .safeParse(JSON.parse(original.intent));
  if (
    !facts.success ||
    facts.data.toRevision !== facts.data.fromRevision + 1 ||
    facts.data.fromGeneration !== facts.data.toGeneration ||
    (original.edge !== 'W6' &&
      facts.data.archiveOriginalKey !== archiveStartKey(workspaceId, facts.data.fromRevision - 1))
  )
    throw refusal('recovery_required', 'archive-result-identity', 'read');
  if (original.edge !== 'W6') {
    const start = readArchiveOriginal(
      tx,
      workspaceId,
      facts.data.fromRevision,
      facts.data.fromGeneration
    );
    if (
      original.edge === 'W5' &&
      (start.requestId !== requestId ||
        start.actor.id !== actorId ||
        start.inputHash !== facts.data.inputHash)
    )
      throw refusal('recovery_required', 'archive-result-origin', 'read');
  }
}
function archiveReplay(tx: StorageReadTx, attempt: ArchiveAttempt, row: RawWorkspaceRegistryRow) {
  const { command, workspaceId, requestId, actorId, deleteAfter } = attempt;
  const key = archiveResultKey(attempt);
  const receipt = tx.get<{
    command: string;
    requestId: string;
    inputHash: string;
    responseKind: string;
    responseId: string;
    expiresAt: string | null;
    scope: string;
  }>(
    `SELECT command_name AS command,request_id AS requestId,input_hash AS inputHash,response_kind AS responseKind,response_id AS responseId,expires_at AS expiresAt,scope_json AS scope
      FROM idempotency_requests WHERE request_key=?`,
    key
  );
  if (receipt) {
    if (
      !receipt.expiresAt ||
      !(Date.parse(receipt.expiresAt) > Date.now()) ||
      receipt.command !== command ||
      receipt.requestId !== requestId ||
      receipt.responseKind !== 'workspace_registry' ||
      receipt.responseId !== workspaceId ||
      storageIdempotencyKey(command, requestId, JSON.parse(receipt.scope)) !== key
    )
      throw refusal('recovery_required', 'archive-result-receipt', 'read');
    if (receipt.inputHash !== sha256CanonicalJson(archiveReceipt(attempt).semanticInput))
      throw refusal('idempotency_key_conflict', 'archive-input', 'read');
    if (command === 'workspace.archive' && deleteAfter) verifyChainedDelete(tx, attempt);
    else verifyArchiveOriginal(tx, attempt);
    return true;
  }
  assertArchiveMiss(tx, attempt);
  if (command === 'workspace.archive') {
    const starts = tx.all<{ key: string; intent: string }>(
      `SELECT original_key AS key,intent_json AS intent FROM lifecycle_original_commits WHERE object_name='Workspace' AND edge_id='W4' AND request_id=? AND json_extract(intent_json,'$.subjectId')=? AND json_extract(intent_json,'$.actor.id')=? LIMIT 2`,
      requestId,
      workspaceId,
      actorId
    );
    if (starts.length) {
      const start = ArchiveIntent.parse(JSON.parse(starts[0]!.intent));
      if (start.deleteAfter !== deleteAfter)
        throw refusal('idempotency_key_conflict', 'archive-attempt-input', 'read');
      if (
        starts.length === 1 &&
        row.lifecycle_state === 'archived' &&
        row.delete_after === 1 &&
        start.deleteAfter &&
        archivedDeleteIntent(tx, workspaceId, row.revision, row.active_db_generation)
          .originalKey === starts[0]!.key
      )
        return true;
      if (
        starts.length !== 1 ||
        row.lifecycle_state !== 'archiving' ||
        archiveStart(tx, row).originalKey !== starts[0]!.key
      )
        throw refusal('recovery_required', 'archive-interrupted', 'read');
    }
  }
  return false;
}

function authorizeArchiveStep(ctx: StorageReadContext, input: ArchiveInput) {
  if (input.caller.kind === 'core') {
    return input.commit.edgeId === 'W5'
      ? { allowed: true as const, grant: { caller: input.caller } }
      : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  return authorizeArchiveCaller(ctx, input.caller, input.commit.workspaceId);
}

function authorizeArchiveCaller(
  ctx: StorageReadContext,
  caller: UserStorageCaller,
  workspaceId: string
) {
  if (!isCanonicalUserActiveInTx(ctx.tx, caller.userId)) {
    return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  const row = readRegistryRow(ctx.tx, workspaceId);
  if (!row) {
    return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  if (!caller.isDeploymentAdministrator) {
    const root = requireWorkerDataRoot(ctx.dataRoot, 'archive-owner');
    if (
      row.owner_user_id !== caller.userId ||
      (row.lifecycle_state !== 'deleted' &&
        (row.active_db_generation === null ||
          readWorkspaceMemberStatusInGenerationReadOnly(
            workspaceGenerationPath(
              resolveDataRootPath(root, 'workspaces', row.workspace_id),
              row.workspace_id,
              row.active_db_generation
            ),
            row.workspace_id,
            caller.userId
          )?.status !== 'active'))
    )
      return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  return { allowed: true as const, grant: { caller } };
}

function archiveStep<const Op extends string>(
  op: Op,
  stage: 'begin' | 'finish' | 'chain' | 'reopen'
) {
  return {
    kind: 'write',
    op,
    whileFrozen: (input: { commit: { workspaceId: string } }) => input.commit.workspaceId,
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceLifecycleArchiveCommitSchema.safeParse(
        (payload as { commit?: unknown } | null)?.commit
      );
      if (
        !parsed.success ||
        stage !==
          (parsed.data.edgeId === 'W4'
            ? 'begin'
            : parsed.data.edgeId === 'W5'
              ? parsed.data.deleteAfter
                ? 'chain'
                : 'finish'
              : 'reopen')
      ) {
        throw refusal('invalid_request', 'workspace-archive-commit', 'validate');
      }
      return { caller, commit: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeArchiveStep,
    effects: (_ctx, input: ArchiveInput): readonly LifecycleEffect[] => {
      const targetState: Record<'W4' | 'W5' | 'W6' | 'W9', WorkspaceLifecycleState> = {
        W4: 'Archiving',
        W5: 'Archived',
        W6: 'Active',
        W9: 'Active',
      };
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.commit.workspaceId },
          endsIn: [targetState[input.commit.edgeId]],
          expectedVersion: input.commit.expectedRegistryRevision,
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (_ctx, input: ArchiveInput) => input.commit.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (tx, input: ArchiveInput) => {
        const row = readRegistryRow(tx, input.commit.workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'workspace-archive-project', 'project');
        }
        if (stage === 'finish' || stage === 'reopen')
          verifyArchiveOriginal(tx, archiveAttempt(input));
        return projectRegistryRow(row);
      },
    },
    receipt:
      stage === 'begin' || stage === 'chain'
        ? { mode: 'none' }
        : {
            mode: 'required',
            commandName: stage === 'finish' ? 'workspace.archive' : 'workspace.unarchive',
            keyFromInput: (input: ArchiveInput) => archiveReceipt(archiveAttempt(input)),
            authorizeReplay: authorizeArchiveStep,
            checkPriorEffectOnMiss: (tx: StorageReadTx, input: ArchiveInput) =>
              assertArchiveMiss(tx, archiveAttempt(input)),
          },
    handler: (ctx, input: ArchiveInput): void => {
      const { commit, caller } = input;
      const row = readRegistryRow(ctx.tx, commit.workspaceId);
      if (!row) {
        throw refusal('not_found', 'workspace-archive-missing', 'execute');
      }
      if (commit.edgeId === 'W4' && isReservedPersonalWorkspaceInTx(ctx.tx, row)) {
        throw refusal('quick_chat_not_shareable', 'workspace-archive-personal', 'execute');
      }
      if (row.revision !== commit.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-archive-rev', 'execute');
      }
      const attempt = archiveAttempt(input);
      if (commit.edgeId === 'W4' && archiveReplay(ctx.tx, attempt, row))
        throw refusal('recovery_required', 'archive-original-exists', 'execute');
      let evidence: WorkspaceEdgeEvidence | undefined = commit.evidence;
      const { edgeId, workspaceId } = commit;
      const start =
        (edgeId === 'W5' || edgeId === 'W9') && row.lifecycle_state === 'archiving'
          ? archiveStart(ctx.tx, row)
          : null;
      if (
        edgeId === 'W5' &&
        (!start ||
          attempt.actorId !== start.actor.id ||
          start.requestId !== commit.requestId ||
          start.deleteAfter !== !!commit.deleteAfter)
      )
        throw refusal('recovery_required', 'archive-origin-mismatch', 'execute');
      const actor =
        edgeId === 'W5' && start
          ? start.actor
          : caller.kind === 'user'
            ? { kind: 'user' as const, id: caller.userId }
            : null;
      if (!actor) throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-archive-actor', 'execute');
      const requestId = commit.requestId;
      const command =
        edgeId === 'W4' || edgeId === 'W5' ? 'workspace.archive' : 'workspace.unarchive';
      const inputHash =
        edgeId === 'W5' && start
          ? start.inputHash
          : edgeId === 'W4'
            ? archiveDigest(workspaceId, !!commit.deleteAfter)
            : `sha256:${sha256CanonicalJson({ workspaceId })}`;
      if (edgeId === 'W4' && row.active_db_generation !== null)
        evidence = { kind: 'frozen', ...examinedDatabaseOf(row, row.active_db_generation) };
      if (
        commit.edgeId === 'W5' &&
        row.lifecycle_state === 'archiving' &&
        row.active_db_generation !== null &&
        commit.evidence?.kind === 'drained' &&
        commit.evidence.workspaceId === row.workspace_id &&
        commit.evidence.registryRevision === row.revision &&
        commit.evidence.generation === row.active_db_generation &&
        commit.evidence.databaseClosed
      ) {
        // Verify live drain facts directly against the closed Workspace DB and NanoHost DB so
        // forged caller counts cannot commit W5 while work or Sandboxes remain unfinished.
        const dataRoot = requireWorkerDataRoot(
          ctx.dataRoot ?? commit.dataRoot,
          'workspace-archive-w5-root'
        );
        const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', commit.workspaceId);
        const genPath = workspaceGenerationPath(
          workspaceRoot,
          commit.workspaceId,
          row.active_db_generation
        );
        let liveWork: number;
        try {
          liveWork = withReadOnlyTxInWorker(genPath, (tx) =>
            countUnfinishedWorkInTx(tx, commit.workspaceId)
          );
        } catch {
          throw refusal('recovery_required', 'workspace-archive-w5-work-read', 'execute');
        }
        const liveHosting = liveHostingCount(
          ctx.tx,
          dataRoot,
          commit.workspaceId,
          row.active_db_generation
        );
        evidence = {
          ...commit.evidence,
          unfinishedWork: Math.max(commit.evidence.unfinishedWork, liveWork),
          unfinishedHosting: Math.max(commit.evidence.unfinishedHosting, liveHosting),
        };
      }
      if (
        ((commit.edgeId === 'W6' && row.lifecycle_state === 'archived') ||
          (commit.edgeId === 'W9' && row.lifecycle_state === 'archiving')) &&
        row.active_db_generation !== null
      ) {
        const callerEvidenceMatches =
          commit.evidence === undefined ||
          (commit.evidence.kind === 'readable' &&
            commit.evidence.workspaceId === row.workspace_id &&
            commit.evidence.registryRevision === row.revision &&
            commit.evidence.generation === row.active_db_generation);
        if (callerEvidenceMatches) {
          const dataRoot = requireWorkerDataRoot(
            ctx.dataRoot ?? commit.dataRoot,
            'workspace-unarchive-root'
          );
          const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', commit.workspaceId);
          const genPath = workspaceGenerationPath(
            workspaceRoot,
            commit.workspaceId,
            row.active_db_generation
          );
          const readable = verifyExistingWorkspaceGeneration(genPath, (wsReadTx) => {
            const wsRow = wsReadTx.get<{ readonly id: string }>(
              'SELECT id FROM control_workspaces WHERE id = ?',
              commit.workspaceId
            );
            if (!wsRow) {
              throw new Error('Selected Workspace generation is missing control_workspaces row.');
            }
          });
          if (!readable) {
            throw refusal('recovery_required', 'workspace-unarchive-unreadable', 'execute');
          }
          const examined = examinedDatabaseOf(row, row.active_db_generation);
          evidence =
            edgeId === 'W9'
              ? {
                  kind: 'blocked',
                  ...examined,
                  humanCancellation: true,
                  physicalBlockers: liveHostingCount(
                    ctx.tx,
                    dataRoot,
                    workspaceId,
                    row.active_db_generation
                  ),
                }
              : { kind: 'readable', ...examined };
        }
      }
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: commit.edgeId,
        subjectKey: { workspaceId: commit.workspaceId },
        expectedVersion: commit.expectedRegistryRevision,
        originalKey:
          edgeId === 'W4'
            ? archiveStartKey(workspaceId, row.revision)
            : stage === 'chain'
              ? `workspace-w5:${workspaceId}:${row.revision}`
              : archiveResultKey(attempt),
        requestId,
        ...(evidence ? { evidence } : {}),
        committedAt: ctx.now,
        intent: (before, after) => ({
          object: 'Workspace',
          subjectId: workspaceId,
          edgeId,
          nextState: edgeId === 'W4' ? 'Archiving' : edgeId === 'W5' ? 'Archived' : 'Active',
          command,
          requestId,
          actor,
          inputHash,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          fromRevision: before.revision,
          toRevision: after.revision,
          ...(edgeId === 'W4' ? { deleteAfter: !!commit.deleteAfter } : {}),
          ...(start ? { archiveOriginalKey: start.originalKey } : {}),
        }),
        decide: () => ({
          authorized: true,
          patch: {
            ...(commit.deleteAfter !== undefined ? { deleteAfter: commit.deleteAfter } : {}),
            updatedAt: ctx.now,
          },
        }),
        ...(commit.edgeId === 'W5' || commit.edgeId === 'W6' || commit.edgeId === 'W9'
          ? {
              audit: (tx: StorageWriteTx) => {
                appendAuditEvent(
                  tx,
                  prepareAuditEvent({
                    workspaceId: commit.workspaceId,
                    action: commit.edgeId === 'W5' ? 'workspace.archive' : 'workspace.unarchive',
                    category: 'command',
                    actor,
                    ...(requestId ? { requestId } : {}),
                    outcome: 'succeeded',
                    resource: `workspace:${commit.workspaceId}`,
                    resourceRevision: row.revision + 1,
                    severity: 'info',
                    summary:
                      commit.edgeId === 'W5' ? 'Workspace archived.' : 'Workspace unarchived.',
                  })
                );
              },
            }
          : {}),
      });
    },
  } as const satisfies StorageWriteSpec<
    Op,
    'core',
    ArchiveInput,
    CoreWorkspaceRegistryRecord,
    unknown,
    unknown,
    void
  >;
}

function archivedDeleteIntent(
  tx: StorageReadTx,
  workspaceId: string,
  revision: number,
  generation: number | null
) {
  const start = readArchiveOriginal(tx, workspaceId, revision - 1, generation);
  const key = `workspace-w5:${workspaceId}:${revision - 1}`;
  const w5 = tx.get<{ intent: string }>(
    `SELECT intent_json AS intent FROM lifecycle_original_commits WHERE object_name='Workspace' AND owner_module='Workspace' AND edge_id='W5' AND committed_state='Archived' AND original_key=? AND request_id=?`,
    key,
    start.requestId
  );
  const result =
    w5 &&
    z
      .object({
        object: z.literal('Workspace'),
        subjectId: z.literal(workspaceId),
        edgeId: z.literal('W5'),
        command: z.literal('workspace.archive'),
        nextState: z.literal('Archived'),
        actor: z.object({ kind: z.literal('user'), id: z.literal(start.actor.id) }),
        requestId: z.literal(start.requestId),
        inputHash: z.literal(start.inputHash),
        fromRevision: z.literal(revision - 1),
        toRevision: z.literal(revision),
        fromGeneration: z.literal(start.toGeneration),
        toGeneration: z.literal(start.toGeneration),
        archiveOriginalKey: z.literal(start.originalKey),
      })
      .safeParse(JSON.parse(w5.intent));
  if (!start.deleteAfter || !result?.success)
    throw refusal('recovery_required', 'archive-delete-cut', 'read');
  return start;
}

function currentDeleteOrigin(ctx: StorageReadContext, workspaceId: string, revision: number) {
  const row = readRegistryRow(ctx.tx, workspaceId);
  if (
    !row ||
    row.lifecycle_state !== 'archived' ||
    !row.delete_after ||
    row.revision !== revision ||
    row.active_db_generation === null
  )
    throw refusal('revision_conflict', 'archive-delete-revision', 'read');
  const origin = archivedDeleteIntent(ctx.tx, workspaceId, revision, row.active_db_generation);
  const userId = origin.actor.id;
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: resolveSessionDeploymentAdminTokenIdInTx(ctx.tx, userId) !== null,
  };
  if (
    !isCanonicalUserActiveInTx(ctx.tx, row.owner_user_id) ||
    !authorizeArchiveCaller(ctx, caller, workspaceId).allowed
  )
    throw refusal('workspace_deletion_blocked', 'archive-delete-authority', 'read');
  return { caller, requestId: origin.requestId, archiveOriginalKey: origin.originalKey };
}

type DeleteInput = {
  readonly caller: UserStorageCaller;
  readonly del: z.infer<typeof WorkspaceLifecycleDeleteCommitSchema>;
};
function chainedAttempt(input: DeleteInput): ArchiveAttempt {
  return {
    command: 'workspace.archive',
    workspaceId: input.del.workspaceId,
    requestId: input.del.requestId,
    actorId: input.caller.userId,
    deleteAfter: true,
  };
}

function verifyChainedDelete(tx: StorageReadTx, attempt: ArchiveAttempt) {
  const { workspaceId, actorId, requestId } = attempt;
  const stored = tx.get<{ intent: string }>(
    `SELECT intent_json AS intent FROM lifecycle_original_commits WHERE object_name='Workspace' AND owner_module='Workspace' AND edge_id='W8' AND committed_state='Deleted' AND original_key=? AND request_id=?`,
    archiveResultKey(attempt),
    requestId
  );
  const proof =
    stored &&
    z
      .object({
        object: z.literal('Workspace'),
        edgeId: z.literal('W8'),
        nextState: z.literal('Deleted'),
        subjectId: z.literal(workspaceId),
        command: z.literal('workspace.archive'),
        actor: z.object({ kind: z.literal('user'), id: z.literal(actorId) }),
        requestId: z.literal(requestId),
        inputHash: z.literal(archiveDigest(workspaceId, true)),
        fromRevision: z.int().positive(),
        toRevision: z.int().positive(),
        fromGeneration: z.int().positive(),
        toGeneration: z.null(),
        archiveOriginalKey: z.string(),
        closureId: z.string().min(1),
        recoveryBackupId: z.string().min(1),
      })
      .safeParse(JSON.parse(stored.intent));
  if (!proof?.success || proof.data.fromRevision + 1 !== proof.data.toRevision)
    throw refusal('recovery_required', 'archive-delete-original', 'read');
  const { cut } = attempt;
  if (
    cut &&
    (proof.data.fromRevision !== cut.revision ||
      proof.data.fromGeneration !== cut.generation ||
      proof.data.closureId !== cut.closureId ||
      proof.data.recoveryBackupId !== cut.recoveryBackupId)
  )
    throw refusal('recovery_required', 'archive-delete-cut-mismatch', 'read');
  const origin = archivedDeleteIntent(
    tx,
    workspaceId,
    proof.data.fromRevision,
    proof.data.fromGeneration
  );
  if (
    origin.originalKey !== proof.data.archiveOriginalKey ||
    origin.requestId !== requestId ||
    origin.actor.id !== actorId
  )
    throw refusal('recovery_required', 'archive-delete-origin', 'read');
}
function deleteStep<const Op extends string>(op: Op, chain: boolean) {
  return {
    kind: 'write',
    op,
    whileFrozen: (input: DeleteInput) => input.del.workspaceId,
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-delete-caller'
      );
      const parsed = WorkspaceLifecycleDeleteCommitSchema.safeParse(
        (payload as { del?: unknown } | null)?.del
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-delete-commit', 'validate');
      }
      return { caller, del: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: DeleteInput) => {
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const row = readRegistryRow(ctx.tx, input.del.workspaceId);
      if (!row) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      // SUP-WS-DELETE-RIGHTS-1222: permanent deletion is limited to the Workspace owner or a current administrator.
      if (!input.caller.isDeploymentAdministrator && row.owner_user_id !== input.caller.userId) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (ctx, input: DeleteInput): readonly LifecycleEffect[] => {
      const row = readRegistryRow(ctx.tx, input.del.workspaceId);
      if (!row || row.lifecycle_state !== 'archived') return [];
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.del.workspaceId },
          endsIn: ['Deleted'],
          expectedVersion: input.del.expectedRegistryRevision,
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (_ctx, input: DeleteInput) => input.del.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (tx, input: DeleteInput, { receipt }) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readRegistryRow(tx, stored.responseId);
        if (!row || row.workspace_id !== input.del.workspaceId) {
          throw refusal('recovery_required', 'workspace-delete-project', 'project');
        }
        if (chain) verifyChainedDelete(tx, chainedAttempt(input));
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: chain ? 'workspace.archive' : 'workspace.delete',
      keyFromInput: (input: DeleteInput) =>
        chain
          ? archiveReceipt(chainedAttempt(input))
          : {
              requestId: input.del.requestId,
              scope: {
                workspaceId: input.del.workspaceId,
                actorId: input.caller.userId,
              },
              semanticInput: {
                workspaceId: input.del.workspaceId,
                expectedRegistryRevision: input.del.expectedRegistryRevision,
              },
              responseKind: 'workspace_deletion',
              responseId: input.del.workspaceId,
            },
      authorizeReplay: (ctx, input: DeleteInput) => {
        if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        const row = readRegistryRow(ctx.tx, input.del.workspaceId);
        if (!row) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (!input.caller.isDeploymentAdministrator && row.owner_user_id !== input.caller.userId) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: DeleteInput,
        expired: StoredIdempotencyReceipt | null
      ) => {
        if (chain) {
          assertArchiveMiss(tx, chainedAttempt(input));
          return onlyReceiptTells(expired);
        }
        const priorW8 = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace'
             AND edge_id = 'W8'
             AND original_key IN (?, ?)
           LIMIT 1`,
          workspaceDeleteW8OriginalKey(
            input.del.workspaceId,
            input.caller.userId,
            input.del.requestId
          ),
          `workspace-w8:${input.del.workspaceId}:${input.del.requestId}`
        );
        if (priorW8) {
          throw refusal('recovery_required', 'workspace-delete-prior', 'receipt');
        }
        return onlyReceiptTells(expired);
      },
    },
    handler: (ctx, input: DeleteInput): void => {
      const { del, caller } = input;
      const actorUserId = caller.userId;
      const dataRoot = requireWorkerDataRoot(ctx.dataRoot ?? del.dataRoot, 'workspace-delete-root');
      const row = readRegistryRow(ctx.tx, del.workspaceId);
      if (!row) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-delete-missing', 'execute');
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, row.owner_user_id)) {
        throw refusal('workspace_deletion_blocked', 'workspace-delete-owner-inactive', 'execute');
      }
      if (isReservedPersonalWorkspaceInTx(ctx.tx, row)) {
        throw refusal('quick_chat_not_shareable', 'workspace-delete-personal', 'execute');
      }
      if (row.lifecycle_state === 'deleted')
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-delete-unknown-request', 'execute');
      if (row.lifecycle_state !== 'archived') {
        throw refusal('workspace_lifecycle_conflict', 'workspace-delete-state', 'execute');
      }
      if (row.revision !== del.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-delete-rev', 'execute');
      }
      if (
        row.active_db_generation === null ||
        del.evidence.kind !== 'closed' ||
        del.evidence.workspaceId !== row.workspace_id ||
        del.evidence.registryRevision !== row.revision ||
        del.evidence.generation !== row.active_db_generation
      ) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-delete-gen', 'execute');
      }
      const origin = chain ? currentDeleteOrigin(ctx, del.workspaceId, row.revision) : null;
      if (origin && (origin.requestId !== del.requestId || origin.caller.userId !== actorUserId))
        throw refusal('recovery_required', 'archive-delete-origin', 'execute');
      const commandName = origin ? ('workspace.archive' as const) : ('workspace.delete' as const);
      const inputHash = origin
        ? archiveDigest(del.workspaceId, true)
        : sha256CanonicalJson({
            workspaceId: del.workspaceId,
            expectedRegistryRevision: del.expectedRegistryRevision,
          });
      // Bind W8 inside the frozen worker to: (1) zero active legal holds, (2) verified fresh final
      // backup matching exact purpose='final', generation, revision, and request binding, and
      // (3) verified immutable retention closure matching deployment, revision, and final backup.
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', del.workspaceId);
      const genPath = workspaceGenerationPath(
        workspaceRoot,
        del.workspaceId,
        row.active_db_generation
      );
      let holdIds: readonly string[];
      try {
        holdIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(genPath, del.workspaceId);
      } catch {
        throw refusal('recovery_required', 'workspace-delete-hold-read', 'execute');
      }
      if (holdIds.length > 0) {
        throw refusal('workspace_deletion_blocked', 'workspace-delete-legal-hold', 'execute');
      }
      const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      let verifiedBackup: {
        readonly manifest: { readonly capturedRevision: number };
        readonly manifestDigest: string;
      };
      try {
        verifiedBackup = verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            del.workspaceId,
            del.recoveryBackupId
          ),
          expectedWorkspaceId: del.workspaceId,
          expectedBackupId: del.recoveryBackupId,
          expectedDeploymentId,
          expectedPurposes: ['final'],
          expectedSourceGeneration: row.active_db_generation,
          expectedRequest: {
            command: commandName,
            requestId: del.requestId,
            actorId: actorUserId,
            inputHash,
          },
          ...(del.recoveryBackupManifestDigest
            ? { expectedManifestDigest: del.recoveryBackupManifestDigest }
            : {}),
        });
      } catch {
        throw refusal('recovery_required', 'workspace-delete-backup-unverified', 'execute');
      }
      if (verifiedBackup.manifest.capturedRevision !== row.revision) {
        throw refusal('recovery_required', 'workspace-delete-backup-revision', 'execute');
      }
      let verifiedClosure: { readonly manifestDigest: string };
      try {
        const closureRoot = existingWorkspaceDeletionClosureRoot(
          dataRoot,
          del.workspaceId,
          del.closureId
        );
        verifiedClosure = verifyWorkspaceDeletionClosure({
          closureRoot,
          expectedDeploymentId,
          workspaceId: del.workspaceId,
          requestId: del.requestId,
          originalOwnerUserId: row.owner_user_id,
          sourceRegistryRevision: row.revision,
          closureId: del.closureId,
          recoveryBackupId: del.recoveryBackupId,
          recoveryBackupManifestDigest: verifiedBackup.manifestDigest,
        });
      } catch {
        throw refusal('recovery_required', 'workspace-delete-closure-unverified', 'execute');
      }
      if (del.closureDigest && verifiedClosure.manifestDigest !== del.closureDigest) {
        throw refusal('recovery_required', 'workspace-delete-closure-digest', 'execute');
      }
      // RG-B5: seal origin-scoped Vault tokens, plans, and active receipts in this SAME transaction
      // BEFORE W8 so the mandatory W8 binding guard verifies the live Vault seal rows in Core DB.
      sealWorkspaceVaultInTx(ctx.tx, del.workspaceId, new Date(ctx.now));
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: 'W8',
        subjectKey: { workspaceId: del.workspaceId },
        expectedVersion: del.expectedRegistryRevision,
        originalKey: chain
          ? archiveResultKey(chainedAttempt(input))
          : workspaceDeleteW8OriginalKey(del.workspaceId, actorUserId, del.requestId),
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: del.workspaceId,
          edgeId: 'W8',
          nextState: 'Deleted',
          command: commandName,
          requestId: del.requestId,
          actor: { kind: 'user', id: actorUserId },
          inputHash,
          archiveOriginalKey: origin ? origin.archiveOriginalKey : null,
          fromRevision: before.revision,
          toRevision: after.revision,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          finalBackupId: del.recoveryBackupId,
          finalManifestDigest: verifiedBackup.manifestDigest,
          closureId: del.closureId,
          closureDigest: verifiedClosure.manifestDigest,
          recoveryBackupId: del.recoveryBackupId,
        }),
        requestId: del.requestId,
        evidence: {
          kind: 'closed',
          ...examinedDatabaseOf(row, row.active_db_generation),
          legalHoldsCheckedZero: true,
          backupVerified: true,
          closureVerified: true,
        },
        committedAt: ctx.now,
        decide: () => ({
          authorized: true,
          patch: { deleteAfter: false, updatedAt: ctx.now },
        }),
        audit: (tx) => {
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId: del.workspaceId,
              action: chain ? 'workspace.archive' : 'workspace.delete',
              category: 'command',
              actor: { kind: 'user', id: actorUserId },
              requestId: del.requestId,
              outcome: 'succeeded',
              resource: `workspace:${del.workspaceId}`,
              resourceRevision: row.revision + 1,
              severity: 'info',
              summary: chain
                ? 'Workspace deleted by the original archive command with a verified backup and retention closure.'
                : 'Workspace deleted with a verified operational backup and retention closure.',
            })
          );
        },
      });
    },
  } as const satisfies StorageWriteSpec<
    Op,
    'core',
    DeleteInput,
    CoreWorkspaceRegistryRecord,
    unknown,
    unknown,
    void
  >;
}

export const workspaceStorageOperations = defineOwnerStorageOperations('Workspace', {
  productProjection: {
    kind: 'read',
    op: 'workspace.product-projection',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const raw = payload as {
        readonly dataRoot?: unknown;
        readonly caller?: unknown;
        readonly projection?: WorkspaceProductProjectionInput;
      } | null;
      if (
        !raw ||
        typeof raw.dataRoot !== 'string' ||
        raw.dataRoot.length === 0 ||
        !raw.projection ||
        typeof raw.projection !== 'object'
      ) {
        throw refusal('invalid_request', 'product-projection', 'validate');
      }
      const workspaceId = WorkspaceIdSchema.safeParse(raw.projection.workspaceId);
      if (!workspaceId.success) {
        throw refusal('invalid_request', 'product-projection-workspaceId', 'validate');
      }
      const caller = parseStorageCaller(raw.caller);
      return {
        dataRoot: raw.dataRoot,
        caller,
        projection: { ...raw.projection, workspaceId: workspaceId.data },
      };
    },
    bindSubject: (input: { readonly projection: WorkspaceProductProjectionInput }) =>
      `workspace:${input.projection.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly projection: WorkspaceProductProjectionInput;
        readonly caller: StorageCaller;
      }
    ) => authorizeWorkspaceCaller(ctx, input.projection.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as WorkspaceProductProjectionResult,
    handler: (
      ctx,
      input: {
        readonly dataRoot: string;
        readonly projection: WorkspaceProductProjectionInput;
      }
    ): WorkspaceProductProjectionResult => {
      const reviewRows = ctx.tx.all<{ readonly artifact_id: string }>(
        'SELECT DISTINCT artifact_id FROM staged_workspace_reviews WHERE workspace_id = ?',
        input.projection.workspaceId
      );
      const reviewArtifactIds = new Set(reviewRows.map((row) => row.artifact_id));
      return projectWorkspaceInTx(ctx.tx, input.dataRoot, input.projection, reviewArtifactIds);
    },
  },

  coreRegistryRead: {
    kind: 'read',
    op: 'workspace.core.registry-read',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const query = CoreRegistryQuerySchema.safeParse(
        (payload as { query?: unknown } | null)?.query
      );
      if (!query.success) {
        throw refusal('invalid_request', 'core-registry-query', 'validate');
      }
      return { caller, query: query.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: { readonly caller: StorageCaller; readonly query: CoreWorkspaceRegistryQuery }
    ) => {
      if (input.caller.kind === 'core') {
        return { allowed: true as const, grant: { caller: input.caller } };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (
        input.query.kind === 'personal-workspace' &&
        !input.caller.isDeploymentAdministrator &&
        input.query.userId !== input.caller.userId
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) => value as CoreWorkspaceRegistryReadResult,
    handler: (
      ctx,
      input: { readonly query: CoreWorkspaceRegistryQuery }
    ): CoreWorkspaceRegistryReadResult => {
      switch (input.query.kind) {
        case 'registry': {
          const row = readRegistryRow(ctx.tx, input.query.workspaceId);
          return {
            kind: 'registry',
            record: row ? projectRegistryRow(row) : null,
          };
        }
        case 'personal-workspace': {
          const resolved = resolvePersonalWorkspaceTargetInTx(ctx.tx, input.query.userId);
          return {
            kind: 'personal-workspace',
            workspaceId: resolved.workspaceId,
            bound: resolved.bound,
          };
        }
        case 'active-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE status = 'active'
               AND lifecycle_state = 'active'
               AND active_db_generation IS NOT NULL
             ORDER BY workspace_id`
          );
          return {
            kind: 'active-list',
            records: rows.map(projectRegistryRow),
          };
        }
        case 'restoring-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE lifecycle_state = 'restoring'
             ORDER BY workspace_id`
          );
          return {
            kind: 'restoring-list',
            records: rows.map(projectRegistryRow),
          };
        }
        case 'archiving-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE lifecycle_state = 'archiving'
             ORDER BY workspace_id`
          );
          return {
            kind: 'archiving-list',
            records: rows.map(projectRegistryRow),
          };
        }
        case 'delete-after-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id,owner_user_id,status,lifecycle_state,active_db_generation,delete_after,revision FROM workspace_registry WHERE lifecycle_state='archived' AND delete_after=1 ORDER BY workspace_id`
          );
          return { kind: 'delete-after-list', records: rows.map(projectRegistryRow) };
        }
        case 'deleted-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE lifecycle_state = 'deleted'
             ORDER BY workspace_id`
          );
          return {
            kind: 'deleted-list',
            records: rows.map(projectRegistryRow),
          };
        }
        case 'deleted-victims': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE lifecycle_state = 'deleted'
             ORDER BY workspace_id`
          );
          const victims: DeletedWorkspaceVictim[] = [];
          for (const row of rows) {
            const orig = ctx.tx.get<{ readonly edge_id: string; readonly intent_json: string }>(
              `SELECT edge_id, intent_json
               FROM lifecycle_original_commits
               WHERE object_name = 'Workspace'
                 AND owner_module = 'Workspace'
                 AND json_extract(intent_json, '$.subjectId') = ?
                 AND edge_id IN ('W8', 'W3')
                 AND committed_state = 'Deleted'
               ORDER BY committed_at DESC
               LIMIT 1`,
              row.workspace_id
            );
            if (!orig) {
              victims.push({
                kind: 'hold',
                workspaceId: row.workspace_id,
                reason: 'missing-terminal-original',
              });
              continue;
            }
            if (orig.edge_id === 'W3') {
              victims.push({ kind: 'w3', workspaceId: row.workspace_id });
              continue;
            }
            try {
              const parsed = WorkspaceDeleteW8IntentSchema.parse(JSON.parse(orig.intent_json));
              if (parsed.subjectId !== row.workspace_id) {
                victims.push({
                  kind: 'hold',
                  workspaceId: row.workspace_id,
                  reason: 'w8-subject-mismatch',
                });
                continue;
              }
              victims.push({
                kind: 'w8',
                workspaceId: row.workspace_id,
                retiredGeneration: parsed.fromGeneration,
                finalBackupId: parsed.finalBackupId,
                finalManifestDigest: parsed.finalManifestDigest,
                closureId: parsed.closureId,
                closureDigest: parsed.closureDigest,
              });
            } catch {
              victims.push({
                kind: 'hold',
                workspaceId: row.workspace_id,
                reason: 'w8-intent-invalid',
              });
            }
          }
          return { kind: 'deleted-victims', victims };
        }
        case 'email-lookup': {
          const normalized = input.query.email.trim().toLowerCase();
          const rows = ctx.tx.all<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM users WHERE lower(trim(email)) = ?',
            normalized
          );
          if (rows.length === 1) {
            return {
              kind: 'email-lookup',
              userId: rows[0]!.id,
              active: rows[0]!.status === 'active',
            };
          }
          const activeRows = rows.filter((row) => row.status === 'active');
          return {
            kind: 'email-lookup',
            userId: activeRows.length === 1 ? (activeRows[0]?.id ?? null) : null,
            active: activeRows.length === 1,
          };
        }
        case 'nanohost-status': {
          const dataRoot = requireWorkerDataRoot(ctx.dataRoot, 'core-registry-nanohost-status');
          return {
            kind: 'nanohost-status',
            status: nanoHostStoreStatusInCoreTx(ctx.tx, dataRoot),
          };
        }
      }
    },
  },

  memberStatusRead: {
    kind: 'read',
    op: 'workspace.sharing.member-status-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireWorkspaceId(payload);
      const targetUserId = UserIdSchema.safeParse(
        (payload as { targetUserId?: unknown } | null)?.targetUserId
      );
      if (!targetUserId.success) {
        throw refusal('invalid_request', 'member-status-target', 'validate');
      }
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      return { workspaceId, targetUserId: targetUserId.data, caller };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => value as { readonly member: WorkspaceMemberRowData | null },
    handler: (
      ctx,
      input: { readonly workspaceId: string; readonly targetUserId: string }
    ): { readonly member: WorkspaceMemberRowData | null } => ({
      member: readMemberRow(ctx.tx, input.workspaceId, input.targetUserId) ?? null,
    }),
  },

  memberList: {
    kind: 'read',
    op: 'workspace.sharing.member-list',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const workspaceId = requireWorkspaceId(payload);
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      return { workspaceId, caller };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => z.array(WorkspaceMemberSchema).parse(value),
    handler: (ctx, input: { readonly workspaceId: string }): WorkspaceMember[] => {
      if (!ctx.coreTx) {
        throw refusal('recovery_required', 'member-list-core-view', 'execute');
      }
      const coreRow = readRegistryRow(ctx.coreTx, input.workspaceId);
      if (!coreRow) {
        return [];
      }
      const rows = ctx.tx.all<WorkspaceMemberRowData>(
        `SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
         FROM workspace_members
         WHERE workspace_id = ?
         ORDER BY user_id ASC`,
        input.workspaceId
      );
      return rows.map((row) => projectWorkspaceMemberRow(row, coreRow.owner_user_id));
    },
  },

  invitationList: {
    kind: 'read',
    op: 'workspace.sharing.invitation-list',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const workspaceId = requireWorkspaceId(payload);
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      return { workspaceId, caller };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) =>
      authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller),
    validateOutput: (value: unknown) => z.array(WorkspaceInvitationSchema).parse(value),
    handler: (ctx, input: { readonly workspaceId: string }): WorkspaceInvitation[] => {
      const now = new Date();
      const rows = ctx.tx.all<WorkspaceInvitationRowData>(
        `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
                status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
         FROM workspace_invitations
         WHERE workspace_id = ?
         ORDER BY created_at DESC, invitation_id DESC`,
        input.workspaceId
      );
      return rows.map((row) => projectWorkspaceInvitationRow(row, now));
    },
  },

  invitationCreate: {
    kind: 'write',
    op: 'workspace.sharing.invitation-create',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'invitation-create-caller'
      );
      const parsed = InvitationCreatePayloadSchema.safeParse(
        (payload as { create?: unknown } | null)?.create
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'invitation-create', 'validate');
      }
      if (parsed.data.inviteeUserId === null && parsed.data.codeDigest === null) {
        throw refusal('invalid_request', 'invitation-target', 'validate');
      }
      return { caller, create: parsed.data };
    },
    bindSubject: (input: { readonly create: z.infer<typeof InvitationCreatePayloadSchema> }) =>
      `workspace:${input.create.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof InvitationCreatePayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.create.workspaceId, input.caller),
    validateOutput: (value: unknown) => WorkspaceInvitationSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly create: z.infer<typeof InvitationCreatePayloadSchema> }
      ) => input.create.invitationId,
      key: (result: WorkspaceInvitation) => result.invitationId,
      project: (
        tx,
        input: { readonly create: z.infer<typeof InvitationCreatePayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readInvitationRow(tx, input.create.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'invitation-create-project', 'project');
        }
        return projectWorkspaceInvitationRow(row, new Date());
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.invitation.create',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof InvitationCreatePayloadSchema>;
      }) => ({
        requestId: input.create.requestId,
        scope: {
          workspaceId: input.create.workspaceId,
          actorId: input.caller.userId,
        },
        semanticInput: {
          inviteeUserId: input.create.inviteeUserId,
          linkOnly: input.create.inviteeUserId === null,
          expiresAt: input.create.expiresAt,
        },
        responseKind: 'workspace_invitation',
        responseId: input.create.invitationId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly create: z.infer<typeof InvitationCreatePayloadSchema>;
        }
      ) => authorizeWorkspaceCaller(ctx, input.create.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        tx,
        input: { readonly create: z.infer<typeof InvitationCreatePayloadSchema> }
      ) => {
        if (readInvitationRow(tx, input.create.workspaceId, input.create.invitationId)) {
          throw refusal('recovery_required', 'invitation-create-prior', 'receipt');
        }

        return 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof InvitationCreatePayloadSchema>;
      }
    ): void => {
      const { create, caller } = input;
      const inviterUserId = caller.userId;
      const nowMs = Date.parse(ctx.now);
      const expiresAt =
        create.expiresAt ??
        new Date(nowMs + WORKSPACE_INVITATION_DEFAULT_LIFETIME_MS).toISOString();
      if (create.inviteeUserId !== null) {
        if (!create.inviteeActive) {
          throw refusal('workspace_invitee_unavailable', 'invitee-inactive', 'execute');
        }
        const member = readMemberRow(ctx.tx, create.workspaceId, create.inviteeUserId);
        if (member?.status === 'active') {
          throw refusal('workspace_invitee_unavailable', 'invitee-already-member', 'execute');
        }
        const existingPending = ctx.tx.get<WorkspaceInvitationRowData>(
          `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
                  status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
           FROM workspace_invitations
           WHERE workspace_id = ? AND invitee_user_id = ? AND status = 'pending'`,
          create.workspaceId,
          create.inviteeUserId
        );
        if (existingPending) {
          if (Date.parse(existingPending.expires_at) > nowMs) {
            throw refusal('workspace_invitee_unavailable', 'invitee-pending-exists', 'execute');
          }
          ctx.tx.run(
            `UPDATE workspace_invitations
             SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
             WHERE invitation_id = ? AND revision = ?`,
            ctx.now,
            ctx.now,
            existingPending.invitation_id,
            existingPending.revision
          );
        }
      }
      ctx.tx.run(
        `INSERT INTO workspace_invitations (
           invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
           status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, 1, ?, ?)`,
        create.invitationId,
        create.workspaceId,
        create.inviteeUserId,
        inviterUserId,
        create.codeDigest,
        expiresAt,
        ctx.now,
        ctx.now
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: create.workspaceId,
          action: 'workspace.invitation.create',
          category: 'system',
          actor: { kind: 'user', id: inviterUserId },
          ...(create.inviteeUserId
            ? { subject: { kind: 'user', id: create.inviteeUserId } as ActorRef }
            : {}),
          requestId: create.requestId,
          outcome: 'succeeded',
          resource: `workspace_invitation:${create.invitationId}`,
          severity: 'info',
          summary: 'Workspace invitation created.',
        })
      );
    },
  },

  invitationRedeem: {
    kind: 'write',
    op: 'workspace.sharing.invitation-redeem',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'invitation-redeem-caller'
      );
      const parsed = InvitationRedeemPayloadSchema.safeParse(
        (payload as { redeem?: unknown } | null)?.redeem
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'invitation-redeem', 'validate');
      }
      return { caller, redeem: parsed.data };
    },
    bindSubject: (input: { readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema> }) =>
      `workspace:${input.redeem.workspaceId}`,
    authorize: (
      _ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema>;
      }
    ) => ({ allowed: true as const, grant: { userId: input.caller.userId } }),
    validateOutput: (value: unknown) => WorkspaceInvitationSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema> }
      ) => input.redeem.invitationId,
      key: (result: WorkspaceInvitation) => result.invitationId,
      project: (
        tx,
        input: { readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readInvitationRow(tx, input.redeem.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'invitation-redeem-project', 'project');
        }
        return projectWorkspaceInvitationRow(row, new Date());
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.invitation.redeem',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema>;
      }) => ({
        requestId: input.redeem.requestId,
        scope: {
          workspaceId: input.redeem.workspaceId,
          actorId: input.caller.userId,
          codeDigest: input.redeem.codeDigest,
        },
        semanticInput: {
          workspaceId: input.redeem.workspaceId,
          codeDigest: input.redeem.codeDigest,
        },
        responseKind: 'workspace_invitation',
        responseId: input.redeem.invitationId,
      }),
      authorizeReplay: (
        _ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema>;
        }
      ) => ({ allowed: true as const, grant: { userId: input.caller.userId } }),
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema>;
      }
    ): void => {
      const { redeem, caller } = input;
      const callerUserId = caller.userId;
      const row = readInvitationRow(ctx.tx, redeem.workspaceId, redeem.invitationId);
      if (
        !row ||
        row.code_digest !== redeem.codeDigest ||
        (row.invitee_user_id !== null && row.invitee_user_id !== callerUserId)
      ) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'invitation-redeem-missing', 'execute');
      }
      if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.parse(ctx.now)) {
        throw refusal('workspace_invitation_not_pending', 'invitation-redeem-state', 'execute');
      }
      const updated = ctx.tx.run(
        `UPDATE workspace_invitations
         SET status = 'accepted', invitee_user_id = ?, accepted_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND invitation_id = ? AND status = 'pending' AND revision = ?`,
        callerUserId,
        ctx.now,
        ctx.now,
        redeem.workspaceId,
        redeem.invitationId,
        row.revision
      );
      if (updated.changes !== 1) {
        throw refusal('revision_conflict', 'invitation-redeem-cas', 'execute');
      }
      upsertActiveMember(ctx.tx, {
        workspaceId: redeem.workspaceId,
        userId: callerUserId,
        invitationId: redeem.invitationId,
        nowIso: ctx.now,
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: redeem.workspaceId,
          action: 'workspace.invitation.redeem',
          category: 'system',
          actor: { kind: 'user', id: callerUserId },
          requestId: redeem.requestId,
          outcome: 'succeeded',
          resource: `workspace_invitation:${redeem.invitationId}`,
          severity: 'info',
          summary: 'Workspace invitation redeemed.',
        })
      );
    },
  },

  invitationAccept: {
    kind: 'write',
    op: 'workspace.sharing.invitation-accept',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'invitation-accept-caller'
      );
      const parsed = InvitationTransitionPayloadSchema.safeParse(
        (payload as { transition?: unknown } | null)?.transition
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'invitation-accept', 'validate');
      }
      return { caller, transition: parsed.data };
    },
    bindSubject: (input: {
      readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
    }) => `workspace:${input.transition.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ) => {
      const row = readInvitationRow(
        ctx.tx,
        input.transition.workspaceId,
        input.transition.invitationId
      );
      if (!row || row.invitee_user_id !== input.caller.userId) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { userId: input.caller.userId } };
    },
    validateOutput: (value: unknown) => WorkspaceInvitationSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> }
      ) => input.transition.invitationId,
      key: (result: WorkspaceInvitation) => result.invitationId,
      project: (
        tx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readInvitationRow(tx, input.transition.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'invitation-accept-project', 'project');
        }
        return projectWorkspaceInvitationRow(row, new Date());
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.invitation.accept',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }) => ({
        requestId: input.transition.requestId,
        scope: {
          workspaceId: input.transition.workspaceId,
          actorId: input.caller.userId,
          targetInvitationId: input.transition.invitationId,
        },
        semanticInput: { expectedRevision: input.transition.expectedRevision },
        responseKind: 'workspace_invitation',
        responseId: input.transition.invitationId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        }
      ) => {
        const row = readInvitationRow(
          ctx.tx,
          input.transition.workspaceId,
          input.transition.invitationId
        );
        return row && row.invitee_user_id === input.caller.userId
          ? { allowed: true as const, grant: { userId: input.caller.userId } }
          : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      },
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ): void => {
      const { transition, caller } = input;
      const actorUserId = caller.userId;
      const row = readInvitationRow(ctx.tx, transition.workspaceId, transition.invitationId);
      if (!row || row.invitee_user_id !== actorUserId) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'invitation-accept-missing', 'execute');
      }
      if (row.revision !== transition.expectedRevision) {
        throw refusal('revision_conflict', 'invitation-accept-rev', 'execute');
      }
      if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.parse(ctx.now)) {
        throw refusal('workspace_invitation_not_pending', 'invitation-accept-state', 'execute');
      }
      const updated = ctx.tx.run(
        `UPDATE workspace_invitations
         SET status = 'accepted', accepted_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND invitation_id = ? AND status = 'pending' AND revision = ?`,
        ctx.now,
        ctx.now,
        transition.workspaceId,
        transition.invitationId,
        transition.expectedRevision
      );
      if (updated.changes !== 1) {
        throw refusal('revision_conflict', 'invitation-accept-cas', 'execute');
      }
      upsertActiveMember(ctx.tx, {
        workspaceId: transition.workspaceId,
        userId: actorUserId,
        invitationId: transition.invitationId,
        nowIso: ctx.now,
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: transition.workspaceId,
          action: 'workspace.invitation.accept',
          category: 'system',
          actor: { kind: 'user', id: actorUserId },
          requestId: transition.requestId,
          outcome: 'succeeded',
          resource: `workspace_invitation:${transition.invitationId}`,
          severity: 'info',
          summary: 'Workspace invitation accepted.',
        })
      );
    },
  },

  invitationDecline: {
    kind: 'write',
    op: 'workspace.sharing.invitation-decline',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'invitation-decline-caller'
      );
      const parsed = InvitationTransitionPayloadSchema.safeParse(
        (payload as { transition?: unknown } | null)?.transition
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'invitation-decline', 'validate');
      }
      return { caller, transition: parsed.data };
    },
    bindSubject: (input: {
      readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
    }) => `workspace:${input.transition.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ) => {
      const row = readInvitationRow(
        ctx.tx,
        input.transition.workspaceId,
        input.transition.invitationId
      );
      if (!row || row.invitee_user_id !== input.caller.userId) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { userId: input.caller.userId } };
    },
    validateOutput: (value: unknown) => WorkspaceInvitationSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> }
      ) => input.transition.invitationId,
      key: (result: WorkspaceInvitation) => result.invitationId,
      project: (
        tx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readInvitationRow(tx, input.transition.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'invitation-decline-project', 'project');
        }
        return projectWorkspaceInvitationRow(row, new Date());
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.invitation.decline',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }) => ({
        requestId: input.transition.requestId,
        scope: {
          workspaceId: input.transition.workspaceId,
          actorId: input.caller.userId,
          targetInvitationId: input.transition.invitationId,
        },
        semanticInput: { expectedRevision: input.transition.expectedRevision },
        responseKind: 'workspace_invitation',
        responseId: input.transition.invitationId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        }
      ) => {
        const row = readInvitationRow(
          ctx.tx,
          input.transition.workspaceId,
          input.transition.invitationId
        );
        return row && row.invitee_user_id === input.caller.userId
          ? { allowed: true as const, grant: { userId: input.caller.userId } }
          : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      },
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ): void => {
      const { transition, caller } = input;
      const actorUserId = caller.userId;
      const row = readInvitationRow(ctx.tx, transition.workspaceId, transition.invitationId);
      if (!row || row.invitee_user_id !== actorUserId) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'invitation-decline-missing', 'execute');
      }
      if (row.revision !== transition.expectedRevision) {
        throw refusal('revision_conflict', 'invitation-decline-rev', 'execute');
      }
      if (row.status !== 'pending' || Date.parse(row.expires_at) <= Date.parse(ctx.now)) {
        throw refusal('workspace_invitation_not_pending', 'invitation-decline-state', 'execute');
      }
      const updated = ctx.tx.run(
        `UPDATE workspace_invitations
         SET status = 'declined', declined_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND invitation_id = ? AND status = 'pending' AND revision = ?`,
        ctx.now,
        ctx.now,
        transition.workspaceId,
        transition.invitationId,
        transition.expectedRevision
      );
      if (updated.changes !== 1) {
        throw refusal('revision_conflict', 'invitation-decline-cas', 'execute');
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: transition.workspaceId,
          action: 'workspace.invitation.decline',
          category: 'system',
          actor: { kind: 'user', id: actorUserId },
          requestId: transition.requestId,
          outcome: 'succeeded',
          resource: `workspace_invitation:${transition.invitationId}`,
          severity: 'info',
          summary: 'Workspace invitation declined.',
        })
      );
    },
  },

  invitationRevoke: {
    kind: 'write',
    op: 'workspace.sharing.invitation-revoke',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'invitation-revoke-caller'
      );
      const parsed = InvitationTransitionPayloadSchema.safeParse(
        (payload as { transition?: unknown } | null)?.transition
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'invitation-revoke', 'validate');
      }
      return { caller, transition: parsed.data };
    },
    bindSubject: (input: {
      readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
    }) => `workspace:${input.transition.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.transition.workspaceId, input.caller),
    validateOutput: (value: unknown) => WorkspaceInvitationSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> }
      ) => input.transition.invitationId,
      key: (result: WorkspaceInvitation) => result.invitationId,
      project: (
        tx,
        input: { readonly transition: z.infer<typeof InvitationTransitionPayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readInvitationRow(tx, input.transition.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'invitation-revoke-project', 'project');
        }
        return projectWorkspaceInvitationRow(row, new Date());
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.invitation.revoke',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }) => ({
        requestId: input.transition.requestId,
        scope: {
          workspaceId: input.transition.workspaceId,
          actorId: input.caller.userId,
          targetInvitationId: input.transition.invitationId,
        },
        semanticInput: { expectedRevision: input.transition.expectedRevision },
        responseKind: 'workspace_invitation',
        responseId: input.transition.invitationId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        }
      ) => authorizeWorkspaceCaller(ctx, input.transition.workspaceId, input.caller),
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
      }
    ): void => {
      const { transition, caller } = input;
      const actorUserId = caller.userId;
      const row = readInvitationRow(ctx.tx, transition.workspaceId, transition.invitationId);
      if (!row) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'invitation-revoke-missing', 'execute');
      }
      if (row.revision !== transition.expectedRevision) {
        throw refusal('revision_conflict', 'invitation-revoke-rev', 'execute');
      }
      if (row.status !== 'pending') {
        throw refusal('workspace_invitation_not_pending', 'invitation-revoke-state', 'execute');
      }
      const updated = ctx.tx.run(
        `UPDATE workspace_invitations
         SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND invitation_id = ? AND status = 'pending' AND revision = ?`,
        ctx.now,
        ctx.now,
        transition.workspaceId,
        transition.invitationId,
        transition.expectedRevision
      );
      if (updated.changes !== 1) {
        throw refusal('revision_conflict', 'invitation-revoke-cas', 'execute');
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: transition.workspaceId,
          action: 'workspace.invitation.revoke',
          category: 'system',
          actor: { kind: 'user', id: actorUserId },
          requestId: transition.requestId,
          outcome: 'succeeded',
          resource: `workspace_invitation:${transition.invitationId}`,
          severity: 'info',
          summary: 'Workspace invitation revoked.',
        })
      );
    },
  },

  memberRemove: {
    kind: 'write',
    op: 'workspace.sharing.member-remove',
    families: ['workspace'],
    readsCore: true,
    lifecycleObjects: ['Gate', 'Turn', 'Item', 'Agent'],
    effects: (ctx, input: { readonly remove: z.infer<typeof MemberRemovePayloadSchema> }) =>
      memberRequestEffects(ctx.tx, input.remove.memberUserId),
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'member-remove-caller'
      );
      const parsed = MemberRemovePayloadSchema.safeParse(
        (payload as { remove?: unknown } | null)?.remove
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'member-remove', 'validate');
      }
      if (parsed.data.mode === 'leave' && caller.userId !== parsed.data.memberUserId) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'member-leave-self', 'validate');
      }
      return { caller, remove: parsed.data };
    },
    bindSubject: (input: { readonly remove: z.infer<typeof MemberRemovePayloadSchema> }) =>
      `workspace:${input.remove.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly remove: z.infer<typeof MemberRemovePayloadSchema>;
      }
    ) => {
      if (input.remove.mode === 'leave') {
        const selfRow = readMemberRow(ctx.tx, input.remove.workspaceId, input.caller.userId);
        return selfRow
          ? { allowed: true as const, grant: { userId: input.caller.userId } }
          : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!ctx.coreTx) {
        throw refusal('recovery_required', 'member-remove-auth-core-view', 'authorize');
      }
      const coreRow = readRegistryRow(ctx.coreTx, input.remove.workspaceId);
      if (!coreRow) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (
        !input.caller.isDeploymentAdministrator &&
        input.caller.userId !== coreRow.owner_user_id
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return authorizeWorkspaceCaller(ctx, input.remove.workspaceId, input.caller);
    },
    validateOutput: (value: unknown) => WorkspaceMemberSchema.parse(value),
    answer: {
      requested: (_ctx, input: { readonly remove: z.infer<typeof MemberRemovePayloadSchema> }) =>
        input.remove.memberUserId,
      key: (result: WorkspaceMember) => result.userId,
      project: (
        tx,
        input: { readonly remove: z.infer<typeof MemberRemovePayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readMemberRow(tx, input.remove.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'member-remove-project', 'project');
        }
        return projectWorkspaceMemberRow(row, '');
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.member.remove',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly remove: z.infer<typeof MemberRemovePayloadSchema>;
      }) => ({
        requestId: `${input.remove.mode}:${input.remove.requestId}`,
        scope: {
          workspaceId: input.remove.workspaceId,
          actorId: input.caller.userId,
          targetUserId: input.remove.memberUserId,
        },
        semanticInput: {
          mode: input.remove.mode,
          expectedRevision: input.remove.expectedRevision,
        },
        responseKind: 'workspace_member',
        responseId: input.remove.memberUserId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly remove: z.infer<typeof MemberRemovePayloadSchema>;
        }
      ) => {
        if (input.remove.mode === 'leave') {
          return input.caller.userId === input.remove.memberUserId
            ? { allowed: true as const, grant: { userId: input.caller.userId } }
            : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (!ctx.coreTx) {
          throw refusal('recovery_required', 'member-remove-replay-core-view', 'authorize');
        }
        const coreRow = readRegistryRow(ctx.coreTx, input.remove.workspaceId);
        if (!coreRow) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (
          !input.caller.isDeploymentAdministrator &&
          input.caller.userId !== coreRow.owner_user_id
        ) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return authorizeWorkspaceCaller(ctx, input.remove.workspaceId, input.caller);
      },
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly remove: z.infer<typeof MemberRemovePayloadSchema>;
      }
    ): void => {
      const { remove, caller } = input;
      const actorUserId = caller.userId;
      // A-IDN-22: read authoritative owner from Core DB view inside the single-threaded worker.
      if (!ctx.coreTx) {
        throw refusal('recovery_required', 'member-remove-core-view', 'execute');
      }
      const coreRow = readRegistryRow(ctx.coreTx, remove.workspaceId);
      if (!coreRow || coreRow.lifecycle_state !== 'active') {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'member-remove-registry', 'execute');
      }
      if (remove.memberUserId === coreRow.owner_user_id) {
        throw refusal('workspace_owner_transfer_required', 'owner-cannot-leave', 'execute');
      }
      const existing = readMemberRow(ctx.tx, remove.workspaceId, remove.memberUserId);
      if (!existing) {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'member-missing', 'execute');
      }
      if (existing.status === 'removed' || existing.revision !== remove.expectedRevision) {
        throw refusal('revision_conflict', 'member-remove-rev', 'execute');
      }
      const updated = ctx.tx.run(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND revision = ?`,
        ctx.now,
        ctx.now,
        remove.workspaceId,
        remove.memberUserId,
        remove.expectedRevision
      );
      if (updated.changes !== 1) {
        throw refusal('revision_conflict', 'member-remove-cas', 'execute');
      }
      endRequestsOfMember(ctx.tx, {
        workspaceId: remove.workspaceId,
        userId: remove.memberUserId,
        actor: { kind: 'user', id: actorUserId },
        now: ctx.now,
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: remove.workspaceId,
          action: remove.mode === 'leave' ? 'workspace.leave' : 'workspace.member.remove',
          category: 'system',
          actor: { kind: 'user', id: actorUserId },
          subject: { kind: 'user', id: remove.memberUserId },
          requestId: remove.requestId,
          outcome: 'succeeded',
          resource: `workspace_member:${remove.memberUserId}`,
          severity: 'info',
          summary: remove.mode === 'leave' ? 'Workspace member left.' : 'Workspace member removed.',
        })
      );
    },
  },

  memberAdmitRecovery: {
    kind: 'write',
    op: 'workspace.sharing.member-admit-recovery',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'member-admit-recovery-caller'
      );
      const parsed = MemberAdmitRecoveryPayloadSchema.safeParse(
        (payload as { admit?: unknown } | null)?.admit
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'member-admit-recovery', 'validate');
      }
      return { caller, admit: parsed.data };
    },
    bindSubject: (input: { readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema> }) =>
      `workspace:${input.admit.workspaceId}`,
    authorize: (
      _ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
      }
    ) => {
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      return { allowed: true as const, grant: { userId: input.caller.userId } };
    },
    validateOutput: (value: unknown) => WorkspaceMemberSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
        }
      ) => input.caller.userId,
      key: (result: WorkspaceMember) => result.userId,
      project: (
        tx,
        input: { readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readMemberRow(tx, input.admit.workspaceId, stored.responseId);
        if (!row) {
          throw refusal('recovery_required', 'member-admit-recovery-project', 'project');
        }
        return projectWorkspaceMemberRow(row, '');
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.access.recover.admit',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
      }) => ({
        requestId: input.admit.requestId,
        scope: {
          workspaceId: input.admit.workspaceId,
          actorId: input.caller.userId,
        },
        semanticInput: { administratorUserId: input.caller.userId },
        responseKind: 'workspace_member',
        responseId: input.caller.userId,
      }),
      authorizeReplay: (
        _ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
        }
      ) =>
        input.caller.isDeploymentAdministrator
          ? { allowed: true as const, grant: { userId: input.caller.userId } }
          : { allowed: false as const, refusal: 'deployment_admin_required' as const },
      checkPriorEffectOnMiss: (
        _tx: unknown,
        _input: unknown,
        expired: StoredIdempotencyReceipt | null
      ) => onlyReceiptTells(expired),
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
      }
    ): void => {
      const administratorUserId = input.caller.userId;
      upsertActiveMember(ctx.tx, {
        workspaceId: input.admit.workspaceId,
        userId: administratorUserId,
        invitationId: null,
        nowIso: ctx.now,
        revokePendingInvites: true,
      });
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.admit.workspaceId,
          action: 'workspace.access.recover',
          category: 'system',
          actor: { kind: 'user', id: administratorUserId },
          requestId: input.admit.requestId,
          outcome: 'succeeded',
          resource: `workspace_member:${administratorUserId}`,
          severity: 'info',
          summary: 'Deployment administrator admitted to Workspace.',
        })
      );
    },
  },

  recordUpdate: {
    kind: 'write',
    op: 'workspace.record.update',
    families: ['workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-record-update-caller'
      );
      const parsed = WorkspaceRecordUpdatePayloadSchema.safeParse(
        (payload as { update?: unknown } | null)?.update
      );
      if (!parsed.success || (parsed.data.name !== undefined && !parsed.data.dataRoot)) {
        throw refusal('invalid_request', 'workspace-record-update', 'validate');
      }
      return { caller, update: parsed.data };
    },
    bindSubject: (input: { readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema> }) =>
      `workspace:${input.update.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.update.workspaceId, input.caller),
    validateOutput: (value: unknown) =>
      value as {
        readonly workspaceId: string;
        readonly revision: number;
        readonly updatedAt: string;
        readonly configSyncCompleted: boolean;
        readonly baseConfigDigest: string | null;
      },
    answer: {
      requested: (
        _ctx,
        input: { readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema> }
      ) => input.update.workspaceId,
      key: (result: { readonly workspaceId: string }) => result.workspaceId,
      project: (
        tx,
        input: { readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = tx.get<{
          readonly id: string;
          readonly schemaVersion: unknown;
          readonly revision: number;
          readonly record_json: string;
        }>(
          'SELECT id, schema_version AS schemaVersion, revision, record_json FROM control_workspaces WHERE id = ?',
          stored.responseId
        );
        if (!row || row.id !== input.update.workspaceId) {
          throw refusal('recovery_required', 'workspace-record-update-project', 'project');
        }
        const parsed = readRetainedV1(
          row,
          () => JSON.parse(row.record_json) as Record<string, unknown>
        );
        const configSyncCompleted =
          earlierWorkspaceUpdate(tx, row.id, input.update.requestId) === 'completed';
        let baseConfigDigest: string | null = null;
        if (input.update.name !== undefined && !configSyncCompleted && input.update.dataRoot) {
          const configPath = resolveDataRootPath(
            input.update.dataRoot,
            'workspaces',
            row.id,
            'config',
            'workspace.jsonc'
          );
          try {
            const rawConfigText = readCanonicalTextFile(configPath);
            WorkspaceConfigSchema.parse(parseJsoncObject(rawConfigText, configPath));
            baseConfigDigest = sha256Hex(rawConfigText);
          } catch {
            baseConfigDigest = null;
          }
        }
        return {
          workspaceId: row.id,
          revision: row.revision,
          updatedAt:
            typeof parsed.updatedAt === 'string' ? parsed.updatedAt : input.update.updatedAt,
          configSyncCompleted,
          baseConfigDigest,
        };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.update',
      keyFromInput: (input: {
        readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema>;
      }) => ({
        requestId: input.update.requestId,
        scope: { workspaceId: input.update.workspaceId },
        semanticInput: {
          ...(input.update.name !== undefined ? { name: input.update.name } : {}),
          ...(input.update.kind !== undefined ? { kind: input.update.kind } : {}),
        },
        responseKind: 'workspace',
        responseId: input.update.workspaceId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: StorageCaller;
          readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema>;
        },
        receipt
      ) => {
        const decision = authorizeWorkspaceCaller(ctx, input.update.workspaceId, input.caller);
        // The live receipt commits before the file work, so it does not prove completion. The table
        // asks this before it compares the input: an unknown outcome is recovery_required even for a
        // changed input (A-PRT-106). With no receipt, checkPriorEffectOnMiss has decided already.
        if (!decision.allowed || receipt === null) return decision;
        return earlierWorkspaceUpdate(ctx.tx, input.update.workspaceId, input.update.requestId) ===
          'completed'
          ? decision
          : { allowed: false as const, refusal: 'recovery_required' as const };
      },
      // Audit keeps the identity of every committed update, and the file work starts only after that
      // commit. So no Audit means no effect, and a resend that runs as new undoes nothing of its own.
      // Audit does not keep the input, so a completed update with no live receipt spends the key
      // (A-PRT-103), whether its expired receipt is kept or removed (A-PRT-109).
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: { readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema> },
        expired: StoredIdempotencyReceipt | null
      ): EarlierRequest => {
        switch (earlierWorkspaceUpdate(tx, input.update.workspaceId, input.update.requestId)) {
          case 'none':
            return onlyReceiptTells(expired);
          case 'unconfirmed':
            return 'unknown';
          case 'completed':
            return 'key-used';
        }
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly update: z.infer<typeof WorkspaceRecordUpdatePayloadSchema>;
      }
    ): void => {
      const row = ctx.tx.get<{
        readonly schemaVersion: unknown;
        readonly revision: number;
        readonly record_json: string;
      }>(
        'SELECT schema_version AS schemaVersion, revision, record_json FROM control_workspaces WHERE id = ?',
        input.update.workspaceId
      );
      if (!row) {
        throw refusal('not_found', 'workspace-record-missing', 'execute');
      }
      const retained = readRetainedV1(
        row,
        () => JSON.parse(row.record_json) as Record<string, unknown>
      );
      if (input.update.kind !== undefined) {
        const currentKind = retained.kind;
        if (
          (currentKind === 'personal' && input.update.kind !== 'personal') ||
          (currentKind !== 'personal' && input.update.kind === 'personal')
        ) {
          throw refusal('invalid_request', 'workspace-kind-immutable', 'execute');
        }
      }
      // Never replace workspace.jsonc inside SQLite, and never persist editable names in SQLite
      // (workspace.jsonc is the single owner per review2-n1-4f0842d45 A1, retained-work-metadata-v1.ts).
      if (input.update.name !== undefined) {
        const dataRoot = ctx.dataRoot ?? input.update.dataRoot;
        if (!dataRoot) {
          throw refusal('invalid_request', 'workspace-update-root', 'execute');
        }
        const configPath = resolveDataRootPath(
          dataRoot,
          'workspaces',
          input.update.workspaceId,
          'config',
          'workspace.jsonc'
        );
        const currentText = readCanonicalTextFile(configPath);
        WorkspaceConfigSchema.parse(parseJsoncObject(currentText, configPath));
      }
      const {
        status: _droppedStatus,
        nameConfigProjection: _droppedNameProjection,
        ...rest
      } = retained;
      const next = writeRetainedV1({
        ...rest,
        ...(input.update.kind !== undefined ? { kind: input.update.kind } : {}),
        updatedAt: input.update.updatedAt,
      });
      ctx.tx.run(
        `UPDATE control_workspaces
         SET revision = revision + 1, record_json = ?
         WHERE id = ? AND revision = ?`,
        JSON.stringify(next),
        input.update.workspaceId,
        row.revision
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.update.workspaceId,
          action: 'workspace.update',
          category: 'command',
          actor: { kind: 'user', id: input.caller.userId },
          requestId: input.update.requestId,
          outcome: 'succeeded',
          resource: `workspace:${input.update.workspaceId}`,
          resourceRevision: row.revision + 1,
          severity: 'info',
          summary: 'Workspace metadata updated.',
        })
      );
      // Without a name there is no file work, so this commit completes the update.
      if (input.update.name === undefined) {
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: input.update.workspaceId,
            action: 'workspace.update.completed',
            category: 'command',
            actor: { kind: 'user', id: input.caller.userId },
            requestId: input.update.requestId,
            outcome: 'succeeded',
            resource: `workspace:${input.update.workspaceId}`,
            resourceRevision: row.revision + 1,
            severity: 'info',
            summary: 'Workspace update completed.',
          })
        );
      }
    },
  },

  confirmUpdateConfigSync: {
    kind: 'write',
    op: 'workspace.record.update-confirm',
    families: ['workspace'],
    whileArchiving: true,
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-record-update-confirm-caller'
      );
      const parsed = WorkspaceRecordUpdateConfirmPayloadSchema.safeParse(
        (payload as { confirm?: unknown } | null)?.confirm
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-record-update-confirm', 'validate');
      }
      return { caller, confirm: parsed.data };
    },
    bindSubject: (input: {
      readonly confirm: z.infer<typeof WorkspaceRecordUpdateConfirmPayloadSchema>;
    }) => `workspace:${input.confirm.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly confirm: z.infer<typeof WorkspaceRecordUpdateConfirmPayloadSchema>;
      }
    ) => authorizeWorkspaceCaller(ctx, input.confirm.workspaceId, input.caller),
    validateOutput: (value: unknown) => z.strictObject({ recorded: z.boolean() }).parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly confirm: z.infer<typeof WorkspaceRecordUpdateConfirmPayloadSchema>;
      }
    ): { readonly recorded: boolean } => {
      const resource = `workspace:${input.confirm.workspaceId}`;
      const prior = ctx.tx.get<{ readonly resourceRevision: number | null }>(
        `SELECT resource_revision AS resourceRevision
         FROM audit_events
         WHERE workspace_id = ?
           AND action = 'workspace.update'
           AND request_id = ?
           AND resource = ?
           AND outcome = 'succeeded'
         LIMIT 1`,
        input.confirm.workspaceId,
        input.confirm.requestId,
        resource
      );
      if (!prior) {
        throw refusal('recovery_required', 'workspace-update-confirm-missing', 'execute');
      }
      const existing = ctx.tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok
         FROM audit_events
         WHERE workspace_id = ?
           AND action = 'workspace.update.completed'
           AND request_id = ?
           AND resource = ?
           AND outcome = 'succeeded'
         LIMIT 1`,
        input.confirm.workspaceId,
        input.confirm.requestId,
        resource
      );
      if (existing) {
        return { recorded: false };
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.confirm.workspaceId,
          action: 'workspace.update.completed',
          category: 'command',
          actor: { kind: 'user', id: input.caller.userId },
          requestId: input.confirm.requestId,
          outcome: 'succeeded',
          resource,
          ...(prior.resourceRevision !== null ? { resourceRevision: prior.resourceRevision } : {}),
          severity: 'info',
          summary: 'Workspace configuration name synchronized.',
        })
      );
      return { recorded: true };
    },
  },

  personalWorkspaceReserve: {
    kind: 'write',
    op: 'workspace.personal.reserve',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = PersonalWorkspaceReservePayloadSchema.safeParse(
        (payload as { reserve?: unknown } | null)?.reserve
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'personal-workspace-reserve', 'validate');
      }
      return { caller, reserve: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly reserve: z.infer<typeof PersonalWorkspaceReservePayloadSchema>;
      }
    ) => {
      if (input.caller.kind !== 'core') {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.reserve.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (
      ctx,
      input: { readonly reserve: z.infer<typeof PersonalWorkspaceReservePayloadSchema> }
    ): readonly LifecycleEffect[] => {
      const { workspaceId } = resolvePersonalWorkspaceTargetInTx(ctx.tx, input.reserve.userId);
      const existing = readRegistryRow(ctx.tx, workspaceId);
      if (!existing) {
        return [
          {
            object: 'Workspace',
            subjectKey: { workspaceId },
            endsIn: ['Restoring'],
          },
        ];
      }
      if (existing.lifecycle_state === 'active' || existing.lifecycle_state === 'restoring') {
        return [
          {
            object: 'Workspace',
            subjectKey: { workspaceId },
            endsIn: [LIFECYCLE_STATE_FROM_COLUMN[existing.lifecycle_state]],
            optional: true,
          },
        ];
      }
      return [];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        ctx,
        input: { readonly reserve: z.infer<typeof PersonalWorkspaceReservePayloadSchema> }
      ) => resolvePersonalWorkspaceTargetInTx(ctx.tx, input.reserve.userId).workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: { readonly reserve: z.infer<typeof PersonalWorkspaceReservePayloadSchema> }
      ): CoreWorkspaceRegistryRecord => {
        const { workspaceId } = resolvePersonalWorkspaceTargetInTx(tx, input.reserve.userId);
        const row = readRegistryRow(tx, workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'personal-workspace-reserve-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly reserve: z.infer<typeof PersonalWorkspaceReservePayloadSchema> }
    ): void => {
      const { workspaceId, bound } = resolvePersonalWorkspaceTargetInTx(
        ctx.tx,
        input.reserve.userId
      );
      const existing = readRegistryRow(ctx.tx, workspaceId);
      if (existing) {
        if (
          existing.owner_user_id !== input.reserve.userId ||
          !isReservedPersonalWorkspaceInTx(ctx.tx, existing)
        ) {
          throw refusal('conflict', 'personal-workspace-owner', 'execute');
        }
        if (existing.lifecycle_state === 'active') {
          if (existing.active_db_generation === null) {
            throw refusal('recovery_required', 'personal-workspace-active-gen', 'execute');
          }
          const dataRoot = requireWorkerDataRoot(
            ctx.dataRoot ?? input.reserve.dataRoot,
            'personal-workspace-reserve-root'
          );
          const activeGenPath = workspaceGenerationPath(
            resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
            workspaceId,
            existing.active_db_generation
          );
          let activeKind: z.infer<typeof WorkspaceKindSchema> | undefined;
          const verifiedPersonal = verifyExistingWorkspaceGeneration(activeGenPath, (wsReadTx) => {
            const wsRow = wsReadTx.get<{
              readonly schemaVersion: unknown;
              readonly record_json: string;
            }>(
              'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
              workspaceId
            );
            if (!wsRow) {
              throw new Error('Active personal Workspace is missing control_workspaces row.');
            }
            const parsedWs = StoredWorkspaceV1Schema.parse(
              readRetainedV1(wsRow, () => JSON.parse(wsRow.record_json))
            );
            activeKind = parsedWs.kind;
          });
          if (!verifiedPersonal || activeKind !== 'personal') {
            throw refusal('conflict', 'personal-workspace-kind-mismatch', 'execute');
          }
          if (!bound) {
            const boundResult = ctx.tx.run(
              `UPDATE users
               SET personal_workspace_id = ?
               WHERE id = ? AND (personal_workspace_id IS NULL OR personal_workspace_id = ?)`,
              workspaceId,
              input.reserve.userId,
              workspaceId
            );
            if (boundResult.changes !== 1) {
              throw refusal('conflict', 'personal-workspace-bind-cas', 'execute');
            }
          }
          return;
        }
        if (existing.lifecycle_state === 'restoring') {
          if (existing.active_db_generation !== null) {
            throw refusal(
              'workspace_lifecycle_conflict',
              'personal-workspace-restoring-gen',
              'execute'
            );
          }
          return;
        }
        throw refusal('workspace_lifecycle_conflict', 'personal-workspace-state', 'execute');
      }
      runObjectFactWrite(ctx.tx, {
        kind: 'create',
        object: 'Workspace',
        ownerModule: 'Workspace',
        subjectKey: { workspaceId },
        initialState: 'Restoring',
        originalKey: `workspace-create:personal:${input.reserve.userId}:${workspaceId}`,
        committedAt: ctx.now,
        decide: () => ({
          authorized: true,
          data: { ownerUserId: input.reserve.userId, createdAt: ctx.now },
        }),
      });
    },
  },

  workspaceCreateReserve: {
    kind: 'write',
    op: 'workspace.create.reserve',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-create-reserve-caller'
      );
      const parsed = WorkspaceCreateReservePayloadSchema.safeParse(
        (payload as { create?: unknown } | null)?.create
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-create-reserve', 'validate');
      }
      return { caller, create: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
      }
    ) => {
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (
      _ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
      }
    ): readonly LifecycleEffect[] => [
      {
        object: 'Workspace',
        subjectKey: {
          workspaceId: WorkspaceIdSchema.parse(
            deriveEntityId('ws', ['workspace.create', input.caller.userId, input.create.requestId])
          ),
        },
        endsIn: ['Restoring'],
      },
    ],
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
        }
      ) =>
        WorkspaceIdSchema.parse(
          deriveEntityId('ws', ['workspace.create', input.caller.userId, input.create.requestId])
        ),
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: {
          readonly caller: UserStorageCaller;
          readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
        },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const expectedId = WorkspaceIdSchema.parse(
          deriveEntityId('ws', ['workspace.create', input.caller.userId, input.create.requestId])
        );
        const row = readRegistryRow(tx, stored.responseId);
        if (!row || row.workspace_id !== expectedId) {
          throw refusal('recovery_required', 'workspace-create-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.create',
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
      }) => ({
        requestId: input.create.requestId,
        scope: { ownerUserId: input.caller.userId },
        semanticInput: { name: input.create.name },
        responseKind: 'workspace',
        responseId: WorkspaceIdSchema.parse(
          deriveEntityId('ws', ['workspace.create', input.caller.userId, input.create.requestId])
        ),
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
        }
      ) => {
        if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        tx,
        input: {
          readonly caller: UserStorageCaller;
          readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
        }
      ) => {
        const workspaceId = WorkspaceIdSchema.parse(
          deriveEntityId('ws', ['workspace.create', input.caller.userId, input.create.requestId])
        );
        if (readRegistryRow(tx, workspaceId)) {
          throw refusal('recovery_required', 'workspace-create-prior', 'receipt');
        }

        return 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly create: z.infer<typeof WorkspaceCreateReservePayloadSchema>;
      }
    ): void => {
      const ownerUserId = input.caller.userId;
      const workspaceId = WorkspaceIdSchema.parse(
        deriveEntityId('ws', ['workspace.create', ownerUserId, input.create.requestId])
      );
      runObjectFactWrite(ctx.tx, {
        kind: 'create',
        object: 'Workspace',
        ownerModule: 'Workspace',
        subjectKey: { workspaceId },
        initialState: 'Restoring',
        originalKey: `workspace-create:${ownerUserId}:${input.create.requestId}`,
        requestId: input.create.requestId,
        committedAt: ctx.now,
        decide: () => ({
          authorized: true,
          data: { ownerUserId, createdAt: ctx.now },
        }),
      });
    },
  },

  generationStage: {
    kind: 'write',
    op: 'workspace.generation.stage',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceGenerationStagePayloadSchema.safeParse(
        (payload as { stage?: unknown } | null)?.stage
      );
      if (!parsed.success || (!parsed.data.verifyOnly && !parsed.data.workspaceKind)) {
        throw refusal('invalid_request', 'workspace-generation-stage', 'validate');
      }
      return { caller, stage: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      value as {
        readonly workspaceId: string;
        readonly verified: boolean;
        readonly workspaceKind?: z.infer<typeof WorkspaceKindSchema> | undefined;
        readonly name?: string | undefined;
      },
    answer: {
      requested: (
        _ctx,
        input: { readonly stage: z.infer<typeof WorkspaceGenerationStagePayloadSchema> }
      ) => input.stage.workspaceId,
      key: (result: { readonly workspaceId: string }) => result.workspaceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly stage: z.infer<typeof WorkspaceGenerationStagePayloadSchema> }
    ) => {
      const { stage } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? stage.dataRoot,
        'generation-stage-root'
      );
      const row = readRegistryRow(ctx.tx, stage.workspaceId);
      // Initial creation staging only applies to a brand-new Restoring Workspace with no prior database (A2).
      if (
        !row ||
        row.lifecycle_state !== 'restoring' ||
        row.owner_user_id !== stage.ownerUserId ||
        row.active_db_generation !== null ||
        stage.generation !== 1
      ) {
        throw refusal('workspace_lifecycle_conflict', 'generation-stage-state', 'execute');
      }
      const reservedPersonal = isReservedPersonalWorkspaceInTx(ctx.tx, row);
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', stage.workspaceId);
      const targetPath = workspaceGenerationPath(
        workspaceRoot,
        stage.workspaceId,
        stage.generation
      );
      const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');

      const verifySeededRows = (wsReadTx: StorageReadTx): z.infer<typeof WorkspaceKindSchema> => {
        const wsRow = wsReadTx.get<{
          readonly schemaVersion: unknown;
          readonly record_json: string;
        }>(
          'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
          stage.workspaceId
        );
        if (!wsRow) {
          throw new Error('Staged Workspace generation is missing control_workspaces row.');
        }
        const parsedWs = StoredWorkspaceV1Schema.parse(
          readRetainedV1(wsRow, () => JSON.parse(wsRow.record_json))
        );
        const memberRow = wsReadTx.get<{ readonly status: string }>(
          'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
          stage.workspaceId,
          stage.ownerUserId
        );
        if (memberRow?.status !== 'active') {
          throw new Error('Staged Workspace generation is missing active owner membership.');
        }
        return parsedWs.kind;
      };

      if (stage.verifyOnly) {
        if (!existsSync(configPath)) {
          return { workspaceId: stage.workspaceId, verified: false };
        }
        let existingName: string;
        try {
          existingName = WorkspaceConfigSchema.parse(
            parseJsoncObject(readCanonicalTextFile(configPath), configPath)
          ).workspace.name;
        } catch {
          return { workspaceId: stage.workspaceId, verified: false };
        }
        let discoveredKind: z.infer<typeof WorkspaceKindSchema> | undefined;
        const ok = verifyExistingWorkspaceGeneration(targetPath, (wsReadTx) => {
          discoveredKind = verifySeededRows(wsReadTx);
        });
        // review2-n1-3b9ed6e8e A2: recovery verification must match the original reservation kind.
        if (!ok || !discoveredKind || (discoveredKind === 'personal') !== reservedPersonal) {
          return { workspaceId: stage.workspaceId, verified: false };
        }
        return {
          workspaceId: stage.workspaceId,
          verified: true,
          workspaceKind: discoveredKind,
          name: existingName,
        };
      }

      const stageKind = stage.workspaceKind;
      if (!stageKind || (stageKind === 'personal') !== reservedPersonal) {
        throw refusal('conflict', 'generation-stage-kind-mismatch', 'execute');
      }

      ensureWorkspaceLayout(dataRoot, stage.workspaceId);
      if (!existsSync(configPath)) {
        writeWorkspaceConfigFile(configPath, {
          schemaVersion: 1,
          workspace: { name: stage.name },
        });
      } else {
        WorkspaceConfigSchema.parse(
          parseJsoncObject(readCanonicalTextFile(configPath), configPath)
        );
      }
      stageNewWorkspaceGeneration(
        targetPath,
        (wsTx) => {
          const retained = writeRetainedV1({
            id: stage.workspaceId,
            kind: stageKind,
            createdAt: ctx.now,
            updatedAt: ctx.now,
          });
          wsTx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES (?, 1, 1, ?)`,
            stage.workspaceId,
            JSON.stringify(retained)
          );
          wsTx.run(
            `INSERT INTO workspace_members (
               workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
             ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`,
            stage.workspaceId,
            stage.ownerUserId,
            ctx.now,
            ctx.now,
            ctx.now
          );
        },
        (wsReadTx) => {
          verifySeededRows(wsReadTx);
        }
      );
      return {
        workspaceId: stage.workspaceId,
        verified: true,
        workspaceKind: stageKind,
        name: stage.name,
      };
    },
  },

  lifecycleActivate: {
    kind: 'write',
    op: 'workspace.lifecycle.activate',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceLifecycleActivatePayloadSchema.safeParse(
        (payload as { activate?: unknown } | null)?.activate
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-lifecycle-activate', 'validate');
      }
      return { caller, activate: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    effects: (
      _ctx,
      input: { readonly activate: z.infer<typeof WorkspaceLifecycleActivatePayloadSchema> }
    ): readonly LifecycleEffect[] => [
      {
        object: 'Workspace',
        subjectKey: { workspaceId: input.activate.workspaceId },
        endsIn: ['Active'],
        expectedVersion: input.activate.expectedRegistryRevision,
      },
    ],
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly activate: z.infer<typeof WorkspaceLifecycleActivatePayloadSchema> }
      ) => input.activate.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: { readonly activate: z.infer<typeof WorkspaceLifecycleActivatePayloadSchema> }
      ) => {
        const row = readRegistryRow(tx, input.activate.workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'workspace-activate-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly activate: z.infer<typeof WorkspaceLifecycleActivatePayloadSchema> }
    ): void => {
      const { activate } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? activate.dataRoot,
        'workspace-activate-root'
      );
      const row = readRegistryRow(ctx.tx, activate.workspaceId);
      if (!row) {
        throw refusal('not_found', 'workspace-activate-missing', 'execute');
      }
      // Initial creation W1 only activates a Restoring Workspace that has never had a database (A2).
      if (
        row.lifecycle_state !== 'restoring' ||
        row.active_db_generation !== null ||
        activate.generation !== 1
      ) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-activate-state', 'execute');
      }
      if (row.revision !== activate.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-activate-rev', 'execute');
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', activate.workspaceId);
      const genPath = workspaceGenerationPath(
        workspaceRoot,
        activate.workspaceId,
        activate.generation
      );
      const configPath = join(workspaceRoot, 'config', 'workspace.jsonc');
      if (!existsSync(genPath) || statSync(genPath).size === 0 || !existsSync(configPath)) {
        throw refusal('recovery_required', 'workspace-activate-staged-missing', 'execute');
      }
      // Verify staged generation integrity, control_workspaces kind, and active owner membership (A3).
      let stagedKind: z.infer<typeof WorkspaceKindSchema> | undefined;
      const verifiedStaged = verifyExistingWorkspaceGeneration(genPath, (wsReadTx) => {
        const wsRow = wsReadTx.get<{
          readonly schemaVersion: unknown;
          readonly record_json: string;
        }>(
          'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
          activate.workspaceId
        );
        if (!wsRow) {
          throw new Error('Staged Workspace generation is missing control_workspaces row.');
        }
        const parsedWs = StoredWorkspaceV1Schema.parse(
          readRetainedV1(wsRow, () => JSON.parse(wsRow.record_json))
        );
        const ownerMember = wsReadTx.get<{ readonly status: string }>(
          'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
          activate.workspaceId,
          row.owner_user_id
        );
        if (ownerMember?.status !== 'active') {
          throw new Error('Staged Workspace generation is missing active owner membership.');
        }
        stagedKind = parsedWs.kind;
      });
      if (!verifiedStaged || !stagedKind) {
        throw refusal('recovery_required', 'workspace-activate-staged-invalid', 'execute');
      }
      // review2-n1-3b9ed6e8e A2: check staged kind against the original reservation and enforce personal binding.
      const reservedPersonal = isReservedPersonalWorkspaceInTx(ctx.tx, row);
      if ((stagedKind === 'personal') !== reservedPersonal) {
        throw refusal('conflict', 'workspace-activate-kind-mismatch', 'execute');
      }
      if (reservedPersonal) {
        if (activate.bindPersonalForUserId !== row.owner_user_id) {
          throw refusal('conflict', 'workspace-activate-personal-binding-required', 'execute');
        }
        const resolvedPersonal = resolvePersonalWorkspaceTargetInTx(
          ctx.tx,
          activate.bindPersonalForUserId
        );
        if (resolvedPersonal.workspaceId !== activate.workspaceId) {
          throw refusal('conflict', 'workspace-activate-personal-binding', 'execute');
        }
        // Commit personal_workspace_id in the same transaction BEFORE W1 so the W1 binding guard verifies it.
        const bound = ctx.tx.run(
          `UPDATE users
           SET personal_workspace_id = ?
           WHERE id = ? AND (personal_workspace_id IS NULL OR personal_workspace_id = ?)`,
          activate.workspaceId,
          activate.bindPersonalForUserId,
          activate.workspaceId
        );
        if (bound.changes !== 1) {
          throw refusal('conflict', 'workspace-activate-personal-cas', 'execute');
        }
      } else if (activate.bindPersonalForUserId !== undefined) {
        throw refusal('conflict', 'workspace-activate-personal-owner', 'execute');
      }
      // Preserve original creation audit across both ordinary W1 and boot recovery W1 (B1).
      let createAuditRequestId: string | null = null;
      if (activate.auditCreate) {
        if (activate.auditCreate.actorUserId !== row.owner_user_id) {
          throw refusal('conflict', 'workspace-activate-audit-actor', 'execute');
        }
        createAuditRequestId = activate.auditCreate.requestId;
      } else if (!reservedPersonal) {
        const receiptRow = ctx.tx.get<{ readonly request_id: string }>(
          `SELECT request_id
           FROM idempotency_requests
           WHERE command_name = 'workspace.create' AND response_id = ?
           ORDER BY created_at ASC
           LIMIT 1`,
          activate.workspaceId
        );
        createAuditRequestId = receiptRow?.request_id ?? null;
      }
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: 'W1',
        subjectKey: { workspaceId: activate.workspaceId },
        expectedVersion: activate.expectedRegistryRevision,
        // This operation finishes a first creation. A Workspace that already had a database refuses.
        evidence: {
          kind: 'staged',
          ...examinedDatabaseOf(row, activate.generation),
          replaces: null,
          workspaceKind: stagedKind,
          ownerActive: true,
        },
        originalKey: `workspace-w1:${activate.workspaceId}:gen${activate.generation}:rev${activate.expectedRegistryRevision}`,
        requestId: activate.requestId ?? createAuditRequestId ?? null,
        committedAt: ctx.now,
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: activate.workspaceId,
          edgeId: 'W1',
          nextState: 'Active',
          command: reservedPersonal ? 'workspace.personal-create' : 'workspace.create',
          requestId: activate.requestId ?? createAuditRequestId ?? null,
          actor: { kind: 'user', id: row.owner_user_id },
          inputHash: null,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          fromRevision: before.revision,
          toRevision: after.revision,
        }),
        decide: () => ({
          authorized: true,
          patch: { activeDbGeneration: activate.generation, updatedAt: ctx.now },
        }),
        audit: (tx) => {
          if (createAuditRequestId) {
            const existingAudit = tx.get<{ readonly ok: number }>(
              `SELECT 1 AS ok
               FROM audit_events
               WHERE workspace_id = ? AND action = 'workspace.create' AND request_id = ?
               LIMIT 1`,
              activate.workspaceId,
              createAuditRequestId
            );
            if (!existingAudit) {
              appendAuditEvent(
                tx,
                prepareAuditEvent({
                  workspaceId: activate.workspaceId,
                  action: 'workspace.create',
                  category: 'system',
                  actor: { kind: 'user', id: row.owner_user_id },
                  requestId: createAuditRequestId,
                  outcome: 'succeeded',
                  resource: `workspace:${activate.workspaceId}`,
                  severity: 'info',
                  summary: 'Workspace created.',
                })
              );
            }
          }
        },
      });
    },
  },

  lifecycleAbortCreate: {
    kind: 'write',
    op: 'workspace.lifecycle.abort-restoring',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceLifecycleAbortPayloadSchema.safeParse(
        (payload as { abort?: unknown } | null)?.abort
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-lifecycle-abort', 'validate');
      }
      return { caller, abort: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    effects: (
      ctx,
      input: { readonly abort: z.infer<typeof WorkspaceLifecycleAbortPayloadSchema> }
    ): readonly LifecycleEffect[] => {
      const row = readRegistryRow(ctx.tx, input.abort.workspaceId);
      if (!row || row.lifecycle_state !== 'restoring') return [];
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.abort.workspaceId },
          endsIn: [row.active_db_generation === null ? 'Deleted' : 'Archived'],
          expectedVersion: input.abort.expectedRegistryRevision,
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly abort: z.infer<typeof WorkspaceLifecycleAbortPayloadSchema> }
      ) => input.abort.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: { readonly abort: z.infer<typeof WorkspaceLifecycleAbortPayloadSchema> }
      ) => {
        const row = readRegistryRow(tx, input.abort.workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'workspace-abort-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly abort: z.infer<typeof WorkspaceLifecycleAbortPayloadSchema> }
    ): void => {
      const { abort } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? abort.dataRoot,
        'workspace-abort-root'
      );
      const row = readRegistryRow(ctx.tx, abort.workspaceId);
      if (!row || row.lifecycle_state !== 'restoring') {
        throw refusal('workspace_lifecycle_conflict', 'workspace-abort-state', 'execute');
      }
      if (row.revision !== abort.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-abort-rev', 'execute');
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', abort.workspaceId);
      // Derive unpublished candidate strictly from stored active_db_generation so W2 never touches predecessor (A1).
      const candidateGeneration = (row.active_db_generation ?? 0) + 1;
      const edgeId = row.active_db_generation === null ? 'W3' : 'W2';
      let evidence: WorkspaceEdgeEvidence | undefined;
      let restoreOriginalKey: string | null = null;
      if (edgeId === 'W2') {
        const predecessorGeneration = row.active_db_generation!;
        const predecessorPath = workspaceGenerationPath(
          workspaceRoot,
          abort.workspaceId,
          predecessorGeneration
        );
        const readable = verifyExistingWorkspaceGeneration(predecessorPath, (wsReadTx) => {
          const wsRow = wsReadTx.get<{ readonly id: string }>(
            'SELECT id FROM control_workspaces WHERE id = ?',
            abort.workspaceId
          );
          if (!wsRow) {
            throw new Error('Predecessor Workspace generation is missing control_workspaces row.');
          }
        });
        if (!readable) {
          throw refusal('recovery_required', 'workspace-abort-predecessor-unreadable', 'execute');
        }
        const w7Original = ctx.tx.get<{ readonly original_key: string }>(
          `SELECT original_key
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace'
             AND edge_id = 'W7'
             AND original_key LIKE ?
             AND json_extract(intent_json, '$.toRevision') = ?
           ORDER BY committed_at DESC
           LIMIT 1`,
          `workspace-w7:${abort.workspaceId}:%`,
          row.revision
        );
        restoreOriginalKey = w7Original?.original_key ?? null;
        evidence = { kind: 'readable', ...examinedDatabaseOf(row, predecessorGeneration) };
      }
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId,
        subjectKey: { workspaceId: abort.workspaceId },
        expectedVersion: abort.expectedRegistryRevision,
        originalKey: `workspace-${edgeId.toLowerCase()}:${abort.workspaceId}:gen${candidateGeneration}:rev${abort.expectedRegistryRevision}`,
        ...(evidence ? { evidence } : {}),
        committedAt: ctx.now,
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: abort.workspaceId,
          edgeId,
          nextState: edgeId === 'W3' ? 'Deleted' : 'Archived',
          command: edgeId === 'W3' ? 'workspace.create-abort' : 'workspace.restore-abort',
          requestId: null,
          actor: { kind: 'core', id: 'core' },
          inputHash: null,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          fromRevision: before.revision,
          toRevision: after.revision,
          ...(edgeId === 'W2'
            ? { restoreOriginalKey, w7Revision: before.revision }
            : { creationOriginalKey: `workspace-create:${abort.workspaceId}` }),
        }),
        decide: () => ({
          authorized: true,
          patch: { updatedAt: ctx.now },
        }),
      });
      // File retirement happens ONLY after W2/W3 commits, never inside the Core transaction (gaps-ws-restore-1222.md).
    },
  },

  ownershipTransfer: createOwnershipTransferSpec(
    'workspace.sharing.ownership-transfer',
    'workspace.ownership.transfer',
    false
  ),

  accessRecoverOwner: createOwnershipTransferSpec(
    'workspace.sharing.access-recover-owner',
    'workspace.access.recover',
    true
  ),

  sharingServerAudit: {
    kind: 'write',
    op: 'workspace.sharing.server-audit',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = z
        .strictObject({
          workspaceId: WorkspaceIdSchema,
          action: z.enum([
            'workspace.invitation.create',
            'workspace.invitation.accept',
            'workspace.invitation.decline',
            'workspace.invitation.revoke',
            'workspace.invitation.redeem',
            'workspace.member.remove',
            'workspace.leave',
            'workspace.access.recover.add-self-as-member',
          ]),
          actorUserId: UserIdSchema,
          subjectUserId: UserIdSchema.optional(),
          requestId: RequestIdSchema,
          resource: z.string().min(1),
          resourceRevision: z.number().int().positive(),
          summary: z.string().min(1),
        })
        .safeParse((payload as { audit?: unknown } | null)?.audit);
      if (!parsed.success) {
        throw refusal('invalid_request', 'sharing-server-audit', 'validate');
      }
      return { caller, audit: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) => z.strictObject({ recorded: z.boolean() }).parse(value),
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly audit: {
          readonly workspaceId: string;
          readonly action:
            | 'workspace.invitation.create'
            | 'workspace.invitation.accept'
            | 'workspace.invitation.decline'
            | 'workspace.invitation.revoke'
            | 'workspace.invitation.redeem'
            | 'workspace.member.remove'
            | 'workspace.leave'
            | 'workspace.access.recover.add-self-as-member';
          readonly actorUserId: string;
          readonly subjectUserId?: string;
          readonly requestId: string;
          readonly resource: string;
          readonly resourceRevision: number;
          readonly summary: string;
        };
      }
    ): { readonly recorded: boolean } => {
      const { audit } = input;
      const existing = ctx.tx.get<{ readonly ok: number }>(
        `SELECT 1 AS ok
         FROM audit_events
         WHERE action = ? AND request_id = ? AND workspace_id = ? AND resource = ? AND outcome = 'succeeded'
         LIMIT 1`,
        audit.action,
        audit.requestId,
        audit.workspaceId,
        audit.resource
      );
      if (existing) {
        return { recorded: false };
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: audit.workspaceId,
          action: audit.action,
          category: 'command',
          actor: { kind: 'user', id: audit.actorUserId },
          ...(audit.subjectUserId && audit.subjectUserId !== audit.actorUserId
            ? { subject: { kind: 'user', id: audit.subjectUserId } as ActorRef }
            : {}),
          requestId: audit.requestId,
          outcome: 'succeeded',
          resource: audit.resource,
          resourceRevision: audit.resourceRevision,
          severity: 'info',
          summary: audit.summary,
        })
      );
      return { recorded: true };
    },
  },

  drainWorkspaceWork: {
    kind: 'write',
    op: 'workspace.lifecycle.drain-work',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Gate', 'Item', 'Agent', 'Goal'],
    readsCore: true,
    whileArchiving: true,
    validateInput: (payload: unknown): DrainInput => ({
      // Both the effects declaration and the write use this worker clock sample, never a caller deadline.
      checkedAt: Date.now(),
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
      revision: z
        .number()
        .int()
        .positive()
        .parse((payload as { revision?: unknown } | null)?.revision),
    }),
    bindSubject: (input: DrainInput) => `workspace:${input.workspaceId}`,
    authorize: (_ctx, input: DrainInput) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx, input: DrainInput) => input.workspaceId,
      project: (tx, input: DrainInput) => {
        return {
          workspaceId: input.workspaceId,
          waiting: tx.all<{ turnId: string; deadline: string }>(
            `SELECT id AS turnId,json_extract(record_json,'$.abort_deadline_at') AS deadline FROM control_turns WHERE status='Cancelling'`
          ),
        };
      },
      key: (result: { workspaceId: string }) => result.workspaceId,
    },
    effects: (ctx, input: DrainInput) => {
      const { reader, drain } = archiveDrain(ctx, input);
      return archiveWorkEffects(reader, drain);
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          workspaceId: WorkspaceIdSchema,
          waiting: z.array(z.strictObject({ turnId: TurnIdSchema, deadline: z.iso.datetime() })),
        })
        .parse(value),
    handler: (ctx, input: DrainInput) => {
      const { reader, drain, requestId } = archiveDrain(ctx, input);
      settleWorkspaceWork(
        { ...reader, tx: ctx.tx, now: ctx.now, generation: ctx.generation, requestId },
        drain
      );
    },
  },

  archiveOriginRead: {
    kind: 'read',
    op: 'workspace.lifecycle.archive-origin',
    families: ['core'],
    validateInput: (payload: unknown) =>
      z
        .strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          workspaceId: WorkspaceIdSchema,
          revision: z.int().positive(),
        })
        .parse(payload),
    bindSubject: () => 'core',
    authorize: (_ctx, input: { caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: null }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z.strictObject({ requestId: RequestIdSchema, actorUserId: UserIdSchema }).parse(value),
    handler: (ctx, input: { workspaceId: string; revision: number }) => {
      const row = readRegistryRow(ctx.tx, input.workspaceId);
      if (!row || row.lifecycle_state !== 'archiving' || row.revision !== input.revision)
        throw refusal('revision_conflict', 'archive-origin', 'read');
      const start = archiveStart(ctx.tx, row);
      return { requestId: start.requestId, actorUserId: start.actor.id };
    },
  },

  drainWorkCensusRead: {
    kind: 'read',
    op: 'workspace.lifecycle.drain-work-census',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          unfinishedWork: z.number().int().nonnegative(),
          cancelling: z.int().nonnegative(),
        })
        .parse(value),
    handler: (ctx, input: { workspaceId: string }) => ({
      unfinishedWork: countUnfinishedWorkInTx(ctx.tx, input.workspaceId),
      cancelling: ctx.tx.get<{ n: number }>(
        "SELECT count(*) AS n FROM control_turns WHERE status='Cancelling'"
      )!.n,
    }),
  },

  drainHostingCensusRead: {
    kind: 'read',
    op: 'workspace.lifecycle.drain-hosting-census',
    families: ['nanohost'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      generation: z
        .number()
        .int()
        .positive()
        .parse((payload as { generation?: unknown } | null)?.generation),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: () => 'nanohost',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z.strictObject({ unfinishedHosting: z.number().int().nonnegative() }).parse(value),
    handler: (
      ctx,
      input: { readonly workspaceId: string; generation: number }
    ): { readonly unfinishedHosting: number } => ({
      unfinishedHosting: countUnfinishedHostingInTx(ctx.tx, input.workspaceId, input.generation),
    }),
  },

  deletionHoldCheck: {
    kind: 'read',
    op: 'workspace.lifecycle.deletion-holds',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly workspaceId: string; readonly caller: StorageCaller }) => {
      if (input.caller.kind === 'core' || input.caller.isDeploymentAdministrator) {
        return { allowed: true as const, grant: { caller: input.caller } };
      }
      return authorizeWorkspaceCaller(ctx, input.workspaceId, input.caller);
    },
    validateOutput: (value: unknown) =>
      z.strictObject({ holdRecordIds: z.array(z.string()) }).parse(value),
    handler: (
      ctx,
      input: { readonly workspaceId: string }
    ): { readonly holdRecordIds: string[] } => {
      const evidenceIds = ctx.tx
        .all<{ readonly evidence_bundle_id: string }>(
          `SELECT evidence_bundle_id
           FROM evidence_bundles
           WHERE workspace_id = ? AND retention_class = 'legal-hold'
           ORDER BY evidence_bundle_id`,
          input.workspaceId
        )
        .map((row) => row.evidence_bundle_id);
      const quarantineRows = ctx.tx.all<{ readonly id: string; readonly payloadJson: string }>(
        `SELECT quarantine_record_id AS id, payload_json AS payloadJson
         FROM workspace_quarantine_records
         WHERE workspace_id = ?
         ORDER BY quarantine_record_id`,
        input.workspaceId
      );
      const quarantineIds: string[] = [];
      for (const row of quarantineRows) {
        try {
          const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
          if (parsed.retentionClass === 'legal-hold') {
            quarantineIds.push(row.id);
          }
        } catch {
          // Malformed quarantine row fails closed as holding deletion until inspected.
          quarantineIds.push(row.id);
        }
      }
      return { holdRecordIds: [...new Set([...evidenceIds, ...quarantineIds])].sort() };
    },
  },

  memberRowsRead: {
    kind: 'read',
    op: 'workspace.sharing.member-rows-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core' || input.caller.isDeploymentAdministrator
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: 'deployment_admin_required' as const },
    validateOutput: (value: unknown) => z.array(RestoredWorkspaceMemberSeedSchema).parse(value),
    handler: (ctx, input: { readonly workspaceId: string }): RestoredWorkspaceMemberSeed[] => {
      const rows = ctx.tx.all<WorkspaceMemberRowData>(
        `SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
         FROM workspace_members
         WHERE workspace_id = ?
         ORDER BY user_id ASC`,
        input.workspaceId
      );
      return rows.map((row) => ({
        workspace_id: row.workspace_id,
        user_id: row.user_id,
        status: row.status === 'removed' ? 'removed' : 'active',
        invitation_id: row.invitation_id,
        joined_at: row.joined_at,
        removed_at: row.removed_at,
        revision: row.revision,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }));
    },
  },

  invitationRowsRead: {
    kind: 'read',
    op: 'workspace.sharing.invitation-rows-read',
    families: ['workspace'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core' || input.caller.isDeploymentAdministrator
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: 'deployment_admin_required' as const },
    validateOutput: (value: unknown) => z.array(RestoredWorkspaceInvitationSeedSchema).parse(value),
    handler: (ctx, input: { readonly workspaceId: string }): RestoredWorkspaceInvitationSeed[] => {
      const rows = ctx.tx.all<WorkspaceInvitationRowData>(
        `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
                status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
         FROM workspace_invitations
         WHERE workspace_id = ?
         ORDER BY invitation_id ASC`,
        input.workspaceId
      );
      return rows.map((row) => ({
        invitation_id: row.invitation_id,
        workspace_id: row.workspace_id,
        invitee_user_id: row.invitee_user_id,
        inviter_user_id: row.inviter_user_id,
        code_digest: row.code_digest,
        status:
          row.status === 'accepted' || row.status === 'declined' || row.status === 'revoked'
            ? row.status
            : 'pending',
        expires_at: row.expires_at,
        accepted_at: row.accepted_at,
        declined_at: row.declined_at,
        revoked_at: row.revoked_at,
        revision: row.revision,
        created_at: row.created_at,
        updated_at: row.updated_at,
      }));
    },
  },

  restoreReceiptRead: {
    kind: 'read',
    op: 'workspace.lifecycle.restore-receipt-read',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-receipt-caller'
      );
      const parsed = WorkspaceRestoreReceiptReadSchema.safeParse(
        (payload as { query?: unknown } | null)?.query
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-receipt-read', 'validate');
      }
      return { caller, query: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly query: z.infer<typeof WorkspaceRestoreReceiptReadSchema>;
      }
    ) => {
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .discriminatedUnion('status', [
          z.strictObject({ status: z.literal('none') }),
          z.strictObject({ status: z.literal('conflict') }),
          z.strictObject({
            status: z.literal('match'),
            record: CoreWorkspaceRegistryRecordSchema,
            interruptedTurnIds: z.array(z.string().min(1)),
          }),
        ])
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly query: z.infer<typeof WorkspaceRestoreReceiptReadSchema>;
      }
    ):
      | { readonly status: 'none' }
      | { readonly status: 'conflict' }
      | {
          readonly status: 'match';
          readonly record: CoreWorkspaceRegistryRecord;
          readonly interruptedTurnIds: readonly string[];
        } => {
      const requestKey = storageIdempotencyKey('workspace.restore', input.query.requestId, {
        workspaceId: input.query.workspaceId,
        actorId: input.caller.userId,
      });
      const receipt = ctx.tx.get<{
        readonly command_name: string;
        readonly input_hash: string;
        readonly response_kind: string;
        readonly response_id: string;
        readonly expires_at: string | null;
      }>(
        `SELECT command_name, input_hash, response_kind, response_id, expires_at
         FROM idempotency_requests
         WHERE request_key = ?`,
        requestKey
      );
      const expectedHash = sha256CanonicalJson({
        workspaceId: input.query.workspaceId,
        backupId: input.query.backupId,
        acknowledgeLostSafety: input.query.acknowledgeLostSafety,
      });
      const findPriorW1 = () =>
        ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
          `SELECT original_key, intent_json
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace'
             AND edge_id = 'W1'
             AND request_id = ?
             AND original_key LIKE ?
             AND json_extract(intent_json, '$.actor.id') = ?
           ORDER BY committed_at DESC
           LIMIT 1`,
          input.query.requestId,
          `workspace-w1-restore:${input.query.workspaceId}:%`,
          input.caller.userId
        );
      if (receipt) {
        if (
          receipt.command_name !== 'workspace.restore' ||
          receipt.response_kind !== 'workspace_registry' ||
          receipt.response_id !== input.query.workspaceId
        ) {
          throw refusal('recovery_required', 'workspace-restore-receipt-shape', 'read');
        }
        const expired = receipt.expires_at !== null && Date.parse(receipt.expires_at) <= Date.now();
        if (!expired) {
          if (receipt.input_hash !== expectedHash) {
            return { status: 'conflict' };
          }
          const row = readRegistryRow(ctx.tx, receipt.response_id);
          if (!row || row.workspace_id !== input.query.workspaceId) {
            throw refusal('recovery_required', 'workspace-restore-receipt-row', 'read');
          }
          const originalRow = findPriorW1();
          if (!originalRow) {
            throw refusal(
              'recovery_required',
              'workspace-restore-receipt-original-missing',
              'read'
            );
          }
          const parsedIntent = JSON.parse(originalRow.intent_json) as {
            readonly sourceBackupId?: unknown;
            readonly backupId?: unknown;
            readonly interruptedTurnIds?: unknown;
          };
          const recordedBackup =
            typeof parsedIntent.sourceBackupId === 'string'
              ? parsedIntent.sourceBackupId
              : typeof parsedIntent.backupId === 'string'
                ? parsedIntent.backupId
                : null;
          if (recordedBackup !== input.query.backupId) {
            throw refusal('recovery_required', 'workspace-restore-receipt-backup-mismatch', 'read');
          }
          const interruptedTurnIds =
            Array.isArray(parsedIntent.interruptedTurnIds) &&
            parsedIntent.interruptedTurnIds.every(
              (item): item is string => typeof item === 'string' && item.length > 0
            )
              ? [...parsedIntent.interruptedTurnIds]
              : [];
          return { status: 'match', record: projectRegistryRow(row), interruptedTurnIds };
        }
      }
      // On receipt miss or expiry, check durable W1 original commits (A-PRT-106 / A-PRT-109).
      const priorW1 = findPriorW1();
      if (priorW1) {
        throw refusal('recovery_required', 'workspace-restore-expired-prior', 'read');
      }
      return { status: 'none' };
    },
  },

  restorePreflightRead: {
    kind: 'read',
    op: 'workspace.lifecycle.restore-preflight',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-preflight-caller'
      );
      const parsed = WorkspaceRestorePreflightReadSchema.safeParse(
        (payload as { preflight?: unknown } | null)?.preflight
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-preflight', 'validate');
      }
      return { caller, preflight: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { readonly caller: UserStorageCaller }) => {
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema,
          holdRecordIds: z.array(z.string().min(1)),
          currentMembers: z.array(RestoredWorkspaceMemberSeedSchema),
          currentInvitations: z.array(RestoredWorkspaceInvitationSeedSchema),
        })
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly preflight: z.infer<typeof WorkspaceRestorePreflightReadSchema>;
      }
    ) => {
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? input.preflight.dataRoot,
        'workspace-restore-preflight-root'
      );
      const row = readRegistryRow(ctx.tx, input.preflight.workspaceId);
      if (!row) {
        throw refusal('not_found', 'workspace-restore-preflight-missing', 'read');
      }
      if (row.lifecycle_state !== 'archived') {
        throw refusal('workspace_lifecycle_conflict', 'workspace-restore-preflight-state', 'read');
      }
      if (row.delete_after !== 0) {
        throw refusal(
          'workspace_lifecycle_conflict',
          'workspace-restore-preflight-delete-after',
          'read'
        );
      }
      if (row.active_db_generation === null) {
        throw refusal('recovery_required', 'workspace-restore-preflight-gen-missing', 'read');
      }
      const predecessorPath = workspaceGenerationPath(
        workspaceLiveDir(dataRoot, input.preflight.workspaceId),
        input.preflight.workspaceId,
        row.active_db_generation
      );
      let holdRecordIds: readonly string[];
      try {
        holdRecordIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(
          predecessorPath,
          input.preflight.workspaceId
        );
      } catch {
        throw refusal('recovery_required', 'workspace-restore-preflight-hold-read', 'read');
      }
      let currentMembers: RestoredWorkspaceMemberSeed[] = [];
      let currentInvitations: RestoredWorkspaceInvitationSeed[] = [];
      try {
        withReadOnlyTxInWorker(predecessorPath, (wsTx) => {
          const wsRow = wsTx.get<{ readonly id: string }>(
            'SELECT id FROM control_workspaces WHERE id = ?',
            input.preflight.workspaceId
          );
          if (!wsRow) {
            throw new Error('Predecessor Workspace generation is missing control_workspaces row.');
          }
          currentMembers = wsTx.all<RestoredWorkspaceMemberSeed>(
            `SELECT workspace_id, user_id, status, invitation_id, joined_at, removed_at,
                    revision, created_at, updated_at
             FROM workspace_members
             WHERE workspace_id = ?
             ORDER BY user_id ASC`,
            input.preflight.workspaceId
          );
          currentInvitations = wsTx.all<RestoredWorkspaceInvitationSeed>(
            `SELECT invitation_id, workspace_id, invitee_user_id, inviter_user_id, code_digest,
                    status, expires_at, accepted_at, declined_at, revoked_at, revision,
                    created_at, updated_at
             FROM workspace_invitations
             WHERE workspace_id = ?
             ORDER BY invitation_id ASC`,
            input.preflight.workspaceId
          );
        });
      } catch {
        throw refusal('recovery_required', 'workspace-restore-preflight-db-unreadable', 'read');
      }
      return {
        record: projectRegistryRow(row),
        holdRecordIds: [...holdRecordIds],
        currentMembers,
        currentInvitations,
      };
    },
  },

  restoreOriginalLookup: {
    kind: 'read',
    op: 'workspace.lifecycle.restore-original-lookup',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceRestoreOriginalLookupSchema.safeParse(
        (payload as { query?: unknown } | null)?.query
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-original-lookup', 'validate');
      }
      return { caller, query: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { readonly caller: StorageCaller }) => {
      if (input.caller.kind === 'core') {
        return { allowed: true as const, grant: { caller: input.caller } };
      }
      if (
        input.caller.kind === 'user' &&
        input.caller.isDeploymentAdministrator &&
        isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)
      ) {
        return { allowed: true as const, grant: { caller: input.caller } };
      }
      return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema.nullable(),
          w7: z
            .strictObject({
              originalKey: z.string(),
              fromGeneration: z.number().int().positive(),
              toRevision: z.number().int().positive(),
              sourceBackupId: z.string().nullable(),
              preservationBackupId: z.string().nullable(),
            })
            .nullable(),
          w1: z
            .strictObject({
              originalKey: z.string(),
              fromGeneration: z.number().int().positive(),
              toGeneration: z.number().int().positive(),
              toRevision: z.number().int().positive(),
              interruptedTurnIds: z.array(z.string().min(1)),
            })
            .nullable(),
          w2: z
            .strictObject({
              originalKey: z.string(),
              fromGeneration: z.number().int().positive(),
              toRevision: z.number().int().positive(),
            })
            .nullable(),
        })
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly query: z.infer<typeof WorkspaceRestoreOriginalLookupSchema>;
      }
    ) => {
      const { workspaceId, w7Revision, restoreOriginalKey } = input.query;
      const row = readRegistryRow(ctx.tx, workspaceId);
      const parseIntent = (raw: string): Record<string, unknown> => {
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return {};
        }
      };
      const w7Row = restoreOriginalKey
        ? ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
            `SELECT original_key, intent_json
             FROM lifecycle_original_commits
             WHERE object_name = 'Workspace' AND edge_id = 'W7' AND original_key = ?
             LIMIT 1`,
            restoreOriginalKey
          )
        : w7Revision !== undefined
          ? ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
              `SELECT original_key, intent_json
               FROM lifecycle_original_commits
               WHERE object_name = 'Workspace'
                 AND edge_id = 'W7'
                 AND original_key LIKE ?
                 AND json_extract(intent_json, '$.toRevision') = ?
               ORDER BY committed_at DESC
               LIMIT 1`,
              `workspace-w7:${workspaceId}:%`,
              w7Revision
            )
          : undefined;
      const w7Intent = w7Row ? parseIntent(w7Row.intent_json) : null;
      const resolvedW7Key = restoreOriginalKey ?? w7Row?.original_key;
      const resolvedW7Rev =
        w7Revision ?? (typeof w7Intent?.toRevision === 'number' ? w7Intent.toRevision : undefined);

      const w1Row = resolvedW7Key
        ? ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
            `SELECT original_key, intent_json
             FROM lifecycle_original_commits
             WHERE object_name = 'Workspace'
               AND edge_id = 'W1'
               AND original_key LIKE ?
               AND json_extract(intent_json, '$.restoreOriginalKey') = ?
             ORDER BY committed_at DESC
             LIMIT 1`,
            `workspace-w1-restore:${workspaceId}:%`,
            resolvedW7Key
          )
        : resolvedW7Rev !== undefined
          ? ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
              `SELECT original_key, intent_json
               FROM lifecycle_original_commits
               WHERE object_name = 'Workspace'
                 AND edge_id = 'W1'
                 AND original_key LIKE ?
                 AND json_extract(intent_json, '$.w7Revision') = ?
               ORDER BY committed_at DESC
               LIMIT 1`,
              `workspace-w1-restore:${workspaceId}:%`,
              resolvedW7Rev
            )
          : undefined;
      const w1Intent = w1Row ? parseIntent(w1Row.intent_json) : null;

      const w2Row =
        resolvedW7Rev !== undefined
          ? ctx.tx.get<{ readonly original_key: string; readonly intent_json: string }>(
              `SELECT original_key, intent_json
               FROM lifecycle_original_commits
               WHERE object_name = 'Workspace'
                 AND edge_id = 'W2'
                 AND original_key LIKE ?
                 AND json_extract(intent_json, '$.w7Revision') = ?
               ORDER BY committed_at DESC
               LIMIT 1`,
              `workspace-w2:${workspaceId}:%`,
              resolvedW7Rev
            )
          : undefined;
      const w2Intent = w2Row ? parseIntent(w2Row.intent_json) : null;

      return {
        record: row ? projectRegistryRow(row) : null,
        w7:
          w7Row &&
          typeof w7Intent?.fromGeneration === 'number' &&
          typeof w7Intent?.toRevision === 'number'
            ? {
                originalKey: w7Row.original_key,
                fromGeneration: w7Intent.fromGeneration,
                toRevision: w7Intent.toRevision,
                sourceBackupId:
                  typeof w7Intent.sourceBackupId === 'string' ? w7Intent.sourceBackupId : null,
                preservationBackupId:
                  typeof w7Intent.preservationBackupId === 'string'
                    ? w7Intent.preservationBackupId
                    : null,
              }
            : null,
        w1:
          w1Row &&
          typeof w1Intent?.fromGeneration === 'number' &&
          typeof w1Intent?.toGeneration === 'number' &&
          typeof w1Intent?.toRevision === 'number'
            ? {
                originalKey: w1Row.original_key,
                fromGeneration: w1Intent.fromGeneration,
                toGeneration: w1Intent.toGeneration,
                toRevision: w1Intent.toRevision,
                interruptedTurnIds:
                  Array.isArray(w1Intent.interruptedTurnIds) &&
                  w1Intent.interruptedTurnIds.every(
                    (id): id is string => typeof id === 'string' && id.length > 0
                  )
                    ? [...w1Intent.interruptedTurnIds]
                    : [],
              }
            : null,
        w2:
          w2Row &&
          typeof w2Intent?.fromGeneration === 'number' &&
          typeof w2Intent?.toRevision === 'number'
            ? {
                originalKey: w2Row.original_key,
                fromGeneration: w2Intent.fromGeneration,
                toRevision: w2Intent.toRevision,
              }
            : null,
      };
    },
  },

  deletionClosureStage: {
    kind: 'write',
    op: 'workspace.deletion.closure-stage',
    whileFrozen: (input: { readonly stage: z.infer<typeof WorkspaceDeletionClosureStageSchema> }) =>
      input.stage.workspaceId,
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceDeletionClosureStageSchema.safeParse(
        (payload as { stage?: unknown } | null)?.stage
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-deletion-closure-stage', 'validate');
      }
      return { caller, stage: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly stage: z.infer<typeof WorkspaceDeletionClosureStageSchema>;
      }
    ) => {
      if (input.caller.kind === 'core') {
        return { allowed: true as const, grant: { caller: input.caller } };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const row = readRegistryRow(ctx.tx, input.stage.workspaceId);
      if (!row) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!input.caller.isDeploymentAdministrator && row.owner_user_id !== input.caller.userId) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          closureId: z.string().min(1),
          manifestDigest: SealedBackupDigestSchema,
        })
        .parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly stage: z.infer<typeof WorkspaceDeletionClosureStageSchema> }
      ) => input.stage.closureId,
      key: (result: { readonly closureId: string }) => result.closureId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: { readonly stage: z.infer<typeof WorkspaceDeletionClosureStageSchema> }
    ): { readonly closureId: string; readonly manifestDigest: string } => {
      const { stage } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? stage.dataRoot,
        'workspace-deletion-closure-root'
      );
      const row = readRegistryRow(ctx.tx, stage.workspaceId);
      if (!row || row.lifecycle_state !== 'archived' || row.active_db_generation === null) {
        throw refusal(
          'workspace_lifecycle_conflict',
          'workspace-deletion-closure-state',
          'execute'
        );
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, row.owner_user_id)) {
        throw refusal(
          'workspace_deletion_blocked',
          'workspace-deletion-closure-owner-inactive',
          'execute'
        );
      }
      if (row.revision !== stage.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-deletion-closure-rev', 'execute');
      }
      // Refuse ANY collision or unreadable entry at closureRoot; never treat error as absence.
      const targetClosureRoot = workspaceDeletionClosureRoot(
        dataRoot,
        stage.workspaceId,
        stage.closureId
      );
      let existingEntry: ReturnType<typeof lstatSync> | undefined;
      try {
        existingEntry = lstatSync(targetClosureRoot, { throwIfNoEntry: false });
      } catch {
        throw refusal('recovery_required', 'workspace-deletion-closure-stat', 'execute');
      }
      if (existingEntry) {
        throw refusal('recovery_required', 'workspace-deletion-closure-collision', 'execute');
      }
      const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      try {
        const backupCheck = verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            stage.workspaceId,
            stage.recoveryBackupId
          ),
          expectedWorkspaceId: stage.workspaceId,
          expectedBackupId: stage.recoveryBackupId,
          expectedDeploymentId,
          expectedPurposes: ['final'],
          expectedSourceGeneration: row.active_db_generation,
          expectedManifestDigest: stage.recoveryBackupManifestDigest,
        });
        if (backupCheck.manifest.capturedRevision !== row.revision) {
          throw new Error('Final backup revision disagrees with deleting Workspace revision.');
        }
      } catch {
        throw refusal('recovery_required', 'workspace-deletion-closure-backup', 'execute');
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', stage.workspaceId);
      const genPath = workspaceGenerationPath(
        workspaceRoot,
        stage.workspaceId,
        row.active_db_generation
      );
      const holdIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(genPath, stage.workspaceId);
      if (holdIds.length > 0) {
        throw refusal('workspace_deletion_blocked', 'workspace-deletion-closure-hold', 'execute');
      }
      const created = withReadOnlySqliteInWorker(genPath, (workspaceSqlite) =>
        createWorkspaceDeletionClosureOffMain({
          coreTx: ctx.readTx,
          workspaceSqlite,
          dataRoot,
          workspaceId: stage.workspaceId,
          requestId: stage.requestId,
          originalOwnerUserId: row.owner_user_id,
          sourceRegistryRevision: row.revision,
          closureId: stage.closureId,
          cutoffTimestamp: ctx.now,
          recoveryBackupId: stage.recoveryBackupId,
          recoveryBackupManifestDigest: stage.recoveryBackupManifestDigest,
        })
      );
      return { closureId: created.closureId, manifestDigest: created.manifestDigest };
    },
  },

  lifecycleArchiveCommit: archiveStep('workspace.lifecycle.archive-commit', 'begin'),
  lifecycleArchiveFinish: archiveStep('workspace.lifecycle.archive-finish', 'finish'),
  lifecycleArchiveForDeletion: archiveStep('workspace.lifecycle.archive-for-deletion', 'chain'),
  lifecycleReopen: archiveStep('workspace.lifecycle.reopen', 'reopen'),
  archiveAttemptRead: {
    kind: 'read',
    op: 'workspace.lifecycle.archive-attempt',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const input = z
        .strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          command: z.enum(['workspace.archive', 'workspace.unarchive']),
          workspaceId: WorkspaceIdSchema,
          requestId: RequestIdSchema,
          deleteAfter: z.boolean(),
          cut: DeleteCut.optional(),
        })
        .parse(payload);
      return { ...input, caller: requireUserCaller(input.caller, 'archive-attempt') };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { caller: UserStorageCaller; workspaceId: string }) =>
      authorizeArchiveCaller(ctx, input.caller, input.workspaceId),
    validateOutput: (value: unknown) =>
      z
        .strictObject({ replayed: z.boolean(), record: CoreWorkspaceRegistryRecordSchema })
        .parse(value),
    handler: (
      ctx,
      input: {
        caller: UserStorageCaller;
        command: ArchiveCommand;
        workspaceId: string;
        requestId: string;
        deleteAfter: boolean;
        cut?: z.output<typeof DeleteCut> | undefined;
      }
    ) => {
      const row = readRegistryRow(ctx.tx, input.workspaceId);
      if (!row) throw refusal(WORKSPACE_ACCESS_DENIED.code, 'archive-attempt', 'read');
      const attempt = { ...input, actorId: input.caller.userId };
      const replayed = archiveReplay(ctx.tx, attempt, row);
      if (
        !replayed &&
        (row.lifecycle_state === 'deleted' ||
          (row.lifecycle_state === 'archived' &&
            row.delete_after === 1 &&
            input.command === 'workspace.archive'))
      )
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'archive-unknown-request', 'read');
      if (
        !replayed &&
        row.lifecycle_state === 'archiving' &&
        input.command === 'workspace.archive'
      ) {
        const start = archiveStart(ctx.tx, row);
        if (
          start.requestId !== input.requestId ||
          start.actor.id !== input.caller.userId ||
          start.deleteAfter !== input.deleteAfter
        )
          throw refusal('workspace_lifecycle_conflict', 'other-archive-in-progress', 'read');
      }
      return { replayed, record: projectRegistryRow(row) };
    },
  },

  lifecycleDeleteCommit: deleteStep('workspace.lifecycle.delete-commit', false),
  lifecycleArchiveDelete: deleteStep('workspace.lifecycle.archive-delete', true),
  deleteAttemptRead: {
    kind: 'read',
    op: 'workspace.lifecycle.delete-attempt',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const input = z
        .strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          workspaceId: WorkspaceIdSchema,
          expectedRegistryRevision: z.number().int().positive(),
          requestId: RequestIdSchema,
        })
        .parse(payload);
      return { ...input, caller: requireUserCaller(input.caller, 'delete-attempt') };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { caller: UserStorageCaller; workspaceId: string }) => {
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const row = readRegistryRow(ctx.tx, input.workspaceId);
      if (!row) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!input.caller.isDeploymentAdministrator && row.owner_user_id !== input.caller.userId) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          replayed: z.boolean(),
          record: CoreWorkspaceRegistryRecordSchema,
          committed: z
            .strictObject({
              recoveryBackupId: z.string().min(1),
              finalManifestDigest: SealedBackupDigestSchema,
              closureId: z.string().min(1),
              closureDigest: SealedBackupDigestSchema,
              retiredGeneration: z.number().int().positive(),
            })
            .optional(),
        })
        .parse(value),
    handler: (
      ctx,
      input: {
        caller: UserStorageCaller;
        workspaceId: string;
        expectedRegistryRevision: number;
        requestId: string;
      }
    ) => {
      const row = readRegistryRow(ctx.tx, input.workspaceId);
      if (!row) throw refusal(WORKSPACE_ACCESS_DENIED.code, 'delete-attempt-missing', 'read');
      const scope = { workspaceId: input.workspaceId, actorId: input.caller.userId };
      const key = storageIdempotencyKey('workspace.delete', input.requestId, scope);
      const expectedInputHash = sha256CanonicalJson({
        workspaceId: input.workspaceId,
        expectedRegistryRevision: input.expectedRegistryRevision,
      });
      const receipt = ctx.tx.get<{
        readonly command: string;
        readonly requestId: string;
        readonly inputHash: string;
        readonly responseKind: string;
        readonly responseId: string;
        readonly expiresAt: string | null;
        readonly scopeJson: string;
      }>(
        `SELECT command_name AS command,
                request_id AS requestId,
                input_hash AS inputHash,
                response_kind AS responseKind,
                response_id AS responseId,
                expires_at AS expiresAt,
                scope_json AS scopeJson
         FROM idempotency_requests
         WHERE request_key = ?`,
        key
      );
      const actorOriginalKey = workspaceDeleteW8OriginalKey(
        input.workspaceId,
        input.caller.userId,
        input.requestId
      );
      const legacyOriginalKey = `workspace-w8:${input.workspaceId}:${input.requestId}`;
      const origRow = ctx.tx.get<{ readonly intent_json: string }>(
        `SELECT intent_json
         FROM lifecycle_original_commits
         WHERE object_name = 'Workspace'
           AND owner_module = 'Workspace'
           AND edge_id = 'W8'
           AND committed_state = 'Deleted'
           AND original_key IN (?, ?)
           AND request_id = ?
         LIMIT 1`,
        actorOriginalKey,
        legacyOriginalKey,
        input.requestId
      );
      if (receipt) {
        if (
          !receipt.expiresAt ||
          !(Date.parse(receipt.expiresAt) > Date.now()) ||
          receipt.command !== 'workspace.delete' ||
          receipt.requestId !== input.requestId ||
          receipt.responseKind !== 'workspace_deletion' ||
          receipt.responseId !== input.workspaceId ||
          storageIdempotencyKey(
            'workspace.delete',
            input.requestId,
            JSON.parse(receipt.scopeJson)
          ) !== key
        ) {
          throw refusal('recovery_required', 'workspace-delete-receipt', 'read');
        }
        if (receipt.inputHash !== expectedInputHash) {
          throw refusal('idempotency_key_conflict', 'workspace-delete-input', 'read');
        }
        if (!origRow) {
          throw refusal('recovery_required', 'workspace-delete-original-missing', 'read');
        }
        const parsed = WorkspaceDeleteW8IntentSchema.safeParse(JSON.parse(origRow.intent_json));
        if (
          !parsed.success ||
          parsed.data.subjectId !== input.workspaceId ||
          parsed.data.actor.id !== input.caller.userId ||
          parsed.data.fromRevision !== input.expectedRegistryRevision ||
          parsed.data.fromRevision + 1 !== parsed.data.toRevision
        ) {
          throw refusal('recovery_required', 'workspace-delete-original-invalid', 'read');
        }
        return {
          replayed: true,
          record: projectRegistryRow(row),
          committed: {
            recoveryBackupId: parsed.data.finalBackupId,
            finalManifestDigest: parsed.data.finalManifestDigest,
            closureId: parsed.data.closureId,
            closureDigest: parsed.data.closureDigest,
            retiredGeneration: parsed.data.fromGeneration,
          },
        };
      }
      if (origRow) {
        throw refusal('recovery_required', 'workspace-delete-prior', 'read');
      }
      if (row.lifecycle_state === 'deleted') {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-delete-unknown-request', 'read');
      }
      return { replayed: false, record: projectRegistryRow(row) };
    },
  },
  deleteOriginRead: {
    kind: 'read',
    op: 'workspace.lifecycle.delete-origin',
    families: ['core'],
    validateInput: (payload: unknown) =>
      z
        .strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          workspaceId: WorkspaceIdSchema,
          revision: z.int().positive(),
        })
        .parse(payload),
    bindSubject: () => 'core',
    authorize: (_ctx, input: { caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: null }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          caller: z.object({
            kind: z.literal('user'),
            userId: UserIdSchema,
            isDeploymentAdministrator: z.boolean(),
          }),
          requestId: RequestIdSchema,
          archiveOriginalKey: z.string(),
        })
        .parse(value),
    handler: (ctx, input: { workspaceId: string; revision: number }) =>
      currentDeleteOrigin(ctx, input.workspaceId, input.revision),
  },

  restoreStartCommit: {
    kind: 'write',
    op: 'workspace.lifecycle.restore-start',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-start-caller'
      );
      const parsed = WorkspaceRestoreStartCommitSchema.safeParse(
        (payload as { start?: unknown } | null)?.start
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-start', 'validate');
      }
      return { caller, start: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema>;
      }
    ) => {
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (
      ctx,
      input: { readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema> }
    ): readonly LifecycleEffect[] => {
      const row = readRegistryRow(ctx.tx, input.start.workspaceId);
      if (!row || row.lifecycle_state !== 'archived') return [];
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.start.workspaceId },
          endsIn: ['Restoring'],
          expectedVersion: input.start.expectedRegistryRevision,
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema> }
      ) => input.start.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: { readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema> }
      ) => {
        const row = readRegistryRow(tx, input.start.workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'workspace-restore-start-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema>;
      }
    ): void => {
      const { start } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? start.dataRoot,
        'workspace-restore-start-root'
      );
      const row = readRegistryRow(ctx.tx, start.workspaceId);
      if (!row) {
        throw refusal('not_found', 'workspace-restore-start-missing', 'execute');
      }
      if (row.lifecycle_state !== 'archived') {
        throw refusal('workspace_lifecycle_conflict', 'workspace-restore-start-state', 'execute');
      }
      if (row.revision !== start.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-restore-start-rev', 'execute');
      }
      if (row.active_db_generation === null) {
        throw refusal('recovery_required', 'workspace-restore-start-gen-missing', 'execute');
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', start.workspaceId);
      const predecessorPath = workspaceGenerationPath(
        workspaceRoot,
        start.workspaceId,
        row.active_db_generation
      );
      const readable = verifyExistingWorkspaceGeneration(predecessorPath, (wsReadTx) => {
        const wsRow = wsReadTx.get<{ readonly id: string }>(
          'SELECT id FROM control_workspaces WHERE id = ?',
          start.workspaceId
        );
        if (!wsRow) {
          throw new Error('Selected Workspace generation is missing control_workspaces row.');
        }
      });
      if (!readable) {
        throw refusal('recovery_required', 'workspace-restore-start-unreadable', 'execute');
      }
      // review-n1-694f1fa66 A4: restoring an older copy must never erase an active legal hold (RG-A3).
      let holdIds: readonly string[];
      try {
        holdIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(predecessorPath, start.workspaceId);
      } catch {
        throw refusal('recovery_required', 'workspace-restore-start-hold-read', 'execute');
      }
      if (holdIds.length > 0) {
        throw refusal(
          'workspace_deletion_blocked',
          'workspace-restore-start-legal-hold',
          'execute'
        );
      }
      // Fast metadata-only seal and digest proof on the shared writer (full verification ran on the file worker).
      let verifiedSource: { readonly manifestDigest: string };
      try {
        const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
        verifiedSource = verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            start.workspaceId,
            start.sourceBackupId
          ),
          expectedWorkspaceId: start.workspaceId,
          expectedBackupId: start.sourceBackupId,
          expectedDeploymentId,
          expectedPurposes: ['backup', 'preservation'],
          expectedManifestDigest: start.sourceManifestDigest,
        });
      } catch {
        throw refusal('invalid_request', 'workspace-restore-start-source-unverified', 'execute');
      }
      if (verifiedSource.manifestDigest !== start.sourceManifestDigest) {
        throw refusal('conflict', 'workspace-restore-start-source-digest', 'execute');
      }
      const actorUserId = input.caller.userId;
      const restoreInputHash = sha256CanonicalJson({
        workspaceId: start.workspaceId,
        backupId: start.sourceBackupId,
        acknowledgeLostSafety: true,
      });
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: 'W7',
        subjectKey: { workspaceId: start.workspaceId },
        expectedVersion: start.expectedRegistryRevision,
        originalKey: workspaceRestoreW7OriginalKey(start.workspaceId, actorUserId, start.requestId),
        requestId: start.requestId,
        evidence: {
          kind: 'readable',
          ...examinedDatabaseOf(row, row.active_db_generation),
          legalHoldsCheckedZero: true,
          sourceVerified: true,
        },
        committedAt: ctx.now,
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: start.workspaceId,
          edgeId: 'W7',
          nextState: 'Restoring',
          command: 'workspace.backup-restore',
          requestId: start.requestId,
          actor: { kind: 'user', id: actorUserId },
          inputHash: restoreInputHash,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          fromRevision: before.revision,
          toRevision: after.revision,
          sourceBackupId: start.sourceBackupId,
          sourceManifestDigest: verifiedSource.manifestDigest,
          preservationBackupId: start.preservationBackupId,
        }),
        decide: () => ({
          authorized: true,
          patch: { updatedAt: ctx.now },
        }),
      });
    },
  },

  restoreActivateCommit: {
    kind: 'write',
    op: 'workspace.lifecycle.restore-activate',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-activate-caller'
      );
      const parsed = WorkspaceRestoreActivateCommitSchema.safeParse(
        (payload as { activate?: unknown } | null)?.activate
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-activate', 'validate');
      }
      return { caller, activate: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
      }
    ) => {
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    effects: (
      ctx,
      input: { readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema> }
    ): readonly LifecycleEffect[] => {
      const row = readRegistryRow(ctx.tx, input.activate.workspaceId);
      if (!row || row.lifecycle_state !== 'restoring') return [];
      return [
        {
          object: 'Workspace',
          subjectKey: { workspaceId: input.activate.workspaceId },
          endsIn: ['Active'],
          expectedVersion: input.activate.expectedRegistryRevision,
        },
      ];
    },
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema> }
      ) => input.activate.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (
        tx,
        input: { readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema> },
        { receipt }
      ) => {
        const stored = receipt as StoredIdempotencyReceipt;
        const row = readRegistryRow(tx, stored.responseId);
        if (!row || row.workspace_id !== input.activate.workspaceId) {
          throw refusal('recovery_required', 'workspace-restore-activate-project', 'project');
        }
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.restore',
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
      }) => ({
        requestId: input.activate.requestId,
        scope: {
          workspaceId: input.activate.workspaceId,
          actorId: input.caller.userId,
        },
        semanticInput: {
          workspaceId: input.activate.workspaceId,
          backupId: input.activate.backupId,
          acknowledgeLostSafety: input.activate.acknowledgeLostSafety,
        },
        responseKind: 'workspace_registry',
        responseId: input.activate.workspaceId,
      }),
      authorizeReplay: (
        ctx,
        input: {
          readonly caller: UserStorageCaller;
          readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
        }
      ) => {
        if (!input.caller.isDeploymentAdministrator) {
          return { allowed: false as const, refusal: 'deployment_admin_required' as const };
        }
        if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
        }
      ) => {
        const prior = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace'
             AND edge_id = 'W1'
             AND request_id = ?
             AND original_key LIKE ?
             AND json_extract(intent_json, '$.actor.id') = ?
           LIMIT 1`,
          input.activate.requestId,
          `workspace-w1-restore:${input.activate.workspaceId}:%`,
          input.caller.userId
        );
        if (prior) {
          throw refusal('recovery_required', 'workspace-restore-prior', 'receipt');
        }

        return 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
      }
    ): void => {
      const { activate, caller } = input;
      const actorUserId = caller.userId;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? activate.dataRoot,
        'workspace-restore-activate-root'
      );
      // Enforce the in-process monotonic restore budget AT the deciding W1 write (review2-n1-5f8803c28 B1).
      if (
        activate.deadlineMonotonicNs !== undefined &&
        process.hrtime.bigint() > BigInt(activate.deadlineMonotonicNs)
      ) {
        throw refusal('recovery_required', 'workspace-restore-budget-expired', 'execute');
      }
      const row = readRegistryRow(ctx.tx, activate.workspaceId);
      if (!row || row.lifecycle_state !== 'restoring' || row.active_db_generation === null) {
        throw refusal(
          'workspace_lifecycle_conflict',
          'workspace-restore-activate-state',
          'execute'
        );
      }
      if (row.revision !== activate.expectedRegistryRevision) {
        throw refusal('revision_conflict', 'workspace-restore-activate-rev', 'execute');
      }
      if (activate.generation !== row.active_db_generation + 1) {
        throw refusal('conflict', 'workspace-restore-activate-gen-exact', 'execute');
      }

      // Verify exact matching W7 original commit at this revision.
      const w7OriginalRow = ctx.tx.get<{ readonly intent_json: string }>(
        `SELECT intent_json
         FROM lifecycle_original_commits
         WHERE object_name = 'Workspace'
           AND edge_id = 'W7'
           AND original_key = ?
         LIMIT 1`,
        activate.restoreOriginalKey
      );
      if (!w7OriginalRow) {
        throw refusal('recovery_required', 'workspace-restore-w7-missing', 'execute');
      }
      const w7Intent = JSON.parse(w7OriginalRow.intent_json) as {
        readonly toRevision?: unknown;
        readonly fromGeneration?: unknown;
        readonly sourceBackupId?: unknown;
        readonly sourceManifestDigest?: unknown;
        readonly preservationBackupId?: unknown;
      };
      if (
        w7Intent.toRevision !== row.revision ||
        w7Intent.fromGeneration !== row.active_db_generation ||
        w7Intent.sourceBackupId !== activate.backupId ||
        w7Intent.sourceManifestDigest !== activate.sourceManifestDigest ||
        w7Intent.preservationBackupId !== activate.preservationBackupId
      ) {
        throw refusal('recovery_required', 'workspace-restore-w7-mismatch', 'execute');
      }

      // Verify intact predecessor generation n at P and zero legal holds.
      const predecessorDir = workspaceRestorePredecessorDir(
        dataRoot,
        activate.workspaceId,
        row.revision
      );
      const predecessorPath = workspaceGenerationPath(
        predecessorDir,
        activate.workspaceId,
        row.active_db_generation
      );
      const predecessorIntact = verifyExistingWorkspaceGeneration(predecessorPath, (wsReadTx) => {
        const wsRow = wsReadTx.get<{ readonly id: string }>(
          'SELECT id FROM control_workspaces WHERE id = ?',
          activate.workspaceId
        );
        if (!wsRow) {
          throw new Error('Predecessor at P is missing control_workspaces row.');
        }
      });
      if (!predecessorIntact) {
        throw refusal('recovery_required', 'workspace-restore-predecessor-p-unreadable', 'execute');
      }
      let predecessorHoldIds: readonly string[];
      try {
        predecessorHoldIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(
          predecessorPath,
          activate.workspaceId
        );
      } catch {
        throw refusal('recovery_required', 'workspace-restore-activate-hold-read', 'execute');
      }
      if (predecessorHoldIds.length > 0) {
        throw refusal(
          'workspace_deletion_blocked',
          'workspace-restore-activate-legal-hold',
          'execute'
        );
      }

      // Fast metadata-only seal and identity proof on the shared writer (full verification ran on the file worker).
      const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      try {
        verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            activate.workspaceId,
            activate.preservationBackupId
          ),
          expectedWorkspaceId: activate.workspaceId,
          expectedBackupId: activate.preservationBackupId,
          expectedDeploymentId,
          expectedPurposes: ['preservation'],
          expectedSourceGeneration: row.active_db_generation,
          expectedManifestDigest: activate.preservationManifestDigest,
        });
      } catch {
        throw refusal('recovery_required', 'workspace-restore-preservation-unverified', 'execute');
      }

      // Bind the file worker's uninterrupted placed-inventory proof to O(1) live identity and
      // metadata-only seal checks on the shared writer (review2-n1-5f8803c28 B2; no inventory walk).
      const workspaceRoot = workspaceLiveDir(dataRoot, activate.workspaceId);
      const targetPath = workspaceGenerationPath(
        workspaceRoot,
        activate.workspaceId,
        activate.generation
      );
      try {
        const sourceSeal = verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            activate.workspaceId,
            activate.backupId
          ),
          expectedWorkspaceId: activate.workspaceId,
          expectedBackupId: activate.backupId,
          expectedDeploymentId,
          expectedPurposes: ['backup', 'preservation'],
          expectedManifestDigest: activate.sourceManifestDigest,
        });
        const expectedNonDbCount = sourceSeal.manifest.inventory.length - 1;
        const proof = activate.placementProof;
        const liveStat = lstatSync(workspaceRoot, { bigint: true, throwIfNoEntry: false });
        const dbStat = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
        const predStat = lstatSync(predecessorPath, { bigint: true, throwIfNoEntry: false });
        if (
          proof.w7Revision !== row.revision ||
          proof.sourceManifestDigest !== activate.sourceManifestDigest ||
          proof.placedInventoryDigest !== activate.placedInventoryDigest ||
          proof.expectedInventoryFileCount !== expectedNonDbCount ||
          !liveStat ||
          !liveStat.isDirectory() ||
          liveStat.isSymbolicLink() ||
          liveStat.dev.toString() !== proof.liveDev ||
          liveStat.ino.toString() !== proof.liveIno ||
          !dbStat ||
          !dbStat.isFile() ||
          dbStat.isSymbolicLink() ||
          dbStat.dev.toString() !== proof.dbDev ||
          dbStat.ino.toString() !== proof.dbIno ||
          Number(dbStat.size) !== proof.dbSize ||
          !predStat ||
          !predStat.isFile() ||
          predStat.isSymbolicLink() ||
          predStat.dev.toString() !== proof.predecessorDbDev ||
          predStat.ino.toString() !== proof.predecessorDbIno
        ) {
          throw new Error('Placed Workspace restore identity disagrees with file-worker proof.');
        }
      } catch {
        throw refusal('recovery_required', 'workspace-restore-placed-inventory', 'execute');
      }

      // Verify placed candidate n+1 at L: clean sidecars, matching kind, and zero unfinished work.
      for (const suffix of ['-wal', '-shm', '-journal', '.creating']) {
        if (existsSync(`${targetPath}${suffix}`)) {
          throw refusal('recovery_required', 'workspace-restore-candidate-sidecar', 'execute');
        }
      }
      let restoredKind: z.infer<typeof WorkspaceKindSchema> | undefined;
      const verified = verifyExistingWorkspaceGeneration(targetPath, (wsReadTx) => {
        const wsRow = wsReadTx.get<{
          readonly schemaVersion: unknown;
          readonly record_json: string;
        }>(
          'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
          activate.workspaceId
        );
        if (!wsRow) {
          throw new Error(
            'Staged restored Workspace generation is missing control_workspaces row.'
          );
        }
        const parsedWs = StoredWorkspaceV1Schema.parse(
          readRetainedV1(wsRow, () => JSON.parse(wsRow.record_json))
        );
        if (countUnfinishedWorkInTx(wsReadTx, activate.workspaceId) !== 0) {
          throw new Error('Staged restored Workspace generation still contains unfinished work.');
        }
        restoredKind = parsedWs.kind;
      });
      if (!verified || !restoredKind) {
        throw refusal('recovery_required', 'workspace-restore-unverified-gen', 'execute');
      }
      const reservedPersonal = isReservedPersonalWorkspaceInTx(ctx.tx, row);
      if ((restoredKind === 'personal') !== reservedPersonal) {
        throw refusal('conflict', 'workspace-restore-kind-mismatch', 'execute');
      }
      const restoreInputHash = sha256CanonicalJson({
        workspaceId: activate.workspaceId,
        backupId: activate.backupId,
        acknowledgeLostSafety: activate.acknowledgeLostSafety,
      });
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: 'W1',
        subjectKey: { workspaceId: activate.workspaceId },
        expectedVersion: activate.expectedRegistryRevision,
        evidence: {
          kind: 'staged',
          ...examinedDatabaseOf(row, activate.generation),
          replaces: row.active_db_generation,
          workspaceKind: restoredKind,
          legalHoldsCheckedZero: true,
          restoreVerified: true,
        },
        originalKey: workspaceRestoreW1OriginalKey(
          activate.workspaceId,
          activate.generation,
          actorUserId,
          activate.requestId
        ),
        requestId: activate.requestId,
        committedAt: ctx.now,
        decide: () => ({
          authorized: true,
          patch: { activeDbGeneration: activate.generation, updatedAt: ctx.now },
        }),
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: activate.workspaceId,
          edgeId: 'W1',
          nextState: 'Active',
          command: 'workspace.backup-restore',
          requestId: activate.requestId,
          actor: { kind: 'user', id: actorUserId },
          inputHash: restoreInputHash,
          fromGeneration: before.active_db_generation,
          toGeneration: after.active_db_generation,
          fromRevision: before.revision,
          toRevision: after.revision,
          restoreOriginalKey: activate.restoreOriginalKey,
          w7Revision: before.revision,
          sourceBackupId: activate.backupId,
          sourceManifestDigest: activate.sourceManifestDigest,
          preservationBackupId: activate.preservationBackupId,
          preservationManifestDigest: activate.preservationManifestDigest,
          placedInventoryDigest: activate.placedInventoryDigest,
          placedLiveIno: activate.placementProof.liveIno,
          placedDbIno: activate.placementProof.dbIno,
          interruptedTurnIds: [...activate.interruptedTurnIds],
        }),
        audit: (tx) => {
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId: activate.workspaceId,
              action: 'workspace.backup-restore',
              category: 'command',
              actor: { kind: 'user', id: actorUserId },
              requestId: activate.requestId,
              outcome: 'succeeded',
              resource: `workspace:${activate.workspaceId}`,
              resourceRevision: row.revision + 1,
              severity: 'info',
              summary: 'Workspace restored from verified backup.',
            })
          );
        },
      });
    },
  },

  exportSnapshot: {
    kind: 'read',
    op: 'workspace.export.snapshot',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceExportSnapshotPayloadSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        workspaceRoot: (payload as { workspaceRoot?: unknown } | null)?.workspaceRoot,
        ...((payload as { requestId?: unknown } | null)?.requestId !== undefined
          ? { requestId: (payload as { requestId?: unknown }).requestId }
          : {}),
      });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-export-snapshot', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly caller: StorageCaller; readonly workspaceId: string }) => {
      if (input.caller.kind !== 'core' && !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!ctx.coreTx) {
        return { allowed: false as const, refusal: 'recovery_required' as const };
      }
      if (
        input.caller.kind === 'user' &&
        !isCanonicalUserActiveInTx(ctx.coreTx, input.caller.userId)
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const registry = readRegistryRow(ctx.coreTx, input.workspaceId);
      if (
        !registry ||
        (registry.lifecycle_state !== 'active' && registry.lifecycle_state !== 'archived')
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) => value as WorkspaceExportSnapshotOutput,
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly workspaceRoot: string;
        readonly requestId?: string | undefined;
      }
    ): WorkspaceExportSnapshotOutput => {
      if (!ctx.coreTx) {
        throw refusal('recovery_required', 'workspace-export-core-view', 'read');
      }
      const registry = readRegistryRow(ctx.coreTx, input.workspaceId);
      if (!registry) {
        throw refusal('not_found', 'workspace-export-registry', 'read');
      }
      const wsRow = ctx.tx.get<{
        readonly id: string;
        readonly revision: number;
        readonly record_json: string;
      }>(
        'SELECT id, revision, record_json FROM control_workspaces WHERE id = ?',
        input.workspaceId
      );
      if (!wsRow) {
        throw refusal('recovery_required', 'workspace-export-record', 'read');
      }
      const rawWsRecord = JSON.parse(wsRow.record_json) as Record<string, unknown>;
      const {
        name: _movedName,
        defaultAgentId: _movedDefaultAgentId,
        defaults: _movedDefaults,
        ...systemRecord
      } = rawWsRecord;

      // 0. Fast-path replay lookup when the caller supplies a public request identity (A-PRT-101..105).
      if (input.requestId !== undefined && input.caller.kind === 'user') {
        const existingExportId = lookupExistingExportByRequestInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          actorId: input.caller.userId,
          requestId: input.requestId,
        });
        if (existingExportId !== null) {
          return {
            existingExportId,
            workspaceId: input.workspaceId,
            workspace: {
              id: wsRow.id,
              revision: wsRow.revision,
              lifecycleState: registry.lifecycle_state,
              ownerUserId: registry.owner_user_id,
              record: systemRecord,
            },
            threads: [],
            turns: [],
            truncatedTurnIds: [],
            workerAdmissions: [],
            workerCheckpointLaunches: [],
            productEntries: [],
            observations: [],
            artifactVersions: [],
            knowledgeHead: null,
            recurring: { schedules: [], occurrences: [], expiredRanges: [] },
            tables: [],
            vaultReferences: [],
            vaultGrants: [],
            lightAppIds: [],
          };
        }
      }

      const store = {
        tx: ctx.tx,
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
      };
      const owner = { kind: 'workspace' as const, workspaceId: input.workspaceId };

      // 1. Read ALL Threads (shared & private) and Turns in this same single read transaction.
      const threads: Thread[] = [];
      let afterThreadId = '';
      for (;;) {
        const page = listThreadRows(ctx.tx, owner, afterThreadId, 500);
        if (page.length === 0) break;
        for (const row of page) threads.push(row.thread);
        afterThreadId = page.at(-1)!.thread.id;
        if (page.length < 500) break;
      }
      threads.sort(
        (left, right) =>
          compareCodeUnits(left.createdAt, right.createdAt) || compareCodeUnits(left.id, right.id)
      );

      const turns: TurnMetadata[] = [];
      const truncatedTurnIds: string[] = [];
      for (const thread of threads) {
        let afterOrder = 0;
        for (;;) {
          const page = listTurnRows(ctx.tx, owner, thread.id, afterOrder, 500);
          if (page.length === 0) break;
          for (const row of page) {
            turns.push(row.turn);
            if (
              row.stored.requiredFeatures?.includes(WORK_OBSERVATION_TRUNCATION_FEATURE) ||
              Object.hasOwn(row.record, 'observationCutoff')
            ) {
              truncatedTurnIds.push(row.turn.id);
            }
          }
          afterOrder = page.at(-1)!.admissionOrder;
          if (page.length < 500) break;
        }
      }

      // 1b. Read portable original Worker admission references (T1 commits & bound checkpoints),
      //     strictly excluding local execution bindings.
      const workerAdmissions = readPortableWorkerAdmissionsInTx(ctx.tx, input.workspaceId);
      const workerCheckpointLaunches = readPortableWorkerCheckpointLaunchesInTx(
        ctx.tx,
        input.workspaceId
      );

      // 2. Read ALL control_product_entries (every Item revision 1..N AND every Turn event).
      const entryRows = ctx.tx.all<{
        readonly kind: 'item' | 'event';
        readonly turn_id: string;
        readonly thread_id: string;
        readonly sequence: number;
        readonly id: string;
        readonly revision: number;
        readonly is_current: number;
        readonly schema_version: number;
        readonly content_json: string;
      }>(
        `SELECT e.kind, e.turn_id, t.thread_id, e.sequence, e.id, e.revision, e.is_current,
                e.schema_version, e.content_json
         FROM control_product_entries e
         JOIN control_turns t ON t.id = e.turn_id
         ORDER BY e.turn_id, e.kind, e.sequence, e.revision`
      );
      const productEntries: WorkspaceExportProductEntry[] = entryRows.map((row) => {
        if (row.schema_version !== 1) {
          throw refusal('recovery_required', 'workspace-export-entry-version', 'read');
        }
        const { status: _status, ...descriptor } = JSON.parse(row.content_json) as Record<
          string,
          unknown
        >;
        const content = ContentBodySchema.parse(descriptor);
        const identity = {
          turnId: row.turn_id,
          threadId: row.thread_id,
          id: row.id,
          sequence: row.sequence,
        };
        const inlineBody = readInlineContentBody(owner, content);
        if (row.kind === 'item') {
          return inlineBody === undefined
            ? {
                kind: 'item',
                turnId: row.turn_id,
                threadId: row.thread_id,
                sequence: row.sequence,
                id: row.id,
                revision: row.revision,
                isCurrent: row.is_current === 1,
                file: { ...identity, content },
              }
            : {
                kind: 'item',
                turnId: row.turn_id,
                threadId: row.thread_id,
                sequence: row.sequence,
                id: row.id,
                revision: row.revision,
                isCurrent: row.is_current === 1,
                value: decodeItemBody(owner, inlineBody, identity),
              };
        }
        return inlineBody === undefined
          ? {
              kind: 'event',
              turnId: row.turn_id,
              threadId: row.thread_id,
              sequence: row.sequence,
              id: row.id,
              revision: row.revision,
              isCurrent: row.is_current === 1,
              file: { ...identity, content },
            }
          : {
              kind: 'event',
              turnId: row.turn_id,
              threadId: row.thread_id,
              sequence: row.sequence,
              id: row.id,
              revision: row.revision,
              isCurrent: row.is_current === 1,
              value: decodeEventBody(owner, inlineBody, identity),
            };
      });

      // 3. Read ALL Turn observations in this same read transaction.
      const obsRows = ctx.tx.all<{
        readonly turn_id: string;
        readonly sequence: number;
        readonly schema_version: number;
        readonly record_json: string;
      }>(
        `SELECT turn_id, sequence, schema_version, record_json
         FROM control_work_observations
         ORDER BY turn_id, sequence`
      );
      const observations: StoredTurnObservation[] = obsRows.map((row) => {
        if (row.schema_version !== 1) {
          throw refusal('recovery_required', 'workspace-export-obs-version', 'read');
        }
        const parsed = JSON.parse(row.record_json) as StoredTurnObservation & {
          readonly v?: unknown;
          readonly keptBytes?: unknown;
        };
        const { v: _v, keptBytes: _keptBytes, ...rest } = parsed;
        return rest;
      });

      // 4. Read ALL Artifact versions.
      const artifactVersions: ArtifactVersionRecord[] = [];
      for (const current of listCurrentArtifacts(ctx.tx)) {
        artifactVersions.push(...listArtifactVersions(store, current.artifactId));
      }

      // 5. Read Knowledge head (never exporting actionable proposals/reviews per archive spec).
      const headRow = ctx.tx.get<{
        readonly knowledge_base_id: string;
        readonly record_json: string;
      }>(
        `SELECT knowledge_base_id, record_json FROM knowledge_notebook_heads
         WHERE workspace_id = ? ORDER BY knowledge_base_id LIMIT 1`,
        input.workspaceId
      );

      // 6. Read recurring portable history inside this same consistent transaction.
      const recurring = readRecurringPortableHistoryInTx(ctx.tx, input.workspaceId, {
        workspaceId: input.workspaceId,
        threadIds: new Set(threads.map((thread) => thread.id)),
        turns: new Map(turns.map((turn) => [turn.id, turn.threadId])),
      });

      // 7. Read remaining portable raw tables.
      const tables: WorkspaceExportTableDump[] = WORKSPACE_EXPORT_RAW_TABLES.map((table) => ({
        table,
        rows: readOptionalExportTableRows(ctx.tx, table),
      }));

      // 8. Read Vault metadata only (zero secret material).
      const vaultRefRows = ctx.tx.all<{
        readonly reference_id: string;
        readonly display_name: string;
        readonly secret_kind: string;
        readonly backend_kind: string;
        readonly status: string;
        readonly current_version: number;
        readonly created_at: string;
        readonly updated_at: string;
      }>(
        `SELECT reference_id, display_name, secret_kind, backend_kind, status,
                current_version, created_at, updated_at
         FROM vault_references ORDER BY reference_id`
      );
      const vaultGrantRows = ctx.tx.all<Record<string, unknown>>(
        `SELECT grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
                reference_generation, subject_summary, target_agent_id, target_launch_id,
                target_capability_id, allowed_injection_paths, lifetime, policy_decision_id,
                approval_id, status, created_at, expires_at, schema_version
         FROM vault_grants ORDER BY grant_id`
      );

      // 9. Enumerate Light App IDs for this Workspace consistently.
      const appsDir = ctx.dataRoot ? lightAppsRoot(ctx.dataRoot, input.workspaceId) : null;
      const appsStat = appsDir ? lstatSync(appsDir, { throwIfNoEntry: false }) : undefined;
      if (appsStat && !appsStat.isDirectory()) {
        throw refusal('recovery_required', 'workspace-export-light-apps-root', 'read');
      }
      const lightAppIds = appsStat && appsDir ? readdirSync(appsDir).sort(compareCodeUnits) : [];
      if (lightAppIds.some((appId) => !z.uuid().safeParse(appId).success)) {
        throw refusal('recovery_required', 'workspace-export-light-app-id', 'read');
      }

      return {
        existingExportId: null,
        workspaceId: input.workspaceId,
        workspace: {
          id: wsRow.id,
          revision: wsRow.revision,
          lifecycleState: registry.lifecycle_state,
          ownerUserId: registry.owner_user_id,
          record: systemRecord,
        },
        threads,
        turns,
        truncatedTurnIds,
        workerAdmissions,
        workerCheckpointLaunches,
        productEntries,
        observations,
        artifactVersions,
        knowledgeHead: headRow
          ? {
              knowledgeBaseId: headRow.knowledge_base_id,
              record: JSON.parse(headRow.record_json) as Record<string, unknown>,
            }
          : null,
        recurring,
        tables,
        vaultReferences: vaultRefRows.map((row) => ({
          referenceId: row.reference_id,
          displayName: row.display_name,
          secretKind: row.secret_kind,
          backendKind: row.backend_kind,
          status: row.status,
          currentVersion: row.current_version,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        vaultGrants: vaultGrantRows,
        lightAppIds,
      };
    },
  },

  exportRecordAccounting: {
    kind: 'write',
    op: 'workspace.export.record-accounting',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceExportRecordAccountingPayloadSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        exportId: (payload as { exportId?: unknown } | null)?.exportId,
        requestId: (payload as { requestId?: unknown } | null)?.requestId,
        fileCount: (payload as { fileCount?: unknown } | null)?.fileCount,
        totalBytes: (payload as { totalBytes?: unknown } | null)?.totalBytes,
      });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-export-accounting', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly caller: StorageCaller; readonly workspaceId: string }) => {
      if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!ctx.coreTx) {
        return { allowed: false as const, refusal: 'recovery_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.coreTx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const registry = readRegistryRow(ctx.coreTx, input.workspaceId);
      if (!registry || registry.lifecycle_state !== 'active') {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          callId: z.string().min(1),
          exportId: WorkspaceExportIdSchema,
          fileCount: z.number().int().nonnegative(),
          totalBytes: z.number().int().nonnegative(),
        })
        .parse(value),
    answer: {
      requested: (_ctx, input: { readonly exportId: string }) => input.exportId,
      key: (result: { readonly exportId: string }) => result.exportId,
      project: (
        tx: StorageReadTx,
        input: {
          readonly caller: StorageCaller;
          readonly workspaceId: string;
          readonly exportId: string;
        }
      ) => {
        if (input.caller.kind !== 'user') {
          throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-export-project-actor', 'project');
        }
        const stored = readExportAccountingInTx(tx, {
          workspaceId: input.workspaceId,
          exportId: input.exportId,
          userId: input.caller.userId,
        });
        if (!stored) {
          throw refusal('recovery_required', 'workspace-export-accounting-missing', 'project');
        }
        return stored;
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.export',
      ttlMs: null,
      allocatedIdField: 'exportId',
      keyFromInput: (input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly exportId: string;
        readonly requestId: string;
      }) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          actorId: input.caller.kind === 'user' ? input.caller.userId : 'core',
        },
        semanticInput: { workspaceId: input.workspaceId },
        responseKind: 'workspace_export',
        responseId: input.exportId,
      }),
      authorizeReplay: (
        ctx,
        input: { readonly caller: StorageCaller; readonly workspaceId: string }
      ) => {
        if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (!ctx.coreTx) {
          return { allowed: false as const, refusal: 'recovery_required' as const };
        }
        if (!isCanonicalUserActiveInTx(ctx.coreTx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        const registry = readRegistryRow(ctx.coreTx, input.workspaceId);
        if (
          !registry ||
          (registry.lifecycle_state !== 'active' && registry.lifecycle_state !== 'archived')
        ) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: {
          readonly caller: StorageCaller;
          readonly workspaceId: string;
          readonly requestId: string;
        }
      ) => {
        if (input.caller.kind !== 'user') return 'never-happened';
        const prior = findPriorExportAuditInTx(
          tx,
          input.workspaceId,
          input.caller.userId,
          input.requestId
        );
        return prior ? { repeats: prior } : 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly exportId: string;
        readonly requestId: string;
        readonly fileCount: number;
        readonly totalBytes: number;
      }
    ): void => {
      if (input.caller.kind !== 'user') {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-export-accounting-actor', 'write');
      }
      const callId = deriveEntityId('cap', ['storage_export', input.exportId]);
      const existingCall = ctx.tx.get<{ readonly call_id: string }>(
        'SELECT call_id FROM capability_calls WHERE call_id = ?',
        callId
      );
      if (existingCall) {
        const matches = verifyExportAccountingInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          exportId: input.exportId,
          userId: input.caller.userId,
          fileCount: input.fileCount,
          totalBytes: input.totalBytes,
        });
        if (!matches) {
          throw refusal('conflict', 'workspace-export-accounting-conflict', 'write');
        }
        return;
      }
      const nowIso = new Date(ctx.now).toISOString();
      ctx.tx.run(
        `INSERT INTO capability_calls (
           schema_version, call_id, workspace_id, family, operation, capability_id,
           status, summary, provider_ref, service_ref, redaction_class, source_ids_json,
           started_at, completed_at
         ) VALUES (1, ?, ?, 'storage', 'workspace.export.write', 'storage.workspace_export',
                   'succeeded', ?, 'nanocore-storage', 'workspace-export', 'metadata-only', '[]',
                   ?, ?)`,
        callId,
        input.workspaceId,
        `Workspace export ${input.exportId}`,
        nowIso,
        nowIso
      );
      for (const [unit, quantity] of [
        ['files', input.fileCount],
        ['bytes', input.totalBytes],
      ] as const) {
        ctx.tx.run(
          `INSERT INTO usage_records (
             schema_version, usage_id, workspace_id, capability_call_id, responsible_user_id,
             source_ids_json, category, unit, quantity, model_id, provider_ref, source, recorded_at
           ) VALUES (1, ?, ?, ?, ?, '[]', 'storage', ?, ?, NULL, 'nanocore-storage',
                     'workspace-export-inventory', ?)`,
          allocateEntityId('use'),
          input.workspaceId,
          callId,
          input.caller.userId,
          unit,
          quantity,
          nowIso
        );
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.workspaceId,
          capabilityCallId: callId,
          action: 'workspace.export',
          category: 'command',
          actor: { kind: 'user', id: input.caller.userId },
          requestId: input.requestId,
          outcome: 'succeeded',
          resource: `workspace-export:${input.exportId}`,
          severity: 'info',
          summary: `Workspace export ${input.exportId} recorded.`,
        })
      );
    },
  },

  exportVerifyCreator: {
    kind: 'read',
    op: 'workspace.export.verify-creator',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceExportAccountingPayloadSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        exportId: (payload as { exportId?: unknown } | null)?.exportId,
        fileCount: (payload as { fileCount?: unknown } | null)?.fileCount,
        totalBytes: (payload as { totalBytes?: unknown } | null)?.totalBytes,
      });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-export-verify-creator', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly caller: StorageCaller; readonly workspaceId: string }) => {
      if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!ctx.coreTx) {
        return { allowed: false as const, refusal: 'recovery_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.coreTx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      const registry = readRegistryRow(ctx.coreTx, input.workspaceId);
      if (
        !registry ||
        (registry.lifecycle_state !== 'active' && registry.lifecycle_state !== 'archived')
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) => z.strictObject({ authorized: z.boolean() }).parse(value),
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly exportId: string;
        readonly fileCount: number;
        readonly totalBytes: number;
      }
    ): { readonly authorized: boolean } => {
      if (input.caller.kind !== 'user') return { authorized: false };
      return {
        authorized: verifyExportAccountingInTx(ctx.tx, {
          workspaceId: input.workspaceId,
          exportId: input.exportId,
          userId: input.caller.userId,
          fileCount: input.fileCount,
          totalBytes: input.totalBytes,
        }),
      };
    },
  },

  backupCaptureLookupReceipt: {
    kind: 'read',
    op: 'workspace.backup-capture.lookup-receipt',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceBackupCaptureLookupSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        backupId: (payload as { backupId?: unknown } | null)?.backupId,
        purpose: (payload as { purpose?: unknown } | null)?.purpose,
        requestId: (payload as { requestId?: unknown } | null)?.requestId,
      });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-backup-capture-lookup', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { readonly caller: StorageCaller }) => {
      if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .discriminatedUnion('status', [
          z.strictObject({ status: z.literal('miss') }),
          z.strictObject({ status: z.literal('conflict') }),
          z.strictObject({ status: z.literal('match'), backupId: WorkspaceBackupIdSchema }),
        ])
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly backupId: string;
        readonly purpose: 'backup' | 'move';
        readonly requestId: string;
      }
    ):
      | { readonly status: 'miss' }
      | { readonly status: 'conflict' }
      | { readonly status: 'match'; readonly backupId: string } => {
      if (input.caller.kind !== 'user') return { status: 'miss' };
      const key = storageIdempotencyKey('workspace.backup-capture', input.requestId, {
        workspaceId: input.workspaceId,
        actorId: input.caller.userId,
      });
      const expectedInputHash = sha256CanonicalJson({
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        purpose: input.purpose,
      });
      const receipt = ctx.tx.get<{
        readonly command_name: string;
        readonly input_hash: string;
        readonly response_kind: string;
        readonly response_id: string;
        readonly expires_at: string | null;
      }>(
        `SELECT command_name, input_hash, response_kind, response_id, expires_at
         FROM idempotency_requests
         WHERE request_key = ?`,
        key
      );
      if (receipt) {
        if (
          receipt.command_name !== 'workspace.backup-capture' ||
          receipt.response_kind !== 'workspace_backup' ||
          !isEntityId('wsbak', receipt.response_id)
        ) {
          throw refusal('recovery_required', 'workspace-backup-receipt-shape', 'read');
        }
        const expired = receipt.expires_at !== null && Date.parse(receipt.expires_at) <= Date.now();
        if (!expired) {
          if (receipt.input_hash !== expectedInputHash) {
            return { status: 'conflict' };
          }
          return { status: 'match', backupId: receipt.response_id };
        }
      }
      const priorAudit = ctx.tx.get<{ readonly resource: string | null }>(
        `SELECT resource FROM audit_events
         WHERE workspace_id = ?
           AND action = 'workspace.backup-capture'
           AND request_id = ?
           AND outcome = 'succeeded'
           AND json_extract(actor_json, '$.kind') = 'user'
           AND json_extract(actor_json, '$.id') = ?
         ORDER BY rowid ASC LIMIT 1`,
        input.workspaceId,
        input.requestId,
        input.caller.userId
      );
      if (priorAudit) {
        throw refusal('recovery_required', 'workspace-backup-capture-expired-prior', 'read');
      }
      return { status: 'miss' };
    },
  },

  backupCapturePreflight: {
    kind: 'read',
    op: 'workspace.backup-capture.preflight',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceBackupCapturePreflightSchema.safeParse(
        (payload as { preflight?: unknown } | null)?.preflight
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-backup-capture-preflight', 'validate');
      }
      return { caller, preflight: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly preflight: z.infer<typeof WorkspaceBackupCapturePreflightSchema>;
      }
    ) => {
      if (input.caller.kind === 'core') {
        if (input.preflight.purpose === 'preservation' || input.preflight.purpose === 'final') {
          return { allowed: true as const, grant: { caller: input.caller } };
        }
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: 'deployment_admin_required' as const };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          registryRevision: z.number().int().positive(),
          activeDbGeneration: z.number().int().positive(),
          knowledgeBaseIds: z.array(KnowledgeBaseIdSchema),
          omittedVolumes: z.array(z.string().min(1)),
        })
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly preflight: z.infer<typeof WorkspaceBackupCapturePreflightSchema>;
      }
    ) => {
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? input.preflight.dataRoot,
        'workspace-backup-capture-preflight-root'
      );
      const { workspaceId, purpose } = input.preflight;
      const row = readRegistryRow(ctx.tx, workspaceId);
      if (
        !row ||
        (row.lifecycle_state !== 'active' &&
          row.lifecycle_state !== 'archived' &&
          !(purpose === 'preservation' && row.lifecycle_state === 'restoring')) ||
        row.active_db_generation === null
      ) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-backup-preflight-state', 'read');
      }
      const genPath = workspaceGenerationPath(
        workspaceLiveDir(dataRoot, workspaceId),
        workspaceId,
        row.active_db_generation
      );
      const requireIdleCut = purpose === 'backup' || purpose === 'move';
      let knowledgeBaseIds: string[] = [];
      let unfinishedWork = 0;
      try {
        withReadOnlyTxInWorker(genPath, (wsTx) => {
          const wsRow = wsTx.get<{ readonly id: string }>(
            'SELECT id FROM control_workspaces WHERE id = ?',
            workspaceId
          );
          if (!wsRow) {
            throw new Error('Selected Workspace generation is missing control_workspaces row.');
          }
          if (requireIdleCut) {
            unfinishedWork = countActiveUnsettledWorkForCaptureInTx(wsTx, workspaceId);
          }
          knowledgeBaseIds = wsTx
            .all<{ readonly knowledge_base_id: string }>(
              `SELECT knowledge_base_id
               FROM knowledge_notebook_heads
               WHERE workspace_id = ?
               ORDER BY knowledge_base_id ASC`,
              workspaceId
            )
            .map((entry) => entry.knowledge_base_id);
        });
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        throw refusal('recovery_required', 'workspace-backup-preflight-db-read', 'read');
      }
      if (requireIdleCut && unfinishedWork > 0) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-backup-not-idle', 'read');
      }

      let omittedVolumes: string[] = [];
      let unfinishedHosting = 0;
      const hostStatus = nanoHostStoreStatusInCoreTx(ctx.tx, dataRoot);
      if (hostStatus === 'unavailable') {
        throw refusal('recovery_required', 'workspace-backup-host-unavailable', 'read');
      }
      if (hostStatus === 'present') {
        try {
          withReadOnlyTxInWorker(nanohostTarget(dataRoot).dbPath, (hostTx) => {
            if (requireIdleCut) {
              unfinishedHosting = countUnfinishedHostingInTx(
                hostTx,
                workspaceId,
                row.active_db_generation!
              );
            }
            omittedVolumes = hostTx
              .all<{ readonly storage_ref: string }>(
                `SELECT storage_ref
                 FROM worker_storage_bindings
                 WHERE workspace_id = ? AND state <> 'purged'
                 ORDER BY storage_ref ASC`,
                workspaceId
              )
              .map((entry) => entry.storage_ref);
          });
        } catch (error) {
          if (error instanceof StorageOperationRefusalError) throw error;
          throw refusal('recovery_required', 'workspace-backup-host-read', 'read');
        }
      }
      if (requireIdleCut && unfinishedHosting > 0) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-backup-not-idle-hosting', 'read');
      }

      return {
        registryRevision: row.revision,
        activeDbGeneration: row.active_db_generation,
        knowledgeBaseIds,
        omittedVolumes,
      };
    },
  },

  backupCaptureRecordReceipt: {
    kind: 'write',
    op: 'workspace.backup-capture.record-receipt',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceBackupCaptureReceiptSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        backupId: (payload as { backupId?: unknown } | null)?.backupId,
        purpose: (payload as { purpose?: unknown } | null)?.purpose,
        requestId: (payload as { requestId?: unknown } | null)?.requestId,
        manifestDigest: (payload as { manifestDigest?: unknown } | null)?.manifestDigest,
        capturedRevision: (payload as { capturedRevision?: unknown } | null)?.capturedRevision,
      });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-backup-capture-record-receipt', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { readonly caller: StorageCaller }) => {
      if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: { caller: input.caller } };
    },
    validateOutput: (value: unknown) =>
      z.strictObject({ backupId: WorkspaceBackupIdSchema }).parse(value),
    answer: {
      requested: (_ctx, input: { readonly backupId: string }) => input.backupId,
      key: (result: { readonly backupId: string }) => result.backupId,
      project: (
        tx: StorageReadTx,
        input: {
          readonly backupId: string;
          readonly workspaceId: string;
          readonly requestId: string;
          readonly caller: StorageCaller;
        }
      ) => {
        if (input.caller.kind !== 'user') {
          throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-backup-project-actor', 'project');
        }
        const audit = tx.get<{ readonly resource: string | null }>(
          `SELECT resource FROM audit_events
           WHERE workspace_id = ?
             AND action = 'workspace.backup-capture'
             AND request_id = ?
             AND outcome = 'succeeded'
             AND json_extract(actor_json, '$.kind') = 'user'
             AND json_extract(actor_json, '$.id') = ?
           ORDER BY rowid ASC LIMIT 1`,
          input.workspaceId,
          input.requestId,
          input.caller.userId
        );
        if (!audit || audit.resource !== `workspace-backup:${input.backupId}`) {
          throw refusal('recovery_required', 'workspace-backup-audit-missing', 'project');
        }
        return { backupId: input.backupId };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.backup-capture',
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      keyFromInput: (input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly backupId: string;
        readonly purpose: 'backup' | 'move';
        readonly requestId: string;
      }) => ({
        requestId: input.requestId,
        scope: {
          workspaceId: input.workspaceId,
          actorId: input.caller.kind === 'user' ? input.caller.userId : 'core',
        },
        semanticInput: {
          workspaceId: input.workspaceId,
          backupId: input.backupId,
          purpose: input.purpose,
        },
        responseKind: 'workspace_backup',
        responseId: input.backupId,
      }),
      authorizeReplay: (ctx, input: { readonly caller: StorageCaller }) => {
        if (input.caller.kind !== 'user' || !input.caller.isDeploymentAdministrator) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        if (!isCanonicalUserActiveInTx(ctx.tx, input.caller.userId)) {
          return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
        }
        return { allowed: true as const, grant: { caller: input.caller } };
      },
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: {
          readonly caller: StorageCaller;
          readonly workspaceId: string;
          readonly requestId: string;
        }
      ) => {
        if (input.caller.kind !== 'user') return 'never-happened';
        const prior = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok FROM audit_events
           WHERE workspace_id = ?
             AND action = 'workspace.backup-capture'
             AND request_id = ?
             AND outcome = 'succeeded'
             AND json_extract(actor_json, '$.kind') = 'user'
             AND json_extract(actor_json, '$.id') = ?
           LIMIT 1`,
          input.workspaceId,
          input.requestId,
          input.caller.userId
        );
        if (prior) {
          throw refusal('recovery_required', 'workspace-backup-capture-prior-effect', 'replay');
        }
        return 'never-happened';
      },
    },
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly workspaceId: string;
        readonly backupId: string;
        readonly purpose: 'backup' | 'move';
        readonly requestId: string;
        readonly manifestDigest: string;
        readonly capturedRevision: number;
      }
    ): void => {
      if (input.caller.kind !== 'user') {
        throw refusal(WORKSPACE_ACCESS_DENIED.code, 'workspace-backup-capture-actor', 'write');
      }
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId: input.workspaceId,
          action: 'workspace.backup-capture',
          category: 'command',
          actor: { kind: 'user', id: input.caller.userId },
          requestId: input.requestId,
          outcome: 'succeeded',
          resource: `workspace-backup:${input.backupId}`,
          resourceRevision: input.capturedRevision,
          severity: 'info',
          summary: `Workspace ${input.purpose} backup ${input.backupId} sealed (${input.manifestDigest}).`,
        })
      );
    },
  },

  backupSnapshotWorkerStage: {
    kind: 'write',
    op: 'workspace.backup.snapshot-stage',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceBackupWorkerTaskSchema.safeParse(
        (payload as { task?: unknown } | null)?.task
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-backup-worker-task', 'validate');
      }
      return { caller, task: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          ok: z.literal(true),
          interruptedTurnIds: z.array(z.string().min(1)).optional(),
        })
        .parse(value),
    answer: {
      requested: (
        _ctx,
        input: { readonly task: z.infer<typeof WorkspaceBackupWorkerTaskSchema> }
      ) => (input.task.kind === 'stage-restore' ? input.task.workspaceId : null),
      key: (
        _result: unknown,
        input: { readonly task: z.infer<typeof WorkspaceBackupWorkerTaskSchema> }
      ) => (input.task.kind === 'stage-restore' ? input.task.workspaceId : null),
    },
    receipt: { mode: 'none' },
    handler: (
      _ctx,
      input: { readonly task: z.infer<typeof WorkspaceBackupWorkerTaskSchema> }
    ): { readonly ok: true; readonly interruptedTurnIds?: readonly string[] } => {
      const { task } = input;
      switch (task.kind) {
        case 'snapshot':
          snapshotSqliteToPortableCopy(task.sourcePath, task.destinationPath, {
            scrubVault: task.scrubVault,
          });
          return { ok: true };
        case 'verify':
          verifyPortableSqliteIntegrity(task.sqlitePath, task.expectedScope);
          return { ok: true };
        case 'stage-restore': {
          const staged = stageRestoredWorkspaceGeneration({
            sourcePortablePath: task.sourcePortablePath,
            targetGenPath: task.targetGenPath,
            workspaceId: task.workspaceId,
            currentMembers: task.currentMembers,
            currentInvitations: task.currentInvitations,
            pauseAutomations: task.pauseAutomations,
            preCopiedUnfinished: task.preCopiedUnfinished,
            afterStage: (tx, now) =>
              settleRestoredWork(
                {
                  tx,
                  now,
                  owner: { kind: 'workspace', workspaceId: task.workspaceId },
                  contentRoot: join(task.stageDir, 'evidence', 'backend'),
                  requestId: null,
                },
                task.workspaceId,
                task.actorUserId
              ),
          });
          return { ok: true, interruptedTurnIds: staged.interruptedTurnIds };
        }
      }
    },
  },
});

/** Off-Main Core Workspace registry read helper. */
export async function readCoreWorkspaceRegistryOffMain(
  dataRoot: string,
  query: CoreWorkspaceRegistryQuery,
  caller: StorageCaller = CORE_CALLER
): Promise<CoreWorkspaceRegistryReadResult> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    workspaceStorageOperations.ops.coreRegistryRead,
    { caller, query }
  );
}

const WorkspaceBackupCapturePreflightSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
  purpose: ServerWorkspaceBackupPurposeSchema,
});

const WorkspaceBackupCaptureLookupSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  purpose: z.enum(['backup', 'move']),
  requestId: RequestIdSchema,
});

const WorkspaceBackupCaptureReceiptSchema = WorkspaceBackupCaptureLookupSchema.extend({
  manifestDigest: SealedBackupDigestSchema,
  capturedRevision: z.number().int().positive(),
});

const WorkspaceExportSnapshotPayloadSchema = z.strictObject({
  workspaceId: z.string().min(1),
  workspaceRoot: z.string().min(1),
  requestId: RequestIdSchema.optional(),
});

const WorkspaceExportAccountingPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  exportId: WorkspaceExportIdSchema,
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});

const WorkspaceExportRecordAccountingPayloadSchema = WorkspaceExportAccountingPayloadSchema.extend({
  requestId: RequestIdSchema,
});

/** Portable Worker Turn admission reference (zero local execution bindings). */
export interface WorkspaceExportWorkerAdmission {
  readonly turnId: string;
  readonly threadId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
}

/** Portable Worker Turn checkpoint launch reference bound to an exported Turn. */
export interface WorkspaceExportWorkerCheckpointLaunch {
  readonly turnId: string;
  readonly threadId: string;
  readonly launchId: string;
}

/** One Item revision or Turn event captured in the single Workspace export read transaction. */
export type WorkspaceExportProductEntry =
  | {
      readonly kind: 'item';
      readonly turnId: string;
      readonly threadId: string;
      readonly sequence: number;
      readonly id: string;
      readonly revision: number;
      readonly isCurrent: boolean;
      readonly value: Item;
    }
  | {
      readonly kind: 'item';
      readonly turnId: string;
      readonly threadId: string;
      readonly sequence: number;
      readonly id: string;
      readonly revision: number;
      readonly isCurrent: boolean;
      readonly file: FileBackedEntry;
    }
  | {
      readonly kind: 'event';
      readonly turnId: string;
      readonly threadId: string;
      readonly sequence: number;
      readonly id: string;
      readonly revision: number;
      readonly isCurrent: boolean;
      readonly value: RetainedTurnEvent;
    }
  | {
      readonly kind: 'event';
      readonly turnId: string;
      readonly threadId: string;
      readonly sequence: number;
      readonly id: string;
      readonly revision: number;
      readonly isCurrent: boolean;
      readonly file: FileBackedEntry;
    };

/** One table's deterministically ordered raw rows projected inside a single export read tx. */
export interface WorkspaceExportTableDump {
  readonly table: string;
  readonly rows: readonly Record<string, unknown>[];
}

/** Off-Main Workspace export snapshot collected inside one read transaction. */
export interface WorkspaceExportSnapshotOutput {
  /** Existing export handle when a repeat public requestId already committed on this Workspace. */
  readonly existingExportId: string | null;
  readonly workspaceId: string;
  readonly workspace: {
    readonly id: string;
    readonly revision: number;
    readonly lifecycleState: string;
    readonly ownerUserId: string;
    readonly record: Record<string, unknown>;
  };
  readonly threads: readonly Thread[];
  readonly turns: readonly TurnMetadata[];
  readonly truncatedTurnIds: readonly string[];
  readonly workerAdmissions: readonly WorkspaceExportWorkerAdmission[];
  readonly workerCheckpointLaunches: readonly WorkspaceExportWorkerCheckpointLaunch[];
  readonly productEntries: readonly WorkspaceExportProductEntry[];
  readonly observations: readonly StoredTurnObservation[];
  readonly artifactVersions: readonly ArtifactVersionRecord[];
  readonly knowledgeHead: {
    readonly knowledgeBaseId: string;
    readonly record: Record<string, unknown>;
  } | null;
  readonly recurring: RecurringPortableHistory;
  readonly tables: readonly WorkspaceExportTableDump[];
  readonly vaultReferences: readonly {
    readonly referenceId: string;
    readonly displayName: string;
    readonly secretKind: string;
    readonly backendKind: string;
    readonly status: string;
    readonly currentVersion: number;
    readonly createdAt: string;
    readonly updatedAt: string;
  }[];
  readonly vaultGrants: readonly Record<string, unknown>[];
  readonly lightAppIds: readonly string[];
}

function readRecurringPortableHistoryInTx(
  tx: StorageReadTx,
  workspaceId: string,
  references: {
    readonly workspaceId: string;
    readonly threadIds: ReadonlySet<string>;
    readonly turns: ReadonlyMap<string, string>;
  }
): RecurringPortableHistory {
  const hasSchedules = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'recurring_schedules'`
  );
  const hasOccurrences = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'recurring_occurrences'`
  );
  if (!hasSchedules || !hasOccurrences) {
    return { schedules: [], occurrences: [], expiredRanges: [] };
  }
  type Row = { readonly schemaVersion: number; readonly record_json: string; readonly id: string };
  const schedules = tx
    .all<Row>(
      'SELECT schema_version AS schemaVersion, record_json, id FROM recurring_schedules ORDER BY id'
    )
    .map((row) => {
      const schedule = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
      if (schedule.workspaceId !== workspaceId || schedule.id !== row.id) {
        throw refusal('recovery_required', 'workspace-export-recurring-schedule', 'read');
      }
      return schedule;
    });
  const occurrences: RecurringOccurrence[] = [];
  const expiredRanges: ExpiredOccurrenceRange[] = [];
  for (const row of tx.all<
    Row & {
      readonly kind: string;
      readonly schedule_id: string;
      readonly occurrence_key: string;
      readonly scheduled_at: number;
    }
  >(
    'SELECT schema_version AS schemaVersion, record_json, id, kind, schedule_id, occurrence_key, scheduled_at FROM recurring_occurrences ORDER BY id'
  )) {
    const record = readRetainedV1(row, () =>
      row.kind === 'range'
        ? ExpiredOccurrenceRangeSchema.parse(JSON.parse(row.record_json))
        : readRecurringOccurrence(row.record_json)
    );
    const at = 'source' in record ? record.scheduledAt : record.firstScheduledAt;
    const key = JSON.stringify([
      row.kind,
      'source' in record && record.source.kind === 'event' ? record.source.eventKey : at,
    ]);
    if (
      row.id !== record.id ||
      row.schedule_id !== record.scheduleId ||
      key !== row.occurrence_key ||
      Date.parse(at) !== row.scheduled_at ||
      ('source' in record && row.kind !== record.source.kind)
    ) {
      throw refusal('recovery_required', 'workspace-export-recurring-occurrence', 'read');
    }
    if ('source' in record) occurrences.push(record);
    else expiredRanges.push(record);
  }
  return readRecurringPortableHistory({ schedules, occurrences, expiredRanges }, references);
}

function findPriorExportAuditInTx(
  tx: StorageReadTx,
  workspaceId: string,
  actorId: string,
  requestId: string
): string | null {
  const row = tx.get<{ readonly resource: string | null }>(
    `SELECT resource FROM audit_events
     WHERE workspace_id = ?
       AND action = 'workspace.export'
       AND request_id = ?
       AND outcome = 'succeeded'
       AND json_extract(actor_json, '$.kind') = 'user'
       AND json_extract(actor_json, '$.id') = ?
     ORDER BY rowid ASC LIMIT 1`,
    workspaceId,
    requestId,
    actorId
  );
  if (!row) return null;
  const prefix = 'workspace-export:';
  if (!row.resource || !row.resource.startsWith(prefix)) {
    throw refusal('recovery_required', 'workspace-export-audit-resource', 'read');
  }
  const exportId = row.resource.slice(prefix.length);
  if (!isEntityId('wsexp', exportId)) {
    throw refusal('recovery_required', 'workspace-export-audit-id', 'read');
  }
  return exportId;
}

function lookupExistingExportByRequestInTx(
  tx: StorageReadTx,
  input: { readonly workspaceId: string; readonly actorId: string; readonly requestId: string }
): string | null {
  const key = storageIdempotencyKey('workspace.export', input.requestId, {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
  });
  const receipt = tx.get<{
    readonly command_name: string;
    readonly input_hash: string;
    readonly response_kind: string;
    readonly response_id: string;
  }>(
    `SELECT command_name, input_hash, response_kind, response_id
     FROM idempotency_requests
     WHERE request_key = ?`,
    key
  );
  if (receipt) {
    if (
      receipt.command_name !== 'workspace.export' ||
      receipt.response_kind !== 'workspace_export' ||
      !isEntityId('wsexp', receipt.response_id)
    ) {
      throw refusal('recovery_required', 'workspace-export-receipt-shape', 'read');
    }
    if (receipt.input_hash !== sha256CanonicalJson({ workspaceId: input.workspaceId })) {
      throw refusal('idempotency_key_conflict', 'workspace-export-receipt-input', 'read');
    }
    return receipt.response_id;
  }
  return findPriorExportAuditInTx(tx, input.workspaceId, input.actorId, input.requestId);
}

function readPortableWorkerAdmissionsInTx(
  tx: StorageReadTx,
  workspaceId: string
): readonly WorkspaceExportWorkerAdmission[] {
  const exists = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'lifecycle_original_commits'`
  );
  if (!exists) return [];
  const rows = tx.all<{ readonly intent_json: string }>(
    `SELECT intent_json FROM lifecycle_original_commits
     WHERE owner_module = 'History' AND object_name = 'Turn' AND edge_id = 'T1'
       AND committed_state = 'Running'
     ORDER BY rowid ASC`
  );
  const admissions: WorkspaceExportWorkerAdmission[] = [];
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.intent_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const launch = parsed.launch as Record<string, unknown> | undefined;
    const sandboxAdmission = parsed.sandboxAdmission as Record<string, unknown> | undefined;
    const turnId = parsed.turnId;
    const threadId = parsed.threadId;
    const launchId = launch?.launchId;
    const packageSnapshotId = launch?.packageSnapshotId;
    if (
      typeof turnId === 'string' &&
      turnId.length > 0 &&
      typeof threadId === 'string' &&
      threadId.length > 0 &&
      typeof launchId === 'string' &&
      launchId.length > 0 &&
      typeof packageSnapshotId === 'string' &&
      packageSnapshotId.length > 0 &&
      (sandboxAdmission === undefined || sandboxAdmission.workspaceId === workspaceId)
    ) {
      admissions.push({ turnId, threadId, launchId, packageSnapshotId });
    }
  }
  return admissions;
}

function readPortableWorkerCheckpointLaunchesInTx(
  tx: StorageReadTx,
  workspaceId: string
): readonly WorkspaceExportWorkerCheckpointLaunch[] {
  const exists = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'worker_turn_checkpoints'`
  );
  if (!exists) return [];
  const rows = tx.all<{
    readonly turn_id: string;
    readonly thread_id: string;
    readonly worker_session_id: string;
  }>(
    `SELECT turn_id, thread_id, worker_session_id
     FROM worker_turn_checkpoints
     WHERE workspace_id = ? AND worker_session_id IS NOT NULL
     ORDER BY turn_id ASC`,
    workspaceId
  );
  return rows
    .filter((row) => row.worker_session_id.length > 0)
    .map((row) => ({
      turnId: row.turn_id,
      threadId: row.thread_id,
      launchId: row.worker_session_id,
    }));
}

function readExportAccountingInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly exportId: string;
    readonly userId: string;
  }
): {
  readonly callId: string;
  readonly exportId: string;
  readonly fileCount: number;
  readonly totalBytes: number;
} | null {
  const callId = deriveEntityId('cap', ['storage_export', input.exportId]);
  const rows = tx.all<{
    readonly callSchemaVersion: unknown;
    readonly schemaVersion: unknown;
    readonly call_workspace_id: string;
    readonly family: string;
    readonly operation: string;
    readonly capability_id: string;
    readonly status: string;
    readonly workspace_id: string;
    readonly usage_id: string;
    readonly category: string;
    readonly unit: string;
    readonly quantity: number;
    readonly model_id: string | null;
    readonly provider_ref: string | null;
    readonly source: string | null;
    readonly source_ids_json: string;
    readonly responsible_user_id: string | null;
  }>(
    `SELECT call.schema_version AS callSchemaVersion, usage.schema_version AS schemaVersion,
            call.workspace_id AS call_workspace_id, call.family, call.operation,
            call.capability_id, call.status, usage.workspace_id, usage.usage_id,
            usage.category, usage.unit, usage.quantity, usage.model_id, usage.provider_ref,
            usage.source, usage.source_ids_json, usage.responsible_user_id
     FROM capability_calls call
     JOIN usage_records usage ON usage.capability_call_id = call.call_id
     WHERE call.call_id = ?`,
    callId
  );
  if (rows.length !== 2) return null;
  try {
    for (const row of rows) {
      readRetainedV1(row, () => undefined);
      readRetainedV1({ schemaVersion: row.callSchemaVersion }, () => undefined);
    }
  } catch {
    return null;
  }
  const byUnit = new Map<string, number>();
  for (const row of rows) {
    if (
      !isEntityId('use', row.usage_id) ||
      row.category !== 'storage' ||
      row.model_id !== null ||
      row.provider_ref !== 'nanocore-storage' ||
      row.source !== 'workspace-export-inventory' ||
      row.source_ids_json !== '[]' ||
      row.call_workspace_id !== input.workspaceId ||
      row.family !== 'storage' ||
      row.operation !== 'workspace.export.write' ||
      row.capability_id !== 'storage.workspace_export' ||
      row.status !== 'succeeded' ||
      row.workspace_id !== input.workspaceId ||
      row.responsible_user_id !== input.userId ||
      !Number.isSafeInteger(row.quantity) ||
      row.quantity < 0
    ) {
      return null;
    }
    byUnit.set(row.unit, row.quantity);
  }
  const fileCount = byUnit.get('files');
  const totalBytes = byUnit.get('bytes');
  if (fileCount === undefined || totalBytes === undefined) return null;
  return { callId, exportId: input.exportId, fileCount, totalBytes };
}

function verifyExportAccountingInTx(
  tx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly exportId: string;
    readonly userId: string;
    readonly fileCount: number;
    readonly totalBytes: number;
  }
): boolean {
  const stored = readExportAccountingInTx(tx, {
    workspaceId: input.workspaceId,
    exportId: input.exportId,
    userId: input.userId,
  });
  return (
    stored !== null &&
    stored.fileCount === input.fileCount &&
    stored.totalBytes === input.totalBytes
  );
}

const WORKSPACE_EXPORT_RAW_TABLES: readonly string[] = [
  'workspace_materials',
  'workspace_material_revisions',
  'thread_material_bindings',
  'goals',
  'goal_cards',
  'goal_plan_versions',
  'goal_card_tasks',
  'recurring_schedules',
  'recurring_occurrences',
  'artifact_reviews',
  'staged_workspace_reviews',
  'workspace_change_sets',
  'workspace_input_snapshots',
  'workspace_materialization_records',
  'backend_workspace_handles',
  'worker_output_manifests',
  'workspace_apply_plans',
  'workspace_apply_results',
  'workspace_reconciliation_records',
  'workspace_quarantine_records',
  'evidence_bundles',
  'runtime_evidence',
  'resolved_agent_setups',
  'mcp_tool_schema_snapshots',
  'worker_turn_checkpoints',
  'generative_presentations',
  'evaluation_candidate_sets',
  'audit_events',
  'permission_decisions',
  'capability_calls',
  'usage_records',
  'vault_use_records',
];

function readOptionalExportTableRows(
  tx: StorageReadTx,
  table: string
): readonly Record<string, unknown>[] {
  const exists = tx.get<{ readonly ok: number }>(
    `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
    table
  );
  if (!exists) return [];
  return tx.all<Record<string, unknown>>(`SELECT * FROM "${table}" ORDER BY rowid`);
}

/** Storage operation bundles that Workspace registers in the storage worker. */
export const workspaceStorageBundles: readonly SealedStorageOperationBundle[] = [
  workspaceTargetOperations,
  workspaceStorageOperations,
];
