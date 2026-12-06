import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import { createZstdCompress } from 'node:zlib';
import {
  LightAppAdmittedSchemaSchema,
  type WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS,
  type WorkspaceBlocker,
  WorkspaceBlockerSchema,
  type WorkspaceFreezeRefusal,
  WorkspaceSnapshotReportSchema,
} from '@openkit/app-api-schemas';
import {
  AgentSessionSchema,
  AgentSessionStatusSchema,
  allocateEntityId,
  isEntityId,
  readRetainedV1,
  SEALED_TURN_TERMINALS,
  TurnSchema,
  TurnStatusSchema,
} from '@openkit/protocol';
import type { StorageContent } from '@openkit/storage';
import {
  assertCanonicalRegularFile,
  copyFileForCut,
  copyVerifiedFile as copyStorageFile,
  ensureCanonicalDirectory,
  materializeWorkspaceBackupInventory,
  publishCanonicalPath,
  publishDurableFile,
  removePrivateTree,
  retireWorkspaceSnapshotBytes,
  syncCanonicalDirectory,
  syncCanonicalTree,
} from '@openkit/storage';
import Database from 'better-sqlite3';
import {
  DeploymentAdminRequiredError,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { isThreadIdVisible } from '../auth/thread-visibility.js';
import { acquireDataRootLock, type DataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { isScopeAdmitted, refuseScope, scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { listWorkspaceCapabilityCalls } from '../capability/usage-ledger.js';
import { readDefaultKnowledgeBaseId, readKnowledgeMounts } from '../config/knowledge-base.js';
import { BootConfigError } from '../config/mode.js';
import {
  collectionTableName,
  fieldColumnName,
  quoteIdent,
  sqliteTypeForField,
} from '../generative-kernel/native.js';
import {
  assertSnapshotIntegrity,
  readLightAppSnapshot,
  readLightAppSnapshots,
} from '../generative-kernel/snapshots.js';
import { readWorkspaceNotebookSelection } from '../knowledge/notebook-workspace-selection.js';
import { readSourcePointers } from '../knowledge/source-pointers.js';
import type { FsStore } from '../lib/store.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { type AdmittedOperationContext, publicOperationActor } from '../operation-contract.js';
import { OperationError, projectOperationError } from '../operation-error.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { readExecutionJournalRoot } from '../runtime/execution-journal.js';
import { readPendingRequest } from '../runtime/pending-requests.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import { hasWorkspaceMcpData, quiesceWorkspaceMcpData } from '../runtime/worker-mcp-capture.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-bindings.js';
import {
  listWorkspaceApplyPlans,
  StoredWorkspaceApplyPlanV1Schema,
} from '../runtime/workspace-apply-plans.js';
import { listWorkspaceApplyResults } from '../runtime/workspace-apply-results.js';
import { getWorkspaceSyncReview } from '../runtime/workspace-sync-records.js';
import { listWorkspaceDeletionHoldRecordIds } from '../workspace-deletion-evidence.js';
import {
  isTerminalWorkspaceDeletionRequest,
  listWorkspaceDeletionRequests,
} from '../workspace-deletion-request.js';
import { assertAppDefinitionMatches } from './app-db.js';
import {
  FileAdmissionError,
  type FileStorageReservation,
  type FileWriteCapacity,
} from './artifacts/file-admission.js';
import {
  closeWorkspaceProductReadHandles,
  getWorkspaceProductReadHandle,
  openControlStoreProductReadHandle,
} from './control-store-product-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
  type WorkspaceFreezeAdmission,
  type WorkspaceFrozenAdmission,
} from './control-store-worker-client.js';
import {
  DATA_ROOT_BACKUP_MANIFEST_FILE,
  inventoryRegularFiles,
  verifyDataRootBackupManifest,
} from './data-root-backup.js';
import type { CoreDb } from './db.js';
import {
  assertCurrentServerOwnerConnection,
  bindCoreSqlite,
  bindWorkspaceSqlite,
  inspectServerOwnerFile,
  openExistingCoreDbWithIntegrityCheck,
  openServerOwnerReadConnection,
  openWorkspaceReadDb,
  readWorkspaceLifecycleAtRoot,
  withStoppedServerOwnerReadConnection,
} from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath, workspaceFileDbPath } from './fs-layout.js';
import { assertNativeBaseline, assertSupportedNativeLedger } from './migrate.js';
import { readAdmittedNanoHostAttempt } from './nanohost-recovery-native.js';
import {
  exportRecurringPortableHistory,
  RECURRING_PORTABLE_FEATURE,
  RECURRING_PORTABLE_PATHS,
  readRecurringPortableCoreCut,
  readRecurringPortableFiles,
  validateRecurringPortableHistory,
} from './recurring-portable-history.js';
import { RecurringOccurrenceSchema, readRecurringOccurrence } from './recurring-records.js';
import { assertWorkspaceArchiveFilePath, workspaceArchiveHeader } from './workspace-archive.js';
import type {
  SnapshotSource,
  WorkspaceBackupCoverage,
  WorkspaceBackupManifest,
  WorkspaceBackupVerificationInput,
} from './workspace-backup-bundle.js';
import {
  assertWorkspaceBackupRequiredFeatures,
  parseWorkspaceBackupManifest,
  readWorkspaceSnapshotMetadata,
  WorkspaceBackupBundleError,
  withVerifiedWorkspaceBackupBundle,
  withVerifiedWorkspaceSnapshotSource,
} from './workspace-backup-bundle.js';
import { completeCapture, inspectCapture, protectCapture } from './workspace-capture-protection.js';
import { loadWorkspace, nativeProductScope, readNativeProduct } from './workspace-file-records.js';
import {
  WorkspaceRecoveryError,
  type WorkspaceRecoveryErrorCode,
} from './workspace-recovery-error.js';
import {
  bindWorkspaceCapturePinOwner,
  captureRecoveryOrigin,
  listRecoveryExecutions,
  openRecoveryDatabase,
  prepareRecoveryExecution,
  publishRecoveryProof,
  type RecoveryExecution,
  type RecoveryProof,
  readRecoveryExecution,
  readWorkspaceRecoveryProof,
  recoveryReport,
  refuseRecovery as refuse,
  resumeWorkspaceCaptureOwner,
  unresolvedRecoveryExecutions,
  workspaceRecoveryPredecessorRoot,
} from './workspace-recovery-journal.js';

/** The backup-directory branch requires verification by the implementation, not the caller. */
export type WorkspaceBackupSource =
  | {
      readonly kind: 'live-workspace';
      readonly dataRoot: string;
      readonly coreDb: CoreDb;
      readonly store: FsStore;
      /** Borrows the caller's exact current fence for a fresh manual backup; capture never releases it. */
      readonly freezeOwner?: WorkspaceFrozenAdmission;
      readonly deletionRequest?: import('../workspace-deletion-request.js').WorkspaceDeletionRequestRecord;
      /** Existing administrator facts for live MOVE's native source Core stage; backups carry no new grant. */
      readonly actor?: import('../auth/identity.js').Actor;
      readonly currentAuthority?: () => void;
      readonly canReadThread?: (threadId: string) => boolean;
    }
  | { readonly kind: 'stopped-data-root'; readonly dataRoot: string }
  | { readonly kind: 'data-root-backup'; readonly backupRoot: string };

/** Retains the parent backup's actual guarantee, including crash-consistent hot capture. */
export type WorkspaceBackupSourceReport =
  | { readonly kind: 'live-workspace' }
  | { readonly kind: 'stopped-data-root' }
  | {
      readonly kind: 'data-root-backup';
      readonly dataRootBackupId: string;
      readonly consistency: 'clean' | 'crash-consistent';
    };

/** Path-free capture facts; physical consistency never proves external effect completion. */
export interface WorkspaceBackupReport {
  readonly backupId: string;
  readonly workspaceId: string;
  readonly sourceDeploymentId: string;
  readonly knowledgeBaseIds: readonly string[];
  readonly capturedRevision: number;
  readonly manifestDigest: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly coverage: WorkspaceBackupCoverage;
  /** Present on capture; a standalone bundle need not retain its parent-directory provenance. */
  readonly source?: WorkspaceBackupSourceReport;
  readonly interruptedTurnIds: readonly string[];
  readonly unknownEffectTurnIds: readonly string[];
}

/**
 * Reads authoritative target obstruction without writes, asynchronous work or private-count disclosure.
 * Existing deletion consults only capture protection here; its owner retains other deletion decisions.
 */
export function readBlockers(input: {
  readonly coreDb: CoreDb;
  readonly store: FsStore;
  readonly workspaceId: string;
  readonly operation?: WorkspaceFreezeRefusal['operation'];
  readonly deletionRequest?: import('../workspace-deletion-request.js').WorkspaceDeletionRequestRecord;
  readonly canReadThread?: (threadId: string) => boolean;
}): readonly WorkspaceBlocker[] {
  try {
    input.store.getWorkspace(input.workspaceId);
  } catch {
    return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
  }
  return readWorkspaceBlockerFacts(input);
}

function readNativeWorkspaceObstructions(
  core: CoreDb,
  workspaceId: string,
  requirePurged: boolean
) {
  const result = getControlStoreWorkerClient().readAdmittedNanoHost(core.dataRoot, (sqlite) =>
    sqlite.transaction(() => {
      const sessionIds = sqlite
        .prepare(
          "SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id=? AND (state<>'cleaned' OR physical_cleaned_at IS NULL)"
        )
        .pluck()
        .all(workspaceId) as string[];
      const sessions = sessionIds.map((id) => {
        const row = getWorkerBackendSession({ sqlite }, id);
        if (!row) throw new Error('Missing physical session authority.');
        return row;
      });
      const storage = (
        sqlite
          .prepare(
            requirePurged
              ? "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id=? AND state<>'purged'"
              : "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id=? AND state NOT IN ('idle','purged')"
          )
          .pluck()
          .all(workspaceId) as string[]
      ).map((storageRef) => {
        const binding = getWorkerStorageBinding({ sqlite }, { storageRef });
        if (!binding) throw new Error('Missing storage authority.');
        return binding;
      });
      const bindings = sqlite
        .prepare(
          'SELECT schema_version AS schemaVersion,agent_session_id AS id,thread_id AS threadId FROM agent_session_runtime_bindings WHERE workspace_id=?'
        )
        .all(workspaceId) as { schemaVersion: number; id: string; threadId: string }[];
      for (const row of bindings) readRetainedV1(row, () => undefined);
      // A terminal Core row alone does not prove release of a submitted Native placement.
      const unproved = (
        core.sqlite
          .prepare(
            `SELECT attempt_id FROM scheduler_execution_attempts WHERE workspace_id=?
             AND phase='closed' AND disposition <> 'not_accepted'`
          )
          .pluck()
          .all(workspaceId) as string[]
      ).some((id) => {
        const attempt = requireSchedulerExecutionAttempt(core, id);
        if (attempt.backendId !== 'nanohost') return false;
        const { session } = readAdmittedNanoHostAttempt(core, sqlite, attempt);
        return (
          session.state !== 'cleaned' ||
          session.physicalCleanedAt === null ||
          session.workspaceHandoffState !== 'complete'
        );
      });
      return { sessions, storage, bindings, unproved };
    })()
  );
  if (result.state !== 'ready')
    throw new Error('NanoHost Workspace cleanup evidence is unavailable.');
  return result.value;
}

/** Reads the same obstruction facts for an exact selected recovery, without granting serving admission. */
export function readWorkspaceRecoveryBlockers(
  input: Parameters<typeof readBlockers>[0],
  selected:
    | RecoveryExecution
    | { readonly captureId: string }
    | {
        readonly deletionRequest: import('../workspace-deletion-request.js').WorkspaceDeletionRequestRecord;
        readonly admission?: RecoveryExecution;
      }
): readonly WorkspaceBlocker[] {
  if ('deletionRequest' in selected) {
    const { coreDb, workspaceId } = input;
    const deletion = selected.deletionRequest;
    const actual = listWorkspaceDeletionRequests(coreDb.dataRoot, workspaceId).find(
      (row) => row.requestId === deletion.requestId
    );
    const registry = coreDb.sqlite
      .prepare('SELECT owner_user_id,status,revision FROM workspace_registry WHERE workspace_id=?')
      .get(workspaceId) as { owner_user_id: string; status: string; revision: number } | undefined;
    if (
      !actual ||
      !isDeepStrictEqual(actual, deletion) ||
      !['deleted', 'cleaned'].includes(deletion.phase) ||
      !deletion.recoveryBackupId ||
      !deletion.closureDigest ||
      registry?.owner_user_id !== deletion.originalOwnerUserId ||
      !['deleted', 'active'].includes(registry.status) ||
      (registry.status === 'deleted' &&
        registry.revision !== deletion.expectedRegistryRevision + 2) ||
      (selected.admission &&
        (selected.admission.workspace_id !== workspaceId ||
          selected.admission.backup_id !== deletion.recoveryBackupId ||
          selected.admission.proof.capture.manifestDigest !==
            deletion.recoveryBackupManifestDigest ||
          !isDeepStrictEqual(
            readRecoveryExecution(coreDb, selected.admission.admission_id),
            selected.admission
          )))
    )
      return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
    if (existsSync(join(coreDb.dataRoot, 'workspaces', workspaceId)))
      return readWorkspaceBlockerFacts(input, selected.admission);
    if (
      registry.status !== 'deleted' ||
      unresolvedRecoveryExecutions(coreDb, workspaceId).some(
        (row) => row.admission_id !== selected.admission?.admission_id
      ) ||
      (captureWorkerActive?.dataRoot === resolve(coreDb.dataRoot) &&
        captureWorkerActive.workspaceId === workspaceId)
    )
      return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
    // Absence is permitted only by the exact terminal deletion above. Surviving Core writers still block.
    for (const sql of [
      "SELECT 1 FROM scheduler_execution_attempts WHERE workspace_id=? AND phase<>'closed' LIMIT 1",
      "SELECT 1 FROM scheduler_admission_entries WHERE workspace_id=? AND status IN ('queued','denied') LIMIT 1",
    ])
      if (coreDb.sqlite.prepare(sql).get(workspaceId))
        return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
    try {
      const native = readNativeWorkspaceObstructions(coreDb, workspaceId, true);
      if (
        native.unproved ||
        native.sessions.length ||
        native.storage.length ||
        native.bindings.length
      )
        return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
      return [];
    } catch {
      return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
    }
  }
  const captureId = 'captureId' in selected ? selected.captureId : undefined;
  const current = readRecoveryExecution(
    input.coreDb,
    'captureId' in selected ? selected.captureId : selected.admission_id
  );
  const refusal = scopeAdmissionFailures(input.coreDb.dataRoot).find(
    (failure) =>
      failure.scope === 'workspace' && failure.id === input.workspaceId && failure.check !== 'index'
  );
  if (
    (refusal !== undefined && refusal.check !== 'recovery') ||
    (!captureId && !refusal) ||
    (!('captureId' in selected) &&
      (selected.workspace_id !== input.workspaceId || !isDeepStrictEqual(current, selected))) ||
    (captureId &&
      current &&
      (current.workspace_id !== input.workspaceId ||
        current.backup_id !== captureId ||
        !['capture', 'move-out'].includes(current.proof.input.command)))
  )
    return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
  if (
    captureWorkerActive?.dataRoot === resolve(input.coreDb.dataRoot) &&
    captureWorkerActive.workspaceId === input.workspaceId
  )
    return [
      {
        kind: 'snapshot',
        reason: 'pending-publication',
        reference: { backupId: captureWorkerActive.captureId },
        actions: [],
      },
    ];
  // An unpublished MOVE target has no registered runtime authority. Retained Core
  // ownership still excludes every competing unfinished request before candidate close.
  if (
    current?.proof.input.command === 'move-in' &&
    !existsSync(join(input.coreDb.dataRoot, 'workspaces', input.workspaceId)) &&
    !input.coreDb.sqlite
      .prepare('SELECT 1 FROM workspace_registry WHERE workspace_id=?')
      .get(input.workspaceId)
  ) {
    if (
      unresolvedRecoveryExecutions(input.coreDb, input.workspaceId).some(
        (row) => row.admission_id !== current.admission_id
      )
    )
      return [{ kind: 'unavailable', reason: 'unavailable', actions: [] }];
    return [];
  }
  return readWorkspaceBlockerFacts(input, current, captureId);
}

/** One authoritative census serves ordinary and exact-recovery lifecycle inspection. */
function readWorkspaceBlockerFacts(
  input: Parameters<typeof readBlockers>[0],
  selected?: RecoveryExecution,
  captureId?: string
): readonly WorkspaceBlocker[] {
  const blockers: WorkspaceBlocker[] = [];
  let unavailable = false;
  const add = (blocker: WorkspaceBlocker, threadId?: string) => {
    if (threadId && input.canReadThread && !input.canReadThread(threadId)) unavailable = true;
    else blockers.push(WorkspaceBlockerSchema.parse(blocker));
  };
  try {
    const { coreDb, workspaceId } = input;
    if (input.deletionRequest) {
      const request = input.deletionRequest;
      const actual = listWorkspaceDeletionRequests(coreDb.dataRoot, workspaceId).find(
        (row) => row.requestId === request.requestId
      );
      const registry = coreDb.sqlite
        .prepare(
          'SELECT owner_user_id,status,revision FROM workspace_registry WHERE workspace_id=?'
        )
        .get(workspaceId) as
        | { owner_user_id: string; status: string; revision: number }
        | undefined;
      if (
        !actual ||
        !isDeepStrictEqual(actual, request) ||
        !['requested', 'fenced'].includes(request.phase) ||
        registry?.owner_user_id !== request.originalOwnerUserId ||
        !(
          (registry.status === 'active' &&
            registry.revision === request.expectedRegistryRevision) ||
          (request.phase === 'fenced' &&
            request.recoveryBackupManifestDigest !== null &&
            registry.status === 'deleting' &&
            registry.revision === request.expectedRegistryRevision + 1)
        )
      )
        throw new Error('Deletion capture source changed.');
    }
    if (!isEntityId('ws', workspaceId)) throw new Error('Invalid Workspace scope.');
    const canonical = join(coreDb.dataRoot, 'workspaces', workspaceId);
    const root =
      selected?.proof.input.command === 'restore' && !existsSync(canonical)
        ? workspaceRecoveryPredecessorRoot(selected)
        : canonical;
    const reader = getWorkspaceProductReadHandle(
      root === canonical
        ? workspaceDbPath(coreDb.dataRoot, workspaceId)
        : join(root, 'db/workspace.sqlite'),
      {
        kind: 'workspace',
        workspaceId,
      }
    );
    const db = reader.sqlite;
    const targetDb = bindWorkspaceSqlite(db, coreDb.dataRoot, workspaceId);
    const ids = (sql: string): string[] => db.prepare(sql).pluck().all(workspaceId) as string[];
    const coreIds = (sql: string): string[] =>
      coreDb.sqlite.prepare(sql).pluck().all(workspaceId) as string[];
    if (captureId && !inspectCapture(targetDb, workspaceId, captureId))
      throw new Error('Missing selected capture authority.');
    const addCaptureBlockers = () => {
      for (const id of ids(
        "SELECT capture_id FROM workspace_capture_records WHERE workspace_id=? AND state NOT IN ('finished','abandoned')"
      )) {
        const capture = inspectCapture(targetDb, workspaceId, id);
        if (!capture) throw new Error('Missing capture authority.');
        if (capture.state === 'active' && id !== captureId)
          add({
            kind: 'snapshot',
            reason: 'pending-publication',
            reference: { backupId: id },
            actions: [],
          });
      }
    };
    if (
      input.operation !== undefined &&
      input.operation !== 'capture' &&
      hasWorkspaceMcpData(coreDb.dataRoot, workspaceId)
    )
      add({
        kind: 'publication',
        reason: 'pending-publication',
        reference: { workspaceId },
        actions: [],
      });
    if (input.operation === 'delete') {
      addCaptureBlockers();
      return blockers;
    }
    if (
      listWorkspaceDeletionRequests(coreDb.dataRoot, workspaceId).some(
        (request) =>
          !isTerminalWorkspaceDeletionRequest(request) &&
          !isDeepStrictEqual(request, input.deletionRequest)
      )
    )
      add({
        kind: 'publication',
        reason: 'pending-publication',
        reference: { workspaceId },
        actions: [],
      });
    const turnActions = (threadId: string, turnId: string): WorkspaceBlocker['actions'] => [
      {
        operationId: 'turn.interrupt',
        input: { workspaceId, threadId, turnId, requestId: randomUUID() },
      },
    ];
    // Sealed history is validated off Main against the private cut. Admission reads
    // active candidates through the existing partial index and addresses only dependencies.
    const turns = new Map<string, ReturnType<typeof TurnSchema.parse> | undefined>();
    const turn = (id: string) => {
      if (!turns.has(id)) {
        const row = reader.get('turn', id);
        turns.set(id, row ? TurnSchema.parse({ ...row.record, items: [] }) : undefined);
      }
      return turns.get(id);
    };
    // Unknown headers cannot prove inactivity. These scalar scans deliberately
    // do not decode sealed history; their retained-header cost remains observable.
    if (
      db
        .prepare(
          `SELECT 1 FROM control_turns WHERE status NOT IN (${TurnStatusSchema.options.map(() => '?').join(',')}) LIMIT 1`
        )
        .get(...TurnStatusSchema.options) ||
      db
        .prepare(
          `SELECT 1 FROM control_agent_sessions WHERE workspace_id=? AND status NOT IN (${AgentSessionStatusSchema.options.map(() => '?').join(',')}) LIMIT 1`
        )
        .get(workspaceId, ...AgentSessionStatusSchema.options) ||
      db
        .prepare(
          // These closed scalar sets are owned by runtime/pending-requests.ts.
          `SELECT 1 FROM pending_requests WHERE workspace_id=? AND
          (claim NOT IN ('unclaimed','claimed','finished') OR state NOT IN ('pending','resolved','ended')
          OR disposition NOT IN ('approved-executed','denied-not-executed','execution-error','outcome-unknown')) LIMIT 1`
        )
        .get(workspaceId) ||
      db
        .prepare(
          `SELECT 1 FROM workspace_apply_plans WHERE workspace_id=? AND approval_state NOT IN (${StoredWorkspaceApplyPlanV1Schema.shape.approvalState.options.map(() => '?').join(',')}) LIMIT 1`
        )
        .get(workspaceId, ...StoredWorkspaceApplyPlanV1Schema.shape.approvalState.options)
    )
      throw new Error('Unsupported current Workspace state.');
    for (const id of db
      .prepare("SELECT id FROM control_turns WHERE status IN ('pending','running')")
      .pluck()
      .all() as string[]) {
      const candidate = turn(id);
      if (!candidate) throw new Error('Missing active Turn authority.');
      add(
        {
          kind: 'turn',
          reason: 'active-work',
          reference: { threadId: candidate.threadId, turnId: candidate.id },
          actions: turnActions(candidate.threadId, candidate.id),
        },
        candidate.threadId
      );
    }
    const native = readNativeWorkspaceObstructions(
      coreDb,
      workspaceId,
      input.operation !== undefined && input.operation !== 'capture'
    );
    const activeAttempts = coreIds(
      "SELECT attempt_id FROM scheduler_execution_attempts WHERE workspace_id=? AND phase<>'closed'"
    );
    for (const id of new Set([
      ...activeAttempts,
      ...native.sessions.map(({ attemptId }) => attemptId),
    ])) {
      const attempt = requireSchedulerExecutionAttempt(coreDb, id);
      add(
        {
          kind: 'worker-attempt',
          reason: attempt.phase === 'closed' ? 'cleanup-unproved' : 'active-work',
          reference: {
            attemptId: id,
            threadId: attempt.threadId,
            turnId: attempt.turnId,
            agentSessionId: attempt.agentSessionId,
          },
          actions:
            attempt.phase !== 'closed' &&
            turn(attempt.turnId) &&
            !SEALED_TURN_TERMINALS[turn(attempt.turnId)!.status]
              ? turnActions(attempt.threadId, attempt.turnId)
              : [{ operationId: 'administration.cleanup-read', input: {} }],
        },
        attempt.threadId
      );
    }
    if (native.unproved && !blockers.some((blocker) => blocker.kind === 'worker-attempt'))
      unavailable = true;
    for (const session of native.sessions)
      add(
        {
          kind: 'worker-residency',
          reason: 'cleanup-unproved',
          reference: { agentSessionId: session.agentSessionId },
          actions: [{ operationId: 'administration.cleanup-read', input: {} }],
        },
        session.threadId ?? undefined
      );
    for (const id of db
      .prepare(
        "SELECT id FROM control_agent_sessions WHERE workspace_id=? AND status IN ('created','initializing','busy')"
      )
      .pluck()
      .all(workspaceId) as string[]) {
      const row = reader.get('agent-session', id);
      if (!row) throw new Error('Missing AgentSession authority.');
      const session = AgentSessionSchema.parse(row.record);
      if (['created', 'initializing', 'busy'].includes(session.status))
        add(
          {
            kind: 'worker-residency',
            reason: 'active-work',
            reference: { agentSessionId: session.id },
            actions: [{ operationId: 'administration.cleanup-read', input: {} }],
          },
          session.threadId ?? undefined
        );
    }
    for (const binding of native.storage)
      add(
        {
          kind: 'worker-residency',
          reason: 'cleanup-unproved',
          reference: { storageRef: binding.storageRef },
          actions: [{ operationId: 'administration.cleanup-read', input: {} }],
        },
        binding.currentThreadId ?? undefined
      );
    for (const row of native.bindings) {
      add(
        {
          kind: 'worker-residency',
          reason: 'cleanup-unproved',
          reference: { agentSessionId: row.id },
          actions: [{ operationId: 'administration.cleanup-read', input: {} }],
        },
        row.threadId
      );
    }
    for (const id of ids(
      "SELECT request_id FROM pending_requests WHERE workspace_id=? AND claim='claimed' AND disposition IS NULL"
    )) {
      const request = readPendingRequest(db, id);
      if (!request) throw new Error('Missing Pending authority.');
      if (request.claim === 'claimed' && request.disposition === null)
        add(
          {
            kind: 'pending-request',
            reason: 'unproved-effect',
            reference: { threadId: request.threadId, pendingRequestId: request.requestId },
            actions: [],
          },
          request.threadId
        );
    }
    const plans = db
      .prepare(`SELECT p.schema_version AS schemaVersion, p.payload_json
      FROM workspace_apply_plans p WHERE p.workspace_id=? AND p.approval_state='approved'
      AND NOT EXISTS (SELECT 1 FROM workspace_apply_results r WHERE r.workspace_id=p.workspace_id
        AND r.review_id=p.review_id AND r.change_set_id=p.change_set_id)`)
      .all(workspaceId) as { schemaVersion: unknown; payload_json: string }[];
    for (const row of plans) {
      const plan = readRetainedV1(row, () =>
        StoredWorkspaceApplyPlanV1Schema.parse(JSON.parse(row.payload_json))
      );
      let threadId: string | undefined;
      if (input.canReadThread) {
        const review = getWorkspaceSyncReview(targetDb, workspaceId, plan.reviewId);
        const artifact = review ? input.store.getArtifact(workspaceId, review.artifactId) : null;
        if (!artifact?.threadId) {
          unavailable = true;
          continue;
        }
        threadId = artifact.threadId;
      }
      add(
        {
          kind: 'synchronization',
          reason: 'unproved-effect',
          reference: { reviewId: plan.reviewId },
          actions: [
            { operationId: 'sync.review-read', input: { workspaceId, reviewId: plan.reviewId } },
          ],
        },
        threadId
      );
    }
    const inertOccurrenceStates = RecurringOccurrenceSchema.shape.state.options.filter(
      (state) => state !== 'recovery_required' && state !== 'admission-accepted'
    );
    for (const row of coreDb.sqlite
      .prepare(
        `SELECT schema_version AS schemaVersion,state,record_json FROM recurring_occurrences WHERE workspace_id=? AND
        (state NOT IN (${inertOccurrenceStates.map(() => '?').join(',')}) OR NOT json_valid(record_json)
        OR json_extract(record_json,'$.state') IS NULL
        OR json_extract(record_json,'$.state') NOT IN (${inertOccurrenceStates.map(() => '?').join(',')}))`
      )
      .all(workspaceId, ...inertOccurrenceStates, ...inertOccurrenceStates) as {
      schemaVersion: number;
      state: string;
      record_json: string;
    }[]) {
      const occurrence = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
      if (row.state !== occurrence.state) throw new Error('Contradictory occurrence state.');
      if (
        occurrence.state === 'recovery_required' ||
        (occurrence.state === 'admission-accepted' &&
          (!occurrence.turnId || !turn(occurrence.turnId)))
      )
        add(
          {
            kind: 'recurring-occurrence',
            reason: 'unproved-effect',
            reference: { occurrenceId: occurrence.id },
            actions: [],
          },
          occurrence.snapshot.threadId
        );
    }
    addCaptureBlockers();
    for (const recovery of listRecoveryExecutions(coreDb, workspaceId, 'prepared')) {
      const id = recovery.admission_id;
      if (selected && isDeepStrictEqual(recovery, selected)) continue;
      if (recovery.state === 'prepared')
        add({
          kind: 'snapshot',
          reason: 'pending-publication',
          reference: id.startsWith('wsbak_') ? { backupId: id } : { recoveryRequestId: id },
          actions: [],
        });
    }
    for (const id of db
      .prepare(
        "SELECT id FROM control_executions e WHERE phase<>'closed' OR EXISTS (SELECT 1 FROM control_execution_steps s WHERE s.execution_id=e.id AND s.state IN ('intent','unknown'))"
      )
      .pluck()
      .all() as string[]) {
      const execution = readExecutionJournalRoot(targetDb, {
        owner: { kind: 'workspace', workspaceId },
        executionId: id,
      });
      if (execution.phase !== 'closed' || execution.openSteps.length) {
        const dependency = turn(execution.workId);
        if (!dependency) unavailable = true;
        else
          add(
            {
              kind: 'publication',
              reason: 'pending-publication',
              reference: { workspaceId },
              actions: [],
            },
            dependency.threadId
          );
      }
    }
    // A running call can outlive its user-visible Turn; unknown historical rows need closed physical proof.
    for (const row of listWorkspaceCapabilityCalls(targetDb, workspaceId, 'unsettled')) {
      if (row.status !== 'running' && row.status !== 'unknown') continue;
      const dependency = row.turnId ? turn(row.turnId) : undefined;
      if (row.status === 'running' || !dependency || !SEALED_TURN_TERMINALS[dependency.status]) {
        if (!dependency) unavailable = true;
        else
          add(
            {
              kind: 'publication',
              reason: 'pending-publication',
              reference: { workspaceId },
              actions: [],
            },
            dependency.threadId
          );
      }
    }
  } catch {
    unavailable = true;
  }
  if (unavailable) blockers.push({ kind: 'unavailable', reason: 'unavailable', actions: [] });
  return blockers;
}

/** Trusted release/capacity policy plus a new or exactly owned output and stable wsbak identity. */
export interface WorkspaceBackupCreateInput extends WorkspaceBackupVerificationInput {
  readonly source: WorkspaceBackupSource;
  readonly workspaceId: string;
  readonly expectedSourceDeploymentId: string;
  readonly backupId: string;
  readonly purpose: 'backup' | 'move';
  /** Trusted maintenance provenance only; public capture operations omit this member. */
  readonly origin?: 'manual' | 'automatic';
}

/** MOVE preparation deliberately carries no transferable seal or moved-out authority. */
export type WorkspaceBackupCreateResult = Readonly<{
  bundleRoot: string;
  manifest: WorkspaceBackupManifest;
  report: WorkspaceBackupReport & { readonly source: WorkspaceBackupSourceReport };
}> &
  (
    | { readonly purpose: 'backup'; readonly disposition: 'sealed' }
    | { readonly purpose: 'move'; readonly disposition: 'prepared' }
  );

/** A request-owned, absent destination on the target filesystem; no registration is changed. */
export interface WorkspaceBackupStageInput extends WorkspaceBackupVerificationInput {
  /** Local pool resolution stays with the one bundle owner, before candidate admission. */
  readonly snapshotSource?: {
    readonly dataRoot: string;
    readonly source: SnapshotSource;
    /** Original-byte acquisition only; Main already holds admission for capture replay. */
    readonly acquireSource?: () => () => void;
  };
  readonly candidateRoot: string;
  readonly expectedWorkspaceId: string;
  readonly expectedSourceDeploymentId: string;
  readonly purpose: 'backup' | 'move';
}

/** Full graph verification of a private candidate, not target admission or safety approval. */
export interface WorkspaceBackupStageResult {
  readonly disposition: 'staged';
  readonly candidateRoot: string;
  readonly manifest: WorkspaceBackupManifest;
  readonly report: WorkspaceBackupReport;
}

/** Installed native formats for Workspace, live App and immutable App recovery copies. */
export const WORKSPACE_BACKUP_DATABASE_FORMATS: Readonly<Record<string, number>> = Object.freeze({
  'drizzle.workspace': 1,
  'drizzle.app.1': 1,
  'light-app.kernel.1': 1,
});
const recurringPaths = Object.values(RECURRING_PORTABLE_PATHS);
const omitted = new Set(['indexes', 'logs', 'projections']);
const roots = new Set([
  'db',
  'light-apps',
  'knowledge',
  'content',
  'files',
  'data',
  'sources',
  'threads',
  'artifacts',
  'reviews',
  'evidence',
  'config',
  'catalog',
  'runtime',
  'imports',
  'records',
]);

/** Installed offline verification policy shared by capture, CLI and MOVE. */
export const WORKSPACE_BACKUP_POLICY = {
  supportedRequiredFeatures: [RECURRING_PORTABLE_FEATURE],
  supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
};

/** Reads bounded selector metadata only; the staged verifier still decides authority and exact bytes. */
export function readWorkspaceBackupManifest(bundleRoot: string): WorkspaceBackupManifest {
  try {
    const metadata = join(bundleRoot, 'manifest.json');
    const stat = lstatSync(metadata);
    if (
      realpathSync(bundleRoot) !== resolve(bundleRoot) ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 16_777_216
    )
      throw new Error();
    return parseWorkspaceBackupManifest(JSON.parse(readFileSync(metadata, 'utf8')));
  } catch {
    return refuse('invalid-bundle');
  }
}

/** Maps bounded owner errors, keeping unknown storage failures local and content-free. */
function failure(error: unknown, fallback: WorkspaceRecoveryErrorCode): never {
  if (error instanceof WorkspaceRecoveryError) throw error;
  if (error instanceof WorkspaceBackupBundleError) refuse(error.code);
  if (error instanceof FileAdmissionError) refuse('capacity-exceeded');
  // Early scope admission preserves the existing unsupported backup-format refusal.
  if (
    error instanceof BootConfigError &&
    (error.code === 'migration_unsupported_core' ||
      error.code === 'migration_unsupported_user' ||
      error.code === 'migration_unsupported_workspace' ||
      error.code === 'migration_unsupported_app')
  )
    refuse('unsupported-format');
  refuse(fallback);
}

/** Hashes exact bytes, including the original manifest and serialized inventory. */
function digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Refuses links at any existing path component before file or SQLite access. */
function realDirectory(path: string): string {
  const root = resolve(path);
  if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) refuse('unsafe-path');
  return root;
}

/** Enumerates regular canonical bytes only, with explicit omitted projections and no opaque database guesses. */
function files(root: string, metadata?: Map<string, { bytes: number; mode: number }>): string[] {
  realDirectory(root);
  const result: string[] = [];
  const device = lstatSync(root).dev;
  const walk = (path: string) => {
    for (const name of readdirSync(join(root, path)).sort()) {
      const p = path ? `${path}/${name}` : name;
      if (!path && omitted.has(name)) continue;
      if (!path && !roots.has(name)) refuse('incomplete-closure');
      if (p.startsWith('records/') && !recurringPaths.some((accepted) => accepted === p))
        refuse('incomplete-closure');
      try {
        assertWorkspaceArchiveFilePath(p);
      } catch {
        refuse('unsafe-path');
      }
      const stat = lstatSync(join(root, p));
      if (stat.isSymbolicLink() || stat.dev !== device) refuse('unsafe-path');
      if (stat.isDirectory()) walk(p);
      else {
        if (!stat.isFile() || stat.nlink !== 1) refuse('unsafe-path');
        // Opaque MCP state has no installed SQLite format owner, whatever its filename.
        if (p.startsWith('catalog/mcp-data/')) {
          const fd = openSync(join(root, p), constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const header = Buffer.alloc(16);
            if (
              readSync(fd, header, 0, 16, 0) === 16 &&
              header.equals(Buffer.from('SQLite format 3\0'))
            )
              refuse('unsupported-format');
          } finally {
            closeSync(fd);
          }
        }
        metadata?.set(p, { bytes: stat.size, mode: stat.mode & 0o777 });
        if (!/(?:-wal|-shm)$/.test(p)) result.push(p);
      }
      if (result.length > 200_000) refuse('capacity-exceeded');
    }
  };
  walk('');
  return result;
}

/** Copies or hashes exact retained bytes in bounded chunks through a no-follow source descriptor. */
function copyBytes(path: string, destination?: string, expectedDigest?: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let output: number | undefined;
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) refuse('unsafe-path');
    if (destination) output = openSync(destination, 'wx', Number(before.mode & 0o777n));
    const hash = createHash('sha256');
    const bytes = Buffer.alloc(65_536);
    let total = 0n;
    for (;;) {
      const count = readSync(fd, bytes, 0, bytes.length, null);
      if (!count) break;
      total += BigInt(count);
      if (total > before.size) refuse('incomplete-closure');
      hash.update(bytes.subarray(0, count));
      if (output !== undefined) {
        let written = 0;
        while (written < count) {
          const countWritten = writeSync(output, bytes, written, count - written);
          if (!countWritten) refuse('capacity-exceeded');
          written += countWritten;
        }
      }
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      before.size !== total ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      refuse('incomplete-closure');
    const result = `sha256:${hash.digest('hex')}`;
    if (expectedDigest && result !== expectedDigest) refuse('parent-backup-invalid');
    if (destination) chmodSync(destination, Number(before.mode & 0o777n));
    return result;
  } finally {
    closeSync(fd);
    if (output !== undefined) closeSync(output);
  }
}

/** Existing-only and read-only: never migrates, repairs, recovers execution, or creates authority. */
function database(path: string): Database.Database {
  let db: Database.Database | undefined;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    assertSnapshotIntegrity(db);
    return db;
  } catch {
    db?.close();
    refuse('invalid-database');
  }
}

/** Verifies that a portable database carries the single exact v0.2.0 journal row. */
function assertPortableLedger(db: Database.Database, scope: 'workspace' | 'app'): void {
  try {
    assertSupportedNativeLedger(db, scope);
    assertNativeBaseline(db, scope);
    if (db.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get() === 1) return;
  } catch {
    refuse('unsupported-format');
  }
  refuse('unsupported-format');
}

/** Checks every captured database's actual schema/identity and saved app definitions, without upgrading it. */
function databaseFormats(dataRoot: string, workspaceId: string, root: string) {
  const formats: WorkspaceBackupManifest['databaseFormats'] = [];
  const selected = workspaceFileDbPath(root, workspaceId);
  for (const file of files(root).filter((p) => p.endsWith('.sqlite'))) {
    const physical = join(root, file);
    const path = physical === selected ? 'db/workspace.sqlite' : file;
    const app = /^light-apps\/([^/]+)\/(data.sqlite|snapshots\/[^/]+.sqlite)$/.exec(path);
    if (path !== 'db/workspace.sqlite' && !app) refuse('unsupported-format');
    const db = database(physical);
    try {
      assertPortableLedger(db, app ? 'app' : 'workspace');
      if (!app) {
        formats.push({ path, markers: { 'drizzle.workspace': 1 } });
      } else {
        const snapshot = app[2] !== 'data.sqlite';
        const row = db.prepare('SELECT * FROM app_metadata').get() as
          | Record<string, unknown>
          | undefined;
        if (row?.app_id !== app[1] || row?.workspace_id !== workspaceId) refuse('invalid-database');
        const kernel = row.kernel_format_version;
        if (kernel !== 1) refuse('unsupported-format');
        const schema = LightAppAdmittedSchemaSchema.parse(JSON.parse(String(row.schema_json)));
        if (
          schema.appId !== app[1] ||
          schema.schemaRevision !== row.schema_revision ||
          digest(String(row.schema_json)) !== row.schema_digest
        )
          refuse('invalid-database');
        // The native owner supplies names and types; no DDL, migration or replacement database runs.
        const tables = new Set([
          '__drizzle_migrations',
          'app_metadata',
          'idempotency_requests',
          'audit_events',
          ...schema.collections.map((c) => collectionTableName(c.id)),
        ]);
        const actual = db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .pluck()
          .all() as string[];
        if (actual.length !== tables.size || actual.some((name) => !tables.has(name)))
          refuse('invalid-database');
        for (const collection of schema.collections) {
          const base: Record<string, string> = {
            id: 'TEXT',
            revision: 'INTEGER',
            created: 'TEXT',
            updated: 'TEXT',
            creator_json: 'TEXT',
            last_mutator_json: 'TEXT',
            create_request_id: 'TEXT',
            last_request_id: 'TEXT',
            write_schema_revision: 'INTEGER',
          };
          for (const field of collection.fields)
            base[fieldColumnName(field.id)] = sqliteTypeForField(field);
          const columns = db.pragma(
            `table_info(${quoteIdent(collectionTableName(collection.id))})`
          ) as { name: string; type: string }[];
          if (
            columns.length !== Object.keys(base).length ||
            columns.some((c) => base[c.name] !== c.type)
          )
            refuse('invalid-database');
        }
        assertAppDefinitionMatches({
          scope: 'app',
          sqlite: db,
          dataRoot,
          workspaceId,
          appId: app[1]!,
        });
        if (snapshot) {
          const saved = readLightAppSnapshot(
            dataRoot,
            workspaceId,
            app[1]!,
            path.split('/').at(-1)!.slice(0, -7)
          );
          if (
            saved.metadata.kernelFormatVersion !== kernel ||
            saved.metadata.definitionVersion !== row.schema_digest ||
            saved.metadata.appRevision !== row.app_revision ||
            saved.metadata.schemaRevision !== row.schema_revision
          )
            refuse('invalid-database');
        }
        formats.push({
          path,
          markers: { 'drizzle.app.1': 1, 'light-app.kernel.1': kernel },
        });
      }
    } catch (error) {
      failure(error, 'invalid-database');
    } finally {
      db.close();
    }
  }
  if (!formats.some((f) => f.path === 'db/workspace.sqlite')) refuse('incomplete-closure');
  // Metadata without its recovery bytes must not disappear from the closure.
  for (const appId of existsSync(join(root, 'light-apps'))
    ? readdirSync(join(root, 'light-apps'))
    : []) {
    if (!existsSync(join(root, 'light-apps', appId, 'data.sqlite'))) refuse('incomplete-closure');
    for (const saved of readLightAppSnapshots(dataRoot, workspaceId, appId))
      readLightAppSnapshot(dataRoot, workspaceId, appId, saved.snapshotId);
  }
  return formats;
}

/** Reuses canonical native, Artifact, Source and Notebook readers on an isolated Workspace placement. */
function graph(
  dataRoot: string,
  workspaceId: string,
  expectedRevision?: number,
  requiredFeatures?: readonly string[]
) {
  const root = join(dataRoot, 'workspaces', workspaceId);
  const path = workspaceFileDbPath(root, workspaceId);
  try {
    assertCanonicalRegularFile(path);
  } catch {
    refuse('incomplete-closure');
  }
  const db = database(path);
  let capturedRevision: number;
  try {
    const reader = openControlStoreProductReadHandle(path, {
      kind: 'workspace',
      workspaceId,
    });
    try {
      const workspace = reader.get('workspace', workspaceId);
      if (!workspace || workspace.record.id !== workspaceId) refuse('invalid-database');
      if (
        workspace.record.status !== 'active' ||
        db
          .prepare(
            "SELECT json_extract(record_json, '$.movedOut') FROM control_workspaces WHERE id=?"
          )
          .pluck()
          .get(workspaceId)
      )
        refuse('workspace-moved-out');
      capturedRevision = workspace.revision;
      if (expectedRevision !== undefined && expectedRevision !== capturedRevision)
        refuse('invalid-database');
    } finally {
      reader.close();
    }
  } catch (error) {
    db.close();
    failure(error, 'invalid-database');
  }
  try {
    const formats = databaseFormats(dataRoot, workspaceId, root);
    const records = loadWorkspace(root, workspaceId);
    const references = {
      workspaceId,
      threadIds: new Set(records.threads.map((t) => t.id)),
      turns: new Map(records.turns.map((t) => [t.id, t.threadId])),
    };
    const inheritedPath = join(root, 'imports/recurrence-history.json');
    const inheritedRecurring = existsSync(inheritedPath)
      ? readFileSync(inheritedPath, 'utf8')
      : null;
    if (inheritedRecurring !== null) validateRecurringPortableHistory(inheritedRecurring);
    const portableFiles = new Map(
      recurringPaths
        .filter((path) => existsSync(join(root, path)))
        .map((path) => [path, readFileSync(join(root, path), 'utf8')])
    );
    if (portableFiles.size || requiredFeatures?.includes(RECURRING_PORTABLE_FEATURE)) {
      if (requiredFeatures && !requiredFeatures.includes(RECURRING_PORTABLE_FEATURE))
        refuse('unsupported-format');
      const history = readRecurringPortableFiles(portableFiles, references);
      validateRecurringPortableHistory(JSON.stringify(history));
    }

    const knowledgeBaseIds = [
      readDefaultKnowledgeBaseId({ dataRoot, scope: { kind: 'workspace', workspaceId } }),
    ];
    const selection = readWorkspaceNotebookSelection({
      workspaceDb: { scope: 'workspace', sqlite: db, workspaceId },
      workspaceRoot: root,
      knowledgeBaseId: knowledgeBaseIds[0]!,
    });
    const mounts = readKnowledgeMounts({ dataRoot, scope: { kind: 'workspace', workspaceId } });
    const externalDependencies: WorkspaceBackupManifest['coverage']['externalDependencies'] = [];
    for (const pointer of readSourcePointers(
      {
        dataRoot,
        ownerScope: { kind: 'workspace', workspaceId },
      },
      undefined,
      selection
    ).values()) {
      const ref = pointer.fields.contentRef;
      const mount = mounts.find((m) => m.name === ref.locator.mount);
      if (ref.availability !== 'available' || !mount?.default) {
        externalDependencies.push({
          kind: 'external-source',
          reference: pointer.source.id,
          availability: 'unavailable',
        });
        continue;
      }
      if (mount.backend !== 'local' || mount.root !== 'raw') refuse('incomplete-closure');
      assertWorkspaceArchiveFilePath(ref.locator.path);
      const path = join(root, 'knowledge', 'raw', ref.locator.path);
      if (
        copyBytes(path) !== ref.contentDigest ||
        lstatSync(path).size !== pointer.fields.byteLength
      )
        refuse('incomplete-closure');
    }
    const privateAudienceRefs = [
      ...new Set(
        records.threads.flatMap((t) => (t.privateOwnerUserId ? [t.privateOwnerUserId] : []))
      ),
    ].sort();
    const unknownEffectTurnIds = (
      db
        .prepare(
          "SELECT DISTINCT e.work_id FROM control_executions e JOIN control_execution_steps s ON s.execution_id=e.id WHERE s.state IN ('intent','unknown') UNION SELECT turn_id AS work_id FROM capability_calls WHERE status IN ('running','unknown') AND turn_id IS NOT NULL"
        )
        .all() as { work_id: string }[]
    )
      .map((r) => r.work_id)
      .filter((id) => isEntityId('tu', id));
    const interruptedTurnIds = records.turns
      .filter((t) => !SEALED_TURN_TERMINALS[t.status])
      .map((t) => t.id);
    return {
      capturedRevision,
      references,
      inheritedRecurring,
      formats,
      knowledgeBaseIds,
      privateAudienceRefs,
      interruptedTurnIds,
      unknownEffectTurnIds,
      externalDependencies,
    };
  } catch (error) {
    failure(error, 'incomplete-closure');
  } finally {
    // Retire private reader identities before the validated placement can be renamed.
    closeWorkspaceProductReadHandles(root);
    db.close();
  }
}

/** Removes only empty sidecars made by private inspection after its reader has closed. */
function closePrivateDatabaseBytes(root: string, path: string): void {
  const wal = `${join(root, path)}-wal`;
  if (existsSync(wal) && lstatSync(wal).size !== 0) refuse('invalid-database');
  rmSync(wal, { force: true });
  rmSync(`${join(root, path)}-shm`, { force: true });
}

/** Closes the complete private cut before adding manifest and seal metadata. */
function closePrivateBytes(root: string): void {
  for (const path of files(root).filter((p) => p.endsWith('.sqlite')))
    closePrivateDatabaseBytes(root, path);
}

/** Recomputes parent inventory authority, in addition to the existing file-set and byte verifier. */
function parent(root: string) {
  try {
    realDirectory(root);
    const verified = verifyDataRootBackupManifest({ backupRoot: root });
    const inventory = inventoryRegularFiles(root).filter(
      (e) => e.path !== DATA_ROOT_BACKUP_MANIFEST_FILE
    );
    if (
      digest(JSON.stringify(inventory)) !== verified.manifest.contentDigest ||
      !isDeepStrictEqual(inventory, verified.manifest.contentInventory)
    )
      refuse('parent-backup-invalid');
    return {
      ...verified.manifest,
      metadataDigest: copyBytes(join(root, DATA_ROOT_BACKUP_MANIFEST_FILE)),
    };
  } catch {
    refuse('parent-backup-invalid');
  }
}

/** Validates excluded NanoHost history before allowing the Workspace cut to proceed. */
function validateNanoHostCaptureHistory(sqlite: Database.Database, workspaceId: string): void {
  for (const id of sqlite
    .prepare(
      "SELECT attempt_id FROM worker_backend_sessions WHERE workspace_id=? AND state='cleaned' AND physical_cleaned_at IS NOT NULL"
    )
    .pluck()
    .all(workspaceId) as string[])
    getWorkerBackendSession({ sqlite: sqlite }, id);
  for (const id of sqlite
    .prepare(
      "SELECT storage_ref FROM worker_storage_bindings WHERE workspace_id=? AND state IN ('idle','purged')"
    )
    .pluck()
    .all(workspaceId) as string[])
    getWorkerStorageBinding({ sqlite: sqlite }, { storageRef: id });
}

/** Validates inert retained history after the cut; it is not another live blocker census. */
async function validateCaptureHistory(
  dataRoot: string,
  workspaceId: string,
  coreRoot?: string
): Promise<void> {
  // graph() already checked this private cut; no writes may intervene before this validator.
  const sqlite = new Database(join(dataRoot, 'workspaces', workspaceId, 'db/workspace.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  const target = bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
  try {
    for (const id of sqlite
      .prepare('SELECT request_id FROM pending_requests WHERE workspace_id=?')
      .pluck()
      .all(workspaceId) as string[])
      readPendingRequest(sqlite, id);
    for (const id of sqlite
      .prepare('SELECT capture_id FROM workspace_capture_records WHERE workspace_id=?')
      .pluck()
      .all(workspaceId) as string[])
      inspectCapture(target, workspaceId, id);
    listWorkspaceApplyPlans(target, workspaceId);
    listWorkspaceApplyResults(target, workspaceId);
    listWorkspaceCapabilityCalls(target, workspaceId);
    for (const id of sqlite.prepare('SELECT id FROM control_executions').pluck().all() as string[])
      readExecutionJournalRoot(target, {
        owner: { kind: 'workspace', workspaceId },
        executionId: id,
      });
  } finally {
    sqlite.close();
  }
  if (!coreRoot) return;
  // These excluded Core families are checked for supported closed semantics only;
  // captured account/recurrence authority comes exclusively from the frozen raw cut.
  const coreSqlite = new Database(join(coreRoot, 'server/db/core.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  const core = bindCoreSqlite(coreSqlite, coreRoot);
  try {
    for (const id of coreSqlite
      .prepare(
        "SELECT attempt_id FROM scheduler_execution_attempts WHERE workspace_id=? AND phase='closed'"
      )
      .pluck()
      .all(workspaceId) as string[])
      requireSchedulerExecutionAttempt(core, id);
    const native = await inspectServerOwnerFile(coreRoot, 'nanohost');
    if (!native) throw new Error('Native Workspace history owner is unavailable.');
    const nativeSqlite = await openServerOwnerReadConnection(coreRoot, 'nanohost', (identity) => {
      if (identity !== `${native.dev}:${native.ino}`)
        throw new Error('Native Workspace history owner changed.');
    });
    try {
      assertCurrentServerOwnerConnection(nativeSqlite, 'nanohost');
      validateNanoHostCaptureHistory(nativeSqlite, workspaceId);
    } finally {
      nativeSqlite.close();
    }
    listRecoveryExecutions(core, workspaceId, 'terminal');
  } finally {
    coreSqlite.close();
  }
}

/** Reads the same canonical physical identity on both sides of the pin rendezvous. */
async function capturePinIdentity(path: string): Promise<string> {
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1 || (await realpath(path)) !== path)
    refuse('recovery-required');
  return `${file.dev}:${file.ino}`;
}

/** Opens the existing capture-record owner without migrating or initializing authority. */
function captureDatabase(dataRoot: string, workspaceId: string) {
  const sqlite = openRecoveryDatabase(
    workspaceFileDbPath(join(dataRoot, 'workspaces', workspaceId), workspaceId)
  );
  sqlite.pragma('busy_timeout = 5');
  return bindWorkspaceSqlite(sqlite, dataRoot, workspaceId);
}

/** Creates the existing directory placement needed by read-only domain owners; it is never booted. */
function privateRoot(stagingParent: string, workspaceId: string) {
  realDirectory(stagingParent);
  const container = mkdtempSync(join(stagingParent, 'workspace-capture-'));
  const workspaceRoot = join(container, 'workspaces', workspaceId);
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  // A SQL-selected bare Notebook can have no refs. File inventories omit that
  // empty directory, but Git requires its container even for exact object reads.
  ensureCanonicalDirectory(join(workspaceRoot, 'knowledge', 'notebook.git', 'refs'));
  return { container, workspaceRoot };
}

/** Projects only known, path-free capture facts. */
function report(
  manifest: WorkspaceBackupManifest,
  manifestDigest: string,
  facts: Pick<ReturnType<typeof graph>, 'interruptedTurnIds' | 'unknownEffectTurnIds'>
): WorkspaceBackupReport {
  return {
    backupId: manifest.backupId,
    workspaceId: manifest.workspaceId,
    sourceDeploymentId: manifest.sourceDeploymentId,
    knowledgeBaseIds: manifest.knowledgeBaseIds,
    capturedRevision: manifest.capturedRevision,
    manifestDigest,
    fileCount: manifest.inventory.length,
    totalBytes: manifest.inventory.reduce((n, e) => n + e.bytes, 0),
    coverage: manifest.coverage,
    interruptedTurnIds: facts.interruptedTurnIds,
    unknownEffectTurnIds: facts.unknownEffectTurnIds,
  };
}

/** Finite observations/barriers of the existing capture request, not a retained phase ledger. */
export type WorkspaceCapturePhase =
  | 'preflight'
  | 'freeze'
  | 'drain'
  | 'pin'
  | 'pin-end'
  | 'core-pin'
  | 'enumeration'
  | 'mutable-copy'
  | 'db-backup'
  | 'cut'
  | 'post-cut-validation'
  | 'pool'
  | 'authority'
  | 'finish'
  | 'cleanup'
  | 'cleanup-end';
/** Closed, request-private worker control; it carries no product body or authorization grant. */
export type WorkspaceCaptureControl =
  | { kind: 'source-proof'; file: StorageContent }
  | { kind: 'candidate'; workspaceId: string }
  | { kind: 'phase'; phase: WorkspaceCapturePhase; at: number; path?: string; identity?: string }
  | { kind: 'capacity'; action: 'reserve'; writes: FileWriteCapacity }
  | {
      kind: 'capacity';
      action: 'assert' | 'release' | 'reduce' | 'written';
      reservation: number;
      bytes?: number | bigint;
    };
/** Paths and existing capture arguments only; live authority and byte admission stay on Main. */
export type WorkspaceCaptureWorkerInput = Omit<
  WorkspaceBackupCreateInput,
  'source' | 'admission'
> & { dataRoot: string };
type CaptureInput = Omit<WorkspaceBackupCreateInput, 'source'> & {
  source:
    | Exclude<WorkspaceBackupSource, { kind: 'live-workspace' }>
    | { kind: 'live-workspace'; dataRoot: string };
};
let captureWorkerActive:
  | {
      readonly dataRoot: string;
      workspaceId: string;
      readonly captureId: string;
    }
  | undefined;

/** Enumerates sealed generation metadata only; attempts and mutable filesystem times spend no UTC day. */
async function snapshotGenerations(
  dataRoot: string,
  workspaceId: string,
  policy: Pick<WorkspaceBackupVerificationInput, 'supportedRequiredFeatures'>
) {
  const pool = join(dataRoot, 'server/backups/workspaces', workspaceId);
  const found: Awaited<ReturnType<typeof readWorkspaceSnapshotMetadata>>[] = [];
  if (!lstatSync(pool, { throwIfNoEntry: false })) return found;
  realDirectory(pool);
  for (const id of readdirSync(pool).sort()) {
    if (!isEntityId('wsbak', id)) continue;
    const generation = join(pool, id);
    realDirectory(generation);
    if (!lstatSync(join(generation, 'seal.json'), { throwIfNoEntry: false })) continue;
    found.push(
      await readWorkspaceSnapshotMetadata({ ...policy, dataRoot, workspaceId, backupId: id })
    );
  }
  return found;
}

/** Retires only automatic successes under the caller's existing target freeze, then collects unreachable pool bytes. */
async function retainWorkspaceSnapshots(input: WorkspaceCaptureWorkerInput): Promise<void> {
  const { dataRoot, workspaceId } = input;
  const pool = realDirectory(join(dataRoot, 'server/backups/workspaces', workspaceId));
  const generations = await snapshotGenerations(dataRoot, workspaceId, input);
  const reader = openControlStoreProductReadHandle(workspaceDbPath(dataRoot, workspaceId), {
    kind: 'workspace',
    workspaceId,
  });
  const automatic = new Set<string>();
  try {
    const db = bindWorkspaceSqlite(reader.sqlite, dataRoot, workspaceId);
    // Workspace evidence holds are broader than a generation selector; preserve all of them.
    if (listWorkspaceDeletionHoldRecordIds(db, workspaceId).length) return;
    for (const id of reader.sqlite
      .prepare('SELECT capture_id FROM workspace_capture_records WHERE workspace_id=?')
      .pluck()
      .all(workspaceId) as string[]) {
      const capture = inspectCapture(db, workspaceId, id);
      if (!capture || capture.state === 'active') refuse('recovery-required');
      if (capture.origin === 'automatic' && capture.state === 'finished') automatic.add(id);
    }
  } finally {
    reader.close();
  }
  const protectedIds = new Set<string>();
  const protectedInventories: WorkspaceBackupManifest['inventory'][] = [];
  const coreReader = openControlStoreProductReadHandle(join(dataRoot, 'server/db/core.sqlite'), {
    kind: 'server',
  });
  try {
    const core = bindCoreSqlite(coreReader.sqlite, dataRoot);
    for (const recovery of listRecoveryExecutions(core, workspaceId)) {
      // Retention checks the original declarations, not the narrowed manifest projection.
      assertWorkspaceBackupRequiredFeatures(
        readWorkspaceRecoveryProof(core, recovery.admission_id),
        new Set(input.supportedRequiredFeatures ?? [])
      );
      protectedIds.add(recovery.backup_id);
      protectedInventories.push(recovery.proof.manifest.inventory);
    }
  } finally {
    coreReader.close();
  }
  const known = new Set<string>(generations.map((entry) => entry.manifest.backupId));
  // Incomplete or unknown generations may still own bytes. Do not guess their inventory or retire them.
  if (readdirSync(pool).some((id) => id !== 'objects' && !known.has(id))) return;
  const expired = generations
    .filter(
      (entry) => entry.manifest.purpose === 'backup' && automatic.has(entry.manifest.backupId)
    )
    .sort((a, b) =>
      b.manifest.capture.completedAt < a.manifest.capture.completedAt
        ? -1
        : b.manifest.capture.completedAt > a.manifest.capture.completedAt
          ? 1
          : a.manifest.backupId < b.manifest.backupId
            ? -1
            : 1
    )
    .slice(7)
    .filter((entry) => !protectedIds.has(entry.manifest.backupId));
  const retired = new Set(expired.map((entry) => entry.manifest.backupId));
  const references = new Map<string, number>();
  for (const inventory of [
    ...generations.map((entry) => entry.manifest.inventory),
    ...protectedInventories,
  ]) {
    for (const entry of inventory) {
      const previous = references.get(entry.sha256);
      if (previous !== undefined && previous !== entry.bytes) refuse('invalid-bundle');
      references.set(entry.sha256, entry.bytes);
    }
  }
  const objects = realDirectory(join(pool, 'objects'));
  const names = readdirSync(objects);
  const sizes = new Map<string, number>();
  // Complete the protection and object census before retiring any exposure.
  for (const name of names) {
    const stat = lstatSync(join(objects, name));
    if (!/^[0-9a-f]{64}$/.test(name) || !stat.isFile() || stat.nlink !== 1) refuse('unsafe-path');
    sizes.set(`sha256:${name}`, stat.size);
  }
  for (const [sha256, bytes] of references)
    if (sizes.get(sha256) !== bytes) refuse('invalid-bundle');
  const keep = new Set(
    [
      ...generations
        .filter((entry) => !retired.has(entry.manifest.backupId))
        .map((entry) => entry.manifest.inventory),
      ...protectedInventories,
    ].flatMap((inventory) => inventory.map((entry) => entry.sha256))
  );
  retireWorkspaceSnapshotBytes(pool, expired, objects, names, keep);
}

/** Runs the same capture owner on the private thread, delegating only current authority/admission to Main. */
export async function runWorkspaceCaptureWorker(
  input: WorkspaceCaptureWorkerInput,
  control: (request: WorkspaceCaptureControl) => number | undefined,
  automatic?: { readonly day: string; readonly workspaceIds: readonly string[] }
) {
  let selected = input;
  if (automatic) {
    let found = false;
    for (const workspaceId of automatic.workspaceIds) {
      const generations = await snapshotGenerations(input.dataRoot, workspaceId, input);
      if (
        generations.some(
          (entry) =>
            entry.seal &&
            entry.manifest.purpose === 'backup' &&
            entry.manifest.capture.completedAt.slice(0, 10) >= automatic.day
        )
      )
        continue;
      if (control({ kind: 'candidate', workspaceId }) !== 1) continue;
      selected = {
        ...input,
        workspaceId,
        bundleRoot: join(input.dataRoot, 'server/backups/workspaces', workspaceId, input.backupId),
      };
      if (existsSync(selected.bundleRoot)) refuse('candidate-conflict');
      found = true;
      break;
    }
    if (!found) return undefined;
  }
  const { dataRoot, ...parameters } = selected;
  const captured = await captureWorkspaceBackup(
    {
      ...parameters,
      source: { kind: 'live-workspace', dataRoot },
      admission: {
        reserve(writes) {
          const reservation = control({ kind: 'capacity', action: 'reserve', writes }) as number;
          return {
            assertAvailable: () => {
              control({ kind: 'capacity', action: 'assert', reservation });
            },
            release: () => {
              control({ kind: 'capacity', action: 'release', reservation });
            },
            reduceTo: (bytes) => {
              control({ kind: 'capacity', action: 'reduce', reservation, bytes });
            },
            recordWritten: (bytes) => {
              control({ kind: 'capacity', action: 'written', reservation, bytes });
            },
          };
        },
      },
    },
    (phase, path, identity) =>
      control({
        kind: 'phase',
        phase,
        at: performance.timeOrigin + performance.now(),
        ...(path ? { path } : {}),
        ...(identity ? { identity } : {}),
      }),
    async (proof, admission) => {
      const file = await publishRecoveryProof(dataRoot, proof, admission);
      control({ kind: 'source-proof', file });
    }
  );
  if (automatic) {
    // Reuse the same exclusion and posted-ACK drain; never collect over a new publisher.
    control({ kind: 'phase', phase: 'freeze', at: performance.timeOrigin + performance.now() });
    control({ kind: 'phase', phase: 'drain', at: performance.timeOrigin + performance.now() });
    try {
      await retainWorkspaceSnapshots(selected);
    } finally {
      control({ kind: 'phase', phase: 'cut', at: performance.timeOrigin + performance.now() });
    }
  }
  return captured;
}

/** Owns one nonwaiting worker slot and the live target's original gate, hold and capacity leases. */
export async function createWorkspaceBackup(
  input: WorkspaceBackupCreateInput
): Promise<WorkspaceBackupCreateResult> {
  const captured = await runWorkspaceCapture(input);
  if (!captured) refuse('recovery-required');
  return captured;
}

interface ArchivedDeletionCut {
  checkRetention(open: () => ReturnType<typeof bindWorkspaceSqlite>): void;
  sealClosure(open: () => ReturnType<typeof bindWorkspaceSqlite>, manifestDigest: string): void;
}

/** Seals a portable final cut while an Archived generation has no admitted writer. */
export function captureArchivedWorkspaceForDeletion(
  input: Omit<WorkspaceBackupCreateInput, 'source' | 'purpose'> & {
    dataRoot: string;
    freeze: WorkspaceFrozenAdmission;
    retention: ArchivedDeletionCut;
  }
): Promise<WorkspaceBackupCreateResult> {
  const { dataRoot, workspaceId, freeze, retention } = input;
  if (
    !getControlStoreWorkerClient().ownsWorkspaceFreeze(dataRoot, workspaceId, freeze) ||
    readWorkspaceLifecycleAtRoot(dataRoot, workspaceId)?.state !== 'archived'
  )
    refuse('workspace-unavailable');
  return captureWorkspaceBackup(
    {
      ...input,
      source: { kind: 'stopped-data-root', dataRoot },
      purpose: 'backup',
    },
    undefined,
    undefined,
    retention
  );
}

/** Trusted daily policy on the existing maintenance pass; application composition activates it separately. */
export async function runWorkspaceSnapshotMaintenance(
  input: Omit<
    WorkspaceBackupCreateInput,
    'workspaceId' | 'backupId' | 'bundleRoot' | 'purpose' | 'origin' | 'source'
  > & {
    readonly source: Extract<WorkspaceBackupSource, { kind: 'live-workspace' }>;
    readonly now?: Date;
  }
): Promise<WorkspaceBackupCreateResult | undefined> {
  const day = (input.now ?? new Date()).toISOString().slice(0, 10);
  const workspaceIds = (
    input.source.coreDb.sqlite
      .prepare(
        "SELECT workspace_id FROM workspace_registry WHERE status='active' AND lifecycle_state <> 'deleted' ORDER BY workspace_id"
      )
      .pluck()
      .all() as string[]
  ).filter((id) => isScopeAdmitted(input.source.dataRoot, 'workspace', id));
  if (!workspaceIds.length) return undefined;
  const backupId = allocateEntityId('wsbak');
  return runWorkspaceCapture(
    {
      ...input,
      workspaceId: workspaceIds[0]!,
      backupId,
      bundleRoot: join(
        input.source.dataRoot,
        'server/backups/workspaces',
        workspaceIds[0]!,
        backupId
      ),
      purpose: 'backup',
      origin: 'automatic',
    },
    { day, workspaceIds }
  );
}

/** One existing worker lifetime serves either explicit capture or the trusted daily policy. */
async function runWorkspaceCapture(
  input: WorkspaceBackupCreateInput,
  automatic?: { readonly day: string; readonly workspaceIds: readonly string[] }
): Promise<WorkspaceBackupCreateResult | undefined> {
  if (
    (input.origin !== undefined && input.origin !== 'manual' && input.origin !== 'automatic') ||
    (input.origin === 'automatic' &&
      (input.source.kind !== 'live-workspace' || input.purpose !== 'backup')) ||
    (input.source.kind === 'live-workspace' &&
      input.source.freezeOwner &&
      (automatic || input.origin === 'automatic' || input.purpose !== 'backup'))
  )
    refuse('invalid-arguments');
  if (input.source.kind !== 'live-workspace') return captureWorkspaceBackup(input);
  if (captureWorkerActive) refuse('capacity-exceeded');
  captureWorkerActive = {
    dataRoot: resolve(input.source.dataRoot),
    workspaceId: input.workspaceId,
    captureId: input.backupId,
  };
  const live = input.source;
  let targetWorkspaceId = input.workspaceId;
  const reservations = new Map<number, FileStorageReservation>();
  let captureFreeze: WorkspaceFrozenAdmission | undefined;
  let captureBinding: ReturnType<typeof bindWorkspaceCapturePinOwner> | undefined;
  let captureHold: object | undefined;
  let releaseReplayRead: (() => void) | undefined;
  let resumeNative: (() => void) | undefined;
  let nativeCaptureClient: ReturnType<typeof getControlStoreWorkerClient> | undefined;
  let worker: Worker | undefined;
  let authorityError: unknown;
  let result: Omit<WorkspaceBackupCreateResult, 'manifest'> | null | undefined;
  let closing = false;
  // Request-local settlement fences, not a new owner or cancellation of accepted native work.
  const controlJobs = new Set<Promise<void>>();
  let drained: Promise<void> | undefined;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  try {
    live.currentAuthority?.();
    // Presence selects acquisition only. The worker still proves finished capture and exact bytes.
    // The existing worker slot excludes another owned capture publishing this path meanwhile.
    if (
      !automatic &&
      (existsSync(input.bundleRoot) ||
        (live.freezeOwner &&
          !getControlStoreWorkerClient().ownsWorkspaceFreeze(
            live.dataRoot,
            input.workspaceId,
            live.freezeOwner
          )))
    ) {
      // A new lifecycle fence neither admits a foreign owner nor proves an older sealed cut current.
      releaseReplayRead = live.freezeOwner
        ? undefined
        : (getControlStoreWorkerClient().enterWorkspaceMutation(live.dataRoot, input.workspaceId) ??
          undefined);
      if (!releaseReplayRead)
        throw new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409, {
          details: { workspaceId: input.workspaceId, retryable: true },
        });
    }
    const request: WorkspaceCaptureWorkerInput = {
      dataRoot: live.dataRoot,
      workspaceId: input.workspaceId,
      backupId: input.backupId,
      expectedSourceDeploymentId: input.expectedSourceDeploymentId,
      purpose: input.purpose,
      origin: input.origin ?? 'manual',
      bundleRoot: input.bundleRoot,
      stagingParent: input.stagingParent,
      expectedRelease: input.expectedRelease,
      supportedDatabaseFormats: input.supportedDatabaseFormats,
      ...(input.supportedRequiredFeatures
        ? { supportedRequiredFeatures: input.supportedRequiredFeatures }
        : {}),
    };
    const options = { workerData: { input: request, signal: signal.buffer, automatic } };
    if (import.meta.url.endsWith('.ts') && process.env.VITEST === 'true') {
      worker = new Worker(
        pathToFileURL(join(tmpdir(), 'nanocore-worker/dist/storage/workspace-backup-worker.mjs')),
        options
      );
    } else if (import.meta.url.endsWith('.ts')) {
      const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm/api')).href;
      const entry = new URL('./workspace-backup-worker.ts', import.meta.url).href;
      worker = new Worker(
        `import(${JSON.stringify(loader)}).then(({register}) => {register(); return import(${JSON.stringify(entry)});});`,
        { ...options, eval: true }
      );
    } else worker = new Worker(new URL('./workspace-backup-worker.js', import.meta.url), options);
    const host = worker;
    result = await new Promise<Omit<WorkspaceBackupCreateResult, 'manifest'> | null>(
      (resolveResult, reject) => {
        const onWorkerFailure = () =>
          reject(
            authorityError ??
              new WorkspaceRecoveryError(
                'recovery-required',
                'Capture worker outcome requires inspection.'
              )
          );
        host.on('error', onWorkerFailure);
        host.on('exit', onWorkerFailure);
        const handleControlMessage = async (
          value:
            | WorkspaceCaptureControl
            | { kind: 'done'; result: Omit<WorkspaceBackupCreateResult, 'manifest'> | null }
            | { kind: 'failed'; code: WorkspaceRecoveryErrorCode }
        ) => {
          if (value.kind === 'done') {
            if (authorityError) reject(authorityError);
            else resolveResult(value.result);
            return;
          }
          if (value.kind === 'failed') {
            reject(
              authorityError ?? new WorkspaceRecoveryError(value.code, 'Workspace capture refused.')
            );
            return;
          }
          let reply: number | undefined;
          let ok = true;
          try {
            if (value.kind === 'candidate') {
              if (!automatic?.workspaceIds.includes(value.workspaceId)) refuse('invalid-arguments');
              targetWorkspaceId = value.workspaceId;
              captureWorkerActive!.workspaceId = targetWorkspaceId;
              reply = 0;
              if (isScopeAdmitted(live.dataRoot, 'workspace', targetWorkspaceId)) {
                const candidate = getControlStoreWorkerClient().tryFreezeWorkspace(
                  live.dataRoot,
                  targetWorkspaceId,
                  () =>
                    readBlockers({ ...live, workspaceId: targetWorkspaceId, operation: 'capture' })
                );
                if (candidate.status === 'frozen') {
                  candidate.release();
                  reply = 1;
                }
              }
            } else if (value.kind === 'source-proof') {
              const assertCurrent = () => {
                live.currentAuthority?.();
                if (
                  input.purpose !== 'move' ||
                  !live.actor ||
                  !captureFreeze ||
                  !getControlStoreWorkerClient().ownsWorkspaceFreeze(
                    live.dataRoot,
                    targetWorkspaceId,
                    captureFreeze
                  )
                )
                  refuse('recovery-required');
              };
              assertCurrent();
              const scope = nativeProductScope(live.dataRoot, { kind: 'server' });
              if (live.coreDb.scope !== 'core' || live.coreDb.sqlite.name !== scope.path)
                refuse('recovery-required');
              const client = getControlStoreWorkerClient();
              const database = `core:${scope.path}`;
              await client.open({
                database,
                path: scope.path,
                dataRoot: live.dataRoot,
                create: false,
                initialize: 'core',
                productOwner: scope.owner,
                contentMount: scope.contentMount,
              });
              assertCurrent();
              if (closing) return;
              await client.recoveryTargetPreparation(
                database,
                {
                  kind: 'source-prepare',
                  admissionId: input.backupId,
                  workspaceId: targetWorkspaceId,
                  authority: { mode: 'source', actor: live.actor! },
                  file: value.file,
                },
                captureFreeze,
                assertCurrent
              );
              assertCurrent();
            } else if (value.kind === 'capacity') {
              if (value.action === 'reserve') {
                reply = reservations.size;
                reservations.set(reply, input.admission.reserve(value.writes));
              } else {
                const reservation = reservations.get(value.reservation);
                if (!reservation) refuse('capacity-exceeded');
                if (value.action === 'assert') reservation.assertAvailable();
                if (value.action === 'release') reservation.release();
                if (value.action === 'reduce') reservation.reduceTo(value.bytes as bigint);
                if (value.action === 'written') reservation.recordWritten(value.bytes as number);
              }
            } else {
              if (value.phase !== 'cleanup' && value.phase !== 'cleanup-end') {
                live.currentAuthority?.();
                if (
                  live.freezeOwner &&
                  !getControlStoreWorkerClient().ownsWorkspaceFreeze(
                    live.dataRoot,
                    targetWorkspaceId,
                    live.freezeOwner
                  )
                )
                  refuse('recovery-required');
              }
              if (value.phase === 'freeze') {
                const storeRoot = live.store.getDataRoot();
                if (!storeRoot || resolve(storeRoot) !== resolve(live.dataRoot))
                  throw new Error('Store Workspace mutations must use their native scope owner.');
                // Freeze closes admission synchronously; the existing drain rendezvous
                // joins admitted preparation and native ACKs before the Worker can cut.
                drained = (async () => {
                  let hold: Promise<() => void> | null = null;
                  const wasClosed = getControlStoreWorkerClient().isWorkspaceMutationClosed(
                    live.dataRoot,
                    targetWorkspaceId
                  );
                  const workspaceBlockers = (): readonly WorkspaceBlocker[] =>
                    readBlockers({
                      ...live,
                      workspaceId: targetWorkspaceId,
                      operation: 'capture',
                    });
                  const captureBlockers = (): readonly WorkspaceBlocker[] => {
                    const blockers = workspaceBlockers();
                    // A destructive caller keeps its existing freeze/blockers, not a new stop permission.
                    if (live.freezeOwner && hasWorkspaceMcpData(live.dataRoot, targetWorkspaceId))
                      return [
                        {
                          kind: 'publication',
                          reason: 'pending-publication',
                          reference: { workspaceId: targetWorkspaceId },
                          actions: [],
                        },
                      ];
                    if (blockers.length) return blockers;
                    nativeCaptureClient = getControlStoreWorkerClient();
                    hold = nativeCaptureClient.tryPauseForWorkspaceCapture(
                      `workspace:${workspaceDbPath(live.dataRoot, targetWorkspaceId)}`,
                      (claim) => {
                        captureHold = claim;
                      }
                    );
                    return hold
                      ? []
                      : [
                          {
                            kind: 'publication',
                            reason: 'pending-publication',
                            reference: { workspaceId: targetWorkspaceId },
                            actions: [],
                          },
                        ];
                  };
                  const producerDrain = getControlStoreWorkerClient().drainWorkspacePreparations(
                    live.dataRoot,
                    targetWorkspaceId
                  );
                  let admission: WorkspaceFreezeAdmission;
                  // Scheduled selection can go stale while the capture Worker prepares. Recheck
                  // idleness before closing admission; foreground work must finish its next step.
                  const idle = automatic
                    ? getControlStoreWorkerClient().tryFreezeWorkspace(
                        live.dataRoot,
                        targetWorkspaceId,
                        workspaceBlockers
                      )
                    : undefined;
                  if (idle?.status === 'frozen') idle.release();
                  if (idle && idle.status !== 'frozen') {
                    admission = idle;
                  } else if (live.freezeOwner) {
                    const blockers = captureBlockers();
                    admission = blockers.length
                      ? { status: 'blocked', blockers }
                      : live.freezeOwner;
                  } else if (
                    producerDrain ||
                    hasWorkspaceMcpData(live.dataRoot, targetWorkspaceId)
                  ) {
                    const priorBlockers = workspaceBlockers();
                    admission = priorBlockers.length
                      ? { status: 'blocked', blockers: priorBlockers }
                      : await getControlStoreWorkerClient().tryFreezeWorkspaceAfterDrain(
                          live.dataRoot,
                          targetWorkspaceId,
                          async () => {
                            const blockers = workspaceBlockers();
                            if (blockers.length) return blockers;
                            if (hasWorkspaceMcpData(live.dataRoot, targetWorkspaceId))
                              await quiesceWorkspaceMcpData(live.dataRoot, targetWorkspaceId);
                            await producerDrain;
                          },
                          captureBlockers
                        );
                  } else {
                    admission = getControlStoreWorkerClient().tryFreezeWorkspace(
                      live.dataRoot,
                      targetWorkspaceId,
                      captureBlockers
                    );
                  }
                  if (admission.status !== 'frozen') {
                    const busy = wasClosed && admission.status === 'busy';
                    throw new OperationError(
                      busy ? 'workspace_frozen' : 'workspace_blocked',
                      'Workspace capture is not admitted.',
                      409,
                      {
                        details: {
                          workspaceId: targetWorkspaceId,
                          operation: 'capture',
                          retryable: busy,
                          blockers:
                            admission.status === 'blocked'
                              ? admission.blockers
                              : [
                                  {
                                    kind: 'publication',
                                    reason: busy ? 'frozen' : 'pending-publication',
                                    reference: { workspaceId: targetWorkspaceId },
                                    actions: [],
                                  },
                                ],
                        },
                      }
                    );
                  }
                  captureFreeze = admission;
                  resumeNative = await hold!;
                })().catch((error) => {
                  authorityError ??= error;
                });
              }
              if (value.phase === 'drain') {
                await drained;
                if (closing) return;
                if (authorityError) throw authorityError;
                live.currentAuthority?.();
                if (
                  live.freezeOwner &&
                  !getControlStoreWorkerClient().ownsWorkspaceFreeze(
                    live.dataRoot,
                    targetWorkspaceId,
                    live.freezeOwner
                  )
                )
                  refuse('recovery-required');
              }
              if (value.phase === 'pin') {
                if (!captureFreeze || !captureHold || !nativeCaptureClient)
                  refuse('recovery-required');
                captureBinding = bindWorkspaceCapturePinOwner(live.coreDb, {
                  workspaceId: targetWorkspaceId,
                  captureId: input.backupId,
                  captureOrigin: input.origin ?? 'manual',
                  freeze: captureFreeze,
                  ...(live.deletionRequest ? { deletion: live.deletionRequest } : {}),
                  ...(live.currentAuthority ? { currentAuthority: live.currentAuthority } : {}),
                });
                if (value.identity !== captureBinding.binding.identity) refuse('recovery-required');
                const pinOwner = await nativeCaptureClient.pinWorkspaceCapture(
                  captureBinding,
                  {
                    workspaceId: targetWorkspaceId,
                    captureId: input.backupId,
                    origin: input.origin ?? 'manual',
                  },
                  captureHold
                );
                reply = pinOwner === 'native' ? 1 : 0;
              }
              if (value.phase === 'pin-end') {
                if (!captureBinding || !captureHold || !nativeCaptureClient)
                  refuse('recovery-required');
                nativeCaptureClient.finishWorkspaceCapturePin(captureBinding, captureHold);
              }
              await nativeCaptureClient?.captureReadBarrier(
                `workspace:${workspaceDbPath(live.dataRoot, targetWorkspaceId)}`,
                value.phase,
                value.path
              );
              if (closing) return;
              if (value.phase === 'cut') {
                resumeNative?.();
                resumeNative = undefined;
                captureHold = undefined;
                if (input.purpose === 'backup' && captureFreeze !== live.freezeOwner) {
                  captureFreeze?.release();
                  captureFreeze = undefined;
                  // Automatic retention takes a second freeze in this same Worker request.
                  // End the completed generation only after ordinary read admission reopens.
                  await nativeCaptureClient?.finishCaptureReads(
                    `workspace:${workspaceDbPath(live.dataRoot, targetWorkspaceId)}`
                  );
                }
              }
              if (value.phase === 'finish' && input.purpose === 'backup') {
                // The fresh capture released its freeze at cut. Reuse the native
                // first-terminal owner after the Worker verified and published its seal.
                const client = getControlStoreWorkerClient();
                const scope = nativeProductScope(live.dataRoot, {
                  kind: 'workspace',
                  workspaceId: targetWorkspaceId,
                });
                const database = `workspace:${scope.path}`;
                const binding = live.freezeOwner ? captureBinding : undefined;
                if (live.freezeOwner && !binding) refuse('recovery-required');
                let opened = false;
                let finishAttempted = false;
                try {
                  await client.open(
                    {
                      database,
                      path: scope.path,
                      dataRoot: live.dataRoot,
                      create: false,
                      initialize: 'workspace',
                      productOwner: scope.owner,
                      contentMount: scope.contentMount,
                    },
                    binding
                  );
                  opened = true;
                  if (closing) return;
                  live.currentAuthority?.();
                  finishAttempted = true;
                  await client.recoveryCapture(
                    database,
                    {
                      workspaceId: targetWorkspaceId,
                      captureId: input.backupId,
                      state: 'finished',
                    },
                    binding
                  );
                  reply = 1;
                  live.currentAuthority?.();
                } catch (error) {
                  authorityError ??= error;
                  reply = finishAttempted ? 2 : 0;
                  // No terminal request was offered before OPEN/current-authority refusal.
                  // An unknown posted request can still commit after an active read.
                  // Inspect only after proved non-commit; otherwise retain the seal.
                  if (
                    !closing &&
                    finishAttempted &&
                    opened &&
                    error instanceof ControlStoreWorkerError &&
                    error.commit === 'not-committed'
                  ) {
                    try {
                      const retained = openWorkspaceReadDb(live.dataRoot, targetWorkspaceId);
                      try {
                        const decision = inspectCapture(
                          retained,
                          targetWorkspaceId,
                          input.backupId
                        );
                        if (decision?.state === 'active' || decision?.state === 'abandoned')
                          reply = 0;
                      } finally {
                        retained.sqlite.close();
                      }
                    } catch {
                      // Unreadable or missing truth leaves the sealed generation unknown.
                    }
                  }
                }
              }
            }
          } catch (error) {
            ok = false;
            authorityError ??=
              error instanceof FileAdmissionError
                ? new WorkspaceRecoveryError(
                    'capacity-exceeded',
                    'Capture capacity is unavailable.'
                  )
                : error;
          }
          if (closing) return;
          host.postMessage({ ok, result: reply });
          Atomics.store(signal, 0, 1);
          Atomics.notify(signal, 0);
        };
        host.on('message', (value: Parameters<typeof handleControlMessage>[0]) => {
          if (closing) return;
          // Register before invoking the original callback: result/failure may settle inline.
          let settle!: () => void;
          const job = new Promise<void>((resolve) => {
            settle = resolve;
          });
          controlJobs.add(job);
          const complete = () => {
            controlJobs.delete(job);
            settle();
          };
          void handleControlMessage(value).then(complete, (error: unknown) => {
            if (authorityError === undefined) authorityError = error;
            else if (authorityError !== error)
              authorityError = new AggregateError(
                [authorityError, error],
                'Capture control settlement failed.'
              );
            reject(authorityError);
            complete();
          });
        });
      }
    );
    live.currentAuthority?.();
  } catch (error) {
    authorityError ??= error;
  } finally {
    closing = true;
    let cleanupFailure: unknown;
    try {
      await worker?.terminate();
    } catch (error) {
      cleanupFailure = error;
    }
    // No new callback starts after closing. Join the accepted originals before releasing
    // their freeze, reservations or active slot; Worker exit alone does not join listeners.
    await Promise.all(controlJobs);
    // Drain rejection is observed when acquired; its native owner has already
    // released the failed hold. Late successful acquisition still belongs here.
    await drained;
    try {
      await nativeCaptureClient?.finishCaptureReads(
        `workspace:${workspaceDbPath(live.dataRoot, targetWorkspaceId)}`
      );
      resumeNative?.();
      if (input.purpose === 'move' && captureFreeze) {
        // Before a pin a refused MOVE reopens; uncertain retained truth keeps its fence.
        try {
          const retained = openWorkspaceReadDb(live.dataRoot, targetWorkspaceId);
          try {
            if (!inspectCapture(retained, targetWorkspaceId, input.backupId))
              captureFreeze.release();
            else if (
              !cleanupFailure &&
              getControlStoreWorkerClient().ownsWorkspaceFreeze(
                live.dataRoot,
                targetWorkspaceId,
                captureFreeze
              )
            ) {
              // The original capture Worker has exited. Preserve exclusion, but let the exact
              // retained capture rejoin it for an explicit finish or abandon decision.
              refuseScope(live.dataRoot, {
                scope: 'workspace',
                id: targetWorkspaceId,
                check: 'recovery',
              });
              getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(
                live.dataRoot,
                targetWorkspaceId,
                {
                  captureId: input.backupId,
                }
              );
            }
          } finally {
            retained.sqlite.close();
          }
        } catch {
          /* Unknown retained truth keeps MOVE exclusion. */
        }
      } else if (captureFreeze !== live.freezeOwner) captureFreeze?.release();
    } catch (error) {
      cleanupFailure ??= error;
    }
    for (const reservation of reservations.values()) {
      try {
        reservation.release();
      } catch (error) {
        cleanupFailure ??= error;
      }
    }
    releaseReplayRead?.();
    captureWorkerActive = undefined;
    authorityError ??= cleanupFailure;
  }
  if (authorityError) throw authorityError;
  if (
    live.freezeOwner &&
    !getControlStoreWorkerClient().ownsWorkspaceFreeze(
      live.dataRoot,
      targetWorkspaceId,
      live.freezeOwner
    )
  )
    refuse('recovery-required');
  if (result === null) return undefined;
  if (!result) refuse('recovery-required');
  const captured = result;
  // Online handlers consume the report; explicit internal readers keep the existing
  // manifest property without cloning a complete graph across the thread boundary.
  return {
    ...captured,
    get manifest() {
      return readWorkspaceBackupManifest(captured.bundleRoot);
    },
  } as WorkspaceBackupCreateResult;
}

/**
 * Captures the fenced live target, stopped authority under its lock, or a verified read-only parent.
 * Core recurring history uses its existing portable paths; scheduler authority never travels.
 */
async function captureWorkspaceBackup(
  input: CaptureInput,
  phase?: (phase: WorkspaceCapturePhase, path?: string, identity?: string) => number | undefined,
  prepareSource?: (proof: RecoveryProof, admission: CaptureInput['admission']) => Promise<void>,
  archivedCut?: ArchivedDeletionCut
): Promise<WorkspaceBackupCreateResult> {
  let lock: DataRootLock | undefined;
  let staging: ReturnType<typeof privateRoot> | undefined;
  let reservation: FileStorageReservation | undefined;
  let ownedOutput = false;
  let captureFinished = false;
  let startedAt: string | undefined;
  let captureDb: ReturnType<typeof bindWorkspaceSqlite> | undefined;
  const live = input.source.kind === 'live-workspace';
  const cutMetadata = new Map<string, { bytes: number; mode: number }>();
  const immutableCut: WorkspaceBackupManifest['inventory'][number][] = [];
  let liveCut:
    | {
        accounts: { ownerId: string; memberIds: string[]; privateAudienceRefs: string[] };
        recurring: ReturnType<typeof readRecurringPortableCoreCut>;
      }
    | undefined;
  try {
    phase?.('preflight');
    if (
      !isEntityId('ws', input.workspaceId) ||
      !isEntityId('wsbak', input.backupId) ||
      !isEntityId('dep', input.expectedSourceDeploymentId) ||
      !['backup', 'move'].includes(input.purpose)
    )
      refuse('invalid-arguments');
    const sourceRoot = resolve(
      input.source.kind === 'data-root-backup' ? input.source.backupRoot : input.source.dataRoot
    );
    if (!existsSync(sourceRoot)) refuse('source-unavailable');
    realDirectory(sourceRoot);
    if (input.source.kind === 'stopped-data-root' && !archivedCut) {
      try {
        lock = acquireDataRootLock(sourceRoot, { bootId: randomUUID() });
      } catch (error) {
        if (error instanceof DataRootLockError) refuse('root-locked');
        failure(error, 'source-unavailable');
      }
    }
    const verifiedParent =
      input.source.kind === 'data-root-backup' ? parent(sourceRoot) : undefined;
    const deploymentId = readDataRootLayoutMarker(sourceRoot).deploymentId;
    if (
      deploymentId !== input.expectedSourceDeploymentId ||
      (verifiedParent && verifiedParent.sourceDeploymentId !== deploymentId)
    )
      refuse('deployment-mismatch');
    const source: WorkspaceBackupSourceReport = live
      ? { kind: 'live-workspace' }
      : verifiedParent
        ? {
            kind: 'data-root-backup',
            dataRootBackupId: verifiedParent.id,
            consistency: verifiedParent.consistency,
          }
        : { kind: 'stopped-data-root' };
    if (lock) {
      try {
        await withStoppedServerOwnerReadConnection(sourceRoot, 'nanohost', lock, (sqlite) =>
          validateNanoHostCaptureHistory(sqlite, input.workspaceId)
        );
      } catch (error) {
        failure(error, 'source-unavailable');
      }
    }
    const stoppedLifecycle = lock
      ? readWorkspaceLifecycleAtRoot(sourceRoot, input.workspaceId)
      : undefined;
    const readOnlyCut =
      !!archivedCut || (stoppedLifecycle?.state === 'archived' && input.purpose === 'backup');
    if (lock && !readOnlyCut && stoppedLifecycle?.state !== 'active')
      refuse('workspace-unavailable');
    const sourceWorkspace = join(sourceRoot, 'workspaces', input.workspaceId);
    const sourceDatabase = workspaceDbPath(sourceRoot, input.workspaceId);
    const sourceDatabaseEntry = relative(sourceWorkspace, sourceDatabase);
    if (!(await stat(sourceDatabase).catch(() => null))?.isFile()) refuse('workspace-unavailable');
    if (readOnlyCut) {
      for (const [suffix, maximum] of [
        ['-wal', 0],
        ['-journal', 0],
      ] as const) {
        try {
          const sidecar = await lstat(`${sourceDatabase}${suffix}`);
          if (!sidecar.isFile() || sidecar.size > maximum) refuse('recovery-required');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
    const output = resolve(input.bundleRoot);
    if (
      output === sourceRoot ||
      (!live && !archivedCut && output.startsWith(`${sourceRoot}${sep}`)) ||
      sourceRoot.startsWith(`${output}${sep}`)
    )
      refuse('unsafe-path');
    if (live || archivedCut) {
      if (
        output !== join(sourceRoot, 'server/backups/workspaces', input.workspaceId, input.backupId)
      )
        refuse('unsafe-path');
      ensureCanonicalDirectory(dirname(output));
    }
    realDirectory(dirname(output));
    if (lstatSync(output, { throwIfNoEntry: false })) {
      realDirectory(output);
      let previous: WorkspaceBackupManifest;
      try {
        previous = readWorkspaceBackupManifest(output);
      } catch {
        refuse('candidate-conflict');
      }
      if (archivedCut) refuse('candidate-conflict');
      if (previous.backupId !== input.backupId) refuse('candidate-conflict');
      if (
        previous.workspaceId !== input.workspaceId ||
        previous.sourceDeploymentId !== deploymentId ||
        previous.purpose !== input.purpose
      )
        refuse('request-conflict');
      if (input.purpose !== 'backup' || !existsSync(join(output, 'seal.json')))
        refuse('recovery-required');
      if (live) {
        phase?.('authority');
        const retained = openWorkspaceReadDb(sourceRoot, input.workspaceId);
        try {
          if (inspectCapture(retained, input.workspaceId, input.backupId)?.state !== 'finished')
            refuse('recovery-required');
        } finally {
          retained.sqlite.close();
        }
        staging = privateRoot(input.stagingParent, input.workspaceId);
        const saved = await stageWorkspaceBackup({
          ...input,
          candidateRoot: join(staging.container, 'retry'),
          expectedWorkspaceId: input.workspaceId,
          expectedSourceDeploymentId: deploymentId,
          snapshotSource: {
            dataRoot: sourceRoot,
            source: {
              kind: 'local-snapshot',
              workspaceId: input.workspaceId,
              backupId: input.backupId,
            },
          },
        });
        phase?.('authority');
        return {
          bundleRoot: output,
          manifest: saved.manifest,
          report: { ...saved.report, source },
          purpose: 'backup' as const,
          disposition: 'sealed' as const,
        };
      }
      staging = privateRoot(input.stagingParent, input.workspaceId);
      const staged = await stageWorkspaceBackup({
        ...input,
        expectedWorkspaceId: input.workspaceId,
        expectedSourceDeploymentId: deploymentId,
        candidateRoot: join(staging.container, 'retry'),
        purpose: 'backup',
      });
      if (verifiedParent && !isDeepStrictEqual(verifiedParent, parent(sourceRoot)))
        refuse('parent-backup-invalid');
      return {
        bundleRoot: input.bundleRoot,
        manifest: staged.manifest,
        report: { ...staged.report, source },
        purpose: 'backup',
        disposition: 'sealed',
      };
    }
    if (live) {
      staging = privateRoot(dirname(output), input.workspaceId);
      reservation = input.admission.reserve({
        stagingBytes: 1_048_576n,
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: 0n,
      });
      phase?.('freeze');
      phase?.('drain');
      phase?.('core-pin');
      const sqlite = new Database(join(sourceRoot, 'server/db/core.sqlite'), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        sqlite.pragma('query_only = ON');
        const core = bindCoreSqlite(sqlite, sourceRoot);
        liveCut = sqlite.transaction(() => ({
          accounts: {
            ownerId: sqlite
              .prepare(
                "SELECT owner_user_id FROM workspace_registry WHERE workspace_id=? AND status='active' AND lifecycle_state <> 'deleted'"
              )
              .pluck()
              .get(input.workspaceId) as string,
            memberIds: sqlite
              .prepare(
                "SELECT user_id FROM workspace_members WHERE workspace_id=? AND status='active' ORDER BY user_id"
              )
              .pluck()
              .all(input.workspaceId) as string[],
            privateAudienceRefs: [],
          },
          recurring: readRecurringPortableCoreCut(core, input.workspaceId),
        }))();
      } finally {
        sqlite.close();
      }
    }
    phase?.('enumeration');
    const sourceFiles = files(sourceWorkspace, live ? cutMetadata : undefined).filter(
      (file) =>
        file === sourceDatabaseEntry ||
        (file !== 'db/workspace.sqlite' && !/^db\/ws_.*\.gen_\d+\.sqlite$/.test(file))
    );
    if (live) {
      for (const path of cutMetadata.keys()) {
        if (/^db\/(?:workspace|ws_.*\.gen_\d+)\.sqlite$/.test(path) && path !== sourceDatabaseEntry)
          cutMetadata.delete(path);
      }
    }
    const total = sourceFiles.reduce(
      (n, p) =>
        n +
        (cutMetadata.get(p)?.bytes ?? lstatSync(join(sourceWorkspace, p)).size) +
        (cutMetadata.get(`${p}-wal`)?.bytes ?? 0),
      1_048_576
    );
    reservation?.release();
    reservation = input.admission.reserve({
      stagingBytes:
        BigInt(total) * 3n +
        (live ? 0n : BigInt(lstatSync(join(sourceRoot, 'server/db/core.sqlite')).size)),
      extractionBytes: 0n,
      derivativeBytes: 0n,
      publicationBytes: 0n,
    });
    mkdirSync(output, { mode: 0o700 });
    ownedOutput = true;
    if (!live) syncCanonicalDirectory(dirname(output));
    staging ??= privateRoot(dirname(output), input.workspaceId);
    if (readOnlyCut) startedAt = new Date().toISOString();
    else if (!verifiedParent) {
      if (live) {
        const path = workspaceDbPath(sourceRoot, input.workspaceId);
        const identity = await capturePinIdentity(path);
        const pinOwner = phase?.('pin', undefined, identity);
        if (pinOwner === 0) {
          if ((await capturePinIdentity(path)) !== identity) refuse('recovery-required');
          const writer = captureDatabase(sourceRoot, input.workspaceId);
          try {
            protectCapture(writer, input.workspaceId, input.backupId, {
              origin: input.origin ?? 'manual',
            });
          } finally {
            writer.sqlite.close();
          }
        } else if (pinOwner !== 1) refuse('recovery-required');
        const reader = openWorkspaceReadDb(sourceRoot, input.workspaceId);
        try {
          const pin = inspectCapture(reader, input.workspaceId, input.backupId);
          if (pin?.state !== 'active' || pin.origin !== (input.origin ?? 'manual'))
            refuse('recovery-required');
          startedAt = pin.createdAt;
        } finally {
          reader.sqlite.close();
        }
        phase?.('pin-end');
      } else {
        const sourceDb = database(sourceDatabase);
        sourceDb.close();
        captureDb = captureDatabase(sourceRoot, input.workspaceId);
        startedAt = protectCapture(captureDb, input.workspaceId, input.backupId, {
          origin: input.origin ?? 'manual',
        }).createdAt;
      }
    }
    phase?.('mutable-copy');
    for (const path of sourceFiles) {
      if (!live) reservation.assertAvailable();
      const archiveEntry = path === sourceDatabaseEntry ? 'db/workspace.sqlite' : path;
      const destination = join(staging.workspaceRoot, archiveEntry);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      const currentDatabase =
        path === sourceDatabaseEntry || /^light-apps\/[^/]+\/data.sqlite$/.test(path);
      const original = join(sourceWorkspace, path);
      const mode = cutMetadata.get(path)?.mode ?? lstatSync(original).mode & 0o777;
      if (live && /^evidence\/backend\/sha256\/[0-9a-f]{64}$/.test(path)) {
        // The existing native content owner publishes these create-only and never sweeps committed digest objects.
        // Active capture protection remains retained until seal; mutable/expiry-owned families stay in the frozen cut.
        immutableCut.push({
          path,
          bytes: cutMetadata.get(path)!.bytes,
          sha256: `sha256:${path.split('/').at(-1)!}`,
          mode,
        });
        continue;
      }
      if (readOnlyCut && path === sourceDatabaseEntry) {
        // W5 synced and closed this selected database. A raw read avoids creating
        // derived WAL or SHM files when the retired source directory is read-only.
        await copyFileForCut({
          sourcePath: original,
          destinationPath: destination,
          mode,
          maxBytes: 2_147_483_648,
        });
        continue;
      }
      if (live && !currentDatabase) {
        await copyFileForCut({
          sourcePath: original,
          destinationPath: destination,
          mode,
          maxBytes: 2_147_483_648,
        });
      } else if (verifiedParent || !currentDatabase) {
        const entry = verifiedParent?.contentInventory.find(
          (e) => e.path === `workspaces/${input.workspaceId}/${path}`
        );
        if (verifiedParent && (!entry || entry.bytes !== lstatSync(original).size))
          refuse('parent-backup-invalid');
        copyBytes(original, destination, entry?.digest);
      }
      if (currentDatabase) {
        // A single database-copy method, including WAL: SQLite's backup API.
        phase?.('db-backup', original);
        const db = live
          ? new Database(original, { readonly: true, fileMustExist: true })
          : database(verifiedParent ? destination : original);
        try {
          await db.backup(`${destination}.capture`);
        } finally {
          db.close();
        }
        renameSync(`${destination}.capture`, destination);
        chmodSync(destination, mode);
        if (live) {
          cutMetadata.delete(path);
          cutMetadata.set(archiveEntry, { bytes: lstatSync(destination).size, mode });
        }
        phase?.('mutable-copy', original);
      }
    }
    if (verifiedParent) {
      captureDb = captureDatabase(staging.container, input.workspaceId);
      startedAt = protectCapture(captureDb, input.workspaceId, input.backupId).createdAt;
    }
    // All mutable bytes are independent. Only exactly protected create-only native objects remain live-dependent.
    if (live) phase?.('cut');
    phase?.('post-cut-validation');
    // Canonical readers resolve native file-backed bodies inside the private cut.
    // Materialize protected bytes only after release; pool publication still reuses
    // existing objects and independently verifies their original digest.
    for (const entry of immutableCut) {
      const pooled = join(dirname(output), 'objects', entry.sha256.slice(7));
      const destination = join(staging.workspaceRoot, entry.path);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      const copied = await copyFileForCut({
        sourcePath: existsSync(pooled) ? pooled : join(sourceWorkspace, entry.path),
        destinationPath: destination,
        mode: entry.mode,
        maxBytes: 2_147_483_648,
      });
      if (copied.bytes !== entry.bytes) refuse('incomplete-closure');
    }
    const openArchivedCut = () =>
      bindWorkspaceSqlite(
        database(join(staging!.workspaceRoot, 'db/workspace.sqlite')),
        staging!.container,
        input.workspaceId
      );
    archivedCut?.checkRetention(openArchivedCut);
    const facts = graph(staging.container, input.workspaceId);
    if (live) await validateCaptureHistory(staging.container, input.workspaceId, sourceRoot);
    for (const { markers } of facts.formats)
      for (const [key, value] of Object.entries(markers))
        if (input.supportedDatabaseFormats[key] !== value) refuse('unsupported-format');
    const coreSource = join(sourceRoot, 'server/db/core.sqlite');
    // H1 opens Core only after making a private copy; no SQLite operation touches its parent.
    const corePath = join(staging.container, 'core.sqlite');
    if (live) {
      // Core facts were cut synchronously before file I/O; no whole-Core copy belongs to a live Workspace.
    } else if (verifiedParent) {
      const entry = verifiedParent.contentInventory.find((e) => e.path === 'server/db/core.sqlite');
      if (!entry || entry.bytes !== lstatSync(coreSource).size) refuse('parent-backup-invalid');
      copyBytes(coreSource, corePath, entry.digest);
    } else {
      const db = database(coreSource);
      try {
        await db.backup(corePath);
      } finally {
        db.close();
      }
    }
    const core = live ? undefined : database(corePath);
    let hasRecurring = false;
    let accounts: WorkspaceBackupManifest['accounts'];
    try {
      const owner =
        liveCut?.accounts.ownerId ??
        (core!
          .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id=?')
          .pluck()
          .get(input.workspaceId) as string | undefined);
      if (!isEntityId('usr', owner)) refuse('workspace-unavailable');
      const memberIds =
        liveCut?.accounts.memberIds ??
        (core!
          .prepare(
            "SELECT user_id FROM workspace_members WHERE workspace_id=? AND status='active' ORDER BY user_id"
          )
          .pluck()
          .all(input.workspaceId) as string[]);
      // Core owns native rows. Its existing portable owner emits inert history, never queue authority.
      const recurring = exportRecurringPortableHistory(
        core ? bindCoreSqlite(core, staging.container) : undefined,
        input.workspaceId,
        facts.inheritedRecurring,
        [...facts.references.turns].map(([id, threadId]) => ({ id, threadId })),
        liveCut?.recurring
      );
      validateRecurringPortableHistory(JSON.stringify(recurring));
      hasRecurring =
        facts.inheritedRecurring !== null ||
        recurring.schedules.length > 0 ||
        recurring.occurrences.length > 0 ||
        recurring.expiredRanges.length > 0;
      if (hasRecurring) {
        mkdirSync(join(staging.workspaceRoot, 'records'), { recursive: true, mode: 0o700 });
        const portableFiles = new Map<string, string>();
        for (const [family, path] of Object.entries(RECURRING_PORTABLE_PATHS)) {
          const rows = recurring[family as keyof typeof RECURRING_PORTABLE_PATHS];
          const text = rows.map((row) => `${JSON.stringify(row)}\n`).join('');
          writeFileSync(join(staging.workspaceRoot, path), text, { flag: 'wx', mode: 0o600 });
          portableFiles.set(path, text);
          if (live) cutMetadata.set(path, { bytes: Buffer.byteLength(text), mode: 0o600 });
        }
        readRecurringPortableFiles(portableFiles, facts.references);
      }
      if (memberIds.some((id) => !isEntityId('usr', id))) refuse('invalid-database');
      accounts = {
        ownerId: owner,
        memberIds: memberIds.filter((id) => isEntityId('usr', id)),
        privateAudienceRefs: facts.privateAudienceRefs,
      };
    } finally {
      core?.close();
    }
    if (verifiedParent && !isDeepStrictEqual(verifiedParent, parent(sourceRoot)))
      refuse('parent-backup-invalid');
    if (!startedAt) refuse('invalid-database');
    // Close before inventory: no WAL/SHM or active SQLite handle travels.
    captureDb?.sqlite.close();
    captureDb = undefined;
    if (!live) closePrivateBytes(staging.workspaceRoot);
    const inventory = [
      ...(live
        ? [...cutMetadata.keys()].filter(
            (path) => !/(?:-wal|-shm)$/.test(path) && !immutableCut.some((e) => e.path === path)
          )
        : files(staging.workspaceRoot)
      ).map((path) => ({
        path,
        bytes: cutMetadata.get(path)?.bytes ?? lstatSync(join(staging!.workspaceRoot, path)).size,
        sha256: copyBytes(join(staging!.workspaceRoot, path)),
        mode:
          cutMetadata.get(path)?.mode ?? lstatSync(join(staging!.workspaceRoot, path)).mode & 0o777,
      })),
      ...immutableCut,
    ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const manifest = parseWorkspaceBackupManifest({
      format: 'openkit-workspace-backup',
      version: 1,
      purpose: input.purpose,
      backupId: input.backupId,
      workspaceId: input.workspaceId,
      sourceDeploymentId: deploymentId,
      knowledgeBaseIds: facts.knowledgeBaseIds,
      capturedRevision: facts.capturedRevision,
      priorMoves: [],
      release: input.expectedRelease,
      databaseFormats: facts.formats,
      requiredFeatures: hasRecurring ? [RECURRING_PORTABLE_FEATURE] : [],
      capture: {
        startedAt,
        completedAt: new Date().toISOString(),
        consistency: live && input.purpose === 'backup' ? 'workspace-consistent' : 'quiescent',
      },
      inventory,
      inventoryDigest: digest(JSON.stringify(inventory)),
      coverage: {
        includedAuthorities: ['workspace-control', 'workspace-content', 'knowledge', 'light-apps'],
        snapshotRoots: [...new Set(inventory.map((e) => e.path.split('/')[0]!))],
        omittedProjections: [...omitted],
        omittedVolumes: [],
        externalDependencies: facts.externalDependencies,
      },
      accounts,
    });
    if (live) {
      phase?.('pool');
      const objectRoot = join(dirname(output), 'objects');
      ensureCanonicalDirectory(objectRoot);
      for (const entry of inventory) {
        const object = join(objectRoot, entry.sha256.slice(7));
        if (existsSync(object)) {
          await copyStorageFile({
            sourcePath: object,
            expectedBytes: entry.bytes,
            expectedSha256: entry.sha256,
            maxBytes: 2_147_483_648,
          });
        } else {
          const original = join(staging.workspaceRoot, entry.path);
          await copyStorageFile({
            sourcePath: original,
            destinationPath: object,
            expectedBytes: entry.bytes,
            expectedSha256: entry.sha256,
            mode: 0o444,
            maxBytes: 2_147_483_648,
          });
        }
      }
      syncCanonicalDirectory(objectRoot);
      phase?.('authority');
    }
    const metadata = `${JSON.stringify(manifest)}\n`;
    const manifestDigest = digest(metadata);
    // Remove only empty directories, which the exact file-inventory format does not represent.
    const prune = (root: string) => {
      for (const name of readdirSync(root)) {
        const p = join(root, name);
        if (lstatSync(p).isDirectory()) {
          prune(p);
          if (!readdirSync(p).length) rmSync(p, { recursive: true });
        }
      }
    };
    if (!live) {
      writeFileSync(join(staging.workspaceRoot, 'manifest.json'), metadata, {
        flag: 'wx',
        mode: 0o600,
      });
      prune(staging.workspaceRoot);
      syncCanonicalTree(staging.workspaceRoot);
    }
    const seal =
      input.purpose === 'backup'
        ? JSON.stringify({
            format: 'openkit-workspace-backup-seal',
            version: 1,
            backupId: input.backupId,
            purpose: input.purpose,
            manifestDigest,
          })
        : undefined;
    if (!live && seal !== undefined) {
      writeFileSync(join(staging.workspaceRoot, 'seal.json'), seal, { flag: 'wx', mode: 0o600 });
      syncCanonicalTree(staging.workspaceRoot);
      await withVerifiedWorkspaceBackupBundle(
        {
          ...input,
          supportedRequiredFeatures: input.supportedRequiredFeatures ?? [
            RECURRING_PORTABLE_FEATURE,
          ],
          bundleRoot: staging.workspaceRoot,
        },
        async () => undefined
      );
    }
    if (archivedCut) {
      archivedCut.sealClosure(openArchivedCut, manifestDigest);
      closePrivateDatabaseBytes(staging.workspaceRoot, 'db/workspace.sqlite');
    }
    reservation.assertAvailable();
    if (live) {
      await publishDurableFile({ destinationPath: join(output, 'manifest.json'), bytes: metadata });
      phase?.('authority');
      if (seal !== undefined)
        await publishDurableFile({
          destinationPath: join(output, 'seal.json'),
          bytes: seal,
        });
      phase?.('authority');
    } else publishCanonicalPath(staging.workspaceRoot, output);
    if (input.purpose === 'backup') {
      const finish = phase?.('finish');
      if (live) {
        // Only the original native FULL acknowledgement establishes finished. Unknown
        // completion retains the seal for inspection; a proved active decision does not.
        captureFinished = finish !== 0;
        if (finish !== 1) refuse('recovery-required');
      } else if (readOnlyCut) {
        captureFinished = true;
      } else if (!verifiedParent) {
        const writer = captureDatabase(sourceRoot, input.workspaceId);
        try {
          try {
            captureFinished = true;
            completeCapture(writer, input.workspaceId, input.backupId);
          } catch (error) {
            // An acknowledgement can be lost after the durable decision. Keep its exact sealed bytes.
            const decision = inspectCapture(writer, input.workspaceId, input.backupId);
            if (decision?.state === 'active' || decision?.state === 'abandoned')
              captureFinished = false;
            throw error;
          }
        } finally {
          writer.sqlite.close();
        }
      }
    }
    const common = {
      bundleRoot: input.bundleRoot,
      manifest,
      report: { ...report(manifest, manifestDigest, facts), source },
    };
    if (input.purpose === 'move' && !verifiedParent) {
      const proof: RecoveryProof = {
        input: {
          command: 'capture',
          source: live ? { kind: 'live-workspace' } : input.source,
          workspaceId: input.workspaceId,
          expectedSourceDeploymentId: deploymentId,
          bundleRoot: output,
          backupId: input.backupId,
          purpose: 'move',
        },
        manifest,
        capture: common.report,
        result: recoveryReport('capture', 'prepared', common.report),
      };
      if (live) {
        if (!prepareSource) refuse('recovery-required');
        await prepareSource(proof, input.admission);
      } else {
        const core = openExistingCoreDbWithIntegrityCheck(sourceRoot);
        try {
          prepareRecoveryExecution(core, input.backupId, output, proof);
        } finally {
          core.sqlite.close();
        }
      }
    }
    return input.purpose === 'backup'
      ? { ...common, purpose: 'backup', disposition: 'sealed' }
      : { ...common, purpose: 'move', disposition: 'prepared' };
  } catch (error) {
    // An unfinished capture has no transferable marker. A lost finish ACK cannot erase a committed generation.
    if (ownedOutput && !captureFinished) {
      if (archivedCut) await removePrivateTree(input.bundleRoot);
      else rmSync(join(input.bundleRoot, 'seal.json'), { force: true });
    }
    if (error instanceof OperationError) throw error;
    return failure(error, 'invalid-database');
  } finally {
    captureDb?.sqlite.close();
    lock?.release();
    phase?.('cleanup');
    if (staging) rmSync(staging.container, { recursive: true, force: true });
    phase?.('cleanup-end');
    reservation?.release();
  }
}

/** Verifies a sealed bundle, then copies identity-mapped bytes into an absent private candidate; never admits or boots it. */
export async function stageWorkspaceBackup(
  input: WorkspaceBackupStageInput
): Promise<WorkspaceBackupStageResult> {
  let staging: ReturnType<typeof privateRoot> | undefined;
  let reserved: FileStorageReservation | undefined;
  let owned = false;
  try {
    realDirectory(dirname(input.candidateRoot));
    if (lstatSync(input.candidateRoot, { throwIfNoEntry: false })) refuse('candidate-conflict');
    const verify = input.snapshotSource
      ? <T>(
          policy: WorkspaceBackupVerificationInput,
          consume: (
            bundle: import('./workspace-backup-bundle.js').VerifiedWorkspaceBackupBundle
          ) => Promise<T>
        ) => withVerifiedWorkspaceSnapshotSource({ ...policy, ...input.snapshotSource! }, consume)
      : withVerifiedWorkspaceBackupBundle;
    return await verify(
      {
        ...input,
        supportedRequiredFeatures: input.supportedRequiredFeatures ?? [RECURRING_PORTABLE_FEATURE],
      },
      async (bundle) => {
        const { manifest } = bundle;
        if (
          manifest.workspaceId !== input.expectedWorkspaceId ||
          manifest.sourceDeploymentId !== input.expectedSourceDeploymentId
        )
          refuse('deployment-mismatch');
        if (manifest.purpose !== input.purpose) refuse('invalid-bundle');
        reserved = input.admission.reserve({
          stagingBytes: BigInt(bundle.totalBytes),
          extractionBytes: 0n,
          derivativeBytes: 0n,
          publicationBytes: 0n,
        });
        mkdirSync(input.candidateRoot, { mode: 0o700 });
        owned = true;
        staging = privateRoot(dirname(input.candidateRoot), manifest.workspaceId);
        await materializeWorkspaceBackupInventory(
          staging.workspaceRoot,
          manifest.inventory,
          bundle,
          reserved
        );
        const facts = graph(
          staging.container,
          manifest.workspaceId,
          manifest.capturedRevision,
          manifest.requiredFeatures
        );
        if (
          facts.formats.length !== manifest.databaseFormats.length ||
          facts.formats.some(
            (actual) =>
              !isDeepStrictEqual(
                actual.markers,
                manifest.databaseFormats.find((declared) => declared.path === actual.path)?.markers
              )
          ) ||
          !isDeepStrictEqual(facts.knowledgeBaseIds, manifest.knowledgeBaseIds)
        )
          refuse('unsupported-format');
        for (const entry of manifest.inventory)
          if (copyBytes(join(staging.workspaceRoot, entry.path)) !== entry.sha256)
            refuse('invalid-database');
        closePrivateBytes(staging.workspaceRoot);
        publishCanonicalPath(staging.workspaceRoot, input.candidateRoot);
        return {
          disposition: 'staged',
          candidateRoot: input.candidateRoot,
          manifest,
          report: report(manifest, bundle.manifestDigest, facts),
        };
      }
    );
  } catch (error) {
    if (owned) rmSync(input.candidateRoot, { recursive: true, force: true });
    // Live source acquisition is an admission refusal, not invalid retained bytes.
    if (error instanceof OperationError && error.code === 'workspace_frozen') throw error;
    return failure(error, 'invalid-bundle');
  } finally {
    if (staging) rmSync(staging.container, { recursive: true, force: true });
    reserved?.release();
  }
}

/** Revalidates the sanitized private image and inventories the bytes its final records reference. */
export async function inventorySanitizedWorkspace(dataRoot: string, workspaceId: string) {
  graph(dataRoot, workspaceId);
  const root = join(dataRoot, 'workspaces', workspaceId);
  const inventory = [];
  for (const path of files(root)) {
    inventory.push({
      path,
      ...(await copyStorageFile({ sourcePath: join(root, path), maxBytes: 2_147_483_648 })),
    });
  }
  return inventory;
}

/** Proves an H1 cut still equals the stopped source before its first local MOVE ownership binding. */
export function assertWorkspaceBackupCut(
  dataRoot: string,
  candidate: string,
  manifest: WorkspaceBackupManifest,
  core: ReturnType<typeof bindCoreSqlite>
): void {
  const root = join(dataRoot, 'workspaces', manifest.workspaceId);
  const facts = graph(dataRoot, manifest.workspaceId, manifest.capturedRevision);
  const expected = manifest.inventory.filter(
    (entry) => !recurringPaths.some((path) => path === entry.path)
  );
  const selected = workspaceDbPath(dataRoot, manifest.workspaceId);
  const sourceFiles = files(root).map((file) =>
    join(root, file) === selected ? 'db/workspace.sqlite' : file
  );
  if (!isDeepStrictEqual(sourceFiles.sort(), expected.map((entry) => entry.path).sort()))
    refuse('request-conflict');
  const databaseDigest = (path: string) => {
    const db = database(path);
    try {
      const hash = createHash('sha256');
      const tables = db
        .prepare(
          "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name <> 'workspace_capture_records' ORDER BY name"
        )
        .all() as { name: string; sql: string }[];
      for (const table of tables) {
        hash.update(JSON.stringify(table));
        const columns = (
          db.pragma(`table_info(${quoteIdent(table.name)})`) as { name: string }[]
        ).map((column) => quoteIdent(column.name));
        for (const row of db
          .prepare(`SELECT * FROM ${quoteIdent(table.name)} ORDER BY ${columns.join(',')}`)
          .safeIntegers()
          .iterate())
          hash.update(
            JSON.stringify(row, (_key, value) =>
              typeof value === 'bigint' ? { int64: value.toString() } : value
            )
          );
      }
      return hash.digest('hex');
    } finally {
      db.close();
    }
  };
  for (const entry of expected) {
    const path = entry.path === 'db/workspace.sqlite' ? selected : join(root, entry.path);
    if ((lstatSync(path).mode & 0o777) !== entry.mode) refuse('request-conflict');
    const currentDatabase =
      entry.path === 'db/workspace.sqlite' || /^light-apps\/[^/]+\/data.sqlite$/.test(entry.path);
    if (
      currentDatabase
        ? databaseDigest(path) !== databaseDigest(join(candidate, entry.path))
        : copyBytes(path) !== entry.sha256
    )
      refuse('request-conflict');
  }
  const owner = core.sqlite
    .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id=?')
    .pluck()
    .get(manifest.workspaceId);
  const members = core.sqlite
    .prepare(
      "SELECT user_id FROM workspace_members WHERE workspace_id=? AND status='active' ORDER BY user_id"
    )
    .pluck()
    .all(manifest.workspaceId);
  if (
    owner !== manifest.accounts.ownerId ||
    !isDeepStrictEqual(members, [...manifest.accounts.memberIds].sort())
  )
    refuse('request-conflict');
  const recurring = exportRecurringPortableHistory(
    core,
    manifest.workspaceId,
    facts.inheritedRecurring,
    [...facts.references.turns].map(([id, threadId]) => ({ id, threadId }))
  );
  for (const [family, path] of Object.entries(RECURRING_PORTABLE_PATHS)) {
    const rows = recurring[family as keyof typeof RECURRING_PORTABLE_PATHS];
    const text = existsSync(join(candidate, path))
      ? readFileSync(join(candidate, path), 'utf8')
      : '';
    if (rows.map((row) => `${JSON.stringify(row)}\n`).join('') !== text) refuse('request-conflict');
  }
}

/** Preserves the existing safe domain refusal envelope at concrete online recovery joins. */
export async function invokeWorkspaceRecoveryOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError || error instanceof WorkspaceBackupBundleError)
      throw new OperationError(error.code, error.message, 409, { cause: error });
    if (
      error instanceof ControlStoreWorkerError &&
      error.domain?.operation === 'recovery-target-preparation'
    )
      throw new OperationError(error.domain.code, error.domain.message, error.domain.status, {
        cause: error,
      });
    throw error;
  }
}

/** Supplies current administrator, build and storage owners for online Workspace snapshots. */
export function workspaceSnapshotOperationPolicy(
  dependencies: OperationInvocationDependencies,
  context: AdmittedOperationContext
) {
  const { coreDb, dataRoot, fileAdmission, store } = dependencies;
  if (!coreDb)
    throw new OperationError('recovery_required', 'Administrator authority is unavailable.', 503);
  if (!dataRoot || !fileAdmission || !store)
    throw new OperationError(
      'operation_storage_unavailable',
      'Workspace snapshot storage is unavailable.',
      503
    );
  const currentAuthority = () => {
    try {
      requireAdministratorOperation(coreDb, publicOperationActor(context), 'api.call');
    } catch (cause) {
      if (cause instanceof DeploymentAdminRequiredError)
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause }
        );
      if (cause instanceof OperationError) throw cause;
      const failure = projectOperationError(cause);
      throw new OperationError(
        failure?.code ?? 'internal_error',
        failure?.message ?? 'Internal Server Error',
        failure?.status ?? 500,
        { cause }
      );
    }
  };
  currentAuthority();
  const release = dependencies.diagnosticsServices?.releaseIdentity;
  if (!release?.sourceCommit)
    throw new OperationError(
      'operation_storage_unavailable',
      'The server build identity is unknown; install a build with its source commit.',
      503
    );
  const stagingParent = join(dataRoot, 'server/backups');
  ensureCanonicalDirectory(stagingParent);
  realDirectory(stagingParent);
  return {
    coreDb,
    dataRoot,
    store,
    actor: publicOperationActor(context),
    currentAuthority,
    verification: {
      stagingParent,
      admission: fileAdmission,
      expectedRelease: {
        version: release.releaseTag ?? 'source',
        buildId: release.sourceCommit,
      },
      ...WORKSPACE_BACKUP_POLICY,
    },
  };
}

// Online readers acquire here; Main already holds acquisition admission for sealed replay.
function workspaceSnapshotLocalSource(
  input: { readonly workspaceId: string; readonly backupId: string },
  owned: ReturnType<typeof workspaceSnapshotOperationPolicy>
) {
  let movedOutDigest: string | null = null;
  return {
    dataRoot: owned.dataRoot,
    source: { kind: 'local-snapshot' as const, ...input },
    acquireSource: () => {
      let release = getControlStoreWorkerClient().enterWorkspaceMutation(
        owned.dataRoot,
        input.workspaceId
      );
      if (!release) {
        // A finished MOVE retains its exact source exclusion while supplying the sealed bundle.
        owned.currentAuthority();
        const proof = readRecoveryExecution(owned.coreDb, input.backupId);
        const source = readNativeProduct(
          nativeProductScope(owned.dataRoot, { kind: 'workspace', workspaceId: input.workspaceId }),
          'workspace',
          input.workspaceId
        );
        const movedOut = source?.record.movedOut as
          | { backupId?: string; manifestDigest?: string }
          | undefined;
        if (
          !proof ||
          proof.workspace_id !== input.workspaceId ||
          proof.backup_id !== input.backupId ||
          proof.purpose !== 'move' ||
          proof.state !== 'finished' ||
          !['capture', 'move-out'].includes(proof.proof.input.command) ||
          source?.revision !== proof.proof.manifest.capturedRevision + 1 ||
          !/^sha256:[0-9a-f]{64}$/.test(proof.proof.capture.manifestDigest) ||
          movedOut?.backupId !== input.backupId ||
          movedOut.manifestDigest !== proof.proof.capture.manifestDigest
        )
          throw new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409, {
            details: { workspaceId: input.workspaceId, retryable: true },
          });
        const freeze = resumeWorkspaceCaptureOwner(
          owned.coreDb,
          input.workspaceId,
          input.backupId,
          () =>
            readWorkspaceRecoveryBlockers(
              { ...owned, workspaceId: input.workspaceId, operation: 'restore' },
              { captureId: input.backupId }
            )
        );
        if (freeze.status !== 'frozen') refuse('recovery-required');
        release = freeze.release;
        movedOutDigest = proof.proof.capture.manifestDigest;
      }
      try {
        owned.currentAuthority();
        const reader = getWorkspaceProductReadHandle(
          workspaceDbPath(owned.dataRoot, input.workspaceId),
          { kind: 'workspace', workspaceId: input.workspaceId }
        );
        const capture = inspectCapture(
          bindWorkspaceSqlite(reader.sqlite, owned.dataRoot, input.workspaceId),
          input.workspaceId,
          input.backupId
        );
        // Restoring an older cut may omit this independently sealed generation's source row.
        if (capture && capture.state !== 'finished') refuse('recovery-required');
      } catch (error) {
        release();
        throw error;
      }
      return release;
    },
    /** Checks the independent verified copy before the source proof can expose its bytes. */
    assertManifestDigest: (manifestDigest: string) => {
      if (movedOutDigest !== null && manifestDigest !== movedOutDigest) refuse('recovery-required');
    },
  };
}
/** Verifies one local generation through the same bounded staging and graph owner as backup-verify. */
export async function inspectWorkspaceSnapshot(
  input: { readonly workspaceId: string; readonly backupId: string },
  owned: ReturnType<typeof workspaceSnapshotOperationPolicy>,
  freeze?: WorkspaceFrozenAdmission
) {
  const assertOwner = () => {
    owned.currentAuthority();
    if (
      freeze &&
      !getControlStoreWorkerClient().ownsWorkspaceRecoveryOrigin(
        owned.dataRoot,
        input.workspaceId,
        freeze,
        captureRecoveryOrigin(owned.coreDb, input.workspaceId, input.backupId)
      )
    )
      refuse('recovery-required');
  };
  assertOwner();
  const container = privateRoot(owned.verification.stagingParent, input.workspaceId);
  try {
    const metadata = freeze
      ? await readWorkspaceSnapshotMetadata({
          ...owned.verification,
          dataRoot: owned.dataRoot,
          ...input,
          allowPreparedMove: true,
        })
      : undefined;
    assertOwner();
    const source = freeze ? undefined : workspaceSnapshotLocalSource(input, owned);
    const result = await stageWorkspaceBackup({
      ...owned.verification,
      bundleRoot: join(
        owned.dataRoot,
        'server/backups/workspaces',
        input.workspaceId,
        input.backupId
      ),
      snapshotSource: freeze
        ? {
            dataRoot: owned.dataRoot,
            source: { kind: 'local-snapshot', ...input },
          }
        : source!,
      expectedWorkspaceId: input.workspaceId,
      expectedSourceDeploymentId: readDataRootLayoutMarker(owned.dataRoot).deploymentId,
      purpose: metadata?.manifest.purpose ?? 'backup',
      ...(freeze ? { allowPreparedMove: true } : {}),
      candidateRoot: join(container.container, 'verified'),
    });
    source?.assertManifestDigest(result.report.manifestDigest);
    assertOwner();
    if (
      freeze &&
      result.manifest.purpose === 'move' &&
      !readRecoveryExecution(owned.coreDb, input.backupId)
    )
      assertWorkspaceBackupCut(owned.dataRoot, result.candidateRoot, result.manifest, owned.coreDb);
    return result;
  } finally {
    rmSync(container.container, { recursive: true, force: true });
  }
}

/** Complete online operator joins; existing backup, bundle and Kernel owners retain their decisions. */
export function createWorkspaceSnapshotOperationImplementations(
  dependencies: OperationInvocationDependencies
) {
  type Definitions = typeof WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
  type Input<K extends keyof Definitions> = import('zod').infer<Definitions[K]['inputSchema']>;
  const invoke = invokeWorkspaceRecoveryOperation;
  const policy = (context: AdmittedOperationContext) =>
    workspaceSnapshotOperationPolicy(dependencies, context);
  return {
    'workspace.backup-capture': (
      input: Input<'workspace.backup-capture'>,
      context: AdmittedOperationContext
    ) =>
      invoke(async () => {
        const owned = policy(context);
        const captured = await createWorkspaceBackup({
          ...owned.verification,
          ...input,
          source: {
            kind: 'live-workspace',
            ...owned,
            canReadThread: (threadId) =>
              isThreadIdVisible(
                owned.store,
                input.workspaceId,
                threadId,
                publicOperationActor(context)?.userId,
                true,
                'thread.read',
                { kind: 'user', userId: publicOperationActor(context)!.userId }
              ),
          },
          expectedSourceDeploymentId: readDataRootLayoutMarker(owned.dataRoot).deploymentId,
          bundleRoot: join(
            owned.dataRoot,
            'server/backups/workspaces',
            input.workspaceId,
            input.backupId
          ),
        });
        owned.currentAuthority();
        return WorkspaceSnapshotReportSchema.parse(
          recoveryReport('capture', captured.disposition, captured.report)
        );
      }),
    'workspace.backup-verify': (
      input: Input<'workspace.backup-verify'>,
      context: AdmittedOperationContext
    ) =>
      invoke(async () => {
        const result = await inspectWorkspaceSnapshot(input, policy(context));
        return WorkspaceSnapshotReportSchema.parse(
          recoveryReport('verify', 'verified', result.report)
        );
      }),
    'workspace.backup-download': (
      input: Input<'workspace.backup-download'>,
      context: AdmittedOperationContext
    ): Promise<Response> =>
      invoke(async () => {
        const owned = policy(context);
        const source = workspaceSnapshotLocalSource(input, owned);
        // Verification acquires independent copies before exposing a stream. Keep its callback alive until cancellation or completion.
        return new Promise<Response>((resolveResponse, rejectResponse) => {
          void withVerifiedWorkspaceSnapshotSource(
            {
              ...owned.verification,
              includeMetadata: true,
              ...source,
            },
            async (bundle) => {
              source.assertManifestDigest(bundle.manifestDigest);
              owned.currentAuthority();
              const chunks = async function* () {
                for (const path of ['manifest.json', 'seal.json']) {
                  const buffers: Buffer[] = [];
                  for await (const chunk of bundle.readFile(path)) buffers.push(Buffer.from(chunk));
                  owned.currentAuthority();
                  const bytes = Buffer.concat(buffers);
                  yield workspaceArchiveHeader(path, 'file', bytes.length, 0o600);
                  yield bytes;
                  if (bytes.length % 512) yield Buffer.alloc(512 - (bytes.length % 512));
                }
                for (const inventory of bundle.manifest.inventory) {
                  owned.currentAuthority();
                  yield workspaceArchiveHeader(
                    inventory.path,
                    'file',
                    inventory.bytes,
                    inventory.mode
                  );
                  for await (const chunk of bundle.readFile(inventory.path)) {
                    owned.currentAuthority();
                    yield Buffer.from(chunk);
                  }
                  if (inventory.bytes % 512) yield Buffer.alloc(512 - (inventory.bytes % 512));
                }
                yield Buffer.alloc(1024);
              };
              const archive = Readable.from(chunks(), { objectMode: false, highWaterMark: 65536 });
              const compressed = createZstdCompress();
              const completion = pipeline(archive, compressed, { signal: context.signal });
              resolveResponse(
                new Response(Readable.toWeb(compressed) as ReadableStream, {
                  headers: {
                    'content-type': 'application/octet-stream',
                    'cache-control': 'no-store',
                  },
                })
              );
              await completion;
            }
          ).catch(rejectResponse);
        });
      }),
  };
}
