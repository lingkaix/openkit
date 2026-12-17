import { lstatSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { MessagePort } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ControlStoreDecisionCutpoint } from './control-store.js';
import {
  ControlStoreBusyError,
  type ControlStorePressure,
  controlStoreDriverFailure,
} from './control-store-config.js';
import type { ControlStorePressureTelemetry } from './control-store-pressure-telemetry.js';
import {
  CONTROL_WORKER_VERSION,
  type ControlWorkerDomainRefusal,
  type ControlWorkerReply,
  type ControlWorkerRequest,
  type CoreWriteOriginalSlotWireMessage,
  type CoreWriteTestSeamControlMessage,
  type CoreWriteTestSeamEventMessage,
  type CoreWriteWireBarrierMessage,
  type CoreWriteWireBarrierReplyMessage,
} from './control-store-worker-protocol.js';
import type { OriginalSlotMessage } from './core-write-command.js';
import {
  type CommandFinalAck,
  type CoreWriteCommitStageKind,
  type DecisionCellRef,
  type DecisionWordFinalStateName,
  type MultiStageDecisionPlan,
  readDecisionWord,
  type StageCommitOutcome,
  sealDecisionFinal,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type { OpeningGeneration, WorkerBarrierReply } from './core-write-lifecycle.js';
import {
  CORE_WRITE_PERMISSION_TABLE,
  resolveCoreWriteMutationKey,
} from './core-write-operation-table.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type CoreWriteClassifiedOutcome,
  classifyOutcomeFromAckEvidence,
} from './core-write-outcomes.js';
import type {
  CoreWriteCrossPortOrder,
  CoreWritePortKind,
  CoreWriteWireReplyEnvelope,
} from './core-write-ports.js';
import { CoreWriteReceiptConflictError } from './core-write-receipts.js';
import {
  type CurrentHostReadyFacts,
  HOST_AUTHORITY_OPERATION_DISCIPLINE,
  type HostTenureBinding,
  type HostTenureFailureCode,
  type HostTenurePredicateRegistry,
  resolveHostAuthorityWriteFamily,
} from './core-write-tenure.js';
import type {
  LostReplyLiveWorkerObservation,
  PostCommitKillObservation,
  WorkerPauseCutpoint,
  WorkerPauseObservation,
  WorkerSeamTarget,
} from './core-write-test-seams.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  nowMonotonicMs,
} from './core-write-time.js';
import { serverStoragePath } from './db.js';
import { coreDbPath } from './fs-layout.js';
import {
  matchesNativeImageSettlementReceipt,
  matchesNativeSandboxStopReceipt,
  readCurrentHostReadyFactsFromNative,
} from './nanohost-core-reads.js';
import {
  readHostNativeHandoffOutboxRow,
  readNanoHostDesiredObject,
} from './nanohost-desired-objects-native.js';
import { HOST_TENURE_PREDICATE_REGISTRY } from './nanohost-epoch-invalidation-native.js';

export const ALWAYS_TRUE = (): true => true;

/** Typed domain refusal thrown when an in-transaction W5 Host tenure predicate rejects a write. */
export class HostTenureCheckRefusalError extends Error {
  constructor(
    readonly code: HostTenureFailureCode,
    message: string
  ) {
    super(message);
    this.name = 'HostTenureCheckRefusalError';
  }
}

/** Typed non-commit refusal thrown when a multi-stage pre-commit gate is revoked or expired. */
export class StagePreCommitAbortedError extends Error {
  constructor(
    readonly stage: CoreWriteCommitStageKind,
    readonly reason: 'revoked' | 'expired',
    message: string
  ) {
    super(message);
    this.name = 'StagePreCommitAbortedError';
  }
}

/** Per-command v101 envelope context carried across preparation, FIFO, and multi-stage commits. */
export interface CoreWriteV101Context {
  readonly hostIncarnation: string;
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
  readonly stages: StageCommitOutcome[];
  /** Explicit product/audit flags kept separate for CommandFinalAck (D1-W4, A12). */
  productWritten: boolean | 'unknown';
  auditWritten: boolean | 'unknown';
  decisionState: DecisionWordFinalStateName;
  classifiedOutcome?: CoreWriteClassifiedOutcome | undefined;
  verifiedNoWrite?: boolean | undefined;
  exactReplay?: boolean | undefined;
  replyNotRetained?: boolean | undefined;
  acknowledgedReceiptsCommitted?: boolean | undefined;
  workerCountersDelta?:
    | {
        coreWrites: number;
        receiptInserts: number;
        fullTransactions: number;
      }
    | undefined;
}

export type StageDecisionPermit = DecisionCellRef;

interface ArmedPauseSeam {
  readonly handleId: string;
  readonly cutpoint: WorkerPauseCutpoint;
  readonly target?: WorkerSeamTarget | undefined;
  readonly gateView: Int32Array;
  fired: boolean;
}

interface ArmedKillSeam {
  readonly handleId: string;
  readonly target: WorkerSeamTarget;
}

interface ArmedDropSeam {
  readonly handleId: string;
  readonly target: WorkerSeamTarget;
}

interface WithheldReplyEntry {
  readonly handleId: string;
  readonly envelope: CoreWriteWireReplyEnvelope;
  delivered: boolean;
}

export interface WorkerOwnerLike {
  readonly path: string;
  readonly identity: string;
  readonly openingGeneration?: OpeningGeneration | undefined;
  readonly serverOwner?: string | undefined;
  readonly scopeDb?: { readonly scope: string; readonly dataRoot: string } | undefined;
  readonly pending: WorkerWriteRequestLike[];
  readonly preparations: Set<Promise<void>>;
  readonly completedCommandIds: Set<number>;
  readonly writer: {
    readonly lastCommitMs: number;
    readonly checkpointAgeMs: number | null;
    pressure(): ControlStorePressure;
  };
  readonly pressureTelemetry?: ControlStorePressureTelemetry | undefined;
}

export interface WorkerWriteRequestLike {
  readonly id: number;
  readonly database: string;
  readonly operation: ControlWorkerRequest['operation'];
  readonly lanes: ReadonlySet<string>;
  readonly barrier: boolean;
  readonly ready: boolean;
  readonly v101?: CoreWriteV101Context | undefined;
  pausedBeforeDequeueGate?:
    | { readonly handleId: string; readonly gateView: Int32Array }
    | undefined;
  preparation?: Promise<void> | undefined;
}

export function stageCellFor(
  v101: CoreWriteV101Context,
  stage: CoreWriteCommitStageKind
): DecisionCellRef {
  if (!v101.stagePlan) {
    throw new Error(`Missing multi-stage decision plan for commit stage "${stage}".`);
  }
  const matched = v101.stagePlan.stages.find((entry) => entry.stage === stage);
  if (!matched) {
    throw new Error(`Missing stage decision cell for commit stage "${stage}".`);
  }
  return matched.cell;
}

export function finalizeCellPreDecidingNotCommitted(cell: DecisionCellRef): void {
  if (!sealDecisionFinal(cell, 'OPEN', 'NOT_COMMITTED')) {
    sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
  }
}

export function primarySqlStageFor(owner: {
  readonly serverOwner?: string | undefined;
  readonly scopeDb?: { readonly scope: string } | undefined;
}): CoreWriteCommitStageKind {
  if (owner.serverOwner === 'nanohost') return 'nanohost-native-sql';
  if (owner.scopeDb?.scope === 'core') return 'outer-core-sql';
  return 'workspace-sql';
}

export function buildCommandFinalAck(
  v101: CoreWriteV101Context,
  commandId: number,
  operation: string
): CommandFinalAck {
  return {
    hostIncarnation: v101.hostIncarnation,
    commandId,
    operation,
    originalKey: v101.originalKey,
    decisionState: v101.decisionState,
    stages: [...v101.stages],
    productWritten: v101.productWritten,
    auditWritten: v101.auditWritten,
    ...(v101.exactReplay ? { exactReplay: true } : {}),
    ...(v101.replyNotRetained ? { replyNotRetained: true } : {}),
    ...(v101.acknowledgedReceiptsCommitted ? { acknowledgedReceiptsCommitted: true } : {}),
    observedAtMs: nowMonotonicMs(),
  };
}

/**
 * Builds a minimal typed `ok` worker reply for an exact replay whose original reply body exceeded
 * the 16 KiB UTF-8 retention bound (K8 / UB9 / R6).
 */
export function buildReplyNotRetainedOkReply(request: ControlWorkerRequest): ControlWorkerReply {
  if (request.operation === 'write') {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'write',
      results: [],
    };
  }
  if (request.operation === 'nanohost-owner') {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'nanohost-owner',
      result: { kind: request.mutation.kind, value: null },
    } as ControlWorkerReply;
  }
  if (request.operation === 'server-work-owner') {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'server-work-owner',
      result: { kind: request.mutation.kind, value: null },
    } as ControlWorkerReply;
  }
  if (request.operation === 'communication-owner') {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'communication-owner',
      result: { stage: request.stage },
    } as ControlWorkerReply;
  }
  if (request.operation === 'shutdown-readers') {
    return {
      version: CONTROL_WORKER_VERSION,
      id: request.id,
      status: 'ok',
      operation: 'shutdown-readers',
      vaultUsers: [],
    };
  }
  return {
    version: CONTROL_WORKER_VERSION,
    id: request.id,
    status: 'ok',
    operation: request.operation,
    result: null,
  } as ControlWorkerReply;
}

/** Emits only the statement owner, trusted error class, bounded driver code and numeric Worker locations. */
export function reportUnclassifiedWorkerFailure(
  error: unknown,
  request: ControlWorkerRequest,
  code: string | undefined,
  errorClasses: readonly (abstract new (...args: never[]) => Error)[]
): void {
  const locations: string[] = [];
  if (error instanceof Error && typeof error.stack === 'string') {
    for (const match of error.stack.matchAll(
      /\/control-store-worker(?:\.bundle)?\.mjs:(\d{1,8}:\d{1,8})\)?$/gm
    )) {
      locations.push(match[1]!);
      if (locations.length === 3) break;
    }
  }
  console.error(
    JSON.stringify({
      event: 'openkit.control_store.unclassified',
      operation: request.operation,
      statement:
        request.operation === 'nanohost-owner'
          ? request.mutation.kind
          : request.operation === 'core-journal'
            ? request.input.kind
            : undefined,
      errorClass: errorClasses.find((type) => error instanceof type)?.name ?? 'unknown',
      driverCode: code && /^SQLITE_[A-Z0-9_]{1,48}$/.test(code) ? code : null,
      locations,
    })
  );
}

/** Projects a worker error into a F258-strict `CoreWriteClassifiedOutcome` candidate (W9, D1-W9, A12). */
export function buildCandidateClassifiedOutcome(input: {
  readonly v101: CoreWriteV101Context;
  readonly provedNotStarted: boolean;
  readonly domain?: ControlWorkerDomainRefusal | undefined;
  readonly error?: unknown;
  readonly reason?: string | undefined;
  readonly auditWritten: boolean;
}): CoreWriteClassifiedOutcome {
  const { v101, provedNotStarted, domain, error, reason, auditWritten } = input;
  const hasAnyCommittedStage = v101.stages.some((stage) => stage.disposition === 'committed');
  if (
    provedNotStarted &&
    !hasAnyCommittedStage &&
    !auditWritten &&
    v101.decisionState === 'NOT_COMMITTED'
  ) {
    if (reason === 'checkpoint-pressure' || error instanceof ControlStoreBusyError) {
      return {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: 'checkpoint-pressure',
        retryableWithinBudget: true,
        detail: 'Control store checkpoint pressure blocked admission before start.',
      };
    }
    if (reason === 'busy-before-start') {
      return {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: 'wal-busy-before-start',
        retryableWithinBudget: true,
        detail: 'SQLite WAL lock was busy before handler start.',
      };
    }
    if (reason === 'worker-slot-saturated') {
      return {
        outcomeClass: 'temporary',
        provedNotStarted: true,
        selfClearingCause: 'worker-slot-saturated',
        retryableWithinBudget: true,
        detail: 'Owner worker pending queue reached its bounded capacity before start.',
      };
    }
  }
  if (
    !hasAnyCommittedStage &&
    v101.decisionState === 'NOT_COMMITTED' &&
    error instanceof HostTenureCheckRefusalError
  ) {
    return {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten,
      domainCode: error.code,
      message: error.message,
    };
  }
  if (
    !hasAnyCommittedStage &&
    v101.decisionState === 'NOT_COMMITTED' &&
    error instanceof CoreWriteReceiptConflictError
  ) {
    return {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten,
      domainCode: 'input-conflict',
      message: error.message,
    };
  }
  if (!hasAnyCommittedStage && v101.decisionState === 'NOT_COMMITTED' && domain) {
    return {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten,
      domainCode: domain.code,
      message:
        'message' in domain && typeof domain.message === 'string' ? domain.message : domain.code,
    };
  }
  if (
    !hasAnyCommittedStage &&
    v101.decisionState === 'NOT_COMMITTED' &&
    (reason === 'revoked' || reason === 'expired' || reason === 'authority-revoked')
  ) {
    return {
      outcomeClass: 'refused',
      provedNotCommitted: true,
      productWritten: false,
      auditWritten,
      domainCode: reason === 'authority-revoked' ? 'connection_revoked' : reason,
      message: `Command settled as ${reason} with proved non-commit.`,
    };
  }
  const driver = controlStoreDriverFailure(error);
  return {
    outcomeClass: 'unknown',
    reason: hasAnyCommittedStage
      ? 'partial-stage-unknown'
      : v101.decisionState === 'UNKNOWN'
        ? 'post-deciding-error'
        : 'unclassified-driver-error',
    originalKey: v101.originalKey,
    stages: [...v101.stages],
    productWritten: v101.productWritten,
    auditWritten: v101.auditWritten,
    ...(typeof driver === 'string' ? { driverCode: driver } : {}),
  };
}

export function createVerifiedNoWritePredicate(state: {
  readonly exactReplayMatched: boolean;
}): () => boolean {
  return () => !state.exactReplayMatched;
}

export function createWorkerSeamRuntime<Owner extends WorkerOwnerLike>(deps: {
  readonly port: MessagePort;
  readonly workerHostIndex: 0 | 1 | 2 | 3 | 4;
  readonly pendingIds: Map<number, unknown>;
  readonly databases: Map<string, Owner>;
  readonly schedule: (owner: Owner) => void;
}) {
  const armedPauses = new Map<string, ArmedPauseSeam>();
  const armedKills = new Map<string, ArmedKillSeam>();
  const armedDrops = new Map<string, ArmedDropSeam>();
  const withheldReplies = new Map<string, WithheldReplyEntry>();

  const matchesSeamTarget = (
    target: WorkerSeamTarget | undefined,
    ctx: {
      readonly databaseKey: string;
      readonly operation: string;
      readonly originalKey: CoreWriteOriginalKey;
    }
  ): boolean => {
    if (!target) return true;
    if (target.hostIndex !== undefined && target.hostIndex !== deps.workerHostIndex) return false;
    if (target.databaseKey !== undefined && target.databaseKey !== ctx.databaseKey) return false;
    if (target.operation !== undefined && target.operation !== ctx.operation) return false;
    if (target.originalKey !== undefined) {
      if (
        target.originalKey.kind !== ctx.originalKey.kind ||
        target.originalKey.scope !== ctx.originalKey.scope ||
        target.originalKey.key !== ctx.originalKey.key
      ) {
        return false;
      }
    }
    return true;
  };

  const emitTestSeamEvent = (event: CoreWriteTestSeamEventMessage): void => {
    deps.port.postMessage(event);
  };

  const maybePauseSyncAtCutpoint = (
    cutpoint: Exclude<WorkerPauseCutpoint, 'before-dequeue'>,
    ctx: {
      readonly hostIncarnation: string;
      readonly databaseKey: string;
      readonly commandId: number;
      readonly operation: string;
      readonly originalKey: CoreWriteOriginalKey;
      readonly decisionCell: DecisionCellRef;
    }
  ): void => {
    for (const seam of armedPauses.values()) {
      if (seam.fired || seam.cutpoint !== cutpoint) continue;
      if (!matchesSeamTarget(seam.target, ctx)) continue;
      seam.fired = true;
      const observation: WorkerPauseObservation = {
        hostIndex: deps.workerHostIndex,
        hostIncarnation: ctx.hostIncarnation,
        databaseKey: ctx.databaseKey,
        commandId: ctx.commandId,
        operation: ctx.operation,
        cutpoint,
        decisionWord: readDecisionWord(ctx.decisionCell),
        observedAtMs: nowMonotonicMs(),
      };
      emitTestSeamEvent({
        kind: 'core-write-test-seam-event',
        protocolVersion: CONTROL_WORKER_VERSION,
        event: 'pause-reached',
        handleId: seam.handleId,
        observation,
      });
      while (Atomics.load(seam.gateView, 0) === 0) {
        Atomics.wait(seam.gateView, 0, 0, 50);
      }
      armedPauses.delete(seam.handleId);
      break;
    }
  };

  const isPausedBeforeDequeue = (owner: Owner, request: WorkerWriteRequestLike): boolean => {
    if (!request.v101) return false;
    if (request.pausedBeforeDequeueGate) {
      if (Atomics.load(request.pausedBeforeDequeueGate.gateView, 0) !== 0) {
        const handleId = request.pausedBeforeDequeueGate.handleId;
        delete request.pausedBeforeDequeueGate;
        armedPauses.delete(handleId);
        return false;
      }
      return true;
    }
    const ctx = {
      databaseKey: request.database,
      operation: request.operation,
      originalKey: request.v101.originalKey,
    };
    for (const seam of armedPauses.values()) {
      if (seam.fired || seam.cutpoint !== 'before-dequeue') continue;
      if (!matchesSeamTarget(seam.target, ctx)) continue;
      seam.fired = true;
      request.pausedBeforeDequeueGate = { handleId: seam.handleId, gateView: seam.gateView };
      const observation: WorkerPauseObservation = {
        hostIndex: deps.workerHostIndex,
        hostIncarnation: request.v101.hostIncarnation,
        databaseKey: request.database,
        commandId: request.id,
        operation: request.operation,
        cutpoint: 'before-dequeue',
        decisionWord: readDecisionWord(request.v101.decisionCell),
        observedAtMs: nowMonotonicMs(),
      };
      emitTestSeamEvent({
        kind: 'core-write-test-seam-event',
        protocolVersion: CONTROL_WORKER_VERSION,
        event: 'pause-reached',
        handleId: seam.handleId,
        observation,
      });
      const timer = setInterval(() => {
        if (Atomics.load(seam.gateView, 0) !== 0 || !armedPauses.has(seam.handleId)) {
          clearInterval(timer);
          delete request.pausedBeforeDequeueGate;
          armedPauses.delete(seam.handleId);
          deps.schedule(owner);
        }
      }, 5);
      timer.unref();
      return true;
    }
    return false;
  };

  const handleTestSeamControl = (message: CoreWriteTestSeamControlMessage): void => {
    switch (message.action) {
      case 'arm-pause': {
        armedPauses.set(message.handleId, {
          handleId: message.handleId,
          cutpoint: message.cutpoint,
          target: message.target,
          gateView: new Int32Array(message.gateBuffer),
          fired: false,
        });
        return;
      }
      case 'disarm-pause': {
        const existing = armedPauses.get(message.handleId);
        if (existing) {
          Atomics.store(existing.gateView, 0, 1);
          Atomics.notify(existing.gateView, 0);
          armedPauses.delete(message.handleId);
        }
        for (const owner of deps.databases.values()) deps.schedule(owner);
        return;
      }
      case 'arm-kill-after-commit': {
        armedKills.set(message.handleId, {
          handleId: message.handleId,
          target: message.target,
        });
        return;
      }
      case 'disarm-kill-after-commit': {
        armedKills.delete(message.handleId);
        return;
      }
      case 'arm-drop-reply': {
        armedDrops.set(message.handleId, {
          handleId: message.handleId,
          target: message.target,
        });
        return;
      }
      case 'disarm-drop-reply': {
        armedDrops.delete(message.handleId);
        withheldReplies.delete(message.handleId);
        return;
      }
      case 'deliver-late-reply': {
        const entry = withheldReplies.get(message.handleId);
        if (entry && !entry.delivered) {
          entry.delivered = true;
          withheldReplies.delete(message.handleId);
          deps.port.postMessage(entry.envelope);
        }
        return;
      }
    }
  };

  const replyV101 = (
    databaseKey: string,
    commandId: number,
    operation: ControlWorkerRequest['operation'],
    v101: CoreWriteV101Context,
    workerReply: ControlWorkerReply,
    candidateOutcome?: CoreWriteClassifiedOutcome
  ): void => {
    deps.pendingIds.delete(commandId);
    const ack = buildCommandFinalAck(v101, commandId, operation);
    const outcome =
      workerReply.status === 'error'
        ? classifyOutcomeFromAckEvidence({
            originalKey: v101.originalKey,
            ack,
            candidate: candidateOutcome ?? {
              outcomeClass: 'unknown',
              reason: 'unclassified-driver-error',
              originalKey: v101.originalKey,
              stages: ack.stages,
              productWritten: ack.productWritten,
              auditWritten: ack.auditWritten,
            },
          })
        : undefined;
    const envelope: CoreWriteWireReplyEnvelope = {
      kind: 'core-write-reply',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation: v101.hostIncarnation,
      id: commandId,
      operation,
      originalKey: v101.originalKey,
      ack,
      reply: workerReply,
      ...(outcome ? { outcome } : {}),
      ...(v101.workerCountersDelta ? { workerCountersDelta: v101.workerCountersDelta } : {}),
    };

    const seamCtx = {
      databaseKey,
      operation,
      originalKey: v101.originalKey,
    };
    const hasCommittedStage = ack.stages.some((stage) => stage.disposition === 'committed');
    if (hasCommittedStage) {
      for (const [handleId, seam] of armedKills.entries()) {
        if (!matchesSeamTarget(seam.target, seamCtx)) continue;
        armedKills.delete(handleId);
        const observation: PostCommitKillObservation = {
          hostIndex: deps.workerHostIndex,
          hostIncarnation: v101.hostIncarnation,
          databaseKey,
          commandId,
          originalKey: v101.originalKey,
          committedAtMs: nowMonotonicMs(),
        };
        emitTestSeamEvent({
          kind: 'core-write-test-seam-event',
          protocolVersion: CONTROL_WORKER_VERSION,
          event: 'kill-fired',
          handleId,
          observation,
        });
        setImmediate(() => process.exit(137));
        return;
      }
      for (const [handleId, seam] of armedDrops.entries()) {
        if (!matchesSeamTarget(seam.target, seamCtx)) continue;
        armedDrops.delete(handleId);
        withheldReplies.set(handleId, { handleId, envelope, delivered: false });
        const observation: LostReplyLiveWorkerObservation = {
          hostIndex: deps.workerHostIndex,
          hostIncarnation: v101.hostIncarnation,
          databaseKey,
          commandId,
          originalKey: v101.originalKey,
          workerPid: process.pid,
          droppedAtMs: nowMonotonicMs(),
        };
        emitTestSeamEvent({
          kind: 'core-write-test-seam-event',
          protocolVersion: CONTROL_WORKER_VERSION,
          event: 'reply-dropped',
          handleId,
          observation,
        });
        return;
      }
    }
    deps.port.postMessage(envelope);
  };

  const emitBarrierReply = (hostIncarnation: string, replyPayload: WorkerBarrierReply): void => {
    const wire: CoreWriteWireBarrierReplyMessage = {
      kind: 'core-write-barrier-reply',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      reply: replyPayload,
    };
    deps.port.postMessage(wire);
  };

  const emitOriginalSlotMessage = (hostIncarnation: string, message: OriginalSlotMessage): void => {
    const wire: CoreWriteOriginalSlotWireMessage = {
      kind: 'core-write-original-slot',
      protocolVersion: CONTROL_WORKER_VERSION,
      hostIncarnation,
      message,
    };
    deps.port.postMessage(wire);
  };

  const makeDecisionCutpointHook = (
    v101: CoreWriteV101Context,
    request: { readonly database: string; readonly id: number; readonly operation: string },
    stageCell: DecisionCellRef
  ) => {
    return (cutpoint: ControlStoreDecisionCutpoint) =>
      maybePauseSyncAtCutpoint(cutpoint, {
        hostIncarnation: v101.hostIncarnation,
        databaseKey: request.database,
        commandId: request.id,
        operation: request.operation,
        originalKey: v101.originalKey,
        decisionCell: stageCell,
      });
  };

  return {
    maybePauseSyncAtCutpoint,
    isPausedBeforeDequeue,
    handleTestSeamControl,
    replyV101,
    emitBarrierReply,
    emitOriginalSlotMessage,
    makeDecisionCutpointHook,
  };
}

function invokeHostTenurePredicate<Family extends keyof HostTenurePredicateRegistry>(
  registry: HostTenurePredicateRegistry,
  family: Family,
  expected: HostTenureBinding | null,
  current: CurrentHostReadyFacts | null
) {
  const predicate = registry[family];
  return predicate({
    family,
    discipline: HOST_AUTHORITY_OPERATION_DISCIPLINE[family],
    expected,
    current,
  });
}

function extractActualTargetIdFromRequest(request: ControlWorkerRequest): string | undefined {
  if (request.operation === 'core-journal') {
    const input = request.input;
    if (input.kind === 'host-desired-objects') {
      return 'targetId' in input.mutation && typeof input.mutation.targetId === 'string'
        ? input.mutation.targetId
        : undefined;
    }
    if (input.kind === 'image-intent' || input.kind === 'sandbox-release-refusal') {
      return input.target.targetId;
    }
    if (input.kind === 'idle-intent') {
      return input.identity.runtimeTargetId;
    }
    return undefined;
  }
  if (request.operation === 'nanohost-owner') {
    const mutation = request.mutation;
    if (mutation.kind === 'runtime-target-close') {
      return mutation.targetId;
    }
    if (mutation.kind === 'runtime-target') {
      return 'targetId' in mutation.input.input ? mutation.input.input.targetId : undefined;
    }
    if (mutation.kind === 'harness-lifecycle') {
      return 'runtimeTargetId' in mutation.input &&
        typeof mutation.input.runtimeTargetId === 'string'
        ? mutation.input.runtimeTargetId
        : undefined;
    }
    if (
      (mutation.kind === 'stage-invalidation' ||
        mutation.kind === 'settle-invalidation' ||
        mutation.kind === 'begin-retirement') &&
      'targetId' in mutation.input &&
      typeof mutation.input.targetId === 'string'
    ) {
      return mutation.input.targetId;
    }
  }
  return undefined;
}

/**
 * Declares the required Core `workspace_registry.lifecycle_state` for every Workspace write transaction (01:30Z SUP-ANSWER).
 * Ordinary Workspace writes default to `'active'`; archive finalizers require `'archiving'`.
 */
function requiredWorkspaceLifecyclePolicy(request: ControlWorkerRequest): {
  readonly states: readonly ('active' | 'archiving' | 'archived' | 'restoring' | 'deleted')[];
  readonly requireRegistered: boolean;
} {
  if ('requireWorkspaceArchiving' in request && request.requireWorkspaceArchiving) {
    return { states: ['archiving'], requireRegistered: true };
  }
  // W4 preserves existing pins. W5 waits for their exact terminal update in endCaptureInDb.
  if (request.operation === 'recovery-capture' && request.input.state === 'finished')
    return { states: ['active', 'archiving'], requireRegistered: false };
  switch (request.operation) {
    case 'recovery-history':
    case 'recovery-safety':
    case 'recovery-move-out':
    case 'recovery-cleanup':
    case 'recovery-source-reactivation':
      return { states: ['active', 'restoring'], requireRegistered: false };
    default:
      return { states: ['active'], requireRegistered: false };
  }
}

/**
 * Single authoritative Workspace lifecycle gate at the worker's Workspace write-transaction entry (01:30Z SUP-ANSWER).
 * Reads `workspace_registry.lifecycle_state` from `core.sqlite` inside the same worker turn before any write or receipt.
 */
export function enforceWorkspaceLifecycleInTxHelper(
  owner: {
    readonly scopeDb?:
      | {
          readonly scope: string;
          readonly dataRoot: string;
          readonly workspaceId?: string | undefined;
        }
      | undefined;
  },
  request: ControlWorkerRequest,
  readLifecycleState: (dataRoot: string, workspaceId: string) => string | undefined,
  onPreconditionFailed: () => never
): void {
  if (owner.scopeDb?.scope !== 'workspace' || !owner.scopeDb.workspaceId) {
    if ('requireWorkspaceArchiving' in request && request.requireWorkspaceArchiving)
      onPreconditionFailed();
    return;
  }
  const policy = requiredWorkspaceLifecyclePolicy(request);
  const state = readLifecycleState(owner.scopeDb.dataRoot, owner.scopeDb.workspaceId);
  if (state === undefined) {
    if (policy.requireRegistered) onPreconditionFailed();
    return;
  }
  if (!policy.states.includes(state as (typeof policy.states)[number])) {
    onPreconditionFailed();
  }
}

// Native owns the durable Ready tuple. Only the worker's live slot can add the physical ID.
export function createHostReadyFactsReader(
  owner: {
    readonly activeConnectionByTarget: ReadonlyMap<string, string>;
    readonly connectionSlots: ReadonlyMap<
      string,
      { readonly state: 'active' | 'closed'; readonly issuedBinding: HostTenureBinding }
    >;
  },
  databases: ReadonlyMap<
    string,
    {
      readonly identity: string;
      readonly serverOwner?: string | undefined;
      readonly closing: boolean;
      readonly poisoned: boolean;
    }
  >,
  withCurrentPeerRead: <Value>(
    path: string,
    identity: string,
    read: (peerSqlite: Database.Database) => Value
  ) => Value,
  native?: Database.Database
) {
  return (dataRoot: string, targetId: string): HostTenureBinding | null => {
    const connectionId = owner.activeConnectionByTarget.get(targetId);
    const slot = connectionId ? owner.connectionSlots.get(connectionId) : undefined;
    if (!slot || slot.state !== 'active') return null;
    const issued = slot.issuedBinding;
    const read = (sqlite: Database.Database) =>
      readCurrentHostReadyFactsFromNative(sqlite, targetId);
    const path = serverStoragePath(dataRoot, 'nanohost');
    const peer = databases.get(`server-owner:${path}`);
    const facts = native
      ? read(native)
      : peer?.identity && peer.serverOwner === 'nanohost' && !peer.closing && !peer.poisoned
        ? withCurrentPeerRead(path, peer.identity, read)
        : null;
    if (
      !facts?.ready ||
      !facts.physicalEpoch ||
      !facts.receiptStoreId ||
      facts.targetId !== targetId ||
      issued.targetId !== targetId ||
      issued.physicalEpoch !== facts.physicalEpoch ||
      issued.connectionGeneration !== facts.connectionGeneration ||
      issued.receiptStoreId !== facts.receiptStoreId ||
      issued.identityId !== facts.identityId ||
      issued.deploymentId !== facts.deploymentId
    )
      return null;
    return {
      targetId: facts.targetId,
      deploymentId: facts.deploymentId,
      identityId: facts.identityId,
      physicalEpoch: facts.physicalEpoch,
      receiptStoreId: facts.receiptStoreId,
      connectionGeneration: facts.connectionGeneration,
      connectionId: issued.connectionId,
    };
  };
}

export function enforceHostTenureInTxHelper(
  owner: WorkerOwnerLike,
  sqlite: Database.Database,
  request: ControlWorkerRequest & { readonly v101?: CoreWriteV101Context | undefined },
  databases: Map<string, WorkerOwnerLike>,
  withCurrentPeerRead: <Value>(
    path: string,
    identity: string,
    read: (peerSqlite: Database.Database) => Value
  ) => Value,
  slots: ReadonlyMap<
    string,
    { readonly state: 'active' | 'closed'; readonly issuedBinding: HostTenureBinding }
  >
): void {
  if (!request.v101) return;
  if (
    request.v101.expectedOpeningGeneration !== undefined &&
    owner.openingGeneration !== undefined &&
    owner.openingGeneration !== request.v101.expectedOpeningGeneration
  ) {
    throw new HostTenureCheckRefusalError(
      'tenure_mismatch',
      `Database opening generation (${owner.openingGeneration}) does not match expected opening generation (${request.v101.expectedOpeningGeneration}).`
    );
  }
  const mutationKey = resolveCoreWriteMutationKey(request);
  const permission = CORE_WRITE_PERMISSION_TABLE[mutationKey];
  const family = resolveHostAuthorityWriteFamily(request);
  const expected = request.v101.expectedTenure;
  const actualTargetId = extractActualTargetIdFromRequest(request);
  let current: CurrentHostReadyFacts | null = null;
  if (family !== null) {
    const discipline =
      permission.permissionKind === 'live-host-action'
        ? 'current-ready-and-connection'
        : permission.permissionKind === 'original-connection-close'
          ? 'original-connection-close'
          : permission.permissionKind === 'worker-control'
            ? 'worker-control'
            : HOST_AUTHORITY_OPERATION_DISCIPLINE[family];
    if (discipline === 'current-ready-and-connection' && expected === null) {
      throw new HostTenureCheckRefusalError(
        'tenure_mismatch',
        `Host-authority operation ${family} requires an authenticated HostTenureBinding.`
      );
    }
    if (actualTargetId !== undefined) {
      if (expected !== null && expected.targetId !== actualTargetId) {
        throw new HostTenureCheckRefusalError(
          'tenure_mismatch',
          `Host-authority mutation target (${actualTargetId}) disagrees with expected Host tenure (${expected.targetId}).`
        );
      }
      if (
        (request.v101.originalKey.kind === 'host-desired-object' ||
          (request.operation === 'core-journal' &&
            request.input.kind === 'host-desired-objects' &&
            request.v101.originalKey.kind === 'revision')) &&
        request.v101.originalKey.scope !== actualTargetId
      ) {
        throw new HostTenureCheckRefusalError(
          'tenure_mismatch',
          `Host-authority original key scope (${request.v101.originalKey.scope}) disagrees with mutation target (${actualTargetId}).`
        );
      }
    }
    if (discipline === 'current-ready-and-connection' && actualTargetId === undefined) {
      throw new HostTenureCheckRefusalError(
        'tenure_mismatch',
        `Host-authority operation ${family} did not declare an actual targetId in its payload.`
      );
    }
    if (owner.serverOwner === 'nanohost') {
      current = readCurrentHostReadyFactsFromNative(sqlite, actualTargetId);
    } else if (owner.scopeDb?.scope === 'core') {
      const expectedNativePath = serverStoragePath(owner.scopeDb.dataRoot, 'nanohost');
      let nativePath: string | undefined;
      let nativeIdentity: string | undefined;
      for (const candidate of databases.values()) {
        if (candidate.serverOwner === 'nanohost' && candidate.path === expectedNativePath) {
          nativePath = candidate.path;
          nativeIdentity = candidate.identity;
          break;
        }
      }
      if (!nativePath) {
        nativePath = expectedNativePath;
        const stat = lstatSync(nativePath, { bigint: true, throwIfNoEntry: false });
        if (stat?.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n) {
          nativeIdentity = `${stat.dev}:${stat.ino}`;
        }
      }
      if (nativePath && nativeIdentity) {
        current = withCurrentPeerRead(nativePath, nativeIdentity, (nativeSqlite) =>
          readCurrentHostReadyFactsFromNative(nativeSqlite, actualTargetId)
        );
      }
    }
    if (discipline === 'current-ready-and-connection' && expected !== null) {
      const slot = slots.get(expected.connectionId);
      if (!slot || slot.state !== 'active') {
        throw new HostTenureCheckRefusalError(
          'connection_revoked',
          'Host connection slot is missing or closed.'
        );
      }
      const issued = slot.issuedBinding;
      if (
        issued.connectionId !== expected.connectionId ||
        issued.targetId !== expected.targetId ||
        issued.deploymentId !== expected.deploymentId ||
        issued.identityId !== expected.identityId ||
        issued.physicalEpoch !== expected.physicalEpoch ||
        issued.connectionGeneration !== expected.connectionGeneration ||
        issued.receiptStoreId !== expected.receiptStoreId
      )
        throw new HostTenureCheckRefusalError(
          'tenure_mismatch',
          'Host connection binding disagrees with the issued slot.'
        );
      if (current) current = { ...current, activeConnectionId: issued.connectionId };
    }
  }
  const tableVerdict = CORE_WRITE_PERMISSION_TABLE[mutationKey].evaluate({
    key: mutationKey,
    mutation: request,
    extractedTargetId: actualTargetId ?? null,
    originalKey: request.v101.originalKey,
    expectedTenure: expected,
    currentReady: current,
    closeIdentity:
      permission.permissionKind === 'original-connection-close' &&
      request.operation === 'nanohost-owner' &&
      request.mutation.kind === 'runtime-target-close'
        ? {
            entry: 'session-close',
            originalOccurrenceKey: request.v101.originalKey.key,
            closedGeneration: request.mutation.closedGeneration,
            observedAuthorityGeneration: request.mutation.authoritativeGeneration,
          }
        : permission.permissionKind === 'original-connection-close' &&
            request.operation === 'nanohost-owner' &&
            request.mutation.kind === 'runtime-target' &&
            request.mutation.input.input.kind === 'close'
          ? {
              entry: 'session-close',
              originalOccurrenceKey: request.v101.originalKey.key,
              closedGeneration: request.mutation.input.input.closedGeneration,
              observedAuthorityGeneration: request.mutation.input.input.authoritativeGeneration,
            }
          : null,
    workerControlEvidence:
      permission.permissionKind === 'worker-control'
        ? {
            attemptId: request.v101.originalKey.key,
            sandboxBindingRef: request.v101.originalKey.scope,
            tokenHash: request.v101.inputDigest,
            sequence: 0,
            admittedTargetId: actualTargetId ?? request.v101.originalKey.scope,
          }
        : null,
    stagePermit: null,
  });
  if (!tableVerdict.ok) {
    throw new HostTenureCheckRefusalError('tenure_mismatch', tableVerdict.reason);
  }
  if (family === null) return;
  const verdict = invokeHostTenurePredicate(
    HOST_TENURE_PREDICATE_REGISTRY,
    family,
    expected,
    current
  );
  if (!verdict.ok) {
    throw new HostTenureCheckRefusalError(verdict.code, verdict.reason);
  }
}

export function selectReadyPendingRequest<
  Owner extends WorkerOwnerLike,
  Req extends WorkerWriteRequestLike,
>(
  owner: Owner & { readonly pending: Req[] },
  yieldingSchema: (request: Req) => boolean,
  isPausedBeforeDequeue: (owner: Owner, request: Req) => boolean
): Req | undefined {
  const laneBlockers = new Map<string, Req[]>();
  const recordBlocker = (request: Req): void => {
    for (const lane of request.lanes) {
      const list = laneBlockers.get(lane);
      if (list) list.push(request);
      else laneBlockers.set(lane, [request]);
    }
  };
  const isBlockedFor = (candidate: Req): boolean => {
    for (const lane of candidate.lanes) {
      const blockers = laneBlockers.get(lane);
      if (!blockers) continue;
      for (const blocker of blockers) {
        const blockerPred = blocker.v101?.crossPortOrder.predecessorCommandId;
        const waitingOnCandidate =
          blockerPred !== undefined &&
          blockerPred !== null &&
          !owner.completedCommandIds.has(blockerPred) &&
          blockerPred === candidate.id;
        if (!waitingOnCandidate) {
          return true;
        }
      }
    }
    return false;
  };
  let first = true;
  for (const request of owner.pending) {
    if (yieldingSchema(request)) continue;
    const revokedOrExpired =
      request.v101 !== undefined &&
      (readDecisionWord(request.v101.decisionCell).state === 'REVOKED' ||
        !hasRemainingTime(request.v101.deadline));
    if (revokedOrExpired && request.ready) {
      return request;
    }
    const crossPortPred = request.v101?.crossPortOrder.predecessorCommandId;
    if (
      crossPortPred !== undefined &&
      crossPortPred !== null &&
      !owner.completedCommandIds.has(crossPortPred)
    ) {
      first = false;
      recordBlocker(request);
      continue;
    }
    if (request.barrier) {
      if (!first || !request.ready) return undefined;
      if (isPausedBeforeDequeue(owner, request)) return undefined;
      return request;
    }
    if (request.ready && !isBlockedFor(request)) {
      if (isPausedBeforeDequeue(owner, request)) {
        first = false;
        recordBlocker(request);
        continue;
      }
      return request;
    }
    first = false;
    recordBlocker(request);
  }
  return undefined;
}

export function summarizeEarlierStages(stages: readonly StageCommitOutcome[]): {
  readonly earlierCommitted: boolean;
  readonly earlierUnknown: boolean;
} {
  const earlier = stages.slice(0, -1);
  return {
    earlierCommitted: earlier.some((stage) => stage.disposition === 'committed'),
    earlierUnknown: earlier.some((stage) => stage.disposition === 'unknown'),
  };
}

export function observeWorkerPressure(
  owner: WorkerOwnerLike,
  commitSucceeded: boolean,
  outcome: ControlWorkerReply,
  openDatabasesCount: number
): void {
  if (!owner.pressureTelemetry) return;
  const cutoff =
    outcome.status === 'ok' &&
    (outcome.operation === 'observation' || outcome.operation === 'provenance'
      ? 'disposition' in outcome.result && outcome.result.disposition === 'truncated'
      : outcome.operation === 'server-work-owner' &&
        outcome.result.kind === 'append-observation' &&
        outcome.result.value.disposition === 'truncated');
  owner.pressureTelemetry.observe(
    commitSucceeded ? owner.writer.lastCommitMs : undefined,
    cutoff ? 1 : 0,
    performance.now(),
    () => ({
      ...owner.writer.pressure(),
      checkpointAgeMs: owner.writer.checkpointAgeMs,
      queued: owner.pending.length,
      open: openDatabasesCount,
    })
  );
}

export function makeMaintainReplySender(
  request: {
    readonly database: string;
    readonly id: number;
    readonly operation: ControlWorkerRequest['operation'];
    readonly v101?: CoreWriteV101Context | undefined;
  },
  replyV101: (
    databaseKey: string,
    commandId: number,
    operation: ControlWorkerRequest['operation'],
    v101: CoreWriteV101Context,
    workerReply: ControlWorkerReply,
    candidateOutcome?: CoreWriteClassifiedOutcome
  ) => void,
  reply: (workerReply: ControlWorkerReply) => void
) {
  return (workerReply: ControlWorkerReply, candidateOutcome?: CoreWriteClassifiedOutcome): void => {
    if (request.v101) {
      replyV101(
        request.database,
        request.id,
        request.operation,
        request.v101,
        workerReply,
        candidateOutcome
      );
    } else {
      reply(workerReply);
    }
  };
}

export function makeEarlyResponder(
  valueReq: ControlWorkerRequest,
  v101: CoreWriteV101Context | undefined,
  replyV101: (
    databaseKey: string,
    commandId: number,
    operation: ControlWorkerRequest['operation'],
    v101: CoreWriteV101Context,
    workerReply: ControlWorkerReply,
    candidateOutcome?: CoreWriteClassifiedOutcome
  ) => void,
  reply: (workerReply: ControlWorkerReply) => void
) {
  return (workerReply: ControlWorkerReply, reason?: string, error?: unknown): void => {
    if (v101) {
      finalizeCellPreDecidingNotCommitted(v101.decisionCell);
      if (v101.stagePlan) {
        for (const entry of v101.stagePlan.stages) {
          finalizeCellPreDecidingNotCommitted(entry.cell);
        }
      }
      v101.decisionState = workerReply.status === 'ok' ? 'COMMITTED' : 'NOT_COMMITTED';
      v101.productWritten = false;
      v101.auditWritten = false;
      const candidateOutcome =
        workerReply.status === 'error'
          ? buildCandidateClassifiedOutcome({
              v101,
              provedNotStarted: true,
              domain: workerReply.domain,
              error,
              reason,
              auditWritten: false,
            })
          : undefined;
      replyV101(
        'database' in valueReq ? valueReq.database : 'worker',
        valueReq.id,
        valueReq.operation,
        v101,
        workerReply,
        candidateOutcome
      );
    } else {
      reply(workerReply);
    }
  };
}

export function makeMigrationRevokeWindowCloser(request: {
  readonly v101?: CoreWriteV101Context | undefined;
  readonly barrierContext?:
    | {
        readonly barrier: {
          readonly decisionCell: DecisionCellRef;
          readonly deadline: AbsoluteMonotonicDeadline;
        };
      }
    | undefined;
}): () => DecisionCellRef {
  return (): DecisionCellRef => {
    const migrationCell = request.v101
      ? stageCellFor(request.v101, 'migration')
      : request.barrierContext?.barrier.decisionCell;
    const migrationDeadline = request.v101?.deadline ?? request.barrierContext?.barrier.deadline;
    if (!migrationCell || !migrationDeadline) {
      throw new StagePreCommitAbortedError(
        'migration',
        'revoked',
        'Migration/provisioning requires an explicit framed migration stage permit.'
      );
    }
    const decision = tryWorkerDecide(migrationCell);
    if (!decision.won || !hasRemainingTime(migrationDeadline)) {
      if (decision.won) {
        sealDecisionFinal(migrationCell, 'DECIDING', 'NOT_COMMITTED');
      } else {
        finalizeCellPreDecidingNotCommitted(migrationCell);
      }
      if (request.v101) {
        request.v101.stages.push({
          stage: 'migration',
          disposition: 'proved-not-committed',
          originalKey: request.v101.originalKey,
        });
      }
      throw new StagePreCommitAbortedError(
        'migration',
        decision.won ? 'expired' : 'revoked',
        'Migration stage aborted before irreversible DDL/provisioning.'
      );
    }
    return migrationCell;
  };
}

export function dispatchWorkerOpenBarrier<
  OpenReq extends {
    readonly version: typeof CONTROL_WORKER_VERSION;
    readonly id: number;
    ready: boolean;
    readonly openingGeneration?: OpeningGeneration | undefined;
    readonly barrierContext?:
      | {
          readonly hostIncarnation: string;
          readonly barrier: CoreWriteWireBarrierMessage['barrier'];
        }
      | undefined;
    preparation?: Promise<void> | undefined;
  },
>(
  wire: CoreWriteWireBarrierMessage,
  deps: {
    readonly pendingIds: Map<number, OpenReq | null>;
    readonly openDatabase: (req: OpenReq) => Promise<void>;
    readonly failureCode: (error: unknown, request: OpenReq) => string;
    readonly emitBarrierReply: (hostIncarnation: string, replyPayload: WorkerBarrierReply) => void;
  }
): void {
  const { hostIncarnation, barrier } = wire;
  const failBarrier = (
    code: 'generation-mismatch' | 'busy' | 'unavailable' | 'precondition' | 'expired',
    reason: string
  ): void => {
    finalizeCellPreDecidingNotCommitted(barrier.decisionCell);
    deps.emitBarrierReply(hostIncarnation, {
      ok: false,
      barrierId: barrier.barrierId,
      barrierKind: barrier.barrierKind,
      databaseKey: barrier.databaseKey,
      code,
      reason,
    });
  };

  const preWord = readDecisionWord(barrier.decisionCell);
  if (preWord.generation !== barrier.decisionCell.generation || preWord.state === 'REVOKED') {
    failBarrier('precondition', `Barrier ${barrier.barrierKind} was revoked before execution.`);
    return;
  }
  if (!hasRemainingTime(barrier.deadline)) {
    failBarrier('expired', `Barrier ${barrier.barrierKind} deadline expired before execution.`);
    return;
  }
  if (barrier.barrierKind !== 'open') {
    failBarrier(
      'precondition',
      `Worker barrier kind "${barrier.barrierKind}" is deleted; Main owns pause/cut/lifecycle tickets.`
    );
    return;
  }

  const openId = Number(barrier.openingGeneration);
  if (deps.pendingIds.has(openId)) {
    failBarrier('busy', `Duplicate opening id ${openId}.`);
    return;
  }
  const openReq = {
    ...barrier.openInput,
    version: CONTROL_WORKER_VERSION,
    id: openId,
    ready: false,
    openingGeneration: barrier.openingGeneration,
    barrierContext: { hostIncarnation, barrier },
  } as unknown as OpenReq;
  deps.pendingIds.set(openId, openReq);
  openReq.preparation = deps.openDatabase(openReq);
  void openReq.preparation.catch((error) => {
    deps.pendingIds.delete(openId);
    finalizeCellPreDecidingNotCommitted(barrier.decisionCell);
    const code = deps.failureCode(error, openReq);
    deps.emitBarrierReply(hostIncarnation, {
      ok: false,
      barrierId: barrier.barrierId,
      barrierKind: 'open',
      databaseKey: barrier.databaseKey,
      code:
        error instanceof StagePreCommitAbortedError && error.reason === 'expired'
          ? 'expired'
          : code === 'busy'
            ? 'busy'
            : code === 'precondition'
              ? 'precondition'
              : 'unavailable',
      reason: error instanceof Error ? error.message : `Open barrier failed (${code}).`,
    });
  });
}

export function trackOwnerPreparation(
  owner: Pick<WorkerOwnerLike, 'preparations'>,
  queued: { preparation?: Promise<void> | undefined },
  prepare: () => Promise<void>
): void {
  let preparation: Promise<void>;
  preparation = prepare().finally(() => owner.preparations.delete(preparation));
  queued.preparation = preparation;
  owner.preparations.add(preparation);
}

/** Park the Native request in its existing preparation slot until the admitted Core writes settle. */
export function waitForCoreWrites<
  Owner extends Pick<WorkerOwnerLike, 'preparations'> & { poisoned: boolean },
>(
  owner: Owner,
  queued: { ready: boolean; preparation?: Promise<void> | undefined },
  writes: readonly { settled: Promise<void> }[],
  schedule: (owner: Owner) => void,
  refusePoisonedPending: (owner: Owner) => void
): void {
  queued.ready = false;
  trackOwnerPreparation(owner, queued, async () => {
    await Promise.all(writes.map((write) => write.settled));
    queued.ready = true;
    if (owner.poisoned) refusePoisonedPending(owner);
    else schedule(owner);
  });
}

type OpenReadOnlyPeerFn = (path: string) => {
  readonly sqlite: Database.Database;
  readonly close: () => void;
};

function withOptionalPeerRead<Value>(
  openPeerRead: OpenReadOnlyPeerFn,
  peerPath: string,
  read: (sqlite: Database.Database) => Value
): { readonly ok: true; readonly value: Value } | { readonly ok: false } {
  let handle: { readonly sqlite: Database.Database; readonly close: () => void };
  try {
    handle = openPeerRead(peerPath);
  } catch {
    return { ok: false };
  }
  try {
    return { ok: true, value: read(handle.sqlite) };
  } finally {
    handle.close();
  }
}

const CORE_IMAGE_ACQUIRE_DEFINITION = 'core-image-acquire/v1';

/**
 * B-5: Independently verifies committed Core `control_executions` + `control_execution_steps`
 * for an `image.acquire` outbox projection (root owner/definition/phase + step operation/requestId/target/terminal state).
 */
function verifyCommittedCoreImageAcquireStep(
  coreSqlite: Database.Database,
  input: {
    readonly executionId: string;
    readonly stepId: string;
    readonly requestId: string;
    readonly targetId: string;
    readonly expectedOutcome: 'success' | 'failure';
    readonly acquisitionDecisionDigest: unknown;
  }
): boolean {
  if (
    typeof input.acquisitionDecisionDigest !== 'string' ||
    input.acquisitionDecisionDigest.length === 0
  ) {
    return false;
  }
  const orm = drizzle(coreSqlite);
  const rootRow = orm.get<{
    readonly ownerJson: string;
    readonly workId: string;
    readonly definitionVersion: string;
    readonly phase: string;
  }>(sql`
    SELECT owner_json AS ownerJson,
           work_id AS workId,
           definition_version AS definitionVersion,
           phase
    FROM control_executions
    WHERE id = ${input.executionId}
    LIMIT 1
  `);
  if (!rootRow) return false;
  if (
    rootRow.definitionVersion !== CORE_IMAGE_ACQUIRE_DEFINITION ||
    (rootRow.phase !== 'closed' &&
      !(input.expectedOutcome === 'failure' && rootRow.phase === 'closing'))
  ) {
    return false;
  }
  try {
    const owner = JSON.parse(rootRow.ownerJson) as Record<string, unknown>;
    if (owner.kind !== 'server') return false;
  } catch {
    return false;
  }
  const stepRow = orm.get<{
    readonly state: string;
    readonly controlJson: string;
    readonly invocationJson: string;
  }>(sql`
    SELECT state,
           control_json AS controlJson,
           invocation_json AS invocationJson
    FROM control_execution_steps
    WHERE execution_id = ${input.executionId}
      AND step_id = ${input.stepId}
    LIMIT 1
  `);
  if (!stepRow) return false;
  const expectedStepState = input.expectedOutcome === 'success' ? 'completed' : 'failed';
  if (stepRow.state !== expectedStepState) return false;
  try {
    const control = JSON.parse(stepRow.controlJson) as {
      readonly workId?: unknown;
      readonly target?: { readonly targetId?: unknown } | null;
      readonly outputRefs?: unknown;
    };
    const invocation = JSON.parse(stepRow.invocationJson) as {
      readonly carriage?: { readonly operation?: unknown; readonly requestId?: unknown } | null;
    };
    if (
      control.workId !== rootRow.workId ||
      invocation.carriage?.operation !== 'image.acquire' ||
      invocation.carriage?.requestId !== input.requestId ||
      typeof control.target?.targetId !== 'string' ||
      control.target.targetId !== input.targetId ||
      !Array.isArray(control.outputRefs) ||
      control.outputRefs.length !== 1 ||
      control.outputRefs[0] !== input.acquisitionDecisionDigest
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Verifies Core's committed image handoff before Native records a prepared-image receipt (WB3 / RB04 / RB05 / B-5).
 * Reads committed `host_native_handoff_outbox` + `control_executions` + `control_execution_steps` directly;
 * takes NO caller `originalExecution` and has NO metadata fallback.
 */
export function isCoreCommittedImageHandoffValid(
  openPeerRead: OpenReadOnlyPeerFn,
  dataRoot: string,
  targetId: string,
  settlement: {
    readonly requestId: string;
    readonly operation: string;
    readonly authoredArtifactId: string;
    readonly authoredArtifactVersion: number;
    readonly authoredContentDigest: string;
    readonly inputDigest: string;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure' };
  }
): boolean {
  const expectedDigest =
    settlement.outcome.kind === 'success'
      ? settlement.outcome.imageDigest
      : 'failure:effect_failed';
  const coreCheck = withOptionalPeerRead(openPeerRead, coreDbPath(dataRoot), (coreSqlite) => {
    const outbox = readHostNativeHandoffOutboxRow(
      coreSqlite,
      targetId,
      settlement.requestId,
      'image-prepared'
    );
    if (!outbox || outbox.state !== 'pending') return false;
    const desired = readNanoHostDesiredObject(coreSqlite, targetId, settlement.requestId);
    if (desired?.kind !== 'image' || !desired.settlementMeta) return false;
    const meta = desired.settlementMeta;
    if (
      meta.operation !== settlement.operation ||
      meta.authoredArtifactId !== settlement.authoredArtifactId ||
      meta.authoredArtifactVersion !== settlement.authoredArtifactVersion ||
      meta.authoredContentDigest !== settlement.authoredContentDigest ||
      meta.inputDigest !== settlement.inputDigest ||
      !isDeepStrictEqual(
        meta.originalExecutionRef ?? null,
        outbox.projection.originalExecutionRef ?? null
      )
    )
      return false;
    if (outbox.originalKey !== settlement.requestId || outbox.resultDigest !== expectedDigest) {
      return false;
    }
    const proj = outbox.projection;
    if (
      proj.requestId !== settlement.requestId ||
      proj.resultDigest !== expectedDigest ||
      proj.operation !== settlement.operation ||
      proj.authoredArtifactId !== settlement.authoredArtifactId ||
      proj.authoredArtifactVersion !== settlement.authoredArtifactVersion ||
      proj.authoredContentDigest !== settlement.authoredContentDigest ||
      proj.inputDigest !== settlement.inputDigest
    ) {
      return false;
    }
    const ref = proj.originalExecutionRef;
    if (ref === null) return proj.acquisitionDecisionDigest === null;
    if (settlement.operation !== 'image.acquire' || !proj.acquisitionDecisionDigest) return false;
    return verifyCommittedCoreImageAcquireStep(coreSqlite, {
      executionId: ref.executionId,
      stepId: ref.stepId,
      requestId: settlement.requestId,
      targetId,
      expectedOutcome: settlement.outcome.kind,
      acquisitionDecisionDigest: proj.acquisitionDecisionDigest,
    });
  });
  return coreCheck.ok && coreCheck.value;
}

/** Builds Core-journal hooks for authoritative target epoch and Native handoff receipt verification (WB3 / WB4). */
export function createCoreJournalHandoffHooks(
  openPeerRead: OpenReadOnlyPeerFn,
  boundNativeSqlite?: Database.Database | undefined
): {
  readonly readAuthoritativeTargetEpoch: (dataRoot: string, targetId: string) => string | null;
  readonly verifyNativeHandoffReceipt: (
    dataRoot: string,
    handoffInput: {
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: string;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly meta: Record<string, unknown>;
    }
  ) => boolean;
} {
  const verifyOnSqlite = (
    nativeSqlite: Database.Database,
    handoffInput: {
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: string;
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly meta: Record<string, unknown>;
    }
  ): boolean => {
    if (handoffInput.handoffKind === 'image-prepared') {
      return matchesNativeImageSettlementReceipt(nativeSqlite, handoffInput);
    }
    if (handoffInput.handoffKind === 'sandbox-runtime') {
      return matchesNativeSandboxStopReceipt(nativeSqlite, handoffInput);
    }
    return false;
  };
  if (boundNativeSqlite) {
    return {
      readAuthoritativeTargetEpoch: (_dataRoot, targetId) => {
        const target = readCurrentHostReadyFactsFromNative(boundNativeSqlite, targetId);
        return target && target.ready && target.physicalEpoch ? target.physicalEpoch : null;
      },
      verifyNativeHandoffReceipt: (_dataRoot, handoffInput) =>
        verifyOnSqlite(boundNativeSqlite, handoffInput),
    };
  }
  return {
    readAuthoritativeTargetEpoch: (dataRoot: string, targetId: string) => {
      const res = withOptionalPeerRead(
        openPeerRead,
        serverStoragePath(dataRoot, 'nanohost'),
        (ro) => {
          const target = readCurrentHostReadyFactsFromNative(ro, targetId);
          return target && target.ready && target.physicalEpoch ? target.physicalEpoch : null;
        }
      );
      return res.ok ? res.value : null;
    },
    verifyNativeHandoffReceipt: (dataRoot, handoffInput) => {
      const res = withOptionalPeerRead(
        openPeerRead,
        serverStoragePath(dataRoot, 'nanohost'),
        (ro) => verifyOnSqlite(ro, handoffInput)
      );
      return res.ok && res.value;
    },
  };
}
