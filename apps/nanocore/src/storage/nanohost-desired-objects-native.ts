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
    everContacted: z.boolean(),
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
      kind: z.literal('apply-sync'),
      targetId: z.string().min(1),
      inventory: HostObjectInventorySchema,
      observedAt: z.string().min(1),
    })
    .strict(),
]);
export type ControlNanoHostDesiredObjectsInput = z.infer<
  typeof ControlNanoHostDesiredObjectsInputSchema
>;

/**
 * Internal-only post-consumer discharge input (U3-REPLACE: single internal call site that U3 folds
 * directly into the apply-sync transaction). Never exposed on public schemas or node drivers.
 */
export const InternalHostDesiredObjectsDischargeInputSchema = z
  .object({
    kind: z.literal('internal-discharge-forget'),
    targetId: z.string().min(1),
    objectIds: z.array(z.string().min(1)).min(1),
    observedAt: z.string().min(1),
  })
  .strict();
export type InternalHostDesiredObjectsDischargeInput = z.infer<
  typeof InternalHostDesiredObjectsDischargeInputSchema
>;

/** Closed worker-wire mutation union (external inputs plus the single U3-REPLACE internal discharge). */
export const ControlHostDesiredObjectsWorkerInputSchema = z.union([
  ControlNanoHostDesiredObjectsInputSchema,
  InternalHostDesiredObjectsDischargeInputSchema,
]);
export type ControlHostDesiredObjectsWorkerInput = z.infer<
  typeof ControlHostDesiredObjectsWorkerInputSchema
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
      kind: z.literal('apply-sync'),
      revision: z.number().int().nonnegative(),
      objects: z.array(HostDesiredObjectSchema),
      records: z.array(StoredNanoHostDesiredObjectSchema),
      observedUpdates: z.array(
        z
          .object({
            record: StoredNanoHostDesiredObjectSchema,
            status: HostObjectStatusSchema,
          })
          .strict()
      ),
      untrackedObjects: z.array(HostObjectStatusSchema),
    })
    .strict(),
  z
    .object({
      kind: z.literal('internal-discharge-forget'),
      revision: z.number().int().nonnegative(),
      dischargedCount: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type ControlNanoHostDesiredObjectsResult = z.infer<
  typeof ControlNanoHostDesiredObjectsResultSchema
>;

/** Closed wire refusal schema carried over the control-store worker boundary. */
export const ControlNanoHostDesiredObjectsRefusalSchema = z
  .object({
    operation: z.literal('host-desired-objects'),
    code: z.enum([
      'nanohost_object_set_bound_exceeded',
      'nanohost_object_spec_conflict',
      'nanohost_object_sync_rejected',
      'nanohost_object_protocol_fault',
    ]),
    message: z.string().min(1),
    status: z.union([z.literal(400), z.literal(409)]),
  })
  .strict();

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

function decodeStoredRow(row: typeof hostDesiredObjects.$inferSelect): StoredNanoHostDesiredObject {
  const spec = JSON.parse(row.specJson) as Record<string, unknown>;
  const settlementMeta = row.settlementMetaJson
    ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
    : null;
  const lastStatus = row.lastStatusJson
    ? HostObjectStatusSchema.parse(JSON.parse(row.lastStatusJson))
    : null;
  return {
    targetId: row.targetId,
    objectId: row.objectId,
    kind: row.kind,
    want: row.want,
    spec,
    specDigest: row.specDigest,
    desiredRevision: row.desiredRevision,
    everContacted: row.everContacted === 1,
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

/** Reads the durable active desired set for one target from `core.sqlite`. */
export function readNanoHostDesiredSet(
  sqlite: Database.Database,
  targetId: string
): {
  readonly revision: number;
  readonly objects: readonly HostDesiredObject[];
  readonly records: readonly StoredNanoHostDesiredObject[];
} {
  const orm = drizzle(sqlite);
  const revRow = orm
    .select()
    .from(hostDesiredRevisions)
    .where(eq(hostDesiredRevisions.targetId, targetId))
    .get();
  const rows = orm
    .select()
    .from(hostDesiredObjects)
    .where(and(eq(hostDesiredObjects.targetId, targetId), isNull(hostDesiredObjects.forgottenAt)))
    .all();
  const records = rows
    .map(decodeStoredRow)
    .sort((left, right) => compareCodeUnits(left.objectId, right.objectId));
  return {
    revision: revRow?.revision ?? 0,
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

function mergeSettlementMeta(
  existingJson: string | null,
  patch: Record<string, unknown> | null | undefined
): string | null {
  if (!patch) return existingJson;
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  return canonicalJsonText({ ...base, ...patch });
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

/**
 * Applies the single internal post-consumer `forget` discharge inside the `core.sqlite` writer
 * transaction. U3-REPLACE: U3 folds proof validation and discharge directly into `apply-sync`.
 */
export function applyHostDesiredObjectsInternalDischarge(
  sqlite: Database.Database,
  rawInput: InternalHostDesiredObjectsDischargeInput
): Extract<ControlNanoHostDesiredObjectsResult, { kind: 'internal-discharge-forget' }> {
  assertControlProductWriter(sqlite);
  const input = InternalHostDesiredObjectsDischargeInputSchema.parse(rawInput);
  const orm = drizzle(sqlite);
  const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);

  const uniqueIds = [...new Set(input.objectIds)].sort(compareCodeUnits);
  const rowsToForget: Array<typeof hostDesiredObjects.$inferSelect> = [];
  for (const objectId of uniqueIds) {
    const existing = orm
      .select()
      .from(hostDesiredObjects)
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, objectId)
        )
      )
      .get();
    if (!existing || existing.forgottenAt !== null || existing.want === 'forget') continue;
    rowsToForget.push(existing);
  }
  if (rowsToForget.length === 0) {
    return {
      kind: 'internal-discharge-forget',
      revision: revRow.revision,
      dischargedCount: 0,
    };
  }
  const nextRevision = revRow.revision + 1;
  orm
    .update(hostDesiredRevisions)
    .set({ revision: nextRevision, updatedAt: input.observedAt })
    .where(eq(hostDesiredRevisions.targetId, input.targetId))
    .run();
  for (const existing of rowsToForget) {
    orm
      .update(hostDesiredObjects)
      .set({
        want: 'forget',
        desiredRevision: nextRevision,
        settledAt: existing.settledAt ?? input.observedAt,
        updatedAt: input.observedAt,
      })
      .where(
        and(
          eq(hostDesiredObjects.targetId, input.targetId),
          eq(hostDesiredObjects.objectId, existing.objectId)
        )
      )
      .run();
  }
  return {
    kind: 'internal-discharge-forget',
    revision: nextRevision,
    dischargedCount: rowsToForget.length,
  };
}

/** Applies one atomic durable mutation to Core's desired-object set inside the `core.sqlite` writer transaction. */
export function applyNanoHostDesiredObjectsMutation(
  sqlite: Database.Database,
  rawInput: ControlNanoHostDesiredObjectsInput
): ControlNanoHostDesiredObjectsResult {
  assertControlProductWriter(sqlite);
  const input = ControlNanoHostDesiredObjectsInputSchema.parse(rawInput);
  const orm = drizzle(sqlite);

  if (input.kind === 'upsert') {
    if (input.object.kind === 'sandbox') {
      const parsedSandboxSpec = HostSandboxObjectSpecSchema.safeParse(input.object.spec);
      if (
        !parsedSandboxSpec.success ||
        input.object.id !== parsedSandboxSpec.data.incarnationId ||
        input.object.id !== parsedSandboxSpec.data.sandboxId
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${input.object.id} must match spec.incarnationId and spec.sandboxId.`
        );
      }
    }
    const resolvedOriginEpochId =
      input.originEpochId !== undefined
        ? input.originEpochId
        : input.object.kind === 'sandbox'
          ? input.object.spec.originPhysicalEpoch
          : null;
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    const specJson = canonicalJsonText(input.object.spec);
    const specDigest = sha256CanonicalJson(input.object.spec);
    if (input.blob) {
      storeVerifiedObjectBlob(orm, input.blob, input.observedAt);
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
    if (existing) {
      if (existing.kind !== input.object.kind || existing.specDigest !== specDigest) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${input.object.id} has an immutable spec and cannot be rewritten.`
        );
      }
      if (
        resolvedOriginEpochId !== null &&
        existing.originEpochId !== null &&
        existing.originEpochId !== resolvedOriginEpochId
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Desired object ${input.object.id} has an immutable origin_epoch_id and cannot be rewritten.`
        );
      }
      const nextMetaJson = mergeSettlementMeta(existing.settlementMetaJson, input.settlementMeta);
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
        settlementMetaJson: input.settlementMeta ? canonicalJsonText(input.settlementMeta) : null,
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
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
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
      return { kind: 'advance-want', revision: revRow.revision, record: null };
    }
    if (HOST_OBJECT_WANT_ORDER[input.want] < HOST_OBJECT_WANT_ORDER[existing.want]) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Desired object ${input.objectId} cannot regress want from ${existing.want} to ${input.want}.`
      );
    }
    const wantAdvances = HOST_OBJECT_WANT_ORDER[input.want] > HOST_OBJECT_WANT_ORDER[existing.want];
    const nextMetaJson = mergeSettlementMeta(
      existing.settlementMetaJson,
      input.settlementMetaPatch
    );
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
        want: wantAdvances ? input.want : existing.want,
        desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
        settlementMetaJson: nextMetaJson,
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

  // apply-sync: validate session, monotonic seq + canonical digest, appliedRevision, and completeness (R2).
  const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
  const { inventory } = input;
  const syncDigest = sha256CanonicalJson(inventory);
  if (
    revRow.lastSyncGeneration !== null &&
    inventory.session.connectionGeneration < revRow.lastSyncGeneration
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Host inventory carries a stale connection generation.'
    );
  }
  if (
    revRow.lastSyncEpoch === inventory.session.physicalEpoch &&
    revRow.lastSyncGeneration === inventory.session.connectionGeneration &&
    revRow.lastSyncSeq !== null
  ) {
    if (inventory.seq < revRow.lastSyncSeq) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory sequence regressed within the current session.'
      );
    }
    if (inventory.seq === revRow.lastSyncSeq && revRow.lastSyncDigest !== syncDigest) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_sync_rejected',
        'Host inventory repeated a sequence number with different content.'
      );
    }
  }
  if (inventory.appliedRevision > revRow.revision) {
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

  // Completeness check (derivation.md (a)): any object present at <= appliedRevision that is not forget MUST be reported.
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

  // Validate all reported statuses against durable Core specs before any write so a rejected
  // Sync commits zero partial `last_status_json`, revision, or sequence changes.
  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) continue;
    if (row.kind !== status.kind) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
      );
    }
    if (row.kind === 'sandbox' && status.phase === 'absent' && status.proof.kind === 'exact_stop') {
      const spec = JSON.parse(row.specJson) as {
        readonly incarnationId?: unknown;
        readonly sandboxId?: unknown;
        readonly originPhysicalEpoch?: unknown;
        readonly deleteRequestId?: unknown;
      };
      const meta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : null;
      if (
        status.proof.incarnationId !== row.objectId ||
        status.proof.incarnationId !== spec.incarnationId ||
        status.proof.sandboxId !== spec.sandboxId ||
        status.proof.observingPhysicalEpoch !== inventory.session.physicalEpoch ||
        status.proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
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
      if (meta?.idleDeleteReceiptRequired === true) {
        const parsedReceipt = IdleDeleteExactStopResultSchema.safeParse({
          requestId: spec.deleteRequestId,
          state: 'deleted',
          proofKind: 'exact',
          sandboxId: status.proof.sandboxId,
          incarnationId: status.proof.incarnationId,
          originPhysicalEpoch: status.proof.originPhysicalEpoch,
          observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
          ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
        });
        if (!parsedReceipt.success) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'Host Sandbox idle delete proof failed receipt schema validation.'
          );
        }
      }
    }
    if (row.kind === 'image' && status.phase === 'succeeded' && row.settledAt === null) {
      const meta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : null;
      if (
        hasPreparedImageSettlementMeta(meta) &&
        (typeof status.result.digest !== 'string' || !SHA256_DIGEST_RE.test(status.result.digest))
      ) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          'Host object status is missing a valid image digest.'
        );
      }
    }
    if (row.kind === 'storage' && status.phase === 'succeeded') {
      const spec = JSON.parse(row.specJson) as { readonly operation?: unknown };
      if (spec.operation === 'inspect') {
        const attachment = status.result.attachment;
        if (attachment !== null && attachment !== undefined) {
          if (!isPlainRecord(attachment) || !isEntityId('sbxi', attachment.sandboxId)) {
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              'NanoHost storage attachment has an invalid Sandbox identity.'
            );
          }
        }
        if (!isPlainRecord(status.result.capacity)) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'Host storage object result is invalid.'
          );
        }
        if (
          Array.isArray(status.result.targets) &&
          status.result.targets.some((target) => !isPlainRecord(target))
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            'Host storage object result is invalid.'
          );
        }
      }
    }
    if (row.kind === 'transfer' && status.phase === 'succeeded') {
      const spec = JSON.parse(row.specJson) as {
        readonly operation?: unknown;
        readonly relativePath?: unknown;
        readonly slot?: unknown;
      };
      const meta = row.settlementMetaJson
        ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
        : null;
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
          staged.byteLength !== status.result.byteLength ||
          staged.sha256 !== status.result.sha256 ||
          staged.relativePath !== spec.relativePath ||
          staged.slot !== spec.slot
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Transfer export ${row.objectId} claimed exported without matching staged bytes.`
          );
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
          staged.byteLength !== status.result.byteLength ||
          staged.sha256 !== status.result.sha256
        ) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Transfer collect ${row.objectId} claimed candidate without matching staged archive.`
          );
        }
      }
    }
  }

  const observedUpdates: Array<{
    readonly record: StoredNanoHostDesiredObject;
    readonly status: HostObjectStatus;
  }> = [];
  const untrackedObjects: HostObjectStatus[] = [];

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) {
      const historical = readNanoHostDesiredObject(sqlite, input.targetId, status.id);
      if (!historical) untrackedObjects.push(status);
      continue;
    }
    const statusJson = canonicalJsonText(status);
    const attempt = attemptOfStatus(status);
    const nextEverContacted = row.everContacted === 1 || statusIndicatesContact(status) ? 1 : 0;
    const changed =
      row.lastStatusJson !== statusJson ||
      row.lastObservedEpoch !== inventory.session.physicalEpoch ||
      row.lastObservedAttempt !== attempt ||
      row.everContacted !== nextEverContacted;
    if (changed) {
      orm
        .update(hostDesiredObjects)
        .set({
          everContacted: nextEverContacted,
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
    }
    const updatedRecord = readNanoHostDesiredObject(sqlite, input.targetId, status.id)!;
    if (changed || updatedRecord.settledAt === null) {
      observedUpdates.push({ record: updatedRecord, status });
    }
  }

  // Once Host has applied the forget revision and omitted the object from Sync, close the tombstone.
  // Removing forgotten objects changes visible desired-set membership, so bump revision in the same tx.
  let closedAnyTombstone = false;
  for (const row of activeRows) {
    if (
      row.want === 'forget' &&
      row.desiredRevision <= inventory.appliedRevision &&
      !reportedById.has(row.objectId)
    ) {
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
      closedAnyTombstone = true;
    }
  }
  if (closedAnyTombstone) {
    pruneUnreferencedObjectBlobs(orm);
  }

  const nextRevision = closedAnyTombstone ? revRow.revision + 1 : revRow.revision;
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

  const projected = readNanoHostDesiredSet(sqlite, input.targetId);
  assertBoundedDesiredSnapshot(projected.objects);
  return {
    kind: 'apply-sync',
    revision: projected.revision,
    objects: [...projected.objects],
    records: [...projected.records],
    observedUpdates,
    untrackedObjects,
  };
}

/** Worker dispatcher entry accepting external mutations plus the single U3-REPLACE internal discharge. */
export function applyHostDesiredObjectsWorkerMutation(
  sqlite: Database.Database,
  rawInput: ControlHostDesiredObjectsWorkerInput
): ControlNanoHostDesiredObjectsResult {
  const input = ControlHostDesiredObjectsWorkerInputSchema.parse(rawInput);
  if (input.kind === 'internal-discharge-forget') {
    return applyHostDesiredObjectsInternalDischarge(sqlite, input);
  }
  return applyNanoHostDesiredObjectsMutation(sqlite, input);
}
