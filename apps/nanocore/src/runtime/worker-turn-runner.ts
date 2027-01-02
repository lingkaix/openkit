import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { StartWaitReason, TurnStartWait } from '@openkit/app-api-schemas';
import { AGENT_CONNECTORS_FEATURE, type AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  allocateEntityId,
  type Item,
  nanoHostIncarnationIdFromBackendSessionId,
  responsibleUserIdForActor,
  type Turn,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { removePrivateTree } from '@openkit/storage';
import {
  HarnessSuccessBodySchemas,
  NANOHOST_OBJECTS_PER_SANDBOX_BUDGET,
  type WorkerLineage,
  workerSessionInputPaths,
  workerTurnCapturePaths,
} from '@openkit/worker-protocol';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { recoverWorkspaces } from '../bootstrap/workspace-recovery-walk.js';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import {
  createOffMainPinnedTurnConfigReader,
  type PinnedTurnConfigResolution,
  readPinnedTurnConfigOffMain,
  resolvePinnedTurnConfigRevisions,
} from '../config/config-turn-continuity.js';
import {
  projectPinnedTurnConfigSnapshot,
  type RuntimeConfigManager,
  type RuntimeConfigSnapshot,
} from '../config/runtime-config.js';
import { projectedWorkspaceSettings } from '../config/workspace-config-lookup.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import {
  createWorkerFiles,
  FILES_LOST,
  type FilesSettlement,
} from '../files/workspace-collection.js';
import type { TurnEnding } from '../history/history-turns.js';
import type { WithheldWorkerOutcomes } from '../history/history-write-operations.js';
import { workspaceUserCaller } from '../history/thread-access.js';
import {
  getTurn,
  getTurnMetadata,
  watchTurnEvents,
  workspaceHistory,
} from '../history/work-history.js';
import { endTurn, startWorkerTurn } from '../history/work-history-writes.js';
import { settleHostFencesOffMain } from '../hosts/host-fence-storage.js';
import {
  type NanoHostCapacityProjection,
  readNanoHostCapacityProjectionOffMain,
  readWorkerImageEnvironmentOffMain,
  withdrawClosedSandboxDesiredObjectsOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  createNanoHostEffectRequest,
  deriveNanoHostSandboxDeleteRequestId,
  NANOHOST_SANDBOX_DELETE_OPERATION,
  NanoHostEffectNotEnqueuedError,
} from '../hosts/nanohost-effect-identity.js';
import { readNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import {
  ImagePresenceCancelledBeforeContact,
  NanoHostObjectExchangeError,
  waitableCapacityRefusalKind,
} from '../hosts/nanohost-object-exchange.js';
import {
  createTurnSandbox,
  deriveTurnSandboxCreate,
  executeTurnSandboxObject,
} from '../hosts/nanohost-sandbox-objects.js';
import { executeTurnTransferObject } from '../hosts/nanohost-transfer-objects.js';
import type { NanoHostLiveReadiness } from '../hosts/nanohost-transport-readiness.js';
import {
  type PlacementPressureToken,
  type PlacementTargetCandidate,
  selectPlacementTarget,
} from '../hosts/target-placement.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { commandInputHash } from '../storage/control-store-input.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type AbsoluteMonotonicDeadline,
  cancelMonotonicTimer,
  deadlineFromTimeoutMs,
  remainingTimeMs,
  scheduleMonotonicTimer,
} from '../storage/core-write-time.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { refusalOf, type StorageRefusal, untilStored } from '../storage/until-stored.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  type LifecycleOutcome,
  type LifecycleStage,
  type QueueWaitTelemetryHandle,
  startTurnQueueWaitTelemetry,
  withLifecycleStageTelemetry,
} from '../telemetry.js';
import {
  readWorkerInput,
  readWorkerInputIdentity,
  readWorkerMessageForLaunch,
  submittedInput,
  type WorkerInput,
} from '../turns/turn-commands.js';
import type { SteerResult } from '../turns/turn-steer-operations.js';
import type { WorkerHolderPlace } from '../vault/program-place.js';
import { VaultChangeUnknownError } from '../vault/vault-backend.js';
import type {
  PendingStopWishMark,
  StopWorkerOutcome,
  StopWorkersOfOptions,
} from '../vault/vault-operation-implementations.js';
import { settleProvedStopWishesOffMain } from '../vault/vault-stop-wishes.js';
import {
  listOpenStopRequestedUsesOffMain,
  listVaultHomesOffMain,
  markReferenceStopRequestedOffMain,
  workerEndQuery,
} from '../vault/vault-storage.js';
import type { ReplaceSecretFile, SecretFileReplacement } from '../vault/worker-secret-bindings.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';
import { readWorkerEnvironmentAudienceAndWorkOffMain } from '../worker-environments/worker-environment-storage-ops.js';
import {
  admittedPolicyDigest,
  findAgentEnvironmentPackageSnapshotOffMain,
  recordAgentEnvironmentPackageSnapshotOffMain,
} from './aep-snapshot-store.js';
import { type AutomationStore, verifyAutomationQueueEntryForDispatch } from './automation-store.js';
import {
  type CollectedWorker,
  claimWorkerTurnOffMain,
  isBusyRefusalAttemptRow,
  listOpenExecutionSandboxesOffMain,
  listOpenWorkerAttemptsOffMain,
  listUnfinishedWorkerTurnsOffMain,
  listUnsettledStoppedSandboxesOffMain,
  MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS,
  mutateExecutionSandboxLifecycleOffMain,
  type OpenExecutionSandboxMember,
  type OpenExecutionSandboxSummary,
  openSandboxLaunchesOf,
  type ProvedWorkerHolderEnd,
  readEffectiveLaunchOffMain,
  readSandboxTokenFenceOffMain,
  readWorkerHolderEndProofsOffMain,
  STOP_DEADLINE_MS,
  updateWorkerAttemptOffMain,
  type WorkerHolderEndProofQuery,
  type WorkerTurnClaim,
  type WorkerTurnClaimResult,
} from './execution-turn-storage-ops.js';
import {
  checkLaunchPermission,
  type LaunchPermission,
  type LaunchRefusal,
} from './launch-permission.js';
import { createReportedTurns } from './reported-turns.js';
import {
  configuredMaxActiveTurnsFromRuntimeConfig,
  creatorSandboxMaxActiveTurns,
  hasLiveSandboxPlaceForJoin,
  hasSandboxPlaceForJoin,
  sharingAllowedByRuntimeConfig,
} from './sandbox-join-place.js';
import {
  computeSandboxCompatibilityKeyV2,
  evaluateCreatorSharingEnvelope,
  evaluateSandboxSharingAdmission,
  evaluateSharedSandboxCallParity,
  type IncarnationExposure,
  isRestrictedPlacement,
  type OpenSharingWorkerContext,
  type SandboxStaticManifest,
  SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
  SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
} from './sandbox-sharing-admission.js';
import {
  findSchedulerAdmissionForOccurrenceOffMain,
  findSchedulerAdmissionForStartOffMain,
  findSchedulerAdmissionForTurnOffMain,
  WAITING_TURN_LIMIT,
} from './scheduler-storage-ops.js';
import type { ReadToolGrant } from './team-tools.js';
import type { ToolGrants } from './tool-definition-review.js';
import {
  type AdmittedTurn,
  STEER_REFUSALS,
  type Steerability,
  type SteerMessage,
  steerRefusalOf,
  TOO_MANY_WAIT,
  type TurnExecution,
  type TurnStart,
  type WaitingResults,
} from './turn-execution.js';
import { concludeInstruction, holdInstruction } from './turn-steer-obligations.js';
import { mutateWorkerBackendSessionOffMain } from './worker-backend-session-storage-ops.js';
import {
  createWorkerCheckValueReader,
  keepWorkerCheckValues,
  readEarlierSecrets,
  type WorkerCheckValues,
  withNewSecret,
} from './worker-check-values.js';
import {
  beginWorkerCheckpointOffMain,
  bindWorkerCheckpointOffMain,
  recordTakenContextOffMain,
} from './worker-checkpoint-storage-ops.js';
import {
  type ContextFile,
  inWorkspace,
  prepareWorkerContext,
  readerOf,
  type WorkerContext,
  WorkerReaderAccessDeniedError,
} from './worker-context.js';
import { WorkerReleaseIncompatibleError } from './worker-contract-check.js';
import type { WorkerHelperRun } from './worker-credential-helper.js';
import {
  IMAGE_ANSWER_MS,
  type WorkerEnvironmentRuntimeEffects,
  WorkerImageArchiveAbsent,
} from './worker-environment-runtime-effects.js';
import { acceptFirstFiles } from './worker-first-files.js';
import {
  type ArrivedHarnessResult,
  type BrokerHarnessResult,
  type BrokerWorkerFinalStatus,
  HarnessCommandUnsentError,
  type HarnessDeliveryDecision,
  type WorkerHarnessBroker,
} from './worker-harness-broker.js';
import { planWorkerLogin, type WorkerLoginPorts } from './worker-login.js';
import { buildWorkerEnvironmentPackage } from './worker-package.js';
import { noSuchFile, openWorkerSecrets, type SendSecretFile } from './worker-secrets.js';
import {
  admitWorkerSource,
  assertAdmittedSource,
  assertSameSource,
  assertSourceFitsFiles,
  readWorkerSource,
  type WorkerSource,
} from './worker-sources.js';
import { WorkerStartRefusedError } from './worker-startup-refusal.js';
import {
  type WorkerStorageBinding,
  WorkerStorageBindingError,
  type WorkerStorageCarriage,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  type WorkerStorageOnHost,
  workerStorageCarriage,
  workerStorageLayoutDigest,
} from './worker-storage-binding-records.js';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  createAndReserveWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from './worker-storage-bindings.js';
import { inspectWorkerStorageForReuse } from './worker-storage-reuse.js';
import { readWorkerSupply, type WorkerSupply } from './worker-supply.js';
import type { WorkerToolPorts } from './worker-tools.js';
import {
  collectTranscript,
  exportTranscriptFile,
  keepTranscript,
  uncollectedTranscript,
} from './worker-transcript-collection.js';
import {
  recordProvedSandboxTeardown,
  type WorkerTranscriptCheck,
} from './worker-transcript-evidence.js';
import { CREDENTIAL_WITHDRAWN, endOfReportedTurn, gatewayProblem } from './worker-turn-end.js';
import {
  chosenStorageUnavailable,
  conversationStorageUnavailable,
  recordConversation,
  selectWorkerPlace,
  type WorkerWorkPlace,
} from './worker-work-place.js';

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEFAULT_SUPPORTED_FEATURES = ['turn.steer', AGENT_CONNECTORS_FEATURE] as const;
const SLOT_POLL_INTERVAL_MS = 100;
/**
 * Bounded head start given to a freshly started preparation so equally ready Turns enter placement
 * in admission order while a slow or blocked preparation never head-of-line blocks siblings.
 */
const PREP_FIFO_GRACE_MS = 500;
const LAUNCH_AUTHORITY_RETRY_INTERVAL_MS = 500;
/** How long a waiting Turn retries unreadable authority facts before holding a Host place. */
const BEFORE_PLACE_AUTHORITY_RETRY_BUDGET_MS = 15_000;
/** Short fixed bound for retrying unreadable authority facts while a Host place or Sandbox is held. */
const HELD_PLACE_AUTHORITY_RETRY_BUDGET_MS = 3_000;
const HOST_END_TEXT = { replaced: 'The Host restarted', lost: 'The Host was lost' } as const;
const RECONCILE_RETRY_MS = 200;
const SESSION_CLOSE_TIMEOUT_MS = 3_000;
/** Maximum time a candidate Turn coalesces on an allocating Sandbox before falling back. */
const ALLOCATING_JOIN_WAIT_MS = 5_000;
/** A Harness asks for its next command every 250 ms, and then has to end its Worker. */
const HARNESS_END_MAX_MS = 5_000;
/** The Host accepts exactly this limit for a file of an ended Turn (`FILE_EFFECT_MAX_BYTES`). */
const ALLOC_DEADLINE_MS = 300_000;
const STARTUP_BUDGET_MS = 1_500_000;
const INTERRUPT_GRACE_MS = 30_000;
/** The production execution and collection budget, fixed once at native submission. */
const EXECUTION_ATTEMPT_BUDGET_MS = 7_200_000;
/** How long Core tries to collect the files of one Worker before it records that it could not. */
const COLLECT_MS = 300_000;
/** The Host reads only its own records to say what it has of a storage. */
const STORAGE_ANSWER_MS = 60_000;
/** How long the next Turn of a Thread waits for the end of the one before it. */
const THREAD_RELEASE_MS = 20_000;
/** Post-boot window during which a held Thread waits for the Host to finish reconnecting. */
const POST_BOOT_HOST_GRACE_MS = 15_000;
/** Post-disconnect window during which a held Thread waits for a brief Host reconnect. */
const FRESH_DISCONNECT_HOST_GRACE_MS = 10_000;
/** Maximum bounded wait for Host reconnection while claiming a held Thread. */
const THREAD_RELEASE_HOST_RECONNECT_WAIT_MS = 10_000;
/** How long an instruction waits for a Worker that asks for its next command about once a second. */
const STEER_SEND_MS = 20_000;
/** How long the whole delivery may take. The Worker itself gives its Agent runtime eight seconds. */
const STEER_ANSWER_MS = 40_000;
/** How long the end of a Turn waits until the result of its last instruction is stored. */
const STEER_SETTLE_MS = 10_000;
/** How long the withdrawal of a credential waits for the proof that no Worker has it any more. */
const WITHDRAWAL_PROOF_MS = 60_000;
const WITHDRAWAL_POLL_MS = 250;
const WITHDRAWAL_BACKOFF_INITIAL_MS = 1_000;
const WITHDRAWAL_BACKOFF_MAX_MS = 60_000;
/** How long Core waits until the Host proves the new version of a secret file. */
const SECRET_FILE_ANSWER_MS = 20_000;
/** How long a stop of Core waits until the last endings of Turns are stored. */
const LAST_ENDINGS_MS = 6_000;
/** The part of it in which a Host can still deliver what a Worker left that reported its end. */
const LAST_RESULTS_MS = 4_000;
/** How long a slow pre-placement step runs before yielding the pump to another Workspace. */
const SLOW_PLACEMENT_YIELD_MS = 200;
/** How often a Turn that waits for the end of a pause of agent work looks at the configuration. */
const PAUSE_POLL_MS = 1_000;

/** The end of a Turn whose Worker can have a part of a new version in a secret file. */
const CREDENTIAL_UNKNOWN = {
  code: 'credential_replacement_unknown',
  message:
    'OpenKit does not know whether the Worker got the new version of a secret file, so it asked the Worker to stop. Start the Task again to work with the current version.',
} as const;

/** Why a Worker may not go on with a credential that it has. */
type CredentialEnd =
  | typeof CREDENTIAL_WITHDRAWN
  | typeof CREDENTIAL_UNKNOWN
  | { readonly code: 'shared_sandbox_access_changed'; readonly message: string };

const SHARED_SANDBOX_ACCESS_CHANGED_END: CredentialEnd = {
  code: 'shared_sandbox_access_changed',
  message: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
};

/** Whether the Worker of a Sandbox is done while its files are still mounted, so Core can ask for them. */
function isHeldForItsFiles(sandbox: OpenExecutionSandboxSummary): boolean {
  if (sandbox.lifecycleState !== 'open') return false;
  if (sandbox.tokenFenced || sandbox.recoveryRequired) return false;
  if (
    sandbox.drainState === 'draining' &&
    (sandbox.drainCutoffAt === null || Date.parse(sandbox.drainCutoffAt) <= Date.now())
  ) {
    return false;
  }
  return sandbox.workerDoneAt !== null;
}

/** The launches whose Workers ran in a Sandbox, or were about to (including disposed bringers). */
const launchesOf = openSandboxLaunchesOf;

/** The Turns whose Workers ran in a Sandbox, or were about to. */
function turnsOf({ turnId, members, participants }: OpenExecutionSandboxSummary): string[] {
  return [
    ...new Set([
      ...(turnId ? [turnId] : []),
      ...members.map((member) => member.turnId),
      ...participants.map((participant) => participant.turnId),
    ]),
  ];
}

/**
 * The members whose attempt still has something in a Sandbox. The release of the Sandbox closes such an
 * attempt. A joiner that the Sandbox gave up before its start has nothing in it any more.
 */
function membersHeldBy({ members }: OpenExecutionSandboxSummary): OpenExecutionSandboxMember[] {
  return members.filter((one) => one.participantState !== 'disposed' || one.backendState !== null);
}

/** The facts under which the files of one member are collected, or null when one of them is missing. */
export function collectedWorkerOf(
  sandbox: OpenExecutionSandboxSummary,
  member: OpenExecutionSandboxMember
): CollectedWorker | null {
  const { sandboxRuntimeId, sandboxBindingRef, runtimeTargetId, scopeDigest } = sandbox;
  const { workspaceId, threadId, turnId, attemptId, launchId, packageSnapshotId } = member;
  const { storageRef, attachmentGeneration, workSlotRef: workSlot } = member;
  if (!storageRef || !attachmentGeneration || !workSlot || !scopeDigest || !packageSnapshotId)
    return null;
  return {
    ...{ sandboxRuntimeId, sandboxBindingRef, runtimeTargetId, scopeDigest },
    ...{ workspaceId, threadId, turnId, attemptId, launchId, packageSnapshotId },
    ...{ storageRef, attachmentGeneration, workSlot },
  };
}

/** What the answer of the Host to a stop proves about the end of this Sandbox, or null. */
function stopProofOf(
  result: Readonly<Record<string, unknown>>,
  expectedEpoch: string,
  expectedSandboxId: string,
  stopRequestId: string
): CompleteStop['stopProof'] | null {
  if (
    result.state !== 'deleted' ||
    result.originPhysicalEpoch !== expectedEpoch ||
    result.observingPhysicalEpoch !== expectedEpoch ||
    result.sandboxId !== expectedSandboxId ||
    result.incarnationId !== expectedSandboxId
  )
    return null;
  if (result.proofKind === 'exact') return { kind: 'exact-stop', stopRequestId };
  // The Host never began to make a Sandbox that only waited for room.
  return result.proofKind === 'never_started' ? { kind: 'never-admitted' } : null;
}

interface ReadyWorkerInput {
  readonly withheld?: WithheldWorkerOutcomes;
  readonly workerInput: WorkerInput;
  readonly storedTurn: Turn;
}

type WorkerJob = {
  readonly turn: AdmittedTurn;
  readonly start: TurnStart;
  readonly claim: WorkerTurnClaim;
  readonly automationQueueEntryId?: string | undefined;
} & (
  | ReadyWorkerInput
  | {
      readonly storedTurn: Omit<Turn, 'items'>;
      readonly inputRef: { readonly inputId: string; readonly digest: string };
    }
);

type QueuedWorkerJob = WorkerJob & {
  readonly queuedAt: string;
  readonly queueWait: QueueWaitTelemetryHandle;
  watch: ReturnType<typeof watchTurnEvents> | null;
  ended: boolean;
};

interface ActiveWorkerRun {
  readonly turn: AdmittedTurn;
  readonly attemptId: string;
  readonly snapshotId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxRuntimeId: string;
  readonly launchId: string;
  readonly harnessInstanceId: string;
  readonly harnessHandleId: string;
  readonly holderPlace: WorkerHolderPlace;
  readonly turnSequence: number;
  readonly identity: { readonly backendSessionId: string; readonly packageSnapshotId: string };
  /** The credentials that this process gave to the Worker. */
  readonly secrets: string[];
  /** When the Turn has no time left. It is unset until the Turn is about to start. */
  executionDeadline?: AbsoluteMonotonicDeadline | undefined;
  /** ISO-8601 deadline persisted for this Turn; used for Draining cutoff derivation. */
  executionDeadlineIso?: string | undefined;
  /** What the Turn may use of its tool servers, from the write that started it. */
  toolGrants?: ToolGrants | undefined;
  turnStartSubmitted: boolean;
  /** Takes the start of the Turn back while it waits for the Harness. */
  readonly withdrawStart: AbortController;
  /** The Harness confirmed the start. An interrupt means something only after that. */
  isStarted: boolean;
  /** Whether the Worker is done and Core collects what it left. */
  readonly hasReported: () => boolean;
  /** A request alone does not prove that the Worker ended. */
  interrupt: Promise<BrokerHarnessResult | null> | null;
  readonly mayDeliver: HarnessDeliveryDecision;
  interruptedByStop: boolean;
  /** Whether the Worker can take instructions: not yet, now, or no more. */
  instructions: 'starting' | 'open' | 'closed';
  /** Set immediately when this Worker's turn exits so its SSH agent and credential helpers refuse further calls. */
  credentialsClosed: boolean;
  /** The one instruction that is on its way. The Worker takes one at a time. */
  steer: { readonly takeBack: AbortController; readonly settled: Promise<void> } | null;
  armInterruptDeadline?: (() => void) | undefined;
  /** Gives the Worker a newer version of a secret that it has in a file. */
  readonly replaceSecretFile: (
    replacement: SecretFileReplacement,
    beforeSubmit: () => Promise<void>
  ) => ReturnType<ReplaceSecretFile>;
  /** Answers one request of a credential program or of the SSH agent of the Worker. */
  readonly useCredentialHelper: WorkerHelperRun['useCredentialHelper'];
  readonly done: Promise<void>;
}

/** The ending of a Turn that the storage did not take yet. */
interface WaitingEnding {
  readonly workspaceId: string;
  readonly since: string;
  refusal: StorageRefusal;
  stored: Promise<void>;
}

/** Pending durable Draining decision retained on a live Sandbox until persisted or superseded. */
export interface PendingSandboxDrainState {
  reason: 'member-stop-unproved' | 'sharing-parity-broken' | 'credential-withdrawn';
  readonly triggerParticipantId?: string | null | undefined;
  readonly firstRequestedAtMs: number;
  /** First captured per-participant deadlines; reused across retries so a deadline is never extended. */
  readonly capturedDeadlines: Record<string, string | null>;
  /** First captured missing-deadline fallback timestamp; reused across retries. */
  missingDeadlineFallbackAt?: string | undefined;
}

const DRAIN_COMMIT_RETRY_BUDGET_MS = 15_000;

/**
 * Executes one durable `begin-drain` persistence attempt for a live Sandbox, reusing the first
 * captured deadlines across retries, recognizing already-stored decisions (including after a lost
 * acknowledgement), scheduling strictly from the stored cutoff, and scheduling bounded retry on
 * transient storage failures without falling back to an unstored local cutoff.
 */
export async function flushPendingSandboxDrainAttempt(input: {
  readonly sandboxRuntimeId: string;
  readonly workspaceId: string;
  readonly pending: PendingSandboxDrainState;
  readonly preloadedSandbox?: OpenExecutionSandboxSummary | undefined;
  readonly isWholeStopping: () => boolean;
  readonly readDeadlineForParticipant: (participantId: string, turnId: string) => string | null;
  readonly listOpenSandboxes: () => Promise<readonly OpenExecutionSandboxSummary[]>;
  readonly commitBeginDrain: (drainInput: {
    readonly kind: 'begin-drain';
    readonly sandboxRuntimeId: string;
    readonly workspaceId: string;
    readonly reason: 'member-stop-unproved' | 'sharing-parity-broken' | 'credential-withdrawn';
    readonly triggerParticipantId?: string | null | undefined;
    readonly admittedDeadlines: Readonly<Record<string, string | null>>;
    readonly missingDeadlineFallbackAt?: string | undefined;
  }) => Promise<unknown>;
  readonly scheduleCutoff: (sandboxRuntimeId: string, cutoffIso: string) => void;
  readonly scheduleRetry: () => void;
  readonly onBudgetExhausted: () => void;
  readonly onProblem: (error: unknown) => void;
  readonly nowMs?: (() => number) | undefined;
  readonly retryBudgetMs?: number | undefined;
}): Promise<{ readonly settled: boolean; readonly cutoffIso: string | null }> {
  const { pending, sandboxRuntimeId, workspaceId } = input;
  const nowMs = input.nowMs ?? Date.now;
  const retryBudgetMs = input.retryBudgetMs ?? DRAIN_COMMIT_RETRY_BUDGET_MS;
  if (input.isWholeStopping()) return { settled: true, cutoffIso: null };
  const activeReason = pending.reason;
  const needsTokenFence =
    activeReason === 'sharing-parity-broken' || activeReason === 'credential-withdrawn';
  try {
    const stored =
      input.preloadedSandbox ??
      (await input.listOpenSandboxes()).find((row) => row.sandboxRuntimeId === sandboxRuntimeId);
    if (!stored || stored.lifecycleState === 'stopped') {
      return { settled: true, cutoffIso: null };
    }
    // Already durably committed (including after a lost acknowledgement): adopt the exact stored
    // cutoff without another write or any deadline extension.
    if (stored.drainState === 'draining' && (!needsTokenFence || stored.tokenFenced)) {
      if (stored.drainCutoffAt !== null) {
        input.scheduleCutoff(sandboxRuntimeId, stored.drainCutoffAt);
      }
      const escalatedMidFlight = pending.reason !== activeReason;
      if (escalatedMidFlight) input.scheduleRetry();
      return { settled: !escalatedMidFlight, cutoffIso: stored.drainCutoffAt };
    }
    const claimedParticipants = stored.participants.filter((row) => row.state === 'claimed');
    const admittedDeadlines: Record<string, string | null> = {};
    let hasMissingDeadline = false;
    for (const participant of claimedParticipants) {
      if (!(participant.participantId in pending.capturedDeadlines)) {
        pending.capturedDeadlines[participant.participantId] = input.readDeadlineForParticipant(
          participant.participantId,
          participant.turnId
        );
      }
      const deadline = pending.capturedDeadlines[participant.participantId] ?? null;
      admittedDeadlines[participant.participantId] = deadline;
      if (deadline === null) {
        hasMissingDeadline = true;
      }
    }
    if (hasMissingDeadline && !pending.missingDeadlineFallbackAt) {
      pending.missingDeadlineFallbackAt = new Date(
        nowMs() + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS - 5_000
      ).toISOString();
    }
    await input.commitBeginDrain({
      kind: 'begin-drain',
      sandboxRuntimeId,
      workspaceId,
      reason: activeReason,
      ...(pending.triggerParticipantId !== undefined
        ? { triggerParticipantId: pending.triggerParticipantId }
        : {}),
      admittedDeadlines,
      ...(hasMissingDeadline && pending.missingDeadlineFallbackAt
        ? { missingDeadlineFallbackAt: pending.missingDeadlineFallbackAt }
        : {}),
    });
    const refreshed = (await input.listOpenSandboxes()).find(
      (row) => row.sandboxRuntimeId === sandboxRuntimeId
    );
    if (!refreshed || refreshed.lifecycleState === 'stopped') {
      return { settled: true, cutoffIso: null };
    }
    if (refreshed.drainState === 'draining' && (!needsTokenFence || refreshed.tokenFenced)) {
      if (refreshed.drainCutoffAt !== null) {
        input.scheduleCutoff(sandboxRuntimeId, refreshed.drainCutoffAt);
      }
      const escalatedMidFlight = pending.reason !== activeReason;
      if (escalatedMidFlight) input.scheduleRetry();
      return { settled: !escalatedMidFlight, cutoffIso: refreshed.drainCutoffAt };
    }
    if (nowMs() - pending.firstRequestedAtMs >= retryBudgetMs) {
      input.onBudgetExhausted();
    }
    input.scheduleRetry();
    return { settled: false, cutoffIso: null };
  } catch (error) {
    input.onProblem(error);
    if (nowMs() - pending.firstRequestedAtMs >= retryBudgetMs) {
      input.onBudgetExhausted();
    }
    input.scheduleRetry();
    return { settled: false, cutoffIso: null };
  }
}

interface LiveSharedSandbox {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly runtimeTargetId: string;
  readonly deploymentId: string;
  readonly originPhysicalEpoch: string;
  readonly receiptStoreId: string;
  readonly workspaceId: string;
  readonly imageDigest: string;
  readonly storageRef: string;
  readonly scopeDigest: string;
  readonly attachmentGeneration: number;
  readonly sandboxCompatibilityKey: string;
  readonly maxActiveTurns: number;
  readonly staticManifest: SandboxStaticManifest;
  readonly initialExposure: IncarnationExposure | undefined;
  readonly creatorIdentity: {
    readonly backendSessionId: string;
    readonly packageSnapshotId: string;
  };
  readonly creatorAttemptId: string;
  /** Every participant known to this Sandbox from join-start until dispose-participant succeeds or whole stop. */
  readonly knownParticipants: Map<string, OpenSharingWorkerContext>;
  /** Participants whose stored row is currently open (claimed or closing), keyed by participantId. */
  readonly storedOpenParticipants: Map<string, OpenSharingWorkerContext>;
  /** Count of participants disposed on this Sandbox incarnation; exposure parity holds until Sandbox end. */
  disposedParticipantCount: number;
  /** Participant IDs whose `join-participant` write is currently in flight on SQLite. */
  readonly joiningParticipantIds: Set<string>;
  /** In-flight join-attempt promises awaited before whole-Sandbox `begin-stop`. */
  readonly joiningPromises: Set<Promise<unknown>>;
  readonly activeTurnIds: Set<string>;
  readonly allLaunchIds: Set<string>;
  readonly closingPromises: Set<Promise<unknown>>;
  readonly becameReady: ReturnType<typeof createDeferred<void>>;
  ready: boolean;
  draining: boolean;
  fenced: boolean;
  wholeStopping: boolean;
  pendingDrain: PendingSandboxDrainState | null;
  drainFlushInFlight: Promise<string | null> | null;
}

/** A proved physical end cannot compensate for a missing holder observation. */
export function canReleaseCredentialHolder(
  complete: boolean,
  openSandboxesReadable: boolean,
  openLaunches: ReadonlySet<string>,
  launchId: string
): boolean {
  return complete && openSandboxesReadable && !openLaunches.has(launchId);
}

/** Public Execution runtime controls wired into `composition/execution.ts`. */
export interface WorkerTurnRunner {
  readonly turnExecution: TurnExecution;
  /** Hold delivery during the decision. Stop only on a confirmed archive. */
  workspaceArchive(
    workspaceId: string,
    generation: number,
    state: 'pending' | 'active' | 'archiving',
    registryRevision: number
  ): void;
  readonly waitingResults: () => WaitingResults;
  /** Current limit of each attempt this runner owns. A queued Turn has no placement limit yet. */
  readonly attemptDeadlines: () => ReadonlyMap<string, number | null>;
  beginAutomationTurn(input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly queueEntryId: string;
  }): Promise<void>;
  /** Evaluates call-time sharing parity for mediated Worker-token routes on shared Sandboxes. */
  checkSharedSandboxParity(input: {
    readonly lineage: WorkerLineage;
    readonly sandboxBindingRef: string;
    readonly route: string;
  }): Promise<
    | { readonly allowed: true }
    | {
        readonly allowed: false;
        readonly status: 403 | 503;
        readonly code: string;
        readonly message: string;
      }
  >;
  /** Copies one file that a running Worker finished, or answers null when it does not exist. */
  readonly captureFile: WorkerToolPorts['captureFile'];
  readonly secretsOf: WorkerToolPorts['secretsOf'];
  readonly toolGrantOf: ReadToolGrant;
  readonly loginRunOf: WorkerLoginPorts['runOf'];
  /** The run whose credential programs can ask now. */
  readonly helperRunOf: (turnId: string) => WorkerHelperRun | null;
  /**
   * Stops the Workers of these launches, because a credential that they got was withdrawn. Returns
   * per-launch proof outcomes (`'proved'` once its Sandbox ended, or `'unproved'` when the wait
   * ends or the Host is offline); durable `stop_requested_at` wishes continue stopping unproved
   * holders when the Host reconnects and across restarts.
   */
  stopWorkersOf(
    launchIds: readonly string[],
    options?: StopWorkersOfOptions
  ): Promise<ReadonlyMap<string, StopWorkerOutcome>>;
  readonly replaceSecretFile: ReplaceSecretFile;
  /** Looks again at the Sandboxes that no Turn uses, because something about them has just changed. */
  releaseSandboxes(): void;
  recover(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

function sha256HexText(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function sha256Text(value: string | Buffer): string {
  return `sha256:${sha256HexText(value)}`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function awaitWithin(
  work: Promise<unknown>,
  deadline: AbsoluteMonotonicDeadline
): Promise<void> {
  const remaining = remainingTimeMs(deadline);
  if (remaining <= 0) return;
  const done = new AbortController();
  try {
    await Promise.race([work, delay(remaining, done.signal)]);
  } finally {
    done.abort();
  }
}

/** A late read cannot authorize placement. Never race a publication against cancellation. */
async function waitForRead<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

type SandboxMutation = Parameters<typeof mutateExecutionSandboxLifecycleOffMain>[1];

type CompleteStop = Omit<Extract<SandboxMutation, { readonly kind: 'complete-stop' }>, 'kind'>;

/** One Worker that may have changed files, in this generation of its Workspace. */
interface WorkerWithFiles {
  readonly worker: CollectedWorker;
  readonly expectedDbGeneration?: number | undefined;
}

function isTurnTerminalStatus(status: Turn['status']): boolean {
  return status !== 'pending' && status !== 'running';
}

function errorMessageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/** What the answer of a Harness says about the command, for the timing records only. */
const outcomeOf = (disposition: 'succeeded' | 'refused' | 'unknown'): LifecycleOutcome =>
  (({ succeeded: 'success', refused: 'rejected', unknown: 'unknown' }) as const)[disposition];

/** What a Worker reported about its own end, for the timing records only. */
function nativeOutcome({ status }: BrokerWorkerFinalStatus): LifecycleOutcome {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
      return 'failure';
    case 'cancelled':
    case 'interrupted':
      return 'cancelled';
    case 'degraded':
    case 'blocked':
      return 'degraded';
    default:
      return 'unknown';
  }
}

/** Refuses a Turn whose Thread still holds what an earlier Worker left. */
const THREAD_HELD_CODE = 'recovery_required' as const;
const THREAD_HELD_HOST_DISCONNECTED_MESSAGE =
  'The execution Host is not connected, so Core cannot confirm that the earlier Worker of this Thread ended. Wait for the Host to reconnect, or start a new Task.';
const THREAD_HELD_STOP_UNCONFIRMED_MESSAGE =
  'Core could not confirm that the earlier Worker of this Thread ended on the Host. Start a new Task, or ask an administrator to finish cleanup.';
const THREAD_HELD_CLEANUP_IN_PROGRESS_MESSAGE =
  'The earlier Worker of this Thread is still finishing cleanup. Try again in a moment, or start a new Task.';

/** Signals that the Host changed during preparation, before SQLite publication. */
class PreparationSessionChanged extends Error {}

class RetryableSandboxSlotUnavailableError extends Error {}

/** Marks a proved launch-permission refusal so a concurrent Core stop still records it. */
class LaunchPermissionRefusedError extends OperationError {
  constructor(refusal: LaunchRefusal) {
    super(refusal.code, refusal.message, 403);
  }
}

/** Internal control-flow sentinel when a Turn ends or cancels cleanly during pre-V1 preparation. */
class TurnEndedBeforePlacementError extends Error {
  constructor(options?: ErrorOptions) {
    super('Turn ended before placement.', options);
    this.name = 'TurnEndedBeforePlacementError';
  }
}

/** Creates the off-Main Worker Turn execution runner and `TurnExecution` seam. */
export function createWorkerTurnRunner(deps: {
  readonly dataRoot: string;
  readonly hosts: HostsCoreModule;
  readonly gateway: GatewayModule;
  readonly runtimeConfig: RuntimeConfigManager;
  readonly releaseWorkerImage: ReleaseWorkerImageResolution;
  readonly runtimeEffects: Pick<WorkerEnvironmentRuntimeEffects, 'inspectImage' | 'inspectStorage'>;
  readonly broker: WorkerHarnessBroker;
  readonly vault: CoreServices['vault'];
  readonly automationStore?: AutomationStore | undefined;
  readonly shutdown: AbortSignal;
}): WorkerTurnRunner {
  const {
    dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    releaseWorkerImage,
    runtimeEffects,
    broker,
    vault,
    automationStore,
    shutdown,
  } = deps;
  const workerFiles = createWorkerFiles(dataRoot, COLLECT_MS);
  let runnerStartedAtMs = performance.now();
  let lastHostReadyAtMs: number | null = null;
  function listReadyHosts(): readonly NanoHostLiveReadiness[] {
    const ready =
      hosts.listReadyTargets?.() ??
      [hosts.readCurrentReadiness()].filter((live): live is NanoHostLiveReadiness => live !== null);
    if (ready.length > 0) lastHostReadyAtMs = performance.now();
    return ready;
  }

  function readHostReadinessFor(targetId?: string): NanoHostLiveReadiness | null {
    if (targetId === undefined) return listReadyHosts()[0] ?? null;
    const live = hosts.readCurrentReadiness(targetId);
    if (live?.targetId !== targetId) return null;
    lastHostReadyAtMs = performance.now();
    return live;
  }

  const hasAnyReadyHost = () => listReadyHosts().length > 0;
  const readTargetPressure = (targetId: string): readonly PlacementPressureToken[] =>
    hosts.objectExchange.readTargetPressureTokens?.(targetId) ?? [];
  const isTargetSyncReady = (targetId: string): boolean =>
    hosts.objectExchange.isTargetSessionSyncReady?.(targetId) ?? true;

  const queue: QueuedWorkerJob[] = [];
  /** Round-robin ring of Workspaces with queued Turns; FIFO is preserved within each Workspace. */
  const workspaceRing: string[] = [];
  /** Live wait reason while a Turn is actively waiting before placement; never persisted. */
  const startWaits = new Map<string, TurnStartWait>();
  /** When this Turn first started waiting before placement; fixed across reason changes. */
  const waitStartedAt = new Map<string, string>();
  /** Turn to Workspace, in admission order until reservation, join or end, including yielded Turns. */
  const preparingBeforePlacementTurns = new Map<string, string>();

  // A preference may change. Only a storage pin proves that an older Turn cannot use a place.
  const pinnedTargetByTurnId = new Map<string, string>();

  function firstForNewSandbox(turnId: string, sparePlace = false, targetId?: string): boolean {
    const workspaceId = preparingBeforePlacementTurns.get(turnId);
    for (const [waitingId, workspace] of preparingBeforePlacementTurns) {
      if (workspace !== workspaceId) continue;
      if (waitingId === turnId) return true;
      const pin = pinnedTargetByTurnId.get(waitingId);
      if (pin && targetId && pin !== targetId) continue;
      if (storageReleaseTurnIds.has(waitingId)) continue;
      if (sparePlace && yieldedPreparations.get(waitingId) === 'image') continue;
      return false;
    }
    return false;
  }

  function leavePlacementQueue(turnId: string): void {
    pinnedTargetByTurnId.delete(turnId);
    if (!preparingBeforePlacementTurns.delete(turnId)) return;
    wakeCapacityWatchers();
  }

  function noteStartWait(turnId: string, reason: StartWaitReason): void {
    let since = waitStartedAt.get(turnId);
    if (!since) {
      since = new Date().toISOString();
      waitStartedAt.set(turnId, since);
    }
    startWaits.set(turnId, { reason, since });
  }

  function clearActiveWaitReason(turnId: string, reason?: StartWaitReason): void {
    if (!reason || startWaits.get(turnId)?.reason === reason) {
      startWaits.delete(turnId);
    }
  }

  function clearStartWait(turnId: string): void {
    startWaits.delete(turnId);
    waitStartedAt.delete(turnId);
  }

  // A later Turn checks setup again when it reaches the front. Placement always reads fresh setup.
  const offlineSetup = new WeakMap<QueuedWorkerJob, 'head' | 'behind'>();
  function needsOfflineCheck(job: QueuedWorkerJob): boolean {
    const checked = offlineSetup.get(job);
    return !checked || (job === queue[0] && checked !== 'head');
  }

  function queueWaitReason(job: QueuedWorkerJob): StartWaitReason | null {
    if (isAgentWorkPaused()) return 'agent_work_paused';
    if (!observeHostReadiness()) return needsOfflineCheck(job) ? null : 'no_host_connected';
    return pumpBlockedByCapacity || readyForV1Waiters.size > 0 ? 'host_places_in_use' : null;
  }

  function readStartWait(turnId: string): TurnStartWait | null {
    const active = startWaits.get(turnId);
    if (active) {
      if (active.reason === 'earlier_worker_ending') return active;
      if (isAgentWorkPaused()) return { reason: 'agent_work_paused', since: active.since };
      if (
        active.reason === 'no_host_connected' &&
        !readHostReadinessFor(preparingTargetByTurnId.get(turnId))
      )
        return active;
      if (!hasAnyReadyHost()) return { reason: 'no_host_connected', since: active.since };
      return active.reason === 'host_places_in_use' ? active : null;
    }
    const queued = queue.find((item) => item.turn.turnId === turnId);
    if (!queued) return null;
    const reason = queueWaitReason(queued);
    return reason ? { reason, since: queued.queuedAt } : null;
  }

  function enqueueJob(job: WorkerJob, initialQueuedAt?: string): void {
    const existing = waitStartedAt.get(job.turn.turnId);
    const parsedInitial =
      initialQueuedAt && Number.isFinite(Date.parse(initialQueuedAt))
        ? new Date(Date.parse(initialQueuedAt)).toISOString()
        : null;
    const queuedAt = existing ?? parsedInitial ?? new Date().toISOString();
    waitStartedAt.set(job.turn.turnId, queuedAt);
    preparingBeforePlacementTurns.set(job.turn.turnId, job.turn.workspaceId);
    const queueWait = startTurnQueueWaitTelemetry({
      turnId: job.turn.turnId,
      threadId: job.turn.threadId,
      workspaceId: job.turn.workspaceId,
    });
    const queued = {
      ...job,
      queuedAt,
      queueWait,
      watch: watchTurnEvents(dataRoot, job.turn.turnId),
      ended: false,
    };
    queue.push(queued);
    if (!workspaceRing.includes(job.turn.workspaceId)) {
      workspaceRing.push(job.turn.workspaceId);
    }
    void watchQueuedTurn(queued);
  }

  function endQueueWatch(job: QueuedWorkerJob): void {
    job.watch?.end();
    job.watch = null;
  }

  function takeQueuedJob(index: number): QueuedWorkerJob {
    const job = queue.splice(index, 1)[0]!;
    endQueueWatch(job);
    return job;
  }

  // History can end a Turn while the pump waits for a Host. Only the stored end
  // lets this job give up its claim. A late read cannot stop a later queue entry.
  async function checkQueuedEnd(job: QueuedWorkerJob): Promise<void> {
    const { turn } = job;
    const history = workspaceHistory(dataRoot, turn.workspaceId, CORE_CALLER);
    const current = await getTurnMetadata({ ...history, signal: shutdown }, turn.turnId);
    if (shutdown.aborted || job.ended || !job.watch) return;
    if (current.threadId !== turn.threadId || !isTurnTerminalStatus(current.status)) return;
    job.ended = true;
    await holdThread(turn, stopTurn(turn, job));
  }

  async function watchQueuedTurn(job: QueuedWorkerJob): Promise<void> {
    while (!shutdown.aborted && !job.ended && job.watch) {
      try {
        await untilStored(
          async () => {
            if (job.watch) await checkQueuedEnd(job);
          },
          (error) => refusalOf(error) !== null,
          { signal: shutdown }
        );
      } catch (error) {
        if (!shutdown.aborted && job.watch)
          logRedactedErrorCause('worker_queue_read_failed', error, { turnId: job.turn.turnId });
      }
      if (job.ended) return;
      await job.watch?.added();
    }
  }
  function rebuildWorkspaceRing(): void {
    workspaceRing.length = 0;
    for (const item of queue) {
      if (!workspaceRing.includes(item.turn.workspaceId)) {
        workspaceRing.push(item.turn.workspaceId);
      }
    }
  }
  function isJobSharingCandidate(job: Pick<QueuedWorkerJob, 'start' | 'storedTurn'>): boolean {
    return (
      job.storedTurn.triggerActor.kind !== 'automation' &&
      job.start.storageChoice?.kind !== 'fresh' &&
      !(
        job.start.storageChoice?.kind === 'selected' &&
        job.start.storageChoice.purpose === 'independent-review'
      )
    );
  }

  function pickNextQueuedJob(
    canStartJob: (job: QueuedWorkerJob, isHeadOfWorkspace: boolean) => boolean
  ): QueuedWorkerJob | null {
    for (let i = 0; i < workspaceRing.length; ) {
      const ws = workspaceRing[i]!;
      const headIndex = queue.findIndex((item) => item.turn.workspaceId === ws);
      if (headIndex < 0) {
        workspaceRing.splice(i, 1);
        continue;
      }
      let pickedIndex = canStartJob(queue[headIndex]!, true) ? headIndex : -1;
      if (pickedIndex < 0) {
        for (let idx = headIndex + 1; idx < queue.length; idx += 1) {
          const candidate = queue[idx]!;
          if (candidate.turn.workspaceId === ws && canStartJob(candidate, false)) {
            pickedIndex = idx;
            break;
          }
        }
      }
      if (pickedIndex < 0) {
        i += 1;
        continue;
      }
      const picked = takeQueuedJob(pickedIndex);
      workspaceRing.splice(i, 1);
      if (queue.some((item) => item.turn.workspaceId === ws)) {
        workspaceRing.push(ws);
      }
      return picked;
    }
    return null;
  }
  /** Preparing Turns keep their Workspace order while a slow step yields capacity. */
  const preparingTurnIds = new Set<string>();
  /** Target currently chosen for each preparing Turn, used for per-target load balancing. */
  const preparingTargetByTurnId = new Map<string, string>();
  const yieldedPreparations = new Map<string, 'ordinary' | 'image'>();
  /** Wall-clock ms when the pump last started preparing a Turn from `queue`. */
  let lastPrepLaunchedAt = 0;
  /**
   * Preparing Turns whose preparation is complete and that are waiting for Host capacity right at V1,
   * in oldest-ready-first order; each entry's callback wakes that Turn's V1 wait immediately.
   */
  const readyForV1Waiters = new Map<string, () => void>();
  /** Waiters subscribed to desired-object commits, Sandbox releases, and readiness changes. */
  const capacityWaiters = new Set<() => void>();
  /** True when `runPump` found waiting work blocked on Host slots or desired-object headroom. */
  let pumpBlockedByCapacity = false;
  /**
   * Turns of running jobs that a Sandbox took in and then refused, so it can still hold them. Only these
   * ask the NanoHost store before a close: without that store, every other attempt must still close.
   */
  const refusedJoinerTurnIds = new Set<string>();
  /** Turns currently waiting inside `storageRelease` for an earlier Turn's storage. */
  const storageReleaseTurnIds = new Set<string>();
  /** How many Turns wait until the one before them in their Thread gave everything back. */
  let turnsBeforeClaim = 0;
  /** All jobs launched by runPump so shutdown awaits them cleanly. */
  const placingJobs = new Set<Promise<void>>();
  /** Admitted counted/mutating context work that shutdown awaits within the existing stop budget. */
  const admittedContextWork = new Set<Promise<void>>();
  function trackAdmittedContextWork(work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      () => undefined
    );
    const tracked = settled.finally(() => {
      admittedContextWork.delete(tracked);
    });
    admittedContextWork.add(tracked);
  }
  /** Serializes ONLY the fast Host-slot check + SQLite Sandbox reservation commit in Step 5b. */
  let sandboxReserveLock: Promise<void> = Promise.resolve();
  async function withSandboxReserveLock<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    const previous = sandboxReserveLock;
    let release!: () => void;
    sandboxReserveLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    // An expired waiter may leave immediately, but its successor must still wait for
    // the prior publisher. Never race cancellation against an already posted write.
    try {
      await waitForRead(previous, signal);
    } catch (error) {
      void previous.then(release);
      throw error;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }
  /** How many Turns are just being stored by somebody else, who gives them to this runner afterwards. */
  let turnsBeingAdmitted = 0;
  // Yielding frees a pump slot, not a place in the server's waiting limit.
  const waitingTurns = () =>
    preparingBeforePlacementTurns.size + turnsBeforeClaim + turnsBeingAdmitted;
  const canWait = () => waitingTurns() < WAITING_TURN_LIMIT;
  /** Shared-Sandbox launches stopped because live sharing parity broke for their Sandbox. */
  const sharedSandboxParityEnds = new Map<string, CredentialEnd>();
  /** In-process registry of open Sandboxes owned by this Core process, keyed by sandboxRuntimeId. */
  const liveSandboxes = new Map<string, LiveSharedSandbox>();
  const liveSandboxByBindingRef = new Map<string, LiveSharedSandbox>();
  /** Per-Sandbox timers enforcing automatic recycle at Draining cutoff (`A-SBX-37`). */
  const drainCutoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearDrainCutoffTimer(sandboxRuntimeId: string): void {
    const existing = drainCutoffTimers.get(sandboxRuntimeId);
    if (existing !== undefined) {
      cancelMonotonicTimer(existing);
      drainCutoffTimers.delete(sandboxRuntimeId);
    }
  }
  function scheduleDrainCutoff(sandboxRuntimeId: string, drainCutoffAt: string | null): void {
    if (shutdown.aborted) return;
    clearDrainCutoffTimer(sandboxRuntimeId);
    const parsedMs = drainCutoffAt ? Date.parse(drainCutoffAt) : Number.NaN;
    const waitMs = Number.isFinite(parsedMs) ? Math.max(0, parsedMs - Date.now()) : 0;
    const fire = () => {
      drainCutoffTimers.delete(sandboxRuntimeId);
      if (shutdown.aborted) return;
      const live = liveSandboxes.get(sandboxRuntimeId);
      if (live) {
        live.draining = true;
        live.ready = false;
        for (const tid of live.activeTurnIds) {
          const run = activeRuns.get(tid);
          if (run && run.instructions !== 'closed') {
            run.interruptedByStop = true;
            run.armInterruptDeadline?.();
            interruptRun(run);
          }
        }
      }
      void triggerReconcileUnreleasedSandboxes();
    };
    const timer = scheduleMonotonicTimer(fire, waitMs);
    drainCutoffTimers.set(sandboxRuntimeId, timer);
  }
  function removeLiveSandbox(sandboxRuntimeId: string): void {
    clearDrainCutoffTimer(sandboxRuntimeId);
    const live = liveSandboxes.get(sandboxRuntimeId);
    if (!live) return;
    live.pendingDrain = null;
    live.ready = false;
    live.becameReady.resolve();
    liveSandboxes.delete(sandboxRuntimeId);
    liveSandboxByBindingRef.delete(live.sandboxBindingRef);
    wakeCapacityWatchers();
  }
  /** Launches that must end because a file replacement outcome was unknown. */
  const fileReplacementUnknownEnds = new Set<string>();
  /** Known open durable stop-wish launches grouped by store key ('server' | 'workspace:<id>'). */
  const storedStopWishLaunchesByStore = new Map<string, Set<string>>();
  /** Launches with an open durable `vault_use_records.stop_requested_at` wish (single source of truth). */
  const storedStopWishLaunches = new Set<string>();
  /** Launches whose stop request could not be stored yet, kept live until persisted or proved stopped. */
  const unstoredStopWishLaunches = new Set<string>();
  /** Failed stop-wish mark writes retried by the existing watcher once storage recovers. */
  const pendingStopWishMarks = new Map<
    string,
    PendingStopWishMark & { readonly launchIds: Set<string> }
  >();
  /** Store keys whose last open-wish read failed ('server' | 'workspaces' | 'workspace:<id>'). */
  const unreadStopWishStores = new Set<string>();
  /** Keep every observed place until the last withdrawal waiting on this launch has answered. */
  const activeStopWaits = new Map<
    string,
    { waiters: number; places: Map<string, WorkerHolderEndProofQuery> }
  >();
  /** Active runs whose interrupt failed while the Host was offline and must be re-sent on reconnect. */
  const needsInterruptRetry = new Set<string>();
  let stopWishSyncTail: Promise<void> = Promise.resolve();
  let stopWishWatcher: Promise<void> | null = null;
  let stopWishRetryPending = false;
  let stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
  let stopWishWake: (() => void) | null = null;
  const hasPendingStopWishes = () =>
    storedStopWishLaunches.size > 0 ||
    unstoredStopWishLaunches.size > 0 ||
    pendingStopWishMarks.size > 0 ||
    stopWishRetryPending ||
    unreadStopWishStores.size > 0;
  function pendingStopWishMarkKey(mark: PendingStopWishMark): string {
    if (mark.ownerScope === 'workspace') {
      return `workspace:${mark.workspaceId ?? ''}:${mark.referenceId}`;
    }
    if (mark.ownerScope === 'user') {
      return `user:${mark.userId ?? ''}:${mark.referenceId}`;
    }
    return `all-workspaces:${mark.referenceId}`;
  }
  function registerPendingStopWishMarks(
    launchIds: readonly string[],
    marks: readonly PendingStopWishMark[]
  ): void {
    if (marks.length === 0) return;
    for (const launchId of launchIds) unstoredStopWishLaunches.add(launchId);
    for (const mark of marks) {
      const key = pendingStopWishMarkKey(mark);
      const existing = pendingStopWishMarks.get(key);
      if (existing) {
        for (const launchId of launchIds) existing.launchIds.add(launchId);
      } else {
        pendingStopWishMarks.set(key, { ...mark, launchIds: new Set(launchIds) });
      }
    }
  }
  async function flushPendingStopWishMarks(
    openSandboxes: readonly OpenExecutionSandboxSummary[]
  ): Promise<{
    readonly flushedAny: boolean;
    readonly flushedByStore: ReadonlyMap<string, ReadonlySet<string>>;
  }> {
    const openSandboxLaunches = new Set(openSandboxes.flatMap(launchesOf));
    for (const launchId of [...unstoredStopWishLaunches]) {
      if (!openSandboxLaunches.has(launchId)) unstoredStopWishLaunches.delete(launchId);
    }
    const flushedByStore = new Map<string, Set<string>>();
    if (pendingStopWishMarks.size === 0) return { flushedAny: false, flushedByStore };
    let flushedAny = false;
    const openWorkspaceIds = new Set<string>();
    for (const sandbox of openSandboxes) {
      if (sandbox.workspaceId) openWorkspaceIds.add(sandbox.workspaceId);
      for (const member of sandbox.members) openWorkspaceIds.add(member.workspaceId);
    }
    const noteFlushed = (storeKey: string, launchIds: ReadonlySet<string>) => {
      let set = flushedByStore.get(storeKey);
      if (!set) {
        set = new Set<string>();
        flushedByStore.set(storeKey, set);
      }
      for (const launchId of launchIds) set.add(launchId);
    };
    for (const [key, mark] of [...pendingStopWishMarks]) {
      const scopeStillOpen =
        mark.ownerScope === 'workspace'
          ? Boolean(mark.workspaceId && openWorkspaceIds.has(mark.workspaceId))
          : openSandboxes.length > 0;
      if (!scopeStillOpen) {
        for (const launchId of mark.launchIds) unstoredStopWishLaunches.delete(launchId);
        pendingStopWishMarks.delete(key);
        loggedProblems.delete(`stop_wish_backfill:${key}`);
        continue;
      }
      const payload = {
        referenceId: mark.referenceId,
        requestedAt: mark.requestedAt,
        ...(mark.openLaunchIds !== undefined ? { openLaunchIds: mark.openLaunchIds } : {}),
        ...(mark.markUsedAtOrAfter !== undefined
          ? { markUsedAtOrAfter: mark.markUsedAtOrAfter }
          : {}),
      };
      if (mark.ownerScope === 'user' && mark.userId) {
        try {
          await markReferenceStopRequestedOffMain(
            dataRoot,
            { ownerScope: 'user', userId: mark.userId },
            payload
          );
          pendingStopWishMarks.delete(key);
          noteFlushed(`user:${mark.userId}`, mark.launchIds);
          loggedProblems.delete(`stop_wish_backfill:${key}`);
          flushedAny = true;
        } catch (error) {
          logProblemOnce('worker.stop_wish_backfill_failed', `stop_wish_backfill:${key}`, error, {
            referenceId: mark.referenceId,
            userId: mark.userId,
          });
        }
      } else if (mark.ownerScope === 'workspace' && mark.workspaceId) {
        try {
          await markReferenceStopRequestedOffMain(
            dataRoot,
            { ownerScope: 'workspace', workspaceId: mark.workspaceId },
            payload
          );
          pendingStopWishMarks.delete(key);
          noteFlushed(`workspace:${mark.workspaceId}`, mark.launchIds);
          loggedProblems.delete(`stop_wish_backfill:${key}`);
          flushedAny = true;
        } catch (error) {
          logProblemOnce('worker.stop_wish_backfill_failed', `stop_wish_backfill:${key}`, error, {
            referenceId: mark.referenceId,
            workspaceId: mark.workspaceId,
          });
        }
      } else {
        try {
          const homes = await listVaultHomesOffMain(dataRoot);
          const failedWorkspaces: string[] = [];
          for (const { workspaceId } of homes.workspaces) {
            if (!openWorkspaceIds.has(workspaceId)) continue;
            try {
              await markReferenceStopRequestedOffMain(
                dataRoot,
                { ownerScope: 'workspace', workspaceId },
                payload
              );
            } catch (error) {
              failedWorkspaces.push(workspaceId);
              logProblemOnce(
                'worker.stop_wish_backfill_failed',
                `stop_wish_backfill:workspace:${workspaceId}:${mark.referenceId}`,
                error,
                { referenceId: mark.referenceId, workspaceId }
              );
            }
          }
          pendingStopWishMarks.delete(key);
          loggedProblems.delete(`stop_wish_backfill:${key}`);
          if (failedWorkspaces.length === 0) {
            noteFlushed('workspaces', mark.launchIds);
            flushedAny = true;
          } else {
            for (const workspaceId of failedWorkspaces) {
              const wsKey = `workspace:${workspaceId}:${mark.referenceId}`;
              if (!pendingStopWishMarks.has(wsKey)) {
                pendingStopWishMarks.set(wsKey, {
                  ...mark,
                  ownerScope: 'workspace',
                  workspaceId,
                  launchIds: new Set(mark.launchIds),
                });
              }
            }
          }
        } catch (error) {
          logProblemOnce('worker.stop_wish_backfill_failed', `stop_wish_backfill:${key}`, error, {
            referenceId: mark.referenceId,
          });
        }
      }
    }
    return { flushedAny, flushedByStore };
  }
  function wakeStopWishWatcher(resetBackoff = true): void {
    if (resetBackoff) stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
    const wake = stopWishWake;
    stopWishWake = null;
    wake?.();
  }
  function credentialEndOf(launchId: string): CredentialEnd | undefined {
    const sharedEnd = sharedSandboxParityEnds.get(launchId);
    if (sharedEnd) return sharedEnd;
    if (fileReplacementUnknownEnds.has(launchId)) return CREDENTIAL_UNKNOWN;
    if (
      storedStopWishLaunches.has(launchId) ||
      unstoredStopWishLaunches.has(launchId) ||
      activeStopWaits.has(launchId)
    )
      return CREDENTIAL_WITHDRAWN;
    return undefined;
  }
  function driveOpenStopLaunches(openLaunches: ReadonlySet<string>): void {
    const anyReady = hasAnyReadyHost();
    for (const [turnId, { launchId, placement }] of sandboxOfJob) {
      if (!openLaunches.has(launchId)) continue;
      const run = activeRuns.get(turnId);
      if (!run?.turnStartSubmitted) placement.abort();
      if (!run) continue;
      const runHostGone = !anyReady || readHostReadinessFor(run.holderPlace.hostId) === null;
      if (run.instructions !== 'closed') {
        if (runHostGone && run.isStarted) needsInterruptRetry.add(launchId);
        interruptRun(run);
      } else if (!runHostGone && needsInterruptRetry.has(launchId) && run.isStarted) {
        needsInterruptRetry.delete(launchId);
        run.interrupt = null;
        interruptRun(run);
      }
    }
  }
  async function waitForNextStopWishPass(): Promise<void> {
    if (shutdown.aborted) return;
    const wakeController = new AbortController();
    const onShutdown = () => wakeController.abort();
    shutdown.addEventListener('abort', onShutdown, { once: true });
    let woken = false;
    stopWishWake = () => {
      woken = true;
      wakeController.abort();
    };
    try {
      const hostGone = !hasAnyReadyHost();
      const needsLocalRetry =
        stopWishRetryPending || unreadStopWishStores.size > 0 || pendingStopWishMarks.size > 0;
      if (hostGone && !needsLocalRetry) {
        await hosts.objectExchange.waitForSessionReady(wakeController.signal).catch(() => {});
        stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
        return;
      }
      if (activeStopWaits.size > 0) {
        stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
        await delay(WITHDRAWAL_POLL_MS, wakeController.signal).catch(() => {});
        return;
      }
      const pauseMs = stopWishBackoffMs;
      if (hostGone) {
        const reason = await Promise.race([
          delay(pauseMs, wakeController.signal)
            .then(() => 'timer' as const)
            .catch(() => 'woken' as const),
          hosts.objectExchange
            .waitForSessionReady(wakeController.signal)
            .then(() => 'host-ready' as const)
            .catch(() => 'woken' as const),
        ]);
        wakeController.abort();
        if (reason === 'host-ready' || woken) {
          stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
        } else {
          stopWishBackoffMs = Math.min(pauseMs * 2, WITHDRAWAL_BACKOFF_MAX_MS);
        }
        return;
      }
      await delay(pauseMs, wakeController.signal).catch(() => {});
      if (woken) {
        stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
      } else {
        stopWishBackoffMs = Math.min(pauseMs * 2, WITHDRAWAL_BACKOFF_MAX_MS);
      }
    } finally {
      stopWishWake = null;
      shutdown.removeEventListener('abort', onShutdown);
    }
  }
  function ensureStopWishHostWatcher(): void {
    if (stopWishWatcher || shutdown.aborted || !hasPendingStopWishes()) return;
    stopWishWatcher = (async () => {
      try {
        while (!shutdown.aborted && hasPendingStopWishes()) {
          await waitForNextStopWishPass();
          if (shutdown.aborted) return;
          try {
            await syncStoredStopWishes(shutdown);
            loggedProblems.delete('stop_wish_sync');
          } catch (error) {
            stopWishRetryPending = true;
            logProblemOnce('worker.stop_wish_sync_failed', 'stop_wish_sync', error, {});
          }
          if (storedStopWishLaunches.size > 0 || unstoredStopWishLaunches.size > 0)
            void triggerReconcileUnreleasedSandboxes();
        }
      } catch (error) {
        logProblemOnce('worker.stop_wish_watcher_failed', 'stop_wish_watcher', error, {});
      } finally {
        stopWishWatcher = null;
        if (!shutdown.aborted && hasPendingStopWishes()) ensureStopWishHostWatcher();
      }
    })();
  }
  function syncStoredStopWishes(signal: AbortSignal): Promise<void> {
    const step = async () => {
      if (signal.aborted) return;
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, signal);
      const { flushedAny, flushedByStore } = await flushPendingStopWishMarks(openSandboxes);
      const { uses, unread } = await listOpenStopRequestedUsesOffMain(dataRoot, true);
      rememberStopPlaces(uses);
      const unreadKeys = new Set<string>();
      for (const entry of unread) {
        unreadKeys.add(entry.storeKey);
        logProblemOnce(
          'worker.stop_wish_read_failed',
          `stop_wish_read:${entry.storeKey}`,
          entry.error,
          { storeKey: entry.storeKey }
        );
      }
      let recoveredUnreadStore = false;
      for (const previousKey of unreadStopWishStores) {
        if (!unreadKeys.has(previousKey)) {
          loggedProblems.delete(`stop_wish_read:${previousKey}`);
          recoveredUnreadStore = true;
        }
      }
      const openSandboxLaunches = new Set(openSandboxes.flatMap(launchesOf));
      const settlementCandidates = uses.filter(
        (use) =>
          use.launchId !== null &&
          !openSandboxLaunches.has(use.launchId) &&
          !activeStopWaits.has(use.launchId)
      );
      let proofReadFailed = false;
      const provedEnds: ReadonlyMap<string, ProvedWorkerHolderEnd> =
        settlementCandidates.length > 0
          ? await readWorkerHolderEndProofsOffMain(
              dataRoot,
              settlementCandidates.map(holderEndProofQueryForUse),
              signal
            ).catch((error) => {
              proofReadFailed = true;
              logProblemOnce(
                'worker.stop_wish_proof_read_failed',
                'stop_wish_proof_read',
                error,
                {}
              );
              return new Map<string, ProvedWorkerHolderEnd>();
            })
          : new Map();
      const settled = await settleProvedStopWishesOffMain(dataRoot, {
        openUses: uses,
        openSandboxLaunches,
        activeStopWaits: new Set(activeStopWaits.keys()),
        provedEnds,
        pendingReferences: new Set(
          [...pendingStopWishMarks.values()].map((mark) => mark.referenceId)
        ),
        logProblem: (key, event, error, facts) => logProblemOnce(event, key, error, facts),
        clearProblem: (key) => loggedProblems.delete(key),
      });
      const settledLaunchSet = new Set(settled.settledLaunchIds);
      stopWishRetryPending = proofReadFailed || settled.retryPendingLaunchIds.length > 0;
      const freshByStore = new Map<string, Set<string>>();
      for (const use of uses) {
        if (!use.stopRequestedAt || !use.launchId || settledLaunchSet.has(use.launchId)) continue;
        const key =
          use.ownerScope === 'workspace' && use.workspaceId
            ? `workspace:${use.workspaceId}`
            : use.ownerScope === 'user' && use.userId
              ? `user:${use.userId}`
              : 'server';
        let set = freshByStore.get(key);
        if (!set) {
          set = new Set<string>();
          freshByStore.set(key, set);
        }
        set.add(use.launchId);
      }
      const workspacesListingFailed = unreadKeys.has('workspaces');
      for (const existingKey of [...storedStopWishLaunchesByStore.keys()]) {
        const isUnread =
          unreadKeys.has(existingKey) ||
          (workspacesListingFailed && existingKey.startsWith('workspace:'));
        if (isUnread) continue;
        const fresh = freshByStore.get(existingKey);
        if (fresh && fresh.size > 0) storedStopWishLaunchesByStore.set(existingKey, fresh);
        else storedStopWishLaunchesByStore.delete(existingKey);
      }
      for (const [storeKey, fresh] of freshByStore) {
        if (fresh.size > 0) storedStopWishLaunchesByStore.set(storeKey, fresh);
      }
      storedStopWishLaunches.clear();
      for (const launches of storedStopWishLaunchesByStore.values()) {
        for (const launchId of launches) storedStopWishLaunches.add(launchId);
      }
      for (const [storeKey, flushedLaunches] of flushedByStore) {
        const storeWasUnread =
          unreadKeys.has(storeKey) ||
          (workspacesListingFailed &&
            (storeKey === 'workspaces' || storeKey.startsWith('workspace:')));
        if (storeWasUnread) continue;
        for (const launchId of flushedLaunches) {
          const stillPendingInOtherMark = [...pendingStopWishMarks.values()].some((mark) =>
            mark.launchIds.has(launchId)
          );
          if (!stillPendingInOtherMark) unstoredStopWishLaunches.delete(launchId);
        }
      }
      unreadStopWishStores.clear();
      for (const key of unreadKeys) unreadStopWishStores.add(key);
      if (settled.settledLaunchIds.length > 0 || recoveredUnreadStore || flushedAny) {
        stopWishBackoffMs = WITHDRAWAL_BACKOFF_INITIAL_MS;
      }
      const activeStopLaunches = new Set<string>([
        ...storedStopWishLaunches,
        ...unstoredStopWishLaunches,
      ]);
      if (activeStopLaunches.size > 0) {
        driveOpenStopLaunches(activeStopLaunches);
        const hasUnownedWish = openSandboxes.some(
          (sandbox) =>
            !isSandboxOwnedByActiveRun(sandbox.sandboxRuntimeId) &&
            launchesOf(sandbox).some((id) => activeStopLaunches.has(id))
        );
        if (hasUnownedWish) void triggerReconcileUnreleasedSandboxes();
      }
      if (hasPendingStopWishes()) ensureStopWishHostWatcher();
    };
    const next = stopWishSyncTail.then(step, step);
    stopWishSyncTail = next.catch(() => {});
    return next;
  }
  /** Whether a Sandbox has to end without more attempts to collect the files of its Worker. */
  const mustEndNow = (isCredentialEnded: boolean) =>
    pumpBlockedByCapacity ||
    readyForV1Waiters.size > 0 ||
    queue.length > 0 ||
    storageReleaseTurnIds.size > 0 ||
    turnsBeforeClaim > 0 ||
    isCredentialEnded;
  const activeRuns = new Map<string, ActiveWorkerRun>();
  const interruptRequested = new Set<string>();
  /** The Turns that are over while the storage does not take their ending: since when, and the attempts. */
  const waitingEndings = new Map<string, WaitingEnding>();
  /** Ends the attempts when a stop of Core cannot wait longer for the storage. */
  const endingsOver = new AbortController();
  /** Ends the collection of what the last Workers left, when a stop of Core cannot wait longer for it. */
  const resultsOver = new AbortController();
  let reconcileAllInFlight: Promise<void> | null = null;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let reconcileRetryDelayMs = RECONCILE_RETRY_MS;
  /** Whether the Turns that waited before a restart are in the queue again. Before that nobody gets a place. */
  let isRecovered = false;
  let pumping = false;
  let pumpDirty = false;
  let pumpPromise: Promise<void> | null = null;
  let wakeWaiter: (() => void) | null = null;
  let unsubscribeDesiredCommits: (() => void) | null = null;

  /** The work that still holds a Thread: the job of a Turn, or the stop of one. */
  const threadHolds = new Set<AdmittedTurn & { readonly end: Promise<unknown> }>();
  function holdThread<T>(turn: AdmittedTurn, work: Promise<T>): Promise<T> {
    const hold = { ...turn, end: Promise.allSettled([work]) };
    threadHolds.add(hold);
    void hold.end.then(() => threadHolds.delete(hold));
    return work;
  }

  /** Whether this Core already does the work of a Turn, or has it in the queue. */
  const isInWork = (turnId: string) =>
    reportedTurns.has(turnId) ||
    [...threadHolds, ...queue.map(({ turn }) => turn)].some((turn) => turn.turnId === turnId);

  const unconfirmedStopSandboxes = new Set<string>();
  if (hasAnyReadyHost()) {
    lastHostReadyAtMs = performance.now();
  }
  function observeHostReadiness(targetId?: string) {
    return readHostReadinessFor(targetId);
  }
  function sandboxHoldsThread(sandbox: OpenExecutionSandboxSummary, threadId: string): boolean {
    return (
      sandbox.threadId === threadId ||
      sandbox.participants.some((p) => p.threadId === threadId) ||
      sandbox.members.some((m) => m.threadId === threadId)
    );
  }
  function isSandboxUnconfirmedOnReadiness(
    sandbox: OpenExecutionSandboxSummary,
    readiness: NonNullable<ReturnType<typeof hosts.readCurrentReadiness>>
  ): boolean {
    if (sandbox.recoveryRequired || unconfirmedStopSandboxes.has(sandbox.sandboxRuntimeId)) {
      return true;
    }
    return (
      sandbox.lifecycleState === 'lost' && sandbox.originPhysicalEpoch === readiness.physicalEpoch
    );
  }

  /**
   * Claims a Turn when the one before it in its Thread gave everything back. A Turn ends for its reader
   * before that, and what is left then ends without a person: the job is still at it, or the next look at
   * the unreleased Sandboxes. Right after a Core restart or fresh disconnect, wait briefly for the Host to
   * reconnect so recovery can release the Thread automatically; when the Host stayed away longer, refuse at once.
   */
  async function claimFreeThread(
    { threadId, turnId }: AdmittedTurn,
    claim: (othersWaiting: number) => Promise<WorkerTurnClaimResult>
  ): Promise<WorkerTurnClaimResult> {
    const deadline = deadlineFromTimeoutMs(THREAD_RELEASE_MS);
    const othersWaiting = waitingTurns();
    turnsBeforeClaim += 1;
    let reconnectDeadline: ReturnType<typeof deadlineFromTimeoutMs> | null = null;
    let reconciledOnlineOnce = false;
    try {
      for (;;) {
        const before = [...threadHolds]
          .filter((hold) => hold.threadId === threadId && hold.turnId !== turnId)
          .map(({ end }) => end);
        if (before.length > 0) {
          noteStartWait(turnId, 'earlier_worker_ending');
          await Promise.race([Promise.all(before), delay(remainingTimeMs(deadline), shutdown)]);
        }
        const claimed = await claim(othersWaiting);
        if (claimed.status !== 'thread-held') return claimed;
        if (remainingTimeMs(deadline) <= 0) return claimed;

        const readiness = observeHostReadiness();
        if (!readiness) {
          const nowMs = performance.now();
          const disconnectedAtMs = hosts.readLastDisconnectedAtMs
            ? hosts.readLastDisconnectedAtMs()
            : lastHostReadyAtMs;
          const withinReconnectGrace =
            nowMs - runnerStartedAtMs < POST_BOOT_HOST_GRACE_MS ||
            (disconnectedAtMs !== null &&
              nowMs - disconnectedAtMs < FRESH_DISCONNECT_HOST_GRACE_MS);
          if (!withinReconnectGrace) return claimed;
          reconnectDeadline ??= deadlineFromTimeoutMs(
            Math.min(THREAD_RELEASE_HOST_RECONNECT_WAIT_MS, remainingTimeMs(deadline))
          );
          while (!observeHostReadiness()) {
            const waitMs = Math.min(
              SLOT_POLL_INTERVAL_MS,
              remainingTimeMs(reconnectDeadline),
              remainingTimeMs(deadline)
            );
            if (waitMs <= 0) return claimed;
            noteStartWait(turnId, 'no_host_connected');
            await delay(waitMs, shutdown);
          }
          clearActiveWaitReason(turnId, 'no_host_connected');
          noteStartWait(turnId, 'earlier_worker_ending');
          void triggerReconcileUnreleasedSandboxes();
          continue;
        }

        const hasInProcessHold = [...threadHolds].some(
          (hold) => hold.threadId === threadId && hold.turnId !== turnId
        );
        if (!hasInProcessHold && reconciledOnlineOnce) {
          const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(
            () => null
          );
          if (
            openSandboxes?.some((sandbox) => {
              if (
                !sandboxHoldsThread(sandbox, threadId) ||
                isSandboxOwnedByActiveRun(sandbox.sandboxRuntimeId)
              ) {
                return false;
              }
              const targetReadiness = readHostReadinessFor(sandbox.runtimeTargetId);
              return !targetReadiness || isSandboxUnconfirmedOnReadiness(sandbox, targetReadiness);
            })
          ) {
            return claimed;
          }
        }
        noteStartWait(turnId, 'earlier_worker_ending');
        void triggerReconcileUnreleasedSandboxes();
        reconciledOnlineOnce = true;
        await delay(Math.min(SLOT_POLL_INTERVAL_MS, remainingTimeMs(deadline)), shutdown);
      }
    } catch (error) {
      clearStartWait(turnId);
      throw error;
    } finally {
      clearActiveWaitReason(turnId, 'no_host_connected');
      clearActiveWaitReason(turnId, 'earlier_worker_ending');
      turnsBeforeClaim -= 1;
    }
  }

  /**
   * Ends a Turn that found its Thread held, and gives the refusal. Nobody comes back to such a Turn, and
   * a Turn that stays open would hold the Thread for everybody.
   */
  async function endHeldTurn(turn: AdmittedTurn, requestId: string): Promise<OperationError> {
    const code = THREAD_HELD_CODE;
    let message: string;
    const readiness = observeHostReadiness();
    if (!readiness) {
      message = THREAD_HELD_HOST_DISCONNECTED_MESSAGE;
    } else {
      const hasInProcessHold = [...threadHolds].some(
        (hold) => hold.threadId === turn.threadId && hold.turnId !== turn.turnId
      );
      const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(
        () => null
      );
      const matching = openSandboxes?.filter((sandbox) =>
        sandboxHoldsThread(sandbox, turn.threadId)
      );
      const stopUnconfirmed = Boolean(
        matching?.some((sandbox) => {
          const targetReadiness = readHostReadinessFor(sandbox.runtimeTargetId);
          return (
            (targetReadiness !== null &&
              isSandboxUnconfirmedOnReadiness(sandbox, targetReadiness)) ||
            (sandbox.lifecycleState === 'closing' &&
              !hasInProcessHold &&
              !isSandboxOwnedByActiveRun(sandbox.sandboxRuntimeId) &&
              !isHeldForItsFiles(sandbox))
          );
        })
      );
      const holdingHostOffline = Boolean(
        matching?.length &&
          matching.every((sandbox) => readHostReadinessFor(sandbox.runtimeTargetId) === null)
      );
      message = holdingHostOffline
        ? THREAD_HELD_HOST_DISCONNECTED_MESSAGE
        : stopUnconfirmed
          ? THREAD_HELD_STOP_UNCONFIRMED_MESSAGE
          : THREAD_HELD_CLEANUP_IN_PROGRESS_MESSAGE;
    }
    await updateWorkerAttemptOffMain(
      dataRoot,
      { kind: 'close-cancelled-queued', ...turn, terminalCause: code },
      shutdown
    );
    await safeEndTurn(turn.workspaceId, turn.turnId, {
      outcome: 'failed',
      completedAt: new Date().toISOString(),
      error: { code, message },
      requestId,
    });
    return new OperationError(code, message, 409);
  }

  /** The Sandbox of each job, from before it exists; recovery must not stop one that is still starting. */
  const sandboxOfJob = new Map<
    string,
    {
      readonly sandboxRuntimeId: string;
      readonly launchId: string;
      readonly selection: { workspaceId: string; generation: number | undefined };
      /** Ends everything that the job does before it sends the start of the Turn. */
      readonly placement: AbortController;
      readonly progress: { readonly attemptId: string; readonly deadlineAt: number | null };
    }
  >();
  function isSandboxOwnedByActiveRun(sandboxRuntimeId: string): boolean {
    const live = liveSandboxes.get(sandboxRuntimeId);
    if (
      live &&
      (live.activeTurnIds.size > 0 ||
        live.closingPromises.size > 0 ||
        live.joiningPromises.size > 0 ||
        live.wholeStopping)
    )
      return true;
    return [...sandboxOfJob.values()].some((job) => job.sandboxRuntimeId === sandboxRuntimeId);
  }

  function interruptJob(turnId: string): void {
    const run = activeRuns.get(turnId);
    if (run?.hasReported() || run?.credentialsClosed) return;
    interruptRequested.add(turnId);
    if (!run?.turnStartSubmitted) sandboxOfJob.get(turnId)?.placement.abort();
    if (run) interruptRun(run);
  }

  function interruptLiveSandboxActiveTurns(live: LiveSharedSandbox): void {
    for (const turnId of live.activeTurnIds) interruptJob(turnId);
  }

  // The publisher serializes decisions. A missing answer can outlast the storage freeze.
  const pendingArchives = new Map<
    string,
    {
      generation: number;
      registryRevision: number;
      decision: ReturnType<typeof createDeferred<void>>;
    }
  >();

  const workspaceArchive: WorkerTurnRunner['workspaceArchive'] = (
    workspaceId,
    generation,
    state,
    registryRevision
  ) => {
    const pending = pendingArchives.get(workspaceId);
    if (state === 'pending') {
      if (pending?.generation === generation && pending.registryRevision === registryRevision)
        return;
      pendingArchives.set(workspaceId, {
        generation,
        registryRevision,
        decision: createDeferred<void>(),
      });
      pending?.decision.resolve();
      return;
    }
    if (
      pending &&
      pending.generation === generation &&
      registryRevision >= pending.registryRevision
    ) {
      pendingArchives.delete(workspaceId);
      pending.decision.resolve();
    }
    if (state === 'active') {
      void syncStoredStopWishes(shutdown).catch((error) => {
        stopWishRetryPending = true;
        ensureStopWishHostWatcher();
        logRedactedErrorCause('worker.vault_reopen_failed', error);
      });
      return;
    }
    // A previous drain may have committed without returning the stream notification.
    for (const job of queue) {
      if (job.turn.workspaceId === workspaceId && !job.ended)
        void checkQueuedEnd(job).catch((error) =>
          logRedactedErrorCause('worker_queue_read_failed', error, { turnId: job.turn.turnId })
        );
    }
    for (const live of liveSandboxes.values()) {
      if (live.workspaceId !== workspaceId || live.staticManifest.dbGeneration !== generation)
        continue;
      live.draining = true;
      live.ready = false;
    }
    // A reservation can still be on its way. Its job owns cleanup even after a late answer.
    for (const [turnId, job] of sandboxOfJob) {
      if (
        job.selection.workspaceId === workspaceId &&
        (job.selection.generation === undefined || job.selection.generation === generation)
      )
        interruptJob(turnId);
    }
    scheduleReconcileRetry();
  };

  /**
   * Enforces the bounded drain-commit retry budget across live Sandboxes that still hold an
   * unresolved Draining decision and reports whether any pending drain still requires retry.
   */
  function enforceExpiredPendingDrainBudgets(nowMs: number = Date.now()): boolean {
    let anyPending = false;
    for (const live of liveSandboxes.values()) {
      const pending = live.pendingDrain;
      if (!pending || live.wholeStopping) continue;
      anyPending = true;
      if (nowMs - pending.firstRequestedAtMs >= DRAIN_COMMIT_RETRY_BUDGET_MS) {
        interruptLiveSandboxActiveTurns(live);
      }
    }
    return anyPending;
  }

  function flushPendingSandboxDrain(
    live: LiveSharedSandbox,
    preloadedSandbox?: OpenExecutionSandboxSummary
  ): Promise<string | null> {
    if (live.drainFlushInFlight) return live.drainFlushInFlight;
    const run = (async (): Promise<string | null> => {
      const pending = live.pendingDrain;
      if (!pending || live.wholeStopping || shutdown.aborted) return null;
      const result = await flushPendingSandboxDrainAttempt({
        sandboxRuntimeId: live.sandboxRuntimeId,
        workspaceId: live.workspaceId,
        pending,
        preloadedSandbox,
        isWholeStopping: () => live.wholeStopping || shutdown.aborted,
        readDeadlineForParticipant: (_participantId, turnId) =>
          activeRuns.get(turnId)?.executionDeadlineIso ?? null,
        listOpenSandboxes: () => listOpenExecutionSandboxesOffMain(dataRoot, shutdown),
        commitBeginDrain: (drainInput) =>
          mutateExecutionSandboxLifecycleOffMain(dataRoot, drainInput, shutdown),
        scheduleCutoff: (sandboxRuntimeId, cutoffIso) =>
          scheduleDrainCutoff(sandboxRuntimeId, cutoffIso),
        scheduleRetry: () => scheduleReconcileRetry(),
        onBudgetExhausted: () => interruptLiveSandboxActiveTurns(live),
        onProblem: (error) => {
          if (!shutdown.aborted) {
            logProblemOnce('sandbox_begin_drain_failed', `drain:${live.sandboxRuntimeId}`, error, {
              sandboxRuntimeId: live.sandboxRuntimeId,
              workspaceId: live.workspaceId,
              reason: pending.reason,
            });
          }
        },
      });
      if (result.settled && live.pendingDrain === pending) {
        live.pendingDrain = null;
      }
      return result.cutoffIso;
    })().finally(() => {
      if (live.drainFlushInFlight === run) {
        live.drainFlushInFlight = null;
      }
    });
    live.drainFlushInFlight = run;
    return run;
  }

  async function commitSandboxDrain(input: {
    readonly sandboxRuntimeId: string;
    readonly workspaceId: string;
    readonly reason: 'member-stop-unproved' | 'sharing-parity-broken' | 'credential-withdrawn';
    readonly triggerParticipantId?: string | null | undefined;
    readonly storedSandbox?: OpenExecutionSandboxSummary | undefined;
  }): Promise<string | null> {
    const live = liveSandboxes.get(input.sandboxRuntimeId);
    if (!live || live.wholeStopping || shutdown.aborted) return null;
    live.draining = true;
    live.ready = false;
    if (input.reason === 'sharing-parity-broken' || input.reason === 'credential-withdrawn') {
      live.fenced = true;
    }
    if (!live.pendingDrain) {
      live.pendingDrain = {
        reason: input.reason,
        triggerParticipantId: input.triggerParticipantId,
        firstRequestedAtMs: Date.now(),
        capturedDeadlines: {},
      };
    } else if (
      (input.reason === 'sharing-parity-broken' || input.reason === 'credential-withdrawn') &&
      live.pendingDrain.reason === 'member-stop-unproved'
    ) {
      live.pendingDrain.reason = input.reason;
    }
    // Capture original deadlines for all known participants before any await so retries never extend them.
    for (const [pid, ctx] of live.knownParticipants) {
      if (!(pid in live.pendingDrain.capturedDeadlines)) {
        live.pendingDrain.capturedDeadlines[pid] =
          activeRuns.get(ctx.turnId)?.executionDeadlineIso ?? null;
      }
    }
    if (live.drainFlushInFlight) {
      await live.drainFlushInFlight;
      if (!live.pendingDrain) return null;
    }
    return flushPendingSandboxDrain(live, input.storedSandbox);
  }

  /**
   * Drives whole-Sandbox stop (`begin-stop -> sandbox.delete -> releaseSandbox`) when a refused
   * joiner discovers it is the last active member in an open shared Sandbox. Caller MUST set
   * `target.wholeStopping = true; target.ready = false;` synchronously before calling.
   */
  async function stopWholeLiveSandbox(
    target: LiveSharedSandbox,
    options?: { readonly excludeAttemptId?: string | undefined }
  ): Promise<boolean> {
    target.pendingDrain = null;
    clearDrainCutoffTimer(target.sandboxRuntimeId);
    await Promise.allSettled([...target.closingPromises, ...target.joiningPromises]);
    const stopRequestId = deriveNanoHostSandboxDeleteRequestId(
      target.creatorIdentity,
      target.creatorAttemptId,
      target.sandboxRuntimeId
    );
    let needsReconcile = false;
    try {
      await mutateExecutionSandboxLifecycleOffMain(
        dataRoot,
        {
          kind: 'begin-stop',
          sandboxRuntimeId: target.sandboxRuntimeId,
          stopRequestId,
          stopDeadlineAt: new Date(Date.now() + STOP_DEADLINE_MS).toISOString(),
        },
        shutdown
      );
      await withdrawClosedSandboxDesiredObjectsOffMain(dataRoot, target.runtimeTargetId, {
        signal: shutdown,
      }).catch(() => {});
      const proofOf = (stopped: Readonly<Record<string, unknown>>) =>
        stopProofOf(stopped, target.originPhysicalEpoch, target.sandboxRuntimeId, stopRequestId);
      const stopSignal = AbortSignal.any([shutdown, AbortSignal.timeout(STOP_DEADLINE_MS)]);
      const deleteResult = await executeTurnSandboxObject(
        hosts.objectExchange,
        NANOHOST_SANDBOX_DELETE_OPERATION,
        {
          identity: target.creatorIdentity,
          attemptId: target.creatorAttemptId,
          originPhysicalEpoch: target.originPhysicalEpoch,
          targetId: target.runtimeTargetId,
          requestId: stopRequestId,
          signal: stopSignal,
        }
      );
      const stopProof = proofOf(deleteResult);
      if (!stopProof) {
        throw new OperationError(
          'recovery_required',
          'Host did not return exact same-Epoch stop proof for Sandbox deletion.',
          409
        );
      }
      const postReadiness = readHostReadinessFor(target.runtimeTargetId);
      const stopEpoch = postReadiness?.physicalEpoch ?? target.originPhysicalEpoch;
      const stopStoreId = postReadiness?.receiptStoreId ?? target.receiptStoreId;
      const releaseLaunches = new Set<string>(target.allLaunchIds);
      const releaseWorkers: WorkerWithFiles[] = [];
      const unsettledMembers: OpenExecutionSandboxMember[] = [];
      const currentSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(
        () => [] as readonly OpenExecutionSandboxSummary[]
      );
      const stored = currentSandboxes.find((s) => s.sandboxRuntimeId === target.sandboxRuntimeId);
      if (stored) {
        for (const l of launchesOf(stored)) releaseLaunches.add(l);
        for (const member of stored.members) {
          if (
            member.participantState === 'disposed' ||
            member.attemptId === options?.excludeAttemptId
          ) {
            continue;
          }
          unsettledMembers.push(member);
          if (member.requiresCollection) {
            const w = collectedWorkerOf(stored, member);
            if (w) releaseWorkers.push({ worker: w, expectedDbGeneration: member.dbGeneration });
          }
        }
      }
      await releaseSandbox(
        [...releaseLaunches],
        releaseWorkers,
        target.originPhysicalEpoch,
        {
          sandboxRuntimeId: target.sandboxRuntimeId,
          physicalEpoch: stopEpoch,
          receiptStoreId: stopStoreId,
          stopProof,
        },
        shutdown
      );
      const settledAttempts = new Set<string>(
        options?.excludeAttemptId ? [options.excludeAttemptId] : []
      );
      for (const member of unsettledMembers) {
        if (settledAttempts.has(member.attemptId)) continue;
        settledAttempts.add(member.attemptId);
        if (member.backendState !== null && member.backendState !== 'cleaned') {
          await advanceBackendSessionToCleaned(member.attemptId, member.backendState).catch(
            () => {}
          );
        }
        if (member.attemptPhase !== null && member.attemptPhase !== 'closed') {
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'close',
              attemptId: member.attemptId,
              terminalCause: 'sandbox_release_recovered',
            },
            shutdown
          ).catch(() => {});
        }
      }
    } catch (error) {
      needsReconcile = true;
      if (!shutdown.aborted) {
        logRedactedErrorCause('worker_shared_sandbox_stop_failed', error, {
          sandboxRuntimeId: target.sandboxRuntimeId,
        });
      }
    } finally {
      removeLiveSandbox(target.sandboxRuntimeId);
      broker.unregisterHarness(target.sandboxBindingRef);
      if (needsReconcile && !shutdown.aborted) {
        scheduleReconcileRetry();
      }
    }
    return !needsReconcile;
  }

  /**
   * Projects the stored non-disposed participants onto live Worker contexts so stored rows—not an
   * under-populated in-memory map—always decide who is compared at call time or pre-T1.
   */
  function workersForStoredOpenParticipants(
    live: LiveSharedSandbox,
    storedOpenParticipants: readonly { readonly participantId: string }[]
  ): OpenSharingWorkerContext[] {
    const matched: OpenSharingWorkerContext[] = [];
    for (const row of storedOpenParticipants) {
      const ctx = live.knownParticipants.get(row.participantId);
      if (ctx) matched.push(ctx);
    }
    return matched;
  }

  async function checkSharedSandboxParity(input: {
    readonly lineage: WorkerLineage;
    readonly sandboxBindingRef: string;
    readonly route: string;
  }): Promise<
    | { readonly allowed: true }
    | {
        readonly allowed: false;
        readonly status: 403 | 503;
        readonly code: string;
        readonly message: string;
      }
  > {
    const live = liveSandboxByBindingRef.get(input.sandboxBindingRef);
    if (!live) {
      return {
        allowed: false,
        status: 503,
        code: 'shared_sandbox_parity_unavailable',
        message: SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
      };
    }
    // Once fenced in this process, never allow another Worker-token call even if the durable write failed.
    if (live.fenced) {
      return {
        allowed: false,
        status: 403,
        code: 'shared_sandbox_access_changed',
        message: SHARED_SANDBOX_ACCESS_CHANGED_MESSAGE,
      };
    }
    // Zero-cost fast path ONLY for an unfenced, non-draining Sandbox with at most one non-disposed
    // participant, zero disposed participants, and no join currently in flight. An unproved/closing
    // neighbour remains in `storedOpenParticipants`, and any disposed participant keeps
    // `disposedParticipantCount > 0`, so a lone surviving Worker never bypasses comparison.
    if (
      !live.draining &&
      live.storedOpenParticipants.size <= 1 &&
      live.disposedParticipantCount === 0 &&
      live.joiningParticipantIds.size === 0
    ) {
      return { allowed: true };
    }
    let stored: Awaited<ReturnType<typeof readSandboxTokenFenceOffMain>>;
    try {
      stored = await readSandboxTokenFenceOffMain(dataRoot, live.sandboxRuntimeId);
    } catch {
      return {
        allowed: false,
        status: 503,
        code: 'shared_sandbox_parity_unavailable',
        message: SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
      };
    }
    const openWorkers = workersForStoredOpenParticipants(live, stored.openParticipants);
    const decision = await evaluateSharedSandboxCallParity({
      owner: { dataRoot, runtimeConfig },
      sandboxRuntimeId: live.sandboxRuntimeId,
      initialExposure: live.initialExposure,
      storedState: stored,
      openWorkers,
    });
    if (decision.allowed) return { allowed: true };
    if (decision.action === 'refuse-call-only') {
      // Transient storage read failure, missing fact, or membership race refuses ONLY this call
      // without fencing or stopping healthy siblings.
      return {
        allowed: false,
        status: 503,
        code: 'shared_sandbox_parity_unavailable',
        message: SHARED_SANDBOX_PARITY_UNAVAILABLE_MESSAGE,
      };
    }
    // Proven rights loss, authority loss, durable fence, or recoveryRequired: fence durably & stop whole Sandbox.
    live.draining = true;
    live.fenced = true;
    live.ready = false;
    await commitSandboxDrain({
      sandboxRuntimeId: live.sandboxRuntimeId,
      workspaceId: live.workspaceId,
      reason: 'sharing-parity-broken',
    });
    for (const worker of live.knownParticipants.values()) {
      sharedSandboxParityEnds.set(worker.launchId, SHARED_SANDBOX_ACCESS_CHANGED_END);
    }
    for (const turnId of live.activeTurnIds) {
      const run = activeRuns.get(turnId);
      if (run && run.instructions !== 'closed') {
        sharedSandboxParityEnds.set(run.launchId, SHARED_SANDBOX_ACCESS_CHANGED_END);
        run.interruptedByStop = true;
        run.armInterruptDeadline?.();
        interruptRun(run);
      }
    }
    return {
      allowed: false,
      status: 403,
      code: 'shared_sandbox_access_changed',
      message: decision.neighbourMessage,
    };
  }
  function endRun(turnId: string): void {
    activeRuns.delete(turnId);
    sandboxOfJob.delete(turnId);
  }

  function scheduleReconcileRetry(delayMs?: number): void {
    if (shutdown.aborted || reconcileTimer !== undefined) return;
    const waitMs = delayMs ?? reconcileRetryDelayMs;
    reconcileRetryDelayMs = Math.min(500, Math.round(waitMs * 2));
    reconcileTimer = scheduleMonotonicTimer(() => {
      reconcileTimer = undefined;
      if (shutdown.aborted) return;
      void triggerReconcileUnreleasedSandboxes();
    }, waitMs);
  }

  function clearReconcileRetry(): void {
    cancelMonotonicTimer(reconcileTimer);
    reconcileTimer = undefined;
    reconcileRetryDelayMs = RECONCILE_RETRY_MS;
  }

  async function advanceBackendSessionToCleaned(
    attemptId: string,
    initialState: string | null
  ): Promise<void> {
    let state = initialState;
    if (state === 'materializing' || state === 'materialized' || state === 'launching') {
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'transition',
        attemptId,
        fromState: state,
        toState: 'cleanup-pending',
      });
      state = 'cleanup-pending';
    } else if (state === 'cleanup-failed') {
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'transition',
        attemptId,
        fromState: 'cleanup-failed',
        toState: 'cleanup-pending',
      });
      state = 'cleanup-pending';
    }
    if (state === 'cleanup-pending') {
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'transition',
        attemptId,
        fromState: 'cleanup-pending',
        toState: 'physical-cleaned',
      });
      state = 'physical-cleaned';
    }
    if (state === 'physical-cleaned') {
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'transition',
        attemptId,
        fromState: 'physical-cleaned',
        toState: 'cleaned',
      });
    }
  }

  async function settlePostStoppedTailItems(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    let items: Awaited<ReturnType<typeof listUnsettledStoppedSandboxesOffMain>>;
    try {
      items = await listUnsettledStoppedSandboxesOffMain(dataRoot, signal);
    } catch (error) {
      if (!signal.aborted) {
        logRedactedErrorCause('worker_stopped_tail_scan_failed', error);
      }
      return true;
    }
    let hasPending = false;
    let settledAny = false;
    for (const item of items) {
      if (signal.aborted) return hasPending;
      if (isSandboxOwnedByActiveRun(item.sandboxRuntimeId)) {
        hasPending = true;
        continue;
      }
      // The job of a refused joiner still needs this attempt, to replace it.
      if (item.backendState === null && sandboxOfJob.has(item.turnId)) {
        hasPending = true;
        continue;
      }
      try {
        if (item.backendState !== null && item.backendState !== 'cleaned') {
          await advanceBackendSessionToCleaned(item.attemptId, item.backendState);
        }
        if (item.attemptPhase !== null && item.attemptPhase !== 'closed') {
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'close',
              attemptId: item.attemptId,
              terminalCause: 'sandbox_release_settled',
            },
            signal
          );
        }
        settledAny = true;
      } catch (error) {
        hasPending = true;
        if (!signal.aborted) {
          logRedactedErrorCause('worker_stopped_tail_settle_failed', error, {
            sandboxRuntimeId: item.sandboxRuntimeId,
            attemptId: item.attemptId,
          });
        }
      }
    }
    if (settledAny) wakeCapacityWatchers();
    return hasPending;
  }

  function notifyPump(): void {
    pumpDirty = true;
    wakeWaiter?.();
    wakeWaiter = null;
    if (isRecovered && !pumping && !shutdown.aborted) {
      pumping = true;
      pumpPromise = runPump().finally(() => {
        pumping = false;
      });
    }
  }

  function wakeCapacityWatchers(): void {
    for (const wake of [...capacityWaiters]) {
      capacityWaiters.delete(wake);
      wake();
    }
    notifyPump();
  }

  function waitForCapacitySignal(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        capacityWaiters.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      capacityWaiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  function waitForV1Capacity(turnId: string, signal: AbortSignal): Promise<void> {
    noteStartWait(turnId, 'host_places_in_use');
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (readyForV1Waiters.get(turnId) === done) {
          readyForV1Waiters.delete(turnId);
        }
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 1_000);
      readyForV1Waiters.set(turnId, done);
      signal.addEventListener('abort', done, { once: true });
      notifyPump();
    });
  }

  function waitForPumpWake(ms?: number): Promise<void> {
    if (shutdown.aborted) return Promise.resolve();
    if (pumpDirty) {
      pumpDirty = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (wakeWaiter === done) wakeWaiter = null;
        shutdown.removeEventListener('abort', done);
        resolve();
      };
      wakeWaiter = done;
      if (ms !== undefined) timer = setTimeout(done, ms);
      shutdown.addEventListener('abort', done, { once: true });
    });
  }

  /** From now on the Worker gets no instruction, also not one that still waits to be sent. */
  function closeInstructions(run: ActiveWorkerRun): void {
    run.instructions = 'closed';
    run.steer?.takeBack.abort();
  }

  /** Asks a run to end. It ends when its Worker confirms that, or when the time for that is over. */
  function interruptRun(run: ActiveWorkerRun): void {
    run.interruptedByStop = true;
    closeInstructions(run);
    // Only arm the interrupt grace clock and send turn.interrupt once turn.start has crossed
    // the Harness boundary; an earlier stop is honored cleanly right before submission without
    // sending an illegal pre-start interrupt or racing a pre-launch grace timer (B1).
    if (!run.turnStartSubmitted) return;
    run.armInterruptDeadline?.();
    run.withdrawStart.abort();
    // The Harness works on one command at a time. The run itself interrupts a start that the
    // Harness already got, as soon as it is confirmed.
    if (run.isStarted) void sendInterrupt(run, shutdown);
  }

  /** Teardown uses the answer of the interrupt already sent for this run. */
  function sendInterrupt(
    run: ActiveWorkerRun,
    signal: AbortSignal
  ): Promise<BrokerHarnessResult | null> {
    run.interrupt ??= broker
      .sendHarnessCommand(
        run.sandboxBindingRef,
        'turn.interrupt',
        {
          launchId: run.launchId,
          harnessHandleId: run.harnessHandleId,
          leaseId: run.attemptId,
          purpose: 'interrupt',
          turnId: run.turn.turnId,
        },
        signal,
        { harnessInstanceId: run.harnessInstanceId }
      )
      .catch(() => null);
    return run.interrupt;
  }

  function holderEndProofQueryForUse(
    use: Parameters<typeof settleProvedStopWishesOffMain>[1]['openUses'][number]
  ): WorkerHolderEndProofQuery {
    return workerEndQuery(use);
  }

  function rememberStopPlaces(
    uses: Parameters<typeof settleProvedStopWishesOffMain>[1]['openUses']
  ) {
    for (const use of uses) {
      if (!use.launchId || use.holderPlace?.kind !== 'worker') continue;
      activeStopWaits.get(use.launchId)?.places.set(use.useId, holderEndProofQueryForUse(use));
    }
  }

  async function settleProvedStopLaunches(
    proved: ReadonlySet<string>,
    stillOpen: ReadonlySet<string>,
    observationComplete: boolean,
    openSandboxesReadable: boolean
  ): Promise<ReadonlyMap<string, ProvedWorkerHolderEnd>> {
    if (proved.size === 0) return new Map();
    const { uses, unread } = await listOpenStopRequestedUsesOffMain(dataRoot).catch((error) => ({
      uses: [] as const,
      unread: [{ storeKey: 'workspaces', workspaceId: null, error }] as const,
    }));
    for (const entry of unread) unreadStopWishStores.add(entry.storeKey);
    rememberStopPlaces(uses);
    if (unread.length > 0) stopWishRetryPending = true;
    const relevantUses = uses.filter((use) => use.launchId !== null && proved.has(use.launchId));
    // Another withdrawal or the watcher may have learned a place during the read.
    const queries = new Map<string, WorkerHolderEndProofQuery>();
    for (const use of relevantUses) queries.set(use.useId, holderEndProofQueryForUse(use));
    for (const id of proved) {
      for (const [key, place] of activeStopWaits.get(id)!.places) queries.set(key, place);
    }
    if (queries.size === 0) return new Map();
    const placeProvedEnds = await readWorkerHolderEndProofsOffMain(
      dataRoot,
      [...queries.values()],
      shutdown
    ).catch(() => new Map<string, ProvedWorkerHolderEnd>());
    // An unread store can hide other holders. Keep their stop requests pending even
    // when Execution has proved the end of every place known to this withdrawal.
    const releasable = relevantUses.filter(
      (use) =>
        use.launchId !== null &&
        canReleaseCredentialHolder(
          observationComplete && unread.length === 0,
          openSandboxesReadable,
          stillOpen,
          use.launchId
        )
    );
    if (releasable.length === 0) return placeProvedEnds;
    const settled = await settleProvedStopWishesOffMain(dataRoot, {
      openUses: releasable,
      openSandboxLaunches: stillOpen,
      activeStopWaits: new Set(),
      provedEnds: placeProvedEnds,
      logProblem: (key, event, error, facts) => logProblemOnce(event, key, error, facts),
      clearProblem: (key) => loggedProblems.delete(key),
    });
    if (settled.retryPendingLaunchIds.length > 0) stopWishRetryPending = true;
    return placeProvedEnds;
  }

  async function stopWorkersOf(
    launchIds: readonly string[],
    options?: StopWorkersOfOptions
  ): Promise<ReadonlyMap<string, StopWorkerOutcome>> {
    registerPendingStopWishMarks(launchIds, options?.pendingMarks ?? []);
    const affected = new Set(launchIds);
    const outcomes = new Map<string, StopWorkerOutcome>();
    if (affected.size === 0) {
      if (hasPendingStopWishes()) {
        wakeStopWishWatcher(true);
        ensureStopWishHostWatcher();
      }
      return outcomes;
    }
    for (const launchId of affected) {
      const wait = activeStopWaits.get(launchId);
      if (wait) wait.waiters++;
      else activeStopWaits.set(launchId, { waiters: 1, places: new Map() });
    }
    for (const place of options?.knownPlaces ?? []) {
      if (place.launchId) activeStopWaits.get(place.launchId)?.places.set(place.key, place);
    }
    wakeStopWishWatcher(true);
    const deadline = deadlineFromTimeoutMs(WITHDRAWAL_PROOF_MS);
    try {
      for (;;) {
        await syncStoredStopWishes(shutdown).catch((error) => {
          stopWishRetryPending = true;
          logRedactedErrorCause('worker.stop_wish_sync_failed', error);
        });
        let openSandboxesReadable = true;
        const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown).catch(
          (error) => {
            openSandboxesReadable = false;
            stopWishRetryPending = true;
            logRedactedErrorCause('worker.stop_wish_open_sandboxes_read_failed', error);
            return [] as readonly OpenExecutionSandboxSummary[];
          }
        );
        const open = new Set(
          openSandboxes.flatMap(launchesOf).filter((launchId) => affected.has(launchId))
        );
        const unopenAffected = openSandboxesReadable
          ? [...affected].filter((launchId) => !open.has(launchId))
          : [];
        const provedLaunches = new Set<string>();
        let stopWishObservationComplete = openSandboxesReadable;
        if (unopenAffected.length > 0) {
          const { uses, unread } = await listOpenStopRequestedUsesOffMain(dataRoot).catch(
            (error) => ({
              uses: [] as const,
              unread: [{ storeKey: 'workspaces', workspaceId: null, error }] as const,
            })
          );
          if (unread.length > 0) {
            stopWishObservationComplete = false;
          }
          for (const entry of unread) unreadStopWishStores.add(entry.storeKey);
          rememberStopPlaces(uses);
          // Execution can prove each known physical stop independently of the Vault census.
          const queries = unopenAffected.flatMap((launchId) => [
            { key: launchId, launchId },
            ...activeStopWaits.get(launchId)!.places.values(),
          ]);
          const provedEnds = await readWorkerHolderEndProofsOffMain(
            dataRoot,
            queries,
            shutdown
          ).catch(() => new Map<string, ProvedWorkerHolderEnd>());
          for (const launchId of unopenAffected) {
            const places = activeStopWaits.get(launchId)!.places;
            if (provedEnds.has(launchId) && [...places.keys()].every((id) => provedEnds.has(id))) {
              provedLaunches.add(launchId);
            }
          }
        }
        if (open.size > 0) driveOpenStopLaunches(open);
        if (
          provedLaunches.size === affected.size ||
          !hasAnyReadyHost() ||
          remainingTimeMs(deadline) <= 0 ||
          shutdown.aborted
        ) {
          const settledEnds = await settleProvedStopLaunches(
            provedLaunches,
            open,
            stopWishObservationComplete,
            openSandboxesReadable
          ).catch((error) => {
            stopWishRetryPending = true;
            logProblemOnce('worker.stop_wish_settle_failed', 'stop_wish_settle', error, {});
            return new Map<string, ProvedWorkerHolderEnd>();
          });
          // A concurrent withdrawal may have added another place during settlement.
          for (const launchId of affected) {
            const places = activeStopWaits.get(launchId)!.places;
            const proved =
              provedLaunches.has(launchId) && [...places.keys()].every((id) => settledEnds.has(id));
            outcomes.set(launchId, proved ? 'proved' : 'unproved');
          }
          return outcomes;
        }
        await delay(WITHDRAWAL_POLL_MS, shutdown);
      }
    } catch (error) {
      stopWishRetryPending = true;
      throw error;
    } finally {
      for (const launchId of affected) {
        const wait = activeStopWaits.get(launchId)!;
        if (--wait.waiters === 0) activeStopWaits.delete(launchId);
      }
      if (hasPendingStopWishes()) ensureStopWishHostWatcher();
    }
  }

  const isAtWork = (run: ActiveWorkerRun) => run.isStarted && run.instructions === 'open';

  const replaceSecretFile: ReplaceSecretFile = async (place, replacement, beforeSubmit) => {
    const run = [...activeRuns.values()].find(
      ({ turn, launchId }) =>
        turn.workspaceId === place.workspaceId &&
        turn.threadId === place.threadId &&
        launchId === place.launchId
    );
    if (!run) throw noSuchFile();
    if (!isAtWork(run))
      throw new OperationError(
        'credential_binding_not_live',
        'The Worker does not work with this file now: it did not start yet, or it is about to end. The next Worker gets the current version.',
        409
      );
    try {
      return await run.replaceSecretFile(replacement, beforeSubmit);
    } catch (error) {
      // A Worker that is done, or was asked to end, needs no other request.
      if (error instanceof VaultChangeUnknownError && isAtWork(run)) {
        fileReplacementUnknownEnds.add(run.launchId);
        interruptRun(run);
      }
      throw error;
    }
  };

  function steerability({ workspaceId, threadId, turnId }: AdmittedTurn): Steerability {
    const run = activeRuns.get(turnId);
    if (
      !run ||
      run.instructions === 'closed' ||
      run.turn.workspaceId !== workspaceId ||
      run.turn.threadId !== threadId
    )
      return 'unavailable';
    // What the Worker can do is known when it has started.
    if (run.instructions === 'starting') return 'busy';
    if (!broker.hasFeature(run.sandboxBindingRef, 'turn.steer', run.harnessInstanceId))
      return 'unsupported';
    // Core can have stopped waiting while the Harness still has the last one or its report.
    return run.steer ||
      broker.isWorkingOn(run.sandboxBindingRef, 'turn.steer', run.harnessInstanceId)
      ? 'busy'
      : 'available';
  }

  /**
   * Sends an instruction that is stored, and has what became of it stored. The report of the Harness is
   * stored whenever it comes, also after this has stopped waiting for it. The attempt holds the
   * instruction from before the contact until the Worker processed it, or until it is known that it
   * never had an effect.
   */
  async function deliverSteer(
    run: ActiveWorkerRun,
    { itemId, requestId, dispatch, settle }: Omit<SteerMessage, 'open'>,
    takeBack: AbortSignal
  ): Promise<void> {
    const operationId = randomBytes(32).toString('hex');
    const known = { operationId, executionId: run.attemptId };
    const unknown = { disposition: 'unknown', reason: 'steer_outcome_unknown', ...known } as const;
    const refusedAs = (refusal: NonNullable<SteerResult['refusal']>): SteerResult => ({
      disposition: 'refused',
      reason: refusal.code,
      refusal,
      ...known,
    });
    const refused = (why: keyof typeof STEER_REFUSALS): SteerResult =>
      refusedAs({ ...STEER_REFUSALS[why], status: 409 });
    const { turnId, threadId, workspaceId } = run.turn;
    let inputDigest: string | null = null;
    /** What a report means, or null when it says that the Worker took something else. */
    const resultOf = ({ disposition, body }: ArrivedHarnessResult): SteerResult | null => {
      if (disposition === 'unknown') return unknown;
      if (disposition === 'refused')
        return refusedAs({ ...steerRefusalOf(body.reasonCode), status: 409 });
      return body.turnId === turnId &&
        body.inputItemId === itemId &&
        body.inputDigest === inputDigest
        ? { disposition: 'accepted', reason: null, ...known }
        : null;
    };
    const releaseInstruction = async (
      { disposition, reason }: SteerResult,
      decidedBy: 'core' | 'worker'
    ): Promise<void> => {
      if (disposition === 'refused' && inputDigest !== null)
        await concludeInstruction(dataRoot, run.attemptId, {
          kind: 'not-delivered',
          itemId,
          decidedBy,
          reason: reason ?? 'refused',
        });
    };
    const recordReport = async (arrived: ArrivedHarnessResult): Promise<string | null> => {
      const result = resultOf(arrived);
      if (!result) return null;
      await releaseInstruction(result, 'worker');
      const { fingerprint, disposition, body, harnessInstanceId, sequence } = arrived;
      const { reasonCode, exhaustedBound } = body as Partial<Record<string, string>>;
      return settle(result, {
        fingerprint,
        disposition,
        ...(reasonCode ? { reasonCode } : {}),
        ...(exhaustedBound ? { exhaustedBound } : {}),
        command: { ...known, harnessInstanceId, sequence },
      });
    };
    const resultWithout = (error: unknown): SteerResult => {
      if (!(error instanceof HarnessCommandUnsentError)) return unknown;
      if (takeBack.aborted) return refused('unavailable');
      const { cause } = error;
      if (!(cause instanceof OperationError)) return refused('busy');
      const { code, message, status } = cause;
      return refusedAs({ code, message, status });
    };
    try {
      await broker.sendHarnessCommand(
        run.sandboxBindingRef,
        'turn.steer',
        async (place) => {
          const input = await dispatch({ operationId, executionId: run.attemptId, ...place });
          await holdInstruction(dataRoot, run.attemptId, {
            itemId,
            requestId,
            turnId,
            inputDigest: input.inputDigest,
            operationId,
            ...place,
          });
          inputDigest = input.inputDigest;
          return {
            launchId: run.launchId,
            harnessHandleId: run.harnessHandleId,
            workspaceId,
            threadId,
            turnId,
            leaseId: run.attemptId,
            packageSnapshotId: run.snapshotId,
            turnSequence: run.turnSequence,
            input: input.text,
            inputItemId: itemId,
            inputDigest,
          };
        },
        AbortSignal.any([shutdown, AbortSignal.timeout(STEER_ANSWER_MS)]),
        {
          harnessInstanceId: run.harnessInstanceId,
          operationId,
          mayDeliver: () => (run.instructions === 'open' ? run.mayDeliver() : 'stopped'),
          whileQueued: AbortSignal.any([takeBack, AbortSignal.timeout(STEER_SEND_MS)]),
          record: recordReport,
        }
      );
    } catch (error) {
      const result = resultWithout(error);
      // Nothing was sent. An obligation that stays open by a fault says less than that, never more.
      await releaseInstruction(result, 'core').catch((cause: unknown) =>
        logRedactedErrorCause('instruction_not_released', cause, { workspaceId, turnId })
      );
      await settle(result, null);
    }
  }

  async function steer(turn: AdmittedTurn, message: SteerMessage): Promise<void> {
    const state = steerability(turn);
    const run = activeRuns.get(turn.turnId);
    if (state !== 'available' || !run) {
      const { code, message: explanation } =
        STEER_REFUSALS[state === 'available' ? 'unavailable' : state];
      throw new OperationError(code, explanation, 409);
    }
    const takeBack = new AbortController();
    const deliver = async (): Promise<void> => {
      await message.open();
      await deliverSteer(run, message, takeBack.signal);
    };
    const delivery = deliver().finally(() => {
      run.steer = null;
    });
    run.steer = {
      takeBack,
      settled: delivery.catch(() => {}),
    };
    await delivery;
  }

  /**
   * Ends a Turn. An ending that the storage cannot take now is stored as soon as it can: only this
   * process has the answer of the Worker, and its Thread takes no other work before that. Nobody waits
   * for the later attempts, because other Turns do not need them.
   */
  async function safeEndTurn(
    workspaceId: string,
    turnId: string,
    ending: Parameters<typeof endTurn>[2]
  ): Promise<void> {
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const store = async (): Promise<void> => {
      await endTurn(history, turnId, ending);
      const { outcome, error } = ending;
      if (outcome !== 'completed')
        console.warn('worker_turn_ended', { workspaceId, turnId, outcome, code: error?.code });
    };
    const giveUp = async (error: unknown): Promise<void> => {
      try {
        const current = await getTurnMetadata(history, turnId);
        if (isTurnTerminalStatus(current.status)) return;
      } catch {
        // Ignore secondary read failure when logging the original error.
      }
      logRedactedErrorCause('worker_turn_end_failed', error, { workspaceId, turnId });
    };
    try {
      await store();
    } catch (error) {
      const refusal = refusalOf(error);
      if (!refusal) return giveUp(error);
      // This Core is about to end, and its storage with it.
      if (endingsOver.signal.aborted) return giveUp(error);
      logRedactedErrorCause('worker_turn_end_waits', error, { workspaceId, turnId, refusal });
      const since = ending.completedAt ?? new Date().toISOString();
      const waiting: WaitingEnding = { workspaceId, since, refusal, stored: Promise.resolve() };
      // Also an ending that needs a repair of the storage stays here, because nobody else has it.
      const mayRepeat = (failure: unknown): boolean => {
        const next = refusalOf(failure);
        if (next && next !== waiting.refusal)
          logRedactedErrorCause('worker_turn_end_waits', failure, {
            ...{ workspaceId, turnId, refusal: next },
          });
        waiting.refusal = next ?? waiting.refusal;
        return next !== null;
      };
      waiting.stored = untilStored(store, mayRepeat, { signal: endingsOver.signal })
        .catch(giveUp)
        .finally(() => waitingEndings.delete(turnId));
      waitingEndings.set(turnId, waiting);
    }
  }

  /** The Policy of a package that an earlier Core admitted, or null when the package cannot be read. */
  async function readAdmittedPolicyDigest(
    ...place: Parameters<typeof findAgentEnvironmentPackageSnapshotOffMain>
  ): Promise<string | null> {
    try {
      const stored = await findAgentEnvironmentPackageSnapshotOffMain(...place);
      return stored && admittedPolicyDigest(stored.retainedSnapshot);
    } catch (error) {
      logRedactedErrorCause('worker_package_unreadable', error, place[1]);
      return null;
    }
  }

  /**
   * Gives a Sandbox back that ended. Each Worker that may have changed files has its record first, also
   * when its files were not collected.
   */
  async function releaseSandbox(
    launchIds: readonly string[],
    workers: readonly WorkerWithFiles[],
    originPhysicalEpoch: string,
    stop: CompleteStop,
    signal: AbortSignal
  ): Promise<void> {
    const { stopProof } = stop;
    const successorPhysicalEpoch =
      stopProof.kind === 'epoch-replacement' ? stopProof.successorPhysicalEpoch : null;
    const sandboxEnd =
      stopProof.kind === 'host-fenced'
        ? { isHostFenced: true as const }
        : { originPhysicalEpoch, successorPhysicalEpoch };
    for (const { worker, expectedDbGeneration } of workers)
      await workerFiles.recordAtEnd(worker, { sandboxEnd, expectedDbGeneration, signal });
    await mutateExecutionSandboxLifecycleOffMain(
      dataRoot,
      { kind: 'complete-stop', ...stop },
      signal
    );
    for (const launchId of launchIds) {
      sharedSandboxParityEnds.delete(launchId);
      fileReplacementUnknownEnds.delete(launchId);
      needsInterruptRetry.delete(launchId);
      unstoredStopWishLaunches.delete(launchId);
    }
    wakeCapacityWatchers();
    wakeStopWishWatcher(true);
    await syncStoredStopWishes(shutdown).catch((error) => {
      stopWishRetryPending = true;
      ensureStopWishHostWatcher();
      logProblemOnce('worker.stop_wish_release_sync_failed', 'stop_wish_release_sync', error, {});
    });
  }

  /**
   * Brings one Sandbox without an active Turn closer to its release.
   *
   * @returns Whether the Sandbox is still claimed, so that a later pass has to go on.
   */
  async function reconcileOneSandbox(
    sandboxRuntimeId: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, signal);
    const sandbox = openSandboxes.find((row) => row.sandboxRuntimeId === sandboxRuntimeId);
    if (!sandbox) return false;
    const { hostFence, runtimeTargetId } = sandbox;
    // Core ended before it wrote the outcome, which is the proof for everything below.
    if (hostFence && !hostFence.isRecorded)
      await settleHostFencesOffMain(
        dataRoot,
        { hostId: runtimeTargetId, notDoneBecause: null },
        signal
      );

    const isHostReady = () => {
      const readiness = readHostReadinessFor(sandbox.runtimeTargetId);
      return (
        readiness?.targetId === sandbox.runtimeTargetId &&
        readiness.physicalEpoch === sandbox.originPhysicalEpoch
      );
    };
    const requiredMembers = sandbox.members.filter((m) => m.requiresCollection);
    const workerMayHaveRun = requiredMembers.length > 0;
    const isHeld = isHeldForItsFiles(sandbox);
    let problem: unknown = null;
    let waitsForFiles = false;
    const workers: WorkerWithFiles[] = [];
    const mustEnd = () =>
      mustEndNow(launchesOf(sandbox).some((launchId) => credentialEndOf(launchId) !== undefined));

    // 1. Collect the files of every Worker of this Sandbox, or decide that they are not collected.
    for (const member of requiredMembers) {
      try {
        const worker = collectedWorkerOf(sandbox, member);
        if (!worker)
          throw new OperationError(
            'recovery_required',
            'Held Sandbox is missing required collection lineage.',
            409
          );
        const { dbGeneration: expectedDbGeneration } = member;
        workers.push({ worker, expectedDbGeneration });
        // The Turn of a Worker that reported its end to an earlier Core still needs the answer.
        const isAnswerSettled = await reportedTurns.settleAnswer(
          member.turnId,
          { worker, isHeld, isHostReady, workerDoneAt: sandbox.workerDoneAt },
          { mustEndNow: mustEnd, signal }
        );
        const settled = await workerFiles.settle(worker, {
          askHost: isHeld
            ? {
                exchange: isHostReady() ? hosts.objectExchange : null,
                checkValues: (earlier) => readCheckValues(worker, earlier, signal),
              }
            : null,
          workerDoneAt: sandbox.workerDoneAt,
          mustEndNow: mustEnd,
          expectedDbGeneration,
          signal,
        });
        if (isAnswerSettled && !settled.canCollectLater) {
          const filesProblem = hostFence && settled.problem ? FILES_LOST : settled.problem;
          await reportedTurns.end(member.turnId, filesProblem, signal);
          continue;
        }
        waitsForFiles = true;
        if (settled.problem)
          problem ??= new OperationError(settled.problem.code, settled.problem.message, 409);
      } catch (error) {
        if (signal.aborted) throw error;
        waitsForFiles = true;
        problem ??= error;
      }
    }
    /** Ends this pass with the Sandbox still claimed. */
    const keepClaim = () => {
      if (problem) throw problem;
      return true;
    };

    // The mount stays while the Host can still give the files inside their bound.
    if (waitsForFiles && isHeld) {
      if (sandbox.drainState === 'draining' && sandbox.drainCutoffAt !== null) {
        scheduleDrainCutoff(sandbox.sandboxRuntimeId, sandbox.drainCutoffAt);
      }
      return keepClaim();
    }

    // 2. Drive the physical stop. The files of each Worker are settled or can only be recorded after it.
    const backendSessionId = sandbox.backendSessionId ?? sandbox.sandboxRuntimeId;
    const packageSnapshotId = sandbox.packageSnapshotId ?? sandbox.sandboxRuntimeId;
    const attemptId = sandbox.attemptId ?? sandbox.sandboxRuntimeId;
    const stopRequestId =
      sandbox.stopRequestId ??
      sandbox.desiredDeleteRequestId ??
      deriveNanoHostSandboxDeleteRequestId(
        { backendSessionId, packageSnapshotId },
        attemptId,
        sandbox.sandboxRuntimeId
      );
    const stopDeadlineAt =
      sandbox.stopDeadlineAt ?? new Date(Date.now() + STOP_DEADLINE_MS).toISOString();

    if (sandbox.lifecycleState === 'allocating' || sandbox.lifecycleState === 'open') {
      await mutateExecutionSandboxLifecycleOffMain(
        dataRoot,
        {
          kind: 'begin-stop',
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          stopRequestId,
          stopDeadlineAt,
        },
        signal
      );
    }
    if (
      sandbox.desiredWant === 'run' ||
      sandbox.lifecycleState === 'allocating' ||
      sandbox.lifecycleState === 'open'
    ) {
      // The next exchange with the Host withdraws it as well.
      await withdrawClosedSandboxDesiredObjectsOffMain(dataRoot, sandbox.runtimeTargetId, {
        signal,
      }).catch(() => {});
    }

    // Another process of the Host took the place of the one that ran this Sandbox, which ended with it.
    const readiness = readHostReadinessFor(sandbox.runtimeTargetId);
    const isReplaced =
      sandbox.lifecycleState === 'lost' &&
      readiness?.targetId === sandbox.runtimeTargetId &&
      readiness.physicalEpoch !== sandbox.originPhysicalEpoch;
    let stopProof: CompleteStop['stopProof'] | null = null;
    if (hostFence) {
      stopProof = { kind: 'host-fenced' };
    } else if (isReplaced) {
      stopProof = {
        kind: 'epoch-replacement',
        successorPhysicalEpoch: readiness.physicalEpoch,
        highestCarriedGeneration: readiness.connectionGeneration - 1,
      };
    } else if (!workerMayHaveRun && sandbox.desiredNeverStarted) {
      stopProof = { kind: 'never-admitted' };
    } else if (sandbox.desiredExactStopProved) {
      stopProof = { kind: 'exact-stop', stopRequestId };
    } else if (sandbox.lifecycleState !== 'lost') {
      // One deadline bounds the whole stop, across passes and restarts, whatever the Host answers.
      const deadlineMs = Date.parse(stopDeadlineAt);
      const waitMs = Math.min(STOP_DEADLINE_MS, deadlineMs - Date.now());
      if (isHostReady() && waitMs > 0) {
        try {
          const deleteResult = await executeTurnSandboxObject(
            hosts.objectExchange,
            NANOHOST_SANDBOX_DELETE_OPERATION,
            {
              identity: { backendSessionId, packageSnapshotId },
              attemptId,
              originPhysicalEpoch: sandbox.originPhysicalEpoch,
              targetId: sandbox.runtimeTargetId,
              requestId: stopRequestId,
              signal: AbortSignal.any([signal, AbortSignal.timeout(waitMs)]),
            }
          );
          stopProof = stopProofOf(
            deleteResult,
            sandbox.originPhysicalEpoch,
            sandbox.sandboxRuntimeId,
            stopRequestId
          );
          if (!stopProof && isHostReady()) {
            unconfirmedStopSandboxes.add(sandbox.sandboxRuntimeId);
          }
        } catch (error) {
          if (signal.aborted) throw error;
          if (isHostReady()) {
            unconfirmedStopSandboxes.add(sandbox.sandboxRuntimeId);
          }
          problem ??= error;
        }
      }
      if (!stopProof && Date.now() >= deadlineMs) {
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'mark-lost',
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            reason: 'stop-expired',
          },
          signal
        );
      }
    }

    // 3. Commit the final release (J2 + coverage + S12/S13 + V2/V3) only with the proof of the end.
    if (waitsForFiles || !stopProof) return keepClaim();
    // A Host that is fenced has nothing more to say. Any other one has to be here for the release.
    const observer = hostFence
      ? {
          targetId: runtimeTargetId,
          physicalEpoch: sandbox.originPhysicalEpoch,
          receiptStoreId: hostFence.receiptStoreId,
        }
      : readHostReadinessFor(runtimeTargetId);
    const observingEpoch =
      isReplaced && !hostFence ? readiness.physicalEpoch : sandbox.originPhysicalEpoch;
    if (
      observer?.targetId !== runtimeTargetId ||
      observer.physicalEpoch !== observingEpoch ||
      observer.receiptStoreId === null
    )
      return keepClaim();

    // First the record: after the release the archive of the Workspace can end and refuse it. A failure
    // to record it does not keep the Sandbox.
    if (
      sandbox.workspaceId &&
      sandbox.threadId &&
      sandbox.turnId &&
      (stopProof.kind === 'exact-stop' || stopProof.kind === 'epoch-replacement')
    ) {
      await recordProvedSandboxTeardown(
        workspaceHistory(dataRoot, sandbox.workspaceId, CORE_CALLER),
        {
          threadId: sandbox.threadId,
          turnId: sandbox.turnId,
          launchId: sandbox.launchId,
          packageSnapshotId: sandbox.packageSnapshotId,
        }
      ).catch((error) => {
        logRedactedErrorCause('worker_teardown_unrecorded', error, {
          workspaceId: sandbox.workspaceId,
          turnId: sandbox.turnId,
        });
      });
    }

    await releaseSandbox(
      launchesOf(sandbox),
      workers,
      sandbox.originPhysicalEpoch,
      {
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
        physicalEpoch: observer.physicalEpoch,
        receiptStoreId: observer.receiptStoreId,
        stopProof,
      },
      signal
    );

    // 4. Settle the backend sessions and close the attempts. A failure here must not look like success.
    const settledAttempts = new Set<string>();
    for (const member of sandbox.members) {
      if (member.participantState === 'disposed') continue;
      if (settledAttempts.has(member.attemptId)) continue;
      settledAttempts.add(member.attemptId);
      if (member.backendState !== null && member.backendState !== 'cleaned') {
        await advanceBackendSessionToCleaned(member.attemptId, member.backendState);
      }
      if (member.attemptPhase !== null && member.attemptPhase !== 'closed') {
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'close',
            attemptId: member.attemptId,
            terminalCause: 'sandbox_release_recovered',
          },
          signal
        );
      }
    }
    if (sandbox.attemptId && !settledAttempts.has(sandbox.attemptId)) {
      if (sandbox.backendState !== null && sandbox.backendState !== 'cleaned') {
        await advanceBackendSessionToCleaned(sandbox.attemptId, sandbox.backendState);
      }
      if (sandbox.attemptPhase !== null && sandbox.attemptPhase !== 'closed') {
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'close',
            attemptId: sandbox.attemptId,
            terminalCause: 'sandbox_release_recovered',
          },
          signal
        );
      }
    }
    loggedProblems.delete(sandboxRuntimeId);
    unconfirmedStopSandboxes.delete(sandboxRuntimeId);
    removeLiveSandbox(sandboxRuntimeId);
    wakeCapacityWatchers();
    return false;
  }

  const loggedProblems = new Map<string, string>();
  /** One of them can fail for long, and the others go on. The log names each reason once. */
  function logProblemOnce(
    event: string,
    id: string,
    error: unknown,
    facts: Readonly<Record<string, string>>
  ): void {
    const reason = errorMessageOf(error, 'unknown');
    if (shutdown.aborted || loggedProblems.get(id) === reason) return;
    loggedProblems.set(id, reason);
    logRedactedErrorCause(event, error, facts);
  }
  const readCheckValues = createWorkerCheckValueReader({ dataRoot, vault });
  const reportedTurns = createReportedTurns({
    ...{ dataRoot, hosts, readCheckValues },
    collectMs: COLLECT_MS,
    endTurn: safeEndTurn,
  });
  async function triggerReconcileUnreleasedSandboxes(): Promise<void> {
    if (
      shutdown.aborted ||
      scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.check === 'database'
    )
      return;
    if (reconcileAllInFlight) return reconcileAllInFlight;
    const run = (async () => {
      let hasPending = false;
      try {
        const knownBeforeScan = new Set(liveSandboxes.keys());
        const openSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
        const openSandboxIds = new Set(openSandboxes.map((s) => s.sandboxRuntimeId));
        for (const live of liveSandboxes.values()) {
          if (
            live.pendingDrain &&
            knownBeforeScan.has(live.sandboxRuntimeId) &&
            !openSandboxIds.has(live.sandboxRuntimeId)
          ) {
            live.pendingDrain = null;
          }
        }
        for (const sandbox of openSandboxes) {
          if (shutdown.aborted) return;
          const live = liveSandboxes.get(sandbox.sandboxRuntimeId);
          if (live?.pendingDrain && !live.wholeStopping) {
            await flushPendingSandboxDrain(live, sandbox);
            if (live.pendingDrain) hasPending = true;
          }
          if (isSandboxOwnedByActiveRun(sandbox.sandboxRuntimeId)) continue;
          try {
            if (await reconcileOneSandbox(sandbox.sandboxRuntimeId, shutdown)) hasPending = true;
          } catch (error) {
            hasPending = true;
            const { sandboxRuntimeId } = sandbox;
            logProblemOnce('worker_sandbox_reconcile_retry', sandboxRuntimeId, error, {
              sandboxRuntimeId,
            });
          }
        }
        // The Sandbox of a Turn can be gone already. Then nothing more comes for the Turn.
        const inSandbox = new Set(openSandboxes.flatMap(turnsOf));
        for (const turnId of reportedTurns.turnIds()) {
          if (inSandbox.has(turnId)) continue;
          try {
            const options = { mustEndNow: () => true, signal: shutdown };
            await reportedTurns.settleAnswer(turnId, null, options);
            await reportedTurns.end(turnId, null, shutdown);
            loggedProblems.delete(turnId);
          } catch (error) {
            hasPending = true;
            logProblemOnce('worker_reported_turn_end_retry', turnId, error, { turnId });
          }
        }
        const tailPending = await settlePostStoppedTailItems(shutdown);
        if (tailPending) hasPending = true;
        if (enforceExpiredPendingDrainBudgets()) hasPending = true;
      } catch (error) {
        hasPending = true;
        enforceExpiredPendingDrainBudgets();
        if (!shutdown.aborted) {
          logRedactedErrorCause('worker_sandbox_reconcile_scan_failed', error);
        }
      }
      if (hasPending && !shutdown.aborted) {
        scheduleReconcileRetry();
      } else {
        reconcileRetryDelayMs = RECONCILE_RETRY_MS;
      }
    })().finally(() => {
      reconcileAllInFlight = null;
    });
    reconcileAllInFlight = run;
    return run;
  }

  const isAgentWorkPaused = () =>
    runtimeConfig.current().openKitConfig.security?.pauseAgentWork === true;

  /** Keeps a Turn that has no place yet in the queue until an administrator ends the pause. */
  async function whileAgentWorkIsPaused(turnId: string, signal: AbortSignal): Promise<void> {
    if (!isAgentWorkPaused()) return;
    try {
      while (isAgentWorkPaused()) {
        noteStartWait(turnId, 'agent_work_paused');
        // `delay` also returns at once when the signal ends it.
        signal.throwIfAborted();
        await delay(PAUSE_POLL_MS, signal);
      }
    } finally {
      clearActiveWaitReason(turnId, 'agent_work_paused');
    }
  }

  /** Refuses each next step to its Worker of a Turn that got its place before the pause began. */
  function requireNoPause(): void {
    if (isAgentWorkPaused())
      throw new OperationError(
        'agent_work_paused',
        'A server administrator paused the work of agents before this Worker started. Send the request again after the pause.',
        503
      );
  }

  function countActivePrepsOnTarget(targetId: string, excludeTurnId?: string): number {
    let count = 0;
    for (const id of preparingTurnIds) {
      if (id === excludeTurnId) continue;
      if (
        readyForV1Waiters.has(id) ||
        storageReleaseTurnIds.has(id) ||
        yieldedPreparations.has(id)
      ) {
        continue;
      }
      if (preparingTargetByTurnId.get(id) === targetId) {
        count += 1;
      }
    }
    return count;
  }

  function hasWarmSharedSandboxOnTarget(
    targetId: string,
    workspaceId: string | undefined,
    threadId: string | undefined,
    imageDigest: string | null | undefined
  ): boolean {
    if (!workspaceId || !sharingAllowedByRuntimeConfig(runtimeConfig)) return false;
    return [...liveSandboxes.values()].some(
      (live) =>
        live.ready &&
        live.runtimeTargetId === targetId &&
        live.workspaceId === workspaceId &&
        (!imageDigest || live.imageDigest === imageDigest) &&
        !live.draining &&
        !live.fenced &&
        !live.wholeStopping &&
        hasLiveSandboxPlaceForJoin(live, runtimeConfig) &&
        (!threadId ||
          ![...live.storedOpenParticipants.values()].some((w) => w.threadId === threadId))
    );
  }

  async function selectReadyTargetForTurn(
    turnId: string,
    signal: AbortSignal,
    options?: {
      readonly pinnedTargetId?: string | null | undefined;
      readonly excludeTargetIds?: ReadonlySet<string> | undefined;
      readonly workspaceId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly imageDigest?: string | null | undefined;
      readonly preferWarmSharedSandbox?: boolean | undefined;
    }
  ): Promise<NanoHostLiveReadiness | null> {
    const readyHosts = listReadyHosts();
    if (readyHosts.length === 0) return null;
    const candidates: PlacementTargetCandidate[] = [];
    for (const readiness of readyHosts) {
      if (options?.pinnedTargetId && readiness.targetId !== options.pinnedTargetId) continue;
      const cap = await readNanoHostCapacityProjectionOffMain(dataRoot, readiness.targetId, {
        signal,
      }).catch(() => null);
      if (!cap) continue;
      candidates.push({
        targetId: readiness.targetId,
        physicalEpoch: readiness.physicalEpoch,
        receiptStoreId: readiness.receiptStoreId,
        ready: true,
        syncReady: isTargetSyncReady(readiness.targetId),
        fenced: false,
        slotCount: cap.slotCount,
        occupiedSlots: cap.occupiedSlots,
        activePreparations: countActivePrepsOnTarget(readiness.targetId, turnId),
        hasObjectHeadroom: cap.hasHeadroom,
        remainingObjectBudget: cap.remainingFree,
        pressureTokens: readTargetPressure(readiness.targetId),
        hasAcceptingSharedSandbox:
          options?.preferWarmSharedSandbox === true &&
          hasWarmSharedSandboxOnTarget(
            readiness.targetId,
            options.workspaceId,
            options.threadId,
            options.imageDigest
          ),
        hasSettledImage: false,
      });
    }
    const decision = selectPlacementTarget(candidates, {
      pinnedTargetId: options?.pinnedTargetId,
      excludeTargetIds: options?.excludeTargetIds,
    });
    if (decision.kind === 'selected') {
      return readyHosts.find((entry) => entry.targetId === decision.targetId) ?? null;
    }
    return null;
  }

  /** Waits until agent work is unpaused and a live Host has finished its initial Sync. */
  async function awaitLiveReadyHost(
    turnId: string,
    signal: AbortSignal,
    options?: {
      readonly pinnedTargetId?: string | null | undefined;
      readonly excludeTargetIds?: ReadonlySet<string> | undefined;
      readonly workspaceId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly imageDigest?: string | null | undefined;
      readonly preferWarmSharedSandbox?: boolean | undefined;
    }
  ): Promise<NanoHostLiveReadiness> {
    const targetIdForWait = options?.pinnedTargetId ?? undefined;
    let excludeTargetIds = options?.excludeTargetIds;
    try {
      for (;;) {
        await whileAgentWorkIsPaused(turnId, signal);
        signal.throwIfAborted();
        if (!readHostReadinessFor(targetIdForWait)) {
          noteStartWait(turnId, 'no_host_connected');
        }
        if (targetIdForWait) {
          // A permanent fence cannot wake an exact-target Sync waiter.
          const target = await readNanoHostRuntimeTargetOffMain(dataRoot, targetIdForWait, {
            signal,
          });
          if (!target || target.fenced) throw conversationStorageUnavailable();
          if (!readHostReadinessFor(targetIdForWait) || !isTargetSyncReady(targetIdForWait)) {
            const checkFence = AbortSignal.timeout(1_000);
            try {
              await hosts.objectExchange.waitForSessionReady(
                AbortSignal.any([signal, checkFence]),
                targetIdForWait
              );
            } catch (error) {
              if (!checkFence.aborted || signal.aborted) throw error;
            }
            continue;
          }
        } else {
          await hosts.objectExchange.waitForSessionReady(signal);
        }
        signal.throwIfAborted();
        if (isAgentWorkPaused()) continue;
        const readiness = await selectReadyTargetForTurn(turnId, signal, {
          ...options,
          excludeTargetIds,
        });
        signal.throwIfAborted();
        // Only a storage pin can require a particular Host. A session can disappear while
        // capacity is being read, so confirm its Sync without waiting on a stale choice.
        const confirmed = readiness && readHostReadinessFor(readiness.targetId);
        if (
          !readiness ||
          !confirmed ||
          confirmed.physicalEpoch !== readiness.physicalEpoch ||
          confirmed.connectionGeneration !== readiness.connectionGeneration ||
          !isTargetSyncReady(confirmed.targetId)
        ) {
          if (!targetIdForWait) preparingTargetByTurnId.delete(turnId);
          noteStartWait(
            turnId,
            readHostReadinessFor(targetIdForWait) ? 'host_places_in_use' : 'no_host_connected'
          );
          await waitForCapacitySignal(SLOT_POLL_INTERVAL_MS, signal);
          // A contention exclusion applies only to the current pass.
          excludeTargetIds = undefined;
          continue;
        }
        preparingTargetByTurnId.set(turnId, confirmed.targetId);
        return { ...confirmed };
      }
    } finally {
      clearActiveWaitReason(turnId, 'no_host_connected');
      clearActiveWaitReason(turnId, 'host_places_in_use');
    }
  }

  /**
   * Waits a moment for the storage that the earlier Turn of a Thread still gives back, and tells whether
   * the caller may look again. A Turn ends for its reader before its storage is free.
   */
  function storageRelease(turnId: string, signal: AbortSignal): () => Promise<boolean> {
    const deadline = deadlineFromTimeoutMs(THREAD_RELEASE_MS);
    return async () => {
      if (remainingTimeMs(deadline) <= 0) return false;
      noteStartWait(turnId, 'earlier_worker_ending');
      storageReleaseTurnIds.add(turnId);
      notifyPump();
      try {
        void triggerReconcileUnreleasedSandboxes();
        await waitForCapacitySignal(SLOT_POLL_INTERVAL_MS, signal);
      } finally {
        storageReleaseTurnIds.delete(turnId);
      }
      return true;
    };
  }

  /**
   * Does the work of one Turn, from preparation through its Sandbox lifecycle to its end.
   * Each attempt keeps one durable identity across any pre-commit capacity wait.
   */
  async function executeJob(
    job: QueuedWorkerJob,
    offline: boolean
  ): Promise<'waiting' | undefined> {
    const { turn, start, claim } = job;
    const { workspaceId, threadId, turnId } = turn;
    let { attemptId, launchId, packageSnapshotId } = claim;
    async function whileYieldingPlacement<T>(
      fn: () => Promise<T>,
      step: 'ordinary' | 'image' = 'ordinary'
    ): Promise<T> {
      const timer = setTimeout(() => {
        yieldedPreparations.set(turnId, step);
        notifyPump();
      }, SLOW_PLACEMENT_YIELD_MS);
      try {
        return await fn();
      } finally {
        clearTimeout(timer);
        yieldedPreparations.delete(turnId);
      }
    }
    // Known before anything waits, so that a person can stop the Turn while it is prepared.
    let backendSessionId: string = allocateEntityId('sbxi');
    let incarnationId: string = nanoHostIncarnationIdFromBackendSessionId(backendSessionId);
    const placementController = new AbortController();
    const progress = { attemptId, deadlineAt: null as number | null };
    const selection = { workspaceId, generation: undefined as number | undefined };
    const pendingArchive = () => {
      const pending = pendingArchives.get(workspaceId);
      return pending &&
        (selection.generation === undefined || pending.generation === selection.generation)
        ? pending.decision.promise
        : undefined;
    };
    async function waitForArchive(signal: AbortSignal) {
      for (let pending = pendingArchive(); pending; pending = pendingArchive())
        await waitForRead(pending, signal);
      signal.throwIfAborted();
    }
    sandboxOfJob.set(turnId, {
      selection,
      sandboxRuntimeId: incarnationId,
      launchId,
      placement: placementController,
      progress,
    });
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    let workerKind = 'unknown';
    /** Records for an operator how long one stage of this Turn took and how it ended. */
    const timed = <T>(
      stage: LifecycleStage,
      operation: () => Promise<T>,
      classify?: (result: T) => LifecycleOutcome,
      rejectionOutcome?: LifecycleOutcome
    ): Promise<T> =>
      withLifecycleStageTelemetry(
        {
          ...{ stage, workerKind, turnId, threadId, workspaceId, launchId, packageSnapshotId },
          ...(rejectionOutcome ? { rejectionOutcome } : {}),
        },
        operation,
        classify
      );

    let preparationReadLimit: AbortSignal | undefined;
    const isTurnClosed = async () => {
      if (preparationReadLimit?.aborted) return false;
      const read = getTurnMetadata(history, turnId);
      const current = await (preparationReadLimit
        ? waitForRead(read, preparationReadLimit)
        : read
      ).catch(() => null);
      return current !== null && isTurnTerminalStatus(current.status);
    };
    const hasTurnEnded = async () => interruptRequested.has(turnId) || (await isTurnClosed());

    /** Ends a job that holds nothing yet, when its Turn has ended or was stopped. */
    async function closeIfTurnAlreadyEnded(closed?: boolean): Promise<boolean> {
      if (job.ended || (closed ?? (await isTurnClosed()))) {
        job.queueWait.finish('cancelled');
        interruptRequested.delete(turnId);
        await closeUnplacedAttempt(turn, {
          kind: 'close',
          attemptId,
          terminalCause: 'cancelled_before_launch',
          admissionStatus: 'cancelled',
        });
        return true;
      }
      if (interruptRequested.has(turnId)) {
        job.queueWait.finish('cancelled');
        interruptRequested.delete(turnId);
        await closeUnplacedAttempt(turn, {
          kind: 'close',
          attemptId,
          terminalCause: 'interrupted_before_launch',
          admissionStatus: 'cancelled',
        });
        await safeEndTurn(workspaceId, turnId, {
          outcome: 'cancelled',
          completedAt: new Date().toISOString(),
          error: { code: 'turn_interrupted', message: 'Turn was cancelled before launch.' },
          requestId: start.requestId,
        });
        return true;
      }
      return false;
    }

    if (await closeIfTurnAlreadyEnded()) {
      return;
    }

    // A paused or offline Turn can wait through a restart. Keep only its admission until the
    // current reader may see the request, including any outcomes from earlier Turns.
    let ready: ReadyWorkerInput | undefined = 'workerInput' in job ? job : undefined;
    const readLaunchPermission = async (): Promise<LaunchPermission> => {
      const permission = await checkLaunchPermission(
        { dataRoot, runtimeConfig, automationStore },
        {
          turn,
          storedTurn: job.storedTurn,
          start,
          queueEntryId: job.automationQueueEntryId ?? claim.queueEntryId,
        }
      );
      if (permission.kind !== 'allowed' || !('inputRef' in job)) return permission;
      if (ready && !ready.workerInput.outcomesDigest && !ready.workerInput.queuedDeliveriesBlock)
        return permission;
      try {
        const reader = await readerOf(
          { dataRoot, runtimeConfig },
          {
            workspaceId,
            turn: job.storedTurn,
            agentId: job.storedTurn.agentId ?? 'agent_codex_host',
            launchId,
            packageSnapshotId,
            requestId: start.requestId,
            authority: {
              workspaceId,
              triggerActor: job.storedTurn.triggerActor,
              credentialRef: start.credential,
              serverAdminTokenId: start.serverAdminTokenId,
            },
          }
        );
        // Earlier outcomes are protected Thread content, even after preparation.
        if (ready) {
          if (!reader.isOwnOpen)
            return {
              kind: 'refused',
              refusal: {
                code: WORKSPACE_ACCESS_DENIED.code,
                message: 'The Worker can no longer read its earlier outcomes.',
              },
            };
          return permission;
        }
        // A person may address an Agent without opening the Thread to it. The person's
        // current rights authorize only this Turn's message, never a delivery or past outcome.
        if (reader.caller.kind !== 'user')
          throw new OperationError(
            'recovery_required',
            'Worker input needs a current reader.',
            409
          );
        const caller = reader.isOwnOpen
          ? reader.caller
          : await workspaceUserCaller(
              { dataRoot, runtimeConfig },
              workspaceId,
              reader.caller.userId
            );
        const scope = workspaceHistory(dataRoot, workspaceId, caller);
        const fullTurn = reader.isOwnOpen ? await getTurn(scope, turnId) : undefined;
        const storedTurn = fullTurn ?? (await getTurnMetadata(scope, turnId));
        if (
          storedTurn.threadId !== threadId ||
          storedTurn.agentId !== job.storedTurn.agentId ||
          !isDeepStrictEqual(storedTurn.triggerActor, job.storedTurn.triggerActor)
        )
          throw new OperationError(
            'recovery_required',
            'Worker Turn changed after admission.',
            409
          );
        if (!fullTurn) {
          ready = await readWorkerMessageForLaunch(history, scope, storedTurn, job.inputRef);
          return permission;
        }
        const workerInput = await readWorkerInput(scope, fullTurn);
        if (
          !workerInput ||
          workerInput.itemId !== job.inputRef.inputId ||
          sha256HexText(workerInput.text) !== job.inputRef.digest
        ) {
          throw new OperationError(
            'recovery_required',
            'Worker input no longer matches its admission.',
            409
          );
        }
        ready = { storedTurn: fullTurn, workerInput };
        return permission;
      } catch (cause) {
        if (cause instanceof WorkerReaderAccessDeniedError) {
          return {
            kind: 'refused',
            refusal: {
              code: WORKSPACE_ACCESS_DENIED.code,
              message: WORKSPACE_ACCESS_DENIED.message,
            },
          };
        }
        if (
          (cause instanceof StorageOperationRefusalError || cause instanceof OperationError) &&
          cause.status < 500
        )
          throw cause;
        return { kind: 'unavailable', cause };
      }
    };

    /**
     * Checks current launch authority. Facts that cannot be read keep the Turn waiting and are
     * retried until they recover, the Turn is stopped, or the retry bound expires.
     */
    async function awaitLaunchPermission(
      signal: AbortSignal,
      budgetMs: number,
      preparationTimer?: AbortSignal
    ): Promise<
      | { readonly kind: 'allowed' }
      | { readonly kind: 'refused'; readonly refusal: LaunchRefusal }
      | { readonly kind: 'unavailable' }
      | { readonly kind: 'stopped' }
    > {
      const deadline = deadlineFromTimeoutMs(budgetMs);
      // Stop prevents another read or a launch, but an in-flight read can still
      // prove a refusal during shutdown. Only its deadline ends that observation.
      const readLimit =
        preparationTimer &&
        AbortSignal.any([preparationTimer, AbortSignal.timeout(Math.ceil(budgetMs))]);
      for (;;) {
        if (readLimit && signal.aborted) return { kind: 'stopped' };
        const result = readLimit
          ? await waitForRead(readLaunchPermission(), readLimit).catch((error: unknown) => {
              if (readLimit.aborted) return null;
              throw error;
            })
          : await readLaunchPermission();
        if (!result) return signal.aborted ? { kind: 'stopped' } : { kind: 'unavailable' };
        // A proved refusal still counts as a refusal even if Core began stopping concurrently.
        if (result.kind === 'refused') return result;
        if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
        if (result.kind === 'allowed') return result;
        if (await hasTurnEnded()) return { kind: 'stopped' };
        const leftMs = remainingTimeMs(deadline);
        if (leftMs <= 0) {
          logRedactedErrorCause('worker_launch_authority_unavailable', result.cause, {
            workspaceId,
            threadId,
            turnId,
          });
          return { kind: 'unavailable' };
        }
        await delay(Math.min(LAUNCH_AUTHORITY_RETRY_INTERVAL_MS, leftMs), signal);
        if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
        if (await hasTurnEnded()) return { kind: 'stopped' };
      }
    }

    /** Ends a job that holds nothing yet, when what admitted its Turn does not allow it any more. */
    async function closeIfRefused(
      signal = untilStopped,
      budgetMs = BEFORE_PLACE_AUTHORITY_RETRY_BUDGET_MS,
      preparationTimer?: AbortSignal
    ): Promise<boolean> {
      const permission = await awaitLaunchPermission(signal, budgetMs, preparationTimer);
      if (permission.kind !== 'refused' && !untilStopped.aborted) signal.throwIfAborted();
      if (permission.kind === 'refused') {
        job.queueWait.finish('rejected');
        // Preserve an accepted Automation occurrence's 'admitted' reservation so automation.history
        // retains the acceptance and terminal failed Turn link rather than projecting pending (9f9083994 A2).
        await closeUnplacedAttempt(turn, {
          kind: 'close',
          attemptId,
          terminalCause: 'authority_denied',
          ...(job.storedTurn.triggerActor.kind === 'automation'
            ? {}
            : { admissionStatus: 'denied' as const, denialReason: 'authority-denied' as const }),
        });
        await safeEndTurn(workspaceId, turnId, {
          outcome: 'failed',
          completedAt: new Date().toISOString(),
          error: permission.refusal,
          requestId: start.requestId,
        });
        return true;
      }
      if (shutdown.aborted) {
        job.queueWait.finish('unknown');
        return true;
      }
      if (permission.kind === 'stopped') {
        if (await closeIfTurnAlreadyEnded()) return true;
        job.queueWait.finish('cancelled');
        return true;
      }
      if (permission.kind === 'allowed') return false;
      job.queueWait.finish('failure');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'authority_unavailable',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'operation_unavailable',
          message: 'Core could not verify current access for this Turn. Try again.',
        },
        requestId: start.requestId,
      });
      return true;
    }

    /** Throws unless current launch authority is proved allowed; never falls through on stop. */
    async function requireLaunchAllowed(): Promise<void> {
      const permission = await awaitLaunchPermission(
        placementController.signal,
        HELD_PLACE_AUTHORITY_RETRY_BUDGET_MS
      );
      if (permission.kind === 'allowed') return;
      if (permission.kind === 'refused') {
        throw new LaunchPermissionRefusedError(permission.refusal);
      }
      if (permission.kind === 'unavailable') {
        throw new OperationError(
          'operation_unavailable',
          'Core could not verify current access for this Turn. Try again.',
          503
        );
      }
      if (shutdown.aborted) {
        throw new OperationError('core_stopping', 'Core is stopping before launch.', 503);
      }
      if (await hasTurnEnded()) {
        throw new OperationError('turn_interrupted', 'Turn was interrupted before launch.', 409);
      }
      throw new OperationError(
        'worker_deadline_exceeded',
        'Worker startup did not complete within its placement budget.',
        409
      );
    }

    // 1. Wait for the end of a pause, then recheck what admitted the Turn before claiming Host resources.
    const untilStopped = AbortSignal.any([shutdown, placementController.signal]);
    try {
      await whileAgentWorkIsPaused(turnId, untilStopped);
    } catch (error) {
      if (shutdown.aborted) {
        job.queueWait.finish('unknown');
        return;
      }
      if (await closeIfTurnAlreadyEnded()) return;
      throw error;
    }
    if (await closeIfRefused()) return;
    if (!ready)
      throw new OperationError('recovery_required', 'Worker input was not verified.', 409);
    const { storedTurn, workerInput, withheld } = ready;
    const inputText = workerInput.text;
    let deliveredInputText = submittedInput(workerInput, { launchId, leaseId: attemptId });

    /**
     * Resolves stored `(key, revisionId, documentDigest)` configuration references for a queued or
     * resumed Turn (S2 §4.7). Definitive refusals return `{ kind: 'resolved', resolution }`
     * (`blocked`); transient/statusless storage faults retry within `budgetMs`; cancellation checks
     * our own abort signal first so an aborted read arriving as `ControlStoreWorkerError('unavailable')`
     * is never retried.
     */
    async function resolvePinnedConfigForLaunch(
      signal: AbortSignal,
      budgetMs: number
    ): Promise<
      | { readonly kind: 'resolved'; readonly resolution: PinnedTurnConfigResolution }
      | { readonly kind: 'unavailable' }
      | { readonly kind: 'stopped' }
    > {
      const deadline = deadlineFromTimeoutMs(budgetMs);
      for (;;) {
        if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
        try {
          const resolution = await readPinnedTurnConfigOffMain({
            dataRoot,
            workspaceId,
            turnId,
            signal,
          });
          if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
          return { kind: 'resolved', resolution };
        } catch (cause) {
          if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
          if (await hasTurnEnded()) return { kind: 'stopped' };
          const leftMs = remainingTimeMs(deadline);
          if (leftMs <= 0) {
            logRedactedErrorCause('worker_pinned_config_unavailable', cause, {
              workspaceId,
              threadId,
              turnId,
            });
            return { kind: 'unavailable' };
          }
          await delay(Math.min(LAUNCH_AUTHORITY_RETRY_INTERVAL_MS, leftMs), signal);
          if (shutdown.aborted || signal.aborted) return { kind: 'stopped' };
          if (await hasTurnEnded()) return { kind: 'stopped' };
        }
      }
    }

    // 2. Resolve pinned Turn configuration (overlay for setup/sources only; live authority, pause,
    //    Policy, Supply eligibility, and Host capacity remain on runtimeConfig.current()).
    const pinnedOutcome = await resolvePinnedConfigForLaunch(
      untilStopped,
      BEFORE_PLACE_AUTHORITY_RETRY_BUDGET_MS
    );
    if (pinnedOutcome.kind === 'stopped') {
      if (shutdown.aborted) {
        job.queueWait.finish('unknown');
        return;
      }
      if (await closeIfTurnAlreadyEnded()) return;
      job.queueWait.finish('cancelled');
      return;
    }
    if (pinnedOutcome.kind === 'unavailable') {
      job.queueWait.finish('failure');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'pinned_config_unavailable',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'operation_unavailable',
          message: 'Core could not read pinned configuration for this Turn. Try again.',
        },
        requestId: start.requestId,
      });
      return;
    }

    const liveSnapshot = runtimeConfig.current();
    const responsibleUserId = responsibleUserIdForActor(storedTurn.triggerActor);
    const projected = projectPinnedTurnConfigSnapshot({
      dataRoot,
      workspaceId,
      responsibleUserId,
      liveSnapshot,
      hasActiveS2Config: runtimeConfig.hasActiveS2Config(),
      resolution: pinnedOutcome.resolution,
    });
    if (projected.kind === 'blocked') {
      if (projected.cause !== undefined) {
        logRedactedErrorCause('worker_pinned_config_projection_failed', projected.cause, {
          workspaceId,
          threadId,
          turnId,
        });
      }
      job.queueWait.finish('rejected');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: projected.code,
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: projected.code, message: projected.message },
        requestId: start.requestId,
      });
      return;
    }
    const setupSnapshot: RuntimeConfigSnapshot = projected.snapshot;

    const agent = selectAgent(
      { defaultAgentId: storedTurn.agentId ?? '' },
      storedTurn.agentId ? { agentId: storedTurn.agentId } : {},
      setupSnapshot.agentManifests
    );
    if (!('id' in agent)) {
      job.queueWait.finish('rejected');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'agent_not_found',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: agent.error.code, message: agent.error.message },
        requestId: start.requestId,
      });
      return;
    }
    const workspaceConfig = projectedWorkspaceSettings(setupSnapshot, workspaceId)?.config;
    const userConfig = responsibleUserId
      ? setupSnapshot.userConfigs.find(({ userId }) => userId === responsibleUserId)?.config
      : undefined;
    const supply =
      typeof gateway.observeSupply === 'function'
        ? await gateway.observeSupply(setupSnapshot)
        : {
            providerCredentialConfigured: gateway.providerCredentialConfigured,
            subscriptionAccounts: gateway.providerSubscriptionAccountManager,
          };
    const { setup, diagnostics, productRefusal } = resolveAgentSetup(agent, {
      supportedRequiredFeatures: DEFAULT_SUPPORTED_FEATURES,
      releaseWorkerImage,
      gatewayConfig: setupSnapshot.gatewayConfig,
      modelPresets: setupSnapshot.modelPresets,
      providerRegistry: setupSnapshot.providerRegistry,
      providerCredentialConfigured: supply.providerCredentialConfigured,
      subscriptionAccounts: supply.subscriptionAccounts,
      selectedProfileId: storedTurn.agentProfileId ?? null,
      requestedLogicalModelId: start.modelId ?? null,
      workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
    if (!setup || diagnostics.length > 0) {
      job.queueWait.finish('rejected');
      const message = productRefusal || 'Agent setup could not be resolved.';
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'agent_not_ready',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: { code: 'agent_not_ready', message },
        requestId: start.requestId,
      });
      return;
    }

    const pinnedDigest =
      agent.runtime.image.kind === 'reference' &&
      /^sha256:[0-9a-f]{64}$/.test(agent.runtime.image.ref)
        ? agent.runtime.image.ref
        : null;
    const imageEnv = await readWorkerImageEnvironmentOffMain(
      dataRoot,
      {
        imageDigest: pinnedDigest,
        inputDigest: commandInputHash(materializeRuntimeImage(agent.runtime.image)),
        mode: 'defaults',
      },
      { signal: shutdown }
    ).catch(() => null);
    if (shutdown.aborted) {
      job.queueWait.finish('unknown');
      return;
    }
    const imageDigest = pinnedDigest ?? imageEnv?.defaults?.imageDigest ?? null;
    if (!imageDigest || !imageEnv?.defaults) {
      job.queueWait.finish('rejected');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'worker_environment_not_prepared',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_environment_not_prepared',
          message: 'Worker image environment must be prepared and activated before launching.',
        },
        requestId: start.requestId,
      });
      return;
    }

    if (offline) return 'waiting';

    const imageDefaults = imageEnv.defaults;
    const jobCanShare = isJobSharingCandidate({ start, storedTurn });
    const allowSharingCandidate = () => jobCanShare && sharingAllowedByRuntimeConfig(runtimeConfig);
    const adapterKind = agent.runtime.adapter ?? agent.runtime.kind;
    workerKind = adapterKind;
    const contributorUserId = responsibleUserId ?? 'usr_system';

    // Resolve existing storage before inspecting any Host. Only its owner can supply the files.
    const readSource = () =>
      readWorkerSource(setupSnapshot, agent, history, { workspaceId, threadId });
    const canShareAttachedStorage = (
      storageRef: string,
      attachedBindRef: string,
      runtimeTargetId: string
    ): boolean => {
      if (!allowSharingCandidate()) return false;
      const live = liveSandboxByBindingRef.get(attachedBindRef);
      return Boolean(
        live &&
          live.runtimeTargetId === runtimeTargetId &&
          live.workspaceId === workspaceId &&
          live.imageDigest === imageDigest &&
          live.storageRef === storageRef &&
          !live.draining &&
          !live.fenced &&
          !live.wholeStopping &&
          hasLiveSandboxPlaceForJoin(live, runtimeConfig) &&
          ![...live.storedOpenParticipants.values()].some((w) => w.threadId === threadId)
      );
    };
    const selectPlace = (allowAttachedShare: boolean, signal = untilStopped) =>
      selectWorkerPlace(
        dataRoot,
        {
          workspaceId,
          threadId,
          responsibleUserId: contributorUserId,
          software: {
            agentId: agent.id,
            adapterId: adapterKind,
            runtimeFamily: agent.runtime.kind,
          },
          // Nobody chose for a scheduled run, so it goes on with the conversation of its Thread.
          choice: storedTurn.triggerActor.kind === 'automation' ? null : start.storageChoice,
          mayLookAgain: storageRelease(turnId, signal),
          ...(allowAttachedShare ? { canShareAttachedStorage } : {}),
        },
        signal
      );
    const refuseWorkPlace = async (error: unknown): Promise<undefined> => {
      logRedactedErrorCause('worker_place_refused', error, { workspaceId, turnId, launchId });
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'work_place_refused',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: error instanceof OperationError ? error.code : 'worker_storage_unavailable',
          message: errorMessageOf(error, 'The storage of this Thread could not be read.'),
        },
        requestId: start.requestId,
      });
    };
    let place: WorkerWorkPlace;
    let source: WorkerSource | null;
    try {
      source = await readSource();
      assertAdmittedSource(claim.workspaceRootsJson, source);
      place = await selectPlace(allowSharingCandidate());
      clearActiveWaitReason(turnId, 'earlier_worker_ending');
      assertSourceFitsFiles(source, place.cursor, place);
    } catch (error) {
      clearActiveWaitReason(turnId, 'earlier_worker_ending');
      if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
      job.queueWait.finish('failure');
      return refuseWorkPlace(error);
    }

    const pinnedTargetId = place.runtimeTargetId;
    if (pinnedTargetId) {
      pinnedTargetByTurnId.set(turnId, pinnedTargetId);
      preparingTargetByTurnId.set(turnId, pinnedTargetId);
      notifyPump();
    }
    // 3. Confirm the live ready Host target and initial Sync before inspecting the image.
    let slot: Awaited<ReturnType<typeof awaitLiveReadyHost>>;
    try {
      slot = await whileYieldingPlacement(() =>
        awaitLiveReadyHost(turnId, untilStopped, {
          pinnedTargetId,
          workspaceId,
          threadId,
          imageDigest,
          preferWarmSharedSandbox: allowSharingCandidate(),
        })
      );
    } catch (error) {
      if (shutdown.aborted) {
        job.queueWait.finish('unknown');
        return;
      }
      if (await closeIfTurnAlreadyEnded()) return;
      job.queueWait.finish('failure');
      logRedactedErrorCause('worker_host_capacity_read_failed', error, {
        workspaceId,
        turnId,
        attemptId,
      });
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'host_capacity_unavailable',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: error instanceof OperationError ? error.code : 'worker_storage_unavailable',
          message: errorMessageOf(error, 'Host readiness could not be confirmed.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    // Queueing consumes no allowance. From the first eligible session through reservation
    // every candidate, refresh and inspection shares one monotonic deadline.
    const preparationDeadline = deadlineFromTimeoutMs(IMAGE_ANSWER_MS);
    const timer = AbortSignal.timeout(IMAGE_ANSWER_MS);
    preparationReadLimit = timer;
    // The context retains its signal for later handoff. Detach the preparation timer
    // once reservation commits so launch keeps its own allowance.
    const expiry = new AbortController();
    const expire = () => expiry.abort(timer.reason);
    timer.addEventListener('abort', expire, { once: true });
    const preparationSignal = AbortSignal.any([untilStopped, expiry.signal]);
    const preparation = { deadline: preparationDeadline, signal: preparationSignal };
    const remaining = () => remainingTimeMs(preparationDeadline);
    const expired = () => timer.aborted || remaining() <= 0;
    const requirePreparation = () => {
      preparationSignal.throwIfAborted();
      if (expired()) throw new DOMException('Worker preparation expired.', 'TimeoutError');
    };
    const failPreparation = async (error: unknown): Promise<undefined> => {
      const timedOut = expired();
      if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
      logRedactedErrorCause('worker_image_inspect_failed', error, { workspaceId, turnId });
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'image_inspect_failed',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code:
            !timedOut && error instanceof OperationError ? error.code : 'worker_image_unavailable',
          message: timedOut
            ? 'Worker preparation timed out before reservation.'
            : errorMessageOf(error, 'Worker image inspection failed.'),
        },
        requestId: start.requestId,
      });
    };
    const recheckAuthority = async () => {
      if (await closeIfTurnAlreadyEnded()) return true;
      if (
        await closeIfRefused(
          preparationSignal,
          Math.min(remaining(), BEFORE_PLACE_AUTHORITY_RETRY_BUDGET_MS),
          timer
        )
      )
        return true;
      requirePreparation();
      return false;
    };
    try {
      if (await recheckAuthority()) return;
    } catch (error) {
      return failPreparation(error);
    }
    job.queueWait.finish('success');

    const sameSession = (a: NanoHostLiveReadiness, b: NanoHostLiveReadiness | null) =>
      b !== null &&
      a.targetId === b.targetId &&
      a.identityId === b.identityId &&
      a.deploymentId === b.deploymentId &&
      a.physicalEpoch === b.physicalEpoch &&
      a.receiptStoreId === b.receiptStoreId &&
      a.connectionGeneration === b.connectionGeneration &&
      a.connectionId === b.connectionId &&
      a.physicalConnection === b.physicalConnection;
    const currentSession = (chosen: NanoHostLiveReadiness) =>
      sameSession(chosen, readHostReadinessFor(chosen.targetId)) &&
      isTargetSyncReady(chosen.targetId);
    let cachedInspection: {
      readonly session: NanoHostLiveReadiness;
      readonly result: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>;
    } | null = null;
    const ensureImageInspected = async (): Promise<
      Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>
    > => {
      const absent = new Map<string, NanoHostLiveReadiness>();
      for (;;) {
        requirePreparation();
        if (
          cachedInspection !== null &&
          sameSession(cachedInspection.session, slot) &&
          currentSession(slot)
        ) {
          return cachedInspection.result;
        }
        try {
          const chosen = slot;
          const result = await runtimeEffects.inspectImage({
            authorize: async () => !shutdown.aborted,
            placement: {
              isCurrent: () => currentSession(chosen),
              deadline: timer,
              allowance: preparationDeadline,
            },
            imageDigest,
            targetId: slot.targetId,
            requestId: createNanoHostEffectRequest(
              { backendSessionId: allocateEntityId('sbxi'), packageSnapshotId },
              attemptId,
              'image.inspect',
              { imageDigest }
            ).requestId,
            signal: untilStopped,
          });
          clearActiveWaitReason(turnId, 'host_places_in_use');
          cachedInspection = { session: chosen, result };
          return result;
        } catch (error) {
          if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) {
            throw new TurnEndedBeforePlacementError({ cause: error });
          }
          if (
            error instanceof WorkerImageArchiveAbsent &&
            !pinnedTargetId &&
            currentSession(slot)
          ) {
            absent.set(slot.targetId, slot);
            for (;;) {
              requirePreparation();
              if (![...absent.values()].every(currentSession)) throw error;
              if (
                !listReadyHosts().some(
                  (host) => !absent.has(host.targetId) && isTargetSyncReady(host.targetId)
                )
              )
                throw error;
              const next = await selectReadyTargetForTurn(turnId, preparationSignal, {
                excludeTargetIds: new Set(absent.keys()),
                workspaceId,
                threadId,
                imageDigest,
                preferWarmSharedSandbox: allowSharingCandidate(),
              });
              if (next && currentSession(next)) {
                if (![...absent.values()].every(currentSession)) throw error;
                slot = { ...next };
                preparingTargetByTurnId.set(turnId, slot.targetId);
                break;
              }
              noteStartWait(turnId, 'host_places_in_use');
              await waitForCapacitySignal(SLOT_POLL_INTERVAL_MS, preparationSignal);
            }
            continue;
          }
          const lostBeforeContact =
            error instanceof ImagePresenceCancelledBeforeContact && !currentSession(slot);
          if (lostBeforeContact || waitableCapacityRefusalKind(error) !== null) {
            if (lostBeforeContact) {
              requirePreparation();
              absent.clear();
              preparingTargetByTurnId.delete(turnId);
            } else {
              noteStartWait(turnId, 'host_places_in_use');
              await waitForCapacitySignal(SLOT_POLL_INTERVAL_MS, preparationSignal);
            }
            if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) {
              throw new TurnEndedBeforePlacementError({ cause: error });
            }
            slot = await awaitLiveReadyHost(turnId, preparationSignal, {
              pinnedTargetId,
              workspaceId,
              threadId,
              imageDigest,
              preferWarmSharedSandbox: allowSharingCandidate(),
            });
            if (await recheckAuthority()) {
              throw new TurnEndedBeforePlacementError({ cause: error });
            }
            continue;
          }
          throw error;
        }
      }
    };

    const expectedDefaultsDigest = imageEnv.defaults.defaultsDigest;
    const assertConfirmedImage = async (
      candidate: Awaited<ReturnType<WorkerEnvironmentRuntimeEffects['inspectImage']>>
    ): Promise<WorkerStorageLayout | null> => {
      if (
        candidate.imageDigest !== imageDigest ||
        !candidate.environmentDefaults ||
        candidate.environmentDefaults.defaultsDigest !== expectedDefaultsDigest ||
        !candidate.layout
      ) {
        await closeUnplacedAttempt(turn, {
          kind: 'close',
          attemptId,
          terminalCause: 'image_mismatch',
        });
        await safeEndTurn(workspaceId, turnId, {
          outcome: 'failed',
          completedAt: new Date().toISOString(),
          error: {
            code: 'worker_image_mismatch',
            message: 'Host image inspection no longer matches the confirmed Worker environment.',
          },
          requestId: start.requestId,
        });
        return null;
      }
      return candidate.layout;
    };

    // Reuse an inspection only within the exact synchronized session that supplied it.
    const ensureReadyEpochAndImageLayout = async (options?: {
      readonly forceReadyCheck?: boolean;
      readonly excludeTargetIds?: ReadonlySet<string>;
    }): Promise<WorkerStorageLayout | null> => {
      try {
        requirePreparation();
        if (options?.forceReadyCheck || !currentSession(slot)) {
          // This Turn can already have passed its checkpoint. Preserve its place
          // while refreshing capacity, including while it has no target preference.
          slot = await awaitLiveReadyHost(turnId, preparationSignal, {
            pinnedTargetId,
            excludeTargetIds: options?.excludeTargetIds,
            workspaceId,
            threadId,
            imageDigest,
            preferWarmSharedSandbox: allowSharingCandidate(),
          });
          if (await recheckAuthority()) return null;
        }
        const candidate = await whileYieldingPlacement(ensureImageInspected, 'image');
        requirePreparation();
        return await assertConfirmedImage(candidate);
      } catch (error) {
        if (!(error instanceof TurnEndedBeforePlacementError)) await failPreparation(error);
        return null;
      }
    };

    let storageLayout = await ensureReadyEpochAndImageLayout();
    if (!storageLayout) return;

    const credentialEnd = () => credentialEndOf(launchId);
    let sandboxBindingRef = `sbind_${incarnationId}`;
    let sandboxIntegrationBindingRef = `sibind_${incarnationId}`;
    let harnessInstanceId = `hinst_${randomUUID()}`;
    let harnessHandleId = `hnd_${randomUUID()}`;
    let participantId = allocateEntityId('sp');
    let identity = { backendSessionId, packageSnapshotId };
    const now = new Date().toISOString();
    const launchAuthority = {
      workspaceId,
      triggerActor: storedTurn.triggerActor,
      serverAdminTokenId: start.serverAdminTokenId,
      credentialRef: start.credential,
    };
    let environmentPackage: AgentEnvironmentPackage;
    let workerSupply: WorkerSupply;
    let workerContext: WorkerContext;
    // A refused join gets a new attempt identity, never a fresh preparation allowance.
    const readPreparation = async () => {
      requirePreparation();
      const run = {
        workspaceId,
        turn: storedTurn,
        launchId,
        packageSnapshotId,
        requestId: start.requestId,
        authority: launchAuthority,
      };
      const supply = await whileYieldingPlacement(() =>
        waitForRead(
          readWorkerSupply(
            { dataRoot, runtimeConfig, vault },
            run,
            setup,
            imageDefaults,
            preparationSignal
          ),
          preparationSignal
        )
      );
      requirePreparation();
      const context = await whileYieldingPlacement(() =>
        timed('preparation', () =>
          waitForRead(
            prepareWorkerContext(
              {
                dataRoot,
                serverId: slot.deploymentId,
                runtimeConfig,
                trackWork: trackAdmittedContextWork,
              },
              { ...run, input: workerInput, agentId: agent.id },
              preparationSignal
            ),
            preparationSignal
          )
        )
      );
      return { workerSupply: supply, workerContext: context };
    };
    const buildPackage = (createdAt: string) =>
      timed('validation', async () =>
        buildWorkerEnvironmentPackage({
          snapshotId: packageSnapshotId,
          launchId,
          requestId: start.requestId,
          turn: storedTurn,
          inputText: deliveredInputText,
          setup,
          supply: workerSupply,
          imageDigest,
          workSlotRef: place.workSlotRef,
          source,
          context: workerContext.workspaceInput,
          now: createdAt,
        })
      );
    try {
      ({ workerSupply, workerContext } = await readPreparation());
      environmentPackage = await buildPackage(now);
    } catch (error) {
      if (expired()) return failPreparation(error);
      if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'package_build_failed',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: error instanceof OperationError ? error.code : 'worker_package_invalid',
          message: errorMessageOf(error, 'Worker environment package could not be constructed.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    // 4b. Enter Workspace exclusion (B1), resolve target inside it, and durably persist what the Worker
    //     gets to read and the redacted AEP snapshot off-Main inside the file worker (A4). Fail closed before launch on error (A3).

    const savePackage = (createdAt: string) =>
      inWorkspace(
        dataRoot,
        workspaceId,
        async () => {
          const wsTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: preparationSignal,
          });
          selection.generation = wsTarget.generation;
          await workerContext.keep();
          await recordAgentEnvironmentPackageSnapshotOffMain(
            { workspaceId, databasePath: wsTarget.dbPath },
            { environmentPackage, createdAt },
            preparationSignal
          );
        },
        preparationSignal
      );
    try {
      await savePackage(now);
      if (selection.generation === undefined)
        throw new Error('Worker package has no selected Workspace.');
    } catch (error) {
      if (expired()) return failPreparation(error);
      if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
      logRedactedErrorCause('worker_aep_snapshot_write_failed', error, {
        workspaceId,
        turnId,
        launchId,
        packageSnapshotId,
      });
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'aep_snapshot_write_failed',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'worker_package_snapshot_failed',
          message: errorMessageOf(
            error,
            'Worker environment package snapshot could not be persisted.'
          ),
        },
        requestId: start.requestId,
      });
      return;
    }

    // 4c. The Host must be able to look for the secrets of earlier Workers whose files are still in the
    //     directory. Decide that now, so that no Worker works for files that nobody can publish.
    let earlierSecrets: readonly string[] = [];
    try {
      if (place.storage)
        earlierSecrets = await waitForRead(
          readEarlierSecrets(
            { dataRoot, vault },
            { workspaceId, storageRef: place.storage.storageRef, workSlot: place.workSlotRef },
            storedTurn.triggerActor.kind === 'automation' ? 'Automation' : 'Task',
            preparationSignal
          ),
          preparationSignal
        );
    } catch (error) {
      if (expired()) return failPreparation(error);
      if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
      logRedactedErrorCause('worker_directory_closed', error, { workspaceId, turnId, launchId });
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId,
        terminalCause: 'work_place_refused',
      });
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: error instanceof OperationError ? error.code : 'worker_storage_unavailable',
          message: errorMessageOf(error, 'The directory of this Thread could not be checked.'),
        },
        requestId: start.requestId,
      });
      return;
    }

    if (await closeIfTurnAlreadyEnded()) return;

    if (expired()) return failPreparation(timer.reason);
    // 5. Begin checkpoint + reserve Volume and Sandbox(Allocating) atomically in nanohost.sqlite.
    await beginWorkerCheckpointOffMain(
      dataRoot,
      {
        workspaceId,
        threadId,
        turnId,
        goalId: null,
        taskId: null,
        requestId: start.requestId,
        requestInputHash: sha256Text(inputText),
        iteration: 0,
        contextDigest: null,
        diagnosticsSummary: null,
        timestamp: now,
      },
      preparationSignal
    ).catch(() => {});
    if (expired()) return failPreparation(timer.reason);

    /** What the Sandbox is made from, next to the storage that its reservation chooses. */
    let sandboxSetup = {
      imageDigest,
      policyIntent: workerSupply.policy.intent,
      credentialBindings: workerSupply.secretFiles,
    };
    const candidateManifest: SandboxStaticManifest = {
      workspaceId,
      dbGeneration: selection.generation,
      imageDigest,
      environmentClass: 'default',
      layoutDigest: workerStorageLayoutDigest(storageLayout),
      targets: storageLayout.targets.map(({ target }) => ({
        target,
        volumeRef: target,
        active: true,
        initialized: true,
      })),
      ownerUid: storageLayout.uid,
      ownerGid: storageLayout.gid,
      workingDirectory: storageLayout.workingDirectory,
      platformOs: storageLayout.platform.os,
      platformArchitecture: storageLayout.platform.architecture,
      policyIntent: workerSupply.policy.intent,
      createCredentialBindings: workerSupply.secretFiles,
    };
    const candidateCompatibilityKey = computeSandboxCompatibilityKeyV2(candidateManifest);
    let launchSpecDigest = `sha256:${sha256CanonicalJson({
      agentId: agent.id,
      adapterId: adapterKind,
      imageDigest,
      workSlotRef: place.workSlotRef,
      packageSnapshotId,
    })}`;
    const candidateAdmission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId,
      turnId,
      triggerActor: storedTurn.triggerActor,
      serverAdminTokenId: start.serverAdminTokenId,
      credentialRef: start.credential,
    };
    let candidateContext: OpenSharingWorkerContext = {
      participantId,
      workspaceId,
      threadId,
      turnId,
      attemptId,
      launchId,
      agentId: agent.id,
      packageSnapshotId,
      admission: candidateAdmission,
      environmentPackage,
    };
    const nameCreate = (storage: WorkerStorageCarriage) =>
      deriveTurnSandboxCreate(identity, attemptId, { ...sandboxSetup, storage }).requestId;

    /**
     * The files of a storage come from every Thread that worked in it. So new work gets them only while
     * its person and its Agent may read each of these Threads, as a person who chooses the storage must.
     */
    const authorizeContributors = async (contributors: readonly WorkerStorageContributor[]) => {
      const others = contributors.map((one) => one.threadId).filter((id) => id !== threadId);
      if (others.length > 0) {
        const { caller } = await waitForRead(
          readerOf(
            { dataRoot, runtimeConfig },
            {
              workspaceId,
              turn: storedTurn,
              agentId: agent.id,
              launchId,
              packageSnapshotId,
              requestId: start.requestId,
              authority: launchAuthority,
            }
          ),
          preparationSignal
        );
        const { visibleThreadIds } = await readWorkerEnvironmentAudienceAndWorkOffMain(dataRoot, {
          workspaceId,
          caller,
          threadIds: others,
          turnIds: [],
          signal: preparationSignal,
        });
        if (!others.every((id) => visibleThreadIds.includes(id)))
          throw place.resume ? conversationStorageUnavailable() : chosenStorageUnavailable();
      }
      return {
        authorizedContributorRefs: contributors.map((one) => one.contributorRef),
        proof: null,
      };
    };

    let backendSessionState:
      | 'none'
      | 'materializing'
      | 'materialized'
      | 'launching'
      | 'cleanup-pending'
      | 'physical-cleaned'
      | 'cleaned' = 'none';

    let binding!: WorkerStorageBinding;
    let joinedSandbox: LiveSharedSandbox | null = null;
    let liveSandbox!: LiveSharedSandbox;
    let creatorSharing: Awaited<ReturnType<typeof evaluateCreatorSharingEnvelope>> = null;
    let effectiveMaxActiveTurns = 1;
    let sandboxCreateAdmitted = false;
    /** True only after the Host proved this Sandbox was created, so the ending may name its package. */
    let sandboxPlaced = false;
    /** True once `session.open` was sent (unless explicitly refused before opening). */
    let sessionOpenSent = false;
    /** True while a sent `session.open` still needs a `session.close` attempt on exit. */
    let sessionNeedsClose = false;
    let memberCloseProved = false;
    let participantJoined = false;
    let waitedInStep5a = false;

    const packageCanShare = jobCanShare && !isRestrictedPlacement(environmentPackage);
    const allowSharingForPackage = () =>
      packageCanShare && sharingAllowedByRuntimeConfig(runtimeConfig);

    /**
     * Releases a stored joiner participant that was rejected before T1 (same-tick race, pre-T1
     * parity drift, own-Turn refusal, or post-join contributor refusal). If this joiner is the
     * last active member in the Sandbox, drives whole-Sandbox stop so no empty Sandbox lingers.
     * Never awaits `stopWholeLiveSandbox` while its own promise is still in `closingPromises` or
     * `joiningPromises`. Only a confirmed release or exact absence permits replacement.
     */
    const releaseRefusedJoiner = async (
      target: LiveSharedSandbox,
      rejectedParticipantId: string,
      membership: 'active' | 'inactive' | 'uncertain'
    ): Promise<boolean> => {
      refusedJoinerTurnIds.add(turnId);
      if (membership === 'active') {
        target.activeTurnIds.delete(turnId);
      }
      const isLast = target.activeTurnIds.size === 0 && !target.wholeStopping;
      if (isLast) {
        target.wholeStopping = true;
        target.ready = false;
        return stopWholeLiveSandbox(target, { excludeAttemptId: attemptId });
      }
      const closeWork = (async () => {
        const preT1CloseRef = `pre-t1:${rejectedParticipantId}:${attemptId}`;
        try {
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'close-participant',
              sandboxRuntimeId: target.sandboxRuntimeId,
              participantId: rejectedParticipantId,
              closeRef: preT1CloseRef,
              closeDeadlineAt: new Date(Date.now() + STOP_DEADLINE_MS).toISOString(),
            },
            shutdown
          );
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'dispose-participant',
              sandboxRuntimeId: target.sandboxRuntimeId,
              participantId: rejectedParticipantId,
              closeRef: preT1CloseRef,
              proof: { kind: 'never-sent-pre-t1' },
            },
            shutdown
          );
        } catch (error) {
          // This close is ordered after the uncertain join on the same storage worker.
          // A missing Sandbox or any other failure is not proof of participant absence.
          if (
            membership === 'uncertain' &&
            error instanceof OperationError &&
            error.code === 'not_found' &&
            error.storageCheck === 'participant-close-missing'
          ) {
            target.storedOpenParticipants.delete(rejectedParticipantId);
            target.knownParticipants.delete(rejectedParticipantId);
            return true;
          }
          // Escalate only after removing this close from closingPromises.
          if (target.activeTurnIds.size === 0 && !target.wholeStopping) return false;
          if (!target.wholeStopping) {
            target.draining = true;
            target.ready = false;
            await commitSandboxDrain({
              sandboxRuntimeId: target.sandboxRuntimeId,
              workspaceId,
              reason: 'member-stop-unproved',
              triggerParticipantId: rejectedParticipantId,
            });
          }
          if (!shutdown.aborted) {
            logRedactedErrorCause('worker_refused_joiner_dispose_failed', error, {
              workspaceId,
              turnId,
              sandboxRuntimeId: target.sandboxRuntimeId,
              participantId: rejectedParticipantId,
            });
          }
          return false;
        }
        target.storedOpenParticipants.delete(rejectedParticipantId);
        target.knownParticipants.delete(rejectedParticipantId);
        target.disposedParticipantCount += 1;
        return true;
      })();
      target.closingPromises.add(closeWork);
      const released = await closeWork.finally(() => target.closingPromises.delete(closeWork));
      if (!released && target.activeTurnIds.size === 0 && !target.wholeStopping) {
        target.wholeStopping = true;
        target.ready = false;
        return stopWholeLiveSandbox(target, { excludeAttemptId: attemptId });
      }
      return released;
    };

    /**
     * Replaces an unsubmitted pre-T1 attempt after a committed `join-participant` was disposed on
     * another Sandbox, so each Sandbox launch retains a globally unique `(attemptId, launchId,
     * packageSnapshotId)` without ever reusing `original_launch_ref`.
     */
    const replacePreT1AttemptForFallback = async (released: boolean): Promise<boolean> => {
      if (!released) {
        throw new OperationError(
          'recovery_required',
          'Release of the previous Sandbox reservation could not be confirmed.',
          409
        );
      }
      const nextAttemptId = allocateEntityId('attempt');
      const nextLaunchId = allocateEntityId('launch');
      const nextPackageSnapshotId = `aep_${randomUUID()}`;
      try {
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'replace-pre-t1',
            attemptId,
            nextAttemptId,
            nextLaunchId,
            nextPackageSnapshotId,
          },
          preparationSignal
        );
        attemptId = nextAttemptId;
        progress.attemptId = nextAttemptId;
        launchId = nextLaunchId;
        packageSnapshotId = nextPackageSnapshotId;
        deliveredInputText = submittedInput(workerInput, { launchId, leaseId: attemptId });
        ({ workerSupply, workerContext } = await readPreparation());
        const replacedAt = new Date().toISOString();
        environmentPackage = await buildPackage(replacedAt);
        await savePackage(replacedAt);
        sandboxSetup = {
          imageDigest,
          policyIntent: workerSupply.policy.intent,
          credentialBindings: workerSupply.secretFiles,
        };
        identity = { backendSessionId, packageSnapshotId };
        launchSpecDigest = `sha256:${sha256CanonicalJson({
          agentId: agent.id,
          adapterId: adapterKind,
          imageDigest,
          workSlotRef: place.workSlotRef,
          packageSnapshotId,
        })}`;
        candidateContext = {
          participantId,
          workspaceId,
          threadId,
          turnId,
          attemptId,
          launchId,
          agentId: agent.id,
          packageSnapshotId,
          admission: candidateAdmission,
          environmentPackage,
        };
        sandboxOfJob.set(turnId, {
          selection,
          sandboxRuntimeId: incarnationId,
          launchId,
          placement: placementController,
          progress,
        });
        return true;
      } catch (error) {
        if (expired()) {
          await failPreparation(error);
          return false;
        }
        if (!shutdown.aborted) {
          logRedactedErrorCause('worker_pre_t1_attempt_replace_failed', error, {
            workspaceId,
            turnId,
            attemptId,
          });
        }
        await closeUnplacedAttempt(turn, {
          kind: 'close',
          attemptId,
          terminalCause: 'worker_placement_unavailable',
        });
        await safeEndTurn(workspaceId, turnId, {
          outcome: 'failed',
          completedAt: new Date().toISOString(),
          error: {
            code: 'worker_placement_unavailable',
            message: 'Worker placement could not be reassigned cleanly. Try again.',
          },
          requestId: start.requestId,
        });
        return false;
      }
    };

    // 5a. If sharing is allowed for this package (A-VLT-21 closed value-secret check passed),
    //     coalesce briefly with any compatible allocating Sandbox in this Workspace and attempt
    //     to join an open accepting Sandbox with identical static & live reach before allocating
    //     a new Sandbox (A-SBX-14, A-SBX-18).
    if (allowSharingForPackage()) {
      const allocatingDeadline = deadlineFromTimeoutMs(
        Math.min(remaining(), ALLOCATING_JOIN_WAIT_MS)
      );
      const coalescingAbort = new AbortController();
      const endCoalescingEpochWatch = hosts.watchEpochEnd(slot.targetId, slot.physicalEpoch, () => {
        coalescingAbort.abort();
      });
      const coalescingSignal = AbortSignal.any([preparationSignal, coalescingAbort.signal]);
      let notedCoalescePlaceWait = false;
      try {
        for (const candidate of [...liveSandboxes.values()]) {
          const remaining = remainingTimeMs(allocatingDeadline);
          if (remaining <= 0 || coalescingSignal.aborted) break;
          if (
            candidate.runtimeTargetId === slot.targetId &&
            candidate.workspaceId === workspaceId &&
            candidate.sandboxCompatibilityKey === candidateCompatibilityKey &&
            !candidate.ready &&
            !candidate.draining &&
            !candidate.fenced &&
            !candidate.wholeStopping &&
            hasLiveSandboxPlaceForJoin(candidate, runtimeConfig) &&
            (place.storage === null || place.storage.storageRef === candidate.storageRef)
          ) {
            waitedInStep5a = true;
            if (!notedCoalescePlaceWait) {
              const capAtCoalesce = await readNanoHostCapacityProjectionOffMain(
                dataRoot,
                slot.targetId,
                { signal: coalescingSignal }
              ).catch(() => null);
              if (
                capAtCoalesce !== null &&
                (capAtCoalesce.occupiedSlots >= capAtCoalesce.slotCount ||
                  !capAtCoalesce.hasHeadroom)
              ) {
                notedCoalescePlaceWait = true;
                noteStartWait(turnId, 'host_places_in_use');
              }
            }
            await Promise.race([candidate.becameReady.promise, delay(remaining, coalescingSignal)]);
          }
        }
      } finally {
        endCoalescingEpochWatch();
        if (notedCoalescePlaceWait) {
          clearActiveWaitReason(turnId, 'host_places_in_use');
        }
      }
      if (await closeIfTurnAlreadyEnded()) return;

      if (currentSession(slot) && !preparationSignal.aborted) {
        const selectedStorageRevision =
          start.storageChoice?.kind === 'selected' ? place.storage?.expectedRevision : undefined;
        let storageRevisionStale = false;
        // Scan open shared Sandboxes; retry once on a transient membership-revision conflict
        // rather than immediately falling through to a full-Host slot wait.
        for (
          let joinScanAttempt = 0;
          joinScanAttempt < 2 && !joinedSandbox && !storageRevisionStale;
          joinScanAttempt += 1
        ) {
          let sawRevisionConflict = false;
          const openSandboxes = await listOpenExecutionSandboxesOffMain(
            dataRoot,
            preparationSignal
          ).catch(() => [] as readonly OpenExecutionSandboxSummary[]);
          const openById = new Map(openSandboxes.map((s) => [s.sandboxRuntimeId, s]));
          for (const candidate of [...liveSandboxes.values()]) {
            if (
              !candidate.ready ||
              candidate.draining ||
              candidate.fenced ||
              candidate.wholeStopping ||
              candidate.runtimeTargetId !== slot.targetId ||
              candidate.workspaceId !== workspaceId ||
              candidate.imageDigest !== imageDigest ||
              !hasLiveSandboxPlaceForJoin(candidate, runtimeConfig)
            ) {
              continue;
            }
            if (place.storage !== null && place.storage.storageRef !== candidate.storageRef) {
              continue;
            }
            if (
              [...candidate.storedOpenParticipants.values()].some((w) => w.threadId === threadId)
            ) {
              continue;
            }
            const storedSandbox = openById.get(candidate.sandboxRuntimeId);
            if (!storedSandbox) continue;
            if (
              storedSandbox.participants.some(
                (p) => p.state !== 'disposed' && p.workSlotRef === place.workSlotRef
              )
            ) {
              continue;
            }

            // Fresh participant, Harness instance, and handle IDs per join attempt so a refused
            // join NEVER collides with a subsequent join or creator Sandbox allocation.
            const joinParticipantId = allocateEntityId('sp');
            const joinHarnessInstanceId = `hinst_${randomUUID()}`;
            const joinHarnessHandleId = `hnd_${randomUUID()}`;
            const joinCandidateContext: OpenSharingWorkerContext = {
              ...candidateContext,
              participantId: joinParticipantId,
            };

            const admission = await waitForRead(
              evaluateSandboxSharingAdmission({
                owner: { dataRoot, runtimeConfig },
                candidate: joinCandidateContext,
                candidateManifest,
                sandbox: storedSandbox,
                sandboxManifest: candidate.staticManifest,
                openResidents: [...candidate.storedOpenParticipants.values()],
              }),
              preparationSignal
            ).catch((error: unknown) => {
              if (preparationSignal.aborted) return null;
              throw error;
            });
            if (!admission) break;
            if (admission.decision !== 'admit') continue;
            await waitForArchive(preparationSignal).catch(() => undefined);
            if (
              !currentSession(slot) ||
              preparationSignal.aborted ||
              expired() ||
              !candidate.ready ||
              candidate.draining ||
              candidate.wholeStopping
            )
              break;

            // Commit atomic join-participant FIRST (without writing worker_backend_sessions or
            // worker_storage_contributors yet) so any refusal falls back cleanly with zero residue.
            let joinAcceptedInProcess = false;
            let needsPostJoinRelease = false;
            const joinAttemptWork = (async () => {
              candidate.joiningParticipantIds.add(joinParticipantId);
              candidate.knownParticipants.set(joinParticipantId, joinCandidateContext);
              try {
                await mutateExecutionSandboxLifecycleOffMain(
                  dataRoot,
                  {
                    kind: 'join-participant',
                    sandboxRuntimeId: candidate.sandboxRuntimeId,
                    sandboxBindingRef: candidate.sandboxBindingRef,
                    workspaceId,
                    threadId,
                    turnId,
                    attemptId,
                    launchId,
                    agentId: agent.id,
                    principalId: contributorUserId,
                    adapterId: adapterKind,
                    adapterVersion: agent.runtime.version ?? '1.0.0',
                    runtimeFamily: agent.runtime.kind,
                    imageDigest,
                    storageRef: candidate.storageRef,
                    attachmentGeneration: candidate.attachmentGeneration,
                    ...(selectedStorageRevision !== undefined
                      ? { expectedStorageRevision: selectedStorageRevision }
                      : {}),
                    workSlotRef: place.workSlotRef,
                    harnessInstanceId: joinHarnessInstanceId,
                    harnessHandleId: joinHarnessHandleId,
                    participantId: joinParticipantId,
                    sharing: {
                      expectedMembershipRevision: storedSandbox.membershipRevision,
                      expectedCompatibilityKey: candidate.sandboxCompatibilityKey,
                      sharingGroup: admission.sharingGroup,
                      exposureDigest: admission.exposureDigest,
                      exposureVersion: admission.exposureVersion,
                      launchSpecDigest,
                    },
                  },
                  preparationSignal
                );
              } catch (error) {
                candidate.joiningParticipantIds.delete(joinParticipantId);
                if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
                  // A running Sandbox is not picked up by orphan reconciliation. Keep the
                  // possible member visible to resident calls until its own close settles.
                  candidate.storedOpenParticipants.set(joinParticipantId, joinCandidateContext);
                  return error;
                }
                candidate.knownParticipants.delete(joinParticipantId);
                if (error instanceof OperationError && error.code === 'revision_conflict') {
                  sawRevisionConflict = true;
                } else if (
                  error instanceof OperationError &&
                  error.code === 'worker_storage_conflict' &&
                  selectedStorageRevision !== undefined
                ) {
                  storageRevisionStale = true;
                }
                return;
              }

              // Same synchronous tick as entering `storedOpenParticipants` / `activeTurnIds`:
              // verify this Sandbox is still the registered, ready, non-stopping incarnation.
              candidate.joiningParticipantIds.delete(joinParticipantId);
              candidate.storedOpenParticipants.set(joinParticipantId, joinCandidateContext);
              const stillAcceptingInProcess =
                !expired() &&
                currentSession(slot) &&
                liveSandboxes.get(candidate.sandboxRuntimeId) === candidate &&
                candidate.ready &&
                !candidate.wholeStopping &&
                !candidate.draining &&
                !candidate.fenced &&
                hasSandboxPlaceForJoin({
                  sandboxMaxActiveTurns: candidate.maxActiveTurns,
                  configuredMaxActiveTurns:
                    configuredMaxActiveTurnsFromRuntimeConfig(runtimeConfig),
                  occupiedPlaces: candidate.activeTurnIds.size,
                });
              if (!stillAcceptingInProcess) {
                needsPostJoinRelease = true;
                return;
              }
              candidate.activeTurnIds.add(turnId);
              joinAcceptedInProcess = true;
            })();
            candidate.joiningPromises.add(joinAttemptWork);
            const uncertainJoin = await joinAttemptWork.finally(() =>
              candidate.joiningPromises.delete(joinAttemptWork)
            );
            if (uncertainJoin) {
              await releaseRefusedJoiner(candidate, joinParticipantId, 'uncertain');
              if (expired() || untilStopped.aborted) return failPreparation(uncertainJoin);
              throw uncertainJoin;
            }
            if (needsPostJoinRelease) {
              waitedInStep5a = true;
              const released = await releaseRefusedJoiner(candidate, joinParticipantId, 'inactive');
              if (expired() || untilStopped.aborted) return failPreparation(timer.reason);
              if (!(await replacePreT1AttemptForFallback(released))) return;
              continue;
            }
            if (!joinAcceptedInProcess) {
              waitedInStep5a = true;
              if (storageRevisionStale) break;
              continue;
            }

            // Post-join / pre-T1 live TOCTOU recheck BEFORE admitting contributor, writing backend
            // session, importing files, opening a session, or delivering bearer tokens.
            let preT1ParityAllowed = false;
            try {
              const storedFence = await waitForRead(
                readSandboxTokenFenceOffMain(dataRoot, candidate.sandboxRuntimeId),
                preparationSignal
              );
              const parity = await waitForRead(
                evaluateSharedSandboxCallParity({
                  owner: { dataRoot, runtimeConfig },
                  sandboxRuntimeId: candidate.sandboxRuntimeId,
                  initialExposure: candidate.initialExposure,
                  storedState: storedFence,
                  openWorkers: workersForStoredOpenParticipants(
                    candidate,
                    storedFence.openParticipants
                  ),
                }),
                preparationSignal
              );
              preT1ParityAllowed = parity.allowed;
            } catch {
              preT1ParityAllowed = false;
            }
            const preT1Permission = await awaitLaunchPermission(
              preparationSignal,
              Math.min(remaining(), HELD_PLACE_AUTHORITY_RETRY_BUDGET_MS),
              timer
            );
            let preT1Readable = true;
            if (preT1Permission.kind === 'allowed' && preT1ParityAllowed) {
              try {
                await waitForRead(workerContext.assertReadable(), preparationSignal);
              } catch {
                preT1Readable = false;
              }
            }
            // A candidate mismatch may use another place. A settled Turn decision may not.
            // Capture it before disposal can consume the last part of the allowance.
            const turnRefused =
              !expired() &&
              (preT1Permission.kind === 'refused' ||
                preT1Permission.kind === 'unavailable' ||
                (!preT1Readable && !preparationSignal.aborted));
            const closed =
              !turnRefused && !interruptRequested.has(turnId) && (await isTurnClosed());
            const preT1TurnEnded = closed || interruptRequested.has(turnId);
            if (
              expired() ||
              !currentSession(slot) ||
              !preT1ParityAllowed ||
              preT1Permission.kind !== 'allowed' ||
              !preT1Readable ||
              preT1TurnEnded
            ) {
              waitedInStep5a = true;
              const released = await releaseRefusedJoiner(candidate, joinParticipantId, 'active');
              if (preT1TurnEnded) {
                await closeIfTurnAlreadyEnded(closed);
                return;
              }
              if (turnRefused) {
                const unavailable = preT1Permission.kind === 'unavailable';
                await closeUnplacedAttempt(turn, {
                  kind: 'close',
                  attemptId,
                  terminalCause: unavailable
                    ? 'authority_unavailable'
                    : preT1Permission.kind === 'refused'
                      ? 'authority_denied'
                      : 'work_place_refused',
                  ...(unavailable || storedTurn.triggerActor.kind === 'automation'
                    ? {}
                    : {
                        admissionStatus: 'denied' as const,
                        denialReason: 'authority-denied' as const,
                      }),
                });
                await safeEndTurn(workspaceId, turnId, {
                  outcome: 'failed',
                  completedAt: new Date().toISOString(),
                  error: unavailable
                    ? {
                        code: 'operation_unavailable',
                        message: 'Core could not verify current access for this Turn. Try again.',
                      }
                    : preT1Permission.kind === 'refused'
                      ? preT1Permission.refusal
                      : {
                          code: 'access_denied',
                          message:
                            'Access to the work of this Turn changed before the Worker started.',
                        },
                  requestId: start.requestId,
                });
                return;
              }
              if (expired() || untilStopped.aborted) return failPreparation(timer.reason);
              // Parity drifted between join and start while candidate itself remains authorized:
              // obtain a fresh attempt/launch and fall through to another shared Sandbox or a
              // separate Sandbox of its own.
              if (!(await replacePreT1AttemptForFallback(released))) return;
              continue;
            }

            // Only admit contributor to the shared Volume AFTER join + pre-T1 are confirmed so a
            // refused join never leaves a stale contributor entry on a storage it never used.
            let admittedBinding: WorkerStorageBinding;
            try {
              admittedBinding = await admitWorkerStorageContributor(
                { dataRoot },
                {
                  storageRef: candidate.storageRef,
                  preparation,
                  workspaceId,
                  layout: storageLayout,
                  responsibleUserId: contributorUserId,
                  threadId,
                  purpose: place.storage?.purpose ?? 'work',
                  ...(selectedStorageRevision !== undefined
                    ? { expectedRevision: selectedStorageRevision }
                    : {}),
                  ...(place.storage?.reuseWorkSlotRef
                    ? { reuseWorkSlotRef: place.storage.reuseWorkSlotRef }
                    : {}),
                  ...(place.storage?.adjudicatedThreadIds
                    ? { adjudicatedThreadIds: place.storage.adjudicatedThreadIds }
                    : {}),
                  authorizeContributors,
                }
              );
            } catch (error) {
              waitedInStep5a = true;
              // Another candidate cannot satisfy a selected revision that is already stale.
              const refusal =
                selectedStorageRevision !== undefined &&
                error instanceof WorkerStorageBindingError &&
                error.code === 'revision_conflict' &&
                !expired() &&
                !untilStopped.aborted
                  ? chosenStorageUnavailable()
                  : null;
              const released = await releaseRefusedJoiner(candidate, joinParticipantId, 'active');
              if (refusal) return refuseWorkPlace(refusal);
              if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') {
                if (interruptRequested.has(turnId) && (await closeIfTurnAlreadyEnded())) return;
                throw new OperationError(
                  'recovery_required',
                  'Worker storage admission could not be confirmed.',
                  409,
                  { cause: error }
                );
              }
              if (expired() || untilStopped.aborted) return failPreparation(error);
              if (!(await replacePreT1AttemptForFallback(released))) return;
              continue;
            }

            // Successfully joined an existing open shared Sandbox!
            participantId = joinParticipantId;
            harnessInstanceId = joinHarnessInstanceId;
            harnessHandleId = joinHarnessHandleId;
            backendSessionId = candidate.sandboxRuntimeId;
            incarnationId = candidate.sandboxRuntimeId;
            sandboxBindingRef = candidate.sandboxBindingRef;
            sandboxIntegrationBindingRef = candidate.sandboxIntegrationBindingRef;
            identity = { backendSessionId, packageSnapshotId };
            binding = admittedBinding;
            joinedSandbox = candidate;
            liveSandbox = candidate;
            candidate.allLaunchIds.add(launchId);
            effectiveMaxActiveTurns = candidate.maxActiveTurns;
            sandboxCreateAdmitted = true;
            sandboxPlaced = true;
            participantJoined = true;
            sandboxOfJob.set(turnId, {
              selection,
              sandboxRuntimeId: incarnationId,
              launchId,
              placement: placementController,
              progress,
            });
            break;
          }
          if (!sawRevisionConflict) break;
        }
      }
    }

    // 5b. Separate Sandbox path (creator): if no open Sandbox admitted this Turn, refresh live Host
    //     readiness & slot capacity (so we never allocate against a stale Host epoch after 5a), and
    //     allocate a new Sandbox with v2 compatibility key and configured cap.
    if (!joinedSandbox) {
      if (place.attachedSandboxBindingRef) {
        try {
          place = await selectPlace(false, preparationSignal);
          if (place.runtimeTargetId !== pinnedTargetId) {
            throw new OperationError(
              'worker_storage_unavailable',
              'The target of the selected storage changed.',
              409
            );
          }
          clearActiveWaitReason(turnId, 'earlier_worker_ending');
          assertSourceFitsFiles(source, place.cursor, place);
        } catch (error) {
          clearActiveWaitReason(turnId, 'earlier_worker_ending');
          if (expired()) return failPreparation(timer.reason);
          if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
          return refuseWorkPlace(error);
        }
      }
      let creatorSharingEvaluated = false;
      let creatorSharingEnvelope: Awaited<ReturnType<typeof evaluateCreatorSharingEnvelope>> = null;

      const creatorLayout = await ensureReadyEpochAndImageLayout({
        forceReadyCheck: waitedInStep5a,
      });
      if (!creatorLayout) return;
      storageLayout = creatorLayout;

      let cachedStorageOnHost: {
        readonly session: NanoHostLiveReadiness;
        readonly storageRef: string;
        readonly attachmentGeneration: number;
        readonly onHost: WorkerStorageOnHost;
      } | null = null;
      let creatorManifest: SandboxStaticManifest = candidateManifest;
      let creatorCompatibilityKey = candidateCompatibilityKey;
      const saturatedTargetIds = new Set<string>();
      for (;;) {
        if (allowSharingForPackage()) {
          if (!creatorSharingEvaluated) {
            try {
              requirePreparation();
              creatorSharingEnvelope = await waitForRead(
                evaluateCreatorSharingEnvelope({
                  owner: { dataRoot, runtimeConfig },
                  creator: candidateContext,
                }),
                preparationSignal
              );
              creatorSharingEvaluated = true;
            } catch (error) {
              if (preparationSignal.aborted || expired()) return failPreparation(error);
              throw error;
            }
          }
          creatorSharing = creatorSharingEnvelope;
        } else {
          creatorSharing = null;
        }
        effectiveMaxActiveTurns = creatorSandboxMaxActiveTurns({
          allowSharing: Boolean(creatorSharing),
          runtimeConfig,
        });
        creatorManifest = {
          workspaceId,
          dbGeneration: selection.generation,
          imageDigest,
          environmentClass: 'default',
          layoutDigest: workerStorageLayoutDigest(storageLayout),
          targets: storageLayout.targets.map(({ target }) => ({
            target,
            volumeRef: target,
            active: true,
            initialized: true,
          })),
          ownerUid: storageLayout.uid,
          ownerGid: storageLayout.gid,
          workingDirectory: storageLayout.workingDirectory,
          platformOs: storageLayout.platform.os,
          platformArchitecture: storageLayout.platform.architecture,
          policyIntent: workerSupply.policy.intent,
          createCredentialBindings: workerSupply.secretFiles,
        };
        creatorCompatibilityKey = computeSandboxCompatibilityKeyV2(creatorManifest);
        progress.deadlineAt = Date.now() + ALLOC_DEADLINE_MS;
        const sandboxAllocation = {
          sandboxRuntimeId: incarnationId,
          sandboxBindingRef,
          sandboxIntegrationBindingRef,
          sandboxCompatibilityKey: creatorCompatibilityKey,
          originPhysicalEpoch: slot.physicalEpoch,
          imageDigest,
          requestCreate: nameCreate,
          allocDeadlineAt: new Date(progress.deadlineAt).toISOString(),
          maxActiveTurns: effectiveMaxActiveTurns,
        };

        const beforePublish = <T>(commit: () => Promise<T>): Promise<T> =>
          withSandboxReserveLock(preparationSignal, async () => {
            requirePreparation();
            if (!currentSession(slot)) throw new PreparationSessionChanged();
            // A possible join never entitles a younger Turn to the last place.
            if (!firstForNewSandbox(turnId, false, slot.targetId)) {
              if (!firstForNewSandbox(turnId, true, slot.targetId))
                throw new RetryableSandboxSlotUnavailableError();
              const cap = await readNanoHostCapacityProjectionOffMain(dataRoot, slot.targetId, {
                signal: preparationSignal,
              });
              if (cap.slotCount - cap.occupiedSlots < preparingTurnIds.size) {
                throw new RetryableSandboxSlotUnavailableError();
              }
            }
            requirePreparation();
            if (!currentSession(slot)) throw new PreparationSessionChanged();
            return commit();
          });

        try {
          // An archive of one Workspace must not hold the reservation lock of every Workspace.
          await waitForArchive(preparationSignal);
          const reservation = {
            preparation,
            runtimeTargetId: slot.targetId,
            workspaceId,
            layout: storageLayout,
            responsibleUserId: contributorUserId,
            threadId,
            launchId,
            sandboxBindingRef,
            authorizeContributors,
            sandboxAllocation,
            beforePublish,
          };
          binding = place.storage
            ? await reserveWorkerStorageAttachment(
                { dataRoot },
                {
                  ...reservation,
                  ...place.storage,
                  inspect: async (stored) => {
                    requirePreparation();
                    const chosen = slot;
                    if (!currentSession(chosen)) throw new PreparationSessionChanged();
                    if (
                      cachedStorageOnHost !== null &&
                      sameSession(cachedStorageOnHost.session, chosen) &&
                      cachedStorageOnHost.storageRef === stored.storageRef &&
                      cachedStorageOnHost.attachmentGeneration === stored.attachmentGeneration
                    ) {
                      return cachedStorageOnHost.onHost;
                    }
                    const storageLimit = deadlineFromTimeoutMs(STORAGE_ANSWER_MS);
                    const deadline =
                      storageLimit.deadlineMs < preparationDeadline.deadlineMs
                        ? storageLimit
                        : preparationDeadline;
                    const signal = AbortSignal.any([
                      preparationSignal,
                      AbortSignal.timeout(Math.ceil(remainingTimeMs(deadline))),
                    ]);
                    const onHost = await whileYieldingPlacement(() =>
                      inspectWorkerStorageForReuse(
                        stored,
                        (input) =>
                          runtimeEffects.inspectStorage({
                            ...input,
                            preparationDeadline: deadline,
                          }),
                        {
                          requestId: `${attemptId}:${randomUUID()}`,
                          authorize: () => !signal.aborted && currentSession(chosen),
                          signal,
                        }
                      )
                    );
                    requirePreparation();
                    signal.throwIfAborted();
                    if (!currentSession(chosen)) throw new PreparationSessionChanged();
                    cachedStorageOnHost = {
                      session: chosen,
                      storageRef: stored.storageRef,
                      attachmentGeneration: stored.attachmentGeneration,
                      onHost,
                    };
                    return onHost;
                  },
                }
              )
            : await createAndReserveWorkerStorageAttachment(
                { dataRoot },
                { ...reservation, deploymentId: slot.deploymentId, purpose: 'work' }
              );
          break;
        } catch (error) {
          if (shutdown.aborted) return;
          if (await closeIfTurnAlreadyEnded()) return;
          if (error instanceof ControlStoreWorkerError && error.commit === 'unknown') throw error;
          if (expired()) return failPreparation(error);
          if (error instanceof PreparationSessionChanged) {
            progress.deadlineAt = null;
            const refreshed = await ensureReadyEpochAndImageLayout({ forceReadyCheck: true });
            if (!refreshed) return;
            storageLayout = refreshed;
            continue;
          }
          if (
            error instanceof RetryableSandboxSlotUnavailableError ||
            waitableCapacityRefusalKind(error) !== null
          ) {
            progress.deadlineAt = null;
            if (!pinnedTargetId && listReadyHosts().length > 1) {
              saturatedTargetIds.add(slot.targetId);
              const alternative = await selectReadyTargetForTurn(turnId, preparationSignal, {
                excludeTargetIds: saturatedTargetIds,
                workspaceId,
                threadId,
                imageDigest,
                preferWarmSharedSandbox: allowSharingCandidate(),
              });
              if (alternative && alternative.targetId !== slot.targetId) {
                const refreshedLayout = await ensureReadyEpochAndImageLayout({
                  forceReadyCheck: true,
                  excludeTargetIds: saturatedTargetIds,
                });
                if (!refreshedLayout) return;
                storageLayout = refreshedLayout;
                continue;
              }
              saturatedTargetIds.clear();
            }
            await waitForV1Capacity(turnId, preparationSignal);
            if (shutdown.aborted || (await closeIfTurnAlreadyEnded())) return;
            const refreshedLayout = await ensureReadyEpochAndImageLayout({
              forceReadyCheck: true,
            });
            if (!refreshedLayout) return;
            storageLayout = refreshedLayout;
            continue;
          }
          logRedactedErrorCause('worker_storage_not_reserved', error, { workspaceId, turnId });
          await closeUnplacedAttempt(turn, {
            kind: 'close',
            attemptId,
            terminalCause: 'storage_reservation_failed',
          });
          await safeEndTurn(workspaceId, turnId, {
            outcome: 'failed',
            completedAt: new Date().toISOString(),
            error: {
              code: 'worker_storage_unavailable',
              message: errorMessageOf(error, 'Worker storage could not be reserved.'),
            },
            requestId: start.requestId,
          });
          return;
        }
      }

      liveSandbox = {
        sandboxRuntimeId: incarnationId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef,
        runtimeTargetId: slot.targetId,
        deploymentId: slot.deploymentId,
        originPhysicalEpoch: slot.physicalEpoch,
        receiptStoreId: slot.receiptStoreId,
        workspaceId,
        imageDigest,
        storageRef: binding.storageRef,
        scopeDigest: binding.scopeDigest,
        attachmentGeneration: binding.attachmentGeneration,
        sandboxCompatibilityKey: creatorCompatibilityKey,
        maxActiveTurns: effectiveMaxActiveTurns,
        staticManifest: creatorManifest,
        initialExposure: creatorSharing?.initialExposure,
        creatorIdentity: identity,
        creatorAttemptId: attemptId,
        knownParticipants: new Map(),
        storedOpenParticipants: new Map(),
        disposedParticipantCount: 0,
        joiningParticipantIds: new Set(),
        joiningPromises: new Set(),
        activeTurnIds: new Set([turnId]),
        allLaunchIds: new Set([launchId]),
        closingPromises: new Set(),
        becameReady: createDeferred<void>(),
        ready: false,
        draining: false,
        fenced: false,
        wholeStopping: false,
        pendingDrain: null,
        drainFlushInFlight: null,
      };
      if (interruptRequested.has(turnId)) liveSandbox.draining = true;
      liveSandboxes.set(incarnationId, liveSandbox);
      liveSandboxByBindingRef.set(sandboxBindingRef, liveSandbox);
    }
    // A successful late reply owns a reservation. Release it through normal cleanup.
    const expiredAtReservation = expired();
    preparationReadLimit = undefined;
    timer.removeEventListener('abort', expire);
    // A provisional join can still fall back to waiting for a separate Sandbox.
    leavePlacementQueue(turnId);
    clearStartWait(turnId);
    preparingTurnIds.delete(turnId);
    preparingTargetByTurnId.delete(turnId);
    let turnStartDispatched = false;
    let turnStartAcknowledged = false;
    let finalStatusAccepted = false;
    let timedOutByBudget = false;
    let hostEnd: keyof typeof HOST_END_TEXT | null = null;
    let cleanupNeedsReconcile = false;
    let runWaitController: AbortController | null = null;
    let endRunWithCore: (() => void) | null = null;
    /** Whether the Worker is done. Then only its Sandbox and this process have what it said. */
    const hasReported = () =>
      finalStatusAccepted || broker.readFinalStatus(packageSnapshotId) !== null;
    /** Ends the waits of a controller when Core stops. After the report of the Worker they get more time. */
    const endWithCore = (controller: AbortController): (() => void) => {
      const end = () => controller.abort();
      const endUnlessReported = () => {
        if (!hasReported()) end();
      };
      shutdown.addEventListener('abort', endUnlessReported, { once: true });
      resultsOver.signal.addEventListener('abort', end, { once: true });
      return () => {
        shutdown.removeEventListener('abort', endUnlessReported);
        resultsOver.signal.removeEventListener('abort', end);
      };
    };
    let runTimer: ReturnType<typeof setTimeout> | undefined;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    let finalOutcome: 'completed' | 'failed' | 'interrupted' = 'failed';
    let finalError: NonNullable<TurnEnding['error']> | null = null;
    let finalItems: readonly Item[] = [];
    let transcriptCheck: WorkerTranscriptCheck | undefined;
    /** Set only after an admitted Sandbox is proved gone by an exact stop. */
    let sandboxReleased = false;
    const transcriptIdentity = {
      launchId,
      packageSnapshotId,
      policyDigest: admittedPolicyDigest(environmentPackage),
    };
    let activeRunRecord: ActiveWorkerRun | null = null;
    const mayDeliver: HarnessDeliveryDecision = () => {
      if (
        shutdown.aborted ||
        interruptRequested.has(turnId) ||
        activeRunRecord?.interruptedByStop ||
        activeRunRecord?.credentialsClosed ||
        sandboxOfJob.get(turnId)?.placement !== placementController
      )
        return 'stopped';
      return !pendingArchive();
    };
    const requireDelivery = () => {
      if (mayDeliver() !== true)
        throw new OperationError('turn_interrupted', 'Turn was interrupted before delivery.', 409);
    };
    const runDone = createDeferred<void>();
    const workSlot = place.workSlotRef;
    let checkValues: WorkerCheckValues | null = null;
    /** What became of the files of this Worker, or null while Core did not try to take them. */
    let settledFiles: FilesSettlement | null = null;
    let isConversationKept = false;
    /** Keeps the proof of the native conversation, once the Worker gave one. */
    const keepConversation = async (digest: string | null) => {
      if (digest === null || isConversationKept) return;
      await recordConversation(dataRoot, { harnessHandleId, launchId, digest }, resultsOver.signal);
      isConversationKept = true;
    };

    // The Sandbox ends with the Epoch of its Host, so nobody waits for its Worker any longer.
    const endHostWatch = hosts.watchEpochEnd(slot.targetId, slot.physicalEpoch, (end) => {
      hostEnd = end;
      placementController.abort();
      runWaitController?.abort();
    });

    const collectedWorker: CollectedWorker = {
      ...{ sandboxRuntimeId: incarnationId, sandboxBindingRef, runtimeTargetId: slot.targetId },
      ...{ workspaceId, threadId, turnId, attemptId, launchId, packageSnapshotId, workSlot },
      storageRef: binding.storageRef,
      scopeDigest: binding.scopeDigest,
      attachmentGeneration: binding.attachmentGeneration,
    };
    /** Takes the files of this Worker once, after it is proved that it changes them no more. */
    const settleFiles = async (signal: AbortSignal): Promise<FilesSettlement> => {
      try {
        settledFiles = await timed(
          'collection',
          () =>
            workerFiles.settle(collectedWorker, {
              // The secrets of earlier Workers are in these values already.
              askHost: { exchange: hosts.objectExchange, checkValues: async () => checkValues },
              mustEndNow: () => mustEndNow(credentialEnd() !== undefined),
              signal,
            }),
          ({ problem }) => (problem ? 'degraded' : 'success')
        );
      } catch (error) {
        const problem = signal.aborted
          ? {
              code: 'workspace_collection_failed',
              message: shutdown.aborted
                ? 'Core stopped before it stored the files of the Worker. They stay in the directory of the Thread, and Core gets them after its start.'
                : hostEnd
                  ? `${HOST_END_TEXT[hostEnd]} before it sent the files of the Worker. They stay in the directory of the Thread.`
                  : 'Workspace collection exceeded the Turn budget. The changes are not in the Workspace yet. Core tries it again, and otherwise the next Task of the Thread brings them, if its Host is still there.',
            }
          : {
              code: 'workspace_publication_failed',
              message: errorMessageOf(error, 'The files of the Worker could not be stored.'),
            };
        settledFiles = { problem, canCollectLater: true };
      }
      return settledFiles;
    };

    /** Whether this process has what the Worker said, and a later Core would not get it again. */
    const hasAnswer = () => finalItems.length > 0 || transcriptCheck?.problem === null;
    /** Ends the Turn with everything that this process knows of its Worker. */
    async function storeEnding(
      outcome: TurnEnding['outcome'],
      error: TurnEnding['error']
    ): Promise<void> {
      // The files of a Worker that ran and was stopped are gone. Its evidence says so.
      if (turnStartDispatched)
        transcriptCheck ??= {
          ...transcriptIdentity,
          files: uncollectedTranscript('failed', 'worker_stopped'),
          problem: {
            code: 'worker_transcript_missing',
            message: 'The Worker was stopped before its transcript could be collected.',
          },
        };
      await safeEndTurn(workspaceId, turnId, {
        outcome,
        completedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
        ...(finalItems.length > 0 ? { items: finalItems } : {}),
        ...(transcriptCheck ? { transcript: transcriptCheck } : {}),
        ...(sandboxReleased ? { sandboxReleased: true } : {}),
        ...(sandboxPlaced ? { packageSnapshotId, launchId } : {}),
        requestId: start.requestId,
      });
    }

    try {
      // Recheck durable Turn cancellation immediately before the first Host Sandbox effect. From here on
      // the job holds a reservation, so a stop takes the way of every other end, which gives it back.
      if (await hasTurnEnded())
        throw new OperationError('turn_interrupted', 'Turn was interrupted before launch.', 409);

      if (expiredAtReservation) {
        throw new OperationError(
          'worker_image_unavailable',
          'Worker preparation expired before reservation was confirmed.',
          503
        );
      }

      // Persist backend materialization AFTER Sandbox placement is committed (for joiners, after
      // join + pre-T1 + contributor admission succeeded, so a refused join never leaves a
      // conflicting `worker_backend_sessions` row for this `attemptId`).
      await mutateWorkerBackendSessionOffMain(dataRoot, {
        kind: 'materializing',
        attemptId,
        identity: {
          launchId,
          backendKind: 'openshell',
          backendSessionId,
          deploymentId: joinedSandbox ? joinedSandbox.deploymentId : slot.deploymentId,
          packageSnapshotId,
          runtimeTargetId: joinedSandbox ? joinedSandbox.runtimeTargetId : slot.targetId,
          stagingDirectoryRef: `/tmp/openkit-staging/${launchId}`,
          transientProviderInstanceId: null,
        },
        backendVersion: agent.runtime.version ?? null,
        backendLineage: { kind: 'reference', imageRef: imageDigest },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });
      backendSessionState = 'materializing';
      if (joinedSandbox) {
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'transition',
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
        backendSessionState = 'materialized';
      }

      // Register Harness BEFORE sandbox.create (or before joiner imports/session.open) so the Host
      // can poll for this Harness instance immediately.
      broker.registerHarness({
        harnessInstanceId,
        sandboxBindingRef,
        sandboxIntegrationBindingRef,
        requiredAdapterKind: adapterKind,
      });

      // Single placement & launch allowance covering sandbox.create through turn.start (A3).
      const placementDeadlineAt = Date.now() + STARTUP_BUDGET_MS;
      progress.deadlineAt = placementDeadlineAt;
      const endPlacementWithCore = endWithCore(placementController);
      const placementTimer = setTimeout(() => {
        timedOutByBudget = true;
        placementController.abort();
      }, STARTUP_BUDGET_MS);

      let runSecrets: string[];
      let executionDeadlineAt: number;
      let executionDeadline: ReturnType<typeof deadlineFromTimeoutMs>;
      try {
        if (!joinedSandbox) {
          // 6. Open Sandbox on Host and verify initialized storage outcomeDigest.
          const storage = workerStorageCarriage(binding);
          let createResult: Record<string, unknown>;
          for (;;) {
            await waitForArchive(placementController.signal);
            requireDelivery();
            // Mark admitted BEFORE executeTurnSandboxObject so an unknown creation outcome ALWAYS requires
            // an authenticated exact_stop proof before releasing the Sandbox or Volume (A1). If admission
            // proves no desired-object row was enqueued (NanoHostEffectNotEnqueuedError), reset the flag so
            // cleanup closes the Sandbox directly via never-admitted without sending a spurious delete.
            sandboxCreateAdmitted = true;
            try {
              createResult = await timed('materialization', () =>
                createTurnSandbox(hosts.objectExchange, {
                  ...{ identity, attemptId },
                  originPhysicalEpoch: slot.physicalEpoch,
                  targetId: slot.targetId,
                  create: { ...sandboxSetup, storage },
                  binding: { sandboxBindingRef, sandboxIntegrationBindingRef },
                  signal: placementController.signal,
                })
              );
              clearActiveWaitReason(turnId, 'host_places_in_use');
              break;
            } catch (error) {
              if (error instanceof NanoHostEffectNotEnqueuedError) {
                sandboxCreateAdmitted = false;
                if (
                  waitableCapacityRefusalKind(error) !== null &&
                  !shutdown.aborted &&
                  !placementController.signal.aborted &&
                  !interruptRequested.has(turnId) &&
                  !(await isTurnClosed())
                ) {
                  noteStartWait(turnId, 'host_places_in_use');
                  await waitForCapacitySignal(SLOT_POLL_INTERVAL_MS, placementController.signal);
                  if (
                    shutdown.aborted ||
                    placementController.signal.aborted ||
                    interruptRequested.has(turnId) ||
                    (await isTurnClosed())
                  ) {
                    throw error;
                  }
                  continue;
                }
              }
              throw error;
            }
          }

          // The Host proves the whole storage, also a directory that a former image used.
          const initializedTargets = binding.targets.map((target) => ({
            ...target,
            initialized: target.initialized || target.active,
          }));
          const expectedDigest = `sha256:${sha256CanonicalJson({
            sandboxId: incarnationId,
            state: 'created',
            storage: {
              ...storage,
              targets: initializedTargets
                .map(({ target, volumeRef, initialized }) => ({ target, volumeRef, initialized }))
                .sort((left, right) => (left.target < right.target ? -1 : 1)),
            },
          })}`;
          if (
            createResult.state !== 'created' ||
            (typeof createResult.outcomeDigest === 'string' &&
              createResult.outcomeDigest !== expectedDigest)
          ) {
            throw new OperationError(
              'sandbox_create_mismatch',
              'Host Sandbox creation proof did not match expected storage targets.',
              409
            );
          }
          sandboxPlaced = true;

          await activateWorkerStorageAttachment(
            { dataRoot },
            {
              storageRef: binding.storageRef,
              expectedRevision: binding.revision,
              attachmentGeneration: binding.attachmentGeneration,
              sandboxBindingRef,
              targets: initializedTargets.filter(({ active }) => active),
              createOriginPhysicalEpoch: slot.physicalEpoch,
            }
          );
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'sandbox-ready',
              sandboxRuntimeId: incarnationId,
              physicalEpoch: slot.physicalEpoch,
              receiptStoreId: slot.receiptStoreId,
              createRequestId: nameCreate(storage),
            },
            shutdown
          );
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'materializing',
            toState: 'materialized',
          });
          backendSessionState = 'materialized';

          // 7. Open Sandbox bridge.
          await waitForArchive(placementController.signal);
          requireDelivery();
          await executeTurnSandboxObject(hosts.objectExchange, 'bridge.open', {
            identity,
            attemptId,
            originPhysicalEpoch: slot.physicalEpoch,
            targetId: slot.targetId,
            requestId: createNanoHostEffectRequest(identity, attemptId, 'bridge.open', {
              incarnationId,
            }).requestId,
            signal: placementController.signal,
          });
        }

        // 8. Import Agent Environment Package JSON.
        const sessionPaths = workerSessionInputPaths(launchId);
        const packageBytes = Buffer.from(JSON.stringify(environmentPackage), 'utf8');
        const importFile = async (
          slotName: 'package-config' | 'worker-supply' | 'context',
          relativePath: string,
          body: Buffer | ContextFile | null,
          executable = false
        ): Promise<void> => {
          await executeTurnTransferObject(hosts.objectExchange, 'reference.import', {
            identity,
            attemptId,
            targetId: slot.targetId,
            requestId: createNanoHostEffectRequest(identity, attemptId, 'reference.import', {
              slot: slotName,
              relativePath,
            }).requestId,
            carriage: {
              sandboxId: incarnationId,
              attachmentGeneration: binding.attachmentGeneration,
              slot: slotName,
              relativePath,
              ...(body === null
                ? { entryKind: 'directory' }
                : {
                    entryKind: 'file',
                    executable,
                    byteLength: body.byteLength,
                    ...(Buffer.isBuffer(body)
                      ? { sha256: sha256Text(body), body }
                      : { sha256: body.contentDigest, source: { open: body.open } }),
                  }),
            },
            beforeDelivery: async () => {
              await waitForArchive(placementController.signal);
              return requireDelivery;
            },
            deliveryDeadlineUnixMs: placementDeadlineAt,
            signal: placementController.signal,
          });
        };
        // The wait for the Host can be long, and what is in the Sandbox cannot be taken back. So each
        // file that tells of the work goes only while the person may still read that work.
        requireNoPause();
        await workerContext.assertReadable();
        await importFile('package-config', sessionPaths.packageRelativePath, packageBytes);
        for (const { relativePath, body, executable } of workerSupply.skills.files)
          await importFile('worker-supply', relativePath, body, executable);
        for (const file of workerContext.files) {
          await workerContext.assertReadable();
          await importFile('context', `${sessionPaths.contextRelativePath}/${file.path}`, file);
        }

        // 9. Register Worker session and wait for openkit-worker-v2 contract check (bounded by placement allowance)!
        await requireLaunchAllowed();
        await planWorkerLogin(dataRoot, environmentPackage, {
          admission: { dataRoot },
          runtimeConfig,
          record: { ...launchAuthority, threadId, turnId },
        });
        const workerHolderPlace: WorkerHolderPlace = {
          kind: 'worker',
          hostId: slot.targetId,
          receiptStoreId: slot.receiptStoreId,
          physicalEpoch: slot.physicalEpoch,
          sandboxIncarnationId: incarnationId,
        };
        const workerSecrets = await openWorkerSecrets(
          { dataRoot, runtimeConfig, vault },
          environmentPackage,
          launchAuthority,
          attemptId,
          workerSupply.secretFiles,
          workerHolderPlace
        );
        const registration = broker.registerWorkerSession(environmentPackage, sandboxBindingRef, {
          leaseId: attemptId,
        });
        const capabilityLoopbackCredential = randomBytes(32).toString('base64url');
        let inferenceLoopbackCredential = randomBytes(32).toString('base64url');
        while (inferenceLoopbackCredential === capabilityLoopbackCredential) {
          inferenceLoopbackCredential = randomBytes(32).toString('base64url');
        }
        runSecrets = [
          registration.token,
          registration.workerCapabilityToken,
          registration.workerInferenceToken,
          capabilityLoopbackCredential,
          inferenceLoopbackCredential,
          ...workerSecrets.values,
          ...earlierSecrets,
        ];

        checkValues = await keepWorkerCheckValues(
          dataRoot,
          { attemptId, packageSnapshotId },
          {
            capabilityLoopbackCredential,
            inferenceLoopbackCredential,
            secrets: workerSecrets.values,
          },
          earlierSecrets
        );
        const collected = checkValues;
        const sendSecretFile =
          (signal: AbortSignal, deliveryDeadlineUnixMs?: number): SendSecretFile =>
          async ({ slot: slotName, relativePath, body, beforeDelivery }) => {
            const file = { slot: slotName, relativePath };
            const { credentialProtection } = await executeTurnTransferObject(
              hosts.objectExchange,
              'reference.import',
              {
                identity,
                attemptId,
                targetId: slot.targetId,
                requestId: createNanoHostEffectRequest(
                  identity,
                  attemptId,
                  'reference.import',
                  file
                ).requestId,
                carriage: {
                  ...file,
                  sandboxId: incarnationId,
                  attachmentGeneration: binding.attachmentGeneration,
                  entryKind: 'file',
                  executable: false,
                  byteLength: body.byteLength,
                  sha256: sha256Text(body),
                  body,
                },
                beforeDelivery: async (onHandoff) => {
                  for (;;) {
                    await waitForArchive(signal);
                    const mark = await beforeDelivery();
                    // A freeze can start during the version check. Check again after it ends.
                    if (pendingArchive()) continue;
                    if (mark) onHandoff?.(mark);
                    return requireDelivery;
                  }
                },
                deliveryDeadlineUnixMs,
                signal,
              }
            );
            return credentialProtection;
          };

        activeRunRecord = {
          turn,
          attemptId,
          snapshotId: packageSnapshotId,
          sandboxBindingRef,
          sandboxRuntimeId: incarnationId,
          launchId,
          harnessInstanceId,
          harnessHandleId,
          holderPlace: workerHolderPlace,
          turnSequence: 0,
          identity,
          secrets: runSecrets,
          turnStartSubmitted: false,
          withdrawStart: new AbortController(),
          isStarted: false,
          hasReported,
          interrupt: null,
          mayDeliver,
          interruptedByStop: interruptRequested.has(turnId) || credentialEnd() !== undefined,
          instructions: 'starting',
          credentialsClosed: false,
          steer: null,
          replaceSecretFile: (replacement, beforeSubmit) =>
            workerSecrets.replaceFile(
              replacement,
              sendSecretFile(
                AbortSignal.any([shutdown, AbortSignal.timeout(SECRET_FILE_ANSWER_MS)])
              ),
              beforeSubmit,
              (value) => {
                checkValues = withNewSecret(checkValues ?? collected, value);
                runSecrets.push(value);
              }
            ),
          useCredentialHelper: (declarationId, command, requireRun) =>
            workerSecrets.useCredentialHelper(declarationId, command, requireRun, (values) => {
              // A program asks often, and mostly gets what the Worker already has.
              for (const value of values) {
                if (runSecrets.includes(value)) continue;
                checkValues = withNewSecret(checkValues ?? collected, value);
                runSecrets.push(value);
              }
            }),
          done: runDone.promise,
        };
        activeRuns.set(turnId, activeRunRecord);

        await waitForArchive(placementController.signal);
        requireDelivery();

        await broker.waitForCompatiblePoll(sandboxBindingRef, placementController.signal, {
          harnessInstanceId,
        });
        await waitForArchive(placementController.signal);
        requireDelivery();

        // 10. Open Harness session. It makes the directory of the Worker and checks out its repository,
        //     so the configuration must still name that repository.
        assertSameSource(source, await readSource());
        await waitForArchive(placementController.signal);
        requireDelivery();
        // The secret files are there before the program starts. Opening the session gives the Worker its
        // other secrets and starts its program.
        requireNoPause();
        await workerSecrets.deliverFiles(
          sendSecretFile(placementController.signal, placementDeadlineAt)
        );
        requireNoPause();
        await waitForArchive(placementController.signal);
        requireDelivery();
        const openAllowanceMs = Math.max(1, placementDeadlineAt - Date.now());
        // Once `session.open` is sent, a Worker process may already be running inside the Sandbox;
        // only an explicit pre-open refusal clears this requirement, otherwise individual disposal
        // requires a proved `session.close` (otherwise Draining).
        sessionOpenSent = true;
        sessionNeedsClose = true;
        const sessionOpen = await timed(
          'session.open.inspect',
          () =>
            broker.sendHarnessCommand(
              sandboxBindingRef,
              'session.open',
              {
                launchId,
                harnessHandleId,
                adapterId: adapterKind,
                maxActiveTurns: effectiveMaxActiveTurns,
                bindingCompatibilityKey: liveSandbox.sandboxCompatibilityKey.startsWith(
                  'compat-v2:'
                )
                  ? liveSandbox.sandboxCompatibilityKey.slice('compat-v2:'.length)
                  : sha256HexText(liveSandbox.sandboxCompatibilityKey),
                effectiveSetupGeneration: 1,
                resume: place.resume,
                threadId,
                workspaceId,
                capabilityLoopbackCredential,
                inferenceLoopbackCredential,
                openAllowanceMs,
                nativeEnvironment: workerSupply.environment.values,
                ...(Object.keys(workerSecrets.environment).length > 0
                  ? { runtimeEnvironment: workerSecrets.environment }
                  : {}),
              },
              placementController.signal,
              { harnessInstanceId, mayDeliver }
            ),
          ({ disposition }) => outcomeOf(disposition),
          'unknown'
        );
        if (sessionOpen.disposition !== 'succeeded') {
          if (sessionOpen.disposition === 'refused') {
            sessionOpenSent = false;
            sessionNeedsClose = false;
          }
          // What is wrong in the configuration of the person or the Skill supply says nothing about the earlier conversation.
          throw place.resume &&
            !sessionOpen.body.nativeConfiguration &&
            !sessionOpen.body.skillSupply
            ? new WorkerStartRefusedError(
                'recovery_required',
                'The Worker could not open the earlier conversation of this Thread. Try again, or start a new Task.',
                sessionOpen.body
              )
            : new WorkerStartRefusedError(
                'harness_session_open_failed',
                source
                  ? 'The Worker could not check out its repository or open a session.'
                  : 'Worker Harness refused to open a session.',
                sessionOpen.body
              );
        }
        await workerSecrets.delivered();
        const opened = HarnessSuccessBodySchemas['session.open'].parse(sessionOpen.body);
        if (place.resume && opened.nativeHandleDigest !== place.resume.digest) {
          throw new OperationError(
            'recovery_required',
            'The Worker did not prove that it opened the earlier conversation of this Thread. Start a new Task.',
            409
          );
        }

        // Recheck interrupt BEFORE durable handoff, participant join, or native turn.start (B1).
        await waitForArchive(placementController.signal);
        requireDelivery();

        // 10a. Know the files with which the directory begins, before the Worker can change any.
        const baselineCollectionId = allocateEntityId('col');
        const baselineIdentity = {
          workspaceId,
          storageRef: binding.storageRef,
          scopeDigest: binding.scopeDigest,
          workSlot,
          attachmentGeneration: binding.attachmentGeneration,
          sandboxId: incarnationId,
          collectionId: baselineCollectionId,
          launchId,
          threadId,
          turnId,
          packageSnapshotId,
        };
        if (!place.cursor) {
          const wsWriteTarget = await workspaceTarget(dataRoot, workspaceId, {
            access: 'write',
            signal: shutdown,
          });
          await acceptFirstFiles(
            dataRoot,
            wsWriteTarget,
            {
              identity: baselineIdentity,
              commit: source?.source.commit ?? null,
              checkedOut: opened.workspaceGitBaseline?.commit ?? null,
              hasEarlierWorkers: place.hadEarlierWorkers,
              earlierGitSourceState: place.earlierGitSourceState,
              collect: () =>
                executeTurnTransferObject(hosts.objectExchange, 'workspace.collect', {
                  identity,
                  attemptId,
                  targetId: slot.targetId,
                  requestId: createNanoHostEffectRequest(identity, attemptId, 'workspace.collect', {
                    mode: 'baseline',
                    collectionId: baselineCollectionId,
                  }).requestId,
                  carriage: {
                    sandboxId: incarnationId,
                    mode: 'baseline',
                    storageRef: binding.storageRef,
                    scopeDigest: binding.scopeDigest,
                    attachmentGeneration: binding.attachmentGeneration,
                    workSlot: place.workSlotRef,
                    collectionId: baselineCollectionId,
                    checkValues,
                  },
                  deliveryDeadlineUnixMs: placementDeadlineAt,
                  signal: placementController.signal,
                }),
            },
            placementController.signal
          );
        }

        await workerContext.assertReadable();
        // The place can take minutes. A Turn that is refused now has no record that its Worker got anything.
        await requireLaunchAllowed();
        requireNoPause();

        // Single monotonic execution + collection deadline started BEFORE turn.start handover (CR-PLACE-RELEASE-1222 / A3).
        // Bounds turn.start reply wait, final-status wait, transcript export, keepTranscript, workspace.collect, and capturePublish.
        executionDeadline = deadlineFromTimeoutMs(EXECUTION_ATTEMPT_BUDGET_MS);
        activeRunRecord.executionDeadline = executionDeadline;
        executionDeadlineAt = Date.now() + EXECUTION_ATTEMPT_BUDGET_MS;
        const deadline = new Date(executionDeadlineAt).toISOString();
        activeRunRecord.executionDeadlineIso = deadline;
        runWaitController = new AbortController();
        // What ended the placement since its last step also ends the wait for the Worker.
        if (placementController.signal.aborted) runWaitController.abort();
        endRunWithCore = endWithCore(runWaitController);
        runTimer = scheduleMonotonicTimer(() => {
          timedOutByBudget = true;
          runWaitController?.abort();
        }, EXECUTION_ATTEMPT_BUDGET_MS);
        const armInterruptDeadline = () => {
          if (interruptTimer !== undefined) return;
          interruptTimer = scheduleMonotonicTimer(() => {
            timedOutByBudget = true;
            runWaitController?.abort();
          }, INTERRUPT_GRACE_MS);
        };
        activeRunRecord.armInterruptDeadline = armInterruptDeadline;

        // 11. Require confirmed durable handoff, route-token hash binding, and launching state
        //     BEFORE joining participant or sending turn.start (A2 durable control auth across restart).
        if (backendSessionState !== 'materialized') {
          throw new OperationError(
            'backend_launch_unconfirmed',
            'Backend session is not materialized for launch.',
            409
          );
        }
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'handoff',
          attemptId,
        });
        await mutateWorkerBackendSessionOffMain(dataRoot, {
          kind: 'launching',
          attemptId,
          routeBinding: {
            version: 1,
            operationId: commandInputHash({
              attemptId,
              inputRef: packageSnapshotId,
              operation: 'submit',
            }),
            generation: '1',
            deadline,
            control: registration.workerControlTokenHash,
            inference: registration.workerInferenceTokenHash,
            capability: registration.workerCapabilityTokenHash,
            harnessInstanceId,
            harnessOperationId: sha256HexText(`turn.start:${turnId}:${launchId}`),
            harnessSequence: 1,
          },
        });
        backendSessionState = 'launching';

        // Creator joins SandboxParticipant (S4 + Claimed) here; joiners already committed atomically before imports.
        if (!participantJoined) {
          liveSandbox.joiningParticipantIds.add(participantId);
          liveSandbox.knownParticipants.set(participantId, candidateContext);
          try {
            await mutateExecutionSandboxLifecycleOffMain(
              dataRoot,
              {
                kind: 'join-participant',
                sandboxRuntimeId: incarnationId,
                sandboxBindingRef,
                workspaceId,
                threadId,
                turnId,
                attemptId,
                launchId,
                agentId: agent.id,
                principalId: contributorUserId,
                adapterId: adapterKind,
                adapterVersion: agent.runtime.version ?? '1.0.0',
                runtimeFamily: agent.runtime.kind,
                imageDigest,
                storageRef: binding.storageRef,
                attachmentGeneration: binding.attachmentGeneration,
                workSlotRef: workSlot,
                harnessInstanceId,
                harnessHandleId,
                participantId,
                ...(creatorSharing
                  ? {
                      sharing: {
                        expectedMembershipRevision: 1,
                        expectedCompatibilityKey: liveSandbox.sandboxCompatibilityKey,
                        sharingGroup: creatorSharing.sharingGroup,
                        exposureDigest: creatorSharing.exposureDigest,
                        exposureVersion: creatorSharing.exposureVersion,
                        launchSpecDigest,
                      },
                    }
                  : {}),
              },
              shutdown
            );
          } catch (error) {
            liveSandbox.joiningParticipantIds.delete(participantId);
            liveSandbox.knownParticipants.delete(participantId);
            throw error;
          }
          participantJoined = true;
          liveSandbox.joiningParticipantIds.delete(participantId);
          liveSandbox.storedOpenParticipants.set(participantId, candidateContext);
          if (
            creatorSharing &&
            !liveSandbox.draining &&
            !liveSandbox.fenced &&
            !liveSandbox.wholeStopping
          ) {
            liveSandbox.ready = true;
            liveSandbox.becameReady.resolve();
            wakeCapacityWatchers();
          } else {
            liveSandbox.becameReady.resolve();
          }
        }
        await keepConversation(opened.nativeHandleDigest);

        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'accept',
            attemptId,
            bindingRef: sandboxBindingRef,
            operationId: `turn-start:${turnId}`,
            deadline,
          },
          shutdown
        );
        // Releasing a frozen batch is safe only while its bytes could not have been sent.
        if (
          withheld &&
          (turnStartDispatched ||
            workerInput.itemId !== withheld.messageId ||
            workerInput.outcomesDigest !== null ||
            workerInput.queuedDeliveriesBlock ||
            workerInput.queuedDeliveryOccurrenceIds?.length ||
            deliveredInputText !== submittedInput(workerInput, { launchId, leaseId: attemptId }))
        )
          throw new OperationError(
            'recovery_required',
            'Unproved Worker input before submission.',
            409
          );
        const started = await startWorkerTurn(
          history,
          turnId,
          environmentPackage.supply.mcpServers,
          start.requestId,
          withheld
        );
        activeRunRecord.toolGrants = started.toolGrants;
        // What was placed for the Worker is on record before it gets the message.
        await workerContext.record(environmentPackage, {
          backendKind: 'openshell',
          backendSessionId,
          startedAt: started.turn.startedAt ?? now,
        });
        await bindWorkerCheckpointOffMain(dataRoot, {
          workspaceId,
          threadId,
          turnId,
          workerSessionId: launchId,
          requestId: start.requestId,
          timestamp: new Date().toISOString(),
        }).catch((error) => logRedactedErrorCause('worker_context_unbound', error));

        // The last moment before the Worker gets the message. A stop that arrives meanwhile still counts.
        await requireLaunchAllowed();
        requireNoPause();

        // Final pre-submission stop and shared-Sandbox parity check right before crossing the Harness boundary (B1).
        await waitForArchive(placementController.signal);
        requireDelivery();
        if (
          liveSandbox.storedOpenParticipants.size > 1 ||
          liveSandbox.disposedParticipantCount > 0 ||
          liveSandbox.fenced ||
          liveSandbox.draining
        ) {
          const preStartParity = await checkSharedSandboxParity({
            lineage: {
              workspaceId,
              threadId,
              turnId,
              launchId,
              packageSnapshotId,
              requestId: start.requestId,
            },
            sandboxBindingRef,
            route: 'turn.start',
          });
          if (!preStartParity.allowed) {
            throw new OperationError(
              preStartParity.code,
              preStartParity.message,
              preStartParity.status
            );
          }
        }

        await waitForArchive(placementController.signal);
        requireDelivery();
        // 12. Start the Turn on the Worker Harness (delivers the 3 live bearer tokens).
        // Mark dispatched and submitted BEFORE crossing the Harness boundary so a lost acknowledgement
        // or timeout never assumes the Worker did not write, and stop() knows turn.start was submitted (B1).
        // Bound the turn.start reply wait by the EARLIEST of placement, execution, interrupt grace, and shutdown (A3).
        turnStartDispatched = true;
        activeRunRecord.turnStartSubmitted = true;
        const startWaitSignal = AbortSignal.any([
          placementController.signal,
          runWaitController.signal,
        ]);
        const run = activeRunRecord;
        const turnStartResult = await timed(
          'turn.start.delivery',
          () =>
            broker.sendHarnessCommand(
              sandboxBindingRef,
              'turn.start',
              {
                launchId,
                harnessHandleId,
                aepRef: sessionPaths.packagePath,
                contextPackageId: `ctxpkg_${turnId}`,
                contextRef: sessionPaths.contextRoot,
                deadline,
                leaseId: attemptId,
                packageSnapshotId,
                threadId,
                turnId,
                turnSequence: run.turnSequence,
                workspaceId,
                workerControlToken: registration.token,
                capabilityToken: registration.workerCapabilityToken,
                inferenceToken: registration.workerInferenceToken,
              },
              startWaitSignal,
              { harnessInstanceId, whileQueued: run.withdrawStart.signal, mayDeliver }
            ),
          ({ disposition }) => outcomeOf(disposition),
          'unknown'
        ).catch((error: unknown) => {
          // The Harness never got the start, so nothing ran and the outcome is known.
          if (error instanceof HarnessCommandUnsentError) {
            turnStartDispatched = false;
            if (interruptRequested.has(turnId))
              throw new OperationError(
                'turn_interrupted',
                'Turn was interrupted before launch.',
                409
              );
          }
          throw error;
        });
        if (turnStartResult.disposition !== 'succeeded') {
          // A Harness refuses before its Worker runs, so nothing ran and the outcome is known.
          if (turnStartResult.disposition === 'refused') turnStartDispatched = false;
          throw new WorkerStartRefusedError(
            'harness_turn_start_failed',
            'Worker Harness refused to start the Turn.',
            turnStartResult.body
          );
        }
        if (!activeRunRecord.interruptedByStop) activeRunRecord.instructions = 'open';
        turnStartAcknowledged = true;
        // Core records acceptance before delivery. Only the Harness reply ends the placement wait.
        progress.deadlineAt = executionDeadlineAt;
        activeRunRecord.isStarted = true;
        if (interruptRequested.has(turnId) || activeRunRecord.interruptedByStop)
          interruptRun(activeRunRecord);
        // First, because a Worker that is lost before this leaves nothing that the next one can go on with.
        // A failure here is repeated, and reported, when the Worker is done.
        await keepConversation(
          HarnessSuccessBodySchemas['turn.start'].parse(turnStartResult.body).nativeHandleDigest
        ).catch((error) => logRedactedErrorCause('worker_conversation_unrecorded', error));
        // The Worker runs, also when this fails: what comes back from it proves the same.
        await recordTakenContextOffMain(dataRoot, {
          workspaceId,
          turnId,
          workerSessionId: launchId,
          contextDigest: workerContext.digest,
        }).catch((error) => logRedactedErrorCause('worker_context_unrecorded', error));
        // Without this the next Worker gets the same Material once more, which harms nobody.
        await workerContext
          .settle()
          .catch((error) => logRedactedErrorCause('worker_material_unsettled', error));
      } finally {
        clearTimeout(placementTimer);
        endPlacementWithCore();
        if (!joinedSandbox) {
          liveSandbox.becameReady.resolve();
        }
      }

      // 13. Carry the SAME remaining execution allowance across final-status wait, transcript export, and capture (A3).
      let finalStatus: BrokerWorkerFinalStatus;
      let collectionFailure: { readonly code: string; readonly message: string } | null = null;
      let transcriptProblem: { readonly code: string; readonly message: string } | null = null;
      try {
        const runSignal = runWaitController.signal;
        try {
          finalStatus = await timed(
            'native.run',
            () => broker.waitForFinalStatus(packageSnapshotId, runSignal),
            nativeOutcome,
            'unknown'
          );
          finalStatusAccepted = true;
        } finally {
          closeInstructions(activeRunRecord);
          cancelMonotonicTimer(interruptTimer);
          interruptTimer = undefined;
        }
        const liveEvents = broker.readLiveEventDigests(packageSnapshotId);

        // Immediately revoke all 3 live Worker tokens now that final-status was accepted!
        broker.unregisterWorkerSession(packageSnapshotId);
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            terminalCause: finalStatus.stopReason,
          },
          resultsOver.signal
        ).catch(() => {});

        // 14. Export Worker transcript files and collect Workspace changes within the SAME remaining allowance (A3).
        const capturePaths = workerTurnCapturePaths(threadId, adapterKind, turnId);
        const captureRelativeDir = capturePaths.root.slice('/openkit/threads/'.length);
        const { signal } = runWaitController;
        const transcript = await timed(
          'collection',
          async () =>
            collectTranscript(
              (name, presence) =>
                exportTranscriptFile(hosts.objectExchange, {
                  runtimeTargetId: collectedWorker.runtimeTargetId,
                  ...{ turnId, attemptId, launchId, packageSnapshotId, presence, signal },
                  sandboxRuntimeId: incarnationId,
                  relativePath: `${captureRelativeDir}/${name}`,
                  deliveryDeadlineUnixMs: executionDeadlineAt,
                }),
              { secrets: runSecrets },
              {
                ...{ turn: storedTurn, launchId, packageSnapshotId, requestId: start.requestId },
                liveEvents,
                finalStatus: {
                  sequence: finalStatus.sequence,
                  status: finalStatus.status,
                  acceptedAt: finalStatus.acceptedAt,
                  isLiveIncomplete: finalStatus.diagnostics?.transcript === 'incomplete',
                },
              }
            ),
          ({ files }) =>
            files.some(({ file }) => file.state === 'failed') ? 'degraded' : 'success'
        );
        finalItems = transcript.messages;
        transcriptProblem = transcript.problem;
        transcriptCheck = await keepTranscript(
          dataRoot,
          { workspaceId, threadId, turnId },
          { ...transcriptIdentity, problem: transcriptProblem },
          transcript.files,
          runWaitController.signal
        );

        // Collect Workspace changes AND durably publish candidate archives to the Files owner under a
        // deterministic original collectionId, then pin the Core release handoff (CR-PLACE-RELEASE-1222).
        if (runWaitController.signal.aborted || remainingTimeMs(executionDeadline) <= 0) {
          collectionFailure = {
            code: 'workspace_collection_failed',
            message: 'Workspace collection exceeded the Turn execution budget.',
          };
        } else {
          collectionFailure = (await settleFiles(runWaitController.signal)).problem;
        }
      } finally {
        cancelMonotonicTimer(runTimer);
        runTimer = undefined;
        cancelMonotonicTimer(interruptTimer);
        interruptTimer = undefined;
        endRunWithCore?.();
        endRunWithCore = null;
      }

      // Some Agents write their conversation only while they work, so the Harness proves it now.
      if (!isConversationKept) {
        try {
          const inspected = await broker.sendHarnessCommand(
            sandboxBindingRef,
            'session.inspect',
            { launchId, harnessHandleId },
            AbortSignal.any([resultsOver.signal, AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS)]),
            { harnessInstanceId }
          );
          const { nativeHandleDigest, nativeHandleState } = HarnessSuccessBodySchemas[
            'session.inspect'
          ].parse(inspected.body);
          if (nativeHandleState === 'unknown') throw new Error('The conversation is unknown.');
          await keepConversation(nativeHandleDigest);
        } catch (error) {
          // The answer and the files are what a person asked for. The next Task of the Thread starts a
          // new conversation from the records of Core.
          logRedactedErrorCause('worker_conversation_unrecorded', error, { turnId, launchId });
        }
      }

      // Close Harness session and record whether the Harness proved exact per-member absence.
      const closeTimeout = AbortSignal.any([
        shutdown,
        AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
      ]);
      const closeRes = await broker
        .sendHarnessCommand(
          sandboxBindingRef,
          'session.close',
          { launchId, harnessHandleId },
          closeTimeout,
          { harnessInstanceId }
        )
        .catch(() => null);
      memberCloseProved =
        closeRes?.disposition === 'succeeded' &&
        closeRes.body.childState === 'absent' &&
        closeRes.body.privateState === 'absent';
      sessionNeedsClose = false;

      const ended = endOfReportedTurn({
        report: finalStatus,
        isStopped: activeRunRecord.interruptedByStop || interruptRequested.has(turnId),
        credentialEnd: credentialEnd() ?? null,
        gatewayProblem: await gatewayProblem(dataRoot, collectedWorker),
        answerProblem: transcriptProblem,
        filesProblem: collectionFailure,
      });
      finalOutcome = ended.outcome;
      finalError = ended.error ?? null;
    } catch (error) {
      if (shutdown.aborted) {
        // Core is shutting down; leave durable state for boot recovery. No later Core gets the answer again.
        broker.unregisterWorkerSession(packageSnapshotId);
        broker.unregisterHarness(sandboxBindingRef);
        if (error instanceof LaunchPermissionRefusedError && !turnStartDispatched) {
          await storeEnding('failed', { code: error.code, message: error.message });
        } else if (hasAnswer()) {
          await storeEnding('interrupted', {
            code: 'worker_outcome_unknown',
            message:
              'Core stopped before it stored everything that the Worker left. The answer of the Worker is here. Its other results are not confirmed.',
          });
        }
        endRun(turnId);
        runDone.resolve();
        return;
      }
      const ended = credentialEnd();
      if (turnStartDispatched) {
        // Once turn.start crossed the Harness boundary, a silent timeout or lost acknowledgement
        // has an unknown execution result: report interrupted, mark attempt unknown, and NEVER
        // claim Workspace cleanup without verified collection (A2).
        finalOutcome = 'interrupted';
        finalError = hostEnd
          ? {
              code: 'worker_outcome_unknown',
              message: `${HOST_END_TEXT[hostEnd]} while the Worker was running; its outcome is unknown.`,
            }
          : timedOutByBudget
            ? {
                code: 'worker_deadline_exceeded',
                message:
                  'Worker Harness did not respond within its execution budget; outcome is unknown.',
              }
            : {
                code: 'worker_outcome_unknown',
                message: errorMessageOf(
                  error,
                  'Worker execution outcome could not be confirmed after turn.start was dispatched.'
                ),
              };
        if (ended && !finalStatusAccepted)
          finalError = { ...finalError, message: `${ended.message} ${finalError.message}` };
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            disposition: 'unknown',
            terminalCause: finalError.code,
          },
          shutdown
        ).catch(() => {});
      } else if (ended) {
        finalOutcome = 'interrupted';
        finalError = ended;
      } else if (interruptRequested.has(turnId)) {
        finalOutcome = 'interrupted';
        finalError = {
          code: 'turn_interrupted',
          message: 'Turn was interrupted before launch.',
        };
      } else if (error instanceof OperationError && error.code === 'turn_interrupted') {
        finalOutcome = 'interrupted';
        finalError = { code: 'turn_interrupted', message: error.message };
      } else if (hostEnd) {
        finalOutcome = 'failed';
        finalError = {
          code: hostEnd === 'lost' ? 'worker_host_lost' : 'worker_host_restarted',
          message: `${HOST_END_TEXT[hostEnd]} before the Worker started. Send the request again.`,
        };
      } else if (timedOutByBudget) {
        finalOutcome = 'failed';
        finalError = {
          code: 'worker_deadline_exceeded',
          message: 'Worker startup did not complete within its placement budget.',
        };
      } else if (error instanceof WorkerReleaseIncompatibleError) {
        finalOutcome = 'failed';
        finalError = { code: error.code, message: error.message };
      } else if (error instanceof WorkerStartRefusedError) {
        const { code, message, explanation } = error;
        finalOutcome = 'failed';
        finalError = { code, message, ...(explanation ? { explanation } : {}) };
      } else if (error instanceof OperationError) {
        finalOutcome = 'failed';
        finalError = { code: error.code, message: error.message };
      } else if (
        error instanceof NanoHostObjectExchangeError &&
        error.code === 'host_resource_pressure'
      ) {
        finalOutcome = 'failed';
        finalError = { code: error.code, message: error.message };
      } else {
        finalOutcome = 'failed';
        finalError = {
          code: 'worker_execution_failed',
          message: errorMessageOf(error, 'Worker execution failed.'),
        };
      }
    } finally {
      endHostWatch();
      cancelMonotonicTimer(runTimer);
      runTimer = undefined;
      cancelMonotonicTimer(interruptTimer);
      interruptTimer = undefined;
      endRunWithCore?.();
      endRunWithCore = null;
      if (activeRunRecord) activeRunRecord.credentialsClosed = true;
      broker.unregisterWorkerSession(packageSnapshotId);
    }

    if (shutdown.aborted) {
      liveSandbox.activeTurnIds.delete(turnId);
      if (liveSandbox.activeTurnIds.size === 0) {
        removeLiveSandbox(incarnationId);
        broker.unregisterHarness(sandboxBindingRef);
      } else {
        broker.unregisterHarnessInstance(sandboxBindingRef, harnessInstanceId);
      }
      if (hasAnswer()) await storeEnding(finalOutcome, finalError);
      endRun(turnId);
      runDone.resolve();
      return;
    }

    // 15. Settle the files of the Worker, then decide between exact per-Worker close (when healthy
    //     siblings remain), Draining (when member stop is unproved and siblings remain), or whole-
    //     Sandbox stop (when this is the last active Worker or the Host ended).
    const stopRequestId = deriveNanoHostSandboxDeleteRequestId(
      liveSandbox.creatorIdentity,
      liveSandbox.creatorAttemptId,
      incarnationId
    );
    // CR-PLACE-RELEASE-1222 §2.3: When no final_status arrived after turn.start was acknowledged,
    // first ask Harness to quiesce (turn.interrupt + session.close). If Harness proves childState='absent'
    // and privateState='absent' while the Sandbox mount is still intact, perform read-only workspace.collect
    // BEFORE unmount (without file.export!). If uncontrollable or silent, proceed immediately to Draining / whole stop.
    let noFinalQuiescedCleanly = false;
    if (turnStartDispatched && !finalStatusAccepted && !hostEnd) {
      const interruptSignal = AbortSignal.any([shutdown, AbortSignal.timeout(HARNESS_END_MAX_MS)]);
      const answer = activeRunRecord
        ? await waitForRead(sendInterrupt(activeRunRecord, interruptSignal), interruptSignal).catch(
            () => null
          )
        : null;
      if (sessionNeedsClose && answer) {
        const closeTimeout = AbortSignal.any([shutdown, AbortSignal.timeout(HARNESS_END_MAX_MS)]);
        const closeRes = await broker
          .sendHarnessCommand(
            sandboxBindingRef,
            'session.close',
            { launchId, harnessHandleId },
            closeTimeout,
            { harnessInstanceId }
          )
          .catch(() => null);
        if (
          turnStartAcknowledged &&
          answer.disposition === 'succeeded' &&
          answer.body.childState === 'absent' &&
          closeRes?.disposition === 'succeeded' &&
          closeRes.body.childState === 'absent' &&
          closeRes.body.privateState === 'absent'
        ) {
          sessionNeedsClose = false;
          memberCloseProved = true;
          noFinalQuiescedCleanly = true;
        }
      }
      // One that did not answer gets no second request to close.
      sessionNeedsClose = false;
      if (noFinalQuiescedCleanly) {
        const { problem } = await settleFiles(
          AbortSignal.any([shutdown, AbortSignal.timeout(STOP_DEADLINE_MS)])
        );
        if (problem && finalError)
          finalError = { ...finalError, message: `${finalError.message} ${problem.message}` };
      }
    }

    // Core repeats a collection that failed only while the Worker is proved to be done and its files are
    // mounted. The files of any other Worker get their record when the Sandbox is proved to have ended.
    const waitsForFiles =
      turnStartDispatched &&
      (finalStatusAccepted || noFinalQuiescedCleanly) &&
      ((settledFiles as FilesSettlement | null)?.canCollectLater ?? true);

    // Atomically claim either per-Worker close or last-member whole-Sandbox stop (synchronous before await!).
    // Keep this participant in `storedOpenParticipants` / `knownParticipants` UNTIL `dispose-participant`
    // succeeds (or whole-Sandbox stop finishes) so healthy siblings never observe a mismatch and unproved
    // closing neighbours stay in parity comparison until their stop is proved.
    liveSandbox.activeTurnIds.delete(turnId);
    const isLastActiveInSandbox = liveSandbox.activeTurnIds.size === 0;

    if (!isLastActiveInSandbox && !hostEnd) {
      // Other siblings are still running in this shared Sandbox: close ONLY this participant or enter Draining!
      const closeWork = (async () => {
        try {
          if (sessionNeedsClose) {
            const closeTimeout = AbortSignal.any([
              shutdown,
              AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
            ]);
            const closeRes = await broker
              .sendHarnessCommand(
                sandboxBindingRef,
                'session.close',
                { launchId, harnessHandleId },
                closeTimeout,
                { harnessInstanceId }
              )
              .catch(() => null);
            memberCloseProved =
              closeRes?.disposition === 'succeeded' &&
              closeRes.body.childState === 'absent' &&
              closeRes.body.privateState === 'absent';
            sessionNeedsClose = false;
          }
          const requiresProvedClose = sessionOpenSent || turnStartDispatched;
          const canDisposeIndividually =
            !liveSandbox.fenced &&
            !liveSandbox.wholeStopping &&
            participantJoined &&
            !waitsForFiles &&
            (!requiresProvedClose || memberCloseProved);
          if (canDisposeIndividually) {
            // Exact per-Worker close (J1 -> J2): preserve shared Sandbox and all siblings!
            const closeRef = `member-close:${participantId}:${attemptId}`;
            progress.deadlineAt = Date.now() + STOP_DEADLINE_MS;
            await mutateExecutionSandboxLifecycleOffMain(
              dataRoot,
              {
                kind: 'close-participant',
                sandboxRuntimeId: incarnationId,
                participantId,
                closeRef,
                closeDeadlineAt: new Date(progress.deadlineAt).toISOString(),
              },
              shutdown
            );
            const postReadiness = readHostReadinessFor(slot.targetId);
            await mutateExecutionSandboxLifecycleOffMain(
              dataRoot,
              {
                kind: 'dispose-participant',
                sandboxRuntimeId: incarnationId,
                participantId,
                closeRef,
                proof: requiresProvedClose
                  ? {
                      kind: 'member-stopped',
                      physicalEpoch: postReadiness?.physicalEpoch ?? slot.physicalEpoch,
                      receiptStoreId: postReadiness?.receiptStoreId ?? slot.receiptStoreId,
                    }
                  : { kind: 'never-sent-pre-t1' },
              },
              shutdown
            );
            // Only remove from live open-participant tracking once DB disposal committed!
            liveSandbox.storedOpenParticipants.delete(participantId);
            liveSandbox.knownParticipants.delete(participantId);
            liveSandbox.disposedParticipantCount += 1;
            if (backendSessionState !== 'none') {
              await advanceBackendSessionToCleaned(attemptId, backendSessionState);
              backendSessionState = 'cleaned';
            }
            await updateWorkerAttemptOffMain(
              dataRoot,
              {
                kind: 'close',
                attemptId,
                terminalCause: finalError?.code ?? finalOutcome,
              },
              shutdown
            );
            wakeCapacityWatchers();
          } else {
            // Unproved member stop, file-wait, or already-fenced Sandbox: close participant J1 and
            // enter Draining (never killing healthy siblings on unproved member stop, A-SBX-34..37).
            liveSandbox.draining = true;
            liveSandbox.ready = false;
            if (participantJoined) {
              await mutateExecutionSandboxLifecycleOffMain(
                dataRoot,
                {
                  kind: 'close-participant',
                  sandboxRuntimeId: incarnationId,
                  participantId,
                  closeRef: `drain-close:${participantId}:${attemptId}`,
                  closeDeadlineAt: new Date(Date.now() + STOP_DEADLINE_MS).toISOString(),
                },
                shutdown
              ).catch(() => {});
            }
            if (!liveSandbox.fenced) {
              await commitSandboxDrain({
                sandboxRuntimeId: incarnationId,
                workspaceId,
                reason: 'member-stop-unproved',
                triggerParticipantId: participantJoined ? participantId : null,
              });
            } else {
              for (const siblingTurnId of liveSandbox.activeTurnIds) {
                const siblingRun = activeRuns.get(siblingTurnId);
                if (siblingRun && siblingRun.instructions !== 'closed') {
                  siblingRun.interruptedByStop = true;
                  siblingRun.armInterruptDeadline?.();
                  interruptRun(siblingRun);
                }
              }
            }
            await updateWorkerAttemptOffMain(
              dataRoot,
              {
                kind: 'closing',
                attemptId,
                disposition: turnStartDispatched ? 'unknown' : 'not_accepted',
                terminalCause: finalError?.code ?? 'member_stop_unproved',
              },
              shutdown
            ).catch(() => {});
          }
        } catch (error) {
          // If individual close failed mid-flight, transition to Draining so whole-Sandbox stop
          // covers this participant when the last sibling exits.
          liveSandbox.draining = true;
          liveSandbox.ready = false;
          await commitSandboxDrain({
            sandboxRuntimeId: incarnationId,
            workspaceId,
            reason: 'member-stop-unproved',
            triggerParticipantId: participantJoined ? participantId : null,
          });
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'closing',
              attemptId,
              disposition: turnStartDispatched ? 'unknown' : 'not_accepted',
              terminalCause: finalError?.code ?? 'member_stop_unproved',
            },
            shutdown
          ).catch(() => {});
          if (!shutdown.aborted) {
            logRedactedErrorCause('worker_participant_close_failed', error, {
              workspaceId,
              turnId,
              attemptId,
              sandboxRuntimeId: incarnationId,
            });
          }
        } finally {
          broker.unregisterHarnessInstance(sandboxBindingRef, harnessInstanceId);
        }
      })();
      liveSandbox.closingPromises.add(closeWork);
      try {
        await closeWork;
      } finally {
        liveSandbox.closingPromises.delete(closeWork);
      }
    } else if (waitsForFiles || hostEnd) {
      // Wait for any in-flight sibling closes or joins before handing this Sandbox to the reconciler.
      if (isLastActiveInSandbox) {
        liveSandbox.ready = false;
        await Promise.allSettled([...liveSandbox.closingPromises, ...liveSandbox.joiningPromises]);
      }
      cleanupNeedsReconcile = true;
      await updateWorkerAttemptOffMain(
        dataRoot,
        {
          kind: 'closing',
          attemptId,
          ...(turnStartDispatched ? {} : { disposition: 'not_accepted' }),
          terminalCause: finalError?.code ?? 'workspace_publication_failed',
        },
        shutdown
      ).catch(() => {});
      if (isLastActiveInSandbox) {
        removeLiveSandbox(incarnationId);
        broker.unregisterHarness(sandboxBindingRef);
      } else {
        broker.unregisterHarnessInstance(sandboxBindingRef, harnessInstanceId);
      }
    } else {
      // Last active Worker exiting: wait for any concurrent sibling closes or joins, then drive whole-Sandbox stop!
      liveSandbox.wholeStopping = true;
      liveSandbox.ready = false;
      clearDrainCutoffTimer(incarnationId);
      await Promise.allSettled([...liveSandbox.closingPromises, ...liveSandbox.joiningPromises]);
      try {
        if (sessionNeedsClose) {
          const closeTimeout = AbortSignal.any([
            shutdown,
            AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
          ]);
          await broker
            .sendHarnessCommand(
              sandboxBindingRef,
              'session.close',
              { launchId, harnessHandleId },
              closeTimeout,
              { harnessInstanceId }
            )
            .catch(() => {});
          sessionNeedsClose = false;
        }
        // The attempt was accepted before the start was sent. Without the start there are no files.
        if (participantJoined && !turnStartDispatched)
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'closing',
              attemptId,
              disposition: 'not_accepted',
              terminalCause: finalError?.code ?? finalOutcome,
            },
            shutdown
          );
        progress.deadlineAt = Date.now() + STOP_DEADLINE_MS;
        await mutateExecutionSandboxLifecycleOffMain(
          dataRoot,
          {
            kind: 'begin-stop',
            sandboxRuntimeId: incarnationId,
            stopRequestId,
            stopDeadlineAt: new Date(progress.deadlineAt).toISOString(),
          },
          shutdown
        );
        await withdrawClosedSandboxDesiredObjectsOffMain(dataRoot, slot.targetId, {
          signal: shutdown,
        }).catch(() => {});
        if (
          backendSessionState === 'materializing' ||
          backendSessionState === 'materialized' ||
          backendSessionState === 'launching'
        ) {
          try {
            await mutateWorkerBackendSessionOffMain(dataRoot, {
              kind: 'transition',
              attemptId,
              fromState: backendSessionState,
              toState: 'cleanup-pending',
            });
            backendSessionState = 'cleanup-pending';
          } catch {
            // Continue physical stop; incomplete backend state stays non-cleaned.
          }
        }
        let stopProof: CompleteStop['stopProof'] | null = { kind: 'never-admitted' };
        if (sandboxCreateAdmitted) {
          const proofOf = (stopped: Readonly<Record<string, unknown>>) =>
            stopProofOf(stopped, slot.physicalEpoch, incarnationId, stopRequestId);
          const stopSignal = AbortSignal.any([shutdown, AbortSignal.timeout(STOP_DEADLINE_MS)]);
          const deleteResult = await timed(
            'cleanup.release',
            () =>
              executeTurnSandboxObject(hosts.objectExchange, NANOHOST_SANDBOX_DELETE_OPERATION, {
                identity: liveSandbox.creatorIdentity,
                attemptId: liveSandbox.creatorAttemptId,
                originPhysicalEpoch: slot.physicalEpoch,
                targetId: slot.targetId,
                requestId: stopRequestId,
                signal: stopSignal,
              }),
            (stopped) => (proofOf(stopped) ? 'success' : 'unknown')
          );
          stopProof = proofOf(deleteResult);
          if (!stopProof) {
            if (observeHostReadiness(slot.targetId)) {
              unconfirmedStopSandboxes.add(incarnationId);
            }
            throw new OperationError(
              'recovery_required',
              'Host did not return exact same-Epoch stop proof for Sandbox deletion.',
              409
            );
          }
        }
        const postReadiness = readHostReadinessFor(slot.targetId);
        const stopEpoch = postReadiness?.physicalEpoch ?? slot.physicalEpoch;
        const stopStoreId = postReadiness?.receiptStoreId ?? slot.receiptStoreId;

        // Collect all launches and any earlier unrecorded member files when releasing a shared Sandbox.
        const releaseLaunches = new Set<string>([launchId, ...liveSandbox.allLaunchIds]);
        const releaseWorkers: WorkerWithFiles[] = turnStartDispatched
          ? [{ worker: collectedWorker }]
          : [];
        const unsettledMembers: OpenExecutionSandboxMember[] = [];
        if (liveSandbox.allLaunchIds.size > 1 || liveSandbox.draining || liveSandbox.fenced) {
          const currentSandboxes = await listOpenExecutionSandboxesOffMain(
            dataRoot,
            shutdown
          ).catch(() => [] as readonly OpenExecutionSandboxSummary[]);
          const stored = currentSandboxes.find((s) => s.sandboxRuntimeId === incarnationId);
          if (stored) {
            for (const l of launchesOf(stored)) releaseLaunches.add(l);
            for (const member of stored.members) {
              if (member.attemptId === attemptId || member.participantState === 'disposed')
                continue;
              unsettledMembers.push(member);
              if (member.requiresCollection) {
                const w = collectedWorkerOf(stored, member);
                if (w)
                  releaseWorkers.push({ worker: w, expectedDbGeneration: member.dbGeneration });
              }
            }
          }
        }

        await releaseSandbox(
          [...releaseLaunches],
          releaseWorkers,
          slot.physicalEpoch,
          {
            sandboxRuntimeId: incarnationId,
            physicalEpoch: stopEpoch,
            receiptStoreId: stopStoreId,
            stopProof,
          },
          shutdown
        );
        if (sandboxCreateAdmitted && stopProof?.kind === 'exact-stop') sandboxReleased = true;
        if (backendSessionState === 'cleanup-pending') {
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'cleanup-pending',
            toState: 'physical-cleaned',
          });
          backendSessionState = 'physical-cleaned';
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'physical-cleaned',
            toState: 'cleaned',
          });
          backendSessionState = 'cleaned';
        }
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'close',
            attemptId,
            terminalCause: finalError?.code ?? finalOutcome,
          },
          shutdown
        );
        // Settle any earlier closing sibling backend sessions and attempts that remained open for whole stop.
        const settledSiblings = new Set<string>([attemptId]);
        for (const member of unsettledMembers) {
          if (settledSiblings.has(member.attemptId)) continue;
          settledSiblings.add(member.attemptId);
          if (member.backendState !== null && member.backendState !== 'cleaned') {
            await advanceBackendSessionToCleaned(member.attemptId, member.backendState).catch(
              () => {}
            );
          }
          if (member.attemptPhase !== null && member.attemptPhase !== 'closed') {
            await updateWorkerAttemptOffMain(
              dataRoot,
              {
                kind: 'close',
                attemptId: member.attemptId,
                terminalCause: 'sandbox_release_recovered',
              },
              shutdown
            ).catch(() => {});
          }
        }
      } catch (error) {
        cleanupNeedsReconcile = true;
        if (backendSessionState === 'cleanup-pending') {
          await mutateWorkerBackendSessionOffMain(dataRoot, {
            kind: 'transition',
            attemptId,
            fromState: 'cleanup-pending',
            toState: 'cleanup-failed',
          }).catch(() => {});
        }
        await updateWorkerAttemptOffMain(
          dataRoot,
          {
            kind: 'closing',
            attemptId,
            disposition: turnStartDispatched ? 'unknown' : 'not_accepted',
            terminalCause: finalError?.code ?? 'sandbox_stop_unconfirmed',
          },
          shutdown
        ).catch(() => {});
        if (!shutdown.aborted) {
          logRedactedErrorCause('worker_turn_cleanup_failed', error, {
            workspaceId,
            turnId,
            attemptId,
            sandboxRuntimeId: incarnationId,
            participantJoined,
            turnStartDispatched,
            sandboxCreateAdmitted,
          });
        }
      } finally {
        removeLiveSandbox(incarnationId);
        broker.unregisterHarness(sandboxBindingRef);
      }
    }

    // 16. Publish final Turn ending in History (after Sandbox/Volume release when clean).
    // An instruction that is still on its way gets its result first, because an ended Turn takes none.
    if (activeRunRecord) {
      closeInstructions(activeRunRecord);
      await Promise.race([activeRunRecord.steer?.settled, delay(STEER_SETTLE_MS, shutdown)]);
    }
    // Release active-run ownership BEFORE publishing terminal Turn status so callers observing the
    // terminal Turn can immediately reconcile or inspect any held Sandbox without a race window.
    interruptRequested.delete(turnId);
    endRun(turnId);
    if (!shutdown.aborted || hasAnswer()) await storeEnding(finalOutcome, finalError);

    if (cleanupNeedsReconcile && !shutdown.aborted) {
      scheduleReconcileRetry();
    }
    runDone.resolve();
    return undefined;
  }

  /**
   * Non-blocking single placement pump. Reads the compact off-Main Host capacity projection,
   * wakes oldest-ready-first Turns waiting at V1, and prepares Turns round-robin by Workspace up to free
   * slots and desired-object headroom without awaiting remote image or storage effects.
   */
  async function runPump(): Promise<void> {
    while (!shutdown.aborted) {
      pumpDirty = false;
      if (queue.length === 0 && readyForV1Waiters.size === 0) {
        pumpBlockedByCapacity = false;
        await waitForPumpWake();
        continue;
      }
      if (isAgentWorkPaused()) {
        pumpBlockedByCapacity = false;
        await waitForPumpWake(PAUSE_POLL_MS);
        continue;
      }
      // The job waits for initial Sync in awaitLiveReadyHost, between its two permission checks.
      const readyHosts = listReadyHosts();
      if (readyHosts.length === 0) {
        pumpBlockedByCapacity = false;
        const unchecked = queue.find(needsOfflineCheck);
        if (unchecked) {
          await runJob(unchecked, () => executeJob(unchecked, true));
          continue;
        }
        await Promise.race([
          hosts.objectExchange.waitForSessionReady(shutdown).catch(() => {}),
          waitForPumpWake(PAUSE_POLL_MS),
        ]);
        continue;
      }

      const targetProjections: Array<{
        readonly readiness: NanoHostLiveReadiness;
        readonly cap: NanoHostCapacityProjection;
      }> = [];
      let projectionError: unknown = null;
      let sawTransientRefusal = false;
      for (const targetReadiness of readyHosts) {
        try {
          const cap = await readNanoHostCapacityProjectionOffMain(
            dataRoot,
            targetReadiness.targetId,
            { signal: shutdown }
          );
          targetProjections.push({ readiness: targetReadiness, cap });
        } catch (error) {
          if (shutdown.aborted) break;
          if (refusalOf(error)) {
            sawTransientRefusal = true;
          } else {
            projectionError ??= error;
          }
        }
      }
      if (shutdown.aborted) break;
      if (targetProjections.length === 0) {
        if (sawTransientRefusal && !projectionError) {
          // Only transient storage refusals keep waiting; unreadable sets fail cleanly.
          pumpBlockedByCapacity = true;
          await waitForPumpWake(SLOT_POLL_INTERVAL_MS);
          continue;
        }
        pumpBlockedByCapacity = false;
        const broken = queue.length ? takeQueuedJob(0) : undefined;
        if (broken)
          startJob(broken, () =>
            endFailedStart(broken, projectionError, {
              kind: 'close',
              attemptId: broken.claim.attemptId,
              terminalCause: 'host_capacity_unavailable',
            })
          );
        for (const [turnId, wake] of [...readyForV1Waiters]) {
          readyForV1Waiters.delete(turnId);
          wake();
        }
        continue;
      }

      let totalSlotCount = 0;
      let totalOccupiedSlots = 0;
      let totalFreeRealSlots = 0;
      let totalWakeBudget = 0;
      let anyHasHeadroom = false;
      let hasUnowned = false;
      for (const { cap } of targetProjections) {
        totalSlotCount += cap.slotCount;
        totalOccupiedSlots += cap.occupiedSlots;
        const targetFreeReal = Math.max(0, cap.slotCount - cap.occupiedSlots);
        totalFreeRealSlots += targetFreeReal;
        if (cap.hasHeadroom && targetFreeReal > 0) {
          anyHasHeadroom = true;
          totalWakeBudget += Math.min(
            targetFreeReal,
            Math.max(1, Math.floor(cap.remainingFree / NANOHOST_OBJECTS_PER_SANDBOX_BUDGET))
          );
        }
        const targetHasUnowned = cap.openSandboxIds.some((id) => !isSandboxOwnedByActiveRun(id));
        if (targetHasUnowned) {
          hasUnowned = true;
          if (cap.occupiedSlots >= cap.slotCount || !cap.hasHeadroom) {
            void triggerReconcileUnreleasedSandboxes();
          }
        }
      }

      const maxConcurrentPreps = Math.max(4, totalSlotCount * 2);
      // Active preparations exclude Turns parked at V1 capacity or waiting on Thread storage
      // release. Yielded Turns still count against the server-wide waiting limit.
      let activePrepCount = 0;
      const onlyTarget =
        targetProjections.length === 1 ? targetProjections[0]!.readiness.targetId : null;
      const sparePlace = totalSlotCount - totalOccupiedSlots > preparingTurnIds.size;
      for (const id of preparingTurnIds) {
        // On a lone Host even a Turn with no current preference competes for the next
        // place. Only a storage pin elsewhere proves that the Turn cannot take it.
        const pin = pinnedTargetByTurnId.get(id);
        if (onlyTarget && pin && pin !== onlyTarget) continue;
        if (
          !readyForV1Waiters.has(id) &&
          !storageReleaseTurnIds.has(id) &&
          !yieldedPreparations.has(id)
        ) {
          activePrepCount += 1;
        }
      }
      const readyTargetIdSet = new Set(
        targetProjections.map(({ readiness }) => readiness.targetId)
      );
      const canJobJoinOpenSharedSandbox = (item: QueuedWorkerJob): boolean => {
        if (!sharingAllowedByRuntimeConfig(runtimeConfig) || !isJobSharingCandidate(item)) {
          return false;
        }
        return [...liveSandboxes.values()].some(
          (live) =>
            live.ready &&
            readyTargetIdSet.has(live.runtimeTargetId) &&
            live.workspaceId === item.turn.workspaceId &&
            !live.draining &&
            !live.fenced &&
            !live.wholeStopping &&
            hasLiveSandboxPlaceForJoin(live, runtimeConfig) &&
            ![...live.storedOpenParticipants.values()].some(
              (w) => w.threadId === item.turn.threadId
            )
        );
      };
      if (readyForV1Waiters.size > 0) {
        if (totalFreeRealSlots > 0 && anyHasHeadroom) {
          pumpBlockedByCapacity = false;
          const wakeCount = Math.max(1, totalWakeBudget);
          let woken = 0;
          for (const [turnId, wake] of [...readyForV1Waiters]) {
            if (woken >= wakeCount) break;
            if (
              !firstForNewSandbox(
                turnId,
                totalFreeRealSlots >= preparingTurnIds.size,
                preparingTargetByTurnId.get(turnId)
              )
            )
              continue;
            readyForV1Waiters.delete(turnId);
            wake();
            woken += 1;
          }
          if (woken > 0) {
            await waitForPumpWake(SLOT_POLL_INTERVAL_MS);
            continue;
          }
        }
      }

      const availableTargets = targetProjections.filter(({ readiness, cap }) => {
        const targetActivePreps = onlyTarget
          ? activePrepCount
          : countActivePrepsOnTarget(readiness.targetId);
        return (
          cap.slotCount - cap.occupiedSlots - targetActivePreps > 0 &&
          cap.hasHeadroom &&
          cap.remainingFree >= NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
        );
      });
      const graceMs =
        activePrepCount > 0 ? PREP_FIFO_GRACE_MS - (Date.now() - lastPrepLaunchedAt) : 0;
      pumpBlockedByCapacity = availableTargets.length === 0;
      const next = pickNextQueuedJob((job, isHeadOfWorkspace) => {
        if (activePrepCount >= maxConcurrentPreps) return false;
        if (canJobJoinOpenSharedSandbox(job)) return true;
        return (
          isHeadOfWorkspace &&
          !pumpBlockedByCapacity &&
          graceMs <= 0 &&
          availableTargets.some(({ readiness }) =>
            firstForNewSandbox(job.turn.turnId, sparePlace, readiness.targetId)
          )
        );
      });
      if (!next) {
        await waitForPumpWake(
          graceMs > 0 ? graceMs : hasUnowned || !anyHasHeadroom ? SLOT_POLL_INTERVAL_MS : 1_000
        );
        continue;
      }

      // Count the pump's preference as preparation load. Placement rechecks it after setup.
      if (targetProjections.length > 1) {
        const preferWarmShared = canJobJoinOpenSharedSandbox(next);
        const decision = selectPlacementTarget(
          targetProjections.map(({ readiness, cap }) => ({
            targetId: readiness.targetId,
            physicalEpoch: readiness.physicalEpoch,
            receiptStoreId: readiness.receiptStoreId,
            ready: true,
            syncReady: isTargetSyncReady(readiness.targetId),
            fenced: false,
            slotCount: cap.slotCount,
            occupiedSlots: cap.occupiedSlots,
            activePreparations: countActivePrepsOnTarget(readiness.targetId),
            hasObjectHeadroom: cap.hasHeadroom,
            remainingObjectBudget: cap.remainingFree,
            pressureTokens: readTargetPressure(readiness.targetId),
            hasAcceptingSharedSandbox:
              preferWarmShared &&
              hasWarmSharedSandboxOnTarget(
                readiness.targetId,
                next.turn.workspaceId,
                next.turn.threadId,
                null
              ),
            hasSettledImage: false,
          }))
        );
        if (decision.kind === 'selected') {
          preparingTargetByTurnId.set(next.turn.turnId, decision.targetId);
        }
      } else {
        preparingTargetByTurnId.set(next.turn.turnId, targetProjections[0]!.readiness.targetId);
      }

      pumpBlockedByCapacity = false;
      preparingTurnIds.add(next.turn.turnId);
      lastPrepLaunchedAt = Date.now();
      startJob(next, () => executeJob(next, false));
    }
  }

  type JobStart = () => Promise<'waiting' | undefined>;

  function startJob(job: QueuedWorkerJob, start: JobStart): void {
    const jobPromise = runJob(job, start).finally(() => placingJobs.delete(jobPromise));
    placingJobs.add(jobPromise);
  }

  /** Every Turn that leaves the queue comes through here, and has a run or a stored ending after it. */
  async function runJob(job: QueuedWorkerJob, start: JobStart): Promise<void> {
    const { turn, queueWait } = job;
    const position = job === queue[0] ? 'head' : 'behind';
    let outcome: 'waiting' | undefined;
    try {
      outcome = await holdThread(
        turn,
        queueWait.runInDispatchContext(start).catch((error) =>
          // The attempt can have been replaced meanwhile. This closes the open one, if no Host took it.
          endFailedStart(job, error, {
            kind: 'close-cancelled-queued',
            workspaceId: turn.workspaceId,
            threadId: turn.threadId,
            turnId: turn.turnId,
            terminalCause: 'worker_preparation_failed',
          })
        )
      );
    } finally {
      preparingTurnIds.delete(turn.turnId);
      preparingTargetByTurnId.delete(turn.turnId);
      readyForV1Waiters.delete(turn.turnId);
      storageReleaseTurnIds.delete(turn.turnId);
      refusedJoinerTurnIds.delete(turn.turnId);
      endRun(turn.turnId);
      if (outcome !== 'waiting') {
        const index = queue.indexOf(job);
        if (index >= 0) takeQueuedJob(index);
        queueWait.finish('unknown');
        clearStartWait(turn.turnId);
        leavePlacementQueue(turn.turnId);
        interruptRequested.delete(turn.turnId);
        // A job can end without knowing that its reservation was stored. The next look gives that back.
        scheduleReconcileRetry();
      }
    }
    if (outcome === 'waiting') {
      offlineSetup.set(job, position);
      // A stop during setup aborted the check, rather than removing its queue entry twice.
      if (interruptRequested.has(turn.turnId)) await holdThread(turn, stopTurn(turn, job));
    }
  }

  /**
   * Closes the attempt of a Turn that has no Sandbox, and tells whether it is closed. An open attempt
   * keeps its Thread from other work, and nobody looks at it again after the Turn has ended.
   * A Sandbox that refused the Turn can still hold it. Its release then closes the attempt.
   */
  async function closeUnplacedAttempt(
    { workspaceId, turnId }: AdmittedTurn,
    close: Parameters<typeof updateWorkerAttemptOffMain>[1]
  ): Promise<boolean> {
    try {
      await untilStored(
        async () => {
          if (refusedJoinerTurnIds.has(turnId)) {
            const sandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
            const isHeld = (one: OpenExecutionSandboxMember) =>
              'attemptId' in close ? one.attemptId === close.attemptId : one.turnId === turnId;
            if (sandboxes.flatMap(membersHeldBy).some(isHeld)) return;
          }
          await updateWorkerAttemptOffMain(dataRoot, close);
        },
        (failure) => refusalOf(failure) !== null,
        { signal: shutdown }
      );
      return true;
    } catch (failure) {
      logRedactedErrorCause('worker_attempt_close_failed', failure, { workspaceId, turnId });
      return false;
    }
  }

  /** Ends a Turn whose start failed before it placed anything. */
  async function endFailedStart(
    job: QueuedWorkerJob,
    error: unknown,
    close: Parameters<typeof updateWorkerAttemptOffMain>[1]
  ): Promise<undefined> {
    job.queueWait.finish(shutdown.aborted ? 'unknown' : 'failure');
    if (shutdown.aborted) return;
    const { workspaceId, turnId } = job.turn;
    logRedactedErrorCause('worker_turn_pump_error', error, { workspaceId, turnId });
    const isClosed = await closeUnplacedAttempt(job.turn, close);
    // The next Core finds the attempt open, and takes this Turn up again.
    if (!isClosed && shutdown.aborted) return;
    await safeEndTurn(workspaceId, turnId, {
      outcome: 'failed',
      completedAt: new Date().toISOString(),
      error:
        error instanceof OperationError
          ? { code: error.code, message: error.message }
          : {
              code: 'worker_preparation_failed',
              message:
                'Core could not start the Worker. The log of the server has the cause. Try again.',
            },
      requestId: job.start.requestId,
    });
  }

  const turnExecution: TurnExecution = {
    supportedFeatures: [...DEFAULT_SUPPORTED_FEATURES],
    canWait,
    async whileAdmitting(store) {
      const othersWaiting = waitingTurns();
      turnsBeingAdmitted += 1;
      try {
        return await store(othersWaiting);
      } finally {
        turnsBeingAdmitted -= 1;
      }
    },
    steerability,
    steer,
    endedAt: (turnId) => waitingEndings.get(turnId)?.since ?? null,
    startWait: readStartWait,
    isPreparingBeforePlacement: (turnId) => preparingBeforePlacementTurns.has(turnId),

    async begin(turn, start) {
      const history = workspaceHistory(dataRoot, turn.workspaceId, CORE_CALLER);
      const storedTurn = await getTurnMetadata(history, turn.turnId);
      if (storedTurn.threadId !== turn.threadId) {
        throw new OperationError(
          'recovery_required',
          'Admitted Turn does not belong to the requested Thread.',
          409
        );
      }
      if (isTurnTerminalStatus(storedTurn.status)) {
        return;
      }
      const input = await readWorkerInputIdentity(history, storedTurn);
      if (!input) {
        throw new OperationError('recovery_required', 'Admitted Worker Turn has no input.', 409);
      }
      // Claim the admitted source from the Turn's stored pinned configuration refs via the same
      // projection decision used at placement, so every entry point and pending retry agrees with
      // the Turn's accepted refs instead of racing a later live refresh.
      const pinnedResolution = await resolvePinnedTurnConfigRevisions({
        workspaceId: turn.workspaceId,
        turnId: turn.turnId,
        reader: createOffMainPinnedTurnConfigReader(dataRoot),
        signal: shutdown,
      });
      const projected = projectPinnedTurnConfigSnapshot({
        dataRoot,
        workspaceId: turn.workspaceId,
        responsibleUserId: responsibleUserIdForActor(storedTurn.triggerActor),
        liveSnapshot: runtimeConfig.current(),
        hasActiveS2Config: runtimeConfig.hasActiveS2Config(),
        resolution: pinnedResolution,
      });
      const workspaceRoots =
        projected.kind === 'snapshot'
          ? await admitWorkerSource(projected.snapshot, storedTurn.agentId ?? null, history, turn)
          : [];
      const claim = await claimFreeThread(turn, (othersWaiting) =>
        claimWorkerTurnOffMain(
          dataRoot,
          {
            backendId: 'openshell',
            requestId: start.requestId,
            workspaceId: turn.workspaceId,
            threadId: turn.threadId,
            turnId: turn.turnId,
            inputId: input.inputId,
            inputDigest: input.digest,
            triggerActor: storedTurn.triggerActor,
            requestedAgentId: storedTurn.agentId ?? 'agent_codex_host',
            profileRef: storedTurn.agentProfileId ?? null,
            modelId: start.modelId,
            reasoningEffort: storedTurn.reasoningEffort ?? null,
            workerStorageChoice: start.storageChoice,
            workspaceRoots,
            credentialRef: start.credential,
            serverAdminTokenId: start.serverAdminTokenId,
            othersWaiting: start.mayWaitAlways ? null : othersWaiting,
          },
          shutdown
        )
      );
      if (claim.status === 'thread-held') {
        clearStartWait(turn.turnId);
        throw await endHeldTurn(turn, start.requestId);
      }
      if (claim.status === 'too-many-wait') {
        clearStartWait(turn.turnId);
        // Requests that came together all found room. The Turn of this one ends, so that nothing runs later.
        const { code, message } = TOO_MANY_WAIT;
        await safeEndTurn(turn.workspaceId, turn.turnId, {
          outcome: 'failed',
          completedAt: new Date().toISOString(),
          error: { code, message },
          requestId: start.requestId,
        });
        return;
      }
      if (claim.status === 'already-owned') {
        // Exact repeat / lost reply for a Turn already claimed: if still queued (open + not_accepted)
        // and not yet tracked in memory, resume the exact same claim once; never launch a second Worker.
        if (
          claim.phase === 'open' &&
          claim.disposition === 'not_accepted' &&
          !isInWork(turn.turnId)
        ) {
          enqueueJob({
            turn,
            start,
            inputRef: input,
            claim,
            storedTurn,
          });
          notifyPump();
        } else {
          clearStartWait(turn.turnId);
        }
        return;
      }
      enqueueJob({
        turn,
        start,
        inputRef: input,
        claim,
        storedTurn,
      });
      notifyPump();
    },

    stop: (turn) => holdThread(turn, stopTurn(turn)),
  };

  async function stopTurn(turn: AdmittedTurn, queued?: QueuedWorkerJob): Promise<void> {
    const queuedIndex = queued
      ? queue.indexOf(queued)
      : queue.findIndex((item) => item.turn.turnId === turn.turnId);
    if (queued && queuedIndex < 0) return;
    interruptRequested.add(turn.turnId);

    // Case 1: Turn is still waiting in the in-memory queue (not launched yet).
    if (queuedIndex >= 0 && !sandboxOfJob.has(turn.turnId)) {
      const removed = takeQueuedJob(queuedIndex);
      clearStartWait(turn.turnId);
      leavePlacementQueue(turn.turnId);
      interruptRequested.delete(turn.turnId);
      removed.queueWait.finish('cancelled');
      await closeUnplacedAttempt(turn, {
        kind: 'close',
        attemptId: removed.claim.attemptId,
        terminalCause: removed.ended ? 'cancelled_before_launch' : 'interrupted_before_launch',
        admissionStatus: 'cancelled',
      });
      if (!removed.ended) {
        await safeEndTurn(turn.workspaceId, turn.turnId, {
          outcome: 'interrupted',
          completedAt: new Date().toISOString(),
          error: { code: 'turn_interrupted', message: 'Turn was interrupted before launch.' },
          requestId: removed.start.requestId,
        });
      }
      wakeCapacityWatchers();
      return;
    }

    // Case 2: Turn is actively running on a live Worker Harness.
    const active = activeRuns.get(turn.turnId);
    if (active) {
      interruptRun(active);
      return;
    }

    // The Turn is prepared, or its Sandbox waits for the Host. The job ends what it began.
    const starting = sandboxOfJob.get(turn.turnId);
    if (starting) {
      starting.placement.abort();
      return;
    }

    // The Turn is over, and its ending is on its way.
    if (waitingEndings.has(turn.turnId)) {
      interruptRequested.delete(turn.turnId);
      return;
    }

    // Case 3: Not tracked in memory — close any open queued scheduler admission/attempt immediately
    // and seal if still open in History (A6).
    await closeUnplacedAttempt(turn, {
      kind: 'close-cancelled-queued',
      workspaceId: turn.workspaceId,
      threadId: turn.threadId,
      turnId: turn.turnId,
      terminalCause: 'cancelled_before_launch',
    });
    const history = workspaceHistory(dataRoot, turn.workspaceId, CORE_CALLER);
    const meta = await getTurnMetadata(history, turn.turnId).catch(() => null);
    if (meta && !isTurnTerminalStatus(meta.status)) {
      await safeEndTurn(turn.workspaceId, turn.turnId, {
        outcome: 'interrupted',
        completedAt: new Date().toISOString(),
        error: { code: 'turn_interrupted', message: 'Turn was interrupted.' },
      });
    }
    reportedTurns.forget(turn.turnId);
    interruptRequested.delete(turn.turnId);
  }

  async function beginAutomationTurn(input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly queueEntryId: string;
  }): Promise<void> {
    if (!automationStore) return;
    const { workspaceId, threadId, turnId, queueEntryId } = input;
    if (isInWork(turnId)) return;
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const storedTurn = await getTurn(history, turnId);
    if (storedTurn.threadId !== threadId || isTurnTerminalStatus(storedTurn.status)) {
      return;
    }
    const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
      queueEntryId,
      turnId,
    });
    if (lookup.kind !== 'one') {
      return;
    }
    const reservation = lookup.entry;
    const verified = await verifyAutomationQueueEntryForDispatch(automationStore, reservation);
    if (!verified) {
      const existingOccurrence = await automationStore
        .occurrence(workspaceId, { queueEntryId: reservation.queueEntryId })
        .catch(() => null);
      const settled = await updateWorkerAttemptOffMain(
        dataRoot,
        {
          kind: 'close-unsubmitted-authority-denied',
          workspaceId,
          threadId,
          turnId,
          queueEntryId: reservation.queueEntryId,
          terminalCause: 'authority_denied',
          preserveReservationAsAdmitted: existingOccurrence?.outcome?.kind === 'accepted',
        },
        shutdown
      );
      if (settled.phase !== 'closed') {
        // An external effect is still possible; keep exclusion intact for inspection/recovery.
        return;
      }
      await safeEndTurn(workspaceId, turnId, {
        outcome: 'failed',
        completedAt: new Date().toISOString(),
        error: {
          code: 'workspace_access_denied',
          message: 'Scheduled Automation occurrence is no longer authorized to dispatch.',
        },
        requestId: reservation.requestId ?? undefined,
      });
      return;
    }
    const { occurrence } = verified;
    const workerInput: WorkerInput = {
      itemId: reservation.inputRef.inputId,
      text: occurrence.snapshot.prompt,
      outcomesDigest: null,
    };
    const turn = { workspaceId, threadId, turnId };
    const claim = await claimFreeThread(turn, () =>
      claimWorkerTurnOffMain(
        dataRoot,
        {
          queueEntryId: reservation.queueEntryId,
          backendId: reservation.backendId,
          requestId: occurrence.requestId,
          workspaceId,
          threadId,
          turnId,
          inputId: reservation.inputRef.inputId,
          inputDigest: occurrence.inputDigest,
          triggerActor: occurrence.snapshot.actor,
          requestedAgentId: reservation.requestedAgentId,
          profileRef: reservation.profileRef,
          modelId: reservation.modelId,
          reasoningEffort: reservation.reasoningEffort,
          workerStorageChoice: reservation.workerStorageChoice ?? {
            kind: 'fresh',
            goalId: null,
            taskId: null,
          },
          credentialRef: null,
          workspaceRoots: reservation.workspaceRoots,
          serverAdminTokenId: null,
          // It has waited since its reservation, which counted it.
          othersWaiting: null,
        },
        shutdown
      )
    );
    if (claim.status === 'thread-held' || claim.status === 'too-many-wait') {
      clearStartWait(turn.turnId);
      throw await endHeldTurn(turn, occurrence.requestId);
    }
    if (claim.status === 'already-owned') {
      // Across restart before the Host connects, reattach the exact proved unsubmitted attempt
      // (open + not_accepted) once; preserve exclusion for any accepted, unknown, or closing attempt (9f9083994 A1).
      if (claim.phase !== 'open' || claim.disposition !== 'not_accepted' || isInWork(turnId)) {
        clearStartWait(turn.turnId);
        return;
      }
    }
    enqueueJob({
      turn,
      start: {
        requestId: occurrence.requestId,
        modelId: reservation.modelId,
        storageChoice:
          reservation.workerStorageChoice?.kind === 'selected'
            ? {
                kind: 'selected',
                storageRef: reservation.workerStorageChoice.storageRef,
                expectedRevision: reservation.workerStorageChoice.expectedRevision,
                purpose: reservation.workerStorageChoice.purpose,
                ...(reservation.workerStorageChoice.adjudicatedThreadIds
                  ? {
                      adjudicatedThreadIds: [
                        ...reservation.workerStorageChoice.adjudicatedThreadIds,
                      ],
                    }
                  : {}),
                ...(reservation.workerStorageChoice.reuseWorkSlotRef
                  ? { reuseWorkSlotRef: reservation.workerStorageChoice.reuseWorkSlotRef }
                  : {}),
              }
            : { kind: 'fresh' },
        credential: null,
        serverAdminTokenId: null,
      },
      workerInput,
      claim,
      storedTurn,
      automationQueueEntryId: reservation.queueEntryId,
    });
    notifyPump();
  }

  return {
    turnExecution,
    attemptDeadlines() {
      const deadlines = new Map<string, number | null>();
      for (const { claim } of queue) deadlines.set(claim.attemptId, null);
      for (const { progress } of sandboxOfJob.values()) {
        deadlines.set(progress.attemptId, progress.deadlineAt);
      }
      return deadlines;
    },
    waitingResults: () => {
      const endings = [...waitingEndings.values()];
      const refused = endings.filter(({ refusal }) => refusal === 'database');
      return {
        waiting: endings.length - refused.length,
        refusedIn: [...new Set(refused.map(({ workspaceId }) => workspaceId))],
      };
    },
    beginAutomationTurn,

    secretsOf: (turnId) => activeRuns.get(turnId)?.secrets ?? [],

    loginRunOf(turnId) {
      const run = activeRuns.get(turnId);
      if (!run?.executionDeadline || run.credentialsClosed) return null;
      return {
        ...run,
        deadline: run.executionDeadline,
        keepSecret: (secret) => void run.secrets.push(secret),
      };
    },

    helperRunOf(turnId) {
      const run = activeRuns.get(turnId);
      return run?.executionDeadline && !run.credentialsClosed
        ? { ...run, deadline: run.executionDeadline }
        : null;
    },

    toolGrantOf({ scope: { turnId, launchId }, snapshotId }, serverId) {
      const run = activeRuns.get(turnId);
      return run?.launchId === launchId && run.snapshotId === snapshotId
        ? (run.toolGrants?.[serverId] ?? null)
        : null;
    },

    stopWorkersOf,
    workspaceArchive,
    replaceSecretFile,
    checkSharedSandboxParity,

    async captureFile({ turnId, requestId, relativePath, maxByteLength, signal }) {
      const run = activeRuns.get(turnId);
      if (!run || broker.readFinalStatus(run.snapshotId) !== null)
        throw new OperationError('turn_not_active', 'The Turn does not run any more.', 409);
      const { identity, attemptId, launchId, sandboxRuntimeId: sandboxId } = run;
      const place = { slot: 'turn-output', relativePath };
      const result = await executeTurnTransferObject(hosts.objectExchange, 'file.export', {
        identity,
        attemptId,
        targetId: run.holderPlace.hostId,
        // Each attempt is a copy of its own, because the file can have changed since the last one.
        requestId: createNanoHostEffectRequest(identity, attemptId, 'file.export', {
          ...place,
          submission: requestId,
          copy: randomUUID(),
        }).requestId,
        carriage: {
          ...place,
          sandboxId,
          presence: 'optional',
          purpose: 'artifact-submission',
          submissionRequestId: requestId,
          maxByteLength,
          turnId,
          launchId,
          packageSnapshotId: identity.packageSnapshotId,
          leaseId: attemptId,
          backendSessionId: identity.backendSessionId,
        },
        signal: AbortSignal.any([signal, shutdown]),
      });
      const { state, stagingPath, byteLength, sha256 } = result;
      if (state === 'absent') return null;
      if (
        typeof stagingPath !== 'string' ||
        typeof byteLength !== 'number' ||
        typeof sha256 !== 'string'
      )
        throw new Error('The copy of a Worker file has no identity.');
      return {
        path: stagingPath,
        byteLength,
        contentDigest: sha256,
        secrets: run.secrets,
        // The Host transfer made this private directory for one file.
        remove: () => removePrivateTree(dirname(stagingPath)),
      };
    },

    releaseSandboxes() {
      observeHostReadiness();
      // A pass that runs now can have read the Sandboxes before the change.
      wakeCapacityWatchers();
      void Promise.resolve(reconcileAllInFlight).then(triggerReconcileUnreleasedSandboxes);
      if (hasPendingStopWishes()) wakeStopWishWatcher(true);
    },

    async recover() {
      const nanoHostHeld =
        scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.check === 'database';
      // Never swallow storage inventory failures as empty (A4). Only a boot-proved database hold on
      // extension:nanohost skips Host sandbox scans; unfinished Turns settle fail-closed as unknown.
      const openAttempts = await listOpenWorkerAttemptsOffMain(dataRoot, shutdown);
      const hostSandboxes = nanoHostHeld
        ? null
        : await Promise.all([
            listOpenExecutionSandboxesOffMain(dataRoot, shutdown),
            listUnsettledStoppedSandboxesOffMain(dataRoot, shutdown),
          ]).then(([openSandboxes, stoppedSandboxes]) => ({
            sandboxTurnIds: new Set(openSandboxes.flatMap(turnsOf)),
            // A launch goes into one Sandbox only, so an attempt that was in a stopped one cannot start again.
            stoppedAttemptIds: new Set(stoppedSandboxes.map((stopped) => stopped.attemptId)),
          }));
      // Preserve ordered effective-attempt selection per Turn using the single shared busy predicate.
      const attemptByTurnId = new Map<string, (typeof openAttempts)[number]>();
      for (const openAttempt of openAttempts) {
        if (isBusyRefusalAttemptRow(openAttempt)) continue;
        attemptByTurnId.set(openAttempt.turnId, openAttempt);
      }

      await recoverWorkspaces(
        dataRoot,
        'worker-turn-recovery',
        shutdown,
        async (workspaceId, target) => {
          const unfinished = await listUnfinishedWorkerTurnsOffMain(
            dataRoot,
            workspaceId,
            shutdown
          );
          // A damaged Turn holds its own Thread. Its Sandbox stops below like that of every other Turn.
          for (const { threadId, turnId } of unfinished.damaged)
            console.error('turn_record_damaged', { workspaceId, threadId, turnId });
          for (const row of unfinished.turns) {
            const attempt = attemptByTurnId.get(row.turnId);
            const launched =
              hostSandboxes === null ||
              row.status !== 'Queued' ||
              attempt?.disposition === 'accepted' ||
              hostSandboxes.sandboxTurnIds.has(row.turnId) ||
              (attempt !== undefined && hostSandboxes.stoppedAttemptIds.has(attempt.attemptId));
            if (hostSandboxes !== null && launched && attempt?.disposition === 'not_accepted') {
              // The Worker never got its Turn. Core may have stopped before the Host made a Sandbox,
              // so this ending does not name a package.
              if (attempt.phase === 'open') {
                await updateWorkerAttemptOffMain(
                  dataRoot,
                  {
                    kind: 'closing',
                    attemptId: attempt.attemptId,
                    terminalCause: 'core_restarted_before_launch',
                  },
                  shutdown
                );
              }
              await safeEndTurn(row.workspaceId, row.turnId, {
                outcome: 'failed',
                completedAt: new Date().toISOString(),
                error: {
                  code: 'core_restarted_before_launch',
                  message: 'Core restarted before the Worker started. Send the request again.',
                },
              });
            } else if (launched) {
              // The cleanup of the Worker can have closed its attempt before the Turn ended.
              const launch = attempt ?? (await readEffectiveLaunchOffMain(dataRoot, row, shutdown));
              const { launchId, inputRef: packageSnapshotId } = launch ?? {};
              if (hostSandboxes !== null && launch && launchId && packageSnapshotId) {
                const { attemptId, requestId } = launch;
                const { threadId, turnId } = row;
                const worker = { workspaceId, threadId, turnId, attemptId, launchId };
                const isKept = await reportedTurns.keep(
                  { ...worker, packageSnapshotId, requestId },
                  row.isToStop,
                  shutdown
                );
                if (isKept) continue;
              }
              // Core restarted while a Worker was running (or Host store is held): outcome is unknown, project as interrupted (A3 / T11-T13)!
              if (attempt && attempt.phase === 'open') {
                await updateWorkerAttemptOffMain(
                  dataRoot,
                  {
                    kind: 'closing',
                    attemptId: attempt.attemptId,
                    disposition: 'unknown',
                    terminalCause: 'core_restarted_during_execution',
                  },
                  shutdown
                );
              }
              const error = {
                code: 'worker_outcome_unknown',
                message:
                  hostSandboxes === null
                    ? 'Core restarted while the Host store was unavailable; the Worker outcome is unknown.'
                    : 'Core restarted while the Worker was running; its outcome is unknown.',
              };
              await safeEndTurn(row.workspaceId, row.turnId, {
                outcome: 'interrupted',
                completedAt: new Date().toISOString(),
                error,
                ...(launchId && packageSnapshotId
                  ? {
                      transcript: {
                        launchId,
                        packageSnapshotId,
                        policyDigest: await readAdmittedPolicyDigest(
                          { workspaceId, databasePath: target.dbPath },
                          { launchId, snapshotId: packageSnapshotId }
                        ),
                        files: uncollectedTranscript('unknown', 'core_restarted'),
                        problem: error,
                      },
                    }
                  : {}),
              });
            } else {
              // Crash fell before any Worker or Sandbox existed: resume ONLY with verified durable scheduler ownership (A4).
              try {
                if (row.triggerActor.kind === 'automation') {
                  const reservation = await findSchedulerAdmissionForStartOffMain(dataRoot, {
                    turnId: row.turnId,
                  });
                  if (reservation && automationStore) {
                    await beginAutomationTurn({
                      workspaceId: row.workspaceId,
                      threadId: row.threadId,
                      turnId: row.turnId,
                      queueEntryId: reservation.queueEntryId,
                    });
                    continue;
                  }
                  throw new OperationError(
                    'recovery_required',
                    'Queued Automation Turn is missing its verified reservation after restart.',
                    409
                  );
                }
                if (!attempt || !attempt.requestId || !attempt.launchId || !attempt.inputRef) {
                  throw new OperationError(
                    'recovery_required',
                    'Queued Worker Turn has no durable scheduler admission after restart; submit a new request.',
                    409
                  );
                }
                const history = workspaceHistory(dataRoot, row.workspaceId, CORE_CALLER);
                const storedTurn = await getTurnMetadata(history, row.turnId);
                const parsedCredential = attempt.credentialRefJson
                  ? (JSON.parse(attempt.credentialRefJson) as TurnStart['credential'])
                  : null;
                const parsedStorageChoice = attempt.workerStorageChoiceJson
                  ? (JSON.parse(attempt.workerStorageChoiceJson) as TurnStart['storageChoice'])
                  : null;
                const admission = await findSchedulerAdmissionForTurnOffMain(dataRoot, {
                  workspaceId: row.workspaceId,
                  threadId: row.threadId,
                  turnId: row.turnId,
                });
                if (
                  storedTurn.threadId !== row.threadId ||
                  !admission ||
                  admission.queueEntryId !== attempt.queueEntryId ||
                  admission.status !== 'admitted' ||
                  admission.requestId !== attempt.requestId
                ) {
                  throw new OperationError(
                    'recovery_required',
                    'Queued Worker Turn does not match its admission.',
                    409
                  );
                }
                const claim: WorkerTurnClaim = {
                  status: 'claimed',
                  queueEntryId: attempt.queueEntryId,
                  attemptId: attempt.attemptId,
                  launchId: attempt.launchId,
                  packageSnapshotId: attempt.inputRef,
                  phase: attempt.phase,
                  disposition: attempt.disposition,
                  workspaceRootsJson: attempt.workspaceRootsJson,
                };
                enqueueJob(
                  {
                    turn: {
                      workspaceId: row.workspaceId,
                      threadId: row.threadId,
                      turnId: row.turnId,
                    },
                    start: {
                      requestId: attempt.requestId,
                      modelId: attempt.modelId,
                      storageChoice: parsedStorageChoice,
                      credential: parsedCredential,
                      serverAdminTokenId: attempt.serverAdminTokenId,
                    },
                    inputRef: admission.inputRef,
                    claim,
                    storedTurn,
                  },
                  attempt.createdAt
                );
              } catch (error) {
                if (attempt) {
                  await updateWorkerAttemptOffMain(
                    dataRoot,
                    {
                      kind: 'close',
                      attemptId: attempt.attemptId,
                      terminalCause: 'core_restarted_before_launch',
                      admissionStatus: 'cancelled',
                    },
                    shutdown
                  ).catch(() => {});
                }
                await safeEndTurn(row.workspaceId, row.turnId, {
                  outcome: 'failed',
                  completedAt: new Date().toISOString(),
                  error: {
                    code: 'core_restarted_before_launch',
                    message: errorMessageOf(
                      error,
                      'Core restarted before this Turn started. Send the request again.'
                    ),
                  },
                });
              }
            }
          }
        }
      );

      if (hostSandboxes === null) {
        preparingBeforePlacementTurns.clear();
        rebuildWorkspaceRing();
        return;
      }

      // The walk above reads one Workspace after the other. The Turns get their places in the order in
      // which Core admitted them, which is the order of this list.
      const inOrder = await listOpenWorkerAttemptsOffMain(dataRoot, shutdown);
      const admitted = new Map(inOrder.map(({ attemptId }, index) => [attemptId, index]));
      const orderOf = ({ claim }: QueuedWorkerJob) =>
        admitted.get(claim.attemptId) ?? admitted.size;
      queue.sort((one, other) => orderOf(one) - orderOf(other));
      preparingBeforePlacementTurns.clear();
      for (const { turn } of queue) {
        preparingBeforePlacementTurns.set(turn.turnId, turn.workspaceId);
      }
      rebuildWorkspaceRing();

      // CR-PLACE-RELEASE-1222 (A1): Before serving the first /objects/exchange or any JOIN/bind,
      // lock EVERY busy/allocating Sandbox to whole-stop (begin-stop: S2/S6/S7 or S3/S8/S9) and
      // advance its standing host_desired_objects row from 'run' to 'absent' (or Mark-0 'forget').
      // Preserve cleanly quiescent mounted collection-hold Sandboxes so source bytes stay readable.
      const postTurnSandboxes = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
      for (const sandbox of postTurnSandboxes) {
        if (isSandboxOwnedByActiveRun(sandbox.sandboxRuntimeId)) continue;
        const closedAttempts = new Set<string>();
        for (const member of sandbox.members) {
          if (member.participantState === 'disposed') continue;
          if (member.attemptPhase !== 'open' || closedAttempts.has(member.attemptId)) continue;
          closedAttempts.add(member.attemptId);
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'closing',
              attemptId: member.attemptId,
              ...(member.attemptDisposition === 'not_accepted'
                ? { terminalCause: 'core_restarted_before_launch' }
                : reportedTurns.has(member.turnId)
                  ? { terminalCause: 'core_restarted_after_the_report' }
                  : { disposition: 'unknown', terminalCause: 'core_restarted_during_execution' }),
            },
            shutdown
          ).catch(() => {});
        }
        if (
          sandbox.attemptId &&
          sandbox.attemptPhase === 'open' &&
          !closedAttempts.has(sandbox.attemptId)
        ) {
          await updateWorkerAttemptOffMain(
            dataRoot,
            {
              kind: 'closing',
              attemptId: sandbox.attemptId,
              ...(sandbox.attemptDisposition === 'not_accepted'
                ? { terminalCause: 'core_restarted_before_launch' }
                : sandbox.turnId && reportedTurns.has(sandbox.turnId)
                  ? { terminalCause: 'core_restarted_after_the_report' }
                  : { disposition: 'unknown', terminalCause: 'core_restarted_during_execution' }),
            },
            shutdown
          ).catch(() => {});
        }
        if (isHeldForItsFiles(sandbox)) {
          if (sandbox.drainState === 'draining' && sandbox.drainCutoffAt !== null) {
            scheduleDrainCutoff(sandbox.sandboxRuntimeId, sandbox.drainCutoffAt);
          }
          continue;
        }
        if (sandbox.lifecycleState === 'allocating' || sandbox.lifecycleState === 'open') {
          const backendSessionId = sandbox.backendSessionId ?? sandbox.sandboxRuntimeId;
          const packageSnapshotId = sandbox.packageSnapshotId ?? sandbox.sandboxRuntimeId;
          const attemptId = sandbox.attemptId ?? sandbox.sandboxRuntimeId;
          const stopRequestId =
            sandbox.stopRequestId ??
            sandbox.desiredDeleteRequestId ??
            deriveNanoHostSandboxDeleteRequestId(
              { backendSessionId, packageSnapshotId },
              attemptId,
              sandbox.sandboxRuntimeId
            );
          const stopDeadlineAt =
            sandbox.stopDeadlineAt ?? new Date(Date.now() + STOP_DEADLINE_MS).toISOString();
          await mutateExecutionSandboxLifecycleOffMain(
            dataRoot,
            {
              kind: 'begin-stop',
              sandboxRuntimeId: sandbox.sandboxRuntimeId,
              stopRequestId,
              stopDeadlineAt,
            },
            shutdown
          );
        }
      }
      // An attempt that no Worker got can outlive its Turn. Without a Sandbox nobody else closes it.
      const withSandbox = new Set([
        ...postTurnSandboxes.flatMap(membersHeldBy).map((member) => member.attemptId),
        ...hostSandboxes.stoppedAttemptIds,
      ]);
      for (const { workspaceId, threadId, turnId, attemptId, disposition } of inOrder) {
        if (disposition !== 'not_accepted' || withSandbox.has(attemptId)) continue;
        const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
        const turn = await getTurnMetadata(history, turnId).catch(() => null);
        if (!turn || !isTurnTerminalStatus(turn.status)) continue;
        const ended = { workspaceId, threadId, turnId };
        void holdThread(
          ended,
          closeUnplacedAttempt(ended, {
            kind: 'close',
            attemptId,
            terminalCause: 'turn_already_ended',
          })
        );
      }
      await withdrawClosedSandboxDesiredObjectsOffMain(dataRoot, undefined, {
        signal: shutdown,
      });
      await settlePostStoppedTailItems(shutdown);
      await syncStoredStopWishes(shutdown);
    },

    start() {
      runnerStartedAtMs = performance.now();
      observeHostReadiness();
      isRecovered = true;
      if (
        !unsubscribeDesiredCommits &&
        typeof hosts.objectExchange?.subscribeDesiredCommits === 'function'
      ) {
        unsubscribeDesiredCommits = hosts.objectExchange.subscribeDesiredCommits(() => {
          wakeCapacityWatchers();
        });
      }
      if (queue.length > 0) notifyPump();
      void triggerReconcileUnreleasedSandboxes();
      if (hasPendingStopWishes()) ensureStopWishHostWatcher();
    },

    async stop() {
      for (const job of queue) endQueueWatch(job);
      clearReconcileRetry();
      unsubscribeDesiredCommits?.();
      unsubscribeDesiredCommits = null;
      for (const id of [...drainCutoffTimers.keys()]) clearDrainCutoffTimer(id);
      for (const live of liveSandboxes.values()) live.becameReady.resolve();
      wakeWaiter?.();
      wakeWaiter = null;
      for (const wake of [...capacityWaiters]) {
        capacityWaiters.delete(wake);
        wake();
      }
      for (const [turnId, wake] of [...readyForV1Waiters]) {
        readyForV1Waiters.delete(turnId);
        wake();
      }
      const deadline = deadlineFromTimeoutMs(LAST_ENDINGS_MS);
      for (const run of activeRuns.values()) {
        if (run.hasReported()) continue;
        broker.unregisterWorkerSession(run.snapshotId);
        broker.unregisterHarness(run.sandboxBindingRef);
      }
      if (reconcileAllInFlight) {
        await Promise.race([reconcileAllInFlight, delay(2_000)]);
      }
      const ended = Promise.all([
        pumpPromise,
        ...placingJobs,
        ...[...threadHolds].map(({ end }) => end),
      ]);
      await Promise.race([
        ended,
        delay(Math.max(0, remainingTimeMs(deadline) - (LAST_ENDINGS_MS - LAST_RESULTS_MS))),
      ]);
      resultsOver.abort();
      await Promise.race([ended, delay(remainingTimeMs(deadline))]);
      while (admittedContextWork.size > 0 && remainingTimeMs(deadline) > 0) {
        await awaitWithin(Promise.all([...admittedContextWork]), deadline);
      }
      const endings = [...waitingEndings.values()].map(({ stored }) => stored);
      await Promise.race([Promise.all(endings), delay(remainingTimeMs(deadline))]);
      for (const waiting of queue) waiting.queueWait.finish('unknown');
      endingsOver.abort();
    },
  };
}
