import { existsSync, lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CascadeAffectedSummary } from '@openkit/app-api-schemas';
import {
  KnowledgeMountsSchema,
  type WorkspaceDataSourcesConfigV2,
  WorkspaceDataSourcesConfigV2Schema,
  type WorkspaceSettingsConfigV2,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { ExistingConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import {
  type ActorRef,
  allocateEntityId,
  compareCodeUnits,
  deriveEntityId,
  type Item,
  isEntityId,
  isRecoveryRewritableTurnStatus,
  isSealedTurnTerminal,
  KnowledgeBaseIdSchema,
  type PolicyDocumentV1,
  PolicyOwnerV1Schema,
  RETAINED_FORMAT_VERSION,
  RequestIdSchema,
  readRetainedV1,
  type Thread,
  TurnIdSchema,
  type TurnStatus,
  UserIdSchema,
  WorkspaceExportIdSchema,
  WorkspaceIdSchema,
  WorkspaceKindSchema,
  type WorkspaceRecordSchema,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  RetireQuarantinedWorkspaceRequestSchema,
  WorkspaceBackupIdSchema,
  type WorkspaceInvitation,
  WorkspaceInvitationSchema,
  type WorkspaceMember,
  WorkspaceMemberSchema,
  type WorkspaceRegistryStatus,
  type WorkspaceRestoreKnowledgeSchemaChange,
  WorkspaceRestoreKnowledgeSchemaChangeSchema,
  type WorkspaceRestoreVault,
  WorkspaceRestoreVaultSchema,
  WorkspaceSnapshotSelectionSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, auditEventFromRow, prepareAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import { isCanonicalUserActiveInTx } from '../auth/canonical-user-records.js';
import type { Actor } from '../auth/identity.js';
import {
  currentAccessTokenActorInTx,
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
  permitsNativeEntryInTx,
  presentControlFacts,
  resolveSessionDeploymentAdminTokenIdInTx,
} from '../auth/identity-tx.js';
import { isCurrentWorkspaceRestoreAdministratorInTx } from '../auth/membership-copy.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
} from '../auth/workspace-membership-context.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import { classifyDataRootConfigAuthority } from '../config/boot-config.js';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import {
  checkConfigReadSet,
  hasConfigHeadsTableInTx,
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { creationManagedKnowledgeMount } from '../config/knowledge-base.js';
import { BootConfigError } from '../config/mode.js';
import { listCurrentArtifacts, readArtifactVersion } from '../history/artifact-version-records.js';
import { endRequestsOfMember, memberRequestEffects } from '../history/gate-membership.js';
import { isUnfinished } from '../history/gate-outcomes.js';
import {
  matchesPendingQuestion,
  SELECT_GATE_COLUMNS,
  selectGateRow,
} from '../history/gate-records.js';
import {
  decodeItemBody,
  listThreadRows,
  listTurnItems,
  listTurnRows,
  listUnfinishedTurnRows,
  readThreadRow,
} from '../history/history-records.js';
import { isEndedTurn } from '../history/history-turns.js';
import { StoredWorkspaceV1Schema, TurnStateSchema } from '../history/retained-work-metadata-v1.js';
import {
  LocalCascadeAffectedSummarySchema,
  planAndProjectCascadeInTx,
} from '../history/work-lineage.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  authorizeWorkspaceMutationInTx,
  type WorkspaceMutationAuthorityResult,
} from '../policy/config-publication-authority.js';
import { decisions } from '../policy/policy-copy.js';
import { evaluateThreadVisibility } from '../policy/policy-port.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import {
  narrowPolicyOnRestoreInTx,
  type PolicyRestoreLoss,
  type PolicyRestorePlan,
  planPolicyRestoreNarrowing,
  readPolicyHeadIdInTx,
  readPolicyRevisionInTx,
  verifyPolicyRestoreProofInTx,
  workspacePolicyRestoreRequestKey,
} from '../policy/policy-revision-sql.js';
import {
  recordProductPermissionDecisionInTx,
  type StoragePolicyActor,
  StoragePolicyActorSchema,
} from '../policy/policy-storage.js';
import {
  countUnclosedWorkspaceAttemptsInTx,
  nanoHostStoreStatusInCoreTx,
} from '../runtime/execution-barrier.js';
import { readWorkerCheckpointInTx } from '../runtime/worker-checkpoint-storage-ops.js';
import { isTerminalWorkerTurnStage } from '../runtime/worker-stage.js';
import { CONTENT_BODY_LIMITS, contentMount } from '../storage/content-body.js';
import { isTemporaryStorageRefusal } from '../storage/control-store-errors.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  type ApprovedStorageRefusalCode,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  defineOwnerStorageOperations,
  type EarlierRequest,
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
import { readTrustedGenerationDigestInTx } from '../storage/installation-audit.js';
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
  IncompleteWorkspaceGenerationError,
  inspectExistingWorkspaceGeneration,
  migrateWorkspaceGenerationFile,
  readWorkspaceLegalHoldIdsInGenerationReadOnly,
  stageNewWorkspaceGeneration,
  type WorkspaceGenerationVerifyContext,
  withReadOnlyTxInWorker,
} from '../storage/migrate.js';
import {
  authorizeWorkspaceCaller,
  CORE_CALLER,
  parseStorageCaller,
  type StorageCaller,
  type UserStorageCaller,
} from '../storage/storage-caller.js';
import { readWorkspaceIdentityInTx } from '../storage/workspace-identity-read.js';
import { ControlCoreSharingActorSchema } from '../storage/workspace-sharing-codecs.js';
import { coreTarget, workspaceTargetOperations } from '../storage/workspace-target.js';
import { recordConfirmation, recordRestore } from '../vault/restore-history.js';
import { workspaceVaultRestoreId } from '../vault/vault-restore-merge.js';
import { hasBlockingWorkerEndInTx } from '../vault/vault-storage.js';
import {
  channelsRequested,
  channelsSettled,
  hasOpenChannelRefusal,
} from '../workspace/channel-refusal.js';
import { publicWorkspaceRepositoryUrl } from '../workspace/repository-source.js';
import {
  DATABASE_CHECK,
  ServerWorkspaceBackupPurposeSchema,
  verifyServerWorkspaceBackupSealSync,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import {
  readWorkspaceDeletionClosure,
  workspaceDeletionClosureRoot,
} from '../workspace/workspace-deletion-evidence.js';
import {
  archiveWorkEffects,
  countUnfinishedWorkInTx,
  settleWorkspaceWork,
} from '../workspace/workspace-drain.js';
import { currentConfigReadSet } from './config.js';

/** Minimal serializable Artifact origin facts passed into off-Main Workspace product projections. */
export interface WorkspaceProjectionArtifactOriginInput {
  readonly id: string;
  readonly originKind: 'imported' | 'turn-output';
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly originThreadId: string | null;
  readonly originTurnId: string | null;
  readonly updatedAt: string;
  readonly summary: string | null;
}

/** Input to the off-Main Storage Read Worker Workspace product projection. */
export interface WorkspaceProductProjectionInput {
  readonly workspaceId: string;
  readonly mode: 'metadata' | 'list' | 'read' | 'dashboard';
  readonly lifecycleState?:
    | 'active'
    | 'archiving'
    | 'archived'
    | 'restoring'
    | 'deleted'
    | undefined;
  readonly viewer?: {
    readonly userId: string;
    readonly administratorEligible: boolean;
    readonly personalWorkspaceId?: string | undefined;
    readonly policy: PolicyDocumentV1 | null;
    readonly policyHeadRevisionId: string;
    readonly policyUnavailable?: boolean | undefined;
    readonly approvalDecisionAuthorized?: boolean | undefined;
    readonly turnDecisionAuthorized?: boolean | undefined;
    readonly artifactOrigins?: readonly WorkspaceProjectionArtifactOriginInput[] | undefined;
  };
}

/** Fully materialized Workspace metadata + bounded projection returned by the Storage Read Worker. */
export type WorkspaceProductProjectionResult =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'ready';
      readonly metadata: Omit<z.infer<typeof WorkspaceRecordSchema>, 'counts'>;
      readonly totalThreadCount?: number | undefined;
      readonly totalArtifactCount?: number | undefined;
      readonly visibleThreadCount?: number | undefined;
      readonly visibleOutputArtifactIds?: readonly string[] | undefined;
      readonly dashboard?:
        | {
            readonly recentThreads: readonly Thread[];
            readonly activeWork: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly status: TurnStatus;
              readonly agentId: string | null;
              readonly summary: string | null;
              readonly updatedAt: string;
            }[];
            readonly recentCompletions: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly turnId: string;
              readonly completedAt: string;
              readonly artifactCount: number;
              readonly summary: string | null;
            }[];
            readonly attentionNeeded: readonly {
              readonly threadId: string;
              readonly title: string;
              readonly turnId: string;
              readonly kind: 'approval' | 'question' | 'failed' | 'interrupted' | 'cancelled';
              readonly itemId: string | null;
              readonly summary: string;
              readonly updatedAt: string;
            }[];
          }
        | undefined;
    };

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
  | { readonly kind: 'kept-list' }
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
  | { readonly kind: 'kept-list'; readonly records: readonly CoreWorkspaceRegistryRecord[] }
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
    reader: {
      tx: ctx.tx,
      coreTx: ctx.coreTx,
      nanohostTx: ctx.nanohostTx,
      nanohostUnavailable: ctx.nanohostUnavailable,
      dataRoot: ctx.dataRoot,
      now: ctx.now,
      owner,
      contentRoot,
    },
    drain: {
      workspaceId,
      actorUserId: start.actor.id,
      reason: 'workspace-archived' as const,
      checkedAt: input.checkedAt ?? 0,
    },
    requestId: start.requestId,
  };
}

function readWorkspaceLegalHoldIdsInTx(tx: StorageReadTx, workspaceId: string): string[] {
  const evidenceIds = tx
    .all<{ readonly evidence_bundle_id: string }>(
      `SELECT evidence_bundle_id
       FROM evidence_bundles
       WHERE workspace_id = ? AND retention_class = 'legal-hold'
       ORDER BY evidence_bundle_id`,
      workspaceId
    )
    .map((row) => row.evidence_bundle_id);
  const hasQuarantine =
    tx.get(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_quarantine_records'`
    ) !== undefined;
  const quarantineIds: string[] = [];
  if (hasQuarantine) {
    const qRows = tx.all<{ readonly id: string; readonly payloadJson: string }>(
      `SELECT quarantine_record_id AS id, payload_json AS payloadJson
       FROM workspace_quarantine_records
       WHERE workspace_id = ?
       ORDER BY quarantine_record_id`,
      workspaceId
    );
    for (const row of qRows) {
      const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
      if (parsed.retentionClass === 'legal-hold') {
        quarantineIds.push(row.id);
      }
    }
  }
  return [...new Set([...evidenceIds, ...quarantineIds])].sort();
}

function readWorkspaceMemberStatusInTx(
  tx: StorageReadTx,
  workspaceId: string,
  userId: string
): { readonly status: string } | null {
  return (
    tx.get<{ readonly status: string }>(
      `SELECT status
       FROM workspace_members
       WHERE workspace_id = ? AND user_id = ?`,
      workspaceId,
      userId
    ) ?? null
  );
}

function liveHostingCount(
  ctx: Pick<StorageReadContext, 'tx' | 'nanohostTx' | 'nanohostUnavailable'>,
  dataRoot: string,
  workspaceId: string,
  generation: number
) {
  const status = nanoHostStoreStatusInCoreTx(ctx.tx, dataRoot);
  if (status === 'never-created') return 0;
  if (status === 'unavailable' || ctx.nanohostUnavailable || !ctx.nanohostTx)
    throw refusal('recovery_required', 'workspace-archive-host-unavailable', 'execute');
  try {
    return countUnfinishedHostingInTx(ctx.nanohostTx, workspaceId, generation);
  } catch (error) {
    logRedactedErrorCause('workspace-archive-host-read', error);
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'Workspace', check: 'workspace-archive-host-read', stage: 'execute' },
      { cause: error }
    );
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
      if (task.state === 'Active' || task.state === 'Stopping') {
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
  return count;
}

function countUnfinishedHostingInTx(
  tx: StorageReadTx,
  workspaceId: string,
  generation: number
): number {
  // J2 disposes a member. Only S12/S13 stop its incarnation; neither proof implies the other.
  // An uncleaned backend session with a sandbox binding before participant join is still a live claim.
  const row = tx.get<{ count: number }>(
    `SELECT
    (SELECT count(*) FROM sandbox_participants p
     LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id=p.sandbox_incarnation
     WHERE p.workspace_id=? AND p.db_generation=?
       AND (p.state IS NOT 'disposed' OR s.lifecycle_state IS NOT 'stopped')) +
    (SELECT count(*) FROM worker_backend_sessions b
     WHERE b.workspace_id=? AND b.state <> 'cleaned' AND b.sandbox_binding_ref IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sandbox_participants p WHERE p.attempt_id = b.attempt_id)) +
    (SELECT count(*) FROM worker_storage_bindings
     WHERE workspace_id=? AND (
       state IN ('attached', 'purge-pending')
       OR writer_hold <> 0
       OR (state = 'unknown' AND current_sandbox_binding_ref IS NOT NULL)
     )) +
    -- V1 can reserve the Sandbox before the first participant joins.
    (SELECT count(*) FROM worker_storage_bindings v
     LEFT JOIN sandbox_runtime_records s ON s.sandbox_binding_ref=v.current_sandbox_binding_ref
       AND s.runtime_target_id=v.runtime_target_id
     WHERE v.workspace_id=? AND v.current_sandbox_binding_ref IS NOT NULL
       AND s.lifecycle_state IS NOT 'stopped') AS count`,
    workspaceId,
    generation,
    workspaceId,
    workspaceId,
    workspaceId
  );
  if (!row) throw refusal('recovery_required', 'workspace-hosting-census', 'read');
  return row.count;
}

/**
 * Reads accepted Artifact origins strictly through the SQLite `artifact_version_heads` owner
 * instead of scanning `artifacts/<id>/artifact.json` summary files (S3 §5.1).
 */
function readWorkspaceArtifactOriginsInTx(
  tx: StorageReadTx,
  workspaceId: string,
  workspaceRoot: string
): WorkspaceProjectionArtifactOriginInput[] {
  const store = { tx, workspaceId, workspaceRoot };
  const origins: WorkspaceProjectionArtifactOriginInput[] = [];
  for (const { artifactId } of listCurrentArtifacts(tx)) {
    const versionRecord = readArtifactVersion(store, artifactId);
    if (!versionRecord) continue;
    const { artifact } = versionRecord;
    origins.push({
      id: artifact.id,
      originKind: artifact.origin.kind,
      threadId: artifact.threadId,
      turnId: artifact.turnId,
      originThreadId: artifact.origin.kind === 'turn-output' ? artifact.origin.threadId : null,
      originTurnId: artifact.origin.kind === 'turn-output' ? artifact.origin.turnId : null,
      updatedAt: artifact.updatedAt,
      summary: artifact.summary,
    });
  }
  return origins;
}

/**
 * Checks durable command Audit evidence so receipt pruning cannot turn a prior completed
 * command into a fresh execution (S3 §4.5).
 */
function hasPriorUserCommandAuditInTx(
  tx: StorageReadTx,
  workspaceId: string,
  actions: readonly string[],
  requestId: string,
  actorUserId: string,
  resource?: string
): boolean {
  const placeholders = actions.map(() => '?').join(', ');
  const sqlText =
    resource !== undefined
      ? `SELECT 1 AS present FROM audit_events
         WHERE workspace_id = ?
           AND action IN (${placeholders})
           AND request_id = ?
           AND resource = ?
           AND json_extract(actor_json, '$.kind') = 'user'
           AND json_extract(actor_json, '$.id') = ?
         LIMIT 1`
      : `SELECT 1 AS present FROM audit_events
         WHERE workspace_id = ?
           AND action IN (${placeholders})
           AND request_id = ?
           AND json_extract(actor_json, '$.kind') = 'user'
           AND json_extract(actor_json, '$.id') = ?
         LIMIT 1`;
  const params =
    resource !== undefined
      ? [workspaceId, ...actions, requestId, resource, actorUserId]
      : [workspaceId, ...actions, requestId, actorUserId];
  return tx.get<{ readonly present: number }>(sqlText, ...params) !== undefined;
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

/**
 * Single-owner stopped-conversion helper (`One Workspace name`, `check-storage-path` sole writer
 * of `control_workspaces`). Validates the existing `control_workspaces` row against `workspaceId`,
 * preserves `id`, `kind`, `importedFrom`, `createdAt`, `updatedAt`, and `revision`, and writes
 * the validated trimmed `workspaceName` into `record_json`. Fails closed with `409 recovery_required`
 * on missing table/row, multi-row or owner mismatch, corrupt JSON, or blank name.
 */
export function setControlWorkspaceNameForConversionInTx(
  tx: {
    readonly get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) => T | undefined;
    readonly run: (sql: string, ...params: unknown[]) => { readonly changes: number };
  },
  workspaceId: string,
  workspaceName: string
): void {
  const parsedId = WorkspaceIdSchema.safeParse(workspaceId);
  if (!parsedId.success) {
    throw new OperationError(
      'recovery_required',
      `Invalid Workspace id during stopped conversion name transfer: ${String(workspaceId)}`,
      409
    );
  }
  const validatedId = parsedId.data;
  const trimmedName = typeof workspaceName === 'string' ? workspaceName.trim() : '';
  if (trimmedName.length === 0) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} stopped conversion requires a non-empty Workspace name.`,
      409
    );
  }
  let rowCount: { readonly count: number } | undefined;
  let row:
    | {
        readonly id: string;
        readonly schemaVersion: unknown;
        readonly record_json: string;
      }
    | undefined;
  try {
    rowCount = tx.get<{ readonly count: number }>(
      'SELECT COUNT(*) AS count FROM control_workspaces'
    );
    row = tx.get<{
      readonly id: string;
      readonly schemaVersion: unknown;
      readonly record_json: string;
    }>(
      'SELECT id, schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
      validatedId
    );
  } catch (cause) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces table is missing or unreadable during conversion.`,
      409,
      { cause }
    );
  }
  if (!rowCount || rowCount.count !== 1 || !row || row.id !== validatedId) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces row is missing or mismatched during conversion.`,
      409
    );
  }
  let parsed: z.output<typeof StoredWorkspaceV1Schema>;
  try {
    const raw = readRetainedV1(row, () => JSON.parse(row.record_json) as Record<string, unknown>);
    parsed = StoredWorkspaceV1Schema.parse(raw);
  } catch (cause) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces record_json is unreadable during conversion.`,
      409,
      { cause }
    );
  }
  if (parsed.id !== validatedId) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces record id ${parsed.id} does not match expected owner.`,
      409
    );
  }
  const { schemaVersion: _schemaVersion, ...fields } = parsed;
  const updated = writeRetainedV1({
    ...fields,
    name: trimmedName,
  });
  let result: { readonly changes: number };
  try {
    result = tx.run(
      'UPDATE control_workspaces SET record_json = ? WHERE id = ?',
      JSON.stringify(updated),
      validatedId
    );
  } catch (cause) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces name update failed during conversion.`,
      409,
      { cause }
    );
  }
  if (result.changes !== 1) {
    throw new OperationError(
      'recovery_required',
      `Workspace ${validatedId} control_workspaces name update affected unexpected row count.`,
      409
    );
  }
}

/** Evaluates Workspace metadata, list counts, or viewer-filtered read/dashboard projections strictly inside `ctx.tx`. */
function projectWorkspaceInTx(
  tx: StorageReadTx,
  dataRoot: string,
  input: WorkspaceProductProjectionInput,
  reviewArtifactIds: ReadonlySet<string>
): WorkspaceProductProjectionResult {
  const { workspaceId, mode } = input;
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const identity = readWorkspaceIdentityInTx(tx, workspaceId, {
    dataRoot,
    workspaceRoot,
  });
  if (!identity) return { kind: 'missing' };
  const metadata = {
    ...identity.record,
    status:
      input.lifecycleState !== undefined
        ? input.lifecycleState === 'archived'
          ? ('archived' as const)
          : ('active' as const)
        : workspaceProductStatus(workspaceRoot, workspaceId),
    name: identity.name,
    ...(identity.channels ? { channels: identity.channels } : {}),
  };
  if (mode === 'metadata') {
    return { kind: 'ready', metadata };
  }
  if (mode === 'list') {
    const countRow = tx.get<{ readonly count: number }>(
      'SELECT COUNT(*) AS count FROM control_threads WHERE workspace_id = ?',
      workspaceId
    );
    const totalArtifactCount = listCurrentArtifacts(tx).filter(
      ({ artifactId }) => !reviewArtifactIds.has(artifactId)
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
  // The admitted view removes grants from former authors but retains their restrictions.
  const active = readActiveCompiledPolicyInTx(tx, owner).revision;
  if (active.revisionId !== viewer.policyHeadRevisionId) {
    throw refusal('conflict', 'projection-policy-head', 'read');
  }
  const failClosedAllThreads = viewer.policyUnavailable === true || !viewer.policy;
  const effectivePolicy = viewer.policy;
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

  const artifactOrigins =
    viewer.artifactOrigins ?? readWorkspaceArtifactOriginsInTx(tx, workspaceId, workspaceRoot);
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

        const turnRows: ReturnType<typeof listTurnRows> = [];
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
          // A Task handoff ends the origin Turn as completed. The work lives on the receiving Task.
          const handedOff = items.some(
            (item) =>
              item.turnId === turn.id &&
              item.type === 'status' &&
              item.title === 'Task Mode handoff'
          );
          if (turn.status === 'completed' && turn.completedAt && !handedOff) {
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
              return (
                item.status === 'completed' &&
                item.responsibleUserId === viewer.userId &&
                !respondedQuestionIds.has(item.userInputRequestId) &&
                !item.questions.some((question) => question.isSecret) &&
                workspaceIdForOwner(item.owner) === workspaceId &&
                item.threadId === thread.id &&
                turnIds.has(item.turnId) &&
                matchesPendingQuestion(selectGateRow(tx, item.userInputRequestId) ?? null, item)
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
       SET membership_id = lower(hex(randomblob(16))), status = 'active', invitation_id = ?, joined_at = ?, removed_at = NULL,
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

const WorkspaceRecordUpdatePayloadSchema = z
  .strictObject({
    dataRoot: z.string().min(1).optional(),
    workspaceId: WorkspaceIdSchema,
    requestId: RequestIdSchema,
    updatedAt: z.string().datetime(),
    name: z.string().min(1).optional(),
    kind: WorkspaceKindSchema.optional(),
    channels: z.enum(['on', 'off']).optional(),
    expectedReadSet: ExistingConfigReadSetSchema.optional(),
  })
  .refine((input) => (input.channels === 'on') === (input.expectedReadSet !== undefined));

const WorkspaceRecordUpdateConfirmPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  channels: z.enum(['on', 'off']).optional(),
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
  z.strictObject({ kind: z.literal('kept-list') }),
  z.strictObject({ kind: z.literal('restoring-list') }),
  z.strictObject({ kind: z.literal('archiving-list') }),
  z.strictObject({ kind: z.literal('delete-after-list') }),
  z.strictObject({ kind: z.literal('deleted-list') }),
  z.strictObject({ kind: z.literal('deleted-victims') }),
  z.strictObject({ kind: z.literal('email-lookup'), email: z.string().min(1) }),
  z.strictObject({ kind: z.literal('nanohost-status') }),
]);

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
  recoveryBackupManifestDigest: SealedBackupDigestSchema,
  closureId: z.string().min(1),
  closureDigest: SealedBackupDigestSchema,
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

/**
 * Canonical restore choice bound into the existing command request hash (ENG-RESTORE-WORDS-FP-1227).
 * Strictly excludes elapsed/relative age and adds no new stored fingerprint column.
 */
export const WorkspaceRestoreCanonicalChoiceSchema = z.strictObject({
  scope: z.literal('workspace'),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  sourceManifestDigest: SealedBackupDigestSchema,
  backupCapturedAt: z.iso.datetime(),
  targetGeneration: z.number().int().positive(),
  targetRegistryRevision: z.number().int().positive(),
  predecessorStatus: z.enum(['sound', 'damaged']),
  lossesDigest: SealedBackupDigestSchema,
  accessChangesDigest: SealedBackupDigestSchema,
  unknownsDigest: SealedBackupDigestSchema,
  resetsDigest: SealedBackupDigestSchema,
});
export type WorkspaceRestoreCanonicalChoice = z.infer<typeof WorkspaceRestoreCanonicalChoiceSchema>;

/** What a person asked a restore to do. The same request identifier always names the same input. */
const WORKSPACE_RESTORE_COMMAND = {
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  acknowledgeLostSafety: z.literal(true),
  acceptDamagedState: SealedBackupDigestSchema.optional(),
  confirmedChoice: WorkspaceRestoreCanonicalChoiceSchema.optional(),
};

export function workspaceRestoreAccessDigest(
  authorityDigest: string,
  secrets: import('../vault/vault-port.js').WorkspaceSavedSecrets,
  grants: ReturnType<typeof import('../vault/vault-port.js').projectWorkspaceGrantEndCount>
): string {
  return `sha256:${sha256CanonicalJson({ authorityDigest, secrets, grants })}`;
}

export function workspaceRestoreServerPolicyNarrowingDigest(
  loss: PolicyRestoreLoss,
  plan: PolicyRestorePlan
): string {
  return `sha256:${sha256CanonicalJson({ loss, plan })}`;
}

export const workspaceRestoreCommand = ({
  workspaceId,
  backupId,
  acknowledgeLostSafety,
  acceptDamagedState,
  confirmedChoice,
}: z.infer<z.ZodObject<typeof WORKSPACE_RESTORE_COMMAND>>) => ({
  workspaceId,
  backupId,
  acknowledgeLostSafety,
  ...(acceptDamagedState ? { acceptDamagedState } : {}),
  ...(confirmedChoice ? { confirmedChoice } : {}),
});

const RestoreConfirmationSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  restoreId: z.string().regex(/^[0-9a-f]{64}(?![\s\S])/),
  actor: ControlCoreSharingActorSchema,
});
type RestoreConfirmation = z.infer<typeof RestoreConfirmationSchema>;

const WorkspaceRestoreReceiptReadSchema = z.strictObject({
  ...WORKSPACE_RESTORE_COMMAND,
  requestId: RequestIdSchema,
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
  /** Expose independently proved inventory pins, never a publication, on conflicting receipt input. */
  historicalInventory: z.literal(true).optional(),
  workspaceId: WorkspaceIdSchema,
  w7Revision: z.number().int().positive().optional(),
  restoreOriginalKey: z.string().min(1).optional(),
  actorUserId: UserIdSchema.optional(),
  /**
   * Finds the last restore that a person asked for with this request, or from this backup, unless
   * `restoreOriginalKey` names one. The answer then tells what that restore needs to go on.
   */
  selection: WorkspaceSnapshotSelectionSchema.optional(),
});

/** What a stopped restore needs to go on, as its start recorded it. */
const WorkspaceRestoreRequestSchema = z.strictObject({
  requestId: RequestIdSchema,
  requestedBy: UserIdSchema,
  /** The digest of the command, which shows that the fields here are the ones it had. */
  inputHash: z.string().min(1),
  sourceManifestDigest: SealedBackupDigestSchema,
  acceptDamagedState: SealedBackupDigestSchema.optional(),
});

const WorkspaceRestoreServerPolicyNarrowingProofSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('not_needed'),
    expectedHeadRevisionId: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('no_op'),
    expectedHeadRevisionId: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('narrowed'),
    expectedHeadRevisionId: z.string().min(1),
    successorRevisionId: z.string().min(1),
    auditEventId: z.string().min(1),
    requestKey: z.string().min(1),
    originalInputHash: z.string().min(1),
  }),
]);
type WorkspaceRestoreServerPolicyNarrowingProof = z.infer<
  typeof WorkspaceRestoreServerPolicyNarrowingProofSchema
>;

const restoreEdgeFields = {
  object: z.literal('Workspace'),
  subjectId: WorkspaceIdSchema,
  fromRevision: z.number().int().nonnegative(),
  toRevision: z.number().int().positive(),
  fromGeneration: z.number().int().positive(),
  toGeneration: z.number().int().positive(),
} as const;
const restoreCommandEdgeFields = {
  ...restoreEdgeFields,
  command: z.literal('workspace.backup-restore'),
  requestId: RequestIdSchema,
  actor: z.strictObject({ kind: z.literal('user'), id: UserIdSchema }),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  sourceBackupId: WorkspaceBackupIdSchema,
  sourceManifestDigest: SealedBackupDigestSchema,
  preservationBackupId: WorkspaceBackupIdSchema,
} as const;
const restoreStartLegacy = z.strictObject({
  ...restoreCommandEdgeFields,
  edgeId: z.literal('W7'),
  nextState: z.literal('Restoring'),
  acceptDamagedState: SealedBackupDigestSchema.optional(),
});
const restoreStartV2 = z.strictObject({
  ...restoreCommandEdgeFields,
  intentVersion: z.literal(2),
  edgeId: z.literal('W7'),
  nextState: z.literal('Restoring'),
  acceptDamagedState: SealedBackupDigestSchema.optional(),
  serverPolicyHeadRevisionId: z.string().min(1),
  serverPolicyNarrowingDigest: SealedBackupDigestSchema,
});
const restoreStart = z.union([restoreStartV2, restoreStartLegacy]);
type RestoreStartV2 = z.infer<typeof restoreStartV2>;
function isRestoreStartV2(edge: z.infer<typeof restoreStart>): edge is RestoreStartV2 {
  return 'intentVersion' in edge && edge.intentVersion === 2;
}
const restorePublicationCommonFields = {
  ...restoreCommandEdgeFields,
  edgeId: z.literal('W1'),
  nextState: z.literal('Active'),
  restoreOriginalKey: z.string(),
  w7Revision: z.number().int().positive(),
  preservationManifestDigest: SealedBackupDigestSchema,
  placedInventoryDigest: SealedBackupDigestSchema,
  placedLiveIno: z.string().regex(/^\d+$/).optional(),
  placedDbIno: z.string().regex(/^\d+$/).optional(),
  interruptedTurnIds: z.array(z.string().min(1)),
  finishedBy: z
    .strictObject({ kind: z.literal('user'), id: UserIdSchema, requestId: RequestIdSchema })
    .optional(),
  vault: WorkspaceRestoreVaultSchema.optional(),
  knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.optional(),
} as const;
const restorePublicationLegacy = z.strictObject(restorePublicationCommonFields);
const restorePublicationV2 = z.strictObject({
  ...restorePublicationCommonFields,
  intentVersion: z.literal(2),
  serverPolicyHeadRevisionId: z.string().min(1),
  serverPolicyNarrowingDigest: SealedBackupDigestSchema,
  serverPolicyNarrowing: WorkspaceRestoreServerPolicyNarrowingProofSchema,
});
const restorePublication = z.union([restorePublicationV2, restorePublicationLegacy]);
type RestorePublicationV2 = z.infer<typeof restorePublicationV2>;
function isRestorePublicationV2(
  edge: z.infer<typeof restorePublication>
): edge is RestorePublicationV2 {
  return 'intentVersion' in edge && edge.intentVersion === 2;
}
const restoreReversal = z.strictObject({
  ...restoreEdgeFields,
  edgeId: z.literal('W2'),
  nextState: z.literal('Archived'),
  command: z.literal('workspace.restore-abort'),
  requestId: RequestIdSchema.nullable(),
  actor: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('core'), id: z.literal('core') }),
    z.strictObject({ kind: z.literal('user'), id: UserIdSchema }),
  ]),
  inputHash: z.null(),
  restoreOriginalKey: z.string(),
  w7Revision: z.number().int().positive(),
});

interface RestoreOriginal {
  original_key: string;
  edge_id: string;
  owner_module: string;
  object_name: string;
  committed_state: string;
  request_id: string | null;
  intent_json: string;
  receipt_digest: string;
  committed_at: string;
}

function uncertainRestore(check: string): never {
  throw refusal('recovery_required', `workspace-restore-${check}`, 'read');
}

function decodeRestoreOriginal<
  T extends
    | z.infer<typeof restoreStart>
    | z.infer<typeof restorePublication>
    | z.infer<typeof restoreReversal>,
>(row: RestoreOriginal, workspaceId: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(row.intent_json);
  } catch {
    uncertainRestore('original-json');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) uncertainRestore('original-shape');
  const edge = parsed.data;
  if (
    row.owner_module !== 'Workspace' ||
    row.object_name !== 'Workspace' ||
    edge.subjectId !== workspaceId ||
    row.edge_id !== edge.edgeId ||
    row.committed_state !== edge.nextState ||
    row.request_id !== edge.requestId ||
    edge.toRevision !== edge.fromRevision + 1 ||
    row.receipt_digest !== sha256CanonicalJson(raw) ||
    !Number.isFinite(Date.parse(row.committed_at))
  )
    uncertainRestore('original-binding');
  return edge;
}

function restoreReceipt(
  tx: StorageReadTx,
  workspaceId: string,
  actorId: string,
  requestId: string
) {
  const key = storageIdempotencyKey('workspace.restore', requestId, { workspaceId, actorId });
  const receipt = tx.get<{
    command_name: string;
    request_id: string;
    scope_json: string;
    input_hash: string;
    response_kind: string;
    response_id: string;
    created_at: string;
    expires_at: string;
  }>(
    `SELECT command_name,request_id,scope_json,input_hash,response_kind,response_id,created_at,expires_at FROM idempotency_requests WHERE request_key=?`,
    key
  );
  if (!receipt) return undefined;
  let scope: Record<string, unknown>;
  try {
    scope = JSON.parse(receipt.scope_json);
  } catch {
    uncertainRestore('receipt-scope');
  }
  if (
    receipt.command_name !== 'workspace.restore' ||
    receipt.request_id !== requestId ||
    scope?.workspaceId !== workspaceId ||
    scope.actorId !== actorId ||
    storageIdempotencyKey('workspace.restore', requestId, scope) !== key ||
    receipt.response_kind !== 'workspace_registry' ||
    receipt.response_id !== workspaceId ||
    Date.parse(receipt.expires_at) - Date.parse(receipt.created_at) !== DEFAULT_IDEMPOTENCY_TTL_MS
  )
    uncertainRestore('receipt-binding');
  return Date.parse(receipt.expires_at) > Date.now() ? receipt : undefined;
}

/** One attempt can have only one start and one ending. Search both coordinates before checking their agreement (A-PRT-106). */
function readRestoreProof(
  tx: StorageReadTx,
  workspaceId: string,
  key: string | undefined,
  revision: number | undefined,
  historicalInventory = false
) {
  const starts = tx.all<RestoreOriginal>(
    `SELECT * FROM lifecycle_original_commits WHERE original_key=? OR
      (edge_id='W7' AND json_extract(intent_json,'$.subjectId')=? AND json_extract(intent_json,'$.toRevision')=?) LIMIT 2`,
    key ?? null,
    workspaceId,
    revision ?? null
  );
  if (starts.length !== 1) uncertainRestore('start-identity');
  const start = starts[0]!;
  const w7 = decodeRestoreOriginal(start, workspaceId, restoreStart);
  const originalKey = workspaceRestoreW7OriginalKey(workspaceId, w7.actor.id, w7.requestId);
  const generation = w7.fromGeneration;
  if (
    originalKey !== start.original_key ||
    (key !== undefined && key !== originalKey) ||
    (revision !== undefined && revision !== w7.toRevision) ||
    w7.toGeneration !== generation
  )
    uncertainRestore('start-coordinate');
  if (revision === undefined) {
    revision = w7.toRevision;
    if (
      tx.get(
        `SELECT 1 FROM lifecycle_original_commits WHERE edge_id='W7' AND original_key<>? AND json_extract(intent_json,'$.subjectId')=? AND json_extract(intent_json,'$.toRevision')=? LIMIT 1`,
        originalKey,
        workspaceId,
        revision
      )
    )
      uncertainRestore('start-duplicate');
  }
  const w1Key = workspaceRestoreW1OriginalKey(
    workspaceId,
    generation + 1,
    w7.actor.id,
    w7.requestId
  );
  const w2Key = `workspace-w2:${workspaceId}:gen${generation + 1}:rev${revision}`;
  const endings = tx.all<RestoreOriginal>(
    `SELECT * FROM lifecycle_original_commits WHERE original_key IN (?,?) OR
      (edge_id IN ('W1','W2') AND (json_extract(intent_json,'$.restoreOriginalKey')=? OR
        (json_extract(intent_json,'$.subjectId')=? AND (json_extract(intent_json,'$.w7Revision')=? OR json_extract(intent_json,'$.fromRevision')=?)))) LIMIT 2`,
    w1Key,
    w2Key,
    originalKey,
    workspaceId,
    revision,
    revision
  );
  if (endings.length > 1) uncertainRestore('multiple-endings');
  const end = endings[0];
  const receipt = restoreReceipt(tx, workspaceId, w7.actor.id, w7.requestId);
  const record = readRegistryRow(tx, workspaceId);
  if (!record || record.revision < revision) uncertainRestore('registry');
  if (!end) {
    if (
      receipt ||
      record.lifecycle_state !== 'restoring' ||
      record.revision !== revision ||
      record.active_db_generation !== generation
    )
      uncertainRestore('missing-ending');
    return { originalKey, w7, w1: null, w2: null, record };
  }
  const closed =
    end.edge_id === 'W1'
      ? decodeRestoreOriginal(end, workspaceId, restorePublication)
      : decodeRestoreOriginal(end, workspaceId, restoreReversal);
  if (
    closed.restoreOriginalKey !== originalKey ||
    closed.w7Revision !== revision ||
    closed.fromRevision !== revision ||
    closed.fromGeneration !== generation ||
    record.revision < closed.toRevision ||
    (record.revision === closed.toRevision &&
      (record.active_db_generation !== closed.toGeneration ||
        record.lifecycle_state !== closed.nextState.toLowerCase()))
  )
    uncertainRestore('ending-coordinate');
  if (closed.edgeId === 'W2') {
    if (
      receipt ||
      end.original_key !== w2Key ||
      closed.toGeneration !== generation ||
      (closed.actor.kind === 'user') !== (closed.requestId !== null)
    )
      uncertainRestore('reversal');
    return { originalKey, w7, w1: null, w2: { originalKey: w2Key, ...closed }, record };
  }
  if (
    end.original_key !== w1Key ||
    closed.toGeneration !== generation + 1 ||
    closed.requestId !== w7.requestId ||
    closed.actor.id !== w7.actor.id ||
    closed.inputHash !== w7.inputHash ||
    closed.sourceBackupId !== w7.sourceBackupId ||
    closed.sourceManifestDigest !== w7.sourceManifestDigest ||
    closed.preservationBackupId !== w7.preservationBackupId
  )
    uncertainRestore('publication');
  const w7IsV2 = isRestoreStartV2(w7);
  const w1IsV2 = isRestorePublicationV2(closed);
  if (w7IsV2 !== w1IsV2) uncertainRestore('publication-version');
  if (isRestoreStartV2(w7) && isRestorePublicationV2(closed)) {
    if (
      closed.serverPolicyHeadRevisionId !== w7.serverPolicyHeadRevisionId ||
      closed.serverPolicyNarrowingDigest !== w7.serverPolicyNarrowingDigest ||
      closed.serverPolicyNarrowing.expectedHeadRevisionId !== w7.serverPolicyHeadRevisionId
    )
      uncertainRestore('publication-policy-binding');
    const narrowing = closed.serverPolicyNarrowing;
    // Verify historical Policy proof via C's typed owner without checking policy_heads.
    verifyPolicyRestoreProofInTx(tx, {
      restore: {
        kind: 'workspace',
        workspaceId,
        generation: closed.toGeneration,
        requestedBy: w7.actor.id,
        requestId: w7.requestId,
      },
      expectedHeadRevisionId: closed.serverPolicyHeadRevisionId,
      successorRevisionId: narrowing.outcome === 'narrowed' ? narrowing.successorRevisionId : null,
      originalInputHash: narrowing.outcome === 'narrowed' ? narrowing.originalInputHash : null,
    });
    if (narrowing.outcome === 'narrowed') {
      const expectedRequestKey = workspacePolicyRestoreRequestKey(
        workspaceId,
        w7.actor.id,
        w7.requestId
      );
      const byId = readPolicyRevisionInTx(tx, { kind: 'server' }, narrowing.successorRevisionId);
      if (
        !byId ||
        narrowing.requestKey !== expectedRequestKey ||
        byId.auditEventId !== narrowing.auditEventId ||
        byId.restore?.requestKey !== narrowing.requestKey
      )
        uncertainRestore('publication-policy-successor');
    }
  }
  // A pruned receipt is ordinary only after its required lifetime. Expiry never erases the originals.
  const committed = Date.parse(end.committed_at);
  if (
    receipt
      ? Date.parse(receipt.created_at) !== committed
      : Date.now() < committed + DEFAULT_IDEMPOTENCY_TTL_MS
  )
    uncertainRestore('publication-receipt');
  if (receipt && receipt.input_hash !== w7.inputHash) {
    if (!historicalInventory) uncertainRestore('publication-receipt-input');
    // Both original digests still pin the two sides. They cannot settle the outcome.
    return {
      originalKey,
      w7,
      w1: null,
      w2: null,
      record,
      unconfirmedPreservationDigest: closed.preservationManifestDigest,
    };
  }
  return { originalKey, w7, w1: { originalKey: w1Key, ...closed }, w2: null, record };
}

function projectRestoreStart(
  tx: StorageReadTx,
  workspaceId: string,
  proof: ReturnType<typeof readRestoreProof>
) {
  const { w7 } = proof;
  const latest = tx.get<{ readonly revision: number | null }>(
    `SELECT json_extract(intent_json, '$.toRevision') AS revision
         FROM lifecycle_original_commits
         WHERE object_name = 'Workspace' AND edge_id = 'W7' AND json_extract(intent_json,'$.subjectId') = ?
         ORDER BY revision DESC
         LIMIT 1`,
    workspaceId
  );
  return {
    isLatest: latest?.revision === w7.toRevision,
    w7: {
      originalKey: proof.originalKey,
      fromGeneration: w7.fromGeneration,
      fromRevision: w7.fromRevision,
      toRevision: w7.toRevision,
      requestId: w7.requestId,
      requestedBy: w7.actor.id,
      sourceBackupId: w7.sourceBackupId,
      sourceManifestDigest: w7.sourceManifestDigest,
      preservationBackupId: w7.preservationBackupId,
      serverPolicyHeadRevisionId: isRestoreStartV2(w7) ? w7.serverPolicyHeadRevisionId : null,
      serverPolicyNarrowingDigest: isRestoreStartV2(w7) ? w7.serverPolicyNarrowingDigest : null,
      request: {
        requestId: w7.requestId,
        requestedBy: w7.actor.id,
        inputHash: w7.inputHash,
        sourceManifestDigest: w7.sourceManifestDigest,
        ...(w7.acceptDamagedState ? { acceptDamagedState: w7.acceptDamagedState } : {}),
      },
    },
  };
}

/** The same exact start and ending, before the storage worker exists. Only expose the slot evidence. */
export function readRestoreSlotForBoot(tx: StorageReadTx, workspaceId: string, w7Revision: number) {
  const proof = readRestoreProof(tx, workspaceId, undefined, w7Revision);
  return {
    ...projectRestoreStart(tx, workspaceId, proof),
    record: projectRegistryRow(proof.record),
    w1: proof.w1 && { preservationManifestDigest: proof.w1.preservationManifestDigest },
    w2: proof.w2 && { originalKey: proof.w2.originalKey },
  };
}

const WorkspaceRestoreStartCommitSchema = z.strictObject({
  ...WORKSPACE_RESTORE_COMMAND,
  dataRoot: z.string().min(1).optional(),
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  sourceManifestDigest: SealedBackupDigestSchema,
  preservationBackupId: WorkspaceBackupIdSchema,
  preservationManifestDigest: SealedBackupDigestSchema,
  expectedServerPolicyHeadRevisionId: z.string().min(1),
  serverPolicyNarrowingDigest: SealedBackupDigestSchema,
});

const WorkspaceRestorePlacementProofSchema = z.strictObject({
  w7Revision: z.number().int().positive(),
  sourceManifestDigest: SealedBackupDigestSchema,
  placedInventoryDigest: SealedBackupDigestSchema,
  liveDev: z.string().regex(/^\d+$/),
  liveIno: z.string().regex(/^\d+$/),
  dbDev: z.string().regex(/^\d+$/),
  dbIno: z.string().regex(/^\d+$/),
  dbSize: z.number().int().nonnegative(),
  // A damaged Workspace can have lost its database.
  predecessorDbDev: z.string().regex(/^\d+$/).nullable(),
  predecessorDbIno: z.string().regex(/^\d+$/).nullable(),
});

function restoreServerUsers(tx: StorageReadTx) {
  return tx.all<{ userId: string; status: 'active' | 'disabled' }>(
    'SELECT id AS userId,status FROM users ORDER BY id'
  );
}

const WorkspaceRestoreActivateCommitSchema = z.strictObject({
  ...WORKSPACE_RESTORE_COMMAND,
  authorityDigest: SealedBackupDigestSchema,
  dataRoot: z.string().min(1).optional(),
  sourceManifestDigest: SealedBackupDigestSchema,
  preservationBackupId: WorkspaceBackupIdSchema,
  preservationManifestDigest: SealedBackupDigestSchema,
  restoreOriginalKey: z.string().min(1),
  placedInventoryDigest: SealedBackupDigestSchema,
  placementProof: WorkspaceRestorePlacementProofSchema,
  deadlineMonotonicNs: z.string().regex(/^\d+$/).optional(),
  generation: z.number().int().positive(),
  expectedRegistryRevision: z.number().int().positive(),
  requestId: RequestIdSchema,
  /** The request that finishes a stopped restore, and who had asked for that restore. */
  finish: z.strictObject({ requestId: RequestIdSchema, requestedBy: UserIdSchema }).optional(),
  interruptedTurnIds: z.array(z.string().min(1)).default([]),
  vault: WorkspaceRestoreVaultSchema.optional(),
  knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.optional(),
  expectedServerPolicyHeadRevisionId: z.string().min(1),
  serverPolicyNarrowing: z
    .strictObject({
      expectedHeadRevisionId: z.string().min(1),
      loss: z.strictObject({
        finite: z.array(PolicyOwnerV1Schema),
        writes: z.array(
          z.strictObject({
            workspaceId: WorkspaceIdSchema,
            actionOrigin: z.enum(['connector', 'mcp']).optional(),
            connectionId: z.string().min(1).optional(),
            actionId: z.string().min(1).optional(),
            actionVersion: z.string().min(1).optional(),
          })
        ),
      }),
      plan: z.strictObject({
        removed: z.array(
          z.strictObject({
            id: z.string().min(1),
            digest: z.string().min(1),
          })
        ),
        blocked: z.array(
          z.strictObject({
            id: z.string().min(1),
            digest: z.string().min(1),
          })
        ),
      }),
    })
    .optional(),
});

const WorkspaceRecoveryRequestSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  /** Exact W7 attempt identity bound by this recovery request. */
  restoreOriginalKey: z.string().min(1),
  w7Revision: z.number().int().positive(),
});

const WorkspaceBackupRemovalSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  requestId: RequestIdSchema,
});

const WorkspaceRetirePayloadSchema = z.strictObject({
  request: RetireQuarantinedWorkspaceRequestSchema,
  /** The failed check for which this process holds the Workspace. */
  failedCheck: z.enum(['layout', 'database', 'records', 'recovery']).nullable(),
});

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

const WorkspaceGenerationPrepareReturnedPayloadSchema = z.strictObject({
  dataRoot: z.string().min(1).optional(),
  workspaceId: WorkspaceIdSchema,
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
  /** The request of the person who abandons a stopped restore. Core itself has none. */
  requestId: RequestIdSchema.optional(),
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

/**
 * Examines the database that a restore replaces or puts back. It is readable, or it is proved to be
 * damaged. In that case a person accepted the damage, and a sealed copy keeps what was found.
 */
function examineReplacedDatabase(
  dataRoot: string,
  row: RawWorkspaceRegistryRow,
  databasePath: string,
  preservation: { readonly backupId: string; readonly manifestDigest?: string | undefined }
): {
  readonly kind: 'readable' | 'kept-as-found';
  readonly holdRecordIds: readonly string[];
  readonly unfinishedCount: number;
} {
  const generation = row.active_db_generation!;
  let unfinishedCount = 0;
  const inspection = inspectExistingWorkspaceGeneration(
    databasePath,
    (tx) => {
      if (!tx.get('SELECT 1 FROM control_workspaces WHERE id = ?', row.workspace_id))
        throw new Error('The database holds no record of its Workspace.');
      if (preservation.manifestDigest)
        unfinishedCount = countUnfinishedWorkInTx(tx, row.workspace_id);
    },
    { exclusive: false }
  );
  if (inspection.status === 'verified')
    return {
      kind: 'readable',
      unfinishedCount,
      holdRecordIds: readWorkspaceLegalHoldIdsInGenerationReadOnly(databasePath, row.workspace_id),
    };
  const { manifest } = verifyServerWorkspaceBackupSealSync({
    bundleDir: workspaceBackupDir(dataRoot, row.workspace_id, preservation.backupId),
    expectedWorkspaceId: row.workspace_id,
    expectedBackupId: preservation.backupId,
    expectedDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    expectedPurposes: ['preservation'],
    expectedSourceGeneration: generation,
    expectedManifestDigest: preservation.manifestDigest,
    mayBeAsFound: true,
  });
  if (!manifest.asFound?.failedChecks.includes(DATABASE_CHECK))
    throw new Error('Nothing proves that the replaced database is damaged.');
  return { kind: 'kept-as-found', holdRecordIds: [], unfinishedCount: 0 };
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

type WorkspaceRetireInput = {
  readonly caller: UserStorageCaller;
} & z.output<typeof WorkspaceRetirePayloadSchema>;

function parseRestoreActor(payload: unknown): Actor {
  const parsed = ControlCoreSharingActorSchema.safeParse(
    (payload as { actor?: unknown } | null)?.actor
  );
  if (!parsed.success) throw refusal('deployment_admin_required', 'restore-actor', 'validate');
  return parsed.data as Actor;
}

function authorizeRestore(
  ctx: StorageReadContext,
  { caller, actor }: { readonly caller: UserStorageCaller; readonly actor: Actor }
) {
  const administrator = authorizeAdministrator(ctx, caller);
  if (!administrator.allowed) return administrator;
  return isCurrentWorkspaceRestoreAdministratorInTx(ctx.tx, caller, actor)
    ? administrator
    : { allowed: false as const, refusal: 'deployment_admin_required' as const };
}

function assertAuthorizeRestoreBeforeCommit(
  ctx: StorageReadContext,
  input: { readonly caller: UserStorageCaller; readonly actor: Actor }
): void {
  const decision = authorizeRestore(ctx, input);
  if (!decision.allowed) {
    throw refusal(decision.refusal, 'workspace-restore-before-commit', 'commit');
  }
}

function authorizeRestoreOrCore(
  ctx: StorageReadContext,
  input: { readonly caller: StorageCaller; readonly actor?: Actor | undefined }
) {
  const { caller, actor } = input;
  if (caller.kind === 'core') return { allowed: true as const, grant: { caller } };
  if (!actor) return { allowed: false as const, refusal: 'deployment_admin_required' as const };
  return authorizeRestore(ctx, { caller, actor });
}

function authorizeAdministrator(ctx: StorageReadContext, caller: UserStorageCaller) {
  if (!caller.isDeploymentAdministrator)
    return { allowed: false as const, refusal: 'deployment_admin_required' as const };
  return isCanonicalUserActiveInTx(ctx.tx, caller.userId)
    ? { allowed: true as const, grant: { caller } }
    : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
}

/**
 * Binds the request that finishes or abandons a restore to that one restore, before a file moves. A
 * selection can mean a later restore of the same backup when the request is sent again.
 */
function createRecoveryRequestSpec<TOp extends string>(
  op: TOp,
  commandName: 'workspace.recovery-finish' | 'workspace.recovery-abandon'
) {
  type Input = z.infer<typeof WorkspaceRecoveryRequestSchema> & {
    readonly caller: UserStorageCaller;
    readonly actor: Actor;
  };
  return {
    kind: 'write' as const,
    op,
    families: ['core'] as const,
    validateInput: (payload: unknown): Input => {
      const {
        caller: raw,
        actor,
        ...request
      } = (payload ?? {}) as { caller?: unknown; actor?: unknown };
      const caller = requireUserCaller(parseStorageCaller(raw), 'workspace-recovery-caller');
      const parsed = WorkspaceRecoveryRequestSchema.safeParse(request);
      if (!parsed.success) throw refusal('invalid_request', 'workspace-recovery', 'validate');
      return { caller, actor: parseRestoreActor({ actor }), ...parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx: StorageReadContext, input: Input) => authorizeRestore(ctx, input),
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          restoreOriginalKey: z.string().min(1),
          w7Revision: z.number().int().positive(),
        })
        .parse(value),
    answer: {
      requested: (_ctx: StorageReadContext, input: Input) => input.restoreOriginalKey,
      key: (result: { readonly restoreOriginalKey: string }) => result.restoreOriginalKey,
      project: (
        tx: StorageReadTx,
        { workspaceId, restoreOriginalKey, w7Revision }: Input,
        context?: { readonly receipt?: StoredIdempotencyReceipt | null | undefined }
      ) => {
        const boundKey = context?.receipt?.responseId ?? restoreOriginalKey;
        const { w7: restore } = readRestoreProof(tx, workspaceId, boundKey, w7Revision);
        return { restoreOriginalKey: boundKey, w7Revision: restore.toRevision };
      },
    },
    receipt: {
      mode: 'required' as const,
      commandName,
      keyFromInput: ({
        caller,
        workspaceId,
        requestId,
        restoreOriginalKey,
        w7Revision,
      }: Input) => ({
        requestId,
        scope: { workspaceId, actorId: caller.userId },
        semanticInput: { workspaceId, restoreOriginalKey, w7Revision },
        responseKind: 'workspace_restore',
        responseId: restoreOriginalKey,
      }),
      allocatedIdField: 'restoreOriginalKey' as const,
      authorizeReplay: (ctx: StorageReadContext, input: Input) => authorizeRestore(ctx, input),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        { caller, workspaceId, requestId }: Input,
        expired: StoredIdempotencyReceipt | null
      ) => {
        // The record of the finish (W1) or of the abandon (W2) names its request, and request
        // binding records a durable `*.request` Audit event (`outcome: 'unknown'`) before any
        // refusal or lifecycle commit. Neither record states whether the caller selected the
        // restore by admission or by capture, so once verified the key is spent (`key-used`).
        // Incomplete or contradictory proof refuses with `recovery_required`, and an expired
        // receipt alone proves no outcome (`unknown`).
        const finish = commandName === 'workspace.recovery-finish';
        const requestAuditAction = `${commandName}.request`;
        const done = tx.all<{ original_key: string; restoreKey: string | null }>(
          `SELECT original_key, json_extract(intent_json, '$.restoreOriginalKey') AS restoreKey FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = ? AND json_extract(intent_json, '$.subjectId') = ?
             AND json_extract(intent_json, ?) = ? AND json_extract(intent_json, ?) = ?
           LIMIT 2`,
          finish ? 'W1' : 'W2',
          workspaceId,
          finish ? '$.finishedBy.requestId' : '$.requestId',
          requestId,
          finish ? '$.finishedBy.id' : '$.actor.id',
          caller.userId
        );
        if (!done.length) {
          const priorAudits = tx.all<{ readonly resource: string | null }>(
            `SELECT DISTINCT resource FROM audit_events
             WHERE workspace_id = ?
               AND action IN (?, ?)
               AND request_id = ?
               AND json_extract(actor_json, '$.kind') = 'user'
               AND json_extract(actor_json, '$.id') = ?
             LIMIT 2`,
            workspaceId,
            requestAuditAction,
            commandName,
            requestId,
            caller.userId
          );
          if (priorAudits.length > 0) {
            const resource = priorAudits[0]?.resource;
            if (
              priorAudits.length !== 1 ||
              typeof resource !== 'string' ||
              !resource.startsWith('workspace_restore:') ||
              resource.length <= 'workspace_restore:'.length
            ) {
              uncertainRestore('recovery-request-evidence');
            }
            readRestoreProof(
              tx,
              workspaceId,
              resource.slice('workspace_restore:'.length),
              undefined
            );
            return 'key-used' as const;
          }
          return expired ? ('unknown' as const) : ('never-happened' as const);
        }
        const result = done[0];
        if (done.length !== 1 || !result?.restoreKey) uncertainRestore('recovery-outcome');
        const proof = readRestoreProof(tx, workspaceId, result.restoreKey, undefined);
        if ((finish ? proof.w1 : proof.w2)?.originalKey !== result.original_key)
          uncertainRestore('recovery-ending');
        return 'key-used' as const;
      },
    },
    handler: (
      ctx: StorageWriteContext,
      { caller, workspaceId, requestId, restoreOriginalKey }: Input
    ): void => {
      // Record durable proof that this request ID was bound to this restore without fabricating
      // a premature `succeeded` completion event before refusal checks or W1/W2 commit.
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId,
          action: `${commandName}.request`,
          category: 'command',
          actor: { kind: 'user', id: caller.userId },
          requestId,
          outcome: 'unknown',
          resource: `workspace_restore:${restoreOriginalKey}`,
          severity: 'info',
          summary:
            commandName === 'workspace.recovery-finish'
              ? 'Workspace recovery finish requested. A later record tells its result.'
              : 'Workspace recovery abandon requested. A later record tells its result.',
        })
      );
    },
  };
}

type WorkspaceBackupRemovalInput = z.infer<typeof WorkspaceBackupRemovalSchema> & {
  readonly caller: UserStorageCaller;
};

const parseBackupRemoval = (payload: unknown): WorkspaceBackupRemovalInput => {
  const { caller: raw, ...request } = (payload ?? {}) as { caller?: unknown };
  const caller = requireUserCaller(parseStorageCaller(raw), 'workspace-backup-removal-caller');
  const parsed = WorkspaceBackupRemovalSchema.safeParse(request);
  if (!parsed.success) throw refusal('invalid_request', 'workspace-backup-removal', 'validate');
  return { caller, ...parsed.data };
};

/** What the audit tells about the removals that one person asked for with one request, in order. */
const readBackupRemovalsOfRequest = (
  tx: StorageReadTx,
  { caller, workspaceId, requestId }: WorkspaceBackupRemovalInput
) =>
  tx.all<{ readonly resource: string | null; readonly outcome: string }>(
    `SELECT resource, outcome FROM audit_events
     WHERE workspace_id = ? AND action = 'workspace.backup-remove' AND request_id = ?
       AND json_extract(actor_json, '$.kind') = 'user' AND json_extract(actor_json, '$.id') = ?
     ORDER BY rowid`,
    workspaceId,
    requestId,
    caller.userId
  );

const WorkspaceBackupRemovalStateSchema = z.strictObject({
  /** Whether this request started, and whether the backup that it meant is proved gone since then. */
  ofRequest: z.enum(['started', 'removed']).nullable(),
  /** The outcome of the last removal of a backup with this ID, by anybody. */
  latest: z.enum(['succeeded', 'failed', 'unknown']).nullable(),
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
    readsOwnerOf: (input: {
      readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
    }) => ({
      scope: 'workspace' as const,
      workspaceId: input.transfer.workspaceId,
    }),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transfer: z.infer<typeof WorkspaceOwnershipTransferPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) => {
        const auditAction =
          commandName === 'workspace.access.recover'
            ? 'workspace.access.recover.transfer-ownership-to-self'
            : commandName;
        const originalCommit = tx.get(
          `SELECT 1 FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND original_key = ? LIMIT 1`,
          `${commandName}:${input.transfer.workspaceId}:${input.transfer.requestId}`
        );
        if (
          originalCommit ||
          hasPriorUserCommandAuditInTx(
            tx,
            input.transfer.workspaceId,
            [auditAction],
            input.transfer.requestId,
            input.caller.userId,
            `workspace:${input.transfer.workspaceId}`
          )
        ) {
          return 'key-used' as const;
        }
        return expired ? ('unknown' as const) : ('never-happened' as const);
      },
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
      // A-IDN-22 / Consensus Point 6: verify active membership through the Storage Worker's single live connection.
      if (!ctx.ownerTx) {
        throw refusal('recovery_required', `${op}-target-member-unreadable`, 'execute');
      }
      const targetMember = readWorkspaceMemberStatusInTx(
        ctx.ownerTx,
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
      } else {
        // S3 §4.5: even a no-op transfer records permanent command Audit so receipt pruning cannot
        // allow a stale replay to undo a later ownership change.
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            workspaceId: transfer.workspaceId,
            action:
              commandName === 'workspace.access.recover'
                ? 'workspace.access.recover.transfer-ownership-to-self'
                : commandName,
            category: 'command',
            actor: { kind: 'user', id: actorUserId },
            requestId: transfer.requestId,
            outcome: 'succeeded',
            resource: `workspace:${transfer.workspaceId}`,
            resourceRevision: row.revision,
            severity: 'info',
            summary:
              commandName === 'workspace.access.recover'
                ? 'Workspace access already held by target owner.'
                : 'Workspace ownership already held by target owner.',
          })
        );
      }
    },
  };
}

/** Workspace-owned off-Main storage operations registered in the shared storage worker. */
type ArchiveCommand = 'workspace.archive' | 'workspace.unarchive';
type ArchiveCommit = z.output<typeof WorkspaceLifecycleArchiveCommitSchema>;
const ArchiveModelRoleSchema = z.enum(['coordinator', 'worker', 'other']).nullable();
const ArchiveCascadeDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ArchiveConnectedChannelsSchema = z.array(z.string().min(1)).nullable();
type ArchiveInput = {
  caller: StorageCaller;
  commit: ArchiveCommit;
  modelRole?: 'coordinator' | 'worker' | 'other' | null | undefined;
  confirmCascadeDigest?: string | undefined;
  connectedChannelIds?: readonly string[] | null | undefined;
};
type ArchiveRecordResult = CoreWorkspaceRegistryRecord & {
  readonly affected?: CascadeAffectedSummary | undefined;
};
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
  workspaceId: string,
  options?: { readonly skipWorkspaceMemberCheck?: boolean | undefined }
) {
  if (!isCanonicalUserActiveInTx(ctx.tx, caller.userId)) {
    return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  const row = readRegistryRow(ctx.tx, workspaceId);
  if (!row) {
    return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
  }
  if (!caller.isDeploymentAdministrator) {
    if (row.owner_user_id !== caller.userId) {
      return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
    }
    if (row.lifecycle_state !== 'deleted' && !options?.skipWorkspaceMemberCheck) {
      if (row.active_db_generation === null) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      if (!ctx.ownerTx) {
        throw refusal('recovery_required', 'archive-owner-unreadable', 'authorize');
      }
      if (
        readWorkspaceMemberStatusInTx(ctx.ownerTx, row.workspace_id, caller.userId)?.status !==
        'active'
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
    }
  }
  return { allowed: true as const, grant: { caller } };
}

function archiveStep<const Op extends string>(
  op: Op,
  stage: 'begin' | 'finish' | 'chain' | 'reopen'
) {
  const outputSchema =
    stage === 'begin'
      ? CoreWorkspaceRegistryRecordSchema.extend({
          affected: LocalCascadeAffectedSummarySchema.optional(),
        })
      : CoreWorkspaceRegistryRecordSchema;
  return {
    kind: 'write',
    op,
    whileFrozen: (input: { commit: { workspaceId: string } }) => input.commit.workspaceId,
    ...(stage === 'finish' || stage === 'chain' || stage === 'reopen'
      ? { readsNanoHost: 'optional' as const }
      : {}),
    readsOwnerOf: (input: ArchiveInput) => ({
      scope: 'workspace' as const,
      workspaceId: input.commit.workspaceId,
    }),
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown): ArchiveInput => {
      const obj = payload as {
        caller?: unknown;
        commit?: unknown;
        modelRole?: unknown;
        confirmCascadeDigest?: unknown;
        connectedChannelIds?: unknown;
      } | null;
      const caller = parseStorageCaller(obj?.caller);
      const parsed = WorkspaceLifecycleArchiveCommitSchema.safeParse(obj?.commit);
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
      if (stage !== 'begin') {
        return { caller, commit: parsed.data };
      }
      const parsedRole = ArchiveModelRoleSchema.safeParse(obj?.modelRole);
      if (!parsedRole.success) {
        throw refusal('invalid_request', 'workspace-archive-model-role', 'validate');
      }
      const modelRole = parsedRole.data;
      let confirmCascadeDigest: string | undefined;
      if (obj?.confirmCascadeDigest !== undefined) {
        const parsedDigest = ArchiveCascadeDigestSchema.safeParse(obj.confirmCascadeDigest);
        if (!parsedDigest.success) {
          throw refusal('invalid_request', 'workspace-archive-digest', 'validate');
        }
        confirmCascadeDigest = parsedDigest.data;
      }
      let connectedChannelIds: readonly string[] | null | undefined;
      if (obj?.connectedChannelIds !== undefined) {
        const parsedChannels = ArchiveConnectedChannelsSchema.safeParse(obj.connectedChannelIds);
        if (!parsedChannels.success) {
          throw refusal('invalid_request', 'workspace-archive-channels', 'validate');
        }
        connectedChannelIds = parsedChannels.data;
      }
      return {
        caller,
        commit: parsed.data,
        modelRole,
        ...(confirmCascadeDigest !== undefined ? { confirmCascadeDigest } : {}),
        ...(connectedChannelIds !== undefined ? { connectedChannelIds } : {}),
      };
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
    validateOutput: (value: unknown): ArchiveRecordResult => outputSchema.parse(value),
    answer: {
      requested: (_ctx, input: ArchiveInput) => input.commit.workspaceId,
      key: (result: ArchiveRecordResult) => result.workspaceId,
      project: (
        tx,
        input: ArchiveInput,
        source: { readonly written: CascadeAffectedSummary | undefined }
      ): ArchiveRecordResult => {
        const row = readRegistryRow(tx, input.commit.workspaceId);
        if (!row) {
          throw refusal('recovery_required', 'workspace-archive-project', 'project');
        }
        if (stage === 'finish' || stage === 'reopen')
          verifyArchiveOriginal(tx, archiveAttempt(input));
        const record = projectRegistryRow(row);
        return stage === 'begin' && source.written
          ? { ...record, affected: source.written }
          : record;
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
    handler: (ctx, input: ArchiveInput): CascadeAffectedSummary | undefined => {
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
      let archiveAffected: CascadeAffectedSummary | undefined;
      if (commit.edgeId === 'W4') {
        if (input.modelRole === undefined) {
          throw refusal('invalid_request', 'workspace-archive-model-role', 'execute');
        }
        if (input.modelRole !== null) {
          throw refusal('forbidden', 'workspace-archive-model', 'execute');
        }
        // Condition 3 (A4): missing ownerTx must explicitly refuse; never treat an unread DB as idle.
        if (!ctx.ownerTx) {
          throw refusal('recovery_required', 'workspace-archive-owner-tx-missing', 'execute');
        }
        const planned = planAndProjectCascadeInTx(
          ctx.ownerTx,
          { workspaceId: commit.workspaceId, action: 'workspace.archive' },
          caller,
          { connectedChannelIds: input.connectedChannelIds ?? null }
        );
        if (planned.confirmationRequired || input.confirmCascadeDigest !== undefined) {
          if (input.confirmCascadeDigest !== planned.confirmationDigest) {
            throw new StorageOperationRefusalError('cascade_confirmation_required', {
              owner: 'Workspace',
              check: 'workspace-archive-cascade',
              stage: 'execute',
            });
          }
        }
        archiveAffected = planned.affected;
      }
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
        // Verify live drain facts directly through the held Workspace read view and NanoHost DB so
        // forged caller counts cannot commit W5 while work or Sandboxes remain unfinished.
        const dataRoot = requireWorkerDataRoot(
          ctx.dataRoot ?? commit.dataRoot,
          'workspace-archive-w5-root'
        );
        if (!ctx.ownerTx) {
          throw refusal('recovery_required', 'workspace-archive-w5-work-read', 'execute');
        }
        let liveWork: number;
        try {
          if (
            hasBlockingWorkerEndInTx(
              ctx.ownerTx,
              ctx.tx,
              ctx.nanohostTx,
              row.workspace_id,
              row.active_db_generation
            )
          )
            throw refusal('recovery_required', 'workspace-archive-worker-end', 'execute');
          liveWork = countUnfinishedWorkInTx(ctx.ownerTx, commit.workspaceId);
        } catch (error) {
          if (error instanceof StorageOperationRefusalError) throw error;
          logRedactedErrorCause('workspace-archive-w5-work-read', error);
          throw new StorageOperationRefusalError(
            'recovery_required',
            { owner: 'Workspace', check: 'workspace-archive-w5-work-read', stage: 'execute' },
            { cause: error }
          );
        }
        const liveAttempts = countUnclosedWorkspaceAttemptsInTx(ctx.tx, commit.workspaceId);
        const liveHosting = liveHostingCount(
          ctx,
          dataRoot,
          commit.workspaceId,
          row.active_db_generation
        );
        evidence = {
          ...commit.evidence,
          unfinishedWork: Math.max(commit.evidence.unfinishedWork, liveWork + liveAttempts),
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
          const wsRow = ctx.ownerTx?.get<{ readonly id: string }>(
            'SELECT id FROM control_workspaces WHERE id = ?',
            commit.workspaceId
          );
          if (!wsRow) {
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
                    ctx,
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
      return archiveAffected;
    },
  } as const satisfies StorageWriteSpec<
    Op,
    'core',
    ArchiveInput,
    ArchiveRecordResult,
    unknown,
    unknown,
    CascadeAffectedSummary | undefined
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

/** One deletion of a Workspace that a person asked for and that is not finished. */
export interface UnfinishedDeletion {
  readonly workspaceId: string;
  readonly phase: 'requested' | 'deleting';
  readonly updatedAt: string;
  /** Null when the record of the request is missing or damaged. */
  readonly requestId: string | null;
}

/** Lists the deletions that people asked for and that are not finished, oldest first. */
export function listUnfinishedDeletions(tx: StorageReadTx, limit: number): UnfinishedDeletion[] {
  const requestOf = (row: RawWorkspaceRegistryRow): string | null => {
    const { workspace_id, revision, active_db_generation, lifecycle_state } = row;
    try {
      return lifecycle_state === 'archiving'
        ? archiveStart(tx, row).requestId
        : archivedDeleteIntent(tx, workspace_id, revision, active_db_generation).requestId;
    } catch (error) {
      if (error instanceof StorageOperationRefusalError) return null;
      throw error;
    }
  };
  return tx
    .all<RawWorkspaceRegistryRow & { readonly updated_at: string }>(
      `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
              delete_after, revision, updated_at
       FROM workspace_registry
       WHERE delete_after = 1 AND lifecycle_state IN ('archiving', 'archived')
       ORDER BY updated_at, workspace_id
       LIMIT ?`,
      limit
    )
    .map((row) => ({
      workspaceId: row.workspace_id,
      phase: row.lifecycle_state === 'archiving' ? 'requested' : 'deleting',
      updatedAt: row.updated_at,
      requestId: requestOf(row),
    }));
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
    readsNanoHost: 'optional' as const,
    readsOwnerOf: (input: DeleteInput) => ({
      scope: 'workspace' as const,
      workspaceId: input.del.workspaceId,
    }),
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
          return expired ? ('unknown' as const) : ('never-happened' as const);
        }
        const priorW8 = tx.get<{ readonly ok: number }>(
          `SELECT 1 AS ok
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace'
             AND edge_id = 'W8'
             AND original_key = ?
           LIMIT 1`,
          workspaceDeleteW8OriginalKey(
            input.del.workspaceId,
            input.caller.userId,
            input.del.requestId
          )
        );
        if (priorW8) {
          throw refusal('recovery_required', 'workspace-delete-prior', 'receipt');
        }
        return expired ? ('unknown' as const) : ('never-happened' as const);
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
      if (!ctx.ownerTx) {
        throw refusal('recovery_required', 'workspace-delete-hold-read', 'execute');
      }
      let holdIds: readonly string[];
      try {
        if (
          hasBlockingWorkerEndInTx(
            ctx.ownerTx,
            ctx.tx,
            ctx.nanohostTx,
            row.workspace_id,
            row.active_db_generation
          )
        )
          throw refusal('recovery_required', 'workspace-delete-worker-end', 'execute');
        holdIds = readWorkspaceLegalHoldIdsInTx(ctx.ownerTx, del.workspaceId);
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        logRedactedErrorCause('workspace-delete-hold-read', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-delete-hold-read', stage: 'execute' },
          { cause: error }
        );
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
          expectedManifestDigest: del.recoveryBackupManifestDigest,
        });
      } catch (error) {
        logRedactedErrorCause('workspace-delete-backup-unverified', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-delete-backup-unverified', stage: 'execute' },
          { cause: error }
        );
      }
      if (verifiedBackup.manifest.capturedRevision !== row.revision) {
        throw refusal('recovery_required', 'workspace-delete-backup-revision', 'execute');
      }
      // The file worker read both bundles while the Workspace is frozen. Here only their seals count.
      let verifiedClosure: { readonly manifestDigest: string };
      try {
        verifiedClosure = readWorkspaceDeletionClosure(
          workspaceDeletionClosureRoot(dataRoot, del.workspaceId, del.closureId),
          {
            sourceDeploymentId: expectedDeploymentId,
            sourceWorkspaceId: del.workspaceId,
            deletionRequestId: del.requestId,
            originalOwnerUserId: row.owner_user_id,
            sourceRegistryRevision: row.revision,
            closureId: del.closureId,
            recoveryBackupId: del.recoveryBackupId,
            recoveryBackupManifestDigest: verifiedBackup.manifestDigest,
            manifestDigest: del.closureDigest,
          }
        );
      } catch (error) {
        logRedactedErrorCause('workspace-delete-closure-unverified', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-delete-closure-unverified', stage: 'execute' },
          { cause: error }
        );
      }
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

  openChannelRefusal: {
    kind: 'read',
    op: 'workspace.open-channel-refusal',
    families: ['workspace'],
    validateInput: (payload: unknown) =>
      z.strictObject({ workspaceId: WorkspaceIdSchema }).parse(payload),
    bindSubject: ({ workspaceId }: { readonly workspaceId: string }) => `workspace:${workspaceId}`,
    authorize: () => ({ allowed: true as const, grant: null }),
    validateOutput: (value: unknown) => z.boolean().parse(value),
    handler: (ctx, { workspaceId }: { readonly workspaceId: string }): boolean =>
      hasOpenChannelRefusal(ctx.tx, workspaceId),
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
        case 'kept-list': {
          const rows = ctx.tx.all<RawWorkspaceRegistryRow>(
            `SELECT workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision
             FROM workspace_registry
             WHERE lifecycle_state <> 'deleted'
               AND active_db_generation IS NOT NULL
             ORDER BY workspace_id`
          );
          return { kind: 'kept-list', records: rows.map(projectRegistryRow) };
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly redeem: z.infer<typeof InvitationRedeemPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.redeem.workspaceId,
          ['workspace.invitation.redeem'],
          input.redeem.requestId,
          input.caller.userId,
          `workspace_invitation:${input.redeem.invitationId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.transition.workspaceId,
          ['workspace.invitation.accept'],
          input.transition.requestId,
          input.caller.userId,
          `workspace_invitation:${input.transition.invitationId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.transition.workspaceId,
          ['workspace.invitation.decline'],
          input.transition.requestId,
          input.caller.userId,
          `workspace_invitation:${input.transition.invitationId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly transition: z.infer<typeof InvitationTransitionPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.transition.workspaceId,
          ['workspace.invitation.revoke'],
          input.transition.requestId,
          input.caller.userId,
          `workspace_invitation:${input.transition.invitationId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly remove: z.infer<typeof MemberRemovePayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.remove.workspaceId,
          [input.remove.mode === 'leave' ? 'workspace.leave' : 'workspace.member.remove'],
          input.remove.requestId,
          input.caller.userId,
          `workspace_member:${input.remove.memberUserId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
        tx: StorageReadTx,
        input: {
          readonly caller: UserStorageCaller;
          readonly admit: z.infer<typeof MemberAdmitRecoveryPayloadSchema>;
        },
        expired: StoredIdempotencyReceipt | null
      ) =>
        hasPriorUserCommandAuditInTx(
          tx,
          input.admit.workspaceId,
          ['workspace.access.recover'],
          input.admit.requestId,
          input.caller.userId,
          `workspace_member:${input.caller.userId}`
        )
          ? ('key-used' as const)
          : expired
            ? ('unknown' as const)
            : ('never-happened' as const),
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
    readsCore: true,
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
        readonly settingsRevision?:
          | {
              readonly revisionId: string;
              readonly documentDigest: string;
              readonly document: WorkspaceSettingsConfigV2;
            }
          | null
          | undefined;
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
        const dataRoot = input.update.dataRoot;
        const authority = dataRoot ? classifyDataRootConfigAuthority(dataRoot) : 's2-sqlite';
        if (authority !== 's2-sqlite') {
          throw refusal(
            'unconverted_root_requires_stopped_conversion',
            'workspace-record-update-earlier-release',
            'project'
          );
        }
        const identity = readWorkspaceIdentityInTx(tx, row.id);
        const settingsRevision = identity?.settingsHead ?? null;
        return {
          workspaceId: row.id,
          revision: row.revision,
          updatedAt:
            typeof parsed.updatedAt === 'string' ? parsed.updatedAt : input.update.updatedAt,
          configSyncCompleted,
          baseConfigDigest: null,
          settingsRevision,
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
          ...(input.update.channels !== undefined ? { channels: input.update.channels } : {}),
          ...(input.update.expectedReadSet
            ? { expectedReadSet: input.update.expectedReadSet }
            : {}),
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
            return expired ? 'unknown' : 'never-happened';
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
      const dataRoot = ctx.dataRoot ?? input.update.dataRoot;
      const rootAuthority = dataRoot ? classifyDataRootConfigAuthority(dataRoot) : 's2-sqlite';
      if (rootAuthority !== 's2-sqlite') {
        throw refusal(
          'unconverted_root_requires_stopped_conversion',
          'workspace-update-earlier-release',
          'execute'
        );
      }

      const workspaceRoot = dataRoot
        ? resolveDataRootPath(dataRoot, 'workspaces', input.update.workspaceId)
        : undefined;
      const identity = readWorkspaceIdentityInTx(ctx.tx, input.update.workspaceId, {
        ...(dataRoot ? { dataRoot, workspaceRoot } : {}),
      });
      if (!identity || !identity.settingsHead) {
        throw refusal('recovery_required', 'workspace-update-s2-identity', 'execute');
      }
      const trimmedName = input.update.name !== undefined ? input.update.name.trim() : undefined;
      if (input.update.name !== undefined && !trimmedName) {
        throw refusal('invalid_request', 'workspace-name-empty', 'execute');
      }
      const {
        status: _droppedStatus,
        nameConfigProjection: _droppedNameProjection,
        ...rest
      } = retained;
      const next = writeRetainedV1({
        ...rest,
        name: trimmedName ?? identity.name,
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
      const channelsDecisionId =
        input.update.channels !== undefined ? allocateEntityId('pd') : null;
      const updateAudit = prepareAuditEvent({
        workspaceId: input.update.workspaceId,
        action: 'workspace.update',
        category: 'command',
        actor: { kind: 'user', id: input.caller.userId },
        requestId: input.update.requestId,
        outcome: 'succeeded',
        resource: `workspace:${input.update.workspaceId}`,
        resourceRevision: row.revision + 1,
        severity: 'info',
        ...(channelsDecisionId ? { permissionDecisionId: channelsDecisionId } : {}),
        summary: input.update.channels
          ? channelsRequested(input.update.channels)
          : 'Workspace metadata updated.',
      });
      if (input.update.channels !== undefined && channelsDecisionId !== null) {
        const { channels: _prevChannels, ...baseSettings } = identity.settingsHead.document;
        const nextSettingsDoc: WorkspaceSettingsConfigV2 = WorkspaceSettingsConfigV2Schema.parse({
          ...baseSettings,
          ...(input.update.channels === 'off' ? { channels: 'off' } : {}),
        });
        const settingsKey = {
          scopeKind: 'workspace' as const,
          ownerId: input.update.workspaceId,
          kind: 'workspace.settings' as const,
          instanceId: 'default',
        };
        const wsSql = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            ctx.tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            ctx.tx.all<T>(sql, ...params),
          run: (sql: string, ...params: unknown[]) => ({
            changes: ctx.tx.run(sql, ...params).changes,
          }),
        };
        const policySnapshotId =
          readPolicyHeadIdInTx(ctx.tx, {
            kind: 'workspace',
            workspaceId: input.update.workspaceId,
          }) ?? 'initial';
        const targetGeneration = readTrustedGenerationDigestInTx(
          ctx,
          'workspace',
          input.update.workspaceId
        );
        const reviewed = currentConfigReadSet(
          wsSql,
          ctx.coreTx,
          settingsKey,
          identity.settingsHead,
          targetGeneration
        );
        const expectedReadSet =
          input.update.channels === 'off' ? reviewed : input.update.expectedReadSet!;
        publishConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
          key: settingsKey,
          expectedReadSet,
          resolvedDependencies: reviewed.dependencies,
          document: nextSettingsDoc,
          proposer: { kind: 'user', id: input.caller.userId },
          reason: channelsRequested(input.update.channels),
          recordDecision: () => {
            appendAuditEvent(ctx.tx, updateAudit);
            recordProductPermissionDecisionInTx(ctx.tx, {
              ownerScope: 'workspace',
              workspaceId: input.update.workspaceId,
              decision: {
                decisionId: channelsDecisionId,
                action: 'workspace.configure',
                result: 'allow',
                reasonCode: 'granted',
                policyEngineVersion: 'nanocore-policy:v1',
                policySnapshotId,
                subjectSummary: { principal: { kind: 'human', id: input.caller.userId } },
                resourceSummary: {
                  kind: 'config',
                  scope: 'workspace',
                  workspaceId: input.update.workspaceId,
                  configKind: 'workspace.settings',
                },
                contextSummary: {
                  operation: 'workspace.update',
                  requestId: input.update.requestId,
                  channels: input.update.channels,
                },
                enforcementPoint: 'workspace.update@decide',
                auditEventId: updateAudit.id,
                now: input.update.updatedAt,
              },
            });
            return { decisionId: channelsDecisionId, auditEventId: updateAudit.id };
          },
          publishedAt: input.update.updatedAt,
          targetGeneration,
          requestKey: `workspace.update:${input.update.workspaceId}:${input.update.requestId}`,
          inputHash: sha256CanonicalJson({
            workspaceId: input.update.workspaceId,
            channels: input.update.channels,
            expectedReadSet,
          }),
        });
      } else {
        appendAuditEvent(ctx.tx, updateAudit);
      }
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
          summary: input.update.channels
            ? channelsSettled(input.update.channels)
            : 'Workspace update completed.',
        })
      );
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
          summary: input.confirm.channels
            ? channelsSettled(input.confirm.channels)
            : 'Workspace settings synchronized.',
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
          // Its kind was proved when it was bound. Whether its files are whole is decided when they are used,
          // so a damaged one keeps neither Core nor its person from the other Workspaces.
          if (bound) return;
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
          const inspectedPersonal = inspectExistingWorkspaceGeneration(
            activeGenPath,
            (wsReadTx) => {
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
            },
            { exclusive: false }
          );
          if (inspectedPersonal.status === 'unverifiable') {
            throw refusal('recovery_required', 'personal-workspace-unverifiable', 'execute');
          }
          if (inspectedPersonal.status !== 'verified' || activeKind !== 'personal') {
            throw refusal('conflict', 'personal-workspace-kind-mismatch', 'execute');
          }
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
        readonly outcome?: 'verified' | 'staged' | 'incomplete' | 'unverifiable' | undefined;
        readonly reused?: boolean | undefined;
        readonly reasonCategory?: 'unreadable' | 'unsupported' | undefined;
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
    ): {
      readonly workspaceId: string;
      readonly verified: boolean;
      readonly outcome?: 'verified' | 'staged' | 'incomplete' | 'unverifiable' | undefined;
      readonly reused?: boolean | undefined;
      readonly reasonCategory?: 'unreadable' | 'unsupported' | undefined;
      readonly workspaceKind?: z.infer<typeof WorkspaceKindSchema> | undefined;
      readonly name?: string | undefined;
    } => {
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
      const rootAuthority = classifyDataRootConfigAuthority(dataRoot);
      if (rootAuthority !== 's2-sqlite') {
        throw refusal(
          'unconverted_root_requires_stopped_conversion',
          'workspace-stage-earlier-release',
          'execute'
        );
      }
      const targetPath = workspaceGenerationPath(
        workspaceRoot,
        stage.workspaceId,
        stage.generation
      );

      const verifySeededRows = (
        wsReadTx: StorageReadTx,
        context?: WorkspaceGenerationVerifyContext
      ): {
        readonly kind: z.infer<typeof WorkspaceKindSchema>;
        readonly name: string | undefined;
      } => {
        if (!context?.prePolicyLedger) {
          readActiveCompiledPolicyInTx(wsReadTx, {
            kind: 'workspace',
            workspaceId: stage.workspaceId,
          });
        }
        const wsRow = wsReadTx.get<{
          readonly schemaVersion: unknown;
          readonly record_json: string;
        }>(
          'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
          stage.workspaceId
        );
        if (!wsRow) {
          throw new IncompleteWorkspaceGenerationError(
            'Staged Workspace generation is missing control_workspaces row.'
          );
        }
        if (
          typeof wsRow.schemaVersion === 'number' &&
          Number.isInteger(wsRow.schemaVersion) &&
          wsRow.schemaVersion > RETAINED_FORMAT_VERSION
        ) {
          throw new BootConfigError(
            'migration_unsupported_workspace',
            'Staged Workspace record uses a newer schemaVersion.'
          );
        }
        let decodedJson: unknown;
        try {
          decodedJson = JSON.parse(wsRow.record_json);
        } catch (error) {
          throw new IncompleteWorkspaceGenerationError(
            'Staged Workspace control_workspaces record_json is invalid JSON.',
            { cause: error }
          );
        }
        const parsedWsResult = readRetainedV1(wsRow, () =>
          StoredWorkspaceV1Schema.safeParse(decodedJson)
        );
        if (!parsedWsResult.success || parsedWsResult.data.id !== stage.workspaceId) {
          throw new IncompleteWorkspaceGenerationError(
            'Staged Workspace control_workspaces record failed v1 validation.'
          );
        }
        if ((parsedWsResult.data.kind === 'personal') !== reservedPersonal) {
          throw new IncompleteWorkspaceGenerationError(
            'Staged Workspace control_workspaces kind disagrees with reservation.'
          );
        }
        const memberRow = wsReadTx.get<{ readonly status: string }>(
          'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
          stage.workspaceId,
          stage.ownerUserId
        );
        if (memberRow?.status !== 'active') {
          throw new IncompleteWorkspaceGenerationError(
            'Staged Workspace generation is missing active owner membership.'
          );
        }
        if (!context?.prePolicyLedger) {
          let identity: ReturnType<typeof readWorkspaceIdentityInTx>;
          try {
            identity = readWorkspaceIdentityInTx(wsReadTx, stage.workspaceId);
          } catch (error) {
            throw new IncompleteWorkspaceGenerationError(
              'Staged S2 Workspace generation is missing authoritative SQLite identity or settings.',
              { cause: error }
            );
          }
          if (!identity) {
            throw new IncompleteWorkspaceGenerationError(
              'Staged S2 Workspace generation is missing control_workspaces identity.'
            );
          }
          return { kind: parsedWsResult.data.kind, name: identity.name };
        }
        return { kind: parsedWsResult.data.kind, name: parsedWsResult.data.name };
      };

      const recordUnverifiable = (
        dbInspection: ReturnType<typeof inspectExistingWorkspaceGeneration>
      ) => {
        const reasonCategory: 'unreadable' | 'unsupported' =
          dbInspection.status === 'unverifiable' && dbInspection.reasonCategory === 'unsupported'
            ? 'unsupported'
            : 'unreadable';
        if (dbInspection.status === 'unverifiable') {
          logRedactedErrorCause(
            'workspace-unpublished-candidate-unverifiable',
            dbInspection.cause,
            {
              workspaceId: stage.workspaceId,
              part: 'database',
              reasonCategory: dbInspection.reasonCategory,
            }
          );
        }
        return {
          workspaceId: stage.workspaceId,
          verified: false,
          outcome: 'unverifiable' as const,
          reasonCategory,
        };
      };

      if (stage.verifyOnly) {
        let discovered:
          | {
              readonly kind: z.infer<typeof WorkspaceKindSchema>;
              readonly name: string | undefined;
            }
          | undefined;
        const dbInspection = inspectExistingWorkspaceGeneration(targetPath, (wsReadTx, context) => {
          discovered = verifySeededRows(wsReadTx, context);
        });
        if (dbInspection.status === 'unverifiable') {
          return recordUnverifiable(dbInspection);
        }
        // review2-n1-3b9ed6e8e A2: recovery verification must match the original reservation kind.
        const resolvedName = discovered?.name;
        if (
          dbInspection.status !== 'verified' ||
          !discovered ||
          !resolvedName ||
          (discovered.kind === 'personal') !== reservedPersonal
        ) {
          return { workspaceId: stage.workspaceId, verified: false, outcome: 'incomplete' };
        }
        return {
          workspaceId: stage.workspaceId,
          verified: true,
          outcome: 'verified',
          workspaceKind: discovered.kind,
          name: resolvedName,
        };
      }

      const stageKind = stage.workspaceKind;
      if (!stageKind || (stageKind === 'personal') !== reservedPersonal) {
        throw refusal('conflict', 'generation-stage-kind-mismatch', 'execute');
      }

      // A-STO-58: inspect any pre-existing candidate read-only before creating or modifying files so
      // an unreadable or newer-version candidate is never overwritten or discarded.
      let dbAbsent = false;
      try {
        statSync(targetPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          dbAbsent = true;
        }
      }
      let discovered:
        | { readonly kind: z.infer<typeof WorkspaceKindSchema>; readonly name: string | undefined }
        | undefined;
      const dbInspection = dbAbsent
        ? null
        : inspectExistingWorkspaceGeneration(targetPath, (wsReadTx, context) => {
            discovered = verifySeededRows(wsReadTx, context);
          });
      if (dbInspection?.status === 'unverifiable') {
        return recordUnverifiable(dbInspection);
      }
      if (dbInspection?.status === 'incomplete') {
        return { workspaceId: stage.workspaceId, verified: false, outcome: 'incomplete' };
      }
      if (dbInspection?.status === 'verified') {
        if (!discovered || (discovered.kind === 'personal') !== reservedPersonal) {
          return { workspaceId: stage.workspaceId, verified: false, outcome: 'incomplete' };
        }
        return {
          workspaceId: stage.workspaceId,
          verified: true,
          outcome: 'staged',
          reused: true,
          workspaceKind: stageKind,
          name: discovered.name ?? stage.name,
        };
      }

      ensureWorkspaceLayout(dataRoot, stage.workspaceId);
      const staged = stageNewWorkspaceGeneration(
        targetPath,
        (wsTx) => {
          const retained = writeRetainedV1({
            id: stage.workspaceId,
            kind: stageKind,
            name: stage.name,
            createdAt: ctx.now,
            updatedAt: ctx.now,
          });
          wsTx.run(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
             VALUES (?, 1, 1, ?)`,
            stage.workspaceId,
            JSON.stringify(retained)
          );
          ensureInitialPolicyRevisionInTx(wsTx, {
            kind: 'workspace',
            workspaceId: stage.workspaceId,
          });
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
          if (
            hasConfigHeadsTableInTx(wsTx) &&
            (!ctx.dataRoot || classifyDataRootConfigAuthority(ctx.dataRoot) === 's2-sqlite')
          ) {
            const wsSql = {
              get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
                wsTx.get<T>(sql, ...params),
              all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
                wsTx.all<T>(sql, ...params),
              run: (sql: string, ...params: unknown[]) => ({
                changes: wsTx.run(sql, ...params).changes,
              }),
            };
            const seedAuditId = allocateEntityId('aud');
            initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
              key: {
                scopeKind: 'workspace',
                ownerId: stage.workspaceId,
                kind: 'workspace.settings',
                instanceId: 'default',
              },
              origin: 'shipped-defaults',
              document: WorkspaceSettingsConfigV2Schema.parse({
                schemaVersion: 2,
                agents: [],
                internalRoles: [],
                roots: [],
              }),
              auditEventId: seedAuditId,
              publishedAt: ctx.now,
              targetGeneration: `gen_${stage.generation}`,
            });
            initializeConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
              key: {
                scopeKind: 'workspace',
                ownerId: stage.workspaceId,
                kind: 'workspace.data-sources',
                instanceId: 'default',
              },
              origin: 'shipped-defaults',
              document: WorkspaceDataSourcesConfigV2Schema.parse({
                schemaVersion: 2,
                sources: [],
              }),
              auditEventId: seedAuditId,
              publishedAt: ctx.now,
              targetGeneration: `gen_${stage.generation}`,
            });
          }
        },
        (wsReadTx) => {
          verifySeededRows(wsReadTx);
        }
      );
      return {
        workspaceId: stage.workspaceId,
        verified: true,
        outcome: 'staged',
        reused: staged.reused,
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
      const rootAuthority = classifyDataRootConfigAuthority(dataRoot);
      if (rootAuthority !== 's2-sqlite') {
        throw refusal(
          'unconverted_root_requires_stopped_conversion',
          'workspace-activate-earlier-release',
          'execute'
        );
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', activate.workspaceId);
      const genPath = workspaceGenerationPath(
        workspaceRoot,
        activate.workspaceId,
        activate.generation
      );
      if (!existsSync(genPath) || statSync(genPath).size === 0) {
        throw refusal('recovery_required', 'workspace-activate-staged-missing', 'execute');
      }
      // Verify staged generation integrity, control_workspaces kind, and active owner membership (A3).
      let stagedKind: z.infer<typeof WorkspaceKindSchema> | undefined;
      const inspectedStaged = inspectExistingWorkspaceGeneration(genPath, (wsReadTx) => {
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
        if (parsedWs.id !== activate.workspaceId) {
          throw new Error('Staged Workspace generation control_workspaces id mismatch.');
        }
        const ownerMember = wsReadTx.get<{ readonly status: string }>(
          'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
          activate.workspaceId,
          row.owner_user_id
        );
        if (ownerMember?.status !== 'active') {
          throw new Error('Staged Workspace generation is missing active owner membership.');
        }
        const identity = readWorkspaceIdentityInTx(wsReadTx, activate.workspaceId);
        if (!identity) {
          throw new Error('Staged S2 Workspace generation is missing identity.');
        }
        stagedKind = parsedWs.kind;
      });
      if (inspectedStaged.status !== 'verified' || !stagedKind) {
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
      // Migrate a staged pre-upgrade generation before W1 makes it active (startup migrations skip Restoring).
      try {
        migrateWorkspaceGenerationFile(genPath, {
          workspaceId: activate.workspaceId,
          requireCleanAtRest: true,
        });
      } catch (error) {
        if (isTemporaryStorageRefusal(error)) throw error;
        logRedactedErrorCause('workspace-activate-migration-failed', error, {
          workspaceId: activate.workspaceId,
          generation: activate.generation,
        });
        throw new StorageOperationRefusalError(
          'recovery_required',
          {
            owner: 'Workspace',
            check: 'workspace-activate-migration-failed',
            stage: 'execute',
          },
          { cause: error }
        );
      }
      if (reservedPersonal) {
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
      return {
        ...(caller.kind === 'user' ? { caller, actor: parseRestoreActor(payload) } : { caller }),
        abort: parsed.data,
      };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestoreOrCore,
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
      input: {
        readonly caller: StorageCaller;
        readonly abort: z.infer<typeof WorkspaceLifecycleAbortPayloadSchema>;
      }
    ): void => {
      const { abort, caller } = input;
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
      if (caller.kind === 'user' && (edgeId !== 'W2' || !abort.requestId)) {
        throw refusal('workspace_lifecycle_conflict', 'workspace-abort-by-person', 'execute');
      }
      let evidence: WorkspaceEdgeEvidence | undefined;
      let restoreOriginalKey: string | null = null;
      if (edgeId === 'W2') {
        const predecessorGeneration = row.active_db_generation!;
        const predecessorPath = workspaceGenerationPath(
          workspaceRoot,
          abort.workspaceId,
          predecessorGeneration
        );
        const proof = readRestoreProof(ctx.tx, abort.workspaceId, undefined, row.revision);
        if (proof.w1 || proof.w2) uncertainRestore('already-closed');
        restoreOriginalKey = proof.originalKey;
        try {
          const { kind } = examineReplacedDatabase(dataRoot, row, predecessorPath, {
            backupId: proof.w7.preservationBackupId,
          });
          evidence = { kind, ...examinedDatabaseOf(row, predecessorGeneration) };
        } catch (error) {
          logRedactedErrorCause('workspace-abort-predecessor-unreadable', error);
          throw new StorageOperationRefusalError(
            'recovery_required',
            {
              owner: 'Workspace',
              check: 'workspace-abort-predecessor-unreadable',
              stage: 'execute',
            },
            { cause: error }
          );
        }
      }
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId,
        subjectKey: { workspaceId: abort.workspaceId },
        expectedVersion: abort.expectedRegistryRevision,
        originalKey: `workspace-${edgeId.toLowerCase()}:${abort.workspaceId}:gen${candidateGeneration}:rev${abort.expectedRegistryRevision}`,
        ...(evidence ? { evidence } : {}),
        ...(abort.requestId ? { requestId: abort.requestId } : {}),
        committedAt: ctx.now,
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          object: 'Workspace',
          subjectId: abort.workspaceId,
          edgeId,
          nextState: edgeId === 'W3' ? 'Deleted' : 'Archived',
          command: edgeId === 'W3' ? 'workspace.create-abort' : 'workspace.restore-abort',
          requestId: abort.requestId ?? null,
          actor:
            caller.kind === 'user'
              ? { kind: 'user', id: caller.userId }
              : { kind: 'core', id: 'core' },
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
        audit: (tx) => {
          if (caller.kind !== 'user' || !abort.requestId) return;
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId: abort.workspaceId,
              action: 'workspace.recovery-abandon',
              category: 'command',
              actor: { kind: 'user', id: caller.userId },
              requestId: abort.requestId,
              outcome: 'succeeded',
              resource: `workspace:${abort.workspaceId}`,
              resourceRevision: row.revision + 1,
              severity: 'info',
              summary: 'Stopped Workspace restore abandoned. The Workspace is as it was before it.',
            })
          );
        },
      });
      // File retirement happens ONLY after W2/W3 commits, never inside the Core transaction (gaps-ws-restore-1222.md).
    },
  },

  generationPrepareReturned: {
    kind: 'write',
    op: 'workspace.generation.prepare-returned',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceGenerationPrepareReturnedPayloadSchema.safeParse(
        (payload as { prepare?: unknown } | null)?.prepare
      );
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-generation-prepare-returned', 'validate');
      }
      return { caller, prepare: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z.strictObject({ workspaceId: WorkspaceIdSchema }).parse(value),
    answer: {
      requested: (
        _ctx,
        input: {
          readonly prepare: z.infer<typeof WorkspaceGenerationPrepareReturnedPayloadSchema>;
        }
      ) => input.prepare.workspaceId,
      key: (result: { readonly workspaceId: string }) => result.workspaceId,
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly prepare: z.infer<typeof WorkspaceGenerationPrepareReturnedPayloadSchema>;
      }
    ): { readonly workspaceId: string } => {
      const { prepare } = input;
      const dataRoot = requireWorkerDataRoot(
        ctx.dataRoot ?? prepare.dataRoot,
        'generation-prepare-returned-root'
      );
      const row = readRegistryRow(ctx.tx, prepare.workspaceId);
      if (
        !row ||
        row.active_db_generation === null ||
        row.lifecycle_state === 'restoring' ||
        row.lifecycle_state === 'deleted' ||
        row.status === 'retired'
      ) {
        throw refusal(
          'workspace_lifecycle_conflict',
          'generation-prepare-returned-state',
          'execute'
        );
      }
      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', prepare.workspaceId);
      const dbPath = workspaceGenerationPath(
        workspaceRoot,
        prepare.workspaceId,
        row.active_db_generation
      );
      try {
        migrateWorkspaceGenerationFile(dbPath, {
          workspaceId: prepare.workspaceId,
          requireCleanAtRest: row.lifecycle_state !== 'active',
        });
      } catch (error) {
        if (isTemporaryStorageRefusal(error)) throw error;
        logRedactedErrorCause('workspace-returned-migration-failed', error, {
          workspaceId: prepare.workspaceId,
          generation: row.active_db_generation,
        });
        throw new StorageOperationRefusalError(
          'recovery_required',
          {
            owner: 'Workspace',
            check: 'workspace-returned-migration-failed',
            stage: 'execute',
          },
          { cause: error }
        );
      }
      return { workspaceId: prepare.workspaceId };
    },
  },

  recoveryFinishRequest: createRecoveryRequestSpec(
    'workspace.recovery.finish-request',
    'workspace.recovery-finish'
  ),

  recoveryAbandonRequest: createRecoveryRequestSpec(
    'workspace.recovery.abandon-request',
    'workspace.recovery-abandon'
  ),

  /** Sets a Workspace aside for good that Core cannot trust. Every file and hold stays. (A-STO-100) */
  retireQuarantined: {
    kind: 'write',
    op: 'workspace.recovery.retire-quarantined',
    families: ['core'],
    lifecycleObjects: ['Workspace'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-retire-caller'
      );
      const { caller: _caller, ...retire } = (payload ?? {}) as { caller?: unknown };
      const parsed = WorkspaceRetirePayloadSchema.safeParse(retire);
      if (!parsed.success) throw refusal('invalid_request', 'workspace-retire', 'validate');
      return { caller, ...parsed.data };
    },
    bindSubject: () => 'core',
    authorize: (ctx, input: { readonly caller: UserStorageCaller }) =>
      authorizeAdministrator(ctx, input.caller),
    effects: (_ctx, { request }: WorkspaceRetireInput): readonly LifecycleEffect[] => [
      {
        object: 'Workspace',
        subjectKey: { workspaceId: request.workspaceId },
        endsIn: ['Active'],
        expectedVersion: request.expectedRegistryRevision,
      },
    ],
    validateOutput: (value: unknown) => CoreWorkspaceRegistryRecordSchema.parse(value),
    answer: {
      requested: (_ctx, { request }: WorkspaceRetireInput) => request.workspaceId,
      key: (result: CoreWorkspaceRegistryRecord) => result.workspaceId,
      project: (tx, { request }: WorkspaceRetireInput) => {
        const row = readRegistryRow(tx, request.workspaceId);
        if (row?.status !== 'retired')
          throw refusal('recovery_required', 'workspace-retire-project', 'project');
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.retire-quarantined',
      keyFromInput: ({ caller, request }: WorkspaceRetireInput) => ({
        requestId: request.requestId,
        scope: { workspaceId: request.workspaceId, actorId: caller.userId },
        semanticInput: {
          expectedRegistryRevision: request.expectedRegistryRevision,
          confirmation: request.confirmation,
        },
        responseKind: 'workspace_registry',
        responseId: request.workspaceId,
      }),
      authorizeReplay: (ctx, input: { readonly caller: UserStorageCaller }) =>
        authorizeAdministrator(ctx, input.caller),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        { caller, request }: WorkspaceRetireInput,
        expired: StoredIdempotencyReceipt | null
      ) => {
        const originalCommit = tx.get(
          `SELECT 1 FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND original_key = ? LIMIT 1`,
          `workspace.retire-quarantined:${request.workspaceId}:${caller.userId}:${request.requestId}`
        );
        if (
          originalCommit ||
          hasPriorUserCommandAuditInTx(
            tx,
            request.workspaceId,
            ['workspace.retire-quarantined'],
            request.requestId,
            caller.userId,
            `workspace:${request.workspaceId}`
          )
        ) {
          return 'key-used' as const;
        }
        return expired ? ('unknown' as const) : ('never-happened' as const);
      },
    },
    handler: (ctx, { caller, request, failedCheck }: WorkspaceRetireInput): void => {
      const { workspaceId, expectedRegistryRevision, requestId } = request;
      const row = readRegistryRow(ctx.tx, workspaceId);
      if (!row) throw refusal('not_found', 'workspace-retire-missing', 'execute');
      if (row.revision !== expectedRegistryRevision)
        throw refusal('revision_conflict', 'workspace-retire-revision', 'execute');
      if (row.lifecycle_state !== 'active' || row.status !== 'active' || !failedCheck)
        throw refusal('workspace_not_quarantined', 'workspace-retire-state', 'execute');
      runObjectFactWrite(ctx.tx, {
        kind: 'fact',
        object: 'Workspace',
        ownerModule: 'Workspace',
        subjectKey: { workspaceId },
        expectedVersion: expectedRegistryRevision,
        originalKey: `workspace.retire-quarantined:${workspaceId}:${caller.userId}:${requestId}`,
        requestId,
        committedAt: ctx.now,
        decide: () => ({ authorized: true, patch: { retired: true as const, updatedAt: ctx.now } }),
        audit: (tx) => {
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId,
              action: 'workspace.retire-quarantined',
              category: 'command',
              actor: { kind: 'user', id: caller.userId },
              requestId,
              outcome: 'succeeded',
              resource: `workspace:${workspaceId}`,
              resourceRevision: row.revision + 1,
              severity: 'warning',
              summary: `Quarantined Workspace retired after its ${failedCheck} check failed. All data is kept.`,
            })
          );
        },
      });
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
    lifecycleObjects: ['Turn', 'Gate', 'Item', 'Agent', 'Task', 'Goal'],
    readsCore: true,
    readsNanoHost: 'optional',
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
          waiting: listUnfinishedTurnRows(tx, {
            kind: 'workspace',
            workspaceId: input.workspaceId,
          })
            .filter((row) => row.state === 'Cancelling')
            .map((row) => ({
              turnId: row.turn.id,
              deadline: row.record.abort_deadline_at as string,
            })),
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
    readsCore: true,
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
      // W5 counts the same. An attempt can still close after its Turn has ended.
      unfinishedWork:
        countUnfinishedWorkInTx(ctx.tx, input.workspaceId) +
        countUnclosedWorkspaceAttemptsInTx(ctx.coreTx!, input.workspaceId),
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

  restoreConfirm: {
    kind: 'write',
    op: 'workspace.restore-confirm',
    families: ['core'],
    validateInput: (payload: unknown) => RestoreConfirmationSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: (ctx, input: RestoreConfirmation) => {
      const actor = presentControlFacts(input.actor);
      const row = readRegistryRow(ctx.tx, input.workspaceId);
      if (
        !row ||
        row.lifecycle_state === 'deleted' ||
        !isCanonicalUserActiveInTx(ctx.tx, actor.userId) ||
        (actor.kind === 'local' &&
          !ctx.tx.get("SELECT 1 FROM users WHERE id=? AND kind='local'", actor.userId)) ||
        (actor.kind === 'session' && !actor.sessionId) ||
        !isCredentialUsableInTx(ctx.tx, actor) ||
        !permitsNativeEntryInTx(ctx.tx, actor, 'workspace.restore-confirm') ||
        !(
          (actor.kind !== 'token' && row.owner_user_id === actor.userId) ||
          isCurrentDeploymentAdministratorInTx(ctx.tx, actor)
        )
      ) {
        return { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
      }
      return { allowed: true as const, grant: null };
    },
    receipt: { mode: 'none' },
    answer: {
      requested: (_ctx, input: RestoreConfirmation) => `${input.workspaceId}:${input.restoreId}`,
      key: (result: { workspaceId: string; restoreId: string }) =>
        `${result.workspaceId}:${result.restoreId}`,
    },
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          workspaceId: WorkspaceIdSchema,
          restoreId: z.string(),
          confirmedAt: z.iso.datetime(),
        })
        .parse(value),
    handler: (ctx, { actor: entry, workspaceId, restoreId }: RestoreConfirmation) => {
      const row = ctx.tx.get<{
        confirmed_at: string | null;
        confirmed_by_json: string | null;
        unreadable_owners_json: string;
      }>(
        `SELECT confirmed_at,confirmed_by_json,unreadable_owners_json FROM vault_restores
          WHERE restore_id=? AND kind='workspace' AND workspace_id=?`,
        restoreId,
        workspaceId
      );
      if (
        !row ||
        !z.array(z.string()).parse(JSON.parse(row.unreadable_owners_json)).includes(workspaceId)
      )
        throw refusal('conflict', 'workspace-restore-confirm', 'execute');
      if ((row.confirmed_at === null) !== (row.confirmed_by_json === null))
        throw refusal('recovery_required', 'workspace-restore-confirm', 'execute');
      if (row.confirmed_at !== null)
        return { workspaceId, restoreId, confirmedAt: row.confirmed_at };
      const actor = presentControlFacts(entry);
      const principal =
        actor.kind === 'token'
          ? currentAccessTokenActorInTx(ctx.tx, actor)
          : { kind: 'user' as const, id: actor.userId };
      recordConfirmation(
        ctx.tx,
        restoreId,
        JSON.stringify({ principal, credentialKind: actor.kind }),
        ctx.now
      );
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId,
          actor: principal,
          authentication: auditAuthenticationFromActor(actor),
          category: 'command',
          action: 'workspace.restore-confirm',
          resource: `restore:${restoreId}`,
          severity: 'info',
          outcome: 'succeeded',
          summary: 'Confirmed the credentials after a Workspace restore.',
        })
      );
      return { workspaceId, restoreId, confirmedAt: ctx.now };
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
      return { caller, actor: parseRestoreActor(payload), query: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
    validateOutput: (value: unknown) =>
      z
        .discriminatedUnion('status', [
          z.strictObject({ status: z.literal('none') }),
          z.strictObject({ status: z.literal('conflict') }),
          z.strictObject({
            status: z.literal('match'),
            record: CoreWorkspaceRegistryRecordSchema,
            restoreOriginalKey: z.string().min(1).nullable(),
            w7Revision: z.number().int().positive().nullable(),
            fromGeneration: z.number().int().positive().nullable(),
            toGeneration: z.number().int().positive().nullable(),
            toRevision: z.number().int().positive().nullable(),
            sourceManifestDigest: SealedBackupDigestSchema.nullable(),
            preservationBackupId: WorkspaceBackupIdSchema.nullable(),
            preservationManifestDigest: SealedBackupDigestSchema.nullable(),
            placedInventoryDigest: SealedBackupDigestSchema.nullable(),
            interruptedTurnIds: z.array(z.string().min(1)),
            vault: WorkspaceRestoreVaultSchema.optional(),
            knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.optional(),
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
          readonly restoreOriginalKey: string | null;
          readonly w7Revision: number | null;
          readonly fromGeneration: number | null;
          readonly toGeneration: number | null;
          readonly toRevision: number | null;
          readonly sourceManifestDigest: string | null;
          readonly preservationBackupId: string | null;
          readonly preservationManifestDigest: string | null;
          readonly placedInventoryDigest: string | null;
          readonly interruptedTurnIds: readonly string[];
          readonly vault?: WorkspaceRestoreVault | undefined;
          readonly knowledgeSchemaChange?: WorkspaceRestoreKnowledgeSchemaChange | undefined;
        } => {
      const { workspaceId, requestId } = input.query;
      const actorId = input.caller.userId;
      const key = workspaceRestoreW7OriginalKey(workspaceId, actorId, requestId);
      if (!ctx.tx.get('SELECT 1 FROM lifecycle_original_commits WHERE original_key=?', key)) {
        if (
          restoreReceipt(ctx.tx, workspaceId, actorId, requestId) ||
          ctx.tx.get(
            `SELECT 1 FROM lifecycle_original_commits WHERE (edge_id IN ('W7','W1') AND request_id=? AND json_extract(intent_json,'$.actor.id')=? AND json_extract(intent_json,'$.subjectId')=?) OR json_extract(intent_json,'$.restoreOriginalKey')=? LIMIT 1`,
            requestId,
            actorId,
            workspaceId,
            key
          )
        )
          uncertainRestore('orphan-result');
        return { status: 'none' };
      }
      const { record, w7, w1, w2 } = readRestoreProof(ctx.tx, workspaceId, key, undefined);
      if (w7.inputHash !== sha256CanonicalJson(workspaceRestoreCommand(input.query)))
        return { status: 'conflict' };
      if (!w1) uncertainRestore(w2 ? 'already-reversed' : 'still-stopped');
      if (w1.sourceBackupId !== input.query.backupId) uncertainRestore('receipt-backup');
      return {
        status: 'match',
        record: projectRegistryRow(record),
        restoreOriginalKey: key,
        w7Revision: w7.toRevision,
        fromGeneration: w1.fromGeneration,
        toGeneration: w1.toGeneration,
        toRevision: w1.toRevision,
        sourceManifestDigest: w1.sourceManifestDigest,
        preservationBackupId: w1.preservationBackupId,
        preservationManifestDigest: w1.preservationManifestDigest,
        placedInventoryDigest: w1.placedInventoryDigest,
        interruptedTurnIds: w1.interruptedTurnIds,
        ...(w1.vault ? { vault: w1.vault } : {}),
        ...(w1.knowledgeSchemaChange ? { knowledgeSchemaChange: w1.knowledgeSchemaChange } : {}),
      };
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
      return { caller, actor: parseRestoreActor(payload), preflight: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema,
          holdRecordIds: z.array(z.string().min(1)).nullable(),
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
      // Without an answer, the restore goes on only when a check proves that the database is damaged.
      let holdRecordIds: string[] | null = null;
      try {
        holdRecordIds = readWorkspaceLegalHoldIdsInGenerationReadOnly(
          predecessorPath,
          input.preflight.workspaceId
        );
      } catch (error) {
        console.warn('The database of an archived Workspace cannot be read.', error);
      }
      return { record: projectRegistryRow(row), holdRecordIds };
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
      return {
        ...(caller.kind === 'user' ? { caller, actor: parseRestoreActor(payload) } : { caller }),
        query: parsed.data,
      };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestoreOrCore,
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema.nullable(),
          w7: z
            .strictObject({
              originalKey: z.string(),
              fromGeneration: z.number().int().positive(),
              fromRevision: z.number().int().positive().nullable(),
              toRevision: z.number().int().positive(),
              requestId: RequestIdSchema.nullable(),
              requestedBy: UserIdSchema.nullable(),
              sourceBackupId: z.string().nullable(),
              sourceManifestDigest: SealedBackupDigestSchema.nullable(),
              preservationBackupId: z.string().nullable(),
              serverPolicyHeadRevisionId: z.string().min(1).nullable(),
              serverPolicyNarrowingDigest: SealedBackupDigestSchema.nullable(),
              request: WorkspaceRestoreRequestSchema.nullable(),
            })
            .nullable(),
          unconfirmedPreservationDigest: SealedBackupDigestSchema.nullable(),
          /** Only a stale revision of this exact stopped restore can carry a request hint. */
          stoppedRequestId: RequestIdSchema.nullable(),
          /** Whether the Workspace had no later restore. */
          isLatest: z.boolean(),
          /** Unconfirmed Vault restore review still pending for this Workspace, if any. */
          pendingVaultConfirmation: z
            .strictObject({
              restoreId: z.string().min(1),
              backupStartedAt: z.iso.datetime(),
            })
            .nullable(),
          w1: z
            .strictObject({
              originalKey: z.string(),
              fromGeneration: z.number().int().positive(),
              toGeneration: z.number().int().positive(),
              toRevision: z.number().int().positive(),
              sourceBackupId: z.string().nullable(),
              sourceManifestDigest: SealedBackupDigestSchema.nullable(),
              preservationBackupId: z.string().nullable(),
              preservationManifestDigest: SealedBackupDigestSchema.nullable(),
              placedInventoryDigest: SealedBackupDigestSchema.nullable(),
              finishedBy: z
                .strictObject({
                  id: UserIdSchema,
                  requestId: RequestIdSchema,
                })
                .nullable(),
              interruptedTurnIds: z.array(z.string().min(1)),
              vault: WorkspaceRestoreVaultSchema.optional(),
              knowledgeSchemaChange: WorkspaceRestoreKnowledgeSchemaChangeSchema.optional(),
              serverPolicyNarrowing: WorkspaceRestoreServerPolicyNarrowingProofSchema.optional(),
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
        readonly caller: StorageCaller;
        readonly query: z.infer<typeof WorkspaceRestoreOriginalLookupSchema>;
      }
    ) => {
      const { workspaceId, w7Revision, restoreOriginalKey, actorUserId, selection } = input.query;
      if (restoreOriginalKey && !restoreOriginalKey.startsWith(`workspace-w7:${workspaceId}:`))
        throw refusal('not_found', 'workspace-restore-selector', 'read');
      if (!restoreOriginalKey && !selection && w7Revision === undefined)
        throw refusal('invalid_request', 'workspace-restore-selector', 'read');
      const row = readRegistryRow(ctx.tx, workspaceId);
      const candidates =
        restoreOriginalKey !== undefined
          ? ctx.tx.all<{ original_key: string }>(
              'SELECT original_key FROM lifecycle_original_commits WHERE original_key=?',
              restoreOriginalKey
            )
          : ctx.tx.all<{ original_key: string }>(
              `SELECT original_key FROM lifecycle_original_commits WHERE object_name='Workspace' AND edge_id='W7'
           AND json_extract(intent_json,'$.subjectId')=?
           AND (? IS NULL OR json_extract(intent_json,'$.toRevision')=?)
           AND (? IS NULL OR json_extract(intent_json,'$.actor.id')=?)
           AND (? IS NULL OR json_extract(intent_json,?)=?) LIMIT 2`,
              workspaceId,
              w7Revision ?? null,
              w7Revision ?? null,
              actorUserId ?? null,
              actorUserId ?? null,
              selection?.kind ?? null,
              selection?.kind === 'admission' ? '$.requestId' : '$.sourceBackupId',
              selection?.kind === 'admission' ? selection.requestId : (selection?.backupId ?? null)
            );
      if (candidates.length > 1) {
        if (w7Revision !== undefined) uncertainRestore('duplicate-revision');
        throw refusal('conflict', 'workspace-restore-lookup-ambiguous', 'read');
      }
      const selected = candidates[0];
      if (
        !selected &&
        ctx.tx.get(
          `SELECT 1 FROM lifecycle_original_commits WHERE edge_id IN ('W1','W2') AND
          (json_extract(intent_json,'$.restoreOriginalKey')=? OR (json_extract(intent_json,'$.subjectId')=? AND
           (json_extract(intent_json,'$.w7Revision')=? OR (edge_id='W1' AND json_extract(intent_json,?)=? AND (? IS NULL OR json_extract(intent_json,'$.actor.id')=?))))) LIMIT 1`,
          restoreOriginalKey ?? null,
          workspaceId,
          w7Revision ?? null,
          selection?.kind === 'admission' ? '$.requestId' : '$.sourceBackupId',
          selection?.kind === 'admission' ? selection.requestId : (selection?.backupId ?? null),
          actorUserId ?? null,
          actorUserId ?? null
        )
      )
        uncertainRestore('orphan-ending');
      // A wrong selector is not contradictory storage. Prove the stored coordinates first.
      const proof = selected
        ? readRestoreProof(
            ctx.tx,
            workspaceId,
            selected.original_key,
            undefined,
            input.query.historicalInventory
          )
        : null;
      const w7 = proof?.w7;
      const w1 = proof?.w1;
      const w2 = proof?.w2;
      if (w7 && actorUserId !== undefined && w7.actor.id !== actorUserId)
        throw refusal('not_found', 'workspace-restore-selector', 'read');
      if (!proof || !w7 || (w7Revision !== undefined && w7.toRevision !== w7Revision)) {
        // A stale revision can identify the stopped request only through this exact W7.
        const stoppedRequestId =
          proof &&
          w7 &&
          input.caller.kind === 'user' &&
          restoreOriginalKey === proof.originalKey &&
          selection === undefined &&
          !w1 &&
          !w2 &&
          row?.lifecycle_state === 'restoring' &&
          row.revision === w7.toRevision
            ? w7.requestId
            : null;
        if (w7 && !stoppedRequestId)
          throw refusal('not_found', 'workspace-restore-selector', 'read');
        return {
          record: row ? projectRegistryRow(row) : null,
          stoppedRequestId,
          isLatest: false,
          unconfirmedPreservationDigest: null,
          pendingVaultConfirmation: null,
          w7: null,
          w1: null,
          w2: null,
        };
      }
      const pendingVaultRow = ctx.tx.get<{
        readonly restore_id: string;
        readonly backup_started_at: string;
      }>(
        `SELECT restore_id, backup_started_at
         FROM vault_restores
         WHERE kind = 'workspace' AND workspace_id = ? AND confirmed_at IS NULL
         ORDER BY restored_at DESC
         LIMIT 1`,
        workspaceId
      );
      return {
        record: row ? projectRegistryRow(row) : null,
        stoppedRequestId: null,
        ...projectRestoreStart(ctx.tx, workspaceId, proof),
        unconfirmedPreservationDigest: proof.unconfirmedPreservationDigest ?? null,
        pendingVaultConfirmation: pendingVaultRow
          ? {
              restoreId: pendingVaultRow.restore_id,
              backupStartedAt: pendingVaultRow.backup_started_at,
            }
          : null,
        w1: w1
          ? {
              originalKey: w1.originalKey,
              fromGeneration: w1.fromGeneration,
              toGeneration: w1.toGeneration,
              toRevision: w1.toRevision,
              sourceBackupId: w1.sourceBackupId,
              sourceManifestDigest: w1.sourceManifestDigest,
              preservationBackupId: w1.preservationBackupId,
              preservationManifestDigest: w1.preservationManifestDigest,
              placedInventoryDigest: w1.placedInventoryDigest,
              finishedBy: w1.finishedBy
                ? { id: w1.finishedBy.id, requestId: w1.finishedBy.requestId }
                : null,
              interruptedTurnIds: w1.interruptedTurnIds,
              ...(w1.vault ? { vault: w1.vault } : {}),
              ...(w1.knowledgeSchemaChange
                ? { knowledgeSchemaChange: w1.knowledgeSchemaChange }
                : {}),
              ...(isRestorePublicationV2(w1)
                ? { serverPolicyNarrowing: w1.serverPolicyNarrowing }
                : {}),
            }
          : null,
        w2: w2
          ? {
              originalKey: w2.originalKey,
              fromGeneration: w2.fromGeneration,
              toRevision: w2.toRevision,
            }
          : null,
      };
    },
  },

  // Pin Core identity before reading closed files, then reauthorize and compare before release.
  restoreInventoryRead: {
    kind: 'read',
    op: 'workspace.lifecycle.restore-inventory-read',
    families: ['core'],
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-inventory-caller'
      );
      const parsed = z
        .strictObject({
          workspaceId: WorkspaceIdSchema,
        })
        .safeParse((payload as { query?: unknown } | null)?.query);
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-inventory-read', 'validate');
      }
      return { caller, actor: parseRestoreActor(payload), query: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema.nullable(),
          serverUsers: z.array(
            z.strictObject({
              userId: UserIdSchema,
              status: z.enum(['active', 'disabled']),
            })
          ),
          activeRestoringRequestId: RequestIdSchema.nullable(),
        })
        .parse(value),
    handler: (ctx, input: { readonly query: { readonly workspaceId: string } }) => {
      const { workspaceId } = input.query;
      const row = readRegistryRow(ctx.tx, workspaceId);
      const serverUsers = restoreServerUsers(ctx.tx);
      let activeRestoringRequestId: string | null = null;
      if (row?.lifecycle_state === 'restoring') {
        const latestW7 = ctx.tx.get<{
          readonly revision: number | null;
          readonly requestId: string | null;
        }>(
          `SELECT json_extract(intent_json, '$.toRevision') AS revision,
                  json_extract(intent_json, '$.requestId') AS requestId
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W7' AND original_key LIKE ?
           ORDER BY revision DESC
           LIMIT 1`,
          `workspace-w7:${workspaceId}:%`
        );
        if (latestW7?.revision === row.revision) {
          activeRestoringRequestId = latestW7.requestId;
        }
      }

      return {
        record: row ? projectRegistryRow(row) : null,
        serverUsers,
        activeRestoringRequestId,
      };
    },
  },

  /**
   * Separately sampled current holds and availability for one Workspace (Fact 5).
   * Independent of any past restore attempt outcome.
   */
  restoreCurrentHoldsRead: {
    kind: 'read',
    op: 'workspace.lifecycle.restore-current-holds',
    families: ['core'],
    readsOwnerOf: (input: {
      readonly query: { readonly workspaceId: string; readonly omitLive: boolean };
    }) =>
      input.query.omitLive
        ? null
        : {
            scope: 'workspace' as const,
            workspaceId: input.query.workspaceId,
            optional: true as const,
          },
    validateInput: (payload: unknown) => {
      const caller = requireUserCaller(
        parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
        'workspace-restore-holds-caller'
      );
      const parsed = z
        .strictObject({
          dataRoot: z.string().min(1).optional(),
          workspaceId: WorkspaceIdSchema,
          omitLive: z.boolean(),
        })
        .safeParse((payload as { query?: unknown } | null)?.query);
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-restore-holds-read', 'validate');
      }
      return { caller, actor: parseRestoreActor(payload), query: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          record: CoreWorkspaceRegistryRecordSchema.nullable(),
          runningWorkCount: z.number().int().nonnegative().nullable(),
          legalHoldRecordIds: z.array(z.string().min(1)).nullable(),
          pendingVaultConfirmations: z.array(
            z.strictObject({
              restoreId: z.string().min(1),
              backupStartedAt: z.iso.datetime(),
            })
          ),
          activeRestoringRequestId: RequestIdSchema.nullable(),
          unreadableState: z.array(z.string().min(1)),
        })
        .parse(value),
    handler: (
      ctx,
      input: {
        readonly query: {
          readonly dataRoot?: string | undefined;
          readonly workspaceId: string;
          readonly omitLive: boolean;
        };
      }
    ) => {
      requireWorkerDataRoot(ctx.dataRoot ?? input.query.dataRoot, 'workspace-restore-holds-root');
      const { workspaceId } = input.query;
      const row = readRegistryRow(ctx.tx, workspaceId);
      const pendingVaultConfirmations = ctx.tx
        .all<{ readonly restore_id: string; readonly backup_started_at: string }>(
          `SELECT restore_id, backup_started_at
           FROM vault_restores
           WHERE kind = 'workspace' AND workspace_id = ? AND confirmed_at IS NULL
           ORDER BY restored_at DESC`,
          workspaceId
        )
        .map((r) => ({ restoreId: r.restore_id, backupStartedAt: r.backup_started_at }));
      let activeRestoringRequestId: string | null = null;
      if (row?.lifecycle_state === 'restoring') {
        const latestW7 = ctx.tx.get<{
          readonly revision: number | null;
          readonly requestId: string | null;
        }>(
          `SELECT json_extract(intent_json, '$.toRevision') AS revision,
                  json_extract(intent_json, '$.requestId') AS requestId
           FROM lifecycle_original_commits
           WHERE object_name = 'Workspace' AND edge_id = 'W7' AND original_key LIKE ?
           ORDER BY revision DESC
           LIMIT 1`,
          `workspace-w7:${workspaceId}:%`
        );
        if (latestW7?.revision === row.revision) {
          activeRestoringRequestId = latestW7.requestId;
        }
      }

      const unreadableState: string[] = [];
      let runningWorkCount: number | null = null;
      let legalHoldRecordIds: string[] | null = null;
      if (input.query.omitLive) {
        unreadableState.push('running-work', 'legal-holds');
      } else if (row && row.active_db_generation !== null && row.lifecycle_state !== 'deleted') {
        if (!ctx.ownerTx) {
          unreadableState.push('running-work', 'legal-holds');
        } else {
          try {
            runningWorkCount = countUnfinishedWorkInTx(ctx.ownerTx, workspaceId);
          } catch {
            unreadableState.push('running-work');
          }
          try {
            legalHoldRecordIds = readWorkspaceLegalHoldIdsInTx(ctx.ownerTx, workspaceId);
          } catch {
            unreadableState.push('legal-holds');
          }
        }
      }
      return {
        record: row ? projectRegistryRow(row) : null,
        runningWorkCount,
        legalHoldRecordIds,
        pendingVaultConfirmations,
        activeRestoringRequestId,
        unreadableState,
      };
    },
  },

  /** What the closure of a deleted Workspace keeps from Core. */
  deletionClosureRecords: {
    kind: 'read',
    op: 'workspace.deletion.closure-records',
    families: ['core'],
    validateInput: (payload: unknown) => ({
      workspaceId: requireWorkspaceId(payload),
      caller: parseStorageCaller((payload as { caller?: unknown } | null)?.caller),
    }),
    bindSubject: () => 'core',
    authorize: (_ctx, input: { readonly caller: StorageCaller }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code },
    validateOutput: (value: unknown) =>
      z
        .strictObject({ registry: z.array(z.unknown()), auditEvents: z.array(z.unknown()) })
        .parse(value),
    handler: (ctx, { workspaceId }: { readonly workspaceId: string }) => ({
      registry: ctx.tx.all('SELECT * FROM workspace_registry WHERE workspace_id = ?', workspaceId),
      auditEvents: ctx.tx
        .all(
          `SELECT * FROM audit_events WHERE workspace_id = ?
           ORDER BY created_at, audit_event_id`,
          workspaceId
        )
        .map(auditEventFromRow),
    }),
  },

  lifecycleArchiveCommit: archiveStep('workspace.lifecycle.archive-commit', 'begin'),
  lifecycleArchiveFinish: archiveStep('workspace.lifecycle.archive-finish', 'finish'),
  lifecycleArchiveForDeletion: archiveStep('workspace.lifecycle.archive-for-deletion', 'chain'),
  lifecycleReopen: archiveStep('workspace.lifecycle.reopen', 'reopen'),
  archiveAttemptRead: {
    kind: 'read',
    op: 'workspace.lifecycle.archive-attempt',
    families: ['core'],
    readsOwnerOf: (input: {
      readonly caller: UserStorageCaller;
      readonly workspaceId: string;
      readonly cut?: z.output<typeof DeleteCut> | undefined;
    }) =>
      input.caller.isDeploymentAdministrator || input.cut !== undefined
        ? null
        : { scope: 'workspace' as const, workspaceId: input.workspaceId },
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
    authorize: (
      ctx,
      input: {
        caller: UserStorageCaller;
        workspaceId: string;
        cut?: z.output<typeof DeleteCut> | undefined;
      }
    ) =>
      authorizeArchiveCaller(ctx, input.caller, input.workspaceId, {
        skipWorkspaceMemberCheck: input.cut !== undefined,
      }),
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
      const origRow = ctx.tx.get<{ readonly intent_json: string }>(
        `SELECT intent_json
         FROM lifecycle_original_commits
         WHERE object_name = 'Workspace'
           AND owner_module = 'Workspace'
           AND edge_id = 'W8'
           AND committed_state = 'Deleted'
           AND original_key = ?
           AND request_id = ?
         LIMIT 1`,
        actorOriginalKey,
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
  /** Tells of which deleted Workspaces nothing is left at their places. */
  goneWorkspacesRead: {
    kind: 'read',
    op: 'workspace.deletion.gone-read',
    families: ['core'],
    validateInput: (payload: unknown) => GoneWorkspacesSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => z.array(WorkspaceIdSchema).parse(value),
    handler: (ctx, { workspaceIds }: z.output<typeof GoneWorkspacesSchema>) =>
      workspaceIds.filter((workspaceId) =>
        ctx.tx.get('SELECT 1 FROM server_settings WHERE key = ?', goneWorkspaceKey(workspaceId))
      ),
  },
  /**
   * Records that nothing of a deleted Workspace is left at its place. From then on Core removes
   * nothing there.
   */
  goneWorkspaceRecord: {
    kind: 'write',
    op: 'workspace.deletion.gone-record',
    families: ['core'],
    validateInput: (payload: unknown) => GoneWorkspaceSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, { workspaceId }: z.output<typeof GoneWorkspaceSchema>) => {
      if (readRegistryRow(ctx.tx, workspaceId)?.lifecycle_state !== 'deleted')
        throw refusal('workspace_lifecycle_conflict', 'workspace-gone-not-deleted', 'execute');
      ctx.tx.run(
        `INSERT INTO server_settings (key, value, updated_at, schema_version) VALUES (?, '{}', ?, 1)
         ON CONFLICT (key) DO NOTHING`,
        goneWorkspaceKey(workspaceId),
        new Date().toISOString()
      );
      return null;
    },
  },
  deleteOriginRead: {
    kind: 'read',
    op: 'workspace.lifecycle.delete-origin',
    families: ['core'],
    readsOwnerOf: (input: { readonly workspaceId: string }) => ({
      scope: 'workspace' as const,
      workspaceId: input.workspaceId,
    }),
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
      return { caller, actor: parseRestoreActor(payload), start: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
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
      // A restore never replaces a Workspace with an active legal hold.
      let replaced: ReturnType<typeof examineReplacedDatabase>;
      try {
        replaced = examineReplacedDatabase(dataRoot, row, predecessorPath, {
          backupId: start.preservationBackupId,
          manifestDigest: start.preservationManifestDigest,
        });
      } catch (error) {
        logRedactedErrorCause('workspace-restore-start-unreadable', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-restore-start-unreadable', stage: 'execute' },
          { cause: error }
        );
      }
      if (replaced.unfinishedCount !== 0)
        throw refusal('conflict', 'running_work_active', 'execute');
      if (replaced.holdRecordIds.length > 0) {
        throw refusal(
          'workspace_deletion_blocked',
          'workspace-restore-start-legal-hold',
          'execute'
        );
      }
      // Fast metadata-only seal and digest proof on the shared writer (full verification ran on the file worker).
      const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      let verifiedSource: { readonly manifestDigest: string };
      let preservationFailedChecks: readonly string[] = [];
      try {
        verifiedSource = verifyServerWorkspaceBackupSealSync({
          bundleDir: resolveDataRootPath(
            dataRoot,
            'server',
            'backups',
            'workspaces',
            start.workspaceId,
            start.backupId
          ),
          expectedWorkspaceId: start.workspaceId,
          expectedBackupId: start.backupId,
          expectedDeploymentId,
          expectedPurposes: ['backup', 'preservation'],
          expectedManifestDigest: start.sourceManifestDigest,
        });
      } catch (error) {
        logRedactedErrorCause('workspace-restore-start-source-unverified', error);
        throw new StorageOperationRefusalError(
          'invalid_request',
          {
            owner: 'Workspace',
            check: 'workspace-restore-start-source-unverified',
            stage: 'execute',
          },
          { cause: error }
        );
      }
      if (verifiedSource.manifestDigest !== start.sourceManifestDigest) {
        throw refusal('conflict', 'workspace-restore-start-source-digest', 'execute');
      }
      const actorUserId = input.caller.userId;
      const restoreInputHash = sha256CanonicalJson(workspaceRestoreCommand(start));
      try {
        const preservation = verifyServerWorkspaceBackupSealSync({
          bundleDir: workspaceBackupDir(dataRoot, start.workspaceId, start.preservationBackupId),
          expectedWorkspaceId: start.workspaceId,
          expectedBackupId: start.preservationBackupId,
          expectedDeploymentId,
          expectedPurposes: ['preservation'],
          expectedSourceGeneration: row.active_db_generation,
          expectedManifestDigest: start.preservationManifestDigest,
          expectedRequest: {
            command: 'workspace.backup-restore',
            actorId: actorUserId,
            requestId: start.requestId,
            inputHash: restoreInputHash,
          },
          mayBeAsFound: true,
        });
        preservationFailedChecks = preservation.manifest.asFound?.failedChecks ?? [];
      } catch (error) {
        logRedactedErrorCause('workspace-restore-start-preservation-unverified', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          {
            owner: 'Workspace',
            check: 'workspace-restore-start-preservation-unverified',
            stage: 'execute',
          },
          { cause: error }
        );
      }
      const currentServerPolicyHeadId = readPolicyHeadIdInTx(ctx.tx, { kind: 'server' });
      if (
        !currentServerPolicyHeadId ||
        currentServerPolicyHeadId !== start.expectedServerPolicyHeadRevisionId
      ) {
        throw refusal('conflict', 'workspace-restore-start-policy-head', 'execute');
      }
      const baseServerPolicy = readPolicyRevisionInTx(
        ctx.tx,
        { kind: 'server' },
        currentServerPolicyHeadId
      );
      if (!baseServerPolicy) {
        throw refusal('recovery_required', 'workspace-restore-start-policy-unreadable', 'execute');
      }
      const lostPolicyHistory =
        preservationFailedChecks.includes(DATABASE_CHECK) ||
        preservationFailedChecks.includes(decisions.name);
      const lostGatewayHistory =
        preservationFailedChecks.includes(DATABASE_CHECK) ||
        preservationFailedChecks.includes(gatewayCopy[0]!.name);
      const expectedPolicyLoss: PolicyRestoreLoss = {
        finite: lostPolicyHistory ? [{ kind: 'workspace', workspaceId: start.workspaceId }] : [],
        writes: lostGatewayHistory ? [{ workspaceId: start.workspaceId }] : [],
      };
      const expectedPolicyPlan: PolicyRestorePlan =
        lostPolicyHistory || lostGatewayHistory
          ? planPolicyRestoreNarrowing(
              baseServerPolicy.document,
              expectedPolicyLoss,
              start.workspaceId
            )
          : { removed: [], blocked: [] };
      if (expectedPolicyPlan.blocked.length > 0) {
        throw refusal('conflict', 'workspace-restore-start-policy-blocked', 'execute');
      }
      const actualPolicyNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
        expectedPolicyLoss,
        expectedPolicyPlan
      );
      if (actualPolicyNarrowingDigest !== start.serverPolicyNarrowingDigest) {
        throw refusal('conflict', 'workspace-restore-start-policy-plan', 'execute');
      }
      runLifecycleTransition(ctx.tx, {
        object: 'Workspace',
        ownerModule: 'Workspace',
        edgeId: 'W7',
        subjectKey: { workspaceId: start.workspaceId },
        expectedVersion: start.expectedRegistryRevision,
        originalKey: workspaceRestoreW7OriginalKey(start.workspaceId, actorUserId, start.requestId),
        requestId: start.requestId,
        evidence: {
          kind: replaced.kind,
          ...examinedDatabaseOf(row, row.active_db_generation),
          legalHoldsCheckedZero: true,
          sourceVerified: true,
        },
        committedAt: ctx.now,
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => ({
          intentVersion: 2 as const,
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
          sourceBackupId: start.backupId,
          sourceManifestDigest: verifiedSource.manifestDigest,
          preservationBackupId: start.preservationBackupId,
          ...(start.acceptDamagedState ? { acceptDamagedState: start.acceptDamagedState } : {}),
          serverPolicyHeadRevisionId: currentServerPolicyHeadId,
          serverPolicyNarrowingDigest: actualPolicyNarrowingDigest,
        }),
        decide: () => ({
          authorized: true,
          patch: { updatedAt: ctx.now },
        }),
      });
    },
    beforeCommit: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly actor: Actor;
        readonly start: z.infer<typeof WorkspaceRestoreStartCommitSchema>;
      }
    ) => {
      assertAuthorizeRestoreBeforeCommit(ctx, input);
      const headId = readPolicyHeadIdInTx(ctx.tx, { kind: 'server' });
      if (!headId || headId !== input.start.expectedServerPolicyHeadRevisionId) {
        throw refusal('conflict', 'workspace-restore-start-policy-head-commit', 'commit');
      }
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
      return { caller, actor: parseRestoreActor(payload), activate: parsed.data };
    },
    bindSubject: () => 'core',
    authorize: authorizeRestore,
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
        const proof = readRestoreProof(
          tx,
          row.workspace_id,
          input.activate.restoreOriginalKey,
          input.activate.expectedRegistryRevision
        );
        if (!proof.w1 || proof.w1.inputHash !== stored.inputHash)
          uncertainRestore('activate-projection');
        return projectRegistryRow(row);
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.restore',
      ttlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
      keyFromInput: (input: {
        readonly caller: UserStorageCaller;
        readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
      }) => ({
        requestId: input.activate.requestId,
        scope: {
          workspaceId: input.activate.workspaceId,
          actorId: input.activate.finish?.requestedBy ?? input.caller.userId,
        },
        semanticInput: workspaceRestoreCommand(input.activate),
        responseKind: 'workspace_registry',
        responseId: input.activate.workspaceId,
      }),
      authorizeReplay: authorizeRestore,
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
          input.activate.finish?.requestedBy ?? input.caller.userId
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
      // The restore stays the one that its requester asked for, also when another person finishes it.
      const { finish } = activate;
      const actorUserId = finish?.requestedBy ?? caller.userId;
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
      const authorityDigest = `sha256:${sha256CanonicalJson({ ownerUserId: row.owner_user_id, serverUsers: restoreServerUsers(ctx.tx) })}`;
      if (activate.authorityDigest !== authorityDigest)
        throw refusal('conflict', 'workspace-restore-authority-changed', 'execute');
      if (activate.generation !== row.active_db_generation + 1) {
        throw refusal('conflict', 'workspace-restore-activate-gen-exact', 'execute');
      }

      // Verify exact matching W7 original commit at this revision.
      const {
        w7: w7Intent,
        w1,
        w2,
      } = readRestoreProof(ctx.tx, activate.workspaceId, activate.restoreOriginalKey, row.revision);
      if (
        w1 ||
        w2 ||
        w7Intent.actor.id !== actorUserId ||
        w7Intent.requestId !== activate.requestId ||
        w7Intent.toRevision !== row.revision ||
        w7Intent.fromGeneration !== row.active_db_generation ||
        w7Intent.sourceBackupId !== activate.backupId ||
        w7Intent.sourceManifestDigest !== activate.sourceManifestDigest ||
        w7Intent.preservationBackupId !== activate.preservationBackupId
      ) {
        throw refusal('recovery_required', 'workspace-restore-w7-mismatch', 'execute');
      }
      if (!isRestoreStartV2(w7Intent)) {
        throw refusal('recovery_required', 'workspace-restore-w7-version', 'execute');
      }
      if (finish) {
        const expectedFinishResource = `workspace_restore:${activate.restoreOriginalKey}`;
        const finishAuditRows = ctx.tx.all<{
          readonly resource: string | null;
          readonly created_at: string;
        }>(
          `SELECT resource, created_at
           FROM audit_events
           WHERE workspace_id = ?
             AND action = 'workspace.recovery-finish.request'
             AND request_id = ?
             AND json_extract(actor_json, '$.kind') = 'user'
             AND json_extract(actor_json, '$.id') = ?
           LIMIT 2`,
          activate.workspaceId,
          finish.requestId,
          caller.userId
        );
        if (
          finishAuditRows.length !== 1 ||
          finishAuditRows[0]?.resource !== expectedFinishResource
        ) {
          throw refusal('conflict', 'workspace-restore-finish-unbound', 'execute');
        }
        const finishReceiptKey = storageIdempotencyKey(
          'workspace.recovery-finish',
          finish.requestId,
          { workspaceId: activate.workspaceId, actorId: caller.userId }
        );
        const finishReceipt = ctx.tx.get<{
          readonly command_name: string;
          readonly request_id: string;
          readonly scope_json: string;
          readonly input_hash: string;
          readonly response_kind: string;
          readonly response_id: string;
          readonly created_at: string;
          readonly expires_at: string | null;
        }>(
          `SELECT command_name, request_id, scope_json, input_hash, response_kind, response_id, created_at, expires_at
           FROM idempotency_requests
           WHERE request_key = ?`,
          finishReceiptKey
        );
        const expectedFinishHash = sha256CanonicalJson({
          workspaceId: activate.workspaceId,
          restoreOriginalKey: activate.restoreOriginalKey,
          w7Revision: row.revision,
        });
        const auditCreatedMs = Date.parse(finishAuditRows[0].created_at);
        const nowMs = Date.parse(ctx.now);
        if (!Number.isFinite(auditCreatedMs) || !Number.isFinite(nowMs)) {
          throw refusal('recovery_required', 'workspace-restore-finish-receipt', 'execute');
        }
        let liveFinishReceipt: typeof finishReceipt | undefined;
        if (finishReceipt) {
          let scope: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(finishReceipt.scope_json) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              scope = parsed as Record<string, unknown>;
            }
          } catch {
            scope = null;
          }
          const createdMs = Date.parse(finishReceipt.created_at);
          const expiresMs =
            finishReceipt.expires_at === null ? Number.NaN : Date.parse(finishReceipt.expires_at);
          // Validate receipt identity and lifetime interval BEFORE payload comparison (A-PRT-109).
          if (
            finishReceipt.command_name !== 'workspace.recovery-finish' ||
            finishReceipt.request_id !== finish.requestId ||
            !scope ||
            scope.workspaceId !== activate.workspaceId ||
            scope.actorId !== caller.userId ||
            storageIdempotencyKey('workspace.recovery-finish', finish.requestId, scope) !==
              finishReceiptKey ||
            finishReceipt.response_kind !== 'workspace_restore' ||
            !Number.isFinite(createdMs) ||
            !Number.isFinite(expiresMs) ||
            expiresMs - createdMs !== DEFAULT_IDEMPOTENCY_TTL_MS
          ) {
            throw refusal('recovery_required', 'workspace-restore-finish-receipt', 'execute');
          }
          // Classify live vs expired: ONLY a live receipt decides payload binding; an expired
          // retained row follows the exact same durable-evidence and early-loss rules as a pruned row.
          if (expiresMs > nowMs) {
            liveFinishReceipt = finishReceipt;
          }
        }
        if (liveFinishReceipt) {
          if (
            liveFinishReceipt.response_id !== activate.restoreOriginalKey ||
            liveFinishReceipt.input_hash !== expectedFinishHash
          ) {
            throw refusal('conflict', 'workspace-restore-finish-unbound', 'execute');
          }
        } else if (nowMs < auditCreatedMs + DEFAULT_IDEMPOTENCY_TTL_MS) {
          // A live finish receipt is required during the request's TTL (A-PRT-106/109); both a
          // missing row and an already-expired row against a still-recent request Audit are
          // uncertain evidence and refuse before W1, Policy narrowing, or success Audit.
          throw refusal('recovery_required', 'workspace-restore-finish-receipt', 'execute');
        }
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
      let replaced: ReturnType<typeof examineReplacedDatabase>;
      try {
        replaced = examineReplacedDatabase(dataRoot, row, predecessorPath, {
          backupId: activate.preservationBackupId,
          manifestDigest: activate.preservationManifestDigest,
        });
      } catch (error) {
        logRedactedErrorCause('workspace-restore-predecessor-p-unreadable', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          {
            owner: 'Workspace',
            check: 'workspace-restore-predecessor-p-unreadable',
            stage: 'execute',
          },
          { cause: error }
        );
      }
      if (replaced.unfinishedCount !== 0)
        throw refusal('conflict', 'running_work_active', 'execute');
      if (replaced.holdRecordIds.length > 0) {
        throw refusal(
          'workspace_deletion_blocked',
          'workspace-restore-activate-legal-hold',
          'execute'
        );
      }

      // Fast metadata-only seal and identity proof on the shared writer (full verification ran on the file worker).
      const expectedDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      let needsConfirmation: boolean;
      let lostPolicyHistory = false;
      let lostGatewayHistory = false;
      let backupStartedAt: string;
      let keptAsFound: boolean;
      try {
        const { manifest } = verifyServerWorkspaceBackupSealSync({
          bundleDir: workspaceBackupDir(
            dataRoot,
            activate.workspaceId,
            activate.preservationBackupId
          ),
          expectedWorkspaceId: activate.workspaceId,
          expectedBackupId: activate.preservationBackupId,
          expectedDeploymentId,
          expectedPurposes: ['preservation'],
          expectedSourceGeneration: row.active_db_generation,
          expectedManifestDigest: activate.preservationManifestDigest,
          expectedRequest: {
            command: 'workspace.backup-restore',
            actorId: actorUserId,
            requestId: w7Intent.requestId,
            inputHash: w7Intent.inputHash,
          },
          mayBeAsFound: true,
        });
        if (manifest.capturedRevision !== w7Intent.fromRevision) uncertainRestore('kept-revision');
        keptAsFound = manifest.asFound !== undefined;
        const failed = manifest.asFound?.failedChecks ?? [];
        needsConfirmation = failed.includes(DATABASE_CHECK) || failed.includes('Vault history');
        lostPolicyHistory = failed.includes(DATABASE_CHECK) || failed.includes(decisions.name);
        lostGatewayHistory =
          failed.includes(DATABASE_CHECK) || failed.includes(gatewayCopy[0]!.name);
      } catch (error) {
        logRedactedErrorCause('workspace-restore-preservation-unverified', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          {
            owner: 'Workspace',
            check: 'workspace-restore-preservation-unverified',
            stage: 'execute',
          },
          { cause: error }
        );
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
        const source = verifyServerWorkspaceBackupSealSync({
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
        backupStartedAt = source.manifest.createdAt;
        const proof = activate.placementProof;
        const liveStat = lstatSync(workspaceRoot, { bigint: true, throwIfNoEntry: false });
        const dbStat = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
        const predStat = lstatSync(predecessorPath, { bigint: true, throwIfNoEntry: false });
        if (
          proof.w7Revision !== row.revision ||
          proof.sourceManifestDigest !== activate.sourceManifestDigest ||
          proof.placedInventoryDigest !== activate.placedInventoryDigest ||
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
          (predStat ? !predStat.isFile() : replaced.kind === 'readable') ||
          (predStat?.dev.toString() ?? null) !== proof.predecessorDbDev ||
          (predStat?.ino.toString() ?? null) !== proof.predecessorDbIno
        ) {
          throw new Error('Placed Workspace restore identity disagrees with file-worker proof.');
        }
      } catch (error) {
        logRedactedErrorCause('workspace-restore-placed-inventory', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-restore-placed-inventory', stage: 'execute' },
          { cause: error }
        );
      }

      // Verify placed candidate n+1 at L: clean sidecars, matching kind, and zero unfinished work.
      for (const suffix of ['-wal', '-shm', '-journal', '.creating']) {
        if (existsSync(`${targetPath}${suffix}`)) {
          throw refusal('recovery_required', 'workspace-restore-candidate-sidecar', 'execute');
        }
      }
      let restoredKind: z.infer<typeof WorkspaceKindSchema> | undefined;
      const inspectedRestore = inspectExistingWorkspaceGeneration(targetPath, (wsReadTx) => {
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
      if (inspectedRestore.status !== 'verified' || !restoredKind) {
        throw refusal('recovery_required', 'workspace-restore-unverified-gen', 'execute');
      }
      const reservedPersonal = isReservedPersonalWorkspaceInTx(ctx.tx, row);
      if ((restoredKind === 'personal') !== reservedPersonal) {
        throw refusal('conflict', 'workspace-restore-kind-mismatch', 'execute');
      }
      const confirmation = activate.vault?.confirmation;
      if (needsConfirmation !== Boolean(confirmation))
        throw refusal('recovery_required', 'workspace-vault-report', 'execute');
      if (confirmation) {
        const id = workspaceVaultRestoreId(activate.workspaceId, actorUserId, activate.requestId);
        if (confirmation.restoreId !== id || confirmation.backupStartedAt !== backupStartedAt)
          throw refusal('recovery_required', 'workspace-vault-report', 'execute');
        recordRestore(ctx.tx, {
          restore_id: id,
          kind: 'workspace',
          workspace_id: activate.workspaceId,
          backup_id: activate.backupId,
          backup_started_at: backupStartedAt,
          restored_at: ctx.now,
          unreadable_owners_json: JSON.stringify([activate.workspaceId]),
          confirmed_at: null,
          confirmed_by_json: null,
        });
      }
      const expectedPolicyLoss: PolicyRestoreLoss = {
        finite: lostPolicyHistory ? [{ kind: 'workspace', workspaceId: activate.workspaceId }] : [],
        writes: lostGatewayHistory ? [{ workspaceId: activate.workspaceId }] : [],
      };
      const requiresServerPolicyNarrowing = lostPolicyHistory || lostGatewayHistory;
      if (activate.expectedServerPolicyHeadRevisionId !== w7Intent.serverPolicyHeadRevisionId) {
        throw refusal('conflict', 'workspace-restore-policy-head-changed', 'execute');
      }
      const currentServerPolicyHeadId = readPolicyHeadIdInTx(ctx.tx, { kind: 'server' });
      if (
        !currentServerPolicyHeadId ||
        currentServerPolicyHeadId !== w7Intent.serverPolicyHeadRevisionId
      ) {
        throw refusal('conflict', 'workspace-restore-policy-head-changed', 'execute');
      }
      const baseServerPolicy = readPolicyRevisionInTx(
        ctx.tx,
        { kind: 'server' },
        currentServerPolicyHeadId
      );
      if (!baseServerPolicy) {
        throw refusal('recovery_required', 'workspace-restore-policy-unreadable', 'execute');
      }
      const currentPolicyPlan: PolicyRestorePlan = requiresServerPolicyNarrowing
        ? planPolicyRestoreNarrowing(
            baseServerPolicy.document,
            expectedPolicyLoss,
            activate.workspaceId
          )
        : { removed: [], blocked: [] };
      if (currentPolicyPlan.blocked.length > 0) {
        throw refusal('conflict', 'workspace-restore-policy-narrowing', 'execute');
      }
      const currentPolicyNarrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
        expectedPolicyLoss,
        currentPolicyPlan
      );
      if (currentPolicyNarrowingDigest !== w7Intent.serverPolicyNarrowingDigest) {
        throw refusal('conflict', 'workspace-restore-policy-plan-changed', 'execute');
      }
      if (requiresServerPolicyNarrowing) {
        if (
          !activate.serverPolicyNarrowing ||
          activate.serverPolicyNarrowing.plan.blocked.length > 0 ||
          !isDeepStrictEqual(activate.serverPolicyNarrowing.loss, expectedPolicyLoss) ||
          !isDeepStrictEqual(activate.serverPolicyNarrowing.plan, currentPolicyPlan)
        ) {
          throw refusal('conflict', 'workspace-restore-policy-narrowing', 'execute');
        }
      } else if (
        activate.serverPolicyNarrowing &&
        (activate.serverPolicyNarrowing.loss.finite.length > 0 ||
          activate.serverPolicyNarrowing.loss.writes.length > 0 ||
          activate.serverPolicyNarrowing.plan.removed.length > 0 ||
          activate.serverPolicyNarrowing.plan.blocked.length > 0)
      ) {
        throw refusal('conflict', 'workspace-restore-policy-narrowing-unexpected', 'execute');
      }
      const restoreInputHash = sha256CanonicalJson(workspaceRestoreCommand(activate));
      if (w7Intent.inputHash !== restoreInputHash)
        throw refusal('conflict', 'workspace-restore-admission-changed', 'execute');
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
        intent: (before: RawWorkspaceRegistryRow, after: RawWorkspaceRegistryRow) => {
          let serverPolicyNarrowingProof: WorkspaceRestoreServerPolicyNarrowingProof;
          if (requiresServerPolicyNarrowing && activate.serverPolicyNarrowing) {
            const successorRevisionId = narrowPolicyOnRestoreInTx(ctx.tx, {
              expectedHeadRevisionId: currentServerPolicyHeadId,
              loss: expectedPolicyLoss,
              plan: currentPolicyPlan,
              restore: {
                kind: 'workspace',
                workspaceId: activate.workspaceId,
                generation: activate.generation,
                requestedBy: actorUserId,
                requestId: activate.requestId,
              },
              now: ctx.now,
            });
            if (currentPolicyPlan.removed.length > 0) {
              if (!successorRevisionId) {
                throw refusal(
                  'recovery_required',
                  'workspace-restore-policy-successor-missing',
                  'execute'
                );
              }
              const created = readPolicyRevisionInTx(
                ctx.tx,
                { kind: 'server' },
                successorRevisionId
              );
              if (
                !created ||
                created.origin !== 'restore-authority-narrowing' ||
                !created.restore ||
                !created.auditEventId
              ) {
                throw refusal(
                  'recovery_required',
                  'workspace-restore-policy-successor-invalid',
                  'execute'
                );
              }
              serverPolicyNarrowingProof = {
                outcome: 'narrowed',
                expectedHeadRevisionId: currentServerPolicyHeadId,
                successorRevisionId,
                auditEventId: created.auditEventId,
                requestKey: created.restore.requestKey,
                originalInputHash: created.restore.originalInputHash,
              };
            } else {
              if (successorRevisionId !== null) {
                throw refusal(
                  'recovery_required',
                  'workspace-restore-policy-unexpected-successor',
                  'execute'
                );
              }
              serverPolicyNarrowingProof = {
                outcome: 'no_op',
                expectedHeadRevisionId: currentServerPolicyHeadId,
              };
            }
          } else {
            serverPolicyNarrowingProof = {
              outcome: 'not_needed',
              expectedHeadRevisionId: currentServerPolicyHeadId,
            };
          }
          return {
            intentVersion: 2 as const,
            object: 'Workspace',
            subjectId: activate.workspaceId,
            edgeId: 'W1',
            nextState: 'Active',
            command: 'workspace.backup-restore',
            requestId: activate.requestId,
            actor: { kind: 'user', id: actorUserId },
            ...(finish
              ? { finishedBy: { kind: 'user', id: caller.userId, requestId: finish.requestId } }
              : {}),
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
            ...(activate.vault ? { vault: activate.vault } : {}),
            ...(activate.knowledgeSchemaChange !== undefined
              ? { knowledgeSchemaChange: activate.knowledgeSchemaChange }
              : {}),
            serverPolicyHeadRevisionId: currentServerPolicyHeadId,
            serverPolicyNarrowingDigest: currentPolicyNarrowingDigest,
            serverPolicyNarrowing: serverPolicyNarrowingProof,
          };
        },
        audit: (tx) => {
          appendAuditEvent(
            tx,
            prepareAuditEvent({
              workspaceId: activate.workspaceId,
              action: finish ? 'workspace.recovery-finish' : 'workspace.backup-restore',
              category: 'command',
              actor: { kind: 'user', id: caller.userId },
              ...(actorUserId === caller.userId
                ? {}
                : { subject: { kind: 'user', id: actorUserId } as ActorRef }),
              requestId: finish?.requestId ?? activate.requestId,
              outcome: 'succeeded',
              resource: `workspace:${activate.workspaceId}`,
              resourceRevision: row.revision + 1,
              severity: 'info',
              summary: keptAsFound
                ? 'Workspace restored from verified backup. The damaged state before it is kept as it was found.'
                : 'Workspace restored from verified backup.',
            })
          );
        },
      });
    },
    beforeCommit: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly actor: Actor;
        readonly activate: z.infer<typeof WorkspaceRestoreActivateCommitSchema>;
      }
    ) => {
      assertAuthorizeRestoreBeforeCommit(ctx, input);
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
    authorize: (ctx, input: { readonly caller: StorageCaller; readonly workspaceId: string }) =>
      authorizeExport(ctx, input, ['active']),
    validateOutput: (value: unknown) => WorkspaceExportRecordSchema.parse(value),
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
        const stored = readExportAccountingInTx(tx, input);
        if (!stored || input.caller.kind !== 'user' || stored.userId !== input.caller.userId) {
          throw refusal('recovery_required', 'workspace-export-accounting-missing', 'project');
        }
        return stored;
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.export',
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
      ) => authorizeExport(ctx, input, ['active', 'archived']),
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

  /** What Core recorded of one export, for the person who asked for it or for Core. */
  exportRecord: {
    kind: 'read',
    op: 'workspace.export.record',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const caller = parseStorageCaller((payload as { caller?: unknown } | null)?.caller);
      const parsed = WorkspaceExportRecordPayloadSchema.safeParse({
        workspaceId: (payload as { workspaceId?: unknown } | null)?.workspaceId,
        exportId: (payload as { exportId?: unknown } | null)?.exportId,
      });
      if (!parsed.success) throw refusal('invalid_request', 'workspace-export-record', 'validate');
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (ctx, input: { readonly caller: StorageCaller; readonly workspaceId: string }) =>
      input.caller.kind === 'core'
        ? { allowed: true as const, grant: { caller: input.caller } }
        : authorizeExport(ctx, input, ['active', 'archived']),
    validateOutput: (value: unknown) => WorkspaceExportRecordSchema.nullable().parse(value),
    handler: (
      ctx,
      {
        caller,
        exportId,
        workspaceId,
      }: { readonly caller: StorageCaller; readonly exportId: string; readonly workspaceId: string }
    ): WorkspaceExportRecord | null => {
      const record = readExportAccountingInTx(ctx.tx, { workspaceId, exportId });
      return record && (caller.kind === 'core' || record.userId === caller.userId) ? record : null;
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
    readsNanoHost: 'optional' as const,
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
        // Core moves no Workspace on its own. It makes daily backups and the copies of its own steps.
        if (input.preflight.purpose !== 'move') {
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
        (row.lifecycle_state !== 'active' && row.lifecycle_state !== 'archived') ||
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
            unfinishedWork =
              countActiveUnsettledWorkForCaptureInTx(wsTx, workspaceId) +
              countUnclosedWorkspaceAttemptsInTx(ctx.tx, workspaceId);
          }
          knowledgeBaseIds = wsTx
            .all<{ readonly knowledge_base_id: string }>(
              `SELECT knowledge_base_id
               FROM notebook_heads
               ORDER BY knowledge_base_id ASC`
            )
            .map((entry) => entry.knowledge_base_id);
        });
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        logRedactedErrorCause('workspace-backup-preflight-db-read', error);
        throw new StorageOperationRefusalError(
          'recovery_required',
          { owner: 'Workspace', check: 'workspace-backup-preflight-db-read', stage: 'read' },
          { cause: error }
        );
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
        if (ctx.nanohostUnavailable || !ctx.nanohostTx) {
          throw refusal('recovery_required', 'workspace-backup-host-unavailable', 'read');
        }
        try {
          if (requireIdleCut) {
            unfinishedHosting = countUnfinishedHostingInTx(
              ctx.nanohostTx,
              workspaceId,
              row.active_db_generation!
            );
          }
          omittedVolumes = ctx.nanohostTx
            .all<{ readonly storage_ref: string }>(
              `SELECT storage_ref
               FROM worker_storage_bindings
               WHERE workspace_id = ? AND state <> 'purged'
               ORDER BY storage_ref ASC`,
              workspaceId
            )
            .map((entry) => entry.storage_ref);
        } catch (error) {
          if (error instanceof StorageOperationRefusalError) throw error;
          logRedactedErrorCause('workspace-backup-host-read', error);
          throw new StorageOperationRefusalError(
            'recovery_required',
            { owner: 'Workspace', check: 'workspace-backup-host-read', stage: 'read' },
            { cause: error }
          );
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

  /** Tells what the audit knows about the removal of one backup: by this request, and at the end. */
  backupRemovalRead: {
    kind: 'read',
    op: 'workspace.backup-remove.read',
    families: ['core'],
    validateInput: parseBackupRemoval,
    bindSubject: () => 'core',
    authorize: (ctx, { caller }: WorkspaceBackupRemovalInput) =>
      authorizeAdministrator(ctx, caller),
    validateOutput: (value: unknown) => WorkspaceBackupRemovalStateSchema.parse(value),
    handler: (ctx, input: WorkspaceBackupRemovalInput) => {
      const resource = `workspace-backup:${input.backupId}`;
      const removals = ctx.tx.all<{
        readonly outcome: string;
        readonly requestId: string | null;
        readonly actorKind: string | null;
        readonly actorId: string | null;
      }>(
        `SELECT outcome, request_id AS requestId, json_extract(actor_json, '$.kind') AS actorKind,
                json_extract(actor_json, '$.id') AS actorId
         FROM audit_events
         WHERE workspace_id = ? AND action = 'workspace.backup-remove' AND resource = ?
         ORDER BY rowid`,
        input.workspaceId,
        resource
      );
      const start = removals.findIndex(
        ({ requestId, actorKind, actorId }) =>
          requestId === input.requestId && actorKind === 'user' && actorId === input.caller.userId
      );
      // A success of anybody after the start proves it: at that moment no backup with this ID was left.
      const isGone =
        start >= 0 && removals.slice(start).some(({ outcome }) => outcome === 'succeeded');
      return WorkspaceBackupRemovalStateSchema.parse({
        ofRequest: start < 0 ? null : isGone ? 'removed' : 'started',
        latest: removals.at(-1)?.outcome ?? null,
      });
    },
  },

  /**
   * Records who asked to remove a backup before a byte of it goes. So a crash leaves neither a removal
   * without a name nor a repeat of the request without an answer.
   */
  backupRemovalRequest: {
    kind: 'write',
    op: 'workspace.backup-remove.request',
    families: ['core'],
    validateInput: parseBackupRemoval,
    bindSubject: () => 'core',
    authorize: (ctx, { caller }: WorkspaceBackupRemovalInput) =>
      authorizeAdministrator(ctx, caller),
    validateOutput: (value: unknown) =>
      z.strictObject({ backupId: WorkspaceBackupIdSchema }).parse(value),
    answer: {
      requested: (_ctx, { backupId }: WorkspaceBackupRemovalInput) => backupId,
      key: ({ backupId }: { readonly backupId: string }) => backupId,
      project: (tx: StorageReadTx, input: WorkspaceBackupRemovalInput) => {
        const { backupId } = input;
        const resource = `workspace-backup:${backupId}`;
        if (!readBackupRemovalsOfRequest(tx, input).some((event) => event.resource === resource))
          throw refusal('recovery_required', 'workspace-backup-removal-audit', 'project');
        return { backupId };
      },
    },
    receipt: {
      mode: 'required',
      commandName: 'workspace.backup-remove',
      keyFromInput: ({
        caller,
        workspaceId,
        backupId,
        requestId,
      }: WorkspaceBackupRemovalInput) => ({
        requestId,
        scope: { workspaceId, actorId: caller.userId },
        semanticInput: { workspaceId, backupId },
        responseKind: 'workspace_backup',
        responseId: backupId,
      }),
      authorizeReplay: (ctx, { caller }: WorkspaceBackupRemovalInput) =>
        authorizeAdministrator(ctx, caller),
      checkPriorEffectOnMiss: (
        tx: StorageReadTx,
        input: WorkspaceBackupRemovalInput,
        expired: StoredIdempotencyReceipt | null
      ) => {
        const [earlier] = readBackupRemovalsOfRequest(tx, input);
        if (!earlier) return expired ? 'unknown' : 'never-happened';
        return earlier.resource === `workspace-backup:${input.backupId}`
          ? { repeats: input.backupId }
          : 'key-used';
      },
    },
    handler: (ctx, { caller, workspaceId, backupId, requestId }: WorkspaceBackupRemovalInput) => {
      appendAuditEvent(
        ctx.tx,
        prepareAuditEvent({
          workspaceId,
          action: 'workspace.backup-remove',
          category: 'command',
          actor: { kind: 'user', id: caller.userId },
          requestId,
          outcome: 'unknown',
          resource: `workspace-backup:${backupId}`,
          summary: `The removal of Workspace backup ${backupId} started. A later record tells its result.`,
        })
      );
    },
  },

  /** Records a backup that Core made without a request. It is recorded once, also after a crash. */
  backupRecordDaily: {
    kind: 'write',
    op: 'workspace.backup-daily.record',
    families: ['core'],
    validateInput: (payload: unknown) => DailyWorkspaceBackupSchema.parse(payload),
    bindSubject: () => 'core',
    authorize: authorizeCore,
    validateOutput: (value: unknown) => value as null,
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, input: z.output<typeof DailyWorkspaceBackupSchema>) => {
      const event = prepareAuditEvent({
        workspaceId: input.workspaceId,
        action: 'workspace.backup-capture',
        category: 'system',
        actor: { kind: 'system', id: 'daily-backup', responsibleUserId: null },
        outcome: 'succeeded',
        resource: `workspace-backup:${input.backupId}`,
        resourceRevision: input.capturedRevision,
        ...sealedBackupSummary('Daily Workspace backup', input),
      });
      const recorded = ctx.tx.get(
        `SELECT 1 FROM audit_events
         WHERE workspace_id = ? AND action = ? AND resource = ? AND outcome = 'succeeded'`,
        input.workspaceId,
        event.action,
        event.resource
      );
      if (!recorded) appendAuditEvent(ctx.tx, event);
      return null;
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
        lostWorkerFiles: (payload as { lostWorkerFiles?: unknown } | null)?.lostWorkerFiles,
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
        readonly lostWorkerFiles: number;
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
          ...sealedBackupSummary(`Workspace ${input.purpose} backup`, input),
        })
      );
    },
  },

  publishRepositorySupply: {
    kind: 'write',
    op: 'workspace.repository-supply.publish',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const record = payload as {
        readonly caller?: unknown;
        readonly expectedReadSet?: unknown;
        readonly actor?: unknown;
        readonly workspaceId?: unknown;
        readonly url?: unknown;
        readonly commit?: unknown;
        readonly branch?: unknown;
        readonly authentication?: unknown;
        readonly dataRoot?: unknown;
      } | null;
      const caller = requireUserCaller(
        parseStorageCaller(record?.caller),
        'workspace-repository-supply-caller'
      );
      const parsed = z
        .strictObject({
          actor: StoragePolicyActorSchema.optional(),
          workspaceId: WorkspaceIdSchema,
          expectedReadSet: ExistingConfigReadSetSchema,
          url: z.string().min(1),
          commit: z.string().regex(/^[0-9a-f]{40}$/),
          branch: z.string().min(1).max(255).optional(),
          authentication: z.unknown().optional(),
          dataRoot: z.string().min(1).optional(),
        })
        .safeParse({
          ...(record?.actor !== undefined ? { actor: record.actor } : {}),
          workspaceId: record?.workspaceId,
          expectedReadSet: record?.expectedReadSet,
          url: record?.url,
          commit: record?.commit,
          ...(record?.branch !== undefined ? { branch: record.branch } : {}),
          ...(record?.authentication !== undefined
            ? { authentication: record.authentication }
            : {}),
          ...(record?.dataRoot !== undefined ? { dataRoot: record.dataRoot } : {}),
        });
      if (!parsed.success || publicWorkspaceRepositoryUrl(parsed.data.url) !== parsed.data.url) {
        throw refusal('invalid_request', 'workspace-repository-supply-input', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly actor?: StoragePolicyActor | undefined;
        readonly workspaceId: string;
      }
    ) => {
      const authority = authorizeWorkspaceMutationInTx(ctx, {
        workspaceId: input.workspaceId,
        caller: input.caller,
        action: 'workspace.configure',
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
      return { allowed: true as const, grant: authority };
    },
    effects: () => [],
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          revisionId: z.string().min(1),
          documentDigest: z.string().min(1),
          document: WorkspaceDataSourcesConfigV2Schema,
        })
        .parse(value),
    answer: {
      requested: (_ctx, input: { readonly workspaceId: string }) => input.workspaceId,
      key: (_result, input: { readonly workspaceId: string }) => input.workspaceId,
      project: (tx, input: { readonly workspaceId: string }) => {
        const wsSql = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.all<T>(sql, ...params),
          run: () => {
            throw new Error('Read-only transaction.');
          },
        };
        const head = readConfigHeadInTx(wsSql, workspaceDataSourcesKindDescriptor, {
          scopeKind: 'workspace',
          ownerId: input.workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        });
        if (!head || head.removed || !head.document) {
          throw refusal('recovery_required', 'workspace-repository-supply-project', 'project');
        }
        return {
          revisionId: head.revisionId,
          documentDigest: head.documentDigest,
          document: head.document,
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly caller: UserStorageCaller;
        readonly actor?: StoragePolicyActor | undefined;
        readonly expectedReadSet: z.output<typeof ExistingConfigReadSetSchema>;
        readonly workspaceId: string;
        readonly url: string;
        readonly commit: string;
        readonly branch?: string | undefined;
        readonly authentication?: unknown;
        readonly dataRoot?: string | undefined;
      },
      grant: WorkspaceMutationAuthorityResult
    ): void => {
      const dataRoot = ctx.dataRoot ?? input.dataRoot;
      const rootAuthority = dataRoot ? classifyDataRootConfigAuthority(dataRoot) : 's2-sqlite';
      if (rootAuthority !== 's2-sqlite') {
        throw refusal(
          'unconverted_root_requires_stopped_conversion',
          'workspace-repository-supply-earlier-release',
          'execute'
        );
      }
      const wsSql = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          ctx.tx.get<T>(sql, ...params),
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          ctx.tx.all<T>(sql, ...params),
        run: (sql: string, ...params: unknown[]) => ({
          changes: ctx.tx.run(sql, ...params).changes,
        }),
      };
      const dsKey = {
        scopeKind: 'workspace' as const,
        ownerId: input.workspaceId,
        kind: 'workspace.data-sources' as const,
        instanceId: 'default',
      };
      const currentHead = readConfigHeadInTx(wsSql, workspaceDataSourcesKindDescriptor, dsKey);
      // Mandatory singleton: missing or removed head is damaged authority, never empty (A-STO-43, A-SUP-18).
      if (!currentHead || currentHead.removed || !currentHead.document) {
        throw refusal('recovery_required', 'workspace-repository-supply-head-missing', 'execute');
      }
      const existingSources = currentHead.document.sources;
      let existingAttached: WorkspaceDataSourcesConfigV2['sources'][number] | undefined;
      if (existingSources.length > 0) {
        const only = existingSources[0];
        const isManagedAttachment =
          existingSources.length === 1 &&
          only !== undefined &&
          only.id === WORKSPACE_REPOSITORY_SOURCE_ID &&
          only.kind === 'git' &&
          only.status === 'active' &&
          only.access === 'read-write' &&
          only.sensitivity === 'public' &&
          !only.vaultGrantRef &&
          only.allowedSlotKinds.includes('worktree') &&
          only.repository?.role === 'primary' &&
          only.repository.worktreeMode === 'public-readonly' &&
          only.locator.kind === 'git' &&
          publicWorkspaceRepositoryUrl(only.locator.url) === only.locator.url &&
          only.locator.commit.length === 40;
        if (!isManagedAttachment || only.locator.kind !== 'git' || only.locator.url !== input.url) {
          throw refusal('conflict', 'workspace-repository-supply-unavailable', 'execute');
        }
        if (!changedRepositoryFields(only, input).length) {
          checkConfigReadSet(
            input.expectedReadSet,
            currentConfigReadSet(wsSql, ctx.coreTx, dsKey, currentHead, grant.generationDigest)
          );
          return;
        }
        existingAttached = only;
      }

      const displayName = input.url.split('/').at(-1)!.slice(0, -4);
      const repository = {
        role: 'primary' as const,
        worktreeMode: 'public-readonly' as const,
        ...(input.branch ? { defaultBranch: input.branch } : {}),
      };
      const nextSource: WorkspaceDataSourcesConfigV2['sources'][number] = existingAttached
        ? {
            ...existingAttached,
            locator: { kind: 'git', url: input.url, commit: input.commit },
            repository,
          }
        : {
            id: WORKSPACE_REPOSITORY_SOURCE_ID,
            kind: 'git',
            displayName,
            locator: { kind: 'git', url: input.url, commit: input.commit },
            access: 'read-write',
            sensitivity: 'public',
            allowedSlotKinds: ['worktree'],
            status: 'active',
            repository,
            requiredFeatures: [],
          };
      const nextDoc = WorkspaceDataSourcesConfigV2Schema.parse({
        schemaVersion: 2,
        ...(currentHead.document.requiredFeatures
          ? { requiredFeatures: currentHead.document.requiredFeatures }
          : {}),
        ...(currentHead.document.extensions ? { extensions: currentHead.document.extensions } : {}),
        sources: [nextSource],
      });

      const changedFields = existingAttached
        ? changedRepositoryFields(existingAttached, input)
        : ['id', 'kind', 'locator', 'access', 'sensitivity', 'allowedSlotKinds', 'status'];
      const decisionId = allocateEntityId('pd');
      publishConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
        key: dsKey,
        expectedReadSet: input.expectedReadSet,
        resolvedDependencies: [],
        document: nextDoc,
        proposer: { kind: 'user', id: input.caller.userId },
        reason: existingAttached
          ? `Refresh Workspace repository ${changedFields.join(', ')} at ${input.commit}`
          : `Attach Workspace repository at ${input.commit}`,
        recordDecision: () => {
          const audit = prepareAuditEvent({
            workspaceId: input.workspaceId,
            category: 'system',
            action: 'data_source_catalog.authority.update',
            actor: { kind: 'user', id: input.caller.userId },
            ...(input.authentication
              ? {
                  authentication: input.authentication as Parameters<
                    typeof prepareAuditEvent
                  >[0]['authentication'],
                }
              : {}),
            resource: `data-source-catalog:${WORKSPACE_REPOSITORY_SOURCE_ID}`,
            outcome: 'succeeded',
            severity: 'info',
            permissionDecisionId: decisionId,
            summary: `Workspace data source catalog authority changed for ${WORKSPACE_REPOSITORY_SOURCE_ID}: ${changedFields.join(', ')}. Public commit: ${input.commit}.`,
          });
          appendAuditEvent(ctx.tx, audit);
          recordProductPermissionDecisionInTx(ctx.tx, {
            ownerScope: 'workspace',
            workspaceId: input.workspaceId,
            decision: {
              decisionId,
              action: 'workspace.configure',
              result: 'allow',
              reasonCode: 'granted',
              policyEngineVersion: 'nanocore-policy:v1',
              policySnapshotId: grant.policySnapshotId,
              ...(grant.evaluatedRules !== undefined
                ? { evaluatedRules: grant.evaluatedRules }
                : {}),
              subjectSummary: { principal: { kind: 'human', id: input.caller.userId } },
              resourceSummary: {
                kind: 'config',
                scope: 'workspace',
                workspaceId: input.workspaceId,
                configKind: 'workspace.data-sources',
              },
              contextSummary: {
                operation: 'workspace.repository-supply',
                repositoryUrl: input.url,
                commit: input.commit,
                targetGeneration: grant.generationDigest,
              },
              enforcementPoint: 'workspace.repository-supply@decide',
              auditEventId: audit.id,
              now: ctx.now,
            },
          });
          return { decisionId, auditEventId: audit.id };
        },
        publishedAt: ctx.now,
        targetGeneration: grant.generationDigest,
        requestKey: `workspace.repository-supply:${input.workspaceId}:${decisionId}`,
        inputHash: sha256CanonicalJson({
          workspaceId: input.workspaceId,
          url: input.url,
          commit: input.commit,
          ...(input.branch ? { branch: input.branch } : {}),
        }),
      });
    },
  },

  publishKnowledgeMounts: {
    kind: 'write',
    op: 'workspace.knowledge-mounts.publish',
    families: ['workspace'],
    readsCore: true,
    validateInput: (payload: unknown) => {
      const record = payload as {
        readonly caller?: unknown;
        readonly expectedReadSet?: unknown;
        readonly policyActor?: unknown;
        readonly actor?: unknown;
        readonly workspaceId?: unknown;
        readonly knowledgeBaseId?: unknown;
        readonly requestId?: unknown;
        readonly mode?: unknown;
        readonly mounts?: unknown;
        readonly dataRoot?: unknown;
      } | null;
      const caller = parseStorageCaller(record?.caller);
      const parsed = z
        .strictObject({
          policyActor: StoragePolicyActorSchema.optional(),
          actor: z
            .strictObject({
              kind: z.enum(['user', 'agent', 'system', 'integration', 'automation']),
              id: z.string().min(1),
              responsibleUserId: z.string().nullable().optional(),
            })
            .optional(),
          workspaceId: WorkspaceIdSchema,
          expectedReadSet: ExistingConfigReadSetSchema,
          knowledgeBaseId: KnowledgeBaseIdSchema,
          requestId: RequestIdSchema,
          mode: z.enum(['import', 'rollback']),
          mounts: KnowledgeMountsSchema.nullable(),
          dataRoot: z.string().min(1).optional(),
        })
        .safeParse({
          ...(record?.policyActor !== undefined ? { policyActor: record.policyActor } : {}),
          ...(record?.actor !== undefined ? { actor: record.actor } : {}),
          workspaceId: record?.workspaceId,
          expectedReadSet: record?.expectedReadSet,
          knowledgeBaseId: record?.knowledgeBaseId,
          requestId: record?.requestId,
          mode: record?.mode,
          mounts: record?.mounts,
          ...(record?.dataRoot !== undefined ? { dataRoot: record.dataRoot } : {}),
        });
      if (!parsed.success) {
        throw refusal('invalid_request', 'workspace-knowledge-mounts-input', 'validate');
      }
      return { caller, ...parsed.data };
    },
    bindSubject: (input: { readonly workspaceId: string }) => `workspace:${input.workspaceId}`,
    authorize: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly policyActor?: StoragePolicyActor | undefined;
        readonly workspaceId: string;
      }
    ) => {
      const authority = authorizeWorkspaceMutationInTx(ctx, {
        workspaceId: input.workspaceId,
        caller: input.caller,
        action: 'knowledge.write',
        ...(input.policyActor !== undefined ? { actor: input.policyActor } : {}),
      });
      return { allowed: true as const, grant: authority };
    },
    effects: () => [],
    validateOutput: (value: unknown) =>
      z
        .strictObject({
          revisionId: z.string().min(1),
          documentDigest: z.string().min(1),
          document: WorkspaceSettingsConfigV2Schema,
        })
        .parse(value),
    answer: {
      requested: (_ctx, input: { readonly workspaceId: string }) => input.workspaceId,
      key: (_result, input: { readonly workspaceId: string }) => input.workspaceId,
      project: (tx, input: { readonly workspaceId: string }) => {
        const wsSql = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.get<T>(sql, ...params),
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            tx.all<T>(sql, ...params),
          run: () => {
            throw new Error('Read-only transaction.');
          },
        };
        const head = readConfigHeadInTx(wsSql, workspaceSettingsKindDescriptor, {
          scopeKind: 'workspace',
          ownerId: input.workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        });
        if (!head || head.removed || !head.document) {
          throw refusal('recovery_required', 'workspace-knowledge-mounts-project', 'project');
        }
        return {
          revisionId: head.revisionId,
          documentDigest: head.documentDigest,
          document: head.document,
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (
      ctx,
      input: {
        readonly caller: StorageCaller;
        readonly policyActor?: StoragePolicyActor | undefined;
        readonly actor?: ActorRef | undefined;
        readonly expectedReadSet: z.output<typeof ExistingConfigReadSetSchema>;
        readonly workspaceId: string;
        readonly knowledgeBaseId: string;
        readonly requestId: string;
        readonly mode: 'import' | 'rollback';
        readonly mounts: z.output<typeof KnowledgeMountsSchema> | null;
        readonly dataRoot?: string | undefined;
      },
      grant: WorkspaceMutationAuthorityResult
    ): void => {
      const dataRoot = ctx.dataRoot ?? input.dataRoot;
      const rootAuthority = dataRoot ? classifyDataRootConfigAuthority(dataRoot) : 's2-sqlite';
      if (rootAuthority !== 's2-sqlite') {
        throw refusal(
          'unconverted_root_requires_stopped_conversion',
          'workspace-knowledge-mounts-earlier-release',
          'execute'
        );
      }
      const wsSql = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          ctx.tx.get<T>(sql, ...params),
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          ctx.tx.all<T>(sql, ...params),
        run: (sql: string, ...params: unknown[]) => ({
          changes: ctx.tx.run(sql, ...params).changes,
        }),
      };
      const settingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: input.workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const currentHead = readConfigHeadInTx(wsSql, workspaceSettingsKindDescriptor, settingsKey);
      if (!currentHead || currentHead.removed || !currentHead.document) {
        throw refusal('recovery_required', 'workspace-knowledge-mounts-head', 'execute');
      }
      if (input.mode === 'import') {
        const expectedCreation = creationManagedKnowledgeMount(input.knowledgeBaseId);
        const existingMounts = currentHead.document.knowledgeMounts;
        if (
          existingMounts !== undefined &&
          !isDeepStrictEqual(existingMounts, [expectedCreation])
        ) {
          throw refusal('conflict', 'workspace-knowledge-mounts-custom', 'execute');
        }
        if (
          !input.mounts ||
          input.mounts.some((mount) => mount.knowledgeBaseId !== input.knowledgeBaseId)
        ) {
          throw refusal('invalid_request', 'workspace-knowledge-mounts-kb', 'execute');
        }
      }
      const { knowledgeMounts: _prevMounts, ...baseSettings } = currentHead.document;
      const nextSettingsDoc = WorkspaceSettingsConfigV2Schema.parse({
        ...baseSettings,
        ...(input.mounts !== null ? { knowledgeMounts: input.mounts } : {}),
      });
      const actorRef: ActorRef =
        input.actor ??
        (input.caller.kind === 'user'
          ? { kind: 'user', id: input.caller.userId }
          : { kind: 'system', id: 'nanocore', responsibleUserId: null });
      const decisionId = allocateEntityId('pd');
      publishConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
        key: settingsKey,
        expectedReadSet: input.expectedReadSet,
        resolvedDependencies: currentConfigReadSet(
          wsSql,
          ctx.coreTx,
          settingsKey,
          currentHead,
          grant.generationDigest
        ).dependencies,
        document: nextSettingsDoc,
        proposer: actorRef,
        reason:
          input.mode === 'import'
            ? 'Update Workspace Knowledge mounts during package import'
            : 'Restore Workspace Knowledge mounts after aborted package import',
        recordDecision: () => {
          const audit = prepareAuditEvent({
            workspaceId: input.workspaceId,
            category: 'knowledge',
            action:
              input.mode === 'import'
                ? 'workspace.knowledge-mounts.import'
                : 'workspace.knowledge-mounts.rollback',
            actor: actorRef,
            requestId: input.requestId,
            outcome: 'succeeded',
            resource: `workspace:${input.workspaceId}`,
            severity: 'info',
            permissionDecisionId: decisionId,
            summary:
              input.mode === 'import'
                ? 'Updated Workspace Knowledge mounts for package import.'
                : 'Restored prior Workspace Knowledge mounts after aborted package import.',
          });
          appendAuditEvent(ctx.tx, audit);
          recordProductPermissionDecisionInTx(ctx.tx, {
            ownerScope: 'workspace',
            workspaceId: input.workspaceId,
            decision: {
              decisionId,
              action: 'knowledge.write',
              result: 'allow',
              reasonCode: 'granted',
              policyEngineVersion: 'nanocore-policy:v1',
              policySnapshotId: grant.policySnapshotId,
              ...(grant.evaluatedRules !== undefined
                ? { evaluatedRules: grant.evaluatedRules }
                : {}),
              subjectSummary: {
                principal:
                  actorRef.kind === 'user'
                    ? { kind: 'human', id: actorRef.id }
                    : { kind: actorRef.kind, id: actorRef.id },
              },
              resourceSummary: {
                kind: 'config',
                scope: 'workspace',
                workspaceId: input.workspaceId,
                configKind: 'workspace.settings',
              },
              contextSummary: {
                operation: 'knowledge.package.import',
                requestId: input.requestId,
                mode: input.mode,
                targetGeneration: grant.generationDigest,
              },
              enforcementPoint: 'knowledge.package.import@decide',
              auditEventId: audit.id,
              now: ctx.now,
            },
          });
          return { decisionId, auditEventId: audit.id };
        },
        publishedAt: ctx.now,
        targetGeneration: grant.generationDigest,
        requestKey: `knowledge.package.import:${input.workspaceId}:${input.requestId}:${input.mode}:${decisionId}`,
        inputHash: sha256CanonicalJson({
          workspaceId: input.workspaceId,
          mode: input.mode,
          mounts: input.mounts,
        }),
      });
    },
  },
});

const WORKSPACE_REPOSITORY_SOURCE_ID = 'workspace-repository';

/** What a refresh changes in the saved repository; nothing when it names the same commit and branch. */
export function changedRepositoryFields(
  { locator, repository }: WorkspaceDataSourcesConfigV2['sources'][number],
  next: { readonly commit: string; readonly branch?: string | undefined }
): ('locator' | 'branch')[] {
  return [
    ...(locator.kind === 'git' && locator.commit === next.commit ? [] : (['locator'] as const)),
    ...(repository?.defaultBranch === next.branch ? [] : (['branch'] as const)),
  ];
}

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

const GoneWorkspaceSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
});
const GoneWorkspacesSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceIds: z.array(WorkspaceIdSchema),
});
const goneWorkspaceKey = (workspaceId: string) => `storage.workspace-gone:${workspaceId}`;

function authorizeCore(_ctx: unknown, { caller }: { readonly caller: StorageCaller }) {
  return caller.kind === 'core'
    ? { allowed: true as const, grant: null }
    : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
}

const DailyWorkspaceBackupSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  backupId: WorkspaceBackupIdSchema,
  manifestDigest: z.string().min(1),
  capturedRevision: z.number().int().positive(),
  lostWorkerFiles: z.number().int().nonnegative(),
});

const WorkspaceBackupCaptureReceiptSchema = WorkspaceBackupCaptureLookupSchema.extend({
  manifestDigest: SealedBackupDigestSchema,
  capturedRevision: z.number().int().positive(),
  lostWorkerFiles: z.number().int().nonnegative(),
});

/** What the Audit, which is the list of backups, says of a new one. */
const sealedBackupSummary = (
  name: string,
  {
    backupId,
    manifestDigest,
    lostWorkerFiles,
  }: {
    readonly backupId: string;
    readonly manifestDigest: string;
    readonly lostWorkerFiles: number;
  }
) =>
  ({
    severity: lostWorkerFiles > 0 ? 'warning' : 'info',
    summary: [
      `${name} ${backupId} sealed (${manifestDigest}).`,
      ...(lostWorkerFiles > 0
        ? [
            `Files of finished Workers that were already missing or damaged: ${lostWorkerFiles}. workspace.backup-verify names them.`,
          ]
        : []),
    ].join(' '),
  }) as const;

const WorkspaceExportRecordPayloadSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  exportId: WorkspaceExportIdSchema,
});

const WorkspaceExportRecordAccountingPayloadSchema = WorkspaceExportRecordPayloadSchema.extend({
  requestId: RequestIdSchema,
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});

const WorkspaceExportRecordSchema = z.strictObject({
  callId: z.string().min(1),
  exportId: WorkspaceExportIdSchema,
  /** Who asked for the export. Nobody else gets it. */
  userId: z.string().min(1),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
});
type WorkspaceExportRecord = z.output<typeof WorkspaceExportRecordSchema>;

/** Only a person who administers this deployment gets a whole Workspace. */
function authorizeExport(
  { coreTx }: StorageReadContext,
  { caller, workspaceId }: { readonly caller: StorageCaller; readonly workspaceId: string },
  states: readonly CoreWorkspaceRegistryRecord['lifecycleState'][]
) {
  if (!coreTx) return { allowed: false as const, refusal: 'recovery_required' as const };
  const state = readRegistryRow(coreTx, workspaceId)?.lifecycle_state;
  return caller.kind === 'user' &&
    caller.isDeploymentAdministrator &&
    isCanonicalUserActiveInTx(coreTx, caller.userId) &&
    state !== undefined &&
    states.includes(state)
    ? { allowed: true as const, grant: { caller } }
    : { allowed: false as const, refusal: WORKSPACE_ACCESS_DENIED.code };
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

function readExportAccountingInTx(
  tx: StorageReadTx,
  input: { readonly workspaceId: string; readonly exportId: string }
): WorkspaceExportRecord | null {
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
  const userId = rows[0]!.responsible_user_id;
  if (!userId) return null;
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
      row.responsible_user_id !== userId ||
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
  return { callId, exportId: input.exportId, userId, fileCount, totalBytes };
}

/** Storage operation bundles that Workspace registers in the storage worker. */
export const workspaceStorageBundles: readonly SealedStorageOperationBundle[] = [
  workspaceTargetOperations,
  workspaceStorageOperations,
];
