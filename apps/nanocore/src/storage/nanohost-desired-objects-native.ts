import { canonicalJsonText, compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  HOST_OBJECT_WANT_ORDER,
  type HostDesiredObject,
  HostDesiredObjectSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  HostObjectWantSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { assertControlProductWriter } from './control-product-writer.js';
import {
  nanohostDesiredObjects,
  nanohostDesiredRevisions,
} from './nanohost-desired-objects-schema.js';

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
    const revRow = ensureRevisionRow(orm, input.targetId, input.observedAt);
    const specJson = canonicalJsonText(input.object.spec);
    const specDigest = sha256CanonicalJson(input.object.spec);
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
      if (HOST_OBJECT_WANT_ORDER[input.object.want] > HOST_OBJECT_WANT_ORDER[existing.want]) {
        const nextRevision = revRow.revision + 1;
        orm
          .update(nanohostDesiredRevisions)
          .set({ revision: nextRevision, updatedAt: input.observedAt })
          .where(eq(nanohostDesiredRevisions.targetId, input.targetId))
          .run();
        orm
          .update(nanohostDesiredObjects)
          .set({
            want: input.object.want,
            desiredRevision: nextRevision,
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
    if (!wantAdvances && settledAt === existing.settledAt) {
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
    if (row.kind !== status.kind) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
      );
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
    }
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
