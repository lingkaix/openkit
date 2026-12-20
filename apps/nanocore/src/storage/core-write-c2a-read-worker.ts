import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessagePort } from 'node:worker_threads';
import { nanoHostIncarnationIdFromBackendSessionId, readRetainedV1 } from '@openkit/protocol';
import {
  StagedWorkspaceReviewReaderSchema,
  WorkspaceChangeSetReaderSchema,
  WorkspaceSyncReviewItemSchema,
  WorkspaceSyncReviewPatchPayloadSchema,
  workspaceSyncReviewPatchBytes,
} from '@openkit/protocol/retained';
import type Database from 'better-sqlite3';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  registerWorkspaceMembershipReader,
  workspaceMemberReadColumns,
} from '../auth/workspace-membership-context.js';
import { readWorkspaceAuthorityInWorker } from '../auth/workspace-membership-native.js';
import { evaluateLiveWorkspaceCaptureAbandonState } from '../bootstrap/workspace-recovery.js';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import {
  getAttentionForRecipientInDb,
  pageAttentionForRecipientInDb,
} from '../notifications/attention.js';
import { readPolicyStatementUseCount } from '../policy/permission-decisions.js';
import type { CleanupProjectionInput } from '../runtime/administrator-cleanup-view.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import {
  readExecutionJournalEndedSteps,
  readExecutionJournalInvocation,
  readExecutionJournalLinkedInspections,
  readExecutionJournalRoot,
  WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION,
} from '../runtime/execution-journal.js';
import type { ExecutionStepKind } from '../runtime/execution-step-journal.js';
import {
  deriveNanoHostSandboxDeleteRequestId,
  nanoHostExactDeleteDigest,
} from '../runtime/nanohost-effect-identity.js';
import { readWorkerTerminalFacts, readWorkerTerminalFence } from '../runtime/runtime-evidence.js';
import { listWorkspaceReconciliationRecords } from '../runtime/workspace-reconciliation-read.js';
import {
  readWorkspaceCollection,
  WorkspaceCollectionIdentitySchema,
} from '../runtime/workspace-snapshot-chain.js';
import {
  type CommandRequestRecord,
  getCommandRequestRecordFromDb,
  readNavigationPendingReceiptSizes,
  readPendingCommandRequestRecords,
} from './command-request-records.js';
import { readCommunicationDisclosure } from './communication-disclosure-native.js';
import { readChannelInboundProof } from './communication-inbound-native.js';
import {
  readCommunicationBinding,
  readCommunicationBindingForAccount,
  readPairingChallengeUser,
  readPendingPairingAuditInDb,
} from './communication-pairing-native.js';
import { commandInputHash, readWorkerCollectionLoss } from './control-store-input.js';
import { openControlStoreProductReadHandle, readProduct } from './control-store-product-records.js';
import { listWorkspaceExecutionIdsByWorkId } from './control-store-read-metadata.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  hasCoreWorkerFinalIntake,
  nanoHostTerminalReleaseWorkspaceStep,
  readCoreWorkerFailureClose,
} from './core-journal-native.js';
import type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import { executeProductReadback } from './core-write-readback-worker.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReadRequest,
  CaptureGateReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
  RetainedReadCut,
} from './core-write-reads.js';
import {
  membershipQueries,
  nanoHostQueries,
  pairedQueries,
  projectRuntimeCleanupView,
  readWorkerTerminalInvocation,
  retainedWorkspaceQueries,
  workerRefusalPredecessor,
  workspaceQueries,
} from './core-write-reads.js';
import {
  bindCoreSqlite,
  bindWorkspaceSqlite,
  readWorkspaceLifecycle,
  readWorkspaceRegistryStatus,
  type WorkspaceDb,
} from './db.js';
import {
  coreDbPath,
  serverStoragePath,
  userDbPath,
  workspaceDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import { hasPendingUserMigrations } from './migrate.js';
import {
  executeBoundedSnapshotRead,
  runInVerifiedShortSnapshot,
  type VerifiedReadOpening,
} from './nanohost-core-reads.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { workspaceMembers } from './schema/workspace-membership.js';
import { serverWorkProductQueries } from './server-thread-records.js';
import { readServerCallUsageIds, serverWorkLedgerQueries } from './server-work-call.js';
import { inspectServerWorkContainmentEvidence } from './server-work-evidence.js';
import {
  isServerWorkPublished,
  readServerWorkIntent,
  readServerWorkLocalReceipt,
  readStagedServerWork,
} from './server-work-intents.js';
import {
  readThreadReadReceipt,
  readThreadReadReceiptByteSize,
} from './thread-read-membership-native.js';
import { readOriginalTurnRun } from './turn-launch-records.js';
import { userProductQueries } from './user-memory-records.js';
import {
  readAdmittedObservationCutoff,
  readControlWorkObservationTurnBinding,
} from './work-observations.js';
import {
  AgentEnvironmentSnapshotReadError,
  readWorkspaceProductProjectionInWorker,
  type WorkspaceProductProjectionInput,
  type WorkspaceProductProjectionResult,
} from './workspace-file-records.js';

const userQueries = {
  'user.statement-uses': (
    db: import('./db.js').UserDb,
    reference: Parameters<typeof readPolicyStatementUseCount>[1]
  ) => readPolicyStatementUseCount(db, reference),
  'user.command-receipt': getCommandRequestRecordFromDb,
  ...userProductQueries,
  'user.readiness': (db: import('./db.js').UserDb) => !hasPendingUserMigrations(db.sqlite),
  'user.thread-membership': readThreadReadReceipt,
  'user.thread-window': (
    db: import('./db.js').UserDb,
    workspaceId: string,
    threadId: string,
    maxBytes: number
  ) => {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Invalid receipt budget.');
    const bytes = readThreadReadReceiptByteSize(db, workspaceId, threadId);
    return {
      bytes,
      items: bytes > maxBytes ? null : readThreadReadReceipt(db, workspaceId, threadId),
    };
  },
} as const;
const localOwnerQueries = {
  ...nanoHostQueries,
  'communication.binding': readCommunicationBinding,
  'communication.account': readCommunicationBindingForAccount,
  'communication.challenge-user': readPairingChallengeUser,
  'communication.disclosure': readCommunicationDisclosure,
  'communication.inbound-proof': readChannelInboundProof,
  'communication.delivery': (sqlite: Database.Database, id: string, userId: string) =>
    getAttentionForRecipientInDb(sqlite, id, userId, () => true),
  'communication.recipient-page': (
    sqlite: Database.Database,
    userId: string,
    page: Parameters<typeof pageAttentionForRecipientInDb>[2]
  ) => pageAttentionForRecipientInDb(sqlite, userId, page, () => true),
  'server-work.intent': readServerWorkIntent,
  'server-work.observation-binding': (
    sqlite: Database.Database,
    threadId: string,
    turnId: string
  ) => readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }),
  'server-work.observation-cutoff': (sqlite: Database.Database, threadId: string, turnId: string) =>
    readControlWorkObservationTurnBinding(sqlite, { kind: 'server' }, { threadId, turnId }).turn
      .observationCutoff?.summary,
  'server-work.staged': readStagedServerWork,
  'server-work.local-receipt': readServerWorkLocalReceipt,
  ...serverWorkLedgerQueries,
  'server-work.usage-ids': readServerCallUsageIds,
  'server-work.published': isServerWorkPublished,
  'server-work.containment': inspectServerWorkContainmentEvidence,
  'communication.pending-pairing-audit': readPendingPairingAuditInDb,
} as const;

const ownerQueries: typeof localOwnerQueries & typeof serverWorkProductQueries = {
  ...localOwnerQueries,
  ...serverWorkProductQueries,
};

// The synchronous authorizer may consult only the Workspace already pinned by this
// verified read. No second opener, retained connection or membership cache.
let membershipPeer: WorkspaceDb | undefined;
const captureQueries = {
  'core.retained-capture-records': (
    db: WorkspaceDb,
    workspaceId: string,
    collectionIds: readonly string[]
  ) => {
    const records = listWorkspaceReconciliationRecords(db, workspaceId);
    return {
      databasePath: db.sqlite.name,
      records: records.filter((row) => collectionIds.some((id) => row.id === `wrr_capture_${id}`)),
    };
  },
  'core.retained-capture-attachment': (
    db: WorkspaceDb,
    workspaceId: string,
    threadId: string,
    turnId: string,
    attemptId: string
  ) => {
    const { launch } = readOriginalTurnRun(db.sqlite, workspaceId, threadId, turnId, attemptId);
    const turn = readProduct(db.sqlite, { kind: 'workspace', workspaceId }, 'turn', turnId)?.record;
    return {
      threadId: turn?.threadId,
      agentId: turn?.agentId,
      launchId: launch.launchId,
      packageSnapshotId: launch.packageSnapshotId,
      retainedStorage: launch.retainedStorage,
    };
  },
  'core.retained-capture-collection': (
    db: WorkspaceDb,
    workspaceId: string,
    storageRef: string,
    workSlot: string,
    collectionId: string
  ) => {
    const retained = db.sqlite
      .prepare(
        'SELECT schema_version AS schemaVersion, identity_json AS identity FROM workspace_snapshot_collections WHERE workspace_id=? AND storage_ref=? AND work_slot=? AND collection_id=?'
      )
      .get(workspaceId, storageRef, workSlot, collectionId) as
      | { schemaVersion: unknown; identity: string }
      | undefined;
    if (!retained) return null;
    const identity = readRetainedV1(retained, () =>
      WorkspaceCollectionIdentitySchema.parse(JSON.parse(retained.identity))
    );
    if (
      identity.workspaceId !== workspaceId ||
      identity.storageRef !== storageRef ||
      identity.workSlot !== workSlot ||
      identity.collectionId !== collectionId
    )
      throw new Error('Workspace collection row conflicts with its identity.');
    const receipt = readWorkspaceCollection(db, identity);
    if (!receipt) throw new Error('Workspace collection disappeared during verification.');
    return { identity, result: receipt.result, hasCandidate: receipt.candidate !== null };
  },
  'core.retained-capture-bundle': (db: WorkspaceDb, workspaceId: string, collectionId: string) =>
    listStoredWorkspaceEvidenceBundles(db, workspaceId).find(
      (row) => row.id === `evb_capture_${collectionId}`
    ) ?? null,
} as const;
type OwnerQueries = typeof ownerQueries &
  typeof captureQueries &
  typeof pairedQueries &
  typeof workspaceQueries &
  typeof userQueries;
export type OwnerReadQueries = {
  readonly [Name in keyof OwnerQueries]: {
    readonly params: Parameters<OwnerQueries[Name]> extends [unknown, ...infer Args]
      ? Readonly<Args>
      : never;
    readonly result: ReturnType<OwnerQueries[Name]>;
  };
} & {
  readonly 'core.workspace-authority-read': {
    readonly params: Parameters<typeof readWorkspaceAuthorityInWorker>[1];
    readonly result: ReturnType<typeof readWorkspaceAuthorityInWorker>;
  };
  readonly 'workspace.knowledge-head-row': {
    readonly params: { readonly workspaceId: string; readonly knowledgeBaseId: string };
    readonly result: {
      readonly workspaceId: string;
      readonly knowledgeBaseId: string;
      readonly recordJson: string;
      readonly unambiguous: number;
    } | null;
  };
  readonly 'workspace.product-projection': {
    readonly params: WorkspaceProductProjectionInput;
    readonly result: WorkspaceProductProjectionResult;
  };
  readonly 'core.thread-dashboard-facts': {
    readonly params: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string | null;
      readonly userIds: readonly string[];
    };
    readonly result: {
      readonly admission: {
        readonly status: string;
        readonly modelId: string | null;
        readonly enqueuedAt: string;
        readonly queueEntryId: string;
      } | null;
      readonly queuePosition: number | null;
      readonly userDisplayNames: Readonly<Record<string, string>>;
    };
  };
  readonly 'workspace.pending-proof-receipts': {
    readonly params: {
      readonly workspaceId: string;
      readonly threadIds: readonly string[];
      readonly pendingLimit: number;
      readonly remainingItems: number;
      readonly remainingBytes: number;
    };
    readonly result: {
      readonly receiptsByRequestId: Readonly<
        Record<
          string,
          {
            readonly receipts: readonly CommandRequestRecord[];
            readonly itemCount: number;
            readonly byteLength: number;
            readonly boundExceeded?: true | undefined;
          }
        >
      >;
    };
  };
  readonly 'workspace.observation-cutoff': {
    readonly params: {
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly launchId?: string | null;
    };
    readonly result: ReturnType<typeof readAdmittedObservationCutoff> | null;
  };
};

function workerTurnAdmissionRoot(
  db: WorkspaceDb,
  { turnId, predecessor }: CoreWriteReadQueryMap['workspace.worker-turn-root']['params']
): CoreWriteReadQueryMap['workspace.worker-turn-root']['result'] {
  if (!predecessor) {
    if (listWorkspaceExecutionIdsByWorkId(db, turnId).length !== 0)
      throw new Error('Worker journal requires its original unexecuted admission.');
    return null;
  }
  const root = workerTurnRoot(db, turnId);
  const terminal = readWorkerTerminalInvocation(db, root);
  if (
    root.phase !== 'open' ||
    terminal?.state !== 'cancelled' ||
    terminal.control.attemptId !== predecessor.attemptId ||
    !isDeepStrictEqual(terminal.control.outputRefs, [predecessor.fenceRef])
  )
    throw new Error('Successor requires the exact predecessor Workspace fence.');
  return root;
}

function workerTurnRoot(db: WorkspaceDb, turnId: string) {
  const executions = listWorkspaceExecutionIdsByWorkId(db, turnId);
  if (executions.length !== 1)
    throw new Error('Worker Turn requires exactly one admitted execution.');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: db.workspaceId },
    executionId: executions[0]!.id,
  };
  const root = readExecutionJournalRoot(db, ref);
  if (
    root.definitionVersion !== WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION ||
    root.workId !== turnId
  )
    throw new Error('Worker Turn journal definition or owner conflicts.');
  return root;
}

function workerTurnJournal(
  db: WorkspaceDb,
  { turnId, selection }: CoreWriteReadQueryMap['workspace.worker-turn-journal']['params']
): CoreWriteReadQueryMap['workspace.worker-turn-journal']['result'] {
  const root = workerTurnRoot(db, turnId);
  const ref = root.ref;
  if (selection.kind === 'root') return { kind: 'root', root };
  if (selection.kind === 'ended') {
    if (selection.executionId !== ref.executionId)
      throw new Error('Worker Turn execution changed.');
    return { kind: 'ended', steps: readExecutionJournalEndedSteps(db, root) };
  }
  const expected = selection.ref.execution;
  if (
    expected.executionId !== ref.executionId ||
    expected.owner.kind !== 'workspace' ||
    expected.owner.workspaceId !== db.workspaceId
  )
    throw new Error('Worker Turn invocation owner changed.');
  const step = { execution: ref, stepId: selection.ref.stepId };
  return selection.kind === 'linked'
    ? { kind: 'linked', links: readExecutionJournalLinkedInspections(db, step) }
    : { kind: 'invocation', invocation: readExecutionJournalInvocation(db, step) };
}

/** Project the six original occurrences from a single verified Workspace WAL snapshot. */
function releaseSteps(
  db: WorkspaceDb,
  attempt: CoreWriteReadQueryMap['workspace.release-steps']['params']
): CoreWriteReadQueryMap['workspace.release-steps']['result'] {
  const executions = listWorkspaceExecutionIdsByWorkId(db, attempt.turnId);
  if (executions.length !== 1)
    throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
  const ref = {
    owner: { kind: 'workspace' as const, workspaceId: attempt.workspaceId },
    executionId: executions[0]!.id,
  };
  const root = readExecutionJournalRoot(db, ref);
  const completed = readExecutionJournalEndedSteps(db, root)
    .filter((step) => step.state === 'completed' && step.control.attemptId === attempt.attemptId)
    .map((step) => ({ step, carriage: readExecutionJournalInvocation(db, step.ref).carriage }));
  const proof = (kind: ExecutionStepKind, operation: string) => {
    const matches = completed.filter(
      ({ step, carriage }) =>
        carriage.operation === operation &&
        (step.control.kind === kind ||
          (kind === 'collect' &&
            step.control.kind === 'inspect-cleanup' &&
            readWorkerCollectionLoss(step.control.outputRefs)?.operation === operation))
    );
    if (matches.length !== 1)
      throw new ControlStoreWorkerError('owner-recovery-required', 'not-committed');
    return nanoHostTerminalReleaseWorkspaceStep(matches[0]!.step, matches[0]!.carriage);
  };
  return {
    workspaceExecutionId: ref.executionId,
    workspaceSteps: {
      terminal: proof('terminal-publication', 'worker.terminal-publication'),
      output: proof('collect', 'worker.collect.publication'),
      evidence: proof('collect', 'worker.collect.transcript'),
      collection: proof('collect', 'worker.collect.capture'),
      consume: proof('consume-receipt', 'turn.start'),
      release: proof('release', 'worker.release'),
    },
  };
}

function containmentDelete(
  workspace: WorkspaceDb,
  { member, placement }: CoreWriteReadQueryMap['workspace.containment-delete']['params']
): CoreWriteReadQueryMap['workspace.containment-delete']['result'] {
  const { attemptId, turnId, workspaceId, sandboxBindingRef } = member;
  const sandboxId = nanoHostIncarnationIdFromBackendSessionId(member.backendSessionId);
  // B carries the Delete in its own journal, keyed by the incarnation's creator.
  if (nanoHostIncarnationIdFromBackendSessionId(placement.backendSessionId) !== sandboxId)
    throw new Error('Containment Delete does not name the original Sandbox incarnation.');
  const requestId = deriveNanoHostSandboxDeleteRequestId(placement, placement.attemptId, sandboxId);
  const rows = workspace.sqlite
    .prepare(`SELECT e.id AS executionId, s.step_id AS stepId
            FROM control_executions e JOIN control_execution_steps s ON e.id=s.execution_id
            WHERE e.work_id=? AND e.definition_version=?
              AND json_extract(s.control_json,'$.attemptId')=?
              AND json_extract(s.control_json,'$.kind')='inspect-cleanup'
              AND json_extract(s.invocation_json,'$.carriage.operation')='sandbox.delete'
              AND json_extract(s.invocation_json,'$.carriage.requestId')=? LIMIT 2`)
    .all(turnId, WORKSPACE_WORKER_TURN_EXECUTION_DEFINITION, attemptId, requestId) as {
    executionId: string;
    stepId: string;
  }[];
  if (!rows.length) return 'missing';
  if (rows.length !== 1) return 'unproved';
  const { executionId, stepId } = rows[0]!;
  const deletion = readExecutionJournalInvocation(workspace, {
    execution: { owner: { kind: 'workspace', workspaceId }, executionId },
    stepId,
  });
  const result = nanoHostExactDeleteDigest(placement);
  if (
    deletion.state !== 'completed' ||
    deletion.control.kind !== 'inspect-cleanup' ||
    deletion.control.operationId !== requestId ||
    deletion.carriage.bindingRef !== sandboxBindingRef ||
    deletion.control.target?.targetId !== placement.runtimeTargetId ||
    !isDeepStrictEqual(deletion.control.outputRefs, [result])
  )
    return 'unproved';
  const consumed = readExecutionJournalLinkedInspections(workspace, deletion.ref).filter(
    ({ inspection }) =>
      inspection.state === 'completed' &&
      inspection.control.kind === 'consume-receipt' &&
      inspection.control.attemptId === attemptId &&
      inspection.control.operationId === requestId &&
      inspection.control.fingerprint ===
        commandInputHash({ child: deletion.control.fingerprint, result }) &&
      isDeepStrictEqual(inspection.control.inputRefs, [result]) &&
      isDeepStrictEqual(inspection.control.outputRefs, [result])
  );
  return consumed.length === 1 ? 'consumed' : 'unproved';
}

function executeSnapshot(
  opening: VerifiedReadOpening,
  request: BoundedSnapshotReadRequest,
  readerGeneration: ReaderGeneration,
  [corePeer, workspacePeer]: readonly (VerifiedReadOpening | undefined)[],
  cut?: RetainedReadCut
) {
  const selection = cut?.workspace;
  if (selection) {
    const root = opening.dataRoot;
    const core = request.queryName.startsWith('core.') ? opening : corePeer;
    const workspace = core === opening ? corePeer : workspacePeer;
    const mismatch = () => ({
      state: 'unavailable' as const,
      kind: 'opening-mismatch' as const,
      reason: 'Retained Workspace selection changed.',
    });
    if (
      !root ||
      !core ||
      opening.openingGeneration !== request.expectedOpeningGeneration ||
      core.path !== coreDbPath(root) ||
      core.dataRoot !== root ||
      !workspace ||
      workspace.dataRoot !== root ||
      workspace.path !==
        workspaceGenerationPath(
          join(root, 'workspaces', selection.workspaceId),
          selection.workspaceId,
          selection.generation
        )
    )
      return mismatch();
    return runInVerifiedShortSnapshot(
      core,
      core.openingGeneration,
      request.deadline,
      (coreSqlite) => {
        const coreDb = bindCoreSqlite(coreSqlite, root);
        const lifecycle = readWorkspaceLifecycle(coreSqlite, selection.workspaceId);
        if (
          (lifecycle ? lifecycle.generation : 1) !== selection.generation ||
          (lifecycle?.revision ?? 0) !== selection.revision ||
          readWorkspaceRegistryStatus(coreDb, selection.workspaceId) !== selection.status
        )
          return mismatch();
        return runInVerifiedShortSnapshot(
          workspace,
          workspace.openingGeneration,
          request.deadline,
          (sqlite) => {
            const workspaceId = selection.workspaceId;
            openControlStoreProductReadHandle(
              workspace.path,
              { kind: 'workspace', workspaceId },
              sqlite
            );
            const workspaceDb = bindWorkspaceSqlite(sqlite, root, workspaceId);
            if (cut.anchors)
              return executeBoundedSnapshotRead(
                opening,
                request,
                readerGeneration,
                cut.anchors,
                workspaceDb
              );
            if (Object.hasOwn(captureQueries, request.queryName)) {
              const params = request.params;
              if (!Array.isArray(params) || params[0] !== workspaceId || core !== opening)
                return mismatch();
              const query = captureQueries[request.queryName as keyof typeof captureQueries];
              return {
                state: 'value' as const,
                openingGeneration: opening.openingGeneration,
                readerGeneration,
                value: Reflect.apply(query, undefined, [workspaceDb, ...params]),
              };
            }
            const params = request.params;
            if (
              !Array.isArray(params) ||
              params[0] !== workspaceId ||
              params[1] !== selection.status ||
              opening.path !== serverStoragePath(root, 'nanohost') ||
              !Object.hasOwn(retainedWorkspaceQueries, request.queryName)
            )
              return mismatch();
            const query =
              retainedWorkspaceQueries[request.queryName as keyof typeof retainedWorkspaceQueries];
            return runInVerifiedShortSnapshot(
              opening,
              request.expectedOpeningGeneration,
              request.deadline,
              (native) => ({
                state: 'value' as const,
                openingGeneration: opening.openingGeneration,
                readerGeneration,
                value: Reflect.apply(query, undefined, [
                  { core: coreDb, sqlite: native, workspaceDb },
                  ...params,
                ]),
              })
            );
          }
        );
      }
    );
  }
  if (Object.hasOwn(retainedWorkspaceQueries, request.queryName))
    return {
      state: 'unavailable' as const,
      kind: 'opening-mismatch' as const,
      reason: 'Retained Workspace peer is missing.',
    };
  if (Object.hasOwn(userQueries, request.queryName)) {
    const name = request.queryName as keyof typeof userQueries;
    const scope = request.userScope;
    if (
      !scope ||
      !Array.isArray(request.params) ||
      opening.path !== userDbPath(scope.dataRoot, scope.userId) ||
      opening.databaseKey !== `user:${opening.path}`
    )
      return { state: 'failed-verification' as const, reason: 'Invalid User snapshot binding.' };
    const args = request.params;
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = {
          scope: 'user' as const,
          dataRoot: scope.dataRoot,
          userId: scope.userId,
          sqlite,
        };
        if (name !== 'user.readiness' && hasPendingUserMigrations(sqlite))
          return {
            state: 'failed-verification' as const,
            reason: 'User storage requires migration.',
          };
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: Reflect.apply(userQueries[name], undefined, [db, ...args]),
        };
      }
    );
  }
  const withWorkspace = Object.hasOwn(workspaceQueries, request.queryName);
  if (withWorkspace || Object.hasOwn(pairedQueries, request.queryName)) {
    const root = opening.dataRoot;
    if (
      !corePeer ||
      !root ||
      corePeer.dataRoot !== root ||
      corePeer.path !== coreDbPath(root) ||
      opening.path !== serverStoragePath(root, 'nanohost') ||
      !Array.isArray(request.params)
    )
      return { state: 'failed-verification' as const, reason: 'Invalid Native/Core pair.' };
    const params = request.params;
    const query = withWorkspace
      ? workspaceQueries[request.queryName as keyof typeof workspaceQueries]
      : pairedQueries[request.queryName as keyof typeof pairedQueries];
    return runInVerifiedShortSnapshot(
      corePeer,
      corePeer.openingGeneration,
      request.deadline,
      (coreSqlite) =>
        runInVerifiedShortSnapshot(
          opening,
          request.expectedOpeningGeneration,
          request.deadline,
          (sqlite) => {
            const execute = (workspaceDb?: WorkspaceDb) => ({
              state: 'value' as const,
              openingGeneration: opening.openingGeneration,
              readerGeneration,
              value: Reflect.apply(query, undefined, [
                { core: bindCoreSqlite(coreSqlite, root), sqlite, workspaceDb },
                ...params,
              ]),
            });
            if (!withWorkspace) return execute();
            const workspaceId = params[0];
            if (
              !workspacePeer ||
              typeof workspaceId !== 'string' ||
              workspacePeer.dataRoot !== root ||
              workspacePeer.path !== workspaceDbPath(root, workspaceId)
            )
              return { state: 'failed-verification' as const, reason: 'Invalid Workspace peer.' };
            return runInVerifiedShortSnapshot(
              workspacePeer,
              workspacePeer.openingGeneration,
              request.deadline,
              (workspace) => {
                const db = bindWorkspaceSqlite(workspace, root, workspaceId);
                if (!Object.hasOwn(membershipQueries, request.queryName)) return execute(db);
                if (membershipPeer) throw new Error('Nested Workspace authority observation.');
                membershipPeer = db;
                try {
                  return execute(db);
                } finally {
                  membershipPeer = undefined;
                }
              }
            );
          }
        )
    );
  }
  if (
    request.queryName === 'workspace.harness-invocation' ||
    request.queryName === 'core.idle-invocation'
  ) {
    const root = opening.dataRoot;
    const ref = request.params as CoreWriteReadQueryMap['workspace.harness-invocation']['params'];
    const owner = ref.execution.owner;
    if (
      !root ||
      (request.queryName === 'core.idle-invocation'
        ? owner.kind !== 'server' ||
          opening.path !== coreDbPath(root) ||
          !ref.execution.executionId.startsWith('idle-cleanup:')
        : owner.kind !== 'workspace' || opening.path !== workspaceDbPath(root, owner.workspaceId))
    )
      return { state: 'failed-verification' as const, reason: 'Invalid invocation owner.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: readExecutionJournalInvocation(
          owner.kind === 'workspace'
            ? bindWorkspaceSqlite(sqlite, root, owner.workspaceId)
            : bindCoreSqlite(sqlite, root),
          ref
        ),
      })
    );
  }
  if (
    request.queryName === 'core.scheduler-attempt' ||
    request.queryName === 'core.worker-attempt-status' ||
    request.queryName === 'core.worker-refusal-predecessor' ||
    request.queryName === 'core.worker-refused-submission' ||
    request.queryName === 'core.worker-failure-close'
  ) {
    const { attemptId, path } =
      request.params as CoreWriteReadQueryMap['core.scheduler-attempt']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== path || opening.path !== coreDbPath(root))
      return { state: 'failed-verification' as const, reason: 'Invalid Core attempt binding.' };
    return runInVerifiedShortSnapshot<CoreWriteReadQueryMap[typeof request.queryName]['result']>(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const core = bindCoreSqlite(sqlite, root);
        const reply = {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
        };
        if (request.queryName === 'core.worker-failure-close')
          return { ...reply, value: readCoreWorkerFailureClose(core, attemptId) };
        const attempt = requireSchedulerExecutionAttempt(core, attemptId);
        if (request.queryName === 'core.worker-refusal-predecessor')
          return { ...reply, value: workerRefusalPredecessor(core, attempt)?.attemptId ?? null };
        if (request.queryName === 'core.worker-attempt-status')
          return {
            ...reply,
            value: { attempt, finalIntake: hasCoreWorkerFinalIntake(core, attemptId) },
          };
        if (
          request.queryName === 'core.worker-refused-submission' &&
          attempt.operationId !== null &&
          readRetainedNanoHostSubmission(core, attemptId)
        )
          return { ...reply, value: null };
        return { ...reply, value: attempt };
      }
    );
  }
  if (request.queryName === 'core.cleanup-view') {
    const root = opening.dataRoot;
    if (!root || opening.path !== coreDbPath(root))
      return { state: 'failed-verification' as const, reason: 'Invalid cleanup binding.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: projectRuntimeCleanupView(
          bindCoreSqlite(sqlite, root),
          request.params as CleanupProjectionInput
        ),
      })
    );
  }
  if (request.queryName === 'workspace.containment-delete') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.containment-delete']['params'];
    const root = opening.dataRoot;
    const { workspaceId } = params.member;
    if (!root || opening.path !== workspaceDbPath(root, workspaceId))
      return { state: 'failed-verification' as const, reason: 'Invalid containment binding.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: containmentDelete(bindWorkspaceSqlite(sqlite, root, workspaceId), params),
      })
    );
  }
  if (request.queryName === 'workspace.knowledge-head-row') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.knowledge-head-row']['params'];
    const root = opening.dataRoot;
    if (
      !root ||
      typeof params?.workspaceId !== 'string' ||
      params.workspaceId.length === 0 ||
      typeof params?.knowledgeBaseId !== 'string' ||
      params.knowledgeBaseId.length === 0 ||
      opening.path !== workspaceDbPath(root, params.workspaceId)
    ) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Workspace knowledge head binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const row = drizzle(sqlite).get<{
          workspaceId: string;
          knowledgeBaseId: string;
          recordJson: string;
          unambiguous: number;
        }>(sql`
          SELECT workspace_id AS workspaceId,
                 knowledge_base_id AS knowledgeBaseId,
                 record_json AS recordJson,
                 NOT EXISTS (
                   SELECT 1 FROM json_tree(record_json)
                   WHERE fullkey IN (
                     '$.schemaVersion',
                     '$.requiredFeatures',
                     '$.workspaceId',
                     '$.knowledgeBaseId',
                     '$.notebookCommit',
                     '$.schemaContent',
                     '$.schemaContent.byteLength',
                     '$.schemaContent.mediaType',
                     '$.schemaContent.reference',
                     '$.schemaContent.reference.knowledgeBaseId',
                     '$.schemaContent.reference.contentDigest',
                     '$.schemaContent.reference.range',
                     '$.schemaContent.reference.availability',
                     '$.schemaContent.reference.locator',
                     '$.schemaContent.reference.locator.mount',
                     '$.schemaContent.reference.locator.path',
                     '$.schemaContent.reference.locator.ownerScope',
                     '$.schemaContent.reference.locator.ownerScope.kind',
                     '$.schemaContent.reference.locator.ownerScope.workspaceId'
                   )
                   GROUP BY fullkey HAVING count(*) > 1
                 ) AS unambiguous
          FROM knowledge_notebook_heads
          WHERE knowledge_base_id = ${params.knowledgeBaseId}
        `);
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: row ?? null,
        };
      }
    );
  }
  if (request.queryName === 'workspace.product-projection') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.product-projection']['params'];
    const root = opening.dataRoot;
    if (
      !root ||
      typeof params?.workspaceId !== 'string' ||
      params.workspaceId.length === 0 ||
      opening.path !== workspaceDbPath(root, params.workspaceId)
    ) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Workspace product projection binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const reviewArtifactIds = new Set<string>();
        if (params.viewer?.artifactOrigins && params.viewer.artifactOrigins.length > 0) {
          const db = drizzle(sqlite);
          const reviewRows = db.all<{
            schemaVersion: unknown;
            review_id: string;
            workspace_id: string;
            change_set_id: string;
            artifact_id: string;
            status: string;
            payload_json: string;
            patch_payload_json: string | null;
            created_at: string;
            updated_at: string;
          }>(sql`
            SELECT schema_version AS schemaVersion,
                   review_id,
                   workspace_id,
                   change_set_id,
                   artifact_id,
                   status,
                   payload_json,
                   patch_payload_json,
                   created_at,
                   updated_at
            FROM staged_workspace_reviews
            WHERE workspace_id = ${params.workspaceId}
            ORDER BY updated_at ASC, review_id ASC
          `);
          for (const row of reviewRows) {
            const review = StagedWorkspaceReviewReaderSchema.parse(
              readRetainedV1(row, () => JSON.parse(row.payload_json)) as unknown
            );
            const changeSetRow = db.get<{
              schemaVersion: unknown;
              payload_json: string;
            }>(sql`
              SELECT schema_version AS schemaVersion, payload_json
              FROM workspace_change_sets
              WHERE workspace_id = ${row.workspace_id} AND change_set_id = ${review.changeSetId}
            `);
            if (!changeSetRow) {
              throw new Error(
                `Workspace change set not found: ${row.workspace_id}/${review.changeSetId}`
              );
            }
            const changeSet = WorkspaceChangeSetReaderSchema.parse(
              readRetainedV1(changeSetRow, () => JSON.parse(changeSetRow.payload_json)) as unknown
            );
            const patchPayload = row.patch_payload_json
              ? WorkspaceSyncReviewPatchPayloadSchema.parse(
                  JSON.parse(row.patch_payload_json) as unknown
                )
              : null;
            const parsedItem = WorkspaceSyncReviewItemSchema.parse({
              artifactId: row.artifact_id,
              changeSet,
              patchPayload,
              review,
            });
            if (
              parsedItem.review.workspaceId !== parsedItem.changeSet.workspaceId ||
              parsedItem.review.changeSetId !== parsedItem.changeSet.id ||
              Boolean(parsedItem.changeSet.patch) !== Boolean(parsedItem.patchPayload)
            ) {
              throw new Error(
                `Workspace synchronization review lineage conflict: ${parsedItem.review.id}`
              );
            }
            if (parsedItem.changeSet.patch && parsedItem.patchPayload) {
              const raw = workspaceSyncReviewPatchBytes(parsedItem.patchPayload);
              const digest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
              if (
                parsedItem.changeSet.patch.digest !== parsedItem.patchPayload.digest ||
                parsedItem.changeSet.patch.bytes !== parsedItem.patchPayload.bytes ||
                parsedItem.patchPayload.digest !== digest ||
                parsedItem.patchPayload.bytes !== raw.length
              ) {
                throw new Error(
                  `Workspace synchronization review patch digest mismatch: ${parsedItem.review.id}`
                );
              }
            }
            reviewArtifactIds.add(parsedItem.artifactId);
          }
        }
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: readWorkspaceProductProjectionInWorker(root, sqlite, params, reviewArtifactIds),
        };
      }
    );
  }
  if (request.queryName === 'core.thread-dashboard-facts') {
    const params = request.params as CoreWriteReadQueryMap['core.thread-dashboard-facts']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== coreDbPath(root)) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Core thread dashboard binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = drizzle(sqlite);
        const admissionRow =
          params.turnId !== null
            ? (db.get<{
                status: string;
                modelId: string | null;
                enqueuedAt: string;
                queueEntryId: string;
              }>(sql`
                SELECT status,
                       model_id AS modelId,
                       enqueued_at AS enqueuedAt,
                       queue_entry_id AS queueEntryId
                FROM scheduler_admission_entries
                WHERE workspace_id = ${params.workspaceId}
                  AND thread_id = ${params.threadId}
                  AND turn_id = ${params.turnId}
                  AND status IN ('queued', 'admitted')
                LIMIT 1
              `) ?? null)
            : null;
        const queuePosition =
          admissionRow?.status === 'queued'
            ? (db.get<{ position: number }>(sql`
                SELECT count(*) + 1 AS position
                FROM scheduler_admission_entries
                WHERE status = 'queued'
                  AND (enqueued_at < ${admissionRow.enqueuedAt}
                    OR (enqueued_at = ${admissionRow.enqueuedAt}
                      AND queue_entry_id < ${admissionRow.queueEntryId}))
              `)?.position ?? null)
            : null;
        const userDisplayNames: Record<string, string> = {};
        const uniqueUserIds = [...new Set(params.userIds)].slice(0, 16);
        for (const userId of uniqueUserIds) {
          const row = db.get<{ name: string | null }>(sql`
            SELECT display_name AS name FROM users WHERE id = ${userId} LIMIT 1
          `);
          if (row?.name) userDisplayNames[userId] = row.name;
        }
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: {
            admission: admissionRow,
            queuePosition,
            userDisplayNames,
          },
        };
      }
    );
  }
  if (request.queryName === 'workspace.pending-proof-receipts') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.pending-proof-receipts']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== workspaceDbPath(root, params.workspaceId)) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid pending proof receipt Workspace binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = drizzle(sqlite);
        const receiptsByRequestId: Record<
          string,
          {
            readonly receipts: readonly CommandRequestRecord[];
            readonly itemCount: number;
            readonly byteLength: number;
            readonly boundExceeded?: true | undefined;
          }
        > = {};
        const limit = Math.max(1, Math.min(params.pendingLimit, 65));
        const seen = new Set<string>();
        let totalItems = 0;
        let totalBytes = 0;
        for (const threadId of [...new Set(params.threadIds)].slice(0, 65)) {
          const rows = db.all<{ requestId: string }>(sql`
            SELECT request_id AS requestId
            FROM pending_requests
            WHERE workspace_id = ${params.workspaceId}
              AND thread_id = ${threadId}
              AND state = 'pending'
            ORDER BY request_id ASC
            LIMIT ${limit}
          `);
          for (const { requestId } of rows) {
            if (seen.has(requestId)) continue;
            seen.add(requestId);
            const sizes = readNavigationPendingReceiptSizes(
              sqlite,
              requestId,
              params.remainingItems
            );
            const byteLength = sizes.reduce((sum, row) => {
              if (!Number.isSafeInteger(row.bytes) || row.bytes < 0)
                throw new Error('Invalid canonical Pending receipt size.');
              return sum + row.bytes;
            }, 0);
            if (
              sizes.length > params.remainingItems ||
              byteLength > params.remainingBytes ||
              totalItems + sizes.length > params.remainingItems ||
              totalBytes + byteLength > params.remainingBytes
            ) {
              receiptsByRequestId[requestId] = {
                receipts: [],
                itemCount: sizes.length,
                byteLength,
                boundExceeded: true,
              };
              continue;
            }
            totalItems += sizes.length;
            totalBytes += byteLength;
            receiptsByRequestId[requestId] = {
              receipts: readPendingCommandRequestRecords(sqlite, requestId),
              itemCount: sizes.length,
              byteLength,
            };
          }
        }
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: { receiptsByRequestId },
        };
      }
    );
  }
  if (request.queryName === 'workspace.observation-cutoff') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.observation-cutoff']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== workspaceDbPath(root, params.workspaceId)) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid observation cutoff Workspace binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value' as const,
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value:
          readAdmittedObservationCutoff(
            bindWorkspaceSqlite(sqlite, root, params.workspaceId),
            params
          ) ?? null,
      })
    );
  }
  if (request.queryName === 'workspace.control-package') {
    const params = request.params as CoreWriteReadQueryMap['workspace.control-package']['params'];
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        if (
          !opening.dataRoot ||
          opening.path !== workspaceDbPath(opening.dataRoot, params.workspaceId) ||
          !readProduct(
            sqlite,
            { kind: 'workspace', workspaceId: params.workspaceId },
            'workspace',
            params.workspaceId
          )
        )
          return {
            state: 'failed-verification' as const,
            reason: 'Invalid Worker package Workspace.',
          };
        const db = bindWorkspaceSqlite(sqlite, opening.dataRoot, params.workspaceId);
        let value: CoreWriteReadQueryMap['workspace.control-package']['result'];
        try {
          const { snapshot, contentDigest } = requireAgentEnvironmentPackageSnapshot(
            db,
            params.workspaceId,
            params.snapshotId
          );
          value = { snapshot, contentDigest };
        } catch (error) {
          if (!(error instanceof AgentEnvironmentSnapshotReadError)) throw error;
          value = null;
        }
        return {
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value,
        };
      }
    );
  }
  if (request.queryName === 'workspace.terminal-publication') {
    const params =
      request.params as CoreWriteReadQueryMap['workspace.terminal-publication']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== workspaceDbPath(root, params.workspaceId))
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid terminal Workspace binding.',
      };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const db = bindWorkspaceSqlite(sqlite, root, params.workspaceId);
        const value =
          params.kind === 'fence'
            ? { kind: params.kind, ...readWorkerTerminalFence(db, params) }
            : {
                kind: params.kind,
                publication:
                  readWorkerTerminalFacts(
                    db,
                    params.turnId,
                    params.outcome,
                    params.attemptId ?? undefined
                  )?.publication ?? null,
              };
        return {
          state: 'value',
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value,
        };
      }
    );
  }
  if (request.queryName === 'workspace.worker-turn-coverage') {
    const { workspaceId, threadId, turnId } =
      request.params as CoreWriteReadQueryMap['workspace.worker-turn-coverage']['params'];
    if (!opening.dataRoot || opening.path !== workspaceDbPath(opening.dataRoot, workspaceId))
      return { state: 'failed-verification' as const, reason: 'Invalid Worker capture Workspace.' };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: readControlWorkObservationTurnBinding(
          sqlite,
          { kind: 'workspace', workspaceId },
          { threadId, turnId }
        ).coverage,
      })
    );
  }
  if (
    request.queryName === 'workspace.worker-turn-journal' ||
    request.queryName === 'workspace.worker-turn-root'
  ) {
    const params = request.params as CoreWriteReadQueryMap[
      | 'workspace.worker-turn-journal'
      | 'workspace.worker-turn-root']['params'];
    const root = opening.dataRoot;
    if (
      !root ||
      opening.path !== params.path ||
      opening.path !== workspaceDbPath(root, params.workspaceId)
    )
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Worker Turn Workspace binding.',
      };
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value:
          request.queryName === 'workspace.worker-turn-root'
            ? workerTurnAdmissionRoot(
                bindWorkspaceSqlite(sqlite, root, params.workspaceId),
                params as CoreWriteReadQueryMap['workspace.worker-turn-root']['params']
              )
            : workerTurnJournal(
                bindWorkspaceSqlite(sqlite, root, params.workspaceId),
                params as CoreWriteReadQueryMap['workspace.worker-turn-journal']['params']
              ),
      })
    );
  }
  if (request.queryName === 'workspace.release-steps') {
    const params = request.params as CoreWriteReadQueryMap['workspace.release-steps']['params'];
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        if (
          !opening.dataRoot ||
          opening.identity !== params.workspaceIdentity ||
          opening.path !== workspaceDbPath(opening.dataRoot, params.workspaceId)
        )
          return { state: 'failed-verification', reason: 'Invalid workspace release binding.' };
        const db = bindWorkspaceSqlite(sqlite, opening.dataRoot, params.workspaceId);
        return {
          state: 'value',
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value: releaseSteps(db, params),
        };
      }
    );
  }
  if (request.queryName === 'core.workspace-authority-read') {
    const params =
      request.params as CoreWriteReadQueryMap['core.workspace-authority-read']['params'];
    const root = opening.dataRoot;
    if (!root || opening.path !== coreDbPath(root)) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid Core workspace authority binding.',
      };
    }
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => ({
        state: 'value' as const,
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: readWorkspaceAuthorityInWorker(bindCoreSqlite(sqlite, root), params),
      })
    );
  }
  if (request.queryName === 'core.workspace-capture-abandon-state') {
    const params =
      request.params as CoreWriteReadQueryMap['core.workspace-capture-abandon-state']['params'];
    if (
      !opening.dataRoot ||
      opening.path !== coreDbPath(opening.dataRoot) ||
      typeof params?.workspaceId !== 'string' ||
      params.workspaceId.length === 0 ||
      typeof params?.captureId !== 'string' ||
      params.captureId.length === 0
    ) {
      return {
        state: 'failed-verification' as const,
        reason: 'Invalid capture abandon Core snapshot binding.',
      };
    }
    const root = opening.dataRoot;
    return runInVerifiedShortSnapshot(
      opening,
      request.expectedOpeningGeneration,
      request.deadline,
      (sqlite) => {
        const reply = (
          value: CoreWriteReadQueryMap['core.workspace-capture-abandon-state']['result']
        ) => ({
          state: 'value' as const,
          openingGeneration: opening.openingGeneration,
          readerGeneration,
          value,
        });
        const coreDrizzle = drizzle(sqlite);
        const registry = coreDrizzle.get<{
          status: string;
          revision: number;
          ownerUserId: string;
          lifecycleState: string;
          generation: number | null;
        }>(sql`
          SELECT status, revision, owner_user_id AS ownerUserId,
                 lifecycle_state AS lifecycleState, active_db_generation AS generation
          FROM workspace_registry
          WHERE workspace_id = ${params.workspaceId}
        `);
        if (
          !registry ||
          registry.status !== 'active' ||
          (registry.lifecycleState !== 'active' &&
            registry.lifecycleState !== 'archiving' &&
            registry.lifecycleState !== 'archived') ||
          registry.generation === null ||
          !Number.isSafeInteger(registry.generation) ||
          registry.generation <= 0 ||
          !Number.isSafeInteger(registry.revision) ||
          registry.revision < 0 ||
          typeof registry.ownerUserId !== 'string' ||
          registry.ownerUserId.length === 0
        ) {
          return reply({ ok: false, reason: 'recovery-required' });
        }

        const generationPath = workspaceGenerationPath(
          join(root, 'workspaces', params.workspaceId),
          params.workspaceId,
          registry.generation
        );
        const verdict = evaluateLiveWorkspaceCaptureAbandonState(
          bindCoreSqlite(sqlite, root),
          params.workspaceId,
          params.captureId,
          (inspect) => {
            let wsReader: ReturnType<typeof openControlStoreProductReadHandle> | undefined;
            try {
              wsReader = openControlStoreProductReadHandle(generationPath, {
                kind: 'workspace',
                workspaceId: params.workspaceId,
              });
              const workspaceRow = readProduct(
                wsReader.sqlite,
                { kind: 'workspace', workspaceId: params.workspaceId },
                'workspace',
                params.workspaceId
              );
              if (!workspaceRow) return { ok: false, reason: 'workspace-unavailable' };
              if (workspaceRow.record.movedOut !== undefined)
                return { ok: false, reason: 'workspace-moved-out' };
              const workspaceIdField = workspaceRow.record.id;
              const workspaceCreatedAt = workspaceRow.record.createdAt;
              if (
                workspaceIdField !== params.workspaceId ||
                typeof workspaceCreatedAt !== 'string' ||
                workspaceCreatedAt.length === 0 ||
                !Number.isSafeInteger(workspaceRow.revision) ||
                workspaceRow.revision < 0
              ) {
                return { ok: false, reason: 'recovery-required' };
              }
              return {
                ok: true,
                workspaceRevision: workspaceRow.revision,
                workspace: {
                  id: workspaceIdField,
                  createdAt: workspaceCreatedAt,
                },
                value: inspect(bindWorkspaceSqlite(wsReader.sqlite, root, params.workspaceId)),
              };
            } catch {
              return { ok: false, reason: 'recovery-required' };
            } finally {
              wsReader?.close();
            }
          }
        );
        if (!verdict.ok) return reply(verdict);
        return reply({
          ok: true,
          registry: {
            status: registry.status,
            revision: registry.revision,
            ownerUserId: registry.ownerUserId,
            lifecycle: registry.lifecycleState,
            generation: registry.generation,
          },
          workspaceRevision: verdict.workspaceRevision,
          workspace: verdict.workspace,
          capture: verdict.capture,
        });
      }
    );
  }
  if (!Object.hasOwn(ownerQueries, request.queryName))
    return executeBoundedSnapshotRead(opening, request, readerGeneration);
  const name = request.queryName as keyof typeof ownerQueries;
  const owner = name.startsWith('communication.')
    ? 'communication'
    : name.startsWith('nanohost.')
      ? 'nanohost'
      : 'server-work';
  return runInVerifiedShortSnapshot<OwnerReadQueries[keyof OwnerQueries]['result']>(
    opening,
    request.expectedOpeningGeneration,
    request.deadline,
    (sqlite) => {
      if (
        !opening.dataRoot ||
        opening.path !== serverStoragePath(opening.dataRoot, owner) ||
        !Array.isArray(request.params)
      )
        return { state: 'failed-verification', reason: 'Invalid owner snapshot binding.' };
      const read = ownerQueries[name];
      return {
        state: 'value',
        openingGeneration: opening.openingGeneration,
        readerGeneration,
        value: Reflect.apply(read, undefined, [sqlite, ...request.params]),
      };
    }
  );
}

type CoreWriteReadMembershipReader = Parameters<typeof registerWorkspaceMembershipReader>[0];

function createCoreWriteReadMembershipReader(): CoreWriteReadMembershipReader {
  return {
    readWorkspaceSnapshot(dataRoot, workspaceId, generation, selection) {
      const peer = membershipPeer;
      const keys = selection?.memberUserIds;
      if (
        !peer ||
        peer.dataRoot !== dataRoot ||
        peer.workspaceId !== workspaceId ||
        peer.sqlite.name !==
          workspaceGenerationPath(
            join(dataRoot, 'workspaces', workspaceId),
            workspaceId,
            generation
          ) ||
        !selection ||
        !keys?.length ||
        keys.length > 2 ||
        selection.listMembers ||
        selection.listInvitations ||
        selection.invitationId !== undefined ||
        selection.inviteeUserId !== undefined
      )
        return null;
      const members = drizzle(peer.sqlite)
        .select(workspaceMemberReadColumns)
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            inArray(workspaceMembers.userId, [...keys])
          )
        )
        .all();
      return { dataRoot, workspaceId, generation, members, invitations: [] };
    },
    closeHandle() {
      /* The enclosing verified snapshot owns the handle. */
    },
  };
}

/** Maximum concurrent in-flight bounded reads tracked by one read worker before returning `reader-pool-exhausted`. */
export const CORE_WRITE_READ_WORKER_MAX_INFLIGHT = 64;

/** Private request messages accepted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerRequest =
  | {
      readonly kind: 'read-register-opening';
      readonly id: number;
      readonly opening: VerifiedReadOpening;
    }
  | {
      readonly kind: 'read-unregister-opening';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-snapshot';
      readonly id: number;
      readonly request: BoundedSnapshotReadRequest;
      readonly peers: readonly VerifiedReadOpening[];
      readonly cut?: RetainedReadCut | undefined;
    }
  | {
      readonly kind: 'read-capture-gate';
      readonly id: number;
      readonly request: CaptureGateReadRequest;
      readonly peers: readonly VerifiedReadOpening[];
      readonly cut?: RetainedReadCut | undefined;
    }
  | {
      readonly kind: 'read-product-readback';
      readonly id: number;
      readonly databaseKey: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly inputDigest: string;
      readonly frozenCommand?: unknown;
      readonly expectedProductDigest?: string | undefined;
      readonly writerRealEndObserved?: boolean | undefined;
      readonly attemptStartedAtMs?: number | undefined;
    }
  | {
      readonly kind: 'read-shutdown';
      readonly id: number;
    };

/** Private reply messages emitted by the dedicated off-Main bounded snapshot read worker (W6). */
export type CoreWriteReadWorkerReply =
  | {
      readonly kind: 'read-register-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly openingGeneration: OpeningGeneration;
    }
  | {
      readonly kind: 'read-unregister-opening-ok';
      readonly id: number;
      readonly databaseKey: string;
      readonly drainedReaderGeneration: ReaderGeneration;
    }
  | {
      readonly kind: 'read-snapshot-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap[CoreWriteReadQueryName]['result']>;
    }
  | {
      readonly kind: 'read-capture-gate-reply';
      readonly id: number;
      readonly result: AsyncReadResult<CoreWriteReadQueryMap['nanohost.capture-gate']['result']>;
    }
  | {
      readonly kind: 'read-product-readback-reply';
      readonly id: number;
      readonly evidence: CoreWriteReadbackEvidence;
    }
  | {
      readonly kind: 'read-shutdown-ok';
      readonly id: number;
    };

/**
 * Stateful in-worker dispatcher for bounded WAL snapshot reads.
 * Exported for unit testing and embedded inside the dedicated read worker entrypoint below.
 */
export function createCoreWriteReadWorkerState(
  maxInFlight: number = CORE_WRITE_READ_WORKER_MAX_INFLIGHT
) {
  const openings = new Map<string, VerifiedReadOpening>();
  let nextReaderGeneration = 0;
  let activeReads = 0;

  const allocateReaderGeneration = (): ReaderGeneration => {
    nextReaderGeneration += 1;
    return nextReaderGeneration as ReaderGeneration;
  };

  function handleMessage(message: CoreWriteReadWorkerRequest): CoreWriteReadWorkerReply {
    switch (message.kind) {
      case 'read-register-opening': {
        openings.set(message.opening.databaseKey, { ...message.opening, closing: false });
        return {
          kind: 'read-register-opening-ok',
          id: message.id,
          databaseKey: message.opening.databaseKey,
          openingGeneration: message.opening.openingGeneration,
        };
      }
      case 'read-unregister-opening': {
        const current = openings.get(message.databaseKey);
        if (current && current.openingGeneration === message.openingGeneration) {
          openings.delete(message.databaseKey);
        }
        return {
          kind: 'read-unregister-opening-ok',
          id: message.id,
          databaseKey: message.databaseKey,
          drainedReaderGeneration: nextReaderGeneration as ReaderGeneration,
        };
      }
      case 'read-snapshot': {
        if (activeReads >= maxInFlight) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'reader-pool-exhausted',
              reason: `Bounded read worker exceeded max in-flight limit (${maxInFlight}).`,
            },
          };
        }
        const opening = openings.get(message.request.databaseKey);
        if (!opening) {
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result: {
              state: 'unavailable',
              kind: 'not-open',
              reason: `Database opening ${message.request.databaseKey} is not registered on read worker.`,
            },
          };
        }
        activeReads += 1;
        const rg = allocateReaderGeneration();
        try {
          const peers = message.peers.map((expected) => {
            const peer = openings.get(expected.databaseKey);
            return peer &&
              peer.openingGeneration === expected.openingGeneration &&
              peer.identity === expected.identity &&
              peer.path === expected.path
              ? peer
              : undefined;
          });
          const result = executeSnapshot(opening, message.request, rg, peers, message.cut);
          return {
            kind: 'read-snapshot-reply',
            id: message.id,
            result,
          };
        } finally {
          activeReads -= 1;
        }
      }
      case 'read-capture-gate': {
        const { input, ...header } = message.request;
        const reply = handleMessage({
          kind: 'read-snapshot',
          id: message.id,
          peers: message.peers,
          cut: message.cut,
          request: { ...header, queryName: 'nanohost.capture-gate', params: input },
        });
        if (reply.kind !== 'read-snapshot-reply') throw new Error('Invalid capture reply.');
        return {
          kind: 'read-capture-gate-reply',
          id: message.id,
          result: reply.result as AsyncReadResult<
            CoreWriteReadQueryMap['nanohost.capture-gate']['result']
          >,
        };
      }
      case 'read-product-readback': {
        const opening = openings.get(message.databaseKey);
        if (!opening) {
          return {
            kind: 'read-product-readback-reply',
            id: message.id,
            evidence: {
              kind: 'still-unknown',
              originalKey: message.originalKey,
              reason: 'reattach-failed',
            },
          };
        }
        const evidence = executeProductReadback(opening, {
          originalKey: message.originalKey,
          inputDigest: message.inputDigest,
          ...(message.frozenCommand !== undefined ? { frozenCommand: message.frozenCommand } : {}),
          ...(message.expectedProductDigest !== undefined
            ? { expectedProductDigest: message.expectedProductDigest }
            : {}),
          writerRealEndObserved: message.writerRealEndObserved ?? false,
          ...(message.attemptStartedAtMs !== undefined
            ? { attemptStartedAtMs: message.attemptStartedAtMs }
            : {}),
        });
        return {
          kind: 'read-product-readback-reply',
          id: message.id,
          evidence,
        };
      }

      case 'read-shutdown': {
        openings.clear();
        return {
          kind: 'read-shutdown-ok',
          id: message.id,
        };
      }
    }
  }

  return {
    handleMessage,
    openings,
  };
}

export function wireCoreWriteReadWorker(port: MessagePort): void {
  registerWorkspaceMembershipReader(createCoreWriteReadMembershipReader());
  const state = createCoreWriteReadWorkerState();
  port.on('message', (value: CoreWriteReadWorkerRequest) => {
    const reply = state.handleMessage(value);
    port.postMessage(reply);
    if (value.kind === 'read-shutdown') {
      port.close();
    }
  });
}
