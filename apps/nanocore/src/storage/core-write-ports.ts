import { types } from 'node:util';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import type { ControlCoreJournalInput } from './core-journal-codecs.js';
import type {
  CoreWriteLiveControl,
  CoreWriteOwnerRef,
  OriginalSlotMessage,
} from './core-write-command.js';
import {
  type CommandFinalAck,
  type CoreWriteCommitStageKind,
  DECISION_CELL_BYTES,
  type DecisionCellRef,
  MAX_DECISION_GENERATION,
  type MultiStageDecisionPlan,
  type StageCommitOutcome,
} from './core-write-decision-word.js';
import type {
  OpeningGeneration,
  WorkerBarrierEntry,
  WorkerBarrierReply,
} from './core-write-lifecycle.js';
import type {
  CoreWriteLostAckReconciler,
  CoreWriteOriginalKey,
  CoreWriteOriginalKeyKind,
} from './core-write-original-key.js';
import {
  type CoreWriteClassifiedOutcome,
  classifyOutcomeFromAckEvidence,
} from './core-write-outcomes.js';
import type { ExactCloseIdentity, TargetPublicationBarrier } from './core-write-publication.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  BoundedSnapshotReadRequest,
  CoreWriteReadQueryMap,
  CoreWriteReadQueryName,
} from './core-write-reads.js';
import type {
  CoreHostPlacementRule,
  HostTenureBinding,
  HostTenurePredicateRegistry,
} from './core-write-tenure.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';
import type { CoreWriteOperationName } from './core-write-types.js';

/** Per-call generated execution/span/timing context for `image-intent` (never digested into caller request identity). */
export interface CoreWriteImageIntentContext {
  readonly executionId: string;
  readonly stepId: string;
  readonly invocationId: string;
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly stepSpanId: string;
  readonly startTimeUnixNano: string;
  readonly deadlineUnixNano: string;
}

/**
 * Per-call runtime/diagnostic context carried alongside a frozen caller request on the posted
 * command (R1, R2). Excluded uniformly from `computeCanonicalOperationDigest` so identical caller
 * requests across retries or reopens share one deciding digest.
 */
export interface CoreWritePerCallContext {
  readonly authenticatedCapabilityHash?: string | undefined;
  readonly nanoHostOwnerIdentity?: string | undefined;
  readonly observedAt?: string | undefined;
  readonly processWitness?: string | undefined;
  readonly imageIntent?: CoreWriteImageIntentContext | undefined;
}

/** Exact persisted `control_execution_steps.state` domain values shared by worker, parser, and producers. */
export const CORE_IMAGE_INTENT_STEP_STATES = [
  'intent',
  'completed',
  'failed',
  'unknown',
  'cancelled',
] as const;

export type CoreImageIntentStepState = (typeof CORE_IMAGE_INTENT_STEP_STATES)[number];

/** Type guard verifying a persisted `control_execution_steps.state` matches the exact closed domain set. */
export function isCoreImageIntentStepState(value: unknown): value is CoreImageIntentStepState {
  return (
    typeof value === 'string' &&
    (CORE_IMAGE_INTENT_STEP_STATES as readonly string[]).includes(value)
  );
}

/**
 * Typed admission result decided atomically inside the Core worker transaction for `image-intent`
 * (rulings 2, 4a, 6). `admission` distinguishes fresh commit vs exact replay; `stepState` reports
 * the exact persisted durable step state so dispatch never performs a follow-up read-decide-write.
 */
export interface CoreImageIntentAdmissionResult {
  readonly admission: 'fresh' | 'replay';
  readonly stepState: CoreImageIntentStepState;
  readonly invocationJson: string;
}

/** Validates and narrows one serialized `CoreImageIntentAdmissionResult` JSON payload. */
export function parseCoreImageIntentAdmissionResult(
  raw: unknown
): CoreImageIntentAdmissionResult | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3) return null;
  const { admission, stepState, invocationJson } = record;
  if (admission !== 'fresh' && admission !== 'replay') return null;
  if (!isCoreImageIntentStepState(stepState)) return null;
  if (typeof invocationJson !== 'string' || invocationJson.length === 0) return null;
  return { admission, stepState, invocationJson };
}

import type { StorageResult } from './storage-owner.js';

/**
 * Consistent result returned to Main callers from `CoreWriteClientPort.submitWrite` (A12, A17, A-P4/D16).
 * - `'committed'`: durable product write committed (`decisionState: 'COMMITTED'`, `productWritten: true`).
 * - `'audit-only-committed'`: standalone Audit / boot-audit write committed with no product mutation
 *   (`decisionState: 'COMMITTED'`, `productWritten: false`, `auditWritten: true`).
 * - `'no-write-verified'`: verified W10 no-change Sync or exact read-only inspect that legitimately skipped writing
 *   (`decisionState: 'NOT_COMMITTED'`, `productWritten: false`), preserving original result & stage evidence.
 * - `ok: false`: formed via `buildCoreWriteFailureResult` so `ack` and `outcome` can never contradict.
 */
export type CoreWriteSubmitResult<Result> =
  | {
      readonly ok: true;
      readonly writeDisposition: 'committed';
      readonly ack: CommandFinalAck & {
        readonly decisionState: 'COMMITTED';
        readonly productWritten: true;
      };
      readonly value: Result;
    }
  | {
      readonly ok: true;
      readonly writeDisposition: 'exact-replay';
      readonly ack: CommandFinalAck & {
        readonly decisionState: 'COMMITTED';
        readonly productWritten: false;
        readonly exactReplay: true;
      };
      readonly value: Result;
    }
  | {
      readonly ok: true;
      readonly writeDisposition: 'audit-only-committed';
      readonly ack: CommandFinalAck & {
        readonly decisionState: 'COMMITTED';
        readonly productWritten: false;
        readonly auditWritten: true;
      };
      readonly value: Result;
    }
  | {
      readonly ok: true;
      readonly writeDisposition: 'no-write-verified';
      readonly ack: CommandFinalAck & {
        readonly decisionState: 'NOT_COMMITTED';
        readonly productWritten: false;
      };
      readonly value: Result;
    }
  | {
      readonly ok: false;
      readonly ack: CommandFinalAck | null;
      readonly outcome: CoreWriteClassifiedOutcome;
    };

/** Single constructor guaranteeing `CoreWriteSubmitResult` failure outcomes are consistent with ACK + stage evidence (A12). */
export function buildCoreWriteFailureResult<Result = never>(input: {
  readonly originalKey: CoreWriteOriginalKey;
  readonly ack: CommandFinalAck | null;
  readonly candidate: CoreWriteClassifiedOutcome;
}): Extract<CoreWriteSubmitResult<Result>, { readonly ok: false }> {
  return {
    ok: false,
    ack: input.ack,
    outcome: classifyOutcomeFromAckEvidence(input),
  };
}

/** Which worker MessagePort carries a command so cross-port ordering is explicit (A2, check §1 row 6). */
export type CoreWritePortKind = 'ordinary' | 'nanohost-result';

/**
 * Common causal ordering metadata shared across ordinary and private result ports and aligned with
 * `WorkerBarrierEntry.sequenceOrder.barrierEpoch` (A2, check §1 row 6).
 */
export interface CoreWriteCrossPortOrder {
  readonly causalLaneKey: string;
  readonly barrierEpoch: number;
  readonly predecessorCommandId?: number | null | undefined;
}

/**
 * Structured-cloneable wire request sent from Main (C1) to the pinned owner worker (C2a) (A2).
 * Carries correlation tuple `(hostIncarnation, id, operation, originalKey)`, decision cell / stage plan,
 * and cross-port order; Main-local `WeakSet` brand stays on Main while the worker validates via `isCoreWriteWireCommandEnvelope`.
 */
export interface CoreWriteWireCommandEnvelope<
  Op extends CoreWriteOperationName = CoreWriteOperationName,
  TCommand = { readonly operation: Op; readonly [key: string]: unknown },
> {
  readonly kind: 'core-write-command';
  readonly protocolVersion: number;
  readonly hostIncarnation: string;
  readonly id: number;
  readonly operation: Op;
  readonly portKind: CoreWritePortKind;
  readonly crossPortOrder: CoreWriteCrossPortOrder;
  readonly originalKey: CoreWriteOriginalKey;
  readonly keyless?: boolean | undefined;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly expectedOpeningGeneration?: OpeningGeneration | undefined;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
  readonly stagePlan: MultiStageDecisionPlan | null;
  readonly acknowledgedReceipts?:
    | readonly {
        readonly requestKey: string;
        readonly acknowledgedAt: string;
        readonly expiresAt: string;
      }[]
    | undefined;
  readonly command: TCommand;
}

/** Per-command worker execution counters delta reported back to Main on private reply envelopes (S3 NEEDS-POINT). */
export interface CoreWriteWorkerCountersDelta {
  readonly coreWrites: number;
  readonly receiptInserts: number;
  readonly fullTransactions: number;
}

/** Structured-cloneable final reply sent from worker (C2a) back to Main (C1) (A2). */
export interface CoreWriteWireReplyEnvelope<
  Op extends CoreWriteOperationName = CoreWriteOperationName,
  TReply = unknown,
> {
  readonly kind: 'core-write-reply';
  readonly protocolVersion: number;
  readonly hostIncarnation: string;
  readonly id: number;
  readonly operation: Op;
  readonly originalKey: CoreWriteOriginalKey;
  readonly ack: CommandFinalAck;
  readonly reply: TReply;
  readonly outcome?: CoreWriteClassifiedOutcome | undefined;
  readonly workerCountersDelta?: CoreWriteWorkerCountersDelta | undefined;
}

const VALID_ORIGINAL_KEY_KINDS: ReadonlySet<string> = new Set<CoreWriteOriginalKeyKind>([
  'receipt',
  'business-key',
  'revision',
  'execution-step',
  'host-desired-object',
  'host-desired-object-advance',
  'transport-occurrence',
]);

const sharedArrayBufferByteLengthGetter = Object.getOwnPropertyDescriptor(
  SharedArrayBuffer.prototype,
  'byteLength'
)!.get!;

const VALID_COMMIT_STAGE_KINDS: ReadonlySet<string> = new Set<CoreWriteCommitStageKind>([
  'outer-core-sql',
  'vault-tenant-sql',
  'app-candidate-commit',
  'app-final-file-replace',
  'migration',
  'history-publication',
  'policy-state',
  'refusal-audit',
  'nanohost-native-sql',
  'workspace-sql',
]);

function validDecisionBackingSlotCount(buffer: unknown): number | null {
  if (!types.isSharedArrayBuffer(buffer)) return null;
  const byteLength = sharedArrayBufferByteLengthGetter.call(buffer) as number;
  if (
    typeof byteLength !== 'number' ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength % DECISION_CELL_BYTES !== 0
  ) {
    return null;
  }
  return byteLength / DECISION_CELL_BYTES;
}

function isValidDecisionCellRef(value: unknown): value is DecisionCellRef {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  const slotCount = validDecisionBackingSlotCount(rec.buffer);
  if (slotCount === null) return false;
  return (
    typeof rec.index === 'number' &&
    Number.isSafeInteger(rec.index) &&
    rec.index >= 0 &&
    rec.index < slotCount &&
    typeof rec.generation === 'bigint' &&
    rec.generation > 0n &&
    rec.generation <= MAX_DECISION_GENERATION
  );
}

function isValidMultiStageDecisionPlan(value: unknown): value is MultiStageDecisionPlan {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (validDecisionBackingSlotCount(rec.buffer) === null) return false;
  if (!Array.isArray(rec.stages) || rec.stages.length === 0) return false;
  for (const entry of rec.stages) {
    if (entry === null || typeof entry !== 'object') return false;
    const stageRec = entry as Record<string, unknown>;
    if (
      typeof stageRec.stage !== 'string' ||
      !VALID_COMMIT_STAGE_KINDS.has(stageRec.stage) ||
      !isValidDecisionCellRef(stageRec.cell) ||
      stageRec.cell.buffer !== rec.buffer
    ) {
      return false;
    }
  }
  return true;
}

function isValidCrossPortOrder(value: unknown): value is CoreWriteCrossPortOrder {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  const pred = rec.predecessorCommandId;
  return (
    typeof rec.causalLaneKey === 'string' &&
    rec.causalLaneKey.length > 0 &&
    typeof rec.barrierEpoch === 'number' &&
    Number.isSafeInteger(rec.barrierEpoch) &&
    rec.barrierEpoch >= 0 &&
    (pred === undefined ||
      pred === null ||
      (typeof pred === 'number' && Number.isSafeInteger(pred) && pred >= 0))
  );
}

function isValidOriginalKey(value: unknown): value is CoreWriteOriginalKey {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.kind === 'string' &&
    VALID_ORIGINAL_KEY_KINDS.has(rec.kind) &&
    typeof rec.scope === 'string' &&
    rec.scope.length > 0 &&
    typeof rec.key === 'string' &&
    rec.key.length > 0
  );
}

function isValidDeadline(value: unknown): value is AbsoluteMonotonicDeadline {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.deadlineMs === 'number' &&
    Number.isFinite(rec.deadlineMs) &&
    typeof rec.originBudgetMs === 'number' &&
    Number.isFinite(rec.originBudgetMs) &&
    rec.originBudgetMs >= 0
  );
}

/**
 * Worker-side structural validator for cross-thread `CoreWriteWireCommandEnvelope` messages (A2).
 * Enforces outer `operation === command.operation`, valid `crossPortOrder`, `originalKey`, `deadline`, and `decisionCell`.
 */
export function isCoreWriteWireCommandEnvelope(
  value: unknown
): value is CoreWriteWireCommandEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (
    rec.kind !== 'core-write-command' ||
    typeof rec.protocolVersion !== 'number' ||
    !Number.isSafeInteger(rec.protocolVersion) ||
    rec.protocolVersion <= 0 ||
    typeof rec.hostIncarnation !== 'string' ||
    rec.hostIncarnation.length === 0 ||
    typeof rec.id !== 'number' ||
    !Number.isSafeInteger(rec.id) ||
    rec.id < 0 ||
    typeof rec.operation !== 'string' ||
    rec.operation.length === 0 ||
    (rec.portKind !== 'ordinary' && rec.portKind !== 'nanohost-result') ||
    typeof rec.inputDigest !== 'string' ||
    rec.inputDigest.length === 0 ||
    !isValidCrossPortOrder(rec.crossPortOrder) ||
    !isValidOriginalKey(rec.originalKey) ||
    (rec.keyless !== undefined && typeof rec.keyless !== 'boolean') ||
    !isValidDeadline(rec.deadline) ||
    !isValidDecisionCellRef(rec.decisionCell) ||
    (rec.stagePlan !== null &&
      rec.stagePlan !== undefined &&
      !isValidMultiStageDecisionPlan(rec.stagePlan)) ||
    rec.command === null ||
    typeof rec.command !== 'object'
  ) {
    return false;
  }
  const innerOp = (rec.command as Record<string, unknown>).operation;
  return typeof innerOp === 'string' && innerOp === rec.operation;
}

/** Callable C1 -> C3 binding constructor returning the admitted `AdmittedNanoHostOwnerV2` (A1). */
export type BindAdmittedNanoHostOwnerV2 = (
  input: BindAdmittedNanoHostOwnerV2Input
) => Promise<StorageResult<'nanohost', AdmittedNanoHostOwnerV2>>;

/**
 * Main-thread client submission boundary implemented by **C1** (`control-store-worker-client.ts`)
 * and consumed by **C3** (runtime, auth, transport, routes) (A1, A5, A16, A17).
 */
export interface CoreWriteClientPort {
  /** Callable V2 NanoHost owner binding implemented by the sealed entry and consumed by C3 (R1). */
  bindAdmittedNanoHostOwnerV2: BindAdmittedNanoHostOwnerV2;

  /** Synchronously revokes every undecided command registered under `connectionId` (R4). */
  revokeConnectionCommands(connectionId: string): number;

  /** Core reconciler read by original key, for a receiver that gets an unknown outcome not yet read back (W8). */
  readonly reconciler: Pick<CoreWriteLostAckReconciler, 'readbackByOriginalKey'>;

  /** Typed Core-journal mutation returning classified outcome + canonical input digest (R1, R2). */
  coreJournalClassified(
    database: string,
    input: Extract<ControlCoreJournalInput, { kind: 'host-desired-objects' }>,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly expectedTenure?: HostTenureBinding | null | undefined;
      readonly originalKey?: CoreWriteOriginalKey | undefined;
    },
    context?: CoreWritePerCallContext
  ): Promise<{
    readonly result: CoreWriteSubmitResult<{
      readonly status: 'ok';
      readonly operation: 'core-journal';
      readonly result: string | null;
    }>;
    readonly inputDigest: string;
  }>;

  /** Key-only outbox reconcile trigger; Core verifies pending outbox + Native evidence in-tx with zero receipts. */
  pumpNativeHandoffOutbox(input: {
    readonly databaseKey: string;
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
  }): Promise<string | null>;

  /** Read-only query of the Core write worker's in-memory untracked Host census (01:46Z T25; zero SQLite writes). */
  readHostCensus(input: {
    readonly databaseKey: string;
    readonly targetId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly targetId: string;
    readonly lastSync: {
      readonly epoch: string | null;
      readonly generation: number | null;
      readonly seq: number | null;
      readonly digest: string | null;
    };
    readonly untrackedObjects: readonly HostObjectStatus[];
  } | null>;
}

/**
 * Bidirectional private worker transport boundary implemented by **C2a** (`control-store-worker.ts`, `control-store-worker-protocol.ts`)
 * and called exclusively by **C1**'s single post site (A2, A3, D1-W11).
 */
export interface CoreWriteWorkerDispatchPort {
  readonly protocolVersion: number;
  readonly tenurePredicates: HostTenurePredicateRegistry;
  postCommand(envelope: CoreWriteWireCommandEnvelope, transfer?: readonly ArrayBuffer[]): void;
  postBarrier(barrier: WorkerBarrierEntry): void;
  postOriginalSlotDecision(
    message: Extract<OriginalSlotMessage, { readonly slotKind: 'forecast-decision' | 'return' }>
  ): void;
  onReply(listener: (envelope: CoreWriteWireReplyEnvelope) => void): () => void;
  onBarrierReply(listener: (reply: WorkerBarrierReply) => void): () => void;
  onOriginalSlotForecast(
    listener: (forecast: Extract<OriginalSlotMessage, { readonly slotKind: 'forecast' }>) => void
  ): () => void;
  executeRead<QueryName extends CoreWriteReadQueryName>(
    request: BoundedSnapshotReadRequest<QueryName>
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;
}

/**
 * Synchronous worker transaction decision point implemented by **C2a** (`control-store.ts`) (W4, D1-W4, A6).
 * Bounds SQLite lock wait by remaining time (zero lock wait when expired), runs `tryWorkerDecide(cell)`
 * immediately before COMMIT, rechecks monotonic clock + still-revocable authority after winning DECIDING,
 * and records the exact `StageCommitOutcome` (with structured `CoreWriteOriginalKey`).
 */
export interface CoreWriteControlStoreDecisionPort {
  commitWithDecisionWord<Result>(input: {
    readonly cell: DecisionCellRef;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly stage: CoreWriteCommitStageKind;
    readonly originalKey: CoreWriteOriginalKey;
    readonly apply: (sqlite: Database.Database) => Result;
    readonly recheckStillRevocableAuthority?: () => boolean;
  }): {
    readonly stageOutcome: StageCommitOutcome;
    readonly value?: Result | undefined;
  };
}

/** Input passed by C3 to bind one admitted `AdmittedNanoHostOwnerV2` against C1 without C3 editing client internals (A1). */
export interface BindAdmittedNanoHostOwnerV2Input {
  readonly dataRoot: string;
  /** Shared per-target publication barrier owned by C3 (`nanohost-transport-owner.ts`) and injected into C1 for both close entries (A1, D1-W7). */
  readonly publicationBarrier: TargetPublicationBarrier & {
    invalidateReady(connectionId?: string): void;
  };
}

/**
 * Callable next-generation NanoHost owner binding implemented by **C1** (`bindAdmittedNanoHostOwnerV2`)
 * and consumed by **C3** (`nanohost-transport-owner.ts`, `nanohost-object-exchange.ts`, `nanohost-session-dispatch.ts`,
 * `turn-executor-factory.ts`) so C3 never edits client bindings (A1, D1-Lanes).
 */
export interface AdmittedNanoHostOwnerV2 {
  /** Admitted Core opening (host 0) filled automatically by C1. */
  readonly coreOpening: CoreWriteOwnerRef;
  /** Admitted NanoHost extension opening (host 0 per D1-W5) filled automatically by C1. */
  readonly nanoHostOpening: CoreWriteOwnerRef;
  readonly client: CoreWriteClientPort;
  /** The exact C3-injected `TargetPublicationBarrier` shared across `session-close` and `close-disconnected` (A1, D1-W7). */
  readonly publicationBarrier: TargetPublicationBarrier;

  /** Wake only: consumers re-read committed facts from the same physical Core opening. */
  subscribeCoreCommits(onCommit: () => void): () => void;
  readCoreSnapshot: AdmittedNanoHostOwnerV2['readNanoHostSnapshot'];

  /** Typed off-Main bounded snapshot read using the admitted `nanoHostOpening` automatically (A1, W6). */
  readNanoHostSnapshot<QueryName extends CoreWriteReadQueryName>(
    queryName: QueryName,
    params: Readonly<CoreWriteReadQueryMap[QueryName]['params']>,
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<AsyncReadResult<CoreWriteReadQueryMap[QueryName]['result']>>;

  /**
   * Hands `ExactCloseIdentity` to the shared `publicationBarrier` BEFORE waiting and executes either
   * `'session-close'` or `'close-disconnected'` after rechecking successor state (A1, D1-W7).
   */
  submitTargetClose(input: {
    readonly targetId: string;
    readonly closeIdentity: ExactCloseIdentity;
    readonly expectedTenure: HostTenureBinding | null;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly liveControl?: CoreWriteLiveControl | undefined;
  }): Promise<
    CoreWriteSubmitResult<{
      readonly status: 'ok';
      readonly operation: 'nanohost-owner';
      readonly result: unknown;
    }>
  >;
}

/**
 * Pure structural guard verifying that an already-obtained client instance implements
 * `CoreWriteClientPort` (zero cycle back to `control-store-worker-client.ts`).
 */
export function resolveCoreWriteClientPort(client: unknown): CoreWriteClientPort | null {
  if (!client || typeof client !== 'object') return null;
  const candidate = client as Partial<CoreWriteClientPort>;
  if (
    typeof candidate.coreJournalClassified === 'function' &&
    typeof candidate.bindAdmittedNanoHostOwnerV2 === 'function' &&
    typeof candidate.revokeConnectionCommands === 'function'
  ) {
    return candidate as CoreWriteClientPort;
  }
  return null;
}

const classifiedWriteInputDigests = new WeakMap<object, string>();

/** Associates the exact deciding command `inputDigest` with a classified write error for W8 reconciliation. */
export function attachClassifiedWriteInputDigest(error: object, inputDigest: string): void {
  if (typeof inputDigest === 'string' && inputDigest.length > 0) {
    classifiedWriteInputDigests.set(error, inputDigest);
  }
}

/** Reads the deciding command `inputDigest` associated with a classified write error (empty string if absent). */
export function readClassifiedWriteInputDigest(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  return classifiedWriteInputDigests.get(error) ?? '';
}

// Public Database C0 port re-exports (single boundary for cross-module Core-write consumers).
export type { NanoHostCoreReads } from './control-kernel-port.js';
export {
  type CoreWriteOwnerRef,
  computeCanonicalOperationDigest,
  freezeCallOptions,
  freezeCoreWriteCommand,
  freezeEntry,
  freezePlainEntryValue,
  freezeTransportAdmission,
  projectFrozenCommandPayloadCopy,
} from './core-write-command.js';
export {
  createCommandDecisionCell,
  type DecisionCellRef,
  readDecisionWord,
  type StageCommitOutcome,
  sealDecisionFinal,
  tryWorkerDecide,
} from './core-write-decision-word.js';
export type { OpeningGeneration, ReaderGeneration } from './core-write-lifecycle.js';
export {
  formatAllocationOccurrenceKey,
  formatCloseOccurrenceKey,
} from './core-write-operation-table.js';
export type {
  CoreWriteOriginalKey,
  CoreWriteReadbackEvidence,
} from './core-write-original-key.js';
export {
  type CoreWriteClassifiedOutcome,
  type CoreWriteRouteKind,
  projectOutcomeForRoute,
  type RouteOutcomeProjection,
  type RouteResponseWritability,
} from './core-write-outcomes.js';
export {
  type ExactCloseIdentity,
  getDefaultRevokeConnectionCommands,
  type TargetPublicationBarrier,
  type TargetPublicationDiagnostic,
  type TargetPublicationStage,
  type TargetPublicationToken,
  type TargetPublicationWaitResult,
} from './core-write-publication.js';
export type { NanoHostCaptureGateInput } from './core-write-reads.js';
export type {
  CurrentHostReadyFacts,
  HostTenureBinding,
  HostTenureCheckResult,
  HostTenurePredicateRegistry,
} from './core-write-tenure.js';
export {
  type AbsoluteMonotonicDeadline,
  clampRemainingMs,
  deadlineFromTimeoutMs,
  hasRemainingTime,
  nowMonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';
export type {
  DesiredAllocationTransition,
  DesiredStepTransition,
} from './desired-object-decide.js';
export {
  type ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsInputSchema,
  type ControlNanoHostDesiredObjectsResult,
  ControlNanoHostDesiredObjectsResultSchema,
  doesRetainedExactStopCoverSandboxRequest,
  HOST_OBJECT_BLOB_MAX_BYTES,
  type HostExternalDesiredWant,
  HostExternalDesiredWantSchema,
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
  StoredNanoHostDesiredObjectSchema,
} from './nanohost-desired-objects-codecs.js';
export type { StorageResult } from './storage-owner.js';
