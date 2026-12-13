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
import {
  nanohostDesiredObjects,
  nanohostDesiredRevisions,
  nanohostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

/** Maximum durable build-input blob length persisted in `nanohost_object_blobs` (FORMAT-03). */
const NANOHOST_OBJECT_BLOB_MAX_BYTES = 262_144;

const ControlNanoHostObjectBlobSchema = z
  .object({
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    byteLength: z.number().int().min(1).max(NANOHOST_OBJECT_BLOB_MAX_BYTES),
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

/** Closed mutation union for the durable NanoHost desired-object store (R4). */
export const ControlNanoHostDesiredObjectsInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('upsert'),
      targetId: z.string().min(1),
      object: HostDesiredObjectSchema,
      settlementMeta: z.record(z.string(), z.unknown()).nullable().optional(),
      blob: ControlNanoHostObjectBlobSchema.optional(),
      observedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('advance-want'),
      targetId: z.string().min(1),
      objectId: z.string().min(1),
      want: HostObjectWantSchema,
      settledAt: z.string().min(1).optional(),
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

/** Closed result union for durable NanoHost desired-object mutations. */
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
]);
export type ControlNanoHostDesiredObjectsResult = z.infer<
  typeof ControlNanoHostDesiredObjectsResultSchema
>;

/** Closed wire refusal schema carried over the control-store worker boundary. */
export const ControlNanoHostDesiredObjectsRefusalSchema = z
  .object({
    operation: z.literal('desired-objects'),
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

function decodeStoredRow(
  row: typeof nanohostDesiredObjects.$inferSelect
): StoredNanoHostDesiredObject {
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
      `NanoHost desired object count (${objects.length}) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS}).`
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
      `NanoHost desired snapshot size (${probeBytes} bytes) exceeds the single-snapshot bound (${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes).`
    );
  }
}

/** Reads the durable active desired set for one target from SQLite (R4). */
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
    .from(nanohostDesiredRevisions)
    .where(eq(nanohostDesiredRevisions.targetId, targetId))
    .get();
  const rows = orm
    .select()
    .from(nanohostDesiredObjects)
    .where(
      and(eq(nanohostDesiredObjects.targetId, targetId), isNull(nanohostDesiredObjects.forgottenAt))
    )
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

/** Reads one durable desired object record by exact primary key, including forgotten history. */
export function readNanoHostDesiredObject(
  sqlite: Database.Database,
  targetId: string,
  objectId: string
): StoredNanoHostDesiredObject | null {
  const orm = drizzle(sqlite);
  const row = orm
    .select()
    .from(nanohostDesiredObjects)
    .where(
      and(
        eq(nanohostDesiredObjects.targetId, targetId),
        eq(nanohostDesiredObjects.objectId, objectId)
      )
    )
    .get();
  return row ? decodeStoredRow(row) : null;
}

/** Reads and verifies one durable content-addressed object blob (FORMAT-03, R4). */
export function readNanoHostObjectBlob(
  sqlite: Database.Database,
  digest: string
): { readonly digest: string; readonly byteLength: number; readonly body: Buffer } | null {
  const orm = drizzle(sqlite);
  const row = orm
    .select()
    .from(nanohostObjectBlobs)
    .where(eq(nanohostObjectBlobs.digest, digest))
    .get();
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

/** Durable NanoHost native-table snapshot used by boot re-derivation (R4). */
export interface NanoHostDurableReconcileSnapshot {
  readonly sandboxes: readonly {
    readonly sandboxRuntimeId: string;
    readonly originPhysicalEpoch: string;
    readonly sandboxBindingRef: string;
    readonly sandboxIntegrationBindingRef: string;
    readonly imageDigest: string;
    readonly lifecycleState: string;
    readonly firstSendState: string | null;
    readonly createRequestId: string | null;
    readonly stopRequestId: string | null;
    readonly attemptId: string | null;
    readonly packageSnapshotId: string | null;
    readonly backendSessionId: string | null;
    readonly storageRef: string | null;
    readonly attachmentGeneration: number | null;
    readonly layoutDigest: string | null;
    readonly scopeDigest: string | null;
    readonly targetsJson: string | null;
  }[];
  readonly settledImageRequestIds: readonly string[];
}

/** Reads durable Sandbox runtime records and settled image request IDs for boot re-derivation (R4). */
export function readNanoHostDurableReconcileSnapshot(
  sqlite: Database.Database,
  targetId: string
): NanoHostDurableReconcileSnapshot {
  const orm = drizzle(sqlite);
  const sandboxes = orm.all<NanoHostDurableReconcileSnapshot['sandboxes'][number]>(sql`
    SELECT
      r.sandbox_runtime_id AS sandboxRuntimeId,
      r.origin_physical_epoch AS originPhysicalEpoch,
      r.sandbox_binding_ref AS sandboxBindingRef,
      r.sandbox_integration_binding_ref AS sandboxIntegrationBindingRef,
      r.image_digest AS imageDigest,
      r.lifecycle_state AS lifecycleState,
      r.first_send_state AS firstSendState,
      r.create_request_id AS createRequestId,
      r.stop_request_id AS stopRequestId,
      (
        SELECT s.attempt_id FROM worker_backend_sessions s
        WHERE s.sandbox_binding_ref = r.sandbox_binding_ref
        ORDER BY s.created_at ASC LIMIT 1
      ) AS attemptId,
      (
        SELECT s.package_snapshot_id FROM worker_backend_sessions s
        WHERE s.sandbox_binding_ref = r.sandbox_binding_ref
        ORDER BY s.created_at ASC LIMIT 1
      ) AS packageSnapshotId,
      (
        SELECT s.backend_session_id FROM worker_backend_sessions s
        WHERE s.sandbox_binding_ref = r.sandbox_binding_ref
        ORDER BY s.created_at ASC LIMIT 1
      ) AS backendSessionId,
      b.storage_ref AS storageRef,
      b.attachment_generation AS attachmentGeneration,
      b.layout_digest AS layoutDigest,
      b.scope_digest AS scopeDigest,
      b.targets_json AS targetsJson
    FROM sandbox_runtime_records r
    LEFT JOIN worker_storage_bindings b
      ON b.current_sandbox_binding_ref = r.sandbox_binding_ref
    WHERE r.runtime_target_id = ${targetId}
  `);
  const settledRows = orm.all<{ requestId: string }>(
    sql`SELECT request_id AS requestId FROM worker_image_settlements`
  );
  return {
    sandboxes,
    settledImageRequestIds: settledRows.map((row) => row.requestId),
  };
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
  blob: z.infer<typeof ControlNanoHostObjectBlobSchema>,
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
    .select({ digest: nanohostObjectBlobs.digest })
    .from(nanohostObjectBlobs)
    .where(eq(nanohostObjectBlobs.digest, blob.digest))
    .get();
  if (existing) return;
  orm
    .insert(nanohostObjectBlobs)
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
    .select({ specJson: nanohostDesiredObjects.specJson })
    .from(nanohostDesiredObjects)
    .where(isNull(nanohostDesiredObjects.forgottenAt))
    .all();
  const referenced = new Set<string>();
  for (const row of activeRows) {
    const spec = JSON.parse(row.specJson) as Record<string, unknown>;
    if (typeof spec.dockerfileDigest === 'string') referenced.add(spec.dockerfileDigest);
  }
  const stored = orm.select({ digest: nanohostObjectBlobs.digest }).from(nanohostObjectBlobs).all();
  for (const blob of stored) {
    if (!referenced.has(blob.digest)) {
      orm.delete(nanohostObjectBlobs).where(eq(nanohostObjectBlobs.digest, blob.digest)).run();
    }
  }
}

function ensureRevisionRow(
  orm: ReturnType<typeof drizzle>,
  targetId: string,
  observedAt: string
): typeof nanohostDesiredRevisions.$inferSelect {
  const existing = orm
    .select()
    .from(nanohostDesiredRevisions)
    .where(eq(nanohostDesiredRevisions.targetId, targetId))
    .get();
  if (existing) return existing;
  orm
    .insert(nanohostDesiredRevisions)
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

/** Applies one atomic durable mutation to Core's desired-object set inside the writer transaction. */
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
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    const specJson = canonicalJsonText(input.object.spec);
    const specDigest = sha256CanonicalJson(input.object.spec);
    if (input.blob) {
      storeVerifiedObjectBlob(orm, input.blob, input.observedAt);
    }
    const existing = orm
      .select()
      .from(nanohostDesiredObjects)
      .where(
        and(
          eq(nanohostDesiredObjects.targetId, input.targetId),
          eq(nanohostDesiredObjects.objectId, input.object.id)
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
      const nextMetaJson = mergeSettlementMeta(existing.settlementMetaJson, input.settlementMeta);
      const wantAdvances =
        HOST_OBJECT_WANT_ORDER[input.object.want] > HOST_OBJECT_WANT_ORDER[existing.want];
      const metaChanged = nextMetaJson !== existing.settlementMetaJson;
      if (wantAdvances || metaChanged) {
        const nextRevision = wantAdvances ? revRow.revision + 1 : revRow.revision;
        if (wantAdvances) {
          orm
            .update(nanohostDesiredRevisions)
            .set({ revision: nextRevision, updatedAt: input.observedAt })
            .where(eq(nanohostDesiredRevisions.targetId, input.targetId))
            .run();
        }
        orm
          .update(nanohostDesiredObjects)
          .set({
            want: wantAdvances ? input.object.want : existing.want,
            desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
            settlementMetaJson: nextMetaJson,
            updatedAt: input.observedAt,
          })
          .where(
            and(
              eq(nanohostDesiredObjects.targetId, input.targetId),
              eq(nanohostDesiredObjects.objectId, input.object.id)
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
      .update(nanohostDesiredRevisions)
      .set({ revision: nextRevision, updatedAt: input.observedAt })
      .where(eq(nanohostDesiredRevisions.targetId, input.targetId))
      .run();
    orm
      .insert(nanohostDesiredObjects)
      .values({
        targetId: input.targetId,
        objectId: input.object.id,
        kind: input.object.kind,
        want: input.object.want,
        specJson,
        specDigest,
        desiredRevision: nextRevision,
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
      .from(nanohostDesiredObjects)
      .where(
        and(
          eq(nanohostDesiredObjects.targetId, input.targetId),
          eq(nanohostDesiredObjects.objectId, input.objectId)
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
    const settledAt = existing.settledAt ?? input.settledAt ?? null;
    const nextMetaJson = mergeSettlementMeta(
      existing.settlementMetaJson,
      input.settlementMetaPatch
    );
    if (
      !wantAdvances &&
      settledAt === existing.settledAt &&
      nextMetaJson === existing.settlementMetaJson
    ) {
      return {
        kind: 'advance-want',
        revision: revRow.revision,
        record: decodeStoredRow(existing),
      };
    }
    const nextRevision = wantAdvances ? revRow.revision + 1 : revRow.revision;
    if (wantAdvances) {
      orm
        .update(nanohostDesiredRevisions)
        .set({ revision: nextRevision, updatedAt: input.observedAt })
        .where(eq(nanohostDesiredRevisions.targetId, input.targetId))
        .run();
    }
    orm
      .update(nanohostDesiredObjects)
      .set({
        want: wantAdvances ? input.want : existing.want,
        desiredRevision: wantAdvances ? nextRevision : existing.desiredRevision,
        settledAt,
        settlementMetaJson: nextMetaJson,
        updatedAt: input.observedAt,
      })
      .where(
        and(
          eq(nanohostDesiredObjects.targetId, input.targetId),
          eq(nanohostDesiredObjects.objectId, input.objectId)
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
    .from(nanohostDesiredObjects)
    .where(
      and(
        eq(nanohostDesiredObjects.targetId, input.targetId),
        isNull(nanohostDesiredObjects.forgottenAt)
      )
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
    const changed =
      row.lastStatusJson !== statusJson ||
      row.lastObservedEpoch !== inventory.session.physicalEpoch ||
      row.lastObservedAttempt !== attempt;
    if (changed) {
      orm
        .update(nanohostDesiredObjects)
        .set({
          lastObservedEpoch: inventory.session.physicalEpoch,
          lastObservedSeq: inventory.seq,
          lastObservedAttempt: attempt,
          lastStatusJson: statusJson,
          updatedAt: input.observedAt,
        })
        .where(
          and(
            eq(nanohostDesiredObjects.targetId, input.targetId),
            eq(nanohostDesiredObjects.objectId, status.id)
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
  let closedAnyTombstone = false;
  for (const row of activeRows) {
    if (
      row.want === 'forget' &&
      row.desiredRevision <= inventory.appliedRevision &&
      !reportedById.has(row.objectId)
    ) {
      orm
        .update(nanohostDesiredObjects)
        .set({ forgottenAt: input.observedAt, updatedAt: input.observedAt })
        .where(
          and(
            eq(nanohostDesiredObjects.targetId, input.targetId),
            eq(nanohostDesiredObjects.objectId, row.objectId)
          )
        )
        .run();
      closedAnyTombstone = true;
    }
  }
  if (closedAnyTombstone) {
    pruneUnreferencedObjectBlobs(orm);
  }

  orm
    .update(nanohostDesiredRevisions)
    .set({
      lastSyncEpoch: inventory.session.physicalEpoch,
      lastSyncGeneration: inventory.session.connectionGeneration,
      lastSyncSeq: inventory.seq,
      lastSyncDigest: syncDigest,
      updatedAt: input.observedAt,
    })
    .where(eq(nanohostDesiredRevisions.targetId, input.targetId))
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
