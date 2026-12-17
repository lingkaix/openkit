import { isDeepStrictEqual } from 'node:util';
import { ActivateWorkerEnvironmentResponseSchema } from '@openkit/app-api-schemas';
import type {
  GatewayConfig,
  UserConfig,
  WorkspaceConfig,
  WorkspaceDataSourceCatalog,
  WorkspaceMcpServerCatalog,
} from '@openkit/config-schema';
import {
  allocateEntityId,
  readRetainedV1,
  responsibleUserIdForActor,
  type TurnSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import type { AgentManifest } from '../agents/manifest.js';
import { agentNotReadyMessage, computeReadiness, isAgentLaunchable } from '../agents/readiness.js';
import {
  type AgentSetupResolverDependencies,
  readSupportedAgentSetupFeatures,
  resolveAgentSetup,
} from '../agents/setup-resolver.js';
import { deriveArtifactReviewWorkerRequestId } from '../artifact-reviews.js';
import {
  currentSchedulerAdmissionWorkspaceAuthority,
  withSchedulerLaunchAuthority,
} from '../auth/operation-authorizer.js';
import { canDiscloseThreadToAudience, isThreadIdVisible } from '../auth/thread-visibility.js';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { readAssistantTaskHandoffSource } from '../internal-agents/assistant-handoff-source.js';
import { type FsStore, StoreRecordNotFoundError } from '../lib/store.js';
import { OperationError } from '../operation-error.js';
import type { ProviderRegistry } from '../providers/registry.js';
import {
  type CoreSchedulerQueueEntry,
  findNextDispatchableSchedulerAdmissionEntry,
  listQueuedSchedulerAdmissionEntries,
  listSchedulerAdmissionEntriesForTurn,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { assertAgentWorkNotPaused } from '../security/agent-work-pause.js';
import {
  readArtifactReviewDecisionReceipts,
  readReceiptResponsesByRequestId,
  readWorkerEnvironmentActivateReceiptArtifactIds,
} from '../storage/command-request-records.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  borrowAdmittedWorkspaceReadDb,
  borrowWorkspaceReadDb,
  type CoreDb,
  listExistingWorkspaceDatabaseScopes,
  openAdmittedWorkspaceReadDb,
  openWorkspaceReadDb,
} from '../storage/db.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { acceptedOccurrence } from '../storage/recurring-records.js';
import { readTurnSandboxRun } from '../storage/turn-launch-records.js';
import { withTurnDispatchTelemetry } from '../telemetry.js';
import { DeterministicAgentPreparationError } from './agent-preparation-error.js';
import { readReleasedSandboxRefusalPredecessor } from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithoutEffects,
  createSchedulerExecutionAttempt,
  ExecutionAttemptRefusal,
  markSchedulerExecutionAttemptClosing,
  readWorkerAttemptStatus,
  requireSchedulerExecutionAttemptAsync,
  type SchedulerExecutionAttemptRecord,
} from './execution-attempts.js';
import type { ExecutionBackend } from './execution-backend.js';
import { applyPreparedHarnessLoginSelection } from './harness-login-selection.js';
import {
  type StartTurnDependencies,
  startTurn,
  type TurnHandle,
  TurnStartValidationError,
  workspaceSourceRefsFromAgentManifest,
} from './orchestrator.js';
import { recurringTurnPublicationIssue } from './recurring-turn-publication.js';
import { admitCoreScheduler } from './scheduler-admission-operations.js';
import { readScheduledAdmissionText } from './scheduler-dispatch-input.js';
import type { PrepareLaunchForTurnInput, TurnExecutor } from './types.js';
import {
  WorkerGovernanceCapacityUnavailableError,
  WorkerInputRecoveryRequiredError,
} from './worker-governance-backend.js';
import {
  acceptedWorkerFinalCloseoutHold,
  requireWorkerFailureClose,
  terminalizeGovernedWorkerTurn,
} from './worker-turn-failure.js';

/** Current composition and the exact selected admission; no placement or native proof policy lives here. */
export interface RunSchedulerDispatchLoopInput
  extends Pick<
    AgentSetupResolverDependencies,
    'providerCredentialConfigured' | 'subscriptionAccounts'
  > {
  /** Current persistent containment setting, independent of captured Turn configuration. */
  agentWorkPaused?: () => boolean;
  agentManifests: AgentManifest[];
  coreDb: CoreDb;
  callerQueueEntryId?: string;
  createLaunchId?: () => string;
  createAttemptId?: () => string;
  dependencies?: StartTurnDependencies;
  maxDispatches?: number;
  now?: () => string;
  providerRegistry: ProviderRegistry;
  gatewayConfig: GatewayConfig;
  workspaceConfigs?: readonly { workspaceId: string; config: WorkspaceConfig }[];
  userConfigs?: readonly { userId: string; config: UserConfig }[];
  store: FsStore;
  turnExecutor: TurnExecutor;
  executionBackend: ExecutionBackend;
  configVersion?: number | null;
  workspaceDataSourceCatalogs?: readonly {
    workspaceId: string;
    catalog: WorkspaceDataSourceCatalog;
  }[];
  workspaceMcpServerCatalogs?: readonly {
    workspaceId: string;
    catalog: WorkspaceMcpServerCatalog;
  }[];
  onTurnCreated?: (turn: z.infer<typeof TurnSchema>, launchId: string) => void;
  onDispatchAttribution?: (queueEntryId: string | null) => void;
}

/** One exact acquisition and its existing executor's full closeout. */
export interface SchedulerDispatchLoopStartedTurn {
  dispatch: {
    status: 'dispatched';
    entry: CoreSchedulerQueueEntry;
    attempt: SchedulerExecutionAttemptRecord;
  };
  handle: TurnHandle;
}

/** Backend busy remains accepted queued work; another Thread's fence is not a global admission veto. */
export interface SchedulerDispatchLoopResult {
  startedTurns: SchedulerDispatchLoopStartedTurn[];
  terminalResult:
    | {
        status: 'queued';
        reason:
          | 'agent-work-paused'
          | 'no-queued-entry'
          | 'thread-busy'
          | 'backend-busy'
          | 'entry-publication-pending'
          | 'recovery-required'
          | 'max-dispatches';
      }
    | { status: 'denied'; entry: CoreSchedulerQueueEntry };
}

/** Existing process-local invocation claim joins full closeout; no receipt, result, or claim survives its attempt. */
export type SchedulerPreparationClaims = Map<string, Promise<SchedulerDispatchLoopResult>>;
const preparationClaimsByDataRoot = new Map<string, SchedulerPreparationClaims>();
const preparationExpirations = new Map<string, (reason: Error) => void>();

/** Releases an exact stalled local waiter only after durable no-effect closure. */
export function releaseExpiredSchedulerPreparation(coreDb: CoreDb, attemptId: string): void {
  preparationExpirations.get(JSON.stringify([coreDb.dataRoot, attemptId]))?.(
    new TurnStartValidationError(
      'worker_preparation_failed',
      'Worker preparation deadline expired.',
      409
    )
  );
}

/** Returns the existing single-flight preparation owner for this Core data root. */
export function getSchedulerPreparationClaims(coreDb: CoreDb): SchedulerPreparationClaims {
  let claims = preparationClaimsByDataRoot.get(coreDb.dataRoot);
  if (!claims) {
    claims = new Map();
    preparationClaimsByDataRoot.set(coreDb.dataRoot, claims);
  }
  return claims;
}

/** Dispatches eligible FIFO work through an attempt persisted before its preparation effects. */
export async function runSchedulerDispatchLoop(
  input: RunSchedulerDispatchLoopInput
): Promise<SchedulerDispatchLoopResult> {
  if (input.agentWorkPaused?.())
    return { startedTurns: [], terminalResult: { status: 'queued', reason: 'agent-work-paused' } };
  const claims = getSchedulerPreparationClaims(input.coreDb);
  const joined = input.callerQueueEntryId ? claims.get(input.callerQueueEntryId) : undefined;
  if (joined) return joined;
  // Preparation is single-flight. Keep its invocation promise through closeout so product observers cannot mistake a terminal row for finished output and backend handoff.
  const preparing = () =>
    [...claims.keys()].some((queueEntryId) =>
      input.coreDb.sqlite
        .prepare(
          "SELECT 1 FROM scheduler_execution_attempts WHERE queue_entry_id = ? AND phase = 'open' AND deadline IS NULL"
        )
        .get(queueEntryId)
    );
  // Keep the submission result with its own FIFO position. Waiting for its Worker snapshot
  // must not serialize unrelated placements behind an already submitted operation.
  const submissions: Promise<SchedulerDispatchLoopResult>[] = [];
  async function finish(terminalResult: SchedulerDispatchLoopResult['terminalResult']) {
    const startedTurns: SchedulerDispatchLoopStartedTurn[] = [];
    for (const submission of await Promise.all(submissions)) {
      startedTurns.push(...submission.startedTurns);
      if (
        submission.terminalResult.status !== 'queued' ||
        submission.terminalResult.reason !== 'max-dispatches'
      )
        terminalResult = submission.terminalResult;
    }
    return { startedTurns, terminalResult };
  }
  const unpublishedQueueEntryIds = new Set<string>();
  // Admissions whose placement an unresolved writer holds stay queued in FIFO order for this pass.
  const heldQueueEntryIds = new Set<string>();
  // A deferred admission keeps its FIFO priority for its placement. Every later claim in this pass
  // sends the deferred admissions to its own Core transaction. That transaction refuses the later
  // claim when a deferred admission shares a scope with it and is now eligible, so no release can
  // commit between that decision and the claim. A deferred admission that is still held does not
  // stop a later claim.
  const deferredQueueEntryIds: string[] = [];
  let sourceRecoveryRequired = false;
  for (let count = 0; count < (input.maxDispatches ?? 1); count++) {
    if (preparing()) return finish({ status: 'queued', reason: 'thread-busy' });
    if (input.agentWorkPaused?.()) return finish({ status: 'queued', reason: 'agent-work-paused' });
    const entry = findNextDispatchableSchedulerAdmissionEntry(
      input.coreDb,
      new Set([...unpublishedQueueEntryIds, ...heldQueueEntryIds])
    );
    if (!entry)
      return finish({
        status: 'queued',
        reason: sourceRecoveryRequired
          ? 'recovery-required'
          : unpublishedQueueEntryIds.size
            ? 'entry-publication-pending'
            : listQueuedSchedulerAdmissionEntries(input.coreDb).length
              ? 'thread-busy'
              : 'no-queued-entry',
      });
    if (!isScopeAdmitted(input.coreDb.dataRoot, 'workspace', entry.workspaceId)) {
      // Retain the admission and all exclusion; only this process-local selection is skipped.
      unpublishedQueueEntryIds.add(entry.queueEntryId);
      sourceRecoveryRequired = true;
      count--;
      continue;
    }
    if (claims.has(entry.queueEntryId)) return finish({ status: 'queued', reason: 'thread-busy' });
    let claimed = false;
    let release: () => void;
    try {
      release = input.store.enterWorkspaceMutation(entry.workspaceId);
    } catch (error) {
      if (!(error instanceof OperationError) || error.code !== 'workspace_frozen') throw error;
      unpublishedQueueEntryIds.add(entry.queueEntryId);
      count--;
      continue;
    }
    try {
      const settling = Promise.withResolvers<void>();
      let acknowledgeSubmission!: (result: SchedulerDispatchLoopResult) => void;
      let submissionResult: SchedulerDispatchLoopResult | undefined;
      const submitted = new Promise<SchedulerDispatchLoopResult>((resolve) => {
        acknowledgeSubmission = (result) => {
          submissionResult = result;
          resolve(result);
        };
      });
      // The membership context follows this invocation through preparation and submission,
      // independent of the request that published the Turn.
      const promise = withSchedulerLaunchAuthority(
        input.coreDb,
        entry,
        async (authorized): Promise<SchedulerDispatchLoopResult> => {
          // Another pass can claim the FIFO head while the Worker reads membership.
          if (claims.has(entry.queueEntryId) || preparing())
            return {
              startedTurns: [],
              terminalResult: { status: 'queued', reason: 'thread-busy' },
            };
          if (input.agentWorkPaused?.())
            return {
              startedTurns: [],
              terminalResult: { status: 'queued', reason: 'agent-work-paused' },
            };
          if (!isScopeAdmitted(input.coreDb.dataRoot, 'workspace', entry.workspaceId))
            return {
              startedTurns: [],
              terminalResult: { status: 'queued', reason: 'recovery-required' },
            };
          const deny = async (): Promise<SchedulerDispatchLoopResult> => {
            const denied = await admitCoreScheduler(input.coreDb, {
              mode: 'deny',
              queueEntryId: entry.queueEntryId,
              denialReason: 'authority-denied',
            });
            if (denied.kind !== 'queue')
              throw new Error('Scheduler publication returned another family.');
            return { startedTurns: [], terminalResult: { status: 'denied', entry: denied.entry } };
          };
          if (!authorized) return deny();
          if (entry.backendId !== input.executionBackend.id)
            throw new Error('Queued admission does not name the configured execution backend.');
          const turnInput = readScheduledAdmissionText(input.coreDb, entry);
          const publication =
            turnInput !== null && schedulerEntryPublicationComplete(input, entry, turnInput);
          if (!publication)
            return {
              startedTurns: [],
              terminalResult: {
                status: 'queued',
                reason:
                  turnInput === null || entry.triggerActor.kind === 'automation'
                    ? 'recovery-required'
                    : 'entry-publication-pending',
              },
            };
          const sourceThreadId = publication === true ? null : publication.sourceThreadId;
          if (!currentSchedulerDispatchAuthority(input, entry, sourceThreadId)) return deny();
          const invocation = withTurnDispatchTelemetry(entry.turnId, () =>
            dispatchSchedulerAdmission(
              input,
              entry,
              sourceThreadId,
              settling.resolve,
              acknowledgeSubmission,
              deferredQueueEntryIds
            )
          );
          claims.set(entry.queueEntryId, invocation);
          const forget = () => {
            release();
            if (claims.get(entry.queueEntryId) === invocation) claims.delete(entry.queueEntryId);
          };
          void invocation.then(forget, forget);
          claimed = true;
          return invocation;
        }
      );
      const completion = Promise.race([promise, submitted]).then((result) => {
        if (result === submissionResult)
          void promise.catch((error: unknown) =>
            console.error(
              'scheduler_dispatch_failed_after_admission',
              error instanceof Error ? error.message : 'unknown'
            )
          );
        return result;
      });
      const result = await Promise.race([completion, settling.promise]);
      if (!result || result.startedTurns.length) submissions.push(completion);
      if (!result) continue;
      if (
        result.terminalResult.status === 'queued' &&
        result.terminalResult.reason === 'thread-busy'
      ) {
        if (!claimed) return finish(result.terminalResult);
        // The Core claim refused a held placement. Keep the admission queued and select the next
        // eligible entry; the release wake or a later pass dispatches it in FIFO order.
        heldQueueEntryIds.add(entry.queueEntryId);
        deferredQueueEntryIds.push(entry.queueEntryId);
        count--;
        continue;
      }
      if (
        result.terminalResult.status === 'queued' &&
        (result.terminalResult.reason === 'recovery-required' ||
          result.terminalResult.reason === 'entry-publication-pending')
      ) {
        // An incomplete publication fences only its own request and Thread.
        if (result.terminalResult.reason === 'recovery-required') sourceRecoveryRequired = true;
        unpublishedQueueEntryIds.add(entry.queueEntryId);
        count--;
        continue;
      }
      if (
        result.terminalResult.status !== 'queued' ||
        result.terminalResult.reason !== 'max-dispatches'
      )
        return finish(result.terminalResult);
    } finally {
      if (!claimed) release();
    }
  }
  return finish({ status: 'queued', reason: 'max-dispatches' });
}

/** Checks the existing receipt or receipt-free source tuple without inventing a second ready flag. */
function schedulerEntryPublicationComplete(
  input: RunSchedulerDispatchLoopInput,
  entry: CoreSchedulerQueueEntry,
  turnInput: string
): boolean | { sourceThreadId: string } {
  let running = false;
  try {
    const turn = input.store.getTurn(entry.workspaceId, entry.threadId, entry.turnId);
    if (turn.agentId !== entry.requestedAgentId) return false;
    running = turn.status === 'running';
    if (!running && turn.status !== 'pending') return false;
  } catch (error) {
    if (error instanceof StoreRecordNotFoundError) return false;
    throw error;
  }
  const workspaceDb = borrowWorkspaceReadDb(input.coreDb.dataRoot, entry.workspaceId);
  if (running) {
    const prior = readReleasedSandboxRefusalPredecessor(input.coreDb, entry);
    return (
      !!prior &&
      readTurnSandboxRun(workspaceDb.sqlite, entry)?.reservation.attemptId === prior.attemptId
    );
  }
  if (entry.triggerActor.kind === 'automation') {
    const r = acceptedOccurrence(workspaceDb, entry);
    if (!r || recurringTurnPublicationIssue(input.coreDb, input.store, entry)) return false;
    if (r.source.kind === 'event') {
      const sourceThreadId = input.store.getThread(
        entry.workspaceId,
        entry.threadId
      ).parentThreadId;
      if (!sourceThreadId) return false;
      const entries = listSchedulerAdmissionEntriesForTurn(input.coreDb, {
        workspaceId: entry.workspaceId,
        threadId: sourceThreadId,
        turnId: r.source.sourceTurnId,
      });
      if (entries.length !== 1) return false;
      const poll = acceptedOccurrence(workspaceDb, entries[0]!);
      if (
        poll?.source.kind !== 'slot' ||
        poll.scheduleId !== r.scheduleId ||
        poll.definitionRevision !== r.definitionRevision ||
        poll.generation !== r.generation
      )
        return false;
      return { sourceThreadId };
    }
    return true;
  }
  const receipts = readReceiptResponsesByRequestId(workspaceDb.sqlite, entry.requestId);
  if (
    receipts.some(
      (receipt) =>
        receipt.responseId === entry.turnId ||
        (receipt.responseJson &&
          JSON.parse(receipt.responseJson)?.downstream?.turnId === entry.turnId)
    )
  )
    return true;
  const reviewReceipts = readArtifactReviewDecisionReceipts(
    workspaceDb.sqlite,
    entry.workspaceId,
    entry.threadId,
    entry.turnId,
    entry.requestedAgentId
  );
  if (
    reviewReceipts.some(
      (receipt) =>
        deriveArtifactReviewWorkerRequestId(receipt.decisionRequestId) === entry.requestId
    )
  )
    return true;
  if (readAssistantTaskHandoffSource(input.store, workspaceDb, { ...entry, turnInput }))
    return true;
  if (activationPublicationComplete(input, entry, turnInput)) return true;
  const checkpoint = workspaceDb.sqlite
    .prepare(
      'SELECT goal_id AS goalId, task_id AS taskId FROM worker_turn_checkpoints WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND request_id = ?'
    )
    .get(entry.workspaceId, entry.threadId, entry.turnId, entry.requestId) as
    | { goalId: string | null; taskId: string | null }
    | undefined;
  if (checkpoint?.goalId && checkpoint.taskId) return true;
  const outcome = workspaceDb.sqlite
    .prepare(
      "SELECT schema_version AS schemaVersion FROM pending_requests WHERE workspace_id = ? AND thread_id = ? AND delivery_turn_id = ? AND delivery_cause = 'outcome' LIMIT 1"
    )
    .get(entry.workspaceId, entry.threadId, entry.turnId);
  return outcome ? readRetainedV1(outcome, () => true) : false;
}

/** Resolves the existing administrator-home activation receipt and immutable result for its queued successor. */
function activationPublicationComplete(
  input: RunSchedulerDispatchLoopInput,
  entry: CoreSchedulerQueueEntry,
  turnInput: string
): boolean | { sourceThreadId: string } {
  for (const workspace of listExistingWorkspaceDatabaseScopes(input.coreDb.dataRoot)) {
    const db = openWorkspaceReadDb(input.coreDb.dataRoot, workspace.workspaceId);
    try {
      const receipts = readWorkerEnvironmentActivateReceiptArtifactIds(
        db.sqlite,
        entry.requestId,
        responsibleUserIdForActor(entry.triggerActor)
      );
      for (const receipt of receipts) {
        const artifact = input.store.getArtifact(workspace.workspaceId, receipt.artifactId);
        if (
          artifact.content.format !== 'json' ||
          artifact.lastMutationRequestId !== entry.requestId
        )
          continue;
        const result = ActivateWorkerEnvironmentResponseSchema.safeParse(
          JSON.parse(artifact.content.body)
        );
        if (
          result.success &&
          result.data.requestId === entry.requestId &&
          result.data.replaceNow?.workspaceId === entry.workspaceId &&
          result.data.replaceNow.threadId === entry.threadId &&
          result.data.replaceNow.prompt === turnInput &&
          result.data.target.agentId === entry.requestedAgentId
        )
          return true;
      }
    } finally {
      db.sqlite.close();
    }
  }
  return false;
}

/** Re-evaluates live Core eligibility and activated Thread policy at the execution boundary. */
function currentSchedulerDispatchAuthority(
  input: RunSchedulerDispatchLoopInput,
  entry: CoreSchedulerQueueEntry,
  sourceThreadId: string | null
): boolean {
  const authority = currentSchedulerAdmissionWorkspaceAuthority(
    input.coreDb,
    entry,
    'runtime.launch',
    true
  );
  const userId = responsibleUserIdForActor(entry.triggerActor);
  if (!authority || !userId) return false;
  if (
    !isThreadIdVisible(
      input.store,
      entry.workspaceId,
      entry.threadId,
      userId,
      authority === 'administrator',
      'turn.run'
    )
  )
    return false;
  if (!sourceThreadId) return true;
  if (input.store.getThread(entry.workspaceId, entry.threadId).parentThreadId !== sourceThreadId)
    return false;
  const source = { workspaceId: entry.workspaceId, threadId: sourceThreadId };
  const sourceThread = input.store.getThread(source.workspaceId, source.threadId);
  return (
    isThreadIdVisible(input.store, source.workspaceId, source.threadId, userId) &&
    canDiscloseThreadToAudience(input.store, sourceThread, null)
  );
}

/** Keeps preparation, submission, and Turn closeout with their current executor owner. */
async function dispatchSchedulerAdmission(
  input: RunSchedulerDispatchLoopInput,
  entry: CoreSchedulerQueueEntry,
  sourceThreadId: string | null,
  beginSettlement: () => void,
  acknowledgeSubmission: (result: SchedulerDispatchLoopResult) => void,
  deferredQueueEntryIds: readonly string[]
): Promise<SchedulerDispatchLoopResult> {
  input.onDispatchAttribution?.(entry.queueEntryId);
  const responsibleUserId =
    entry.triggerActor.kind === 'user'
      ? entry.triggerActor.id
      : entry.triggerActor.responsibleUserId;
  const workspaceConfig = input.workspaceConfigs?.find(
    (candidate) => candidate.workspaceId === entry.workspaceId
  )?.config;
  const userConfig = input.userConfigs?.find(
    (candidate) => candidate.userId === responsibleUserId
  )?.config;
  const workspaceDataSourceCatalog = input.workspaceDataSourceCatalogs?.find(
    (candidate) => candidate.workspaceId === entry.workspaceId
  )?.catalog;
  const workspaceMcpServerCatalog = input.workspaceMcpServerCatalogs?.find(
    (candidate) => candidate.workspaceId === entry.workspaceId
  )?.catalog;
  const predecessor =
    input.store.getTurnById(entry.turnId).status === 'running'
      ? readReleasedSandboxRefusalPredecessor(input.coreDb, entry)
      : null;
  let attempt: SchedulerExecutionAttemptRecord;
  try {
    attempt = await createSchedulerExecutionAttempt(input.coreDb, {
      entry,
      attemptId: (input.createAttemptId ?? (() => allocateEntityId('attempt')))(),
      preparationInput: {
        admission: entry,
        configVersion: input.configVersion ?? null,
        manifest: input.agentManifests.find((manifest) => manifest.id === entry.requestedAgentId),
        workspaceConfig,
        userConfig,
        workspaceDataSourceCatalog,
        workspaceMcpServerCatalog,
      },
      deferredQueueEntryIds,
      ...(input.now ? { now: input.now } : {}),
    });
  } catch (error) {
    // Only the deciding claim's held-placement refusal defers. That claim committed nothing.
    // Every other refusal keeps its own answer.
    if (error instanceof ExecutionAttemptRefusal && error.reason === 'placement-held')
      return { startedTurns: [], terminalResult: { status: 'queued', reason: 'thread-busy' } };
    throw error;
  }
  let materializationPublished = false;
  const expiration = Promise.withResolvers<never>();
  const expirationKey = JSON.stringify([input.coreDb.dataRoot, attempt.attemptId]);
  preparationExpirations.set(expirationKey, expiration.reject);
  try {
    const setup = resolveDispatchAgentSetup(
      input,
      entry.requestedAgentId,
      entry.profileRef,
      entry.modelId,
      entry.workspaceId,
      workspaceConfig,
      userConfig
    );
    const workspaceSourceRefs = workspaceSourceRefsFromAgentManifest(
      setup.manifest,
      entry.workspaceRoots
    );
    if (!input.turnExecutor.prepareLaunchForTurn)
      throw new Error('Configured executor has no AgentSession preparation owner.');
    // Both boundaries use the same existing classified denial for this one attempt.
    const authorityDenial = new TurnStartValidationError(
      'workspace_access_denied',
      'Workspace access denied.',
      403
    );
    // Attempt creation awaited the native owner; policy may have changed before Host work.
    assertAgentWorkNotPaused(input.agentWorkPaused?.());
    if (!currentSchedulerDispatchAuthority(input, entry, sourceThreadId)) throw authorityDenial;
    const freshLaunchId = (input.createLaunchId ?? (() => allocateEntityId('launch')))();
    const turnInput = readScheduledAdmissionText(input.coreDb, entry);
    if (turnInput === null) throw new WorkerInputRecoveryRequiredError();
    const preparation: PrepareLaunchForTurnInput = {
      attemptId: attempt.attemptId,
      agentSetup: setup,
      freshLaunchId,
      requestId: entry.requestId,
      turn: input.store.getTurnById(entry.turnId),
      turnInput,
      workspaceCwd: entry.workspaceCwd,
      workspaceRoots: entry.workspaceRoots,
      ...(entry.workerStorageChoice ? { workerStorageChoice: entry.workerStorageChoice } : {}),
      ...(workspaceDataSourceCatalog ? { workspaceDataSourceCatalog } : {}),
      ...(workspaceMcpServerCatalog ? { workspaceMcpServerCatalog } : {}),
      ...(workspaceSourceRefs ? { workspaceSourceRefs } : {}),
    };
    const prepared = await Promise.race([
      input.turnExecutor.prepareLaunchForTurn(input.store, preparation),
      expiration.promise,
    ]);
    await bindSchedulerExecutionAttemptSession(input.coreDb, {
      attemptId: attempt.attemptId,
      launchId: prepared.launchId,
    });
    const committed = await Promise.race([
      input.turnExecutor.commitPreparedLaunchForTurn?.(input.store, {
        attemptId: attempt.attemptId,
        prepared,
        preparation,
      }),
      expiration.promise,
    ]);
    if (
      (
        await Promise.race([
          requireSchedulerExecutionAttemptAsync(input.coreDb, attempt.attemptId),
          expiration.promise,
        ])
      ).terminalCause === 'preparation-deadline'
    )
      throw new TurnStartValidationError(
        'worker_preparation_failed',
        'Worker preparation deadline expired.',
        409
      );
    if (prepared.replacementRequired && !input.turnExecutor.commitPreparedLaunchForTurn)
      throw new Error('Configured executor has no AgentSession replacement owner.');
    const loginDeparture = committed?.kind === 'login-departure' ? committed : undefined;
    const loginSelection = loginDeparture?.harnessLoginSelection ?? prepared.harnessLoginSelection;
    const committedStorage =
      committed?.kind === 'login-departure' ? committed.workerStorageChoice : committed;
    // Echo the original frozen grant and any close ACK into the final canonical setup.
    const effectiveSetup = loginSelection
      ? applyPreparedHarnessLoginSelection(setup, loginSelection)
      : setup;
    const current = requireSchedulerAdmissionEntry(input.coreDb, entry.queueEntryId);
    assertAgentWorkNotPaused(input.agentWorkPaused?.());
    if (!currentSchedulerDispatchAuthority(input, current, sourceThreadId)) throw authorityDenial;
    borrowAdmittedWorkspaceReadDb(input.coreDb.dataRoot, entry.workspaceId);
    let settlementStarted = false;
    const handle = await startTurn({
      assertAgentWorkAvailable: () => assertAgentWorkNotPaused(input.agentWorkPaused?.()),
      onMaterialization: () => {
        materializationPublished = true;
      },
      onSubmissionSettled: async () => {
        // The executor also calls this during closeout. Only the first observation can acknowledge.
        if (settlementStarted) return;
        settlementStarted = true;
        beginSettlement();
        let settled: SchedulerExecutionAttemptRecord;
        try {
          settled = await requireSchedulerExecutionAttemptAsync(input.coreDb, attempt.attemptId);
        } catch (cause) {
          throw Object.assign(
            new TurnStartValidationError(
              'recovery_required',
              'Scheduler submission cannot be verified.',
              409
            ),
            { cause }
          );
        }
        if (
          settled.queueEntryId !== entry.queueEntryId ||
          settled.turnId !== entry.turnId ||
          !isScopeAdmitted(input.coreDb.dataRoot, 'workspace', entry.workspaceId)
        )
          throw new TurnStartValidationError(
            'recovery_required',
            'Scheduler submission lost its original scope.',
            409
          );
        // Preparation effects can also be accepted; only submit fixes the absolute deadline.
        if (
          settled.phase !== 'open' ||
          settled.disposition !== 'accepted' ||
          settled.deadline === null
        )
          return;
        acknowledgeSubmission({
          startedTurns: [
            {
              dispatch: { status: 'dispatched', entry: current, attempt: settled },
              handle: {
                turn: input.store.getTurnById(entry.turnId),
                agent: effectiveSetup.manifest,
                agentSetup: effectiveSetup,
                agentSetupRecordId: `ras_${entry.turnId}`,
                agentSetupDiagnostics: [],
                modelId: effectiveSetup.logicalModels.preferredLogicalModelId ?? null,
                readiness: computeReadiness(effectiveSetup.manifest),
              },
            },
          ],
          terminalResult: { status: 'queued', reason: 'max-dispatches' },
        });
      },
      attemptId: attempt.attemptId,
      ...(predecessor && predecessor.launchId && predecessor.fenceRef
        ? {
            continueRunningWorkerTurn: true as const,
            releaseRefusalContinuation: {
              predecessorAttemptId: predecessor.attemptId,
              predecessorLaunchId: predecessor.launchId,
              fenceRef: predecessor.fenceRef,
              verifyOriginalT1: () => {
                const ws = borrowAdmittedWorkspaceReadDb(input.coreDb.dataRoot, entry.workspaceId);
                const run = readTurnSandboxRun(ws.sqlite, {
                  workspaceId: entry.workspaceId,
                  threadId: entry.threadId,
                  turnId: entry.turnId,
                });
                return (
                  run !== null &&
                  run.reservation.attemptId === predecessor.attemptId &&
                  run.launch.launchId === predecessor.launchId
                );
              },
            },
          }
        : {}),
      launchId: prepared.launchId,
      agentId: entry.requestedAgentId,
      agentManifests: input.agentManifests,
      agentSetupLedger: {
        openWorkspaceDb: () =>
          openAdmittedWorkspaceReadDb(input.coreDb.dataRoot, entry.workspaceId),
        writer: getControlStoreWorkerClient(),
      },
      gatewayConfig: input.gatewayConfig,
      input: turnInput,
      modelId: entry.modelId,
      ...(entry.reasoningEffort !== undefined ? { reasoningEffort: entry.reasoningEffort } : {}),
      profileId: entry.profileRef,
      providerRegistry: input.providerRegistry,
      providerCredentialConfigured: input.providerCredentialConfigured,
      subscriptionAccounts: input.subscriptionAccounts,
      requestId: entry.requestId,
      sessionCompatibilityKey: prepared.sessionCompatibilityKey,
      ...(prepared.sessionPlan ? { sessionPlan: prepared.sessionPlan } : {}),
      ...(loginSelection ? { harnessLoginSelection: loginSelection } : {}),
      store: input.store,
      threadId: entry.threadId,
      triggerActor: entry.triggerActor,
      turnExecutor: input.turnExecutor,
      turnId: entry.turnId,
      workspaceCwd: entry.workspaceCwd,
      workerStorageChoice: committedStorage ?? entry.workerStorageChoice ?? undefined,
      workspaceId: entry.workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
      workspaceRoots: entry.workspaceRoots,
      ...(workspaceDataSourceCatalog ? { workspaceDataSourceCatalog } : {}),
      ...(workspaceMcpServerCatalog ? { workspaceMcpServerCatalog } : {}),
      ...(workspaceSourceRefs ? { workspaceSourceRefs } : {}),
      configVersion: input.configVersion ?? null,
      ...(input.dependencies ? { dependencies: input.dependencies } : {}),
    });
    const dispatchedAttempt = await requireSchedulerExecutionAttemptAsync(
      input.coreDb,
      attempt.attemptId
    );
    if (dispatchedAttempt.terminalCause === 'sandbox-release-refusal')
      return {
        startedTurns: [],
        terminalResult: { status: 'queued', reason: 'recovery-required' },
      };
    return {
      startedTurns: [
        {
          dispatch: {
            status: 'dispatched',
            entry: current,
            attempt: dispatchedAttempt,
          },
          handle,
        },
      ],
      terminalResult: { status: 'queued', reason: 'max-dispatches' },
    };
  } catch (error) {
    const hold = acceptedWorkerFinalCloseoutHold(error);
    if (hold) throw hold;
    const { attempt: current, finalIntake } = await readWorkerAttemptStatus(
      input.coreDb,
      attempt.attemptId
    );
    if (finalIntake) throw acceptedWorkerFinalCloseoutHold(error, true);
    if (current.terminalCause === 'sandbox-release-refusal')
      return {
        startedTurns: [],
        terminalResult: { status: 'queued', reason: 'recovery-required' },
      };
    // Recovery owns the expired attempt and its original Turn after the persisted fence.
    if (current.terminalCause === 'preparation-deadline') throw error;
    if (
      error instanceof WorkerInputRecoveryRequiredError &&
      current.phase === 'open' &&
      current.operationId === null
    )
      return {
        startedTurns: [],
        terminalResult: { status: 'queued', reason: 'recovery-required' },
      };
    if (
      error instanceof WorkerGovernanceCapacityUnavailableError &&
      current.phase === 'open' &&
      current.operationId === null &&
      input.store.getTurnById(entry.turnId).status === 'pending' &&
      !materializationPublished &&
      current.disposition === 'not_accepted' &&
      current.deadline === null &&
      (!input.turnExecutor.usesSandboxTurnAdmission ||
        (await requireNanoHostSnapshot(input.coreDb, 'nanohost.core-no-placement', [current])))
    ) {
      if (
        !isDeepStrictEqual(
          await requireSchedulerExecutionAttemptAsync(input.coreDb, current.attemptId),
          current
        ) ||
        input.store.getTurnById(entry.turnId).status !== 'pending'
      )
        return {
          startedTurns: [],
          terminalResult: { status: 'queued', reason: 'recovery-required' },
        };
      await closeSchedulerExecutionAttemptWithoutEffects(input.coreDb, {
        attemptId: attempt.attemptId,
        noOutstandingEffects: true,
        cause: 'backend-busy',
        requeue: true,
      });
      return {
        startedTurns: [],
        terminalResult: {
          status: 'queued',
          reason: error.scope === 'placement' ? 'recovery-required' : 'backend-busy',
        },
      };
    }
    if (predecessor && !materializationPublished) {
      // Successor failed before establishing its own Workspace journal obligations on the Running Turn.
      // Never terminalize with an unestablished successor attempt; hand durable closing ownership to recovery.
      if (current.phase === 'open') {
        await markSchedulerExecutionAttemptClosing(input.coreDb, {
          attemptId: attempt.attemptId,
          cause: 'turn-start-failed',
        });
      }
      throw error;
    }
    await requireWorkerFailureClose(
      input.coreDb,
      attempt.attemptId,
      'preparation-or-execution-failed',
      error
    );
    const turn = input.store.getTurnById(entry.turnId);
    if (turn.status === 'pending' || turn.status === 'running')
      await terminalizeGovernedWorkerTurn({
        store: input.store,
        turnId: turn.id,
        attemptId: current.attemptId,
        launchId: current.launchId,
        requestId: entry.requestId,
        outcome: 'failed',
        completedAt: input.now?.() ?? new Date().toISOString(),
        errorCode:
          error instanceof TurnStartValidationError && error.code === 'revision_conflict'
            ? error.code
            : 'worker_preparation_failed',
        message: error instanceof Error ? error.message : 'Worker preparation failed.',
      });
    throw error;
  } finally {
    preparationExpirations.delete(expirationKey);
  }
}
function resolveDispatchAgentSetup(
  input: RunSchedulerDispatchLoopInput,
  requestedAgentId: string,
  profileId: string | null,
  modelId: string | null,
  workspaceId: string,
  workspaceConfig: WorkspaceConfig | undefined,
  userConfig: UserConfig | undefined
) {
  const manifest = input.agentManifests.find((candidate) => candidate.id === requestedAgentId);
  if (!manifest) {
    throw new TurnStartValidationError(
      'agent_not_found',
      `Agent not found: ${requestedAgentId}.`,
      409
    );
  }
  const readiness = computeReadiness(manifest);
  if (!isAgentLaunchable(readiness)) {
    throw new TurnStartValidationError(
      'agent_not_ready',
      agentNotReadyMessage(requestedAgentId, readiness.status),
      409
    );
  }
  const resolved = resolveAgentSetup(manifest, {
    supportedRequiredFeatures: readSupportedAgentSetupFeatures(input.executionBackend),
    gatewayConfig: input.gatewayConfig,
    providerRegistry: input.providerRegistry,
    providerCredentialConfigured: input.providerCredentialConfigured,
    subscriptionAccounts: input.subscriptionAccounts,
    selectedProfileId: profileId,
    requestedLogicalModelId: modelId,
    workspaceId,
    ...(workspaceConfig ? { workspaceConfig } : {}),
    ...(userConfig ? { userConfig } : {}),
  });
  if (!resolved.setup || resolved.diagnostics.length > 0) {
    const message =
      resolved.diagnostics.map((diagnostic) => diagnostic.message).join('\n') ||
      `Agent ${requestedAgentId} setup is unavailable.`;
    // Classify only known input-bound diagnostics; new or missing dependency failures stay queued.
    if (
      resolved.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === 'agent_setup.invalid_default_profile' ||
          diagnostic.code === 'agent_setup.duplicate_credential_requirement' ||
          diagnostic.code === 'agent_setup.missing_credential_binding' ||
          diagnostic.code === 'agent_setup.logical_model_not_allowed' ||
          diagnostic.code === 'agent_setup.unsupported_required_feature'
      )
    ) {
      throw new DeterministicAgentPreparationError(message, 'agent_not_ready', 409);
    }
    throw new TurnStartValidationError('agent_not_ready', message, 409);
  }
  return resolved.setup;
}
