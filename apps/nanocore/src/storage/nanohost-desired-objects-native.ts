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
  HostObjectWantSchema,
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
import {
  type ControlHostObjectBlobSchema,
  type ControlNanoHostDesiredObjectsInput,
  ControlNanoHostDesiredObjectsInputSchema,
  type ControlNanoHostDesiredObjectsResult,
  doesRetainedExactStopCoverSandboxRequest,
  HOST_OBJECT_BLOB_MAX_BYTES,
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
      readonly sandboxBindingRef?: string | undefined;
      readonly attemptId?: string | undefined;
    }
  ): boolean;
  cancelOpenIdleDeleteObligation?(
    deleteRequestId: string,
    decision: DesiredStepTransition | undefined,
    scope: {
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
  hasOpenRetirementInspectionObligation(
    requestId: string,
    scope: {
      readonly targetId: string;
      readonly storageRef?: string | undefined;
      readonly attachmentGeneration?: number | undefined;
    }
  ): boolean;
  cancelOpenRetirementInspectionObligation?(
    requestId: string,
    decision?: DesiredStepTransition,
    scope?: {
      readonly targetId: string;
      readonly storageRef?: string | undefined;
      readonly attachmentGeneration?: number | undefined;
    }
  ): boolean;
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
    expectedObjectId?: string,
    expectedTargetId?: string
  ): boolean;
  /** Cancels an open bound Core `image.acquire` step at mark-0 or valid `never_started` withdrawal inside the same Core tx (S2 / B18 / D29 / DB03 / DB10). */
  cancelOpenImageAcquireObligation?(
    meta: Record<string, unknown> | null,
    observedAt: string,
    decision?: DesiredStepTransition,
    expectedObjectId?: string,
    expectedTargetId?: string
  ): boolean;
  /** Returns whether the bound Core `image.acquire` step was already cancelled (S2 / B18 / DB03). */
  isCancelledImageAcquireStep?(
    meta: Record<string, unknown> | null,
    expectedObjectId?: string,
    expectedTargetId?: string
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

/** B-3: Single exact-row write executor for desired-object store tables; zero bare `.run()` outside this function. */
function runExactChanges(
  expectedCount: number,
  label: string,
  query: { run(): { readonly changes: number } }
): void {
  const result = query.run();
  if (result.changes !== expectedCount) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Desired-object apply mutation (${label}) affected ${result.changes} rows instead of ${expectedCount}.`
    );
  }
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
function validateHostObjectSyncEnvelope(input: {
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

function validateHostDesiredObjectAdmission(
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
    // S4 (B06 / D03 / K10 UB5): idleDeleteReceiptRequired unconditionally requires an open Core
    // idle-delete occurrence matching this exact Sandbox scope.
    if (settlementMeta?.idleDeleteReceiptRequired === true && context?.obligationHooks) {
      const hasOpen = context.obligationHooks.hasOpenIdleDeleteObligation(
        parsedSandboxSpec.data.deleteRequestId,
        {
          targetId: context.targetId ?? '',
          incarnationId: object.id,
          sandboxBindingRef: parsedSandboxSpec.data.sandboxBindingRef,
          attemptId: parsedSandboxSpec.data.attemptId,
        }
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
    // B-4 delete-first: weak hasPreparedImageSettlementMeta check deleted; WorkerImageSettlementIdentitySchema required.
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

// B-4 delete-first: mergeSettlementMeta deleted.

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

// B-1 delete-first: transitionDesiredObjectWithdrawal deleted.

interface PendingNativeHandoffDescriptor {
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly acquisitionDecisionDigest?: string | undefined;
  readonly projection?: Record<string, unknown> | undefined;
}

// B-1 delete-first: parallel per-kind imperative status state machines deleted.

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

// B-1 delete-first: transitionDesiredObjectStatus deleted.

/** Applies one atomic durable mutation to Core's desired-object set inside the `core.sqlite` writer transaction. */
export function applyNanoHostDesiredObjectsMutation(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput,
  obligationHooks?: HostDesiredSyncObligationHooks,
  rawObservedAt?: string,
  workerSyncCursor?: {
    readonly epoch: string;
    readonly generation: number;
    readonly seq: number;
    readonly digest: string;
    readonly replyJson: string;
  } | null
): ControlNanoHostDesiredObjectsResult {
  assertControlProductWriter(sqlite);
  const input = ControlNanoHostDesiredObjectsInputSchema.parse(rawInput);
  const observedAt =
    rawObservedAt && rawObservedAt.length > 0 ? rawObservedAt : new Date().toISOString();
  const orm = drizzle(sqlite);

  if (input.kind === 'admit-sandbox-allocation') {
    // B-4 delete-first: recursive upsert path deleted; unified admission required.
    throw new Error('B-4 unified admission pending');
  }

  if (input.kind === 'upsert') {
    const cleanedMeta = stripUndefinedEntries(input.settlementMeta);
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
    // B-4 delete-first: duplicate sandbox allocation handling in upsert deleted.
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
      // B-1 delete-first: imperative withdrawal and manual patch update in upsert deleted.
      throw new Error('B-1 single decide+apply driver pending');
    }

    const current = readNanoHostDesiredSet(sqlite, input.targetId);
    assertBoundedDesiredSnapshot([...current.objects, input.object]);
    const revRow = ensureRevisionRow(orm, input.targetId, observedAt);
    if (input.blob) {
      storeVerifiedObjectBlob(orm, input.blob, observedAt);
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
      observedAt: observedAt,
    });
    if (admitDecision.disposition === 'refused') {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        admitDecision.refusalError?.reason ?? 'Desired object admission refused.'
      );
    }
    // B-1 delete-first: manual insert in upsert deleted.
    throw new Error('B-1 single decide+apply driver pending');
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
    // K10 (UB3): Caller settlementMetaPatch can never inject internal keys such as retainedExactStopProof.
    assertNoReservedInternalSettlementMeta(input.settlementMetaPatch);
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
        obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId, {
          targetId: existing.targetId,
          incarnationId: existing.objectId,
          sandboxBindingRef: parsedSpec.success ? parsedSpec.data.sandboxBindingRef : undefined,
          attemptId: parsedSpec.success ? parsedSpec.data.attemptId : undefined,
        }) === true;
      if (!hasOpen) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${input.objectId} cannot require an idle-delete receipt without an open Core idle-delete occurrence.`
        );
      }
    }
    // B-1 delete-first: imperative withdrawal and manual patch update in advance-want deleted.
    throw new Error('B-1 single decide+apply driver pending');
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
  const activeById = new Map(activeRows.map((row) => [row.objectId, row]));
  // K6 (A10+A11, R9): Enforce authoritative Core worker Sync cursor inside this single transaction.
  if (workerSyncCursor === null) {
    if (
      existingRevRow &&
      existingRevRow.lastSyncEpoch === inventory.session.physicalEpoch &&
      existingRevRow.lastSyncGeneration === inventory.session.connectionGeneration &&
      existingRevRow.lastSyncSeq !== null
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host Sync cursor was lost across worker restart; a new Ready session is required before continuing Sync.'
      );
    }
  } else if (workerSyncCursor !== undefined) {
    if (inventory.session.connectionGeneration < workerSyncCursor.generation) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory carries a stale connection generation.'
      );
    }
    if (
      workerSyncCursor.epoch === inventory.session.physicalEpoch &&
      workerSyncCursor.generation === inventory.session.connectionGeneration
    ) {
      const incomingDigest = sha256CanonicalJson(inventory);
      if (inventory.seq < workerSyncCursor.seq) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_sync_rejected',
          'Host inventory sequence regressed behind accepted session cursor.'
        );
      }
      if (inventory.seq === workerSyncCursor.seq) {
        if (incomingDigest !== workerSyncCursor.digest) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_sync_rejected',
            'Host inventory repeated a sequence number with different content.'
          );
        }
        const replayed = JSON.parse(workerSyncCursor.replyJson) as Extract<
          ControlNanoHostDesiredObjectsResult,
          { readonly kind: 'apply-sync' }
        >;
        return {
          ...replayed,
          exactCursorReplay: true,
        };
      }
    }
  }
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

  // B-1/B-2 delete-first: parallel apply-sync imperative state machine, premature settlements, and manual patch updates deleted.
  const nextRevision = currentRevision;
  const coreSettledObjectIds: string[] = [];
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
  const perObjectRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof' | 'contradictory-final';
    readonly reason: string;
  }> = [];
  let anyCoreWrite = false;
  void observer;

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
  obligationHooks?: HostDesiredSyncObligationHooks
): {
  readonly revision: number;
  readonly record: StoredNanoHostDesiredObject;
} | null {
  assertControlProductWriter(sqlite);
  if (!sqlite.inTransaction) {
    throw new ControlProductPreconditionError();
  }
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
      ...(parsedSpec.success
        ? {
            sandboxBindingRef: parsedSpec.data.sandboxBindingRef,
            attemptId: parsedSpec.data.attemptId,
          }
        : {}),
    };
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
    } else {
      const nativeVerified =
        obligationHooks?.verifyNativeHandoffReceipt?.({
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
    }
  }

  // B-1/B-2 delete-first: outbox-first mutation and manual patch update in reconcileNativeHandoffOutboxInTx deleted.
  void outboxRow;
  void originalKey;
  void resultDigest;
  throw new Error('B-1 single decide+apply driver pending');
}
