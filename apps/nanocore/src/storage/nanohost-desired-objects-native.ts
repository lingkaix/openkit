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
  HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  HostObjectWantSchema,
  HostSandboxObjectSpecSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { assertControlProductWriter } from './control-product-writer.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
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
import {
  hostDesiredObjects,
  hostDesiredRevisions,
  hostNativeHandoffOutbox,
  hostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

/** Maximum durable build-input blob length persisted in `host_object_blobs` (FORMAT-03). */
const HOST_OBJECT_BLOB_MAX_BYTES = 262_144;

/** External callers may only admit (`run`) or withdraw (`absent`); `forget` is owner-internal only. */
export const HostExternalDesiredWantSchema = z.enum(['run', 'absent']);
export type HostExternalDesiredWant = z.infer<typeof HostExternalDesiredWantSchema>;

const ExternalHostDesiredObjectSchema = HostDesiredObjectSchema.refine(
  (object) => object.want !== 'forget',
  { message: 'Public desired-object upsert cannot set want to forget.' }
);

const ControlHostObjectBlobSchema = z
  .object({
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    byteLength: z.number().int().min(1).max(HOST_OBJECT_BLOB_MAX_BYTES),
    contentBase64: z.string().min(1),
  })
  .strict();

/** Stored durable view of one Core desired object and its last observed Host status. */
export const StoredNanoHostDesiredObjectSchema = z
  .object({
    targetId: z.string().min(1),
    objectId: z.string().min(1),
    kind: z.enum(['image', 'sandbox', 'storage', 'transfer']),
    want: HostObjectWantSchema,
    spec: z.record(z.string(), z.unknown()),
    specDigest: z.string().min(1),
    desiredRevision: z.number().int().positive(),
    /** S1: true iff `contactLevel >= 1` ("possibly delivered" — emitted in a committed Sync or Host reported). */
    everContacted: z.boolean(),
    /** S1 FORMAT-02 tri-state exposure level: 0 = never emitted, 1 = possibly delivered, 2 = Host reported. */
    contactLevel: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
    /** S1: true iff `contactLevel === 2` ("Host reported"). */
    hostReported: z.boolean().optional(),
    originEpochId: z.string().nullable(),
    settlementMeta: z.record(z.string(), z.unknown()).nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    lastObservedEpoch: z.string().nullable(),
    lastObservedSeq: z.number().int().nullable(),
    lastObservedAttempt: z.number().int().nullable(),
    lastStatus: HostObjectStatusSchema.nullable(),
    settledAt: z.string().nullable(),
    forgottenAt: z.string().nullable(),
  })
  .strict();
export type StoredNanoHostDesiredObject = z.infer<typeof StoredNanoHostDesiredObjectSchema>;

const ControlHostSyncObserverSchema = z
  .object({
    identityId: z.string().min(1),
    deploymentId: z.string().min(1),
    receiptStoreId: z.string().min(1),
  })
  .strict();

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
    scope?: {
      readonly targetId: string;
      readonly incarnationId: string;
      readonly sandboxBindingRef?: string | undefined;
      readonly attemptId?: string | undefined;
    }
  ): boolean;
  cancelOpenIdleDeleteObligation?(
    deleteRequestId: string,
    decision?: DesiredStepTransition,
    scope?: {
      readonly targetId: string;
      readonly incarnationId: string;
      readonly sandboxBindingRef?: string | undefined;
      readonly attemptId?: string | undefined;
    }
  ): boolean;
  prepareIdleDeleteSettlement(input: {
    readonly deleteRequestId: string;
    readonly receiptResult: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | { readonly refused: true; readonly reason: string } | null;
  hasOpenRetirementInspectionObligation(requestId: string): boolean;
  prepareRetirementInspectionSettlement(input: {
    readonly requestId: string;
    readonly result: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | { readonly refused: true; readonly reason: string } | null;
  prepareRetirementInspectionUnknownSettlement?(input: {
    readonly requestId: string;
  }): (() => boolean) | null;
  prepareImageResultSettlement?(input: {
    readonly objectId: string;
    readonly meta: Record<string, unknown>;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' };
    readonly observer: HostDesiredSyncObserver | null;
  }): { readonly commit: () => boolean; readonly acquisitionDecisionDigest: string } | null;
  hasSchedulerExecutionAttempt?(attemptId: string): boolean;
  admitSandboxAllocation?(input: {
    readonly targetId: string;
    readonly spec: z.output<typeof HostSandboxObjectSpecSchema>;
    readonly observedAt: string;
  }): { readonly executionId: string; readonly stepId: string };
  withdrawCoreSandboxAllocation?(input: {
    readonly targetId: string;
    readonly createRequestId: string;
    readonly observedAt: string;
  }): { readonly withdrawn: boolean; readonly want: 'run' | 'absent' | 'forget' | null };
  /** Reads the authoritative Ready physical Epoch for `targetId` from Native storage (S5 / B08). */
  readAuthoritativeTargetEpoch?(targetId: string): string | null | undefined;
  /** Verifies that a matching committed Native handoff receipt exists before `complete-handoff` forgets (WB3 / DB07). */
  verifyNativeHandoffReceipt?(input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly meta: Record<string, unknown>;
  }): boolean;
  /** Returns whether the bound Core `image.acquire` step is still open (`intent`, root open) (S3 / B03 / DB03). */
  hasOpenImageAcquireObligation?(
    meta: Record<string, unknown> | null,
    expectedObjectId?: string
  ): boolean;
  /** Cancels an open bound Core `image.acquire` step at mark-0 or valid `never_started` withdrawal inside the same Core tx (S2 / B18 / D29 / DB03 / DB10). */
  cancelOpenImageAcquireObligation?(
    meta: Record<string, unknown> | null,
    observedAt: string,
    decision?: DesiredStepTransition,
    expectedObjectId?: string
  ): boolean;
  /** Returns whether the bound Core `image.acquire` step was already cancelled (S2 / B18 / DB03). */
  isCancelledImageAcquireStep?(
    meta: Record<string, unknown> | null,
    expectedObjectId?: string
  ): boolean;
  /** Returns whether `sandbox-allocation:<createRequestId>` is still open for this exact `(targetId, incarnationId)` (S3/S10 / B20 / D17). */
  hasOpenCoreSandboxAllocation?(
    createRequestId: string,
    occurrence?: { readonly targetId: string; readonly incarnationId: string }
  ): boolean;
  /** Closes an open `sandbox-allocation:<createRequestId>` step and root for this exact `(targetId, incarnationId)` inside the same Core tx (S3/S10 / B20 / D17). */
  cancelOrSettleCoreSandboxAllocation?(
    input: {
      readonly createRequestId: string;
      readonly targetId?: string | undefined;
      readonly incarnationId?: string | undefined;
      readonly state: 'cancelled' | 'failed';
      readonly observedAt: string;
    },
    transition?: DesiredAllocationTransition
  ): boolean;
}

function buildAuthoritativeReadyContext(
  targetId: string,
  originEpochId: string
): DesiredAuthoritativeReadyContext {
  return {
    deploymentId: targetId,
    identityId: targetId,
    targetId,
    physicalEpoch: originEpochId,
    connectionGeneration: 1,
    receiptStoreId: targetId,
    connectionId: targetId,
  };
}

function loadDesiredObjectDecisionState(input: {
  readonly targetId: string;
  readonly objectId: string;
  readonly kind: 'image' | 'sandbox' | 'storage' | 'transfer';
  readonly currentRevision: number;
  readonly existing: typeof hostDesiredObjects.$inferSelect | null;
  readonly originEpochId?: string | null | undefined;
  readonly obligationHooks?: HostDesiredSyncObligationHooks | undefined;
}): DesiredObjectDecisionState {
  const { targetId, objectId, kind, currentRevision, existing, obligationHooks } = input;
  const epoch = input.originEpochId ?? existing?.originEpochId ?? targetId;
  if (!existing) {
    return {
      targetId,
      objectId,
      kind,
      currentRevision,
      existing: null,
      authoritativeReady: buildAuthoritativeReadyContext(targetId, epoch),
      existingReceipt: { status: 'absent' },
    };
  }
  const spec = JSON.parse(existing.specJson) as Record<string, unknown>;
  const meta = existing.settlementMetaJson
    ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
    : null;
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
    obligationHooks?.hasOpenImageAcquireObligation?.(meta, existing.objectId) === true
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
    obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId, {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
      sandboxBindingRef:
        typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : undefined,
      attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : undefined,
    }) === true
  ) {
    obligations.push({
      kind: 'idle-delete',
      obligationId: `idle-cleanup:${deleteRequestId}`,
      occurrenceId: deleteRequestId,
      open: true,
      receiptRequired: meta?.idleDeleteReceiptRequired === true,
    });
  }
  if (
    existing.kind === 'storage' &&
    obligationHooks?.hasOpenRetirementInspectionObligation(existing.objectId) === true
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
    obligationHooks?.hasOpenCoreSandboxAllocation?.(createRequestId, {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
    }) === true;
  const pendingHandoff = isPlainRecord(meta?.pendingNativeHandoff)
    ? meta.pendingNativeHandoff
    : null;
  const completedHandoff = isPlainRecord(meta?.completedNativeHandoff)
    ? meta.completedNativeHandoff
    : null;
  const handoff: DesiredHandoffState = pendingHandoff
    ? {
        state: 'pending',
        handoffKind: pendingHandoff.handoffKind as DesiredHandoffState extends {
          readonly state: 'pending';
          readonly handoffKind: infer K;
        }
          ? K
          : 'image-prepared',
        originalKey: String(pendingHandoff.originalKey ?? ''),
        resultDigest: String(pendingHandoff.resultDigest ?? ''),
      }
    : completedHandoff
      ? {
          state: 'completed',
          handoffKind: completedHandoff.handoffKind as DesiredHandoffState extends {
            readonly state: 'completed';
            readonly handoffKind: infer K;
          }
            ? K
            : 'image-prepared',
          originalKey: String(completedHandoff.originalKey ?? ''),
          resultDigest: String(completedHandoff.resultDigest ?? ''),
          completedAt: String(completedHandoff.completedAt ?? existing.updatedAt),
        }
      : { state: 'none' };
  const lastStatus = existing.lastStatusJson
    ? (JSON.parse(existing.lastStatusJson) as HostObjectStatus)
    : null;
  const stepOutcome: DesiredStepOutcome =
    existing.settledAt !== null
      ? { state: 'succeeded', settledAt: existing.settledAt }
      : { state: 'open' };
  const recordState: DesiredObjectRecordState = {
    targetId: existing.targetId,
    objectId: existing.objectId,
    kind: existing.kind,
    want: existing.want,
    spec,
    specDigest: existing.specDigest,
    desiredRevision: existing.desiredRevision,
    contactLevel: normalizeContactLevel(existing.everContacted),
    originEpochId: existing.originEpochId ?? targetId,
    incarnationId,
    createRequestId,
    stepOutcome,
    handoff,
    allocationState: hasOpenAllocation ? 'open' : 'none',
    obligations,
    lastStatus,
    refusalRecords: [],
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
    authoritativeReady: buildAuthoritativeReadyContext(targetId, epoch),
    existingReceipt: { status: 'absent' },
  };
}

/** Single production driver calling `decideDesiredObjectTransition` for all desired-object state transitions (R7, Rule e). */
function runDesiredObjectDecision(
  state: DesiredObjectDecisionState,
  event: DesiredObjectDecideEvent
): DesiredObjectDecideOutput {
  return decideDesiredObjectTransition(state, event);
}

function persistDesiredObjectRowInsert(
  orm: ReturnType<typeof drizzle>,
  decision: DesiredObjectDecideOutput,
  values: typeof hostDesiredObjects.$inferInsert
): void {
  if (decision.disposition === 'refused') return;
  orm.insert(hostDesiredObjects).values(values).run();
}

function persistDesiredObjectRowUpdate(
  orm: ReturnType<typeof drizzle>,
  decision: DesiredObjectDecideOutput,
  targetId: string,
  objectId: string,
  patch: Partial<typeof hostDesiredObjects.$inferInsert>
): void {
  if (decision.disposition === 'refused') return;
  orm
    .update(hostDesiredObjects)
    .set(patch)
    .where(
      and(eq(hostDesiredObjects.targetId, targetId), eq(hostDesiredObjects.objectId, objectId))
    )
    .run();
}

function applyDesiredAllocationTransition(
  obligationHooks: HostDesiredSyncObligationHooks | undefined,
  transition: DesiredAllocationTransition,
  scope: { readonly targetId: string; readonly incarnationId: string }
): boolean {
  const state = transition.nextState === 'closed-cancelled' ? 'cancelled' : 'failed';
  return (
    obligationHooks?.cancelOrSettleCoreSandboxAllocation?.(
      {
        createRequestId: transition.createRequestId,
        targetId: scope.targetId,
        incarnationId: scope.incarnationId,
        state,
        observedAt: transition.observedAt,
      },
      transition
    ) === true
  );
}

/** Closed external mutation union for the durable Core desired-object store (no public forget or settledAt). */
export const ControlNanoHostDesiredObjectsInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('upsert'),
      targetId: z.string().min(1),
      object: ExternalHostDesiredObjectSchema,
      originEpochId: z.string().min(1).nullable().optional(),
      settlementMeta: z.record(z.string(), z.unknown()).nullable().optional(),
      blob: ControlHostObjectBlobSchema.optional(),
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('advance-want'),
      targetId: z.string().min(1),
      objectId: z.string().min(1),
      want: HostExternalDesiredWantSchema,
      settlementMetaPatch: z.record(z.string(), z.unknown()).nullable().optional(),
      advanceRequestId: z.string().min(1).optional(),
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('admit-sandbox-allocation'),
      targetId: z.string().min(1),
      spec: HostSandboxObjectSpecSchema,
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply-sync'),
      targetId: z.string().min(1),
      inventory: HostObjectInventorySchema,
      observer: ControlHostSyncObserverSchema.optional(),
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('withdraw-core-sandbox-allocation'),
      targetId: z.string().min(1),
      createRequestId: z.string().min(1),
      observedAt: z.string().min(1),
    })
    .strict(),
]);
export type ControlNanoHostDesiredObjectsInput = z.infer<
  typeof ControlNanoHostDesiredObjectsInputSchema
>;

/** Closed result union for durable Core desired-object mutations. */
export const ControlNanoHostDesiredObjectsResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('upsert'),
      revision: z.number().int().nonnegative(),
      record: StoredNanoHostDesiredObjectSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('advance-want'),
      revision: z.number().int().nonnegative(),
      record: StoredNanoHostDesiredObjectSchema.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('admit-sandbox-allocation'),
      revision: z.number().int().nonnegative(),
      record: StoredNanoHostDesiredObjectSchema,
      executionId: z.string().min(1),
      stepId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply-sync'),
      revision: z.number().int().nonnegative(),
      objects: z.array(HostDesiredObjectSchema),
      records: z.array(StoredNanoHostDesiredObjectSchema),
      observedUpdates: z.array(
        z
          .object({
            record: StoredNanoHostDesiredObjectSchema,
            status: HostObjectStatusSchema,
            wasSettled: z.boolean(),
          })
          .strict()
      ),
      untrackedObjects: z.array(HostObjectStatusSchema),
      coreSettledObjectIds: z.array(z.string().min(1)),
      pendingNativeHandoffs: z
        .array(
          z
            .object({
              objectId: z.string().min(1),
              handoffKind: z.enum(['image-prepared', 'sandbox-runtime', 'storage-binding']),
              originalKey: z.string().min(1),
              resultDigest: z.string().min(1),
              acquisitionDecisionDigest: z.string().min(1).optional(),
            })
            .strict()
        )
        .optional(),
      perObjectRefusals: z
        .array(
          z
            .object({
              objectId: z.string().min(1),
              seq: z.number().int().nonnegative(),
              disposition: z.enum(['non-proof', 'contradictory-final']),
              reason: z.string().min(1),
            })
            .strict()
        )
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('withdraw-core-sandbox-allocation'),
      revision: z.number().int().nonnegative(),
      withdrawn: z.boolean(),
      want: HostObjectWantSchema.nullable(),
    })
    .strict(),
]);
export type ControlNanoHostDesiredObjectsResult = z.infer<
  typeof ControlNanoHostDesiredObjectsResultSchema
>;

/** Typed domain refusal from the durable desired-object owner (R2, DA-4). */
export class NanoHostDesiredObjectsRefusal extends Error {
  public constructor(
    public readonly code:
      | 'nanohost_object_set_bound_exceeded'
      | 'nanohost_object_spec_conflict'
      | 'nanohost_object_sync_rejected'
      | 'nanohost_object_protocol_fault',
    message: string,
    public readonly status: 409 | 400 = 409
  ) {
    super(message);
    this.name = 'NanoHostDesiredObjectsRefusal';
  }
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
  const settlementMeta = row.settlementMetaJson
    ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
    : null;
  const lastStatus = row.lastStatusJson
    ? HostObjectStatusSchema.parse(JSON.parse(row.lastStatusJson))
    : null;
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

/** Last accepted Host Sync coordinates for one target (`host_desired_revisions`, FORMAT-01). */
export interface StoredHostDesiredSyncCoordinates {
  readonly epoch: string | null;
  readonly generation: number | null;
  readonly seq: number | null;
  readonly digest: string | null;
}

/** Reads the durable active desired set for one target from `core.sqlite` in one atomic SQL query. */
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

/**
 * Shared Sync envelope validator (S4/S9/B01) used by both read-worker preflight and in-tx `apply-sync`.
 * Verifies monotonic generation/seq, exact canonical digest on repeated seq, appliedRevision bound,
 * duplicate object IDs, active-object completeness, and observer receiptStoreId before any side effect.
 */
export function validateHostObjectSyncEnvelope(input: {
  readonly currentRevision: number;
  readonly lastSync: StoredHostDesiredSyncCoordinates | null;
  readonly activeObjects: ReadonlyArray<{
    readonly objectId: string;
    readonly want: 'run' | 'absent' | 'forget';
    readonly desiredRevision: number;
  }>;
  readonly inventory: z.output<typeof HostObjectInventorySchema>;
  readonly observerReceiptStoreId?: string | undefined;
}): {
  readonly syncDigest: string;
  readonly reportedById: Map<string, HostObjectStatus>;
} {
  const { currentRevision, lastSync, activeObjects, inventory, observerReceiptStoreId } = input;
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
    if (
      row.want !== 'forget' &&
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
    observerReceiptStoreId !== undefined &&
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
export function doesRetainedExactStopCoverSandboxRequest(
  record: StoredNanoHostDesiredObject | null | undefined,
  request: {
    readonly incarnationId: string;
    readonly sandboxId?: string | undefined;
    readonly originPhysicalEpoch?: string | undefined;
    readonly observingPhysicalEpoch?: string | undefined;
    readonly deleteRequestId?: string | undefined;
  }
): boolean {
  if (!record || record.kind !== 'sandbox') return false;
  const status = record.lastStatus;
  let proof: {
    readonly kind: 'exact_stop';
    readonly incarnationId: string;
    readonly sandboxId: string;
    readonly originPhysicalEpoch: string;
    readonly observingPhysicalEpoch: string;
    readonly writerObservation: Record<string, unknown>;
  } | null = null;
  if (
    status &&
    status.kind === 'sandbox' &&
    status.phase === 'absent' &&
    status.proof.kind === 'exact_stop'
  ) {
    proof = status.proof;
  } else {
    // RB14: After a locked creation failure (`lastStatus.phase === 'failed'`), a verified post-failure
    // `exact_stop` is retained in `settlementMeta.retainedExactStopProof` without overwriting `lastStatus`.
    const retained = record.settlementMeta?.retainedExactStopProof;
    if (
      isPlainRecord(retained) &&
      retained.kind === 'exact_stop' &&
      typeof retained.incarnationId === 'string' &&
      typeof retained.sandboxId === 'string' &&
      typeof retained.originPhysicalEpoch === 'string' &&
      typeof retained.observingPhysicalEpoch === 'string' &&
      isPlainRecord(retained.writerObservation)
    ) {
      proof = {
        kind: 'exact_stop',
        incarnationId: retained.incarnationId,
        sandboxId: retained.sandboxId,
        originPhysicalEpoch: retained.originPhysicalEpoch,
        observingPhysicalEpoch: retained.observingPhysicalEpoch,
        writerObservation: retained.writerObservation,
      };
    }
  }
  if (!proof) return false;
  const parsedSpec = HostSandboxObjectSpecSchema.safeParse(record.spec);
  if (!parsedSpec.success) return false;
  const spec = parsedSpec.data;
  if (
    proof.incarnationId !== record.objectId ||
    proof.incarnationId !== request.incarnationId ||
    proof.incarnationId !== spec.incarnationId ||
    proof.sandboxId !== spec.sandboxId ||
    (request.sandboxId !== undefined && proof.sandboxId !== request.sandboxId) ||
    proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
    (record.originEpochId !== null && proof.originPhysicalEpoch !== record.originEpochId) ||
    (request.originPhysicalEpoch !== undefined &&
      proof.originPhysicalEpoch !== request.originPhysicalEpoch) ||
    proof.observingPhysicalEpoch !== proof.originPhysicalEpoch ||
    (request.observingPhysicalEpoch !== undefined &&
      proof.observingPhysicalEpoch !== request.observingPhysicalEpoch) ||
    (request.deleteRequestId !== undefined && spec.deleteRequestId !== request.deleteRequestId)
  ) {
    return false;
  }
  const hasWriterObservation = Object.keys(proof.writerObservation).length > 0;
  if (
    hasWriterObservation &&
    !SandboxStoppedWriterObservationSchema.safeParse(proof.writerObservation).success
  ) {
    return false;
  }
  return true;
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
export interface StoredHostNativeHandoffOutboxRow {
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
  const exists = orm.get(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_native_handoff_outbox'`
  );
  if (exists === undefined) return;
  const handoffId = makeNativeHandoffId(input.targetId, input.objectId, input.handoffKind);
  const existing = orm
    .select()
    .from(hostNativeHandoffOutbox)
    .where(eq(hostNativeHandoffOutbox.handoffId, handoffId))
    .get();
  if (existing) return;
  orm
    .insert(hostNativeHandoffOutbox)
    .values({
      handoffId,
      targetId: input.targetId,
      objectId: input.objectId,
      handoffKind: input.handoffKind,
      originalKey: input.originalKey,
      resultDigest: input.resultDigest,
      projectionJson: canonicalJsonText(input.projection),
      state: 'pending',
      createdAt: input.observedAt,
      completedAt: null,
    })
    .run();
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
] as const;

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

export function validateHostDesiredObjectAdmission(
  object: HostDesiredObject,
  settlementMeta?: Record<string, unknown> | null,
  originEpochId?: string | null,
  context?: {
    readonly targetId?: string | undefined;
    readonly obligationHooks?: HostDesiredSyncObligationHooks | undefined;
  }
): { readonly resolvedOriginEpochId: string | null } {
  assertNoReservedInternalSettlementMeta(settlementMeta);
  const authoritativeEpoch =
    context?.targetId && context?.obligationHooks?.readAuthoritativeTargetEpoch
      ? context.obligationHooks.readAuthoritativeTargetEpoch(context.targetId)
      : undefined;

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
    if (
      originEpochId !== undefined &&
      originEpochId !== parsedSandboxSpec.data.originPhysicalEpoch
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Sandbox desired object ${object.id} originEpochId conflicts with spec.originPhysicalEpoch.`
      );
    }
    // S5 (B08): New Sandbox run admission must match the authoritative Ready physical Epoch.
    if (object.want === 'run' && authoritativeEpoch !== undefined) {
      if (
        authoritativeEpoch === null ||
        parsedSandboxSpec.data.originPhysicalEpoch !== authoritativeEpoch
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Sandbox desired object ${object.id} originPhysicalEpoch (${parsedSandboxSpec.data.originPhysicalEpoch}) does not match the authoritative Ready Epoch.`
        );
      }
    }
    // S4 (B06 / D03): idleDeleteReceiptRequired unconditionally requires an open Core idle-delete occurrence.
    if (settlementMeta?.idleDeleteReceiptRequired === true && context?.obligationHooks) {
      const hasOpen = context.obligationHooks.hasOpenIdleDeleteObligation(
        parsedSandboxSpec.data.deleteRequestId
      );
      if (!hasOpen) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${object.id} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
        );
      }
    }
    return { resolvedOriginEpochId: parsedSandboxSpec.data.originPhysicalEpoch };
  }

  if (object.kind === 'image') {
    const spec = object.spec as { readonly operation?: unknown };
    const metaOp = settlementMeta?.operation;
    if (
      spec.operation === 'build' ||
      metaOp === 'image.build' ||
      hasPreparedImageSettlementMeta(settlementMeta ?? null)
    ) {
      if (!HEX_REQUEST_ID_RE.test(object.id)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image desired object ${object.id} must use a 64-character lowercase hex request ID.`,
          400
        );
      }
    }
    // S5 (B08 / D07): Image run admission derives and verifies originEpochId from authoritative Ready Epoch.
    if (authoritativeEpoch !== undefined) {
      if (
        originEpochId !== undefined &&
        originEpochId !== null &&
        authoritativeEpoch !== null &&
        originEpochId !== authoritativeEpoch
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Image desired object ${object.id} originEpochId conflicts with the authoritative Ready Epoch.`
        );
      }
      if (authoritativeEpoch !== null) {
        return { resolvedOriginEpochId: authoritativeEpoch };
      }
      if (object.want === 'run') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image desired object ${object.id} admission requires a provable authoritative Ready Epoch.`
        );
      }
    }
    if (
      originEpochId !== undefined &&
      originEpochId !== null &&
      !isEntityId('hepoch', originEpochId)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Image desired object ${object.id} has an invalid originEpochId.`
      );
    }
    return { resolvedOriginEpochId: originEpochId ?? null };
  }

  if (object.kind === 'transfer' && settlementMeta) {
    for (const key of IMMUTABLE_STAGED_META_KEYS) {
      if (settlementMeta[key] !== undefined) {
        validateStagedTransferMetaEntry(key, settlementMeta[key]);
      }
    }
  }

  // S5 (B08): Physical objects (transfer, storage) derive and verify originEpochId from authoritative Ready Epoch.
  if (authoritativeEpoch !== undefined) {
    if (
      originEpochId !== undefined &&
      originEpochId !== null &&
      authoritativeEpoch !== null &&
      originEpochId !== authoritativeEpoch
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Physical ${object.kind} desired object ${object.id} originEpochId conflicts with the authoritative Ready Epoch.`
      );
    }
    if (authoritativeEpoch !== null) {
      return { resolvedOriginEpochId: authoritativeEpoch };
    }
    if (object.want === 'run') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Physical ${object.kind} desired object ${object.id} admission requires a provable authoritative Ready Epoch.`
      );
    }
  }
  if (
    originEpochId !== undefined &&
    originEpochId !== null &&
    !isEntityId('hepoch', originEpochId)
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Physical ${object.kind} desired object ${object.id} has an invalid originEpochId.`
    );
  }
  return { resolvedOriginEpochId: originEpochId ?? null };
}

function mergeSettlementMeta(
  existingJson: string | null,
  patch: Record<string, unknown> | null | undefined
): string | null {
  if (!patch) return existingJson;
  assertNoReservedInternalSettlementMeta(patch);
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  const cleanedPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      cleanedPatch[key] = value;
    }
  }
  for (const key of IMMUTABLE_SETTLEMENT_META_KEYS) {
    if (Object.hasOwn(cleanedPatch, key)) {
      if (key === 'originalExecutionRef' && base[key] === undefined) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          'Desired object originalExecutionRef can only be bound at initial admission.'
        );
      }
      if (base[key] !== undefined) {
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
  if (Object.keys(cleanedPatch).length === 0) {
    return existingJson;
  }
  const merged = { ...base, ...cleanedPatch };
  const mergedJson = canonicalJsonText(merged);
  return existingJson !== null && mergedJson === existingJson ? existingJson : mergedJson;
}

function appendRefusedEvidenceMeta(
  existingJson: string | null,
  entry: { readonly seq: number; readonly epoch: string; readonly reason: string }
): { readonly nextJson: string | null; readonly added: boolean } {
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  const existingList = Array.isArray(base.refusedEvidence)
    ? (base.refusedEvidence as Array<{
        readonly seq?: unknown;
        readonly epoch?: unknown;
        readonly reason?: unknown;
      }>)
    : [];
  const alreadyRecorded = existingList.some(
    (item) => item.seq === entry.seq && item.epoch === entry.epoch
  );
  if (alreadyRecorded) {
    return { nextJson: existingJson, added: false };
  }
  const nextList = [...existingList.slice(-15), entry];
  return {
    nextJson: canonicalJsonText({ ...base, refusedEvidence: nextList }),
    added: true,
  };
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
  orm
    .insert(hostObjectBlobs)
    .values({
      digest: blob.digest,
      byteLength: blob.byteLength,
      contentBase64: blob.contentBase64,
      createdAt: observedAt,
      schemaVersion: 1,
    })
    .run();
}

function pruneUnreferencedObjectBlobs(
  sqlite: Database.Database,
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
      orm.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, digest)).run();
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
  orm
    .insert(hostDesiredRevisions)
    .values({
      targetId,
      revision: 0,
      lastSyncEpoch: null,
      lastSyncGeneration: null,
      lastSyncSeq: null,
      lastSyncDigest: null,
      updatedAt: observedAt,
      schemaVersion: 1,
    })
    .run();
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

function hasPreparedImageSettlementMeta(value: Record<string, unknown> | null): boolean {
  if (!value) return false;
  return (
    (value.operation === 'image.acquire' || value.operation === 'image.build') &&
    typeof value.authoredArtifactId === 'string' &&
    value.authoredArtifactVersion === 1 &&
    typeof value.authoredContentDigest === 'string' &&
    typeof value.inputDigest === 'string'
  );
}

function attemptOfStatus(status: HostObjectStatus): number | null {
  return 'attempt' in status ? status.attempt : null;
}

function statusIndicatesContact(status: HostObjectStatus): boolean {
  if (status.phase === 'queued') return false;
  if (status.phase === 'absent' && status.proof.kind === 'never_started') return false;
  return true;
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

/**
 * Class 3 (S1–S10): Single withdrawal transition owner called by `upsert(want='absent')` and `advance-want`.
 * Mark-0 withdrawal cancels open Core obligations (idle-delete, Core-only sandbox allocation for exact
 * `(targetId, incarnationId, createRequestId)` [B20/D17], or bound image.acquire [B18/D29]) and advances
 * `want` directly to `'forget'` in one tx.
 */
function transitionDesiredObjectWithdrawal(input: {
  readonly existing: typeof hostDesiredObjects.$inferSelect;
  readonly existingMeta: Record<string, unknown> | null;
  readonly requestedWant: 'run' | 'absent' | 'forget';
  readonly currentRevision: number;
  readonly observedAt: string;
  readonly obligationHooks?: HostDesiredSyncObligationHooks | undefined;
}): {
  readonly targetWant: 'run' | 'absent' | 'forget';
  readonly markZeroCancelled: boolean;
  readonly decision: DesiredObjectDecideOutput;
} {
  const { existing, existingMeta, requestedWant, currentRevision, observedAt, obligationHooks } =
    input;
  const state = loadDesiredObjectDecisionState({
    targetId: existing.targetId,
    objectId: existing.objectId,
    kind: existing.kind,
    currentRevision,
    existing,
    obligationHooks,
  });
  if (requestedWant !== 'absent') {
    const decision = runDesiredObjectDecision(state, {
      kind: 'admit',
      originalKey: {
        kind: 'host-desired-object',
        scope: existing.targetId,
        key: existing.objectId,
      },
      inputDigest: existing.specDigest,
      spec: state.existing!.spec,
      specDigest: existing.specDigest,
      pinnedReady: state.authoritativeReady,
      initialObligations: [],
      admitAllocation: false,
      observedAt,
    });
    return { targetWant: requestedWant, markZeroCancelled: false, decision };
  }
  const decision = runDesiredObjectDecision(state, {
    kind: 'withdraw',
    originalKey: {
      kind: 'host-desired-object',
      scope: existing.targetId,
      key: `withdraw:${existing.objectId}`,
    },
    inputDigest: existing.specDigest,
    reason: 'advance-want',
    targetWant: 'absent',
    observedAt,
  });
  if (
    decision.disposition !== 'mutated' ||
    !decision.nextObject ||
    decision.nextObject.want !== 'forget' ||
    existing.want !== 'run' ||
    existing.everContacted !== 0
  ) {
    return { targetWant: requestedWant, markZeroCancelled: false, decision };
  }
  if (existing.kind === 'sandbox') {
    const spec = JSON.parse(existing.specJson) as {
      readonly deleteRequestId?: unknown;
      readonly createRequestId?: unknown;
      readonly sandboxBindingRef?: unknown;
      readonly attemptId?: unknown;
    };
    const deleteRequestId = typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
    const createRequestId = typeof spec.createRequestId === 'string' ? spec.createRequestId : null;
    const idleScope = {
      targetId: existing.targetId,
      incarnationId: existing.objectId,
      sandboxBindingRef:
        typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : undefined,
      attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : undefined,
    };
    let cancelled = false;
    // RB03 / WB2: Bind idle-delete cancellation strictly to this exact Sandbox's scope so a mark-0
    // sibling carrying the same deleteRequestId cannot cancel an exposed Sandbox's idle-delete step.
    if (
      deleteRequestId &&
      obligationHooks?.cancelOpenIdleDeleteObligation?.(deleteRequestId, undefined, idleScope)
    ) {
      cancelled = true;
    }
    for (const allocationTransition of decision.allocationTransitions) {
      if (
        applyDesiredAllocationTransition(obligationHooks, allocationTransition, {
          targetId: existing.targetId,
          incarnationId: existing.objectId,
        })
      ) {
        cancelled = true;
      }
    }
    const hadOpenCoreDuty =
      cancelled ||
      (deleteRequestId !== null &&
        obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId, idleScope) === true) ||
      (createRequestId !== null &&
        obligationHooks?.hasOpenCoreSandboxAllocation?.(createRequestId, {
          targetId: existing.targetId,
          incarnationId: existing.objectId,
        }) === true);
    if (cancelled || !hadOpenCoreDuty) {
      return { targetWant: 'forget', markZeroCancelled: true, decision };
    }
    return { targetWant: requestedWant, markZeroCancelled: false, decision };
  }
  if (existing.kind === 'image') {
    const hasOpen =
      obligationHooks?.hasOpenImageAcquireObligation?.(existingMeta, existing.objectId) === true;
    if (
      !hasOpen ||
      obligationHooks?.cancelOpenImageAcquireObligation?.(
        existingMeta,
        observedAt,
        decision.stepTransitions[0],
        existing.objectId
      )
    ) {
      return { targetWant: 'forget', markZeroCancelled: true, decision };
    }
    return { targetWant: requestedWant, markZeroCancelled: false, decision };
  }
  // RB02 / S2(a): Storage and transfer withdrawals at contactLevel === 0 also forget directly via decide.
  return { targetWant: 'forget', markZeroCancelled: true, decision };
}

interface PendingNativeHandoffDescriptor {
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly acquisitionDecisionDigest?: string | undefined;
  readonly projection?: Record<string, unknown> | undefined;
}

interface DesiredObjectTransitionContext {
  readonly inventory: z.output<typeof HostObjectInventorySchema>;
  readonly observer: HostDesiredSyncObserver | null;
  readonly observedAt: string;
  readonly obligationHooks?: HostDesiredSyncObligationHooks | undefined;
}

type DesiredObjectStatusTransition =
  | {
      readonly action: 'frozen-ignore';
      readonly refusedReason?: string | undefined;
      readonly replayPendingHandoff?: PendingNativeHandoffDescriptor | undefined;
    }
  | {
      readonly action: 'non-proof';
      readonly reason: string;
    }
  | {
      readonly action: 'contradictory-final';
      readonly reason: string;
      readonly adjudicatedStatus: HostObjectStatus;
      readonly preparedSettlements?: ReadonlyArray<() => boolean> | undefined;
    }
  | {
      readonly action: 'terminal-absent';
      readonly preparedSettlements?: ReadonlyArray<() => boolean> | undefined;
    }
  | {
      readonly action: 'pending-handoff';
      readonly handoff: PendingNativeHandoffDescriptor;
      readonly preparedSettlements?: ReadonlyArray<() => boolean> | undefined;
    }
  | {
      readonly action: 'discharge';
      readonly preserveLockedStatus?: boolean | undefined;
      readonly preparedSettlements?: ReadonlyArray<() => boolean> | undefined;
    }
  | {
      readonly action: 'keep-open';
      readonly preparedSettlements?: ReadonlyArray<() => boolean> | undefined;
    };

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

/** Class 3 single transition owner for `kind === 'sandbox'` (S2, S3, S4, S5, S6, S7, S10, B05, B20, D13, D17). */
function transitionSandboxDesiredObject(
  row: typeof hostDesiredObjects.$inferSelect,
  meta: Record<string, unknown> | null,
  status: HostObjectStatus,
  ctx: DesiredObjectTransitionContext
): DesiredObjectStatusTransition {
  const { inventory, observer, observedAt, obligationHooks } = ctx;
  const spec = JSON.parse(row.specJson) as {
    readonly incarnationId?: unknown;
    readonly sandboxId?: unknown;
    readonly originPhysicalEpoch?: unknown;
    readonly deleteRequestId?: unknown;
    readonly createRequestId?: unknown;
    readonly storage?: unknown;
  };
  const deleteRequestId = typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
  const createRequestId = typeof spec.createRequestId === 'string' ? spec.createRequestId : null;
  const hasOpenIdleDelete = Boolean(
    deleteRequestId && obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId)
  );
  const idleDeleteRequired = meta?.idleDeleteReceiptRequired === true || hasOpenIdleDelete;
  const prepareAllocationClosure = (
    nextState: 'closed-failed' | 'closed-cancelled' = 'closed-failed'
  ): Array<() => boolean> => {
    if (
      !createRequestId ||
      !obligationHooks?.hasOpenCoreSandboxAllocation?.(createRequestId, {
        targetId: row.targetId,
        incarnationId: row.objectId,
      }) ||
      !obligationHooks?.cancelOrSettleCoreSandboxAllocation
    ) {
      return [];
    }
    return [
      () =>
        applyDesiredAllocationTransition(
          obligationHooks,
          {
            createRequestId,
            nextState,
            observedAt,
          },
          {
            targetId: row.targetId,
            incarnationId: row.objectId,
          }
        ),
    ];
  };

  if (status.phase === 'absent') {
    if (status.proof.kind === 'never_started') {
      if (idleDeleteRequired) {
        return {
          action: 'non-proof',
          reason: `Host Sandbox ${row.objectId} with an open idle-delete stop obligation cannot discharge with never_started.`,
        };
      }
      return {
        action: 'discharge',
        preparedSettlements: prepareAllocationClosure('closed-cancelled'),
      };
    }
    if (status.proof.kind === 'exact_stop') {
      // S7 (B05): Wrong-incarnation / wrong-Epoch / invalid exact_stop is a per-object non-proof,
      // never a whole-exchange 409 rejection.
      if (
        status.proof.incarnationId !== row.objectId ||
        status.proof.incarnationId !== spec.incarnationId ||
        status.proof.sandboxId !== spec.sandboxId ||
        status.proof.observingPhysicalEpoch !== inventory.session.physicalEpoch ||
        status.proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
        (row.originEpochId !== null && status.proof.originPhysicalEpoch !== row.originEpochId) ||
        status.proof.originPhysicalEpoch !== inventory.session.physicalEpoch
      ) {
        return {
          action: 'non-proof',
          reason: `Host Sandbox exact_stop proof (${status.proof.incarnationId}) conflicts with original incarnation or authenticated readiness for ${row.objectId}.`,
        };
      }
      const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
      if (
        hasWriterObservation &&
        !SandboxStoppedWriterObservationSchema.safeParse(status.proof.writerObservation).success
      ) {
        return {
          action: 'non-proof',
          reason: `Host Sandbox ${row.objectId} exact_stop proof carries an incomplete or invalid writerObservation.`,
        };
      }
      if (deleteRequestId === null || !HEX_REQUEST_ID_RE.test(deleteRequestId)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host Sandbox ${row.objectId} exact_stop requires a valid 64-hex deleteRequestId.`
        );
      }
      const receiptResult = {
        requestId: spec.deleteRequestId,
        state: 'deleted',
        proofKind: 'exact',
        sandboxId: status.proof.sandboxId,
        incarnationId: status.proof.incarnationId,
        originPhysicalEpoch: status.proof.originPhysicalEpoch,
        observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
        ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
      };
      const settlements: Array<() => boolean> = [];
      if (idleDeleteRequired) {
        const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse(receiptResult);
        if (!parsedReceipt.success) {
          return {
            action: 'non-proof',
            reason: `Host Sandbox ${row.objectId} stop proof failed receipt schema validation.`,
          };
        }
        // R8 / RB19 / RB20: Always emit durable `host_native_handoff_outbox` for idle-delete exact stops
        // regardless of Sync options so the internal outbox pump delivers to Native / settles Core idle-delete.
        if (hasOpenIdleDelete) {
          return {
            action: 'pending-handoff',
            handoff: {
              handoffKind: 'sandbox-runtime',
              originalKey: deleteRequestId ?? row.objectId,
              resultDigest: sha256CanonicalJson(receiptResult),
              projection: {
                deleteRequestId,
                receiptResult: parsedReceipt.data,
                observer,
              },
            },
          };
        }
      }
      const awaitsAttachedStorageDelete =
        meta?.deleteObligationRegistered === true &&
        !hasOpenIdleDelete &&
        !hasWriterObservation &&
        isPlainRecord(spec.storage);
      if (!awaitsAttachedStorageDelete) {
        settlements.push(...prepareAllocationClosure());
        return { action: 'discharge', preparedSettlements: settlements };
      }
      return { action: 'keep-open', preparedSettlements: settlements };
    }
  }

  if (status.phase === 'failed') {
    const detail = status.detail ?? {};
    if (
      detail.failureCode === 'effect_failed' &&
      typeof detail.outcomeDigest === 'string' &&
      detail.storageEvidence !== undefined &&
      !isValidCreateStorageEvidence(detail.storageEvidence)
    ) {
      // S7 (B05 / D13): Invalid Sandbox failure storage evidence fails only its own object
      // (contradictory-final -> want = 'absent', locked settledAt) without aborting the Sync.
      const reason = `NanoHost Create failure storage evidence for ${row.objectId} is invalid.`;
      return {
        action: 'contradictory-final',
        reason,
        adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
        preparedSettlements: prepareAllocationClosure(),
      };
    }
    if (status.residue === 'none' && !idleDeleteRequired) {
      return {
        action: 'discharge',
        preparedSettlements: prepareAllocationClosure('closed-failed'),
      };
    }
    // B-P2 / DB15: Terminal failure with residue present locks settledAt and advances want -> 'absent'
    // so subsequent Running reports cannot displace the failed outcome while Host cleans up residue.
    return {
      action: 'terminal-absent',
      preparedSettlements: prepareAllocationClosure('closed-failed'),
    };
  }
  return { action: 'keep-open' };
}

/** Class 3 single transition owner for `kind === 'image'` (S2, S3, S7, S8, B02, B03, B07, B17, B19, D01, D02, D20, D30). */
function transitionImageDesiredObject(
  row: typeof hostDesiredObjects.$inferSelect,
  meta: Record<string, unknown> | null,
  status: HostObjectStatus,
  ctx: DesiredObjectTransitionContext
): DesiredObjectStatusTransition {
  const { observer, obligationHooks } = ctx;
  // R8 / RB20: Prepared image handoff is determined strictly by the committed object's settlement metadata,
  // NEVER by caller-supplied Sync options.
  const requiresNativeHandoff =
    meta?.requiresNativeImageHandoff === true || hasPreparedImageSettlementMeta(meta);

  if (status.phase === 'succeeded') {
    if (typeof status.result.digest !== 'string' || !SHA256_DIGEST_RE.test(status.result.digest)) {
      // S7 (B02 / D20): Schema-valid image success without a valid sha256 digest fails only its own step,
      // locks settledAt, advances want -> absent, and does NOT fail the exchange or block H1 renewal.
      const reason = `Image desired object ${row.objectId} reported succeeded without a valid sha256 image digest.`;
      const settlements: Array<() => boolean> = [];
      if (meta && obligationHooks?.prepareImageResultSettlement) {
        const prepared = obligationHooks.prepareImageResultSettlement({
          objectId: row.objectId,
          meta,
          outcome: { kind: 'failure', failureCode: 'effect_failed' },
          observer,
        });
        if (prepared) settlements.push(prepared.commit);
      }
      return {
        action: 'contradictory-final',
        reason,
        adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
        preparedSettlements: settlements,
      };
    }
    const settlements: Array<() => boolean> = [];
    let acquisitionDecisionDigest: string | undefined;
    if (
      meta &&
      hasPreparedImageSettlementMeta(meta) &&
      obligationHooks?.prepareImageResultSettlement
    ) {
      const prepared = obligationHooks.prepareImageResultSettlement({
        objectId: row.objectId,
        meta,
        outcome: { kind: 'success', imageDigest: status.result.digest },
        observer,
      });
      if (prepared) {
        settlements.push(prepared.commit);
        acquisitionDecisionDigest = prepared.acquisitionDecisionDigest;
      }
    }
    if (requiresNativeHandoff) {
      // S8 (B07 / D01 / D02 / D30): Lock settledAt on Core commit, carry acquisitionDecisionDigest,
      // and keep want non-forget until Native receipt handoff + complete-handoff succeed.
      return {
        action: 'pending-handoff',
        handoff: {
          handoffKind: 'image-prepared',
          originalKey: row.objectId,
          resultDigest: status.result.digest,
          ...(acquisitionDecisionDigest !== undefined ? { acquisitionDecisionDigest } : {}),
        },
        preparedSettlements: settlements,
      };
    }
    return { action: 'discharge', preparedSettlements: settlements };
  }

  if (status.phase === 'failed') {
    const settlements: Array<() => boolean> = [];
    let acquisitionDecisionDigest: string | undefined;
    if (
      meta &&
      hasPreparedImageSettlementMeta(meta) &&
      obligationHooks?.prepareImageResultSettlement
    ) {
      const prepared = obligationHooks.prepareImageResultSettlement({
        objectId: row.objectId,
        meta,
        outcome: { kind: 'failure', failureCode: 'effect_failed' },
        observer,
      });
      if (prepared) {
        settlements.push(prepared.commit);
        acquisitionDecisionDigest = prepared.acquisitionDecisionDigest;
      }
    }
    if (requiresNativeHandoff && hasPreparedImageSettlementMeta(meta)) {
      return {
        action: 'pending-handoff',
        handoff: {
          handoffKind: 'image-prepared',
          originalKey: row.objectId,
          resultDigest: 'failure:effect_failed',
          ...(acquisitionDecisionDigest !== undefined ? { acquisitionDecisionDigest } : {}),
        },
        preparedSettlements: settlements,
      };
    }
    return { action: 'discharge', preparedSettlements: settlements };
  }

  if (status.phase === 'unknown') {
    // S3 (B03): An unknown image report cannot forget an open image.acquire step.
    if (obligationHooks?.hasOpenImageAcquireObligation?.(meta, row.objectId)) {
      return { action: 'keep-open' };
    }
    return { action: 'discharge' };
  }

  if (status.phase === 'absent') {
    // Shared never_started guard (including appliedRevision >= desiredRevision [B19]) already passed.
    if (obligationHooks?.hasOpenImageAcquireObligation?.(meta, row.objectId)) {
      if (
        status.proof.kind === 'never_started' &&
        obligationHooks.cancelOpenImageAcquireObligation
      ) {
        return {
          action: 'discharge',
          preparedSettlements: [
            () =>
              obligationHooks.cancelOpenImageAcquireObligation!(
                meta,
                ctx.observedAt,
                undefined,
                row.objectId
              ),
          ],
        };
      }
      return {
        action: 'non-proof',
        reason: `Host image ${row.objectId} cannot forget while its bound acquisition step is still open.`,
      };
    }
    return { action: 'discharge' };
  }

  return { action: 'keep-open' };
}

/** Class 3 single transition owner for `kind === 'storage'` (S2, S3, S7, B19, D10). */
function transitionStorageDesiredObject(
  row: typeof hostDesiredObjects.$inferSelect,
  meta: Record<string, unknown> | null,
  status: HostObjectStatus,
  ctx: DesiredObjectTransitionContext
): DesiredObjectStatusTransition {
  const { observer, obligationHooks } = ctx;
  const spec = JSON.parse(row.specJson) as { readonly operation?: unknown };
  const hasOpenRetirement = Boolean(
    spec.operation === 'inspect' &&
      obligationHooks?.hasOpenRetirementInspectionObligation(row.objectId)
  );
  const retirementRequired = hasOpenRetirement || meta?.retirementInspection === true;

  if (status.phase === 'succeeded') {
    const settlements: Array<() => boolean> = [];
    if (spec.operation === 'inspect') {
      const sanitized = trySanitizeStorageInspectResult(status.result);
      if (!sanitized.ok) {
        // S7 (B02 / D10): Semantically invalid storage.inspect success fails only its own object
        // without aborting healthy siblings in the same Sync.
        if (hasOpenRetirement && obligationHooks) {
          const preparedFail = obligationHooks.prepareRetirementInspectionSettlement({
            requestId: row.objectId,
            result: { failureCode: 'effect_failed' },
            observer,
          });
          if (preparedFail && typeof preparedFail === 'function') {
            settlements.push(preparedFail);
          }
        }
        return {
          action: 'contradictory-final',
          reason: sanitized.reason,
          adjudicatedStatus: buildContradictoryFailedStatus(status, sanitized.reason),
          preparedSettlements: settlements,
        };
      }
      if (hasOpenRetirement && obligationHooks) {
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
        if (prepared) settlements.push(prepared);
      }
    }
    return { action: 'discharge', preparedSettlements: settlements };
  }
  if (status.phase === 'failed') {
    const settlements: Array<() => boolean> = [];
    if (spec.operation === 'inspect' && hasOpenRetirement && obligationHooks) {
      const prepared = obligationHooks.prepareRetirementInspectionSettlement({
        requestId: row.objectId,
        result: { failureCode: 'effect_failed' },
        observer,
      });
      if (prepared && typeof prepared === 'object' && 'refused' in prepared) {
        return {
          action: 'non-proof',
          reason: prepared.reason,
        };
      }
      if (prepared) settlements.push(prepared);
    }
    return { action: 'discharge', preparedSettlements: settlements };
  }
  if (status.phase === 'unknown') {
    if (spec.operation === 'inspect' && hasOpenRetirement && obligationHooks) {
      const commit = obligationHooks.prepareRetirementInspectionUnknownSettlement?.({
        requestId: row.objectId,
      });
      return { action: 'keep-open', preparedSettlements: commit ? [commit] : [] };
    }
    return retirementRequired ? { action: 'keep-open' } : { action: 'discharge' };
  }
  if (status.phase === 'absent') {
    if (retirementRequired) {
      return {
        action: 'non-proof',
        reason: `Host storage inspect ${row.objectId} cannot satisfy an open retirement inspection with absent.`,
      };
    }
    return { action: 'discharge' };
  }
  return { action: 'keep-open' };
}

/** Class 3 single transition owner for `kind === 'transfer'` (S2, S4, S7, B12, B19). */
function transitionTransferDesiredObject(
  row: typeof hostDesiredObjects.$inferSelect,
  meta: Record<string, unknown> | null,
  status: HostObjectStatus
): DesiredObjectStatusTransition {
  const spec = JSON.parse(row.specJson) as {
    readonly operation?: unknown;
    readonly relativePath?: unknown;
    readonly slot?: unknown;
  };
  if (status.phase === 'succeeded') {
    if (spec.operation === 'export' && status.result.state === 'exported') {
      const staged = meta?.stagedExport as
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
        return {
          action: 'contradictory-final',
          reason,
          adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
        };
      }
    } else if (spec.operation === 'collect' && status.result.outcome === 'candidate') {
      const staged = meta?.stagedCollect as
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
        return {
          action: 'contradictory-final',
          reason,
          adjudicatedStatus: buildContradictoryFailedStatus(status, reason),
        };
      }
    }
    return { action: 'discharge' };
  }
  if (status.phase === 'failed' || status.phase === 'unknown' || status.phase === 'absent') {
    return { action: 'discharge' };
  }
  return { action: 'keep-open' };
}

function parsePendingNativeHandoff(
  meta: Record<string, unknown> | null
): PendingNativeHandoffDescriptor | null {
  const raw = meta && isPlainRecord(meta.pendingNativeHandoff) ? meta.pendingNativeHandoff : null;
  if (!raw) return null;
  if (
    (raw.handoffKind !== 'image-prepared' &&
      raw.handoffKind !== 'sandbox-runtime' &&
      raw.handoffKind !== 'storage-binding') ||
    typeof raw.originalKey !== 'string' ||
    raw.originalKey.length === 0 ||
    typeof raw.resultDigest !== 'string' ||
    raw.resultDigest.length === 0
  ) {
    return null;
  }
  return {
    handoffKind: raw.handoffKind,
    originalKey: raw.originalKey,
    resultDigest: raw.resultDigest,
    ...(typeof raw.acquisitionDecisionDigest === 'string' &&
    raw.acquisitionDecisionDigest.length > 0
      ? { acquisitionDecisionDigest: raw.acquisitionDecisionDigest }
      : {}),
  };
}

/**
 * Class 3 top-level status transition dispatcher (S1–S10, B-P2).
 * Enforces kind match, outcome lock (`settledAt !== null`) separate from Forget (`want === 'forget'`),
 * pending Native handoff replay preservation (D02), frozen settled result immutability (B17 / D11),
 * and shared `never_started` guards across ALL kinds (B19 / D26 / D28).
 */
function transitionDesiredObjectStatus(
  row: typeof hostDesiredObjects.$inferSelect,
  status: HostObjectStatus,
  ctx: DesiredObjectTransitionContext
): DesiredObjectStatusTransition {
  const { inventory } = ctx;
  if (row.kind !== status.kind) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
    );
  }
  const meta = row.settlementMetaJson
    ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
    : null;
  const existingPendingHandoff = parsePendingNativeHandoff(meta);

  // S8 (B07 / D02): While a Native handoff is pending, outcome is locked; re-emit the pending
  // handoff on replay and refuse/ignore any later conflicting or `unknown` report without reversing.
  if (existingPendingHandoff !== null) {
    const incomingJson = canonicalJsonText(status);
    return {
      action: 'frozen-ignore',
      replayPendingHandoff: existingPendingHandoff,
      ...(row.lastStatusJson !== incomingJson
        ? {
            refusedReason: `Host reported conflicting status (${status.phase}) while Native handoff is pending for ${row.objectId}.`,
          }
        : {}),
    };
  }

  // S3 / S7 (B17 / D11): Outcome lock (`settledAt !== null`) is separate from Forget (`want === 'forget'`).
  // Once settled, `lastStatusJson` is permanently frozen. While `want === 'absent'` (post-contradictory-final
  // cleanup), ONLY a valid absence proof advances `want -> 'forget'`, preserving the locked `lastStatusJson`.
  if (row.settledAt !== null || row.want === 'forget') {
    if (row.want === 'absent' && status.phase === 'absent') {
      if (status.proof.kind === 'exact_stop' && row.kind !== 'sandbox') {
        return {
          action: 'non-proof',
          reason: `Exact stop proof cannot discharge a ${row.kind} desired object (${row.objectId}).`,
        };
      }
      if (status.proof.kind === 'never_started') {
        if (row.originEpochId !== null && row.originEpochId !== inventory.session.physicalEpoch) {
          return {
            action: 'non-proof',
            reason: `Host on Epoch ${inventory.session.physicalEpoch} cannot prove never_started for prior-Epoch object ${row.objectId}.`,
          };
        }
        if (row.everContacted === 2) {
          return {
            action: 'non-proof',
            reason: `Host cannot prove never_started for object ${row.objectId} after Host contact was reported.`,
          };
        }
        if (inventory.appliedRevision < row.desiredRevision) {
          return {
            action: 'non-proof',
            reason: `Host ${row.kind} ${row.objectId} never_started arrived before Host applied Absent revision ${row.desiredRevision}.`,
          };
        }
      }
      const absentResult =
        row.kind === 'sandbox'
          ? transitionSandboxDesiredObject(row, meta, status, ctx)
          : row.kind === 'image'
            ? transitionImageDesiredObject(row, meta, status, ctx)
            : row.kind === 'storage'
              ? transitionStorageDesiredObject(row, meta, status, ctx)
              : transitionTransferDesiredObject(row, meta, status);
      if (absentResult.action === 'discharge') {
        return { ...absentResult, preserveLockedStatus: true };
      }
      if (absentResult.action === 'non-proof') {
        return absentResult;
      }
      return { action: 'frozen-ignore' };
    }
    const incomingJson = canonicalJsonText(status);
    if (status.phase === 'absent' && status.proof.kind === 'never_started') {
      return {
        action: 'frozen-ignore',
        refusedReason: `Host reported never_started for already-settled object ${row.objectId}.`,
      };
    }
    if (row.lastStatusJson !== incomingJson) {
      return {
        action: 'frozen-ignore',
        refusedReason: `Host reported conflicting status for already-settled object ${row.objectId} while cleanup or Forget is outstanding.`,
      };
    }
    return { action: 'frozen-ignore' };
  }

  // Shared S2/S5/S7 `absent` + `never_started` guard for ALL kinds (sandbox, image, storage, transfer).
  if (status.phase === 'absent') {
    if (status.proof.kind === 'exact_stop' && row.kind !== 'sandbox') {
      return {
        action: 'non-proof',
        reason: `Exact stop proof cannot discharge a ${row.kind} desired object (${row.objectId}).`,
      };
    }
    if (row.want === 'run') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host reported absent for desired object ${row.objectId} whose want is still run.`
      );
    }
    if (status.proof.kind === 'never_started') {
      if (row.originEpochId !== null && row.originEpochId !== inventory.session.physicalEpoch) {
        return {
          action: 'non-proof',
          reason: `Host on Epoch ${inventory.session.physicalEpoch} cannot prove never_started for prior-Epoch object ${row.objectId}.`,
        };
      }
      if (row.everContacted === 2) {
        return {
          action: 'non-proof',
          reason: `Host cannot prove never_started for object ${row.objectId} after Host contact was reported.`,
        };
      }
      // S2 (B19): ALL physical/image/storage/transfer kinds require Host appliedRevision >= desiredRevision.
      if (inventory.appliedRevision < row.desiredRevision) {
        return {
          action: 'non-proof',
          reason: `Host ${row.kind} ${row.objectId} never_started arrived before Host applied Absent revision ${row.desiredRevision}.`,
        };
      }
    }
  }

  switch (row.kind) {
    case 'sandbox':
      return transitionSandboxDesiredObject(row, meta, status, ctx);
    case 'image':
      return transitionImageDesiredObject(row, meta, status, ctx);
    case 'storage':
      return transitionStorageDesiredObject(row, meta, status, ctx);
    case 'transfer':
      return transitionTransferDesiredObject(row, meta, status);
  }
}

/** Applies one atomic durable mutation to Core's desired-object set inside the `core.sqlite` writer transaction. */
export function applyNanoHostDesiredObjectsMutation(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks?: HostDesiredSyncObligationHooks
): ControlNanoHostDesiredObjectsResult {
  assertControlProductWriter(sqlite);
  const input = ControlNanoHostDesiredObjectsInputSchema.parse(rawInput);
  const orm = drizzle(sqlite);

  if (input.kind === 'admit-sandbox-allocation') {
    assertSandboxObjectIdentity(input.spec.incarnationId, input.spec);
    if (!obligationHooks?.admitSandboxAllocation) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        'Core Sandbox allocation admission requires its owning Core journal context.'
      );
    }
    const hasAttempt =
      obligationHooks.hasSchedulerExecutionAttempt?.(input.spec.attemptId) === true;
    const admitted = hasAttempt
      ? obligationHooks.admitSandboxAllocation({
          targetId: input.targetId,
          spec: input.spec,
          observedAt: input.observedAt,
        })
      : null;
    const upserted = applyNanoHostDesiredObjectsMutation(
      sqlite,
      {
        kind: 'upsert',
        targetId: input.targetId,
        originEpochId: input.spec.originPhysicalEpoch,
        object: {
          id: input.spec.incarnationId,
          kind: 'sandbox',
          want: 'run',
          spec: input.spec,
        },
        ...(admitted
          ? {
              settlementMeta: {
                originalExecutionRef: {
                  executionId: admitted.executionId,
                  stepId: admitted.stepId,
                },
                attemptId: input.spec.attemptId,
                createRequestId: input.spec.createRequestId,
              },
            }
          : {}),
        observedAt: input.observedAt,
      },
      obligationHooks
    );
    if (upserted.kind !== 'upsert') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        'Unexpected desired-object upsert result during Sandbox allocation.'
      );
    }
    return {
      kind: 'admit-sandbox-allocation',
      revision: upserted.revision,
      record: upserted.record,
      executionId: admitted?.executionId ?? `sandbox-allocation:${input.spec.createRequestId}`,
      stepId: admitted?.stepId ?? `admit:${input.spec.incarnationId}`,
    };
  }

  if (input.kind === 'upsert') {
    let cleanedMeta = stripUndefinedEntries(input.settlementMeta);
    const { resolvedOriginEpochId } = validateHostDesiredObjectAdmission(
      input.object,
      cleanedMeta,
      input.originEpochId,
      {
        targetId: input.targetId,
        obligationHooks,
      }
    );
    // WB4 / DB16 / RB06: Core determines Sandbox allocation journal duty from `scheduler_execution_attempts`,
    // never allowing caller metadata (`originalExecutionRef`) to override or exempt a real Turn allocation.
    if (
      input.object.kind === 'sandbox' &&
      input.object.want === 'run' &&
      obligationHooks?.admitSandboxAllocation
    ) {
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(input.object.spec);
      if (
        parsedSpec.success &&
        obligationHooks.hasSchedulerExecutionAttempt?.(parsedSpec.data.attemptId) === true
      ) {
        const expectedExecutionId = `sandbox-allocation:${parsedSpec.data.createRequestId}`;
        const expectedStepId = `admit:${parsedSpec.data.incarnationId}`;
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
        const admitted = obligationHooks.admitSandboxAllocation({
          targetId: input.targetId,
          spec: parsedSpec.data,
          observedAt: input.observedAt,
        });
        cleanedMeta = {
          ...(cleanedMeta ?? {}),
          originalExecutionRef: {
            executionId: admitted.executionId,
            stepId: admitted.stepId,
          },
          attemptId: parsedSpec.data.attemptId,
          createRequestId: parsedSpec.data.createRequestId,
        };
      }
    }
    const existing = orm
      .select()
      .from(hostDesiredObjects)
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, input.object.id)
        )
      )
      .get();
    const specJson = canonicalJsonText(input.object.spec);
    const specDigest = sha256CanonicalJson(input.object.spec);
    if (existing) {
      if (existing.kind !== input.object.kind || existing.specDigest !== specDigest) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${input.object.id} has an immutable spec and cannot be rewritten.`
        );
      }
      if (
        existing.originEpochId !== null &&
        input.originEpochId !== undefined &&
        existing.originEpochId !== resolvedOriginEpochId
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${input.object.id} has an immutable origin_epoch_id and cannot be rewritten.`
        );
      }
      const nextMetaJson = mergeSettlementMeta(existing.settlementMetaJson, input.settlementMeta);
      const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
      if (input.blob) {
        storeVerifiedObjectBlob(orm, input.blob, input.observedAt);
      }
      // B-P1 / D04: Upsert withdrawal routes through the single withdrawal transition owner
      // so mark-0 withdrawal cancels bound obligations and advances to 'forget' like advance-want.
      const existingMeta = existing.settlementMetaJson
        ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
        : null;
      const withdrawalTransition = transitionDesiredObjectWithdrawal({
        existing,
        existingMeta,
        requestedWant: input.object.want,
        currentRevision: revRow.revision,
        observedAt: input.observedAt,
        obligationHooks,
      });
      const targetWant = withdrawalTransition.targetWant;
      const markZeroCancelled = withdrawalTransition.markZeroCancelled;
      const wantAdvances =
        HOST_OBJECT_WANT_ORDER[targetWant] > HOST_OBJECT_WANT_ORDER[existing.want];
      const metaChanged = nextMetaJson !== existing.settlementMetaJson;
      if (wantAdvances || metaChanged) {
        const nextRevision = wantAdvances ? revRow.revision + 1 : revRow.revision;
        if (wantAdvances) {
          orm
            .update(hostDesiredRevisions)
            .set({ revision: nextRevision, updatedAt: input.observedAt })
            .where(eq(hostDesiredRevisions.targetId, input.targetId))
            .run();
        }
        persistDesiredObjectRowUpdate(
          orm,
          withdrawalTransition.decision,
          input.targetId,
          input.object.id,
          {
            want: wantAdvances ? targetWant : existing.want,
            desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
            settlementMetaJson: nextMetaJson,
            settledAt: markZeroCancelled
              ? (existing.settledAt ?? input.observedAt)
              : existing.settledAt,
            updatedAt: input.observedAt,
          }
        );
        const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.object.id)!;
        return { kind: 'upsert', revision: nextRevision, record: updated };
      }
      return { kind: 'upsert', revision: revRow.revision, record: decodeStoredRow(existing) };
    }

    const current = readNanoHostDesiredSet(sqlite, input.targetId);
    assertBoundedDesiredSnapshot([...current.objects, input.object]);
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    if (input.blob) {
      storeVerifiedObjectBlob(orm, input.blob, input.observedAt);
    }
    const admitSpec = input.object.spec as Record<string, unknown>;
    const admitState = loadDesiredObjectDecisionState({
      targetId: input.targetId,
      objectId: input.object.id,
      kind: input.object.kind,
      currentRevision: revRow.revision,
      existing: null,
      originEpochId: resolvedOriginEpochId,
      obligationHooks,
    });
    const admitDecision = runDesiredObjectDecision(admitState, {
      kind: 'admit',
      originalKey: { kind: 'host-desired-object', scope: input.targetId, key: input.object.id },
      inputDigest: specDigest,
      spec: admitSpec,
      specDigest,
      incarnationId:
        input.object.kind === 'sandbox' && typeof admitSpec.incarnationId === 'string'
          ? admitSpec.incarnationId
          : null,
      createRequestId:
        input.object.kind === 'sandbox' && typeof admitSpec.createRequestId === 'string'
          ? admitSpec.createRequestId
          : null,
      pinnedReady: admitState.authoritativeReady,
      initialObligations: [],
      admitAllocation: false,
      observedAt: input.observedAt,
    });
    if (admitDecision.disposition === 'refused') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        admitDecision.refusalError?.reason ?? 'Desired object admission refused.'
      );
    }
    const nextRevision = admitDecision.nextRevision;
    orm
      .update(hostDesiredRevisions)
      .set({ revision: nextRevision, updatedAt: input.observedAt })
      .where(eq(hostDesiredRevisions.targetId, input.targetId))
      .run();
    persistDesiredObjectRowInsert(orm, admitDecision, {
      targetId: input.targetId,
      objectId: input.object.id,
      kind: input.object.kind,
      want: input.object.want,
      specJson,
      specDigest,
      desiredRevision: nextRevision,
      everContacted: 0,
      originEpochId: resolvedOriginEpochId,
      settlementMetaJson: cleanedMeta ? canonicalJsonText(cleanedMeta) : null,
      createdAt: input.observedAt,
      updatedAt: input.observedAt,
      lastObservedEpoch: null,
      lastObservedSeq: null,
      lastObservedAttempt: null,
      lastStatusJson: null,
      settledAt: null,
      forgottenAt: null,
      schemaVersion: 1,
    });
    const inserted = readNanoHostDesiredObject(sqlite, input.targetId, input.object.id)!;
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
    const existingMeta = existing.settlementMetaJson
      ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
      : null;
    // RB15 / WB4: Refuse mismatched Sandbox deleteRequestId on advance-want before mutating a live Sandbox.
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
    // S4 (B06 / D03 / D27): Advancing a Sandbox cannot invent an idle-delete obligation
    // without an open Core idle-delete occurrence for its deleteRequestId.
    if (
      existing.kind === 'sandbox' &&
      input.settlementMetaPatch?.idleDeleteReceiptRequired === true &&
      existingMeta?.idleDeleteReceiptRequired !== true
    ) {
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(JSON.parse(existing.specJson));
      const deleteRequestId = parsedSpec.success ? parsedSpec.data.deleteRequestId : null;
      const hasOpen =
        deleteRequestId !== null &&
        obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId) === true;
      if (!hasOpen) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${input.objectId} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
        );
      }
    }
    // B-P4 / D24 / D25: `appliedAdvanceKeys` is deleted; atomic receipts live solely in `idempotency_requests`.
    const nextMetaJson = mergeSettlementMeta(
      existing.settlementMetaJson,
      input.settlementMetaPatch
    );

    // Class 3 single withdrawal transition (S2(a)/S3/S10, B18/B20/D29):
    // Mark-0 withdrawal cancels open Core obligations (idle-delete, Core-only sandbox allocation,
    // or bound image.acquire) and advances want straight to 'forget' inside this tx.
    // Never cancel an idle-delete obligation on the very `advance-want` that is registering it (`idle-intent`).
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    const withdrawalTransition =
      input.settlementMetaPatch?.idleDeleteReceiptRequired === true
        ? {
            targetWant: input.want,
            markZeroCancelled: false,
            decision: runDesiredObjectDecision(
              loadDesiredObjectDecisionState({
                targetId: input.targetId,
                objectId: input.objectId,
                kind: existing.kind,
                currentRevision: revRow.revision,
                existing,
                obligationHooks,
              }),
              {
                kind: 'withdraw',
                originalKey: {
                  kind: 'host-desired-object',
                  scope: input.targetId,
                  key: `advance-want:${input.objectId}`,
                },
                inputDigest: existing.specDigest,
                reason: 'idle-delete',
                targetWant: 'absent',
                observedAt: input.observedAt,
              }
            ),
          }
        : transitionDesiredObjectWithdrawal({
            existing,
            existingMeta,
            requestedWant: input.want,
            currentRevision: revRow.revision,
            observedAt: input.observedAt,
            obligationHooks,
          });
    const targetWant = withdrawalTransition.targetWant;
    const markZeroCancelled = withdrawalTransition.markZeroCancelled;

    const wantAdvances = HOST_OBJECT_WANT_ORDER[targetWant] > HOST_OBJECT_WANT_ORDER[existing.want];
    if (!wantAdvances && nextMetaJson === existing.settlementMetaJson) {
      return {
        kind: 'advance-want',
        revision: revRow.revision,
        record: decodeStoredRow(existing),
      };
    }
    const nextRevision = wantAdvances ? revRow.revision + 1 : revRow.revision;
    if (wantAdvances) {
      orm
        .update(hostDesiredRevisions)
        .set({ revision: nextRevision, updatedAt: input.observedAt })
        .where(eq(hostDesiredRevisions.targetId, input.targetId))
        .run();
    }
    persistDesiredObjectRowUpdate(
      orm,
      withdrawalTransition.decision,
      input.targetId,
      input.objectId,
      {
        want: wantAdvances ? targetWant : existing.want,
        desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
        settlementMetaJson: nextMetaJson,
        settledAt: markZeroCancelled
          ? (existing.settledAt ?? input.observedAt)
          : existing.settledAt,
        updatedAt: input.observedAt,
      }
    );
    const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.objectId);
    return { kind: 'advance-want', revision: nextRevision, record: updated };
  }

  if (input.kind === 'withdraw-core-sandbox-allocation') {
    if (!obligationHooks?.withdrawCoreSandboxAllocation) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        'Core Sandbox allocation withdrawal requires its owning Core journal context.'
      );
    }
    const outcome = obligationHooks.withdrawCoreSandboxAllocation({
      targetId: input.targetId,
      createRequestId: input.createRequestId,
      observedAt: input.observedAt,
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
  const activeById = new Map(activeRows.map((row) => [row.objectId, row]));
  const { syncDigest, reportedById } = validateHostObjectSyncEnvelope({
    currentRevision,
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
    observerReceiptStoreId: input.observer?.receiptStoreId,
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

  // Validate all reported statuses through the single Class 3 per-kind transition owner,
  // preparing Core receipt settlements BEFORE any SQLite write so a rejected Sync leaves zero trace.
  const dischargedIds = new Set<string>();
  const preserveLockedStatusIds = new Set<string>();
  const contradictoryAbsentIds = new Set<string>();
  const terminalAbsentIds = new Set<string>();
  const adjudicatedStatusById = new Map<string, HostObjectStatus>();
  const frozenIgnoredById = new Map<string, string | undefined>();
  const replayedPendingHandoffById = new Map<string, PendingNativeHandoffDescriptor>();
  const refusedNonProofs = new Map<string, { readonly reason: string }>();
  const perObjectRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof' | 'contradictory-final';
    readonly reason: string;
  }> = [];
  const preparedSettlements: Array<{ readonly objectId: string; readonly commit: () => boolean }> =
    [];
  const pendingHandoffPatchById = new Map<string, PendingNativeHandoffDescriptor>();

  const transitionCtx: DesiredObjectTransitionContext = {
    inventory,
    observer,
    observedAt: input.observedAt,
    obligationHooks,
  };

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) continue;
    const transition = transitionDesiredObjectStatus(row, status, transitionCtx);
    if ('preparedSettlements' in transition && transition.preparedSettlements) {
      for (const commit of transition.preparedSettlements) {
        preparedSettlements.push({ objectId: row.objectId, commit });
      }
    }
    switch (transition.action) {
      case 'frozen-ignore':
        frozenIgnoredById.set(row.objectId, transition.refusedReason);
        if (transition.replayPendingHandoff) {
          replayedPendingHandoffById.set(row.objectId, transition.replayPendingHandoff);
        }
        if (transition.refusedReason) {
          perObjectRefusals.push({
            objectId: row.objectId,
            seq: inventory.seq,
            disposition: 'non-proof',
            reason: transition.refusedReason,
          });
        }
        break;
      case 'non-proof':
        refusedNonProofs.set(row.objectId, {
          reason: transition.reason,
        });
        perObjectRefusals.push({
          objectId: row.objectId,
          seq: inventory.seq,
          disposition: 'non-proof',
          reason: transition.reason,
        });
        break;
      case 'contradictory-final':
        contradictoryAbsentIds.add(row.objectId);
        adjudicatedStatusById.set(row.objectId, transition.adjudicatedStatus);
        perObjectRefusals.push({
          objectId: row.objectId,
          seq: inventory.seq,
          disposition: 'contradictory-final',
          reason: transition.reason,
        });
        break;
      case 'terminal-absent':
        terminalAbsentIds.add(row.objectId);
        break;
      case 'pending-handoff':
        pendingHandoffPatchById.set(row.objectId, transition.handoff);
        break;
      case 'discharge':
        dischargedIds.add(row.objectId);
        if (transition.preserveLockedStatus) {
          preserveLockedStatusIds.add(row.objectId);
        }
        break;
      case 'keep-open':
        break;
    }
  }

  // Determine newly discharged / contradictory-absent objects and tombstones to close so all
  // membership/want changes coalesce into ONE revision bump inside this single core.sqlite tx.
  const newlyDischargedIds = new Set<string>();
  for (const objectId of dischargedIds) {
    const row = activeById.get(objectId);
    if (row && row.want !== 'forget') {
      newlyDischargedIds.add(objectId);
    }
  }
  const newlyContradictoryAbsentIds = new Set<string>();
  for (const objectId of contradictoryAbsentIds) {
    const row = activeById.get(objectId);
    if (row && row.want === 'run') {
      newlyContradictoryAbsentIds.add(objectId);
    }
  }
  const newlyTerminalAbsentIds = new Set<string>();
  for (const objectId of terminalAbsentIds) {
    const row = activeById.get(objectId);
    if (row && row.want === 'run') {
      newlyTerminalAbsentIds.add(objectId);
    }
  }
  const tombstonesToClose: Array<typeof hostDesiredObjects.$inferSelect> = [];
  for (const row of activeRows) {
    if (
      row.want === 'forget' &&
      row.desiredRevision <= inventory.appliedRevision &&
      !reportedById.has(row.objectId)
    ) {
      tombstonesToClose.push(row);
    }
  }
  const revisionBumped =
    newlyDischargedIds.size > 0 ||
    newlyContradictoryAbsentIds.size > 0 ||
    newlyTerminalAbsentIds.size > 0 ||
    tombstonesToClose.length > 0;
  const nextRevision = revisionBumped ? currentRevision + 1 : currentRevision;

  // Execute all prepared Core journal settlements atomically inside this same transaction (S3/S8).
  const coreSettledObjectIds: string[] = [];
  for (const prepared of preparedSettlements) {
    if (prepared.commit()) {
      coreSettledObjectIds.push(prepared.objectId);
    }
  }

  const observedUpdates: Array<{
    readonly record: StoredNanoHostDesiredObject;
    readonly status: HostObjectStatus;
    readonly wasSettled: boolean;
  }> = [];
  const untrackedObjects: HostObjectStatus[] = [];
  const pendingNativeHandoffs: Array<{
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
    readonly originalKey: string;
    readonly resultDigest: string;
    readonly acquisitionDecisionDigest?: string | undefined;
  }> = [];
  const updatedContactLevels = new Map<string, 0 | 1 | 2>();
  let anyCoreWrite = coreSettledObjectIds.length > 0;

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) {
      const historical = readNanoHostDesiredObject(sqlite, input.targetId, status.id);
      if (!historical) untrackedObjects.push(status);
      continue;
    }
    if (frozenIgnoredById.has(status.id)) {
      const replayed = replayedPendingHandoffById.get(status.id);
      if (replayed) {
        pendingNativeHandoffs.push({
          objectId: status.id,
          handoffKind: replayed.handoffKind,
          originalKey: replayed.originalKey,
          resultDigest: replayed.resultDigest,
          ...(replayed.acquisitionDecisionDigest !== undefined
            ? { acquisitionDecisionDigest: replayed.acquisitionDecisionDigest }
            : {}),
        });
      }
      const frozenReason = frozenIgnoredById.get(status.id);
      if (frozenReason) {
        const refused = appendRefusedEvidenceMeta(row.settlementMetaJson, {
          seq: inventory.seq,
          epoch: inventory.session.physicalEpoch,
          reason: frozenReason,
        });
        if (refused.added) {
          const frozenDecision = runDesiredObjectDecision(
            loadDesiredObjectDecisionState({
              targetId: input.targetId,
              objectId: status.id,
              kind: row.kind,
              currentRevision: nextRevision,
              existing: row,
              obligationHooks,
            }),
            {
              kind: 'sync-report',
              originalKey: {
                kind: 'revision',
                scope: input.targetId,
                key: `sync:${inventory.session.physicalEpoch}:${inventory.session.connectionGeneration}:${inventory.seq}`,
              },
              inputDigest: row.specDigest,
              syncEpoch: inventory.session.physicalEpoch,
              connectionGeneration: inventory.session.connectionGeneration,
              syncSeq: inventory.seq,
              appliedDesiredRevision: inventory.appliedRevision,
              status,
              requiresPreparedImageHandoff: false,
              observedAt: input.observedAt,
            }
          );
          persistDesiredObjectRowUpdate(orm, frozenDecision, input.targetId, status.id, {
            settlementMetaJson: refused.nextJson,
            updatedAt: input.observedAt,
          });
          anyCoreWrite = true;
        }
      }
      continue;
    }

    const storedStatus = adjudicatedStatusById.get(status.id) ?? status;
    const statusJson = canonicalJsonText(storedStatus);
    const attempt = attemptOfStatus(storedStatus);
    const nonProof = refusedNonProofs.get(status.id);
    if (nonProof) {
      // B-P2 / D26 / D28: Refused `non-proof` evidence is isolated exclusively in
      // `settlement_meta_json.refusedEvidence` and NEVER written into `last_status_json`.
      const refused = appendRefusedEvidenceMeta(row.settlementMetaJson, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason: nonProof.reason,
      });
      if (refused.added) {
        const nonProofDecision = runDesiredObjectDecision(
          loadDesiredObjectDecisionState({
            targetId: input.targetId,
            objectId: status.id,
            kind: row.kind,
            currentRevision: nextRevision,
            existing: row,
            obligationHooks,
          }),
          {
            kind: 'sync-report',
            originalKey: {
              kind: 'revision',
              scope: input.targetId,
              key: `sync:${inventory.session.physicalEpoch}:${inventory.session.connectionGeneration}:${inventory.seq}`,
            },
            inputDigest: row.specDigest,
            syncEpoch: inventory.session.physicalEpoch,
            connectionGeneration: inventory.session.connectionGeneration,
            syncSeq: inventory.seq,
            appliedDesiredRevision: inventory.appliedRevision,
            status,
            requiresPreparedImageHandoff: false,
            observedAt: input.observedAt,
          }
        );
        persistDesiredObjectRowUpdate(orm, nonProofDecision, input.targetId, status.id, {
          settlementMetaJson: refused.nextJson,
          updatedAt: input.observedAt,
        });
        anyCoreWrite = true;
      }
      continue;
    }

    const currentLevel = normalizeContactLevel(row.everContacted);
    const nextEverContacted: 0 | 1 | 2 = statusIndicatesContact(status) ? 2 : currentLevel;
    updatedContactLevels.set(status.id, nextEverContacted);

    const isNewlyDischarged = newlyDischargedIds.has(status.id);
    const isDischarged = dischargedIds.has(status.id);
    const isContradictoryAbsent = newlyContradictoryAbsentIds.has(status.id);
    const isContradictory = contradictoryAbsentIds.has(status.id);
    const isNewlyTerminalAbsent = newlyTerminalAbsentIds.has(status.id);
    const isTerminalAbsent = terminalAbsentIds.has(status.id);
    const preserveLockedStatus = preserveLockedStatusIds.has(status.id);
    const pendingHandoff = pendingHandoffPatchById.get(status.id);

    let nextMetaJson = row.settlementMetaJson;
    if (pendingHandoff) {
      const baseMeta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : {};
      const storedPending = {
        handoffKind: pendingHandoff.handoffKind,
        originalKey: pendingHandoff.originalKey,
        resultDigest: pendingHandoff.resultDigest,
        ...(pendingHandoff.acquisitionDecisionDigest !== undefined
          ? { acquisitionDecisionDigest: pendingHandoff.acquisitionDecisionDigest }
          : {}),
      };
      nextMetaJson = canonicalJsonText({
        ...baseMeta,
        pendingNativeHandoff: storedPending,
      });
      // R8 / RB04 / RB05 / RB20: Write full committed projection into `host_native_handoff_outbox`
      // in the SAME Core SQLite transaction regardless of Sync options.
      const projection: Record<string, unknown> =
        pendingHandoff.projection ??
        (pendingHandoff.handoffKind === 'image-prepared'
          ? {
              operation: baseMeta.operation ?? null,
              authoredArtifactId: baseMeta.authoredArtifactId ?? null,
              authoredArtifactVersion: baseMeta.authoredArtifactVersion ?? null,
              authoredContentDigest: baseMeta.authoredContentDigest ?? null,
              inputDigest: baseMeta.inputDigest ?? null,
              requestId: pendingHandoff.originalKey,
              resultDigest: pendingHandoff.resultDigest,
              ...(pendingHandoff.acquisitionDecisionDigest !== undefined
                ? { acquisitionDecisionDigest: pendingHandoff.acquisitionDecisionDigest }
                : {}),
            }
          : {
              originalKey: pendingHandoff.originalKey,
              resultDigest: pendingHandoff.resultDigest,
            });
      upsertNativeHandoffOutboxInTx(orm, {
        targetId: input.targetId,
        objectId: status.id,
        handoffKind: pendingHandoff.handoffKind,
        originalKey: pendingHandoff.originalKey,
        resultDigest: pendingHandoff.resultDigest,
        projection,
        observedAt: input.observedAt,
      });
      pendingNativeHandoffs.push({
        objectId: status.id,
        handoffKind: pendingHandoff.handoffKind,
        originalKey: pendingHandoff.originalKey,
        resultDigest: pendingHandoff.resultDigest,
        ...(pendingHandoff.acquisitionDecisionDigest !== undefined
          ? { acquisitionDecisionDigest: pendingHandoff.acquisitionDecisionDigest }
          : {}),
      });
    } else if (isContradictory) {
      const refusalEntry = perObjectRefusals.find((r) => r.objectId === status.id);
      const refused = appendRefusedEvidenceMeta(row.settlementMetaJson, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason: refusalEntry?.reason ?? 'Contradictory final Host report refused.',
      });
      nextMetaJson = refused.nextJson;
    } else if (
      preserveLockedStatus &&
      status.kind === 'sandbox' &&
      status.phase === 'absent' &&
      status.proof.kind === 'exact_stop'
    ) {
      // RB14: Retain post-failure verified exact_stop proof in settlementMeta without overwriting locked lastStatus.
      const baseMeta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : {};
      nextMetaJson = canonicalJsonText({
        ...baseMeta,
        retainedExactStopProof: status.proof,
      });
    }

    const nextWant: 'run' | 'absent' | 'forget' = isNewlyDischarged
      ? 'forget'
      : isContradictoryAbsent || isNewlyTerminalAbsent
        ? 'absent'
        : row.want;
    const nextDesiredRevision =
      isNewlyDischarged || isContradictoryAbsent || isNewlyTerminalAbsent
        ? nextRevision
        : row.desiredRevision;
    // B-P2 / D02 / D11 / DB15: Outcome lock (`settledAt`) is separate from Forget (`want === 'forget'`);
    // set `settledAt` on discharge, contradictory-final, terminal-absent (failed+residue), AND pending-handoff.
    const nextSettledAt =
      isDischarged || isContradictory || isTerminalAbsent || pendingHandoff
        ? (row.settledAt ?? input.observedAt)
        : row.settledAt;
    const nextLastStatusJson = preserveLockedStatus ? row.lastStatusJson : statusJson;
    const nextLastObservedEpoch = preserveLockedStatus
      ? row.lastObservedEpoch
      : inventory.session.physicalEpoch;
    const nextLastObservedSeq = preserveLockedStatus ? row.lastObservedSeq : inventory.seq;
    const nextLastObservedAttempt = preserveLockedStatus ? row.lastObservedAttempt : attempt;
    const wasSettled = row.settledAt !== null;
    const changed =
      row.lastStatusJson !== nextLastStatusJson ||
      row.lastObservedEpoch !== nextLastObservedEpoch ||
      row.lastObservedAttempt !== nextLastObservedAttempt ||
      currentLevel !== nextEverContacted ||
      nextWant !== row.want ||
      nextDesiredRevision !== row.desiredRevision ||
      nextSettledAt !== row.settledAt ||
      nextMetaJson !== row.settlementMetaJson;
    if (changed) {
      const syncDecision = runDesiredObjectDecision(
        loadDesiredObjectDecisionState({
          targetId: input.targetId,
          objectId: status.id,
          kind: row.kind,
          currentRevision: nextRevision,
          existing: row,
          obligationHooks,
        }),
        {
          kind: 'sync-report',
          originalKey: {
            kind: 'revision',
            scope: input.targetId,
            key: `sync:${inventory.session.physicalEpoch}:${inventory.session.connectionGeneration}:${inventory.seq}`,
          },
          inputDigest: row.specDigest,
          syncEpoch: inventory.session.physicalEpoch,
          connectionGeneration: inventory.session.connectionGeneration,
          syncSeq: inventory.seq,
          appliedDesiredRevision: inventory.appliedRevision,
          status: storedStatus,
          requiresPreparedImageHandoff: pendingHandoff?.handoffKind === 'image-prepared',
          observedAt: input.observedAt,
        }
      );
      persistDesiredObjectRowUpdate(orm, syncDecision, input.targetId, status.id, {
        want: nextWant,
        desiredRevision: nextDesiredRevision,
        everContacted: nextEverContacted,
        settlementMetaJson: nextMetaJson,
        lastObservedEpoch: nextLastObservedEpoch,
        lastObservedSeq: nextLastObservedSeq,
        lastObservedAttempt: nextLastObservedAttempt,
        lastStatusJson: nextLastStatusJson,
        settledAt: nextSettledAt,
        updatedAt: input.observedAt,
      });
      anyCoreWrite = true;
    }
    const updatedRecord = readNanoHostDesiredObject(sqlite, input.targetId, status.id)!;
    // B-P2 / D20: Emit adjudicated `contradictory-final` failed statuses in `observedUpdates`
    // so waiters wake immediately with `effect_failed` instead of polling or hanging.
    if (changed || !wasSettled || pendingHandoff || isContradictory) {
      observedUpdates.push({
        record: updatedRecord,
        status: updatedRecord.lastStatus ?? storedStatus,
        wasSettled,
      });
    }
  }

  for (const row of tombstonesToClose) {
    const closeDecision = runDesiredObjectDecision(
      loadDesiredObjectDecisionState({
        targetId: input.targetId,
        objectId: row.objectId,
        kind: row.kind,
        currentRevision: nextRevision,
        existing: row,
        obligationHooks,
      }),
      {
        kind: 'sync-report',
        originalKey: {
          kind: 'revision',
          scope: input.targetId,
          key: `sync:${inventory.session.physicalEpoch}:${inventory.session.connectionGeneration}:${inventory.seq}`,
        },
        inputDigest: row.specDigest,
        syncEpoch: inventory.session.physicalEpoch,
        connectionGeneration: inventory.session.connectionGeneration,
        syncSeq: inventory.seq,
        appliedDesiredRevision: inventory.appliedRevision,
        status: null,
        requiresPreparedImageHandoff: false,
        observedAt: input.observedAt,
      }
    );
    persistDesiredObjectRowUpdate(orm, closeDecision, input.targetId, row.objectId, {
      forgottenAt: input.observedAt,
      updatedAt: input.observedAt,
    });
    anyCoreWrite = true;
  }
  if (tombstonesToClose.length > 0) {
    pruneUnreferencedObjectBlobs(sqlite, orm, tombstonesToClose);
  }

  // S1: Exposure is recorded at emission inside this writer transaction BEFORE committing.
  // Every listed object in the outgoing Sync response (any want, empty-inventory Syncs included)
  // whose contact level is 0 transitions 0 -> 1 once per object lifetime (never rewritten on steady Sync).
  const closedIds = new Set(tombstonesToClose.map((r) => r.objectId));
  for (const row of activeRows) {
    if (closedIds.has(row.objectId)) continue;
    const effectiveLevel =
      updatedContactLevels.get(row.objectId) ?? normalizeContactLevel(row.everContacted);
    if (effectiveLevel === 0) {
      const emitDecision = runDesiredObjectDecision(
        loadDesiredObjectDecisionState({
          targetId: input.targetId,
          objectId: row.objectId,
          kind: row.kind,
          currentRevision: nextRevision,
          existing: row,
          obligationHooks,
        }),
        {
          kind: 'sync-emit',
          syncEpoch: inventory.session.physicalEpoch,
          syncSeq: inventory.seq,
          observedAt: input.observedAt,
        }
      );
      persistDesiredObjectRowUpdate(orm, emitDecision, input.targetId, row.objectId, {
        everContacted: emitDecision.nextObject?.contactLevel ?? 1,
        updatedAt: input.observedAt,
      });
      anyCoreWrite = true;
    }
  }

  // S9 / DB02: On a steady-state heartbeat where only `inventory.seq` advanced (same session
  // epoch + generation, zero object/settlement/exposure/tombstone/revision writes), write NOTHING
  // to `host_desired_revisions` (and record no deciding receipt).
  const sessionCoordsChanged =
    !existingRevRow ||
    existingRevRow.lastSyncEpoch !== inventory.session.physicalEpoch ||
    existingRevRow.lastSyncGeneration !== inventory.session.connectionGeneration;
  const revCoordsChanged =
    sessionCoordsChanged || anyCoreWrite || nextRevision !== existingRevRow.revision;
  if (revCoordsChanged) {
    if (!existingRevRow) {
      orm
        .insert(hostDesiredRevisions)
        .values({
          targetId: input.targetId,
          revision: nextRevision,
          lastSyncEpoch: inventory.session.physicalEpoch,
          lastSyncGeneration: inventory.session.connectionGeneration,
          lastSyncSeq: inventory.seq,
          lastSyncDigest: syncDigest,
          updatedAt: input.observedAt,
          schemaVersion: 1,
        })
        .run();
    } else {
      orm
        .update(hostDesiredRevisions)
        .set({
          revision: nextRevision,
          lastSyncEpoch: inventory.session.physicalEpoch,
          lastSyncGeneration: inventory.session.connectionGeneration,
          lastSyncSeq: inventory.seq,
          lastSyncDigest: syncDigest,
          updatedAt: input.observedAt,
        })
        .where(eq(hostDesiredRevisions.targetId, input.targetId))
        .run();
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
    coreSettledObjectIds,
    ...(pendingNativeHandoffs.length > 0 ? { pendingNativeHandoffs } : {}),
    ...(perObjectRefusals.length > 0 ? { perObjectRefusals } : {}),
  };
}

/**
 * Shared S4 per-kind status pre-validator for serving/dispatch routes (read-only; throws or classifies
 * identically to `apply-sync` without mutating SQLite).
 */
export function validateHostObjectStatusForObject(
  record: StoredNanoHostDesiredObject,
  status: HostObjectStatus,
  session: { readonly physicalEpoch: string; readonly appliedRevision: number }
):
  | { readonly disposition: 'accepted' }
  | { readonly disposition: 'non-proof'; readonly reason: string }
  | { readonly disposition: 'contradictory-final'; readonly reason: string }
  | { readonly disposition: 'protocol-fault'; readonly reason: string } {
  if (record.kind !== status.kind) {
    return {
      disposition: 'protocol-fault',
      reason: `Host inventory kind ${status.kind} disagrees with Core desired object ${record.objectId} (${record.kind}).`,
    };
  }
  if (status.phase === 'absent') {
    if (status.proof.kind === 'exact_stop' && record.kind !== 'sandbox') {
      return {
        disposition: 'non-proof',
        reason: `Exact stop proof cannot discharge a ${record.kind} desired object (${record.objectId}).`,
      };
    }
    if (record.want === 'run') {
      return {
        disposition: 'protocol-fault',
        reason: `Host reported absent for desired object ${record.objectId} whose want is still run.`,
      };
    }
    if (status.proof.kind === 'never_started') {
      if (record.originEpochId !== null && record.originEpochId !== session.physicalEpoch) {
        return {
          disposition: 'non-proof',
          reason: `Host on Epoch ${session.physicalEpoch} cannot prove never_started for prior-Epoch object ${record.objectId}.`,
        };
      }
      if (record.hostReported === true || record.contactLevel === 2) {
        return {
          disposition: 'non-proof',
          reason: `Host cannot prove never_started for object ${record.objectId} after Host contact was reported.`,
        };
      }
      if (session.appliedRevision < record.desiredRevision) {
        return {
          disposition: 'non-proof',
          reason: `Host never_started arrived before appliedRevision ${record.desiredRevision}.`,
        };
      }
    }
  }
  if (record.kind === 'transfer' && status.phase === 'succeeded') {
    const spec = record.spec as {
      readonly operation?: unknown;
      readonly relativePath?: unknown;
      readonly slot?: unknown;
    };
    const meta = record.settlementMeta;
    if (spec.operation === 'export' && status.result.state === 'exported') {
      const staged = meta?.stagedExport as
        | {
            readonly stagingPath?: string;
            readonly byteLength?: number;
            readonly sha256?: string;
            readonly relativePath?: string;
            readonly slot?: string;
          }
        | undefined;
      if (
        !staged?.stagingPath ||
        typeof status.result.sha256 !== 'string' ||
        !SHA256_DIGEST_RE.test(status.result.sha256) ||
        staged.byteLength !== status.result.byteLength ||
        staged.sha256 !== status.result.sha256 ||
        staged.relativePath !== spec.relativePath ||
        staged.slot !== spec.slot
      ) {
        return {
          disposition: 'contradictory-final',
          reason: `Transfer export ${record.objectId} claimed exported without matching staged digest.`,
        };
      }
    } else if (spec.operation === 'collect' && status.result.outcome === 'candidate') {
      const staged = meta?.stagedCollect as
        | {
            readonly stagingPath?: string;
            readonly byteLength?: number;
            readonly sha256?: string;
          }
        | undefined;
      if (
        !staged?.stagingPath ||
        typeof status.result.sha256 !== 'string' ||
        !SHA256_DIGEST_RE.test(status.result.sha256) ||
        staged.byteLength !== status.result.byteLength ||
        staged.sha256 !== status.result.sha256
      ) {
        return {
          disposition: 'contradictory-final',
          reason: `Transfer collect ${record.objectId} claimed candidate without matching staged archive digest.`,
        };
      }
    }
  }
  return { disposition: 'accepted' };
}

/**
 * Extracts and recomputes the product digest from a frozen `host-desired-objects` command using
 * the exact same digest function (`sha256CanonicalJson`) used at write time (01:15Z SUP-ANSWER X6).
 * Returns `null` if the frozen command carries no product spec/mutation payload.
 */
export function recomputeHostDesiredProductDigestFromFrozenCommand(
  frozenCommand: unknown
): string | null {
  if (!isPlainRecord(frozenCommand)) return null;
  const input = isPlainRecord(frozenCommand.input) ? frozenCommand.input : frozenCommand;
  const mutation = isPlainRecord(input.mutation) ? input.mutation : input;
  if (
    mutation.kind === 'upsert' &&
    isPlainRecord(mutation.object) &&
    isPlainRecord(mutation.object.spec)
  ) {
    return sha256CanonicalJson(mutation.object.spec);
  }
  if (mutation.kind === 'admit-sandbox-allocation' && isPlainRecord(mutation.spec)) {
    return sha256CanonicalJson(mutation.spec);
  }
  if (isPlainRecord(mutation.spec)) {
    return sha256CanonicalJson(mutation.spec);
  }
  return null;
}

/**
 * W8 / X6 product readback for `host_desired_objects` and `host_desired_revisions` (01:15Z SUP-ANSWER X6).
 * - `originalKey.scope` is `targetId`; `originalKey.key` is `objectId` (admission) or `originalRequestId`.
 * - Recomputes product `specDigest` from `frozenCommand` when supplied (never compares transport `inputDigest`
 *   blindly against `spec_digest`); falls back to `expectedSpecDigest` when caller explicitly supplies a product digest.
 * - Retention guarantee (S3): forgotten rows remain in `host_desired_objects` (`want = 'forget'`, `forgotten_at` set)
 *   and are never deleted while history is live. Missing row proves non-commit ONLY when `writerRealEndObserved === true`
 *   AND target history is complete (target revision is not ahead of the highest retained `desired_revision`);
 *   otherwise returns `still-unknown`.
 */
export function readbackHostDesiredObjectByOriginalKey(
  sqlite: Database.Database,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly frozenCommand?: unknown;
    readonly expectedSpecDigest?: string | undefined;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const targetId = originalKey.scope;
  const key = originalKey.key;
  const frozenMutation = (() => {
    if (!isPlainRecord(options?.frozenCommand)) return null;
    const input = isPlainRecord(options.frozenCommand.input)
      ? options.frozenCommand.input
      : options.frozenCommand;
    return isPlainRecord(input.mutation) ? input.mutation : input;
  })();

  // B10 / B-P4 (W8 / D24 / D25): Subsequent `advance-want` / `withdraw` / `complete-handoff`
  // operations are NEVER certified from mutable row columns or caller metadata. Without a deciding
  // receipt in `idempotency_requests`, only non-commit (after writer real end) or still-unknown applies.
  const isSubsequentMutationKey =
    key.startsWith('advance-want:') ||
    key.startsWith('withdraw:') ||
    key.startsWith('withdraw-allocation:');
  if (
    isSubsequentMutationKey ||
    frozenMutation?.kind === 'advance-want' ||
    frozenMutation?.kind === 'withdraw-core-sandbox-allocation'
  ) {
    if (options?.writerRealEndObserved !== true) {
      return {
        kind: 'still-unknown',
        originalKey,
        reason: 'worker-alive',
      };
    }
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'incomplete-history',
    };
  }

  const row = readNanoHostDesiredObject(sqlite, targetId, key);
  const recomputedDigest = recomputeHostDesiredProductDigestFromFrozenCommand(
    options?.frozenCommand
  );
  const expectedProductDigest = recomputedDigest ?? options?.expectedSpecDigest;
  const reportDigest = expectedProductDigest ?? options?.inputDigest ?? '';

  if (row) {
    if (expectedProductDigest !== undefined && row.specDigest !== expectedProductDigest) {
      return {
        kind: 'input-conflict',
        originalKey,
        expectedDigest: expectedProductDigest,
        observedDigest: row.specDigest,
      };
    }
    return {
      kind: 'committed',
      originalKey,
      inputDigest: reportDigest || row.specDigest,
      historyComplete: true,
      revision: row.desiredRevision,
      receiptRef: `host-desired-object:${targetId}:${key}`,
      stages: [{ stage: 'outer-core-sql', disposition: 'committed', originalKey }],
    };
  }

  // S3 retention & W8 real-end check: missing row can only prove non-commit after observed writer exit
  // AND on complete history (no deleted row leaving target revision ahead of retained desired_revision).
  if (options?.writerRealEndObserved !== true) {
    return {
      kind: 'still-unknown',
      originalKey,
      reason: 'worker-alive',
    };
  }
  const orm = drizzle(sqlite);
  const revRow = orm.get<{ revision: number }>(
    sql`SELECT revision FROM host_desired_revisions WHERE target_id = ${targetId}`
  );
  if (revRow && revRow.revision > 0) {
    const stats = orm.get<{ count: number; maxRev: number | null }>(sql`
      SELECT COUNT(*) AS count, MAX(desired_revision) AS maxRev
      FROM host_desired_objects
      WHERE target_id = ${targetId}
    `);
    if (!stats || stats.count === 0 || stats.maxRev === null || stats.maxRev < revRow.revision) {
      return {
        kind: 'still-unknown',
        originalKey,
        reason: 'incomplete-history',
      };
    }
  }
  return {
    kind: 'proved-not-committed',
    originalKey,
    inputDigest: reportDigest,
    historyComplete: true,
  };
}

/**
 * W8 / B11 product readback for committed Host Syncs stored in `host_desired_revisions`.
 * Parses `sync:<epoch>:<generation>:<seq>` from `originalKey.key` (and recomputes the canonical
 * inventory digest from `frozenCommand` when present) and checks exact retained sync coordinates.
 */
export function readbackHostDesiredSyncByOriginalKey(
  sqlite: Database.Database,
  originalKey: CoreWriteOriginalKey,
  options?: {
    readonly inputDigest?: string | undefined;
    readonly frozenCommand?: unknown;
    readonly writerRealEndObserved?: boolean | undefined;
  }
): CoreWriteReadbackEvidence {
  const targetId = originalKey.scope;
  const match = /^sync:([^:]+):(\d+):(\d+)$/.exec(originalKey.key);
  if (!match) {
    return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
  }
  const epoch = match[1]!;
  const generation = Number(match[2]!);
  const seq = Number(match[3]!);

  const expectedSyncDigest = (() => {
    if (!isPlainRecord(options?.frozenCommand)) return undefined;
    const payload = isPlainRecord(options.frozenCommand.payload)
      ? options.frozenCommand.payload
      : options.frozenCommand;
    const input = isPlainRecord(payload.input) ? payload.input : payload;
    const mutation = isPlainRecord(input.mutation) ? input.mutation : input;
    if (mutation.kind === 'apply-sync' && isPlainRecord(mutation.inventory)) {
      return sha256CanonicalJson(mutation.inventory);
    }
    return undefined;
  })();

  const revRow = drizzle(sqlite).get<{
    revision: number;
    lastSyncEpoch: string | null;
    lastSyncGeneration: number | null;
    lastSyncSeq: number | null;
    lastSyncDigest: string | null;
  }>(sql`
    SELECT revision,
           last_sync_epoch AS lastSyncEpoch,
           last_sync_generation AS lastSyncGeneration,
           last_sync_seq AS lastSyncSeq,
           last_sync_digest AS lastSyncDigest
    FROM host_desired_revisions
    WHERE target_id = ${targetId}
  `);

  if (
    revRow &&
    revRow.lastSyncEpoch === epoch &&
    revRow.lastSyncGeneration === generation &&
    revRow.lastSyncSeq === seq
  ) {
    // B11 / D23: Matching coordinates without a retained Sync digest cannot prove commitment.
    if (revRow.lastSyncDigest === null) {
      return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
    }
    if (expectedSyncDigest !== undefined && revRow.lastSyncDigest !== expectedSyncDigest) {
      return {
        kind: 'input-conflict',
        originalKey,
        expectedDigest: expectedSyncDigest,
        observedDigest: revRow.lastSyncDigest,
      };
    }
    return {
      kind: 'committed',
      originalKey,
      inputDigest: expectedSyncDigest ?? options?.inputDigest ?? revRow.lastSyncDigest,
      historyComplete: true,
      revision: revRow.revision,
      receiptRef: `host-desired-sync:${targetId}:${epoch}:${generation}:${seq}`,
      stages: [
        {
          stage: 'outer-core-sql',
          disposition: 'committed',
          originalKey,
          evidenceDigest: revRow.lastSyncDigest,
        },
      ],
    };
  }

  // If a newer sync on the same or newer generation overwrote the single-slot sync coordinates,
  // history for this older sync is incomplete (never fabricate non-commit).
  if (
    revRow &&
    ((revRow.lastSyncGeneration !== null && revRow.lastSyncGeneration > generation) ||
      (revRow.lastSyncEpoch === epoch &&
        revRow.lastSyncGeneration === generation &&
        revRow.lastSyncSeq !== null &&
        revRow.lastSyncSeq > seq))
  ) {
    return { kind: 'still-unknown', originalKey, reason: 'incomplete-history' };
  }

  if (options?.writerRealEndObserved !== true) {
    return { kind: 'still-unknown', originalKey, reason: 'worker-alive' };
  }
  return {
    kind: 'proved-not-committed',
    originalKey,
    inputDigest: expectedSyncDigest ?? options?.inputDigest ?? '',
    historyComplete: true,
  };
}

/**
 * Reconciles one pending `host_native_handoff_outbox` entry strictly from durable Core + Native facts
 * (SUP-W1-OUTBOX-SEAL-1214, R5, R6, RB18, RB19).
 * The caller supplies ONLY `(targetId, objectId, handoffKind, observedAt)` — never an originalKey,
 * resultDigest, or completion boolean. If neither matching committed Native evidence nor a valid
 * Core idle-delete obligation settlement holds, the outbox entry stays `'pending'` and returns `null`.
 */
export function reconcileNativeHandoffOutboxInTx(
  sqlite: Database.Database,
  input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
    readonly observedAt: string;
  },
  obligationHooks?: HostDesiredSyncObligationHooks
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
  readonly objects: readonly HostDesiredObject[];
} | null {
  assertControlProductWriter(sqlite);
  return sqlite
    .transaction(() => {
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
      const completed = isPlainRecord(baseMeta.completedNativeHandoff)
        ? baseMeta.completedNativeHandoff
        : null;
      const outboxRow = readHostNativeHandoffOutboxRow(
        sqlite,
        input.targetId,
        input.objectId,
        input.handoffKind
      );
      if (!pending) {
        if (completed && completed.handoffKind === input.handoffKind) {
          const activeForReplay = orm
            .select()
            .from(hostDesiredObjects)
            .where(
              and(
                eq(hostDesiredObjects.targetId, input.targetId),
                isNull(hostDesiredObjects.forgottenAt)
              )
            )
            .all();
          const currentRev =
            orm
              .select({ revision: hostDesiredRevisions.revision })
              .from(hostDesiredRevisions)
              .where(eq(hostDesiredRevisions.targetId, input.targetId))
              .get()?.revision ?? 0;
          for (const row of activeForReplay) {
            if (normalizeContactLevel(row.everContacted) === 0) {
              const emitDecision = runDesiredObjectDecision(
                loadDesiredObjectDecisionState({
                  targetId: input.targetId,
                  objectId: row.objectId,
                  kind: row.kind,
                  currentRevision: currentRev,
                  existing: row,
                  obligationHooks,
                }),
                {
                  kind: 'sync-emit',
                  syncEpoch: row.originEpochId ?? input.targetId,
                  syncSeq: 0,
                  observedAt: input.observedAt,
                }
              );
              persistDesiredObjectRowUpdate(orm, emitDecision, input.targetId, row.objectId, {
                everContacted: emitDecision.nextObject?.contactLevel ?? 1,
                updatedAt: input.observedAt,
              });
            }
          }
          const projected = readNanoHostDesiredSet(sqlite, input.targetId);
          return {
            revision: projected.revision,
            record: decodeStoredRow(existing),
            objects: [...projected.objects],
          };
        }
        return null;
      }
      if (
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
        const nativeVerified = obligationHooks?.verifyNativeHandoffReceipt?.({
          targetId: input.targetId,
          objectId: input.objectId,
          handoffKind: input.handoffKind,
          originalKey,
          resultDigest,
          meta: baseMeta,
        });
        if (nativeVerified !== true) {
          return null;
        }
      } else {
        // sandbox-runtime: verify committed Native stop receipt OR settle Core's own open idle-delete
        // step strictly from the outbox's durable projection. If neither holds, STAY PENDING.
        const nativeVerified =
          obligationHooks?.verifyNativeHandoffReceipt?.({
            targetId: input.targetId,
            objectId: input.objectId,
            handoffKind: input.handoffKind,
            originalKey,
            resultDigest,
            meta: baseMeta,
          }) === true;
        let coreIdleDeleteSettled = false;
        if (!nativeVerified && obligationHooks) {
          const parsedSpec = HostSandboxObjectSpecSchema.safeParse(JSON.parse(existing.specJson));
          const proj = outboxRow.projection;
          const deleteRequestId =
            typeof proj.deleteRequestId === 'string'
              ? proj.deleteRequestId
              : parsedSpec.success
                ? parsedSpec.data.deleteRequestId
                : originalKey;
          const receiptResult = isPlainRecord(proj.receiptResult) ? proj.receiptResult : null;
          const observer = isPlainRecord(proj.observer)
            ? (proj.observer as unknown as HostDesiredSyncObserver)
            : null;
          const idleScope = parsedSpec.success
            ? {
                targetId: existing.targetId,
                incarnationId: existing.objectId,
                sandboxBindingRef: parsedSpec.data.sandboxBindingRef,
                attemptId: parsedSpec.data.attemptId,
              }
            : undefined;
          if (
            receiptResult &&
            obligationHooks.hasOpenIdleDeleteObligation(deleteRequestId, idleScope)
          ) {
            const prepared = obligationHooks.prepareIdleDeleteSettlement({
              deleteRequestId,
              receiptResult,
              observer,
            });
            if (typeof prepared === 'function') {
              coreIdleDeleteSettled = prepared();
            }
          }
        }
        if (!nativeVerified && !coreIdleDeleteSettled) {
          return null;
        }
      }

      orm
        .update(hostNativeHandoffOutbox)
        .set({ state: 'completed', completedAt: input.observedAt })
        .where(eq(hostNativeHandoffOutbox.handoffId, outboxRow.handoffId))
        .run();
      const nextMeta: Record<string, unknown> = { ...baseMeta };
      delete nextMeta.pendingNativeHandoff;
      nextMeta.completedNativeHandoff = {
        handoffKind: input.handoffKind,
        originalKey,
        resultDigest,
        completedAt: input.observedAt,
      };
      const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
      let hasOpenObligation = false;
      if (existing.kind === 'image') {
        hasOpenObligation =
          obligationHooks?.hasOpenImageAcquireObligation?.(nextMeta, existing.objectId) === true;
      } else if (existing.kind === 'sandbox') {
        const spec = JSON.parse(existing.specJson) as {
          readonly deleteRequestId?: unknown;
          readonly createRequestId?: unknown;
          readonly sandboxBindingRef?: unknown;
          readonly attemptId?: unknown;
        };
        const deleteRequestId =
          typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
        const createRequestId =
          typeof spec.createRequestId === 'string' ? spec.createRequestId : null;
        const idleScope = {
          targetId: existing.targetId,
          incarnationId: existing.objectId,
          sandboxBindingRef:
            typeof spec.sandboxBindingRef === 'string' ? spec.sandboxBindingRef : undefined,
          attemptId: typeof spec.attemptId === 'string' ? spec.attemptId : undefined,
        };
        hasOpenObligation =
          (deleteRequestId !== null &&
            obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId, idleScope) === true) ||
          (createRequestId !== null &&
            obligationHooks?.hasOpenCoreSandboxAllocation?.(createRequestId, {
              targetId: existing.targetId,
              incarnationId: existing.objectId,
            }) === true);
      } else if (existing.kind === 'storage') {
        hasOpenObligation =
          obligationHooks?.hasOpenRetirementInspectionObligation(existing.objectId) === true;
      }
      const handoffDecision = runDesiredObjectDecision(
        loadDesiredObjectDecisionState({
          targetId: input.targetId,
          objectId: input.objectId,
          kind: existing.kind,
          currentRevision: revRow.revision,
          existing,
          obligationHooks,
        }),
        {
          kind: 'complete-handoff',
          originalKey: {
            kind: 'host-desired-object',
            scope: input.targetId,
            key: `complete-handoff:${input.objectId}:${input.handoffKind}`,
          },
          inputDigest: existing.specDigest,
          handoffKind: input.handoffKind,
          handoffOriginalKey: originalKey,
          resultDigest,
          receiverDecision: 'committed',
          observedAt: input.observedAt,
        }
      );
      const shouldForget =
        handoffDecision.nextObject?.want === 'forget' &&
        existing.want !== 'forget' &&
        !hasOpenObligation;
      const nextRevision = shouldForget ? revRow.revision + 1 : revRow.revision;
      if (shouldForget) {
        orm
          .update(hostDesiredRevisions)
          .set({ revision: nextRevision, updatedAt: input.observedAt })
          .where(eq(hostDesiredRevisions.targetId, input.targetId))
          .run();
      }
      persistDesiredObjectRowUpdate(orm, handoffDecision, input.targetId, input.objectId, {
        want: shouldForget ? 'forget' : existing.want,
        desiredRevision: shouldForget ? nextRevision : existing.desiredRevision,
        settlementMetaJson: canonicalJsonText(nextMeta),
        settledAt: existing.settledAt ?? input.observedAt,
        updatedAt: input.observedAt,
      });
      const activeAfterHandoff = orm
        .select()
        .from(hostDesiredObjects)
        .where(
          and(
            eq(hostDesiredObjects.targetId, input.targetId),
            isNull(hostDesiredObjects.forgottenAt)
          )
        )
        .all();
      for (const row of activeAfterHandoff) {
        if (normalizeContactLevel(row.everContacted) === 0) {
          const emitDecision = runDesiredObjectDecision(
            loadDesiredObjectDecisionState({
              targetId: input.targetId,
              objectId: row.objectId,
              kind: row.kind,
              currentRevision: nextRevision,
              existing: row,
              obligationHooks,
            }),
            {
              kind: 'sync-emit',
              syncEpoch: row.originEpochId ?? input.targetId,
              syncSeq: 0,
              observedAt: input.observedAt,
            }
          );
          persistDesiredObjectRowUpdate(orm, emitDecision, input.targetId, row.objectId, {
            everContacted: emitDecision.nextObject?.contactLevel ?? 1,
            updatedAt: input.observedAt,
          });
        }
      }
      const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.objectId)!;
      const projected = readNanoHostDesiredSet(sqlite, input.targetId);
      return {
        revision: projected.revision,
        record: updated,
        objects: [...projected.objects],
      };
    })
    .immediate();
}
