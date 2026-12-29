import { HOST_OBJECT_BLOB_MAX_BYTES } from '@openkit/protocol';
import { z } from 'zod';

/** Maximum serialized UTF-8 byte length for one bounded Host desired-set or inventory snapshot (R2). */
export const NANOHOST_OBJECT_EXCHANGE_MAX_BYTES = 1024 * 1024;

/** Maximum desired objects in one Host snapshot; exceeding this is a typed error, not paging (R2). */
export const NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS = 256;

/** Objects budgeted per concurrent Sandbox (active Sandbox, closing predecessor, transfer, storage/image). */
export const NANOHOST_OBJECTS_PER_SANDBOX_BUDGET = 4;

/** Maximum concurrent Sandboxes derived from the single-snapshot object bound. */
export const NANOHOST_MAX_SANDBOX_SLOTS = Math.floor(
  NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS / NANOHOST_OBJECTS_PER_SANDBOX_BUDGET
);

/** Maximum interval between periodic Host snapshot exchanges; also the sole lease renewal (R2). */
export const NANOHOST_OBJECT_EXCHANGE_INTERVAL_MS = 5_000;

/** Canonical private HTTP/2 route for the Host object-exchange snapshot (R1, R2). */
export const NANOHOST_OBJECT_EXCHANGE_PATH = '/api/nanohost/transport/objects/exchange' as const;

/** Canonical object-bound bulk byte routes (never inline in the bounded snapshot). */
export const NANOHOST_OBJECT_BYTE_PATHS = {
  buildInput: '/api/nanohost/transport/objects/bytes/build-input',
  importSource: '/api/nanohost/transport/objects/bytes/import',
  exportUpload: '/api/nanohost/transport/objects/bytes/export',
  collectChecks: '/api/nanohost/transport/objects/bytes/collect-checks',
  collectUpload: '/api/nanohost/transport/objects/bytes/collect',
} as const;

const NonEmptyBoundedStringSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !/[\r\n\0]/.test(value), { message: 'Value contains control characters.' });

const Sha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const PhysicalEpochSchema = z.string().min(1).max(128);
const ObjectIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\r\n\0]/.test(value), {
    message: 'Object ID contains control characters.',
  });

/** Closed object kind set: image, sandbox, storage, transfer (compare.md Correction 1). */
export const HostObjectKindSchema = z.enum(['image', 'sandbox', 'storage', 'transfer']);
export type HostObjectKind = z.infer<typeof HostObjectKindSchema>;

/** Strictly forward-only Core desired intent per object: run -> absent -> forget (derivation.md (a)). */
export const HostObjectWantSchema = z.enum(['run', 'absent', 'forget']);
export type HostObjectWant = z.infer<typeof HostObjectWantSchema>;

/** Ordinal for monotonic forward-only want comparisons. */
export const HOST_OBJECT_WANT_ORDER: Readonly<Record<HostObjectWant, number>> = {
  run: 0,
  absent: 1,
  forget: 2,
};

/** Closed Host observed status phase set (derivation.md (a), (c)). */
export const HostObjectPhaseSchema = z.enum([
  'queued',
  'attempting',
  'running',
  'succeeded',
  'failed',
  'unknown',
  'releasing',
  'absent',
]);
export type HostObjectPhase = z.infer<typeof HostObjectPhaseSchema>;

/** Image operation object spec (acquire, build, inspect, presence). Build Dockerfile bytes stream separately. */
export const HostImageAcquireSpecSchema = z
  .object({
    operation: z.literal('acquire'),
    imageReference: NonEmptyBoundedStringSchema,
  })
  .strict();

export const HostImageBuildEgressSchema = z
  .object({
    host: NonEmptyBoundedStringSchema,
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export const HostImageBuildSpecSchema = z
  .object({
    operation: z.literal('build'),
    contextRef: NonEmptyBoundedStringSchema,
    contextDigest: Sha256DigestSchema,
    dockerfileDigest: Sha256DigestSchema,
    dockerfileByteLength: z.number().int().min(1).max(HOST_OBJECT_BLOB_MAX_BYTES),
    arguments: z.record(z.string(), z.string()),
    argumentsDigest: Sha256DigestSchema,
    egress: z.array(HostImageBuildEgressSchema),
    layerLimit: z.number().int().positive(),
    outputLimitBytes: z.number().int().positive(),
    timeLimitSeconds: z.number().int().positive(),
  })
  .strict();

export const HostImageInspectSpecSchema = z
  .object({
    operation: z.literal('inspect'),
    imageDigest: Sha256DigestSchema,
  })
  .strict();

export const HostImagePresenceSpecSchema = z
  .object({
    operation: z.literal('presence'),
    imageDigest: Sha256DigestSchema,
  })
  .strict();

/** A successful read of the local archive state. The digest identifies the query even on a miss. */
export const HostImagePresenceResultSchema = z
  .object({
    digest: Sha256DigestSchema,
    presence: z.enum(['present', 'absent', 'unreadable']),
  })
  .strict();

export const HostImageObjectSpecSchema = z.discriminatedUnion('operation', [
  HostImageAcquireSpecSchema,
  HostImageBuildSpecSchema,
  HostImageInspectSpecSchema,
  HostImagePresenceSpecSchema,
]);
export type HostImageObjectSpec = z.infer<typeof HostImageObjectSpecSchema>;

/** Sandbox incarnation object spec folding create, bridge open/close and delete (compare.md Correction 1). */
export const HostSandboxStorageTargetSpecSchema = z
  .object({
    target: NonEmptyBoundedStringSchema,
    volumeRef: NonEmptyBoundedStringSchema,
  })
  .strict();

export const HostSandboxStorageSpecSchema = z
  .object({
    attachmentGeneration: z.number().int().positive(),
    layoutDigest: Sha256DigestSchema,
    scopeDigest: Sha256DigestSchema,
    storageRef: NonEmptyBoundedStringSchema,
    targets: z.array(HostSandboxStorageTargetSpecSchema).min(1),
  })
  .strict();

export const HostSandboxObjectSpecSchema = z
  .object({
    incarnationId: NonEmptyBoundedStringSchema,
    sandboxId: NonEmptyBoundedStringSchema,
    attemptId: NonEmptyBoundedStringSchema,
    leaseId: NonEmptyBoundedStringSchema,
    packageSnapshotId: NonEmptyBoundedStringSchema,
    backendSessionId: NonEmptyBoundedStringSchema,
    originPhysicalEpoch: PhysicalEpochSchema,
    createRequestId: NonEmptyBoundedStringSchema,
    deleteRequestId: NonEmptyBoundedStringSchema,
    bridgeOpenRequestId: NonEmptyBoundedStringSchema.optional(),
    bridgeCloseRequestId: NonEmptyBoundedStringSchema.optional(),
    imageDigest: Sha256DigestSchema,
    sandboxBindingRef: NonEmptyBoundedStringSchema,
    sandboxIntegrationBindingRef: NonEmptyBoundedStringSchema,
    policyIntent: z.record(z.string(), z.unknown()),
    storage: HostSandboxStorageSpecSchema,
    /** Complete static non-secret create input preserved verbatim for ReceiptStore verification. */
    createInput: z.record(z.string(), z.unknown()),
  })
  .strict();
export type HostSandboxObjectSpec = z.infer<typeof HostSandboxObjectSpecSchema>;

/** Storage operation object spec (inspect, purge). */
export const HostStorageObjectSpecSchema = z
  .object({
    operation: z.enum(['inspect', 'purge']),
    storageRef: NonEmptyBoundedStringSchema,
    attachmentGeneration: z.number().int().positive(),
  })
  .strict();
export type HostStorageObjectSpec = z.infer<typeof HostStorageObjectSpecSchema>;

const TRANSFER_PATH_MAX_BYTES = 4096;

/** Both the final path in the object and its canonical ASCII header must fit NanoHost. */
export function encodeHostTransferPath(path: string): string | null {
  if (Buffer.byteLength(path) > TRANSFER_PATH_MAX_BYTES || /[\p{Cc}\p{Cs}\\]/u.test(path))
    return null;
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) return null;
  const header = segments.map(encodeURIComponent).join('/');
  return header.length <= TRANSFER_PATH_MAX_BYTES ? header : null;
}

/** A transfer header must use the exact spelling the sender would produce. */
export function decodeHostTransferPath(header: string): string | null {
  if (header.length > TRANSFER_PATH_MAX_BYTES) return null;
  let path: string;
  try {
    path = decodeURIComponent(header);
  } catch {
    return null;
  }
  return encodeHostTransferPath(path) === header ? path : null;
}

/** New transfers only. The structural specs below also read retained objects and journals. */
export const HostTransferPathSchema = z
  .string()
  .refine((path) => encodeHostTransferPath(path) !== null, {
    message: 'Invalid NanoHost transfer path.',
  });

/** Transfer object spec (import, export, collect). Secrets and raw bytes never appear here (R6). */
export const HostTransferImportSpecSchema = z
  .object({
    operation: z.literal('import'),
    incarnationId: NonEmptyBoundedStringSchema,
    sandboxId: NonEmptyBoundedStringSchema,
    attachmentGeneration: z.number().int().positive(),
    slot: NonEmptyBoundedStringSchema,
    relativePath: NonEmptyBoundedStringSchema,
    entryKind: z.enum(['file', 'directory']),
    executable: z.boolean().optional(),
    byteLength: z.number().int().nonnegative().optional(),
    /** Present only for non-secret file imports; omitted for credential slots (R6). */
    sha256: Sha256DigestSchema.optional(),
    credentialSlot: z.boolean().optional(),
    hasProviderBinding: z.boolean().optional(),
  })
  .strict();

export const HostTransferExportSpecSchema = z
  .object({
    operation: z.literal('export'),
    incarnationId: NonEmptyBoundedStringSchema,
    sandboxId: NonEmptyBoundedStringSchema,
    slot: NonEmptyBoundedStringSchema,
    relativePath: NonEmptyBoundedStringSchema,
    presence: z.enum(['required', 'optional']),
    purpose: z.enum(['terminal', 'artifact-submission']),
    maxByteLength: z.number().int().positive(),
    terminalBarrierProved: z.boolean().optional(),
    finalStatusAccepted: z.boolean().optional(),
    submissionRequestId: NonEmptyBoundedStringSchema.optional(),
    turnId: NonEmptyBoundedStringSchema.optional(),
    launchId: NonEmptyBoundedStringSchema.optional(),
    packageSnapshotId: NonEmptyBoundedStringSchema.optional(),
    leaseId: NonEmptyBoundedStringSchema.optional(),
    backendSessionId: NonEmptyBoundedStringSchema.optional(),
  })
  .strict();

export const HostTransferCollectSpecSchema = z
  .object({
    operation: z.literal('collect'),
    incarnationId: NonEmptyBoundedStringSchema,
    sandboxId: NonEmptyBoundedStringSchema,
    mode: z.enum(['baseline', 'capture']),
    storageRef: NonEmptyBoundedStringSchema,
    scopeDigest: Sha256DigestSchema,
    attachmentGeneration: z.number().int().positive(),
    workSlot: NonEmptyBoundedStringSchema,
    collectionId: NonEmptyBoundedStringSchema,
    acceptedBase: z.record(z.string(), z.unknown()).nullable(),
    lastCaptured: z.record(z.string(), z.unknown()).nullable(),
    hasCredentialChecks: z.boolean(),
    attemptNonce: NonEmptyBoundedStringSchema,
  })
  .strict();

export const HostTransferObjectSpecSchema = z.discriminatedUnion('operation', [
  HostTransferImportSpecSchema,
  HostTransferExportSpecSchema,
  HostTransferCollectSpecSchema,
]);
export type HostTransferObjectSpec = z.infer<typeof HostTransferObjectSpecSchema>;

/** Collect has no byte-route path. Every new import or export must have a usable one. */
export function hasValidTransferPath(spec: HostTransferObjectSpec): boolean {
  return (
    spec.operation === 'collect' || HostTransferPathSchema.safeParse(spec.relativePath).success
  );
}

/** One immutable object in Core's desired set for a Host (derivation.md (a)). */
export const HostDesiredObjectSchema = z.discriminatedUnion('kind', [
  z
    .object({
      id: ObjectIdSchema,
      kind: z.literal('image'),
      want: HostObjectWantSchema,
      spec: HostImageObjectSpecSchema,
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: z.literal('sandbox'),
      want: HostObjectWantSchema,
      spec: HostSandboxObjectSpecSchema,
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: z.literal('storage'),
      want: HostObjectWantSchema,
      spec: HostStorageObjectSpecSchema,
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: z.literal('transfer'),
      want: HostObjectWantSchema,
      spec: HostTransferObjectSpecSchema,
    })
    .strict(),
]);
export type HostDesiredObject = z.infer<typeof HostDesiredObjectSchema>;

/** Session binding carried on every desired-set snapshot (R2). */
export const HostDesiredSessionSchema = z
  .object({
    physicalEpoch: PhysicalEpochSchema,
    connectionGeneration: z.number().int().positive(),
  })
  .strict();
export type HostDesiredSession = z.infer<typeof HostDesiredSessionSchema>;

/** Complete downward desired set from Core to Host, bound to session and monotonic revision (R2). */
export const HostDesiredSetSchema = z
  .object({
    schemaVersion: z.literal(1),
    session: HostDesiredSessionSchema,
    revision: z.number().int().nonnegative(),
    objects: z.array(HostDesiredObjectSchema).max(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS),
  })
  .strict();
export type HostDesiredSet = z.infer<typeof HostDesiredSetSchema>;

/** Typed absence proof reported when an object reaches Absent (R6, derivation.md (a)). */
export const HostObjectAbsenceProofSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('never_started') }).strict(),
  z
    .object({
      kind: z.literal('exact_stop'),
      incarnationId: NonEmptyBoundedStringSchema,
      sandboxId: NonEmptyBoundedStringSchema,
      originPhysicalEpoch: PhysicalEpochSchema,
      observingPhysicalEpoch: PhysicalEpochSchema,
      writerObservation: z.record(z.string(), z.unknown()),
      resourceSummary: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('epoch_replacement'),
      originPhysicalEpoch: PhysicalEpochSchema,
      observingPhysicalEpoch: PhysicalEpochSchema,
      fenceRef: NonEmptyBoundedStringSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('operator_fence'),
      attestationRef: NonEmptyBoundedStringSchema,
    })
    .strict(),
]);
export type HostObjectAbsenceProof = z.infer<typeof HostObjectAbsenceProofSchema>;

/** Closed Host status union for one object ID (derivation.md (a), (c)). */
export const HostObjectStatusSchema = z.discriminatedUnion('phase', [
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('queued'),
      waitsFor: z.array(NonEmptyBoundedStringSchema),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('attempting'),
      attempt: z.number().int().positive(),
      step: NonEmptyBoundedStringSchema,
      startedAtMs: z.number().int().nonnegative(),
      deadlineMs: z.number().int().nonnegative(),
      progress: z.record(z.string(), z.unknown()).optional(),
      facts: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('running'),
      attempt: z.number().int().positive(),
      facts: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('succeeded'),
      attempt: z.number().int().positive(),
      result: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('failed'),
      attempt: z.number().int().positive(),
      cause: NonEmptyBoundedStringSchema,
      residue: z.enum(['none', 'present', 'unknown']),
      detail: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('unknown'),
      attempt: z.number().int().nonnegative(),
      what: NonEmptyBoundedStringSchema,
      inspection: NonEmptyBoundedStringSchema,
      detail: z.record(z.string(), z.unknown()).optional(),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('releasing'),
      attempt: z.number().int().nonnegative(),
      step: NonEmptyBoundedStringSchema,
      startedAtMs: z.number().int().nonnegative(),
      deadlineMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      id: ObjectIdSchema,
      kind: HostObjectKindSchema,
      phase: z.literal('absent'),
      proof: HostObjectAbsenceProofSchema,
    })
    .strict(),
]);
export type HostObjectStatus = z.infer<typeof HostObjectStatusSchema>;

/** Session binding carried on every upward Host inventory snapshot (R2). */
export const HostInventorySessionSchema = z
  .object({
    physicalEpoch: PhysicalEpochSchema,
    connectionGeneration: z.number().int().positive(),
    receiptStoreId: NonEmptyBoundedStringSchema,
  })
  .strict();
export type HostInventorySession = z.infer<typeof HostInventorySessionSchema>;

/** Kernel-attested Host health; only healthy snapshots renew the H1 lease (R2, R7). */
export const HostInventoryHealthSchema = z
  .object({
    status: z.enum(['healthy', 'ending']),
    cause: NonEmptyBoundedStringSchema.optional(),
    ownerReviewLagMs: z.number().int().nonnegative(),
  })
  .strict();
export type HostInventoryHealth = z.infer<typeof HostInventoryHealthSchema>;

/** Complete upward inventory snapshot from Host to Core (derivation.md (a), R2). */
export const HostObjectInventorySchema = z
  .object({
    schemaVersion: z.literal(1),
    session: HostInventorySessionSchema,
    seq: z.number().int().positive(),
    appliedRevision: z.number().int().nonnegative(),
    health: HostInventoryHealthSchema,
    objects: z.array(HostObjectStatusSchema).max(NANOHOST_OBJECT_EXCHANGE_MAX_OBJECTS * 2),
  })
  .strict();
export type HostObjectInventory = z.infer<typeof HostObjectInventorySchema>;

/** Typed error thrown when a desired set or inventory exceeds the single-snapshot bound (R2). */
export class HostObjectSetBoundError extends Error {
  public readonly code = 'nanohost_object_set_bound_exceeded' as const;
  public readonly status = 409 as const;

  public constructor(message: string) {
    super(message);
    this.name = 'HostObjectSetBoundError';
  }
}

/**
 * Node-neutral driver seam for Core to exchange desired objects and statuses with any node
 * realization (NanoHost, in-process simulator, or external provider) (R11).
 */
export interface HostObjectNodeDriver {
  readonly nodeId: string;
  upsertDesiredObject(object: HostDesiredObject): Promise<number>;
  advanceDesiredWant(objectId: string, want: 'run' | 'absent'): Promise<number>;
  readDesiredSet(): Promise<{
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  }>;
  readObjectStatus(objectId: string): Promise<HostObjectStatus | null>;
  waitForObjectStatus(
    objectId: string,
    predicate: (status: HostObjectStatus) => boolean,
    signal?: AbortSignal
  ): Promise<HostObjectStatus>;
}
