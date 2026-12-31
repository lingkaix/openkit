import { randomUUID } from 'node:crypto';
import type { TurnSandboxDrain, TurnStartWait } from '@openkit/app-api-schemas';
import {
  type ActorRef,
  ActorRefSchema,
  allocateEntityId,
  canonicalJsonText,
  deriveEntityId,
  NanoHostPhysicalEpochSchema,
  ReasoningEffortSchema,
  readRetainedV1,
  responsibleUserIdForActor,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type HostTransferObjectSpec,
  NativeEnvironmentRecordSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent, readTurnInterruptAudit } from '../audit-events.js';
import {
  sameWorkspaceSnapshot,
  type WorkspaceSnapshotPair,
  WorkspaceSnapshotPairSchema,
} from '../files/workspace-collect-wire.js';
import {
  readUnavailableWorkerFiles,
  readUncollectedRecords,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  recordUnavailableWorkerFiles,
  UnavailableFilesCauseSchema,
  type UnavailableWorkerFiles,
  type UncollectedRecords,
  type UncollectedWorker,
  type WorkspaceCollectionIdentity,
  type WorkspaceCollectionOutcome,
  type WorkspaceSnapshotCursor,
} from '../files/workspace-snapshot-chain.js';
import { workerInputId } from '../history/turn-command-operations.js';
import {
  type DamagedTurn,
  decodeStoredTurnRow,
  readEachTurn,
  type StoredTurnColumns,
  type TurnRow,
} from '../history/turn-record.js';
import { isHostFenceRecorded } from '../hosts/host-fence-records.js';
import type { StoredNanoHostDesiredObject } from '../hosts/nanohost-desired-objects-codecs.js';
import {
  readNanoHostDesiredObject,
  readNanoHostLastSync,
} from '../hosts/nanohost-desired-objects-native.js';
import { createNanoHostEffectRequest } from '../hosts/nanohost-effect-identity.js';
import type { SchedulerAdmissionAuthorityRecord } from '../policy/worker-lineage-authorizer.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { readAgent } from '../storage/lifecycle-bindings-agents.js';
import {
  nextStopRepeat,
  onlineHostSubject,
  type SandboxParticipantSubjectKey,
  stopCarriage,
} from '../storage/lifecycle-bindings-execution.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
} from '../storage/lifecycle-commit-p03.js';
import { CORE_CALLER, parseStorageCaller, type StorageCaller } from '../storage/storage-caller.js';
import type { ApprovedStorageRefusalCode } from '../storage/storage-refusals.js';
import { readAgentEnvironmentPackageSnapshotByIdOffMain } from './aep-snapshot-store.js';
import {
  parseSchedulerWorkerStorageChoice,
  SchedulerCredentialRefSchema,
  StoredSchedulerWorkspaceRootV1Schema,
  schedulerAdmissionInputHash,
} from './scheduler-records.js';
import { isWaitingFull } from './scheduler-storage-ops.js';
import {
  isBusyRefusalAttemptRow,
  readWorkerBackendSessionOffMain,
  type StoredExecutionAttemptSelectionRow,
  selectEffectiveAttemptForTurnInTx,
  withNanoHostStore,
} from './worker-backend-session-storage-ops.js';
import { carriesOutcomes } from './worker-outcomes.js';

export {
  isBusyRefusalAttemptRow,
  type StoredExecutionAttemptSelectionRow,
  selectEffectiveAttemptForTurnInTx,
};

import { coreTarget, nanohostTarget, workspaceTarget } from '../storage/workspace-target.js';

const sha256Schema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const storeIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SANDBOX_RELEASE_HANDOFF_KEY_PREFIX = 'execution.sandbox_release_handoff:';

function sandboxReleaseHandoffKey(
  sandboxRuntimeId: string,
  attemptId: string,
  packageSnapshotId: string
): string {
  return `${SANDBOX_RELEASE_HANDOFF_KEY_PREFIX}${sandboxRuntimeId}:${attemptId}:${packageSnapshotId}`;
}

/** Deterministic Files capture collection id bound to the immutable original execution occupation. */
export function deriveExecutionCaptureCollectionId(input: {
  readonly workspaceId: string;
  readonly sandboxRuntimeId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  readonly workSlot: string;
}): string {
  const hex = sha256CanonicalJson({
    kind: 'execution-capture-v1',
    workspaceId: input.workspaceId,
    sandboxRuntimeId: input.sandboxRuntimeId,
    attemptId: input.attemptId,
    launchId: input.launchId,
    packageSnapshotId: input.packageSnapshotId,
    storageRef: input.storageRef,
    attachmentGeneration: input.attachmentGeneration,
    workSlot: input.workSlot,
  });
  return `col_${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The key of the one collection of the files of a Worker, and the ID of a Host transfer that carries
 * it. Both follow from the original occupation, so a restart finds the same ones.
 *
 * @param request Which request for the same files this is. Reading them changes nothing, so Core asks
 * again when a request ended without an answer.
 */
export function executionCaptureKey(
  input: Parameters<typeof deriveExecutionCaptureCollectionId>[0],
  request = 1
): { readonly collectionId: string; readonly transferId: string } {
  const collectionId = deriveExecutionCaptureCollectionId(input);
  const { sandboxRuntimeId: backendSessionId, packageSnapshotId, attemptId } = input;
  const { requestId: transferId } = createNanoHostEffectRequest(
    { backendSessionId, packageSnapshotId },
    attemptId,
    'workspace.collect',
    { mode: 'capture', collectionId, ...(request > 1 ? { request } : {}) }
  );
  return { collectionId, transferId };
}

const SandboxReleaseHandoffRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sandboxRuntimeId: z.string().min(1),
  sandboxBindingRef: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.number().int().positive(),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  attemptId: z.string().min(1),
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
  storageRef: z.string().min(1),
  scopeDigest: sha256Schema,
  attachmentGeneration: z.number().int().positive(),
  workSlot: z.string().min(1),
  collectionId: z.string().min(1),
  outcome: z.enum(['candidate', 'empty', 'no_new_head', 'unavailable']),
  unstable: z.boolean(),
  collectionDigest: sha256Schema,
  candidateSha256: sha256Schema.nullable(),
  candidateByteLength: z.number().int().positive().nullable(),
  verifiedAt: z.string().min(1),
});
/** Durable Core handoff record proving Files committed one original member's Workspace collection. */
export type SandboxReleaseHandoffRecord = z.output<typeof SandboxReleaseHandoffRecordSchema>;

const RecordSandboxReleaseHandoffInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  sandboxRuntimeId: z.string().min(1),
  sandboxBindingRef: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  expectedDbGeneration: z.number().int().positive().optional(),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  attemptId: z.string().min(1),
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
  storageRef: z.string().min(1),
  scopeDigest: sha256Schema,
  attachmentGeneration: z.number().int().positive(),
  workSlot: z.string().min(1),
  collectionId: z.string().min(1),
});
type RecordSandboxReleaseHandoffInput = z.output<typeof RecordSandboxReleaseHandoffInputSchema>;

const CollectedWorkerSchema = RecordSandboxReleaseHandoffInputSchema.omit({
  caller: true,
  collectionId: true,
  expectedDbGeneration: true,
}).extend({ runtimeTargetId: z.string().min(1) });
/** One Worker whose files Core collects, by the facts of its original occupation. */
export type CollectedWorker = z.output<typeof CollectedWorkerSchema>;

const UnavailableFilesInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  worker: CollectedWorkerSchema,
  cause: UnavailableFilesCauseSchema,
  /**
   * How the Sandbox ended: its own Host process proved the stop, another process took the place of that
   * one, or an administrator fenced the Host for good. Null while the Sandbox still runs. Core checks the
   * proof against its own records.
   */
  sandboxEnd: z
    .union([
      z.strictObject({
        originPhysicalEpoch: NanoHostPhysicalEpochSchema,
        successorPhysicalEpoch: NanoHostPhysicalEpochSchema.nullable(),
      }),
      z.strictObject({ isHostFenced: z.literal(true) }),
    ])
    .nullable(),
});
type UnavailableFilesInput = z.output<typeof UnavailableFilesInputSchema>;
/** The proof that a Sandbox ended, as the record of its files needs it. */
export type SandboxEnd = NonNullable<UnavailableFilesInput['sandboxEnd']>;

/** SHA-256 over the text of the credential for tools and of the one for models, in this order. */
const LoopbackDigestsSchema = z
  .tuple([z.string().regex(/^[0-9a-f]{64}$/), z.string().regex(/^[0-9a-f]{64}$/)])
  .refine(([capability, inference]) => capability !== inference);
export type LoopbackDigests = z.output<typeof LoopbackDigestsSchema>;
const ReadLoopbackDigestsInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  attemptId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
});
type ReadLoopbackDigestsInput = z.output<typeof ReadLoopbackDigestsInputSchema>;
const LoopbackDigestsInputSchema = ReadLoopbackDigestsInputSchema.extend({
  digests: LoopbackDigestsSchema,
});
type LoopbackDigestsInput = z.output<typeof LoopbackDigestsInputSchema>;

const ReadSandboxCaptureStateInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  storageRef: z.string().min(1),
  workSlot: z.string().min(1),
  worker: CollectedWorkerSchema.optional(),
});
type ReadSandboxCaptureStateInput = z.output<typeof ReadSandboxCaptureStateInputSchema>;

const AttachedWorkersInputSchema = ReadSandboxCaptureStateInputSchema.omit({ worker: true }).extend(
  {
    afterGeneration: z.number().int().nonnegative(),
    beforeGeneration: z.number().int().positive().optional(),
  }
);
type AttachedWorkersInput = z.output<typeof AttachedWorkersInputSchema>;

/** Whether an earlier attached Worker had a Git repository source, had none, or could not be verified. */
export type AttachedWorkerGitSourceState = 'none' | 'git' | 'unknown';

/** One Worker that attached to a directory and may have worked there. */
export interface AttachedWorker extends UncollectedWorker {
  readonly gitSourceState: AttachedWorkerGitSourceState;
}

/** The last known files of a work slot and, for one Worker, what Core already has of its files. */
export interface SandboxCaptureStateResult extends UncollectedRecords {
  readonly cursor: WorkspaceSnapshotCursor | null;
  readonly workspaceLifecycleState: string | null;
  readonly attachedWorkers?: readonly AttachedWorker[] | undefined;
  readonly capture: {
    readonly collectionId: string;
    /** Whether the Workspace has the files, or the record that they are not available. */
    readonly isCommitted: boolean;
    /** Core asks the Host only after it proved that the Worker is done. */
    readonly request: CaptureRequest;
  } | null;
}

/** Member/package lineage belonging to one open or stopped Execution Sandbox. */
export interface OpenExecutionSandboxMember {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly storageRef: string | null;
  readonly attachmentGeneration: number | null;
  readonly workSlotRef: string | null;
  readonly participantState: 'claimed' | 'closing' | 'disposed' | null;
  readonly backendState: string | null;
  readonly workspaceHandoffState: string | null;
  readonly attemptPhase: 'open' | 'closing' | 'closed' | null;
  readonly attemptDisposition: 'not_accepted' | 'accepted' | 'unknown' | null;
  readonly requiresCollection: boolean;
}

/** Co-resident open participant visible to `work.peer.list` / `work.peer.read` in one Sandbox incarnation. */
export interface SandboxPeerParticipant {
  readonly participantId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly agentId: string;
  readonly runtime: string;
  readonly state: 'claimed' | 'closing';
}

/** Open Sandbox peer snapshot for one calling Turn. */
export interface SandboxPeersForTurn {
  readonly sandboxRuntimeId: string;
  readonly callerParticipantId: string;
  readonly peers: readonly SandboxPeerParticipant[];
}

/** Post-Stopped Sandbox tail item whose backend session or scheduler attempt still needs settlement. */
export interface UnsettledStoppedSandboxItem {
  readonly sandboxRuntimeId: string;
  readonly sandboxBindingRef: string;
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  /** Null for a joiner that was refused before its start. */
  readonly backendState: string | null;
  readonly attemptPhase: 'open' | 'closing' | 'closed' | null;
  readonly hasCoverage: boolean;
}

function refuseExecution(
  code: ApprovedStorageRefusalCode,
  check: string,
  stage: 'validate' | 'authorize' | 'load' | 'execute'
): never {
  throw new StorageOperationRefusalError(code, { owner: 'Execution', check, stage });
}

function isExecutionRecoveryRequiredError(error: unknown): error is StorageOperationRefusalError {
  return error instanceof StorageOperationRefusalError && error.code === 'recovery_required';
}

function authorizeCoreOnly(
  _ctx: unknown,
  input: { readonly caller: StorageCaller }
): StorageAuthorityDecision<StorageCaller> {
  return input.caller.kind === 'core'
    ? { allowed: true, grant: CORE_CALLER }
    : { allowed: false, refusal: 'forbidden' };
}

function parseInput<T>(schema: z.ZodType<T>, payload: unknown, check: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    refuseExecution('invalid_request', check, 'validate');
  }
  return parsed.data;
}

const ClaimTurnInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  queueEntryId: z.string().min(1),
  backendId: z.string().min(1),
  requestId: z.string().min(1),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  inputId: z.string().min(1),
  inputDigest: storeIdSchema,
  triggerActor: ActorRefSchema,
  requestedAgentId: z.string().min(1),
  profileRef: z.string().min(1).nullable().optional(),
  modelId: z.string().min(1).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  workerStorageChoice: z.unknown().nullable().optional(),
  /** The source of the Task at this moment. The first claim of a Turn pins it, also when it is none. */
  workspaceRoots: z.array(StoredSchedulerWorkspaceRootV1Schema).default([]),
  credentialRef: SchedulerCredentialRefSchema.nullable().optional(),
  serverAdminTokenId: z.string().min(1).nullable().optional(),
  attemptId: z.string().min(1),
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
  /** How many others wait in Execution, or null when this Turn may wait beyond the bound. */
  othersWaiting: z.number().int().nonnegative().nullable(),
});
type ClaimTurnInput = z.output<typeof ClaimTurnInputSchema>;

/** Durable claim result for one admitted Worker Turn. */
export interface WorkerTurnClaim {
  readonly status: 'claimed' | 'already-owned';
  readonly queueEntryId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  /** The source that the Turn was accepted with, as stored. */
  readonly workspaceRootsJson: string;
}

/** The claim, or why there is none: an earlier attempt still holds the Thread, or too many Turns wait. */
export type WorkerTurnClaimResult =
  | WorkerTurnClaim
  | { readonly status: 'thread-held' }
  | { readonly status: 'too-many-wait' };

const UpdateAttemptInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('accept'),
    attemptId: z.string().min(1),
    bindingRef: z.string().min(1),
    operationId: z.string().min(1),
    deadline: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('closing'),
    attemptId: z.string().min(1),
    /** `not_accepted` says that the Worker never got its Turn. It stays, whatever comes later. */
    disposition: z.enum(['unknown', 'not_accepted']).optional(),
    terminalCause: z.string().min(1).nullable().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close'),
    attemptId: z.string().min(1),
    terminalCause: z.string().min(1).nullable().optional(),
    admissionStatus: z.enum(['admitted', 'denied', 'cancelled']).optional(),
    denialReason: z.enum(['queue-full', 'authority-denied', 'invalid-request']).optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close-cancelled-queued'),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    terminalCause: z.string().min(1).nullable().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close-unsubmitted-authority-denied'),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    queueEntryId: z.string().min(1),
    terminalCause: z.string().min(1).nullable().optional(),
    preserveReservationAsAdmitted: z.boolean().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('replace-pre-t1'),
    attemptId: z.string().min(1),
    nextAttemptId: z.string().min(1),
    nextLaunchId: z.string().min(1),
    nextPackageSnapshotId: z.string().min(1),
  }),
]);
type UpdateAttemptInput = z.output<typeof UpdateAttemptInputSchema>;

/** Summary of one open or closing Scheduler execution attempt in `core.sqlite`. */
export interface OpenWorkerAttemptSummary {
  readonly attemptId: string;
  readonly queueEntryId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string | null;
  readonly inputRef: string | null;
  readonly bindingRef: string | null;
  readonly phase: 'open' | 'closing' | 'closed';
  readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
  readonly operationId: string | null;
  readonly terminalCause: string | null;
  readonly requestId: string | null;
  readonly backendId: string;
  readonly requestedAgentId: string;
  readonly modelId: string | null;
  readonly workerStorageChoiceJson: string | null;
  readonly serverAdminTokenId: string | null;
  readonly credentialRefJson: string | null;
  readonly workspaceRootsJson: string;
  readonly createdAt: string;
}

/** Which launch ran a Turn, with which package. */
export type EffectiveLaunch = Pick<
  StoredExecutionAttemptSelectionRow,
  'attemptId' | 'launchId' | 'inputRef'
> & { readonly requestId: string | null };

const EffectiveLaunchInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
});

const FindAdmissionForWorkerInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  launchId: z.string().min(1),
  packageSnapshotId: z.string().min(1),
  /** Also answers for a Worker that ended, whose request can still wait for a person. */
  mayHaveEnded: z.boolean().optional(),
});
type FindAdmissionForWorkerInput = z.output<typeof FindAdmissionForWorkerInputSchema>;

/** Closed reason vocabulary for a durable Sandbox drain commit (`sbx-drain:<sbx>`). */
export const SandboxDrainReasonSchema = z.enum([
  'member-stop-unproved',
  'sharing-parity-broken',
  'credential-withdrawn',
]);
export type SandboxDrainReason = z.output<typeof SandboxDrainReasonSchema>;

/** Closed reason vocabulary for a durable Sandbox token-fence commit (`sbx-fence:<sbx>`). */
export const SandboxTokenFenceReasonSchema = z.enum([
  'sharing-parity-broken',
  'credential-withdrawn',
]);
export type SandboxTokenFenceReason = z.output<typeof SandboxTokenFenceReasonSchema>;

const SandboxDrainAdmittedParticipantSchema = z.strictObject({
  participantId: z.string().min(1),
  attemptId: z.string().min(1),
  turnId: TurnIdSchema,
  deadlineAt: z.iso.datetime().nullable(),
});

const SandboxDrainMissingDeadlineDecisionSchema = z.strictObject({
  fallbackAt: z.iso.datetime(),
  reason: z.literal('participant-deadline-unrecorded'),
});

/**
 * Single-owner upper bound (1 hour from `drainedAt`) on `missingDeadlineDecision.fallbackAt`
 * when an admitted sibling lacks a stored deadline (`A-SBX-34`).
 */
export const MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS = 3_600_000;

/**
 * Closed v1 payload stored in `lifecycle_original_commits.intent_json` for `sbx-drain:<sbx>`.
 * Cutoff is computed on read via `deriveSandboxDrainCutoffAt` from `admittedParticipants` (plus
 * `missingDeadlineDecision.fallbackAt` when any admitted participant lacked a recorded deadline).
 */
export const SandboxDrainIntentV1Schema = z
  .strictObject({
    schemaVersion: z.literal(1),
    workspaceId: WorkspaceIdSchema,
    dbGeneration: z.number().int().positive(),
    sandboxIncarnation: z.string().min(1),
    reason: SandboxDrainReasonSchema,
    drainedAt: z.iso.datetime(),
    triggerParticipantId: z.string().min(1).nullable(),
    admittedParticipants: z.array(SandboxDrainAdmittedParticipantSchema),
    missingDeadlineDecision: SandboxDrainMissingDeadlineDecisionSchema.optional(),
  })
  .superRefine((value, context) => {
    const hasMissingDeadline = value.admittedParticipants.some(
      (entry) => entry.deadlineAt === null
    );
    if (hasMissingDeadline && !value.missingDeadlineDecision) {
      context.addIssue({
        code: 'custom',
        message:
          'missingDeadlineDecision is required when any admitted participant lacks a deadline.',
      });
    }
    if (!hasMissingDeadline && value.missingDeadlineDecision) {
      context.addIssue({
        code: 'custom',
        message:
          'missingDeadlineDecision must be omitted when every admitted participant has a deadline.',
      });
    }
    if (value.missingDeadlineDecision) {
      const drainedAtMs = Date.parse(value.drainedAt);
      const fallbackMs = Date.parse(value.missingDeadlineDecision.fallbackAt);
      if (
        !Number.isFinite(drainedAtMs) ||
        !Number.isFinite(fallbackMs) ||
        fallbackMs < drainedAtMs ||
        fallbackMs > drainedAtMs + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS
      ) {
        context.addIssue({
          code: 'custom',
          message:
            'missingDeadlineDecision.fallbackAt must fall within MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS of drainedAt.',
        });
      }
    }
  });
export type SandboxDrainIntentV1 = z.output<typeof SandboxDrainIntentV1Schema>;

/**
 * Closed v1 payload stored in `lifecycle_original_commits.intent_json` for `sbx-fence:<sbx>`.
 * Once written, every Worker token of the Sandbox stays refused until the whole-Sandbox stop is
 * proved, including after a sibling closes leaving one Worker and across Core restarts.
 */
export const SandboxTokenFenceIntentV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.number().int().positive(),
  sandboxIncarnation: z.string().min(1),
  reason: SandboxTokenFenceReasonSchema,
  fencedAt: z.iso.datetime(),
});
export type SandboxTokenFenceIntentV1 = z.output<typeof SandboxTokenFenceIntentV1Schema>;

/**
 * Computes the Draining cutoff timestamp from the stored admitted set (DM-1: cutoff is never
 * stored as a second copy beside the deadlines). Returns `drainedAt` when no sibling remains.
 */
export function deriveSandboxDrainCutoffAt(intent: SandboxDrainIntentV1): string {
  const candidates: string[] = [];
  for (const member of intent.admittedParticipants) {
    if (member.deadlineAt !== null) candidates.push(member.deadlineAt);
  }
  if (intent.missingDeadlineDecision) {
    candidates.push(intent.missingDeadlineDecision.fallbackAt);
  }
  if (candidates.length === 0) return intent.drainedAt;
  let latest = candidates[0]!;
  for (const candidate of candidates.slice(1)) {
    if (Date.parse(candidate) > Date.parse(latest)) latest = candidate;
  }
  return latest;
}

/** Whether durable Sandbox state fences every Worker token until stop proof. */
export function isSandboxTokenFencedByDrain(
  drainIntent: SandboxDrainIntentV1 | null,
  tokenFence: SandboxTokenFenceIntentV1 | null = null
): boolean {
  if (tokenFence !== null) return true;
  return (
    drainIntent !== null &&
    (drainIntent.reason === 'sharing-parity-broken' ||
      drainIntent.reason === 'credential-withdrawn')
  );
}

/** Closed v1 payload stored in `lifecycle_original_commits.intent_json` for `sp-j1:...`. */
export const ParticipantCloseIntentV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.number().int().positive(),
  sandboxIncarnation: z.string().min(1),
  participantId: z.string().min(1),
  closeRef: z.string().min(1),
  closeDeadlineAt: z.iso.datetime(),
});
export type ParticipantCloseIntentV1 = z.output<typeof ParticipantCloseIntentV1Schema>;
export type DecodedParticipantCloseIntent = {
  readonly kind: 'v1';
  readonly intent: ParticipantCloseIntentV1;
};

/** Closed v1 payload stored in `lifecycle_original_commits.intent_json` for `sp-j2:...`. */
export const ParticipantDisposeIntentV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaceId: WorkspaceIdSchema,
  dbGeneration: z.number().int().positive(),
  sandboxIncarnation: z.string().min(1),
  participantId: z.string().min(1),
  proofKind: z.enum(['member-stopped', 'whole-cover', 'never-sent-pre-t1']),
  closeRef: z.string().min(1),
});
export type ParticipantDisposeIntentV1 = z.output<typeof ParticipantDisposeIntentV1Schema>;
export type DecodedParticipantDisposeIntent = {
  readonly kind: 'v1';
  readonly intent: ParticipantDisposeIntentV1;
};

/** Strict closed parser for `sbx-drain:<sbx>` `intent_json`; refuses corrupt or unknown versions. */
export function parseSandboxDrainIntent(rawJson: string): SandboxDrainIntentV1 {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    refuseExecution('recovery_required', 'sandbox-drain-intent-json', 'load');
  }
  const parsed = SandboxDrainIntentV1Schema.safeParse(decoded);
  if (!parsed.success) {
    refuseExecution('recovery_required', 'sandbox-drain-intent-schema', 'load');
  }
  return parsed.data;
}

/** Strict closed parser for `sbx-fence:<sbx>` `intent_json`; refuses corrupt or unknown versions. */
export function parseSandboxTokenFenceIntent(rawJson: string): SandboxTokenFenceIntentV1 {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    refuseExecution('recovery_required', 'sandbox-token-fence-intent-json', 'load');
  }
  const parsed = SandboxTokenFenceIntentV1Schema.safeParse(decoded);
  if (!parsed.success) {
    refuseExecution('recovery_required', 'sandbox-token-fence-intent-schema', 'load');
  }
  return parsed.data;
}

export function parseParticipantCloseIntent(rawJson: string): DecodedParticipantCloseIntent {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    refuseExecution('recovery_required', 'participant-close-intent-json', 'load');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    refuseExecution('recovery_required', 'participant-close-intent-object', 'load');
  }
  const v1 = ParticipantCloseIntentV1Schema.safeParse(decoded);
  if (v1.success) {
    return { kind: 'v1', intent: v1.data };
  }
  refuseExecution('recovery_required', 'participant-close-intent-schema', 'load');
}

export function parseParticipantDisposeIntent(rawJson: string): DecodedParticipantDisposeIntent {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    refuseExecution('recovery_required', 'participant-dispose-intent-json', 'load');
  }
  const v1 = ParticipantDisposeIntentV1Schema.safeParse(decoded);
  if (v1.success) {
    return { kind: 'v1', intent: v1.data };
  }
  refuseExecution('recovery_required', 'participant-dispose-intent-schema', 'load');
}

function readParticipantCloseCommitInTx(
  nanohostTx: StorageReadTx,
  sandboxRuntimeId: string,
  participantId: string
): ReturnType<typeof parseParticipantCloseIntent> | null {
  const row = nanohostTx.get<{ readonly intentJson: string }>(
    `SELECT intent_json AS intentJson
     FROM lifecycle_original_commits
     WHERE owner_module = 'Execution'
       AND object_name = 'SandboxParticipant'
       AND edge_id = 'J1'
       AND (original_key LIKE ? OR original_key = ? OR original_key = ?)
     ORDER BY committed_at DESC
     LIMIT 1`,
    `sp-j1:${sandboxRuntimeId}:${participantId}:%`,
    `sp-j1-stop:${sandboxRuntimeId}:${participantId}`,
    `sp-j1-lost:${sandboxRuntimeId}:${participantId}`
  );
  if (!row) return null;
  return parseParticipantCloseIntent(row.intentJson);
}

function readParticipantCloseDeadlineInTx(
  nanohostTx: StorageReadTx,
  sandboxRuntimeId: string,
  participantId: string
): string | null {
  const decoded = readParticipantCloseCommitInTx(nanohostTx, sandboxRuntimeId, participantId);
  return decoded?.intent.closeDeadlineAt ?? null;
}

/** A J2 no-launch proof excludes exposure only before the backend could receive files. */
function isUnusedReservationInTx(nanohostTx: StorageReadTx, participant: ParticipantRow): boolean {
  if (participant.state !== 'disposed') return false;
  const { sandboxIncarnation, participantId } = participant;
  const key = `sp-j2:${sandboxIncarnation}:${participantId}`;
  const row = nanohostTx.get<{ readonly intentJson: string; readonly originalKey: string }>(
    `SELECT intent_json AS intentJson, original_key AS originalKey
     FROM lifecycle_original_commits
     WHERE owner_module = 'Execution'
       AND object_name = 'SandboxParticipant'
       AND edge_id = 'J2'
       AND (original_key LIKE ? OR original_key = ?)
     ORDER BY committed_at DESC
     LIMIT 1`,
    `${key}:%`,
    key
  );
  if (!row) return false;
  const proof = parseParticipantDisposeIntent(row.intentJson);
  const { intent } = proof;
  return (
    intent.proofKind === 'never-sent-pre-t1' &&
    intent.sandboxIncarnation === sandboxIncarnation &&
    intent.participantId === participantId &&
    intent.workspaceId === participant.workspaceId &&
    intent.dbGeneration === participant.dbGeneration &&
    row.originalKey === `${key}:${intent.closeRef}` &&
    !nanohostTx.get(
      'SELECT 1 FROM worker_backend_sessions WHERE attempt_id = ? OR launch_id = ? LIMIT 1',
      participant.attemptId,
      participant.originalLaunchRef
    )
  );
}

function readSandboxDrainIntentInTx(
  nanohostTx: StorageReadTx,
  sandboxRuntimeId: string,
  required: boolean
): SandboxDrainIntentV1 | null {
  const row = nanohostTx.get<{ readonly intentJson: string }>(
    `SELECT intent_json AS intentJson
     FROM lifecycle_original_commits
     WHERE original_key = ?
       AND owner_module = 'Execution'
       AND object_name = 'Sandbox'`,
    `sbx-drain:${sandboxRuntimeId}`
  );
  if (!row) {
    if (required) {
      refuseExecution('recovery_required', 'sandbox-drain-intent-missing', 'load');
    }
    return null;
  }
  const parsed = parseSandboxDrainIntent(row.intentJson);
  if (parsed.sandboxIncarnation !== sandboxRuntimeId) {
    refuseExecution('recovery_required', 'sandbox-drain-intent-mismatch', 'load');
  }
  return parsed;
}

function readSandboxTokenFenceInTx(
  nanohostTx: StorageReadTx,
  sandboxRuntimeId: string
): SandboxTokenFenceIntentV1 | null {
  const row = nanohostTx.get<{ readonly intentJson: string }>(
    `SELECT intent_json AS intentJson
     FROM lifecycle_original_commits
     WHERE original_key = ?
       AND owner_module = 'Execution'
       AND object_name = 'Sandbox'`,
    `sbx-fence:${sandboxRuntimeId}`
  );
  if (!row) return null;
  const parsed = parseSandboxTokenFenceIntent(row.intentJson);
  if (parsed.sandboxIncarnation !== sandboxRuntimeId) {
    refuseExecution('recovery_required', 'sandbox-token-fence-intent-mismatch', 'load');
  }
  return parsed;
}

interface CoreSharingCredential {
  readonly responsibleUserId: string;
  readonly kind: 'token' | 'session';
  readonly tokenId: string | null;
  readonly serverAdminTokenId: string | null;
}

function assertIncomingJoinAttemptOpenInTx(
  coreTx: StorageReadTx | undefined,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
    readonly launchId: string;
  }
): void {
  if (!coreTx) {
    refuseExecution('recovery_required', 'sandbox-join-core-view-unavailable', 'load');
  }
  const row = coreTx.get<{
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string | null;
    readonly phase: string;
  }>(
    `SELECT workspace_id AS workspaceId,
            thread_id AS threadId,
            turn_id AS turnId,
            launch_id AS launchId,
            phase
     FROM scheduler_execution_attempts
     WHERE attempt_id = ?`,
    input.attemptId
  );
  if (
    !row ||
    row.phase !== 'open' ||
    row.workspaceId !== input.workspaceId ||
    row.threadId !== input.threadId ||
    row.turnId !== input.turnId ||
    row.launchId !== input.launchId
  ) {
    refuseExecution('worker_storage_fenced', 'sandbox-join-attempt-not-open', 'execute');
  }
}

/**
 * Verifies live Core authority and exact credential parity for a joining Worker and every open
 * resident inside the serialized `join-participant` transaction (`readsCore: true`).
 * Closes the TOCTOU window for Core-stored credentials, users, and tokens without a second lock.
 */
function assertCoreSharingAuthorityInTx(
  coreTx: StorageReadTx | undefined,
  now: string,
  joiner: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
  },
  openResidents: readonly {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
  }[]
): void {
  if (!coreTx) {
    refuseExecution('recovery_required', 'sandbox-join-core-view-unavailable', 'load');
  }
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    refuseExecution('recovery_required', 'sandbox-join-clock-invalid', 'execute');
  }

  const resolveActiveAdminToken = (tokenId: string, ownerUserId: string): boolean => {
    const token = coreTx.get<{
      readonly ownerUserId: string;
      readonly scope: string;
      readonly status: string;
      readonly expiresAt: string;
      readonly revokedAt: string | null;
    }>(
      `SELECT owner_user_id AS ownerUserId,
              scope,
              status,
              expires_at AS expiresAt,
              revoked_at AS revokedAt
       FROM openkit_access_tokens
       WHERE token_id = ?`,
      tokenId
    );
    if (!token) return false;
    const expiresMs = Date.parse(token.expiresAt);
    return (
      token.ownerUserId === ownerUserId &&
      token.scope === 'server-admin' &&
      token.status === 'active' &&
      token.revokedAt === null &&
      Number.isFinite(expiresMs) &&
      expiresMs > nowMs
    );
  };

  const readCredential = (member: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
  }): CoreSharingCredential => {
    const row = coreTx.get<{
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly triggerActorJson: string;
      readonly serverAdminTokenId: string | null;
      readonly credentialRefJson: string | null;
    }>(
      `SELECT a.workspace_id AS workspaceId,
              a.thread_id AS threadId,
              a.turn_id AS turnId,
              e.trigger_actor_json AS triggerActorJson,
              e.server_admin_token_id AS serverAdminTokenId,
              e.credential_ref_json AS credentialRefJson
       FROM scheduler_execution_attempts a
       JOIN scheduler_admission_entries e
         ON e.queue_entry_id = a.queue_entry_id
        AND e.workspace_id = a.workspace_id
        AND e.thread_id = a.thread_id
        AND e.turn_id = a.turn_id
       WHERE a.attempt_id = ?`,
      member.attemptId
    );
    if (
      !row ||
      row.workspaceId !== member.workspaceId ||
      row.threadId !== member.threadId ||
      row.turnId !== member.turnId
    ) {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    let actor: ActorRef;
    try {
      actor = ActorRefSchema.parse(JSON.parse(row.triggerActorJson));
    } catch {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    const responsibleUserId = responsibleUserIdForActor(actor);
    if (!responsibleUserId) {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    const user = coreTx.get<{
      readonly status: string;
      readonly disabledAt: string | null;
    }>(`SELECT status, disabled_at AS disabledAt FROM users WHERE id = ?`, responsibleUserId);
    if (!user || user.status !== 'active' || user.disabledAt !== null) {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    let credentialRef: z.output<typeof SchedulerCredentialRefSchema> | null = null;
    if (row.credentialRefJson !== null) {
      try {
        credentialRef = SchedulerCredentialRefSchema.parse(JSON.parse(row.credentialRefJson));
      } catch {
        refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
      }
    }
    if (credentialRef?.kind === 'token') {
      const token = coreTx.get<{
        readonly ownerUserId: string;
        readonly status: string;
        readonly expiresAt: string;
        readonly revokedAt: string | null;
      }>(
        `SELECT owner_user_id AS ownerUserId,
                status,
                expires_at AS expiresAt,
                revoked_at AS revokedAt
         FROM openkit_access_tokens
         WHERE token_id = ?`,
        credentialRef.id
      );
      const expiresMs = token ? Date.parse(token.expiresAt) : Number.NaN;
      if (
        !token ||
        token.ownerUserId !== responsibleUserId ||
        token.status !== 'active' ||
        token.revokedAt !== null ||
        !Number.isFinite(expiresMs) ||
        expiresMs <= nowMs
      ) {
        refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
      }
      return {
        responsibleUserId,
        kind: 'token',
        tokenId: credentialRef.id,
        serverAdminTokenId: null,
      };
    }
    if (actor.kind !== 'user') {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    if (credentialRef?.kind === 'session') {
      const session = coreTx.get<{
        readonly userId: string;
        readonly expiresAt: number;
      }>(
        `SELECT user_id AS userId, expires_at AS expiresAt FROM session WHERE id = ?`,
        credentialRef.id
      );
      if (!session || session.userId !== responsibleUserId || session.expiresAt <= nowMs) {
        refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
      }
    }
    if (
      row.serverAdminTokenId !== null &&
      !resolveActiveAdminToken(row.serverAdminTokenId, responsibleUserId)
    ) {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
    return {
      responsibleUserId,
      kind: 'session',
      tokenId: null,
      serverAdminTokenId: row.serverAdminTokenId,
    };
  };

  const joinerCred = readCredential(joiner);
  for (const resident of openResidents) {
    const residentCred = readCredential(resident);
    if (
      residentCred.responsibleUserId !== joinerCred.responsibleUserId ||
      residentCred.kind !== joinerCred.kind ||
      residentCred.tokenId !== joinerCred.tokenId ||
      residentCred.serverAdminTokenId !== joinerCred.serverAdminTokenId
    ) {
      refuseExecution('worker_storage_fenced', 'sandbox-join-core-authority-mismatch', 'execute');
    }
  }
}

/** How long Core waits for the proof that a Sandbox ended, from its first decision to end it. */
export const STOP_DEADLINE_MS = 120_000;

const SandboxLifecycleInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('sandbox-ready'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
    createRequestId: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('join-participant'),
    sandboxRuntimeId: z.string().min(1),
    sandboxBindingRef: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    attemptId: z.string().min(1),
    launchId: z.string().min(1),
    agentId: z.string().min(1),
    principalId: z.string().min(1),
    adapterId: z.string().min(1),
    adapterVersion: z.string().min(1),
    runtimeFamily: z.string().min(1),
    imageDigest: sha256Schema,
    storageRef: z.string().min(1),
    attachmentGeneration: z.number().int().positive(),
    /** Optional caller-selected Volume revision checked atomically before any fresh participant claim. */
    expectedStorageRevision: z.number().int().nonnegative().optional(),
    workSlotRef: z.string().min(1),
    harnessInstanceId: z.string().min(1),
    harnessHandleId: z.string().min(1),
    participantId: z.string().min(1),
    /**
     * Atomic sharing-decision facts written as one unit; omitted only for the sole participant of
     * an unshared Sandbox (which stores placeholder exposure_version '1' and never admits a neighbour).
     */
    sharing: z
      .strictObject({
        expectedMembershipRevision: z.number().int().nonnegative(),
        expectedCompatibilityKey: z
          .string()
          .refine(
            (value) => value.startsWith('compat-v2:') && value.length > 'compat-v2:'.length,
            'expectedCompatibilityKey must use the compat-v2 prefix.'
          ),
        sharingGroup: z
          .string()
          .refine(
            (value) =>
              (value.startsWith('sharing-v1:token:') &&
                value.length > 'sharing-v1:token:'.length) ||
              (value.startsWith('sharing-v1:session:') &&
                value.length > 'sharing-v1:session:'.length),
            'sharingGroup must use the sharing-v1 prefix.'
          ),
        exposureDigest: sha256Schema,
        exposureVersion: z.literal('2'),
        launchSpecDigest: sha256Schema,
      })
      .optional(),
    nativeEnvironment: NativeEnvironmentRecordSchema.extend({
      agentId: z.string().min(1),
    }).optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('close-participant'),
    sandboxRuntimeId: z.string().min(1),
    participantId: z.string().min(1),
    closeRef: z.string().min(1),
    closeDeadlineAt: z.iso.datetime(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('dispose-participant'),
    sandboxRuntimeId: z.string().min(1),
    participantId: z.string().min(1),
    closeRef: z.string().min(1),
    proof: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('member-stopped'),
        physicalEpoch: NanoHostPhysicalEpochSchema,
        receiptStoreId: storeIdSchema,
      }),
      z.strictObject({
        kind: z.literal('never-sent-pre-t1'),
      }),
    ]),
    /** Supplied when disposing the last open member to transition the Sandbox to Stopping (S7). */
    lastMemberStop: z
      .strictObject({
        stopRequestId: z.string().min(1),
        stopDeadlineAt: z.iso.datetime(),
      })
      .optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('begin-drain'),
    sandboxRuntimeId: z.string().min(1),
    workspaceId: WorkspaceIdSchema,
    reason: SandboxDrainReasonSchema.default('member-stop-unproved'),
    triggerParticipantId: z.string().min(1).nullable().optional(),
    /** Original Turn deadlines keyed by participantId for every currently Claimed sibling (null if unrecorded). */
    admittedDeadlines: z.record(z.string().min(1), z.iso.datetime().nullable()),
    /** Bounded fallback cutoff recorded with its reason when any admitted sibling lacks a stored deadline. */
    missingDeadlineFallbackAt: z.iso.datetime().optional(),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('begin-stop'),
    sandboxRuntimeId: z.string().min(1),
    stopRequestId: z.string().min(1),
    stopDeadlineAt: z.string().min(1),
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('mark-lost'),
    sandboxRuntimeId: z.string().min(1),
    reason: z.enum(['stop-expired', 'host-loss']),
    /** The connection with the Host now. Its stored state survives a crash of Core. */
    isHostHere: z.boolean().optional(),
  }),
  /** S11: the Host still has a Lost Sandbox whose first order to end was never sent. */
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('resume-stop'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
  }),
  /** `delete_repeat`: records one more sending of the original order before Core sends it. */
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('repeat-stop'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
  }),
  z.strictObject({
    caller: z.unknown().transform(parseStorageCaller),
    kind: z.literal('complete-stop'),
    sandboxRuntimeId: z.string().min(1),
    physicalEpoch: NanoHostPhysicalEpochSchema,
    receiptStoreId: storeIdSchema,
    stopProof: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('exact-stop'),
        stopRequestId: z.string().min(1),
      }),
      z.strictObject({
        kind: z.literal('epoch-replacement'),
        successorPhysicalEpoch: NanoHostPhysicalEpochSchema,
        highestCarriedGeneration: z.number().int().positive(),
      }),
      z.strictObject({
        kind: z.literal('host-fenced'),
      }),
      z.strictObject({
        kind: z.literal('never-admitted'),
      }),
    ]),
  }),
]);
type SandboxLifecycleInput = z.output<typeof SandboxLifecycleInputSchema>;

/** Projected participant row exposed on `OpenExecutionSandboxSummary` for sharing admission and peer tools. */
export interface SandboxParticipantSummary {
  readonly participantId: string;
  readonly state: 'claimed' | 'closing' | 'disposed';
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly agentId: string;
  readonly principalId: string;
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly exposureVersion: string;
  readonly workSlotRef: string | null;
  readonly harnessInstanceId: string;
  readonly harnessHandleId: string;
  /** Derived from J2, never inferred from disposal alone. */
  readonly unusedReservation?: true;
  readonly closeDeadlineAt: string | null;
}

/** Summary of one non-Stopped Sandbox record in `nanohost.sqlite`. */
export interface OpenExecutionSandboxSummary {
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly membershipRevision: number;
  readonly maxActiveTurns: number;
  readonly imageDigest: string;
  readonly lifecycleState: string;
  readonly drainState: 'accepting' | 'draining';
  readonly wholeRetirementPinned: boolean;
  readonly drainIntent: SandboxDrainIntentV1 | null;
  readonly drainCutoffAt: string | null;
  /** Durable token fence from `sbx-fence:<sbx>` or `sbx-drain:<sbx>.reason`; never clears until stop proof. */
  readonly tokenFenced: boolean;
  readonly tokenFence: SandboxTokenFenceIntentV1 | null;
  /** True when a durable drain/fence/participant record for this Sandbox alone is damaged (fails closed). */
  readonly recoveryRequired: boolean;
  readonly recoveryReason: string | null;
  /** Every launch ever admitted to this incarnation (`claimed`, `closing`, and `disposed`). */
  readonly historicalLaunchIds: readonly string[];
  readonly participants: readonly SandboxParticipantSummary[];
  /**
   * Set when the Host is fenced, so that nothing on it can run or answer again: the store of the Host, and
   * whether the outcome is in the Core store, which the end of the Sandbox needs as its proof.
   */
  readonly hostFence: {
    readonly receiptStoreId: string | null;
    readonly isRecorded: boolean;
  } | null;
  readonly stopRequestId: string | null;
  readonly stopDeadlineAt: string | null;
  readonly storageRef: string | null;
  readonly storageState: string | null;
  readonly storageRevision: number | null;
  readonly attachmentGeneration: number | null;
  readonly workSlotRef: string | null;
  readonly scopeDigest: string | null;
  readonly attemptId: string | null;
  readonly backendSessionId: string | null;
  readonly packageSnapshotId: string | null;
  readonly backendState: string | null;
  readonly workspaceHandoffState: string | null;
  readonly turnId: string | null;
  readonly workspaceId: string | null;
  readonly threadId: string | null;
  readonly launchId: string | null;
  readonly participantCount: number;
  readonly activeParticipantCount: number;
  readonly attemptPhase: 'open' | 'closing' | 'closed' | null;
  readonly attemptDisposition: 'not_accepted' | 'accepted' | 'unknown' | null;
  readonly desiredWant: 'run' | 'absent' | 'forget' | null;
  readonly desiredDeleteRequestId: string | null;
  readonly desiredExactStopProved: boolean;
  readonly desiredNeverStarted: boolean;
  /**
   * Since when it is proved that the last Worker changes its files no more: Core accepted its final
   * status, or it asked the Host for the files, which it does only with such a proof. Null without one.
   */
  readonly workerDoneAt: string | null;
  readonly members: readonly OpenExecutionSandboxMember[];
}

/** The launches whose Workers ran in a Sandbox, or were about to (including disposed bringers). */
export function openSandboxLaunchesOf({
  launchId,
  members,
  historicalLaunchIds,
}: OpenExecutionSandboxSummary): string[] {
  const result: string[] = [];
  if (launchId) result.push(launchId);
  for (const member of members) {
    if (!result.includes(member.launchId)) result.push(member.launchId);
  }
  for (const historical of historicalLaunchIds) {
    if (!result.includes(historical)) result.push(historical);
  }
  return result;
}

const ListUnfinishedWorkerTurnsInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  workspaceId: WorkspaceIdSchema,
});
type ListUnfinishedWorkerTurnsInput = z.output<typeof ListUnfinishedWorkerTurnsInputSchema>;

const WorkerHolderEndProofQuerySchema = z.strictObject({
  key: z.string().min(1),
  launchId: z.string().min(1).nullable().optional(),
  sandboxIncarnationId: z.string().min(1).nullable().optional(),
  hostId: z.string().min(1).nullable().optional(),
  receiptStoreId: z.string().min(1).nullable().optional(),
  physicalEpoch: z.string().min(1).nullable().optional(),
});

const ReadWorkerHolderEndProofsInputSchema = z.strictObject({
  caller: z.unknown().transform(parseStorageCaller),
  queries: z.array(WorkerHolderEndProofQuerySchema),
});

export type WorkerHolderEndProofQuery = z.output<typeof WorkerHolderEndProofQuerySchema>;

export interface ProvedWorkerHolderEnd {
  readonly proof: 'release' | 'later-epoch';
  readonly endedAt: string;
}

type ReadWorkerHolderEndProofsInput = z.output<typeof ReadWorkerHolderEndProofsInputSchema>;

/** Unfinished Worker Turn discovered during boot recovery in one Workspace. */
export interface UnfinishedWorkerTurnRow {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly status: 'Queued' | 'Running' | 'Cancelling';
  /** Whether a decision to stop the Turn is stored. */
  readonly isToStop: boolean;
  readonly triggerActor: ActorRef;
}

/** The unfinished Worker Turns of one Workspace, and those of which nobody can read the record. */
export interface UnfinishedWorkerTurns {
  readonly turns: readonly UnfinishedWorkerTurnRow[];
  readonly damaged: readonly DamagedTurn[];
}

interface SandboxRow {
  readonly sandboxRuntimeId: string;
  readonly runtimeTargetId: string;
  readonly originPhysicalEpoch: string;
  readonly sandboxBindingRef: string;
  readonly sandboxCompatibilityKey: string;
  readonly createRequestId: string | null;
  readonly stopRequestId: string | null;
  readonly stopDeadlineAt: string | null;
  readonly lifecycleState: string;
  readonly drainState: 'accepting' | 'draining';
  readonly wholeRetirementPinned: 0 | 1;
  readonly maxActiveTurns: number;
  readonly membershipRevision: number;
  readonly firstSendState: 'unsent' | 'sent' | null;
  readonly deleteRepeatCount: number;
  readonly deleteNextRepeatAt: string | null;
}

interface DesiredSandboxInspection {
  readonly want: 'run' | 'absent' | 'forget' | null;
  readonly everContacted: number | null;
  readonly originEpochId: string | null;
  readonly specJson: string | null;
  readonly deleteRequestId: string | null;
  readonly lastStatusJson: string | null;
  readonly settlementMetaJson: string | null;
  readonly exactStopProved: boolean;
  /** Whether the Host never began to make this Sandbox: Core never asked for it, or the Host says so. */
  readonly neverStarted: boolean;
  /** Whether Core may have sent the order to end it. A record that Core cannot read counts as sent. */
  readonly isStopMarkedSent: boolean;
}

function matchesExactStopProofPayload(
  proof: unknown,
  originPhysicalEpoch: string,
  observingPhysicalEpoch: string,
  sandboxRuntimeId: string
): boolean {
  if (!proof || typeof proof !== 'object') return false;
  const p = proof as Record<string, unknown>;
  return (
    p.kind === 'exact_stop' &&
    p.originPhysicalEpoch === originPhysicalEpoch &&
    p.observingPhysicalEpoch === observingPhysicalEpoch &&
    p.incarnationId === sandboxRuntimeId &&
    p.sandboxId === sandboxRuntimeId
  );
}

/**
 * Whether the end of the time of a stop leaves this Sandbox as it is: its Host is here, and Core has
 * not sent the first order to end it. The next answer takes that order out, and S10 follows it. This
 * is read in the write that would make it lost, because the order can go out at any time before.
 */
function isFirstStopOrderOpen(
  coreTx: StorageReadTx | undefined,
  sandbox: SandboxRow,
  input: Extract<SandboxLifecycleInput, { readonly kind: 'mark-lost' }>
): boolean {
  if (!input.isHostHere || input.reason !== 'stop-expired') return false;
  if (sandbox.lifecycleState !== 'closing') return false;
  if (!coreTx) refuseExecution('recovery_required', 'sandbox-stop-core-view', 'load');
  const { sandboxRuntimeId, runtimeTargetId, originPhysicalEpoch } = sandbox;
  const desired = inspectDesiredSandboxInTx(
    coreTx,
    runtimeTargetId,
    sandboxRuntimeId,
    originPhysicalEpoch,
    originPhysicalEpoch
  );
  return (
    (desired.want === 'run' || desired.want === 'absent') &&
    stopCarriage(desired.isStopMarkedSent, sandbox) === 'unused'
  );
}

function inspectDesiredSandboxInTx(
  coreTx: StorageReadTx,
  runtimeTargetId: string,
  sandboxRuntimeId: string,
  originPhysicalEpoch: string,
  observingPhysicalEpoch: string
): DesiredSandboxInspection {
  const desired = coreTx.get<{
    readonly want: 'run' | 'absent' | 'forget';
    readonly everContacted: number;
    readonly originEpochId: string | null;
    readonly specJson: string;
    readonly lastStatusJson: string | null;
    readonly settlementMetaJson: string | null;
  }>(
    `SELECT want,
            ever_contacted AS everContacted,
            origin_epoch_id AS originEpochId,
            spec_json AS specJson,
            last_status_json AS lastStatusJson,
            settlement_meta_json AS settlementMetaJson
     FROM host_desired_objects
     WHERE target_id = ? AND object_id = ? AND kind = 'sandbox'`,
    runtimeTargetId,
    sandboxRuntimeId
  );
  if (!desired) {
    return {
      want: null,
      everContacted: null,
      originEpochId: null,
      specJson: null,
      deleteRequestId: null,
      lastStatusJson: null,
      settlementMetaJson: null,
      exactStopProved: false,
      neverStarted: true,
      isStopMarkedSent: false,
    };
  }
  let exactStopProved = false;
  let neverStarted = desired.want === 'forget' && desired.everContacted === 0;
  if (desired.lastStatusJson) {
    try {
      const status = JSON.parse(desired.lastStatusJson) as {
        readonly phase?: unknown;
        readonly proof?: unknown;
      };
      if (
        status.phase === 'absent' &&
        matchesExactStopProofPayload(
          status.proof,
          originPhysicalEpoch,
          observingPhysicalEpoch,
          sandboxRuntimeId
        )
      ) {
        exactStopProved = true;
      }
    } catch {
      // Fall through to check retainedExactStopProof.
    }
  }
  if (!exactStopProved && desired.settlementMetaJson) {
    try {
      const meta = JSON.parse(desired.settlementMetaJson) as {
        readonly retainedExactStopProof?: unknown;
        readonly neverStarted?: unknown;
      };
      // Core took this proof from the process of the Host in which the Sandbox waited.
      if (
        meta.neverStarted === true &&
        desired.originEpochId === originPhysicalEpoch &&
        observingPhysicalEpoch === originPhysicalEpoch
      )
        neverStarted = true;
      if (
        matchesExactStopProofPayload(
          meta.retainedExactStopProof,
          originPhysicalEpoch,
          observingPhysicalEpoch,
          sandboxRuntimeId
        )
      ) {
        exactStopProved = true;
      }
    } catch {
      // Remain unproved.
    }
  }
  let isStopMarkedSent = true;
  try {
    const meta = JSON.parse(desired.settlementMetaJson ?? '{}') as {
      readonly absentSentRevision?: unknown;
      readonly forgetSentRevision?: unknown;
    };
    isStopMarkedSent = (meta.absentSentRevision ?? meta.forgetSentRevision ?? null) !== null;
  } catch {
    // Remain possibly sent.
  }
  let deleteRequestId: string | null = null;
  try {
    const parsedSpec = JSON.parse(desired.specJson) as { readonly deleteRequestId?: unknown };
    if (typeof parsedSpec.deleteRequestId === 'string') {
      deleteRequestId = parsedSpec.deleteRequestId;
    }
  } catch {
    deleteRequestId = null;
  }
  return {
    want: desired.want,
    everContacted: desired.everContacted,
    originEpochId: desired.originEpochId,
    specJson: desired.specJson,
    deleteRequestId,
    lastStatusJson: desired.lastStatusJson,
    settlementMetaJson: desired.settlementMetaJson,
    exactStopProved,
    neverStarted,
    isStopMarkedSent,
  };
}

function verifyDesiredSandboxExactStopProofInTx(
  coreTx: StorageReadTx,
  sandbox: SandboxRow,
  stopRequestId: string,
  observingPhysicalEpoch: string
): void {
  const desired = inspectDesiredSandboxInTx(
    coreTx,
    sandbox.runtimeTargetId,
    sandbox.sandboxRuntimeId,
    sandbox.originPhysicalEpoch,
    observingPhysicalEpoch
  );
  if (
    desired.want === null ||
    (desired.want !== 'absent' && desired.want !== 'forget') ||
    desired.originEpochId !== sandbox.originPhysicalEpoch ||
    desired.specJson === null
  ) {
    refuseExecution(
      'worker_storage_fenced',
      'sandbox-complete-stop-missing-desired-stop',
      'execute'
    );
  }
  if (sandbox.stopRequestId !== null && sandbox.stopRequestId !== stopRequestId) {
    refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-request-mismatch', 'execute');
  }
  try {
    const spec = JSON.parse(desired.specJson) as { readonly deleteRequestId?: unknown };
    if (typeof spec.deleteRequestId === 'string' && spec.deleteRequestId !== stopRequestId) {
      refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-spec-mismatch', 'execute');
    }
  } catch {
    refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-spec-invalid', 'execute');
  }
  if (!desired.exactStopProved) {
    refuseExecution(
      'worker_storage_fenced',
      'sandbox-complete-stop-no-exact-stop-proof',
      'execute'
    );
  }
}

interface ParticipantRow {
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly sandboxId: string;
  readonly sandboxIncarnation: string;
  readonly participantId: string;
  readonly agentId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly principalId: string;
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly exposureVersion: string;
  readonly originalLaunchRef: string;
  readonly launchSpecDigest: string;
  readonly storageRef: string | null;
  readonly attachmentGeneration: number | null;
  readonly workSlotRef: string | null;
  readonly harnessHandleId: string;
  readonly harnessInstanceId: string;
  readonly state: 'claimed' | 'closing' | 'disposed';
  readonly harnessSequence: number;
}

interface BackendSessionMemberRow {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly state: string;
  readonly workspaceHandoffState: string;
}

interface VolumeAttachmentRow {
  readonly storageRef: string;
  readonly workspaceId: string;
  readonly scopeDigest: string;
  readonly revision: number;
  readonly attachmentGeneration: number;
  readonly state: string;
  readonly hostStoreId: string | null;
  readonly currentWorkSlotRef: string | null;
  readonly currentSandboxBindingRef: string | null;
}

function readSandboxRow(tx: StorageReadTx, sandboxRuntimeId: string): SandboxRow | null {
  return (
    tx.get<SandboxRow>(
      `SELECT sandbox_runtime_id AS sandboxRuntimeId,
              runtime_target_id AS runtimeTargetId,
              origin_physical_epoch AS originPhysicalEpoch,
              sandbox_binding_ref AS sandboxBindingRef,
              sandbox_compatibility_key AS sandboxCompatibilityKey,
              create_request_id AS createRequestId,
              stop_request_id AS stopRequestId,
              stop_deadline_at AS stopDeadlineAt,
              lifecycle_state AS lifecycleState,
              drain_state AS drainState,
              whole_retirement_pinned AS wholeRetirementPinned,
              max_active_turns AS maxActiveTurns,
              membership_revision AS membershipRevision,
              first_send_state AS firstSendState,
              delete_repeat_count AS deleteRepeatCount,
              delete_next_repeat_at AS deleteNextRepeatAt
       FROM sandbox_runtime_records
       WHERE sandbox_runtime_id = ?`,
      sandboxRuntimeId
    ) ?? null
  );
}

function readAllParticipantsForSandbox(
  tx: StorageReadTx,
  sandboxRuntimeId: string
): readonly ParticipantRow[] {
  return tx.all<ParticipantRow>(
    `SELECT workspace_id AS workspaceId,
            db_generation AS dbGeneration,
            sandbox_id AS sandboxId,
            sandbox_incarnation AS sandboxIncarnation,
            participant_id AS participantId,
            agent_id AS agentId,
            thread_id AS threadId,
            turn_id AS turnId,
            attempt_id AS attemptId,
            principal_id AS principalId,
            sharing_group AS sharingGroup,
            exposure_digest AS exposureDigest,
            exposure_version AS exposureVersion,
            original_launch_ref AS originalLaunchRef,
            launch_spec_digest AS launchSpecDigest,
            storage_ref AS storageRef,
            attachment_generation AS attachmentGeneration,
            work_slot_ref AS workSlotRef,
            harness_handle_id AS harnessHandleId,
            harness_instance_id AS harnessInstanceId,
            state,
            harness_sequence AS harnessSequence
     FROM sandbox_participants
     WHERE sandbox_incarnation = ?
     ORDER BY participant_id ASC`,
    sandboxRuntimeId
  );
}

function readOpenParticipantsForSandbox(
  tx: StorageReadTx,
  sandboxRuntimeId: string
): readonly ParticipantRow[] {
  return readAllParticipantsForSandbox(tx, sandboxRuntimeId).filter(
    (row) => row.state !== 'disposed'
  );
}

type JoinParticipantInput = Extract<SandboxLifecycleInput, { readonly kind: 'join-participant' }>;

/**
 * Single replay-and-uniqueness check for `join-participant`: a launch joins once.
 * Identical replays return without writes even when the Sandbox is full or later transitioned;
 * any conflicting reuse of a launch, participant, Harness instance, or Harness handle fails closed.
 */
function inspectExistingJoinInTx(
  nanohostTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  sandbox: SandboxRow,
  input: JoinParticipantInput
):
  | { readonly kind: 'fresh' }
  | { readonly kind: 'exact-replay'; readonly participant: ParticipantRow }
  | { readonly kind: 'conflict'; readonly check: string } {
  const matchingParticipants = nanohostTx.all<ParticipantRow>(
    `SELECT workspace_id AS workspaceId,
            db_generation AS dbGeneration,
            sandbox_id AS sandboxId,
            sandbox_incarnation AS sandboxIncarnation,
            participant_id AS participantId,
            agent_id AS agentId,
            thread_id AS threadId,
            turn_id AS turnId,
            attempt_id AS attemptId,
            principal_id AS principalId,
            sharing_group AS sharingGroup,
            exposure_digest AS exposureDigest,
            exposure_version AS exposureVersion,
            original_launch_ref AS originalLaunchRef,
            launch_spec_digest AS launchSpecDigest,
            storage_ref AS storageRef,
            attachment_generation AS attachmentGeneration,
            work_slot_ref AS workSlotRef,
            harness_handle_id AS harnessHandleId,
            harness_instance_id AS harnessInstanceId,
            state,
            harness_sequence AS harnessSequence
     FROM sandbox_participants
     WHERE original_launch_ref = ?
        OR (sandbox_incarnation = ? AND participant_id = ?)
        OR harness_instance_id = ?
        OR harness_handle_id = ?`,
    input.launchId,
    input.sandboxRuntimeId,
    input.participantId,
    input.harnessInstanceId,
    input.harnessHandleId
  );
  const existingHarness = nanohostTx.get<{
    readonly sandboxRuntimeId: string;
    readonly runtimeFamily: string;
    readonly adapterId: string;
    readonly adapterVersion: string;
  }>(
    `SELECT sandbox_runtime_id AS sandboxRuntimeId,
            runtime_family AS runtimeFamily,
            adapter_id AS adapterId,
            adapter_version AS adapterVersion
     FROM harness_instance_records
     WHERE harness_instance_id = ?`,
    input.harnessInstanceId
  );
  const existingHandle = nanohostTx.get<{
    readonly harnessInstanceId: string;
    readonly launchId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly imageDigest: string | null;
    readonly nativeEnvironmentJson: string | null;
  }>(
    `SELECT harness_instance_id AS harnessInstanceId,
            launch_id AS launchId,
            workspace_id AS workspaceId,
            thread_id AS threadId,
            image_digest AS imageDigest,
            native_environment_json AS nativeEnvironmentJson
     FROM harness_handles
     WHERE harness_handle_id = ?`,
    input.harnessHandleId
  );

  if (matchingParticipants.length === 0 && !existingHarness && !existingHandle) {
    return { kind: 'fresh' };
  }
  if (matchingParticipants.length !== 1 || !existingHarness || !existingHandle) {
    if (existingHarness) return { kind: 'conflict', check: 'harness-instance-conflict' };
    if (existingHandle) return { kind: 'conflict', check: 'harness-handle-conflict' };
    return { kind: 'conflict', check: 'sandbox-join-replay-conflict' };
  }

  const existing = matchingParticipants[0]!;
  const dbGeneration = readWorkspaceDbGeneration(coreTx, input.workspaceId);
  const expectedSharingGroup = input.sharing
    ? input.sharing.sharingGroup
    : `${input.workspaceId}:${input.threadId}`;
  const expectedExposureDigest = input.sharing
    ? input.sharing.exposureDigest
    : sha256CanonicalJson({ workspaceId: input.workspaceId });
  const expectedExposureVersion = input.sharing ? input.sharing.exposureVersion : '1';
  const expectedLaunchSpecDigest = input.sharing
    ? input.sharing.launchSpecDigest
    : sha256CanonicalJson({ launchId: input.launchId, turnId: input.turnId });
  const expectedNativeEnvJson = input.nativeEnvironment
    ? canonicalJsonText(input.nativeEnvironment)
    : null;

  const participantMatches =
    sandbox.sandboxBindingRef === input.sandboxBindingRef &&
    existing.sandboxIncarnation === input.sandboxRuntimeId &&
    existing.participantId === input.participantId &&
    existing.workspaceId === input.workspaceId &&
    existing.dbGeneration === dbGeneration &&
    existing.threadId === input.threadId &&
    existing.turnId === input.turnId &&
    existing.attemptId === input.attemptId &&
    existing.originalLaunchRef === input.launchId &&
    existing.agentId === input.agentId &&
    existing.principalId === input.principalId &&
    existing.storageRef === input.storageRef &&
    existing.attachmentGeneration === input.attachmentGeneration &&
    existing.workSlotRef === input.workSlotRef &&
    existing.harnessInstanceId === input.harnessInstanceId &&
    existing.harnessHandleId === input.harnessHandleId &&
    existing.sharingGroup === expectedSharingGroup &&
    existing.exposureDigest === expectedExposureDigest &&
    existing.exposureVersion === expectedExposureVersion &&
    existing.launchSpecDigest === expectedLaunchSpecDigest &&
    (!input.sharing || sandbox.sandboxCompatibilityKey === input.sharing.expectedCompatibilityKey);

  const harnessMatches =
    existingHarness.sandboxRuntimeId === input.sandboxRuntimeId &&
    existingHarness.runtimeFamily === input.runtimeFamily &&
    existingHarness.adapterId === input.adapterId &&
    existingHarness.adapterVersion === input.adapterVersion;

  const handleMatches =
    existingHandle.harnessInstanceId === input.harnessInstanceId &&
    existingHandle.launchId === input.launchId &&
    existingHandle.workspaceId === input.workspaceId &&
    existingHandle.threadId === input.threadId &&
    existingHandle.imageDigest === input.imageDigest &&
    existingHandle.nativeEnvironmentJson === expectedNativeEnvJson;

  if (participantMatches && harnessMatches && handleMatches) {
    return { kind: 'exact-replay', participant: existing };
  }
  if (
    existing.harnessInstanceId === input.harnessInstanceId &&
    existing.originalLaunchRef !== input.launchId
  ) {
    return { kind: 'conflict', check: 'harness-instance-conflict' };
  }
  if (
    existing.harnessHandleId === input.harnessHandleId &&
    existing.originalLaunchRef !== input.launchId
  ) {
    return { kind: 'conflict', check: 'harness-handle-conflict' };
  }
  return { kind: 'conflict', check: 'sandbox-join-replay-conflict' };
}

function readBackendSessionsForSandbox(
  tx: StorageReadTx,
  sandboxBindingRef: string
): readonly BackendSessionMemberRow[] {
  return tx.all<BackendSessionMemberRow>(
    `SELECT attempt_id AS attemptId,
            workspace_id AS workspaceId,
            thread_id AS threadId,
            turn_id AS turnId,
            launch_id AS launchId,
            package_snapshot_id AS packageSnapshotId,
            state,
            workspace_handoff_state AS workspaceHandoffState
     FROM worker_backend_sessions
     WHERE sandbox_binding_ref = ?
     ORDER BY created_at ASC, attempt_id ASC`,
    sandboxBindingRef
  );
}

/** When Core accepted that the Worker of this launch ended its Turn, or null while it did not. */
function readFinalStatusTime(
  nanohostTx: StorageReadTx,
  member: { readonly launchId: string; readonly packageSnapshotId: string }
): string | null {
  const row = nanohostTx.get<{ readonly acceptedAt: string }>(
    `SELECT accepted_at AS acceptedAt FROM worker_control_records
     WHERE launch_id = ? AND package_snapshot_id = ? AND operation = 'final_status'
     ORDER BY accepted_at LIMIT 1`,
    member.launchId,
    member.packageSnapshotId
  );
  return row?.acceptedAt ?? null;
}

/** The longest exponent of the time between two requests, which is a little more than a minute. */
const CAPTURE_WAIT_MAX_EXPONENT = 6;

/**
 * What the Host can answer for good. The same request gets the same answer, so Core does not repeat it.
 * After any other report, such as `effect_failed`, Core asks again.
 */
const CAPTURE_ANSWERS: readonly unknown[] = [
  'candidate',
  'empty',
  'no_new_head',
  'credential_hit',
  'recovery_required',
];

function endedWithoutAnswer({ lastStatus }: StoredNanoHostDesiredObject): boolean {
  if (lastStatus?.phase === 'succeeded')
    return !CAPTURE_ANSWERS.includes(lastStatus.result.outcome);
  return ['failed', 'unknown', 'absent'].includes(lastStatus?.phase ?? '');
}

/** The request to the Host for the files of one Worker that decides what comes next. */
export interface CaptureRequest {
  readonly transferId: string;
  /** The request that is still open or that the Host answered, or null when Core makes the next one. */
  readonly transfer: StoredNanoHostDesiredObject | null;
  /** When Core may make the next request. The time between two requests doubles. */
  readonly notBefore: string | null;
}

function captureSpecMatchesCursor(
  transfer: StoredNanoHostDesiredObject,
  cursor: WorkspaceSnapshotCursor | null
): boolean {
  if (!cursor) return true;
  const spec = transfer.spec as Partial<
    Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>
  >;
  if (spec.operation !== 'collect' || spec.mode !== 'capture') return true;
  const accepted = WorkspaceSnapshotPairSchema.safeParse(spec.acceptedBase);
  const previous = WorkspaceSnapshotPairSchema.safeParse(spec.lastCaptured);
  if (!accepted.success || !previous.success) return false;
  return (
    sameWorkspaceSnapshot(accepted.data, cursor.acceptedBase) &&
    sameWorkspaceSnapshot(previous.data, cursor.head)
  );
}

const CURSOR_RECOVERY_CAUSES: ReadonlySet<string> = new Set([
  'snapshot_unavailable',
  'accepted_base_unknown',
]);

function readCaptureRequest(
  coreTx: StorageReadTx,
  worker: Parameters<typeof executionCaptureKey>[0] & { readonly runtimeTargetId: string },
  cursor: WorkspaceSnapshotCursor | null = null
): CaptureRequest {
  let notBefore: string | null = null;
  for (let request = 1; ; request += 1) {
    const { transferId } = executionCaptureKey(worker, request);
    const transfer = readNanoHostDesiredObject(coreTx, worker.runtimeTargetId, transferId);
    if (!transfer) return { transferId, transfer, notBefore };
    if (
      transfer.lastStatus?.phase === 'succeeded' &&
      transfer.lastStatus.result.outcome === 'recovery_required' &&
      CURSOR_RECOVERY_CAUSES.has(String(transfer.lastStatus.result.cause ?? '')) &&
      !captureSpecMatchesCursor(transfer, cursor)
    ) {
      // Core already moved the cursor after a cursor-recovery refusal; the next request is immediately due.
      notBefore = null;
      continue;
    }
    if (!endedWithoutAnswer(transfer)) return { transferId, transfer, notBefore: null };
    const endedAt = Date.parse(transfer.settledAt ?? transfer.updatedAt);
    const waitMs = 2 ** Math.min(request - 1, CAPTURE_WAIT_MAX_EXPONENT) * 1_000;
    notBefore = new Date(endedAt + waitMs).toISOString();
  }
}

function parseGitSourceState(workspaceRootsJson: string | null): AttachedWorkerGitSourceState {
  if (workspaceRootsJson === null) return 'unknown';
  try {
    const parsed = JSON.parse(workspaceRootsJson);
    if (!Array.isArray(parsed)) return 'unknown';
    return parsed.length > 0 ? 'git' : 'none';
  } catch {
    return 'unknown';
  }
}

/**
 * Single query owner for listing Workers that may have worked in a directory between two
 * attachments. Shared by `execution.sandbox.list-attached-workers` and Turn file attribution.
 */
export function listAttachedWorkersInTx(
  coreTx: StorageReadTx,
  nanohostTx: StorageReadTx,
  input: {
    readonly workspaceId: string;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly afterGeneration: number;
    readonly beforeGeneration?: number | undefined;
  },
  options?: { readonly onUnknownAttempt?: 'refuse' | 'include' }
): readonly AttachedWorker[] {
  const attached = nanohostTx.all<{ readonly launchId: string }>(
    `SELECT reservation_launch_id AS launchId FROM worker_storage_contributors
     WHERE workspace_id = ? AND storage_ref = ? AND work_slot_ref = ?
       AND attachment_generation > ? AND attachment_generation < ?
       AND reservation_launch_id IS NOT NULL
     ORDER BY attachment_generation DESC`,
    input.workspaceId,
    input.storageRef,
    input.workSlot,
    input.afterGeneration,
    input.beforeGeneration ?? Number.MAX_SAFE_INTEGER
  );
  return attached.flatMap(({ launchId }) => {
    const attempt = coreTx.get<{
      readonly disposition: string;
      readonly packageSnapshotId: string | null;
      readonly workspaceRootsJson: string | null;
    }>(
      `SELECT a.disposition AS disposition,
              a.input_ref AS packageSnapshotId,
              e.workspace_roots_json AS workspaceRootsJson
       FROM scheduler_execution_attempts a
       LEFT JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
       WHERE a.workspace_id = ? AND a.launch_id = ?`,
      input.workspaceId,
      launchId
    );
    if (!attempt) {
      if (options?.onUnknownAttempt === 'include') {
        return [{ launchId, packageSnapshotId: '', gitSourceState: 'unknown' as const }];
      }
      // Without it nobody knows which secrets this Worker had.
      refuseExecution('recovery_required', 'attached-worker-unknown', 'load');
    }
    const { packageSnapshotId } = attempt;
    const hasWorked = mayHaveWorked(attempt, { isParticipant: false, backendState: null });
    return hasWorked && packageSnapshotId
      ? [
          {
            launchId,
            packageSnapshotId,
            gitSourceState: parseGitSourceState(attempt.workspaceRootsJson),
          },
        ]
      : [];
  });
}

/**
 * Reads the exact `acceptedBase` and `lastCaptured` named by the succeeded `no_new_head` transfer
 * request for a committed collection in `core.sqlite:host_desired_objects` using indexed primary-key
 * lookups (never scanning `host_desired_objects`).
 */
export function readCommittedNoNewHeadSpecInTx(
  coreTx: StorageReadTx,
  collection: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sandboxId: string;
    readonly storageRef: string;
    readonly workSlot: string;
    readonly collectionId: string;
  },
  nanohostTx?: StorageReadTx | undefined
): {
  readonly acceptedBase: WorkspaceSnapshotPair;
  readonly lastCaptured: WorkspaceSnapshotPair;
} | null {
  const attempts = coreTx.all<{ readonly attemptId: string }>(
    `SELECT attempt_id AS attemptId
     FROM scheduler_execution_attempts
     WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND launch_id = ? AND input_ref = ?
     ORDER BY created_at DESC`,
    collection.workspaceId,
    collection.threadId,
    collection.turnId,
    collection.launchId,
    collection.packageSnapshotId
  );
  if (attempts.length === 0) return null;

  const targetIds: string[] = [];
  if (nanohostTx) {
    try {
      const sandbox = readSandboxRow(nanohostTx, collection.sandboxId);
      if (sandbox?.runtimeTargetId) targetIds.push(sandbox.runtimeTargetId);
    } catch {
      // Optional NanoHost store may be damaged; fall back to host_desired_revisions.
    }
  }
  if (targetIds.length === 0) {
    for (const row of coreTx.all<{ readonly targetId: string }>(
      'SELECT target_id AS targetId FROM host_desired_revisions'
    )) {
      targetIds.push(row.targetId);
    }
  }
  if (targetIds.length === 0) return null;

  for (const { attemptId } of attempts) {
    for (const targetId of targetIds) {
      for (let request = 1; ; request += 1) {
        const { requestId: transferId } = createNanoHostEffectRequest(
          {
            backendSessionId: collection.sandboxId,
            packageSnapshotId: collection.packageSnapshotId,
          },
          attemptId,
          'workspace.collect',
          {
            mode: 'capture',
            collectionId: collection.collectionId,
            ...(request > 1 ? { request } : {}),
          }
        );
        const transfer = readNanoHostDesiredObject(coreTx, targetId, transferId);
        if (!transfer) break;
        if (
          transfer.kind !== 'transfer' ||
          transfer.lastStatus?.phase !== 'succeeded' ||
          transfer.lastStatus.result.outcome !== 'no_new_head'
        ) {
          continue;
        }
        const spec = transfer.spec as Partial<
          Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>
        >;
        if (
          spec.operation !== 'collect' ||
          spec.mode !== 'capture' ||
          spec.storageRef !== collection.storageRef ||
          spec.workSlot !== collection.workSlot ||
          spec.collectionId !== collection.collectionId
        ) {
          continue;
        }
        const acceptedBase = WorkspaceSnapshotPairSchema.safeParse(spec.acceptedBase);
        const lastCaptured = WorkspaceSnapshotPairSchema.safeParse(spec.lastCaptured);
        if (acceptedBase.success && lastCaptured.success) {
          return { acceptedBase: acceptedBase.data, lastCaptured: lastCaptured.data };
        }
      }
    }
  }
  return null;
}

/** Whether the Host may still read the files for this request, or its answer is not known. */
const isRequestOpen = ({ transfer }: CaptureRequest) =>
  transfer !== null && transfer.lastStatus?.phase !== 'succeeded';

/** Whether this Worker may have worked. One that never got its Turn left no files. */
function mayHaveWorked(
  attempt: { readonly disposition: string } | undefined,
  {
    isParticipant,
    backendState,
  }: { readonly isParticipant: boolean; readonly backendState: string | null }
): boolean {
  return attempt
    ? attempt.disposition !== 'not_accepted'
    : isParticipant || backendState === 'launching';
}

/** Whether the Sandbox of a Worker ended, by what its Host reported to Core, or by the end of the Host. */
function isSandboxEndProved(
  coreTx: StorageReadTx,
  { runtimeTargetId, sandboxRuntimeId }: CollectedWorker,
  end: SandboxEnd
): boolean {
  if ('isHostFenced' in end) return isHostFenceRecorded(coreTx, runtimeTargetId);
  const { originPhysicalEpoch: origin, successorPhysicalEpoch: successor } = end;
  if (successor === null)
    return inspectDesiredSandboxInTx(coreTx, runtimeTargetId, sandboxRuntimeId, origin, origin)
      .exactStopProved;
  // The processes of a Sandbox end with the Host process that ran them.
  return successor !== origin && readNanoHostLastSync(coreTx, runtimeTargetId)?.epoch === successor;
}

/** When Core first asked the Host for the files that this Worker left, or null when it never did. */
function readFirstCaptureTime(
  coreTx: StorageReadTx,
  { runtimeTargetId }: { readonly runtimeTargetId: string },
  member: Omit<
    Parameters<typeof executionCaptureKey>[0],
    'storageRef' | 'attachmentGeneration' | 'workSlot'
  > &
    Pick<OpenExecutionSandboxMember, 'storageRef' | 'attachmentGeneration' | 'workSlotRef'>
): string | null {
  const { storageRef, attachmentGeneration, workSlotRef: workSlot } = member;
  if (!storageRef || !attachmentGeneration || !workSlot) return null;
  const { transferId } = executionCaptureKey({
    ...member,
    ...{ storageRef, attachmentGeneration, workSlot },
  });
  return readNanoHostDesiredObject(coreTx, runtimeTargetId, transferId)?.createdAt ?? null;
}

function collectionOf(
  input: Omit<CollectedWorker, 'runtimeTargetId'>,
  collectionId: string
): WorkspaceCollectionIdentity {
  const { workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration } = input;
  const { launchId, threadId, turnId, packageSnapshotId, sandboxRuntimeId: sandboxId } = input;
  return {
    ...{ workspaceId, storageRef, scopeDigest, workSlot, attachmentGeneration, sandboxId },
    ...{ collectionId, launchId, threadId, turnId, packageSnapshotId },
  };
}

/** Refuses a Worker that is not the one of this execution attempt. */
function requireAttemptOf(
  coreTx: StorageReadTx,
  worker: Omit<CollectedWorker, 'runtimeTargetId'>
): void {
  const attempt = coreTx.get<{
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string | null;
    readonly inputRef: string | null;
  }>(
    `SELECT workspace_id AS workspaceId,
            thread_id AS threadId,
            turn_id AS turnId,
            launch_id AS launchId,
            input_ref AS inputRef
     FROM scheduler_execution_attempts
     WHERE attempt_id = ?`,
    worker.attemptId
  );
  if (
    !attempt ||
    attempt.workspaceId !== worker.workspaceId ||
    attempt.threadId !== worker.threadId ||
    attempt.turnId !== worker.turnId ||
    attempt.launchId !== worker.launchId ||
    attempt.inputRef !== worker.packageSnapshotId
  ) {
    refuseExecution('recovery_required', 'sandbox-release-attempt-lineage-mismatch', 'execute');
  }
}

/** The digests that one attempt keeps for the Worker of this package, or null when it has none. */
function readLoopbackDigestsRow(
  coreTx: StorageReadTx,
  attemptId: string,
  packageSnapshotId: string
): LoopbackDigests | null {
  const attempt = coreTx.get<{ readonly inputRef: string | null; readonly stored: string | null }>(
    `SELECT input_ref AS inputRef, loopback_digests_json AS stored
     FROM scheduler_execution_attempts WHERE attempt_id = ?`,
    attemptId
  );
  if (attempt?.inputRef !== packageSnapshotId)
    refuseExecution('recovery_required', 'loopback-digests-attempt', 'load');
  if (attempt.stored === null) return null;
  const parsed = LoopbackDigestsSchema.safeParse(JSON.parse(attempt.stored));
  if (!parsed.success) refuseExecution('recovery_required', 'loopback-digests-stored', 'load');
  return parsed.data;
}

/** What the Workspace knows for good about the files of one Worker, or null while that is open. */
const readFilesOutcome = (
  tx: StorageReadTx,
  identity: WorkspaceCollectionIdentity
): UnavailableWorkerFiles | WorkspaceCollectionOutcome | null =>
  readUnavailableWorkerFiles(tx, identity) ?? readWorkspaceCollection(tx, identity);

interface DerivedSandboxMember extends OpenExecutionSandboxMember {
  readonly memberKey: string;
  readonly hasBackend: boolean;
  readonly participant: ParticipantRow | null;
}

/**
 * Single Execution member derivation for one Sandbox.
 * Shared by `execution.sandbox.list-open`, `execution.sandbox.lifecycle` (`complete-stop`),
 * and `findPendingPlaceFileDeliveriesInTx` so all three cannot drift.
 */
function deriveOpenSandboxMembersInTx(
  coreTx: StorageReadTx,
  nanohostTx: StorageReadTx,
  sandbox: {
    readonly sandboxRuntimeId: string;
    readonly sandboxBindingRef: string;
    readonly storageRef: string | null;
    readonly attachmentGeneration: number | null;
  },
  options?: {
    readonly strictWorkspaceGeneration?: boolean;
  }
): {
  readonly allParticipants: readonly ParticipantRow[];
  readonly allBackends: readonly BackendSessionMemberRow[];
  readonly members: ReadonlyMap<string, DerivedSandboxMember>;
} {
  const allParticipants = readAllParticipantsForSandbox(nanohostTx, sandbox.sandboxRuntimeId);
  const allBackends = readBackendSessionsForSandbox(nanohostTx, sandbox.sandboxBindingRef);
  const participantByAttempt = new Map(allParticipants.map((p) => [p.attemptId, p]));
  const backendByAttempt = new Map(allBackends.map((b) => [b.attemptId, b]));
  const backendByLaunch = new Map(allBackends.map((b) => [b.launchId, b]));
  const members = new Map<string, DerivedSandboxMember>();

  const readAttempt = (attemptId: string) =>
    coreTx.get<{
      readonly phase: 'open' | 'closing' | 'closed';
      readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
    }>(
      `SELECT phase, disposition
       FROM scheduler_execution_attempts
       WHERE attempt_id = ?`,
      attemptId
    );

  for (const participant of allParticipants) {
    const backend =
      backendByAttempt.get(participant.attemptId) ??
      backendByLaunch.get(participant.originalLaunchRef);
    const attempt = readAttempt(participant.attemptId);
    const pkgId = backend?.packageSnapshotId ?? '';
    const memberKey = `${participant.attemptId}:${pkgId}`;
    members.set(memberKey, {
      memberKey,
      hasBackend: backend !== undefined,
      participant,
      workspaceId: participant.workspaceId,
      dbGeneration: participant.dbGeneration,
      threadId: participant.threadId,
      turnId: participant.turnId,
      attemptId: participant.attemptId,
      launchId: participant.originalLaunchRef,
      packageSnapshotId: pkgId,
      storageRef: participant.storageRef ?? sandbox.storageRef,
      attachmentGeneration: participant.attachmentGeneration ?? sandbox.attachmentGeneration,
      workSlotRef: participant.workSlotRef,
      participantState: participant.state,
      backendState: backend?.state ?? null,
      workspaceHandoffState: backend?.workspaceHandoffState ?? null,
      attemptPhase: attempt?.phase ?? null,
      attemptDisposition: attempt?.disposition ?? null,
      requiresCollection: mayHaveWorked(attempt, {
        isParticipant: true,
        backendState: backend?.state ?? null,
      }),
    });
  }

  for (const backend of allBackends) {
    const memberKey = `${backend.attemptId}:${backend.packageSnapshotId}`;
    if (members.has(memberKey)) continue;
    const participant = participantByAttempt.get(backend.attemptId) ?? null;
    const attempt = readAttempt(backend.attemptId);
    const dbGeneration =
      participant?.dbGeneration ??
      (options?.strictWorkspaceGeneration
        ? readWorkspaceDbGeneration(coreTx, backend.workspaceId)
        : (coreTx.get<{ readonly generation: number }>(
            `SELECT active_db_generation AS generation FROM workspace_registry WHERE workspace_id = ?`,
            backend.workspaceId
          )?.generation ?? 1));
    const ownContributorSlot = (): string | null => {
      const byLaunch = nanohostTx.get<{ readonly workSlotRef: string }>(
        `SELECT work_slot_ref AS workSlotRef
         FROM worker_storage_contributors
         WHERE reservation_launch_id = ?
           AND workspace_id = ?
           AND thread_id = ?
         LIMIT 1`,
        backend.launchId,
        backend.workspaceId,
        backend.threadId
      );
      if (byLaunch) return byLaunch.workSlotRef;
      if (sandbox.storageRef && sandbox.attachmentGeneration !== null) {
        const byThread = nanohostTx.all<{ readonly workSlotRef: string }>(
          `SELECT DISTINCT work_slot_ref AS workSlotRef
           FROM worker_storage_contributors
           WHERE storage_ref = ?
             AND attachment_generation = ?
             AND workspace_id = ?
             AND thread_id = ?`,
          sandbox.storageRef,
          sandbox.attachmentGeneration,
          backend.workspaceId,
          backend.threadId
        );
        if (byThread.length === 1) return byThread[0]!.workSlotRef;
      }
      return null;
    };
    members.set(memberKey, {
      memberKey,
      hasBackend: true,
      participant,
      workspaceId: backend.workspaceId,
      dbGeneration,
      threadId: backend.threadId,
      turnId: backend.turnId,
      attemptId: backend.attemptId,
      launchId: backend.launchId,
      packageSnapshotId: backend.packageSnapshotId,
      storageRef: participant?.storageRef ?? sandbox.storageRef,
      attachmentGeneration: participant?.attachmentGeneration ?? sandbox.attachmentGeneration,
      // Never borrow another Worker's slot when a participant row is missing (A-SBX-15, A-SBX-32).
      workSlotRef: participant?.workSlotRef ?? ownContributorSlot(),
      participantState: participant?.state ?? null,
      backendState: backend.state,
      workspaceHandoffState: backend.workspaceHandoffState,
      attemptPhase: attempt?.phase ?? null,
      attemptDisposition: attempt?.disposition ?? null,
      requiresCollection: mayHaveWorked(attempt, {
        isParticipant: participant !== null,
        backendState: backend.state,
      }),
    });
  }

  return { allParticipants, allBackends, members };
}

/** Whether Core has the complete lineage required to collect files from this Sandbox member. */
function isCollectiblePlaceMember(
  sandbox: { readonly scopeDigest: string | null },
  member: Pick<
    OpenExecutionSandboxMember,
    'storageRef' | 'attachmentGeneration' | 'workSlotRef' | 'packageSnapshotId'
  >
): member is OpenExecutionSandboxMember & {
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  readonly workSlotRef: string;
  readonly packageSnapshotId: string;
} {
  return Boolean(
    member.storageRef &&
      member.attachmentGeneration &&
      member.workSlotRef &&
      sandbox.scopeDigest &&
      member.packageSnapshotId
  );
}

export type PendingPlaceFileDeliveryReason =
  | 'sandbox_open'
  | 'sandbox_stopping'
  | 'sandbox_lost'
  | 'host_unreachable'
  | 'fenced_answer_held';

export interface PendingPlaceFileDeliveryBlocker {
  readonly turnId: string;
  readonly threadId: string;
  readonly reason: PendingPlaceFileDeliveryReason;
}

export type PendingPlaceFileDeliveryResult =
  | { readonly status: 'clear' }
  | { readonly status: 'waiting'; readonly blocker: PendingPlaceFileDeliveryBlocker }
  | { readonly status: 'unreadable'; readonly detail: string };

/**
 * Execution-owned accept rule for a Workspace place P (`A-STO-122`):
 * an accept waits exactly while some collectible member of a non-Stopped Sandbox holding P
 * still owes its files record and can still produce it (or, on a Fenced Host, while Core
 * still holds a Host capture answer for that member). Every read is scoped strictly to P.
 */
export function findPendingPlaceFileDeliveriesInTx(
  workspaceTx: StorageReadTx,
  coreTx: StorageReadTx | undefined,
  nanohostTx: StorageReadTx | undefined,
  place: {
    readonly workspaceId: string;
    readonly storageRef: string;
    readonly workSlot: string;
  }
): PendingPlaceFileDeliveryResult {
  if (!coreTx) {
    return { status: 'unreadable', detail: 'core-view-unavailable' };
  }
  if (!nanohostTx) {
    return { status: 'clear' };
  }
  try {
    const sandboxes = nanohostTx.all<{
      readonly sandboxRuntimeId: string;
      readonly runtimeTargetId: string;
      readonly sandboxBindingRef: string;
      readonly lifecycleState: string;
      readonly storageRef: string | null;
      readonly attachmentGeneration: number | null;
      readonly workSlotRef: string | null;
      readonly scopeDigest: string | null;
    }>(
      `SELECT DISTINCT
              s.sandbox_runtime_id AS sandboxRuntimeId,
              s.runtime_target_id AS runtimeTargetId,
              s.sandbox_binding_ref AS sandboxBindingRef,
              s.lifecycle_state AS lifecycleState,
              v.storage_ref AS storageRef,
              v.attachment_generation AS attachmentGeneration,
              v.current_work_slot_ref AS workSlotRef,
              v.scope_digest AS scopeDigest
       FROM sandbox_runtime_records s
       LEFT JOIN worker_storage_bindings v
         ON v.current_sandbox_binding_ref = s.sandbox_binding_ref
         AND v.workspace_id = ?
         AND v.storage_ref = ?
       WHERE s.lifecycle_state <> 'stopped'
         AND (
           v.storage_ref IS NOT NULL
           OR EXISTS (
             SELECT 1 FROM sandbox_participants p
             WHERE p.sandbox_incarnation = s.sandbox_runtime_id
               AND p.workspace_id = ?
               AND p.storage_ref = ?
           )
         )
       ORDER BY s.created_at ASC, s.sandbox_runtime_id ASC`,
      place.workspaceId,
      place.storageRef,
      place.workspaceId,
      place.storageRef
    );

    for (const sandbox of sandboxes) {
      const { members } = deriveOpenSandboxMembersInTx(coreTx, nanohostTx, sandbox);
      let hostLifecycleState: string | undefined;
      for (const member of members.values()) {
        if (!member.requiresCollection) continue;
        if (member.workspaceId !== place.workspaceId) continue;
        if (!isCollectiblePlaceMember(sandbox, member)) continue;
        if (member.storageRef !== place.storageRef || member.workSlotRef !== place.workSlot) {
          continue;
        }
        const { collectionId } = executionCaptureKey({
          workspaceId: member.workspaceId,
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          attemptId: member.attemptId,
          launchId: member.launchId,
          packageSnapshotId: member.packageSnapshotId,
          storageRef: member.storageRef,
          attachmentGeneration: member.attachmentGeneration,
          workSlot: member.workSlotRef,
        });
        const outcome = readFilesOutcome(workspaceTx, {
          workspaceId: member.workspaceId,
          storageRef: member.storageRef,
          scopeDigest: sandbox.scopeDigest!,
          workSlot: member.workSlotRef,
          attachmentGeneration: member.attachmentGeneration,
          sandboxId: sandbox.sandboxRuntimeId,
          collectionId,
          launchId: member.launchId,
          threadId: member.threadId,
          turnId: member.turnId,
          packageSnapshotId: member.packageSnapshotId,
        });
        if (outcome !== null) continue;

        if (hostLifecycleState === undefined) {
          const host = nanohostTx.get<{ readonly lifecycleState: string }>(
            `SELECT lifecycle_state AS lifecycleState
             FROM nanohost_runtime_targets
             WHERE target_id = ?`,
            sandbox.runtimeTargetId
          );
          if (
            !host ||
            (host.lifecycleState !== 'Online' &&
              host.lifecycleState !== 'Unreachable' &&
              host.lifecycleState !== 'Fenced')
          ) {
            return { status: 'unreadable', detail: 'sandbox-host-state-unreadable' };
          }
          hostLifecycleState = host.lifecycleState;
        }

        if (hostLifecycleState === 'Fenced') {
          const cursor = readWorkspaceSnapshotCursor(workspaceTx, place);
          const capture = readCaptureRequest(
            coreTx,
            {
              runtimeTargetId: sandbox.runtimeTargetId,
              workspaceId: member.workspaceId,
              sandboxRuntimeId: sandbox.sandboxRuntimeId,
              attemptId: member.attemptId,
              launchId: member.launchId,
              packageSnapshotId: member.packageSnapshotId,
              storageRef: member.storageRef,
              attachmentGeneration: member.attachmentGeneration,
              workSlot: member.workSlotRef,
            },
            cursor
          );
          if (capture.transfer?.lastStatus?.phase === 'succeeded') {
            return {
              status: 'waiting',
              blocker: {
                turnId: member.turnId,
                threadId: member.threadId,
                reason: 'fenced_answer_held',
              },
            };
          }
          continue;
        }

        const reason: PendingPlaceFileDeliveryReason =
          hostLifecycleState === 'Unreachable'
            ? 'host_unreachable'
            : sandbox.lifecycleState === 'closing'
              ? 'sandbox_stopping'
              : sandbox.lifecycleState === 'lost'
                ? 'sandbox_lost'
                : 'sandbox_open';
        return {
          status: 'waiting',
          blocker: {
            turnId: member.turnId,
            threadId: member.threadId,
            reason,
          },
        };
      }
    }

    return { status: 'clear' };
  } catch (error) {
    const detail =
      error instanceof StorageOperationRefusalError && error.diagnostic?.check
        ? error.diagnostic.check
        : 'place-sandbox-state-unreadable';
    return { status: 'unreadable', detail };
  }
}

/** Keep the first selection of each Worker platform digest, even when an Agent is removed. */
export function recordWorkerImageSelectionInTx(
  tx: StorageWriteTx,
  key: `execution.worker_image_selected:${string}:${string}`,
  now: string
): void {
  tx.run(
    `INSERT INTO server_settings (key, value, updated_at, schema_version)
     VALUES (?, '{}', ?, 1) ON CONFLICT DO NOTHING`,
    key,
    now
  );
}

function readCoreReleaseHandoffsForSandbox(
  coreTx: StorageReadTx,
  sandboxRuntimeId: string
): ReadonlyMap<string, SandboxReleaseHandoffRecord> {
  const prefix = `${SANDBOX_RELEASE_HANDOFF_KEY_PREFIX}${sandboxRuntimeId}:`;
  const rows = coreTx.all<{
    readonly key: string;
    readonly value: string;
    readonly schemaVersion: unknown;
  }>(
    `SELECT key, value, schema_version AS schemaVersion
     FROM server_settings
     WHERE key LIKE ?
     ORDER BY key ASC`,
    `${prefix}%`
  );
  const byMemberKey = new Map<string, SandboxReleaseHandoffRecord>();
  for (const row of rows) {
    let parsed: SandboxReleaseHandoffRecord;
    try {
      parsed = readRetainedV1(row, () =>
        SandboxReleaseHandoffRecordSchema.parse(JSON.parse(row.value))
      );
    } catch {
      refuseExecution('recovery_required', 'sandbox-release-handoff-corrupt', 'load');
    }
    const expectedKey = sandboxReleaseHandoffKey(
      parsed.sandboxRuntimeId,
      parsed.attemptId,
      parsed.packageSnapshotId
    );
    if (row.key !== expectedKey || parsed.sandboxRuntimeId !== sandboxRuntimeId) {
      refuseExecution('recovery_required', 'sandbox-release-handoff-key-mismatch', 'load');
    }
    byMemberKey.set(`${parsed.attemptId}:${parsed.packageSnapshotId}`, parsed);
  }
  return byMemberKey;
}

/** Whether the files that one attempt left in a Sandbox were collected and published. */
export function hasSandboxReleaseHandoff(
  coreTx: StorageReadTx,
  sandboxRuntimeId: string,
  attemptId: string
): boolean {
  return [...readCoreReleaseHandoffsForSandbox(coreTx, sandboxRuntimeId).values()].some(
    ({ attemptId: of, outcome }) => of === attemptId && outcome !== 'unavailable'
  );
}

/** Closes one attempt for good. The first cause of its end stays. */
export function closeAttemptRow(
  tx: Pick<StorageWriteTx, 'run'>,
  attemptId: string,
  terminalCause: string | null
): void {
  tx.run(
    `UPDATE scheduler_execution_attempts
     SET phase = 'closed',
         terminal_cause = COALESCE(terminal_cause, ?)
     WHERE attempt_id = ? AND phase <> 'closed'`,
    terminalCause,
    attemptId
  );
}

/**
 * Settles all open scheduler execution attempts and queued admissions in a staged Core database
 * before publishing a whole-deployment restore (`A-STO-32`). Accepted attempts record an unknown
 * outcome; unaccepted attempts and queued admissions are cancelled so restored snapshots neither
 * relaunch old work nor block fresh requests on those Threads.
 */
export function settleRestoredSchedulerClaimsInTx(
  tx: StorageWriteTx,
  now: Date
): {
  readonly settledSchedulerAttempts: number;
  readonly cancelledSchedulerAdmissions: number;
} {
  const openAttempts = tx.all<{
    readonly attemptId: string;
    readonly queueEntryId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string | null;
    readonly disposition: string;
  }>(
    `SELECT attempt_id AS attemptId,
            queue_entry_id AS queueEntryId,
            workspace_id AS workspaceId,
            thread_id AS threadId,
            turn_id AS turnId,
            launch_id AS launchId,
            disposition
     FROM scheduler_execution_attempts
     WHERE phase <> 'closed'
     ORDER BY created_at ASC, attempt_id ASC`
  );

  let cancelledSchedulerAdmissions = 0;
  for (const row of openAttempts) {
    if (row.disposition === 'accepted') {
      tx.run(
        `UPDATE scheduler_execution_attempts
         SET disposition = 'unknown'
         WHERE attempt_id = ? AND phase <> 'closed' AND disposition = 'accepted'`,
        row.attemptId
      );
    }
    closeAttemptRow(tx, row.attemptId, 'restored_from_snapshot');
    const closeAuditId = deriveEntityId(
      'aud',
      canonicalJsonText({ kind: 'execution-attempt-closed', attemptId: row.attemptId })
    );
    if (
      tx.get(`SELECT 1 FROM audit_events WHERE audit_event_id = ? LIMIT 1`, closeAuditId) ===
      undefined
    ) {
      appendAuditEvent(
        tx,
        prepareAuditEvent({
          auditEventId: closeAuditId,
          workspaceId: row.workspaceId,
          threadId: row.threadId,
          turnId: row.turnId,
          launchId: row.launchId,
          category: 'system',
          action: 'execution.attempt.closed',
          resource: row.attemptId,
          outcome: 'succeeded',
          summary: `Closed execution attempt ${row.attemptId} (restored_from_snapshot).`,
          now,
        })
      );
    }
    if (row.disposition === 'not_accepted') {
      const updated = tx.run(
        `UPDATE scheduler_admission_entries
         SET status = 'expired', denial_reason = NULL
         WHERE queue_entry_id = ? AND status IN ('queued', 'admitted')`,
        row.queueEntryId
      );
      cancelledSchedulerAdmissions += updated.changes;
    }
  }

  const remainingQueued = tx.run(
    `UPDATE scheduler_admission_entries
     SET status = 'expired', denial_reason = NULL
     WHERE status = 'queued'`
  );
  cancelledSchedulerAdmissions += remainingQueued.changes;

  return {
    settledSchedulerAttempts: openAttempts.length,
    cancelledSchedulerAdmissions,
  };
}

function participantSubjectKey(row: ParticipantRow): SandboxParticipantSubjectKey {
  return {
    workspaceId: row.workspaceId,
    dbGeneration: row.dbGeneration,
    sandboxId: row.sandboxId,
    sandboxIncarnation: row.sandboxIncarnation,
    participantId: row.participantId,
  };
}

function readAttachedVolumeForSandbox(
  tx: StorageReadTx,
  sandboxBindingRef: string
): VolumeAttachmentRow | null {
  return (
    tx.get<VolumeAttachmentRow>(
      `SELECT storage_ref AS storageRef,
              workspace_id AS workspaceId,
              scope_digest AS scopeDigest,
              revision,
              attachment_generation AS attachmentGeneration,
              state,
              host_store_id AS hostStoreId,
              current_work_slot_ref AS currentWorkSlotRef,
              current_sandbox_binding_ref AS currentSandboxBindingRef
       FROM worker_storage_bindings
       WHERE current_sandbox_binding_ref = ?
       LIMIT 1`,
      sandboxBindingRef
    ) ?? null
  );
}

function readWorkspaceDbGeneration(coreTx: StorageReadTx | undefined, workspaceId: string): number {
  if (!coreTx) {
    refuseExecution('recovery_required', 'sandbox-join-core-view', 'load');
  }
  const row = coreTx.get<{ readonly generation: number }>(
    `SELECT active_db_generation AS generation
     FROM workspace_registry
     WHERE workspace_id = ?`,
    workspaceId
  );
  if (!row || !Number.isSafeInteger(row.generation) || row.generation < 1) {
    refuseExecution('recovery_required', 'sandbox-join-workspace-generation', 'load');
  }
  return row.generation;
}

/** Sealed Execution storage operations for Turn claims, Attempts, Sandbox lifecycle, and boot recovery. */
export const executionTurnStorageOperations = defineOwnerStorageOperations('Execution', {
  claimTurn: {
    kind: 'write',
    op: 'execution.turn.claim',
    families: ['core'],
    validateInput: (payload: unknown): ClaimTurnInput =>
      parseInput(ClaimTurnInputSchema, payload, 'execution.turn.claim'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): WorkerTurnClaimResult => value as WorkerTurnClaimResult,
    answer: {
      requested: (_ctx, input: ClaimTurnInput) => input.turnId,
      key: (_value: WorkerTurnClaimResult, input: ClaimTurnInput) => input.turnId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: ClaimTurnInput): WorkerTurnClaimResult => {
      const normalizedStorageChoice =
        input.workerStorageChoice && typeof input.workerStorageChoice === 'object'
          ? {
              goalId: null,
              taskId: null,
              ...(input.workerStorageChoice as Record<string, unknown>),
            }
          : null;
      const storageChoice = normalizedStorageChoice
        ? parseSchedulerWorkerStorageChoice(normalizedStorageChoice)
        : null;
      const inputHash = schedulerAdmissionInputHash({
        queueEntryId: input.queueEntryId,
        backendId: input.backendId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turnId,
        requestId: input.requestId,
        inputRef: {
          owner: { kind: 'workspace', workspaceId: input.workspaceId },
          inputId: input.inputId,
          digest: input.inputDigest,
        },
        requestedAgentId: input.requestedAgentId,
        profileRef: input.profileRef ?? null,
        modelId: input.modelId ?? null,
        ...(input.reasoningEffort != null ? { reasoningEffort: input.reasoningEffort } : {}),
        workerStorageChoice: storageChoice,
        triggerActor: input.triggerActor,
        serverAdminTokenId: input.serverAdminTokenId ?? null,
        credentialRef: input.credentialRef ?? null,
      });
      const existingAdmission = ctx.readTx.get<{
        readonly queueEntryId: string;
        readonly requestId: string | null;
        readonly inputHash: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly status: string;
        readonly workspaceRootsJson: string;
      }>(
        `SELECT queue_entry_id AS queueEntryId,
                request_id AS requestId,
                input_hash AS inputHash,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                status,
                workspace_roots_json AS workspaceRootsJson
         FROM scheduler_admission_entries
         WHERE turn_id = ?
         ORDER BY enqueued_at ASC, queue_entry_id ASC
         LIMIT 1`,
        input.turnId
      );
      if (existingAdmission) {
        if (
          existingAdmission.requestId !== input.requestId ||
          existingAdmission.inputHash !== inputHash ||
          existingAdmission.workspaceId !== input.workspaceId ||
          existingAdmission.threadId !== input.threadId ||
          (input.triggerActor.kind === 'automation' &&
            existingAdmission.queueEntryId !== input.queueEntryId)
        ) {
          refuseExecution('recovery_required', 'turn-claim-conflict', 'execute');
        }
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const existingAttempt = selected.effectiveAttempt;
        if (existingAttempt && existingAttempt.queueEntryId === existingAdmission.queueEntryId) {
          if (!existingAttempt.launchId || !existingAttempt.inputRef) {
            refuseExecution('recovery_required', 'turn-claim-attempt-missing', 'execute');
          }
          return {
            status: 'already-owned',
            queueEntryId: existingAdmission.queueEntryId,
            attemptId: existingAttempt.attemptId,
            launchId: existingAttempt.launchId,
            packageSnapshotId: existingAttempt.inputRef,
            phase: existingAttempt.phase,
            disposition: existingAttempt.disposition,
            workspaceRootsJson: existingAdmission.workspaceRootsJson,
          };
        }
        if (
          (input.triggerActor.kind === 'automation' && existingAdmission.status === 'queued') ||
          (existingAdmission.status === 'admitted' &&
            selected.effectiveAttempt === null &&
            selected.hasBusyRefusals)
        ) {
          const conflictingLive = ctx.readTx.get(
            `SELECT 1
             FROM scheduler_execution_attempts
             WHERE phase <> 'closed'
               AND (turn_id = ? OR (workspace_id = ? AND thread_id = ?))
             LIMIT 1`,
            input.turnId,
            input.workspaceId,
            input.threadId
          );
          if (conflictingLive !== undefined) {
            return { status: 'thread-held' };
          }
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'admitted'
             WHERE queue_entry_id = ? AND status = 'queued'`,
            existingAdmission.queueEntryId
          );
          ctx.tx.run(
            `INSERT INTO scheduler_execution_attempts (
               schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
               launch_id, input_ref, binding_ref, phase, disposition, operation_id,
               deadline, terminal_cause, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'not_accepted', NULL, NULL, NULL, ?)`,
            writeRetainedV1({}).schemaVersion,
            input.attemptId,
            existingAdmission.queueEntryId,
            input.workspaceId,
            input.threadId,
            input.turnId,
            input.launchId,
            input.packageSnapshotId,
            ctx.now
          );
          return {
            status: 'claimed',
            queueEntryId: existingAdmission.queueEntryId,
            attemptId: input.attemptId,
            launchId: input.launchId,
            packageSnapshotId: input.packageSnapshotId,
            phase: 'open',
            disposition: 'not_accepted',
            workspaceRootsJson: existingAdmission.workspaceRootsJson,
          };
        }
        refuseExecution('recovery_required', 'turn-claim-attempt-missing', 'execute');
      }

      const conflictingLiveAttempt = ctx.readTx.get(
        `SELECT 1
         FROM scheduler_execution_attempts
         WHERE phase <> 'closed'
           AND (turn_id = ? OR (workspace_id = ? AND thread_id = ?))
         LIMIT 1`,
        input.turnId,
        input.workspaceId,
        input.threadId
      );
      if (conflictingLiveAttempt !== undefined) {
        return { status: 'thread-held' };
      }
      if (input.othersWaiting !== null && isWaitingFull(ctx.readTx, input.othersWaiting)) {
        return { status: 'too-many-wait' };
      }

      const workspaceRootsJson = JSON.stringify(input.workspaceRoots);
      ctx.tx.run(
        `INSERT INTO scheduler_admission_entries (
           queue_entry_id, backend_id, input_hash, request_id, workspace_id, thread_id, turn_id,
           input_id, input_digest,
           worker_storage_choice_json, requested_agent_id, profile_ref, model_id, reasoning_effort,
           enqueued_at, status, denial_reason, trigger_actor_json,
           server_admin_token_id, credential_ref_json, workspace_cwd, workspace_roots_json, schema_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', NULL, ?, ?, ?, NULL, ?, ?)`,
        input.queueEntryId,
        input.backendId,
        inputHash,
        input.requestId,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.inputId,
        input.inputDigest,
        storageChoice ? JSON.stringify(storageChoice) : null,
        input.requestedAgentId,
        input.profileRef ?? null,
        input.modelId ?? null,
        input.reasoningEffort ?? null,
        ctx.now,
        JSON.stringify(input.triggerActor),
        input.serverAdminTokenId ?? null,
        input.credentialRef ? JSON.stringify(input.credentialRef) : null,
        workspaceRootsJson,
        writeRetainedV1({}).schemaVersion
      );
      ctx.tx.run(
        `INSERT INTO scheduler_execution_attempts (
           schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
           launch_id, input_ref, binding_ref, phase, disposition, operation_id,
           deadline, terminal_cause, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'not_accepted', NULL, NULL, NULL, ?)`,
        writeRetainedV1({}).schemaVersion,
        input.attemptId,
        input.queueEntryId,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId,
        input.packageSnapshotId,
        ctx.now
      );
      return {
        status: 'claimed',
        queueEntryId: input.queueEntryId,
        attemptId: input.attemptId,
        launchId: input.launchId,
        packageSnapshotId: input.packageSnapshotId,
        phase: 'open',
        disposition: 'not_accepted',
        workspaceRootsJson,
      };
    },
  },

  updateAttempt: {
    kind: 'write',
    op: 'execution.turn.attempt-update',
    families: ['core'],
    readsOwnerOf: (input: UpdateAttemptInput) =>
      input.kind === 'close-unsubmitted-authority-denied' || input.kind === 'replace-pre-t1'
        ? ({ scope: 'nanohost' } as const)
        : null,
    validateInput: (payload: unknown): UpdateAttemptInput =>
      parseInput(UpdateAttemptInputSchema, payload, 'execution.turn.attempt-update'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) =>
      value as { readonly attemptId: string; readonly phase: string },
    answer: {
      requested: (_ctx, input: UpdateAttemptInput) =>
        input.kind === 'close-cancelled-queued' ||
        input.kind === 'close-unsubmitted-authority-denied'
          ? input.turnId
          : input.kind === 'replace-pre-t1'
            ? input.nextAttemptId
            : input.attemptId,
      key: (value: { readonly attemptId: string }) => value.attemptId,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: UpdateAttemptInput) => {
      if (input.kind === 'replace-pre-t1') {
        const existingNext = ctx.readTx.get<{ readonly phase: string }>(
          `SELECT phase FROM scheduler_execution_attempts WHERE attempt_id = ?`,
          input.nextAttemptId
        );
        if (existingNext) {
          return { attemptId: input.nextAttemptId, phase: existingNext.phase };
        }
        const prior = ctx.readTx.get<{
          readonly queueEntryId: string;
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly phase: string;
          readonly disposition: string;
          readonly operationId: string | null;
        }>(
          `SELECT queue_entry_id AS queueEntryId,
                  workspace_id AS workspaceId,
                  thread_id AS threadId,
                  turn_id AS turnId,
                  phase,
                  disposition,
                  operation_id AS operationId
           FROM scheduler_execution_attempts
           WHERE attempt_id = ?`,
          input.attemptId
        );
        if (!prior) {
          refuseExecution('not_found', 'attempt-missing', 'load');
        }
        if (
          prior.phase !== 'open' ||
          prior.disposition !== 'not_accepted' ||
          prior.operationId !== null
        ) {
          refuseExecution('conflict', 'attempt-replace-not-unsubmitted', 'execute');
        }
        if (!ctx.ownerTx) {
          refuseExecution('recovery_required', 'attempt-replace-nanohost-view', 'load');
        }
        const existingBackend = ctx.ownerTx.get<{ readonly present: number }>(
          `SELECT 1 AS present FROM worker_backend_sessions WHERE attempt_id = ? LIMIT 1`,
          input.attemptId
        );
        if (existingBackend?.present === 1) {
          refuseExecution('conflict', 'attempt-replace-backend-exists', 'execute');
        }
        const openParticipant = ctx.ownerTx.get<{ readonly present: number }>(
          `SELECT 1 AS present
           FROM sandbox_participants
           WHERE attempt_id = ? AND state <> 'disposed'
           LIMIT 1`,
          input.attemptId
        );
        if (openParticipant?.present === 1) {
          refuseExecution('conflict', 'attempt-replace-participant-open', 'execute');
        }
        ctx.tx.run(
          `UPDATE scheduler_execution_attempts
           SET phase = 'closed',
               terminal_cause = 'placement-refused-pre-t1'
           WHERE attempt_id = ? AND phase = 'open' AND disposition = 'not_accepted'`,
          input.attemptId
        );
        ctx.tx.run(
          `INSERT INTO scheduler_execution_attempts (
             schema_version, attempt_id, queue_entry_id, workspace_id, thread_id, turn_id,
             launch_id, input_ref, binding_ref, phase, disposition, operation_id,
             deadline, terminal_cause, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', 'not_accepted', NULL, NULL, NULL, ?)`,
          writeRetainedV1({}).schemaVersion,
          input.nextAttemptId,
          prior.queueEntryId,
          prior.workspaceId,
          prior.threadId,
          prior.turnId,
          input.nextLaunchId,
          input.nextPackageSnapshotId,
          ctx.now
        );
        return { attemptId: input.nextAttemptId, phase: 'open' };
      }
      if (input.kind === 'close-unsubmitted-authority-denied') {
        const participantCount = ctx.ownerTx
          ? (ctx.ownerTx.get<{ readonly count: number }>(
              `SELECT COUNT(*) AS count
               FROM sandbox_participants
               WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
              input.workspaceId,
              input.threadId,
              input.turnId
            )?.count ?? 0)
          : 0;
        if (participantCount > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const sessionCount = ctx.ownerTx
          ? (ctx.ownerTx.get<{ readonly count: number }>(
              `SELECT COUNT(*) AS count
               FROM worker_backend_sessions
               WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?`,
              input.workspaceId,
              input.threadId,
              input.turnId
            )?.count ?? 0)
          : 0;
        if (sessionCount > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const effectPossibleAttempt = ctx.readTx.get<{ readonly count: number }>(
          `SELECT COUNT(*) AS count
           FROM scheduler_execution_attempts
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ?
             AND (disposition <> 'not_accepted' OR phase = 'closing')`,
          input.workspaceId,
          input.threadId,
          input.turnId
        );
        if ((effectPossibleAttempt?.count ?? 0) > 0) {
          return { attemptId: input.turnId, phase: 'effect-possible' };
        }
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const attempt = selected.effectiveAttempt;
        if (attempt && attempt.phase === 'open' && attempt.disposition === 'not_accepted') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closed',
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase = 'open' AND disposition = 'not_accepted'`,
            input.terminalCause ?? 'authority_denied',
            attempt.attemptId
          );
        }
        if (input.preserveReservationAsAdmitted) {
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'admitted', denial_reason = NULL
             WHERE queue_entry_id = ? AND workspace_id = ? AND status = 'queued'`,
            input.queueEntryId,
            input.workspaceId
          );
        } else {
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'cancelled', denial_reason = NULL
             WHERE queue_entry_id = ? AND workspace_id = ? AND status = 'queued'`,
            input.queueEntryId,
            input.workspaceId
          );
        }
        return { attemptId: input.turnId, phase: 'closed' };
      }
      if (input.kind === 'close-cancelled-queued') {
        const selected = selectEffectiveAttemptForTurnInTx(ctx.readTx, {
          workspaceId: input.workspaceId,
          threadId: input.threadId,
          turnId: input.turnId,
        });
        const attempt = selected.effectiveAttempt;
        if (attempt && attempt.phase === 'open' && attempt.disposition === 'not_accepted') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closed',
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase = 'open' AND disposition = 'not_accepted'`,
            input.terminalCause ?? 'cancelled_before_launch',
            attempt.attemptId
          );
          ctx.tx.run(
            `UPDATE scheduler_admission_entries
             SET status = 'cancelled'
             WHERE queue_entry_id = ? AND status IN ('queued', 'admitted')`,
            attempt.queueEntryId
          );
          return { attemptId: input.turnId, phase: 'closed' };
        }
        ctx.tx.run(
          `UPDATE scheduler_admission_entries
           SET status = 'cancelled'
           WHERE workspace_id = ? AND thread_id = ? AND turn_id = ? AND status = 'queued'`,
          input.workspaceId,
          input.threadId,
          input.turnId
        );
        return { attemptId: input.turnId, phase: attempt?.phase ?? 'closed' };
      }
      const current = ctx.readTx.get<{
        readonly queueEntryId: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string | null;
        readonly phase: string;
      }>(
        `SELECT queue_entry_id AS queueEntryId,
                workspace_id AS workspaceId,
                thread_id AS threadId,
                turn_id AS turnId,
                launch_id AS launchId,
                phase
         FROM scheduler_execution_attempts
         WHERE attempt_id = ?`,
        input.attemptId
      );
      if (!current) {
        refuseExecution('not_found', 'attempt-missing', 'load');
      }
      if (input.kind === 'accept') {
        if (current.phase === 'open') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET disposition = 'accepted',
                 binding_ref = ?,
                 operation_id = ?,
                 deadline = ?
             WHERE attempt_id = ? AND phase = 'open'`,
            input.bindingRef,
            input.operationId,
            input.deadline,
            input.attemptId
          );
        }
        return { attemptId: input.attemptId, phase: current.phase };
      }
      if (input.kind === 'closing') {
        if (current.phase !== 'closed') {
          ctx.tx.run(
            `UPDATE scheduler_execution_attempts
             SET phase = 'closing',
                 disposition = CASE
                   WHEN phase = 'closing' AND disposition = 'not_accepted' THEN disposition
                   ELSE COALESCE(?, disposition)
                 END,
                 terminal_cause = COALESCE(terminal_cause, ?)
             WHERE attempt_id = ? AND phase <> 'closed'`,
            input.disposition ?? null,
            input.terminalCause ?? null,
            input.attemptId
          );
          return { attemptId: input.attemptId, phase: 'closing' };
        }
        return { attemptId: input.attemptId, phase: 'closed' };
      }
      if (current.phase !== 'closed') {
        closeAttemptRow(ctx.tx, input.attemptId, input.terminalCause ?? null);
        const closeAuditId = deriveEntityId(
          'aud',
          canonicalJsonText({ kind: 'execution-attempt-closed', attemptId: input.attemptId })
        );
        if (
          ctx.readTx.get(
            `SELECT 1 FROM audit_events WHERE audit_event_id = ? LIMIT 1`,
            closeAuditId
          ) === undefined
        ) {
          appendAuditEvent(
            ctx.tx,
            prepareAuditEvent({
              auditEventId: closeAuditId,
              workspaceId: current.workspaceId,
              threadId: current.threadId,
              turnId: current.turnId,
              launchId: current.launchId,
              category: 'system',
              action: 'execution.attempt.closed',
              resource: input.attemptId,
              outcome: 'succeeded',
              summary: `Closed execution attempt ${input.attemptId} (${input.terminalCause ?? 'completed'}).`,
              now: new Date(ctx.now),
            })
          );
        }
      }
      if (input.admissionStatus) {
        ctx.tx.run(
          `UPDATE scheduler_admission_entries
           SET status = ?, denial_reason = ?
           WHERE queue_entry_id = ?`,
          input.admissionStatus,
          input.admissionStatus === 'denied' ? (input.denialReason ?? null) : null,
          current.queueEntryId
        );
      }
      return { attemptId: input.attemptId, phase: 'closed' };
    },
  },

  listOpenAttempts: {
    kind: 'read',
    op: 'execution.turn.list-open-attempts',
    families: ['core'],
    validateInput: (payload: unknown): { readonly caller: StorageCaller } =>
      parseInput(
        z.strictObject({ caller: z.unknown().transform(parseStorageCaller) }),
        payload,
        'execution.turn.list-open-attempts'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly OpenWorkerAttemptSummary[],
    handler: (ctx): readonly OpenWorkerAttemptSummary[] =>
      ctx.tx.all<OpenWorkerAttemptSummary>(
        `SELECT a.attempt_id AS attemptId,
                a.queue_entry_id AS queueEntryId,
                a.workspace_id AS workspaceId,
                a.thread_id AS threadId,
                a.turn_id AS turnId,
                a.launch_id AS launchId,
                a.input_ref AS inputRef,
                a.binding_ref AS bindingRef,
                a.phase,
                a.disposition,
                a.operation_id AS operationId,
                a.terminal_cause AS terminalCause,
                e.request_id AS requestId,
                e.backend_id AS backendId,
                e.requested_agent_id AS requestedAgentId,
                e.model_id AS modelId,
                e.worker_storage_choice_json AS workerStorageChoiceJson,
                e.server_admin_token_id AS serverAdminTokenId,
                e.credential_ref_json AS credentialRefJson,
                e.workspace_roots_json AS workspaceRootsJson,
                a.created_at AS createdAt
         FROM scheduler_execution_attempts a
         JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
         WHERE a.phase <> 'closed'
         ORDER BY e.rowid ASC`
      ),
  },

  /** The launch that ran a Turn, also after its cleanup closed the attempt. */
  effectiveLaunch: {
    kind: 'read',
    op: 'execution.turn.effective-launch',
    families: ['core'],
    validateInput: (payload: unknown) =>
      parseInput(EffectiveLaunchInputSchema, payload, 'execution.turn.effective-launch'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as EffectiveLaunch | null,
    handler: (ctx, turn: z.output<typeof EffectiveLaunchInputSchema>): EffectiveLaunch | null => {
      const { effectiveAttempt } = selectEffectiveAttemptForTurnInTx(ctx.tx, turn);
      if (!effectiveAttempt) return null;
      const { attemptId, launchId, inputRef, queueEntryId } = effectiveAttempt;
      const admission = ctx.tx.get<{ readonly requestId: string | null }>(
        'SELECT request_id AS requestId FROM scheduler_admission_entries WHERE queue_entry_id = ?',
        queueEntryId
      );
      return { attemptId, launchId, inputRef, requestId: admission?.requestId ?? null };
    },
  },

  findAdmissionForWorker: {
    kind: 'read',
    op: 'execution.turn.find-admission-for-worker',
    families: ['core'],
    validateInput: (payload: unknown): FindAdmissionForWorkerInput =>
      parseInput(
        FindAdmissionForWorkerInputSchema,
        payload,
        'execution.turn.find-admission-for-worker'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as SchedulerAdmissionAuthorityRecord | null,
    handler: (
      ctx,
      input: FindAdmissionForWorkerInput
    ): SchedulerAdmissionAuthorityRecord | null => {
      const row = ctx.tx.get<{
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly triggerActorJson: string;
        readonly serverAdminTokenId: string | null;
        readonly credentialRefJson: string | null;
      }>(
        `SELECT e.workspace_id AS workspaceId,
                e.thread_id AS threadId,
                e.turn_id AS turnId,
                e.trigger_actor_json AS triggerActorJson,
                e.server_admin_token_id AS serverAdminTokenId,
                e.credential_ref_json AS credentialRefJson
         FROM scheduler_execution_attempts a
         JOIN scheduler_admission_entries e ON e.queue_entry_id = a.queue_entry_id
         WHERE a.workspace_id = ?
           AND a.thread_id = ?
           AND a.turn_id = ?
           AND a.launch_id = ?
           AND a.input_ref = ?
           AND (a.phase = 'open' OR ?)
           AND a.disposition = 'accepted'
         LIMIT 1`,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId,
        input.packageSnapshotId,
        input.mayHaveEnded ? 1 : 0
      );
      if (!row) return null;
      const triggerActor = ActorRefSchema.safeParse(JSON.parse(row.triggerActorJson));
      if (!triggerActor.success) return null;
      const credentialRef = row.credentialRefJson
        ? SchedulerCredentialRefSchema.parse(JSON.parse(row.credentialRefJson))
        : null;
      return {
        workspaceId: row.workspaceId,
        threadId: row.threadId,
        turnId: row.turnId,
        triggerActor: triggerActor.data,
        serverAdminTokenId: row.serverAdminTokenId,
        credentialRef,
      };
    },
  },

  readCaptureState: {
    kind: 'read',
    op: 'execution.sandbox.read-capture-state',
    families: ['core'],
    readsOwnerOf: (input: ReadSandboxCaptureStateInput) => ({
      scope: 'workspace' as const,
      workspaceId: input.workspaceId,
    }),
    validateInput: (payload: unknown): ReadSandboxCaptureStateInput =>
      parseInput(
        ReadSandboxCaptureStateInputSchema,
        payload,
        'execution.sandbox.read-capture-state'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): SandboxCaptureStateResult =>
      value as SandboxCaptureStateResult,
    handler: (ctx, input: ReadSandboxCaptureStateInput): SandboxCaptureStateResult => {
      if (!ctx.ownerTx) {
        refuseExecution('recovery_required', 'sandbox-capture-state-workspace-unreadable', 'load');
      }
      try {
        const registryRow = ctx.tx.get<{ lifecycleState: string }>(
          `SELECT lifecycle_state AS lifecycleState FROM workspace_registry WHERE workspace_id = ?`,
          input.workspaceId
        );
        const workspaceLifecycleState = registryRow?.lifecycleState ?? null;
        const cursor = readWorkspaceSnapshotCursor(ctx.ownerTx, input);
        const records = readUncollectedRecords(ctx.ownerTx, input);
        const { worker } = input;
        if (!worker) return { cursor, workspaceLifecycleState, ...records, capture: null };
        if (worker.workspaceId !== input.workspaceId)
          refuseExecution('invalid_request', 'sandbox-capture-state-worker', 'load');
        const { collectionId } = executionCaptureKey(worker);
        const collection = collectionOf(worker, collectionId);
        const isCommitted = readFilesOutcome(ctx.ownerTx, collection) !== null;
        const request = readCaptureRequest(ctx.tx, worker, cursor);
        return {
          cursor,
          workspaceLifecycleState,
          ...records,
          capture: { collectionId, isCommitted, request },
        };
      } catch (error) {
        if (error instanceof StorageOperationRefusalError) throw error;
        refuseExecution('recovery_required', 'sandbox-capture-state-invalid', 'load');
      }
    },
  },

  /**
   * Reads the Workers that may have worked in this directory between two of its attachments. Neither
   * the attachments nor the attempts go back with a Workspace.
   */
  listAttachedWorkers: {
    kind: 'read',
    op: 'execution.sandbox.list-attached-workers',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' as const }),
    validateInput: (payload: unknown): AttachedWorkersInput =>
      parseInput(AttachedWorkersInputSchema, payload, 'execution.sandbox.list-attached-workers'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly AttachedWorker[],
    handler: (ctx, input: AttachedWorkersInput): readonly AttachedWorker[] => {
      if (!ctx.ownerTx) refuseExecution('recovery_required', 'attached-workers-unreadable', 'load');
      return listAttachedWorkersInTx(ctx.tx, ctx.ownerTx, input);
    },
  },

  /**
   * Keeps the digests of the two credentials with which a Worker reaches Core from its Sandbox, before
   * the Worker gets them. They let Core find the credentials in its files also after a restart.
   */
  recordLoopbackDigests: {
    kind: 'write',
    op: 'execution.attempt.record-loopback-digests',
    families: ['core'],
    validateInput: (payload: unknown): LoopbackDigestsInput =>
      parseInput(LoopbackDigestsInputSchema, payload, 'execution.attempt.record-loopback-digests'),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, { attemptId, packageSnapshotId, digests }: LoopbackDigestsInput) => {
      if (readLoopbackDigestsRow(ctx.readTx, attemptId, packageSnapshotId))
        refuseExecution('conflict', 'loopback-digests-known', 'execute');
      ctx.tx.run(
        'UPDATE scheduler_execution_attempts SET loopback_digests_json = ? WHERE attempt_id = ?',
        JSON.stringify(digests),
        attemptId
      );
      return { ok: true as const };
    },
  },

  readLoopbackDigests: {
    kind: 'read',
    op: 'execution.attempt.read-loopback-digests',
    families: ['core'],
    validateInput: (payload: unknown): ReadLoopbackDigestsInput =>
      parseInput(
        ReadLoopbackDigestsInputSchema,
        payload,
        'execution.attempt.read-loopback-digests'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as LoopbackDigests | null,
    handler: (ctx, { attemptId, packageSnapshotId }: ReadLoopbackDigestsInput) =>
      readLoopbackDigestsRow(ctx.tx, attemptId, packageSnapshotId),
  },

  recordUnavailableFiles: {
    kind: 'write',
    op: 'execution.sandbox.record-unavailable-files',
    families: ['workspace'],
    readsCore: true,
    whileArchiving: true,
    validateInput: (payload: unknown): UnavailableFilesInput =>
      parseInput(
        UnavailableFilesInputSchema,
        payload,
        'execution.sandbox.record-unavailable-files'
      ),
    bindSubject: ({ worker }: UnavailableFilesInput) => `workspace:${worker.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as { readonly ok: true },
    answer: ANSWERS_NO_RECORD,
    receipt: { mode: 'none' },
    handler: (ctx, { worker, cause, sandboxEnd }: UnavailableFilesInput) => {
      const { coreTx } = ctx;
      if (!coreTx) refuseExecution('recovery_required', 'unavailable-files-core', 'load');
      requireAttemptOf(coreTx, worker);
      // Core knows that the files were collected, so a missing record in the Workspace is a fault there.
      if (hasSandboxReleaseHandoff(coreTx, worker.sandboxRuntimeId, worker.attemptId))
        refuseExecution('recovery_required', 'unavailable-files-collected', 'execute');
      const { collectionId } = executionCaptureKey(worker);
      const cursor = readWorkspaceSnapshotCursor(ctx.tx, worker);
      const request = readCaptureRequest(coreTx, worker, cursor);
      const hasEnded = sandboxEnd !== null && isSandboxEndProved(coreTx, worker, sandboxEnd);
      if (cause === 'sandbox_ended_before_collection' && !hasEnded)
        refuseExecution('recovery_required', 'unavailable-files-stop-unproved', 'execute');
      // The Host may still read the directory, so nobody else may write there yet.
      if (isRequestOpen(request) && !hasEnded)
        refuseExecution('recovery_required', 'unavailable-files-request-open', 'execute');
      const status = request.transfer?.lastStatus;
      const answer = status?.phase === 'succeeded' ? status.result.outcome : null;
      if (cause === 'credential_in_files' && answer !== 'credential_hit')
        refuseExecution('recovery_required', 'unavailable-files-credential-unproved', 'execute');
      try {
        recordUnavailableWorkerFiles(ctx.tx, collectionOf(worker, collectionId), cause, ctx.now);
      } catch {
        refuseExecution('recovery_required', 'unavailable-files-record', 'execute');
      }
      return { ok: true as const };
    },
  },

  recordReleaseHandoff: {
    kind: 'write',
    op: 'execution.sandbox.record-release-handoff',
    families: ['core'],
    readsOwnerOf: (input: RecordSandboxReleaseHandoffInput) => ({
      scope: 'workspace' as const,
      workspaceId: input.workspaceId,
    }),
    validateInput: (payload: unknown): RecordSandboxReleaseHandoffInput =>
      parseInput(
        RecordSandboxReleaseHandoffInputSchema,
        payload,
        'execution.sandbox.record-release-handoff'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown): SandboxReleaseHandoffRecord =>
      SandboxReleaseHandoffRecordSchema.parse(value),
    answer: {
      requested: (_ctx, input: RecordSandboxReleaseHandoffInput) =>
        `${input.sandboxRuntimeId}:${input.attemptId}:${input.packageSnapshotId}`,
      key: (value: SandboxReleaseHandoffRecord) =>
        `${value.sandboxRuntimeId}:${value.attemptId}:${value.packageSnapshotId}`,
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: RecordSandboxReleaseHandoffInput): SandboxReleaseHandoffRecord => {
      if (!ctx.ownerTx) {
        refuseExecution('recovery_required', 'sandbox-release-workspace-unreadable', 'load');
      }
      const dbGeneration = readWorkspaceDbGeneration(ctx.readTx, input.workspaceId);
      if (input.expectedDbGeneration !== undefined && input.expectedDbGeneration !== dbGeneration) {
        refuseExecution(
          'recovery_required',
          'sandbox-release-workspace-generation-mismatch',
          'execute'
        );
      }
      requireAttemptOf(ctx.readTx, input);
      const turnExists = ctx.ownerTx.get(
        `SELECT 1 FROM control_turns WHERE id = ? AND thread_id = ? LIMIT 1`,
        input.turnId,
        input.threadId
      );
      if (turnExists === undefined) {
        refuseExecution('recovery_required', 'sandbox-release-turn-missing', 'execute');
      }
      const collectionIdentity = collectionOf(input, input.collectionId);
      let receipt: ReturnType<typeof readFilesOutcome>;
      try {
        receipt = readFilesOutcome(ctx.ownerTx, collectionIdentity);
      } catch {
        refuseExecution('recovery_required', 'sandbox-release-collection-corrupt', 'execute');
      }
      if (!receipt) {
        refuseExecution('recovery_required', 'sandbox-release-collection-unproved', 'execute');
      }
      const collectionDigest = `sha256:${sha256CanonicalJson({
        identity: receipt.identity,
        result: receipt.result,
      })}`;
      const candidateSha256 = receipt.result.outcome === 'candidate' ? receipt.result.sha256 : null;
      const candidateByteLength =
        receipt.result.outcome === 'candidate' ? receipt.result.byteLength : null;
      const record: SandboxReleaseHandoffRecord = SandboxReleaseHandoffRecordSchema.parse({
        schemaVersion: 1,
        sandboxRuntimeId: input.sandboxRuntimeId,
        sandboxBindingRef: input.sandboxBindingRef,
        workspaceId: input.workspaceId,
        dbGeneration,
        threadId: input.threadId,
        turnId: input.turnId,
        attemptId: input.attemptId,
        launchId: input.launchId,
        packageSnapshotId: input.packageSnapshotId,
        storageRef: input.storageRef,
        scopeDigest: input.scopeDigest,
        attachmentGeneration: input.attachmentGeneration,
        workSlot: input.workSlot,
        collectionId: input.collectionId,
        outcome: receipt.result.outcome,
        unstable: Boolean(receipt.result.unstable),
        collectionDigest,
        candidateSha256,
        candidateByteLength,
        verifiedAt: ctx.now,
      });
      const key = sandboxReleaseHandoffKey(
        input.sandboxRuntimeId,
        input.attemptId,
        input.packageSnapshotId
      );
      const existing = ctx.readTx.get<{
        readonly value: string;
        readonly schemaVersion: unknown;
      }>(`SELECT value, schema_version AS schemaVersion FROM server_settings WHERE key = ?`, key);
      if (existing) {
        let parsedExisting: SandboxReleaseHandoffRecord;
        try {
          parsedExisting = readRetainedV1(existing, () =>
            SandboxReleaseHandoffRecordSchema.parse(JSON.parse(existing.value))
          );
        } catch {
          refuseExecution('recovery_required', 'sandbox-release-handoff-corrupt', 'execute');
        }
        const { verifiedAt: _oldAt, ...oldFacts } = parsedExisting;
        const { verifiedAt: _newAt, ...newFacts } = record;
        if (canonicalJsonText(oldFacts) !== canonicalJsonText(newFacts)) {
          refuseExecution('recovery_required', 'sandbox-release-handoff-conflict', 'execute');
        }
        return parsedExisting;
      }
      ctx.tx.run(
        `INSERT INTO server_settings (key, value, updated_at, schema_version)
         VALUES (?, ?, ?, 1)`,
        key,
        canonicalJsonText(record),
        ctx.now
      );
      const auditId = deriveEntityId(
        'aud',
        canonicalJsonText({ kind: 'sandbox-release-handoff', key })
      );
      if (
        ctx.readTx.get(`SELECT 1 FROM audit_events WHERE audit_event_id = ? LIMIT 1`, auditId) ===
        undefined
      ) {
        appendAuditEvent(
          ctx.tx,
          prepareAuditEvent({
            auditEventId: auditId,
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId: input.turnId,
            launchId: input.launchId,
            category: 'system',
            action: 'execution.sandbox.release_handoff_verified',
            resource: input.sandboxRuntimeId,
            outcome: 'succeeded',
            summary: `Verified the Files record ${input.collectionId} (${record.outcome}) for Sandbox ${input.sandboxRuntimeId}.`,
            now: new Date(ctx.now),
          })
        );
      }
      return record;
    },
  },

  sandboxLifecycle: {
    kind: 'write',
    op: 'execution.sandbox.lifecycle',
    families: ['nanohost'],
    readsCore: true,
    lifecycleObjects: ['Sandbox', 'SandboxParticipant', 'Volume'],
    validateInput: (payload: unknown): SandboxLifecycleInput =>
      parseInput(SandboxLifecycleInputSchema, payload, 'execution.sandbox.lifecycle'),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    effects: (ctx, input: SandboxLifecycleInput): LifecycleEffect[] => {
      const sandbox = readSandboxRow(ctx.tx, input.sandboxRuntimeId);
      if (!sandbox) return [];
      if (input.kind === 'sandbox-ready') {
        if (sandbox.lifecycleState === 'open') {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['Ready', 'InUse'],
              optional: true,
            },
          ];
        }
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['Ready'],
          },
        ];
      }
      if (input.kind === 'join-participant') {
        const existingJoin = inspectExistingJoinInTx(ctx.tx, ctx.coreTx, sandbox, input);
        if (existingJoin.kind === 'exact-replay') {
          return [
            {
              object: 'SandboxParticipant',
              subjectKey: participantSubjectKey(existingJoin.participant),
              endsIn: ['Claimed', 'Closing', 'Disposed'],
              optional: true,
            },
          ];
        }
        const dbGeneration = readWorkspaceDbGeneration(ctx.coreTx, input.workspaceId);
        const key: SandboxParticipantSubjectKey = {
          workspaceId: input.workspaceId,
          dbGeneration,
          sandboxId: input.sandboxRuntimeId,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: input.participantId,
        };
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['InUse'],
          },
          {
            object: 'SandboxParticipant',
            subjectKey: key,
            endsIn: ['Claimed'],
          },
        ];
      }
      if (input.kind === 'close-participant') {
        const participant = readAllParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId).find(
          (row) => row.participantId === input.participantId
        );
        if (!participant) return [];
        if (participant.state !== 'claimed') {
          return [
            {
              object: 'SandboxParticipant',
              subjectKey: participantSubjectKey(participant),
              endsIn: [participant.state === 'closing' ? 'Closing' : 'Disposed'],
              optional: true,
            },
          ];
        }
        return [
          {
            object: 'SandboxParticipant',
            subjectKey: participantSubjectKey(participant),
            endsIn: ['Closing'],
          },
        ];
      }
      if (input.kind === 'dispose-participant') {
        const participant = readAllParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId).find(
          (row) => row.participantId === input.participantId
        );
        if (!participant) return [];
        if (participant.state === 'disposed') {
          return [
            {
              object: 'SandboxParticipant',
              subjectKey: participantSubjectKey(participant),
              endsIn: ['Disposed'],
              optional: true,
            },
          ];
        }
        const openParticipants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
        const effects: LifecycleEffect[] = [
          {
            object: 'SandboxParticipant',
            subjectKey: participantSubjectKey(participant),
            endsIn: ['Disposed'],
          },
        ];
        if (sandbox.lifecycleState === 'open') {
          if (openParticipants.length > 1) {
            effects.push({
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['InUse'],
            });
          } else {
            effects.push({
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['Stopping', 'Lost'],
            });
          }
        }
        return effects;
      }
      if (input.kind === 'begin-drain') {
        const needsTokenFence =
          input.reason === 'sharing-parity-broken' || input.reason === 'credential-withdrawn';
        if (sandbox.lifecycleState === 'stopped') {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['Stopped'],
              optional: true,
            },
          ];
        }
        if (
          sandbox.lifecycleState !== 'open' ||
          (sandbox.drainState === 'draining' && !needsTokenFence)
        ) {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: ['Ready', 'InUse', 'Stopping', 'Lost', 'Stopped'],
              optional: true,
            },
          ];
        }
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['Ready', 'InUse', 'Stopping', 'Lost'],
            optional: sandbox.drainState === 'draining',
          },
        ];
      }
      if (input.kind === 'begin-stop') {
        if (
          sandbox.lifecycleState === 'stopped' ||
          sandbox.lifecycleState === 'closing' ||
          sandbox.lifecycleState === 'lost'
        ) {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: [
                sandbox.lifecycleState === 'stopped'
                  ? 'Stopped'
                  : sandbox.lifecycleState === 'lost'
                    ? 'Lost'
                    : 'Stopping',
              ],
              optional: true,
            },
          ];
        }
        const participants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
        const effects: LifecycleEffect[] = participants
          .filter((p) => p.state === 'claimed')
          .map((p) => ({
            object: 'SandboxParticipant',
            subjectKey: participantSubjectKey(p),
            endsIn: ['Closing'],
          }));
        effects.push({
          object: 'Sandbox',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          endsIn: ['Stopping', 'Lost'],
        });
        return effects;
      }
      if (input.kind === 'mark-lost') {
        if (sandbox.lifecycleState === 'stopped' || sandbox.lifecycleState === 'lost') {
          return [
            {
              object: 'Sandbox',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              endsIn: [sandbox.lifecycleState === 'stopped' ? 'Stopped' : 'Lost'],
              optional: true,
            },
          ];
        }
        if (isFirstStopOrderOpen(ctx.coreTx, sandbox, input)) return [];
        const participants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
        const effects: LifecycleEffect[] = participants
          .filter((p) => p.state === 'claimed')
          .map((p) => ({
            object: 'SandboxParticipant',
            subjectKey: participantSubjectKey(p),
            endsIn: ['Closing'],
          }));
        effects.push({
          object: 'Sandbox',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          endsIn: ['Lost'],
        });
        return effects;
      }
      if (input.kind === 'resume-stop' || input.kind === 'repeat-stop') {
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            // A repeat changes no state.
            endsIn: [
              input.kind === 'repeat-stop' && sandbox.lifecycleState === 'lost'
                ? 'Lost'
                : 'Stopping',
            ],
          },
        ];
      }
      // complete-stop
      if (sandbox.lifecycleState === 'stopped') {
        return [
          {
            object: 'Sandbox',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            endsIn: ['Stopped'],
            optional: true,
          },
        ];
      }
      const participants = readOpenParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
      const effects: LifecycleEffect[] = participants.map((p) => ({
        object: 'SandboxParticipant',
        subjectKey: participantSubjectKey(p),
        endsIn: ['Disposed'],
      }));
      effects.push({
        object: 'Sandbox',
        subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
        endsIn: ['Stopped'],
      });
      const volume = readAttachedVolumeForSandbox(ctx.tx, sandbox.sandboxBindingRef);
      if (volume && volume.state === 'attached') {
        if (input.stopProof.kind === 'host-fenced') {
          effects.push({
            object: 'Volume',
            subjectKey: { storageRef: volume.storageRef },
            endsIn: ['Lost'],
          });
        } else if (volume.hostStoreId === input.receiptStoreId) {
          effects.push({
            object: 'Volume',
            subjectKey: { storageRef: volume.storageRef },
            endsIn: ['Ready'],
          });
        }
      }
      return effects;
    },
    validateOutput: (value: unknown) =>
      value as { readonly sandboxRuntimeId: string; readonly lifecycleState: string },
    answer: {
      requested: (_ctx, input: SandboxLifecycleInput) => input.sandboxRuntimeId,
      key: (value: { readonly sandboxRuntimeId: string }) => value.sandboxRuntimeId,
      project: (tx, input: SandboxLifecycleInput) => {
        const row = readSandboxRow(tx, input.sandboxRuntimeId);
        return {
          sandboxRuntimeId: input.sandboxRuntimeId,
          lifecycleState: row?.lifecycleState ?? 'missing',
        };
      },
    },
    receipt: { mode: 'none' },
    handler: (ctx, input: SandboxLifecycleInput): void => {
      const sandbox = readSandboxRow(ctx.readTx, input.sandboxRuntimeId);
      if (!sandbox) {
        refuseExecution('not_found', 'sandbox-missing', 'load');
      }
      if (input.kind === 'sandbox-ready') {
        if (sandbox.lifecycleState === 'open') return;
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S1',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-s1:${input.sandboxRuntimeId}:${input.createRequestId}`,
          evidence: {
            kind: 'sandbox-ready',
            sandboxRuntimeId: input.sandboxRuntimeId,
            physicalEpoch: input.physicalEpoch,
            receiptStoreId: input.receiptStoreId,
            createRequestId: input.createRequestId,
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
        return;
      }

      if (input.kind === 'join-participant') {
        const existingJoin = inspectExistingJoinInTx(ctx.readTx, ctx.coreTx, sandbox, input);
        if (existingJoin.kind === 'exact-replay') {
          return;
        }
        if (existingJoin.kind === 'conflict') {
          refuseExecution('recovery_required', existingJoin.check, 'execute');
        }
        if (sandbox.sandboxBindingRef !== input.sandboxBindingRef) {
          refuseExecution('recovery_required', 'sandbox-join-binding-mismatch', 'execute');
        }
        if (
          sandbox.lifecycleState !== 'open' ||
          sandbox.drainState !== 'accepting' ||
          sandbox.wholeRetirementPinned !== 0
        ) {
          refuseExecution('worker_storage_fenced', 'sandbox-join-not-accepting', 'execute');
        }
        const dbGeneration = readWorkspaceDbGeneration(ctx.coreTx, input.workspaceId);
        const allParticipants = readAllParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        const openParticipants = allParticipants.filter((p) => p.state !== 'disposed');
        if (openParticipants.length >= sandbox.maxActiveTurns) {
          refuseExecution('worker_storage_fenced', 'sandbox-join-capacity-full', 'execute');
        }
        if (
          openParticipants.some(
            (p) =>
              p.workspaceId === input.workspaceId &&
              p.dbGeneration === dbGeneration &&
              p.threadId === input.threadId
          )
        ) {
          refuseExecution('worker_storage_fenced', 'sandbox-join-duplicate-thread', 'execute');
        }
        if (openParticipants.some((p) => p.workSlotRef === input.workSlotRef)) {
          refuseExecution('worker_storage_fenced', 'sandbox-join-duplicate-work-slot', 'execute');
        }
        if (input.expectedStorageRevision !== undefined) {
          const attachedVolume = readAttachedVolumeForSandbox(
            ctx.readTx,
            sandbox.sandboxBindingRef
          );
          if (
            !attachedVolume ||
            attachedVolume.storageRef !== input.storageRef ||
            attachedVolume.revision !== input.expectedStorageRevision
          ) {
            refuseExecution(
              'worker_storage_conflict',
              'sandbox-join-storage-revision-mismatch',
              'execute'
            );
          }
        }
        const sharing = input.sharing;
        if (allParticipants.length > 0 && !sharing) {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-join-sharing-facts-required',
            'execute'
          );
        }
        if (sharing) {
          if (sandbox.membershipRevision !== sharing.expectedMembershipRevision) {
            refuseExecution('revision_conflict', 'sandbox-join-membership-revision', 'execute');
          }
          if (sandbox.sandboxCompatibilityKey !== sharing.expectedCompatibilityKey) {
            refuseExecution(
              'worker_storage_fenced',
              'sandbox-join-compatibility-mismatch',
              'execute'
            );
          }
          // Pre-v2 rows with placeholder sharing/exposure values never admit a neighbour (DM-1).
          const exposed = allParticipants.filter((p) => !isUnusedReservationInTx(ctx.readTx, p));
          if (exposed.some((p) => p.exposureVersion !== '2')) {
            refuseExecution('worker_storage_fenced', 'sandbox-join-legacy-incompatible', 'execute');
          }
          if (
            exposed.some(
              (p) =>
                p.sharingGroup !== sharing.sharingGroup ||
                p.exposureDigest !== sharing.exposureDigest
            )
          ) {
            refuseExecution(
              'worker_storage_fenced',
              'sandbox-join-sharing-parity-mismatch',
              'execute'
            );
          }
        }
        assertIncomingJoinAttemptOpenInTx(ctx.coreTx, input);
        if (openParticipants.length > 0) {
          assertCoreSharingAuthorityInTx(ctx.coreTx, ctx.now, input, openParticipants);
        }
        const exposureVersion = sharing ? sharing.exposureVersion : '1';
        const key: SandboxParticipantSubjectKey = {
          workspaceId: input.workspaceId,
          dbGeneration,
          sandboxId: input.sandboxRuntimeId,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: input.participantId,
        };
        const harnessCompatibilityKey = sha256CanonicalJson({
          adapterId: input.adapterId,
          adapterVersion: input.adapterVersion,
          runtimeFamily: input.runtimeFamily,
        });
        ctx.tx.run(
          `INSERT INTO harness_instance_records (
             schema_version, harness_instance_id, sandbox_runtime_id, harness_binding_ref,
             harness_compatibility_key, runtime_family, adapter_id, adapter_version,
             protocol_version, capabilities_json, max_open_sessions, max_active_turns,
             open_session_count, active_turn_count, lifecycle_state, drain_state,
             next_sequence, operation_state, created_at, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 1, '{}', 2, 1, 1, 1, 'ready', 'accepting', 1, 'idle', ?, ?)`,
          input.harnessInstanceId,
          input.sandboxRuntimeId,
          `hbind_${input.harnessInstanceId}`,
          harnessCompatibilityKey,
          input.runtimeFamily,
          input.adapterId,
          input.adapterVersion,
          ctx.now,
          ctx.now
        );
        ctx.tx.run(
          `INSERT INTO harness_handles (
             schema_version, harness_handle_id, harness_instance_id, launch_id,
             workspace_id, thread_id, binding_compatibility_key, effective_setup_generation,
             native_handle_state, native_handle_digest, next_turn_sequence, cleanup_state,
             created_at, updated_at, image_digest, native_environment_json
           ) VALUES (1, ?, ?, ?, ?, ?, ?, 1, 'pending', NULL, 1, 'clean', ?, ?, ?, ?)`,
          input.harnessHandleId,
          input.harnessInstanceId,
          input.launchId,
          input.workspaceId,
          input.threadId,
          harnessCompatibilityKey,
          ctx.now,
          ctx.now,
          input.imageDigest,
          input.nativeEnvironment ? canonicalJsonText(input.nativeEnvironment) : null
        );
        if (openParticipants.length === 0) {
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S4',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            expectedVersion: sandbox.membershipRevision,
            originalKey: `sbx-s4:${input.sandboxRuntimeId}:${input.participantId}`,
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { updatedAt: ctx.now },
            }),
          });
        } else {
          runObjectFactWrite(ctx.tx, {
            kind: 'fact',
            object: 'Sandbox',
            ownerModule: 'Execution',
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            expectedVersion: sandbox.membershipRevision,
            originalKey: `sbx-join:${input.sandboxRuntimeId}:${input.participantId}`,
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { updatedAt: ctx.now },
            }),
          });
        }
        runObjectFactWrite(ctx.tx, {
          kind: 'create',
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          subjectKey: key,
          initialState: 'Claimed',
          originalKey: `sp-join:${input.sandboxRuntimeId}:${input.participantId}`,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            data: {
              agentId: input.agentId,
              threadId: input.threadId,
              turnId: input.turnId,
              runOccurrenceId: input.attemptId,
              turnOccupied: true,
              taskId: null,
              goalId: null,
              principalId: input.principalId,
              role: 'worker',
              sharingGroup: sharing
                ? sharing.sharingGroup
                : `${input.workspaceId}:${input.threadId}`,
              exposureDigest: sharing
                ? sharing.exposureDigest
                : sha256CanonicalJson({ workspaceId: input.workspaceId }),
              exposureVersion,
              physicalGroupId: input.storageRef,
              originalLaunchRef: input.launchId,
              launchSpecDigest: sharing
                ? sharing.launchSpecDigest
                : sha256CanonicalJson({
                    launchId: input.launchId,
                    turnId: input.turnId,
                  }),
              originalPlacementRef: `worker_backend_sessions:${input.attemptId}`,
              attemptId: input.attemptId,
              volumeId: input.storageRef,
              volumeGeneration: input.attachmentGeneration,
              storageRef: input.storageRef,
              attachmentGeneration: input.attachmentGeneration,
              workSlotRef: input.workSlotRef,
              harnessHandleId: input.harnessHandleId,
              harnessInstanceId: input.harnessInstanceId,
              harnessSequence: 1,
            },
          }),
        });
        return;
      }

      if (input.kind === 'close-participant') {
        const participant = readAllParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId).find(
          (row) => row.participantId === input.participantId
        );
        if (!participant) {
          refuseExecution('not_found', 'participant-close-missing', 'load');
        }
        if (participant.state !== 'claimed') return;
        const closeIntent: ParticipantCloseIntentV1 = {
          schemaVersion: 1,
          workspaceId: participant.workspaceId,
          dbGeneration: participant.dbGeneration,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: participant.participantId,
          closeRef: input.closeRef,
          closeDeadlineAt: input.closeDeadlineAt,
        };
        runLifecycleTransition(ctx.tx, {
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          edgeId: 'J1',
          subjectKey: participantSubjectKey(participant),
          expectedVersion: participant.harnessSequence,
          originalKey: `sp-j1:${input.sandboxRuntimeId}:${participant.participantId}:${input.closeRef}`,
          evidence: {
            kind: 'participant-close',
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            closeRef: input.closeRef,
          },
          intent: () => closeIntent,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { turnOccupied: false, harnessSequence: participant.harnessSequence + 1 },
          }),
        });
        return;
      }

      if (input.kind === 'dispose-participant') {
        const participant = readAllParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId).find(
          (row) => row.participantId === input.participantId
        );
        if (!participant) {
          refuseExecution('not_found', 'participant-dispose-missing', 'load');
        }
        if (participant.state === 'disposed') return;
        if (participant.state !== 'closing') {
          refuseExecution('worker_storage_fenced', 'participant-dispose-not-closing', 'execute');
        }
        const closeCommit = readParticipantCloseCommitInTx(
          ctx.readTx,
          input.sandboxRuntimeId,
          participant.participantId
        );
        if (!closeCommit || closeCommit.intent.closeRef !== input.closeRef) {
          refuseExecution(
            'worker_storage_fenced',
            'participant-dispose-close-ref-mismatch',
            'execute'
          );
        }
        if (!ctx.coreTx) {
          refuseExecution('recovery_required', 'participant-dispose-core-view', 'load');
        }
        const attachedVolume = readAttachedVolumeForSandbox(ctx.readTx, sandbox.sandboxBindingRef);
        const { members } = deriveOpenSandboxMembersInTx(
          ctx.coreTx,
          ctx.readTx,
          {
            sandboxRuntimeId: input.sandboxRuntimeId,
            sandboxBindingRef: sandbox.sandboxBindingRef,
            storageRef: attachedVolume?.storageRef ?? null,
            attachmentGeneration: attachedVolume?.attachmentGeneration ?? null,
          },
          { strictWorkspaceGeneration: true }
        );
        const member = [...members.values()].find(
          (entry) => entry.participant?.participantId === participant.participantId
        );
        if (!member || !member.participant) {
          refuseExecution('recovery_required', 'participant-dispose-member-missing', 'load');
        }
        if (member.requiresCollection) {
          if (input.proof.kind === 'never-sent-pre-t1') {
            refuseExecution(
              'worker_storage_fenced',
              'participant-dispose-requires-collection',
              'execute'
            );
          }
          const handoffsByKey = readCoreReleaseHandoffsForSandbox(
            ctx.coreTx,
            input.sandboxRuntimeId
          );
          const handoff = handoffsByKey.get(member.memberKey);
          const currentWorkspaceGen = readWorkspaceDbGeneration(ctx.coreTx, member.workspaceId);
          const expectedStorageRef = attachedVolume?.storageRef ?? member.storageRef;
          const expectedAttachmentGen =
            attachedVolume?.attachmentGeneration ?? member.attachmentGeneration;
          const expectedWorkSlot = member.participant.workSlotRef;
          if (
            !handoff ||
            handoff.sandboxRuntimeId !== sandbox.sandboxRuntimeId ||
            handoff.sandboxBindingRef !== sandbox.sandboxBindingRef ||
            handoff.workspaceId !== member.workspaceId ||
            handoff.dbGeneration !== member.dbGeneration ||
            handoff.dbGeneration !== currentWorkspaceGen ||
            handoff.threadId !== member.threadId ||
            handoff.turnId !== member.turnId ||
            handoff.attemptId !== member.attemptId ||
            handoff.launchId !== member.launchId ||
            handoff.packageSnapshotId !== member.packageSnapshotId ||
            !expectedStorageRef ||
            handoff.storageRef !== expectedStorageRef ||
            !expectedAttachmentGen ||
            handoff.attachmentGeneration !== expectedAttachmentGen ||
            !expectedWorkSlot ||
            handoff.workSlot !== expectedWorkSlot ||
            (attachedVolume !== null && handoff.scopeDigest !== attachedVolume.scopeDigest)
          ) {
            refuseExecution('recovery_required', 'participant-dispose-handoff-unproved', 'execute');
          }
        }
        const openParticipants = readOpenParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        const isLastOpen = openParticipants.length === 1;
        if (sandbox.lifecycleState === 'open') {
          if (!isLastOpen) {
            runObjectFactWrite(ctx.tx, {
              kind: 'fact',
              object: 'Sandbox',
              ownerModule: 'Execution',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              expectedVersion: sandbox.membershipRevision,
              originalKey: `sbx-dispose-member:${input.sandboxRuntimeId}:${participant.participantId}:${input.closeRef}`,
              committedAt: ctx.now,
              decide: () => ({
                authorized: true,
                patch: { updatedAt: ctx.now },
              }),
            });
          } else {
            const hostRow = ctx.readTx.get<{ readonly lifecycleState: string }>(
              `SELECT lifecycle_state AS lifecycleState
               FROM nanohost_runtime_targets
               WHERE target_id = ?`,
              sandbox.runtimeTargetId
            );
            const hostOfflineOrFenced =
              hostRow?.lifecycleState === 'Unreachable' || hostRow?.lifecycleState === 'Fenced';
            if (hostOfflineOrFenced) {
              runLifecycleTransition(ctx.tx, {
                object: 'Sandbox',
                ownerModule: 'Execution',
                edgeId: 'S9',
                subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
                expectedVersion: sandbox.membershipRevision,
                originalKey: `sbx-s9-last:${input.sandboxRuntimeId}:${participant.participantId}:${input.closeRef}`,
                evidence: {
                  kind: 'sandbox-host-loss',
                  targetId: sandbox.runtimeTargetId,
                  physicalEpoch: sandbox.originPhysicalEpoch,
                },
                committedAt: ctx.now,
                decide: () => ({
                  authorized: true,
                  patch: { wholeRetirementPinned: 1 as const, updatedAt: ctx.now },
                }),
              });
            } else {
              if (!input.lastMemberStop) {
                refuseExecution(
                  'invalid_request',
                  'participant-dispose-last-member-stop-required',
                  'validate'
                );
              }
              runLifecycleTransition(ctx.tx, {
                object: 'Sandbox',
                ownerModule: 'Execution',
                edgeId: 'S7',
                subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
                expectedVersion: sandbox.membershipRevision,
                originalKey: `sbx-s7:${input.sandboxRuntimeId}:${input.lastMemberStop.stopRequestId}`,
                committedAt: ctx.now,
                decide: () => ({
                  authorized: true,
                  patch: {
                    stopRequestId: sandbox.stopRequestId ?? input.lastMemberStop!.stopRequestId,
                    stopDeadlineAt: sandbox.stopDeadlineAt ?? input.lastMemberStop!.stopDeadlineAt,
                    wholeRetirementPinned: 1 as const,
                    updatedAt: ctx.now,
                  },
                }),
              });
            }
          }
        }
        const disposeIntent: ParticipantDisposeIntentV1 = {
          schemaVersion: 1,
          workspaceId: participant.workspaceId,
          dbGeneration: participant.dbGeneration,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: participant.participantId,
          proofKind: input.proof.kind,
          closeRef: input.closeRef,
        };
        runLifecycleTransition(ctx.tx, {
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          edgeId: 'J2',
          subjectKey: participantSubjectKey(participant),
          expectedVersion: participant.harnessSequence,
          originalKey: `sp-j2:${input.sandboxRuntimeId}:${participant.participantId}:${input.closeRef}`,
          evidence: {
            kind: 'participant-dispose',
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            workspaceCleanupVerified: true,
            proof:
              input.proof.kind === 'never-sent-pre-t1'
                ? { kind: 'never-sent-pre-t1', noAuthorizedLaunchProved: true }
                : {
                    kind: 'member-stopped',
                    physicalEpoch: input.proof.physicalEpoch,
                    receiptStoreId: input.proof.receiptStoreId,
                  },
          },
          intent: () => disposeIntent,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { turnOccupied: false, harnessSequence: participant.harnessSequence + 1 },
          }),
        });
        return;
      }

      if (input.kind === 'begin-drain') {
        if (sandbox.lifecycleState === 'stopped') return;
        const allParticipants = readAllParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        if (allParticipants.some((row) => row.workspaceId !== input.workspaceId)) {
          refuseExecution('invalid_request', 'sandbox-drain-workspace-mismatch', 'validate');
        }
        const attachedVolume = readAttachedVolumeForSandbox(ctx.readTx, sandbox.sandboxBindingRef);
        if (attachedVolume && attachedVolume.workspaceId !== input.workspaceId) {
          refuseExecution('invalid_request', 'sandbox-drain-workspace-mismatch', 'validate');
        }
        const dbGeneration = readWorkspaceDbGeneration(ctx.coreTx, input.workspaceId);
        const needsTokenFence =
          input.reason === 'sharing-parity-broken' || input.reason === 'credential-withdrawn';
        let wroteDrainIntent = false;
        let existingDrain: SandboxDrainIntentV1 | null = null;
        if (sandbox.lifecycleState === 'open') {
          if (sandbox.drainState === 'draining') {
            // Monotonic: verify existing drain commit and never extend deadlines or modify admitted set.
            existingDrain = readSandboxDrainIntentInTx(ctx.readTx, input.sandboxRuntimeId, true);
          } else {
            const claimed = allParticipants.filter((row) => row.state === 'claimed');
            const admittedParticipants = claimed.map((row) => {
              if (!(row.participantId in input.admittedDeadlines)) {
                refuseExecution(
                  'invalid_request',
                  'sandbox-drain-missing-sibling-deadline',
                  'validate'
                );
              }
              return {
                participantId: row.participantId,
                attemptId: row.attemptId,
                turnId: row.turnId,
                deadlineAt: input.admittedDeadlines[row.participantId] ?? null,
              };
            });
            const hasMissingDeadline = admittedParticipants.some(
              (entry) => entry.deadlineAt === null
            );
            if (hasMissingDeadline) {
              if (!input.missingDeadlineFallbackAt) {
                refuseExecution(
                  'invalid_request',
                  'sandbox-drain-missing-deadline-fallback-required',
                  'validate'
                );
              }
              const drainedAtMs = Date.parse(ctx.now);
              const fallbackMs = Date.parse(input.missingDeadlineFallbackAt);
              if (
                !Number.isFinite(drainedAtMs) ||
                !Number.isFinite(fallbackMs) ||
                fallbackMs < drainedAtMs ||
                fallbackMs > drainedAtMs + MAX_SANDBOX_DRAIN_MISSING_DEADLINE_FALLBACK_MS
              ) {
                refuseExecution(
                  'invalid_request',
                  'sandbox-drain-missing-deadline-fallback-out-of-bounds',
                  'validate'
                );
              }
            }
            const drainIntent: SandboxDrainIntentV1 = SandboxDrainIntentV1Schema.parse({
              schemaVersion: 1,
              workspaceId: input.workspaceId,
              dbGeneration,
              sandboxIncarnation: input.sandboxRuntimeId,
              reason: input.reason,
              drainedAt: ctx.now,
              triggerParticipantId: input.triggerParticipantId ?? null,
              admittedParticipants,
              ...(hasMissingDeadline
                ? {
                    missingDeadlineDecision: {
                      fallbackAt: input.missingDeadlineFallbackAt!,
                      reason: 'participant-deadline-unrecorded' as const,
                    },
                  }
                : {}),
            });
            runObjectFactWrite(ctx.tx, {
              kind: 'fact',
              object: 'Sandbox',
              ownerModule: 'Execution',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              expectedVersion: sandbox.membershipRevision,
              originalKey: `sbx-drain:${input.sandboxRuntimeId}`,
              intent: () => drainIntent,
              committedAt: ctx.now,
              decide: () => ({
                authorized: true,
                patch: {
                  drainState: 'draining' as const,
                  wholeRetirementPinned: 1 as const,
                  updatedAt: ctx.now,
                },
              }),
            });
            wroteDrainIntent = true;
          }
        }
        // When escalating an already-draining (member-stop-unproved) or closing Sandbox on parity
        // loss or credential withdrawal, commit an immutable `sbx-fence:` record without mutating
        // `sbx-drain:`. When `sbx-drain:` itself was just committed with that reason, it already
        // carries the durable token fence without issuing a second fact write on `Sandbox`.
        if (needsTokenFence && !wroteDrainIntent) {
          const existingFence = readSandboxTokenFenceInTx(ctx.readTx, input.sandboxRuntimeId);
          if (!existingFence && !isSandboxTokenFencedByDrain(existingDrain)) {
            const fenceIntent: SandboxTokenFenceIntentV1 = {
              schemaVersion: 1,
              workspaceId: input.workspaceId,
              dbGeneration,
              sandboxIncarnation: input.sandboxRuntimeId,
              reason: input.reason as SandboxTokenFenceReason,
              fencedAt: ctx.now,
            };
            runObjectFactWrite(ctx.tx, {
              kind: 'fact',
              object: 'Sandbox',
              ownerModule: 'Execution',
              subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
              expectedVersion: sandbox.membershipRevision,
              originalKey: `sbx-fence:${input.sandboxRuntimeId}`,
              intent: () => fenceIntent,
              committedAt: ctx.now,
              decide: () => ({
                authorized: true,
                patch: {
                  drainState: 'draining' as const,
                  wholeRetirementPinned: 1 as const,
                  updatedAt: ctx.now,
                },
              }),
            });
          }
        }
        return;
      }

      if (input.kind === 'begin-stop') {
        if (
          sandbox.lifecycleState === 'stopped' ||
          sandbox.lifecycleState === 'closing' ||
          sandbox.lifecycleState === 'lost'
        ) {
          return;
        }
        const effectiveDeadline = sandbox.stopDeadlineAt ?? input.stopDeadlineAt;
        const participants = readOpenParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        for (const participant of participants) {
          if (participant.state !== 'claimed') continue;
          const closeIntent: ParticipantCloseIntentV1 = {
            schemaVersion: 1,
            workspaceId: participant.workspaceId,
            dbGeneration: participant.dbGeneration,
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            closeRef: input.stopRequestId,
            closeDeadlineAt: effectiveDeadline,
          };
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantSubjectKey(participant),
            expectedVersion: participant.harnessSequence,
            originalKey: `sp-j1:${input.sandboxRuntimeId}:${participant.participantId}:${input.stopRequestId}`,
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: input.sandboxRuntimeId,
              participantId: participant.participantId,
              closeRef: input.stopRequestId,
            },
            intent: () => closeIntent,
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: participant.harnessSequence + 1 },
            }),
          });
        }
        const hostRow = ctx.readTx.get<{
          readonly lifecycleState: string;
          readonly physicalEpoch: string | null;
        }>(
          `SELECT lifecycle_state AS lifecycleState, physical_epoch AS physicalEpoch
           FROM nanohost_runtime_targets
           WHERE target_id = ?`,
          sandbox.runtimeTargetId
        );
        const hostOfflineOrFenced =
          hostRow?.lifecycleState === 'Unreachable' || hostRow?.lifecycleState === 'Fenced';
        if (hostOfflineOrFenced) {
          const lostEdge =
            sandbox.lifecycleState === 'allocating' ? 'S3' : participants.length > 0 ? 'S9' : 'S8';
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: lostEdge,
            subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
            expectedVersion: sandbox.membershipRevision,
            originalKey: `sbx-${lostEdge.toLowerCase()}:${input.sandboxRuntimeId}:${input.stopRequestId}`,
            evidence: {
              kind: 'sandbox-host-loss',
              targetId: sandbox.runtimeTargetId,
              physicalEpoch: sandbox.originPhysicalEpoch,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: {
                stopRequestId: sandbox.stopRequestId ?? input.stopRequestId,
                stopDeadlineAt: effectiveDeadline,
                wholeRetirementPinned: 1 as const,
                updatedAt: ctx.now,
              },
            }),
          });
          return;
        }
        const edgeId =
          sandbox.lifecycleState === 'allocating' ? 'S2' : participants.length > 0 ? 'S7' : 'S6';
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId,
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-${edgeId.toLowerCase()}:${input.sandboxRuntimeId}:${input.stopRequestId}`,
          ...(edgeId === 'S2'
            ? {
                evidence: {
                  kind: 'sandbox-stop-intent' as const,
                  sandboxRuntimeId: input.sandboxRuntimeId,
                  physicalEpoch: sandbox.originPhysicalEpoch,
                },
              }
            : {}),
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: {
              stopRequestId: sandbox.stopRequestId ?? input.stopRequestId,
              stopDeadlineAt: effectiveDeadline,
              ...(edgeId === 'S7' ? { wholeRetirementPinned: 1 as const } : {}),
              updatedAt: ctx.now,
            },
          }),
        });
        return;
      }

      if (input.kind === 'mark-lost') {
        if (sandbox.lifecycleState === 'stopped' || sandbox.lifecycleState === 'lost') return;
        if (isFirstStopOrderOpen(ctx.coreTx, sandbox, input)) return;
        const participants = readOpenParticipantsForSandbox(ctx.readTx, input.sandboxRuntimeId);
        const lostCloseDeadline = sandbox.stopDeadlineAt ?? ctx.now;
        const closeRef = `lost:${input.sandboxRuntimeId}`;
        for (const participant of participants) {
          if (participant.state !== 'claimed') continue;
          const closeIntent: ParticipantCloseIntentV1 = {
            schemaVersion: 1,
            workspaceId: participant.workspaceId,
            dbGeneration: participant.dbGeneration,
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            closeRef,
            closeDeadlineAt: lostCloseDeadline,
          };
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantSubjectKey(participant),
            expectedVersion: participant.harnessSequence,
            originalKey: `sp-j1-lost:${input.sandboxRuntimeId}:${participant.participantId}`,
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: input.sandboxRuntimeId,
              participantId: participant.participantId,
              closeRef,
            },
            intent: () => closeIntent,
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: participant.harnessSequence + 1 },
            }),
          });
        }
        const edgeId =
          sandbox.lifecycleState === 'closing'
            ? 'S10'
            : sandbox.lifecycleState === 'allocating'
              ? 'S3'
              : participants.length > 0
                ? 'S9'
                : 'S8';
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId,
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          // S11 can bring a Sandbox back to Stopping, so S10 can follow more than once.
          originalKey: `sbx-${edgeId.toLowerCase()}:${input.sandboxRuntimeId}:${input.reason}:${sandbox.membershipRevision}`,
          evidence:
            edgeId === 'S10' && input.reason === 'stop-expired'
              ? {
                  kind: 'sandbox-stop-expired',
                  sandboxRuntimeId: input.sandboxRuntimeId,
                }
              : {
                  kind: 'sandbox-host-loss',
                  targetId: sandbox.runtimeTargetId,
                  physicalEpoch: sandbox.originPhysicalEpoch,
                },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: {
              wholeRetirementPinned: 1 as const,
              updatedAt: ctx.now,
            },
          }),
        });
        return;
      }

      if (input.kind === 'resume-stop' || input.kind === 'repeat-stop') {
        const { sandboxRuntimeId, physicalEpoch, receiptStoreId } = input;
        if (!ctx.coreTx) refuseExecution('recovery_required', 'sandbox-stop-core-view', 'load');
        const desired = inspectDesiredSandboxInTx(
          ctx.coreTx,
          sandbox.runtimeTargetId,
          sandboxRuntimeId,
          sandbox.originPhysicalEpoch,
          sandbox.originPhysicalEpoch
        );
        const { deleteRequestId } = desired;
        if (
          (sandbox.lifecycleState !== 'lost' &&
            (input.kind === 'resume-stop' || sandbox.lifecycleState !== 'closing')) ||
          sandbox.originPhysicalEpoch !== physicalEpoch ||
          desired.exactStopProved ||
          desired.neverStarted ||
          deleteRequestId === null ||
          (sandbox.stopRequestId ?? deleteRequestId) !== deleteRequestId
        )
          refuseExecution('worker_storage_fenced', 'sandbox-stop-not-open', 'execute');
        const carriage = stopCarriage(desired.isStopMarkedSent, sandbox);
        if (input.kind === 'resume-stop') {
          if (carriage !== 'unused')
            refuseExecution('worker_storage_fenced', 'sandbox-stop-already-sent', 'execute');
          runLifecycleTransition(ctx.tx, {
            object: 'Sandbox',
            ownerModule: 'Execution',
            edgeId: 'S11',
            subjectKey: { sandboxRuntimeId },
            expectedVersion: sandbox.membershipRevision,
            originalKey: `sbx-s11:${sandboxRuntimeId}:${deleteRequestId}:${sandbox.membershipRevision}`,
            evidence: {
              kind: 'sandbox-present',
              sandboxRuntimeId,
              physicalEpoch,
              receiptStoreId,
              firstStopUnused: true,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: {
                stopRequestId: deleteRequestId,
                stopDeadlineAt:
                  sandbox.stopDeadlineAt ??
                  new Date(Date.parse(ctx.now) + STOP_DEADLINE_MS).toISOString(),
                updatedAt: ctx.now,
              },
            }),
          });
          return;
        }
        const host = onlineHostSubject(ctx.readTx, sandbox.runtimeTargetId);
        const repeat = nextStopRepeat(sandbox, ctx.now);
        if (
          carriage !== 'carried' ||
          repeat === null ||
          host?.physicalEpoch !== physicalEpoch ||
          host.receiptStoreId !== receiptStoreId
        )
          refuseExecution('worker_storage_fenced', 'sandbox-stop-repeat-not-due', 'execute');
        runObjectFactWrite(ctx.tx, {
          kind: 'fact',
          object: 'Sandbox',
          ownerModule: 'Execution',
          subjectKey: { sandboxRuntimeId },
          expectedVersion: sandbox.membershipRevision,
          originalKey: `sbx-stop-repeat:${sandboxRuntimeId}:${repeat.deleteRepeatCount}`,
          committedAt: ctx.now,
          decide: () => ({ authorized: true, patch: { ...repeat, updatedAt: ctx.now } }),
        });
        return;
      }

      // complete-stop: CR-PLACE-RELEASE-1222 release-by-proof.
      // Receives ONLY original keys (zero caller-supplied cleanup booleans). Replays cleanly from
      // immutable original coverage when already Stopped without touching any successor occupant.
      if (sandbox.lifecycleState === 'stopped') {
        const originalCoverage = ctx.readTx.get<{
          readonly recordJson: string;
          readonly schemaVersion: unknown;
        }>(
          `SELECT record_json AS recordJson, schema_version AS schemaVersion
           FROM worker_retirement_coverage
           WHERE physical_key = ? AND member_key = 'original'`,
          input.sandboxRuntimeId
        );
        if (originalCoverage) {
          let parsed: Record<string, unknown>;
          try {
            parsed = readRetainedV1(
              originalCoverage,
              () => JSON.parse(originalCoverage.recordJson) as Record<string, unknown>
            );
          } catch {
            refuseExecution('recovery_required', 'sandbox-complete-stop-coverage-corrupt', 'load');
          }
          if (
            parsed.sandboxRuntimeId !== sandbox.sandboxRuntimeId ||
            parsed.sandboxBindingRef !== sandbox.sandboxBindingRef ||
            parsed.originPhysicalEpoch !== sandbox.originPhysicalEpoch ||
            (input.stopProof.kind === 'exact-stop' &&
              typeof parsed.stopRequestId === 'string' &&
              parsed.stopRequestId !== input.stopProof.stopRequestId)
          ) {
            refuseExecution(
              'worker_storage_fenced',
              'sandbox-complete-stop-replay-conflict',
              'execute'
            );
          }
          return;
        }
        const priorCommit = ctx.readTx.get<{ readonly present: number }>(
          `SELECT 1 AS present
           FROM lifecycle_original_commits
           WHERE object_name = 'Sandbox'
             AND committed_state = 'Stopped'
             AND (original_key LIKE ? OR original_key LIKE ?)
           LIMIT 1`,
          `sbx-s12:${input.sandboxRuntimeId}:%`,
          `sbx-s13:${input.sandboxRuntimeId}:%`
        );
        if (priorCommit?.present === 1) return;
        refuseExecution('recovery_required', 'sandbox-complete-stop-missing-coverage', 'load');
      }
      if (!ctx.coreTx) {
        refuseExecution('recovery_required', 'sandbox-complete-stop-core-view', 'load');
      }

      // 1. Reconstruct the FULL frozen member + historical package set (open AND disposed participants
      //    plus every backend session whose attempt was accepted/unknown or completed handoff).
      const attachedVolume = readAttachedVolumeForSandbox(ctx.readTx, sandbox.sandboxBindingRef);
      const { allParticipants, members } = deriveOpenSandboxMembersInTx(
        ctx.coreTx,
        ctx.readTx,
        {
          sandboxRuntimeId: input.sandboxRuntimeId,
          sandboxBindingRef: sandbox.sandboxBindingRef,
          storageRef: attachedVolume?.storageRef ?? null,
          attachmentGeneration: attachedVolume?.attachmentGeneration ?? null,
        },
        { strictWorkspaceGeneration: true }
      );
      const openParticipants = allParticipants.filter((p) => p.state !== 'disposed');

      interface RequiredCleanupMember {
        readonly memberKey: string;
        readonly workspaceId: string;
        readonly dbGeneration: number;
        readonly threadId: string;
        readonly turnId: string;
        readonly attemptId: string;
        readonly launchId: string;
        readonly packageSnapshotId: string;
        readonly storageRef: string | null;
        readonly attachmentGeneration: number | null;
        readonly workSlot: string | null;
      }
      const volumeContributors = attachedVolume
        ? new Set(
            ctx.readTx
              .all<{ readonly workSlotRef: string }>(
                `SELECT work_slot_ref AS workSlotRef
                 FROM worker_storage_contributors
                 WHERE storage_ref = ? AND attachment_generation = ?`,
                attachedVolume.storageRef,
                attachedVolume.attachmentGeneration
              )
              .map((row) => row.workSlotRef)
          )
        : null;
      const requiredMembers = new Map<string, RequiredCleanupMember>();
      for (const member of members.values()) {
        if (member.participant) {
          // A joiner that committed `join-participant` before admitting a contributor or creating
          // a backend session and was rejected pre-T1 has no backend row, no collection obligation,
          // and `attemptDisposition === 'not_accepted'`. Every other participant MUST still have
          // verified backend lineage and a registered Volume contributor slot.
          const isUnsubmittedPreT1Joiner =
            !member.hasBackend &&
            !member.requiresCollection &&
            member.attemptDisposition === 'not_accepted';
          if (!member.hasBackend && !isUnsubmittedPreT1Joiner) {
            refuseExecution(
              'recovery_required',
              'sandbox-complete-stop-missing-backend-lineage',
              'execute'
            );
          }
          if (
            attachedVolume &&
            ((member.participant.storageRef !== null &&
              member.participant.storageRef !== attachedVolume.storageRef) ||
              (member.participant.attachmentGeneration !== null &&
                member.participant.attachmentGeneration !== attachedVolume.attachmentGeneration) ||
              (!isUnsubmittedPreT1Joiner &&
                member.participant.workSlotRef !== null &&
                volumeContributors !== null &&
                volumeContributors.size > 0 &&
                !volumeContributors.has(member.participant.workSlotRef)))
          ) {
            refuseExecution(
              'recovery_required',
              'sandbox-complete-stop-volume-generation-mismatch',
              'execute'
            );
          }
        }
        if (!member.requiresCollection) continue;
        requiredMembers.set(member.memberKey, {
          memberKey: member.memberKey,
          workspaceId: member.workspaceId,
          dbGeneration: member.dbGeneration,
          threadId: member.threadId,
          turnId: member.turnId,
          attemptId: member.attemptId,
          launchId: member.launchId,
          packageSnapshotId: member.packageSnapshotId,
          storageRef: member.storageRef,
          attachmentGeneration: member.attachmentGeneration,
          workSlot: member.workSlotRef,
        });
      }

      // 2. Verify EVERY required member/package against its Core-verified Files handoff record.
      const verifiedHandoffs: SandboxReleaseHandoffRecord[] = [];
      if (requiredMembers.size > 0) {
        if (input.stopProof.kind === 'never-admitted') {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-has-participants',
            'execute'
          );
        }
        const handoffsByKey = readCoreReleaseHandoffsForSandbox(ctx.coreTx, input.sandboxRuntimeId);
        for (const [memberKey, member] of requiredMembers) {
          const handoff = handoffsByKey.get(memberKey);
          if (!handoff) {
            refuseExecution(
              'recovery_required',
              'sandbox-complete-stop-workspace-collection-unproved',
              'execute'
            );
          }
          const currentWorkspaceGen = readWorkspaceDbGeneration(ctx.coreTx, member.workspaceId);
          const expectedStorageRef = attachedVolume?.storageRef ?? member.storageRef;
          const expectedAttachmentGen =
            attachedVolume?.attachmentGeneration ?? member.attachmentGeneration;
          const expectedWorkSlot = member.workSlot;
          if (
            handoff.sandboxRuntimeId !== sandbox.sandboxRuntimeId ||
            handoff.sandboxBindingRef !== sandbox.sandboxBindingRef ||
            handoff.workspaceId !== member.workspaceId ||
            handoff.dbGeneration !== member.dbGeneration ||
            handoff.dbGeneration !== currentWorkspaceGen ||
            handoff.threadId !== member.threadId ||
            handoff.turnId !== member.turnId ||
            handoff.attemptId !== member.attemptId ||
            handoff.launchId !== member.launchId ||
            handoff.packageSnapshotId !== member.packageSnapshotId ||
            !expectedStorageRef ||
            handoff.storageRef !== expectedStorageRef ||
            !expectedAttachmentGen ||
            handoff.attachmentGeneration !== expectedAttachmentGen ||
            !expectedWorkSlot ||
            handoff.workSlot !== expectedWorkSlot ||
            (attachedVolume !== null && handoff.scopeDigest !== attachedVolume.scopeDigest)
          ) {
            refuseExecution(
              'recovery_required',
              'sandbox-complete-stop-handoff-mismatch',
              'execute'
            );
          }
          verifiedHandoffs.push(handoff);
        }
      }

      // 3. Verify physical stop proof (exact-stop, qualified S13 replacement, host-fenced, or never-admitted).
      let activeStopEpoch = input.physicalEpoch;
      let stopProofRef: string;
      if (input.stopProof.kind === 'exact-stop') {
        const host = onlineHostSubject(ctx.readTx, sandbox.runtimeTargetId);
        if (
          !host ||
          host.physicalEpoch !== sandbox.originPhysicalEpoch ||
          host.physicalEpoch !== input.physicalEpoch ||
          host.receiptStoreId !== input.receiptStoreId
        ) {
          refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-host', 'execute');
        }
        verifyDesiredSandboxExactStopProofInTx(
          ctx.coreTx,
          sandbox,
          input.stopProof.stopRequestId,
          input.physicalEpoch
        );
        stopProofRef = input.stopProof.stopRequestId;
      } else if (input.stopProof.kind === 'epoch-replacement') {
        if (sandbox.lifecycleState !== 'lost') {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-replacement-requires-lost',
            'execute'
          );
        }
        const host = onlineHostSubject(ctx.readTx, sandbox.runtimeTargetId);
        if (
          !host ||
          host.physicalEpoch !== input.stopProof.successorPhysicalEpoch ||
          host.physicalEpoch === sandbox.originPhysicalEpoch ||
          host.receiptStoreId !== input.receiptStoreId
        ) {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-replacement-host',
            'execute'
          );
        }
        const epochRow = ctx.readTx.get<{ readonly closedUpToGeneration: number }>(
          `SELECT closed_up_to_generation AS closedUpToGeneration
           FROM nanohost_physical_epochs
           WHERE deployment_id = ? AND runtime_target_id = ? AND physical_epoch = ?`,
          host.deploymentId,
          sandbox.runtimeTargetId,
          sandbox.originPhysicalEpoch
        );
        if (
          !epochRow ||
          epochRow.closedUpToGeneration < input.stopProof.highestCarriedGeneration ||
          host.connectionGeneration <= epochRow.closedUpToGeneration
        ) {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-replacement-watermark',
            'execute'
          );
        }
        activeStopEpoch = host.physicalEpoch;
        stopProofRef = `epoch-replacement:${host.physicalEpoch}:${input.stopProof.highestCarriedGeneration}`;
      } else if (input.stopProof.kind === 'host-fenced') {
        if (sandbox.lifecycleState !== 'lost') {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-fence-requires-lost',
            'execute'
          );
        }
        const hostRow = ctx.readTx.get<{ readonly lifecycleState: string }>(
          `SELECT lifecycle_state AS lifecycleState
           FROM nanohost_runtime_targets
           WHERE target_id = ?`,
          sandbox.runtimeTargetId
        );
        if (hostRow?.lifecycleState !== 'Fenced') {
          refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-not-fenced', 'execute');
        }
        stopProofRef = `host-fenced:${sandbox.runtimeTargetId}`;
      } else {
        // never-admitted: no participants or runs, and the Host never began to make the Sandbox.
        if (allParticipants.length > 0 || requiredMembers.size > 0) {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-has-participants',
            'execute'
          );
        }
        const host = onlineHostSubject(ctx.readTx, sandbox.runtimeTargetId);
        if (
          !host ||
          host.physicalEpoch !== sandbox.originPhysicalEpoch ||
          host.physicalEpoch !== input.physicalEpoch ||
          host.receiptStoreId !== input.receiptStoreId
        ) {
          refuseExecution('worker_storage_fenced', 'sandbox-complete-stop-host', 'execute');
        }
        const desired = inspectDesiredSandboxInTx(
          ctx.coreTx,
          sandbox.runtimeTargetId,
          sandbox.sandboxRuntimeId,
          sandbox.originPhysicalEpoch,
          input.physicalEpoch
        );
        if (!desired.neverStarted) {
          refuseExecution(
            'worker_storage_fenced',
            'sandbox-complete-stop-admitted-requires-proof',
            'execute'
          );
        }
        stopProofRef = `never-admitted:${sandbox.sandboxRuntimeId}`;
      }

      // 4. Commit remaining J1/J2 + immutable original retirement coverage + S12/S13 + V2/V3 atomically.
      const wholeStopCloseDeadline = sandbox.stopDeadlineAt ?? ctx.now;
      const wholeDisposeProofKind =
        sandbox.lifecycleState === 'lost' ? ('whole-cover' as const) : ('member-stopped' as const);
      for (const participant of openParticipants) {
        let seq = participant.harnessSequence;
        if (participant.state === 'claimed') {
          const closeIntent: ParticipantCloseIntentV1 = {
            schemaVersion: 1,
            workspaceId: participant.workspaceId,
            dbGeneration: participant.dbGeneration,
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            closeRef: stopProofRef,
            closeDeadlineAt: wholeStopCloseDeadline,
          };
          runLifecycleTransition(ctx.tx, {
            object: 'SandboxParticipant',
            ownerModule: 'Execution',
            edgeId: 'J1',
            subjectKey: participantSubjectKey(participant),
            expectedVersion: seq,
            originalKey: `sp-j1-stop:${input.sandboxRuntimeId}:${participant.participantId}`,
            evidence: {
              kind: 'participant-close',
              sandboxIncarnation: input.sandboxRuntimeId,
              participantId: participant.participantId,
              closeRef: stopProofRef,
            },
            intent: () => closeIntent,
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: { turnOccupied: false, harnessSequence: seq + 1 },
            }),
          });
          seq += 1;
        }
        const disposeIntent: ParticipantDisposeIntentV1 = {
          schemaVersion: 1,
          workspaceId: participant.workspaceId,
          dbGeneration: participant.dbGeneration,
          sandboxIncarnation: input.sandboxRuntimeId,
          participantId: participant.participantId,
          proofKind: wholeDisposeProofKind,
          closeRef: stopProofRef,
        };
        runLifecycleTransition(ctx.tx, {
          object: 'SandboxParticipant',
          ownerModule: 'Execution',
          edgeId: 'J2',
          subjectKey: participantSubjectKey(participant),
          expectedVersion: seq,
          originalKey: `sp-j2:${input.sandboxRuntimeId}:${participant.participantId}`,
          evidence: {
            kind: 'participant-dispose',
            sandboxIncarnation: input.sandboxRuntimeId,
            participantId: participant.participantId,
            workspaceCleanupVerified: true,
            proof:
              sandbox.lifecycleState === 'lost'
                ? input.stopProof.kind === 'host-fenced'
                  ? { kind: 'whole-cover', hostFenced: true }
                  : input.stopProof.kind === 'epoch-replacement'
                    ? {
                        kind: 'whole-cover',
                        physicalEpoch: input.stopProof.successorPhysicalEpoch,
                        receiptStoreId: input.receiptStoreId,
                        highestCarriedGeneration: input.stopProof.highestCarriedGeneration,
                      }
                    : {
                        kind: 'whole-cover',
                        physicalEpoch: input.physicalEpoch,
                        receiptStoreId: input.receiptStoreId,
                      }
                : {
                    kind: 'member-stopped',
                    physicalEpoch: input.physicalEpoch,
                    receiptStoreId: input.receiptStoreId,
                  },
          },
          intent: () => disposeIntent,
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { turnOccupied: false, harnessSequence: seq + 1 },
          }),
        });
      }

      const retirementRef = `sbx-release:${sandbox.sandboxRuntimeId}`;
      const memberSummary = verifiedHandoffs.map((h) => ({
        attemptId: h.attemptId,
        packageSnapshotId: h.packageSnapshotId,
        workspaceId: h.workspaceId,
        dbGeneration: h.dbGeneration,
        threadId: h.threadId,
        turnId: h.turnId,
        launchId: h.launchId,
        collectionId: h.collectionId,
        collectionDigest: h.collectionDigest,
        storageRef: h.storageRef,
        attachmentGeneration: h.attachmentGeneration,
        workSlot: h.workSlot,
      }));
      const coveragePayload = {
        schemaVersion: 1,
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
        sandboxBindingRef: sandbox.sandboxBindingRef,
        originPhysicalEpoch: sandbox.originPhysicalEpoch,
        observingPhysicalEpoch: activeStopEpoch,
        receiptStoreId: input.receiptStoreId,
        stopProofKind: input.stopProof.kind,
        stopRequestId:
          input.stopProof.kind === 'exact-stop'
            ? input.stopProof.stopRequestId
            : sandbox.stopRequestId,
        storageRef: attachedVolume?.storageRef ?? null,
        attachmentGeneration: attachedVolume?.attachmentGeneration ?? null,
        workSlot: attachedVolume?.currentWorkSlotRef ?? null,
        memberCount: memberSummary.length,
        coverageDigest: `sha256:${sha256CanonicalJson(memberSummary)}`,
        committedAt: ctx.now,
      };
      ctx.tx.run(
        `INSERT OR ABORT INTO worker_retirement_coverage (
           retirement_ref, member_key, physical_key, record_json, schema_version
         ) VALUES (?, 'original', ?, ?, 1)`,
        retirementRef,
        sandbox.sandboxRuntimeId,
        canonicalJsonText(coveragePayload)
      );
      for (const member of memberSummary) {
        ctx.tx.run(
          `INSERT OR ABORT INTO worker_retirement_coverage (
             retirement_ref, member_key, physical_key, record_json, schema_version
           ) VALUES (?, ?, ?, ?, 1)`,
          retirementRef,
          `member:${member.attemptId}:${member.packageSnapshotId}`,
          sandbox.sandboxRuntimeId,
          canonicalJsonText(member)
        );
      }

      const currentSandbox = readSandboxRow(ctx.readTx, input.sandboxRuntimeId)!;
      if (currentSandbox.lifecycleState === 'lost') {
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S13',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: currentSandbox.membershipRevision,
          originalKey: `sbx-s13:${input.sandboxRuntimeId}:${activeStopEpoch}`,
          evidence: {
            kind: 'sandbox-lost-stopped',
            sandboxRuntimeId: input.sandboxRuntimeId,
            workspaceCleanupVerified: true,
            proof:
              input.stopProof.kind === 'host-fenced'
                ? { kind: 'host-fenced' }
                : input.stopProof.kind === 'epoch-replacement'
                  ? {
                      kind: 'qualified-replacement',
                      successorPhysicalEpoch: input.stopProof.successorPhysicalEpoch,
                      receiptStoreId: input.receiptStoreId,
                      highestCarriedGeneration: input.stopProof.highestCarriedGeneration,
                    }
                  : {
                      kind: 'same-epoch-exact',
                      physicalEpoch: input.physicalEpoch,
                      receiptStoreId: input.receiptStoreId,
                    },
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
      } else {
        runLifecycleTransition(ctx.tx, {
          object: 'Sandbox',
          ownerModule: 'Execution',
          edgeId: 'S12',
          subjectKey: { sandboxRuntimeId: input.sandboxRuntimeId },
          expectedVersion: currentSandbox.membershipRevision,
          originalKey: `sbx-s12:${input.sandboxRuntimeId}:${activeStopEpoch}`,
          evidence: {
            kind: 'sandbox-stopped',
            sandboxRuntimeId: input.sandboxRuntimeId,
            physicalEpoch: input.physicalEpoch,
            receiptStoreId: input.receiptStoreId,
            workspaceCleanupVerified: true,
          },
          committedAt: ctx.now,
          decide: () => ({
            authorized: true,
            patch: { updatedAt: ctx.now },
          }),
        });
      }
      const volume = readAttachedVolumeForSandbox(ctx.readTx, currentSandbox.sandboxBindingRef);
      if (volume && volume.state === 'attached') {
        if (input.stopProof.kind === 'host-fenced') {
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V3',
            subjectKey: { storageRef: volume.storageRef },
            expectedVersion: volume.revision,
            originalKey: `vol-v3-fence:${volume.storageRef}:${volume.revision}:${volume.attachmentGeneration}`,
            evidence: {
              kind: 'volume-attached-loss',
              cause: 'host-fenced',
              storageRef: volume.storageRef,
              attachmentGeneration: volume.attachmentGeneration,
              sandboxBindingRef: currentSandbox.sandboxBindingRef,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: {
                writerHold: 0,
                currentSandboxBindingRef: null,
                deleteLossReason: 'host_fenced',
                updatedAt: ctx.now,
              },
            }),
          });
        } else if (volume.hostStoreId === input.receiptStoreId) {
          runLifecycleTransition(ctx.tx, {
            object: 'Volume',
            ownerModule: 'Execution',
            edgeId: 'V2',
            subjectKey: { storageRef: volume.storageRef },
            expectedVersion: volume.revision,
            originalKey: `vol-v2:${volume.storageRef}:${volume.revision}:${volume.attachmentGeneration}`,
            evidence: {
              kind: 'volume-detach',
              storageRef: volume.storageRef,
              physicalEpoch: activeStopEpoch,
              receiptStoreId: input.receiptStoreId,
              attachmentGeneration: volume.attachmentGeneration,
              sandboxBindingRef: currentSandbox.sandboxBindingRef,
            },
            committedAt: ctx.now,
            decide: () => ({
              authorized: true,
              patch: {
                writerHold: 0,
                currentWorkSlotRef: null,
                currentSandboxBindingRef: null,
                updatedAt: ctx.now,
              },
            }),
          });
        }
      }
    },
  },

  listOpenSandboxes: {
    kind: 'read',
    op: 'execution.sandbox.list-open',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly caller: StorageCaller } =>
      parseInput(
        z.strictObject({ caller: z.unknown().transform(parseStorageCaller) }),
        payload,
        'execution.sandbox.list-open'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly OpenExecutionSandboxSummary[],
    handler: (ctx): readonly OpenExecutionSandboxSummary[] => {
      // Without this view no NanoHost store was ever created, so no Sandbox exists.
      if (!ctx.ownerTx) return [];
      const ownerTx = ctx.ownerTx;
      const rows = ownerTx.all<{
        readonly sandboxRuntimeId: string;
        readonly runtimeTargetId: string;
        readonly originPhysicalEpoch: string;
        readonly sandboxBindingRef: string;
        readonly sandboxIntegrationBindingRef: string;
        readonly sandboxCompatibilityKey: string;
        readonly membershipRevision: number;
        readonly maxActiveTurns: number;
        readonly imageDigest: string;
        readonly lifecycleState: string;
        readonly drainState: 'accepting' | 'draining';
        readonly wholeRetirementPinned: 0 | 1;
        readonly isHostFenced: 0 | 1;
        readonly firstSendState: 'unsent' | 'sent' | null;
        readonly deleteRepeatCount: number;
        readonly receiptStoreId: string | null;
        readonly stopRequestId: string | null;
        readonly stopDeadlineAt: string | null;
        readonly storageRef: string | null;
        readonly storageState: string | null;
        readonly storageRevision: number | null;
        readonly attachmentGeneration: number | null;
        readonly workSlotRef: string | null;
        readonly scopeDigest: string | null;
        readonly participantCount: number;
        readonly activeParticipantCount: number;
      }>(
        `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                s.runtime_target_id AS runtimeTargetId,
                s.origin_physical_epoch AS originPhysicalEpoch,
                s.sandbox_binding_ref AS sandboxBindingRef,
                s.sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
                s.sandbox_compatibility_key AS sandboxCompatibilityKey,
                s.membership_revision AS membershipRevision,
                s.max_active_turns AS maxActiveTurns,
                s.image_digest AS imageDigest,
                s.lifecycle_state AS lifecycleState,
                s.drain_state AS drainState,
                s.whole_retirement_pinned AS wholeRetirementPinned,
                h.lifecycle_state = 'Fenced' AS isHostFenced,
                s.first_send_state AS firstSendState,
                s.delete_repeat_count AS deleteRepeatCount,
                h.receipt_store_id AS receiptStoreId,
                s.stop_request_id AS stopRequestId,
                s.stop_deadline_at AS stopDeadlineAt,
                v.storage_ref AS storageRef,
                v.state AS storageState,
                v.revision AS storageRevision,
                v.attachment_generation AS attachmentGeneration,
                v.current_work_slot_ref AS workSlotRef,
                v.scope_digest AS scopeDigest,
                (SELECT COUNT(*) FROM sandbox_participants p
                 WHERE p.sandbox_incarnation = s.sandbox_runtime_id) AS participantCount,
                (SELECT COUNT(*) FROM sandbox_participants p
                 WHERE p.sandbox_incarnation = s.sandbox_runtime_id
                   AND p.state <> 'disposed') AS activeParticipantCount
         FROM sandbox_runtime_records s
         JOIN nanohost_runtime_targets h ON h.target_id = s.runtime_target_id
         LEFT JOIN worker_storage_bindings v ON v.current_sandbox_binding_ref = s.sandbox_binding_ref
         WHERE s.lifecycle_state <> 'stopped'
         ORDER BY s.created_at ASC, s.sandbox_runtime_id ASC`
      );
      return rows.map((stored) => {
        const { isHostFenced, receiptStoreId, wholeRetirementPinned, ...rest } = stored;
        const { firstSendState, deleteRepeatCount, ...row } = rest;
        let drainIntent: SandboxDrainIntentV1 | null = null;
        let tokenFence: SandboxTokenFenceIntentV1 | null = null;
        let recoveryRequired = false;
        let recoveryReason: string | null = null;
        try {
          drainIntent = readSandboxDrainIntentInTx(
            ownerTx,
            row.sandboxRuntimeId,
            row.lifecycleState === 'open' && row.drainState === 'draining'
          );
          tokenFence = readSandboxTokenFenceInTx(ownerTx, row.sandboxRuntimeId);
        } catch (error) {
          if (!isExecutionRecoveryRequiredError(error)) {
            throw error;
          }
          recoveryRequired = true;
          recoveryReason = error.message;
          drainIntent = null;
          tokenFence = null;
        }
        const {
          allParticipants,
          allBackends,
          members: derivedMembers,
        } = deriveOpenSandboxMembersInTx(ctx.tx, ownerTx, row);
        const historicalLaunchIds = [
          ...new Set([
            ...allParticipants.map((p) => p.originalLaunchRef),
            ...allBackends.map((b) => b.launchId),
          ]),
        ];
        const participants: SandboxParticipantSummary[] = allParticipants.map((p) => {
          let closeDeadlineAt: string | null = null;
          let unusedReservation = false;
          try {
            if (p.state === 'closing' || p.state === 'disposed') {
              closeDeadlineAt = readParticipantCloseDeadlineInTx(
                ownerTx,
                row.sandboxRuntimeId,
                p.participantId
              );
            }
            unusedReservation = isUnusedReservationInTx(ownerTx, p);
          } catch (error) {
            if (!isExecutionRecoveryRequiredError(error)) {
              throw error;
            }
            recoveryRequired = true;
            recoveryReason ??= error.message;
          }
          return {
            participantId: p.participantId,
            state: p.state,
            workspaceId: p.workspaceId,
            dbGeneration: p.dbGeneration,
            threadId: p.threadId,
            turnId: p.turnId,
            attemptId: p.attemptId,
            launchId: p.originalLaunchRef,
            agentId: p.agentId,
            principalId: p.principalId,
            sharingGroup: p.sharingGroup,
            exposureDigest: p.exposureDigest,
            exposureVersion: p.exposureVersion,
            workSlotRef: p.workSlotRef,
            harnessInstanceId: p.harnessInstanceId,
            harnessHandleId: p.harnessHandleId,
            ...(unusedReservation ? { unusedReservation: true as const } : {}),
            closeDeadlineAt,
          };
        });
        const latestBackend = allBackends.at(-1) ?? null;
        const memberMap = new Map<string, OpenExecutionSandboxMember>();
        for (const [key, derived] of derivedMembers) {
          const { memberKey: _mk, hasBackend: _hb, participant: _p, ...summary } = derived;
          memberMap.set(key, summary);
        }
        const latestAttempt = latestBackend
          ? ctx.tx.get<{
              readonly phase: 'open' | 'closing' | 'closed';
              readonly disposition: 'not_accepted' | 'accepted' | 'unknown';
            }>(
              `SELECT phase, disposition
               FROM scheduler_execution_attempts
               WHERE attempt_id = ?`,
              latestBackend.attemptId
            )
          : undefined;
        const desired = inspectDesiredSandboxInTx(
          ctx.tx,
          row.runtimeTargetId,
          row.sandboxRuntimeId,
          row.originPhysicalEpoch,
          row.originPhysicalEpoch
        );
        const nonDisposedMembers = [...memberMap.values()].filter(
          (member) => member.participantState !== 'disposed'
        );
        let workerDoneAt: string | null = null;
        if (nonDisposedMembers.length > 0) {
          let earliestDoneMs = Number.POSITIVE_INFINITY;
          let earliestDoneIso: string | null = null;
          let allMembersDone = true;
          for (const member of nonDisposedMembers) {
            const memberDoneAt =
              readFinalStatusTime(ownerTx, member) ??
              readFirstCaptureTime(ctx.tx, row, {
                ...member,
                sandboxRuntimeId: row.sandboxRuntimeId,
              });
            if (memberDoneAt === null) {
              allMembersDone = false;
              break;
            }
            const parsedMs = Date.parse(memberDoneAt);
            if (Number.isFinite(parsedMs) && parsedMs < earliestDoneMs) {
              earliestDoneMs = parsedMs;
              earliestDoneIso = memberDoneAt;
            } else if (earliestDoneIso === null) {
              earliestDoneIso = memberDoneAt;
            }
          }
          workerDoneAt = allMembersDone ? earliestDoneIso : null;
        }
        return {
          ...row,
          drainState:
            recoveryRequired && row.lifecycleState === 'open' ? 'draining' : row.drainState,
          wholeRetirementPinned: wholeRetirementPinned === 1 || recoveryRequired,
          drainIntent,
          drainCutoffAt: drainIntent ? deriveSandboxDrainCutoffAt(drainIntent) : null,
          tokenFenced: recoveryRequired || isSandboxTokenFencedByDrain(drainIntent, tokenFence),
          tokenFence,
          recoveryRequired,
          recoveryReason,
          historicalLaunchIds,
          participants,
          hostFence: isHostFenced
            ? { receiptStoreId, isRecorded: isHostFenceRecorded(ctx.tx, row.runtimeTargetId) }
            : null,
          attemptId: latestBackend?.attemptId ?? null,
          backendSessionId: latestBackend ? row.sandboxRuntimeId : null,
          packageSnapshotId: latestBackend?.packageSnapshotId ?? null,
          backendState: latestBackend?.state ?? null,
          workspaceHandoffState: latestBackend?.workspaceHandoffState ?? null,
          turnId: latestBackend?.turnId ?? allParticipants[0]?.turnId ?? null,
          workspaceId: latestBackend?.workspaceId ?? allParticipants[0]?.workspaceId ?? null,
          threadId: latestBackend?.threadId ?? allParticipants[0]?.threadId ?? null,
          launchId: latestBackend?.launchId ?? allParticipants[0]?.originalLaunchRef ?? null,
          attemptPhase: latestAttempt?.phase ?? null,
          attemptDisposition: latestAttempt?.disposition ?? null,
          desiredWant: desired.want,
          desiredDeleteRequestId: desired.deleteRequestId,
          desiredExactStopProved: desired.exactStopProved,
          desiredNeverStarted: desired.neverStarted,
          workerDoneAt,
          members: [...memberMap.values()],
        };
      });
    },
  },

  readSandboxTokenFence: {
    kind: 'read',
    op: 'execution.sandbox.read-token-fence',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): { readonly caller: StorageCaller; readonly sandboxRuntimeId: string } =>
      parseInput(
        z.strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          sandboxRuntimeId: z.string().min(1),
        }),
        payload,
        'execution.sandbox.read-token-fence'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) =>
      value as {
        readonly fenced: boolean;
        readonly recoveryRequired: boolean;
        readonly lifecycleState: string | null;
        readonly tokenFence: SandboxTokenFenceIntentV1 | null;
        readonly drainIntent: SandboxDrainIntentV1 | null;
        readonly openParticipants: readonly {
          readonly participantId: string;
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly attemptId: string;
        }[];
        readonly disposedParticipants: readonly {
          readonly participantId: string;
          readonly workspaceId: string;
          readonly threadId: string;
          readonly sharingGroup: string;
          readonly exposureDigest: string;
          readonly exposureVersion: string;
        }[];
      },
    handler: (ctx, input: { readonly sandboxRuntimeId: string }) => {
      const sandbox = readSandboxRow(ctx.tx, input.sandboxRuntimeId);
      if (!sandbox) {
        return {
          fenced: true,
          recoveryRequired: false,
          lifecycleState: null,
          tokenFence: null,
          drainIntent: null,
          openParticipants: [],
          disposedParticipants: [],
        };
      }
      if (sandbox.lifecycleState === 'stopped') {
        return {
          fenced: true,
          recoveryRequired: false,
          lifecycleState: 'stopped',
          tokenFence: null,
          drainIntent: null,
          openParticipants: [],
          disposedParticipants: [],
        };
      }
      const allParticipants = readAllParticipantsForSandbox(ctx.tx, input.sandboxRuntimeId);
      const openParticipants = allParticipants
        .filter((row) => row.state !== 'disposed')
        .map((row) => ({
          participantId: row.participantId,
          workspaceId: row.workspaceId,
          threadId: row.threadId,
          turnId: row.turnId,
          attemptId: row.attemptId,
        }));
      const disposedParticipants = allParticipants
        .filter((row) => row.state === 'disposed' && !isUnusedReservationInTx(ctx.tx, row))
        .map((row) => ({
          participantId: row.participantId,
          workspaceId: row.workspaceId,
          threadId: row.threadId,
          sharingGroup: row.sharingGroup,
          exposureDigest: row.exposureDigest,
          exposureVersion: row.exposureVersion,
        }));
      try {
        const drainIntent = readSandboxDrainIntentInTx(
          ctx.tx,
          input.sandboxRuntimeId,
          sandbox.lifecycleState === 'open' && sandbox.drainState === 'draining'
        );
        const tokenFence = readSandboxTokenFenceInTx(ctx.tx, input.sandboxRuntimeId);
        return {
          fenced: isSandboxTokenFencedByDrain(drainIntent, tokenFence),
          recoveryRequired: false,
          lifecycleState: sandbox.lifecycleState,
          tokenFence,
          drainIntent,
          openParticipants,
          disposedParticipants,
        };
      } catch (error) {
        if (!isExecutionRecoveryRequiredError(error)) {
          throw error;
        }
        return {
          fenced: true,
          recoveryRequired: true,
          lifecycleState: sandbox.lifecycleState,
          tokenFence: null,
          drainIntent: null,
          openParticipants,
          disposedParticipants,
        };
      }
    },
  },

  listSandboxPeersForTurn: {
    kind: 'read',
    op: 'execution.sandbox.list-peers-for-turn',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): {
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly launchId: string;
    } =>
      parseInput(
        z.strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          workspaceId: WorkspaceIdSchema,
          threadId: ThreadIdSchema,
          turnId: TurnIdSchema,
          launchId: z.string().min(1),
        }),
        payload,
        'execution.sandbox.list-peers-for-turn'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as SandboxPeersForTurn | null,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly launchId: string;
      }
    ): SandboxPeersForTurn | null => {
      const selfRow = ctx.tx.get<{
        readonly sandboxRuntimeId: string;
        readonly participantId: string;
      }>(
        `SELECT p.sandbox_incarnation AS sandboxRuntimeId,
                p.participant_id AS participantId
         FROM sandbox_participants p
         JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
         WHERE p.workspace_id = ?
           AND p.thread_id = ?
           AND p.turn_id = ?
           AND p.original_launch_ref = ?
           AND p.state <> 'disposed'
           AND s.lifecycle_state <> 'stopped'
         LIMIT 1`,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.launchId
      );
      if (!selfRow) return null;
      const peers = ctx.tx.all<SandboxPeerParticipant>(
        `SELECT p.participant_id AS participantId,
                p.workspace_id AS workspaceId,
                p.thread_id AS threadId,
                p.turn_id AS turnId,
                p.original_launch_ref AS launchId,
                p.agent_id AS agentId,
                h.runtime_family AS runtime,
                p.state AS state
         FROM sandbox_participants p
         JOIN harness_instance_records h ON h.harness_instance_id = p.harness_instance_id
         WHERE p.sandbox_incarnation = ?
           AND p.workspace_id = ?
           AND p.participant_id <> ?
           AND p.state IN ('claimed', 'closing')
         ORDER BY p.participant_id ASC`,
        selfRow.sandboxRuntimeId,
        input.workspaceId,
        selfRow.participantId
      );
      return {
        sandboxRuntimeId: selfRow.sandboxRuntimeId,
        callerParticipantId: selfRow.participantId,
        peers,
      };
    },
  },

  readTurnSandboxDrain: {
    kind: 'read',
    op: 'execution.sandbox.read-turn-drain',
    families: ['nanohost'],
    validateInput: (
      payload: unknown
    ): {
      readonly caller: StorageCaller;
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
    } =>
      parseInput(
        z.strictObject({
          caller: z.unknown().transform(parseStorageCaller),
          workspaceId: WorkspaceIdSchema,
          threadId: ThreadIdSchema,
          turnId: TurnIdSchema,
        }),
        payload,
        'execution.sandbox.read-turn-drain'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as TurnSandboxDrain | null,
    handler: (
      ctx,
      input: {
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
      }
    ): TurnSandboxDrain | null => {
      const row = ctx.tx.get<{
        readonly sandboxRuntimeId: string;
        readonly lifecycleState: string;
        readonly drainState: 'accepting' | 'draining';
      }>(
        `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                s.lifecycle_state AS lifecycleState,
                s.drain_state AS drainState
         FROM sandbox_runtime_records s
         WHERE s.lifecycle_state <> 'stopped'
           AND (
             EXISTS (
               SELECT 1 FROM sandbox_participants p
               WHERE p.sandbox_incarnation = s.sandbox_runtime_id
                 AND p.workspace_id = ?
                 AND p.thread_id = ?
                 AND p.turn_id = ?
                 AND p.state <> 'disposed'
             )
             OR EXISTS (
               SELECT 1 FROM worker_backend_sessions b
               WHERE b.sandbox_binding_ref = s.sandbox_binding_ref
                 AND b.workspace_id = ?
                 AND b.thread_id = ?
                 AND b.turn_id = ?
                 AND b.state <> 'cleaned'
             )
           )
         ORDER BY s.created_at DESC, s.sandbox_runtime_id DESC
         LIMIT 1`,
        input.workspaceId,
        input.threadId,
        input.turnId,
        input.workspaceId,
        input.threadId,
        input.turnId
      );
      if (!row) return null;
      try {
        const drainIntent = readSandboxDrainIntentInTx(
          ctx.tx,
          row.sandboxRuntimeId,
          row.lifecycleState === 'open' && row.drainState === 'draining'
        );
        if (drainIntent) {
          return { state: 'draining', cutoffAt: deriveSandboxDrainCutoffAt(drainIntent) };
        }
        return row.drainState === 'draining' ? { state: 'draining', cutoffAt: null } : null;
      } catch (error) {
        if (isExecutionRecoveryRequiredError(error) || row.drainState === 'draining') {
          return { state: 'draining', cutoffAt: null };
        }
        throw error;
      }
    },
  },

  listUnsettledStoppedSandboxes: {
    kind: 'read',
    op: 'execution.sandbox.list-unsettled-stopped',
    families: ['core'],
    readsOwnerOf: () => ({ scope: 'nanohost' }),
    validateInput: (payload: unknown): { readonly caller: StorageCaller } =>
      parseInput(
        z.strictObject({ caller: z.unknown().transform(parseStorageCaller) }),
        payload,
        'execution.sandbox.list-unsettled-stopped'
      ),
    bindSubject: () => 'core',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as readonly UnsettledStoppedSandboxItem[],
    handler: (ctx): readonly UnsettledStoppedSandboxItem[] => {
      if (!ctx.ownerTx) return [];
      const ownerTx = ctx.ownerTx;
      const rows = ownerTx.all<{
        readonly sandboxRuntimeId: string;
        readonly sandboxBindingRef: string;
        readonly attemptId: string;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly backendState: string | null;
        readonly hasCoverage: number;
      }>(
        `SELECT s.sandbox_runtime_id AS sandboxRuntimeId,
                s.sandbox_binding_ref AS sandboxBindingRef,
                b.attempt_id AS attemptId,
                b.workspace_id AS workspaceId,
                b.thread_id AS threadId,
                b.turn_id AS turnId,
                b.state AS backendState,
                EXISTS (
                  SELECT 1 FROM worker_retirement_coverage c
                  WHERE c.physical_key = s.sandbox_runtime_id AND c.member_key = 'original'
                ) AS hasCoverage
         FROM sandbox_runtime_records s
         JOIN (
           SELECT sandbox_binding_ref, attempt_id, workspace_id, thread_id, turn_id, state
           FROM worker_backend_sessions
           UNION ALL
           -- A joiner that was refused before its start never got a backend session.
           SELECT r.sandbox_binding_ref, p.attempt_id, p.workspace_id, p.thread_id, p.turn_id, NULL
           FROM sandbox_participants p
           JOIN sandbox_runtime_records r ON r.sandbox_runtime_id = p.sandbox_incarnation
           WHERE NOT EXISTS (
             SELECT 1 FROM worker_backend_sessions own WHERE own.attempt_id = p.attempt_id
           )
         ) b ON b.sandbox_binding_ref = s.sandbox_binding_ref
         WHERE s.lifecycle_state = 'stopped'
         ORDER BY s.updated_at ASC, b.attempt_id ASC`
      );
      const items: UnsettledStoppedSandboxItem[] = [];
      for (const row of rows) {
        const attempt = ctx.tx.get<{ readonly phase: 'open' | 'closing' | 'closed' }>(
          `SELECT phase FROM scheduler_execution_attempts WHERE attempt_id = ?`,
          row.attemptId
        );
        const attemptPhase = attempt?.phase ?? null;
        if (
          (row.backendState !== null && row.backendState !== 'cleaned') ||
          (attemptPhase !== null && attemptPhase !== 'closed')
        ) {
          items.push({
            sandboxRuntimeId: row.sandboxRuntimeId,
            sandboxBindingRef: row.sandboxBindingRef,
            attemptId: row.attemptId,
            workspaceId: row.workspaceId,
            threadId: row.threadId,
            turnId: row.turnId,
            backendState: row.backendState,
            attemptPhase,
            hasCoverage: row.hasCoverage === 1,
          });
        }
      }
      return items;
    },
  },

  listUnfinishedWorkerTurns: {
    kind: 'read',
    op: 'execution.turn.list-unfinished-worker',
    families: ['workspace'],
    validateInput: (payload: unknown): ListUnfinishedWorkerTurnsInput =>
      parseInput(
        ListUnfinishedWorkerTurnsInputSchema,
        payload,
        'execution.turn.list-unfinished-worker'
      ),
    bindSubject: (input: ListUnfinishedWorkerTurnsInput) => `workspace:${input.workspaceId}`,
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as UnfinishedWorkerTurns,
    handler: ({ tx }, { workspaceId }: ListUnfinishedWorkerTurnsInput): UnfinishedWorkerTurns => {
      const rows = tx.all<
        StoredTurnColumns & { readonly status: 'Queued' | 'Running' | 'Waiting' | 'Cancelling' }
      >(
        `SELECT id, thread_id, status, schema_version, revision, record_json, admission_order
         FROM control_turns
         WHERE status IN ('Queued', 'Running', 'Waiting', 'Cancelling')
         ORDER BY admission_order ASC, id ASC`
      );
      const read = readEachTurn(rows, (row): UnfinishedWorkerTurnRow | null => {
        const { turn, stored } = decodeStoredTurnRow(row);
        const { triggerActor } = turn;
        const hasWorkerInput =
          triggerActor.kind === 'automation' ||
          tx.get(
            `SELECT 1 FROM control_product_entries WHERE turn_id = ? AND id = ? LIMIT 1`,
            row.id,
            workerInputId(row.id)
          ) !== undefined ||
          carriesOutcomes(tx, row.id);
        if (!hasWorkerInput) return null;
        return {
          workspaceId,
          threadId: row.thread_id,
          turnId: row.id,
          status: row.status === 'Waiting' ? 'Running' : row.status,
          isToStop:
            row.status === 'Cancelling' ||
            readTurnInterruptAudit(tx, workspaceId, row.thread_id, row.id) !== null ||
            isAgentStopping(tx, row.id, stored.agentScope),
          triggerActor,
        };
      });
      return { turns: read.turns.filter((turn) => turn !== null), damaged: read.damaged };
    },
  },
  readWorkerHolderEndProofs: {
    kind: 'read',
    op: 'execution.sandbox.worker-holder-end-proofs',
    families: ['nanohost'],
    validateInput: (payload: unknown): ReadWorkerHolderEndProofsInput =>
      parseInput(
        ReadWorkerHolderEndProofsInputSchema,
        payload,
        'execution.sandbox.worker-holder-end-proofs'
      ),
    bindSubject: () => 'nanohost',
    authorize: authorizeCoreOnly,
    validateOutput: (value: unknown) => value as Readonly<Record<string, ProvedWorkerHolderEnd>>,
    handler: ({ tx }, { queries }: ReadWorkerHolderEndProofsInput) => {
      const result: Record<string, ProvedWorkerHolderEnd> = {};
      if (queries.length === 0) return result;
      const now = new Date().toISOString();

      type CoverageProof = {
        readonly proof: 'release' | 'later-epoch';
        readonly endedAt: string;
        readonly hostId: string | null;
        readonly receiptStoreId: string | null;
        readonly originPhysicalEpoch: string | null;
      };
      type SandboxLookup = {
        readonly open: boolean;
        readonly sandbox: {
          readonly sandbox_runtime_id: string;
          readonly runtime_target_id: string;
          readonly origin_physical_epoch: string;
          readonly lifecycle_state: string;
          readonly updated_at: string;
        } | null;
        readonly coverage: CoverageProof | null;
      };
      const sandboxCache = new Map<string, SandboxLookup>();
      const readSandboxProof = (sandboxRuntimeId: string): SandboxLookup => {
        const cached = sandboxCache.get(sandboxRuntimeId);
        if (cached) return cached;
        const row =
          tx.get<{
            readonly sandbox_runtime_id: string;
            readonly runtime_target_id: string;
            readonly origin_physical_epoch: string;
            readonly lifecycle_state: string;
            readonly updated_at: string;
          }>(
            `SELECT sandbox_runtime_id, runtime_target_id, origin_physical_epoch, lifecycle_state, updated_at
             FROM sandbox_runtime_records
             WHERE sandbox_runtime_id = ?`,
            sandboxRuntimeId
          ) ?? null;
        if (!row) {
          const entry: SandboxLookup = { open: false, sandbox: null, coverage: null };
          sandboxCache.set(sandboxRuntimeId, entry);
          return entry;
        }
        if (row.lifecycle_state !== 'stopped') {
          const entry: SandboxLookup = { open: true, sandbox: row, coverage: null };
          sandboxCache.set(sandboxRuntimeId, entry);
          return entry;
        }
        const coverage = tx.get<{ readonly record_json: string }>(
          `SELECT record_json
           FROM worker_retirement_coverage
           WHERE physical_key = ? AND member_key = 'original'`,
          sandboxRuntimeId
        );
        let parsedCoverage: CoverageProof | null = null;
        if (coverage) {
          try {
            const parsed = JSON.parse(coverage.record_json) as {
              readonly stopProofKind?: unknown;
              readonly committedAt?: unknown;
              readonly receiptStoreId?: unknown;
              readonly originPhysicalEpoch?: unknown;
            };
            const endedAt =
              typeof parsed.committedAt === 'string' && parsed.committedAt.length > 0
                ? parsed.committedAt
                : row.updated_at;
            const coverageReceiptStoreId =
              typeof parsed.receiptStoreId === 'string' && parsed.receiptStoreId.length > 0
                ? parsed.receiptStoreId
                : null;
            const coverageOriginEpoch =
              typeof parsed.originPhysicalEpoch === 'string' &&
              parsed.originPhysicalEpoch.length > 0
                ? parsed.originPhysicalEpoch
                : row.origin_physical_epoch;
            if (parsed.stopProofKind === 'exact-stop') {
              parsedCoverage = {
                proof: 'release',
                endedAt,
                hostId: row.runtime_target_id,
                receiptStoreId: coverageReceiptStoreId,
                originPhysicalEpoch: coverageOriginEpoch,
              };
            } else if (parsed.stopProofKind === 'epoch-replacement') {
              parsedCoverage = {
                proof: 'later-epoch',
                endedAt,
                hostId: row.runtime_target_id,
                receiptStoreId: coverageReceiptStoreId,
                originPhysicalEpoch: coverageOriginEpoch,
              };
            }
          } catch {
            parsedCoverage = null;
          }
        }
        const entry: SandboxLookup = { open: false, sandbox: row, coverage: parsedCoverage };
        sandboxCache.set(sandboxRuntimeId, entry);
        return entry;
      };

      let coverageMembersByLaunch: Map<string, Set<string>> | null = null;
      const getCoverageSandboxesForLaunch = (launchId: string): readonly string[] => {
        if (!coverageMembersByLaunch) {
          coverageMembersByLaunch = new Map();
          const rows = tx.all<{ readonly physical_key: string; readonly record_json: string }>(
            `SELECT physical_key, record_json
             FROM worker_retirement_coverage
             WHERE member_key LIKE 'member:%'`
          );
          for (const row of rows) {
            try {
              const parsed = JSON.parse(row.record_json) as { readonly launchId?: unknown };
              if (typeof parsed.launchId === 'string' && parsed.launchId.length > 0) {
                let set = coverageMembersByLaunch.get(parsed.launchId);
                if (!set) {
                  set = new Set();
                  coverageMembersByLaunch.set(parsed.launchId, set);
                }
                set.add(row.physical_key);
              }
            } catch {
              // Ignore unparseable member coverage row (fail closed).
            }
          }
        }
        return [...(coverageMembersByLaunch.get(launchId) ?? [])];
      };

      const findSandboxesByLaunch = (launchId: string): readonly string[] => {
        const ids = new Set<string>(getCoverageSandboxesForLaunch(launchId));
        for (const row of tx.all<{ readonly sandbox_incarnation: string }>(
          `SELECT sandbox_incarnation FROM sandbox_participants WHERE original_launch_ref = ?`,
          launchId
        )) {
          ids.add(row.sandbox_incarnation);
        }
        for (const row of tx.all<{ readonly sandbox_runtime_id: string }>(
          `SELECT s.sandbox_runtime_id
           FROM worker_backend_sessions b
           JOIN sandbox_runtime_records s ON s.sandbox_binding_ref = b.sandbox_binding_ref
           WHERE b.launch_id = ? AND b.sandbox_binding_ref IS NOT NULL`,
          launchId
        )) {
          ids.add(row.sandbox_runtime_id);
        }
        return [...ids];
      };

      const targetCache = new Map<
        string,
        {
          readonly lifecycle_state: string;
          readonly physical_epoch: string | null;
          readonly receipt_store_id: string | null;
          readonly predecessor_fenced: number;
          readonly last_fresh_ready_at: string | null;
          readonly observed_at: string;
        } | null
      >();
      const readTarget = (hostId: string) => {
        if (targetCache.has(hostId)) return targetCache.get(hostId) ?? null;
        const row =
          tx.get<{
            readonly lifecycle_state: string;
            readonly physical_epoch: string | null;
            readonly receipt_store_id: string | null;
            readonly predecessor_fenced: number;
            readonly last_fresh_ready_at: string | null;
            readonly observed_at: string;
          }>(
            `SELECT lifecycle_state, physical_epoch, receipt_store_id, predecessor_fenced,
                    last_fresh_ready_at, observed_at
             FROM nanohost_runtime_targets
             WHERE target_id = ?`,
            hostId
          ) ?? null;
        targetCache.set(hostId, row);
        return row;
      };

      const checkLaterEpoch = (
        hostId: string,
        receiptStoreId: string | null,
        physicalEpoch: string
      ): ProvedWorkerHolderEnd | null => {
        const target = readTarget(hostId);
        // Never close across different receipt stores (or when receiptStoreId cannot be verified).
        if (receiptStoreId !== null && target?.receipt_store_id !== receiptStoreId) {
          return null;
        }
        const fencedEpoch = tx.get<{ readonly fenced_by_epoch: string }>(
          `SELECT fenced_by_epoch
           FROM nanohost_physical_epochs
           WHERE runtime_target_id = ?
             AND physical_epoch = ?
             AND fenced_by_epoch IS NOT NULL
             AND fence_proof_ref IS NOT NULL
           LIMIT 1`,
          hostId,
          physicalEpoch
        );
        if (fencedEpoch) {
          return {
            proof: 'later-epoch',
            endedAt: target?.last_fresh_ready_at ?? target?.observed_at ?? now,
          };
        }
        if (
          receiptStoreId !== null &&
          target !== null &&
          target.lifecycle_state === 'Online' &&
          target.receipt_store_id === receiptStoreId &&
          target.physical_epoch !== null &&
          target.physical_epoch !== physicalEpoch &&
          target.predecessor_fenced === 1 &&
          target.last_fresh_ready_at !== null
        ) {
          return {
            proof: 'later-epoch',
            endedAt: target.last_fresh_ready_at,
          };
        }
        return null;
      };

      for (const query of queries) {
        const sandboxIds = query.sandboxIncarnationId
          ? [query.sandboxIncarnationId]
          : query.launchId
            ? findSandboxesByLaunch(query.launchId)
            : [];
        const lookups = sandboxIds.map(readSandboxProof);
        const hasOpenSandbox = lookups.some((entry) => entry.open);
        if (!hasOpenSandbox) {
          const matchedCoverage =
            lookups.find((entry) => {
              const cov = entry.coverage;
              if (!cov) return false;
              if (query.hostId != null && cov.hostId !== query.hostId) return false;
              if (cov.proof === 'later-epoch') {
                if (query.receiptStoreId != null && cov.receiptStoreId !== query.receiptStoreId) {
                  return false;
                }
                if (
                  query.physicalEpoch != null &&
                  cov.originPhysicalEpoch !== query.physicalEpoch
                ) {
                  return false;
                }
                return true;
              }
              if (
                query.receiptStoreId != null &&
                cov.receiptStoreId != null &&
                cov.receiptStoreId !== query.receiptStoreId
              ) {
                return false;
              }
              if (
                query.physicalEpoch != null &&
                cov.originPhysicalEpoch != null &&
                cov.originPhysicalEpoch !== query.physicalEpoch
              ) {
                return false;
              }
              return true;
            })?.coverage ?? null;
          if (matchedCoverage) {
            result[query.key] = {
              proof: matchedCoverage.proof,
              endedAt: matchedCoverage.endedAt,
            };
            continue;
          }
        }

        let hostId = query.hostId ?? null;
        const receiptStoreId = query.receiptStoreId ?? null;
        let physicalEpoch = query.physicalEpoch ?? null;
        if (!hostId || !physicalEpoch) {
          const sbx = lookups.find((entry) => entry.sandbox !== null)?.sandbox ?? null;
          if (sbx) {
            hostId ??= sbx.runtime_target_id;
            physicalEpoch ??= sbx.origin_physical_epoch;
          } else if (query.launchId) {
            const backend = tx.get<{
              readonly runtime_target_id: string | null;
              readonly origin_physical_epoch: string;
            }>(
              `SELECT runtime_target_id, origin_physical_epoch
               FROM worker_backend_sessions
               WHERE launch_id = ?
               ORDER BY created_at DESC
               LIMIT 1`,
              query.launchId
            );
            if (backend) {
              hostId ??= backend.runtime_target_id;
              physicalEpoch ??= backend.origin_physical_epoch;
            }
          }
        }
        if (hostId && physicalEpoch) {
          const epochProof = checkLaterEpoch(hostId, receiptStoreId, physicalEpoch);
          if (epochProof) {
            result[query.key] = epochProof;
          }
        }
      }

      return result;
    },
  },
});

const ops = executionTurnStorageOperations.ops;

/**
 * Whether the Agent of a Turn has to stop it. The decision is only there, or in the record of the request,
 * while the Worker works between two effects: the Turn itself then still runs.
 */
function isAgentStopping(
  tx: StorageReadTx,
  turnId: string,
  scope: TurnRow['stored']['agentScope']
) {
  if (!scope) return false;
  const { scopeKey, scopeThreadId: threadId } = scope;
  const agent = readAgent(tx, { threadId, scopeKey });
  return agent?.fact.state === 'Stopping' && agent.fact.active_turn_id === turnId;
}

/** Deterministic Scheduler queue entry id for one admitted Worker Turn. */
export function executionQueueEntryIdForTurn(turnId: string): string {
  return `qe_${sha256Hex(`worker-turn-claim:${turnId}`).slice(0, 32)}`;
}

/** Atomically claims ownership of an admitted Worker Turn in `core.sqlite`. */
export async function claimWorkerTurnOffMain(
  dataRoot: string,
  input: Omit<
    ClaimTurnInput,
    'caller' | 'queueEntryId' | 'attemptId' | 'launchId' | 'packageSnapshotId'
  > & {
    readonly queueEntryId?: string | undefined;
    readonly attemptId?: string | undefined;
    readonly launchId?: string | undefined;
    readonly packageSnapshotId?: string | undefined;
  },
  signal?: AbortSignal
): Promise<WorkerTurnClaimResult> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.claimTurn,
    {
      ...input,
      caller: CORE_CALLER,
      queueEntryId: input.queueEntryId ?? executionQueueEntryIdForTurn(input.turnId),
      attemptId: input.attemptId ?? allocateEntityId('attempt'),
      launchId: input.launchId ?? allocateEntityId('launch'),
      packageSnapshotId: input.packageSnapshotId ?? `aep_${randomUUID()}`,
    },
    { signal }
  );
  return value;
}

/** Updates one Scheduler execution attempt's lifecycle phase in `core.sqlite`. */
export async function updateWorkerAttemptOffMain(
  dataRoot: string,
  input:
    | {
        readonly kind: 'accept';
        readonly attemptId: string;
        readonly bindingRef: string;
        readonly operationId: string;
        readonly deadline: string;
      }
    | {
        readonly kind: 'closing';
        readonly attemptId: string;
        readonly disposition?: 'unknown' | 'not_accepted' | undefined;
        readonly terminalCause?: string | null | undefined;
      }
    | {
        readonly kind: 'close';
        readonly attemptId: string;
        readonly terminalCause?: string | null | undefined;
        readonly admissionStatus?: 'admitted' | 'denied' | 'cancelled' | undefined;
      }
    | {
        readonly kind: 'close-cancelled-queued';
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly terminalCause?: string | null | undefined;
      }
    | {
        readonly kind: 'close-unsubmitted-authority-denied';
        readonly workspaceId: string;
        readonly threadId: string;
        readonly turnId: string;
        readonly queueEntryId: string;
        readonly terminalCause?: string | null | undefined;
        readonly preserveReservationAsAdmitted?: boolean | undefined;
      }
    | {
        readonly kind: 'replace-pre-t1';
        readonly attemptId: string;
        readonly nextAttemptId: string;
        readonly nextLaunchId: string;
        readonly nextPackageSnapshotId: string;
      },
  signal?: AbortSignal
): Promise<{ readonly attemptId: string; readonly phase: string }> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.updateAttempt,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Lists all open or closing Scheduler execution attempts in `core.sqlite`. */
export async function listOpenWorkerAttemptsOffMain(
  dataRoot: string,
  signal?: AbortSignal
): Promise<readonly OpenWorkerAttemptSummary[]> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.listOpenAttempts,
    { caller: CORE_CALLER },
    { signal }
  );
}

/** Reads which launch ran one Turn, whether its attempt is closed or not. */
export async function readEffectiveLaunchOffMain(
  dataRoot: string,
  turn: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  signal?: AbortSignal
): Promise<EffectiveLaunch | null> {
  const { workspaceId, threadId, turnId } = turn;
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.effectiveLaunch,
    { caller: CORE_CALLER, workspaceId, threadId, turnId },
    { signal }
  );
}

/** Resolves current Scheduler admission authority for one live Worker inference request. */
export async function findWorkerAdmissionForInferenceOffMain(
  dataRoot: string,
  input: Omit<FindAdmissionForWorkerInput, 'caller' | 'mayHaveEnded'>,
  signal?: AbortSignal
): Promise<SchedulerAdmissionAuthorityRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.findAdmissionForWorker,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Reads with whose credential a Worker started, also after its end. It gives no right to the Worker. */
export async function findAdmissionOfWorkerRequestOffMain(
  dataRoot: string,
  input: Omit<FindAdmissionForWorkerInput, 'caller' | 'mayHaveEnded'>
): Promise<SchedulerAdmissionAuthorityRecord | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.findAdmissionForWorker,
    { ...input, mayHaveEnded: true, caller: CORE_CALLER },
    {}
  );
}

/**
 * Reads the last known files of a work slot, the Workers whose files are still in the directory, and
 * for one Worker what Core already has of its files. A Worker of which the Workspace has no record is
 * one of them: a restore takes the records back, and leaves the directory as it is.
 */
export async function readSandboxCaptureStateOffMain(
  dataRoot: string,
  input: Omit<ReadSandboxCaptureStateInput, 'caller'>,
  signal?: AbortSignal
): Promise<SandboxCaptureStateResult> {
  const client = getCoreStorageClient(dataRoot);
  const target = coreTarget(dataRoot);
  const { workspaceId, storageRef, workSlot, worker } = input;
  const state = await client.read(
    target,
    ops.readCaptureState,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  const attached = await client.read(
    target,
    ops.listAttachedWorkers,
    {
      ...{ workspaceId, storageRef, workSlot, caller: CORE_CALLER },
      afterGeneration: state.acceptedGeneration,
      beforeGeneration: worker?.attachmentGeneration,
    },
    { signal }
  );
  const known = new Set(state.uncollected.map(({ launchId }) => launchId));
  const unrecorded = attached.filter(({ launchId }) => !known.has(launchId));
  return {
    ...state,
    attachedWorkers: attached,
    uncollected: [...state.uncollected, ...unrecorded],
  };
}

/** Verifies one member's committed Files collection receipt in Workspace DB and pins the Core release handoff. */
export async function recordSandboxReleaseHandoffOffMain(
  dataRoot: string,
  input: Omit<RecordSandboxReleaseHandoffInput, 'caller'>,
  signal?: AbortSignal
): Promise<SandboxReleaseHandoffRecord> {
  const { value } = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    ops.recordReleaseHandoff,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Keeps the digests of the credentials of one Worker before it gets them. */
export async function recordLoopbackDigestsOffMain(
  dataRoot: string,
  input: Omit<LoopbackDigestsInput, 'caller'>
): Promise<void> {
  await getCoreStorageClient(dataRoot).write(coreTarget(dataRoot), ops.recordLoopbackDigests, {
    ...input,
    caller: CORE_CALLER,
  });
}

/** Reads them again, or null when the Worker of this attempt never got any. */
export async function readLoopbackDigestsOffMain(
  dataRoot: string,
  input: Omit<ReadLoopbackDigestsInput, 'caller'>,
  signal?: AbortSignal
): Promise<LoopbackDigests | null> {
  return getCoreStorageClient(dataRoot).read(
    coreTarget(dataRoot),
    ops.readLoopbackDigests,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** Records in the Workspace for good that the files of one Worker are not collected, and why. */
export async function recordUnavailableFilesOffMain(
  dataRoot: string,
  input: Omit<UnavailableFilesInput, 'caller'>,
  signal?: AbortSignal
): Promise<void> {
  const { workspaceId } = input.worker;
  // Resolve the selected generation even during archive drain; the worker enforces `whileArchiving`.
  await getCoreStorageClient(dataRoot).write(
    await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
    ops.recordUnavailableFiles,
    { ...input, caller: CORE_CALLER },
    { signal }
  );
}

/** The public environment that this launch already admitted, when its package snapshot is present. */
async function admittedJoinEnvironment(
  dataRoot: string,
  input: Omit<Extract<SandboxLifecycleInput, { readonly kind: 'join-participant' }>, 'caller'>,
  signal?: AbortSignal
) {
  if (input.nativeEnvironment) return input.nativeEnvironment;
  try {
    const session = await readWorkerBackendSessionOffMain(dataRoot, input.attemptId);
    if (
      !session ||
      session.workspaceId !== input.workspaceId ||
      session.launchId !== input.launchId
    )
      return undefined;
    const target = await workspaceTarget(dataRoot, input.workspaceId, {
      access: 'read',
      signal,
    });
    const snapshot = await readAgentEnvironmentPackageSnapshotByIdOffMain(
      { workspaceId: input.workspaceId, databasePath: target.dbPath },
      session.packageSnapshotId,
      signal
    );
    if (!snapshot || snapshot.agentId !== input.agentId || snapshot.launchId !== input.launchId)
      return undefined;
    const parsed = NativeEnvironmentRecordSchema.safeParse(snapshot.snapshot.runtime.environment);
    if (!parsed.success || parsed.data.imageDigest !== input.imageDigest) return undefined;
    return { agentId: input.agentId, ...parsed.data };
  } catch {
    return undefined;
  }
}

/** Drives coupled Sandbox, SandboxParticipant, and Volume lifecycle transitions in `nanohost.sqlite`. */
export async function mutateExecutionSandboxLifecycleOffMain(
  dataRoot: string,
  input:
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'sandbox-ready' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'join-participant' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'close-participant' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'dispose-participant' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'begin-drain' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'begin-stop' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'mark-lost' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'resume-stop' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'repeat-stop' }>, 'caller'>
    | Omit<Extract<SandboxLifecycleInput, { readonly kind: 'complete-stop' }>, 'caller'>,
  signal?: AbortSignal
): Promise<{ readonly sandboxRuntimeId: string; readonly lifecycleState: string }> {
  const nativeEnvironment =
    input.kind === 'join-participant'
      ? await admittedJoinEnvironment(dataRoot, input, signal)
      : undefined;
  const payload =
    input.kind === 'join-participant' && nativeEnvironment
      ? { ...input, nativeEnvironment }
      : input;
  const { value } = await getCoreStorageClient(dataRoot).write(
    nanohostTarget(dataRoot),
    ops.sandboxLifecycle,
    { ...payload, caller: CORE_CALLER },
    { signal }
  );
  return value;
}

/** Reads durable token-fence and open-participant state for one Sandbox, surviving restarts. */
export async function readSandboxTokenFenceOffMain(
  dataRoot: string,
  sandboxRuntimeId: string,
  signal?: AbortSignal
): Promise<{
  readonly fenced: boolean;
  readonly recoveryRequired: boolean;
  readonly lifecycleState: string | null;
  readonly tokenFence: SandboxTokenFenceIntentV1 | null;
  readonly drainIntent: SandboxDrainIntentV1 | null;
  readonly openParticipants: readonly {
    readonly participantId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly attemptId: string;
  }[];
  readonly disposedParticipants: readonly {
    readonly participantId: string;
    readonly workspaceId: string;
    readonly threadId: string;
    readonly sharingGroup: string;
    readonly exposureDigest: string;
    readonly exposureVersion: string;
  }[];
}> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      ops.readSandboxTokenFence,
      { caller: CORE_CALLER, sandboxRuntimeId },
      { signal }
    )
  );
}

/** Input shared by `turn.read` and `thread.dashboard` for live Sandbox draining visibility. */
export interface LiveTurnSandboxDrainInput {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turn: {
    readonly id: string;
    readonly status: string;
    readonly completedAt: string | null;
  } | null;
  readonly isWorkerTurn: boolean;
  readonly startWait: TurnStartWait | null;
  /** True when the live runner still prepares this Turn before Sandbox reservation/join. */
  readonly preparingBeforePlacement?: boolean | undefined;
}

/**
 * Shared live Sandbox draining reader for both `turn.read` and `thread.dashboard` (A-SBX-34).
 * Performs no Host storage read when the Turn is absent, ended, not a Worker Turn, still waiting
 * to start, or preparing before Sandbox placement, and never hides a Turn or dashboard when the
 * optional Host read fails.
 */
export async function readLiveTurnSandboxDrainOffMain(
  dataRoot: string,
  input: LiveTurnSandboxDrainInput,
  signal?: AbortSignal
): Promise<TurnSandboxDrain | null> {
  if (
    !input.turn ||
    input.turn.completedAt !== null ||
    (input.turn.status !== 'pending' && input.turn.status !== 'running') ||
    !input.isWorkerTurn ||
    input.startWait !== null ||
    input.preparingBeforePlacement
  ) {
    return null;
  }
  try {
    return await getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      ops.readTurnSandboxDrain,
      {
        caller: CORE_CALLER,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turn.id,
      },
      { signal }
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ControlStoreWorkerError && error.code === 'not-open') return null;
    if (isExecutionRecoveryRequiredError(error)) {
      return { state: 'draining', cutoffAt: null };
    }
    try {
      logRedactedErrorCause('turn_sandbox_drain_read_failed', error, {
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        turnId: input.turn.id,
      });
    } catch {
      // A cause log cannot hide the Turn or dashboard.
    }
    return null;
  }
}

/** Lists co-resident open peers in the calling Turn's exact Sandbox incarnation. */
export async function listSandboxPeersForTurnOffMain(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly launchId: string;
  },
  signal?: AbortSignal
): Promise<SandboxPeersForTurn | null> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      ops.listSandboxPeersForTurn,
      { caller: CORE_CALLER, ...input },
      { signal }
    )
  );
}

/** Lists all Sandboxes that are not stopped. A lost or held NanoHost store is refused. */
export async function listOpenExecutionSandboxesOffMain(
  dataRoot: string,
  signal?: AbortSignal
): Promise<readonly OpenExecutionSandboxSummary[]> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      ops.listOpenSandboxes,
      { caller: CORE_CALLER },
      { signal }
    )
  );
}

/** Lists post-Stopped Sandbox tail items whose backend session or scheduler attempt still needs settlement. */
export async function listUnsettledStoppedSandboxesOffMain(
  dataRoot: string,
  signal?: AbortSignal
): Promise<readonly UnsettledStoppedSandboxItem[]> {
  return withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      coreTarget(dataRoot),
      ops.listUnsettledStoppedSandboxes,
      { caller: CORE_CALLER },
      { signal }
    )
  );
}

/** Lists all unfinished Worker Turns (identified by their input) in one Workspace. */
export async function listUnfinishedWorkerTurnsOffMain(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal
): Promise<UnfinishedWorkerTurns> {
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal });
  return getCoreStorageClient(dataRoot).read(
    target,
    ops.listUnfinishedWorkerTurns,
    { caller: CORE_CALLER, workspaceId },
    { signal }
  );
}

/**
 * Reads positive retained end proofs (stopped Sandbox release coverage or fenced later Host Epoch)
 * for Worker holder uses. Unproved, open, or host-fenced-only entries are omitted (fail closed).
 */
export async function readWorkerHolderEndProofsOffMain(
  dataRoot: string,
  queries: readonly WorkerHolderEndProofQuery[],
  signal?: AbortSignal
): Promise<ReadonlyMap<string, ProvedWorkerHolderEnd>> {
  if (queries.length === 0) return new Map();
  const record = await withNanoHostStore(() =>
    getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      ops.readWorkerHolderEndProofs,
      { caller: CORE_CALLER, queries: [...queries] },
      { signal }
    )
  );
  return new Map(Object.entries(record));
}
