import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { z } from 'zod';
import type {
  ControlNanoHostTransportInput,
  ControlNanoHostTransportResult,
} from '../auth/nanohost-transport-codecs.js';
import type { NanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import {
  type ControlRuntimeTargetInput,
  type ControlRuntimeTargetResult,
  mutateNanoHostRuntimeTargetOffMain,
  type NanoHostRuntimeTargetRecord,
  RuntimeTargetRefusal,
} from '../runtime/nanohost-lifecycle.js';
import { ControlStoreBusyError, ControlStoreNoSpaceError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type {
  ControlCoreIdleDeleteResult,
  ControlCoreJournalInput,
  ControlCoreRetirementInspectionResult,
  RetirementInspectionIntent,
  SandboxReleaseRefusalAttachmentSchema,
} from './core-journal-codecs.js';
import type { CoreWriteClassifiedOutcome } from './core-write-outcomes.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  nowMonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';
import {
  type ExactCloseIdentity,
  freezeCallOptions,
  freezeEntry,
  freezePlainEntryValue,
  getDefaultRevokeConnectionCommands,
  type HostTenureBinding,
  type NanoHostAdmittedOwnerPort,
  type TargetPublicationBarrier,
  type TargetPublicationDiagnostic,
  type TargetPublicationStage,
  type TargetPublicationToken,
  type TargetPublicationWaitResult,
} from './nanohost-transport-utils.js';
import type { StorageResult } from './storage-owner.js';

/** Opaque marker for legacy runtime-target epoch transition callers pending Entry port. */
export type NanoHostRuntimeTargetEpochKernel = Readonly<Record<string, unknown>>;

/** Transition tuple submitted for Host RuntimeTarget state changes. */
export type NanoHostRuntimeTargetTransition = ControlRuntimeTargetInput;

/** Harness lifecycle command payload passed through the admitted NanoHost owner seam. */
export type NanoHostHarnessLifecycleCommand = Readonly<Record<string, unknown>> & {
  readonly kind: string;
};

/** Typed classified write error surfacing Database `CoreWriteClassifiedOutcome` to route projectors (W9, D1-W9, A12). */
export class NanoHostClassifiedWriteError extends Error {
  constructor(
    readonly outcome: CoreWriteClassifiedOutcome,
    readonly originalStatus?: 400 | 401 | 403 | 409 | 413 | 500 | 503
  ) {
    super(
      outcome.outcomeClass === 'temporary'
        ? outcome.detail
        : outcome.outcomeClass === 'refused'
          ? outcome.message
          : `NanoHost storage write outcome is unknown (${outcome.reason}).`
    );
    this.name = 'NanoHostClassifiedWriteError';
  }
}

/** Recovery obligation recorded when a target publication transition is lost (W7, D1-W7). */
export interface TargetPublicationRecoveryObligation {
  readonly targetId: string;
  readonly originalOccurrenceKey: string;
  readonly stage: TargetPublicationStage;
  readonly reason: string;
  readonly recordedAtMs: number;
}

/** Extended controller returned by `createTargetPublicationBarrier` for C3 transport/session wiring & B12 diagnostics. */
export interface TargetPublicationBarrierController extends TargetPublicationBarrier {
  /** Records the currently authenticated `HostTenureBinding` for `binding.targetId`. */
  registerActiveConnection(binding: HostTenureBinding): void;
  /** Losing the worker or a Sync ACK ends live authority without inventing a transport close. */
  invalidateReady(connectionId?: string): void;
  /** Binds C1's `CoreWriteClientPort.revokeConnectionCommands` so synchronous session revocation races W4 decision words (A1, D1-W5). */
  bindConnectionCommandRevoker(revoker: (connectionId: string) => number): void;
  /** Observes active Ready connection registrations so the Core write entry and host-0 worker verify connectionId (K5 / A06). */
  bindActiveConnectionObserver?(observer: (binding: HostTenureBinding) => void): void;
  /** Inspects the currently active publication stage for `targetId`, or `null` when idle. */
  activeStage(targetId: string): TargetPublicationStage | null;
  /** Returns true when any target on this owner currently has an in-flight publication stage. */
  hasActivePublication(): boolean;
  /** Waits for all currently active publications on this owner within the caller's remaining deadline (W7). */
  awaitAnyActivePublication(
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<TargetPublicationWaitResult>;
  /** Allows the transition owner holding `token` to confirm its own intermediate stage without exposing it to dependent callers (W7). */
  isOwnerTokenActive(token: TargetPublicationToken): boolean;
  /** Records one B12 diagnostic entry (`owner`, `originalKey`, `stage`, `firstFailedCheck`, `waitReason`, `posted`). */
  recordDiagnostic(diagnostic: TargetPublicationDiagnostic): void;
  /** Subscribes to live B12 publication/close diagnostics. */
  onDiagnostic(listener: (diagnostic: TargetPublicationDiagnostic) => void): () => void;
  /** Returns bounded retained B12 diagnostics for inspection and witness assertions. */
  diagnostics(): readonly TargetPublicationDiagnostic[];
  /** Returns pending original-key recovery obligations from lost transitions (optionally filtered by `targetId`). */
  recoveryObligations(targetId?: string): readonly TargetPublicationRecoveryObligation[];
  /** Marks a pending recovery obligation resolved by its exact `originalOccurrenceKey`. */
  resolveRecoveryObligation(originalOccurrenceKey: string): boolean;
  /** Returns the pinned `ExactCloseIdentity` handed over before waiting for `originalOccurrenceKey`. */
  pendingCloseIdentity(originalOccurrenceKey: string): ExactCloseIdentity | null;
}

export interface CreateTargetPublicationBarrierOptions {
  readonly owner?: string;
  readonly revokeConnectionCommands?: (connectionId: string) => number;
  readonly maxDiagnostics?: number;
}

interface ActivePublicationEntry {
  readonly targetId: string;
  readonly originalOccurrenceKey: string;
  stage: Exclude<TargetPublicationStage, 'published' | 'lost'>;
  readonly waiters: Set<(result: TargetPublicationWaitResult) => void>;
}

/**
 * Implements the single per-target publication barrier & synchronous session revocation owner (W7, D1-W7, A1, B12).
 *
 * - Dependent callers (`awaitPublished`) wait only within their own absolute monotonic deadline and non-suppressible `AbortSignal`.
 * - Waiter timeout or abort exits immediately without cancelling the underlying publication or blocking later publications.
 * - Independent reads never call `awaitPublished` and proceed directly against the bounded off-Main WAL snapshot pool.
 * - A lost transition calls `markPublicationLost`, records an original-key recovery obligation, and clears the barrier slot.
 * - `revokeSessionSynchronously` immediately marks `connectionId` revoked in Main and invokes C1's `revokeConnectionCommands`.
 */
export function createTargetPublicationBarrier(
  options: CreateTargetPublicationBarrierOptions = {}
): TargetPublicationBarrierController {
  options = freezeEntry(options);
  const ownerName = options.owner ?? 'nanohost-transport-owner';
  const maxDiagnostics = options.maxDiagnostics ?? 256;
  let connectionRevoker = options.revokeConnectionCommands ?? getDefaultRevokeConnectionCommands();

  const activeByTarget = new Map<string, ActivePublicationEntry>();
  const lastPublishedGenerationByTarget = new Map<string, number>();
  /** A-3: a slot is never deleted; a missing or closed slot refuses every live check. */
  const activeConnectionByTarget = new Map<string, string>();
  const connectionSlots = new Map<
    string,
    { state: 'active' | 'closed'; readonly issuedBinding: HostTenureBinding }
  >();
  const activeConnectionObservers = new Set<(binding: HostTenureBinding) => void>();
  const revokedConnections = new Set<string>();
  const pendingCloseByOccurrence = new Map<string, ExactCloseIdentity>();
  const obligationsByOccurrence = new Map<string, TargetPublicationRecoveryObligation>();
  const diagnosticBuffer: TargetPublicationDiagnostic[] = [];
  const diagnosticListeners = new Set<(diagnostic: TargetPublicationDiagnostic) => void>();

  const recordDiagnostic = (diagnostic: TargetPublicationDiagnostic): void => {
    diagnostic = freezeEntry(diagnostic);
    diagnosticBuffer.push(diagnostic);
    if (diagnosticBuffer.length > maxDiagnostics) {
      diagnosticBuffer.shift();
    }
    for (const listener of [...diagnosticListeners]) {
      try {
        listener(diagnostic);
      } catch {
        // Diagnostics never break transport publication.
      }
    }
  };

  const settleWaiters = (
    entry: ActivePublicationEntry,
    result: TargetPublicationWaitResult
  ): void => {
    const callbacks = [...entry.waiters];
    entry.waiters.clear();
    for (const notify of callbacks) {
      notify(result);
    }
  };

  return {
    beginPublication(targetId, originalOccurrenceKey, stage): TargetPublicationToken {
      const existing = activeByTarget.get(targetId);
      if (existing && existing.originalOccurrenceKey === originalOccurrenceKey) {
        existing.stage = stage;
      } else {
        if (existing) {
          // A predecessor occurrence was superseded without explicit completion: record it lost and wake its waiters cleanly.
          obligationsByOccurrence.set(existing.originalOccurrenceKey, {
            targetId,
            originalOccurrenceKey: existing.originalOccurrenceKey,
            stage: existing.stage,
            reason: 'superseded_before_publication',
            recordedAtMs: nowMonotonicMs(),
          });
          settleWaiters(existing, {
            state: 'recovery-required',
            originalOccurrenceKey: existing.originalOccurrenceKey,
            reason: 'superseded_before_publication',
          });
        }
        activeByTarget.set(targetId, {
          targetId,
          originalOccurrenceKey,
          stage,
          waiters: new Set(),
        });
      }
      recordDiagnostic({
        owner: ownerName,
        originalKey: originalOccurrenceKey,
        stage,
        firstFailedCheck: null,
        waitReason: null,
        posted: false,
      });
      return Object.freeze({ targetId, originalOccurrenceKey, stage });
    },

    completePublication(token, publishedGeneration): void {
      token = freezeEntry(token);
      const entry = activeByTarget.get(token.targetId);
      if (!entry || entry.originalOccurrenceKey !== token.originalOccurrenceKey) {
        recordDiagnostic({
          owner: ownerName,
          originalKey: token.originalOccurrenceKey,
          stage: 'published',
          firstFailedCheck: 'stale_publication_token',
          waitReason: null,
          posted: true,
        });
        return;
      }
      activeByTarget.delete(token.targetId);
      pendingCloseByOccurrence.delete(token.originalOccurrenceKey);
      obligationsByOccurrence.delete(token.originalOccurrenceKey);
      lastPublishedGenerationByTarget.set(token.targetId, publishedGeneration);
      recordDiagnostic({
        owner: ownerName,
        originalKey: token.originalOccurrenceKey,
        stage: 'published',
        firstFailedCheck: null,
        waitReason: null,
        posted: true,
      });
      settleWaiters(entry, { state: 'published', publishedGeneration });
    },

    markPublicationLost(token, reason): void {
      token = freezeEntry(token);
      const entry = activeByTarget.get(token.targetId);
      const isMatchingActive = entry?.originalOccurrenceKey === token.originalOccurrenceKey;
      if (isMatchingActive && entry) {
        activeByTarget.delete(token.targetId);
      }
      obligationsByOccurrence.set(token.originalOccurrenceKey, {
        targetId: token.targetId,
        originalOccurrenceKey: token.originalOccurrenceKey,
        stage: 'lost',
        reason,
        recordedAtMs: nowMonotonicMs(),
      });
      recordDiagnostic({
        owner: ownerName,
        originalKey: token.originalOccurrenceKey,
        stage: 'lost',
        firstFailedCheck: reason,
        waitReason: reason,
        posted: true,
      });
      if (isMatchingActive && entry) {
        settleWaiters(entry, {
          state: 'recovery-required',
          originalOccurrenceKey: token.originalOccurrenceKey,
          reason,
        });
      }
    },

    awaitPublished(targetId, deadline, signal): Promise<TargetPublicationWaitResult> {
      deadline = freezeEntry(deadline);
      signal = freezeCallOptions({ signal }).signal;
      const entry = activeByTarget.get(targetId);
      if (!entry) {
        return Promise.resolve({
          state: 'published',
          publishedGeneration: lastPublishedGenerationByTarget.get(targetId) ?? 0,
        });
      }
      if (signal?.aborted) {
        recordDiagnostic({
          owner: ownerName,
          originalKey: entry.originalOccurrenceKey,
          stage: entry.stage,
          firstFailedCheck: 'caller_aborted_before_wait',
          waitReason: `waiting_on_${entry.stage}`,
          posted: false,
        });
        return Promise.resolve({
          state: 'caller-aborted',
          waitReason: `waiting_on_${entry.stage}`,
        });
      }
      const remaining = remainingTimeMs(deadline);
      if (remaining <= 0) {
        recordDiagnostic({
          owner: ownerName,
          originalKey: entry.originalOccurrenceKey,
          stage: entry.stage,
          firstFailedCheck: 'caller_deadline_expired_before_wait',
          waitReason: `waiting_on_${entry.stage}`,
          posted: false,
        });
        return Promise.resolve({
          state: 'caller-expired',
          waitReason: `waiting_on_${entry.stage}`,
        });
      }
      return new Promise<TargetPublicationWaitResult>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abortDisp: Disposable | undefined;

        const finish = (result: TargetPublicationWaitResult): void => {
          if (settled) return;
          settled = true;
          entry.waiters.delete(onPublication);
          if (timer !== undefined) clearTimeout(timer);
          if (abortDisp) abortDisp[Symbol.dispose]();
          resolve(result);
        };

        const onPublication = (result: TargetPublicationWaitResult): void => {
          finish(result);
        };

        entry.waiters.add(onPublication);

        timer = setTimeout(
          () => {
            recordDiagnostic({
              owner: ownerName,
              originalKey: entry.originalOccurrenceKey,
              stage: entry.stage,
              firstFailedCheck: 'caller_deadline_expired',
              waitReason: `waiting_on_${entry.stage}`,
              posted: false,
            });
            finish({ state: 'caller-expired', waitReason: `waiting_on_${entry.stage}` });
          },
          Math.max(1, Math.ceil(remaining))
        );
        timer.unref?.();

        if (signal) {
          // Non-suppressible abort subscription with post-registration check (W4/W7).
          abortDisp = addAbortListener(signal, () => {
            recordDiagnostic({
              owner: ownerName,
              originalKey: entry.originalOccurrenceKey,
              stage: entry.stage,
              firstFailedCheck: 'caller_aborted',
              waitReason: `waiting_on_${entry.stage}`,
              posted: false,
            });
            finish({ state: 'caller-aborted', waitReason: `waiting_on_${entry.stage}` });
          });
          if (signal.aborted) {
            recordDiagnostic({
              owner: ownerName,
              originalKey: entry.originalOccurrenceKey,
              stage: entry.stage,
              firstFailedCheck: 'caller_aborted_post_register',
              waitReason: `waiting_on_${entry.stage}`,
              posted: false,
            });
            finish({ state: 'caller-aborted', waitReason: `waiting_on_${entry.stage}` });
          }
        }
      });
    },

    revokeSessionSynchronously(binding, closeIdentity): void {
      binding = freezeEntry(binding);
      closeIdentity = freezeEntry(closeIdentity);
      revokedConnections.add(binding.connectionId);
      const slot = connectionSlots.get(binding.connectionId);
      if (slot) slot.state = 'closed';
      pendingCloseByOccurrence.set(closeIdentity.originalOccurrenceKey, closeIdentity);
      connectionRevoker?.(binding.connectionId);
      recordDiagnostic({
        owner: ownerName,
        originalKey: closeIdentity.originalOccurrenceKey,
        stage: 'closing',
        firstFailedCheck: `session_revoked:${closeIdentity.entry}:gen=${closeIdentity.closedGeneration}`,
        waitReason: null,
        posted: false,
      });
    },

    listActiveConnections() {
      return Array.from(activeConnectionByTarget.values()).flatMap((id) => {
        const slot = connectionSlots.get(id);
        return slot?.state === 'active' ? [slot.issuedBinding] : [];
      });
    },

    isOriginalConnectionCurrent(expected): boolean {
      expected = freezeEntry(expected);
      if (revokedConnections.has(expected.connectionId)) return false;
      const slot = connectionSlots.get(expected.connectionId);
      if (
        slot?.state !== 'active' ||
        activeConnectionByTarget.get(expected.targetId) !== expected.connectionId
      )
        return false;
      const current = slot.issuedBinding;
      return (
        current.connectionId === expected.connectionId &&
        current.connectionGeneration === expected.connectionGeneration &&
        current.physicalEpoch === expected.physicalEpoch &&
        current.deploymentId === expected.deploymentId &&
        current.identityId === expected.identityId &&
        current.receiptStoreId === expected.receiptStoreId
      );
    },

    invalidateReady(connectionId): void {
      for (const slot of connectionSlots.values()) {
        if (
          slot.state !== 'active' ||
          (connectionId !== undefined && slot.issuedBinding.connectionId !== connectionId)
        )
          continue;
        slot.state = 'closed';
        revokedConnections.add(slot.issuedBinding.connectionId);
        connectionRevoker?.(slot.issuedBinding.connectionId);
      }
    },

    registerActiveConnection(rawBinding): void {
      const binding = freezePlainEntryValue(rawBinding);
      if (revokedConnections.has(binding.connectionId)) return;
      if (connectionSlots.has(binding.connectionId)) return;
      const previousId = activeConnectionByTarget.get(binding.targetId);
      const previous = previousId ? connectionSlots.get(previousId) : undefined;
      if (previous?.state === 'active') {
        previous.state = 'closed';
        revokedConnections.add(previous.issuedBinding.connectionId);
        connectionRevoker?.(previous.issuedBinding.connectionId);
      }
      connectionSlots.set(binding.connectionId, { state: 'active', issuedBinding: binding });
      activeConnectionByTarget.set(binding.targetId, binding.connectionId);
      for (const observer of activeConnectionObservers) {
        observer(binding);
      }
    },

    bindConnectionCommandRevoker(revoker): void {
      connectionRevoker = revoker;
    },

    bindActiveConnectionObserver(observer): void {
      activeConnectionObservers.add(observer);
      for (const slot of connectionSlots.values()) {
        if (slot.state === 'active') observer(slot.issuedBinding);
      }
    },

    activeStage(targetId): TargetPublicationStage | null {
      return activeByTarget.get(targetId)?.stage ?? null;
    },

    hasActivePublication(): boolean {
      return activeByTarget.size > 0;
    },

    async awaitAnyActivePublication(deadline, signal): Promise<TargetPublicationWaitResult> {
      deadline = freezeEntry(deadline);
      let lastPublished = 0;
      for (;;) {
        const activeTargetIds = [...activeByTarget.keys()];
        if (activeTargetIds.length === 0) {
          return { state: 'published', publishedGeneration: lastPublished };
        }
        const results = await Promise.all(
          activeTargetIds.map((targetId) => this.awaitPublished(targetId, deadline, signal))
        );
        for (const result of results) {
          if (result.state !== 'published') return result;
          lastPublished = Math.max(lastPublished, result.publishedGeneration);
        }
      }
    },

    isOwnerTokenActive(token): boolean {
      token = freezeEntry(token);
      const entry = activeByTarget.get(token.targetId);
      return entry !== undefined && entry.originalOccurrenceKey === token.originalOccurrenceKey;
    },

    recordDiagnostic,

    onDiagnostic(listener): () => void {
      diagnosticListeners.add(listener);
      return () => {
        diagnosticListeners.delete(listener);
      };
    },

    diagnostics(): readonly TargetPublicationDiagnostic[] {
      return [...diagnosticBuffer];
    },

    recoveryObligations(targetId): readonly TargetPublicationRecoveryObligation[] {
      const all = [...obligationsByOccurrence.values()];
      return targetId ? all.filter((item) => item.targetId === targetId) : all;
    },

    resolveRecoveryObligation(originalOccurrenceKey): boolean {
      return obligationsByOccurrence.delete(originalOccurrenceKey);
    },

    pendingCloseIdentity(originalOccurrenceKey): ExactCloseIdentity | null {
      return pendingCloseByOccurrence.get(originalOccurrenceKey) ?? null;
    },
  };
}

const DEFAULT_PUBLICATION_BARRIER_WAIT_MS = 10_000;
const defaultBarriersByOwner = new WeakMap<object, TargetPublicationBarrierController>();

/** Registers the single shared `TargetPublicationBarrierController` for an admitted owner at creation time (B-P6 / B14 / D14). */
export function registerOwnerPublicationBarrier(
  owner: object,
  barrier: TargetPublicationBarrierController
): void {
  defaultBarriersByOwner.set(owner, barrier);
}

/**
 * Resolves the single shared `TargetPublicationBarrierController` for an admitted NanoHost storage
 * or owner object. Never invents a disconnected fallback barrier for an unwrapped owner object (B-P6 / D14).
 */
export function resolveTargetPublicationBarrier(
  storageOrOwner:
    | AdmittedNanoHostTransportStorage
    | Pick<AdmittedNanoHostTransportStorage['owner'], 'readSnapshot'>
    | undefined
): TargetPublicationBarrierController | undefined {
  if (!storageOrOwner) return undefined;
  if ('owner' in storageOrOwner) {
    const v2Barrier = storageOrOwner.v2?.publicationBarrier as
      | TargetPublicationBarrierController
      | undefined;
    const explicit = v2Barrier ?? storageOrOwner.publicationBarrier;
    if (explicit) {
      defaultBarriersByOwner.set(storageOrOwner.owner, explicit);
      return explicit;
    }
    return defaultBarriersByOwner.get(storageOrOwner.owner);
  }
  return defaultBarriersByOwner.get(storageOrOwner);
}

export interface NanoHostReleaseRefusal {
  record(
    input: Extract<ControlCoreJournalInput, { kind: 'sandbox-release-refusal' }>
  ): Promise<void>;
  reconcile(): Promise<readonly string[]>;
  handoff(
    input: Extract<ControlCoreJournalInput, { kind: 'sandbox-release-refusal-handoff' }>,
    attachment: z.output<typeof SandboxReleaseRefusalAttachmentSchema> | null
  ): Promise<void>;
  withCarriage<Value>(
    integrationBindingRef: string,
    sandboxBindingRef: string,
    handoff: (fenced: boolean) => Value
  ): Promise<Value>;
}

/** Authenticated effect results that commit before transport acknowledges them. */
export type NanoHostJournalResult =
  | Pick<ControlCoreIdleDeleteResult, 'kind' | 'receipt' | 'receiptStoreId' | 'resultOnly'>
  | Pick<ControlCoreRetirementInspectionResult, 'kind' | 'receipt'>;

/** The receiver carries actual session authority and normalized Host bytes. */
export type ReceiveNanoHostEffectResult = (
  connection: object,
  authority: NanoHostTransportSessionAuthority,
  input: NanoHostJournalResult,
  assertCurrent: () => void,
  signal?: AbortSignal
) => Promise<boolean>;

export { RetirementInspectionReceiptSchema } from './core-journal-codecs.js';
export type { RetirementInspectionIntent };

/** The private A2 binding keeps all transport reads on its acknowledged NanoHost generation. */
export interface AdmittedNanoHostTransportStorage {
  /** Canonical dataRoot backing the shared off-Main CoreStorageClient. */
  readonly dataRoot?: string | undefined;
  /** Next-generation C0 R3/C1 owner binding injected with C3's shared `TargetPublicationBarrier` (A1, W6, W7). */
  readonly v2?: NanoHostAdmittedOwnerPort | undefined;
  /** Shared per-target publication barrier owned by C3 (`createTargetPublicationBarrier`) (W7, D1-W7). */
  readonly publicationBarrier?: TargetPublicationBarrierController | undefined;
  readonly owner: {
    /** Opening-bound Core receipt entry for the authenticated transport. */
    readonly receiveEffectResult?: ReceiveNanoHostEffectResult | undefined;
    /** Allocates a transport generation and returns its single original disconnected close. */
    allocateTransportConnection?(
      kernel: NanoHostRuntimeTargetEpochKernel,
      input: Extract<ControlRuntimeTargetInput, { kind: 'allocate' }>,
      connection: import('node:http2').Http2Session,
      allocationId: string,
      options?: {
        readonly deadline?: AbsoluteMonotonicDeadline | undefined;
        readonly signal?: AbortSignal | undefined;
      }
    ): Promise<{
      readonly target: NanoHostRuntimeTargetRecord;
      closeDisconnected(authoritativeGeneration: number | null): Promise<void>;
    }>;
    readonly readSnapshot: (
      queryName: import('./nanohost-transport-utils.js').NanoHostSnapshotQuery,
      params: unknown,
      signal?: AbortSignal
    ) => Promise<StorageResult<'nanohost', unknown>>;
    /** Reads the original incarnation's durable ingress decision through the admitted owner. */
    readIngressSealed(incarnationId: string): Promise<StorageResult<'nanohost', boolean>>;
    /** Reads only the admitted RuntimeTarget when a separate Native write is awaiting its ACK. */
    readRuntimeTarget?(
      targetId: string
    ): Promise<StorageResult<'nanohost', NanoHostRuntimeTargetRecord | null>>;
    readonly releaseRefusal?: NanoHostReleaseRefusal;
    transport(input: ControlNanoHostTransportInput): Promise<ControlNanoHostTransportResult>;
    harnessLifecycle(input: NanoHostHarnessLifecycleCommand): Promise<void | string>;
    prepareRuntimeTarget?(
      input: ControlRuntimeTargetInput,
      occurrenceId: string
    ): Promise<StorageResult<'nanohost', NanoHostRuntimeTargetTransition>>;
    transitionRuntimeTarget(
      kernel: NanoHostRuntimeTargetEpochKernel,
      original: NanoHostRuntimeTargetTransition
    ): Promise<StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>>;
  };
  readonly kernel: NanoHostRuntimeTargetEpochKernel;
}

function publicationStageForTransition(
  input: ControlRuntimeTargetInput
): Exclude<TargetPublicationStage, 'published' | 'lost'> {
  switch (input.kind) {
    case 'allocate':
      return 'allocating';
    case 'ready':
      return 'ready-committing';
    case 'close':
      return 'closing';
    default:
      return 'recovery-closing';
  }
}

/** Captures a distinct authenticated transport occurrence before submitting its original tuple. */
export async function transitionAdmittedNanoHostRuntimeTarget(
  storage: AdmittedNanoHostTransportStorage,
  rawInput: ControlRuntimeTargetInput,
  options?: {
    readonly occurrenceId?: string;
    readonly closeIdentity?: ExactCloseIdentity;
    readonly deadline?: AbsoluteMonotonicDeadline;
    readonly signal?: AbortSignal;
  }
): Promise<StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>> {
  const input = freezePlainEntryValue(rawInput);
  options = freezeEntry(options);
  const { owner, kernel } = storage;
  const frozenCloseIdentity = options?.closeIdentity;
  const deadline = options?.deadline;
  const signal = options?.signal;
  const publicationBarrier = resolveTargetPublicationBarrier(storage);
  const occurrenceId =
    frozenCloseIdentity?.originalOccurrenceKey ?? options?.occurrenceId ?? randomUUID();
  const stage = publicationStageForTransition(input);
  const targetId = 'targetId' in input ? input.targetId : undefined;
  // W7: Wait for any prior in-flight publication on this target before starting a successor transition.
  if (targetId && publicationBarrier && publicationBarrier.activeStage(targetId) !== null) {
    const waited = await publicationBarrier.awaitPublished(
      targetId,
      deadline ?? deadlineFromTimeoutMs(DEFAULT_PUBLICATION_BARRIER_WAIT_MS),
      signal
    );
    if (waited.state !== 'published') {
      if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
      try {
        logRedactedErrorCause(
          'nanohost_transport_readiness_storage_unavailable',
          new Error(`publication_barrier_${waited.state}`),
          { stage: `${input.kind}:barrier`, reason: waited.state, targetId }
        );
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    }
  }
  if (deadline && Math.ceil(remainingTimeMs(deadline)) <= 0) {
    if (input.kind === 'close') throw new ControlStoreWorkerError('busy', 'not-committed');
    try {
      logRedactedErrorCause(
        'nanohost_transport_readiness_storage_unavailable',
        new Error('deadline_expired_before_dispatch'),
        {
          stage: `${input.kind}:budget`,
          reason: 'deadline_expired_before_dispatch',
          targetId: targetId ?? null,
        }
      );
    } catch {
      // A cause log cannot replace the fixed result.
    }
    return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
  }
  const token =
    targetId && publicationBarrier
      ? publicationBarrier.beginPublication(targetId, occurrenceId, stage)
      : undefined;
  const submit = async (): Promise<
    StorageResult<'nanohost' | 'control-kernel', ControlRuntimeTargetResult>
  > => {
    if (storage.dataRoot && !storage.v2 && !owner.prepareRuntimeTarget) {
      const timeoutMs = deadline ? Math.ceil(remainingTimeMs(deadline)) : undefined;
      if (timeoutMs !== undefined && timeoutMs <= 0) {
        if (input.kind === 'close') throw new ControlStoreWorkerError('busy', 'not-committed');
        return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
      }
      const value = await mutateNanoHostRuntimeTargetOffMain(storage.dataRoot, input, {
        ...(signal ? { signal } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return { state: 'ready', value };
    }
    // RA20 / Ruling 8: Prepare RuntimeTarget transitions off Main via the bounded read worker when V2 is bound.
    if (storage.v2) {
      const prepared = await storage.v2.readNanoHostSnapshot(
        'nanohost.prepare-runtime-target-transition',
        { input, occurrenceKey: occurrenceId },
        deadline ?? deadlineFromTimeoutMs(DEFAULT_PUBLICATION_BARRIER_WAIT_MS),
        signal
      );
      if (prepared.state === 'value') {
        return owner.transitionRuntimeTarget(
          kernel,
          prepared.value as NanoHostRuntimeTargetTransition
        );
      }
      if (prepared.state === 'failed-verification') {
        throw new RuntimeTargetRefusal(prepared.reason);
      }
      if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
      return {
        state: 'unavailable' as const,
        owner: 'nanohost' as const,
        reason: 'recovery-required' as const,
      };
    }
    if (!owner.prepareRuntimeTarget) {
      if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
      return {
        state: 'unavailable' as const,
        owner: 'nanohost' as const,
        reason: 'recovery-required' as const,
      };
    }
    const original = await owner.prepareRuntimeTarget(input, occurrenceId);
    if (original.state === 'ready') return owner.transitionRuntimeTarget(kernel, original.value);
    // This close could not prepare a post. Its refusal says nothing about an earlier write.
    if (input.kind === 'close') throw new ControlStoreWorkerError('unavailable', 'not-committed');
    return original;
  };
  try {
    const result = await submit();
    if (token && publicationBarrier) {
      if (result.state === 'ready') {
        const publishedGeneration =
          result.value?.connectionGeneration ?? frozenCloseIdentity?.closedGeneration ?? 0;
        publicationBarrier.completePublication(token, publishedGeneration);
      } else {
        publicationBarrier.markPublicationLost(token, `transition_unavailable:${result.reason}`);
      }
    }
    if (result.state !== 'ready' && input.kind !== 'close') {
      try {
        logRedactedErrorCause(
          'nanohost_transport_readiness_storage_unavailable',
          new Error(`transition_unavailable:${result.reason}`),
          { stage: input.kind, reason: result.reason, targetId: targetId ?? null }
        );
      } catch {
        // A cause log cannot replace the fixed result.
      }
    }
    return result;
  } catch (error) {
    if (token && publicationBarrier) {
      publicationBarrier.markPublicationLost(
        token,
        error instanceof Error ? error.message : 'transition_failed'
      );
    }
    if (
      (error instanceof ControlStoreWorkerError ||
        error instanceof ControlStoreBusyError ||
        error instanceof ControlStoreNoSpaceError) &&
      input.kind !== 'close'
    ) {
      if (
        error instanceof ControlStoreWorkerError &&
        error.commit === 'not-committed' &&
        error.domain?.code === 'runtime_target_refused' &&
        error.domain.message === RuntimeTargetRefusal.staleHostSequence
      )
        throw new RuntimeTargetRefusal(RuntimeTargetRefusal.staleHostSequence, { cause: error });
      try {
        logRedactedErrorCause('nanohost_transport_readiness_storage_unavailable', error, {
          stage: input.kind,
          targetId: targetId ?? null,
        });
      } catch {
        // A cause log cannot replace the fixed result.
      }
      return { state: 'unavailable', owner: 'nanohost', reason: 'recovery-required' };
    }
    throw error;
  }
}
