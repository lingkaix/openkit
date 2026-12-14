import type Database from 'better-sqlite3';
import type {
  CoreWriteFamily,
  CoreWriteLiveControl,
  FrozenCoreWriteCommand,
} from './core-write-command.js';
import type {
  CommandFinalAck,
  CoreWriteCommitStageKind,
  DecisionCellRef,
  StageCommitOutcome,
} from './core-write-decision-word.js';
import type { WorkerBarrierEntry } from './core-write-lifecycle.js';
import type { CoreWriteLostAckReconciler } from './core-write-original-key.js';
import type { CoreWriteClassifiedOutcome } from './core-write-outcomes.js';
import type { TargetPublicationBarrier } from './core-write-publication.js';
import type {
  AsyncReadResult,
  BoundedSnapshotReader,
  BoundedSnapshotReadRequest,
} from './core-write-reads.js';
import type { CoreHostPlacementRule, HostTenurePredicateRegistry } from './core-write-tenure.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Result returned to Main callers from `CoreWriteClientPort.submitWrite`. */
export type CoreWriteSubmitResult<Result> =
  | {
      readonly ok: true;
      readonly ack: CommandFinalAck;
      readonly value: Result;
    }
  | {
      readonly ok: false;
      readonly ack: CommandFinalAck | null;
      readonly outcome: CoreWriteClassifiedOutcome;
    };

/**
 * Main-thread client submission boundary implemented by **C1** (`control-store-worker-client.ts`)
 * and consumed by **C3** (runtime, auth, transport, routes).
 */
export interface CoreWriteClientPort {
  submitWrite<Family extends CoreWriteFamily, Payload, Result>(
    command: FrozenCoreWriteCommand<Family, Payload>,
    liveControl?: CoreWriteLiveControl
  ): Promise<CoreWriteSubmitResult<Result>>;

  submitBarrier<Result>(
    barrier: WorkerBarrierEntry,
    liveControl?: CoreWriteLiveControl
  ): Promise<Result>;

  readonly reader: BoundedSnapshotReader;
  readonly reconciler: CoreWriteLostAckReconciler;
  readonly hostPlacement: CoreHostPlacementRule;
}

/**
 * Private worker transport boundary implemented by **C2** (`control-store-worker.ts`, `control-store-worker-protocol.ts`)
 * and called exclusively by **C1**'s single post site (D1-W11).
 */
export interface CoreWriteWorkerDispatchPort {
  readonly protocolVersion: number;
  readonly tenurePredicates: HostTenurePredicateRegistry;
  postCommand(command: FrozenCoreWriteCommand): void;
  postBarrier(barrier: WorkerBarrierEntry): void;
  executeRead<Value, QueryName extends string = string, Params = unknown>(
    request: BoundedSnapshotReadRequest<QueryName, Params>
  ): Promise<AsyncReadResult<Value>>;
}

/**
 * Synchronous worker transaction decision point implemented by **C2** (`control-store.ts`) (W4, D1-W4).
 * Bounds SQLite lock wait by remaining time (zero lock wait when expired), runs `tryWorkerDecide(cell)`
 * immediately before COMMIT, rechecks monotonic clock + still-revocable authority after winning DECIDING,
 * and records the exact `StageCommitOutcome`.
 */
export interface CoreWriteControlStoreDecisionPort {
  commitWithDecisionWord<Result>(input: {
    readonly cell: DecisionCellRef;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly stage: CoreWriteCommitStageKind;
    readonly originalKey: string;
    readonly apply: (sqlite: Database.Database) => Result;
    readonly recheckStillRevocableAuthority?: () => boolean;
  }): {
    readonly stageOutcome: StageCommitOutcome;
    readonly value?: Result | undefined;
  };
}

/**
 * Next-generation NanoHost owner binding implemented by **C1** and consumed by **C3** (`nanohost-transport-owner.ts`,
 * `nanohost-object-exchange.ts`, `nanohost-session-dispatch.ts`, `turn-executor-factory.ts`) so C3 never edits client files.
 */
export interface AdmittedNanoHostOwnerV2 {
  readonly client: CoreWriteClientPort;
  readonly publicationBarrier: TargetPublicationBarrier;
}
