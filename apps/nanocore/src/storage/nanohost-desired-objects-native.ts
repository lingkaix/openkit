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
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { assertControlProductWriter } from './control-product-writer.js';
import type { CoreWriteOriginalKey, CoreWriteReadbackEvidence } from './core-write-original-key.js';
import {
  hostDesiredObjects,
  hostDesiredRevisions,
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
  hasOpenIdleDeleteObligation(deleteRequestId: string): boolean;
  cancelOpenIdleDeleteObligation?(deleteRequestId: string): boolean;
  prepareIdleDeleteSettlement(input: {
    readonly deleteRequestId: string;
    readonly receiptResult: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | null;
  hasOpenRetirementInspectionObligation(requestId: string): boolean;
  prepareRetirementInspectionSettlement(input: {
    readonly requestId: string;
    readonly result: Record<string, unknown>;
    readonly observer: HostDesiredSyncObserver | null;
  }): (() => boolean) | null;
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
  }): (() => boolean) | null;
  admitSandboxAllocation?(input: {
    readonly targetId: string;
    readonly spec: z.output<typeof HostSandboxObjectSpecSchema>;
    readonly observedAt: string;
  }): { readonly executionId: string; readonly stepId: string };
  withdrawCoreSandboxAllocation?(input: {
    readonly createRequestId: string;
    readonly observedAt: string;
  }): { readonly withdrawn: boolean; readonly want: 'run' | 'absent' | 'forget' | null };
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
      hasStopReceiptReceiver: z.boolean().optional(),
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('complete-handoff'),
      targetId: z.string().min(1),
      objectId: z.string().min(1),
      handoffKind: z.enum(['image-prepared', 'sandbox-runtime', 'storage-binding']),
      originalKey: z.string().min(1),
      resultDigest: z.string().min(1),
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
      kind: z.literal('complete-handoff'),
      revision: z.number().int().nonnegative(),
      record: StoredNanoHostDesiredObjectSchema,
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
  if (raw === 2) return 2;
  if (raw === 1) return 1;
  return 0;
}

function decodeStoredRow(row: typeof hostDesiredObjects.$inferSelect): StoredNanoHostDesiredObject {
  const spec = JSON.parse(row.specJson) as Record<string, unknown>;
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
} {
  const orm = drizzle(sqlite);
  const rows = orm
    .select({
      revision: hostDesiredRevisions.revision,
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
  const revision = rows[0]?.revision ?? 0;
  const records = rows
    .flatMap((entry) => (entry.object ? [decodeStoredRow(entry.object)] : []))
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));
  return {
    revision,
    objects: records.map(toDesiredObject),
    records,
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
 * Shared S4 per-kind admission validator invoked by Core desired-object writes and serving routes.
 * Rejects any input that a status receiver would later refuse (short image build/acquire IDs,
 * invalid/mismatched Sandbox identity or origin Epoch, invalid staged transfer metadata).
 */
export function validateHostDesiredObjectAdmission(
  object: HostDesiredObject,
  settlementMeta?: Record<string, unknown> | null,
  originEpochId?: string | null
): { readonly resolvedOriginEpochId: string | null } {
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
  }

  if (object.kind === 'transfer' && settlementMeta) {
    for (const key of IMMUTABLE_STAGED_META_KEYS) {
      if (settlementMeta[key] !== undefined) {
        validateStagedTransferMetaEntry(key, settlementMeta[key]);
      }
    }
  }

  return { resolvedOriginEpochId: originEpochId ?? null };
}

function mergeSettlementMeta(
  existingJson: string | null,
  patch: Record<string, unknown> | null | undefined
): string | null {
  if (!patch) return existingJson;
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  const cleanedPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      cleanedPatch[key] = value;
    }
  }
  for (const key of IMMUTABLE_SETTLEMENT_META_KEYS) {
    if (base[key] !== undefined && Object.hasOwn(cleanedPatch, key)) {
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

function pruneUnreferencedObjectBlobs(orm: ReturnType<typeof drizzle>): void {
  const activeRows = orm
    .select({ specJson: hostDesiredObjects.specJson })
    .from(hostDesiredObjects)
    .where(isNull(hostDesiredObjects.forgottenAt))
    .all();
  const referenced = new Set<string>();
  for (const row of activeRows) {
    const spec = JSON.parse(row.specJson) as Record<string, unknown>;
    if (typeof spec.dockerfileDigest === 'string') referenced.add(spec.dockerfileDigest);
  }
  const stored = orm.select({ digest: hostObjectBlobs.digest }).from(hostObjectBlobs).all();
  for (const blob of stored) {
    if (!referenced.has(blob.digest)) {
      orm.delete(hostObjectBlobs).where(eq(hostObjectBlobs.digest, blob.digest)).run();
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

function sanitizeStorageInspectResult(raw: Record<string, unknown>): Record<string, unknown> {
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
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        'NanoHost storage attachment has an invalid Sandbox identity.'
      );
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
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host storage inspect result failed schema or capacity validation.'
    );
  }
  return parsed.data;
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
    const admitted = obligationHooks.admitSandboxAllocation({
      targetId: input.targetId,
      spec: input.spec,
      observedAt: input.observedAt,
    });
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
        settlementMeta: {
          originalExecutionRef: {
            executionId: admitted.executionId,
            stepId: admitted.stepId,
          },
          attemptId: input.spec.attemptId,
          createRequestId: input.spec.createRequestId,
        },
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
      executionId: admitted.executionId,
      stepId: admitted.stepId,
    };
  }

  if (input.kind === 'upsert') {
    const cleanedMeta = stripUndefinedEntries(input.settlementMeta);
    const { resolvedOriginEpochId } = validateHostDesiredObjectAdmission(
      input.object,
      cleanedMeta,
      input.originEpochId
    );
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
      const wantAdvances =
        HOST_OBJECT_WANT_ORDER[input.object.want] > HOST_OBJECT_WANT_ORDER[existing.want];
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
        orm
          .update(hostDesiredObjects)
          .set({
            want: wantAdvances ? input.object.want : existing.want,
            desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
            settlementMetaJson: nextMetaJson,
            updatedAt: input.observedAt,
          })
          .where(
            and(
              eq(hostDesiredObjects.targetId, input.targetId),
              eq(hostDesiredObjects.objectId, input.object.id)
            )
          )
          .run();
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
    const nextRevision = revRow.revision + 1;
    orm
      .update(hostDesiredRevisions)
      .set({ revision: nextRevision, updatedAt: input.observedAt })
      .where(eq(hostDesiredRevisions.targetId, input.targetId))
      .run();
    orm
      .insert(hostDesiredObjects)
      .values({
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
      })
      .run();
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
    const nextMetaJson = mergeSettlementMeta(
      existing.settlementMetaJson,
      input.settlementMetaPatch
    );

    // S2(a): Mark-0 withdrawal of a Sandbox with an open Core idle-delete step cancels the step
    // and advances want straight to 'forget' inside this single Core writer transaction.
    let targetWant: 'run' | 'absent' | 'forget' = input.want;
    let markZeroCancelled = false;
    if (
      input.want === 'absent' &&
      existing.want === 'run' &&
      existing.everContacted === 0 &&
      existing.kind === 'sandbox'
    ) {
      const spec = JSON.parse(existing.specJson) as { readonly deleteRequestId?: unknown };
      const deleteRequestId =
        typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
      if (deleteRequestId && obligationHooks?.cancelOpenIdleDeleteObligation?.(deleteRequestId)) {
        targetWant = 'forget';
        markZeroCancelled = true;
      }
    }

    const wantAdvances = HOST_OBJECT_WANT_ORDER[targetWant] > HOST_OBJECT_WANT_ORDER[existing.want];
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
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
    orm
      .update(hostDesiredObjects)
      .set({
        want: wantAdvances ? targetWant : existing.want,
        desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
        settlementMetaJson: nextMetaJson,
        settledAt: markZeroCancelled
          ? (existing.settledAt ?? input.observedAt)
          : existing.settledAt,
        updatedAt: input.observedAt,
      })
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, input.objectId)
        )
      )
      .run();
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

  if (input.kind === 'complete-handoff') {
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
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${input.objectId} does not exist for Native handoff completion.`
      );
    }
    const baseMeta = existing.settlementMetaJson
      ? (JSON.parse(existing.settlementMetaJson) as Record<string, unknown>)
      : {};
    const pending = isPlainRecord(baseMeta.pendingNativeHandoff)
      ? baseMeta.pendingNativeHandoff
      : null;
    const completed = isPlainRecord(baseMeta.completedNativeHandoff)
      ? baseMeta.completedNativeHandoff
      : null;
    if (!pending) {
      if (
        completed &&
        completed.handoffKind === input.handoffKind &&
        completed.originalKey === input.originalKey &&
        completed.resultDigest === input.resultDigest
      ) {
        const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
        return {
          kind: 'complete-handoff',
          revision: revRow.revision,
          record: decodeStoredRow(existing),
        };
      }
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Desired object ${input.objectId} has no matching pending Native handoff.`
      );
    }
    if (
      pending.handoffKind !== input.handoffKind ||
      pending.originalKey !== input.originalKey ||
      pending.resultDigest !== input.resultDigest
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Desired object ${input.objectId} pending Native handoff conflicts with completion input.`
      );
    }
    const nextMeta: Record<string, unknown> = { ...baseMeta };
    delete nextMeta.pendingNativeHandoff;
    nextMeta.completedNativeHandoff = {
      handoffKind: input.handoffKind,
      originalKey: input.originalKey,
      resultDigest: input.resultDigest,
      completedAt: input.observedAt,
    };
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    const shouldForget = existing.want !== 'forget';
    const nextRevision = shouldForget ? revRow.revision + 1 : revRow.revision;
    if (shouldForget) {
      orm
        .update(hostDesiredRevisions)
        .set({ revision: nextRevision, updatedAt: input.observedAt })
        .where(eq(hostDesiredRevisions.targetId, input.targetId))
        .run();
    }
    orm
      .update(hostDesiredObjects)
      .set({
        want: shouldForget ? 'forget' : existing.want,
        desiredRevision: shouldForget ? nextRevision : existing.desiredRevision,
        settlementMetaJson: canonicalJsonText(nextMeta),
        settledAt: existing.settledAt ?? input.observedAt,
        updatedAt: input.observedAt,
      })
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, input.objectId)
        )
      )
      .run();
    const updated = readNanoHostDesiredObject(sqlite, input.targetId, input.objectId)!;
    return { kind: 'complete-handoff', revision: nextRevision, record: updated };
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
  const syncDigest = sha256CanonicalJson(inventory);
  if (
    existingRevRow &&
    existingRevRow.lastSyncGeneration !== null &&
    inventory.session.connectionGeneration < existingRevRow.lastSyncGeneration
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host inventory carries a stale connection generation.'
    );
  }
  if (
    existingRevRow &&
    existingRevRow.lastSyncEpoch === inventory.session.physicalEpoch &&
    existingRevRow.lastSyncGeneration === inventory.session.connectionGeneration &&
    existingRevRow.lastSyncSeq !== null
  ) {
    if (inventory.seq < existingRevRow.lastSyncSeq) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory sequence regressed within the current session.'
      );
    }
    if (
      inventory.seq === existingRevRow.lastSyncSeq &&
      existingRevRow.lastSyncDigest !== syncDigest
    ) {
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

  const activeRows = orm
    .select()
    .from(hostDesiredObjects)
    .where(
      and(eq(hostDesiredObjects.targetId, input.targetId), isNull(hostDesiredObjects.forgottenAt))
    )
    .all();
  const activeById = new Map(activeRows.map((row) => [row.objectId, row]));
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

  // Completeness check: any object present at <= appliedRevision that is not forget MUST be reported.
  for (const row of activeRows) {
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

  if (input.observer && input.observer.receiptStoreId !== inventory.session.receiptStoreId) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Host inventory receiptStoreId conflicts with the authenticated observer.'
    );
  }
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

  // Validate all reported statuses, re-read open Core obligations, and prepare Core receipt
  // settlements BEFORE any SQLite write so a rejected Sync leaves zero durable trace (S3/S4/S7/S8).
  const dischargedIds = new Set<string>();
  const contradictoryAbsentIds = new Set<string>();
  const refusedNonProofs = new Map<
    string,
    { readonly recordStatus: boolean; readonly reason: string }
  >();
  const perObjectRefusals: Array<{
    readonly objectId: string;
    readonly seq: number;
    readonly disposition: 'non-proof' | 'contradictory-final';
    readonly reason: string;
  }> = [];
  const preparedSettlements: Array<{ readonly objectId: string; readonly commit: () => boolean }> =
    [];
  const pendingHandoffPatchById = new Map<
    string,
    {
      readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
      readonly originalKey: string;
      readonly resultDigest: string;
    }
  >();

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) continue;
    if (row.kind !== status.kind) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
      );
    }
    const meta = row.settlementMetaJson
      ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
      : null;

    if (status.phase === 'absent') {
      // S5 + S7: exact_stop proof is strictly bound to kind === 'sandbox'; a well-formed exact_stop
      // for another object/kind is a per-object non-proof (never discharges; never fails the exchange).
      if (status.proof.kind === 'exact_stop' && row.kind !== 'sandbox') {
        const reason = `Exact stop proof cannot discharge a ${row.kind} desired object (${row.objectId}).`;
        refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
        perObjectRefusals.push({
          objectId: row.objectId,
          seq: inventory.seq,
          disposition: 'non-proof',
          reason,
        });
        continue;
      }
      if (row.want === 'run') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host reported absent for desired object ${row.objectId} whose want is still run.`
        );
      }
      if (status.proof.kind === 'never_started') {
        // S2(b) + S7: A new Host's never_started never cancels a prior-Epoch object (per-object non-proof).
        if (row.originEpochId !== null && row.originEpochId !== inventory.session.physicalEpoch) {
          const reason = `Host on Epoch ${inventory.session.physicalEpoch} cannot prove never_started for prior-Epoch object ${row.objectId}.`;
          refusedNonProofs.set(row.objectId, { recordStatus: false, reason });
          perObjectRefusals.push({
            objectId: row.objectId,
            seq: inventory.seq,
            disposition: 'non-proof',
            reason,
          });
          continue;
        }
        // S1 + S2(b) + S7: After the Host already reported this object (ever_contacted === 2),
        // never_started is a per-object non-proof (never fails the exchange; recorded once per seq).
        if (row.everContacted === 2) {
          const reason = `Host cannot prove never_started for object ${row.objectId} after Host contact was reported.`;
          refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
          perObjectRefusals.push({
            objectId: row.objectId,
            seq: inventory.seq,
            disposition: 'non-proof',
            reason,
          });
          continue;
        }
        // S7: Already forgotten object receiving never_started records refused evidence without bumping revision.
        if (row.want === 'forget') {
          const reason = `Host reported never_started for already-settled object ${row.objectId}.`;
          refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
          perObjectRefusals.push({
            objectId: row.objectId,
            seq: inventory.seq,
            disposition: 'non-proof',
            reason,
          });
          continue;
        }
      }
    }

    if (row.kind === 'sandbox') {
      const spec = JSON.parse(row.specJson) as {
        readonly incarnationId?: unknown;
        readonly sandboxId?: unknown;
        readonly originPhysicalEpoch?: unknown;
        readonly deleteRequestId?: unknown;
      };
      const deleteRequestId =
        typeof spec.deleteRequestId === 'string' ? spec.deleteRequestId : null;
      const hasOpenIdleDelete = Boolean(
        deleteRequestId && obligationHooks?.hasOpenIdleDeleteObligation(deleteRequestId)
      );
      const idleDeleteRequired = meta?.idleDeleteReceiptRequired === true || hasOpenIdleDelete;

      if (status.phase === 'absent') {
        if (status.proof.kind === 'never_started') {
          if (idleDeleteRequired) {
            const reason = `Host Sandbox ${row.objectId} with an open idle-delete stop obligation cannot discharge with never_started.`;
            refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
            perObjectRefusals.push({
              objectId: row.objectId,
              seq: inventory.seq,
              disposition: 'non-proof',
              reason,
            });
            continue;
          }
          if (inventory.appliedRevision < row.desiredRevision) {
            const reason = `Host Sandbox ${row.objectId} never_started arrived before Host applied Absent revision ${row.desiredRevision}.`;
            refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
            perObjectRefusals.push({
              objectId: row.objectId,
              seq: inventory.seq,
              disposition: 'non-proof',
              reason,
            });
            continue;
          }
          dischargedIds.add(row.objectId);
        } else if (status.proof.kind === 'exact_stop') {
          if (
            status.proof.incarnationId !== row.objectId ||
            status.proof.incarnationId !== spec.incarnationId ||
            status.proof.sandboxId !== spec.sandboxId ||
            status.proof.observingPhysicalEpoch !== inventory.session.physicalEpoch ||
            status.proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
            (row.originEpochId !== null &&
              status.proof.originPhysicalEpoch !== row.originEpochId) ||
            status.proof.originPhysicalEpoch !== inventory.session.physicalEpoch
          ) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              'Host Sandbox absence proof conflicts with its original incarnation or authenticated readiness.'
            );
          }
          const hasWriterObservation = Object.keys(status.proof.writerObservation).length > 0;
          if (
            hasWriterObservation &&
            !SandboxStoppedWriterObservationSchema.safeParse(status.proof.writerObservation).success
          ) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              'Host Sandbox absence proof carries an incomplete or invalid writerObservation.'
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
          if (idleDeleteRequired || input.hasStopReceiptReceiver === true) {
            const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse(receiptResult);
            if (!parsedReceipt.success) {
              throw new NanoHostDesiredObjectsRefusal(
                'nanohost_object_protocol_fault',
                'Host Sandbox stop proof failed receipt schema validation.'
              );
            }
            if (hasOpenIdleDelete && deleteRequestId && obligationHooks) {
              const commit = obligationHooks.prepareIdleDeleteSettlement({
                deleteRequestId,
                receiptResult: parsedReceipt.data,
                observer,
              });
              if (commit) {
                preparedSettlements.push({ objectId: row.objectId, commit });
              }
            }
          }
          // S3: If a custom external stop-receipt receiver is registered without an in-Core idle-delete
          // occurrence, withhold forget when idleDeleteReceiptRequired is set until the receiver accepts
          // (via complete-handoff or C3 validation). When Core owns the idle-delete occurrence, Core
          // settles it atomically in-tx above and derives forget here.
          const awaitsAttachedStorageDelete =
            meta?.idleDeleteReceiptRequired === true &&
            meta?.deleteObligationRegistered === true &&
            !hasOpenIdleDelete &&
            !hasWriterObservation &&
            isPlainRecord((spec as { readonly storage?: unknown }).storage);
          if (
            input.hasStopReceiptReceiver === true &&
            meta?.idleDeleteReceiptRequired === true &&
            !hasOpenIdleDelete
          ) {
            pendingHandoffPatchById.set(row.objectId, {
              handoffKind: 'sandbox-runtime',
              originalKey: deleteRequestId ?? row.objectId,
              resultDigest: sha256CanonicalJson(receiptResult),
            });
          } else if (!awaitsAttachedStorageDelete) {
            dischargedIds.add(row.objectId);
          }
        }
      } else if (status.phase === 'failed') {
        const detail = status.detail ?? {};
        if (
          detail.failureCode === 'effect_failed' &&
          typeof detail.outcomeDigest === 'string' &&
          detail.storageEvidence !== undefined &&
          !isValidCreateStorageEvidence(detail.storageEvidence)
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'NanoHost Create failure storage evidence is invalid.'
          );
        }
        if (status.residue === 'none' && !idleDeleteRequired) {
          dischargedIds.add(row.objectId);
        }
      }
      continue;
    }

    if (row.kind === 'image') {
      if (status.phase === 'succeeded' && row.settledAt === null) {
        if (
          hasPreparedImageSettlementMeta(meta) &&
          (typeof status.result.digest !== 'string' || !SHA256_DIGEST_RE.test(status.result.digest))
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'Host object status is missing a valid image digest.'
          );
        }
        if (
          meta &&
          hasPreparedImageSettlementMeta(meta) &&
          typeof status.result.digest === 'string' &&
          obligationHooks?.prepareImageResultSettlement
        ) {
          const commit = obligationHooks.prepareImageResultSettlement({
            objectId: row.objectId,
            meta,
            outcome: { kind: 'success', imageDigest: status.result.digest },
            observer,
          });
          if (commit) {
            preparedSettlements.push({ objectId: row.objectId, commit });
          }
        }
        if (meta?.requiresNativeImageHandoff === true && typeof status.result.digest === 'string') {
          pendingHandoffPatchById.set(row.objectId, {
            handoffKind: 'image-prepared',
            originalKey: row.objectId,
            resultDigest: status.result.digest,
          });
          continue;
        }
      } else if (status.phase === 'failed' && row.settledAt === null) {
        if (
          meta &&
          hasPreparedImageSettlementMeta(meta) &&
          obligationHooks?.prepareImageResultSettlement
        ) {
          const commit = obligationHooks.prepareImageResultSettlement({
            objectId: row.objectId,
            meta,
            outcome: { kind: 'failure', failureCode: 'effect_failed' },
            observer,
          });
          if (commit) {
            preparedSettlements.push({ objectId: row.objectId, commit });
          }
        }
      }
      if (
        status.phase === 'succeeded' ||
        status.phase === 'failed' ||
        status.phase === 'unknown' ||
        status.phase === 'absent'
      ) {
        dischargedIds.add(row.objectId);
      }
      continue;
    }

    if (row.kind === 'storage') {
      const spec = JSON.parse(row.specJson) as { readonly operation?: unknown };
      const hasOpenRetirement = Boolean(
        spec.operation === 'inspect' &&
          obligationHooks?.hasOpenRetirementInspectionObligation(row.objectId)
      );
      const retirementRequired = hasOpenRetirement || meta?.retirementInspection === true;
      if (status.phase === 'succeeded') {
        if (spec.operation === 'inspect') {
          const sanitized = sanitizeStorageInspectResult(status.result);
          if (hasOpenRetirement && obligationHooks) {
            const commit = obligationHooks.prepareRetirementInspectionSettlement({
              requestId: row.objectId,
              result: sanitized,
              observer,
            });
            if (commit) {
              preparedSettlements.push({ objectId: row.objectId, commit });
            }
          }
        }
        dischargedIds.add(row.objectId);
      } else if (status.phase === 'failed') {
        if (spec.operation === 'inspect' && hasOpenRetirement && obligationHooks) {
          const commit = obligationHooks.prepareRetirementInspectionSettlement({
            requestId: row.objectId,
            result: { failureCode: 'effect_failed' },
            observer,
          });
          if (commit) {
            preparedSettlements.push({ objectId: row.objectId, commit });
          }
        }
        dischargedIds.add(row.objectId);
      } else if (status.phase === 'unknown') {
        // S7: Host 'unknown' for a read-only retirement inspection settles the step 'unknown'
        // and closes the execution root in the same transaction; want is NOT advanced to forget.
        if (spec.operation === 'inspect' && hasOpenRetirement && obligationHooks) {
          const commit = obligationHooks.prepareRetirementInspectionUnknownSettlement?.({
            requestId: row.objectId,
          });
          if (commit) {
            preparedSettlements.push({ objectId: row.objectId, commit });
          }
        } else if (!retirementRequired) {
          dischargedIds.add(row.objectId);
        }
      } else if (status.phase === 'absent') {
        // S7: absent/never_started never satisfies an open retirement inspection receipt obligation.
        if (retirementRequired) {
          const reason = `Host storage inspect ${row.objectId} cannot satisfy an open retirement inspection with absent.`;
          refusedNonProofs.set(row.objectId, { recordStatus: true, reason });
          perObjectRefusals.push({
            objectId: row.objectId,
            seq: inventory.seq,
            disposition: 'non-proof',
            reason,
          });
          continue;
        }
        dischargedIds.add(row.objectId);
      }
      continue;
    }

    if (row.kind === 'transfer') {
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
            // S4 + S7: Contradictory final (missing or mismatched export digest) resolves failed
            // and advances want to absent without failing the exchange or blocking H1 renewal.
            const reason = `Transfer export ${row.objectId} claimed exported without matching staged digest.`;
            contradictoryAbsentIds.add(row.objectId);
            perObjectRefusals.push({
              objectId: row.objectId,
              seq: inventory.seq,
              disposition: 'contradictory-final',
              reason,
            });
            continue;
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
            // S4 + S7: Contradictory final (missing or mismatched collect digest) resolves failed
            // and advances want to absent without failing the exchange or blocking H1 renewal.
            const reason = `Transfer collect ${row.objectId} claimed candidate without matching staged archive digest.`;
            contradictoryAbsentIds.add(row.objectId);
            perObjectRefusals.push({
              objectId: row.objectId,
              seq: inventory.seq,
              disposition: 'contradictory-final',
              reason,
            });
            continue;
          }
        }
        dischargedIds.add(row.objectId);
      } else if (
        status.phase === 'failed' ||
        status.phase === 'unknown' ||
        status.phase === 'absent'
      ) {
        dischargedIds.add(row.objectId);
      }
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
    const statusJson = canonicalJsonText(status);
    const attempt = attemptOfStatus(status);
    const nonProof = refusedNonProofs.get(status.id);
    if (nonProof) {
      const refused = appendRefusedEvidenceMeta(row.settlementMetaJson, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason: nonProof.reason,
      });
      if (nonProof.recordStatus) {
        const shouldRecord =
          refused.added ||
          row.lastStatusJson !== statusJson ||
          row.lastObservedSeq !== inventory.seq;
        if (shouldRecord) {
          orm
            .update(hostDesiredObjects)
            .set({
              settlementMetaJson: refused.nextJson,
              lastObservedEpoch: inventory.session.physicalEpoch,
              lastObservedSeq: inventory.seq,
              lastObservedAttempt: attempt,
              lastStatusJson: statusJson,
              updatedAt: input.observedAt,
            })
            .where(
              and(
                eq(hostDesiredObjects.targetId, input.targetId),
                eq(hostDesiredObjects.objectId, status.id)
              )
            )
            .run();
          anyCoreWrite = true;
        }
      } else if (refused.added) {
        orm
          .update(hostDesiredObjects)
          .set({
            settlementMetaJson: refused.nextJson,
            updatedAt: input.observedAt,
          })
          .where(
            and(
              eq(hostDesiredObjects.targetId, input.targetId),
              eq(hostDesiredObjects.objectId, status.id)
            )
          )
          .run();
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
    const pendingHandoff = pendingHandoffPatchById.get(status.id);

    let nextMetaJson = row.settlementMetaJson;
    if (pendingHandoff) {
      const baseMeta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : {};
      nextMetaJson = canonicalJsonText({
        ...baseMeta,
        pendingNativeHandoff: pendingHandoff,
      });
      pendingNativeHandoffs.push({
        objectId: status.id,
        handoffKind: pendingHandoff.handoffKind,
        originalKey: pendingHandoff.originalKey,
        resultDigest: pendingHandoff.resultDigest,
      });
    } else if (contradictoryAbsentIds.has(status.id)) {
      const refusalEntry = perObjectRefusals.find((r) => r.objectId === status.id);
      const refused = appendRefusedEvidenceMeta(row.settlementMetaJson, {
        seq: inventory.seq,
        epoch: inventory.session.physicalEpoch,
        reason: refusalEntry?.reason ?? 'Contradictory final Host report refused.',
      });
      nextMetaJson = refused.nextJson;
    }

    const nextWant: 'run' | 'absent' | 'forget' = isNewlyDischarged
      ? 'forget'
      : isContradictoryAbsent
        ? 'absent'
        : row.want;
    const nextDesiredRevision =
      isNewlyDischarged || isContradictoryAbsent ? nextRevision : row.desiredRevision;
    const nextSettledAt = isDischarged ? (row.settledAt ?? input.observedAt) : row.settledAt;
    const wasSettled = row.settledAt !== null;
    const changed =
      row.lastStatusJson !== statusJson ||
      row.lastObservedEpoch !== inventory.session.physicalEpoch ||
      row.lastObservedAttempt !== attempt ||
      currentLevel !== nextEverContacted ||
      nextWant !== row.want ||
      nextDesiredRevision !== row.desiredRevision ||
      nextSettledAt !== row.settledAt ||
      nextMetaJson !== row.settlementMetaJson;
    if (changed) {
      orm
        .update(hostDesiredObjects)
        .set({
          want: nextWant,
          desiredRevision: nextDesiredRevision,
          everContacted: nextEverContacted,
          settlementMetaJson: nextMetaJson,
          lastObservedEpoch: inventory.session.physicalEpoch,
          lastObservedSeq: inventory.seq,
          lastObservedAttempt: attempt,
          lastStatusJson: statusJson,
          settledAt: nextSettledAt,
          updatedAt: input.observedAt,
        })
        .where(
          and(
            eq(hostDesiredObjects.targetId, input.targetId),
            eq(hostDesiredObjects.objectId, status.id)
          )
        )
        .run();
      anyCoreWrite = true;
    }
    const updatedRecord = readNanoHostDesiredObject(sqlite, input.targetId, status.id)!;
    if ((changed || !wasSettled) && !contradictoryAbsentIds.has(status.id)) {
      observedUpdates.push({ record: updatedRecord, status, wasSettled });
    }
  }

  for (const row of tombstonesToClose) {
    orm
      .update(hostDesiredObjects)
      .set({ forgottenAt: input.observedAt, updatedAt: input.observedAt })
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, row.objectId)
        )
      )
      .run();
    anyCoreWrite = true;
  }
  if (tombstonesToClose.length > 0) {
    pruneUnreferencedObjectBlobs(orm);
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
      orm
        .update(hostDesiredObjects)
        .set({ everContacted: 1, updatedAt: input.observedAt })
        .where(
          and(
            eq(hostDesiredObjects.targetId, input.targetId),
            eq(hostDesiredObjects.objectId, row.objectId)
          )
        )
        .run();
      anyCoreWrite = true;
    }
  }

  // S9: Only write host_desired_revisions if revision or sync coordinates actually changed.
  const revCoordsChanged =
    !existingRevRow ||
    nextRevision !== existingRevRow.revision ||
    existingRevRow.lastSyncEpoch !== inventory.session.physicalEpoch ||
    existingRevRow.lastSyncGeneration !== inventory.session.connectionGeneration ||
    existingRevRow.lastSyncSeq !== inventory.seq ||
    existingRevRow.lastSyncDigest !== syncDigest;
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
  const revRow = sqlite
    .prepare('SELECT revision FROM host_desired_revisions WHERE target_id = ?')
    .get(targetId) as { revision: number } | undefined;
  if (revRow && revRow.revision > 0) {
    const stats = sqlite
      .prepare(
        'SELECT COUNT(*) AS count, MAX(desired_revision) AS maxRev FROM host_desired_objects WHERE target_id = ?'
      )
      .get(targetId) as { count: number; maxRev: number | null };
    if (stats.count === 0 || stats.maxRev === null || stats.maxRev < revRow.revision) {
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
