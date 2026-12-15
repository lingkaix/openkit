import {
  canonicalJsonText,
  compareCodeUnits,
  isEntityId,
  SandboxPhysicalStopResultSchema,
  SandboxStoppedWriterObservationSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  HOST_OBJECT_WANT_ORDER,
  type HostDesiredObject,
  HostDesiredObjectSchema,
  type HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  HostSandboxObjectSpecSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type DesiredAllocationTransition,
  type DesiredAuthoritativeReadyContext,
  type DesiredBoundObligation,
  type DesiredHandoffState,
  type DesiredObjectDecideEvent,
  type DesiredObjectDecideOutput,
  type DesiredObjectDecisionState,
  type DesiredObjectRecordState,
  type DesiredStepOutcome,
  type DesiredStepTransition,
  decideDesiredObjectTransition,
} from './desired-object-decide.js';
import { ExactRowCountError, runExactChanges } from './exact-changes.js';
import {
  type ControlHostObjectBlobSchema,
  type ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsInputSchema,
  type ControlNanoHostDesiredObjectsResult,
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
} from './nanohost-desired-objects-codecs.js';
import {
  hostDesiredObjects,
  hostDesiredRevisions,
  hostNativeHandoffOutbox,
  hostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

/** Authenticated Host observer context forwarded into in-transaction Core obligation checks. */
export interface HostDesiredSyncObserver {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
}

/** Synchronous in-transaction Core obligation re-read and receipt settlement hooks for `apply-sync` and `advance-want`. */
export interface HostDesiredSyncObligationHooks {
  hasOpenIdleDeleteObligation(
    deleteRequestId: string,
    scope: {
      readonly targetId: string;
      readonly incarnationId: string;
      /** Sandbox binding ref; `null` = unavailable. */
      readonly sandboxBindingRef: string | null;
      /** Scheduler attempt id; `null` = unavailable. */
      readonly attemptId: string | null;
    }
  ): boolean;
  prepareIdleDeleteSettlement(input: {
    readonly deleteRequestId: string;
    readonly receiptResult: Record<string, unknown>;
    /** Authenticated Host observer; `null` = missing (refused). */
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | { readonly refused: true; readonly reason: string } | null;
  hasOpenRetirementInspectionObligation(
    requestId: string,
    scope: {
      readonly targetId: string;
      /** Storage reference; `null` = unavailable. */
      readonly storageRef: string | null;
      /** Attachment generation; `null` = unavailable. */
      readonly attachmentGeneration: number | null;
    }
  ): boolean;
  prepareRetirementInspectionSettlement(input: {
    readonly requestId: string;
    readonly result: Record<string, unknown>;
    /** Authenticated Host observer; `null` = missing (refused). */
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | { readonly refused: true; readonly reason: string } | null;
  prepareRetirementInspectionUnknownSettlement(input: {
    readonly requestId: string;
  }): (() => boolean) | null;
  prepareImageResultSettlement(input: {
    readonly objectId: string;
    readonly meta: Record<string, unknown>;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' };
    /** Authenticated Host observer; `null` = missing (refused). */
    readonly observer: HostDesiredSyncObserver | null;
  }): { readonly commit: () => boolean; readonly acquisitionDecisionDigest: string } | null;
  hasSchedulerExecutionAttempt(attemptId: string): boolean;
  admitSandboxAllocation(input: {
    readonly targetId: string;
    readonly spec: z.output<typeof HostSandboxObjectSpecSchema>;
    readonly observedAt: string;
  }): { readonly executionId: string; readonly stepId: string };
  withdrawCoreSandboxAllocation(input: {
    readonly targetId: string;
    readonly createRequestId: string;
    readonly observedAt: string;
  }): { readonly withdrawn: boolean; readonly want: 'run' | 'absent' | 'forget' | null };
  /** B-1: Reads full authoritative Ready session facts from Native storage inside the worker tx (required; no fallback). */
  readAuthoritativeReadyFacts(targetId: string): DesiredAuthoritativeReadyContext | null;
  /** B-F6: Verifies a durable predecessor fence in Native `nanohost_physical_epochs` for `epoch_replacement`. */
  verifyPhysicalEpochReplacementFence(input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly originPhysicalEpoch: string;
    readonly observingPhysicalEpoch: string;
    readonly fenceRef: string;
  }): boolean;
  /** B-F6: Verifies that an `operator_fence` `attestationRef` resolves to a durable operator attestation. */
  verifyOperatorFenceAttestation(input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly objectId: string;
    readonly attestationRef: string;
  }): boolean;
  /** Verifies that a matching committed Native handoff receipt exists before `complete-handoff` forgets (WB3 / DB07). */
  verifyNativeHandoffReceipt(input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly meta: Record<string, unknown>;
  }): boolean;
  /** B-4: Validates prepared-image metadata against `WorkerImageSettlementIdentitySchema`. */
  validatePreparedImageIdentity(meta: Record<string, unknown> | null):
    | {
        readonly ok: true;
        readonly identity: {
          readonly operation: 'image.acquire' | 'image.build';
          readonly authoredArtifactId: string;
          readonly authoredArtifactVersion: 1;
          readonly authoredContentDigest: string;
          readonly inputDigest: string;
        };
      }
    | { readonly ok: false; readonly reason: string };
  /** B-4 / B-5: Resolves `originalExecutionRef` from Core fact tables (`control_executions` + `control_execution_steps`). */
  resolveExecutionStepBinding(
    input:
      | {
          readonly kind: 'image.build';
          readonly targetId: string;
          readonly objectId: string;
          readonly meta: Record<string, unknown> | null;
          readonly requireOpen: boolean;
        }
      | {
          readonly kind: 'image.acquire';
          readonly targetId: string;
          readonly objectId: string;
          readonly meta: Record<string, unknown> | null;
          readonly requireOpen: boolean;
          /** Spec imageReference on admission; `null` for post-admission lookups. */
          readonly expectedImageReference: string | null;
          /** Current authoritative Ready context on admission; `null` for post-admission lookups. */
          readonly expectedAuthoritativeReady: DesiredAuthoritativeReadyContext | null;
        }
      | {
          readonly kind: 'sandbox.allocate';
          readonly targetId: string;
          readonly objectId: string;
          readonly meta: Record<string, unknown> | null;
          readonly requireOpen: boolean;
          readonly expectedCreateRequestId: string;
        }
  ):
    | { readonly kind: 'none' }
    | {
        readonly kind: 'bound';
        readonly executionId: string;
        readonly stepId: string;
        readonly owner: { readonly kind: 'server' };
        readonly definitionVersion: string;
        readonly operation: string;
        readonly requestId: string;
        readonly targetId: string;
        readonly rootPhase: string;
        readonly stepState: string;
        readonly rootRevision: number;
      }
    | { readonly kind: 'invalid'; readonly reason: string };
  /** B-5: Verifies that any bound Core execution step has committed the matching terminal state. */
  isBoundCoreExecutionStepTerminal(input: {
    readonly kind: 'image.build' | 'image.acquire';
    readonly targetId: string;
    readonly objectId: string;
    readonly meta: Record<string, unknown> | null;
    /** Desired row settlementMeta; `null` = none persisted. */
    readonly desiredMeta: Record<string, unknown> | null;
    /** Digest recorded on pendingNativeHandoff; `null` = none. */
    readonly pendingAcquisitionDecisionDigest: string | null;
    readonly expectedOutcome: 'success' | 'failure';
  }): boolean;
  /** B-1: Decision-driven Core obligation step settlement (replaces standalone mutators). */
  applyStepTransition(input: {
    readonly objectId: string;
    readonly targetId: string;
    readonly kind: 'image' | 'sandbox' | 'storage' | 'transfer';
    readonly spec: Record<string, unknown>;
    readonly meta: Record<string, unknown> | null;
    readonly transition: DesiredStepTransition;
    readonly observer: HostDesiredSyncObserver | null;
    /** Sanitized storage.inspect result; `null` = not a storage.inspect settlement. */
    readonly sanitizedStorageResult: Record<string, unknown> | null;
    readonly observedAt: string;
  }): {
    readonly settled: boolean;
    /** Committed image decision digest; `null` = not an image settlement. */
    readonly acquisitionDecisionDigest: string | null;
    /** Refusal reason if rejected; `null` = not refused. */
    readonly refusedReason: string | null;
  };
  /** B-1: Decision-driven Core sandbox allocation closure (replaces standalone mutators). */
  applyAllocationTransition(input: {
    readonly targetId: string;
    readonly incarnationId: string;
    readonly transition: DesiredAllocationTransition;
  }): boolean;
  /** Returns whether the bound Core `image.acquire` step is still open (`intent`, root open) (S3 / B03 / DB03). */
  hasOpenImageAcquireObligation(
    meta: Record<string, unknown> | null,
    expectedObjectId: string,
    expectedTargetId: string
  ): boolean;
  /** Returns whether the bound Core `image.acquire` step was already cancelled (S2 / B18 / DB03). */
  isCancelledImageAcquireStep(
    meta: Record<string, unknown> | null,
    expectedObjectId: string,
    expectedTargetId: string
  ): boolean;
  /** Returns whether `sandbox-allocation:<createRequestId>` is still open for this exact `(targetId, incarnationId)` (S3/S10 / B20 / D17). */
  hasOpenCoreSandboxAllocation(
    createRequestId: string,
    occurrence: { readonly targetId: string; readonly incarnationId: string }
  ): boolean;
}

/** B-4: Private brand minted exclusively by `validateHostDesiredObjectAdmission`; no cast escape. */
const VALIDATED_DESIRED_ADMISSION_BRAND: unique symbol = Symbol('ValidatedDesiredAdmission');

interface ValidatedDesiredAdmission {
  readonly [VALIDATED_DESIRED_ADMISSION_BRAND]: true;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly specJson: string;
  readonly specDigest: string;
  readonly resolvedOriginEpochId: string | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly cleanedMeta: Record<string, unknown> | null;
  readonly requiresPreparedImageHandoff: boolean;
  readonly sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null;
  readonly initialObligations: readonly DesiredBoundObligation[];
  readonly admitAllocation: boolean;
}

/** B-5: Private brand minted exclusively by `reconcileNativeHandoffOutboxInTx` after dual-DB verification. */
const VERIFIED_HANDOFF_COMPLETION_BRAND: unique symbol = Symbol('VerifiedHandoffCompletion');

interface VerifiedHandoffCompletion {
  readonly [VERIFIED_HANDOFF_COMPLETION_BRAND]: true;
  readonly handoffId: string;
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly completedAt: string;
}

function parseStoredSettlementMetaJson(
  objectId: string,
  raw: string | null
): Record<string, unknown> | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${objectId} settlement_meta_json is not valid JSON.`
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${objectId} settlement_meta_json must be a JSON object.`
    );
  }
  return parsed;
}

function parseStoredLastStatusJson(objectId: string, raw: string | null): HostObjectStatus | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${objectId} last_status_json is not valid JSON.`
    );
  }
  const checked = HostObjectStatusSchema.safeParse(parsed);
  if (!checked.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${objectId} last_status_json failed schema validation.`
    );
  }
  return checked.data;
}

function restorePersistedStepOutcome(
  existing: typeof hostDesiredObjects.$inferSelect,
  meta: Record<string, unknown> | null,
  lastStatus: HostObjectStatus | null
): DesiredStepOutcome {
  if (
    meta !== null &&
    Object.hasOwn(meta, 'decidedStepOutcome') &&
    meta.decidedStepOutcome !== null
  ) {
    if (!isPlainRecord(meta.decidedStepOutcome)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${existing.objectId} has malformed decidedStepOutcome metadata.`
      );
    }
    const raw = meta.decidedStepOutcome;
    if (raw.state === 'open') return { state: 'open' };
    if (
      raw.state === 'succeeded' &&
      typeof raw.settledAt === 'string' &&
      (raw.imageDigest === null ||
        raw.imageDigest === undefined ||
        typeof raw.imageDigest === 'string')
    ) {
      return {
        state: 'succeeded',
        imageDigest: typeof raw.imageDigest === 'string' ? raw.imageDigest : null,
        settledAt: raw.settledAt,
      };
    }
    if (
      raw.state === 'failed' &&
      (raw.owner === 'host' || raw.owner === 'core') &&
      typeof raw.reason === 'string' &&
      typeof raw.settledAt === 'string' &&
      (raw.failedCheck === null ||
        raw.failedCheck === undefined ||
        typeof raw.failedCheck === 'string')
    ) {
      return {
        state: 'failed',
        owner: raw.owner,
        reason: raw.reason,
        failedCheck: typeof raw.failedCheck === 'string' ? raw.failedCheck : null,
        settledAt: raw.settledAt,
      };
    }
    if (
      raw.state === 'cancelled' &&
      typeof raw.reason === 'string' &&
      typeof raw.settledAt === 'string'
    ) {
      return { state: 'cancelled', reason: raw.reason, settledAt: raw.settledAt };
    }
    if (
      raw.state === 'unknown' &&
      typeof raw.reason === 'string' &&
      typeof raw.settledAt === 'string'
    ) {
      return { state: 'unknown', reason: raw.reason, settledAt: raw.settledAt };
    }
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${existing.objectId} has incomplete or invalid decidedStepOutcome (${String(raw.state)}).`
    );
  }
  if (existing.settledAt === null) {
    return { state: 'open' };
  }
  // Faithful fallback for pre-B-1 retained rows without `decidedStepOutcome`: derive from real `lastStatus`, never hardcode `succeeded`.
  if (lastStatus?.phase === 'failed') {
    return {
      state: 'failed',
      owner: lastStatus.cause === 'contradictory_final' ? 'core' : 'host',
      reason: lastStatus.cause,
      failedCheck: null,
      settledAt: existing.settledAt,
    };
  }
  if (lastStatus?.phase === 'unknown') {
    return {
      state: 'unknown',
      reason: lastStatus.what,
      settledAt: existing.settledAt,
    };
  }
  if (lastStatus?.phase === 'absent') {
    if (lastStatus.proof.kind === 'never_started') {
      return { state: 'cancelled', reason: 'never_started', settledAt: existing.settledAt };
    }
    if (lastStatus.proof.kind === 'exact_stop') {
      return { state: 'succeeded', imageDigest: null, settledAt: existing.settledAt };
    }
    return { state: 'unknown', reason: lastStatus.proof.kind, settledAt: existing.settledAt };
  }
  if (lastStatus?.phase === 'succeeded') {
    const digest =
      existing.kind === 'image' && typeof lastStatus.result.digest === 'string'
        ? lastStatus.result.digest
        : null;
    return {
      state: 'succeeded',
      imageDigest: digest,
      settledAt: existing.settledAt,
    };
  }
  if (existing.everContacted === 0) {
    return {
      state: 'cancelled',
      reason: 'withdrawn before exposure',
      settledAt: existing.settledAt,
    };
  }
  return {
    state: 'unknown',
    reason: 'settled_without_host_status',
    settledAt: existing.settledAt,
  };
}

/** B-1 / B-F7: Faithfully loads real persisted state (including real outbox rows) for `decideDesiredObjectTransition`. */
function loadDesiredObjectDecisionState(input: {
  readonly orm: ReturnType<typeof drizzle>;
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: 'image' | 'sandbox' | 'storage' | 'transfer';
  readonly currentRevision: number;
  readonly existing: typeof hostDesiredObjects.$inferSelect | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
}): DesiredObjectDecisionState {
  const {
    targetId,
    objectId,
    kind,
    currentRevision,
    existing,
    authoritativeReady,
    obligationHooks,
  } = input;
  if (!existing) {
    return {
      targetId,
      objectId,
      kind,
      currentRevision,
      existing: null,
      authoritativeReady,
    };
  }
  const spec = JSON.parse(existing.specJson) as Record<string, unknown>;
  const meta = parseStoredSettlementMetaJson(existing.objectId, existing.settlementMetaJson);
  const incarnationId =
    existing.kind === 'sandbox' && typeof spec.incarnationId === 'string'
      ? spec.incarnationId
      : null;
  const createRequestId =
    existing.kind === 'sandbox' && typeof spec.createRequestId === 'string'
      ? spec.createRequestId
      : null;
  const deleteRequestId =
    existing.kind === 'sandbox' && typeof spec.deleteRequestId === 'string'
      ? spec.deleteRequestId
      : null;
  const obligations: DesiredBoundObligation[] = [];
  if (
    existing.kind === 'image' &&
    obligationHooks.hasOpenImageAcquireObligation(meta, existing.objectId, existing.targetId) ===
      true
  ) {
    obligations.push({
      kind: 'image-acquire',
      obligationId: existing.objectId,
      occurrenceId: existing.objectId,
      open: true,
      receiptRequired: false,
    });
  }
  if (
    existing.kind === 'sandbox' &&
    deleteRequestId !== null &&
    obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
      sandboxBindingRef: typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : null,
      attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : null,
    }) === true
  ) {
    obligations.push({
      kind: 'idle-delete',
      obligationId: `idle-cleanup:${deleteRequestId}`,
      occurrenceId: deleteRequestId,
      open: true,
      receiptRequired: true,
    });
  } else if (existing.kind === 'sandbox' && meta?.idleDeleteReceiptRequired === true) {
    if (deleteRequestId === null) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${existing.objectId} requires idleDeleteReceiptRequired without spec.deleteRequestId.`
      );
    }
    obligations.push({
      kind: 'idle-delete',
      obligationId: `idle-cleanup:${deleteRequestId}`,
      occurrenceId: deleteRequestId,
      open: false,
      receiptRequired: true,
    });
  }
  if (
    existing.kind === 'storage' &&
    obligationHooks.hasOpenRetirementInspectionObligation(existing.objectId, {
      targetId: existing.targetId,
      storageRef: typeof spec.storageRef === 'string' ? spec.storageRef : null,
      attachmentGeneration:
        typeof spec.attachmentGeneration === 'number' ? spec.attachmentGeneration : null,
    }) === true
  ) {
    obligations.push({
      kind: 'retirement-inspection',
      obligationId: existing.objectId,
      occurrenceId: existing.objectId,
      open: true,
      receiptRequired: true,
    });
  }
  const hasOpenAllocation =
    existing.kind === 'sandbox' &&
    createRequestId !== null &&
    obligationHooks.hasOpenCoreSandboxAllocation(createRequestId, {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
    }) === true;
  // B-F7: Load pending/completed handoff duties from the authoritative `host_native_handoff_outbox` table,
  // never relying only on the `settlement_meta_json` mirror copy.
  const outboxRows = input.orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(
      and(
        eq(hostNativeHandoffOutbox.targetId, existing.targetId),
        eq(hostNativeHandoffOutbox.objectId, existing.objectId)
      )
    )
    .all();
  const realPendingOutbox = outboxRows.find((r) => r.completedAt === null) ?? null;
  const realCompletedOutbox =
    realPendingOutbox === null ? (outboxRows.find((r) => r.completedAt !== null) ?? null) : null;
  const handoff: DesiredHandoffState = realPendingOutbox
    ? {
        state: 'pending',
        handoffKind: realPendingOutbox.handoffKind,
        originalKey: realPendingOutbox.originalKey,
        resultDigest: realPendingOutbox.resultDigest,
      }
    : realCompletedOutbox
      ? {
          state: 'completed',
          handoffKind: realCompletedOutbox.handoffKind,
          originalKey: realCompletedOutbox.originalKey,
          resultDigest: realCompletedOutbox.resultDigest,
          completedAt: realCompletedOutbox.completedAt!,
        }
      : { state: 'none' };
  const lastStatus = parseStoredLastStatusJson(existing.objectId, existing.lastStatusJson);
  const stepOutcome = restorePersistedStepOutcome(existing, meta, lastStatus);
  let retainedExactStopProof: Record<string, unknown> | null = null;
  if (
    meta !== null &&
    Object.hasOwn(meta, 'retainedExactStopProof') &&
    meta.retainedExactStopProof !== null
  ) {
    if (!isPlainRecord(meta.retainedExactStopProof)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${existing.objectId} has malformed retainedExactStopProof metadata.`
      );
    }
    retainedExactStopProof = meta.retainedExactStopProof;
  }
  if (
    meta !== null &&
    Object.hasOwn(meta, 'releaseProved') &&
    meta.releaseProved !== null &&
    typeof meta.releaseProved !== 'boolean'
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${existing.objectId} has malformed releaseProved metadata.`
    );
  }
  // B-F7: A Forget timestamp NEVER implies releaseProved; only durable release evidence sets it.
  const releaseProved = meta?.releaseProved === true || retainedExactStopProof !== null;
  let existingRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof';
    readonly reason: string;
    readonly observedAt: string;
  }> = [];
  if (meta !== null && Object.hasOwn(meta, 'refusedEvidence') && meta.refusedEvidence !== null) {
    if (!Array.isArray(meta.refusedEvidence)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${existing.objectId} has malformed refusedEvidence metadata.`
      );
    }
    existingRefusals = (meta.refusedEvidence as Array<Record<string, unknown>>).flatMap((item) =>
      isPlainRecord(item) && typeof item.seq === 'number' && typeof item.reason === 'string'
        ? [
            {
              objectId: existing.objectId,
              seq: item.seq,
              disposition: 'non-proof' as const,
              reason: item.reason,
              observedAt: existing.updatedAt,
            },
          ]
        : []
    );
  }
  let forgetSentRevision: number | null = null;
  if (
    meta !== null &&
    Object.hasOwn(meta, 'forgetSentRevision') &&
    meta.forgetSentRevision !== null
  ) {
    if (
      typeof meta.forgetSentRevision !== 'number' ||
      !Number.isSafeInteger(meta.forgetSentRevision)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${existing.objectId} has malformed forgetSentRevision metadata.`
      );
    }
    forgetSentRevision = meta.forgetSentRevision;
  }
  let lastSentRevision: number | null = null;
  if (meta !== null && Object.hasOwn(meta, 'lastSentRevision') && meta.lastSentRevision !== null) {
    if (typeof meta.lastSentRevision !== 'number' || !Number.isSafeInteger(meta.lastSentRevision)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${existing.objectId} has malformed lastSentRevision metadata.`
      );
    }
    lastSentRevision = meta.lastSentRevision;
  }
  const recordState: DesiredObjectRecordState = {
    targetId: existing.targetId,
    objectId: existing.objectId,
    kind: existing.kind,
    want: existing.want,
    spec,
    specDigest: existing.specDigest,
    desiredRevision: existing.desiredRevision,
    contactLevel: normalizeContactLevel(existing.everContacted),
    originEpochId: existing.originEpochId !== null ? existing.originEpochId : '',
    incarnationId,
    createRequestId,
    stepOutcome,
    handoff,
    allocationState: hasOpenAllocation ? 'open' : 'none',
    obligations,
    lastStatus,
    releaseProved,
    retainedExactStopProof,
    lastObservedEpoch: existing.lastObservedEpoch,
    lastObservedSeq: existing.lastObservedSeq,
    lastObservedAttempt: existing.lastObservedAttempt,
    forgetSentRevision,
    lastSentRevision,
    settlementMeta: meta,
    refusalRecords: existingRefusals,
    createdAt: existing.createdAt,
    updatedAt: existing.updatedAt,
    settledAt: existing.settledAt,
    forgottenAt: existing.forgottenAt,
  };
  return {
    targetId,
    objectId,
    kind,
    currentRevision,
    existing: recordState,
    authoritativeReady,
  };
}

/**
 * B-1 / B-3: SOLE persistence function for `host_desired_objects` in the entire codebase.
 * Consumes ONLY `(orm, decision)` — zero `context`, zero `obligationHooks`, zero `patch` or `values`.
 */
function applyDesiredObjectDecisionInTx(
  orm: ReturnType<typeof drizzle>,
  decision: DesiredObjectDecideOutput
): {
  readonly mutated: boolean;
  readonly startedHandoffs: ReadonlyArray<{
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly acquisitionDecisionDigest: string | null;
  }>;
} {
  if (decision.disposition !== 'mutated' || decision.nextObject === null) {
    return { mutated: false, startedHandoffs: [] };
  }
  const next = decision.nextObject;
  const settlementMetaJson = next.settlementMeta ? canonicalJsonText(next.settlementMeta) : null;

  if (decision.persistenceOp === 'insert') {
    runExactChanges(
      1,
      `insert host_desired_objects ${next.objectId}`,
      orm.insert(hostDesiredObjects).values({
        targetId: next.targetId,
        objectId: next.objectId,
        kind: next.kind,
        want: next.want,
        specJson: canonicalJsonText(next.spec),
        specDigest: next.specDigest,
        desiredRevision: next.desiredRevision,
        everContacted: next.contactLevel,
        originEpochId: next.originEpochId.length > 0 ? next.originEpochId : null,
        settlementMetaJson,
        createdAt: next.createdAt,
        updatedAt: next.updatedAt,
        lastObservedEpoch: next.lastObservedEpoch,
        lastObservedSeq: next.lastObservedSeq,
        lastObservedAttempt: next.lastObservedAttempt,
        lastStatusJson: next.lastStatus ? canonicalJsonText(next.lastStatus) : null,
        settledAt: next.settledAt,
        forgottenAt: next.forgottenAt,
        schemaVersion: 1,
      })
    );
    return { mutated: true, startedHandoffs: [] };
  }

  if (decision.persistenceOp !== 'update') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Mutated desired-object decision for ${next.objectId} has invalid persistenceOp (${String(decision.persistenceOp)}).`
    );
  }

  // Write any newly started handoffs into `host_native_handoff_outbox` strictly from `decision.handoffsToStart`.
  const startedHandoffs: Array<{
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly acquisitionDecisionDigest: string | null;
  }> = [];
  for (const handoff of decision.handoffsToStart) {
    upsertNativeHandoffOutboxInTx(orm, {
      targetId: next.targetId,
      objectId: handoff.objectId,
      handoffKind: handoff.handoffKind,
      originalKey: handoff.originalKey,
      resultDigest: handoff.resultDigest,
      projection: { ...handoff.projection },
      observedAt: next.updatedAt,
    });
    startedHandoffs.push({
      objectId: handoff.objectId,
      handoffKind: handoff.handoffKind,
      originalKey: handoff.originalKey,
      resultDigest: handoff.resultDigest,
      acquisitionDecisionDigest: handoff.acquisitionDecisionDigest,
    });
  }

  // B-1 / B-5: Complete outbox rows decided by `decide('complete-handoff')` in the SAME tx.
  for (const completion of decision.handoffsToComplete) {
    runExactChanges(
      1,
      `complete host_native_handoff_outbox ${completion.handoffId}`,
      orm
        .update(hostNativeHandoffOutbox)
        .set({
          state: 'completed',
          completedAt: completion.completedAt,
        })
        .where(
          and(
            eq(hostNativeHandoffOutbox.handoffId, completion.handoffId),
            eq(hostNativeHandoffOutbox.state, 'pending')
          )
        )
    );
  }

  runExactChanges(
    1,
    `update host_desired_objects ${next.objectId}`,
    orm
      .update(hostDesiredObjects)
      .set({
        want: next.want,
        desiredRevision: next.desiredRevision,
        everContacted: next.contactLevel,
        settlementMetaJson,
        lastObservedEpoch: next.lastObservedEpoch ?? null,
        lastObservedSeq: next.lastObservedSeq ?? null,
        lastObservedAttempt: next.lastObservedAttempt ?? null,
        lastStatusJson: next.lastStatus ? canonicalJsonText(next.lastStatus) : null,
        settledAt: next.settledAt,
        forgottenAt: next.forgottenAt,
        updatedAt: next.updatedAt,
      })
      .where(
        and(
          eq(hostDesiredObjects.targetId, next.targetId),
          eq(hostDesiredObjects.objectId, next.objectId)
        )
      )
  );
  return { mutated: true, startedHandoffs };
}

type DesiredBatchEntry =
  | {
      readonly state: DesiredObjectDecisionState;
      readonly admission: ValidatedDesiredAdmission;
      readonly event: Extract<DesiredObjectDecideEvent, { readonly kind: 'admit' }>;
    }
  | {
      readonly state: DesiredObjectDecisionState;
      readonly verifiedHandoff: VerifiedHandoffCompletion;
      readonly event: Extract<DesiredObjectDecideEvent, { readonly kind: 'complete-handoff' }>;
    }
  | {
      readonly state: DesiredObjectDecisionState;
      readonly event: Exclude<
        DesiredObjectDecideEvent,
        { readonly kind: 'admit' | 'complete-handoff' }
      >;
    };

/**
 * B-1: SOLE production driver calling `decideDesiredObjectTransition` and `applyDesiredObjectDecisionInTx`
 * (zero wrapper fan-out, zero second state channel). Computes decisions against the shared pre-batch
 * revision, persists desired/outbox rows strictly via `applyDesiredObjectDecisionInTx(orm, decision)`,
 * and runs decision-emitted step/allocation journal transitions in the same SQLite transaction.
 */
function commitDesiredObjectBatchInTx(
  orm: ReturnType<typeof drizzle>,
  entries: readonly DesiredBatchEntry[],
  obligationHooks: HostDesiredSyncObligationHooks
): ReadonlyArray<{
  readonly entry: DesiredBatchEntry;
  readonly decision: DesiredObjectDecideOutput;
  readonly applied: {
    readonly mutated: boolean;
    readonly coreSettled: boolean;
    readonly startedHandoffs: ReturnType<typeof applyDesiredObjectDecisionInTx>['startedHandoffs'];
  };
}> {
  const results: Array<{
    readonly entry: DesiredBatchEntry;
    readonly decision: DesiredObjectDecideOutput;
    readonly applied: {
      readonly mutated: boolean;
      readonly coreSettled: boolean;
      readonly startedHandoffs: ReturnType<
        typeof applyDesiredObjectDecisionInTx
      >['startedHandoffs'];
    };
  }> = [];
  for (const entry of entries) {
    const decision = decideDesiredObjectTransition(entry.state, entry.event);
    if (decision.disposition === 'refused') {
      const code =
        decision.refusalError?.code === 'spec_digest_mismatch' ||
        decision.refusalError?.code === 'epoch_mismatch'
          ? 'nanohost_object_spec_conflict'
          : 'nanohost_object_protocol_fault';
      throw new NanoHostDesiredObjectsRefusal(
        code,
        decision.refusalError !== null
          ? decision.refusalError.reason
          : 'Desired object transition refused.'
      );
    }
    const baseApplied = applyDesiredObjectDecisionInTx(orm, decision);
    let coreSettled = false;
    if (baseApplied.mutated && decision.nextObject !== null) {
      const next = decision.nextObject;
      for (const transition of decision.stepTransitions) {
        const res = obligationHooks.applyStepTransition({
          objectId: next.objectId,
          targetId: next.targetId,
          kind: next.kind,
          spec: next.spec as Record<string, unknown>,
          meta: next.settlementMeta ? { ...next.settlementMeta } : null,
          transition,
          observer: transition.observer as HostDesiredSyncObserver | null,
          sanitizedStorageResult:
            transition.sanitizedStorageResult !== null
              ? { ...transition.sanitizedStorageResult }
              : null,
          observedAt: next.updatedAt,
        });
        if (res.refusedReason !== null) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            res.refusedReason
          );
        }
        if (res.settled !== true) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Bound Core obligation ${transition.obligationKind} (${transition.obligationId}) could not be settled.`
          );
        }
        coreSettled = true;
      }
      for (const allocation of decision.allocationTransitions) {
        const settledAlloc = obligationHooks.applyAllocationTransition({
          targetId: next.targetId,
          incarnationId: next.objectId,
          transition: allocation,
        });
        if (settledAlloc) {
          coreSettled = true;
        } else if (allocation.nextState !== 'settled-ready') {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Bound Core sandbox allocation ${allocation.createRequestId} could not be closed (${allocation.nextState}).`
          );
        }
      }
    }
    results.push({
      entry,
      decision,
      applied: {
        mutated: baseApplied.mutated,
        coreSettled,
        startedHandoffs: baseApplied.startedHandoffs,
      },
    });
  }
  return results;
}

function normalizeContactLevel(raw: number): 0 | 1 | 2 {
  if (raw === 0 || raw === 1 || raw === 2) return raw;
  throw new NanoHostDesiredObjectsRefusal(
    'nanohost_object_protocol_fault',
    `Retained desired object ever_contacted (${String(raw)}) is outside the FORMAT-02 domain {0, 1, 2}.`
  );
}

function decodeStoredRow(row: typeof hostDesiredObjects.$inferSelect): StoredNanoHostDesiredObject {
  if (row.schemaVersion !== 1) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} has unsupported FORMAT-02 schema_version ${String(row.schemaVersion)}.`
    );
  }
  let parsedSpec: unknown;
  try {
    parsedSpec = JSON.parse(row.specJson);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json is not valid JSON.`
    );
  }
  if (!isPlainRecord(parsedSpec)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json must be a JSON object.`
    );
  }
  const actualSpecDigest = sha256CanonicalJson(parsedSpec);
  if (actualSpecDigest !== row.specDigest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json disagrees with its immutable spec_digest.`
    );
  }
  if (row.kind === 'sandbox') {
    const parsedSandboxSpec = HostSandboxObjectSpecSchema.safeParse(parsedSpec);
    if (!parsedSandboxSpec.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${row.objectId} spec_json failed schema validation.`
      );
    }
    assertSandboxObjectIdentity(row.objectId, parsedSandboxSpec.data);
    if (row.originEpochId !== parsedSandboxSpec.data.originPhysicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${row.objectId} origin_epoch_id disagrees with its digested spec originPhysicalEpoch.`
      );
    }
  }
  const spec = parsedSpec;
  const settlementMeta = parseStoredSettlementMetaJson(row.objectId, row.settlementMetaJson);
  const lastStatus = parseStoredLastStatusJson(row.objectId, row.lastStatusJson);
  const contactLevel = normalizeContactLevel(row.everContacted);
  return {
    targetId: row.targetId,
    objectId: row.objectId,
    kind: row.kind,
    want: row.want,
    spec,
    specDigest: row.specDigest,
    desiredRevision: row.desiredRevision,
    everContacted: contactLevel >= 1,
    contactLevel,
    hostReported: contactLevel === 2,
    originEpochId: row.originEpochId,
    settlementMeta,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastObservedEpoch: row.lastObservedEpoch,
    lastObservedSeq: row.lastObservedSeq,
    lastObservedAttempt: row.lastObservedAttempt,
    lastStatus,
    settledAt: row.settledAt,
    forgottenAt: row.forgottenAt,
  };
}

function toDesiredObject(record: StoredNanoHostDesiredObject): HostDesiredObject {
  return HostDesiredObjectSchema.parse({
    id: record.objectId,
    kind: record.kind,
    want: record.want,
    spec: record.spec,
  });
}

function assertBoundedDesiredSnapshot(objects: readonly HostDesiredObject[]): void {
  if (objects.length > NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_set_bound_exceeded',
      `Host desired object count (${objects.length}) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`
    );
  }
  const probeBytes = Buffer.byteLength(
    canonicalJsonText({
      schemaVersion: 1,
      session: {
        physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000000',
        connectionGeneration: 9007199254740991,
      },
      revision: 9007199254740991,
      objects,
    }),
    'utf8'
  );
  if (probeBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_set_bound_exceeded',
      `Host desired snapshot size (${probeBytes} bytes) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes).`
    );
  }
}

/** Reads the durable active desired set for one target from `core.sqlite` in one atomic SQL query. */
/** A-1: Selects ONLY the last accepted Host Sync coordinates from `host_desired_revisions` without decoding active objects. */
export function readNanoHostLastSync(
  sqlite: Database.Database,
  targetId: string
): StoredHostDesiredSyncCoordinates | null {
  const orm = drizzle(sqlite);
  const revRow = orm
    .select({
      lastSyncEpoch: hostDesiredRevisions.lastSyncEpoch,
      lastSyncGeneration: hostDesiredRevisions.lastSyncGeneration,
      lastSyncSeq: hostDesiredRevisions.lastSyncSeq,
      lastSyncDigest: hostDesiredRevisions.lastSyncDigest,
    })
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  if (
    !revRow ||
    !revRow.lastSyncEpoch ||
    revRow.lastSyncGeneration === null ||
    revRow.lastSyncSeq === null ||
    !revRow.lastSyncDigest
  ) {
    return null;
  }
  return {
    epoch: revRow.lastSyncEpoch,
    generation: revRow.lastSyncGeneration,
    seq: revRow.lastSyncSeq,
    digest: revRow.lastSyncDigest,
  };
}

export function readNanoHostDesiredSet(
  sqlite: Database.Database,
  targetId: string
): {
  readonly revision: number;
  readonly objects: readonly HostDesiredObject[];
  readonly records: readonly StoredNanoHostDesiredObject[];
  readonly lastSync: StoredHostDesiredSyncCoordinates | null;
} {
  const orm = drizzle(sqlite);
  const rows = orm
    .select({
      revision: hostDesiredRevisions.revision,
      lastSyncEpoch: hostDesiredRevisions.lastSyncEpoch,
      lastSyncGeneration: hostDesiredRevisions.lastSyncGeneration,
      lastSyncSeq: hostDesiredRevisions.lastSyncSeq,
      lastSyncDigest: hostDesiredRevisions.lastSyncDigest,
      object: hostDesiredObjects,
    })
    .from(hostDesiredRevisions)
    .leftJoin(
      hostDesiredObjects,
      and(
        eq(hostDesiredObjects.targetId, hostDesiredRevisions.targetId),
        isNull(hostDesiredObjects.forgottenAt)
      )
    )
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .all();
  const first = rows[0];
  const revision = first?.revision ?? 0;
  const lastSync: StoredHostDesiredSyncCoordinates | null = first
    ? {
        epoch: first.lastSyncEpoch,
        generation: first.lastSyncGeneration,
        seq: first.lastSyncSeq,
        digest: first.lastSyncDigest,
      }
    : null;
  const records = rows
    .flatMap((entry) => (entry.object ? [decodeStoredRow(entry.object)] : []))
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));
  return {
    revision,
    objects: records.map(toDesiredObject),
    records,
    lastSync,
  };
}

function isValidStoredDesiredObjectRecordShape(value: unknown, expectedTargetId: string): boolean {
  if (!isPlainRecord(value)) return false;
  return (
    value.targetId === expectedTargetId &&
    typeof value.objectId === 'string' &&
    value.objectId.length > 0 &&
    (value.kind === 'image' ||
      value.kind === 'sandbox' ||
      value.kind === 'storage' ||
      value.kind === 'transfer') &&
    (value.want === 'run' || value.want === 'absent' || value.want === 'forget') &&
    isPlainRecord(value.spec) &&
    typeof value.specDigest === 'string' &&
    value.specDigest.length > 0 &&
    typeof value.desiredRevision === 'number' &&
    Number.isSafeInteger(value.desiredRevision) &&
    value.desiredRevision >= 0 &&
    (value.contactLevel === 0 || value.contactLevel === 1 || value.contactLevel === 2) &&
    typeof value.everContacted === 'boolean' &&
    typeof value.hostReported === 'boolean' &&
    typeof value.createdAt === 'string' &&
    value.createdAt.length > 0 &&
    typeof value.updatedAt === 'string' &&
    value.updatedAt.length > 0
  );
}

/**
 * Validates that a persisted worker cursor `replyJson` carries a complete, structurally valid
 * `apply-sync` reply matching the cursor's coordinates (B-F1). A truncated or partial JSON payload
 * can never satisfy cursor replay.
 */
function parseCompleteApplySyncCursorReply(
  replyJson: string,
  expectedTargetId: string,
  cursor: DesiredWorkerSyncCursor
): Extract<ControlNanoHostDesiredObjectsResult, { readonly kind: 'apply-sync' }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(replyJson);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host Sync worker cursor replyJson is unreadable.'
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.kind !== 'apply-sync' ||
    typeof parsed.revision !== 'number' ||
    !Number.isSafeInteger(parsed.revision) ||
    parsed.revision < 0 ||
    !Array.isArray(parsed.objects) ||
    !Array.isArray(parsed.records) ||
    !Array.isArray(parsed.observedUpdates) ||
    !Array.isArray(parsed.untrackedObjects) ||
    !Array.isArray(parsed.coreSettledObjectIds) ||
    !isPlainRecord(parsed.lastSync)
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host Sync worker cursor replyJson is incomplete or corrupt.'
    );
  }
  const lastSync = parsed.lastSync;
  if (
    lastSync.epoch !== cursor.epoch ||
    lastSync.generation !== cursor.generation ||
    lastSync.seq !== cursor.seq ||
    lastSync.digest !== cursor.digest
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host Sync worker cursor replyJson lastSync coordinates disagree with the cursor.'
    );
  }
  for (const obj of parsed.objects) {
    if (!HostDesiredObjectSchema.safeParse(obj).success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson contains an invalid desired object.'
      );
    }
  }
  for (const rec of parsed.records) {
    if (!isValidStoredDesiredObjectRecordShape(rec, expectedTargetId)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson contains an invalid stored object record.'
      );
    }
  }
  for (const update of parsed.observedUpdates) {
    if (
      !isPlainRecord(update) ||
      !isValidStoredDesiredObjectRecordShape(update.record, expectedTargetId) ||
      !HostObjectStatusSchema.safeParse(update.status).success ||
      typeof update.wasSettled !== 'boolean'
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson contains an invalid observedUpdate entry.'
      );
    }
  }
  for (const untracked of parsed.untrackedObjects) {
    if (!HostObjectStatusSchema.safeParse(untracked).success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson contains an invalid untrackedObject entry.'
      );
    }
  }
  for (const id of parsed.coreSettledObjectIds) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson contains an invalid coreSettledObjectId.'
      );
    }
  }
  if (parsed.pendingNativeHandoffs !== undefined) {
    if (!Array.isArray(parsed.pendingNativeHandoffs)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson pendingNativeHandoffs is invalid.'
      );
    }
    for (const h of parsed.pendingNativeHandoffs) {
      if (
        !isPlainRecord(h) ||
        typeof h.objectId !== 'string' ||
        h.objectId.length === 0 ||
        (h.handoffKind !== 'image-prepared' &&
          h.handoffKind !== 'sandbox-runtime' &&
          h.handoffKind !== 'storage-binding') ||
        typeof h.originalKey !== 'string' ||
        h.originalKey.length === 0 ||
        typeof h.resultDigest !== 'string' ||
        h.resultDigest.length === 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_sync_rejected',
          'Host Sync worker cursor replyJson contains an invalid pendingNativeHandoff entry.'
        );
      }
    }
  }
  if (parsed.perObjectRefusals !== undefined) {
    if (!Array.isArray(parsed.perObjectRefusals)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor replyJson perObjectRefusals is invalid.'
      );
    }
    for (const r of parsed.perObjectRefusals) {
      if (
        !isPlainRecord(r) ||
        typeof r.objectId !== 'string' ||
        r.objectId.length === 0 ||
        typeof r.seq !== 'number' ||
        !Number.isSafeInteger(r.seq) ||
        (r.disposition !== 'non-proof' && r.disposition !== 'contradictory-final') ||
        typeof r.reason !== 'string' ||
        r.reason.length === 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_sync_rejected',
          'Host Sync worker cursor replyJson contains an invalid perObjectRefusal entry.'
        );
      }
    }
  }
  return parsed as Extract<ControlNanoHostDesiredObjectsResult, { readonly kind: 'apply-sync' }>;
}

function isCompleteAuthoritativeReadyContext(
  value: DesiredAuthoritativeReadyContext | null | undefined
): value is DesiredAuthoritativeReadyContext {
  return (
    value !== null &&
    value !== undefined &&
    typeof value.targetId === 'string' &&
    value.targetId.length > 0 &&
    typeof value.deploymentId === 'string' &&
    value.deploymentId.length > 0 &&
    typeof value.identityId === 'string' &&
    value.identityId.length > 0 &&
    typeof value.physicalEpoch === 'string' &&
    value.physicalEpoch.length > 0 &&
    typeof value.connectionGeneration === 'number' &&
    Number.isSafeInteger(value.connectionGeneration) &&
    value.connectionGeneration >= 1 &&
    typeof value.receiptStoreId === 'string' &&
    value.receiptStoreId.length > 0 &&
    typeof value.connectionId === 'string' &&
    value.connectionId.length > 0
  );
}

/**
 * B-F8: Validates that `apply-sync` carries complete, matching authoritative Ready and pinned
 * Ready facts, and that both `inventory.session` and `observer` agree with the current Ready
 * session BEFORE any decision, emission, or exposure write.
 */
function assertCompleteMatchingAuthoritativeReadyForSync(input: {
  readonly targetId: string;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly pinnedReady: DesiredAuthoritativeReadyContext | null;
  readonly session: {
    readonly physicalEpoch: string;
    readonly connectionGeneration: number;
    readonly receiptStoreId: string;
  };
  readonly observer:
    | {
        readonly identityId: string;
        readonly deploymentId: string;
        readonly receiptStoreId: string;
      }
    | undefined;
}): DesiredAuthoritativeReadyContext {
  const { targetId, authoritativeReady, pinnedReady, session, observer } = input;
  if (!isCompleteAuthoritativeReadyContext(authoritativeReady)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Host Sync for ${targetId} requires complete authoritative Ready facts.`
    );
  }
  if (!isCompleteAuthoritativeReadyContext(pinnedReady)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Host Sync for ${targetId} requires a complete pinned Ready context.`
    );
  }
  if (
    authoritativeReady.targetId !== targetId ||
    pinnedReady.targetId !== targetId ||
    authoritativeReady.deploymentId !== pinnedReady.deploymentId ||
    authoritativeReady.identityId !== pinnedReady.identityId ||
    authoritativeReady.physicalEpoch !== pinnedReady.physicalEpoch ||
    authoritativeReady.connectionGeneration !== pinnedReady.connectionGeneration ||
    authoritativeReady.receiptStoreId !== pinnedReady.receiptStoreId ||
    authoritativeReady.connectionId !== pinnedReady.connectionId
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Host Sync pinned Ready disagrees with the current authoritative Ready session for ${targetId}.`
    );
  }
  if (
    session.physicalEpoch !== authoritativeReady.physicalEpoch ||
    session.connectionGeneration !== authoritativeReady.connectionGeneration ||
    session.receiptStoreId !== authoritativeReady.receiptStoreId
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Host Sync inventory session disagrees with the current authoritative Ready session for ${targetId}.`
    );
  }
  if (
    observer !== undefined &&
    (observer.identityId !== authoritativeReady.identityId ||
      observer.deploymentId !== authoritativeReady.deploymentId ||
      observer.receiptStoreId !== authoritativeReady.receiptStoreId)
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Host Sync observer identity disagrees with the current authoritative Ready session for ${targetId}.`
    );
  }
  return authoritativeReady;
}

function readDurableMaxSentRevision(orm: ReturnType<typeof drizzle>, targetId: string): number {
  const rows = orm
    .select({ settlementMetaJson: hostDesiredObjects.settlementMetaJson })
    .from(hostDesiredObjects)
    .where(eq(hostDesiredObjects.targetId, targetId))
    .all();
  let maxSent = 0;
  for (const row of rows) {
    const rev = readLastSentRevision(row.settlementMetaJson);
    if (rev !== null && rev > maxSent) {
      maxSent = rev;
    }
  }
  return maxSent;
}

/**
 * Shared Sync envelope validator (S4/S9/B01) used by both read-worker preflight and in-tx `apply-sync`.
 * Verifies monotonic generation/seq, exact canonical digest on repeated seq, appliedRevision bound,
 * duplicate object IDs, active-object completeness, and observer receiptStoreId before any side effect.
 */
function validateHostObjectSyncEnvelope(input: {
  readonly currentRevision: number;
  readonly cursorSentRevision: number | null;
  readonly durableMaxSentRevision: number;
  readonly lastSync: StoredHostDesiredSyncCoordinates | null;
  readonly activeObjects: ReadonlyArray<{
    readonly objectId: string;
    readonly want: 'run' | 'absent' | 'forget';
    readonly desiredRevision: number;
    readonly settlementMetaJson: string | null;
  }>;
  readonly inventory: z.output<typeof HostObjectInventorySchema>;
  /** Authenticated observer receiptStoreId; `null` = unauthenticated/absent. */
  readonly observerReceiptStoreId: string | null;
}): {
  readonly syncDigest: string;
  readonly reportedById: Map<string, HostObjectStatus>;
} {
  const {
    currentRevision,
    cursorSentRevision,
    durableMaxSentRevision,
    lastSync,
    activeObjects,
    inventory,
    observerReceiptStoreId,
  } = input;
  const syncDigest = sha256CanonicalJson(inventory);
  if (
    lastSync &&
    lastSync.generation !== null &&
    inventory.session.connectionGeneration < lastSync.generation
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host inventory carries a stale connection generation.'
    );
  }
  if (
    lastSync &&
    lastSync.epoch === inventory.session.physicalEpoch &&
    lastSync.generation === inventory.session.connectionGeneration &&
    lastSync.seq !== null
  ) {
    if (inventory.seq < lastSync.seq) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory sequence regressed within the current session.'
      );
    }
    if (inventory.seq === lastSync.seq && lastSync.digest !== syncDigest) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory repeated a sequence number with different content.'
      );
    }
  }
  if (inventory.appliedRevision > currentRevision) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host inventory claims an applied desired revision newer than Core.'
    );
  }
  if ((lastSync === null || lastSync.seq === null) && inventory.appliedRevision > 0) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host inventory claims an applied desired revision before Core committed any Sync reply.'
    );
  }
  if (cursorSentRevision !== null && inventory.appliedRevision > cursorSentRevision) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Host inventory claims appliedRevision ${inventory.appliedRevision} above Core's last sent revision ${cursorSentRevision}.`
    );
  }
  if (inventory.appliedRevision > durableMaxSentRevision) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Host inventory claims appliedRevision ${inventory.appliedRevision} above Core's highest durably sent revision ${durableMaxSentRevision}.`
    );
  }
  const reportedById = new Map<string, HostObjectStatus>();
  for (const status of inventory.objects) {
    if (reportedById.has(status.id)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory reported duplicate status entries for object ${status.id}.`
      );
    }
    reportedById.set(status.id, status);
  }
  for (const row of activeObjects) {
    const lastSentRevision = readLastSentRevision(row.settlementMetaJson);
    if (
      row.desiredRevision <= inventory.appliedRevision &&
      (lastSentRevision === null || lastSentRevision < row.desiredRevision)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory claimed appliedRevision ${inventory.appliedRevision} covering unsent revision ${row.desiredRevision} of object ${row.objectId}.`
      );
    }
    const forgetSentRevision = readForgetSentRevision(row.settlementMetaJson);
    const forgetWasSent =
      row.want === 'forget' &&
      forgetSentRevision !== null &&
      forgetSentRevision >= row.desiredRevision &&
      forgetSentRevision <= inventory.appliedRevision;
    if (
      !forgetWasSent &&
      row.desiredRevision <= inventory.appliedRevision &&
      !reportedById.has(row.objectId)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory claimed appliedRevision ${inventory.appliedRevision} but omitted desired object ${row.objectId}.`
      );
    }
  }
  if (
    observerReceiptStoreId !== null &&
    observerReceiptStoreId !== inventory.session.receiptStoreId
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host inventory receiptStoreId conflicts with the authenticated observer.'
    );
  }
  return { syncDigest, reportedById };
}

/**
 * Single S6 retained `exact_stop` coverage predicate (B16) used by Core idle-delete admission,
 * `stopSandboxObject`, `withdrawSandboxObject`, and `recoverSandboxObject`.
 */
/** Reads one durable desired object record by exact primary key from `core.sqlite`, including forgotten history. */
export function readNanoHostDesiredObject(
  sqlite: Database.Database,
  targetId: string,
  objectId: string
): StoredNanoHostDesiredObject | null {
  const orm = drizzle(sqlite);
  const row = orm
    .select()
    .from(hostDesiredObjects)
    .where(
      and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, objectId))
    )
    .get();
  return row ? decodeStoredRow(row) : null;
}

/** Reads and verifies one durable content-addressed object blob from `core.sqlite` (FORMAT-03). */
export function readNanoHostObjectBlob(
  sqlite: Database.Database,
  digest: string
): { readonly digest: string; readonly byteLength: number; readonly body: Buffer } | null {
  const orm = drizzle(sqlite);
  const row = orm.select().from(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest)).get();
  if (!row) return null;
  const body = Buffer.from(row.contentBase64, 'base64');
  if (body.byteLength !== row.byteLength || `sha256:${sha256Hex(body)}` !== row.digest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Durable object blob ${digest} failed integrity verification.`
    );
  }
  return { digest: row.digest, byteLength: row.byteLength, body };
}

/** Stored outbox row projected for fail-closed Native receiver verification and internal pump completion (R8, S4). */
interface StoredHostNativeHandoffOutboxRow {
  readonly handoffId: string;
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly projection: Record<string, unknown>;
  readonly state: 'pending' | 'completed';
  readonly createdAt: string;
  readonly completedAt: string | null;
}

function makeNativeHandoffId(
  targetId: string,
  objectId: string,
  handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding'
): string {
  return `${targetId}:${objectId}:${handoffKind}`;
}

/** Reads one committed `host_native_handoff_outbox` row by `(targetId, objectId, handoffKind)` (Rule d owner). */
export function readHostNativeHandoffOutboxRow(
  sqlite: Database.Database,
  targetId: string,
  objectId: string,
  handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding'
): StoredHostNativeHandoffOutboxRow | null {
  const orm = drizzle(sqlite);
  const exists = orm.get(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_native_handoff_outbox'`
  );
  if (exists === undefined) return null;
  const row = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(
      eq(hostNativeHandoffOutbox.handoffId, makeNativeHandoffId(targetId, objectId, handoffKind))
    )
    .get();
  if (!row) return null;
  let projection: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.projectionJson) as unknown;
    if (!isPlainRecord(parsed)) return null;
    projection = parsed;
  } catch {
    return null;
  }
  return {
    handoffId: row.handoffId,
    targetId: row.targetId,
    objectId: row.objectId,
    handoffKind: row.handoffKind,
    originalKey: row.originalKey,
    resultDigest: row.resultDigest,
    projection,
    state: row.state,
    createdAt: row.createdAt,
    completedAt: row.completedAt ?? null,
  };
}

function upsertNativeHandoffOutboxInTx(
  orm: ReturnType<typeof drizzle>,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly projection: Record<string, unknown>;
    readonly observedAt: string;
  }
): void {
  const handoffId = makeNativeHandoffId(input.targetId, input.objectId, input.handoffKind);
  const projectionJson = canonicalJsonText(input.projection);
  const existing = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(eq(hostNativeHandoffOutbox.handoffId, handoffId))
    .get();
  if (existing) {
    if (
      existing.originalKey !== input.originalKey ||
      existing.resultDigest !== input.resultDigest ||
      existing.projectionJson !== projectionJson
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Conflicting Native handoff outbox projection already exists for ${handoffId}.`
      );
    }
    return;
  }
  runExactChanges(
    1,
    `insert host_native_handoff_outbox ${handoffId}`,
    orm.insert(hostNativeHandoffOutbox).values({
      handoffId,
      targetId: input.targetId,
      objectId: input.objectId,
      handoffKind: input.handoffKind,
      originalKey: input.originalKey,
      resultDigest: input.resultDigest,
      projectionJson,
      state: 'pending',
      createdAt: input.observedAt,
      completedAt: null,
    })
  );
}

const IMMUTABLE_SETTLEMENT_META_KEYS = [
  'originalExecutionRef',
  'operation',
  'authoredArtifactId',
  'authoredArtifactVersion',
  'authoredContentDigest',
  'inputDigest',
  'attemptId',
  'createRequestId',
  'incarnationId',
  'deleteRequestId',
  'sandboxBindingRef',
  'originEpochId',
  'requiresNativeImageHandoff',
] as const;

const IMMUTABLE_STAGED_META_KEYS = ['stagedExport', 'stagedCollect'] as const;

const HEX_REQUEST_ID_RE = /^[0-9a-f]{64}$/;

function stripUndefinedEntries(
  input: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!input) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function validateStagedTransferMetaEntry(
  key: 'stagedExport' | 'stagedCollect',
  value: unknown
): void {
  if (!isPlainRecord(value)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Desired object ${key} metadata must be an object with a valid sha256 digest.`
    );
  }
  if (typeof value.stagingPath !== 'string' || value.stagingPath.length === 0) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Desired object ${key} metadata is missing stagingPath.`
    );
  }
  if (typeof value.sha256 !== 'string' || !SHA256_DIGEST_RE.test(value.sha256)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Desired object ${key} metadata must carry a valid sha256 digest.`
    );
  }
  if (
    typeof value.byteLength !== 'number' ||
    !Number.isSafeInteger(value.byteLength) ||
    value.byteLength < 0
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Desired object ${key} metadata must carry a valid non-negative integer byteLength.`
    );
  }
}

/**
 * Shared S4/S5 per-kind admission validator invoked by Core desired-object writes and serving routes.
 * Rejects any input that a status receiver would later refuse (short image build/acquire IDs,
 * invalid/mismatched Sandbox identity or origin Epoch, unprovable physical Epoch [B08],
 * idleDeleteReceiptRequired without an open Core idle-delete occurrence [B06], invalid staged transfer metadata).
 */
const RESERVED_INTERNAL_SETTLEMENT_META_KEYS = [
  'appliedAdvanceKeys',
  'pendingNativeHandoff',
  'completedNativeHandoff',
  'refusedEvidence',
  'retainedExactStopProof',
  'decidedStepOutcome',
  'releaseProved',
  'forgetSentRevision',
  'lastSentRevision',
] as const;

function readForgetSentRevision(settlementMetaJson: string | null): number | null {
  if (!settlementMetaJson) return null;
  try {
    const parsed = JSON.parse(settlementMetaJson) as Record<string, unknown>;
    return typeof parsed.forgetSentRevision === 'number' &&
      Number.isInteger(parsed.forgetSentRevision)
      ? parsed.forgetSentRevision
      : null;
  } catch {
    return null;
  }
}

function readLastSentRevision(settlementMetaJson: string | null): number | null {
  if (!settlementMetaJson) return null;
  try {
    const parsed = JSON.parse(settlementMetaJson) as Record<string, unknown>;
    return typeof parsed.lastSentRevision === 'number' && Number.isInteger(parsed.lastSentRevision)
      ? parsed.lastSentRevision
      : null;
  } catch {
    return null;
  }
}

const PREPARED_IMAGE_META_KEYS = [
  'operation',
  'authoredArtifactId',
  'authoredArtifactVersion',
  'authoredContentDigest',
  'inputDigest',
  'requiresNativeImageHandoff',
] as const;

function hasAnyPreparedImageMetaKey(meta: Record<string, unknown> | null): boolean {
  if (!meta) return false;
  return PREPARED_IMAGE_META_KEYS.some(
    (key) => Object.hasOwn(meta, key) && meta[key] !== undefined
  );
}

function assertNoReservedInternalSettlementMeta(
  meta: Record<string, unknown> | null | undefined
): void {
  if (!meta) return;
  for (const key of RESERVED_INTERNAL_SETTLEMENT_META_KEYS) {
    if (Object.hasOwn(meta, key) && meta[key] !== undefined) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Caller settlement metadata cannot set reserved internal key (${key}).`
      );
    }
  }
}

const STAGE_ALLOWED_META_KEYS: ReadonlySet<string> = new Set(['stagedExport', 'stagedCollect']);
const SANDBOX_WITHDRAW_ALLOWED_META_KEYS: ReadonlySet<string> = new Set([
  'stopMode',
  'idleDeleteReceiptRequired',
  'bridgeCloseObligationRegistered',
  'deleteObligationRegistered',
  'deleteRequestId',
]);

function validateNonImmutableMetaPatch(
  existingJson: string | null,
  patch: Record<string, unknown> | null | undefined,
  existingKind: HostDesiredObject['kind'],
  targetWant: 'run' | 'absent' | 'forget'
): { readonly cleanedPatch: Record<string, unknown> | null; readonly changed: boolean } {
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  if (!patch) {
    return {
      cleanedPatch: null,
      changed: false,
    };
  }
  assertNoReservedInternalSettlementMeta(patch);
  const cleanedPatch = stripUndefinedEntries(patch);
  if (!cleanedPatch) {
    return {
      cleanedPatch: null,
      changed: false,
    };
  }
  for (const key of IMMUTABLE_SETTLEMENT_META_KEYS) {
    if (Object.hasOwn(cleanedPatch, key)) {
      if (base[key] === undefined) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object identity key (${key}) can only be bound at initial admission.`
        );
      }
      if (
        cleanedPatch[key] === null ||
        canonicalJsonText(base[key]) !== canonicalJsonText(cleanedPatch[key])
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object original operation identity (${key}) is immutable and cannot be rewritten.`
        );
      }
    }
  }
  for (const key of PREPARED_IMAGE_META_KEYS) {
    if (Object.hasOwn(cleanedPatch, key)) {
      if (base[key] === undefined) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object prepared-image identity key (${key}) can only be bound at initial admission.`
        );
      }
      if (canonicalJsonText(base[key]) !== canonicalJsonText(cleanedPatch[key])) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object prepared-image identity key (${key}) is immutable and cannot be rewritten.`
        );
      }
    }
  }
  for (const stagedKey of IMMUTABLE_STAGED_META_KEYS) {
    if (Object.hasOwn(cleanedPatch, stagedKey)) {
      validateStagedTransferMetaEntry(stagedKey, cleanedPatch[stagedKey]);
      if (
        base[stagedKey] !== undefined &&
        canonicalJsonText(base[stagedKey]) !== canonicalJsonText(cleanedPatch[stagedKey])
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${stagedKey} metadata is immutable and cannot drop or change its digest.`
        );
      }
    }
  }
  if (
    base.idleDeleteReceiptRequired === true &&
    Object.hasOwn(cleanedPatch, 'idleDeleteReceiptRequired') &&
    cleanedPatch.idleDeleteReceiptRequired !== true
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      'Desired object idleDeleteReceiptRequired obligation cannot be cleared.'
    );
  }
  if (
    base.retirementInspection === true &&
    Object.hasOwn(cleanedPatch, 'retirementInspection') &&
    cleanedPatch.retirementInspection !== true
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      'Desired object retirementInspection obligation cannot be cleared.'
    );
  }
  // B-F8: Closed allow-list for adding or changing metadata on an existing row.
  for (const [key, value] of Object.entries(cleanedPatch)) {
    const unchanged =
      base[key] !== undefined && canonicalJsonText(base[key]) === canonicalJsonText(value);
    if (unchanged) continue;
    if (targetWant === 'run') {
      if (existingKind !== 'transfer' || !STAGE_ALLOWED_META_KEYS.has(key)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${existingKind} Run update cannot add or change metadata key (${key}).`
        );
      }
    } else if (targetWant === 'absent') {
      if (existingKind !== 'sandbox' || !SANDBOX_WITHDRAW_ALLOWED_META_KEYS.has(key)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${existingKind} withdrawal cannot add or change metadata key (${key}).`
        );
      }
    } else {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Desired object ${existingKind} Forget update cannot add or change metadata key (${key}).`
      );
    }
  }
  const merged = { ...base, ...cleanedPatch };
  const mergedJson = canonicalJsonText(merged);
  const changed = existingJson === null || mergedJson !== existingJson;
  return { cleanedPatch, changed };
}

/**
 * B-4 (Ruling 5 / R10 amended): Single branded admission validator for BOTH exchange and typed journal paths.
 * Validates full prepared-image identity via `WorkerImageSettlementIdentitySchema`, resolves every
 * `originalExecutionRef` against `control_executions` + `control_execution_steps`, refuses any
 * `originalExecutionRef` on `image.build`, verifies `host_object_blobs` for `image.build`, and
 * unifies Sandbox allocation admission. Mints the private `ValidatedDesiredAdmission` brand.
 */
function validateHostDesiredObjectAdmission(input: {
  readonly orm: ReturnType<typeof drizzle>;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  /** Caller-supplied settlement metadata; `null` = none. */
  readonly settlementMeta: Record<string, unknown> | null;
  /** Caller-supplied origin physical Epoch; `null` = none. */
  readonly originEpochId: string | null;
  /** Inline content-addressed object blob; `null` = none. */
  readonly blob: z.infer<typeof ControlHostObjectBlobSchema> | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
  readonly observedAt: string;
  readonly requireAllocationAttempt: boolean;
}): ValidatedDesiredAdmission {
  const { orm, targetId, object, originEpochId, blob, obligationHooks, observedAt } = input;
  let cleanedMeta = stripUndefinedEntries(input.settlementMeta);
  assertNoReservedInternalSettlementMeta(cleanedMeta);
  const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(targetId);
  const specJson = canonicalJsonText(object.spec);
  const specDigest = sha256CanonicalJson(object.spec);

  if (object.kind === 'sandbox') {
    const parsedSandboxSpec = HostSandboxObjectSpecSchema.safeParse(object.spec);
    if (!parsedSandboxSpec.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Sandbox desired object ${object.id} has an invalid Sandbox spec.`
      );
    }
    assertSandboxObjectIdentity(object.id, parsedSandboxSpec.data);
    if (!isEntityId('hepoch', parsedSandboxSpec.data.originPhysicalEpoch)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Sandbox desired object ${object.id} has an invalid originPhysicalEpoch.`
      );
    }
    if (originEpochId !== null && originEpochId !== parsedSandboxSpec.data.originPhysicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Sandbox desired object ${object.id} originEpochId conflicts with spec.originPhysicalEpoch.`
      );
    }
    if (object.want === 'run') {
      if (
        authoritativeReady === null ||
        parsedSandboxSpec.data.originPhysicalEpoch !== authoritativeReady.physicalEpoch
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Sandbox desired object ${object.id} originPhysicalEpoch (${parsedSandboxSpec.data.originPhysicalEpoch}) does not match the authoritative Ready Epoch.`
        );
      }
    }
    const initialObligations: DesiredBoundObligation[] = [];
    if (cleanedMeta?.idleDeleteReceiptRequired === true) {
      const hasOpen =
        obligationHooks.hasOpenIdleDeleteObligation(parsedSandboxSpec.data.deleteRequestId, {
          targetId,
          incarnationId: object.id,
          sandboxBindingRef: parsedSandboxSpec.data.sandboxBindingRef,
          attemptId: parsedSandboxSpec.data.attemptId,
        }) === true;
      if (!hasOpen) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${object.id} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
        );
      }
      initialObligations.push({
        kind: 'idle-delete',
        obligationId: `idle-cleanup:${parsedSandboxSpec.data.deleteRequestId}`,
        occurrenceId: parsedSandboxSpec.data.deleteRequestId,
        open: true,
        receiptRequired: true,
      });
    }
    const hasCallerOriginalRef =
      cleanedMeta?.originalExecutionRef !== undefined && cleanedMeta?.originalExecutionRef !== null;
    const hasAttempt =
      obligationHooks.hasSchedulerExecutionAttempt(parsedSandboxSpec.data.attemptId) === true;
    if (input.requireAllocationAttempt || hasCallerOriginalRef) {
      if (!hasAttempt) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Core Sandbox allocation ${parsedSandboxSpec.data.createRequestId} requires an existing scheduler execution attempt (${parsedSandboxSpec.data.attemptId}).`
        );
      }
    }
    let sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null = null;
    let admitAllocation = false;
    if (object.want === 'run' && hasAttempt) {
      const expectedExecutionId = `sandbox-allocation:${parsedSandboxSpec.data.createRequestId}`;
      const expectedStepId = `admit:${parsedSandboxSpec.data.incarnationId}`;
      const callerRef = isPlainRecord(cleanedMeta?.originalExecutionRef)
        ? cleanedMeta.originalExecutionRef
        : null;
      if (
        callerRef !== null &&
        (callerRef.executionId !== expectedExecutionId || callerRef.stepId !== expectedStepId)
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Caller metadata originalExecutionRef cannot override Turn Sandbox allocation ${expectedExecutionId}.`
        );
      }
      sandboxAllocation = obligationHooks.admitSandboxAllocation({
        targetId,
        spec: parsedSandboxSpec.data,
        observedAt,
      });
      admitAllocation = true;
      cleanedMeta = {
        ...(cleanedMeta ?? {}),
        originalExecutionRef: {
          executionId: sandboxAllocation.executionId,
          stepId: sandboxAllocation.stepId,
        },
        attemptId: parsedSandboxSpec.data.attemptId,
        createRequestId: parsedSandboxSpec.data.createRequestId,
      };
    } else if (hasCallerOriginalRef) {
      const resolved = obligationHooks.resolveExecutionStepBinding({
        kind: 'sandbox.allocate',
        targetId,
        objectId: object.id,
        meta: cleanedMeta,
        requireOpen: false,
        expectedCreateRequestId: parsedSandboxSpec.data.createRequestId,
      });
      if (resolved.kind !== 'bound') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          resolved.kind === 'invalid'
            ? resolved.reason
            : `Sandbox desired object ${object.id} originalExecutionRef is invalid.`
        );
      }
      admitAllocation = resolved.rootPhase !== 'closed' && resolved.stepState === 'intent';
    }
    const resolvedEpoch = parsedSandboxSpec.data.originPhysicalEpoch;
    return {
      [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
      targetId,
      object,
      specJson,
      specDigest,
      resolvedOriginEpochId: resolvedEpoch,
      authoritativeReady,
      cleanedMeta,
      requiresPreparedImageHandoff: false,
      sandboxAllocation,
      initialObligations,
      admitAllocation,
    };
  }

  if (object.kind === 'image') {
    const spec = object.spec as {
      readonly operation?: unknown;
      readonly imageReference?: unknown;
      readonly dockerfileDigest?: unknown;
      readonly dockerfileByteLength?: unknown;
    };
    const isBuild = spec.operation === 'build' || cleanedMeta?.operation === 'image.build';
    const hasExecRef =
      cleanedMeta?.originalExecutionRef !== undefined && cleanedMeta?.originalExecutionRef !== null;
    const hasPreparedMeta = hasAnyPreparedImageMetaKey(cleanedMeta);
    let requiresPreparedImageHandoff = false;
    const initialObligations: DesiredBoundObligation[] = [];

    if (isBuild) {
      if (spec.operation !== 'build') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image desired object ${object.id} metadata operation image.build conflicts with spec operation.`,
          400
        );
      }
      if (!HEX_REQUEST_ID_RE.test(object.id)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
      const identityCheck = obligationHooks.validatePreparedImageIdentity(cleanedMeta);
      if (!identityCheck.ok || identityCheck.identity.operation !== 'image.build') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          identityCheck.ok
            ? `Image build desired object ${object.id} requires operation image.build.`
            : identityCheck.reason,
          400
        );
      }
      // B-4: A build has NO Core execution step definition; any originalExecutionRef is refused.
      const stepBinding = obligationHooks.resolveExecutionStepBinding({
        kind: 'image.build',
        targetId,
        objectId: object.id,
        meta: cleanedMeta,
        requireOpen: true,
      });
      if (stepBinding.kind !== 'none') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          stepBinding.kind === 'invalid'
            ? stepBinding.reason
            : `Image build desired object ${object.id} cannot bind an execution step.`,
          400
        );
      }
      // B-4: Verify blob digest/byteLength correspondence and durable readability in host_object_blobs.
      if (
        typeof spec.dockerfileDigest !== 'string' ||
        !SHA256_DIGEST_RE.test(spec.dockerfileDigest) ||
        typeof spec.dockerfileByteLength !== 'number' ||
        !Number.isSafeInteger(spec.dockerfileByteLength) ||
        spec.dockerfileByteLength <= 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} has invalid dockerfileDigest or dockerfileByteLength.`,
          400
        );
      }
      if (blob) {
        if (
          blob.digest !== spec.dockerfileDigest ||
          blob.byteLength !== spec.dockerfileByteLength
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} blob disagrees with spec dockerfileDigest/dockerfileByteLength.`,
            400
          );
        }
        storeVerifiedObjectBlob(orm, blob, observedAt);
      }
      const storedBlob = orm
        .select({
          digest: hostObjectBlobs.digest,
          byteLength: hostObjectBlobs.byteLength,
        })
        .from(hostObjectBlobs)
        .where(eq(hostObjectBlobs.digest, spec.dockerfileDigest))
        .get();
      if (!storedBlob || storedBlob.byteLength !== spec.dockerfileByteLength) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} references unreadable or missing dockerfile blob ${spec.dockerfileDigest}.`,
          400
        );
      }
      requiresPreparedImageHandoff = true;
    } else if (hasExecRef || hasPreparedMeta) {
      if (
        spec.operation !== 'acquire' ||
        typeof spec.imageReference !== 'string' ||
        spec.imageReference.length === 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image desired object ${object.id} with spec operation ${String(spec.operation)} cannot carry prepared-image acquire identity or originalExecutionRef.`,
          400
        );
      }
      if (!HEX_REQUEST_ID_RE.test(object.id)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Prepared image acquire ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
      const identityCheck = obligationHooks.validatePreparedImageIdentity(cleanedMeta);
      if (!identityCheck.ok || identityCheck.identity.operation !== 'image.acquire') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          identityCheck.ok
            ? `Prepared image acquire ${object.id} requires operation image.acquire.`
            : identityCheck.reason,
          400
        );
      }
      const stepBinding = obligationHooks.resolveExecutionStepBinding({
        kind: 'image.acquire',
        targetId,
        objectId: object.id,
        meta: cleanedMeta,
        requireOpen: object.want === 'run',
        expectedImageReference: spec.imageReference,
        expectedAuthoritativeReady: authoritativeReady,
      });
      if (hasExecRef) {
        if (stepBinding.kind !== 'bound') {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            stepBinding.kind === 'invalid'
              ? stepBinding.reason
              : `Image acquire ${object.id} originalExecutionRef failed resolution.`,
            400
          );
        }
        if (stepBinding.rootPhase !== 'closed' && stepBinding.stepState === 'intent') {
          initialObligations.push({
            kind: 'image-acquire',
            obligationId: object.id,
            occurrenceId: object.id,
            open: true,
            receiptRequired: false,
          });
        }
      } else if (stepBinding.kind !== 'none') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          stepBinding.kind === 'invalid'
            ? stepBinding.reason
            : `Image acquire ${object.id} cannot omit originalExecutionRef for a bound Core intent.`,
          400
        );
      }
      requiresPreparedImageHandoff = true;
    } else {
      if (spec.operation === 'acquire') {
        const stepBinding = obligationHooks.resolveExecutionStepBinding({
          kind: 'image.acquire',
          targetId,
          objectId: object.id,
          meta: null,
          requireOpen: object.want === 'run',
          expectedImageReference:
            typeof spec.imageReference === 'string' ? spec.imageReference : null,
          expectedAuthoritativeReady: authoritativeReady,
        });
        if (stepBinding.kind !== 'none') {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            stepBinding.kind === 'invalid'
              ? stepBinding.reason
              : `Image acquire ${object.id} cannot bypass a bound Core intent.`,
            400
          );
        }
      }
      if (blob) {
        storeVerifiedObjectBlob(orm, blob, observedAt);
      }
    }

    let resolvedEpoch: string | null = originEpochId;
    if (authoritativeReady !== null) {
      if (originEpochId !== null && originEpochId !== authoritativeReady.physicalEpoch) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Image desired object ${object.id} originEpochId conflicts with the authoritative Ready Epoch.`
        );
      }
      resolvedEpoch = authoritativeReady.physicalEpoch;
    } else if (object.want === 'run') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Image desired object ${object.id} admission requires authoritative Ready facts.`
      );
    } else if (originEpochId !== null && !isEntityId('hepoch', originEpochId)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Image desired object ${object.id} has an invalid originEpochId.`
      );
    }
    return {
      [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
      targetId,
      object,
      specJson,
      specDigest,
      resolvedOriginEpochId: resolvedEpoch,
      authoritativeReady,
      cleanedMeta,
      requiresPreparedImageHandoff,
      sandboxAllocation: null,
      initialObligations,
      admitAllocation: false,
    };
  }

  // transfer / storage
  if (
    cleanedMeta?.originalExecutionRef !== undefined &&
    cleanedMeta?.originalExecutionRef !== null
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired object ${object.kind} ${object.id} cannot bind originalExecutionRef.`
    );
  }
  if (object.kind === 'transfer' && cleanedMeta) {
    for (const key of IMMUTABLE_STAGED_META_KEYS) {
      if (cleanedMeta[key] !== undefined) {
        validateStagedTransferMetaEntry(key, cleanedMeta[key]);
      }
    }
  }
  const initialObligations: DesiredBoundObligation[] = [];
  if (object.kind === 'storage' && obligationHooks) {
    const spec = object.spec as {
      readonly storageRef?: unknown;
      readonly attachmentGeneration?: unknown;
    };
    if (
      obligationHooks.hasOpenRetirementInspectionObligation(object.id, {
        targetId,
        storageRef: typeof spec.storageRef === 'string' ? spec.storageRef : null,
        attachmentGeneration:
          typeof spec.attachmentGeneration === 'number' ? spec.attachmentGeneration : null,
      })
    ) {
      initialObligations.push({
        kind: 'retirement-inspection',
        obligationId: object.id,
        occurrenceId: object.id,
        open: true,
        receiptRequired: true,
      });
    }
  }
  if (blob) {
    storeVerifiedObjectBlob(orm, blob, observedAt);
  }
  let resolvedEpoch: string | null = originEpochId;
  if (authoritativeReady !== null) {
    if (originEpochId !== null && originEpochId !== authoritativeReady.physicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Physical ${object.kind} desired object ${object.id} originEpochId conflicts with the authoritative Ready Epoch.`
      );
    }
    resolvedEpoch = authoritativeReady.physicalEpoch;
  } else if (object.want === 'run') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Physical ${object.kind} desired object ${object.id} admission requires authoritative Ready facts.`
    );
  } else if (originEpochId !== null && !isEntityId('hepoch', originEpochId)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Physical ${object.kind} desired object ${object.id} has an invalid originEpochId.`
    );
  }
  return {
    [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
    targetId,
    object,
    specJson,
    specDigest,
    resolvedOriginEpochId: resolvedEpoch,
    authoritativeReady,
    cleanedMeta,
    requiresPreparedImageHandoff: false,
    sandboxAllocation: null,
    initialObligations,
    admitAllocation: false,
  };
}

function withExactRowRefusal<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ExactRowCountError) {
      throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', error.message);
    }
    throw error;
  }
}

function storeVerifiedObjectBlob(
  orm: ReturnType<typeof drizzle>,
  blob: z.infer<typeof ControlHostObjectBlobSchema>,
  observedAt: string
): void {
  const bytes = Buffer.from(blob.contentBase64, 'base64');
  if (bytes.byteLength !== blob.byteLength || `sha256:${sha256Hex(bytes)}` !== blob.digest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Durable object blob ${blob.digest} digest or byte length disagrees with content.`,
      400
    );
  }
  const existing = orm
    .select({ digest: hostObjectBlobs.digest })
    .from(hostObjectBlobs)
    .where(eq(hostObjectBlobs.digest, blob.digest))
    .get();
  if (existing) return;
  runExactChanges(
    1,
    `insert host_object_blobs ${blob.digest}`,
    orm.insert(hostObjectBlobs).values({
      digest: blob.digest,
      byteLength: blob.byteLength,
      contentBase64: blob.contentBase64,
      createdAt: observedAt,
      schemaVersion: 1,
    })
  );
}

function pruneUnreferencedObjectBlobs(
  orm: ReturnType<typeof drizzle>,
  closedRows: ReadonlyArray<{ readonly specJson: string }>
): void {
  const candidateDigests = new Set<string>();
  for (const row of closedRows) {
    try {
      const spec = JSON.parse(row.specJson) as Record<string, unknown>;
      if (typeof spec.dockerfileDigest === 'string') {
        candidateDigests.add(spec.dockerfileDigest);
      }
    } catch {
      // Ignore malformed JSON on closing row (already validated on decode).
    }
  }
  if (candidateDigests.size === 0) return;
  for (const digest of candidateDigests) {
    const stillReferenced = orm.get(sql`
      SELECT 1 FROM host_desired_objects
      WHERE forgotten_at IS NULL
        AND json_extract(spec_json, '$.dockerfileDigest') = ${digest}
      LIMIT 1
    `);
    if (!stillReferenced) {
      const existingBlob = orm
        .select({ digest: hostObjectBlobs.digest })
        .from(hostObjectBlobs)
        .where(eq(hostObjectBlobs.digest, digest))
        .get();
      if (existingBlob) {
        runExactChanges(
          1,
          `delete host_object_blobs ${digest}`,
          orm.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest))
        );
      }
    }
  }
}

function ensureRevisionRow(
  orm: ReturnType<typeof drizzle>,
  targetId: string,
  observedAt: string
): typeof hostDesiredRevisions.$inferSelect {
  const existing = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  if (existing) return existing;
  runExactChanges(
    1,
    `insert host_desired_revisions ${targetId}`,
    orm.insert(hostDesiredRevisions).values({
      targetId,
      revision: 0,
      lastSyncEpoch: null,
      lastSyncGeneration: null,
      lastSyncSeq: null,
      lastSyncDigest: null,
      updatedAt: observedAt,
      schemaVersion: 1,
    })
  );
  return {
    targetId,
    revision: 0,
    lastSyncEpoch: null,
    lastSyncGeneration: null,
    lastSyncSeq: null,
    lastSyncDigest: null,
    updatedAt: observedAt,
    schemaVersion: 1,
  };
}

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const IdleDeleteExactStopResultSchema = SandboxPhysicalStopResultSchema.options[1].extend({
  proofKind: z.literal('exact'),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// B-4 delete-first: hasPreparedImageSettlementMeta deleted.

function attemptOfStatus(status: HostObjectStatus): number | null {
  return 'attempt' in status ? status.attempt : null;
}

function pickPlainFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host storage object result is invalid.'
    );
  }
  return Object.fromEntries(Object.entries(value).filter(([name]) => fields.includes(name)));
}

const StorageInspectResultSchema = z
  .object({
    storageRef: z.string().min(1),
    state: z.enum([
      'missing',
      'initializing',
      'available',
      'attached',
      'incomplete',
      'unknown',
      'conflicted',
    ]),
    layoutDigest: z.string().min(1).nullable(),
    scopeDigest: z.string().min(1).nullable(),
    attachment: z
      .object({
        generation: z.number().int().positive().safe(),
        sandboxId: z.string().refine((value) => isEntityId('sbxi', value)),
      })
      .nullable(),
    capacity: z
      .object({
        availableBytes: z.number().int().nonnegative().safe(),
        totalBytes: z.number().int().nonnegative().safe(),
      })
      .refine(({ availableBytes, totalBytes }) => availableBytes <= totalBytes),
    targets: z.array(
      z.object({
        target: z.string().min(1),
        volumeRef: z.string().min(1),
        initialized: z.boolean(),
      })
    ),
  })
  .strict();

function isValidCreateStorageEvidence(value: unknown): boolean {
  const validKinds = new Set(['not_touched', 'prior_available', 'detached_available', 'unusable']);
  if (typeof value === 'string') return validKinds.has(value);
  return isPlainRecord(value) && typeof value.kind === 'string' && validKinds.has(value.kind);
}

function assertSandboxObjectIdentity(
  objectId: string,
  spec: {
    readonly incarnationId: string;
    readonly sandboxId: string;
    readonly backendSessionId: string;
  }
): void {
  if (
    !isEntityId('sbxi', objectId) ||
    objectId !== spec.incarnationId ||
    objectId !== spec.sandboxId ||
    objectId !== spec.backendSessionId
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Sandbox desired object ${objectId} must be a valid sbxi entity matching spec incarnationId, sandboxId, and backendSessionId.`
    );
  }
}

function trySanitizeStorageInspectResult(
  raw: Record<string, unknown>
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  try {
    const core = pickPlainFields(raw, [
      'attachment',
      'capacity',
      'layoutDigest',
      'scopeDigest',
      'state',
      'storageRef',
      'targets',
    ]);
    if (core.attachment !== null && core.attachment !== undefined) {
      const attachment = pickPlainFields(core.attachment, ['generation', 'sandboxId']);
      if (!isEntityId('sbxi', attachment.sandboxId)) {
        return {
          ok: false,
          reason: 'NanoHost storage attachment has an invalid Sandbox identity.',
        };
      }
      core.attachment = attachment;
    }
    core.capacity = pickPlainFields(core.capacity, ['availableBytes', 'totalBytes']);
    if (Array.isArray(core.targets)) {
      core.targets = core.targets.map((target) =>
        pickPlainFields(target, ['initialized', 'target', 'volumeRef'])
      );
    }
    const parsed = StorageInspectResultSchema.safeParse(core);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'Host storage inspect result failed schema or capacity validation.',
      };
    }
    return { ok: true, data: parsed.data };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Host storage inspect result is invalid.',
    };
  }
}

// B-1 delete-first: transitionDesiredObjectWithdrawal deleted.

function buildContradictoryFailedStatus(
  status: HostObjectStatus,
  reason: string
): HostObjectStatus {
  return HostObjectStatusSchema.parse({
    id: status.id,
    kind: status.kind,
    phase: 'failed',
    attempt: Math.max(1, attemptOfStatus(status) ?? 1),
    cause: 'contradictory_final',
    residue: 'unknown',
    detail: { reason, refusedPhase: status.phase },
  });
}

interface PreparedSyncReportCheck {
  readonly row: typeof hostDesiredObjects.$inferSelect;
  readonly baseMeta: Record<string, unknown> | null;
  readonly status: HostObjectStatus;
  readonly requiresPreparedImageHandoff: boolean;
  /** Core image settlement decision digest; `null` = not applicable. */
  readonly acquisitionDecisionDigest: string | null;
  readonly awaitsAttachedStorageDelete: boolean;
  /** Sandbox idle-delete receipt digest; `null` = none. */
  readonly sandboxStopHandoffDigest: string | null;
  /** Sandbox idle-delete outbox projection; `null` = none. */
  readonly sandboxStopHandoffProjection: Record<string, unknown> | null;
  /** Sanitized storage.inspect result payload; `null` = not a storage.inspect report. */
  readonly sanitizedStorageResult: Record<string, unknown> | null;
  readonly epochReplacementFenceVerified: boolean;
  readonly operatorFenceAttestationVerified: boolean;
  /** Pre-adjudicated contradictory final fault; `null` = none. */
  readonly contradictoryFinal: {
    readonly reason: string;
    readonly failedCheck: string;
    readonly adjudicatedStatus: HostObjectStatus;
  } | null;
}

/**
 * A9 whole-Sync consumer pre-validation running BEFORE ANY row write:
 * validates kind, exact_stop identity/epoch/writerObservation/receipt schema, image digest,
 * and storage.inspect result across all reported objects so any A9 violation fails the whole Sync 409.
 */
function preValidateSyncReport(
  row: typeof hostDesiredObjects.$inferSelect,
  status: HostObjectStatus,
  inventory: z.output<typeof HostObjectInventorySchema>,
  observer: HostDesiredSyncObserver | null,
  obligationHooks: HostDesiredSyncObligationHooks
): PreparedSyncReportCheck {
  if (row.kind !== status.kind) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
    );
  }
  const baseMeta = row.settlementMetaJson
    ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
    : null;
  const spec = JSON.parse(row.specJson) as Record<string, unknown>;

  let requiresPreparedImageHandoff = false;
  let acquisitionDecisionDigest: string | null = null;
  let awaitsAttachedStorageDelete = false;
  let sandboxStopHandoffDigest: string | null = null;
  let sandboxStopHandoffProjection: Record<string, unknown> | null = null;
  let sanitizedStorageResult: Record<string, unknown> | null = null;
  let epochReplacementFenceVerified = false;
  let operatorFenceAttestationVerified = false;
  let contradictoryFinal: PreparedSyncReportCheck['contradictoryFinal'] = null;

  if (status.phase === 'absent' && status.proof.kind === 'epoch_replacement') {
    epochReplacementFenceVerified =
      observer !== null &&
      obligationHooks.verifyPhysicalEpochReplacementFence({
        deploymentId: observer.deploymentId,
        targetId: row.targetId,
        originPhysicalEpoch: status.proof.originPhysicalEpoch,
        observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
        fenceRef: status.proof.fenceRef,
      }) === true;
  } else if (status.phase === 'absent' && status.proof.kind === 'operator_fence') {
    operatorFenceAttestationVerified =
      observer !== null &&
      obligationHooks.verifyOperatorFenceAttestation({
        deploymentId: observer.deploymentId,
        targetId: row.targetId,
        objectId: row.objectId,
        attestationRef: status.proof.attestationRef,
      }) === true;
  }

  if (row.kind === 'image') {
    const isPrepared =
      spec.operation === 'build' ||
      baseMeta?.requiresNativeImageHandoff === true ||
      (baseMeta !== null && obligationHooks.validatePreparedImageIdentity(baseMeta).ok === true);
    requiresPreparedImageHandoff = isPrepared;
    if (status.phase === 'succeeded') {
      if (
        typeof status.result.digest !== 'string' ||
        !SHA256_DIGEST_RE.test(status.result.digest)
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image desired object ${row.objectId} reported succeeded without a valid sha256 image digest.`
        );
      }
      if (isPrepared && baseMeta) {
        const preparedImage = obligationHooks.prepareImageResultSettlement({
          objectId: row.objectId,
          meta: baseMeta,
          outcome: { kind: 'success', imageDigest: status.result.digest },
          observer,
        });
        acquisitionDecisionDigest =
          preparedImage !== null ? preparedImage.acquisitionDecisionDigest : null;
      }
    } else if (status.phase === 'failed') {
      if (isPrepared && baseMeta) {
        const preparedImage = obligationHooks.prepareImageResultSettlement({
          objectId: row.objectId,
          meta: baseMeta,
          outcome: { kind: 'failure', failureCode: 'effect_failed' },
          observer,
        });
        acquisitionDecisionDigest =
          preparedImage !== null ? preparedImage.acquisitionDecisionDigest : null;
      }
    }
  } else if (row.kind === 'sandbox') {
    const deleteRequestId = typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
    const idleScope = {
      targetId: row.targetId,
      incarnationId: row.objectId,
      sandboxBindingRef: typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : null,
      attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : null,
    };
    const hasOpenIdleDelete = Boolean(
      deleteRequestId && obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, idleScope)
    );
    const idleDeleteRequired = baseMeta?.idleDeleteReceiptRequired === true || hasOpenIdleDelete;
    if (status.phase === 'absent' && status.proof.kind === 'exact_stop') {
      if (
        status.proof.incarnationId !== row.objectId ||
        status.proof.incarnationId !== spec.incarnationId ||
        status.proof.sandboxId !== spec.sandboxId ||
        status.proof.observingPhysicalEpoch !== inventory.session.physicalEpoch ||
        status.proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
        (row.originEpochId !== null && status.proof.originPhysicalEpoch !== row.originEpochId) ||
        status.proof.originPhysicalEpoch !== inventory.session.physicalEpoch
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host Sandbox exact_stop proof (${status.proof.incarnationId}) conflicts with original incarnation or authenticated readiness for ${row.objectId}.`
        );
      }
      const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
      if (
        hasWriterObservation &&
        !SandboxStoppedWriterObservationSchema.safeParse(status.proof.writerObservation).success
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host Sandbox ${row.objectId} exact_stop proof carries an incomplete or invalid writerObservation.`
        );
      }
      if (deleteRequestId === null || !HEX_REQUEST_ID_RE.test(deleteRequestId)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host Sandbox ${row.objectId} exact_stop requires a valid 64-hex deleteRequestId.`
        );
      }
      const receiptResult = {
        requestId: deleteRequestId,
        state: 'deleted',
        proofKind: 'exact',
        sandboxId: status.proof.sandboxId,
        incarnationId: status.proof.incarnationId,
        originPhysicalEpoch: status.proof.originPhysicalEpoch,
        observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
        ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
      };
      if (idleDeleteRequired) {
        const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse(receiptResult);
        if (!parsedReceipt.success) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Host Sandbox ${row.objectId} stop proof failed receipt schema validation.`
          );
        }
        if (hasOpenIdleDelete) {
          sandboxStopHandoffDigest = sha256CanonicalJson(receiptResult);
          sandboxStopHandoffProjection = {
            deleteRequestId,
            receiptResult: parsedReceipt.data,
            observer,
          };
        }
      }
      awaitsAttachedStorageDelete =
        baseMeta?.deleteObligationRegistered === true &&
        !hasOpenIdleDelete &&
        !hasWriterObservation &&
        isPlainRecord(spec.storage);
    } else if (status.phase === 'failed') {
      const detail = status.detail ?? {};
      if (
        detail.failureCode === 'effect_failed' &&
        typeof detail.outcomeDigest === 'string' &&
        detail.storageEvidence !== undefined &&
        !isValidCreateStorageEvidence(detail.storageEvidence)
      ) {
        const reason = `NanoHost Create failure storage evidence for ${row.objectId} is invalid.`;
        contradictoryFinal = {
          reason,
          failedCheck: 'sandbox.detail.storageEvidence',
          adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
        };
      }
    }
  } else if (row.kind === 'storage') {
    if (status.phase === 'succeeded' && spec.operation === 'inspect') {
      const sanitized = trySanitizeStorageInspectResult(status.result);
      if (!sanitized.ok) {
        throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', sanitized.reason);
      }
      sanitizedStorageResult = { ...sanitized.data };
      const storageScope = {
        targetId: row.targetId,
        storageRef: typeof spec.storageRef === 'string' ? spec.storageRef : null,
        attachmentGeneration:
          typeof spec.attachmentGeneration === 'number' ? spec.attachmentGeneration : null,
      };
      const hasOpenRetirement =
        obligationHooks.hasOpenRetirementInspectionObligation(row.objectId, storageScope) === true;
      if (hasOpenRetirement) {
        const prepared = obligationHooks.prepareRetirementInspectionSettlement({
          requestId: row.objectId,
          result: sanitized.data,
          observer,
        });
        if (prepared && typeof prepared === 'object' && 'refused' in prepared) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            prepared.reason
          );
        }
      }
    }
  } else if (row.kind === 'transfer') {
    if (status.phase === 'succeeded') {
      if (spec.operation === 'export' && status.result.state === 'exported') {
        const staged = baseMeta?.stagedExport as
          | {
              readonly stagingPath?: string;
              readonly byteLength?: number;
              readonly sha256?: string;
              readonly relativePath?: string;
              readonly slot?: string;
            }
          | undefined;
        const validExport =
          Boolean(staged?.stagingPath) &&
          typeof status.result.sha256 === 'string' &&
          SHA256_DIGEST_RE.test(status.result.sha256) &&
          staged?.byteLength === status.result.byteLength &&
          staged?.sha256 === status.result.sha256 &&
          staged?.relativePath === spec.relativePath &&
          staged?.slot === spec.slot;
        if (!validExport) {
          const reason = `Transfer export ${row.objectId} claimed exported without matching staged digest.`;
          contradictoryFinal = {
            reason,
            failedCheck: 'transfer.stagedExport',
            adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
          };
        }
      } else if (spec.operation === 'collect' && status.result.outcome === 'candidate') {
        const staged = baseMeta?.stagedCollect as
          | {
              readonly stagingPath?: string;
              readonly byteLength?: number;
              readonly sha256?: string;
            }
          | undefined;
        const validCollect =
          Boolean(staged?.stagingPath) &&
          typeof status.result.sha256 === 'string' &&
          SHA256_DIGEST_RE.test(status.result.sha256) &&
          staged?.byteLength === status.result.byteLength &&
          staged?.sha256 === status.result.sha256;
        if (!validCollect) {
          const reason = `Transfer collect ${row.objectId} claimed candidate without matching staged archive digest.`;
          contradictoryFinal = {
            reason,
            failedCheck: 'transfer.stagedCollect',
            adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
          };
        }
      }
    }
  }

  return {
    row,
    baseMeta,
    status,
    requiresPreparedImageHandoff,
    acquisitionDecisionDigest,
    awaitsAttachedStorageDelete,
    sandboxStopHandoffDigest,
    sandboxStopHandoffProjection,
    sanitizedStorageResult,
    epochReplacementFenceVerified,
    operatorFenceAttestationVerified,
    contradictoryFinal,
  };
}

type DesiredWorkerSyncCursor = {
  readonly epoch: string;
  readonly generation: number;
  readonly seq: number;
  readonly digest: string;
  readonly replyJson: string;
};

function isValidDesiredWorkerSyncCursor(value: unknown): value is DesiredWorkerSyncCursor {
  if (typeof value !== 'object' || value === null) return false;
  const cursor = value as Record<string, unknown>;
  return (
    typeof cursor.epoch === 'string' &&
    cursor.epoch.length > 0 &&
    typeof cursor.generation === 'number' &&
    Number.isInteger(cursor.generation) &&
    cursor.generation >= 1 &&
    typeof cursor.seq === 'number' &&
    Number.isInteger(cursor.seq) &&
    cursor.seq >= 1 &&
    typeof cursor.digest === 'string' &&
    cursor.digest.length > 0 &&
    typeof cursor.replyJson === 'string' &&
    cursor.replyJson.length > 0
  );
}

/** Applies one atomic durable mutation to Core's desired-object set inside the `core.sqlite` writer transaction. */
export function applyNanoHostDesiredObjectsMutation(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks: HostDesiredSyncObligationHooks,
  pinnedReady: DesiredAuthoritativeReadyContext | null,
  rawObservedAt: string | undefined,
  workerSyncCursor: DesiredWorkerSyncCursor | null
): ControlNanoHostDesiredObjectsResult {
  assertControlProductWriter(sqlite);
  return withExactRowRefusal(() =>
    applyNanoHostDesiredObjectsMutationInner(
      sqlite,
      rawInput,
      obligationHooks,
      pinnedReady,
      rawObservedAt,
      workerSyncCursor
    )
  );
}

function applyNanoHostDesiredObjectsMutationInner(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks: HostDesiredSyncObligationHooks,
  pinnedReady: DesiredAuthoritativeReadyContext | null,
  rawObservedAt: string | undefined,
  workerSyncCursor: DesiredWorkerSyncCursor | null
): ControlNanoHostDesiredObjectsResult {
  const input = ControlNanoHostDesiredObjectsInputSchema.parse(rawInput);
  const observedAt =
    rawObservedAt && rawObservedAt.length > 0 ? rawObservedAt : new Date().toISOString();
  const orm = drizzle(sqlite);

  if (input.kind === 'admit-sandbox-allocation' || input.kind === 'upsert') {
    const isAllocation = input.kind === 'admit-sandbox-allocation';
    const targetId = input.targetId;
    const object: HostDesiredObject = isAllocation
      ? {
          id: input.spec.incarnationId,
          kind: 'sandbox',
          want: 'run',
          spec: input.spec,
        }
      : input.object;
    const rawMeta = isAllocation ? null : (input.settlementMeta ?? null);
    const rawOriginEpochId = isAllocation
      ? input.spec.originPhysicalEpoch
      : (input.originEpochId ?? null);
    const rawBlob = isAllocation ? null : (input.blob ?? null);

    const existing = orm
      .select()
      .from(hostDesiredObjects)
      .where(
        and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, object.id))
      )
      .get();

    if (existing) {
      const specDigest = sha256CanonicalJson(object.spec);
      if (existing.kind !== object.kind || existing.specDigest !== specDigest) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${object.id} has an immutable spec and cannot be rewritten.`
        );
      }
      const validated = validateHostDesiredObjectAdmission({
        orm,
        targetId,
        object,
        settlementMeta: rawMeta,
        originEpochId: rawOriginEpochId,
        blob: rawBlob,
        obligationHooks,
        observedAt,
        requireAllocationAttempt: isAllocation,
      });
      if (
        existing.originEpochId !== null &&
        rawOriginEpochId !== null &&
        existing.originEpochId !== validated.resolvedOriginEpochId
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${object.id} has an immutable origin_epoch_id and cannot be rewritten.`
        );
      }
      const { cleanedPatch } = validateNonImmutableMetaPatch(
        existing.settlementMetaJson,
        validated.cleanedMeta,
        existing.kind,
        object.want
      );
      const revRow = ensureRevisionRow(orm, targetId, observedAt);
      let nextRevision = revRow.revision;
      const state = loadDesiredObjectDecisionState({
        orm,
        targetId,
        objectId: object.id,
        kind: existing.kind,
        currentRevision: revRow.revision,
        existing,
        authoritativeReady: validated.authoritativeReady,
        obligationHooks,
      });
      const event: Exclude<
        DesiredObjectDecideEvent,
        { readonly kind: 'admit' | 'complete-handoff' }
      > =
        object.want === 'absent'
          ? {
              kind: 'withdraw',
              originalKey: { kind: 'host-desired-object', scope: targetId, key: object.id },
              inputDigest: specDigest,
              reason: 'advance-want',
              targetWant: 'absent',
              explicitObligation: null,
              settlementMetaPatch: cleanedPatch,
              observedAt,
            }
          : {
              kind: 'record-staged-transfer',
              originalKey: { kind: 'host-desired-object', scope: targetId, key: object.id },
              inputDigest: specDigest,
              pinnedReady,
              settlementMetaPatch: cleanedPatch,
              observedAt,
            };
      const [result] = commitDesiredObjectBatchInTx(orm, [{ state, event }], obligationHooks);
      if (result && result.decision.nextRevision > revRow.revision) {
        nextRevision = result.decision.nextRevision;
        runExactChanges(
          1,
          `update host_desired_revisions ${targetId}`,
          orm
            .update(hostDesiredRevisions)
            .set({ revision: nextRevision, updatedAt: observedAt })
            .where(eq(hostDesiredRevisions.targetId, targetId))
        );
      }
      const updated = readNanoHostDesiredObject(sqlite, targetId, object.id)!;
      if (isAllocation) {
        if (!validated.sandboxAllocation) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Core Sandbox allocation ${input.spec.createRequestId} has no committed allocation step.`
          );
        }
        return {
          kind: 'admit-sandbox-allocation',
          revision: nextRevision,
          record: updated,
          executionId: validated.sandboxAllocation.executionId,
          stepId: validated.sandboxAllocation.stepId,
        };
      }
      return { kind: 'upsert', revision: nextRevision, record: updated };
    }

    // New object admission through ONE branded validator + ONE decide + ONE apply!
    const validated = validateHostDesiredObjectAdmission({
      orm,
      targetId,
      object,
      settlementMeta: rawMeta,
      originEpochId: rawOriginEpochId,
      blob: rawBlob,
      obligationHooks,
      observedAt,
      requireAllocationAttempt: isAllocation,
    });
    const current = readNanoHostDesiredSet(sqlite, targetId);
    assertBoundedDesiredSnapshot([...current.objects, object]);
    const revRow = ensureRevisionRow(orm, targetId, observedAt);
    const admitSpec = object.spec as Record<string, unknown>;
    const admitState = loadDesiredObjectDecisionState({
      orm,
      targetId,
      objectId: object.id,
      kind: object.kind,
      currentRevision: revRow.revision,
      existing: null,
      authoritativeReady: validated.authoritativeReady,
      obligationHooks,
    });
    const [admitted] = commitDesiredObjectBatchInTx(
      orm,
      [
        {
          state: admitState,
          admission: validated,
          event: {
            kind: 'admit',
            originalKey: { kind: 'host-desired-object', scope: targetId, key: object.id },
            inputDigest: validated.specDigest,
            spec: admitSpec,
            specDigest: validated.specDigest,
            initialWant: object.want,
            originEpochId: validated.resolvedOriginEpochId,
            incarnationId:
              object.kind === 'sandbox' && typeof admitSpec.incarnationId === 'string'
                ? admitSpec.incarnationId
                : null,
            createRequestId:
              object.kind === 'sandbox' && typeof admitSpec.createRequestId === 'string'
                ? admitSpec.createRequestId
                : null,
            pinnedReady,
            initialObligations: validated.initialObligations,
            admitAllocation: validated.admitAllocation,
            initialSettlementMeta: validated.cleanedMeta,
            observedAt,
          },
        },
      ],
      obligationHooks
    );
    const nextRevision = admitted!.decision.nextRevision;
    runExactChanges(
      1,
      `update host_desired_revisions ${targetId}`,
      orm
        .update(hostDesiredRevisions)
        .set({ revision: nextRevision, updatedAt: observedAt })
        .where(eq(hostDesiredRevisions.targetId, targetId))
    );
    const inserted = readNanoHostDesiredObject(sqlite, targetId, object.id)!;
    if (isAllocation) {
      if (!validated.sandboxAllocation) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Core Sandbox allocation ${input.spec.createRequestId} has no committed allocation step.`
        );
      }
      return {
        kind: 'admit-sandbox-allocation',
        revision: nextRevision,
        record: inserted,
        executionId: validated.sandboxAllocation.executionId,
        stepId: validated.sandboxAllocation.stepId,
      };
    }
    return { kind: 'upsert', revision: nextRevision, record: inserted };
  }

  if (input.kind === 'advance-want') {
    const existing = orm
      .select()
      .from(hostDesiredObjects)
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, input.objectId)
        )
      )
      .get();
    if (!existing) {
      const existingRev = orm
        .select()
        .from(hostDesiredRevisions)
        .where(eq(hostDesiredRevisions.targetId, input.targetId))
        .get();
      return { kind: 'advance-want', revision: existingRev?.revision ?? 0, record: null };
    }
    if (HOST_OBJECT_WANT_ORDER[input.want] < HOST_OBJECT_WANT_ORDER[existing.want]) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${input.objectId} cannot regress want from ${existing.want} to ${input.want}.`
      );
    }
    assertNoReservedInternalSettlementMeta(input.settlementMetaPatch);
    const existingMeta = existing.settlementMetaJson
      ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
      : null;
    if (
      existing.kind === 'sandbox' &&
      typeof input.settlementMetaPatch?.deleteRequestId === 'string'
    ) {
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(JSON.parse(existing.specJson));
      if (
        parsedSpec.success &&
        input.settlementMetaPatch.deleteRequestId !== parsedSpec.data.deleteRequestId
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Sandbox desired object ${input.objectId} deleteRequestId conflicts with its immutable spec.`
        );
      }
    }
    let explicitObligation: DesiredBoundObligation | null = null;
    if (
      existing.kind === 'sandbox' &&
      input.settlementMetaPatch?.idleDeleteReceiptRequired === true &&
      existingMeta?.idleDeleteReceiptRequired !== true
    ) {
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(JSON.parse(existing.specJson));
      const deleteRequestId = parsedSpec.success ? parsedSpec.data.deleteRequestId : null;
      const hasOpen =
        deleteRequestId !== null &&
        obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, {
          targetId: existing.targetId,
          incarnationId: existing.objectId,
          sandboxBindingRef: parsedSpec.success ? parsedSpec.data.sandboxBindingRef : null,
          attemptId: parsedSpec.success ? parsedSpec.data.attemptId : null,
        }) === true;
      if (!hasOpen) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${input.objectId} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
        );
      }
      explicitObligation = {
        kind: 'idle-delete',
        obligationId: `idle-cleanup:${deleteRequestId}`,
        occurrenceId: deleteRequestId,
        open: true,
        receiptRequired: true,
      };
    }
    const { cleanedPatch } = validateNonImmutableMetaPatch(
      existing.settlementMetaJson,
      input.settlementMetaPatch,
      existing.kind,
      input.want
    );
    const revRow = ensureRevisionRow(orm, input.targetId, observedAt);
    const authoritativeReady =
      input.want === 'run' ? obligationHooks.readAuthoritativeReadyFacts(input.targetId) : null;
    const state = loadDesiredObjectDecisionState({
      orm,
      targetId: input.targetId,
      objectId: input.objectId,
      kind: existing.kind,
      currentRevision: revRow.revision,
      existing,
      authoritativeReady,
      obligationHooks,
    });
    let nextRevision = revRow.revision;
    if (input.want === 'absent') {
      const [result] = commitDesiredObjectBatchInTx(
        orm,
        [
          {
            state,
            event: {
              kind: 'withdraw',
              originalKey: {
                kind: 'host-desired-object',
                scope: input.targetId,
                key: input.advanceRequestId ?? input.objectId,
              },
              inputDigest: existing.specDigest,
              reason: 'advance-want',
              targetWant: 'absent',
              explicitObligation,
              settlementMetaPatch: cleanedPatch,
              observedAt,
            },
          },
        ],
        obligationHooks
      );
      if (result && result.decision.nextRevision > revRow.revision) {
        nextRevision = result.decision.nextRevision;
        runExactChanges(
          1,
          `update host_desired_revisions ${input.targetId}`,
          orm
            .update(hostDesiredRevisions)
            .set({ revision: nextRevision, updatedAt: observedAt })
            .where(eq(hostDesiredRevisions.targetId, input.targetId))
        );
      }
    } else {
      commitDesiredObjectBatchInTx(
        orm,
        [
          {
            state,
            event: {
              kind: 'record-staged-transfer',
              originalKey: {
                kind: 'host-desired-object',
                scope: input.targetId,
                key: input.advanceRequestId ?? input.objectId,
              },
              inputDigest: existing.specDigest,
              pinnedReady,
              settlementMetaPatch: cleanedPatch,
              observedAt,
            },
          },
        ],
        obligationHooks
      );
    }
    const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.objectId);
    return { kind: 'advance-want', revision: nextRevision, record: updated };
  }

  if (input.kind === 'withdraw-core-sandbox-allocation') {
    const outcome = obligationHooks.withdrawCoreSandboxAllocation({
      targetId: input.targetId,
      createRequestId: input.createRequestId,
      observedAt: observedAt,
    });
    const revRow = orm
      .select({ revision: hostDesiredRevisions.revision })
      .from(hostDesiredRevisions)
      .where(eq(hostDesiredRevisions.targetId, input.targetId))
      .get();
    return {
      kind: 'withdraw-core-sandbox-allocation',
      revision: revRow?.revision ?? 0,
      withdrawn: outcome.withdrawn,
      want: outcome.want,
    };
  }

  // apply-sync: validate session, monotonic seq + canonical digest, appliedRevision, and completeness
  // BEFORE creating or updating any row (S9 / X4 zero-write on rejected stale first Sync).
  const existingRevRow = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, input.targetId))
    .get();
  const currentRevision = existingRevRow?.revision ?? 0;
  const { inventory } = input;
  const activeRows = orm
    .select()
    .from(hostDesiredObjects)
    .where(
      and(eq(hostDesiredObjects.targetId, input.targetId), isNull(hostDesiredObjects.forgottenAt))
    )
    .all();
  // FORMAT-02 (B15): Decode and verify every retained active row (including immutable spec_digest
  // correspondence and tri-state ever_contacted) BEFORE any decision, emission, or exposure write.
  for (const row of activeRows) {
    decodeStoredRow(row);
  }
  // B-F8: Verify current authoritative Ready matches pinnedReady and inventory.session BEFORE
  // any cursor replay, decision, emission, or exposure write.
  const syncAuthoritativeReady = assertCompleteMatchingAuthoritativeReadyForSync({
    targetId: input.targetId,
    authoritativeReady: obligationHooks.readAuthoritativeReadyFacts(input.targetId),
    pinnedReady,
    session: inventory.session,
    observer: input.observer,
  });
  const activeById = new Map(activeRows.map((row) => [row.objectId, row]));
  // B-F1 (K6 / R9): Enforce authoritative Sync cursor inside this single transaction.
  // `workerSyncCursor` is closed (`DesiredWorkerSyncCursor | null`): undefined or partial is refused.
  if (workerSyncCursor === undefined) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host Sync requires an explicit worker Sync cursor (or null for the first Sync of a connection).'
    );
  }
  if (workerSyncCursor !== null && !isValidDesiredWorkerSyncCursor(workerSyncCursor)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host Sync worker cursor is malformed or incomplete.'
    );
  }
  const incomingSyncDigest = sha256CanonicalJson(inventory);
  const sameSessionDurableLastSync =
    existingRevRow !== undefined &&
    existingRevRow.lastSyncEpoch === inventory.session.physicalEpoch &&
    existingRevRow.lastSyncGeneration === inventory.session.connectionGeneration &&
    existingRevRow.lastSyncSeq !== null;
  if (
    existingRevRow !== undefined &&
    existingRevRow.lastSyncGeneration !== null &&
    inventory.session.connectionGeneration < existingRevRow.lastSyncGeneration
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host inventory carries a stale connection generation.'
    );
  }
  if (sameSessionDurableLastSync) {
    if (inventory.seq < existingRevRow.lastSyncSeq!) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory sequence regressed within the current session.'
      );
    }
    if (
      inventory.seq === existingRevRow.lastSyncSeq &&
      existingRevRow.lastSyncDigest !== incomingSyncDigest
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory repeated a sequence number with different content.'
      );
    }
  }
  let cursorSentRevision: number | null = null;
  if (workerSyncCursor === null) {
    if (sameSessionDurableLastSync) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync cursor was lost across worker restart; a new Ready session is required before continuing Sync.'
      );
    }
  } else {
    if (inventory.session.connectionGeneration < workerSyncCursor.generation) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory carries a stale connection generation.'
      );
    }
    if (
      sameSessionDurableLastSync &&
      (workerSyncCursor.epoch !== existingRevRow.lastSyncEpoch ||
        workerSyncCursor.generation !== existingRevRow.lastSyncGeneration ||
        workerSyncCursor.seq !== existingRevRow.lastSyncSeq ||
        workerSyncCursor.digest !== existingRevRow.lastSyncDigest)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync worker cursor does not match durable lastSync for this connection.'
      );
    }
    if (
      workerSyncCursor.epoch === inventory.session.physicalEpoch &&
      workerSyncCursor.generation === inventory.session.connectionGeneration
    ) {
      const parsedCursorReply = parseCompleteApplySyncCursorReply(
        workerSyncCursor.replyJson,
        input.targetId,
        workerSyncCursor
      );
      cursorSentRevision = parsedCursorReply.revision;
      if (inventory.seq < workerSyncCursor.seq) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_sync_rejected',
          'Host inventory sequence regressed behind accepted session cursor.'
        );
      }
      if (inventory.seq === workerSyncCursor.seq) {
        if (incomingSyncDigest !== workerSyncCursor.digest) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_sync_rejected',
            'Host inventory repeated a sequence number with different content.'
          );
        }
        return {
          ...parsedCursorReply,
          exactCursorReplay: true,
        };
      }
    }
  }
  const durableMaxSentRevision = readDurableMaxSentRevision(orm, input.targetId);
  const { syncDigest, reportedById } = validateHostObjectSyncEnvelope({
    currentRevision,
    cursorSentRevision,
    durableMaxSentRevision,
    lastSync: existingRevRow
      ? {
          epoch: existingRevRow.lastSyncEpoch,
          generation: existingRevRow.lastSyncGeneration,
          seq: existingRevRow.lastSyncSeq,
          digest: existingRevRow.lastSyncDigest,
        }
      : null,
    activeObjects: activeRows,
    inventory,
    observerReceiptStoreId: input.observer?.receiptStoreId ?? null,
  });

  const observer: HostDesiredSyncObserver | null = input.observer
    ? {
        targetId: input.targetId,
        identityId: input.observer.identityId,
        deploymentId: input.observer.deploymentId,
        physicalEpoch: inventory.session.physicalEpoch,
        connectionGeneration: inventory.session.connectionGeneration,
        receiptStoreId: input.observer.receiptStoreId,
      }
    : null;

  // A9 whole-Sync consumer pre-validation pass BEFORE ANY row write:
  // Any invalid consumer report throws NanoHostDesiredObjectsRefusal (409) with zero writes.
  const preparedReports: PreparedSyncReportCheck[] = [];
  const untrackedObjects: HostObjectStatus[] = [];
  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) {
      const historical = readNanoHostDesiredObject(sqlite, input.targetId, status.id);
      if (!historical) {
        untrackedObjects.push(status);
      }
      continue;
    }
    preparedReports.push(preValidateSyncReport(row, status, inventory, observer, obligationHooks));
  }

  // Build ONE unified sync-report batch against the shared pre-Sync `currentRevision`
  // (reported active objects + omitted forget tombstones).
  const syncOriginalKey: CoreWriteOriginalKey = {
    kind: 'revision',
    scope: input.targetId,
    key: `sync:${inventory.session.physicalEpoch}:${inventory.session.connectionGeneration}:${inventory.seq}`,
  };
  const syncEntries: DesiredBatchEntry[] = [];
  const reportedCheckById = new Map<string, PreparedSyncReportCheck>();
  for (const check of preparedReports) {
    reportedCheckById.set(check.row.objectId, check);
    const state = loadDesiredObjectDecisionState({
      orm,
      targetId: input.targetId,
      objectId: check.row.objectId,
      kind: check.row.kind,
      currentRevision,
      existing: check.row,
      authoritativeReady: null,
      obligationHooks,
    });
    syncEntries.push({
      state,
      event: {
        kind: 'sync-report',
        originalKey: syncOriginalKey,
        inputDigest: check.row.specDigest,
        syncEpoch: inventory.session.physicalEpoch,
        connectionGeneration: inventory.session.connectionGeneration,
        syncSeq: inventory.seq,
        appliedDesiredRevision: inventory.appliedRevision,
        status: check.status,
        requiresPreparedImageHandoff: check.requiresPreparedImageHandoff,
        acquisitionDecisionDigest: check.acquisitionDecisionDigest,
        awaitsAttachedStorageDelete: check.awaitsAttachedStorageDelete,
        sandboxStopHandoffDigest: check.sandboxStopHandoffDigest,
        sandboxStopHandoffProjection: check.sandboxStopHandoffProjection,
        observer: observer ? { ...observer } : null,
        sanitizedStorageResult: check.sanitizedStorageResult,
        refusalEpoch: inventory.session.physicalEpoch,
        epochReplacementFenceVerified: check.epochReplacementFenceVerified,
        operatorFenceAttestationVerified: check.operatorFenceAttestationVerified,
        contradictoryFinal: check.contradictoryFinal,
        observedAt,
      },
    });
  }
  for (const row of activeRows) {
    const forgetSentRevision = readForgetSentRevision(row.settlementMetaJson);
    if (
      row.want === 'forget' &&
      forgetSentRevision !== null &&
      forgetSentRevision >= row.desiredRevision &&
      forgetSentRevision <= inventory.appliedRevision &&
      !reportedById.has(row.objectId)
    ) {
      syncEntries.push({
        state: loadDesiredObjectDecisionState({
          orm,
          targetId: input.targetId,
          objectId: row.objectId,
          kind: row.kind,
          currentRevision,
          existing: row,
          authoritativeReady: null,
          obligationHooks,
        }),
        event: {
          kind: 'sync-report',
          originalKey: syncOriginalKey,
          inputDigest: row.specDigest,
          syncEpoch: inventory.session.physicalEpoch,
          connectionGeneration: inventory.session.connectionGeneration,
          syncSeq: inventory.seq,
          appliedDesiredRevision: inventory.appliedRevision,
          status: null,
          requiresPreparedImageHandoff: false,
          acquisitionDecisionDigest: null,
          awaitsAttachedStorageDelete: false,
          sandboxStopHandoffDigest: null,
          sandboxStopHandoffProjection: null,
          observer: null,
          sanitizedStorageResult: null,
          refusalEpoch: inventory.session.physicalEpoch,
          epochReplacementFenceVerified: false,
          operatorFenceAttestationVerified: false,
          contradictoryFinal: null,
          observedAt,
        },
      });
    }
  }

  const syncResults = commitDesiredObjectBatchInTx(orm, syncEntries, obligationHooks);
  let nextRevision = currentRevision;
  const coreSettledObjectIds: string[] = [];
  const observedUpdates: Array<{
    readonly record: StoredNanoHostDesiredObject;
    readonly status: HostObjectStatus;
    readonly wasSettled: boolean;
  }> = [];
  const pendingNativeHandoffs: Array<{
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly acquisitionDecisionDigest?: string | undefined;
  }> = [];
  const perObjectRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof' | 'contradictory-final';
    readonly reason: string;
  }> = [];
  const closedRows: Array<{ readonly objectId: string; readonly specJson: string }> = [];
  const updatedContactLevels = new Map<string, 0 | 1 | 2>();
  const updatedWants = new Map<string, 'run' | 'absent' | 'forget'>();
  const updatedDesiredRevisions = new Map<string, number>();
  const updatedForgetSentRevisions = new Map<string, number | null>();
  const updatedLastSentRevisions = new Map<string, number | null>();
  let anyCoreWrite = false;

  for (const item of syncResults) {
    const { entry, decision, applied } = item;
    if (decision.nextRevision > nextRevision) {
      nextRevision = currentRevision + 1;
    }
    if (applied.mutated) anyCoreWrite = true;
    if (applied.coreSettled) coreSettledObjectIds.push(entry.state.objectId);
    for (const h of applied.startedHandoffs) {
      pendingNativeHandoffs.push({
        objectId: h.objectId,
        handoffKind: h.handoffKind,
        originalKey: h.originalKey,
        resultDigest: h.resultDigest,
        ...(h.acquisitionDecisionDigest !== null
          ? { acquisitionDecisionDigest: h.acquisitionDecisionDigest }
          : {}),
      });
    }
    if (decision.refusalRecord) {
      perObjectRefusals.push({
        objectId: decision.refusalRecord.objectId,
        seq: decision.refusalRecord.seq,
        disposition: decision.refusalRecord.disposition,
        reason: decision.refusalRecord.reason,
      });
    }
    if (decision.nextObject) {
      updatedContactLevels.set(entry.state.objectId, decision.nextObject.contactLevel);
      updatedWants.set(entry.state.objectId, decision.nextObject.want);
      updatedDesiredRevisions.set(entry.state.objectId, decision.nextObject.desiredRevision);
      updatedForgetSentRevisions.set(
        entry.state.objectId,
        decision.nextObject.forgetSentRevision ?? null
      );
      updatedLastSentRevisions.set(
        entry.state.objectId,
        decision.nextObject.lastSentRevision ?? null
      );
      if (decision.nextObject.forgottenAt !== null && entry.state.existing?.forgottenAt === null) {
        closedRows.push({
          objectId: entry.state.objectId,
          specJson: activeById.get(entry.state.objectId)!.specJson,
        });
      }
    }
    const check = reportedCheckById.get(entry.state.objectId);
    if (check) {
      const wasSettled = entry.state.existing?.settledAt !== null;
      const isNonProof = decision.refusalRecord?.disposition === 'non-proof';
      if (
        !isNonProof &&
        (applied.mutated ||
          !wasSettled ||
          applied.startedHandoffs.length > 0 ||
          decision.refusalRecord?.disposition === 'contradictory-final')
      ) {
        const updatedRecord = readNanoHostDesiredObject(
          sqlite,
          input.targetId,
          check.row.objectId
        )!;
        observedUpdates.push({
          record: updatedRecord,
          status: updatedRecord.lastStatus ?? check.status,
          wasSettled,
        });
      }
    }
  }

  if (closedRows.length > 0) {
    pruneUnreferencedObjectBlobs(orm, closedRows);
  }

  // B-1 / B-2 / S1 / DB20: Record exposure (0 -> 1) and sent-Forget revision ONLY for objects
  // actually listed in this Sync response, strictly through the single decide + apply driver.
  const closedIds = new Set(closedRows.map((r) => r.objectId));
  const emitEntries: DesiredBatchEntry[] = [];
  for (const row of activeRows) {
    if (closedIds.has(row.objectId)) continue;
    const effectiveLevel =
      updatedContactLevels.get(row.objectId) ?? normalizeContactLevel(row.everContacted);
    const effectiveWant = updatedWants.get(row.objectId) ?? row.want;
    const effectiveDesiredRevision =
      updatedDesiredRevisions.get(row.objectId) ?? row.desiredRevision;
    const effectiveForgetSentRevision = updatedForgetSentRevisions.has(row.objectId)
      ? updatedForgetSentRevisions.get(row.objectId)!
      : readForgetSentRevision(row.settlementMetaJson);
    const effectiveLastSentRevision = updatedLastSentRevisions.has(row.objectId)
      ? updatedLastSentRevisions.get(row.objectId)!
      : readLastSentRevision(row.settlementMetaJson);
    const needsForgetSent =
      effectiveWant === 'forget' &&
      (effectiveForgetSentRevision === null ||
        effectiveForgetSentRevision < effectiveDesiredRevision);
    const needsLastSent =
      effectiveLastSentRevision === null || effectiveLastSentRevision < effectiveDesiredRevision;
    if (effectiveLevel === 0 || needsForgetSent || needsLastSent) {
      const freshRow = orm
        .select()
        .from(hostDesiredObjects)
        .where(
          and(
            eq(hostDesiredObjects.targetId, input.targetId),
            eq(hostDesiredObjects.objectId, row.objectId)
          )
        )
        .get()!;
      emitEntries.push({
        state: loadDesiredObjectDecisionState({
          orm,
          targetId: input.targetId,
          objectId: row.objectId,
          kind: freshRow.kind,
          currentRevision: nextRevision,
          existing: freshRow,
          authoritativeReady: syncAuthoritativeReady,
          obligationHooks,
        }),
        event: {
          kind: 'sync-emit',
          syncEpoch: inventory.session.physicalEpoch,
          syncSeq: inventory.seq,
          sentRevision: nextRevision,
          observedAt,
        },
      });
    }
  }
  if (emitEntries.length > 0) {
    const emitResults = commitDesiredObjectBatchInTx(orm, emitEntries, obligationHooks);
    if (emitResults.some((r) => r.applied.mutated)) {
      anyCoreWrite = true;
    }
  }

  // S9 / DB02 + 01:46Z C2/T25: On a steady-state heartbeat where only `inventory.seq` or untracked
  // census advanced (same session epoch + generation, zero object/settlement/exposure/tombstone/revision writes),
  // write NOTHING to `host_desired_revisions` (and record no deciding receipt). Untracked Host census is
  // held in the Core write worker's memory per accepted Sync (no Core table format change).
  const sessionCoordsChanged =
    !existingRevRow ||
    existingRevRow.lastSyncEpoch !== inventory.session.physicalEpoch ||
    existingRevRow.lastSyncGeneration !== inventory.session.connectionGeneration;
  const revCoordsChanged =
    sessionCoordsChanged || anyCoreWrite || nextRevision !== existingRevRow.revision;
  if (revCoordsChanged) {
    if (!existingRevRow) {
      runExactChanges(
        1,
        `insert host_desired_revisions ${input.targetId}`,
        orm.insert(hostDesiredRevisions).values({
          targetId: input.targetId,
          revision: nextRevision,
          lastSyncEpoch: inventory.session.physicalEpoch,
          lastSyncGeneration: inventory.session.connectionGeneration,
          lastSyncSeq: inventory.seq,
          lastSyncDigest: syncDigest,
          updatedAt: observedAt,
          schemaVersion: 1,
        })
      );
    } else {
      runExactChanges(
        1,
        `update host_desired_revisions ${input.targetId}`,
        orm
          .update(hostDesiredRevisions)
          .set({
            revision: nextRevision,
            lastSyncEpoch: inventory.session.physicalEpoch,
            lastSyncGeneration: inventory.session.connectionGeneration,
            lastSyncSeq: inventory.seq,
            lastSyncDigest: syncDigest,
            updatedAt: observedAt,
          })
          .where(eq(hostDesiredRevisions.targetId, input.targetId))
      );
    }
    anyCoreWrite = true;
  }
  void anyCoreWrite;

  // R8 / SUP-W1-OUTBOX-SEAL-1214: Surface any remaining pending `host_native_handoff_outbox` rows
  // for this target so a subsequent Sync always pumps pending handoffs once Native evidence arrives.
  const emittedPendingKeys = new Set(
    pendingNativeHandoffs.map((h) => `${h.objectId}\0${h.handoffKind}`)
  );
  const pendingOutboxRows = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(
      and(
        eq(hostNativeHandoffOutbox.targetId, input.targetId),
        eq(hostNativeHandoffOutbox.state, 'pending')
      )
    )
    .all();
  for (const outboxRow of pendingOutboxRows) {
    const key = `${outboxRow.objectId}\0${outboxRow.handoffKind}`;
    if (emittedPendingKeys.has(key)) continue;
    emittedPendingKeys.add(key);
    const proj = JSON.parse(outboxRow.projectionJson) as Record<string, unknown>;
    pendingNativeHandoffs.push({
      objectId: outboxRow.objectId,
      handoffKind: outboxRow.handoffKind,
      originalKey: outboxRow.originalKey,
      resultDigest: outboxRow.resultDigest,
      ...(typeof proj.acquisitionDecisionDigest === 'string'
        ? { acquisitionDecisionDigest: proj.acquisitionDecisionDigest }
        : {}),
    });
  }

  const projected = readNanoHostDesiredSet(sqlite, input.targetId);
  assertBoundedDesiredSnapshot(projected.objects);
  return {
    kind: 'apply-sync',
    revision: projected.revision,
    objects: [...projected.objects],
    records: [...projected.records],
    observedUpdates,
    untrackedObjects,
    lastSync: {
      epoch: inventory.session.physicalEpoch,
      generation: inventory.session.connectionGeneration,
      seq: inventory.seq,
      digest: syncDigest,
    },
    coreSettledObjectIds,
    ...(pendingNativeHandoffs.length > 0 ? { pendingNativeHandoffs } : {}),
    ...(perObjectRefusals.length > 0 ? { perObjectRefusals } : {}),
  };
}

/**
 * Reconciles one pending `host_native_handoff_outbox` entry strictly from durable Core + Native facts
 * (SUP-W1-OUTBOX-SEAL-1214, SUP-W1-PUMP-NO-RECEIPT-1214, R5, R6, RB18, RB19).
 * The caller supplies ONLY `(targetId, objectId, handoffKind)` — never an originalKey, observedAt,
 * resultDigest, or completion boolean. If the row is absent, already completed, or lacks matching
 * committed Native evidence / Core idle-delete obligation settlement, returns `null` with ZERO writes.
 */
export function reconcileNativeHandoffOutboxInTx(
  sqlite: Database.Database,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
  },
  obligationHooks: HostDesiredSyncObligationHooks
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
} | null {
  assertControlProductWriter(sqlite);
  if (!sqlite.inTransaction) {
    throw new ControlProductPreconditionError();
  }
  return withExactRowRefusal(() =>
    reconcileNativeHandoffOutboxInner(sqlite, input, obligationHooks)
  );
}

function reconcileNativeHandoffOutboxInner(
  sqlite: Database.Database,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
  },
  obligationHooks: HostDesiredSyncObligationHooks
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
} | null {
  const orm = drizzle(sqlite);
  const existing = orm
    .select()
    .from(hostDesiredObjects)
    .where(
      and(
        eq(hostDesiredObjects.targetId, input.targetId),
        eq(hostDesiredObjects.objectId, input.objectId)
      )
    )
    .get();
  if (!existing) return null;
  const baseMeta = existing.settlementMetaJson
    ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
    : {};
  const pending = isPlainRecord(baseMeta.pendingNativeHandoff)
    ? baseMeta.pendingNativeHandoff
    : null;
  const outboxRow = readHostNativeHandoffOutboxRow(
    sqlite,
    input.targetId,
    input.objectId,
    input.handoffKind
  );
  if (
    !pending ||
    pending.handoffKind !== input.handoffKind ||
    !outboxRow ||
    outboxRow.state !== 'pending'
  ) {
    return null;
  }
  // Derive exact originalKey and resultDigest strictly from the committed outbox row.
  const originalKey = outboxRow.originalKey;
  const resultDigest = outboxRow.resultDigest;
  if (pending.originalKey !== originalKey || pending.resultDigest !== resultDigest) {
    return null;
  }

  if (input.handoffKind === 'image-prepared') {
    const proj = outboxRow.projection;
    if (proj.requestId !== input.objectId || proj.resultDigest !== resultDigest) {
      return null;
    }
    // B-5: Paired outbox loss refusal — missing execution ref or decision digest on EITHER
    // desired side or committed projection is a refusal, never a skipped comparison.
    const desiredRef =
      baseMeta.originalExecutionRef !== undefined && baseMeta.originalExecutionRef !== null
        ? baseMeta.originalExecutionRef
        : null;
    const projRef =
      proj.originalExecutionRef !== undefined && proj.originalExecutionRef !== null
        ? proj.originalExecutionRef
        : null;
    if (
      (desiredRef !== null) !== (projRef !== null) ||
      (desiredRef !== null && canonicalJsonText(desiredRef) !== canonicalJsonText(projRef))
    ) {
      return null;
    }
    const pendingDigest =
      typeof pending.acquisitionDecisionDigest === 'string'
        ? pending.acquisitionDecisionDigest
        : null;
    const projDigest =
      typeof proj.acquisitionDecisionDigest === 'string' ? proj.acquisitionDecisionDigest : null;
    if (pendingDigest !== projDigest) {
      return null;
    }
    const nativeVerified = obligationHooks.verifyNativeHandoffReceipt({
      targetId: input.targetId,
      objectId: input.objectId,
      handoffKind: input.handoffKind,
      originalKey,
      resultDigest,
      meta: proj,
    });
    if (nativeVerified !== true) {
      return null;
    }
    // B-5: Independently verify any bound Core execution step in `control_executions` + `control_execution_steps`
    // has committed the matching terminal state (and refuse any `originalExecutionRef` on `image.build`).
    const op = proj.operation === 'image.build' ? 'image.build' : 'image.acquire';
    const expectedOutcome = resultDigest === 'failure:effect_failed' ? 'failure' : 'success';
    const coreStepVerified = obligationHooks.isBoundCoreExecutionStepTerminal({
      kind: op,
      targetId: input.targetId,
      objectId: input.objectId,
      meta: proj,
      desiredMeta: baseMeta,
      pendingAcquisitionDecisionDigest: pendingDigest,
      expectedOutcome,
    });
    if (coreStepVerified !== true) {
      return null;
    }
  } else {
    // sandbox-runtime (UB15 / R10): If THIS Delete still has an open Core idle-delete step,
    // settle THAT step strictly from the outbox's durable projection before completing;
    // otherwise require committed Native stop evidence matching THIS Sandbox's exact binding.
    const parsedSpec = HostSandboxObjectSpecSchema.safeParse(JSON.parse(existing.specJson));
    const proj = outboxRow.projection;
    const deleteRequestId =
      typeof proj.deleteRequestId === 'string'
        ? proj.deleteRequestId
        : parsedSpec.success
          ? parsedSpec.data.deleteRequestId
          : originalKey;
    const idleScope = {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
      sandboxBindingRef: parsedSpec.success ? parsedSpec.data.sandboxBindingRef : null,
      attemptId: parsedSpec.success ? parsedSpec.data.attemptId : null,
    };
    // B-F12 (UB15 / R10): Core completion of a `sandbox-runtime` handoff ALWAYS requires
    // verified committed Native stop evidence matching THIS Sandbox's exact binding; if an open
    // Core idle-delete step still exists, settle it only AFTER Native verification passes.
    const nativeVerified =
      obligationHooks.verifyNativeHandoffReceipt({
        targetId: input.targetId,
        objectId: input.objectId,
        handoffKind: input.handoffKind,
        originalKey,
        resultDigest,
        meta: {
          ...baseMeta,
          deleteRequestId,
          ...(parsedSpec.success ? { sandboxBindingRef: parsedSpec.data.sandboxBindingRef } : {}),
        },
      }) === true;
    if (!nativeVerified) {
      return null;
    }
    const hasOpenIdleDelete =
      obligationHooks !== undefined &&
      obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, idleScope);
    if (hasOpenIdleDelete) {
      const receiptResult = isPlainRecord(proj.receiptResult) ? proj.receiptResult : null;
      const observer = isPlainRecord(proj.observer)
        ? (proj.observer as unknown as HostDesiredSyncObserver)
        : null;
      let coreIdleDeleteSettled = false;
      if (receiptResult) {
        const prepared = obligationHooks.prepareIdleDeleteSettlement({
          deleteRequestId,
          receiptResult,
          observer,
        });
        if (typeof prepared === 'function') {
          coreIdleDeleteSettled = prepared();
        }
      }
      if (!coreIdleDeleteSettled) {
        return null;
      }
    }
  }

  // B-1 / B-2 / B-5: Mint private verification token ONLY after dual-DB checks pass, then drive
  // `decideDesiredObjectTransition('complete-handoff')` -> `applyDesiredObjectDecisionInTx`
  // which atomically marks outbox completed and persists `decision.nextObject` (never forgetting without release proof).
  const completedAt = new Date().toISOString();
  const verifiedHandoff: VerifiedHandoffCompletion = {
    [VERIFIED_HANDOFF_COMPLETION_BRAND]: true,
    handoffId: outboxRow.handoffId,
    handoffKind: input.handoffKind,
    originalKey,
    resultDigest,
    completedAt,
  };
  const revRow = ensureRevisionRow(orm, input.targetId, completedAt);
  const state = loadDesiredObjectDecisionState({
    orm,
    targetId: input.targetId,
    objectId: input.objectId,
    kind: existing.kind,
    currentRevision: revRow.revision,
    existing,
    authoritativeReady: null,
    obligationHooks,
  });
  const [completed] = commitDesiredObjectBatchInTx(
    orm,
    [
      {
        state,
        verifiedHandoff,
        event: {
          kind: 'complete-handoff',
          originalKey: {
            kind: 'host-desired-object',
            scope: input.targetId,
            key: outboxRow.handoffId,
          },
          inputDigest: existing.specDigest,
          handoffKind: input.handoffKind,
          handoffOriginalKey: originalKey,
          resultDigest,
          receiverDecision: 'committed',
          observedAt: completedAt,
        },
      },
    ],
    obligationHooks
  );
  const nextRevision = completed!.decision.nextRevision;
  if (nextRevision > revRow.revision) {
    runExactChanges(
      1,
      `update host_desired_revisions ${input.targetId}`,
      orm
        .update(hostDesiredRevisions)
        .set({ revision: nextRevision, updatedAt: completedAt })
        .where(eq(hostDesiredRevisions.targetId, input.targetId))
    );
  }
  const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.objectId)!;
  return {
    revision: nextRevision,
    record: updated,
  };
}
