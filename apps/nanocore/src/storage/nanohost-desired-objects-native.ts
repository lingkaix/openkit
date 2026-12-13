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

/** Synchronous in-transaction Core obligation re-read and receipt settlement hooks for `apply-sync`. */
export interface HostDesiredSyncObligationHooks {
  hasOpenIdleDeleteObligation(deleteRequestId: string): boolean;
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
  admitSandboxAllocation?(input: {
    readonly targetId: string;
    readonly spec: z.output<typeof HostSandboxObjectSpecSchema>;
    readonly observedAt: string;
  }): { readonly executionId: string; readonly stepId: string };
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
] as const;

function mergeSettlementMeta(
  existingJson: string | null,
  patch: Record<string, unknown> | null | undefined
): string | null {
  if (!patch) return existingJson;
  const base = existingJson ? (JSON.parse(existingJson) as Record<string, unknown>) : {};
  for (const key of IMMUTABLE_SETTLEMENT_META_KEYS) {
    if (
      base[key] !== undefined &&
      patch[key] !== undefined &&
      canonicalJsonText(base[key]) !== canonicalJsonText(patch[key])
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Desired object original operation identity (${key}) is immutable and cannot be rewritten.`
      );
    }
  }
  if (base.idleDeleteReceiptRequired === true && patch.idleDeleteReceiptRequired === false) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      'Desired object idleDeleteReceiptRequired obligation cannot be cleared.'
    );
  }
  if (base.retirementInspection === true && patch.retirementInspection === false) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      'Desired object retirementInspection obligation cannot be cleared.'
    );
  }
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
    if (input.object.kind === 'sandbox') {
      const parsedSandboxSpec = HostSandboxObjectSpecSchema.safeParse(input.object.spec);
      if (!parsedSandboxSpec.success) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Sandbox desired object ${input.object.id} has an invalid Sandbox spec.`
        );
      }
      assertSandboxObjectIdentity(input.object.id, parsedSandboxSpec.data);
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
  // settlements BEFORE any SQLite write so a rejected Sync leaves zero durable trace.
  const dischargedIds = new Set<string>();
  const preparedSettlements: Array<{ readonly objectId: string; readonly commit: () => boolean }> =
    [];

  for (const status of inventory.objects) {
    const row = activeById.get(status.id);
    if (!row) continue;
    if (row.kind !== status.kind) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Host inventory kind ${status.kind} disagrees with Core desired object ${status.id} (${row.kind}).`
      );
    }
    if (status.phase === 'absent') {
      if (row.want === 'run') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Host reported absent for desired object ${row.objectId} whose want is still run.`
        );
      }
      if (status.proof.kind === 'never_started') {
        if (row.everContacted === 1) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Host cannot report never_started for object ${row.objectId} after contact was observed.`
          );
        }
        if (row.originEpochId !== null && row.originEpochId !== inventory.session.physicalEpoch) {
          throw new NanoHostDesiredObjectsRefusal(
            'nanohost_object_protocol_fault',
            `Host on Epoch ${inventory.session.physicalEpoch} cannot prove never_started for prior-Epoch object ${row.objectId}.`
          );
        }
      }
    }

    const meta = row.settlementMetaJson
      ? (JSON.parse(row.settlementMetaJson) as Record<string, unknown>)
      : null;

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
            throw new NanoHostDesiredObjectsRefusal(
              'nanohost_object_protocol_fault',
              `Host Sandbox ${row.objectId} with an open idle-delete stop obligation cannot discharge with never_started.`
            );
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
          dischargedIds.add(row.objectId);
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
      } else if (status.phase === 'unknown' || status.phase === 'absent') {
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

  // Determine newly discharged objects and tombstones to close so all membership/want changes
  // coalesce into ONE revision bump inside this single core.sqlite transaction.
  const newlyDischargedIds = new Set<string>();
  for (const objectId of dischargedIds) {
    const row = activeById.get(objectId);
    if (row && row.want !== 'forget') {
      newlyDischargedIds.add(objectId);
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
  const nextRevision =
    newlyDischargedIds.size > 0 || tombstonesToClose.length > 0
      ? revRow.revision + 1
      : revRow.revision;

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
    const isNewlyDischarged = newlyDischargedIds.has(status.id);
    const isDischarged = dischargedIds.has(status.id);
    const nextWant = isNewlyDischarged ? 'forget' : row.want;
    const nextDesiredRevision = isNewlyDischarged ? nextRevision : row.desiredRevision;
    const nextSettledAt = isDischarged ? (row.settledAt ?? input.observedAt) : row.settledAt;
    const wasSettled = row.settledAt !== null;
    const changed =
      row.lastStatusJson !== statusJson ||
      row.lastObservedEpoch !== inventory.session.physicalEpoch ||
      row.lastObservedAttempt !== attempt ||
      row.everContacted !== nextEverContacted ||
      nextWant !== row.want ||
      nextDesiredRevision !== row.desiredRevision ||
      nextSettledAt !== row.settledAt;
    if (changed) {
      orm
        .update(hostDesiredObjects)
        .set({
          want: nextWant,
          desiredRevision: nextDesiredRevision,
          everContacted: nextEverContacted,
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
    }
    const updatedRecord = readNanoHostDesiredObject(sqlite, input.targetId, status.id)!;
    if (changed || !wasSettled) {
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
  }
  if (tombstonesToClose.length > 0) {
    pruneUnreferencedObjectBlobs(orm);
  }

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
    coreSettledObjectIds,
  };
}
