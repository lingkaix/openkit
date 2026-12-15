import {
  canonicalJsonText,
  compareCodeUnits,
  isEntityId,
  SandboxPhysicalStopResultSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import type {
  HostDesiredObject,
  HostSandboxObjectSpec,
  HostSandboxObjectSpecSchema,
  HostTransferObjectSpec,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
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
  type ControlNanoHostDesiredObjectsResult,
  HOST_OBJECT_BLOB_MAX_BYTES,
  NanoHostDesiredObjectsRefusal,
  type ParsedHostDesiredRevisionRow,
  type ParsedOutboxProjection,
  type ParsedStoredDesiredObjectRow,
  type ParsedStoredOutboxRow,
  parseAuthoritativeReadyPin,
  parseObservedAt,
  parseRawDesiredObjectsCommand,
  parseReconcileOutboxCommand,
  parseStoredDesiredObjectRow,
  parseStoredHostDesiredRevisionRow,
  parseStoredObjectBlobRow,
  parseStoredOutboxRow,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
  type StoredSettlementMeta,
  serializeStoredSettlementMeta,
  serializeStoredSettlementMetaForDb,
  transferStageConflict,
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
      readonly sandboxBindingRef: string | null;
      readonly attemptId: string | null;
    }
  ): boolean;
  prepareIdleDeleteSettlement(input: {
    readonly deleteRequestId: string;
    readonly receiptResult: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | { readonly refused: true; readonly reason: string } | null;
  hasOpenRetirementInspectionObligation(
    requestId: string,
    scope: {
      readonly targetId: string;
      readonly storageRef: string | null;
      readonly attachmentGeneration: number | null;
    }
  ): boolean;
  prepareRetirementInspectionSettlement(input: {
    readonly requestId: string;
    readonly result: Record<string, unknown>;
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
  readAuthoritativeReadyFacts(targetId: string): DesiredAuthoritativeReadyContext | null;
  verifyPhysicalEpochReplacementFence(input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly originPhysicalEpoch: string;
    readonly observingPhysicalEpoch: string;
    readonly fenceRef: string;
  }): boolean;
  verifyOperatorFenceAttestation(input: {
    readonly deploymentId: string;
    readonly targetId: string;
    readonly objectId: string;
    readonly attestationRef: string;
  }): boolean;
  verifyNativeHandoffReceipt(input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly meta: Record<string, unknown>;
  }): boolean;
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
          readonly expectedImageReference: string | null;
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
  isBoundCoreExecutionStepTerminal(input: {
    readonly kind: 'image.build' | 'image.acquire';
    readonly targetId: string;
    readonly objectId: string;
    readonly meta: Record<string, unknown> | null;
    readonly desiredMeta: Record<string, unknown> | null;
    readonly pendingAcquisitionDecisionDigest: string | null;
    readonly expectedOutcome: 'success' | 'failure';
  }): boolean;
  applyStepTransition(input: {
    readonly objectId: string;
    readonly targetId: string;
    readonly kind: 'image' | 'sandbox' | 'storage' | 'transfer';
    readonly spec: Record<string, unknown>;
    readonly meta: Record<string, unknown> | null;
    readonly transition: DesiredStepTransition;
    readonly observer: HostDesiredSyncObserver | null;
    readonly sanitizedStorageResult: Record<string, unknown> | null;
    readonly observedAt: string;
  }): {
    readonly settled: boolean;
    readonly acquisitionDecisionDigest: string | null;
    readonly refusedReason: string | null;
  };
  applyAllocationTransition(input: {
    readonly targetId: string;
    readonly incarnationId: string;
    readonly transition: DesiredAllocationTransition;
  }): boolean;
  hasOpenImageAcquireObligation(
    meta: Record<string, unknown> | null,
    expectedObjectId: string,
    expectedTargetId: string
  ): boolean;
  isCancelledImageAcquireStep(
    meta: Record<string, unknown> | null,
    expectedObjectId: string,
    expectedTargetId: string
  ): boolean;
  hasOpenCoreSandboxAllocation(
    createRequestId: string,
    occurrence: { readonly targetId: string; readonly incarnationId: string }
  ): boolean;
}

const VALIDATED_DESIRED_ADMISSION_BRAND: unique symbol = Symbol('ValidatedDesiredAdmission');

interface ValidatedDesiredAdmission {
  readonly [VALIDATED_DESIRED_ADMISSION_BRAND]: true;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly specDigest: string;
  readonly resolvedOriginEpochId: string | null;
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly callerMeta: StoredSettlementMeta;
  readonly sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null;
  readonly initialObligations: readonly DesiredBoundObligation[];
  readonly admitAllocation: boolean;
  readonly blobInsert: {
    readonly digest: string;
    readonly byteLength: number;
    readonly contentBase64: string;
  } | null;
}

const HEX_REQUEST_ID_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const IdleDeleteExactStopResultSchema = SandboxPhysicalStopResultSchema.options[1].extend({
  proofKind: z.literal('exact'),
});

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function deriveStepOutcomeFromRealState(
  record: StoredNanoHostDesiredObject,
  outboxRows: readonly ParsedStoredOutboxRow[]
): DesiredStepOutcome {
  const lastStatus = record.lastStatus;
  const pendingOutbox = outboxRows.find((r) => r.state === 'pending');
  const completedOutbox = outboxRows.find((r) => r.state === 'completed');
  const settledTimestamp =
    record.settledAt !== null
      ? record.settledAt
      : completedOutbox !== undefined && completedOutbox.completedAt !== null
        ? completedOutbox.completedAt
        : pendingOutbox !== undefined
          ? pendingOutbox.createdAt
          : null;

  const handoffRow = pendingOutbox !== undefined ? pendingOutbox : completedOutbox;
  const settledOrUpdated = settledTimestamp !== null ? settledTimestamp : record.updatedAt;
  // A prepared image's outcome is the one its handoff carries; a later accepted absence proof
  // may replace the stored status but never the handed-off outcome.
  if (
    record.kind === 'image' &&
    handoffRow !== undefined &&
    handoffRow.handoffKind === 'image-prepared'
  ) {
    if (handoffRow.resultDigest === 'failure:effect_failed') {
      const failedStatus = lastStatus !== null && lastStatus.phase === 'failed' ? lastStatus : null;
      return {
        state: 'failed',
        owner:
          failedStatus !== null && failedStatus.cause === 'contradictory_final' ? 'core' : 'host',
        reason: failedStatus !== null ? failedStatus.cause : 'effect_failed',
        failedCheck: null,
        settledAt: settledOrUpdated,
      };
    }
    return {
      state: 'succeeded',
      imageDigest: handoffRow.resultDigest,
      settledAt: settledOrUpdated,
    };
  }

  if (lastStatus !== null) {
    if (lastStatus.phase === 'succeeded') {
      const digest =
        record.kind === 'image' && typeof lastStatus.result.digest === 'string'
          ? lastStatus.result.digest
          : null;
      return {
        state: 'succeeded',
        imageDigest: digest,
        settledAt: settledOrUpdated,
      };
    }
    if (lastStatus.phase === 'failed') {
      return {
        state: 'failed',
        owner: lastStatus.cause === 'contradictory_final' ? 'core' : 'host',
        reason: lastStatus.cause,
        failedCheck: null,
        settledAt: settledOrUpdated,
      };
    }
    if (lastStatus.phase === 'unknown' && record.settledAt !== null) {
      return {
        state: 'unknown',
        reason: lastStatus.what,
        settledAt: record.settledAt,
      };
    }
    if (lastStatus.phase === 'absent') {
      if (lastStatus.proof.kind === 'never_started') {
        return { state: 'cancelled', reason: 'never_started', settledAt: settledOrUpdated };
      }
      if (lastStatus.proof.kind === 'exact_stop') {
        return { state: 'succeeded', imageDigest: null, settledAt: settledOrUpdated };
      }
      return { state: 'unknown', reason: lastStatus.proof.kind, settledAt: settledOrUpdated };
    }
  }
  if (record.settledAt !== null && record.contactLevel === 0) {
    return {
      state: 'cancelled',
      reason: 'withdrawn before exposure',
      settledAt: record.settledAt,
    };
  }
  return { state: 'open' };
}

function hydrateRecordState(input: {
  readonly row: typeof hostDesiredObjects.$inferSelect;
  readonly outboxRowsForObject: readonly ParsedStoredOutboxRow[];
  readonly obligationHooks: HostDesiredSyncObligationHooks;
}): DesiredObjectRecordState {
  const { record, meta } = parseStoredDesiredObjectRow(input.row);
  const spec = record.spec;
  const serializedMeta = record.settlementMeta;
  const obligations: DesiredBoundObligation[] = [];
  if (
    record.kind === 'image' &&
    input.obligationHooks.hasOpenImageAcquireObligation(
      serializedMeta,
      record.objectId,
      record.targetId
    ) === true
  ) {
    obligations.push({
      kind: 'image-acquire',
      obligationId: record.objectId,
      occurrenceId: record.objectId,
      open: true,
      receiptRequired: false,
    });
  }
  const deleteRequestId =
    record.kind === 'sandbox' && typeof spec.deleteRequestId === 'string'
      ? spec.deleteRequestId
      : null;
  if (
    record.kind === 'sandbox' &&
    deleteRequestId !== null &&
    input.obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, {
      targetId: record.targetId,
      incarnationId: record.objectId,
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
  } else if (meta.metaKind === 'sandbox' && meta.idleDeleteReceiptRequired) {
    if (deleteRequestId === null) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${record.objectId} requires idleDeleteReceiptRequired without spec.deleteRequestId.`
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
    record.kind === 'storage' &&
    input.obligationHooks.hasOpenRetirementInspectionObligation(record.objectId, {
      targetId: record.targetId,
      storageRef: typeof spec.storageRef === 'string' ? spec.storageRef : null,
      attachmentGeneration:
        typeof spec.attachmentGeneration === 'number' ? spec.attachmentGeneration : null,
    }) === true
  ) {
    obligations.push({
      kind: 'retirement-inspection',
      obligationId: record.objectId,
      occurrenceId: record.objectId,
      open: true,
      receiptRequired: true,
    });
  }
  const createRequestId =
    record.kind === 'sandbox' && typeof spec.createRequestId === 'string'
      ? spec.createRequestId
      : null;
  const hasOpenAllocation =
    record.kind === 'sandbox' &&
    createRequestId !== null &&
    input.obligationHooks.hasOpenCoreSandboxAllocation(createRequestId, {
      targetId: record.targetId,
      incarnationId: record.objectId,
    }) === true;

  const pendingOutbox = input.outboxRowsForObject.find((r) => r.state === 'pending');
  const completedOutbox =
    pendingOutbox === undefined
      ? input.outboxRowsForObject.find((r) => r.state === 'completed')
      : undefined;
  const handoff: DesiredHandoffState =
    pendingOutbox !== undefined
      ? {
          state: 'pending',
          handoffKind: pendingOutbox.handoffKind,
          originalKey: pendingOutbox.originalKey,
          resultDigest: pendingOutbox.resultDigest,
        }
      : completedOutbox !== undefined
        ? {
            state: 'completed',
            handoffId: completedOutbox.handoffId,
            handoffKind: completedOutbox.handoffKind,
            originalKey: completedOutbox.originalKey,
            resultDigest: completedOutbox.resultDigest,
            completedAt: completedOutbox.completedAt!,
          }
        : { state: 'none' };

  return {
    targetId: record.targetId,
    objectId: record.objectId,
    kind: record.kind,
    want: record.want,
    spec: record.spec,
    specDigest: record.specDigest,
    desiredRevision: record.desiredRevision,
    contactLevel: record.contactLevel,
    originEpochId: record.originEpochId,
    meta,
    stepOutcome: deriveStepOutcomeFromRealState(record, input.outboxRowsForObject),
    handoff,
    allocationState: hasOpenAllocation ? 'open' : 'none',
    obligations,
    lastStatus: record.lastStatus,
    lastObservedEpoch: record.lastObservedEpoch,
    lastObservedSeq: record.lastObservedSeq,
    lastObservedAttempt: record.lastObservedAttempt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    settledAt: record.settledAt,
    forgottenAt: record.forgottenAt,
  };
}

function loadTargetDecisionState(input: {
  readonly orm: ReturnType<typeof drizzle>;
  readonly targetId: string;
  readonly subjectObjectId: string | null;
  readonly checkHistoricalIds: readonly string[];
  readonly authoritativeReady: DesiredAuthoritativeReadyContext | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
}): DesiredObjectDecisionState {
  const {
    orm,
    targetId,
    subjectObjectId,
    checkHistoricalIds,
    authoritativeReady,
    obligationHooks,
  } = input;
  const rawRevRow = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  const targetRevision = parseStoredHostDesiredRevisionRow(rawRevRow);

  const rawOutboxRows = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(eq(hostNativeHandoffOutbox.targetId, targetId))
    .all();
  const parsedOutboxRows = rawOutboxRows.map(parseStoredOutboxRow);
  const outboxByObjectId = new Map<string, ParsedStoredOutboxRow[]>();
  const pendingOutbox: ParsedStoredOutboxRow[] = [];
  for (const ob of parsedOutboxRows) {
    const list = outboxByObjectId.get(ob.objectId);
    if (list !== undefined) list.push(ob);
    else outboxByObjectId.set(ob.objectId, [ob]);
    if (ob.state === 'pending') pendingOutbox.push(ob);
  }

  const rawActiveRows = orm
    .select()
    .from(hostDesiredObjects)
    .where(and(eq(hostDesiredObjects.targetId, targetId), isNull(hostDesiredObjects.forgottenAt)))
    .all();
  const activeObjects = rawActiveRows
    .map((row) => {
      const objOutbox = outboxByObjectId.get(row.objectId);
      return hydrateRecordState({
        row,
        outboxRowsForObject: objOutbox !== undefined ? objOutbox : [],
        obligationHooks,
      });
    })
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));

  let subject: DesiredObjectRecordState | null = null;
  if (subjectObjectId !== null) {
    const activeMatch = activeObjects.find((r) => r.objectId === subjectObjectId);
    if (activeMatch !== undefined) {
      subject = activeMatch;
    } else {
      const historicalRow = orm
        .select()
        .from(hostDesiredObjects)
        .where(
          and(
            eq(hostDesiredObjects.targetId, targetId),
            eq(hostDesiredObjects.objectId, subjectObjectId)
          )
        )
        .get();
      if (historicalRow !== undefined) {
        const histOutbox = outboxByObjectId.get(historicalRow.objectId);
        subject = hydrateRecordState({
          row: historicalRow,
          outboxRowsForObject: histOutbox !== undefined ? histOutbox : [],
          obligationHooks,
        });
      }
    }
  }

  const activeIdSet = new Set(activeObjects.map((r) => r.objectId));
  const historicalObjectIds: string[] = [];
  for (const id of checkHistoricalIds) {
    if (activeIdSet.has(id)) continue;
    const historicalRow = orm
      .select()
      .from(hostDesiredObjects)
      .where(and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, id)))
      .get();
    if (historicalRow !== undefined) {
      // B-R1: a closed (history) row decodes as strictly as an active row before it counts.
      parseStoredDesiredObjectRow(historicalRow);
      historicalObjectIds.push(id);
    }
  }

  assertTargetRowsAgree(targetId, targetRevision, activeObjects, subject);
  assertOutboxRowsAgree(orm, targetId, parsedOutboxRows, activeObjects, subject);

  return {
    targetId,
    targetRevision,
    activeObjects,
    subject,
    historicalObjectIds,
    pendingOutbox,
    authoritativeReady,
  };
}

/**
 * B-R1: Cross-row FORMAT-01 / FORMAT-02 invariants that no single row can state. A desired row
 * without its revision row, or a revision or send stamp above the target bound, is corrupt.
 */
function assertTargetRowsAgree(
  targetId: string,
  targetRevision: ParsedHostDesiredRevisionRow,
  activeObjects: readonly DesiredObjectRecordState[],
  subject: DesiredObjectRecordState | null
): void {
  const rows =
    subject !== null && !activeObjects.some((row) => row.objectId === subject.objectId)
      ? [...activeObjects, subject]
      : activeObjects;
  if (rows.length === 0) return;
  if (!targetRevision.exists) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Target ${targetId} has desired objects but no host_desired_revisions row.`
    );
  }
  const sentBound = targetRevision.lastSync !== null ? targetRevision.lastSync.sentRevision : null;
  for (const row of rows) {
    if (row.desiredRevision > targetRevision.revision) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${row.objectId} desired_revision ${row.desiredRevision} is above target revision ${targetRevision.revision}.`
      );
    }
    for (const stamp of [
      row.meta.runSentRevision,
      row.meta.absentSentRevision,
      row.meta.forgetSentRevision,
    ]) {
      if (stamp !== null && (sentBound === null || stamp > sentBound)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Desired object ${row.objectId} carries send stamp ${stamp} above the target last_sent_revision ${String(sentBound)}.`
        );
      }
    }
  }
}

function loadDecodedDesiredRow(
  orm: ReturnType<typeof drizzle>,
  targetId: string,
  objectId: string
): ParsedStoredDesiredObjectRow | null {
  const row = orm
    .select()
    .from(hostDesiredObjects)
    .where(
      and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, objectId))
    )
    .get();
  return row !== undefined ? parseStoredDesiredObjectRow(row) : null;
}

/**
 * B-R1: Every outbox row agrees with the desired row it hands off: same kind, the original key and
 * projection of the original action, and a stored status that the handoff digest can come from.
 */
function assertOutboxRowsAgree(
  orm: ReturnType<typeof drizzle>,
  targetId: string,
  outboxRows: readonly ParsedStoredOutboxRow[],
  activeObjects: readonly DesiredObjectRecordState[],
  subject: DesiredObjectRecordState | null
): void {
  for (const ob of outboxRows) {
    const fault = (detail: string): NanoHostDesiredObjectsRefusal =>
      new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained handoff outbox row ${ob.handoffId} ${detail}`
      );
    const loaded =
      activeObjects.find((row) => row.objectId === ob.objectId) ??
      (subject !== null && subject.objectId === ob.objectId ? subject : null);
    const decoded = loaded === null ? loadDecodedDesiredRow(orm, targetId, ob.objectId) : null;
    const kind = loaded !== null ? loaded.kind : decoded !== null ? decoded.record.kind : null;
    const meta = loaded !== null ? loaded.meta : decoded !== null ? decoded.meta : null;
    const spec = loaded !== null ? loaded.spec : decoded !== null ? decoded.record.spec : null;
    const lastStatus =
      loaded !== null ? loaded.lastStatus : decoded !== null ? decoded.record.lastStatus : null;
    const forgottenAt =
      loaded !== null ? loaded.forgottenAt : decoded !== null ? decoded.record.forgottenAt : null;
    if (kind === null || meta === null || spec === null) {
      throw fault('has no desired object row.');
    }
    if (ob.state === 'pending' && forgottenAt !== null) {
      throw fault('is pending for a closed desired object.');
    }
    if (ob.projection.handoffKind === 'image-prepared') {
      const proj = ob.projection;
      if (kind !== 'image' || meta.metaKind !== 'image-prepared') {
        throw fault('hands off a desired object without prepared-image metadata.');
      }
      if (
        proj.operation !== meta.operation ||
        proj.authoredArtifactId !== meta.authoredArtifactId ||
        proj.authoredArtifactVersion !== meta.authoredArtifactVersion ||
        proj.authoredContentDigest !== meta.authoredContentDigest ||
        proj.inputDigest !== meta.inputDigest ||
        (proj.originalExecutionRef === null) !== (meta.originalExecutionRef === null) ||
        (proj.originalExecutionRef !== null &&
          meta.originalExecutionRef !== null &&
          (proj.originalExecutionRef.executionId !== meta.originalExecutionRef.executionId ||
            proj.originalExecutionRef.stepId !== meta.originalExecutionRef.stepId))
      ) {
        throw fault('projection disagrees with the desired prepared-image metadata.');
      }
      const failure = ob.resultDigest === 'failure:effect_failed';
      const statusAgrees =
        ob.state === 'completed' ||
        (lastStatus !== null &&
          (lastStatus.phase === 'absent' ||
            (failure && lastStatus.phase === 'failed') ||
            (!failure &&
              lastStatus.phase === 'succeeded' &&
              lastStatus.result.digest === ob.resultDigest)));
      if (!statusAgrees) {
        throw fault('is pending but its result digest has no matching stored Host status.');
      }
    } else if (ob.projection.handoffKind === 'sandbox-runtime') {
      if (kind !== 'sandbox' || spec.deleteRequestId !== ob.projection.deleteRequestId) {
        throw fault('hands off a Sandbox stop for another desired object or delete request.');
      }
    } else if (kind !== 'storage') {
      throw fault('hands off a storage binding for a non-storage desired object.');
    }
  }
}

/**
 * B-R2 / B-1 / B-3: SOLE module-private SQLite writer for desired-object tables.
 * Takes ONLY `(sqlite, decision)` and executes every write via `runExactChanges`.
 */
function applyDesiredObjectDecisionInTx(
  sqlite: Database.Database,
  decision: DesiredObjectDecideOutput
): void {
  if (decision.disposition !== 'mutated') {
    return;
  }
  const orm = drizzle(sqlite);

  if (decision.blobOp.kind === 'insert') {
    runExactChanges(
      1,
      `insert host_object_blobs ${decision.blobOp.digest}`,
      orm.insert(hostObjectBlobs).values({
        digest: decision.blobOp.digest,
        byteLength: decision.blobOp.byteLength,
        contentBase64: decision.blobOp.contentBase64,
        createdAt: decision.blobOp.createdAt,
        schemaVersion: 1,
      })
    );
  }

  for (const op of decision.objectOps) {
    const rec = op.record;
    const serializedMeta = serializeStoredSettlementMetaForDb(rec.meta);
    const settlementMetaJson = canonicalJsonText(serializedMeta);
    const lastStatusJson = rec.lastStatus !== null ? canonicalJsonText(rec.lastStatus) : null;
    if (op.kind === 'insert') {
      runExactChanges(
        1,
        `insert host_desired_objects ${rec.objectId}`,
        orm.insert(hostDesiredObjects).values({
          targetId: rec.targetId,
          objectId: rec.objectId,
          kind: rec.kind,
          want: rec.want,
          specJson: canonicalJsonText(rec.spec),
          specDigest: rec.specDigest,
          desiredRevision: rec.desiredRevision,
          everContacted: rec.contactLevel,
          originEpochId: rec.originEpochId,
          settlementMetaJson,
          createdAt: rec.createdAt,
          updatedAt: rec.updatedAt,
          lastObservedEpoch: rec.lastObservedEpoch,
          lastObservedSeq: rec.lastObservedSeq,
          lastObservedAttempt: rec.lastObservedAttempt,
          lastStatusJson,
          settledAt: rec.settledAt,
          forgottenAt: rec.forgottenAt,
          schemaVersion: 1,
        })
      );
    } else {
      runExactChanges(
        1,
        `update host_desired_objects ${rec.objectId}`,
        orm
          .update(hostDesiredObjects)
          .set({
            want: rec.want,
            desiredRevision: rec.desiredRevision,
            everContacted: rec.contactLevel,
            settlementMetaJson,
            lastObservedEpoch: rec.lastObservedEpoch,
            lastObservedSeq: rec.lastObservedSeq,
            lastObservedAttempt: rec.lastObservedAttempt,
            lastStatusJson,
            settledAt: rec.settledAt,
            forgottenAt: rec.forgottenAt,
            updatedAt: rec.updatedAt,
          })
          .where(
            and(
              eq(hostDesiredObjects.targetId, rec.targetId),
              eq(hostDesiredObjects.objectId, rec.objectId)
            )
          )
      );
    }
  }

  for (const ob of decision.outboxOps) {
    if (ob.kind === 'insert') {
      runExactChanges(
        1,
        `insert host_native_handoff_outbox ${ob.handoffId}`,
        orm.insert(hostNativeHandoffOutbox).values({
          handoffId: ob.handoffId,
          targetId: ob.targetId,
          objectId: ob.objectId,
          handoffKind: ob.handoffKind,
          originalKey: ob.originalKey,
          resultDigest: ob.resultDigest,
          projectionJson: canonicalJsonText(ob.projection),
          state: 'pending',
          createdAt: ob.createdAt,
          completedAt: null,
          schemaVersion: 1,
        })
      );
    } else {
      runExactChanges(
        1,
        `complete host_native_handoff_outbox ${ob.handoffId}`,
        orm
          .update(hostNativeHandoffOutbox)
          .set({
            state: 'completed',
            completedAt: ob.completedAt,
          })
          .where(
            and(
              eq(hostNativeHandoffOutbox.handoffId, ob.handoffId),
              eq(hostNativeHandoffOutbox.state, 'pending')
            )
          )
      );
    }
  }

  if (decision.revisionOp.kind === 'insert') {
    runExactChanges(
      1,
      `insert host_desired_revisions ${decision.revisionOp.targetId}`,
      orm.insert(hostDesiredRevisions).values({
        targetId: decision.revisionOp.targetId,
        revision: decision.revisionOp.revision,
        lastSyncEpoch: decision.revisionOp.lastSyncEpoch,
        lastSyncGeneration: decision.revisionOp.lastSyncGeneration,
        lastSyncSeq: decision.revisionOp.lastSyncSeq,
        lastSyncDigest: decision.revisionOp.lastSyncDigest,
        lastSentRevision: decision.revisionOp.lastSentRevision,
        updatedAt: decision.revisionOp.updatedAt,
        schemaVersion: 1,
      })
    );
  } else if (decision.revisionOp.kind === 'update') {
    runExactChanges(
      1,
      `update host_desired_revisions ${decision.revisionOp.targetId}`,
      orm
        .update(hostDesiredRevisions)
        .set({
          revision: decision.revisionOp.revision,
          lastSyncEpoch: decision.revisionOp.lastSyncEpoch,
          lastSyncGeneration: decision.revisionOp.lastSyncGeneration,
          lastSyncSeq: decision.revisionOp.lastSyncSeq,
          lastSyncDigest: decision.revisionOp.lastSyncDigest,
          lastSentRevision: decision.revisionOp.lastSentRevision,
          updatedAt: decision.revisionOp.updatedAt,
        })
        .where(eq(hostDesiredRevisions.targetId, decision.revisionOp.targetId))
    );
  }

  for (const digest of decision.blobPruneDigests) {
    runExactChanges(
      1,
      `delete host_object_blobs ${digest}`,
      orm.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest))
    );
  }
}

/**
 * SOLE production driver calling `decideDesiredObjectTransition` -> `applyDesiredObjectDecisionInTx(sqlite, decision)`
 * -> journal step/allocation transitions in the same SQLite transaction (B-R2).
 */
function runDesiredTransaction(
  sqlite: Database.Database,
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent,
  obligationHooks: HostDesiredSyncObligationHooks
): DesiredObjectDecideOutput['reply'] {
  const decision = decideDesiredObjectTransition(state, event);
  if (decision.disposition === 'refused') {
    const err = decision.refusalError;
    throw new NanoHostDesiredObjectsRefusal(
      err !== null ? err.wireCode : 'nanohost_object_protocol_fault',
      err !== null ? err.reason : 'Desired object transition refused.',
      err !== null ? err.httpStatus : 409
    );
  }
  applyDesiredObjectDecisionInTx(sqlite, decision);
  if (decision.disposition === 'mutated') {
    for (const stepOp of decision.journalStepOps) {
      const serializedMeta = serializeStoredSettlementMeta(stepOp.meta);
      const res = obligationHooks.applyStepTransition({
        objectId: stepOp.objectId,
        targetId: stepOp.targetId,
        kind: stepOp.kind,
        spec: { ...stepOp.spec },
        meta: serializedMeta !== null ? { ...serializedMeta } : null,
        transition: stepOp.transition,
        observer: stepOp.transition.observer as HostDesiredSyncObserver | null,
        sanitizedStorageResult:
          stepOp.transition.sanitizedStorageResult !== null
            ? { ...stepOp.transition.sanitizedStorageResult }
            : null,
        observedAt: stepOp.observedAt,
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
          `Bound Core obligation ${stepOp.transition.obligationKind} (${stepOp.transition.obligationId}) could not be settled.`
        );
      }
    }
    for (const allocOp of decision.journalAllocationOps) {
      const settledAlloc = obligationHooks.applyAllocationTransition({
        targetId: allocOp.targetId,
        incarnationId: allocOp.incarnationId,
        transition: allocOp.transition,
      });
      if (!settledAlloc && allocOp.transition.nextState !== 'settled-ready') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Bound Core sandbox allocation ${allocOp.transition.createRequestId} could not be closed (${allocOp.transition.nextState}).`
        );
      }
    }
  }
  return decision.reply;
}

function validateAndPrepareBlob(
  orm: ReturnType<typeof drizzle>,
  blob: z.infer<typeof ControlHostObjectBlobSchema> | null
): {
  readonly digest: string;
  readonly byteLength: number;
  readonly contentBase64: string;
} | null {
  if (blob === null) return null;
  const bytes = Buffer.from(blob.contentBase64, 'base64');
  if (bytes.byteLength !== blob.byteLength || bytes.byteLength > HOST_OBJECT_BLOB_MAX_BYTES) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Object blob ${blob.digest} byteLength disagrees with decoded content length.`,
      400
    );
  }
  const actualDigest = `sha256:${sha256Hex(bytes)}`;
  if (actualDigest !== blob.digest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Object blob content digest (${actualDigest}) disagrees with declared digest (${blob.digest}).`,
      400
    );
  }
  const existing = orm
    .select()
    .from(hostObjectBlobs)
    .where(eq(hostObjectBlobs.digest, blob.digest))
    .get();
  if (existing !== undefined) {
    const parsedExisting = parseStoredObjectBlobRow(existing);
    if (!parsedExisting.body.equals(bytes)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Object blob ${blob.digest} conflicts with already stored bytes.`
      );
    }
    return null;
  }
  return {
    digest: blob.digest,
    byteLength: blob.byteLength,
    contentBase64: bytes.toString('base64'),
  };
}

/**
 * B-4 / B-R5: Single unified admission validator and fact resolver for `upsert` and `admit-sandbox-allocation`.
 * Mints the private `ValidatedDesiredAdmission` brand.
 */
function validateHostDesiredObjectAdmission(input: {
  readonly orm: ReturnType<typeof drizzle>;
  readonly targetId: string;
  readonly object: HostDesiredObject;
  readonly callerMeta: StoredSettlementMeta;
  readonly originEpochId: string | null;
  readonly blob: z.infer<typeof ControlHostObjectBlobSchema> | null;
  readonly obligationHooks: HostDesiredSyncObligationHooks;
  readonly observedAt: string;
}): ValidatedDesiredAdmission {
  const { orm, targetId, object, originEpochId, blob, obligationHooks, observedAt } = input;
  const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(targetId);
  const specDigest = sha256CanonicalJson(object.spec);
  let callerMeta = input.callerMeta;

  if (object.kind === 'sandbox') {
    // The entry parser already parsed this Sandbox spec once (B-R1); reuse it.
    const parsedSandboxSpec = { data: object.spec };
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
    if (callerMeta.metaKind === 'sandbox' && callerMeta.idleDeleteReceiptRequired) {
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
    const serializedCallerMeta = serializeStoredSettlementMeta(callerMeta);
    const existingDesired = orm
      .select({ objectId: hostDesiredObjects.objectId })
      .from(hostDesiredObjects)
      .where(
        and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, object.id))
      )
      .get();
    const hasAttempt =
      obligationHooks.hasSchedulerExecutionAttempt(parsedSandboxSpec.data.attemptId) === true;
    const resolvedStep = obligationHooks.resolveExecutionStepBinding({
      kind: 'sandbox.allocate',
      targetId,
      objectId: object.id,
      meta: serializedCallerMeta,
      requireOpen: object.want === 'run' && existingDesired === undefined,
      expectedCreateRequestId: parsedSandboxSpec.data.createRequestId,
    });
    if (resolvedStep.kind === 'invalid') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        resolvedStep.reason
      );
    }
    if (resolvedStep.kind === 'bound' && !hasAttempt) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Core Sandbox allocation ${parsedSandboxSpec.data.createRequestId} requires an existing scheduler execution attempt (${parsedSandboxSpec.data.attemptId}).`
      );
    }
    let sandboxAllocation: { readonly executionId: string; readonly stepId: string } | null = null;
    let admitAllocation = false;
    if (object.want === 'run' && hasAttempt) {
      const expectedExecutionId = `sandbox-allocation:${parsedSandboxSpec.data.createRequestId}`;
      const expectedStepId = `admit:${parsedSandboxSpec.data.incarnationId}`;
      if (
        callerMeta.metaKind === 'sandbox' &&
        callerMeta.originalExecutionRef !== null &&
        (callerMeta.originalExecutionRef.executionId !== expectedExecutionId ||
          callerMeta.originalExecutionRef.stepId !== expectedStepId)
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
      if (callerMeta.metaKind === 'sandbox') {
        callerMeta = {
          ...callerMeta,
          originalExecutionRef: {
            executionId: sandboxAllocation.executionId,
            stepId: sandboxAllocation.stepId,
          },
          attemptId: parsedSandboxSpec.data.attemptId,
          createRequestId: parsedSandboxSpec.data.createRequestId,
        };
      }
    }
    return {
      [VALIDATED_DESIRED_ADMISSION_BRAND]: true,
      targetId,
      object,
      specDigest,
      resolvedOriginEpochId: parsedSandboxSpec.data.originPhysicalEpoch,
      authoritativeReady,
      callerMeta,
      sandboxAllocation,
      initialObligations,
      admitAllocation,
      blobInsert: null,
    };
  }

  if (object.kind === 'image') {
    const initialObligations: DesiredBoundObligation[] = [];
    const serializedCallerMeta = serializeStoredSettlementMeta(callerMeta);
    let blobInsert: ValidatedDesiredAdmission['blobInsert'] = null;
    if (object.spec.operation === 'build') {
      if (!HEX_REQUEST_ID_RE.test(object.id)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
      const identityCheck = obligationHooks.validatePreparedImageIdentity(serializedCallerMeta);
      if (!identityCheck.ok || identityCheck.identity.operation !== 'image.build') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          identityCheck.ok
            ? `Image build desired object ${object.id} requires operation image.build.`
            : identityCheck.reason,
          400
        );
      }
      const stepBinding = obligationHooks.resolveExecutionStepBinding({
        kind: 'image.build',
        targetId,
        objectId: object.id,
        meta: serializedCallerMeta,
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
      if (
        !SHA256_DIGEST_RE.test(object.spec.dockerfileDigest) ||
        !Number.isSafeInteger(object.spec.dockerfileByteLength) ||
        object.spec.dockerfileByteLength <= 0
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build desired object ${object.id} has invalid dockerfileDigest or dockerfileByteLength.`,
          400
        );
      }
      if (blob !== null) {
        if (
          blob.digest !== object.spec.dockerfileDigest ||
          blob.byteLength !== object.spec.dockerfileByteLength
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} blob disagrees with spec dockerfileDigest/dockerfileByteLength.`,
            400
          );
        }
        blobInsert = validateAndPrepareBlob(orm, blob);
      } else {
        const storedBlob = orm
          .select()
          .from(hostObjectBlobs)
          .where(eq(hostObjectBlobs.digest, object.spec.dockerfileDigest))
          .get();
        if (storedBlob === undefined) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} references missing dockerfile blob ${object.spec.dockerfileDigest}.`,
            400
          );
        }
        const verifiedStored = parseStoredObjectBlobRow(storedBlob);
        if (verifiedStored.byteLength !== object.spec.dockerfileByteLength) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image build desired object ${object.id} stored blob length disagrees with spec.`,
            400
          );
        }
      }
    } else if (object.spec.operation === 'acquire') {
      if (callerMeta.metaKind === 'image-prepared') {
        if (!HEX_REQUEST_ID_RE.test(object.id)) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Prepared image acquire ${object.id} must use a 64-character lowercase hex request ID.`,
            400
          );
        }
        const identityCheck = obligationHooks.validatePreparedImageIdentity(serializedCallerMeta);
        if (!identityCheck.ok || identityCheck.identity.operation !== 'image.acquire') {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            identityCheck.ok
              ? `Prepared image acquire ${object.id} requires operation image.acquire.`
              : identityCheck.reason,
            400
          );
        }
      }
      const stepBinding = obligationHooks.resolveExecutionStepBinding({
        kind: 'image.acquire',
        targetId,
        objectId: object.id,
        meta: serializedCallerMeta,
        requireOpen: object.want === 'run',
        expectedImageReference: object.spec.imageReference,
        expectedAuthoritativeReady: authoritativeReady,
      });
      if (stepBinding.kind === 'invalid') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          stepBinding.reason,
          400
        );
      }
      if (stepBinding.kind === 'bound') {
        if (callerMeta.metaKind !== 'image-prepared' || callerMeta.originalExecutionRef === null) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Image acquire ${object.id} cannot omit originalExecutionRef for a bound Core intent.`,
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
      } else if (
        callerMeta.metaKind === 'image-prepared' &&
        callerMeta.originalExecutionRef !== null
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image acquire ${object.id} originalExecutionRef failed resolution.`,
          400
        );
      }
      if (blob !== null) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image acquire ${object.id} cannot attach a build-input blob.`,
          400
        );
      }
    } else if (blob !== null) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Image inspect ${object.id} cannot attach a build-input blob.`,
        400
      );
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
      specDigest,
      resolvedOriginEpochId: resolvedEpoch,
      authoritativeReady,
      callerMeta,
      sandboxAllocation: null,
      initialObligations,
      admitAllocation: false,
      blobInsert,
    };
  }

  // storage / transfer
  if (blob !== null) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired object ${object.kind} ${object.id} cannot attach a build-input blob.`,
      400
    );
  }
  const initialObligations: DesiredBoundObligation[] = [];
  if (object.kind === 'storage') {
    const spec = object.spec;
    if (
      obligationHooks.hasOpenRetirementInspectionObligation(object.id, {
        targetId,
        storageRef: spec.storageRef,
        attachmentGeneration:
          'attachmentGeneration' in spec && typeof spec.attachmentGeneration === 'number'
            ? spec.attachmentGeneration
            : null,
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
    specDigest,
    resolvedOriginEpochId: resolvedEpoch,
    authoritativeReady,
    callerMeta,
    sandboxAllocation: null,
    initialObligations,
    admitAllocation: false,
    blobInsert: null,
  };
}

/** A-1: Strictly reads ONLY the last accepted Host Sync coordinates from `host_desired_revisions` (all-or-none 5-tuple, zero object decode). */
export function readNanoHostLastSync(
  sqlite: Database.Database,
  targetId: string
): StoredHostDesiredSyncCoordinates | null {
  const orm = drizzle(sqlite);
  const revRow = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  const parsed = parseStoredHostDesiredRevisionRow(revRow);
  if (parsed.lastSync === null) return null;
  return {
    epoch: parsed.lastSync.epoch,
    generation: parsed.lastSync.generation,
    seq: parsed.lastSync.seq,
    digest: parsed.lastSync.digest,
  };
}

/** Reads the durable active desired set for one target from `core.sqlite`. */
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
  const revRow = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  const parsedRev = parseStoredHostDesiredRevisionRow(revRow);
  const lastSync: StoredHostDesiredSyncCoordinates | null = parsedRev.exists
    ? parsedRev.lastSync !== null
      ? {
          epoch: parsedRev.lastSync.epoch,
          generation: parsedRev.lastSync.generation,
          seq: parsedRev.lastSync.seq,
          digest: parsedRev.lastSync.digest,
        }
      : { epoch: null, generation: null, seq: null, digest: null }
    : null;
  const rawObjects = orm
    .select()
    .from(hostDesiredObjects)
    .where(and(eq(hostDesiredObjects.targetId, targetId), isNull(hostDesiredObjects.forgottenAt)))
    .all();
  const parsedRows = rawObjects
    .map(parseStoredDesiredObjectRow)
    .sort((left, right) => compareCodeUnits(left.record.objectId, right.record.objectId));
  return {
    revision: parsedRev.revision,
    objects: parsedRows.map((entry) => entry.object),
    records: parsedRows.map((entry) => entry.record),
    lastSync,
  };
}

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
  return row !== undefined ? parseStoredDesiredObjectRow(row).record : null;
}

/** Reads and verifies one durable content-addressed build-input blob from `core.sqlite` (FORMAT-03). */
export function readNanoHostObjectBlob(
  sqlite: Database.Database,
  digest: string
): { readonly digest: string; readonly byteLength: number; readonly body: Buffer } | null {
  const orm = drizzle(sqlite);
  const row = orm.select().from(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest)).get();
  return row !== undefined ? parseStoredObjectBlobRow(row) : null;
}

/** Reads and strictly decodes one `host_native_handoff_outbox` row by canonical `(targetId, objectId, handoffKind)`. */
export function readHostNativeHandoffOutboxRow<
  K extends 'image-prepared' | 'sandbox-runtime' | 'storage-binding',
>(
  sqlite: Database.Database,
  targetId: string,
  objectId: string,
  handoffKind: K
): {
  readonly handoffId: string;
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: K;
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly projection: Extract<ParsedOutboxProjection, { readonly handoffKind: K }>;
  readonly state: 'pending' | 'completed';
  readonly createdAt: string;
  readonly completedAt: string | null;
} | null {
  const orm = drizzle(sqlite);
  const handoffId = `${targetId}:${objectId}:${handoffKind}`;
  const row = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(eq(hostNativeHandoffOutbox.handoffId, handoffId))
    .get();
  if (row === undefined) return null;
  const parsed = parseStoredOutboxRow(row);
  if (parsed.handoffKind !== handoffKind || parsed.projection.handoffKind !== handoffKind) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${handoffId} handoffKind (${parsed.handoffKind}) disagrees with requested kind ${handoffKind}.`
    );
  }
  return {
    handoffId: parsed.handoffId,
    targetId: parsed.targetId,
    objectId: parsed.objectId,
    handoffKind,
    originalKey: parsed.originalKey,
    resultDigest: parsed.resultDigest,
    projection: parsed.projection as Extract<ParsedOutboxProjection, { readonly handoffKind: K }>,
    state: parsed.state,
    createdAt: parsed.createdAt,
    completedAt: parsed.completedAt,
  };
}

/** Applies one atomic durable mutation to Core's desired-object set inside the `core.sqlite` writer transaction. */
export function applyNanoHostDesiredObjectsMutation(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks: HostDesiredSyncObligationHooks,
  pinnedReady: DesiredAuthoritativeReadyContext | null,
  observedAt: string
): ControlNanoHostDesiredObjectsResult {
  assertControlProductWriter(sqlite);
  return withExactRowRefusal(() =>
    applyNanoHostDesiredObjectsMutationInner(
      sqlite,
      rawInput,
      obligationHooks,
      pinnedReady,
      observedAt
    )
  );
}

function applyNanoHostDesiredObjectsMutationInner(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks: HostDesiredSyncObligationHooks,
  rawPinnedReady: DesiredAuthoritativeReadyContext | null,
  rawObservedAt: string
): ControlNanoHostDesiredObjectsResult {
  const input = parseRawDesiredObjectsCommand(rawInput);
  const pinnedReady = parseAuthoritativeReadyPin(rawPinnedReady);
  const observedAt = parseObservedAt(rawObservedAt);
  const orm = drizzle(sqlite);

  if (input.kind === 'admit-sandbox-allocation' || input.kind === 'upsert') {
    const isAllocation = input.kind === 'admit-sandbox-allocation';
    const targetId = input.targetId;
    const object: HostDesiredObject = input.object;
    const rawOriginEpochId = isAllocation
      ? input.object.spec.originPhysicalEpoch
      : input.originEpochId;
    const rawBlob = input.kind === 'upsert' ? input.blob : null;

    if (
      input.kind === 'admit-sandbox-allocation' &&
      !obligationHooks.hasSchedulerExecutionAttempt(input.object.spec.attemptId)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Core Sandbox allocation ${input.object.spec.createRequestId} requires an existing scheduler execution attempt (${input.object.spec.attemptId}).`
      );
    }

    const validated = validateHostDesiredObjectAdmission({
      orm,
      targetId,
      object,
      callerMeta: input.callerMeta,
      originEpochId: rawOriginEpochId,
      blob: rawBlob,
      obligationHooks,
      observedAt,
    });
    const state = loadTargetDecisionState({
      orm,
      targetId,
      subjectObjectId: object.id,
      checkHistoricalIds: [],
      authoritativeReady: validated.authoritativeReady,
      obligationHooks,
    });
    const reply = runDesiredTransaction(
      sqlite,
      state,
      {
        kind: 'admit',
        replyKind: isAllocation ? 'admit-sandbox-allocation' : 'upsert',
        object: validated.object,
        specDigest: validated.specDigest,
        resolvedOriginEpochId: validated.resolvedOriginEpochId,
        pinnedReady,
        callerMeta: validated.callerMeta,
        initialObligations: validated.initialObligations,
        admitAllocation: validated.admitAllocation,
        sandboxAllocation: validated.sandboxAllocation,
        blobInsert: validated.blobInsert,
        observedAt,
      },
      obligationHooks
    );
    return reply as ControlNanoHostDesiredObjectsResult;
  }

  if (input.kind === 'withdraw' || input.kind === 'stage-transfer') {
    const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(input.targetId);
    const state = loadTargetDecisionState({
      orm,
      targetId: input.targetId,
      subjectObjectId: input.objectId,
      checkHistoricalIds: [],
      authoritativeReady,
      obligationHooks,
    });
    if (input.kind === 'withdraw') {
      let explicitObligation: DesiredBoundObligation | null = null;
      const sandboxWithdrawPatch = input.withdrawPatch;
      if (
        state.subject !== null &&
        state.subject.kind === 'sandbox' &&
        sandboxWithdrawPatch !== null &&
        sandboxWithdrawPatch.idleDeleteReceiptRequired === true
      ) {
        // The subject spec was parsed once by the strict row decoder.
        const subjectSpec = state.subject.spec as HostSandboxObjectSpec;
        const hasOpen =
          obligationHooks.hasOpenIdleDeleteObligation(subjectSpec.deleteRequestId, {
            targetId: input.targetId,
            incarnationId: input.objectId,
            sandboxBindingRef: subjectSpec.sandboxBindingRef,
            attemptId: subjectSpec.attemptId,
          }) === true;
        if (!hasOpen) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Sandbox desired object ${input.objectId} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
          );
        }
        explicitObligation = {
          kind: 'idle-delete',
          obligationId: `idle-cleanup:${subjectSpec.deleteRequestId}`,
          occurrenceId: subjectSpec.deleteRequestId,
          open: true,
          receiptRequired: true,
        };
      }
      const reply = runDesiredTransaction(
        sqlite,
        state,
        {
          kind: 'withdraw',
          objectId: input.objectId,
          advanceRequestId: input.advanceRequestId,
          explicitObligation,
          sandboxWithdrawPatch,
          observedAt,
        },
        obligationHooks
      );
      return reply as ControlNanoHostDesiredObjectsResult;
    }

    const stagePatch = input.stagePatch;
    if (stagePatch !== null && state.subject !== null && state.subject.kind === 'transfer') {
      // The staged digest must fit the stored transfer spec (parsed once by the row decoder).
      const stageConflict = transferStageConflict(
        state.subject.spec as HostTransferObjectSpec,
        stagePatch.kind === 'export' ? stagePatch.stagedExport : null,
        stagePatch.kind === 'collect' ? stagePatch.stagedCollect : null
      );
      if (stageConflict !== null) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Transfer ${input.objectId} ${stageConflict}`
        );
      }
    }
    const reply = runDesiredTransaction(
      sqlite,
      state,
      {
        kind: 'stage-transfer',
        objectId: input.objectId,
        advanceRequestId: input.advanceRequestId,
        pinnedReady,
        stagePatch,
        observedAt,
      },
      obligationHooks
    );
    return reply as ControlNanoHostDesiredObjectsResult;
  }

  if (input.kind === 'withdraw-core-sandbox-allocation') {
    const outcome = obligationHooks.withdrawCoreSandboxAllocation({
      targetId: input.targetId,
      createRequestId: input.createRequestId,
      observedAt,
    });
    const rawRevRow = orm
      .select()
      .from(hostDesiredRevisions)
      .where(eq(hostDesiredRevisions.targetId, input.targetId))
      .get();
    const parsedRev = parseStoredHostDesiredRevisionRow(rawRevRow);
    return {
      kind: 'withdraw-core-sandbox-allocation',
      revision: parsedRev.revision,
      withdrawn: outcome.withdrawn,
      want: outcome.want,
    };
  }

  // apply-sync: single load -> decide -> apply pass (B-R2).
  const { inventory } = input;
  const authoritativeReady = obligationHooks.readAuthoritativeReadyFacts(input.targetId);
  const state = loadTargetDecisionState({
    orm,
    targetId: input.targetId,
    subjectObjectId: null,
    checkHistoricalIds: inventory.objects.map((o) => o.id),
    authoritativeReady,
    obligationHooks,
  });
  const observer: HostDesiredSyncObserver | null =
    input.observer !== null
      ? {
          targetId: input.targetId,
          identityId: input.observer.identityId,
          deploymentId: input.observer.deploymentId,
          physicalEpoch: inventory.session.physicalEpoch,
          connectionGeneration: inventory.session.connectionGeneration,
          receiptStoreId: input.observer.receiptStoreId,
        }
      : null;

  const activeById = new Map(state.activeObjects.map((row) => [row.objectId, row]));
  const reportFactsByObjectId: Record<
    string,
    {
      readonly epochReplacementFenceVerified: boolean;
      readonly operatorFenceAttestationVerified: boolean;
      readonly acquisitionDecisionDigest: string | null;
      readonly storageInspectRefusedReason: string | null;
      readonly sanitizedStorageResult: Readonly<Record<string, unknown>> | null;
      readonly sandboxStopHandoffDigest: string | null;
      readonly sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null;
    }
  > = {};

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (row === undefined) continue;
    let epochReplacementFenceVerified = false;
    let operatorFenceAttestationVerified = false;
    let acquisitionDecisionDigest: string | null = null;
    let storageInspectRefusedReason: string | null = null;
    let sanitizedStorageResult: Readonly<Record<string, unknown>> | null = null;
    let sandboxStopHandoffDigest: string | null = null;
    let sandboxStopHandoffProjection: Readonly<Record<string, unknown>> | null = null;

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

    if (row.kind === 'image' && row.meta.metaKind === 'image-prepared') {
      const serializedMeta = serializeStoredSettlementMeta(row.meta);
      if (
        serializedMeta !== null &&
        status.phase === 'succeeded' &&
        typeof status.result.digest === 'string' &&
        SHA256_DIGEST_RE.test(status.result.digest)
      ) {
        const prepared = obligationHooks.prepareImageResultSettlement({
          objectId: row.objectId,
          meta: serializedMeta,
          outcome: { kind: 'success', imageDigest: status.result.digest },
          observer,
        });
        acquisitionDecisionDigest = prepared !== null ? prepared.acquisitionDecisionDigest : null;
      } else if (serializedMeta !== null && status.phase === 'failed') {
        const prepared = obligationHooks.prepareImageResultSettlement({
          objectId: row.objectId,
          meta: serializedMeta,
          outcome: { kind: 'failure', failureCode: 'effect_failed' },
          observer,
        });
        acquisitionDecisionDigest = prepared !== null ? prepared.acquisitionDecisionDigest : null;
      }
    } else if (
      row.kind === 'sandbox' &&
      status.phase === 'absent' &&
      status.proof.kind === 'exact_stop'
    ) {
      const deleteRequestId =
        typeof row.spec.deleteRequestId === 'string' ? row.spec.deleteRequestId : null;
      const hasOpenIdleDelete = row.obligations.some((o) => o.kind === 'idle-delete' && o.open);
      const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
      if (deleteRequestId !== null && HEX_REQUEST_ID_RE.test(deleteRequestId)) {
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
        if (hasOpenIdleDelete) {
          const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse(receiptResult);
          if (!parsedReceipt.success) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              `Host Sandbox ${row.objectId} stop proof failed receipt schema validation.`
            );
          }
          sandboxStopHandoffDigest = sha256CanonicalJson(parsedReceipt.data);
          sandboxStopHandoffProjection = {
            deleteRequestId,
            receiptResult: parsedReceipt.data,
            observer,
          };
        }
      }
    } else if (
      row.kind === 'storage' &&
      status.phase === 'succeeded' &&
      row.spec.operation === 'inspect'
    ) {
      const sanitized = trySanitizeStorageInspectResult(status.result);
      if (!sanitized.ok) {
        storageInspectRefusedReason = sanitized.reason;
      } else {
        sanitizedStorageResult = { ...sanitized.data };
        const hasOpenRetirement = row.obligations.some(
          (o) => o.kind === 'retirement-inspection' && o.open
        );
        if (hasOpenRetirement) {
          const prepared = obligationHooks.prepareRetirementInspectionSettlement({
            requestId: row.objectId,
            result: sanitized.data,
            observer,
          });
          if (prepared !== null && typeof prepared === 'object' && 'refused' in prepared) {
            storageInspectRefusedReason = prepared.reason;
          }
        }
      }
    }

    reportFactsByObjectId[row.objectId] = {
      epochReplacementFenceVerified,
      operatorFenceAttestationVerified,
      acquisitionDecisionDigest,
      storageInspectRefusedReason,
      sanitizedStorageResult,
      sandboxStopHandoffDigest,
      sandboxStopHandoffProjection,
    };
  }

  const reply = runDesiredTransaction(
    sqlite,
    state,
    {
      kind: 'apply-sync',
      pinnedReady,
      inventory,
      inventoryDigest: sha256CanonicalJson(inventory),
      observer,
      reportFactsByObjectId,
      observedAt,
    },
    obligationHooks
  );
  return reply as ControlNanoHostDesiredObjectsResult;
}

/**
 * Reconciles one pending `host_native_handoff_outbox` entry strictly from durable Core + Native facts (B-R2 / B-5).
 * Caller supplies ONLY `(targetId, objectId, handoffKind)`.
 */
export function reconcileNativeHandoffOutboxInTx(
  sqlite: Database.Database,
  rawInput: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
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
    reconcileNativeHandoffOutboxInner(sqlite, rawInput, obligationHooks)
  );
}

function reconcileNativeHandoffOutboxInner(
  sqlite: Database.Database,
  rawInput: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  },
  obligationHooks: HostDesiredSyncObligationHooks
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
} | null {
  const input = parseReconcileOutboxCommand(rawInput);
  const orm = drizzle(sqlite);
  const state = loadTargetDecisionState({
    orm,
    targetId: input.targetId,
    subjectObjectId: input.objectId,
    checkHistoricalIds: [],
    authoritativeReady: null,
    obligationHooks,
  });
  if (state.subject === null) return null;
  const handoffId = `${input.targetId}:${input.objectId}:${input.handoffKind}`;
  const outboxRow = state.pendingOutbox.find((row) => row.handoffId === handoffId);
  if (outboxRow === undefined || outboxRow.state !== 'pending') {
    return null;
  }

  const existing = state.subject;
  const observedAt = new Date().toISOString();
  let receiverDecision: 'pending' | 'verified' | 'refused' = 'pending';
  let stepTerminalVerified = false;
  let idleDeleteClosed = false;

  if (input.handoffKind === 'image-prepared') {
    if (outboxRow.projection.handoffKind !== 'image-prepared') return null;
    if (existing.meta.metaKind !== 'image-prepared') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired image ${existing.objectId} is missing prepared-image metadata for pending handoff ${handoffId}.`
      );
    }
    const proj = outboxRow.projection;
    // B-5: Paired outbox/desired consistency check (no silent downgrade on missing ref or digest).
    if (
      proj.operation !== existing.meta.operation ||
      proj.authoredArtifactId !== existing.meta.authoredArtifactId ||
      proj.authoredArtifactVersion !== existing.meta.authoredArtifactVersion ||
      proj.authoredContentDigest !== existing.meta.authoredContentDigest ||
      proj.inputDigest !== existing.meta.inputDigest ||
      (existing.meta.originalExecutionRef !== null) !== (proj.originalExecutionRef !== null) ||
      (existing.meta.originalExecutionRef !== null && proj.acquisitionDecisionDigest === null) ||
      (existing.meta.originalExecutionRef !== null &&
        proj.originalExecutionRef !== null &&
        (existing.meta.originalExecutionRef.executionId !== proj.originalExecutionRef.executionId ||
          existing.meta.originalExecutionRef.stepId !== proj.originalExecutionRef.stepId))
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Outbox projection ${handoffId} disagrees with desired image metadata.`
      );
    }
    const nativeVerified = obligationHooks.verifyNativeHandoffReceipt({
      targetId: input.targetId,
      objectId: input.objectId,
      handoffKind: input.handoffKind,
      originalKey: outboxRow.originalKey,
      resultDigest: outboxRow.resultDigest,
      meta: { ...outboxRow.rawProjection },
    });
    if (nativeVerified === true) {
      receiverDecision = 'verified';
      const expectedOutcome =
        outboxRow.resultDigest === 'failure:effect_failed' ? 'failure' : 'success';
      const serializedDesiredMeta = serializeStoredSettlementMeta(existing.meta);
      stepTerminalVerified = obligationHooks.isBoundCoreExecutionStepTerminal({
        kind: proj.operation,
        targetId: input.targetId,
        objectId: input.objectId,
        meta: { ...outboxRow.rawProjection },
        desiredMeta: serializedDesiredMeta,
        pendingAcquisitionDecisionDigest: proj.acquisitionDecisionDigest,
        expectedOutcome,
      });
    }
  } else if (input.handoffKind === 'sandbox-runtime') {
    if (outboxRow.projection.handoffKind !== 'sandbox-runtime') return null;
    const proj = outboxRow.projection;
    const serializedMeta = serializeStoredSettlementMeta(existing.meta);
    const subjectSpec = existing.spec as HostSandboxObjectSpec;
    // B-F12: Verify Native receipt FIRST before settling any open Core idle-delete obligation.
    const nativeVerified =
      obligationHooks.verifyNativeHandoffReceipt({
        targetId: input.targetId,
        objectId: input.objectId,
        handoffKind: input.handoffKind,
        originalKey: outboxRow.originalKey,
        resultDigest: outboxRow.resultDigest,
        meta: {
          ...(serializedMeta !== null ? serializedMeta : {}),
          deleteRequestId: proj.deleteRequestId,
          sandboxBindingRef: subjectSpec.sandboxBindingRef,
        },
      }) === true;
    if (nativeVerified) {
      const openIdle = existing.obligations.find((o) => o.kind === 'idle-delete' && o.open);
      if (openIdle !== undefined) {
        const prepared = obligationHooks.prepareIdleDeleteSettlement({
          deleteRequestId: proj.deleteRequestId,
          receiptResult: { ...proj.receiptResult },
          observer: proj.observer,
        });
        if (typeof prepared === 'function') {
          const settled = prepared();
          if (settled) {
            receiverDecision = 'verified';
            stepTerminalVerified = true;
            idleDeleteClosed = true;
          }
        }
      } else {
        receiverDecision = 'verified';
        stepTerminalVerified = true;
      }
    }
  } else {
    // storage-binding
    const nativeVerified =
      obligationHooks.verifyNativeHandoffReceipt({
        targetId: input.targetId,
        objectId: input.objectId,
        handoffKind: input.handoffKind,
        originalKey: outboxRow.originalKey,
        resultDigest: outboxRow.resultDigest,
        meta: { ...outboxRow.rawProjection },
      }) === true;
    if (nativeVerified) {
      receiverDecision = 'verified';
      stepTerminalVerified = true;
    }
  }

  const reply = runDesiredTransaction(
    sqlite,
    state,
    {
      kind: 'complete-handoff',
      objectId: input.objectId,
      handoffId,
      handoffKind: input.handoffKind,
      originalKey: outboxRow.originalKey,
      resultDigest: outboxRow.resultDigest,
      receiverDecision,
      refusalReason: null,
      stepTerminalVerified,
      idleDeleteClosed,
      observedAt,
    },
    obligationHooks
  );
  if (reply === null || reply.kind !== 'handoff-reconciled') {
    return null;
  }
  return { revision: reply.revision, record: reply.record };
}
