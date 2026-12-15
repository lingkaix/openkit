import {
  ArtifactIdSchema,
  isEntityId,
  SandboxPhysicalStopResultSchema,
  SandboxStoppedWriterObservationSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  type HostDesiredObject,
  HostDesiredObjectSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  HostObjectWantSchema,
  HostSandboxObjectSpecSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import type {
  hostDesiredObjects,
  hostDesiredRevisions,
  hostNativeHandoffOutbox,
  hostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

/** Maximum durable build-input blob length persisted in `host_object_blobs` (FORMAT-03). */
export const HOST_OBJECT_BLOB_MAX_BYTES = 262_144;

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const HEX_REQUEST_ID_RE = /^[0-9a-f]{64}$/;
const Sha256DigestSchema = z.string().regex(SHA256_DIGEST_RE);
const HexRequestIdSchema = z.string().regex(HEX_REQUEST_ID_RE);
const PositiveSafeIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const NonNegativeSafeIntSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** External callers may only admit (`run`) or withdraw (`absent`); `forget` is owner-internal only. */
export const HostExternalDesiredWantSchema = z.enum(['run', 'absent']);
export type HostExternalDesiredWant = z.infer<typeof HostExternalDesiredWantSchema>;

const ExternalHostDesiredObjectSchema = HostDesiredObjectSchema.refine(
  (object) => object.want !== 'forget',
  { message: 'Public desired-object upsert cannot set want to forget.' }
);

export const ControlHostObjectBlobSchema = z
  .object({
    digest: Sha256DigestSchema,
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
    contactLevel: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    /** S1: true iff `contactLevel === 2` ("Host reported"). */
    hostReported: z.boolean(),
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
      advanceRequestId: z.string().min(1),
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

/** Strictly decoded FORMAT-01 `host_desired_revisions` row (all-or-none 5-tuple). */
export interface ParsedHostDesiredRevisionRow {
  readonly exists: boolean;
  readonly revision: number;
  readonly lastSync: {
    readonly epoch: string;
    readonly generation: number;
    readonly seq: number;
    readonly digest: string;
    readonly sentRevision: number;
  } | null;
}

/** Strict 7-field authoritative Ready pin (A-3). */
export interface ParsedAuthoritativeReadyPin {
  readonly deploymentId: string;
  readonly identityId: string;
  readonly targetId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly receiptStoreId: string;
  readonly connectionId: string;
}

export interface StoredExecutionStepRef {
  readonly executionId: string;
  readonly stepId: string;
}

export interface StoredRefusedEvidenceEntry {
  readonly seq: number;
  readonly epoch: string;
  readonly reason: string;
}

export interface StoredExactStopProof {
  readonly kind: 'exact_stop';
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly originPhysicalEpoch: string;
  readonly observingPhysicalEpoch: string;
  readonly writerObservation: Readonly<Record<string, unknown>>;
  readonly resourceSummary: Readonly<Record<string, unknown>> | null;
}

export interface StoredWriterHoldSnapshot {
  readonly storageRef: string;
  readonly revision: number;
  readonly attachmentGeneration: number;
  readonly sandboxBindingRef: string;
  readonly targetId: string;
  readonly deploymentId: string;
  readonly physicalEpoch: string;
  readonly connectionGeneration: number;
  readonly scopeDigest: string;
  readonly layoutDigest: string;
  readonly targets: ReadonlyArray<{ readonly target: string; readonly volumeRef: string }>;
}

export interface StoredStagedExportMeta {
  readonly stagingPath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly relativePath: string | null;
  readonly slot: string | null;
}

export interface StoredStagedCollectMeta {
  readonly stagingPath: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly head: { readonly tree: string; readonly manifest: string } | null;
  readonly previousHead: { readonly tree: string; readonly manifest: string } | null;
  readonly acceptedBase: { readonly tree: string; readonly manifest: string } | null;
  readonly unstable: boolean | null;
}

interface StoredSentRevisionsCommon {
  readonly runSentRevision: number | null;
  readonly absentSentRevision: number | null;
  readonly forgetSentRevision: number | null;
  readonly refusedEvidence: readonly StoredRefusedEvidenceEntry[];
}

/** Closed per-kind `settlement_meta_json` schema (FORMAT-02, B-R1, B-R3). Zero mirrored state. */
export type StoredSettlementMeta =
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'image-unprepared';
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'image-prepared';
      readonly operation: 'image.acquire' | 'image.build';
      readonly authoredArtifactId: string;
      readonly authoredArtifactVersion: 1;
      readonly authoredContentDigest: string;
      readonly inputDigest: string;
      readonly originalExecutionRef: StoredExecutionStepRef | null;
      readonly requiresNativeImageHandoff: boolean;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'sandbox';
      readonly originalExecutionRef: StoredExecutionStepRef | null;
      readonly attemptId: string | null;
      readonly createRequestId: string | null;
      readonly stopMode: 'live' | 'idle' | null;
      readonly idleDeleteReceiptRequired: boolean;
      readonly bridgeCloseObligationRegistered: boolean;
      readonly deleteObligationRegistered: boolean;
      readonly retainedExactStopProof: StoredExactStopProof | null;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'storage';
      readonly retirementInspection: boolean;
      readonly writerHold: StoredWriterHoldSnapshot | null;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'transfer';
      readonly stagedExport: StoredStagedExportMeta | null;
      readonly stagedCollect: StoredStagedCollectMeta | null;
    });

/** Closed withdrawal metadata patch for `advance-want('absent')` on Sandbox rows. */
export interface ParsedSandboxWithdrawPatch {
  readonly stopMode: 'live' | 'idle' | null;
  readonly idleDeleteReceiptRequired: boolean | null;
  readonly bridgeCloseObligationRegistered: boolean | null;
  readonly deleteObligationRegistered: boolean | null;
}

/** Closed transfer staging patch for `advance-want('run')` on Transfer rows. */
export type ParsedTransferStagePatch =
  | { readonly kind: 'export'; readonly stagedExport: StoredStagedExportMeta }
  | { readonly kind: 'collect'; readonly stagedCollect: StoredStagedCollectMeta };

/** Strictly decoded `host_desired_objects` row (FORMAT-02). */
export interface ParsedStoredDesiredObjectRow {
  readonly record: StoredNanoHostDesiredObject;
  readonly meta: StoredSettlementMeta;
  readonly object: HostDesiredObject;
}

/** Strictly decoded `host_native_handoff_outbox` projection for `image-prepared` (bound or unbound pair). */
export type ParsedOutboxImagePreparedProjection =
  | {
      readonly handoffKind: 'image-prepared';
      readonly operation: 'image.acquire';
      readonly authoredArtifactId: string;
      readonly authoredArtifactVersion: 1;
      readonly authoredContentDigest: string;
      readonly inputDigest: string;
      readonly requestId: string;
      readonly resultDigest: string;
      readonly originalExecutionRef: StoredExecutionStepRef;
      readonly acquisitionDecisionDigest: string;
    }
  | {
      readonly handoffKind: 'image-prepared';
      readonly operation: 'image.acquire' | 'image.build';
      readonly authoredArtifactId: string;
      readonly authoredArtifactVersion: 1;
      readonly authoredContentDigest: string;
      readonly inputDigest: string;
      readonly requestId: string;
      readonly resultDigest: string;
      readonly originalExecutionRef: null;
      readonly acquisitionDecisionDigest: null;
    };

/** Strictly decoded `host_native_handoff_outbox` row (B-R1). */
export type ParsedOutboxProjection =
  | ParsedOutboxImagePreparedProjection
  | {
      readonly handoffKind: 'sandbox-runtime';
      readonly deleteRequestId: string;
      readonly receiptResult: Readonly<Record<string, unknown>>;
      readonly observer: {
        readonly targetId: string;
        readonly identityId: string;
        readonly deploymentId: string;
        readonly physicalEpoch: string;
        readonly connectionGeneration: number;
        readonly receiptStoreId: string;
      } | null;
    }
  | {
      readonly handoffKind: 'storage-binding';
      readonly originalKey: string;
      readonly resultDigest: string;
      readonly writerHold: StoredWriterHoldSnapshot | null;
      readonly observed: Readonly<Record<string, unknown>> | null;
    };

export interface ParsedStoredOutboxRow {
  readonly handoffId: string;
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
  readonly originalKey: string;
  readonly resultDigest: string;
  readonly projection: ParsedOutboxProjection;
  readonly rawProjection: Readonly<Record<string, unknown>>;
  readonly state: 'pending' | 'completed';
  readonly createdAt: string;
  readonly completedAt: string | null;
}

const ExecutionStepRefSchema = z
  .object({
    executionId: z.string().min(1),
    stepId: z.string().min(1),
  })
  .strict();

const RefusedEvidenceEntrySchema = z
  .object({
    seq: PositiveSafeIntSchema,
    epoch: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();

const SentRevisionsRawShape = {
  runSentRevision: PositiveSafeIntSchema.nullable().optional(),
  absentSentRevision: PositiveSafeIntSchema.nullable().optional(),
  forgetSentRevision: PositiveSafeIntSchema.nullable().optional(),
  refusedEvidence: z.array(RefusedEvidenceEntrySchema).optional(),
};

const StoredSentRevisionsShape = {
  runSentRevision: PositiveSafeIntSchema.nullable(),
  absentSentRevision: PositiveSafeIntSchema.nullable(),
  forgetSentRevision: PositiveSafeIntSchema.nullable(),
  refusedEvidence: z.array(RefusedEvidenceEntrySchema),
};

const AuthoritativeReadyPinSchema = z
  .object({
    deploymentId: z.string().min(1),
    identityId: z.string().min(1),
    targetId: z.string().min(1),
    physicalEpoch: z.string().min(1),
    connectionGeneration: PositiveSafeIntSchema,
    receiptStoreId: z.string().min(1),
    connectionId: z.string().min(1),
  })
  .strict();

const ReconcileOutboxInputSchema = z
  .object({
    kind: z.enum(['__internal-pump-native-handoff-outbox', 'pump']).optional(),
    targetId: z.string().min(1),
    objectId: z.string().min(1),
    handoffKind: z.enum(['image-prepared', 'sandbox-runtime', 'storage-binding']),
  })
  .strict();

const ExactStopProofRawSchema = z
  .object({
    kind: z.literal('exact_stop'),
    incarnationId: z.string().min(1),
    sandboxId: z.string().min(1),
    originPhysicalEpoch: z.string().min(1),
    observingPhysicalEpoch: z.string().min(1),
    writerObservation: z.record(z.string(), z.unknown()),
    resourceSummary: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict();

const StoredExactStopProofSchema = z
  .object({
    kind: z.literal('exact_stop'),
    incarnationId: z.string().min(1),
    sandboxId: z.string().min(1),
    originPhysicalEpoch: z.string().min(1),
    observingPhysicalEpoch: z.string().min(1),
    writerObservation: z.record(z.string(), z.unknown()),
    resourceSummary: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();

const WriterHoldSnapshotSchema = z
  .object({
    storageRef: z.string().min(1),
    revision: NonNegativeSafeIntSchema,
    attachmentGeneration: PositiveSafeIntSchema,
    sandboxBindingRef: z.string().min(1),
    targetId: z.string().min(1),
    deploymentId: z.string().min(1),
    physicalEpoch: z.string().min(1),
    connectionGeneration: PositiveSafeIntSchema,
    scopeDigest: z.string().min(1),
    layoutDigest: z.string().min(1),
    targets: z.array(
      z
        .object({
          target: z.string().min(1),
          volumeRef: z.string().min(1),
        })
        .strict()
    ),
  })
  .strict();

const CollectHeadSchema = z
  .object({
    tree: z.string().min(1),
    manifest: z.string().min(1),
  })
  .strict();

const StagedExportRawSchema = z
  .object({
    stagingPath: z.string().min(1),
    byteLength: NonNegativeSafeIntSchema,
    sha256: Sha256DigestSchema,
    relativePath: z.string().min(1).nullable().optional(),
    slot: z.string().min(1).nullable().optional(),
  })
  .strict();

const StoredStagedExportSchema = z
  .object({
    stagingPath: z.string().min(1),
    byteLength: NonNegativeSafeIntSchema,
    sha256: Sha256DigestSchema,
    relativePath: z.string().min(1).nullable(),
    slot: z.string().min(1).nullable(),
  })
  .strict();

const StagedCollectRawSchema = z
  .object({
    stagingPath: z.string().min(1),
    byteLength: NonNegativeSafeIntSchema,
    sha256: Sha256DigestSchema,
    head: CollectHeadSchema.nullable().optional(),
    previousHead: CollectHeadSchema.nullable().optional(),
    acceptedBase: CollectHeadSchema.nullable().optional(),
    unstable: z.boolean().nullable().optional(),
  })
  .strict();

const StoredStagedCollectSchema = z
  .object({
    stagingPath: z.string().min(1),
    byteLength: NonNegativeSafeIntSchema,
    sha256: Sha256DigestSchema,
    head: CollectHeadSchema.nullable(),
    previousHead: CollectHeadSchema.nullable(),
    acceptedBase: CollectHeadSchema.nullable(),
    unstable: z.boolean().nullable(),
  })
  .strict();

const ImageUnpreparedMetaRawSchema = z.object({ ...SentRevisionsRawShape }).strict();
const StoredImageUnpreparedMetaSchema = z.object({ ...StoredSentRevisionsShape }).strict();

const ImagePreparedMetaRawSchema = z
  .object({
    operation: z.enum(['image.acquire', 'image.build']),
    authoredArtifactId: ArtifactIdSchema,
    authoredArtifactVersion: z.literal(1),
    authoredContentDigest: Sha256DigestSchema,
    inputDigest: Sha256DigestSchema,
    originalExecutionRef: ExecutionStepRefSchema.nullable().optional(),
    requiresNativeImageHandoff: z.boolean().optional(),
    ...SentRevisionsRawShape,
  })
  .strict();

const StoredImagePreparedMetaSchema = z
  .object({
    operation: z.enum(['image.acquire', 'image.build']),
    authoredArtifactId: ArtifactIdSchema,
    authoredArtifactVersion: z.literal(1),
    authoredContentDigest: Sha256DigestSchema,
    inputDigest: Sha256DigestSchema,
    originalExecutionRef: ExecutionStepRefSchema.nullable(),
    requiresNativeImageHandoff: z.boolean(),
    ...StoredSentRevisionsShape,
  })
  .strict();

const SandboxMetaRawSchema = z
  .object({
    originalExecutionRef: ExecutionStepRefSchema.nullable().optional(),
    attemptId: z.string().min(1).nullable().optional(),
    createRequestId: z.string().min(1).nullable().optional(),
    stopMode: z.enum(['live', 'idle']).nullable().optional(),
    idleDeleteReceiptRequired: z.boolean().optional(),
    bridgeCloseObligationRegistered: z.boolean().optional(),
    deleteObligationRegistered: z.boolean().optional(),
    retainedExactStopProof: ExactStopProofRawSchema.nullable().optional(),
    ...SentRevisionsRawShape,
  })
  .strict();

const StoredSandboxMetaSchema = z
  .object({
    originalExecutionRef: ExecutionStepRefSchema.nullable(),
    attemptId: z.string().min(1).nullable(),
    createRequestId: z.string().min(1).nullable(),
    stopMode: z.enum(['live', 'idle']).nullable(),
    idleDeleteReceiptRequired: z.boolean(),
    bridgeCloseObligationRegistered: z.boolean(),
    deleteObligationRegistered: z.boolean(),
    retainedExactStopProof: StoredExactStopProofSchema.nullable(),
    ...StoredSentRevisionsShape,
  })
  .strict();

const StorageMetaRawSchema = z
  .object({
    retirementInspection: z.boolean().optional(),
    writerHold: WriterHoldSnapshotSchema.nullable().optional(),
    ...SentRevisionsRawShape,
  })
  .strict();

const StoredStorageMetaSchema = z
  .object({
    retirementInspection: z.boolean(),
    writerHold: WriterHoldSnapshotSchema.nullable(),
    ...StoredSentRevisionsShape,
  })
  .strict();

const TransferMetaRawSchema = z
  .object({
    stagedExport: StagedExportRawSchema.nullable().optional(),
    stagedCollect: StagedCollectRawSchema.nullable().optional(),
    ...SentRevisionsRawShape,
  })
  .strict();

const StoredTransferMetaSchema = z
  .object({
    stagedExport: StoredStagedExportSchema.nullable(),
    stagedCollect: StoredStagedCollectSchema.nullable(),
    ...StoredSentRevisionsShape,
  })
  .strict();

const SandboxWithdrawPatchRawSchema = z
  .object({
    stopMode: z.enum(['live', 'idle']).nullable().optional(),
    idleDeleteReceiptRequired: z.boolean().optional(),
    bridgeCloseObligationRegistered: z.boolean().optional(),
    deleteObligationRegistered: z.boolean().optional(),
  })
  .strict();

const IdleDeleteExactStopResultSchema = SandboxPhysicalStopResultSchema.options[1].extend({
  proofKind: z.literal('exact'),
});

const OutboxImagePreparedBaseShape = {
  authoredArtifactId: ArtifactIdSchema,
  authoredArtifactVersion: z.literal(1),
  authoredContentDigest: Sha256DigestSchema,
  inputDigest: Sha256DigestSchema,
  requestId: HexRequestIdSchema,
  resultDigest: z.union([Sha256DigestSchema, z.literal('failure:effect_failed')]),
};

/**
 * Closed stored-row schema for `host_native_handoff_outbox.projection_json` (`image-prepared`).
 * Committed digest field for Native comparison: `resultDigest` (`sha256:...` | `'failure:effect_failed'`).
 * `originalExecutionRef` and `acquisitionDecisionDigest` are one required pair: both non-null (bound `image.acquire`) or both `null` (unbound).
 */
export const OutboxImagePreparedProjectionSchema = z.union([
  z
    .object({
      operation: z.literal('image.acquire'),
      ...OutboxImagePreparedBaseShape,
      originalExecutionRef: ExecutionStepRefSchema,
      acquisitionDecisionDigest: z.string().min(1),
    })
    .strict(),
  z
    .object({
      operation: z.enum(['image.acquire', 'image.build']),
      ...OutboxImagePreparedBaseShape,
      originalExecutionRef: z.null(),
      acquisitionDecisionDigest: z.null(),
    })
    .strict(),
]);
export type OutboxImagePreparedProjection = z.output<typeof OutboxImagePreparedProjectionSchema>;

const OutboxObserverSchema = z
  .object({
    targetId: z.string().min(1),
    identityId: z.string().min(1),
    deploymentId: z.string().min(1),
    physicalEpoch: z.string().min(1),
    connectionGeneration: PositiveSafeIntSchema,
    receiptStoreId: z.string().min(1),
  })
  .strict();

/** Closed stored-row schema for `host_native_handoff_outbox.projection_json` (`sandbox-runtime`). */
export const OutboxSandboxRuntimeProjectionSchema = z
  .object({
    deleteRequestId: HexRequestIdSchema,
    receiptResult: IdleDeleteExactStopResultSchema,
    observer: OutboxObserverSchema.nullable(),
  })
  .strict();
export type OutboxSandboxRuntimeProjection = z.output<typeof OutboxSandboxRuntimeProjectionSchema>;

/** Closed stored-row schema for `host_native_handoff_outbox.projection_json` (`storage-binding`). */
export const OutboxStorageBindingProjectionSchema = z
  .object({
    originalKey: z.string().min(1),
    resultDigest: z.string().min(1),
    writerHold: WriterHoldSnapshotSchema.nullable(),
    observed: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();
export type OutboxStorageBindingProjection = z.output<typeof OutboxStorageBindingProjectionSchema>;

const PREPARED_IMAGE_DETECTION_KEYS = [
  'operation',
  'authoredArtifactId',
  'authoredArtifactVersion',
  'authoredContentDigest',
  'inputDigest',
  'originalExecutionRef',
  'requiresNativeImageHandoff',
] as const;

const PROTOCOL_ONLY_META_KEYS = new Set<string>([
  'runSentRevision',
  'absentSentRevision',
  'forgetSentRevision',
  'refusedEvidence',
  'retainedExactStopProof',
  'appliedAdvanceKeys',
  'pendingNativeHandoff',
  'completedNativeHandoff',
  'decidedStepOutcome',
  'releaseProved',
  'lastSentRevision',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict boundary parser for raw desired-object commands (B-R1). Any failure refuses. */
export function parseRawDesiredObjectsCommand(raw: unknown): ControlNanoHostDesiredObjectsInput {
  const parsed = ControlNanoHostDesiredObjectsInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Invalid desired-object command: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}.`,
      400
    );
  }
  return parsed.data;
}

/** Strict boundary parser for outbox reconciliation commands (B-R1). */
export function parseReconcileOutboxCommand(raw: unknown): {
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
} {
  const parsed = ReconcileOutboxInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Invalid outbox reconcile command: ${parsed.error.issues[0]?.message ?? 'schema validation failed'}.`,
      400
    );
  }
  return parsed.data;
}

/** Strict boundary parser for the 7-field authoritative Ready pin (A-3 / B-R1). */
export function parseAuthoritativeReadyPin(raw: unknown): ParsedAuthoritativeReadyPin | null {
  if (raw === null) return null;
  const parsed = AuthoritativeReadyPinSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      `Authoritative Ready context is incomplete or malformed: ${parsed.error.issues[0]?.message ?? 'invalid Ready pin'}.`
    );
  }
  return parsed.data;
}

/** Strict boundary parser for required `observedAt` timestamp (B-R1). */
export function parseObservedAt(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      'Desired-object transaction requires a non-empty observedAt timestamp.',
      400
    );
  }
  return raw;
}

/** Strict FORMAT-01 decoder for `host_desired_revisions` (all-or-none 5-tuple including `last_sent_revision`). */
export function parseStoredHostDesiredRevisionRow(
  row: typeof hostDesiredRevisions.$inferSelect | undefined
): ParsedHostDesiredRevisionRow {
  if (row === undefined) {
    return { exists: false, revision: 0, lastSync: null };
  }
  if (row.schemaVersion !== 1) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired-revision row for ${row.targetId} has unsupported schema_version ${String(row.schemaVersion)}.`
    );
  }
  if (
    typeof row.revision !== 'number' ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 0 ||
    typeof row.updatedAt !== 'string' ||
    row.updatedAt.length === 0
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired-revision row for ${row.targetId} has corrupt revision or updated_at.`
    );
  }
  const fields = [
    row.lastSyncEpoch,
    row.lastSyncGeneration,
    row.lastSyncSeq,
    row.lastSyncDigest,
    row.lastSentRevision,
  ];
  const nonNullCount = fields.filter((v) => v !== null).length;
  if (nonNullCount === 0) {
    return { exists: true, revision: row.revision, lastSync: null };
  }
  if (nonNullCount !== 5) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired-revision row for ${row.targetId} has partial last_sync coordinates (${nonNullCount}/5 populated).`
    );
  }
  if (
    typeof row.lastSyncEpoch !== 'string' ||
    row.lastSyncEpoch.length === 0 ||
    typeof row.lastSyncGeneration !== 'number' ||
    !Number.isSafeInteger(row.lastSyncGeneration) ||
    row.lastSyncGeneration < 1 ||
    typeof row.lastSyncSeq !== 'number' ||
    !Number.isSafeInteger(row.lastSyncSeq) ||
    row.lastSyncSeq < 1 ||
    typeof row.lastSyncDigest !== 'string' ||
    row.lastSyncDigest.length === 0 ||
    typeof row.lastSentRevision !== 'number' ||
    !Number.isSafeInteger(row.lastSentRevision) ||
    row.lastSentRevision < 0 ||
    row.lastSentRevision > row.revision
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired-revision row for ${row.targetId} has invalid last_sync coordinate values.`
    );
  }
  return {
    exists: true,
    revision: row.revision,
    lastSync: {
      epoch: row.lastSyncEpoch,
      generation: row.lastSyncGeneration,
      seq: row.lastSyncSeq,
      digest: row.lastSyncDigest,
      sentRevision: row.lastSentRevision,
    },
  };
}

function validateExactStopProofAgainstSandboxSpec(
  proof: z.output<typeof ExactStopProofRawSchema>,
  spec: z.output<typeof HostSandboxObjectSpecSchema>,
  objectId: string
): StoredExactStopProof {
  if (
    proof.incarnationId !== objectId ||
    proof.incarnationId !== spec.incarnationId ||
    proof.sandboxId !== spec.sandboxId ||
    proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
    proof.observingPhysicalEpoch !== proof.originPhysicalEpoch
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained exact_stop proof on Sandbox ${objectId} conflicts with Sandbox spec identity or epoch.`
    );
  }
  const hasWriterObs = Object.keys(proof.writerObservation).length > 0;
  if (hasWriterObs) {
    const parsedObs = SandboxStoppedWriterObservationSchema.safeParse(proof.writerObservation);
    if (!parsedObs.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained exact_stop proof on Sandbox ${objectId} has invalid writerObservation.`
      );
    }
    if (
      spec.storage &&
      parsedObs.data.state === 'detached' &&
      (parsedObs.data.storageRef !== spec.storage.storageRef ||
        parsedObs.data.scopeDigest !== spec.storage.scopeDigest ||
        parsedObs.data.attachmentGeneration !== spec.storage.attachmentGeneration)
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained exact_stop proof on Sandbox ${objectId} detached writerObservation disagrees with spec.storage.`
      );
    }
  }
  return {
    kind: 'exact_stop',
    incarnationId: proof.incarnationId,
    sandboxId: proof.sandboxId,
    originPhysicalEpoch: proof.originPhysicalEpoch,
    observingPhysicalEpoch: proof.observingPhysicalEpoch,
    writerObservation: proof.writerObservation,
    resourceSummary:
      proof.resourceSummary !== undefined && proof.resourceSummary !== null
        ? proof.resourceSummary
        : null,
  };
}

function parseClosedSettlementMetaObject(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawObj: Record<string, unknown> | null,
  objectId: string,
  source: 'stored' | 'caller'
): StoredSettlementMeta {
  const statusCode: 400 | 409 = source === 'caller' ? 400 : 409;
  const refusalCode =
    source === 'caller' ? 'nanohost_object_spec_conflict' : 'nanohost_object_protocol_fault';
  if (source === 'caller' && rawObj !== null) {
    for (const key of Object.keys(rawObj)) {
      if (rawObj[key] !== undefined && PROTOCOL_ONLY_META_KEYS.has(key)) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_spec_conflict',
          `Caller cannot supply reserved settlement metadata field ${key}.`,
          409
        );
      }
    }
  }
  const obj: Record<string, unknown> = {};
  if (rawObj !== null) {
    for (const [k, v] of Object.entries(rawObj)) {
      if (v !== undefined) obj[k] = v;
    }
  }

  if (kind === 'image') {
    const specOp = spec.operation;
    const isBuildSpec = specOp === 'build';
    const hasAnyPreparedKey = PREPARED_IMAGE_DETECTION_KEYS.some((k) => Object.hasOwn(obj, k));
    if (isBuildSpec || hasAnyPreparedKey) {
      const parsed =
        source === 'stored'
          ? StoredImagePreparedMetaSchema.safeParse(obj)
          : ImagePreparedMetaRawSchema.safeParse(obj);
      if (!parsed.success) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Prepared image ${objectId} settlement metadata is incomplete or invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`,
          statusCode
        );
      }
      const data = parsed.data;
      const expectedOp = isBuildSpec ? 'image.build' : 'image.acquire';
      if (specOp !== 'build' && specOp !== 'acquire') {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image ${objectId} with spec operation ${String(specOp)} cannot carry prepared-image metadata.`,
          statusCode
        );
      }
      if (data.operation !== expectedOp) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Prepared image ${objectId} metadata operation ${data.operation} disagrees with spec operation ${String(specOp)}.`,
          statusCode
        );
      }
      if (data.operation === 'image.build' && data.originalExecutionRef) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Image build ${objectId} has no Core execution step and cannot bind originalExecutionRef.`,
          statusCode
        );
      }
      return {
        metaKind: 'image-prepared',
        operation: data.operation,
        authoredArtifactId: data.authoredArtifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: data.authoredContentDigest,
        inputDigest: data.inputDigest,
        originalExecutionRef:
          data.originalExecutionRef !== undefined && data.originalExecutionRef !== null
            ? data.originalExecutionRef
            : null,
        requiresNativeImageHandoff: data.requiresNativeImageHandoff === true,
        runSentRevision:
          data.runSentRevision !== undefined && data.runSentRevision !== null
            ? data.runSentRevision
            : null,
        absentSentRevision:
          data.absentSentRevision !== undefined && data.absentSentRevision !== null
            ? data.absentSentRevision
            : null,
        forgetSentRevision:
          data.forgetSentRevision !== undefined && data.forgetSentRevision !== null
            ? data.forgetSentRevision
            : null,
        refusedEvidence: data.refusedEvidence !== undefined ? data.refusedEvidence : [],
      };
    }
    const parsed =
      source === 'stored' && rawObj !== null
        ? StoredImageUnpreparedMetaSchema.safeParse(obj)
        : ImageUnpreparedMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Unprepared image ${objectId} settlement metadata contains invalid or alien fields: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`,
        statusCode
      );
    }
    const data = parsed.data;
    return {
      metaKind: 'image-unprepared',
      runSentRevision:
        data.runSentRevision !== undefined && data.runSentRevision !== null
          ? data.runSentRevision
          : null,
      absentSentRevision:
        data.absentSentRevision !== undefined && data.absentSentRevision !== null
          ? data.absentSentRevision
          : null,
      forgetSentRevision:
        data.forgetSentRevision !== undefined && data.forgetSentRevision !== null
          ? data.forgetSentRevision
          : null,
      refusedEvidence: data.refusedEvidence !== undefined ? data.refusedEvidence : [],
    };
  }

  if (kind === 'sandbox') {
    const parsedSpec = HostSandboxObjectSpecSchema.safeParse(spec);
    if (!parsedSpec.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Sandbox ${objectId} spec failed schema validation.`,
        statusCode
      );
    }
    const parsed =
      source === 'stored' && rawObj !== null
        ? StoredSandboxMetaSchema.safeParse(obj)
        : SandboxMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Sandbox ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`,
        statusCode
      );
    }
    const data = parsed.data;
    if (
      data.attemptId !== undefined &&
      data.attemptId !== null &&
      data.attemptId !== parsedSpec.data.attemptId
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Sandbox ${objectId} metadata attemptId disagrees with spec.attemptId.`
      );
    }
    if (
      data.createRequestId !== undefined &&
      data.createRequestId !== null &&
      data.createRequestId !== parsedSpec.data.createRequestId
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Sandbox ${objectId} metadata createRequestId disagrees with spec.createRequestId.`
      );
    }
    const retainedExactStopProof =
      data.retainedExactStopProof !== undefined && data.retainedExactStopProof !== null
        ? validateExactStopProofAgainstSandboxSpec(
            data.retainedExactStopProof,
            parsedSpec.data,
            objectId
          )
        : null;
    return {
      metaKind: 'sandbox',
      originalExecutionRef:
        data.originalExecutionRef !== undefined && data.originalExecutionRef !== null
          ? data.originalExecutionRef
          : null,
      attemptId: data.attemptId !== undefined && data.attemptId !== null ? data.attemptId : null,
      createRequestId:
        data.createRequestId !== undefined && data.createRequestId !== null
          ? data.createRequestId
          : null,
      stopMode: data.stopMode !== undefined && data.stopMode !== null ? data.stopMode : null,
      idleDeleteReceiptRequired: data.idleDeleteReceiptRequired === true,
      bridgeCloseObligationRegistered: data.bridgeCloseObligationRegistered === true,
      deleteObligationRegistered: data.deleteObligationRegistered === true,
      retainedExactStopProof,
      runSentRevision:
        data.runSentRevision !== undefined && data.runSentRevision !== null
          ? data.runSentRevision
          : null,
      absentSentRevision:
        data.absentSentRevision !== undefined && data.absentSentRevision !== null
          ? data.absentSentRevision
          : null,
      forgetSentRevision:
        data.forgetSentRevision !== undefined && data.forgetSentRevision !== null
          ? data.forgetSentRevision
          : null,
      refusedEvidence: data.refusedEvidence !== undefined ? data.refusedEvidence : [],
    };
  }

  if (kind === 'storage') {
    const parsed =
      source === 'stored' && rawObj !== null
        ? StoredStorageMetaSchema.safeParse(obj)
        : StorageMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Storage ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`,
        statusCode
      );
    }
    const data = parsed.data;
    return {
      metaKind: 'storage',
      retirementInspection: data.retirementInspection === true,
      writerHold:
        data.writerHold !== undefined && data.writerHold !== null ? data.writerHold : null,
      runSentRevision:
        data.runSentRevision !== undefined && data.runSentRevision !== null
          ? data.runSentRevision
          : null,
      absentSentRevision:
        data.absentSentRevision !== undefined && data.absentSentRevision !== null
          ? data.absentSentRevision
          : null,
      forgetSentRevision:
        data.forgetSentRevision !== undefined && data.forgetSentRevision !== null
          ? data.forgetSentRevision
          : null,
      refusedEvidence: data.refusedEvidence !== undefined ? data.refusedEvidence : [],
    };
  }

  // transfer
  const parsed =
    source === 'stored' && rawObj !== null
      ? StoredTransferMetaSchema.safeParse(obj)
      : TransferMetaRawSchema.safeParse(obj);
  if (!parsed.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Transfer ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`,
      statusCode
    );
  }
  const data = parsed.data;
  const specOp = spec.operation;
  let stagedExport: StoredStagedExportMeta | null = null;
  if (data.stagedExport !== undefined && data.stagedExport !== null) {
    if (specOp !== 'export') {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Transfer ${objectId} operation ${String(specOp)} cannot carry stagedExport metadata.`
      );
    }
    if (
      data.stagedExport.relativePath !== undefined &&
      data.stagedExport.relativePath !== null &&
      data.stagedExport.relativePath !== spec.relativePath
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Transfer ${objectId} stagedExport relativePath disagrees with spec.`
      );
    }
    if (
      data.stagedExport.slot !== undefined &&
      data.stagedExport.slot !== null &&
      data.stagedExport.slot !== spec.slot
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Transfer ${objectId} stagedExport slot disagrees with spec.`
      );
    }
    stagedExport = {
      stagingPath: data.stagedExport.stagingPath,
      byteLength: data.stagedExport.byteLength,
      sha256: data.stagedExport.sha256,
      relativePath:
        data.stagedExport.relativePath !== undefined && data.stagedExport.relativePath !== null
          ? data.stagedExport.relativePath
          : null,
      slot:
        data.stagedExport.slot !== undefined && data.stagedExport.slot !== null
          ? data.stagedExport.slot
          : null,
    };
  }
  let stagedCollect: StoredStagedCollectMeta | null = null;
  if (data.stagedCollect !== undefined && data.stagedCollect !== null) {
    if (specOp !== 'collect' || spec.mode !== 'capture') {
      throw new NanoHostDesiredObjectsRefusal(
        refusalCode,
        `Transfer ${objectId} operation ${String(specOp)} cannot carry stagedCollect metadata.`
      );
    }
    stagedCollect = {
      stagingPath: data.stagedCollect.stagingPath,
      byteLength: data.stagedCollect.byteLength,
      sha256: data.stagedCollect.sha256,
      head:
        data.stagedCollect.head !== undefined && data.stagedCollect.head !== null
          ? data.stagedCollect.head
          : null,
      previousHead:
        data.stagedCollect.previousHead !== undefined && data.stagedCollect.previousHead !== null
          ? data.stagedCollect.previousHead
          : null,
      acceptedBase:
        data.stagedCollect.acceptedBase !== undefined && data.stagedCollect.acceptedBase !== null
          ? data.stagedCollect.acceptedBase
          : null,
      unstable:
        data.stagedCollect.unstable !== undefined && data.stagedCollect.unstable !== null
          ? data.stagedCollect.unstable
          : null,
    };
  }
  return {
    metaKind: 'transfer',
    stagedExport,
    stagedCollect,
    runSentRevision:
      data.runSentRevision !== undefined && data.runSentRevision !== null
        ? data.runSentRevision
        : null,
    absentSentRevision:
      data.absentSentRevision !== undefined && data.absentSentRevision !== null
        ? data.absentSentRevision
        : null,
    forgetSentRevision:
      data.forgetSentRevision !== undefined && data.forgetSentRevision !== null
        ? data.forgetSentRevision
        : null,
    refusedEvidence: data.refusedEvidence !== undefined ? data.refusedEvidence : [],
  };
}

/** Strictly parses `host_desired_objects.settlement_meta_json` into the closed per-kind union (B-R1). */
export function parseStoredSettlementMetaJson(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawJson: string | null,
  objectId: string
): StoredSettlementMeta {
  if (rawJson === null) {
    return parseClosedSettlementMetaObject(kind, spec, null, objectId, 'stored');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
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
  return parseClosedSettlementMetaObject(kind, spec, parsed, objectId, 'stored');
}

/** Strictly parses caller-supplied `upsert.settlementMeta` into the closed per-kind union (B-R1). */
export function parseCallerSettlementMeta(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawMeta: Record<string, unknown> | null,
  objectId: string
): StoredSettlementMeta {
  return parseClosedSettlementMetaObject(kind, spec, rawMeta, objectId, 'caller');
}

/** Strictly parses caller-supplied `advance-want` metadata patch per kind and target want (B-R1). */
export function parseCallerSandboxWithdrawPatch(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  rawPatch: Record<string, unknown> | null,
  objectId: string
): ParsedSandboxWithdrawPatch | null {
  if (rawPatch === null) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawPatch)) {
    if (v !== undefined) cleaned[k] = v;
  }
  if (Object.keys(cleaned).length === 0) return null;
  if (kind !== 'sandbox') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Non-sandbox object ${objectId} (${kind}) cannot accept withdrawal settlementMetaPatch.`
    );
  }
  const parsed = SandboxWithdrawPatchRawSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Sandbox ${objectId} withdrawal patch is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
    );
  }
  return {
    stopMode: parsed.data.stopMode !== undefined ? parsed.data.stopMode : null,
    idleDeleteReceiptRequired:
      parsed.data.idleDeleteReceiptRequired !== undefined
        ? parsed.data.idleDeleteReceiptRequired
        : null,
    bridgeCloseObligationRegistered:
      parsed.data.bridgeCloseObligationRegistered !== undefined
        ? parsed.data.bridgeCloseObligationRegistered
        : null,
    deleteObligationRegistered:
      parsed.data.deleteObligationRegistered !== undefined
        ? parsed.data.deleteObligationRegistered
        : null,
  };
}

/** Strictly parses caller-supplied `advance-want('run')` transfer staging patch (B-R1). */
export function parseCallerTransferStagePatch(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawPatch: Record<string, unknown> | null,
  objectId: string
): ParsedTransferStagePatch | null {
  if (rawPatch === null) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawPatch)) {
    if (v !== undefined) cleaned[k] = v;
  }
  if (Object.keys(cleaned).length === 0) return null;
  if (kind !== 'transfer') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Non-transfer object ${objectId} (${kind}) cannot accept stage-transfer metadata patch.`
    );
  }
  const meta = parseClosedSettlementMetaObject('transfer', spec, cleaned, objectId, 'caller');
  if (meta.metaKind !== 'transfer') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Transfer ${objectId} stage-transfer patch failed validation.`
    );
  }
  if (meta.stagedExport !== null && meta.stagedCollect !== null) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_spec_conflict',
      `Transfer ${objectId} stage-transfer patch cannot set both stagedExport and stagedCollect.`
    );
  }
  if (meta.stagedExport !== null) {
    return { kind: 'export', stagedExport: meta.stagedExport };
  }
  if (meta.stagedCollect !== null) {
    return { kind: 'collect', stagedCollect: meta.stagedCollect };
  }
  return null;
}

/**
 * Complete stored-row serializer for `host_desired_objects.settlement_meta_json` (FORMAT-02, 0 optional keys).
 * Returns `null` only when an unprepared/sandbox/storage/transfer row has all empty initial fields.
 */
export function serializeStoredSettlementMetaForDb(
  meta: StoredSettlementMeta
): Record<string, unknown> | null {
  const sentCommon = {
    runSentRevision: meta.runSentRevision,
    absentSentRevision: meta.absentSentRevision,
    forgetSentRevision: meta.forgetSentRevision,
    refusedEvidence: [...meta.refusedEvidence],
  };
  const hasAnySentOrRefused =
    meta.runSentRevision !== null ||
    meta.absentSentRevision !== null ||
    meta.forgetSentRevision !== null ||
    meta.refusedEvidence.length > 0;

  if (meta.metaKind === 'image-prepared') {
    return {
      operation: meta.operation,
      authoredArtifactId: meta.authoredArtifactId,
      authoredArtifactVersion: meta.authoredArtifactVersion,
      authoredContentDigest: meta.authoredContentDigest,
      inputDigest: meta.inputDigest,
      originalExecutionRef:
        meta.originalExecutionRef !== null
          ? {
              executionId: meta.originalExecutionRef.executionId,
              stepId: meta.originalExecutionRef.stepId,
            }
          : null,
      requiresNativeImageHandoff: meta.requiresNativeImageHandoff,
      ...sentCommon,
    };
  }
  if (meta.metaKind === 'image-unprepared') {
    return hasAnySentOrRefused ? sentCommon : null;
  }
  if (meta.metaKind === 'sandbox') {
    if (
      !hasAnySentOrRefused &&
      meta.originalExecutionRef === null &&
      meta.attemptId === null &&
      meta.createRequestId === null &&
      meta.stopMode === null &&
      !meta.idleDeleteReceiptRequired &&
      !meta.bridgeCloseObligationRegistered &&
      !meta.deleteObligationRegistered &&
      meta.retainedExactStopProof === null
    ) {
      return null;
    }
    return {
      originalExecutionRef:
        meta.originalExecutionRef !== null
          ? {
              executionId: meta.originalExecutionRef.executionId,
              stepId: meta.originalExecutionRef.stepId,
            }
          : null,
      attemptId: meta.attemptId,
      createRequestId: meta.createRequestId,
      stopMode: meta.stopMode,
      idleDeleteReceiptRequired: meta.idleDeleteReceiptRequired,
      bridgeCloseObligationRegistered: meta.bridgeCloseObligationRegistered,
      deleteObligationRegistered: meta.deleteObligationRegistered,
      retainedExactStopProof:
        meta.retainedExactStopProof !== null
          ? {
              kind: meta.retainedExactStopProof.kind,
              incarnationId: meta.retainedExactStopProof.incarnationId,
              sandboxId: meta.retainedExactStopProof.sandboxId,
              originPhysicalEpoch: meta.retainedExactStopProof.originPhysicalEpoch,
              observingPhysicalEpoch: meta.retainedExactStopProof.observingPhysicalEpoch,
              writerObservation: meta.retainedExactStopProof.writerObservation,
              resourceSummary: meta.retainedExactStopProof.resourceSummary,
            }
          : null,
      ...sentCommon,
    };
  }
  if (meta.metaKind === 'storage') {
    if (!hasAnySentOrRefused && !meta.retirementInspection && meta.writerHold === null) {
      return null;
    }
    return {
      retirementInspection: meta.retirementInspection,
      writerHold: meta.writerHold,
      ...sentCommon,
    };
  }
  // transfer
  if (!hasAnySentOrRefused && meta.stagedExport === null && meta.stagedCollect === null) {
    return null;
  }
  return {
    stagedExport:
      meta.stagedExport !== null
        ? {
            stagingPath: meta.stagedExport.stagingPath,
            byteLength: meta.stagedExport.byteLength,
            sha256: meta.stagedExport.sha256,
            relativePath: meta.stagedExport.relativePath,
            slot: meta.stagedExport.slot,
          }
        : null,
    stagedCollect:
      meta.stagedCollect !== null
        ? {
            stagingPath: meta.stagedCollect.stagingPath,
            byteLength: meta.stagedCollect.byteLength,
            sha256: meta.stagedCollect.sha256,
            head: meta.stagedCollect.head,
            previousHead: meta.stagedCollect.previousHead,
            acceptedBase: meta.stagedCollect.acceptedBase,
            unstable: meta.stagedCollect.unstable,
          }
        : null,
    ...sentCommon,
  };
}

/** Canonical serializer for closed `StoredSettlementMeta` -> plain JSON object or `null` (zero mirrored fields). */
export function serializeStoredSettlementMeta(
  meta: StoredSettlementMeta
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (meta.metaKind === 'image-prepared') {
    out.operation = meta.operation;
    out.authoredArtifactId = meta.authoredArtifactId;
    out.authoredArtifactVersion = meta.authoredArtifactVersion;
    out.authoredContentDigest = meta.authoredContentDigest;
    out.inputDigest = meta.inputDigest;
    if (meta.originalExecutionRef !== null) {
      out.originalExecutionRef = {
        executionId: meta.originalExecutionRef.executionId,
        stepId: meta.originalExecutionRef.stepId,
      };
    }
    if (meta.requiresNativeImageHandoff) {
      out.requiresNativeImageHandoff = true;
    }
  } else if (meta.metaKind === 'sandbox') {
    if (meta.originalExecutionRef !== null) {
      out.originalExecutionRef = {
        executionId: meta.originalExecutionRef.executionId,
        stepId: meta.originalExecutionRef.stepId,
      };
    }
    if (meta.attemptId !== null) out.attemptId = meta.attemptId;
    if (meta.createRequestId !== null) out.createRequestId = meta.createRequestId;
    if (meta.stopMode !== null) out.stopMode = meta.stopMode;
    if (meta.idleDeleteReceiptRequired) out.idleDeleteReceiptRequired = true;
    if (meta.bridgeCloseObligationRegistered) out.bridgeCloseObligationRegistered = true;
    if (meta.deleteObligationRegistered) out.deleteObligationRegistered = true;
    if (meta.retainedExactStopProof !== null) {
      out.retainedExactStopProof = {
        kind: meta.retainedExactStopProof.kind,
        incarnationId: meta.retainedExactStopProof.incarnationId,
        sandboxId: meta.retainedExactStopProof.sandboxId,
        originPhysicalEpoch: meta.retainedExactStopProof.originPhysicalEpoch,
        observingPhysicalEpoch: meta.retainedExactStopProof.observingPhysicalEpoch,
        writerObservation: meta.retainedExactStopProof.writerObservation,
        ...(meta.retainedExactStopProof.resourceSummary !== null
          ? { resourceSummary: meta.retainedExactStopProof.resourceSummary }
          : {}),
      };
    }
  } else if (meta.metaKind === 'storage') {
    if (meta.retirementInspection) out.retirementInspection = true;
    if (meta.writerHold !== null) out.writerHold = meta.writerHold;
  } else if (meta.metaKind === 'transfer') {
    if (meta.stagedExport !== null) {
      out.stagedExport = {
        stagingPath: meta.stagedExport.stagingPath,
        byteLength: meta.stagedExport.byteLength,
        sha256: meta.stagedExport.sha256,
        ...(meta.stagedExport.relativePath !== null
          ? { relativePath: meta.stagedExport.relativePath }
          : {}),
        ...(meta.stagedExport.slot !== null ? { slot: meta.stagedExport.slot } : {}),
      };
    }
    if (meta.stagedCollect !== null) {
      out.stagedCollect = {
        stagingPath: meta.stagedCollect.stagingPath,
        byteLength: meta.stagedCollect.byteLength,
        sha256: meta.stagedCollect.sha256,
        ...(meta.stagedCollect.head !== null ? { head: meta.stagedCollect.head } : {}),
        ...(meta.stagedCollect.previousHead !== null
          ? { previousHead: meta.stagedCollect.previousHead }
          : {}),
        ...(meta.stagedCollect.acceptedBase !== null
          ? { acceptedBase: meta.stagedCollect.acceptedBase }
          : {}),
        ...(meta.stagedCollect.unstable !== null ? { unstable: meta.stagedCollect.unstable } : {}),
      };
    }
  }
  if (meta.runSentRevision !== null) out.runSentRevision = meta.runSentRevision;
  if (meta.absentSentRevision !== null) out.absentSentRevision = meta.absentSentRevision;
  if (meta.forgetSentRevision !== null) out.forgetSentRevision = meta.forgetSentRevision;
  if (meta.refusedEvidence.length > 0) out.refusedEvidence = [...meta.refusedEvidence];
  return Object.keys(out).length > 0 ? out : null;
}

/** Strictly decodes one `host_desired_objects` row (FORMAT-02, B-R1). Any corruption refuses. */
export function parseStoredDesiredObjectRow(
  row: typeof hostDesiredObjects.$inferSelect
): ParsedStoredDesiredObjectRow {
  if (row.schemaVersion !== 1) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} has unsupported FORMAT-02 schema_version ${String(row.schemaVersion)}.`
    );
  }
  if (row.everContacted !== 0 && row.everContacted !== 1 && row.everContacted !== 2) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} ever_contacted (${String(row.everContacted)}) is outside {0, 1, 2}.`
    );
  }
  if (
    typeof row.desiredRevision !== 'number' ||
    !Number.isSafeInteger(row.desiredRevision) ||
    row.desiredRevision < 1
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} has invalid desired_revision (${String(row.desiredRevision)}).`
    );
  }
  let rawSpec: unknown;
  try {
    rawSpec = JSON.parse(row.specJson);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json is not valid JSON.`
    );
  }
  if (!isPlainRecord(rawSpec)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json must be a JSON object.`
    );
  }
  const actualSpecDigest = sha256CanonicalJson(rawSpec);
  if (actualSpecDigest !== row.specDigest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} spec_json disagrees with its immutable spec_digest.`
    );
  }
  const parsedObject = HostDesiredObjectSchema.safeParse({
    id: row.objectId,
    kind: row.kind,
    want: row.want,
    spec: rawSpec,
  });
  if (!parsedObject.success) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${row.objectId} (${row.kind}) spec_json failed schema validation: ${parsedObject.error.issues[0]?.message ?? 'invalid spec'}.`
    );
  }
  if (parsedObject.data.kind === 'sandbox') {
    const s = parsedObject.data.spec;
    if (s.incarnationId !== row.objectId || s.sandboxId !== s.incarnationId) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${row.objectId} spec identity disagrees with object_id.`
      );
    }
    if (!isEntityId('hepoch', s.originPhysicalEpoch)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${row.objectId} has invalid originPhysicalEpoch.`
      );
    }
    if (row.originEpochId !== s.originPhysicalEpoch) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained Sandbox desired object ${row.objectId} origin_epoch_id disagrees with spec.originPhysicalEpoch.`
      );
    }
  }
  let lastStatus: HostObjectStatus | null = null;
  if (row.lastStatusJson !== null) {
    let rawStatus: unknown;
    try {
      rawStatus = JSON.parse(row.lastStatusJson);
    } catch {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${row.objectId} last_status_json is not valid JSON.`
      );
    }
    const parsedStatus = HostObjectStatusSchema.safeParse(rawStatus);
    if (!parsedStatus.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${row.objectId} last_status_json failed schema validation.`
      );
    }
    if (parsedStatus.data.id !== row.objectId || parsedStatus.data.kind !== row.kind) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained desired object ${row.objectId} last_status_json disagrees with object id or kind.`
      );
    }
    lastStatus = parsedStatus.data;
  }
  const meta = parseStoredSettlementMetaJson(
    row.kind,
    rawSpec,
    row.settlementMetaJson,
    row.objectId
  );
  const contactLevel: 0 | 1 | 2 = row.everContacted;
  const serializedMeta = serializeStoredSettlementMeta(meta);
  const record: StoredNanoHostDesiredObject = {
    targetId: row.targetId,
    objectId: row.objectId,
    kind: row.kind,
    want: row.want,
    spec: rawSpec,
    specDigest: row.specDigest,
    desiredRevision: row.desiredRevision,
    everContacted: contactLevel >= 1,
    contactLevel,
    hostReported: contactLevel === 2,
    originEpochId: row.originEpochId,
    settlementMeta: serializedMeta,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastObservedEpoch: row.lastObservedEpoch,
    lastObservedSeq: row.lastObservedSeq,
    lastObservedAttempt: row.lastObservedAttempt,
    lastStatus,
    settledAt: row.settledAt,
    forgottenAt: row.forgottenAt,
  };
  return { record, meta, object: parsedObject.data };
}

/** Strictly decodes one `host_native_handoff_outbox` row (B-R1). Any corruption refuses. */
export function parseStoredOutboxRow(
  row: typeof hostNativeHandoffOutbox.$inferSelect
): ParsedStoredOutboxRow {
  if (row.schemaVersion !== 1) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} has unsupported schema_version ${String(row.schemaVersion)}.`
    );
  }
  const expectedId = `${row.targetId}:${row.objectId}:${row.handoffKind}`;
  if (row.handoffId !== expectedId) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} disagrees with canonical id ${expectedId}.`
    );
  }
  if (
    (row.state === 'pending' && row.completedAt !== null) ||
    (row.state === 'completed' && (row.completedAt === null || row.completedAt.length === 0))
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} state (${row.state}) disagrees with completed_at.`
    );
  }
  let rawProj: unknown;
  try {
    rawProj = JSON.parse(row.projectionJson);
  } catch {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} projection_json is not valid JSON.`
    );
  }
  if (!isPlainRecord(rawProj)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} projection_json must be a JSON object.`
    );
  }

  let projection: ParsedOutboxProjection;
  if (row.handoffKind === 'image-prepared') {
    const parsed = OutboxImagePreparedProjectionSchema.safeParse(rawProj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained image-prepared outbox row ${row.handoffId} projection_json is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    const d = parsed.data;
    if (d.requestId !== row.objectId || d.resultDigest !== row.resultDigest) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained image-prepared outbox row ${row.handoffId} projection disagrees with row keys.`
      );
    }
    if (d.originalExecutionRef !== null) {
      projection = {
        handoffKind: 'image-prepared',
        operation: d.operation,
        authoredArtifactId: d.authoredArtifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: d.authoredContentDigest,
        inputDigest: d.inputDigest,
        requestId: d.requestId,
        resultDigest: d.resultDigest,
        originalExecutionRef: d.originalExecutionRef,
        acquisitionDecisionDigest: d.acquisitionDecisionDigest,
      };
    } else {
      projection = {
        handoffKind: 'image-prepared',
        operation: d.operation,
        authoredArtifactId: d.authoredArtifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: d.authoredContentDigest,
        inputDigest: d.inputDigest,
        requestId: d.requestId,
        resultDigest: d.resultDigest,
        originalExecutionRef: null,
        acquisitionDecisionDigest: null,
      };
    }
  } else if (row.handoffKind === 'sandbox-runtime') {
    const parsed = OutboxSandboxRuntimeProjectionSchema.safeParse(rawProj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained sandbox-runtime outbox row ${row.handoffId} projection_json is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    projection = {
      handoffKind: 'sandbox-runtime',
      deleteRequestId: parsed.data.deleteRequestId,
      receiptResult: parsed.data.receiptResult,
      observer: parsed.data.observer,
    };
  } else {
    const parsed = OutboxStorageBindingProjectionSchema.safeParse(rawProj);
    if (!parsed.success) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained storage-binding outbox row ${row.handoffId} projection_json is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    projection = {
      handoffKind: 'storage-binding',
      originalKey: parsed.data.originalKey,
      resultDigest: parsed.data.resultDigest,
      writerHold: parsed.data.writerHold,
      observed: parsed.data.observed,
    };
  }

  return {
    handoffId: row.handoffId,
    targetId: row.targetId,
    objectId: row.objectId,
    handoffKind: row.handoffKind,
    originalKey: row.originalKey,
    resultDigest: row.resultDigest,
    projection,
    rawProjection: rawProj,
    state: row.state,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

/** Strictly decodes and verifies one `host_object_blobs` row (FORMAT-03, B-R1). */
export function parseStoredObjectBlobRow(row: typeof hostObjectBlobs.$inferSelect): {
  readonly digest: string;
  readonly byteLength: number;
  readonly body: Buffer;
} {
  if (row.schemaVersion !== 1) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained object blob row ${row.digest} has unsupported schema_version ${String(row.schemaVersion)}.`
    );
  }
  if (
    !SHA256_DIGEST_RE.test(row.digest) ||
    !Number.isSafeInteger(row.byteLength) ||
    row.byteLength < 1 ||
    row.byteLength > HOST_OBJECT_BLOB_MAX_BYTES
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained object blob row ${row.digest} has invalid digest or byte_length.`
    );
  }
  const body = Buffer.from(row.contentBase64, 'base64');
  if (body.byteLength !== row.byteLength) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained object blob row ${row.digest} decoded length (${body.byteLength}) disagrees with byte_length (${row.byteLength}).`
    );
  }
  const actualDigest = `sha256:${sha256Hex(body)}`;
  if (actualDigest !== row.digest) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained object blob row ${row.digest} content digest (${actualDigest}) disagrees with primary key.`
    );
  }
  return { digest: row.digest, byteLength: row.byteLength, body };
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
  if (hasWriterObservation) {
    const parsedObs = SandboxStoppedWriterObservationSchema.safeParse(proof.writerObservation);
    if (!parsedObs.success) {
      return false;
    }
    if (
      spec.storage &&
      parsedObs.data.state === 'detached' &&
      (parsedObs.data.storageRef !== spec.storage.storageRef ||
        parsedObs.data.scopeDigest !== spec.storage.scopeDigest ||
        parsedObs.data.attachmentGeneration !== spec.storage.attachmentGeneration)
    ) {
      return false;
    }
  }
  return true;
}
