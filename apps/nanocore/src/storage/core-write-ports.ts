import type Database from 'better-sqlite3';
import type { ControlWorkerCommand, ControlWorkerReply } from './control-store-worker-protocol.js';
import type {
  CoreWriteFamily,
  CoreWriteLiveControl,
  CoreWriteOwnerRef,
  FrozenCoreWriteCommand,
  OriginalSlotMessage,
} from './core-write-command.js';
import type {
  CommandFinalAck,
  CoreWriteCommitStageKind,
  DecisionCellRef,
  MultiStageDecisionPlan,
  StageCommitOutcome,
} from './core-write-decision-word.js';
import type { WorkerBarrierEntry, WorkerBarrierReply } from './core-write-lifecycle.js';
import type {
  CoreWriteLostAckReconciler,
  CoreWriteOriginalKey,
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

/** Typed map from real `ControlWorkerCommand['operation']` to its wire command & ok reply shapes from `Q` (A1, A2). */
export type CoreWriteOperationCommand<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> = Extract<ControlWorkerCommand, { readonly operation: Op }>;

export type CoreWriteOperationOkReply<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> = Extract<ControlWorkerReply, { readonly status: 'ok'; readonly operation: Op }>;

/**
 * Consistent result returned to Main callers from `CoreWriteClientPort.submitWrite` (A12).
 * Success strictly guarantees `decisionState === 'COMMITTED'` and `productWritten === true`.
 * Failure is formed through `buildCoreWriteSubmitResult` so `ack` and `outcome` can never contradict.
 */
export type CoreWriteSubmitResult<Result> =
  | {
      readonly ok: true;
      readonly ack: CommandFinalAck & {
        readonly decisionState: 'COMMITTED';
        readonly productWritten: true;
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
 * Common causal ordering metadata shared across ordinary and private result ports (A2, check §1 row 6).
 * Prevents cross-port reordering relative to same-lane commands or active barriers.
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
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> {
  readonly kind: 'core-write-command';
  readonly protocolVersion: number;
  readonly hostIncarnation: string;
  readonly id: number;
  readonly operation: Op;
  readonly portKind: CoreWritePortKind;
  readonly crossPortOrder: CoreWriteCrossPortOrder;
  readonly originalKey: CoreWriteOriginalKey;
  readonly inputDigest: string;
  readonly expectedTenure: HostTenureBinding | null;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly decisionCell: DecisionCellRef;
  readonly stagePlan: MultiStageDecisionPlan | null;
  readonly command: CoreWriteOperationCommand<Op>;
}

/** Structured-cloneable final reply sent from worker (C2a) back to Main (C1) (A2). */
export interface CoreWriteWireReplyEnvelope<
  Op extends ControlWorkerCommand['operation'] = ControlWorkerCommand['operation'],
> {
  readonly kind: 'core-write-reply';
  readonly protocolVersion: number;
  readonly hostIncarnation: string;
  readonly id: number;
  readonly operation: Op;
  readonly originalKey: CoreWriteOriginalKey;
  readonly ack: CommandFinalAck;
  readonly reply: ControlWorkerReply;
  readonly outcome?: CoreWriteClassifiedOutcome | undefined;
}

/** Worker-side structural validator for cross-thread `CoreWriteWireCommandEnvelope` messages (A2). */
export function isCoreWriteWireCommandEnvelope(
  value: unknown
): value is CoreWriteWireCommandEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.kind === 'core-write-command' &&
    typeof rec.protocolVersion === 'number' &&
    typeof rec.hostIncarnation === 'string' &&
    rec.hostIncarnation.length > 0 &&
    typeof rec.id === 'number' &&
    Number.isSafeInteger(rec.id) &&
    rec.id >= 0 &&
    typeof rec.operation === 'string' &&
    (rec.portKind === 'ordinary' || rec.portKind === 'nanohost-result') &&
    rec.originalKey !== null &&
    typeof rec.originalKey === 'object' &&
    typeof rec.inputDigest === 'string' &&
    rec.deadline !== null &&
    typeof rec.deadline === 'object' &&
    rec.decisionCell !== null &&
    typeof rec.decisionCell === 'object' &&
    rec.command !== null &&
    typeof rec.command === 'object'
  );
}

/**
 * Main-thread client submission boundary implemented by **C1** (`control-store-worker-client.ts`)
 * and consumed by **C3** (runtime, auth, transport, routes) (A1).
 */
export interface CoreWriteClientPort {
  submitWrite<Op extends ControlWorkerCommand['operation'], Family extends CoreWriteFamily>(
    command: FrozenCoreWriteCommand<Family, CoreWriteOperationCommand<Op>, Op>,
    liveControl?: CoreWriteLiveControl
  ): Promise<CoreWriteSubmitResult<CoreWriteOperationOkReply<Op>>>;

  submitBarrier(
    barrier: WorkerBarrierEntry,
    liveControl?: CoreWriteLiveControl
  ): Promise<WorkerBarrierReply>;

  /** Registers an in-flight command cell under `connectionId` before posting so C3 session revocation can revoke it synchronously (A1, D1-W5). */
  registerConnectionCommand(
    connectionId: string,
    cell: DecisionCellRef | MultiStageDecisionPlan
  ): () => void;

  /** Synchronously revokes every undecided command registered under `connectionId` (A1, D1-W5, D1-W7). */
  revokeConnectionCommands(connectionId: string): number;

  readonly reader: BoundedSnapshotReader;
  readonly reconciler: CoreWriteLostAckReconciler;
  readonly hostPlacement: CoreHostPlacementRule;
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
  readonly publicationBarrier: TargetPublicationBarrier;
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
  }): Promise<CoreWriteSubmitResult<CoreWriteOperationOkReply<'nanohost-owner'>>>;
}
