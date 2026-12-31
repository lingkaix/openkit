import {
  ArtifactIdSchema,
  HOST_OBJECT_BLOB_MAX_BYTES,
  isEntityId,
  SandboxPhysicalStopResultSchema,
  SandboxStoppedWriterObservationSchema,
} from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  type HostDesiredObject,
  HostDesiredObjectSchema,
  HostImagePresenceResultSchema,
  HostObjectInventorySchema,
  type HostObjectStatus,
  HostObjectStatusSchema,
  HostObjectWantSchema,
  type HostSandboxObjectSpec,
  HostSandboxObjectSpecSchema,
  type HostTransferObjectSpec,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import type {
  hostDesiredObjects,
  hostDesiredRevisions,
  hostNativeHandoffOutbox,
  hostObjectBlobs,
} from './nanohost-desired-objects-schema.js';

export { HOST_OBJECT_BLOB_MAX_BYTES };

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
      /** The Host takes the same order to end a Sandbox again without a second effect. */
      hostRepeatsStops: z.boolean().optional(),
      /** Sandboxes whose order to end is on record, but has not left Core yet. */
      repeatedStopIds: z.array(z.string().min(1)).optional(),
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
      /** Sandboxes that may get an order to end once it is on record, and which one. */
      stopsToRecord: z
        .array(
          z.object({ objectId: z.string().min(1), order: z.enum(['first', 'again']) }).strict()
        )
        .optional(),
      /** Sandboxes in Stopping whose order went out, or goes out now, and whose deadline is over. */
      elapsedStopIds: z.array(z.string().min(1)).optional(),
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
  public readonly boundKind?:
    | 'object_count'
    | 'snapshot_bytes'
    | 'single_object_too_large'
    | undefined;

  public constructor(
    public readonly code:
      | 'nanohost_object_set_bound_exceeded'
      | 'nanohost_object_payload_too_large'
      | 'nanohost_object_spec_conflict'
      | 'nanohost_object_sync_rejected'
      | 'nanohost_object_protocol_fault',
    message: string,
    public readonly status: 409 | 400 | 413 = 409,
    options?: ErrorOptions & {
      readonly boundKind?:
        | 'object_count'
        | 'snapshot_bytes'
        | 'single_object_too_large'
        | undefined;
    }
  ) {
    super(message, options);
    this.name = 'NanoHostDesiredObjectsRefusal';
    this.boundKind = options?.boundKind;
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
type SettlementMeta<Flag extends boolean | null> =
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
      readonly requiresNativeImageHandoff: Flag;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'sandbox';
      readonly originalExecutionRef: StoredExecutionStepRef | null;
      readonly attemptId: string | null;
      readonly createRequestId: string | null;
      readonly stopMode: 'live' | 'idle' | null;
      readonly idleDeleteReceiptRequired: Flag;
      readonly bridgeCloseObligationRegistered: Flag;
      readonly deleteObligationRegistered: Flag;
      readonly retainedExactStopProof: StoredExactStopProof | null;
      /** The Host proved, after it reported a failure, that it never began to make this Sandbox. */
      readonly neverStarted?: true | undefined;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'storage';
      readonly retirementInspection: Flag;
      readonly writerHold: StoredWriterHoldSnapshot | null;
    })
  | (StoredSentRevisionsCommon & {
      readonly metaKind: 'transfer';
      readonly stagedExport: StoredStagedExportMeta | null;
      readonly stagedCollect: StoredStagedCollectMeta | null;
    });

export type StoredSettlementMeta = SettlementMeta<boolean>;
/** Omission is distinct from a request to clear an obligation until admission decides the replay. */
export type CallerSettlementMeta = SettlementMeta<boolean | null>;

/** Only a new object starts without the obligations the caller omitted. */
export function initialSettlementMeta(meta: CallerSettlementMeta): StoredSettlementMeta {
  switch (meta.metaKind) {
    case 'sandbox':
      return {
        ...meta,
        idleDeleteReceiptRequired: meta.idleDeleteReceiptRequired === true,
        bridgeCloseObligationRegistered: meta.bridgeCloseObligationRegistered === true,
        deleteObligationRegistered: meta.deleteObligationRegistered === true,
      };
    case 'storage':
      return { ...meta, retirementInspection: meta.retirementInspection === true };
    case 'image-prepared':
      return { ...meta, requiresNativeImageHandoff: meta.requiresNativeImageHandoff === true };
    default:
      return meta;
  }
}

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
    neverStarted: z.literal(true).optional(),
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
    neverStarted: z.literal(true).optional(),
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
      acquisitionDecisionDigest: Sha256DigestSchema,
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

/** Closed stored-row schema for `host_native_handoff_outbox.projection_json` (`storage-binding`). */
export const OutboxStorageBindingProjectionSchema = z
  .object({
    originalKey: z.string().min(1),
    resultDigest: z.string().min(1),
    writerHold: WriterHoldSnapshotSchema.nullable(),
    observed: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();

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
  'neverStarted',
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

/**
 * B-R1: Refuses an explicit `undefined` anywhere in a raw input. An omitted optional key is a
 * legal wire form; a present key whose value is `undefined` is not.
 */
function assertNoExplicitUndefined(value: unknown, path: string, what: string): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (value[index] === undefined) {
        throw new NanoHostDesiredObjectsRefusal(
          'nanohost_object_protocol_fault',
          `Invalid ${what}: explicit undefined at ${path}[${index}].`,
          400
        );
      }
      assertNoExplicitUndefined(value[index], `${path}[${index}]`, what);
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Invalid ${what}: explicit undefined at ${path}.${key}.`,
        400
      );
    }
    assertNoExplicitUndefined(entry, `${path}.${key}`, what);
  }
}

function refuseCommand(message: string): never {
  throw new NanoHostDesiredObjectsRefusal(
    'nanohost_object_protocol_fault',
    `Invalid desired-object command: ${message}.`,
    400
  );
}

/**
 * A settlementMetaPatch that names a reserved protocol field is a protocol fault; any other
 * field outside the closed patch shape is a spec conflict. Neither depends on a stored row.
 */
function refusePatch(rawPatch: Record<string, unknown>, what: string, detail: string): never {
  const reserved = Object.keys(rawPatch).find((key) => PROTOCOL_ONLY_META_KEYS.has(key));
  if (reserved !== undefined) {
    refuseCommand(`${what} settlementMetaPatch cannot set reserved protocol field ${reserved}`);
  }
  throw new NanoHostDesiredObjectsRefusal(
    'nanohost_object_spec_conflict',
    `Invalid desired-object command: ${what} settlementMetaPatch is invalid: ${detail}.`
  );
}

/** Closed parsed desired-object command (B-R1): every field present, no `undefined`, no raw patch. */
export type ParsedDesiredObjectsCommand =
  | {
      readonly kind: 'upsert';
      readonly targetId: string;
      readonly object: HostDesiredObject;
      readonly originEpochId: string | null;
      readonly callerMeta: CallerSettlementMeta;
      readonly blob: z.infer<typeof ControlHostObjectBlobSchema> | null;
    }
  | {
      readonly kind: 'admit-sandbox-allocation';
      readonly targetId: string;
      readonly object: Extract<HostDesiredObject, { readonly kind: 'sandbox' }>;
      readonly callerMeta: CallerSettlementMeta;
    }
  | {
      readonly kind: 'withdraw';
      readonly targetId: string;
      readonly objectId: string;
      readonly advanceRequestId: string;
      readonly withdrawPatch: ParsedSandboxWithdrawPatch | null;
    }
  | {
      readonly kind: 'stage-transfer';
      readonly targetId: string;
      readonly objectId: string;
      readonly advanceRequestId: string;
      readonly stagePatch: ParsedTransferStagePatch | null;
    }
  | {
      readonly kind: 'apply-sync';
      readonly targetId: string;
      readonly inventory: z.output<typeof HostObjectInventorySchema>;
      readonly observer: z.output<typeof ControlHostSyncObserverSchema> | null;
      readonly hostRepeatsStops: boolean;
      readonly repeatedStopIds: readonly string[];
    }
  | {
      readonly kind: 'withdraw-core-sandbox-allocation';
      readonly targetId: string;
      readonly createRequestId: string;
    };

const TransferStagePatchRawSchema = z
  .object({
    stagedExport: StagedExportRawSchema.optional(),
    stagedCollect: StagedCollectRawSchema.optional(),
  })
  .strict();

/**
 * B-R1: The one strict boundary parser for raw desired-object commands. The patch and the caller
 * metadata are parsed here, before any row is read, so the verdict never depends on stored state.
 */
export function parseRawDesiredObjectsCommand(raw: unknown): ParsedDesiredObjectsCommand {
  assertNoExplicitUndefined(raw, 'command', 'desired-object command');
  const parsed = ControlNanoHostDesiredObjectsInputSchema.safeParse(raw);
  if (!parsed.success) {
    refuseCommand(parsed.error.issues[0]?.message ?? 'schema validation failed');
  }
  const input = parsed.data;
  switch (input.kind) {
    case 'upsert': {
      const rawMeta = input.settlementMeta === undefined ? null : input.settlementMeta;
      return {
        kind: 'upsert',
        targetId: input.targetId,
        object: input.object,
        originEpochId: input.originEpochId === undefined ? null : input.originEpochId,
        callerMeta: parseSettlementMetaForObject(input.object, rawMeta, 'caller'),
        blob: input.blob === undefined ? null : input.blob,
      };
    }
    case 'admit-sandbox-allocation': {
      const object = {
        id: input.spec.incarnationId,
        kind: 'sandbox' as const,
        want: 'run' as const,
        spec: input.spec,
      };
      return {
        kind: 'admit-sandbox-allocation',
        targetId: input.targetId,
        object,
        callerMeta: parseSettlementMetaForObject(object, null, 'caller'),
      };
    }
    case 'advance-want': {
      const rawPatch = input.settlementMetaPatch === undefined ? null : input.settlementMetaPatch;
      if (input.want === 'absent') {
        return {
          kind: 'withdraw',
          targetId: input.targetId,
          objectId: input.objectId,
          advanceRequestId: input.advanceRequestId,
          withdrawPatch: parseWithdrawPatchShape(rawPatch),
        };
      }
      return {
        kind: 'stage-transfer',
        targetId: input.targetId,
        objectId: input.objectId,
        advanceRequestId: input.advanceRequestId,
        stagePatch: parseStagePatchShape(rawPatch),
      };
    }
    case 'apply-sync':
      return {
        kind: 'apply-sync',
        targetId: input.targetId,
        inventory: input.inventory,
        observer: input.observer === undefined ? null : input.observer,
        hostRepeatsStops: input.hostRepeatsStops === true,
        repeatedStopIds: input.repeatedStopIds ?? [],
      };
    case 'withdraw-core-sandbox-allocation':
      return {
        kind: 'withdraw-core-sandbox-allocation',
        targetId: input.targetId,
        createRequestId: input.createRequestId,
      };
  }
}

function parseWithdrawPatchShape(
  rawPatch: Record<string, unknown> | null
): ParsedSandboxWithdrawPatch | null {
  if (rawPatch === null) return null;
  const parsed = SandboxWithdrawPatchRawSchema.safeParse(rawPatch);
  if (!parsed.success) {
    refusePatch(rawPatch, 'withdrawal', parsed.error.issues[0]?.message ?? 'schema mismatch');
  }
  const data = parsed.data;
  if (
    data.stopMode === undefined &&
    data.idleDeleteReceiptRequired === undefined &&
    data.bridgeCloseObligationRegistered === undefined &&
    data.deleteObligationRegistered === undefined
  ) {
    return null;
  }
  return {
    stopMode: data.stopMode === undefined ? null : data.stopMode,
    idleDeleteReceiptRequired:
      data.idleDeleteReceiptRequired === undefined ? null : data.idleDeleteReceiptRequired,
    bridgeCloseObligationRegistered:
      data.bridgeCloseObligationRegistered === undefined
        ? null
        : data.bridgeCloseObligationRegistered,
    deleteObligationRegistered:
      data.deleteObligationRegistered === undefined ? null : data.deleteObligationRegistered,
  };
}

function parseStagePatchShape(
  rawPatch: Record<string, unknown> | null
): ParsedTransferStagePatch | null {
  if (rawPatch === null) return null;
  const parsed = TransferStagePatchRawSchema.safeParse(rawPatch);
  if (!parsed.success) {
    refusePatch(rawPatch, 'stage-transfer', parsed.error.issues[0]?.message ?? 'schema mismatch');
  }
  const { stagedExport, stagedCollect } = parsed.data;
  if (stagedExport === undefined && stagedCollect === undefined) return null;
  if (stagedExport !== undefined && stagedCollect !== undefined) {
    refusePatch(rawPatch, 'stage-transfer', 'it names both stagedExport and stagedCollect');
  }
  if (stagedExport !== undefined) {
    return { kind: 'export', stagedExport: closeStagedExport(stagedExport) };
  }
  return { kind: 'collect', stagedCollect: closeStagedCollect(stagedCollect!) };
}

function closeStagedExport(raw: z.output<typeof StagedExportRawSchema>): StoredStagedExportMeta {
  return {
    stagingPath: raw.stagingPath,
    byteLength: raw.byteLength,
    sha256: raw.sha256,
    relativePath: raw.relativePath === undefined ? null : raw.relativePath,
    slot: raw.slot === undefined ? null : raw.slot,
  };
}

function closeStagedCollect(raw: z.output<typeof StagedCollectRawSchema>): StoredStagedCollectMeta {
  return {
    stagingPath: raw.stagingPath,
    byteLength: raw.byteLength,
    sha256: raw.sha256,
    head: raw.head === undefined ? null : raw.head,
    previousHead: raw.previousHead === undefined ? null : raw.previousHead,
    acceptedBase: raw.acceptedBase === undefined ? null : raw.acceptedBase,
    unstable: raw.unstable === undefined ? null : raw.unstable,
  };
}

/** Strict boundary parser for outbox reconciliation commands (B-R1). */
export function parseReconcileOutboxCommand(raw: unknown): {
  readonly targetId: string;
  readonly objectId: string;
  readonly handoffKind: 'image-prepared' | 'sandbox-runtime' | 'storage-binding';
} {
  assertNoExplicitUndefined(raw, 'command', 'outbox reconcile command');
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
  if (isPlainRecord(raw) && Object.values(raw).some((value) => value === undefined)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_sync_rejected',
      'Authoritative Ready context carries an explicit undefined field.'
    );
  }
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
    !HEX_REQUEST_ID_RE.test(row.lastSyncDigest) ||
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

function exactStopConflict(
  existing: Pick<StoredNanoHostDesiredObject, 'objectId' | 'spec' | 'originEpochId'>,
  proof: z.output<typeof ExactStopProofRawSchema>,
  sessionEpoch: string
): string | null {
  const spec = existing.spec;
  if (
    proof.incarnationId !== existing.objectId ||
    proof.incarnationId !== spec.incarnationId ||
    proof.sandboxId !== spec.sandboxId ||
    proof.observingPhysicalEpoch !== sessionEpoch ||
    proof.originPhysicalEpoch !== spec.originPhysicalEpoch ||
    (existing.originEpochId !== null && proof.originPhysicalEpoch !== existing.originEpochId) ||
    proof.originPhysicalEpoch !== sessionEpoch
  ) {
    return `Host Sandbox exact_stop proof (${proof.incarnationId}) conflicts with original incarnation or authenticated readiness for ${existing.objectId}.`;
  }
  if (Object.keys(proof.writerObservation).length > 0) {
    const parsedObs = SandboxStoppedWriterObservationSchema.safeParse(proof.writerObservation);
    if (!parsedObs.success) {
      return `Host Sandbox ${existing.objectId} exact_stop proof carries an invalid writerObservation.`;
    }
    if (
      isPlainRecord(spec.storage) &&
      parsedObs.data.state === 'detached' &&
      (parsedObs.data.storageRef !== spec.storage.storageRef ||
        parsedObs.data.scopeDigest !== spec.storage.scopeDigest ||
        parsedObs.data.attachmentGeneration !== spec.storage.attachmentGeneration)
    ) {
      return `Host Sandbox ${existing.objectId} exact_stop detached writerObservation disagrees with spec.storage.`;
    }
  }
  if (typeof spec.deleteRequestId !== 'string' || !HEX_REQUEST_ID_RE.test(spec.deleteRequestId)) {
    return `Host Sandbox ${existing.objectId} exact_stop requires a valid 64-hex deleteRequestId.`;
  }
  return null;
}

/** Shared object and proof checks. An inapplicable report is never valid retained evidence. */
export function checkDesiredObjectStatus(
  existing: Pick<
    StoredNanoHostDesiredObject,
    'objectId' | 'kind' | 'spec' | 'originEpochId' | 'want'
  > & {
    readonly meta: StoredSettlementMeta;
  },
  status: HostObjectStatus,
  observingEpoch: string
): { readonly kind: 'conflict' | 'non-proof'; readonly reason: string } | null {
  const id = existing.objectId;
  if (status.id !== id || status.kind !== existing.kind) {
    return {
      kind: 'conflict',
      reason: `Host inventory kind ${status.kind} or id ${status.id} disagrees with Core desired object ${id} (${existing.kind}).`,
    };
  }
  if (status.phase === 'running' || status.phase === 'succeeded') {
    if (existing.meta.runSentRevision === null) {
      return {
        kind: 'non-proof',
        reason: `Host reported ${status.phase} for ${id} whose Run was never emitted.`,
      };
    }
    if ((status.phase === 'running') !== (existing.kind === 'sandbox')) {
      return {
        kind: 'non-proof',
        reason: `Host ${existing.kind} object ${id} cannot report phase ${status.phase}.`,
      };
    }
  }
  if (status.phase !== 'absent') return null;
  const proof = status.proof;
  if (proof.kind === 'exact_stop') {
    if (existing.kind !== 'sandbox' || existing.meta.metaKind !== 'sandbox') {
      return {
        kind: 'non-proof',
        reason: `exact stop proof cannot discharge ${existing.kind} object ${id}.`,
      };
    }
    const reason = exactStopConflict(existing, proof, observingEpoch);
    if (reason !== null) return { kind: 'conflict', reason };
  }
  if (existing.want === 'run') {
    return { kind: 'non-proof', reason: `Host reported absent for ${id} while its want is run.` };
  }
  if (proof.kind === 'never_started') {
    if (existing.originEpochId !== observingEpoch) {
      return {
        kind: 'non-proof',
        reason: `never_started from Epoch ${observingEpoch} cannot prove ${id} never started in its origin Epoch ${String(existing.originEpochId)}.`,
      };
    }
    if (existing.meta.absentSentRevision === null) {
      return {
        kind: 'non-proof',
        reason: `never_started refused because Absent for ${id} was never sent.`,
      };
    }
  }
  if (
    proof.kind === 'epoch_replacement' &&
    (proof.originPhysicalEpoch !== existing.originEpochId ||
      proof.observingPhysicalEpoch !== observingEpoch ||
      proof.observingPhysicalEpoch === proof.originPhysicalEpoch)
  ) {
    return {
      kind: 'non-proof',
      reason: `Host epoch_replacement proof for ${id} has inconsistent Epochs.`,
    };
  }
  return null;
}

function validateExactStopProofAgainstSandboxSpec(
  proof: z.output<typeof ExactStopProofRawSchema>,
  spec: HostSandboxObjectSpec,
  objectId: string
): StoredExactStopProof {
  const reason = exactStopConflict(
    { objectId, spec, originEpochId: spec.originPhysicalEpoch },
    proof,
    spec.originPhysicalEpoch
  );
  if (reason !== null)
    throw new NanoHostDesiredObjectsRefusal('nanohost_object_protocol_fault', reason);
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

function metaRefusal(
  source: 'stored' | 'caller',
  message: string,
  code:
    | 'nanohost_object_protocol_fault'
    | 'nanohost_object_spec_conflict' = 'nanohost_object_protocol_fault'
): NanoHostDesiredObjectsRefusal {
  return new NanoHostDesiredObjectsRefusal(code, message, source === 'caller' ? 400 : 409);
}

function sentFromRaw(data: {
  readonly runSentRevision?: number | null | undefined;
  readonly absentSentRevision?: number | null | undefined;
  readonly forgetSentRevision?: number | null | undefined;
  readonly refusedEvidence?: readonly StoredRefusedEvidenceEntry[] | undefined;
}): StoredSentRevisionsCommon {
  return {
    runSentRevision: data.runSentRevision === undefined ? null : data.runSentRevision,
    absentSentRevision: data.absentSentRevision === undefined ? null : data.absentSentRevision,
    forgetSentRevision: data.forgetSentRevision === undefined ? null : data.forgetSentRevision,
    refusedEvidence: data.refusedEvidence === undefined ? [] : data.refusedEvidence,
  };
}

/**
 * B-R1: The one closed per-kind `settlement_meta_json` decoder. It takes the already parsed
 * desired object, so the Sandbox spec is parsed once, by the object parser that produced it.
 * Stored metadata must carry every field (SQL NULL is not a legal form); caller metadata may omit
 * optional wire keys but never carries an explicit `undefined` or a reserved protocol field.
 */
function parseSettlementMetaForObject(
  object: HostDesiredObject,
  rawObj: Record<string, unknown> | null,
  source: 'stored'
): StoredSettlementMeta;
function parseSettlementMetaForObject(
  object: HostDesiredObject,
  rawObj: Record<string, unknown> | null,
  source: 'caller'
): CallerSettlementMeta;
function parseSettlementMetaForObject(
  object: HostDesiredObject,
  rawObj: Record<string, unknown> | null,
  source: 'stored' | 'caller'
): CallerSettlementMeta {
  const objectId = object.id;
  if (source === 'stored' && rawObj === null) {
    throw metaRefusal(
      source,
      `Retained desired object ${objectId} settlement_meta_json is SQL NULL; every kind carries its sent revision stamps.`
    );
  }
  const obj: Record<string, unknown> = rawObj === null ? {} : rawObj;
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      throw metaRefusal(
        source,
        `Settlement metadata for ${objectId} has an explicit undefined ${key}.`
      );
    }
    if (source === 'caller' && PROTOCOL_ONLY_META_KEYS.has(key)) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_spec_conflict',
        `Caller cannot supply reserved settlement metadata field ${key}.`,
        409
      );
    }
  }
  const conflictCode =
    source === 'caller' ? 'nanohost_object_spec_conflict' : 'nanohost_object_protocol_fault';

  if (object.kind === 'image') {
    const specOp = object.spec.operation;
    const hasAnyPreparedKey = PREPARED_IMAGE_DETECTION_KEYS.some((k) => Object.hasOwn(obj, k));
    if (specOp === 'build' || hasAnyPreparedKey) {
      if (specOp === 'inspect' || specOp === 'presence') {
        throw metaRefusal(
          source,
          `Image ${objectId} with spec operation ${specOp} cannot carry prepared-image metadata.`
        );
      }
      const expectedOp = specOp === 'build' ? 'image.build' : 'image.acquire';
      if (source === 'stored') {
        const parsed = StoredImagePreparedMetaSchema.safeParse(obj);
        if (!parsed.success) {
          throw metaRefusal(
            source,
            `Prepared image ${objectId} settlement metadata is incomplete or invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
          );
        }
        const data = parsed.data;
        if (data.operation !== expectedOp) {
          throw metaRefusal(
            source,
            `Prepared image ${objectId} metadata operation ${data.operation} disagrees with spec operation ${specOp}.`
          );
        }
        if (data.operation === 'image.build' && data.originalExecutionRef !== null) {
          throw metaRefusal(
            source,
            `Image build ${objectId} has no Core execution step and cannot bind originalExecutionRef.`
          );
        }
        return {
          metaKind: 'image-prepared',
          operation: data.operation,
          authoredArtifactId: data.authoredArtifactId,
          authoredArtifactVersion: 1,
          authoredContentDigest: data.authoredContentDigest,
          inputDigest: data.inputDigest,
          originalExecutionRef: data.originalExecutionRef,
          requiresNativeImageHandoff: data.requiresNativeImageHandoff,
          ...sentFromRaw(data),
        };
      }
      const parsed = ImagePreparedMetaRawSchema.safeParse(obj);
      if (!parsed.success) {
        throw metaRefusal(
          source,
          `Prepared image ${objectId} settlement metadata is incomplete or invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
        );
      }
      const data = parsed.data;
      if (data.operation !== expectedOp) {
        throw metaRefusal(
          source,
          `Prepared image ${objectId} metadata operation ${data.operation} disagrees with spec operation ${specOp}.`
        );
      }
      const originalExecutionRef =
        data.originalExecutionRef === undefined ? null : data.originalExecutionRef;
      if (data.operation === 'image.build' && originalExecutionRef !== null) {
        throw metaRefusal(
          source,
          `Image build ${objectId} has no Core execution step and cannot bind originalExecutionRef.`
        );
      }
      return {
        metaKind: 'image-prepared',
        operation: data.operation,
        authoredArtifactId: data.authoredArtifactId,
        authoredArtifactVersion: 1,
        authoredContentDigest: data.authoredContentDigest,
        inputDigest: data.inputDigest,
        originalExecutionRef,
        requiresNativeImageHandoff:
          data.requiresNativeImageHandoff === undefined ? null : data.requiresNativeImageHandoff,
        ...sentFromRaw(data),
      };
    }
    const parsed =
      source === 'stored'
        ? StoredImageUnpreparedMetaSchema.safeParse(obj)
        : ImageUnpreparedMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw metaRefusal(
        source,
        `Unprepared image ${objectId} settlement metadata contains invalid or alien fields: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    return { metaKind: 'image-unprepared', ...sentFromRaw(parsed.data) };
  }

  if (object.kind === 'sandbox') {
    const spec = object.spec;
    if (
      !isEntityId('sbxi', objectId) ||
      spec.incarnationId !== objectId ||
      spec.sandboxId !== objectId ||
      spec.backendSessionId !== objectId
    ) {
      throw metaRefusal(
        source,
        `Sandbox desired object ${objectId} must be a valid sbxi entity matching spec incarnationId, sandboxId, and backendSessionId.`
      );
    }
    const parsed =
      source === 'stored'
        ? StoredSandboxMetaSchema.safeParse(obj)
        : SandboxMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw metaRefusal(
        source,
        `Sandbox ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    const data = parsed.data;
    const attemptId = data.attemptId === undefined ? null : data.attemptId;
    const createRequestId = data.createRequestId === undefined ? null : data.createRequestId;
    if (attemptId !== null && attemptId !== spec.attemptId) {
      throw metaRefusal(
        source,
        `Sandbox ${objectId} metadata attemptId disagrees with spec.attemptId.`,
        conflictCode
      );
    }
    if (createRequestId !== null && createRequestId !== spec.createRequestId) {
      throw metaRefusal(
        source,
        `Sandbox ${objectId} metadata createRequestId disagrees with spec.createRequestId.`,
        conflictCode
      );
    }
    const rawProof = data.retainedExactStopProof === undefined ? null : data.retainedExactStopProof;
    return {
      metaKind: 'sandbox',
      originalExecutionRef:
        data.originalExecutionRef === undefined ? null : data.originalExecutionRef,
      attemptId,
      createRequestId,
      stopMode: data.stopMode === undefined ? null : data.stopMode,
      idleDeleteReceiptRequired:
        data.idleDeleteReceiptRequired === undefined ? null : data.idleDeleteReceiptRequired,
      bridgeCloseObligationRegistered:
        data.bridgeCloseObligationRegistered === undefined
          ? null
          : data.bridgeCloseObligationRegistered,
      deleteObligationRegistered:
        data.deleteObligationRegistered === undefined ? null : data.deleteObligationRegistered,
      retainedExactStopProof:
        rawProof === null
          ? null
          : validateExactStopProofAgainstSandboxSpec(rawProof, spec, objectId),
      ...(data.neverStarted ? { neverStarted: true as const } : {}),
      ...sentFromRaw(data),
    };
  }

  if (object.kind === 'storage') {
    const parsed =
      source === 'stored'
        ? StoredStorageMetaSchema.safeParse(obj)
        : StorageMetaRawSchema.safeParse(obj);
    if (!parsed.success) {
      throw metaRefusal(
        source,
        `Storage ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
      );
    }
    const data = parsed.data;
    return {
      metaKind: 'storage',
      retirementInspection:
        data.retirementInspection === undefined ? null : data.retirementInspection,
      writerHold: data.writerHold === undefined ? null : data.writerHold,
      ...sentFromRaw(data),
    };
  }

  const spec = object.spec;
  const parsed =
    source === 'stored'
      ? StoredTransferMetaSchema.safeParse(obj)
      : TransferMetaRawSchema.safeParse(obj);
  if (!parsed.success) {
    throw metaRefusal(
      source,
      `Transfer ${objectId} settlement metadata is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}.`
    );
  }
  const data = parsed.data;
  const stagedExport =
    data.stagedExport === undefined || data.stagedExport === null
      ? null
      : closeStagedExport(data.stagedExport);
  const stagedCollect =
    data.stagedCollect === undefined || data.stagedCollect === null
      ? null
      : closeStagedCollect(data.stagedCollect);
  const stageError = transferStageConflict(spec, stagedExport, stagedCollect);
  if (stageError !== null) {
    throw metaRefusal(source, `Transfer ${objectId} ${stageError}`, conflictCode);
  }
  return {
    metaKind: 'transfer',
    stagedExport,
    stagedCollect,
    ...sentFromRaw(data),
  };
}

/**
 * The one check that staged transfer metadata fits the transfer spec. Returns the reason for a
 * conflict, or `null` when the staging is legal for this spec.
 */
export function transferStageConflict(
  spec: HostTransferObjectSpec,
  stagedExport: StoredStagedExportMeta | null,
  stagedCollect: StoredStagedCollectMeta | null
): string | null {
  if (stagedExport !== null) {
    if (spec.operation !== 'export') {
      return `operation ${spec.operation} cannot carry stagedExport metadata.`;
    }
    if (stagedExport.relativePath !== null && stagedExport.relativePath !== spec.relativePath) {
      return 'stagedExport relativePath disagrees with spec.';
    }
    if (stagedExport.slot !== null && stagedExport.slot !== spec.slot) {
      return 'stagedExport slot disagrees with spec.';
    }
  }
  if (stagedCollect !== null) {
    if (spec.operation !== 'collect' || spec.mode !== 'capture') {
      return `operation ${spec.operation} cannot carry stagedCollect metadata.`;
    }
  }
  return null;
}

/** Parses a raw `(kind, spec)` pair once into the typed desired object (raw source, B-R1). */
function parseRawObjectForMeta(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  objectId: string,
  source: 'stored' | 'caller'
): HostDesiredObject {
  const parsed = HostDesiredObjectSchema.safeParse({ id: objectId, kind, want: 'run', spec });
  if (!parsed.success) {
    throw metaRefusal(
      source,
      `Desired object ${objectId} (${kind}) spec failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid spec'}.`
    );
  }
  return parsed.data;
}

function decodeSettlementMetaJson(
  object: HostDesiredObject,
  rawJson: string | null
): StoredSettlementMeta {
  if (typeof rawJson !== 'string') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${object.id} settlement_meta_json is missing; every kind carries its sent revision stamps.`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (cause) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${object.id} settlement_meta_json is not valid JSON.`,
      undefined,
      { cause }
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${object.id} settlement_meta_json must be a JSON object.`
    );
  }
  return parseSettlementMetaForObject(object, parsed, 'stored');
}

/** Strictly parses raw `host_desired_objects.settlement_meta_json` for a raw spec (B-R1). */
export function parseStoredSettlementMetaJson(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawJson: string | null,
  objectId: string
): StoredSettlementMeta {
  return decodeSettlementMetaJson(parseRawObjectForMeta(kind, spec, objectId, 'stored'), rawJson);
}

/** Strictly parses raw caller `upsert.settlementMeta` for a raw spec (B-R1). */
export function parseCallerSettlementMeta(
  kind: 'image' | 'sandbox' | 'storage' | 'transfer',
  spec: Readonly<Record<string, unknown>>,
  rawMeta: Record<string, unknown> | null,
  objectId: string
): CallerSettlementMeta {
  return parseSettlementMetaForObject(
    parseRawObjectForMeta(kind, spec, objectId, 'caller'),
    rawMeta,
    'caller'
  );
}

/**
 * Complete stored-row serializer for `host_desired_objects.settlement_meta_json` (FORMAT-02).
 * Every kind writes every closed field, including the three sent stamps; SQL NULL is never written.
 */
export function serializeStoredSettlementMetaForDb(
  meta: StoredSettlementMeta
): Record<string, unknown> {
  const sentCommon = {
    runSentRevision: meta.runSentRevision,
    absentSentRevision: meta.absentSentRevision,
    forgetSentRevision: meta.forgetSentRevision,
    refusedEvidence: meta.refusedEvidence.map((entry) => ({
      seq: entry.seq,
      epoch: entry.epoch,
      reason: entry.reason,
    })),
  };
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
    return sentCommon;
  }
  if (meta.metaKind === 'sandbox') {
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
      ...(meta.neverStarted ? { neverStarted: true } : {}),
      ...sentCommon,
    };
  }
  if (meta.metaKind === 'storage') {
    return {
      retirementInspection: meta.retirementInspection,
      writerHold: meta.writerHold,
      ...sentCommon,
    };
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
    if (meta.neverStarted) out.neverStarted = true;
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
  const fault = (detail: string, options?: ErrorOptions): NanoHostDesiredObjectsRefusal =>
    new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained desired object ${String(row.objectId)} ${detail}`,
      409,
      options
    );
  if (row.schemaVersion !== 1) {
    throw fault(`has unsupported FORMAT-02 schema_version ${String(row.schemaVersion)}.`);
  }
  if (
    typeof row.targetId !== 'string' ||
    row.targetId.length === 0 ||
    typeof row.objectId !== 'string' ||
    row.objectId.length === 0
  ) {
    throw fault('has an empty or non-text target_id or object_id.');
  }
  if (row.everContacted !== 0 && row.everContacted !== 1 && row.everContacted !== 2) {
    throw fault(`ever_contacted (${String(row.everContacted)}) is outside {0, 1, 2}.`);
  }
  if (
    typeof row.desiredRevision !== 'number' ||
    !Number.isSafeInteger(row.desiredRevision) ||
    row.desiredRevision < 1
  ) {
    throw fault(`has invalid desired_revision (${String(row.desiredRevision)}).`);
  }
  for (const [column, value] of [
    ['created_at', row.createdAt],
    ['updated_at', row.updatedAt],
  ] as const) {
    if (typeof value !== 'string' || value.length === 0) {
      throw fault(`has an empty or non-text ${column}.`);
    }
  }
  for (const [column, value] of [
    ['settled_at', row.settledAt],
    ['forgotten_at', row.forgottenAt],
  ] as const) {
    if (value !== null && (typeof value !== 'string' || value.length === 0)) {
      throw fault(`has an invalid ${column}.`);
    }
  }
  if (row.forgottenAt !== null && row.want !== 'forget') {
    throw fault(`is closed (forgotten_at) with want ${String(row.want)}.`);
  }
  if (
    row.originEpochId !== null &&
    (typeof row.originEpochId !== 'string' || !isEntityId('hepoch', row.originEpochId))
  ) {
    throw fault('has an invalid origin_epoch_id.');
  }
  const observedEpoch: unknown = row.lastObservedEpoch;
  const observedSeq: unknown = row.lastObservedSeq;
  const observedAttempt: unknown = row.lastObservedAttempt;
  if ((observedEpoch === null) !== (observedSeq === null)) {
    throw fault('has a partial last_observed_{epoch,seq} coordinate.');
  }
  if (
    observedEpoch !== null &&
    (typeof observedEpoch !== 'string' || !isEntityId('hepoch', observedEpoch))
  ) {
    throw fault('has an invalid last_observed_epoch.');
  }
  if (
    observedSeq !== null &&
    (typeof observedSeq !== 'number' || !Number.isSafeInteger(observedSeq) || observedSeq < 1)
  ) {
    throw fault('has an invalid last_observed_seq.');
  }
  if (
    observedAttempt !== null &&
    (typeof observedAttempt !== 'number' ||
      !Number.isSafeInteger(observedAttempt) ||
      observedAttempt < 0 ||
      observedEpoch === null)
  ) {
    throw fault('has an invalid last_observed_attempt.');
  }
  if (typeof row.specJson !== 'string') {
    throw fault('spec_json is missing.');
  }
  let rawSpec: unknown;
  try {
    rawSpec = JSON.parse(row.specJson);
  } catch (cause) {
    throw fault('spec_json is not valid JSON.', { cause });
  }
  if (!isPlainRecord(rawSpec)) {
    throw fault('spec_json must be a JSON object.');
  }
  if (sha256CanonicalJson(rawSpec) !== row.specDigest) {
    throw fault('spec_json disagrees with its immutable spec_digest.');
  }
  const parsedObject = HostDesiredObjectSchema.safeParse({
    id: row.objectId,
    kind: row.kind,
    want: row.want,
    spec: rawSpec,
  });
  if (!parsedObject.success) {
    throw fault(
      `(${String(row.kind)}) spec_json failed schema validation: ${parsedObject.error.issues[0]?.message ?? 'invalid spec'}.`
    );
  }
  const object = parsedObject.data;
  if (object.kind === 'sandbox') {
    const s = object.spec;
    if (!isEntityId('hepoch', s.originPhysicalEpoch)) {
      throw fault('has an invalid Sandbox originPhysicalEpoch.');
    }
    if (row.originEpochId !== s.originPhysicalEpoch) {
      throw fault('origin_epoch_id disagrees with spec.originPhysicalEpoch.');
    }
  }
  let lastStatus: HostObjectStatus | null = null;
  if (row.lastStatusJson !== null) {
    if (typeof row.lastStatusJson !== 'string') {
      throw fault('last_status_json is not text.');
    }
    let rawStatus: unknown;
    try {
      rawStatus = JSON.parse(row.lastStatusJson);
    } catch (cause) {
      throw fault('last_status_json is not valid JSON.', { cause });
    }
    const parsedStatus = HostObjectStatusSchema.safeParse(rawStatus);
    if (!parsedStatus.success) {
      throw fault('last_status_json failed schema validation.');
    }
    lastStatus = parsedStatus.data;
    if (
      object.kind === 'image' &&
      object.spec.operation === 'presence' &&
      lastStatus.phase === 'succeeded'
    ) {
      const answer = HostImagePresenceResultSchema.safeParse(lastStatus.result);
      if (!answer.success || answer.data.digest !== object.spec.imageDigest) {
        throw fault('Retained archive presence result does not match its request.');
      }
    }
  }
  const meta = decodeSettlementMetaJson(object, row.settlementMetaJson);
  const contactLevel: 0 | 1 | 2 = row.everContacted;
  // Cross-field FORMAT-02 invariants: the stamps, the exposure level and the status agree.
  if (
    (row.want === 'run' &&
      (meta.absentSentRevision !== null || meta.forgetSentRevision !== null)) ||
    (row.want === 'absent' && meta.forgetSentRevision !== null)
  ) {
    throw fault(`want ${row.want} carries a sent stamp for a later want.`);
  }
  const exposed = meta.runSentRevision !== null || meta.absentSentRevision !== null;
  if (exposed !== (contactLevel !== 0)) {
    throw fault('has inconsistent Run or Absent emission stamps and Host contact.');
  }
  if (
    (lastStatus !== null) !== (contactLevel === 2) ||
    (observedEpoch !== null) !== (contactLevel === 2)
  ) {
    throw fault('has inconsistent last_status_json, observation coordinate and Host contact.');
  }
  if (lastStatus !== null && typeof observedEpoch === 'string') {
    const issue = checkDesiredObjectStatus(
      {
        objectId: object.id,
        kind: object.kind,
        want: object.want,
        spec: rawSpec,
        originEpochId: row.originEpochId,
        meta,
      },
      lastStatus,
      observedEpoch
    );
    if (issue !== null) throw fault(issue.reason);
  }
  const record: StoredNanoHostDesiredObject = {
    targetId: row.targetId,
    objectId: row.objectId,
    kind: object.kind,
    want: object.want,
    spec: rawSpec,
    specDigest: row.specDigest,
    desiredRevision: row.desiredRevision,
    everContacted: contactLevel >= 1,
    contactLevel,
    hostReported: contactLevel === 2,
    originEpochId: row.originEpochId,
    settlementMeta: serializeStoredSettlementMeta(meta),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastObservedEpoch: row.lastObservedEpoch,
    lastObservedSeq: row.lastObservedSeq,
    lastObservedAttempt: row.lastObservedAttempt,
    lastStatus,
    settledAt: row.settledAt,
    forgottenAt: row.forgottenAt,
  };
  return { record, meta, object };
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
  if (row.state !== 'pending' && row.state !== 'completed') {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} has unknown state ${String(row.state)}.`
    );
  }
  if (
    typeof row.createdAt !== 'string' ||
    row.createdAt.length === 0 ||
    typeof row.originalKey !== 'string' ||
    row.originalKey.length === 0 ||
    typeof row.resultDigest !== 'string' ||
    row.resultDigest.length === 0 ||
    typeof row.projectionJson !== 'string'
  ) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} has an empty or non-text key, digest, projection or created_at.`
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
  } catch (cause) {
    throw new NanoHostDesiredObjectsRefusal(
      'nanohost_object_protocol_fault',
      `Retained handoff outbox row ${row.handoffId} projection_json is not valid JSON.`,
      undefined,
      { cause }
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
    if (
      d.requestId !== row.objectId ||
      d.resultDigest !== row.resultDigest ||
      row.originalKey !== row.objectId
    ) {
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
    if (
      row.originalKey !== parsed.data.deleteRequestId ||
      parsed.data.receiptResult.requestId !== parsed.data.deleteRequestId ||
      row.resultDigest !== sha256CanonicalJson(parsed.data.receiptResult) ||
      parsed.data.receiptResult.incarnationId !== row.objectId
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained sandbox-runtime outbox row ${row.handoffId} key or digest disagrees with its projection.`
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
    if (
      parsed.data.originalKey !== row.originalKey ||
      parsed.data.resultDigest !== row.resultDigest
    ) {
      throw new NanoHostDesiredObjectsRefusal(
        'nanohost_object_protocol_fault',
        `Retained storage-binding outbox row ${row.handoffId} key or digest disagrees with its projection.`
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
  // The record comes from the strict row decoder, which already parsed this Sandbox spec once.
  const spec = record.spec as HostSandboxObjectSpec;
  if (
    exactStopConflict(record, proof, spec.originPhysicalEpoch) !== null ||
    proof.incarnationId !== request.incarnationId ||
    (request.sandboxId !== undefined && proof.sandboxId !== request.sandboxId) ||
    (request.originPhysicalEpoch !== undefined &&
      proof.originPhysicalEpoch !== request.originPhysicalEpoch) ||
    (request.observingPhysicalEpoch !== undefined &&
      proof.observingPhysicalEpoch !== request.observingPhysicalEpoch) ||
    (request.deleteRequestId !== undefined && spec.deleteRequestId !== request.deleteRequestId)
  )
    return false;
  return true;
}
