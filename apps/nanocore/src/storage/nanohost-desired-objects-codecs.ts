import { SandboxStoppedWriterObservationSchema } from '@openkit/protocol';
import {
  HostDesiredObjectSchema,
  HostObjectInventorySchema,
  HostObjectStatusSchema,
  HostObjectWantSchema,
  HostSandboxObjectSpecSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';

/** Maximum durable build-input blob length persisted in `host_object_blobs` (FORMAT-03). */
export const HOST_OBJECT_BLOB_MAX_BYTES = 262_144;

/** External callers may only admit (`run`) or withdraw (`absent`); `forget` is owner-internal only. */
export const HostExternalDesiredWantSchema = z.enum(['run', 'absent']);
export type HostExternalDesiredWant = z.infer<typeof HostExternalDesiredWantSchema>;

const ExternalHostDesiredObjectSchema = HostDesiredObjectSchema.refine(
  (object) => object.want !== 'forget',
  { message: 'Public desired-object upsert cannot set want to forget.' }
);

export const ControlHostObjectBlobSchema = z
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
    })
    .strict(),
  z
    .object({
      kind: z.literal('admit-sandbox-allocation'),
      targetId: z.string().min(1),
      spec: HostSandboxObjectSpecSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('apply-sync'),
      targetId: z.string().min(1),
      inventory: HostObjectInventorySchema,
      observer: ControlHostSyncObserverSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('withdraw-core-sandbox-allocation'),
      targetId: z.string().min(1),
      createRequestId: z.string().min(1),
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
      lastSync: z
        .object({
          epoch: z.string().min(1),
          generation: z.number().int().nonnegative(),
          seq: z.number().int().nonnegative(),
          digest: z.string().min(1),
        })
        .strict(),
      coreSettledObjectIds: z.array(z.string().min(1)),
      exactCursorReplay: z.boolean().optional(),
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

/** Last accepted Host Sync coordinates for one target (`host_desired_revisions`, FORMAT-01). */
export interface StoredHostDesiredSyncCoordinates {
  readonly epoch: string | null;
  readonly generation: number | null;
  readonly seq: number | null;
  readonly digest: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pure check whether a stored Sandbox desired-object record already retains an exact `exact_stop`
 * proof covering `request` (including post-failure retained exact stop per RB14).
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
