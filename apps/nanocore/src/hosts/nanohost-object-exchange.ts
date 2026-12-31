import { addAbortListener } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, HOST_OBJECT_BLOB_MAX_BYTES, isEntityId } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type HostDesiredObject,
  type HostDesiredSet,
  HostDesiredSetSchema,
  type HostImageObjectSpec,
  type HostObjectInventory,
  HostObjectInventorySchema,
  type HostObjectNodeDriver,
  type HostObjectStatus,
  type HostSandboxObjectSpec,
  HostSandboxObjectSpecSchema,
  type HostStorageObjectSpec,
  HostStorageObjectSpecSchema,
  type HostTransferObjectSpec,
  HostTransferObjectSpecSchema,
  hasValidTransferPath,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import { OperationError } from '../operation-error.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
} from '../storage/control-store-config.js';
import { storageGaveNoAnswer } from '../storage/control-store-errors.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from '../storage/core-write-time.js';
import {
  type ControlNanoHostDesiredObjectsInput,
  type ControlNanoHostDesiredObjectsResult,
  doesRetainedExactStopCoverSandboxRequest,
  type HostExternalDesiredWant,
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
} from './nanohost-desired-objects-codecs.js';
import {
  mutateNanoHostDesiredObjectsOffMain,
  readNanoHostDesiredObjectOffMain,
  readNanoHostDesiredSetOffMain,
  readNanoHostObjectBlobOffMain,
  readWorkerImageSettlementOffMain,
  reconcileNanoHostHandoffOutboxOffMain,
} from './nanohost-desired-objects-storage-ops.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
  type RetirementInspectionIntent,
} from './nanohost-transport-owner.js';
import {
  freezeEntry,
  freezePlainEntryValue,
  type HostTenureBinding,
} from './nanohost-transport-utils.js';

/** Minimal Core data-root handle required by off-Main desired-object operations. */
type CoreDataRoot = { readonly dataRoot: string };

import {
  WorkerImageSettlementDeferred,
  WorkerImageSettlementIdentitySchema,
} from '../runtime/execution-step-journal.js';
import {
  NanoHostEffectNotEnqueuedError,
  type WaitableHostCapacityBoundKind,
} from './nanohost-effect-identity.js';
import { readNanoHostRuntimeTargetOffMain } from './nanohost-lifecycle.js';

export {
  type WorkerImageSettlement,
  WorkerImageSettlementConflict,
  WorkerImageSettlementDeferred,
  type WorkerImageSettlementIdentity,
  WorkerImageSettlementIdentitySchema,
  WorkerImageSettlementSchema,
} from '../runtime/execution-step-journal.js';

// A replacement connection can arrive while its predecessor still delivers a committed handoff.
// Serialize the complete Sync round for each Core target across connections and exchange instances.
const inFlightExchangeByTarget = new Map<string, Promise<void>>();
const inFlightExchangeByConnection = new WeakMap<object, Promise<void>>();

const HEX64_RE = /^[0-9a-f]{64}$/;
const EXCHANGE_WRITE_TIMEOUT_MS = 15_000;
const EXCHANGE_TEMPORARY_RETRY_DELAY_MS = 25;

/**
 * Shared S4 validator for image settlement request IDs (64 lowercase hex), used at both
 * desired-object admission (`admitImageObject`) and receipt/journal settlement.
 */
export function validateImageSettlementRequestId(objectId: string): void {
  if (!HEX64_RE.test(objectId)) {
    throw new NanoHostObjectExchangeError(
      400,
      'nanohost_image_request_id_invalid',
      `Image object id "${objectId}" must be a 64-character lowercase hex digest.`
    );
  }
}

/**
 * Shared S4 validator for prepared image admission/settlement metadata (64-hex requestId +
 * strict `WorkerImageSettlementIdentitySchema`), invoked at both admission and settlement.
 */
export function validatePreparedImageAdmission(
  objectId: string,
  settlementMeta: Record<string, unknown> | HostImageSettlementMeta
): void {
  validateImageSettlementRequestId(objectId);
  const parsedMeta = parseImageSettlementMeta(settlementMeta as Record<string, unknown>);
  if (
    !parsedMeta ||
    !WorkerImageSettlementIdentitySchema.safeParse({
      authoredArtifactId: parsedMeta.authoredArtifactId,
      authoredArtifactVersion: parsedMeta.authoredArtifactVersion,
      authoredContentDigest: parsedMeta.authoredContentDigest,
      inputDigest: parsedMeta.inputDigest,
    }).success
  ) {
    throw new NanoHostObjectExchangeError(
      400,
      'nanohost_image_settlement_meta_invalid',
      `Image object ${objectId} has invalid prepared image settlement metadata.`
    );
  }
}

/**
 * Shared S4/S5 admission validator run before any desired-object write so inputs that
 * settlement receivers would refuse are rejected at admission.
 */
export function validateDesiredObjectAdmission(input: {
  readonly object: HostDesiredObject;
  readonly settlementMeta?: Record<string, unknown> | null | undefined;
  readonly originEpochId?: string | null | undefined;
  readonly validateSandboxSpec?: ((spec: HostSandboxObjectSpec) => void) | undefined;
  readonly validatePreparedImage?:
    | ((objectId: string, settlementMeta: Record<string, unknown>) => void)
    | undefined;
}): { readonly derivedOriginEpochId?: string | null | undefined } {
  const { object, settlementMeta, originEpochId, validateSandboxSpec, validatePreparedImage } =
    input;
  if (object.want === 'forget') {
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_protocol_fault',
      'Public desired-object upsert cannot set want to forget.'
    );
  }
  if (object.kind === 'transfer' && object.want === 'run' && !hasValidTransferPath(object.spec)) {
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_protocol_fault',
      'Invalid NanoHost transfer path.'
    );
  }
  if (object.kind === 'image') {
    if (settlementMeta && validatePreparedImage) {
      validatePreparedImage(object.id, settlementMeta);
    }
    return { derivedOriginEpochId: originEpochId };
  }
  if (object.kind === 'sandbox') {
    const parsedSpec = HostSandboxObjectSpecSchema.safeParse(object.spec);
    if (!parsedSpec.success) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        `Sandbox desired object ${object.id} has an invalid Sandbox spec.`
      );
    }
    validateSandboxSpec?.(parsedSpec.data);
    // S5: Sandbox origin Epoch is fixed from the authoritative Sandbox spec; caller cannot overwrite it or clear it to null.
    if (originEpochId !== undefined && originEpochId !== parsedSpec.data.originPhysicalEpoch) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        `Sandbox desired object ${object.id} cannot override immutable origin Epoch.`
      );
    }
    return { derivedOriginEpochId: parsedSpec.data.originPhysicalEpoch };
  }
  return { derivedOriginEpochId: originEpochId };
}

/** Typed HTTP/transport error emitted by the NanoHost object exchange boundary. */
export class NanoHostObjectExchangeError extends Error {
  public readonly waitableBoundKind?: WaitableHostCapacityBoundKind | undefined;

  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    options?: ErrorOptions & {
      readonly waitableBoundKind?: WaitableHostCapacityBoundKind | undefined;
    }
  ) {
    super(message, options);
    this.name = 'NanoHostObjectExchangeError';
    this.waitableBoundKind = options?.waitableBoundKind;
  }
}

// Internal placement outcome. A committed request withdrawn before emission has no Host answer.
export class ImagePresenceCancelledBeforeContact extends Error {
  readonly code = 'image_presence_cancelled_before_contact';
}

type AppliedReport = Extract<ControlNanoHostDesiredObjectsResult, { readonly kind: 'apply-sync' }>;

/** Active authenticated NanoHost session facts verified on every exchange request. */
export interface NanoHostExchangeReadiness {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly connectionId?: string | undefined;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  /** The Host takes the same order to end a Sandbox again without a second effect (`delete_repeat`). */
  readonly deleteRepeatSupported?: boolean | undefined;
  readonly nativeStorage?: AdmittedNanoHostTransportStorage | undefined;
}

/** Immutable Dockerfile bytes loaded from durable content-addressed storage (`FORMAT-03`, R4). */
export interface NanoHostObjectBuildInput {
  readonly objectId: string;
  readonly body: Buffer;
  readonly byteLength: number;
  readonly sha256: string;
}

/** Durable Core execution journal reference stored inside `settlementMeta` (R4). */
export interface DurableExecutionStepRefMeta {
  readonly executionId: string;
  readonly stepId: string;
}

/** Durable writer-hold snapshot captured at `storage.inspect` admission and replayed across restarts (R4). */
export interface DurableStorageWriterHoldSnapshot {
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
  readonly targets: readonly { readonly target: string; readonly volumeRef: string }[];
}

/** Result returned by non-blocking durable admission (`admit*Object`). */
export interface HostObjectAdmitResult {
  readonly targetId: string;
  readonly objectId: string;
  readonly revision: number;
  readonly status: HostObjectStatus | null;
}

/** Result returned by non-blocking durable image admission (`admitImageObject`). */
export interface HostImageAdmitResult extends HostObjectAdmitResult {
  readonly alreadySettled?: { readonly digest: string } | undefined;
}

/** Prepared image settlement metadata stored durably alongside a desired image object. */
export interface HostImageSettlementMeta {
  readonly operation: 'image.acquire' | 'image.build';
  readonly authoredArtifactId: string;
  readonly authoredArtifactVersion: 1;
  readonly authoredContentDigest: string;
  readonly inputDigest: string;
}

/** Authenticated administrative provenance for prepared image.acquire journal admission. */
export interface HostImageExecutionContext {
  readonly actor: Readonly<Record<string, unknown>>;
  readonly workId: string;
}

/** Non-blocking request to durably admit one image object with a caller-chosen deterministic objectId. */
export interface HostImageAdmitRequest {
  /** Only unplaced Worker operations carry this local deadline and withdraw on interruption. */
  readonly preparationDeadline?: AbsoluteMonotonicDeadline | undefined;
  readonly objectId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'image.acquire' | 'image.build' | 'image.inspect' | 'image.presence';
  readonly spec: HostImageObjectSpec;
  /** Raw UTF-8 Dockerfile bytes for image.build (persisted in `host_object_blobs`, FORMAT-03). */
  readonly dockerfileBody?: Buffer | undefined;
  readonly settlementMeta?: HostImageSettlementMeta | undefined;
  /** Authenticated provenance for administrative image.acquire Core journal admission. */
  readonly imageExecution?: HostImageExecutionContext | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Synchronous wait request for an already-admitted image object (never withdraws on wait failure). */
export interface HostImageWaitRequest {
  readonly targetId?: string | undefined;
  readonly objectId: string;
  readonly requireDurableSettlement?: boolean | undefined;
  /** Only Worker preparation ends its local wait on confirmed Host loss. */
  readonly observeHostLoss?: boolean;
  readonly signal?: AbortSignal | undefined;
}

/** High-level synchronous helper composing `admitImageObject` + `waitForImageObject`. */
export interface HostImageObjectRequest extends HostImageAdmitRequest {
  readonly signal?: AbortSignal | undefined;
}

/** Recovery request for a previously admitted prepared image object (R10). */
export interface HostImageRecoveryRequest {
  readonly objectId: string;
  readonly operation: 'image.acquire' | 'image.build';
  readonly settlementMeta: HostImageSettlementMeta;
  readonly signal?: AbortSignal | undefined;
}

/** Non-blocking request to durably admit one standing Sandbox incarnation object. */
export interface HostSandboxAdmitRequest {
  readonly spec: HostSandboxObjectSpec;
  readonly targetId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Explicit non-blocking withdrawal request (`want = absent`) for a Sandbox incarnation object. */
export interface HostSandboxWithdrawRequest {
  readonly incarnationId: string;
  readonly sandboxId?: string | undefined;
  readonly originPhysicalEpoch?: string | undefined;
  readonly targetId?: string | undefined;
  readonly spec?: HostSandboxObjectSpec | undefined;
  readonly stopMode?: 'live' | 'idle' | undefined;
  readonly idleDeleteReceiptRequired?: true | undefined;
  readonly bridgeCloseObligationRegistered?: true | undefined;
  readonly deleteObligationRegistered?: true | undefined;
  readonly deleteRequestId?: string | undefined;
  readonly operationLabel?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to start one standing Sandbox incarnation object (admit + await Create). */
export interface HostSandboxStartRequest extends HostSandboxAdmitRequest {
  readonly consumeResult?:
    | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to observe bridge readiness on an existing standing Sandbox incarnation object. */
export interface HostSandboxBridgeOpenRequest {
  readonly incarnationId: string;
  readonly targetId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to initiate teardown (bridge close + stop) on an existing standing Sandbox object. */
export interface HostSandboxBridgeCloseRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly targetId?: string | undefined;
  readonly originPhysicalEpoch?: string | undefined;
  readonly deleteObligationRegistered?: true | undefined;
  readonly alreadyWithdrawn?: true | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to explicitly withdraw a Sandbox incarnation and await exact absence proof (R6). */
export interface HostSandboxStopRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly targetId?: string | undefined;
  readonly deleteRequestId: string;
  readonly originPhysicalEpoch: string;
  readonly operationLabel?: string | undefined;
  readonly idleDeleteReceiptRequired?: true | undefined;
  readonly alreadyWithdrawn?: true | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Recovery request for an already-admitted Sandbox teardown without re-issuing Create. */
export interface HostSandboxRecoveryRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'bridge.close' | 'sandbox.delete';
  readonly originPhysicalEpoch: string;
  readonly deleteRequestId: string;
  readonly idleDeleteReceiptRequired?: true | undefined;
  readonly consumeResult?:
    | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Authenticated Host erasure proof observed for one exact `storage.purge` object. */
export interface ObservedStoragePurgeProof {
  readonly kind: 'storage_purge_ack';
  readonly objectId: string;
  readonly attempt: number;
  readonly storageRef: string;
  readonly attachmentGeneration: number;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly observedAt: string;
}

/** Exact authenticated Host target pin required for volume erasure (`storage.purge`). */
export interface HostStorageVolumeTarget {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly physicalEpoch: string;
  readonly hostStoreId: string;
}

/** Non-blocking request to durably admit one storage object (`storage.inspect` or `storage.purge`). */
export interface HostStorageAdmitRequest {
  /** Only unplaced Worker operations carry this local deadline and withdraw on interruption. */
  readonly preparationDeadline?: AbsoluteMonotonicDeadline | undefined;
  readonly objectId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'storage.inspect' | 'storage.purge';
  readonly spec: HostStorageObjectSpec;
  readonly beforeDelivery?: (() => undefined | (() => void | Promise<void>)) | undefined;
  readonly retirementInspection?: RetirementInspectionIntent | undefined;
  readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Synchronous admission and wait. Only interrupted Worker preparation requests withdrawal. */
export type HostStorageRunRequest = HostStorageAdmitRequest;

/** Streaming source for large non-secret file imports carried under a `transfer.import` object. */
export interface HostTransferImportSource {
  readonly open: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
}

/**
 * Ephemeral live-only import payload bound to an active `transfer.import` object (R6).
 * Credential bytes and providerBinding metadata never enter durable SQLite specs, blobs, or logs.
 */
export interface HostTransferImportPayload {
  readonly entryKind: 'file' | 'directory';
  readonly executable?: boolean | undefined;
  readonly byteLength?: number | undefined;
  readonly sha256?: string | undefined;
  readonly body?: Buffer | undefined;
  readonly source?: HostTransferImportSource | undefined;
  readonly providerBinding?: Readonly<Record<string, unknown>> | undefined;
}

/** Ephemeral live-only runtime-env credential check values for `transfer.collect` (R6). */
export interface HostTransferCollectChecks {
  readonly runtimeEnv: readonly string[];
  readonly loopbackDigests: readonly string[];
}

/** Resolved import stream descriptor handed to the HTTP/2 bytes route under an active `transfer.import` object. */
export interface NanoHostObjectTransferImportStream {
  readonly objectId: string;
  readonly spec: Extract<HostTransferObjectSpec, { readonly operation: 'import' }>;
  readonly payload: HostTransferImportPayload;
}

/** Non-blocking request to durably admit one transfer object (`reference.import`, `file.export`, `workspace.collect`). */
export interface HostTransferAdmitRequest {
  readonly objectId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'reference.import' | 'file.export' | 'workspace.collect';
  readonly spec: HostTransferObjectSpec;
  readonly importPayload?: HostTransferImportPayload | undefined;
  readonly collectChecks?: HostTransferCollectChecks | undefined;
  readonly beforeDelivery?:
    | (() => void | TransferDeliveryCheck | Promise<void | TransferDeliveryCheck>)
    | undefined;
  readonly consumeResult?:
    | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

type TransferDeliveryCheck = () => void | Promise<void>;

/** Synchronous helper composing `admitTransferObject` + status wait (never withdraws on wait failure). */
export type HostTransferRunRequest = HostTransferAdmitRequest;

/** Domain status observer registered by each kind owner (post-commit only; cannot trigger discharge). */
export type HostObjectStatusConsumer = (
  record: StoredNanoHostDesiredObject,
  status: HostObjectStatus,
  readiness: NanoHostExchangeReadiness,
  observedAt: string,
  physicalConnection: object
) => Promise<void>;

interface HostLeaseObservation {
  readonly physicalEpoch: string;
  readonly loss: AbortSignal;
}

/** Dependencies injected into the object exchange engine from Hosts/Execution composition. */
export interface CreateNanoHostObjectExchangeInput {
  readonly requireExchangeReadiness: (physicalConnection: object) => NanoHostExchangeReadiness;
  readonly readCurrentReadiness: () => NanoHostExchangeReadiness | null;
  readonly readTargetReadiness?: (targetId: string) => NanoHostExchangeReadiness | null;
  readonly listReadyTargets?: () => readonly NanoHostExchangeReadiness[];
  readonly readFallbackTargetId: () => string | null;
  readonly readHostLease?: (targetId: string) => HostLeaseObservation | undefined;
  readonly readNativeStorage: () => AdmittedNanoHostTransportStorage | undefined;
  readonly readCoreDb: () => CoreDataRoot | undefined;
  /** Told of each report of the Host when it arrives, before Core stores it. */
  readonly onReport: (
    physicalConnection: object,
    report: { readonly seq: number; readonly healthy: boolean }
  ) => void;
  /**
   * Records that the first order to end a Lost Sandbox follows (S11), one more repeat of an order
   * (`delete_repeat`), or that an order goes out after its deadline (S10). Fails when the records do
   * not allow it.
   */
  readonly recordStop?: (input: {
    readonly sandboxRuntimeId: string;
    readonly order: 'first' | 'again' | 'elapsed';
    readonly physicalEpoch: string;
    readonly receiptStoreId: string;
    readonly signal: AbortSignal;
  }) => Promise<void>;
  /** Verifies deciding storage is configured before admitting prepared image work. */
  readonly requireImageDecidingStorage?: () => void;
  /** Admits Core execution journal intent (`core-image-acquire/v1`) before desired-object upsert (idempotent). */
  readonly admitCoreImageJournal?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly objectId: string;
    readonly imageReference: string;
    readonly imageExecution: HostImageExecutionContext;
    readonly settlementMeta: HostImageSettlementMeta;
    readonly signal?: AbortSignal | undefined;
    readonly deadline?: AbsoluteMonotonicDeadline | undefined;
  }) => Promise<{
    readonly originalExecutionRef: DurableExecutionStepRefMeta;
    readonly desiredCommitted?: boolean | undefined;
    readonly abandon: (accepted: boolean) => Promise<void>;
  }>;
  /** Reads an already-durable prepared image settlement from worker_image_settlements. */
  readonly readSettledPreparedImage: (
    requestId: string,
    meta: HostImageSettlementMeta
  ) => Promise<{ readonly digest: string } | null>;
  /** Durably settles a prepared image outcome (Native S8 handoff strictly after Core commit). */
  readonly settlePreparedImage: (input: {
    readonly objectId: string;
    readonly meta: HostImageSettlementMeta;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' };
    readonly readiness: NanoHostExchangeReadiness;
    /** True when Core `image-result` already committed inside `apply-sync` (S3/S8). */
    readonly coreSettled?: boolean | undefined;
    /** Exact Core acquisition decision digest emitted by committed `apply-sync` handoff (B-P5 / D30). */
    readonly acquisitionDecisionDigest?: string | undefined;
    /** What is left of the time in which Core has to answer the Host. */
    readonly timeoutMs: number;
  }) => Promise<void>;
  /** Shared S4 validator for prepared image admission (matching `settlePreparedImage` receiver checks). */
  readonly validatePreparedImage?: (
    objectId: string,
    settlementMeta: Record<string, unknown>
  ) => void;
  /** Validates Sandbox spec policyIntent and non-secret credentialBindings at Core admission. */
  readonly validateSandboxSpec?: (spec: HostSandboxObjectSpec) => void;
  /** Durably settles a Sandbox Create receipt observed through HostObjectInventory (R5). */
  readonly settleSandboxCreateReceipt?: (input: {
    readonly physicalConnection: object;
    readonly readiness: NanoHostExchangeReadiness;
    readonly spec: HostSandboxObjectSpec;
    readonly outcome?:
      | { readonly kind: 'created'; readonly outcomeDigest: string }
      | {
          readonly kind: 'effect_failed';
          readonly outcomeDigest: string;
          readonly storageEvidence: unknown;
        }
      | undefined;
    readonly unprovedStatus?: 'admitted' | 'absent' | 'retired' | 'unknown' | undefined;
  }) => Promise<void>;
  /** Validates pre-admission pins (`volumeTarget`, `retirementInspection`) and returns durable writer-hold snapshot. */
  readonly verifyStorageAdmission?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly operation: 'storage.inspect' | 'storage.purge';
    readonly objectId: string;
    readonly spec: HostStorageObjectSpec;
    readonly retirementInspection?: RetirementInspectionIntent | undefined;
    readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  }) =>
    | { readonly writerHold?: DurableStorageWriterHoldSnapshot | undefined }
    | Promise<{ readonly writerHold?: DurableStorageWriterHoldSnapshot | undefined }>;
  /** Durably resolves a captured storage writer hold from durable `settlementMeta.writerHold` (R4). */
  readonly resolveStorageWriterHold?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly writerHold: DurableStorageWriterHoldSnapshot;
    readonly observed: Record<string, unknown>;
  }) => Promise<void>;
  /** Notifies Execution when an authenticated `storage.purge` `succeeded` observation commits to durable desired objects. */
  readonly onStoragePurgeObserved?: (input: {
    readonly targetId: string;
    readonly objectId: string;
    readonly storageRef: string;
    readonly observedAt: string;
  }) => void | Promise<void>;
  /** Durably records a `retirement-inspection-result` receipt before forgetting the storage object. */
  readonly settleRetirementInspection?: (input: {
    readonly physicalConnection: object;
    readonly readiness: NanoHostExchangeReadiness;
    readonly requestId: string;
    readonly result: Record<string, unknown>;
    readonly required: boolean;
  }) => Promise<boolean>;
  /** Stages an uploaded `transfer.export` byte stream into request-private storage and verifies headers/digest. */
  readonly stageTransferExport?: (
    spec: Extract<HostTransferObjectSpec, { readonly operation: 'export' }>,
    objectId: string,
    request: Request,
    assertCurrent: () => void
  ) => Promise<{
    readonly stagingPath: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly relativePath: string;
    readonly slot: string;
  }>;
  /** Stages an uploaded `transfer.collect` candidate archive into request-private storage and verifies headers/digest. */
  readonly stageTransferCollectCandidate?: (
    spec: Extract<HostTransferObjectSpec, { readonly operation: 'collect' }>,
    objectId: string,
    request: Request,
    assertCurrent: () => void
  ) => Promise<{
    readonly stagingPath: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly head: { readonly tree: string; readonly manifest: string };
    readonly previousHead: { readonly tree: string; readonly manifest: string };
    readonly acceptedBase: { readonly tree: string; readonly manifest: string };
    readonly unstable: boolean;
  }>;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => string;
}

/**
 * Exact-site classification of waitable Host capacity refusals.
 *
 * Returns a non-null waitable bound kind ONLY for explicitly classified pre-commit slot,
 * desired-object budget, or transient aggregate snapshot-byte refusals; never guesses across
 * arbitrary cause chains and never treats single-object-too-large, revision conflicts, storage
 * fencing, or authorization refusals as waitable.
 */
export function waitableCapacityRefusalKind(error: unknown): WaitableHostCapacityBoundKind | null {
  if (error instanceof NanoHostEffectNotEnqueuedError) {
    return error.waitableBoundKind ?? null;
  }
  if (error instanceof NanoHostObjectExchangeError) {
    return error.waitableBoundKind ?? null;
  }
  if (error instanceof OperationError && error.code === 'nanohost_object_set_bound_exceeded') {
    const check = error.storageCheck;
    if (check === 'host-slot-full') return 'host_slot';
    if (check === 'object-budget-full') return 'object_count';
    if (check === 'snapshot-bytes-full') return 'snapshot_bytes';
    return null;
  }
  if (
    error instanceof StorageOperationRefusalError &&
    error.code === 'nanohost_object_set_bound_exceeded'
  ) {
    const check = error.diagnostic?.check;
    if (check === 'host-slot-full') return 'host_slot';
    if (check === 'object-budget-full') return 'object_count';
    if (check === 'snapshot-bytes-full') return 'snapshot_bytes';
    return null;
  }
  if (
    error instanceof NanoHostDesiredObjectsRefusal &&
    error.code === 'nanohost_object_set_bound_exceeded'
  ) {
    if (error.boundKind === 'object_count') return 'object_count';
    if (error.boundKind === 'snapshot_bytes') return 'snapshot_bytes';
    return null;
  }
  return null;
}

/** Authoritative Core-side NanoHost object exchange engine (R2, R3, R4, R11). */
export interface NanoHostObjectExchange {
  /** Handles POST /api/nanohost/transport/objects/exchange on the authoritative H2 session. */
  exchange(physicalConnection: object, body: Uint8Array): Promise<HostDesiredSet>;
  /** Handles POST /api/nanohost/transport/objects/bytes/build-input under an active build object. */
  fetchBuildInput(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void,
    send: (
      file: NanoHostObjectBuildInput,
      commit: (write: () => void) => Promise<boolean>,
      signal: AbortSignal | undefined
    ) => Promise<boolean>
  ): Promise<void>;
  /** Handles POST /api/nanohost/transport/objects/bytes/import under an active `transfer.import` object (R6). */
  fetchTransferImportBytes(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void,
    send: (
      stream: NanoHostObjectTransferImportStream,
      commit: (write: () => void) => Promise<boolean>,
      signal: AbortSignal | undefined
    ) => Promise<boolean>
  ): Promise<void>;
  /** Handles POST /api/nanohost/transport/objects/bytes/export under an active `transfer.export` object. */
  receiveTransferExportBytes(
    physicalConnection: object,
    request: Request,
    stageExport?: CreateNanoHostObjectExchangeInput['stageTransferExport']
  ): Promise<void>;
  /** Handles POST /api/nanohost/transport/objects/bytes/collect-checks under an active `transfer.collect` object (R6). */
  fetchTransferCollectChecks(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void
  ): Promise<{ readonly objectId: string; readonly checks: HostTransferCollectChecks }>;
  /** Handles POST /api/nanohost/transport/objects/bytes/collect under an active `transfer.collect` object. */
  receiveTransferCollectCandidate(
    physicalConnection: object,
    request: Request,
    stageCandidate?: CreateNanoHostObjectExchangeInput['stageTransferCollectCandidate']
  ): Promise<void>;
  /** Registers a domain consumer invoked idempotently when statuses for `kind` arrive. */
  registerStatusConsumer(kind: HostDesiredObject['kind'], consumer: HostObjectStatusConsumer): void;
  /** Subscribes to desired-object commit notifications (e.g., object forget / sync completion). */
  subscribeDesiredCommits(listener: () => void): () => void;
  /** Durably inserts or monotonically advances one desired object in `core.sqlite` (public `run` / `absent` only). */
  upsertDesiredObject(
    targetId: string,
    object: HostDesiredObject,
    settlementMeta?: Record<string, unknown> | null,
    blob?: { readonly digest: string; readonly byteLength: number; readonly contentBase64: string },
    originEpochId?: string | null
  ): Promise<number>;
  /** Monotonically advances an existing object's public want (`run -> absent`; `forget` is owner-internal only). */
  advanceDesiredWant(
    targetId: string,
    objectId: string,
    want: HostExternalDesiredWant,
    settlementMetaPatch?: Record<string, unknown> | null
  ): Promise<number>;
  /** Reads one durable desired object record from `core.sqlite` via the bounded off-Main read worker (R7, R9). */
  readDesiredObject(
    targetId: string,
    objectId: string,
    signal?: AbortSignal
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Reads the complete durable active desired set from `core.sqlite` via the bounded off-Main read worker (R7, R9). */
  readDesiredSet(
    targetId: string,
    signal?: AbortSignal
  ): Promise<{
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  }>;
  /** Reads the latest bounded untracked Host census observation for one target on the current synced session (00:50Z/01:50Z, T25; null until first accepted Sync). */
  readHostCensus(
    targetId: string,
    signal?: AbortSignal
  ): Promise<{
    readonly targetId: string;
    readonly lastSync: StoredHostDesiredSyncCoordinates | null;
    readonly untrackedObjects: readonly HostObjectStatus[];
  } | null>;
  /** Awaits a matching status for an object ID, reading SQLite immediately and on each Sync. */
  waitForObjectStatus(
    targetId: string,
    objectId: string,
    predicate: (status: HostObjectStatus, record: StoredNanoHostDesiredObject) => boolean,
    signal?: AbortSignal
  ): Promise<HostObjectStatus>;
  /** Waits until the requested target (or any live target when omitted) completes its first accepted Sync (R5, 00:54Z/01:43Z). */
  waitForSessionReady(signal?: AbortSignal, targetId?: string): Promise<void>;
  /** Tells whether `targetId`'s current live session has completed its first accepted Sync. */
  isTargetSessionSyncReady(targetId: string): boolean;
  /** Reads pressure tokens (`host:memory`, `host:disk`) observed in the latest Sync inventory for `targetId`. */
  readTargetPressureTokens(targetId: string): readonly ('host:memory' | 'host:disk')[];
  /** Durably admits one image object (idempotent by objectId; persists build input blob; never waits). */
  admitImageObject(request: HostImageAdmitRequest): Promise<HostImageAdmitResult>;
  /** Reads durable status for one image object. */
  readImageObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Explicitly withdraws one image object (`want = absent`). */
  withdrawImageObject(objectId: string, targetId?: string): Promise<number>;
  /** Awaits terminal status on an already-admitted image object (never withdraws on wait failure). */
  waitForImageObject(request: HostImageWaitRequest): Promise<Record<string, unknown>>;
  /** Synchronous helper composing `admitImageObject` + `waitForImageObject`. */
  runImageObject(request: HostImageObjectRequest): Promise<Record<string, unknown>>;
  /** Recovers a previously admitted prepared image operation without replaying it (R10). */
  recoverImageObject(request: HostImageRecoveryRequest): Promise<Record<string, unknown>>;
  /** Durably admits one standing Sandbox incarnation object (idempotent; never waits). */
  admitSandboxObject(request: HostSandboxAdmitRequest): Promise<HostObjectAdmitResult>;
  /** Reads durable status for one Sandbox incarnation object. */
  readSandboxObjectStatus(
    incarnationId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Explicitly withdraws one Sandbox incarnation object (`want = absent`, durable stop metadata). */
  withdrawSandboxObject(
    request: HostSandboxWithdrawRequest
  ): Promise<{ readonly targetId: string; readonly objectId: string; readonly revision: number }>;
  /** Admits one standing Sandbox incarnation object and awaits its settled Create outcome. */
  startSandboxObject(request: HostSandboxStartRequest): Promise<Record<string, unknown>>;
  /** Observes Worker Shim bridge readiness on a standing Sandbox incarnation object (R10). */
  awaitSandboxBridgeOpen(request: HostSandboxBridgeOpenRequest): Promise<Record<string, unknown>>;
  /** Initiates Sandbox teardown (`want = absent`) and awaits bridge release progress. */
  closeSandboxBridge(request: HostSandboxBridgeCloseRequest): Promise<Record<string, unknown>>;
  /** Explicitly withdraws a Sandbox (`want = absent`) and awaits exact absence proof (R6). */
  stopSandboxObject(request: HostSandboxStopRequest): Promise<Record<string, unknown>>;
  /** Recovers Sandbox cleanup outcome from durable object status without result-only maps. */
  recoverSandboxObject(request: HostSandboxRecoveryRequest): Promise<Record<string, unknown>>;
  /** Durably admits one storage object (`storage.inspect` or `storage.purge`; idempotent; never waits). */
  admitStorageObject(request: HostStorageAdmitRequest): Promise<HostObjectAdmitResult>;
  /** Reads durable status for one storage object. */
  readStorageObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Reads the authenticated erasure proof for a settled `storage.purge` object when proved. */
  readStoragePurgeProof(
    objectId: string,
    targetId?: string
  ): Promise<ObservedStoragePurgeProof | null>;
  /** Explicitly withdraws one storage object (`want = absent`). */
  withdrawStorageObject(objectId: string, targetId?: string): Promise<number>;
  /** Synchronous admission and wait. Only interrupted Worker preparation requests withdrawal. */
  runStorageObject(request: HostStorageRunRequest): Promise<Record<string, unknown>>;
  /** Durably admits one transfer object (`reference.import`, `file.export`, `workspace.collect`; idempotent; never waits). */
  admitTransferObject(request: HostTransferAdmitRequest): Promise<HostObjectAdmitResult>;
  /** Reads durable status for one transfer object. */
  readTransferObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Explicitly withdraws one transfer object (`want = absent`) and wipes any live secret stream buffer. */
  withdrawTransferObject(objectId: string, targetId?: string): Promise<number>;
  /** Synchronous helper composing `admitTransferObject` + status wait (never withdraws on wait failure). */
  runTransferObject(request: HostTransferRunRequest): Promise<Record<string, unknown>>;
  /** Returns a backend-neutral node driver backed by this exchange store (R11). */
  createNodeDriver(targetId: string): HostObjectNodeDriver;
}

/** Creates Core's durable desired-object exchange engine. */
export function createNanoHostObjectExchange(
  deps: CreateNanoHostObjectExchangeInput
): NanoHostObjectExchange {
  const now = deps.now ?? (() => new Date().toISOString());
  const consumers = new Map<HostDesiredObject['kind'], HostObjectStatusConsumer[]>();
  const readyWaiters = new Set<() => void>();
  const commitListeners = new Set<() => void>();
  const lastCensusByTarget = new Map<
    string,
    {
      readonly targetId: string;
      readonly lastSync: {
        readonly epoch: string;
        readonly generation: number;
        readonly seq: number;
        readonly digest: string;
      };
      readonly untrackedObjects: readonly HostObjectStatus[];
    }
  >();
  const lastAcceptedSyncSessionKeyByTarget = new Map<string, string>();
  const lastPressureByTarget = new Map<string, readonly HostPressureReasonToken[]>();

  function resolveReadinessForTarget(targetId?: string): NanoHostExchangeReadiness | null {
    if (targetId !== undefined) {
      if (deps.readTargetReadiness) return deps.readTargetReadiness(targetId);
      const current = deps.readCurrentReadiness();
      return current?.targetId === targetId ? current : null;
    }
    return deps.readCurrentReadiness();
  }

  function notifyDesiredCommit(): void {
    for (const listener of [...commitListeners]) {
      listener();
    }
  }

  function subscribeDesiredCommits(listener: () => void): () => void {
    commitListeners.add(listener);
    return () => {
      commitListeners.delete(listener);
    };
  }

  function sessionSyncKey(readiness: NanoHostExchangeReadiness | null): string | null {
    if (!readiness) return null;
    return `${readiness.targetId}:${readiness.physicalEpoch}:${readiness.connectionGeneration}`;
  }

  function isTargetSessionSyncReady(targetId: string): boolean {
    const currentKey = sessionSyncKey(resolveReadinessForTarget(targetId));
    return currentKey !== null && lastAcceptedSyncSessionKeyByTarget.get(targetId) === currentKey;
  }

  function isAnySessionSyncReady(targetId?: string): boolean {
    if (targetId !== undefined) return isTargetSessionSyncReady(targetId);
    if (deps.listReadyTargets) {
      return deps.listReadyTargets().some((live) => {
        const key = sessionSyncKey(live);
        return key !== null && lastAcceptedSyncSessionKeyByTarget.get(live.targetId) === key;
      });
    }
    const current = deps.readCurrentReadiness();
    return current !== null && isTargetSessionSyncReady(current.targetId);
  }

  function notifyAcceptedSyncReady(readiness: NanoHostExchangeReadiness): void {
    const key = sessionSyncKey(readiness);
    if (key !== null) {
      lastAcceptedSyncSessionKeyByTarget.set(readiness.targetId, key);
    }
    if (readyWaiters.size === 0) return;
    for (const resolve of [...readyWaiters]) resolve();
  }

  function waitForSessionReady(signal?: AbortSignal, targetId?: string): Promise<void> {
    if (isAnySessionSyncReady(targetId)) return Promise.resolve();
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error('Wait for Host ready aborted.')
      );
    }
    return new Promise<void>((resolve, reject) => {
      let abortCleanup: Disposable | undefined;
      const onReady = () => {
        if (!isAnySessionSyncReady(targetId)) return;
        readyWaiters.delete(onReady);
        abortCleanup?.[Symbol.dispose]();
        resolve();
      };
      const onAbort = () => {
        readyWaiters.delete(onReady);
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('Wait for Host ready aborted.')
        );
      };
      readyWaiters.add(onReady);
      if (signal) {
        abortCleanup = addAbortListener(signal, onAbort);
        if (signal.aborted) return onAbort();
      }
      if (isAnySessionSyncReady(targetId)) {
        readyWaiters.delete(onReady);
        onReady();
      }
    });
  }

  function committedStatusOf(
    record: StoredNanoHostDesiredObject | null | undefined
  ): HostObjectStatus | null {
    return record?.lastStatus ?? null;
  }

  /**
   * Ephemeral live-only byte/secret providers for active `transfer` objects (R6).
   * Secrets (`runtime-credential`, `providerBinding`, `checkValues`) NEVER enter SQLite specs or blobs;
   * each entry is wiped and removed as soon as the transfer completes, withdraws, or fails.
   */
  const ephemeralTransferStreams = new Map<
    string,
    {
      readonly importPayload?: HostTransferImportPayload | undefined;
      readonly collectChecks?: HostTransferCollectChecks | undefined;
      readonly beforeDelivery?: HostTransferAdmitRequest['beforeDelivery'];
      readonly signal?: AbortSignal | undefined;
    }
  >();

  function releaseEphemeralTransferStream(objectId: string): void {
    const entry = ephemeralTransferStreams.get(objectId);
    if (!entry) return;
    ephemeralTransferStreams.delete(objectId);
    if (entry.importPayload?.body) {
      entry.importPayload.body.fill(0);
    }
  }

  function buildHostTenureBinding(
    readiness: NanoHostExchangeReadiness | null | undefined
  ): HostTenureBinding | null {
    if (
      !readiness ||
      typeof readiness.connectionId !== 'string' ||
      readiness.connectionId.length === 0
    ) {
      return null;
    }
    return {
      targetId: readiness.targetId,
      deploymentId: readiness.deploymentId,
      identityId: readiness.identityId,
      physicalEpoch: readiness.physicalEpoch,
      connectionGeneration: readiness.connectionGeneration,
      connectionId: readiness.connectionId,
      receiptStoreId: readiness.receiptStoreId,
    };
  }

  function requireCoreDb(): CoreDataRoot {
    const coreDb = deps.readCoreDb();
    if (!coreDb) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core durable desired-object storage is unavailable.'
      );
    }
    return coreDb;
  }

  function resolveDataRoot(storage?: AdmittedNanoHostTransportStorage | undefined): string {
    const dataRoot =
      storage?.dataRoot ?? deps.readNativeStorage()?.dataRoot ?? deps.readCoreDb()?.dataRoot;
    if (!dataRoot) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core durable desired-object storage is unavailable.'
      );
    }
    return dataRoot;
  }

  interface FrozenExchangeEntry {
    readonly readiness: NanoHostExchangeReadiness | null;
    readonly targetId: string | null;
    readonly tenure: HostTenureBinding | null;
    readonly deadline: AbsoluteMonotonicDeadline;
    readonly signal: AbortSignal | undefined;
  }

  /**
   * Class 1 (W1/W4/W5, B04/B09/B21/B22): Freezes connection readiness, target identity, and deadline
   * synchronously at the exchange entry before the first `await` so later steps never adopt a
   * replacement connection, never cross target boundaries, and stop on cancellation/expiry.
   */
  function freezeExchangeEntry(input?: {
    readonly preparationDeadline?: AbsoluteMonotonicDeadline | undefined;
    readonly explicitTargetId?: string | undefined;
    readonly deliveryDeadlineUnixMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): FrozenExchangeEntry {
    const rawReadiness = resolveReadinessForTarget(input?.explicitTargetId);
    const readiness: NanoHostExchangeReadiness | null = rawReadiness
      ? Object.freeze({
          targetId: rawReadiness.targetId,
          identityId: rawReadiness.identityId,
          deploymentId: rawReadiness.deploymentId,
          physicalEpoch: rawReadiness.physicalEpoch,
          connectionGeneration: rawReadiness.connectionGeneration,
          receiptStoreId: rawReadiness.receiptStoreId,
          ...(rawReadiness.connectionId !== undefined
            ? { connectionId: rawReadiness.connectionId }
            : {}),
          ...(rawReadiness.nativeStorage !== undefined
            ? { nativeStorage: rawReadiness.nativeStorage }
            : {}),
        })
      : null;
    if (
      input?.explicitTargetId !== undefined &&
      readiness !== null &&
      input.explicitTargetId !== readiness.targetId
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        `Ready Host binding for ${readiness.targetId} cannot authorize mutation for ${input.explicitTargetId}.`
      );
    }
    const targetId = input?.explicitTargetId ?? readiness?.targetId ?? deps.readFallbackTargetId();
    const timeoutMs =
      input?.deliveryDeadlineUnixMs !== undefined
        ? Math.max(0, input.deliveryDeadlineUnixMs - Date.now())
        : EXCHANGE_WRITE_TIMEOUT_MS;
    const local = deadlineFromTimeoutMs(timeoutMs);
    const deadline =
      input?.preparationDeadline && input.preparationDeadline.deadlineMs < local.deadlineMs
        ? input.preparationDeadline
        : local;
    return Object.freeze({
      readiness,
      targetId,
      tenure: buildHostTenureBinding(readiness),
      deadline,
      signal: input?.signal,
    });
  }

  function assertFrozenEntryActive(
    entry: FrozenExchangeEntry,
    operation: string,
    objectId: string
  ): void {
    if (entry.signal?.aborted || remainingTimeMs(entry.deadline) <= 0) {
      throw new NanoHostEffectNotEnqueuedError(
        operation,
        objectId,
        'NanoHost operation allowance ended before commit.'
      );
    }
  }

  async function mutateHostDesiredObjects(
    coreDb: CoreDataRoot,
    mutation: ControlNanoHostDesiredObjectsInput,
    options?: {
      readonly readiness?: NanoHostExchangeReadiness | null | undefined;
      readonly readinessFrozen?: boolean | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly observedAt?: string | undefined;
    }
  ): Promise<
    ControlNanoHostDesiredObjectsResult | { readonly kind: 'committed-reply-not-retained' }
  > {
    const effectiveReadiness = options?.readinessFrozen
      ? (options.readiness ?? null)
      : (options?.readiness ??
        resolveReadinessForTarget('targetId' in mutation ? mutation.targetId : undefined));
    if (
      'targetId' in mutation &&
      effectiveReadiness !== null &&
      mutation.targetId !== effectiveReadiness.targetId
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        `Ready Host binding for ${effectiveReadiness.targetId} cannot authorize mutation for ${mutation.targetId}.`
      );
    }
    const storage = effectiveReadiness?.nativeStorage ?? deps.readNativeStorage();
    const dataRoot = storage?.dataRoot ?? coreDb.dataRoot;
    const deadline = options?.deadline ?? deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS);
    const tenure = buildHostTenureBinding(effectiveReadiness);
    let busy: ControlStoreWorkerError | undefined;
    for (;;) {
      if (options?.signal?.aborted || remainingTimeMs(deadline) <= 0) {
        // The Host ends its work at a 409, and the storage is only slow.
        if (mutation.kind === 'apply-sync') {
          throw new NanoHostObjectExchangeError(
            503,
            'nanohost_object_storage_unavailable',
            'Core had no time left to store the report of the Host.'
          );
        }
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_write_cancelled',
          'Desired-object write was cancelled or expired before commit.',
          options?.signal?.aborted ? undefined : { cause: busy }
        );
      }
      try {
        const result = await mutateNanoHostDesiredObjectsOffMain(
          dataRoot,
          {
            mutation,
            pinnedReady: tenure,
            ...(options?.observedAt ? { observedAt: options.observedAt } : {}),
          },
          {
            timeoutMs: Math.max(1, remainingTimeMs(deadline)),
            ...(options?.signal ? { signal: options.signal } : {}),
          }
        );
        if (result.kind === 'apply-sync') {
          lastCensusByTarget.set(mutation.targetId, {
            targetId: mutation.targetId,
            lastSync: result.lastSync,
            untrackedObjects: structuredClone(result.untrackedObjects),
          });
        }
        notifyDesiredCommit();
        return result;
      } catch (error) {
        if (
          error instanceof ControlStoreWorkerError &&
          (error.code === 'busy' || error.code === 'unavailable') &&
          error.commit === 'not-committed'
        ) {
          busy = error;
          const left = remainingTimeMs(deadline);
          if (left > EXCHANGE_TEMPORARY_RETRY_DELAY_MS && !options?.signal?.aborted) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(
                resolve,
                Math.min(EXCHANGE_TEMPORARY_RETRY_DELAY_MS, Math.max(1, Math.floor(left / 2)))
              );
              timer.unref?.();
            });
            continue;
          }
        }
        if (error instanceof OperationError || error instanceof StorageOperationRefusalError) {
          const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
          throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
            waitableBoundKind,
            cause: error,
          });
        }
        if (
          error instanceof ControlStoreWorkerError ||
          error instanceof ControlStoreBusyError ||
          error instanceof ControlStoreNoSpaceError
        ) {
          throw new NanoHostObjectExchangeError(
            503,
            'nanohost_object_storage_unavailable',
            'Core durable desired-object storage is unavailable.',
            { cause: error }
          );
        }
        throw error;
      }
    }
  }

  function isProvedNotCommittedStorageError(error: unknown): boolean {
    if (!(error instanceof NanoHostObjectExchangeError) || error.status !== 503) return false;
    const cause = error.cause;
    if (cause instanceof ControlStoreWorkerError) return cause.commit === 'not-committed';
    if (cause instanceof ControlStoreBusyError || cause instanceof ControlStoreNoSpaceError) {
      return true;
    }
    if (cause instanceof NanoHostClassifiedWriteError) {
      return cause.outcome.outcomeClass === 'temporary';
    }
    return false;
  }

  function translateRefusal(error: unknown): never {
    if (error instanceof NanoHostDesiredObjectsRefusal) {
      const waitableBoundKind =
        error.code === 'nanohost_object_set_bound_exceeded' &&
        (error.boundKind === 'object_count' || error.boundKind === 'snapshot_bytes')
          ? error.boundKind
          : undefined;
      throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
        waitableBoundKind,
        cause: error,
      });
    }
    if (error instanceof StorageOperationRefusalError) {
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
        waitableBoundKind,
        cause: error,
      });
    }
    if (error instanceof OperationError) {
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
        waitableBoundKind,
        cause: error,
      });
    }
    if (error instanceof NanoHostClassifiedWriteError && error.outcome.outcomeClass === 'refused') {
      const code = error.outcome.domainCode;
      const status =
        error.originalStatus ??
        (code === 'nanohost_object_payload_too_large'
          ? 413
          : code.includes('invalid') || code.includes('bad')
            ? 400
            : 409);
      throw new NanoHostObjectExchangeError(status, code, error.outcome.message, { cause: error });
    }
    throw error;
  }

  async function readDesiredObject(
    targetId: string,
    objectId: string,
    signal?: AbortSignal,
    timeoutMs = EXCHANGE_WRITE_TIMEOUT_MS
  ): Promise<StoredNanoHostDesiredObject | null> {
    const dataRoot = resolveDataRoot();
    try {
      const value = await readNanoHostDesiredObjectOffMain(dataRoot, targetId, objectId, {
        timeoutMs,
        ...(signal ? { signal } : {}),
      });
      return value ? structuredClone(value) : null;
    } catch (error) {
      if (error instanceof OperationError || error instanceof StorageOperationRefusalError) {
        throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
          cause: error,
        });
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core desired-object snapshot is unavailable.',
        { cause: error }
      );
    }
  }

  async function readObjectBlobAsync(
    digest: string,
    signal?: AbortSignal
  ): Promise<{
    readonly digest: string;
    readonly byteLength: number;
    readonly body: Buffer;
  } | null> {
    const dataRoot = resolveDataRoot();
    try {
      return await readNanoHostObjectBlobOffMain(dataRoot, digest, {
        timeoutMs: EXCHANGE_WRITE_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof OperationError || error instanceof StorageOperationRefusalError) {
        throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
          cause: error,
        });
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core object-blob snapshot is unavailable.',
        { cause: error }
      );
    }
  }

  async function readDesiredSet(
    targetId: string,
    signal?: AbortSignal
  ): Promise<{
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
    readonly records: readonly StoredNanoHostDesiredObject[];
    readonly lastSync: StoredHostDesiredSyncCoordinates | null;
  }> {
    const dataRoot = resolveDataRoot();
    try {
      return await readNanoHostDesiredSetOffMain(dataRoot, targetId, {
        timeoutMs: EXCHANGE_WRITE_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof OperationError || error instanceof StorageOperationRefusalError) {
        throw new NanoHostObjectExchangeError(error.status, error.code, error.message, {
          cause: error,
        });
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Core desired-set snapshot is unavailable.',
        { cause: error }
      );
    }
  }

  async function readHostCensus(
    targetId: string,
    _signal?: AbortSignal
  ): Promise<{
    readonly targetId: string;
    readonly lastSync: StoredHostDesiredSyncCoordinates | null;
    readonly untrackedObjects: readonly HostObjectStatus[];
  } | null> {
    const census = lastCensusByTarget.get(targetId);
    if (!census) return null;
    const current = resolveReadinessForTarget(targetId);
    if (
      current &&
      current.targetId === targetId &&
      (census.lastSync.epoch !== current.physicalEpoch ||
        census.lastSync.generation !== current.connectionGeneration)
    ) {
      return null;
    }
    return structuredClone(census);
  }

  function readTargetPressureTokens(targetId: string): readonly HostPressureReasonToken[] {
    if (!isTargetSessionSyncReady(targetId)) return [];
    return lastPressureByTarget.get(targetId) ?? [];
  }

  function resolveTargetId(explicitTargetId?: string): string | null {
    return explicitTargetId ?? deps.readCurrentReadiness()?.targetId ?? deps.readFallbackTargetId();
  }

  async function upsertDesiredObject(
    targetId: string,
    rawObject: HostDesiredObject,
    rawSettlementMeta: Record<string, unknown> | null = null,
    rawBlob?: {
      readonly digest: string;
      readonly byteLength: number;
      readonly contentBase64: string;
    },
    rawOriginEpochId?: string | null,
    writeOptions?: {
      readonly readiness?: NanoHostExchangeReadiness | null | undefined;
      readonly readinessFrozen?: boolean | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<number> {
    // K1 (R2): freeze all caller-supplied plain data before any descriptor read or validation.
    const object = freezePlainEntryValue(rawObject);
    const settlementMeta = freezePlainEntryValue(rawSettlementMeta);
    const blob = rawBlob !== undefined ? freezePlainEntryValue(rawBlob) : undefined;
    const originEpochId =
      rawOriginEpochId !== undefined ? freezePlainEntryValue(rawOriginEpochId) : undefined;
    const entry = writeOptions?.readinessFrozen
      ? null
      : freezeExchangeEntry({ explicitTargetId: targetId, signal: writeOptions?.signal });
    const effectiveReadiness = writeOptions?.readinessFrozen
      ? (writeOptions.readiness ?? null)
      : (writeOptions?.readiness ?? entry?.readiness ?? null);
    const validated = validateDesiredObjectAdmission({
      object,
      settlementMeta,
      originEpochId,
      validateSandboxSpec: deps.validateSandboxSpec,
      validatePreparedImage: deps.validatePreparedImage,
    });
    const effectiveOriginEpochId = validated.derivedOriginEpochId;
    const coreDb = requireCoreDb();
    try {
      const result = await mutateHostDesiredObjects(
        coreDb,
        {
          kind: 'upsert',
          targetId,
          object,
          ...(effectiveOriginEpochId !== undefined
            ? { originEpochId: effectiveOriginEpochId }
            : {}),
          settlementMeta,
          ...(blob ? { blob } : {}),
        },
        {
          readiness: effectiveReadiness,
          readinessFrozen: true,
          deadline: writeOptions?.deadline ?? entry?.deadline,
          signal: writeOptions?.signal,
          observedAt: now(),
        }
      );
      if (result.kind === 'committed-reply-not-retained') {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_reply_not_retained',
          'Host desired-object mutation committed previously, but its reply payload was not retained.'
        );
      }
      return result.revision;
    } catch (error) {
      translateRefusal(error);
    }
  }

  async function advanceDesiredWant(
    targetId: string,
    objectId: string,
    want: HostExternalDesiredWant,
    settlementMetaPatch?: Record<string, unknown> | null,
    writeOptions?: {
      readonly readiness?: NanoHostExchangeReadiness | null | undefined;
      readonly readinessFrozen?: boolean | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<number> {
    if ((want as string) === 'forget') {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        'Public desired-object advanceDesiredWant cannot set want to forget.'
      );
    }
    const entry = writeOptions?.readinessFrozen
      ? null
      : freezeExchangeEntry({ explicitTargetId: targetId, signal: writeOptions?.signal });
    const effectiveReadiness = writeOptions?.readinessFrozen
      ? (writeOptions.readiness ?? null)
      : (writeOptions?.readiness ?? entry?.readiness ?? null);
    if (want === 'run' && !effectiveReadiness?.connectionId) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host desired-object advance to run requires an authenticated live connection.'
      );
    }
    let normalizedPatch: Record<string, unknown> | null | undefined =
      settlementMetaPatch !== undefined ? freezePlainEntryValue(settlementMetaPatch) : undefined;
    if (normalizedPatch && typeof normalizedPatch === 'object') {
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(normalizedPatch)) {
        if (value === undefined) continue;
        cleaned[key] = value;
      }
      normalizedPatch = Object.keys(cleaned).length > 0 ? cleaned : undefined;
    }
    const coreDb = requireCoreDb();
    const advanceRequestId = `advance-want:${objectId}:${want}:${sha256Hex(
      canonicalJsonText(normalizedPatch ?? null)
    ).slice(0, 16)}`;
    try {
      const result = await mutateHostDesiredObjects(
        coreDb,
        {
          kind: 'advance-want',
          targetId,
          objectId,
          want,
          ...(normalizedPatch !== undefined ? { settlementMetaPatch: normalizedPatch } : {}),
          advanceRequestId,
        },
        {
          readiness: effectiveReadiness,
          readinessFrozen: true,
          deadline: writeOptions?.deadline ?? entry?.deadline,
          signal: writeOptions?.signal,
          observedAt: now(),
        }
      );
      if (result.kind === 'committed-reply-not-retained') {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_reply_not_retained',
          'Host desired-object mutation committed previously, but its reply payload was not retained.'
        );
      }
      return result.revision;
    } catch (error) {
      translateRefusal(error);
    }
  }

  async function waitForObjectStatus(
    targetId: string,
    objectId: string,
    predicate: (status: HostObjectStatus, record: StoredNanoHostDesiredObject) => boolean,
    signal?: AbortSignal,
    onTerminalRecord?: (record: StoredNanoHostDesiredObject) => Error | null,
    lease?: HostLeaseObservation
  ): Promise<HostObjectStatus> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('NanoHost object wait aborted.');
    }
    // Ruling 8 / R9: Never strand a durable waiter on a stale cache; read fresh committed state off Main.
    const initial = await readDesiredObject(targetId, objectId, signal);
    // The Host can stay healthy while one object stops progressing. Report only closed
    // classifications, never Host step text, IDs, dependency names or payloads.
    let lastProgress: string | undefined;
    let reports = 0;
    const reportProgress = (record: StoredNanoHostDesiredObject | null) => {
      if (reports >= 12) return;
      try {
        const status = committedStatusOf(record);
        const operation = record?.spec.operation;
        const progress = JSON.stringify({
          event: 'nanohost.object.wait',
          kind: record?.kind ?? 'missing',
          operation:
            operation === 'acquire' ||
            operation === 'build' ||
            operation === 'inspect' ||
            operation === 'presence' ||
            operation === 'import' ||
            operation === 'export' ||
            operation === 'collect' ||
            operation === 'purge'
              ? operation
              : undefined,
          want: record?.want,
          contact: record?.contactLevel,
          phase: status?.phase ?? 'unobserved',
          receiptIndex: status?.phase === 'queued' && status.waitsFor.includes('receipt_index'),
          bridgeOpen: status?.phase === 'attempting' && status.step === 'bridge_open',
          handoff: record?.settlementMeta?.pendingNativeHandoff !== undefined,
          settled: record?.settledAt != null,
        });
        if (lastProgress === progress) return;
        lastProgress = progress;
        reports++;
        console.error(progress);
      } catch {
        // A diagnostic failure cannot affect admission or completion.
      }
    };
    const terminal = (record: StoredNanoHostDesiredObject | null) => {
      reportProgress(record);
      const status = committedStatusOf(record);
      if (record && status && predicate(status, record)) return structuredClone(status);
      return record && onTerminalRecord?.(record);
    };
    const first = terminal(initial);
    if (first instanceof Error) throw first;
    if (first) return first;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('NanoHost object wait aborted.');
    }

    // The lease was captured before the first read. Bind only the stored image origin,
    // never the connection generation or a new lease installed during that read.
    // If a successor Epoch already replaced the origin Epoch before this wait started, skip
    // waiting and re-check durable settlement so a stored result still wins over Host loss.
    const originLost = Boolean(
      lease &&
        initial?.kind === 'image' &&
        initial.targetId === targetId &&
        initial.originEpochId !== null &&
        initial.originEpochId !== lease.physicalEpoch
    );
    const loss =
      !originLost &&
      lease &&
      initial?.kind === 'image' &&
      initial.targetId === targetId &&
      initial.originEpochId === lease.physicalEpoch
        ? lease.loss
        : undefined;
    const waitSignal = loss && signal ? AbortSignal.any([signal, loss]) : (loss ?? signal);
    const observed = originLost
      ? null
      : await new Promise<HostObjectStatus | null>((resolve, reject) => {
          let settled = false;
          let abortCleanup: Disposable | undefined;
          let sharedUnsubscribe: (() => void) | undefined;
          const cleanup = () => {
            if (settled) return;
            settled = true;
            sharedUnsubscribe?.();
            abortCleanup?.[Symbol.dispose]();
          };
          const onRecord = (record: StoredNanoHostDesiredObject) => {
            if (settled) return;
            const result = terminal(record);
            if (!result) return;
            cleanup();
            if (result instanceof Error) reject(result);
            else resolve(result);
          };
          let reading = false;
          let dirty = false;
          let unread: unknown;
          const reloadFromCore = () => {
            if (settled) return;
            if (reading) {
              dirty = true;
              return;
            }
            reading = true;
            void readDesiredObject(targetId, objectId, waitSignal)
              .then(
                (loaded) => {
                  unread = undefined;
                  if (loaded) onRecord(loaded);
                },
                (error: unknown) => {
                  // A writer exit schedules another read when the same file reopens.
                  if (!waitSignal?.aborted) unread = error;
                }
              )
              .finally(() => {
                reading = false;
                if (dirty) {
                  dirty = false;
                  reloadFromCore();
                }
              });
          };
          const onAbort = () => {
            if (settled) return;
            cleanup();
            if (loss?.aborted && !signal?.aborted) {
              resolve(null);
              return;
            }
            // The time is over, but Core could not see what the Host did in it.
            if (signal?.reason?.name === 'TimeoutError' && storageGaveNoAnswer(unread)) {
              reject(unread);
              return;
            }
            reject(
              signal?.reason instanceof Error
                ? signal.reason
                : new Error('NanoHost object wait aborted.')
            );
          };
          sharedUnsubscribe = subscribeDesiredCommits(reloadFromCore);
          if (waitSignal) {
            abortCleanup = addAbortListener(waitSignal, onAbort);
            if (waitSignal.aborted) {
              onAbort();
              return;
            }
          }
          reloadFromCore();
        });
    if (observed) return observed;

    // H1 ends only the wait. A racing durable settlement still owns the result.
    const final = terminal(await readDesiredObject(targetId, objectId, signal));
    if (final instanceof Error) throw final;
    if (final) return final;
    throw new NanoHostObjectExchangeError(
      409,
      'recovery_required',
      'Host lost before image settlement. The original outcome is unknown.'
    );
  }

  function registerStatusConsumer(
    kind: HostDesiredObject['kind'],
    consumer: HostObjectStatusConsumer
  ): void {
    const list = consumers.get(kind) ?? [];
    list.push(consumer);
    consumers.set(kind, list);
  }

  // Post-commit kind observers for extension-DB side effects and live stream cleanup.
  // Proof validation, Core receipt settlement, and `want -> forget` discharge already committed
  // atomically inside `apply-sync`; all prepared-image handoffs run from `pendingNativeHandoffs`.
  async function runBuiltinStatusObserver(
    record: StoredNanoHostDesiredObject,
    status: HostObjectStatus,
    readiness: NanoHostExchangeReadiness,
    _observedAt: string,
    connection: object
  ): Promise<void> {
    if (record.kind === 'image') {
      return;
    }

    if (record.kind === 'sandbox') {
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(record.spec);
      if (!parsedSpec.success) return;
      const spec = parsedSpec.data;

      if (
        status.phase === 'attempting' &&
        status.facts?.state === 'created' &&
        typeof status.facts.outcomeDigest === 'string'
      ) {
        await deps.settleSandboxCreateReceipt?.({
          physicalConnection: connection,
          readiness,
          spec,
          outcome: { kind: 'created', outcomeDigest: status.facts.outcomeDigest },
        });
        return;
      }

      if (status.phase === 'running' && typeof status.facts.outcomeDigest === 'string') {
        await deps.settleSandboxCreateReceipt?.({
          physicalConnection: connection,
          readiness,
          spec,
          outcome: { kind: 'created', outcomeDigest: status.facts.outcomeDigest },
        });
        return;
      }

      if (status.phase === 'failed') {
        const detail = status.detail ?? {};
        if (detail.state === 'created' && typeof detail.outcomeDigest === 'string') {
          await deps.settleSandboxCreateReceipt?.({
            physicalConnection: connection,
            readiness,
            spec,
            outcome: { kind: 'created', outcomeDigest: detail.outcomeDigest },
          });
        } else if (
          detail.failureCode === 'effect_failed' &&
          typeof detail.outcomeDigest === 'string' &&
          detail.storageEvidence !== undefined
        ) {
          await deps.settleSandboxCreateReceipt?.({
            physicalConnection: connection,
            readiness,
            spec,
            outcome: {
              kind: 'effect_failed',
              outcomeDigest: detail.outcomeDigest,
              storageEvidence: detail.storageEvidence,
            },
          });
        }
        return;
      }

      // S3/S4: Core idle-delete stop receipts commit inside `apply-sync` (never post-commit).
      return;
    }

    if (record.kind === 'storage') {
      const parsedSpec = HostStorageObjectSpecSchema.safeParse(record.spec);
      if (!parsedSpec.success) return;
      const spec = parsedSpec.data;
      const writerHold = parseDurableWriterHold(record.settlementMeta?.writerHold);

      if (status.phase === 'succeeded' && spec.operation === 'purge') {
        const sanitized = sanitizeStorageObjectResult(spec.operation, status.result);
        if (sanitized.state === 'purged' && sanitized.storageRef === spec.storageRef) {
          const observedAt = record.settledAt ?? record.updatedAt;
          await deps.onStoragePurgeObserved?.({
            targetId: record.targetId,
            objectId: record.objectId,
            storageRef: spec.storageRef,
            observedAt,
          });
        }
        return;
      }

      if (status.phase === 'succeeded' && spec.operation === 'inspect') {
        const sanitized = sanitizeStorageObjectResult(spec.operation, status.result);
        // S3/S4: Core retirement-inspection receipts commit inside `apply-sync`; only Native writer-hold handoff runs here.
        if (writerHold) {
          await deps.resolveStorageWriterHold?.({
            readiness,
            writerHold,
            observed: sanitized,
          });
        }
        return;
      }
      return;
    }

    if (record.kind === 'transfer') {
      if (
        status.phase === 'succeeded' ||
        status.phase === 'failed' ||
        status.phase === 'unknown' ||
        status.phase === 'absent'
      ) {
        releaseEphemeralTransferStream(record.objectId);
      }
    }
  }

  /** Reads one report of the Host, which has to come from the session that Core works with. */
  function parseInventory(
    body: Uint8Array,
    readiness: NanoHostExchangeReadiness
  ): HostObjectInventory {
    if (body.byteLength > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_set_bound_exceeded',
        `Host inventory snapshot exceeds ${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes.`
      );
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(Buffer.from(body).toString('utf8'));
    } catch (cause) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_object_sync_invalid',
        'Host inventory snapshot is not valid JSON.',
        { cause }
      );
    }
    const parsedInventory = HostObjectInventorySchema.safeParse(parsedJson);
    if (!parsedInventory.success) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_object_sync_invalid',
        'Host inventory snapshot violates the object-exchange contract.'
      );
    }
    const inventory = parsedInventory.data;
    if (
      inventory.session.physicalEpoch !== readiness.physicalEpoch ||
      inventory.session.connectionGeneration !== readiness.connectionGeneration ||
      inventory.session.receiptStoreId !== readiness.receiptStoreId
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host inventory session does not match the current authoritative readiness.'
      );
    }
    return inventory;
  }

  async function exchange(
    physicalConnection: object,
    rawBody: Uint8Array
  ): Promise<HostDesiredSet> {
    let body: Uint8Array;
    try {
      body = freezePlainEntryValue(rawBody, { maxByteLength: NANOHOST_OBJECT_EXCHANGE_MAX_BYTES });
    } catch (cause) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_object_sync_invalid',
        'Invalid inventory bytes.',
        { cause }
      );
    }
    const readiness = Object.freeze({ ...deps.requireExchangeReadiness(physicalConnection) });
    const inventory = parseInventory(body, readiness);
    // A report that names one object twice is damaged. `apply-sync` refuses it.
    const isWhole =
      new Set(inventory.objects.map(({ id }) => id)).size === inventory.objects.length;
    deps.onReport(physicalConnection, {
      seq: inventory.seq,
      healthy: isWhole && inventory.health.status === 'healthy',
    });
    const exchangeDeadline = deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS);
    const coreDb = requireCoreDb();
    const targetKey = canonicalJsonText([coreDb.dataRoot, readiness.targetId]);
    // Capture both predecessor chains before publishing either tail. A connection
    // cannot overtake its earlier round even if its target has been replaced.
    const priorTarget = inFlightExchangeByTarget.get(targetKey);
    const priorConnection = inFlightExchangeByConnection.get(physicalConnection);
    let resolveTurn!: () => void;
    const turnPromise = new Promise<void>((resolve) => {
      resolveTurn = resolve;
    });
    inFlightExchangeByTarget.set(targetKey, turnPromise);
    inFlightExchangeByConnection.set(physicalConnection, turnPromise);
    try {
      await Promise.all([priorConnection, priorTarget]);
      const current = deps.requireExchangeReadiness(physicalConnection);
      if (
        current.connectionId !== readiness.connectionId ||
        current.connectionGeneration !== readiness.connectionGeneration ||
        current.targetId !== readiness.targetId ||
        current.identityId !== readiness.identityId ||
        current.deploymentId !== readiness.deploymentId ||
        current.receiptStoreId !== readiness.receiptStoreId ||
        current.physicalEpoch !== readiness.physicalEpoch
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Sync connection changed while waiting.'
        );
      }
      return await exchangeSerialized(
        coreDb,
        physicalConnection,
        inventory,
        readiness,
        exchangeDeadline
      );
    } finally {
      if (inFlightExchangeByConnection.get(physicalConnection) === turnPromise) {
        inFlightExchangeByConnection.delete(physicalConnection);
      }
      if (inFlightExchangeByTarget.get(targetKey) === turnPromise) {
        inFlightExchangeByTarget.delete(targetKey);
      }
      resolveTurn();
    }
  }

  /**
   * Records what has to be on record before an order to end a Sandbox goes out, and gives the answer
   * that carries these orders. A problem keeps back only the order of its own Sandbox.
   */
  async function withStops(
    result: AppliedReport,
    applyReport: (repeatedStopIds: readonly string[]) => Promise<AppliedReport>,
    readiness: NanoHostExchangeReadiness,
    deadline: AbsoluteMonotonicDeadline
  ): Promise<AppliedReport> {
    const { recordStop } = deps;
    if (!recordStop) return result;
    const record = async (sandboxRuntimeId: string, order: 'first' | 'again' | 'elapsed') => {
      try {
        await recordStop({
          sandboxRuntimeId,
          order,
          physicalEpoch: readiness.physicalEpoch,
          receiptStoreId: readiness.receiptStoreId,
          signal: AbortSignal.timeout(Math.max(1, Math.floor(remainingTimeMs(deadline)))),
        });
        return true;
      } catch (error) {
        logRedactedErrorCause('nanohost_sandbox_stop_not_recorded', error);
        return false;
      }
    };
    // The time of a stop is over (S10): the order in this answer still goes out, or an earlier one
    // did, but only after Core has the Sandbox on record as lost. Otherwise the order is held back.
    const heldBack = new Set<string>();
    const recordElapsed = async ({ elapsedStopIds = [] }: AppliedReport) => {
      for (const id of elapsedStopIds) if (!(await record(id, 'elapsed'))) heldBack.add(id);
    };
    const isOrder = ({ kind, want }: HostDesiredObject) => kind === 'sandbox' && want === 'absent';
    // An answer that has not left Core still owes its orders to the next one.
    const ordersOf = ({ objects }: AppliedReport) =>
      objects.filter((object) => isOrder(object) && !heldBack.has(object.id)).map(({ id }) => id);
    await recordElapsed(result);
    let answer = result;
    let hasNewOrder = false;
    const repeatedStopIds = ordersOf(result);
    for (const { objectId, order } of result.stopsToRecord ?? []) {
      if (!(await record(objectId, order))) continue;
      hasNewOrder = true;
      if (order === 'again') repeatedStopIds.push(objectId);
    }
    if (hasNewOrder) {
      try {
        answer = await applyReport(repeatedStopIds);
        await recordElapsed(answer);
      } catch (error) {
        // The first answer may not leave with a held order, and an answer without it would hide that
        // Core could not store the new order. The Host gets the storage error.
        if (answer.objects.some((object) => isOrder(object) && heldBack.has(object.id)))
          throw error;
        // The first answer is still true. A later report brings the order out.
        logRedactedErrorCause('nanohost_sandbox_stop_not_sent', error);
      }
    }
    // The same report gets an answer without the held orders, which are used. The Host then leaves
    // these Sandboxes as they are. When Core cannot store that answer, none leaves.
    while (answer.objects.some((object) => isOrder(object) && heldBack.has(object.id))) {
      answer = await applyReport(ordersOf(answer));
      await recordElapsed(answer);
    }
    return answer;
  }

  async function exchangeSerialized(
    coreDb: CoreDataRoot,
    physicalConnection: object,
    inventory: HostObjectInventory,
    readiness: NanoHostExchangeReadiness,
    exchangeDeadline: AbsoluteMonotonicDeadline
  ): Promise<HostDesiredSet> {
    const observedAt = now();
    const tenure = buildHostTenureBinding(readiness);
    const barrier = readiness.nativeStorage?.publicationBarrier;

    // The writer checks the durable Sync coordinate, receipt and Ready in that order.

    const applyReport = async (repeatedStopIds: readonly string[]) => {
      const reply = await mutateHostDesiredObjects(
        coreDb,
        {
          kind: 'apply-sync',
          targetId: readiness.targetId,
          inventory,
          observer: {
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            receiptStoreId: readiness.receiptStoreId,
          },
          hostRepeatsStops: readiness.deleteRepeatSupported === true,
          repeatedStopIds: [...repeatedStopIds],
        },
        { readiness, readinessFrozen: true, deadline: exchangeDeadline, observedAt }
      );
      if (reply.kind === 'committed-reply-not-retained') {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_reply_not_retained',
          'Host desired-object sync committed previously, but its reply payload was not retained.'
        );
      }
      if (reply.kind !== 'apply-sync') {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_protocol_fault',
          'Unexpected desired-object mutation result for apply-sync.'
        );
      }
      return reply;
    };
    const syncResult = await applyReport([]).catch((error) => translateRefusal(error));
    const answer = await withStops(syncResult, applyReport, readiness, exchangeDeadline);

    // SUP-W1-SYNC-REPLY-RULING-1215: The Sync reply is verbatim the snapshot committed and
    // returned by `apply-sync`. Follow-up outbox settlement never alters reply revision or objects.
    const desired: HostDesiredSet = HostDesiredSetSchema.parse({
      schemaVersion: 1,
      session: {
        physicalEpoch: readiness.physicalEpoch,
        connectionGeneration: readiness.connectionGeneration,
      },
      revision: answer.revision,
      objects: answer.objects,
    });
    const encodedBytes = Buffer.byteLength(canonicalJsonText(desired), 'utf8');
    if (encodedBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_set_bound_exceeded',
        `Desired set snapshot (${encodedBytes} bytes) exceeds ${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes.`
      );
    }

    const handoffs = syncResult.pendingNativeHandoffs ?? [];
    if (syncResult.exactCursorReplay && handoffs.length === 0) return desired;

    const recordById = new Map<string, StoredNanoHostDesiredObject>();
    for (const record of syncResult.records) {
      recordById.set(record.objectId, structuredClone(record));
    }
    for (const update of syncResult.observedUpdates) {
      recordById.set(update.record.objectId, structuredClone(update.record));
    }
    for (const update of syncResult.exactCursorReplay ? [] : syncResult.observedUpdates) {
      await runBuiltinStatusObserver(
        structuredClone(update.record),
        structuredClone(update.status),
        readiness,
        observedAt,
        physicalConnection
      );
    }

    const deliverOutboxHandoff = async (handoff: (typeof handoffs)[number]) => {
      const storage = readiness.nativeStorage ?? deps.readNativeStorage();
      const dataRoot = resolveDataRoot(storage);
      const record =
        recordById.get(handoff.objectId) ??
        (await readDesiredObject(
          readiness.targetId,
          handoff.objectId,
          undefined,
          Math.max(1, remainingTimeMs(exchangeDeadline))
        ));
      if (!record) return;
      if (handoff.handoffKind === 'image-prepared' && record.kind === 'image') {
        if (deps.settlePreparedImage) {
          const meta = parseImageSettlementMeta(record.settlementMeta);
          // Replay retains the original pending list. A later Sync can also pick up a row
          // whose Native receipt committed before the Core pump ran.
          let receipt: Awaited<ReturnType<typeof readWorkerImageSettlementOffMain>>;
          try {
            receipt = await readWorkerImageSettlementOffMain(dataRoot, record.objectId, {
              timeoutMs: Math.max(1, remainingTimeMs(exchangeDeadline)),
            });
          } catch (cause) {
            throw new WorkerImageSettlementDeferred(
              'Worker image settlement storage is unavailable.',
              { cause }
            );
          }
          if (meta && receipt === null) {
            const outcome =
              handoff.resultDigest === 'failure:effect_failed'
                ? { kind: 'failure' as const, failureCode: 'effect_failed' as const }
                : {
                    kind: 'success' as const,
                    imageDigest: requireSha256Field(handoff.resultDigest, 'image digest'),
                  };
            await deps.settlePreparedImage({
              objectId: record.objectId,
              meta,
              outcome,
              readiness,
              timeoutMs: Math.max(1, remainingTimeMs(exchangeDeadline)),
              coreSettled: true,
              ...(handoff.acquisitionDecisionDigest !== undefined
                ? { acquisitionDecisionDigest: handoff.acquisitionDecisionDigest }
                : {}),
            });
          }
        }
      } else if (handoff.handoffKind === 'sandbox-runtime' && record.kind === 'sandbox') {
        const parsedSpec = HostSandboxObjectSpecSchema.safeParse(record.spec);
        const status = committedStatusOf(record);
        if (
          !parsedSpec.success ||
          status?.kind !== 'sandbox' ||
          status.phase !== 'absent' ||
          status.proof.kind !== 'exact_stop'
        ) {
          return;
        }
      } else {
        return;
      }

      // The Core pump takes only the key and verifies Native evidence before completing a row.
      const completed = await reconcileNanoHostHandoffOutboxOffMain(
        dataRoot,
        {
          targetId: readiness.targetId,
          objectId: handoff.objectId,
          handoffKind: handoff.handoffKind,
          pinnedReady: tenure,
        },
        {
          timeoutMs: Math.max(1, remainingTimeMs(exchangeDeadline)),
        }
      ).catch(translateRefusal);
      if (completed === null) {
        return;
      }
      recordById.set(completed.record.objectId, completed.record);
      notifyDesiredCommit();
    };

    // Each pending row gets an attempt, even if an earlier delivery failed.
    let firstFailure: { error: unknown } | undefined;
    for (const handoff of handoffs) {
      try {
        await deliverOutboxHandoff(handoff);
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    // An exact replay still owes the original reply if a delivery remains pending.
    if (syncResult.exactCursorReplay) return desired;
    if (firstFailure) throw firstFailure.error;

    // RB13 / Ruling 8: Pass an independent deep clone to every status consumer so no consumer can
    // mutate or replace the committed answer delivered to durable waiters.
    for (const update of syncResult.observedUpdates) {
      const latestRecord = recordById.get(update.record.objectId) ?? update.record;
      const kindConsumers = consumers.get(latestRecord.kind) ?? [];
      for (const consumer of kindConsumers) {
        await consumer(
          structuredClone(latestRecord),
          structuredClone(update.status),
          readiness,
          observedAt,
          physicalConnection
        );
      }
    }

    // D1-W5: Recheck original connection tenure before returning desired objects.
    if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host connection tenure changed before object exchange completed.'
      );
    }

    const observedPressure = new Set<HostPressureReasonToken>();
    for (const object of inventory.objects) {
      if (object.phase !== 'queued') continue;
      for (const token of extractHostPressureTokens(object.waitsFor)) {
        observedPressure.add(token);
      }
    }
    lastPressureByTarget.set(readiness.targetId, [...observedPressure]);

    notifyAcceptedSyncReady(readiness);
    return desired;
  }

  async function fetchBuildInput(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void,
    send: (
      file: NanoHostObjectBuildInput,
      commit: (write: () => void) => Promise<boolean>,
      signal: AbortSignal | undefined
    ) => Promise<boolean>
  ): Promise<void> {
    const readiness = deps.requireExchangeReadiness(physicalConnection);
    recheckAdmission();
    let payload: unknown;
    try {
      payload = await request.json();
    } catch (cause) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_build_input_invalid',
        'Build input request body must be valid JSON.',
        { cause }
      );
    }
    const record =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : null;
    const objectId = typeof record?.objectId === 'string' ? record.objectId : '';
    const dockerfileDigest =
      typeof record?.dockerfileDigest === 'string' ? record.dockerfileDigest : '';
    if (!objectId || !/^sha256:[0-9a-f]{64}$/.test(dockerfileDigest)) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_build_input_invalid',
        'Build input request requires objectId and dockerfileDigest.'
      );
    }
    const durable = await readDesiredObject(readiness.targetId, objectId, request.signal);
    if (
      !durable ||
      durable.kind !== 'image' ||
      durable.want !== 'run' ||
      durable.settledAt !== null ||
      durable.spec.operation !== 'build' ||
      durable.spec.dockerfileDigest !== dockerfileDigest
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_build_input_unavailable',
        'Build input is unavailable for this image object.'
      );
    }
    const durableBlob = await readObjectBlobAsync(dockerfileDigest, request.signal);
    if (
      !durableBlob ||
      durableBlob.digest !== dockerfileDigest ||
      durableBlob.byteLength !== durable.spec.dockerfileByteLength
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_build_input_unavailable',
        'Durable Dockerfile bytes are unavailable for this image object.'
      );
    }
    const staged: NanoHostObjectBuildInput = {
      objectId,
      body: durableBlob.body,
      byteLength: durableBlob.byteLength,
      sha256: durableBlob.digest,
    };
    const sent = await send(
      staged,
      async (write) => {
        recheckAdmission();
        deps.requireExchangeReadiness(physicalConnection);
        write();
        return true;
      },
      request.signal
    );
    if (!sent) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_build_input_aborted',
        'Build input transfer did not complete.'
      );
    }
  }
  /** A suspended byte grant cannot outlive the exact provider or physical Ready which requested it. */
  function assertTransferDelivery(
    physicalConnection: object,
    original: NanoHostExchangeReadiness,
    objectId: string,
    provider: object
  ) {
    const current = deps.requireExchangeReadiness(physicalConnection);
    if (
      ephemeralTransferStreams.get(objectId) !== provider ||
      current.targetId !== original.targetId ||
      current.identityId !== original.identityId ||
      current.deploymentId !== original.deploymentId ||
      current.connectionId !== original.connectionId ||
      current.connectionGeneration !== original.connectionGeneration ||
      current.physicalEpoch !== original.physicalEpoch ||
      current.receiptStoreId !== original.receiptStoreId
    )
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Transfer provider or physical Ready changed during delivery.'
      );
  }

  async function fetchTransferImportBytes(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void,
    send: (
      stream: NanoHostObjectTransferImportStream,
      commit: (write: () => void) => Promise<boolean>,
      signal: AbortSignal | undefined
    ) => Promise<boolean>
  ): Promise<void> {
    const readiness = Object.freeze({ ...deps.requireExchangeReadiness(physicalConnection) });
    recheckAdmission();
    let payload: unknown;
    try {
      payload = await request.json();
    } catch (cause) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer import bytes request body must be valid JSON.',
        { cause }
      );
    }
    const objectId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? String((payload as Record<string, unknown>).objectId ?? '')
        : '';
    if (!objectId || !/^[0-9a-f]{64}$/.test(objectId)) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer import bytes request requires a valid objectId.'
      );
    }
    const durable = await readDesiredObject(readiness.targetId, objectId, request.signal);
    const parsedSpec =
      durable?.kind === 'transfer' ? HostTransferObjectSpecSchema.safeParse(durable.spec) : null;
    if (
      !durable ||
      durable.want !== 'run' ||
      durable.settledAt !== null ||
      !parsedSpec?.success ||
      parsedSpec.data.operation !== 'import'
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Transfer import bytes are unavailable for this object.'
      );
    }
    const live = ephemeralTransferStreams.get(objectId);
    if (!live?.importPayload) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Live grant-gated import payload is unavailable for this object.'
      );
    }
    const spec = parsedSpec.data;
    const streamSignal = live.signal
      ? AbortSignal.any([request.signal, live.signal])
      : request.signal;
    const sent = await send(
      { objectId, spec, payload: live.importPayload },
      async (write) => {
        deps.requireExchangeReadiness(physicalConnection);
        recheckAdmission();
        const postCheck = live.beforeDelivery ? await live.beforeDelivery() : undefined;
        if (typeof postCheck === 'function') {
          const checked = postCheck();
          if (checked) await checked;
        }
        request.signal?.throwIfAborted();
        live.signal?.throwIfAborted();
        recheckAdmission();
        assertTransferDelivery(physicalConnection, readiness, objectId, live);
        write();
        return true;
      },
      streamSignal
    );
    if (!sent) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_aborted',
        'Transfer import byte stream did not complete.'
      );
    }
  }

  async function receiveTransferExportBytes(
    physicalConnection: object,
    request: Request,
    stageExportOverride?: CreateNanoHostObjectExchangeInput['stageTransferExport']
  ): Promise<void> {
    const stageExport = stageExportOverride ?? deps.stageTransferExport;
    if (!stageExport) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_transfer_staging_unavailable',
        'Transfer export staging handler is unavailable.'
      );
    }
    const readiness = deps.requireExchangeReadiness(physicalConnection);
    const objectId = request.headers.get('x-openkit-object-id') ?? '';
    if (!objectId || !/^[0-9a-f]{64}$/.test(objectId)) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer export upload requires x-openkit-object-id.'
      );
    }
    const durable = await readDesiredObject(readiness.targetId, objectId, request.signal);
    const parsedSpec =
      durable?.kind === 'transfer' ? HostTransferObjectSpecSchema.safeParse(durable.spec) : null;
    if (
      !durable ||
      durable.want !== 'run' ||
      durable.settledAt !== null ||
      !parsedSpec?.success ||
      parsedSpec.data.operation !== 'export'
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Transfer export object is not accepting bytes.'
      );
    }
    const spec = parsedSpec.data;
    const exportTenure = buildHostTenureBinding(readiness);
    const exportBarrier = readiness.nativeStorage?.publicationBarrier;
    const assertCurrent = () => {
      const current = deps.requireExchangeReadiness(physicalConnection);
      if (
        current.physicalEpoch !== readiness.physicalEpoch ||
        current.connectionGeneration !== readiness.connectionGeneration ||
        (readiness.connectionId !== undefined && current.connectionId !== readiness.connectionId) ||
        (exportTenure && exportBarrier && !exportBarrier.isOriginalConnectionCurrent(exportTenure))
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host physical Epoch or connection changed during transfer export upload.'
        );
      }
    };
    const staged = await stageExport(spec, objectId, request, assertCurrent);
    assertCurrent();
    await advanceDesiredWant(
      readiness.targetId,
      objectId,
      'run',
      { stagedExport: staged },
      { readiness, readinessFrozen: true }
    );
  }

  async function fetchTransferCollectChecks(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void
  ): Promise<{ readonly objectId: string; readonly checks: HostTransferCollectChecks }> {
    const readiness = Object.freeze({ ...deps.requireExchangeReadiness(physicalConnection) });
    recheckAdmission();
    let payload: unknown;
    try {
      payload = await request.json();
    } catch (cause) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer collect checks request body must be valid JSON.',
        { cause }
      );
    }
    const objectId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? String((payload as Record<string, unknown>).objectId ?? '')
        : '';
    if (!objectId || !/^[0-9a-f]{64}$/.test(objectId)) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer collect checks request requires a valid objectId.'
      );
    }
    const durable = await readDesiredObject(readiness.targetId, objectId, request.signal);
    const parsedSpec =
      durable?.kind === 'transfer' ? HostTransferObjectSpecSchema.safeParse(durable.spec) : null;
    if (
      !durable ||
      durable.want !== 'run' ||
      durable.settledAt !== null ||
      !parsedSpec?.success ||
      parsedSpec.data.operation !== 'collect'
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Transfer collect checks are unavailable for this object.'
      );
    }
    const live = ephemeralTransferStreams.get(objectId);
    if (!live?.collectChecks) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Live ephemeral collect checks are unavailable for this object.'
      );
    }
    const postCheck = live.beforeDelivery ? await live.beforeDelivery() : undefined;
    if (typeof postCheck === 'function') {
      const checked = postCheck();
      if (checked) await checked;
    }
    request.signal?.throwIfAborted();
    live.signal?.throwIfAborted();
    recheckAdmission();
    assertTransferDelivery(physicalConnection, readiness, objectId, live);
    return { objectId, checks: live.collectChecks };
  }

  async function receiveTransferCollectCandidate(
    physicalConnection: object,
    request: Request,
    stageCandidateOverride?: CreateNanoHostObjectExchangeInput['stageTransferCollectCandidate']
  ): Promise<void> {
    const stageCandidate = stageCandidateOverride ?? deps.stageTransferCollectCandidate;
    if (!stageCandidate) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_transfer_staging_unavailable',
        'Transfer collect staging handler is unavailable.'
      );
    }
    const readiness = deps.requireExchangeReadiness(physicalConnection);
    const objectId = request.headers.get('x-openkit-object-id') ?? '';
    if (!objectId || !/^[0-9a-f]{64}$/.test(objectId)) {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer collect candidate upload requires x-openkit-object-id.'
      );
    }
    const durable = await readDesiredObject(readiness.targetId, objectId, request.signal);
    const parsedSpec =
      durable?.kind === 'transfer' ? HostTransferObjectSpecSchema.safeParse(durable.spec) : null;
    if (
      !durable ||
      durable.want !== 'run' ||
      durable.settledAt !== null ||
      !parsedSpec?.success ||
      parsedSpec.data.operation !== 'collect' ||
      parsedSpec.data.mode !== 'capture'
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_transfer_bytes_unavailable',
        'Transfer collect object is not accepting candidate archives.'
      );
    }
    const spec = parsedSpec.data;
    const collectTenure = buildHostTenureBinding(readiness);
    const collectBarrier = readiness.nativeStorage?.publicationBarrier;
    const assertCurrent = () => {
      const current = deps.requireExchangeReadiness(physicalConnection);
      if (
        current.physicalEpoch !== readiness.physicalEpoch ||
        current.connectionGeneration !== readiness.connectionGeneration ||
        (readiness.connectionId !== undefined && current.connectionId !== readiness.connectionId) ||
        (collectTenure &&
          collectBarrier &&
          !collectBarrier.isOriginalConnectionCurrent(collectTenure))
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host physical Epoch or connection changed during transfer collect candidate upload.'
        );
      }
    };
    const staged = await stageCandidate(spec, objectId, request, assertCurrent);
    assertCurrent();
    await advanceDesiredWant(
      readiness.targetId,
      objectId,
      'run',
      { stagedCollect: staged },
      { readiness, readinessFrozen: true }
    );
  }

  async function admitImageObject(
    rawRequest: HostImageAdmitRequest
  ): Promise<HostImageAdmitResult> {
    rawRequest = freezeEntry(rawRequest);
    // X1 / D1-W1 (B04): Freeze and copy all plain data fields (including imageExecution actor + workId)
    // and byte slices synchronously at entry before any `await`.
    const owned = freezePlainEntryValue({
      objectId: rawRequest.objectId,
      targetId: rawRequest.targetId,
      operation: rawRequest.operation,
      spec: rawRequest.spec,
      dockerfileBody: rawRequest.dockerfileBody,
      settlementMeta: rawRequest.settlementMeta,
      ...(rawRequest.imageExecution !== undefined
        ? {
            imageExecutionIdentity: {
              actor: rawRequest.imageExecution.actor,
              workId: rawRequest.imageExecution.workId,
            },
          }
        : {}),
    }) as {
      readonly objectId: string;
      readonly targetId?: string | undefined;
      readonly operation: HostImageAdmitRequest['operation'];
      readonly spec: HostImageObjectSpec;
      readonly dockerfileBody?: Uint8Array | undefined;
      readonly settlementMeta?: HostImageSettlementMeta | undefined;
      readonly imageExecutionIdentity?:
        | { readonly actor: Readonly<Record<string, unknown>>; readonly workId: string }
        | undefined;
    };
    const frozenExecution =
      rawRequest.imageExecution !== undefined && owned.imageExecutionIdentity !== undefined
        ? Object.freeze({
            actor: owned.imageExecutionIdentity.actor,
            workId: owned.imageExecutionIdentity.workId,
          })
        : undefined;
    const signal = rawRequest.signal;
    const request: HostImageAdmitRequest = {
      objectId: owned.objectId,
      ...(owned.targetId !== undefined ? { targetId: owned.targetId } : {}),
      operation: owned.operation,
      spec: owned.spec,
      ...(owned.dockerfileBody !== undefined
        ? { dockerfileBody: Buffer.from(owned.dockerfileBody) }
        : {}),
      ...(owned.settlementMeta !== undefined ? { settlementMeta: owned.settlementMeta } : {}),
      ...(frozenExecution !== undefined ? { imageExecution: frozenExecution } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    const entry = freezeExchangeEntry({
      explicitTargetId: request.targetId,
      signal,
      preparationDeadline: rawRequest.preparationDeadline,
    });

    if (request.spec.operation === 'presence' || request.operation === 'image.presence') {
      if (
        request.spec.operation !== 'presence' ||
        request.operation !== 'image.presence' ||
        request.settlementMeta ||
        request.imageExecution ||
        request.dockerfileBody ||
        !request.targetId ||
        !entry.tenure ||
        !isTargetSessionSyncReady(request.targetId)
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          request.operation,
          request.objectId,
          'Archive presence requires one synchronized Host and no prepared image metadata.'
        );
      }
    }
    // S4: Validate before any DB lookup/write so invalid request IDs or settlement metadata are refused at admission.
    validateDesiredObjectAdmission({
      object: {
        id: request.objectId,
        kind: 'image',
        want: 'run',
        spec: request.spec,
      },
      settlementMeta: request.settlementMeta ? { ...request.settlementMeta } : null,
      validatePreparedImage: deps.validatePreparedImage,
    });
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    if (request.settlementMeta) {
      const known = await deps.readSettledPreparedImage(request.objectId, request.settlementMeta);
      if (known) {
        const targetId = entry.targetId ?? resolveTargetId(request.targetId) ?? '';
        const existing = targetId
          ? await readDesiredObject(targetId, request.objectId, entry.signal)
          : null;
        return {
          targetId,
          objectId: request.objectId,
          revision: existing?.desiredRevision ?? 0,
          status: committedStatusOf(existing),
          alreadySettled: { digest: known.digest },
        };
      }
      deps.requireImageDecidingStorage?.();
    }
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (!readiness && request.imageExecution)) {
      throw new NanoHostEffectNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost is not ready for image object admission.'
      );
    }
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    let buildBlob:
      | { readonly digest: string; readonly byteLength: number; readonly contentBase64: string }
      | undefined;
    if (request.spec.operation === 'build') {
      const body = request.dockerfileBody;
      if (!body || body.byteLength !== request.spec.dockerfileByteLength) {
        throw new NanoHostObjectExchangeError(
          400,
          'nanohost_build_input_invalid',
          'Image build Dockerfile bytes do not match declared byteLength.'
        );
      }
      if (body.byteLength > HOST_OBJECT_BLOB_MAX_BYTES) {
        throw new NanoHostObjectExchangeError(
          400,
          'nanohost_build_input_invalid',
          `Dockerfile input is ${body.byteLength} UTF-8 bytes, exceeding the ${HOST_OBJECT_BLOB_MAX_BYTES}-byte limit.`
        );
      }
      const computedDigest = `sha256:${sha256Hex(body)}`;
      if (computedDigest !== request.spec.dockerfileDigest) {
        throw new NanoHostObjectExchangeError(
          400,
          'nanohost_build_input_invalid',
          'Image build Dockerfile bytes do not match declared digest.'
        );
      }
      buildBlob = {
        digest: computedDigest,
        byteLength: body.byteLength,
        contentBase64: body.toString('base64'),
      };
    }

    // Write order (R4): durable Core execution journal FIRST, then durable desired object SECOND.
    let journal: {
      readonly originalExecutionRef: DurableExecutionStepRefMeta;
      readonly desiredCommitted?: boolean | undefined;
      readonly abandon: (accepted: boolean) => Promise<void>;
    } | null = null;
    if (
      request.operation === 'image.acquire' &&
      request.spec.operation === 'acquire' &&
      request.settlementMeta &&
      request.imageExecution
    ) {
      if (!deps.admitCoreImageJournal || !readiness) {
        throw new NanoHostEffectNotEnqueuedError(
          request.operation,
          request.objectId,
          'Core image execution journal admission is unavailable.'
        );
      }
      journal = await deps.admitCoreImageJournal({
        readiness,
        objectId: request.objectId,
        imageReference: request.spec.imageReference,
        imageExecution: request.imageExecution,
        settlementMeta: request.settlementMeta,
        signal: entry.signal,
        deadline: entry.deadline,
      });
    }
    const metaPayload: Record<string, unknown> | null =
      request.settlementMeta || journal
        ? {
            ...(request.settlementMeta ?? {}),
            ...(journal ? { originalExecutionRef: journal.originalExecutionRef } : {}),
          }
        : null;
    // Production `admitCoreImageJournal` commits both `control_execution_steps` and
    // `host_desired_objects` atomically in one `core.sqlite` transaction; never perform a
    // second repair upsert if the committed desired row is missing (W1-U2 A3).
    if (journal?.desiredCommitted) {
      let committed: StoredNanoHostDesiredObject | null;
      try {
        committed = await readDesiredObject(targetId, request.objectId, entry.signal);
      } catch (readError) {
        if (entry.signal?.aborted) {
          await journal.abandon(false);
          throw new NanoHostObjectExchangeError(
            409,
            'recovery_required',
            'NanoHost image admission was cancelled after intent commit; outcome is unknown.',
            { cause: readError }
          );
        }
        throw readError;
      }
      if (entry.signal?.aborted) {
        await journal.abandon(false);
        throw new NanoHostObjectExchangeError(
          409,
          'recovery_required',
          'NanoHost image admission was cancelled after intent commit; outcome is unknown.'
        );
      }
      if (!committed) {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_store_unavailable',
          `Core image intent ${request.objectId} committed without its durable desired object.`
        );
      }
      return {
        targetId,
        objectId: request.objectId,
        revision: committed.desiredRevision,
        status: committedStatusOf(committed),
      };
    }
    let revision: number;
    try {
      revision = await upsertDesiredObject(
        targetId,
        {
          id: request.objectId,
          kind: 'image',
          want: 'run',
          spec: request.spec,
        },
        metaPayload,
        buildBlob,
        undefined,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      );
    } catch (error) {
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      if (isProvedNotCommittedStorageError(error) || waitableBoundKind !== undefined) {
        throw new NanoHostEffectNotEnqueuedError(
          request.operation,
          request.objectId,
          (error as NanoHostObjectExchangeError).message,
          { waitableBoundKind, cause: error }
        );
      }
      throw error;
    }
    const record = await readDesiredObject(targetId, request.objectId, entry.signal);
    return {
      targetId,
      objectId: request.objectId,
      revision,
      status: committedStatusOf(record),
    };
  }

  async function readImageObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'Host session is not ready; image object state is unknown.'
      );
    }
    const record = await readDesiredObject(resolved, objectId);
    return record?.kind === 'image' ? record : null;
  }

  async function withdrawImageObject(objectId: string, targetId?: string): Promise<number> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost target is unavailable for image withdrawal.'
      );
    }
    return advanceDesiredWant(resolved, objectId, 'absent');
  }

  async function waitForImageObject(
    request: HostImageWaitRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const targetId = resolveTargetId(request.targetId);
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for image status wait.'
      );
    }
    const status = await waitForObjectStatus(
      targetId,
      request.objectId,
      (observed, record) => {
        if (observed.phase === 'succeeded') {
          return request.requireDurableSettlement
            ? record.settledAt !== null && record.settlementMeta?.pendingNativeHandoff === undefined
            : true;
        }
        if (observed.phase === 'failed') {
          return request.requireDurableSettlement
            ? record.settledAt !== null && record.settlementMeta?.pendingNativeHandoff === undefined
            : true;
        }
        return observed.phase === 'unknown' || observed.phase === 'absent';
      },
      request.signal,
      (record) => {
        // Withdrawal cannot settle an exposed build. A committed result still waits for
        // its pending handoff when the caller requires durable settlement.
        if (
          record.kind === 'image' &&
          record.spec.operation === 'build' &&
          record.want === 'absent' &&
          record.settlementMeta?.runSentRevision !== undefined &&
          record.lastStatus?.phase !== 'succeeded' &&
          record.lastStatus?.phase !== 'failed'
        ) {
          return new NanoHostObjectExchangeError(
            409,
            'recovery_required',
            `NanoHost image build ${request.objectId} was withdrawn after exposure. Its outcome is unknown.`
          );
        }
        // WB6 / DB08: Committed mark-zero cancellation (`want === 'forget' && settledAt !== null`
        // with no Host status) wakes durable waiters immediately without waiting for a Host report.
        if (
          record.want === 'forget' &&
          record.settledAt !== null &&
          committedStatusOf(record) === null
        ) {
          return new NanoHostObjectExchangeError(
            409,
            'nanohost_object_absent',
            `NanoHost image object ${request.objectId} was cancelled before Host contact.`
          );
        }
        return null;
      },
      request.observeHostLoss ? deps.readHostLease?.(targetId) : undefined
    );
    if (status.phase === 'succeeded') {
      return { ...status.result };
    }
    if (status.phase === 'failed') {
      throw new NanoHostObjectExchangeError(
        500,
        'effect_failed',
        `NanoHost effect failed: ${status.cause}.`
      );
    }
    if (status.phase === 'unknown') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost image object ${request.objectId} outcome is unknown: ${status.what}.`
      );
    }
    const absentReason = status.phase === 'absent' ? status.proof.kind : status.phase;
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_absent',
      `NanoHost image object ${request.objectId} ended absent (${absentReason}).`
    );
  }

  // The kernel can repeat its previous answer in a new connection's inventory.
  // Accept only a fresh ID under the exact connection that received the original query.
  async function runArchivePresence(
    request: HostImageObjectRequest
  ): Promise<Record<string, unknown>> {
    const { targetId, objectId, signal, spec } = request;
    const entry = freezeExchangeEntry({ explicitTargetId: targetId, signal });
    const tenure = entry.tenure;
    if (
      !targetId ||
      !tenure ||
      spec.operation !== 'presence' ||
      !isTargetSessionSyncReady(targetId)
    ) {
      throw new NanoHostEffectNotEnqueuedError(
        request.operation,
        objectId,
        'Archive presence requires a synchronized Host.'
      );
    }
    const current = () =>
      isTargetSessionSyncReady(targetId) &&
      isDeepStrictEqual(buildHostTenureBinding(resolveReadinessForTarget(targetId)), tenure) &&
      (entry.readiness?.nativeStorage?.publicationBarrier?.isOriginalConnectionCurrent(tenure) ??
        true);
    const stale = () =>
      new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'Archive presence is unproved for this Host connection.'
      );
    if ((await readDesiredObject(targetId, objectId, signal)) || !current()) throw stale();
    signal?.throwIfAborted();
    const sessionLost = stale();
    const lease = deps.readHostLease?.(targetId);
    let admitted: HostImageAdmitResult | undefined;
    try {
      admitted = await admitImageObject(request);
      if (!current()) throw sessionLost;
      const answer = await waitForObjectStatus(
        targetId,
        objectId,
        (status, record) =>
          status.phase === 'succeeded' &&
          record.forgottenAt !== null &&
          record.originEpochId === tenure.physicalEpoch &&
          record.lastObservedEpoch === tenure.physicalEpoch &&
          isDeepStrictEqual(record.spec, spec) &&
          current(),
        signal,
        (record) => {
          if (!current()) return sessionLost;
          const phase = record.lastStatus?.phase;
          if (
            record.originEpochId !== tenure.physicalEpoch ||
            !isDeepStrictEqual(record.spec, spec) ||
            phase === 'failed' ||
            phase === 'absent' ||
            phase === 'unknown' ||
            (record.want !== 'run' && phase !== 'succeeded')
          )
            return stale();
          return null;
        },
        lease
      );
      signal?.throwIfAborted();
      if (answer.phase !== 'succeeded' || !current()) throw stale();
      return answer.result;
    } catch (error) {
      if (!(error instanceof NanoHostEffectNotEnqueuedError)) {
        // A cancelled caller has no authority to release a possibly delivered read.
        // Withdraw only a still-live Run, leaving proof and Forget to reconciliation.
        const record = await readDesiredObject(targetId, objectId);
        if (
          record?.want === 'run' &&
          record.kind === 'image' &&
          isDeepStrictEqual(record.spec, spec)
        ) {
          const revision = await withdrawImageObject(objectId, targetId);
          signal?.throwIfAborted();
          if (
            error === sessionLost &&
            admitted?.targetId === targetId &&
            admitted.objectId === objectId &&
            admitted.status === null &&
            record.targetId === targetId &&
            record.objectId === objectId &&
            record.originEpochId === tenure.physicalEpoch &&
            record.desiredRevision === admitted.revision &&
            record.specDigest === sha256CanonicalJson(spec) &&
            record.contactLevel === 0 &&
            record.lastStatus === null &&
            record.settledAt === null &&
            revision > admitted.revision
          ) {
            // A Sync can race the withdrawal. Only the committed local cancellation
            // at this revision proves no Run was ever sent. Forget is still owed.
            const cancelled = await readDesiredObject(targetId, objectId, signal);
            signal?.throwIfAborted();
            if (
              cancelled?.targetId === targetId &&
              cancelled.objectId === objectId &&
              cancelled.kind === 'image' &&
              cancelled.originEpochId === tenure.physicalEpoch &&
              cancelled.specDigest === record.specDigest &&
              isDeepStrictEqual(cancelled.spec, spec) &&
              cancelled.desiredRevision === revision &&
              cancelled.contactLevel === 0 &&
              cancelled.lastStatus === null &&
              cancelled.want === 'forget' &&
              cancelled.settledAt !== null &&
              cancelled.forgottenAt === null &&
              !current()
            ) {
              throw new ImagePresenceCancelledBeforeContact(
                'The archive read ended locally before the Host received it.',
                { cause: error }
              );
            }
          }
        }
      }
      throw error;
    }
  }

  // Waiters are passive. Only the owner of this exact preparation may withdraw a live
  // Run, including when cancellation raced its admission. Exposure still needs proof.
  async function withdrawInterruptedPreparation(
    request: HostImageObjectRequest | HostStorageRunRequest,
    error: unknown
  ): Promise<never> {
    const { targetId, objectId, signal, spec } = request;
    if (!request.preparationDeadline || !targetId || !signal?.aborted) throw error;
    if (!(error instanceof NanoHostEffectNotEnqueuedError)) {
      const record = await readDesiredObject(targetId, objectId);
      const kind = request.operation === 'storage.inspect' ? 'storage' : 'image';
      if (record?.want === 'run' && record.kind === kind && isDeepStrictEqual(record.spec, spec)) {
        await advanceDesiredWant(targetId, objectId, 'absent');
      }
    }
    throw signal.reason;
  }

  async function runImageObject(request: HostImageObjectRequest): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    if (request.operation === 'image.presence') return runArchivePresence(request);
    if (request.operation === 'image.build' || request.settlementMeta || request.imageExecution)
      return admitAndWaitForImage(request);
    return admitAndWaitForImage(request)
      .catch((error: unknown) => readImageOutcome(request, error))
      .catch((error: unknown) => withdrawInterruptedPreparation(request, error));
  }

  /**
   * A request that the Host finished is on its way out, so Core cannot ask for it again under its id.
   * The stored row still tells its outcome. It counts only for the same image and for the process of
   * the Host that did it, because each process starts with an empty store. Otherwise `error` stays.
   */
  async function readImageOutcome(
    request: HostImageObjectRequest,
    error: unknown
  ): Promise<Record<string, unknown>> {
    const readiness = resolveReadinessForTarget(request.targetId);
    if (!readiness || storageGaveNoAnswer(error)) throw error;
    const { objectId, spec } = request;
    const { targetId, physicalEpoch } = readiness;
    const record = await readDesiredObject(targetId, objectId);
    const phase = committedStatusOf(record)?.phase;
    if (
      record?.kind !== 'image' ||
      !isDeepStrictEqual(record.spec, spec) ||
      (phase !== 'succeeded' && phase !== 'failed')
    )
      throw error;
    if (record.originEpochId !== null && record.originEpochId !== physicalEpoch)
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'The process of the Host that did this image request is gone.',
        { cause: error }
      );
    return waitForImageObject({ targetId, objectId });
  }

  async function admitAndWaitForImage(
    request: HostImageObjectRequest
  ): Promise<Record<string, unknown>> {
    const admitted = await admitImageObject(request);
    if (admitted.alreadySettled) {
      return { digest: admitted.alreadySettled.digest };
    }
    // Wait helper never withdraws the want on abort or failure; withdrawal is always explicit (R4).
    return waitForImageObject({
      targetId: admitted.targetId,
      objectId: admitted.objectId,
      requireDurableSettlement: Boolean(request.settlementMeta),
      signal: request.signal,
    });
  }

  async function recoverImageObject(
    request: HostImageRecoveryRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const known = await deps.readSettledPreparedImage(request.objectId, request.settlementMeta);
    if (known) return { digest: known.digest };
    const targetId = resolveTargetId();
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for image recovery.'
      );
    }
    const durable = await readDesiredObject(targetId, request.objectId, request.signal);
    if (!durable || durable.kind !== 'image') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost image recovery has no durable object record for ${request.objectId}.`
      );
    }
    return waitForImageObject({
      targetId,
      objectId: request.objectId,
      requireDurableSettlement: true,
      signal: request.signal,
    });
  }

  async function admitSandboxObject(
    rawRequest: HostSandboxAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    rawRequest = freezeEntry(rawRequest);
    // B-P3 / D05 / DB16: Freeze spec, targetId, signal, and readiness synchronously BEFORE any
    // await or caller callback (`authorize`); Core determines allocation duty from `scheduler_execution_attempts`.
    const frozenInput = freezePlainEntryValue({
      spec: rawRequest.spec,
      ...(rawRequest.targetId !== undefined ? { targetId: rawRequest.targetId } : {}),
    });
    const signal = rawRequest.signal;
    const spec = HostSandboxObjectSpecSchema.parse(frozenInput.spec);
    deps.validateSandboxSpec?.(spec);
    const entry = freezeExchangeEntry({ explicitTargetId: frozenInput.targetId, signal });
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (readiness && readiness.physicalEpoch !== spec.originPhysicalEpoch)) {
      throw new NanoHostEffectNotEnqueuedError(
        'sandbox.create',
        spec.createRequestId,
        'NanoHost is not ready on the selected physical Epoch for Sandbox admission.'
      );
    }
    assertFrozenEntryActive(entry, 'sandbox.create', spec.createRequestId);
    try {
      // R3 / RB07 / RB08: No Main-side pre-read short-circuit — every live admission enters the
      // worker transaction so live connection tenure, abort revocation, and receipt conflicts decide atomically.
      const coreDb = requireCoreDb();
      const reply = await mutateHostDesiredObjects(
        coreDb,
        {
          kind: 'admit-sandbox-allocation',
          targetId,
          spec,
        },
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
          observedAt: now(),
        }
      ).catch((error) => translateRefusal(error));
      if (reply.kind === 'committed-reply-not-retained') {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_reply_not_retained',
          'Host Sandbox admission committed previously, but its reply payload was not retained.'
        );
      }
      if (reply.kind !== 'admit-sandbox-allocation') {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_protocol_fault',
          'Unexpected desired-object mutation result for Sandbox admission.'
        );
      }
      return {
        targetId,
        objectId: spec.incarnationId,
        revision: reply.revision,
        status: committedStatusOf(reply.record),
      };
    } catch (error) {
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      if (
        isProvedNotCommittedStorageError(error) ||
        waitableBoundKind !== undefined ||
        (error instanceof NanoHostObjectExchangeError &&
          (error.code === 'sandbox_allocation_authority_closed' ||
            error.code === 'nanohost_object_payload_too_large' ||
            error.message.includes('Sandbox allocation authority')))
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          'sandbox.create',
          spec.createRequestId,
          (error as NanoHostObjectExchangeError).message,
          { waitableBoundKind, cause: error }
        );
      }
      throw error;
    }
  }

  async function readSandboxObjectStatus(
    incarnationId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = await readDesiredObject(resolved, incarnationId);
    return record?.kind === 'sandbox' ? record : null;
  }

  async function withdrawSandboxObject(
    rawRequest: HostSandboxWithdrawRequest,
    preFrozenEntry?: ReturnType<typeof freezeExchangeEntry>
  ): Promise<{ readonly targetId: string; readonly objectId: string; readonly revision: number }> {
    rawRequest = freezeEntry(rawRequest);
    // B-P3 / D06: Synchronously freeze ALL plain withdrawal inputs and original connection tenure
    // BEFORE `await authorize()` so a delayed withdrawal never adopts a successor Ready connection.
    const frozen = freezePlainEntryValue({
      incarnationId: rawRequest.incarnationId,
      ...(rawRequest.sandboxId !== undefined ? { sandboxId: rawRequest.sandboxId } : {}),
      ...(rawRequest.originPhysicalEpoch !== undefined
        ? { originPhysicalEpoch: rawRequest.originPhysicalEpoch }
        : {}),
      ...(rawRequest.targetId !== undefined ? { targetId: rawRequest.targetId } : {}),
      ...(rawRequest.spec !== undefined ? { spec: rawRequest.spec } : {}),
      ...(rawRequest.stopMode !== undefined ? { stopMode: rawRequest.stopMode } : {}),
      idleDeleteReceiptRequired: Boolean(rawRequest.idleDeleteReceiptRequired),
      bridgeCloseObligationRegistered: Boolean(rawRequest.bridgeCloseObligationRegistered),
      deleteObligationRegistered: Boolean(rawRequest.deleteObligationRegistered),
      ...(rawRequest.deleteRequestId !== undefined
        ? { deleteRequestId: rawRequest.deleteRequestId }
        : {}),
      operationLabel: rawRequest.operationLabel ?? 'sandbox.stop',
    });
    const signal = rawRequest.signal;
    const entry =
      preFrozenEntry ?? freezeExchangeEntry({ explicitTargetId: frozen.targetId, signal });
    const targetId = entry.targetId;
    const opLabel = frozen.operationLabel;
    const opId = frozen.deleteRequestId ?? frozen.incarnationId;
    if (!targetId) {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        'NanoHost is not ready for Sandbox withdrawal.'
      );
    }
    assertFrozenEntryActive(entry, opLabel, opId);
    if (frozen.spec) {
      const parsed = HostSandboxObjectSpecSchema.safeParse(frozen.spec);
      if (
        !parsed.success ||
        !isEntityId('sbxi', frozen.incarnationId) ||
        parsed.data.incarnationId !== frozen.incarnationId ||
        parsed.data.sandboxId !== frozen.incarnationId ||
        parsed.data.backendSessionId !== frozen.incarnationId
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_protocol_fault',
          `Sandbox withdrawal incarnation ${frozen.incarnationId} conflicts with the provided Sandbox spec.`
        );
      }
    }
    const metaPatch: Record<string, unknown> = {
      stopMode: frozen.stopMode ?? 'live',
      ...(frozen.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
      ...(frozen.bridgeCloseObligationRegistered ? { bridgeCloseObligationRegistered: true } : {}),
      ...(frozen.deleteObligationRegistered ? { deleteObligationRegistered: true } : {}),
    };
    const durable = await readDesiredObject(targetId, frozen.incarnationId, entry.signal);
    assertFrozenEntryActive(entry, opLabel, opId);
    if (!durable) {
      if (!frozen.spec) {
        throw new NanoHostEffectNotEnqueuedError(
          opLabel,
          opId,
          `NanoHost Sandbox object ${frozen.incarnationId} is absent from durable desired state.`
        );
      }
      const parsed = HostSandboxObjectSpecSchema.parse(frozen.spec);
      const revision = await upsertDesiredObject(
        targetId,
        {
          id: frozen.incarnationId,
          kind: 'sandbox',
          want: 'absent',
          spec: parsed,
        },
        metaPatch,
        undefined,
        undefined,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      );
      return { targetId, objectId: frozen.incarnationId, revision };
    }
    if (durable.kind !== 'sandbox') {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        `NanoHost object ${frozen.incarnationId} is not a Sandbox object.`
      );
    }
    // RB15 / WB4: Never withdraw a live Sandbox when caller's deleteRequestId / spec disagrees with immutable stored spec.
    const parsedDurableSpec = HostSandboxObjectSpecSchema.safeParse(durable.spec);
    if (parsedDurableSpec.success) {
      const storedSpec = parsedDurableSpec.data;
      if (
        (frozen.deleteRequestId !== undefined &&
          frozen.deleteRequestId !== storedSpec.deleteRequestId) ||
        (frozen.spec !== undefined && frozen.spec.deleteRequestId !== storedSpec.deleteRequestId) ||
        (frozen.sandboxId !== undefined && frozen.sandboxId !== storedSpec.sandboxId) ||
        (frozen.originPhysicalEpoch !== undefined &&
          frozen.originPhysicalEpoch !== storedSpec.originPhysicalEpoch)
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_spec_conflict',
          `Sandbox withdrawal request for ${frozen.incarnationId} conflicts with its immutable spec.`
        );
      }
    }
    // S6 / B16 / D27: Never regress want from `forget` to `absent`. Evaluate retained proof using
    // the ONE shared coverage predicate, EXCEPT an idle Delete (`idleDeleteReceiptRequired`) cannot
    // bypass the original Core idle-delete occurrence requirement on an already-forgotten Sandbox.
    if (durable.want === 'forget') {
      if (frozen.idleDeleteReceiptRequired) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_protocol_fault',
          `NanoHost Sandbox object ${frozen.incarnationId} is already forgotten and cannot satisfy a late idle-delete without an admitted Core occurrence.`
        );
      }
      if (
        doesRetainedExactStopCoverSandboxRequest(durable, {
          incarnationId: frozen.incarnationId,
          sandboxId: frozen.sandboxId,
          originPhysicalEpoch: frozen.originPhysicalEpoch,
          deleteRequestId: frozen.deleteRequestId,
        })
      ) {
        return {
          targetId,
          objectId: frozen.incarnationId,
          revision: durable.desiredRevision,
        };
      }
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox object ${frozen.incarnationId} is already forgotten without covering stop proof.`
      );
    }
    // R4 A3: When an exposed Absent Sandbox already satisfies the complete requested live patch
    // with no new obligation (matching desired-object-decide.ts:965-974,1242-1255 no-op),
    // skip the redundant advanceDesiredWant that could race a concurrent exact_stop to Forget.
    const requestedStopMode = frozen.stopMode ?? 'live';
    if (
      durable.want === 'absent' &&
      durable.contactLevel >= 1 &&
      !frozen.idleDeleteReceiptRequired &&
      durable.settlementMeta?.stopMode === requestedStopMode &&
      (!frozen.bridgeCloseObligationRegistered ||
        durable.settlementMeta.bridgeCloseObligationRegistered === true) &&
      (!frozen.deleteObligationRegistered ||
        durable.settlementMeta.deleteObligationRegistered === true)
    ) {
      assertFrozenEntryActive(entry, opLabel, opId);
      return {
        targetId,
        objectId: frozen.incarnationId,
        revision: durable.desiredRevision,
      };
    }
    const revision = await advanceDesiredWant(targetId, frozen.incarnationId, 'absent', metaPatch, {
      readiness: entry.readiness,
      readinessFrozen: true,
      deadline: entry.deadline,
      signal: entry.signal,
    });
    return { targetId, objectId: frozen.incarnationId, revision };
  }

  const HOST_PRESSURE_REASON_TOKENS = ['host:memory', 'host:disk'] as const;
  type HostPressureReasonToken = (typeof HOST_PRESSURE_REASON_TOKENS)[number];

  function extractHostPressureTokens(tokens: unknown): HostPressureReasonToken[] {
    if (!Array.isArray(tokens)) return [];
    const found: HostPressureReasonToken[] = [];
    for (const token of HOST_PRESSURE_REASON_TOKENS) {
      if (tokens.includes(token)) found.push(token);
    }
    return found;
  }

  function describeHostResourcePressure(tokens: readonly HostPressureReasonToken[]): string | null {
    const hasMemory = tokens.includes('host:memory');
    const hasDisk = tokens.includes('host:disk');
    if (hasMemory && hasDisk) {
      return 'NanoHost could not start this Sandbox because the Host is low on memory and disk space. Wait for running work or free space and try again.';
    }
    if (hasMemory) {
      return 'NanoHost could not start this Sandbox because the Host is low on memory. Wait for running work to finish and try again.';
    }
    if (hasDisk) {
      return 'NanoHost could not start this Sandbox because the Host is low on disk space. Free space on the Host and try again.';
    }
    return null;
  }

  async function startSandboxObject(
    request: HostSandboxStartRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const admitted = await admitSandboxObject(request);
    const readiness = resolveReadinessForTarget(admitted.targetId);
    const spec = request.spec;
    let lastQueuedPressure: HostPressureReasonToken[] = [];

    const status = await waitForObjectStatus(
      admitted.targetId,
      admitted.objectId,
      (observed) => {
        if (observed.phase === 'queued') {
          lastQueuedPressure = extractHostPressureTokens(observed.waitsFor);
        }
        if (
          observed.phase === 'attempting' &&
          observed.facts?.state === 'created' &&
          typeof observed.facts.outcomeDigest === 'string'
        ) {
          return true;
        }
        return (
          observed.phase === 'running' ||
          observed.phase === 'failed' ||
          observed.phase === 'unknown' ||
          observed.phase === 'absent'
        );
      },
      request.signal
    );

    if (
      (status.phase === 'attempting' || status.phase === 'running') &&
      typeof status.facts?.outcomeDigest === 'string'
    ) {
      const result: Record<string, unknown> = {
        state: 'created',
        outcomeDigest: status.facts.outcomeDigest,
        receiptPhysicalEpoch:
          typeof status.facts.receiptPhysicalEpoch === 'string'
            ? status.facts.receiptPhysicalEpoch
            : (readiness?.physicalEpoch ?? spec.originPhysicalEpoch),
      };
      await request.consumeResult?.(result);
      return result;
    }
    if (status.phase === 'failed') {
      const detail = status.detail ?? {};
      if (
        status.cause === 'bridge_open_failed' &&
        detail.state === 'created' &&
        typeof detail.outcomeDigest === 'string'
      ) {
        const result: Record<string, unknown> = {
          state: 'created',
          outcomeDigest: detail.outcomeDigest,
          receiptPhysicalEpoch:
            typeof detail.receiptPhysicalEpoch === 'string'
              ? detail.receiptPhysicalEpoch
              : (readiness?.physicalEpoch ?? spec.originPhysicalEpoch),
        };
        await request.consumeResult?.(result);
        return result;
      }
      if (
        detail.failureCode === 'effect_failed' &&
        typeof detail.outcomeDigest === 'string' &&
        detail.storageEvidence !== undefined
      ) {
        await request.consumeResult?.({
          failureCode: 'effect_failed',
          outcomeDigest: detail.outcomeDigest,
          storageEvidence: detail.storageEvidence,
          receiptPhysicalEpoch:
            typeof detail.receiptPhysicalEpoch === 'string'
              ? detail.receiptPhysicalEpoch
              : (readiness?.physicalEpoch ?? spec.originPhysicalEpoch),
        });
      }
      if (status.cause === 'deadline_exceeded_before_start') {
        const pressureTokens = Array.isArray(detail.waitsFor)
          ? extractHostPressureTokens(detail.waitsFor)
          : lastQueuedPressure;
        const pressureMessage = describeHostResourcePressure(pressureTokens);
        if (pressureMessage !== null) {
          throw new NanoHostObjectExchangeError(409, 'host_resource_pressure', pressureMessage);
        }
      }
      throw new NanoHostObjectExchangeError(
        409,
        'sandbox_create_failed',
        'NanoHost Create cannot continue this Turn.'
      );
    }
    throw new NanoHostObjectExchangeError(
      409,
      'recovery_required',
      `NanoHost Sandbox ${spec.incarnationId} Create ended in phase ${status.phase}.`
    );
  }

  async function awaitSandboxBridgeOpen(
    request: HostSandboxBridgeOpenRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const readiness = resolveReadinessForTarget(request.targetId);
    if (!readiness) {
      throw new NanoHostEffectNotEnqueuedError(
        'bridge.open',
        request.incarnationId,
        'NanoHost is not ready for Sandbox bridge observation.'
      );
    }
    const durable = await readDesiredObject(
      readiness.targetId,
      request.incarnationId,
      request.signal
    );
    if (!durable || durable.kind !== 'sandbox') {
      return { accepted: false, integrationReady: false, state: 'binding-conflict' };
    }
    const status = await waitForObjectStatus(
      readiness.targetId,
      request.incarnationId,
      (observed) =>
        observed.phase === 'running' ||
        observed.phase === 'failed' ||
        observed.phase === 'releasing' ||
        observed.phase === 'absent' ||
        observed.phase === 'unknown',
      request.signal
    );
    if (status.phase === 'running' && status.facts.bridgeOpen === true) {
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    return { accepted: false, integrationReady: false, state: 'binding-conflict' };
  }

  async function verifyAlreadyWithdrawnIdleSandbox(input: {
    readonly entry: FrozenExchangeEntry;
    readonly action: 'bridge-close' | 'sandbox-stop';
    readonly opLabel: string;
    readonly opId: string;
    readonly incarnationId: string;
    readonly sandboxId: string;
    readonly originPhysicalEpoch: string | undefined;
    readonly deleteRequestId?: string | undefined;
    readonly idleDeleteReceiptRequired?: boolean | undefined;
  }): Promise<string> {
    const { entry, action, opLabel, opId } = input;
    if (
      !entry.targetId ||
      typeof input.originPhysicalEpoch !== 'string' ||
      input.originPhysicalEpoch.length === 0
    ) {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        `NanoHost idle ${opLabel} requires an active target and original physical Epoch.`
      );
    }
    if (action === 'sandbox-stop' && input.idleDeleteReceiptRequired !== true) {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        `NanoHost idle ${opLabel} ${input.incarnationId} requires idleDeleteReceiptRequired.`
      );
    }
    assertFrozenEntryActive(entry, opLabel, opId);
    const targetId = entry.targetId;
    const durable = await readDesiredObject(targetId, input.incarnationId, entry.signal);
    assertFrozenEntryActive(entry, opLabel, opId);
    if (!durable || durable.kind !== 'sandbox' || durable.want === 'run') {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        `NanoHost Sandbox object ${input.incarnationId} is not durably withdrawn for idle ${opLabel}.`
      );
    }
    const parsedSpec = HostSandboxObjectSpecSchema.safeParse(durable.spec);
    if (
      !parsedSpec.success ||
      parsedSpec.data.incarnationId !== input.incarnationId ||
      parsedSpec.data.sandboxId !== input.sandboxId ||
      parsedSpec.data.originPhysicalEpoch !== input.originPhysicalEpoch ||
      durable.originEpochId !== input.originPhysicalEpoch ||
      (input.deleteRequestId !== undefined &&
        parsedSpec.data.deleteRequestId !== input.deleteRequestId)
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_spec_conflict',
        `NanoHost idle ${opLabel} for ${input.incarnationId} conflicts with its immutable Sandbox spec.`
      );
    }
    if (action === 'bridge-close') {
      const hasIdleBridgeRegistrations =
        durable.settlementMeta?.stopMode === 'idle' &&
        durable.settlementMeta.bridgeCloseObligationRegistered === true &&
        durable.settlementMeta.deleteObligationRegistered === true;
      const hasCoveredForgetProof =
        durable.want === 'forget' &&
        doesRetainedExactStopCoverSandboxRequest(durable, {
          incarnationId: input.incarnationId,
          sandboxId: input.sandboxId,
          originPhysicalEpoch: input.originPhysicalEpoch,
        });
      if (!hasIdleBridgeRegistrations && !hasCoveredForgetProof) {
        throw new NanoHostEffectNotEnqueuedError(
          opLabel,
          opId,
          `NanoHost Sandbox object ${input.incarnationId} is not durably registered for idle ${opLabel}.`
        );
      }
      return targetId;
    }
    if (
      durable.settlementMeta?.stopMode !== 'idle' ||
      durable.settlementMeta.idleDeleteReceiptRequired !== true
    ) {
      throw new NanoHostEffectNotEnqueuedError(
        opLabel,
        opId,
        `NanoHost Sandbox object ${input.incarnationId} is not durably registered for idle ${opLabel}.`
      );
    }
    return targetId;
  }

  async function closeSandboxBridge(
    request: HostSandboxBridgeCloseRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    if (request.alreadyWithdrawn) {
      const frozen = freezePlainEntryValue({
        incarnationId: request.incarnationId,
        sandboxId: request.sandboxId,
        ...(request.originPhysicalEpoch !== undefined
          ? { originPhysicalEpoch: request.originPhysicalEpoch }
          : {}),
      });
      const entry = freezeExchangeEntry({
        explicitTargetId: request.targetId,
        signal: request.signal,
      });
      const targetId = await verifyAlreadyWithdrawnIdleSandbox({
        entry,
        action: 'bridge-close',
        opLabel: 'bridge.close',
        opId: frozen.incarnationId,
        incarnationId: frozen.incarnationId,
        sandboxId: frozen.sandboxId,
        originPhysicalEpoch: frozen.originPhysicalEpoch,
      });
      return awaitSandboxBridgeClose(targetId, { ...frozen, signal: request.signal });
    }
    const withdrawn = await withdrawSandboxObject({
      incarnationId: request.incarnationId,
      ...(request.targetId !== undefined ? { targetId: request.targetId } : {}),
      stopMode: 'live',
      bridgeCloseObligationRegistered: true,
      ...(request.deleteObligationRegistered ? { deleteObligationRegistered: true } : {}),
      operationLabel: 'bridge.close',
      signal: request.signal,
    });
    return awaitSandboxBridgeClose(withdrawn.targetId, request);
  }

  async function awaitSandboxBridgeClose(
    targetId: string,
    request: HostSandboxBridgeCloseRequest
  ): Promise<Record<string, unknown>> {
    const status = await waitForObjectStatus(
      targetId,
      request.incarnationId,
      (observed, record) => {
        if (observed.kind !== 'sandbox') return false;
        if (observed.phase === 'releasing') return observed.step === 'bridge.close';
        if (observed.phase === 'failed') {
          // A later exact Stop is retained separately because the failed status stays locked.
          return (
            observed.residue === 'none' ||
            doesRetainedExactStopCoverSandboxRequest(record, {
              incarnationId: request.incarnationId,
              sandboxId: request.sandboxId,
              originPhysicalEpoch: request.originPhysicalEpoch,
            })
          );
        }
        return observed.phase === 'absent' || observed.phase === 'unknown';
      },
      request.signal
    );
    if (status.phase === 'unknown') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox ${request.incarnationId} bridge close ended without clean closure.`
      );
    }
    return { sandboxId: request.sandboxId, state: 'closed' };
  }

  async function stopSandboxObject(
    rawRequest: HostSandboxStopRequest
  ): Promise<Record<string, unknown>> {
    rawRequest = freezeEntry(rawRequest);
    const frozen = freezePlainEntryValue({
      incarnationId: rawRequest.incarnationId,
      sandboxId: rawRequest.sandboxId,
      ...(rawRequest.targetId !== undefined ? { targetId: rawRequest.targetId } : {}),
      deleteRequestId: rawRequest.deleteRequestId,
      originPhysicalEpoch: rawRequest.originPhysicalEpoch,
      ...(rawRequest.operationLabel !== undefined
        ? { operationLabel: rawRequest.operationLabel }
        : {}),
      idleDeleteReceiptRequired: Boolean(rawRequest.idleDeleteReceiptRequired),
      alreadyWithdrawn: Boolean(rawRequest.alreadyWithdrawn),
    });
    const signal = rawRequest.signal;
    // WB4 / DB23: Freeze original Ready tenure synchronously BEFORE awaiting retained-proof snapshot read
    // so a delayed stop never adopts a successor Ready connection.
    const entry = freezeExchangeEntry({
      explicitTargetId: frozen.targetId,
      signal,
    });
    const stopOpLabel = frozen.operationLabel ?? 'sandbox.stop';
    if (frozen.alreadyWithdrawn) {
      const targetId = await verifyAlreadyWithdrawnIdleSandbox({
        entry,
        action: 'sandbox-stop',
        opLabel: stopOpLabel,
        opId: frozen.deleteRequestId,
        incarnationId: frozen.incarnationId,
        sandboxId: frozen.sandboxId,
        originPhysicalEpoch: frozen.originPhysicalEpoch,
        deleteRequestId: frozen.deleteRequestId,
        idleDeleteReceiptRequired: frozen.idleDeleteReceiptRequired,
      });
      return awaitSandboxStop(targetId, rawRequest);
    }
    // S6 (B16 / D27): Evaluate late live Delete against already-retained exact_stop proof using
    // the ONE shared coverage predicate without Host contact or want regression.
    // An idle Delete (`idleDeleteReceiptRequired === true`) MUST NOT bypass occurrence verification.
    const existing = entry.targetId
      ? await readDesiredObject(entry.targetId, frozen.incarnationId, signal)
      : null;
    const alreadyStopped = frozen.idleDeleteReceiptRequired
      ? null
      : retainedSandboxStop(existing, frozen);
    if (alreadyStopped) {
      return projectSandboxStopStatus(
        alreadyStopped,
        frozen.originPhysicalEpoch,
        frozen.incarnationId,
        frozen.sandboxId
      );
    }
    const beforeStop =
      existing?.want === 'run' && existing.lastStatus?.phase === 'unknown'
        ? existing.lastStatus
        : null;
    assertFrozenEntryActive(entry, stopOpLabel, frozen.deleteRequestId);
    const withdrawn = await withdrawSandboxObject(
      {
        incarnationId: frozen.incarnationId,
        sandboxId: frozen.sandboxId,
        ...(frozen.targetId !== undefined ? { targetId: frozen.targetId } : {}),
        originPhysicalEpoch: frozen.originPhysicalEpoch,
        stopMode: 'live',
        ...(frozen.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true as const } : {}),
        deleteRequestId: frozen.deleteRequestId,
        operationLabel: frozen.operationLabel,
        signal,
      },
      entry
    );
    return awaitSandboxStop(withdrawn.targetId, rawRequest, beforeStop);
  }

  /**
   * Waits for the Host's answer to a stop.
   * @param beforeStop An unknown status that the Host gave before this Sandbox was withdrawn. The
   *   Host still releases such a Sandbox, so the same status again is not its answer.
   */
  async function awaitSandboxStop(
    targetId: string,
    request: HostSandboxStopRequest,
    beforeStop: HostObjectStatus | null = null
  ): Promise<Record<string, unknown>> {
    let stoppedAfterFailure: HostObjectStatus | null = null;
    const status = await waitForObjectStatus(
      targetId,
      request.incarnationId,
      (observed, record) => {
        // A failed Create stays the status of the Sandbox. It is not an answer to this stop: the
        // Host releases the Sandbox after it, and the stop is then kept beside the failure.
        if (observed.phase === 'failed') {
          stoppedAfterFailure = retainedSandboxStop(record, request);
          return stoppedAfterFailure !== null;
        }
        if (observed.phase === 'unknown') return !isDeepStrictEqual(observed, beforeStop);
        return observed.phase === 'absent';
      },
      request.signal,
      () => {
        // Core never asks another process of the Host to end this Sandbox, so no answer follows.
        const ready = resolveReadinessForTarget(targetId);
        return ready && ready.physicalEpoch !== request.originPhysicalEpoch
          ? new NanoHostObjectExchangeError(
              409,
              'recovery_required',
              'Another process of the Host replaced the one that ran this Sandbox.'
            )
          : null;
      }
    );
    return projectSandboxStopStatus(
      stoppedAfterFailure ?? status,
      request.originPhysicalEpoch,
      request.incarnationId,
      request.sandboxId
    );
  }

  async function recoverSandboxObject(
    request: HostSandboxRecoveryRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const targetId = resolveTargetId(request.targetId);
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for Sandbox cleanup recovery.'
      );
    }
    const durable = await readDesiredObject(targetId, request.incarnationId, request.signal);
    if (!durable || durable.kind !== 'sandbox') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox recovery has no durable object record for ${request.incarnationId}.`
      );
    }
    const result =
      request.operation === 'bridge.close'
        ? await awaitSandboxBridgeClose(targetId, request)
        : await awaitSandboxStop(targetId, request);
    await request.consumeResult?.(result);
    return result;
  }

  async function admitStorageObject(
    rawRequest: HostStorageAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    rawRequest = freezeEntry(rawRequest);
    // B-P3 / D09: Synchronously freeze ALL plain inputs, deadline, signal, and readiness at entry
    // before awaiting `authorize()` and `beforeDelivery()`, rechecking abort after every step.
    const frozen = freezePlainEntryValue({
      operation: rawRequest.operation,
      objectId: rawRequest.objectId,
      ...(rawRequest.targetId !== undefined ? { targetId: rawRequest.targetId } : {}),
      spec: rawRequest.spec,
      ...(rawRequest.retirementInspection !== undefined
        ? { retirementInspection: rawRequest.retirementInspection }
        : {}),
      ...(rawRequest.volumeTarget !== undefined ? { volumeTarget: rawRequest.volumeTarget } : {}),
      ...(rawRequest.deliveryDeadlineUnixMs !== undefined
        ? { deliveryDeadlineUnixMs: rawRequest.deliveryDeadlineUnixMs }
        : {}),
    });
    const signal = rawRequest.signal;
    const beforeDelivery = rawRequest.beforeDelivery;
    const entry = freezeExchangeEntry({
      explicitTargetId: frozen.targetId,
      preparationDeadline: rawRequest.preparationDeadline,
      deliveryDeadlineUnixMs: frozen.deliveryDeadlineUnixMs,
      signal,
    });
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (!readiness && (frozen.volumeTarget || frozen.retirementInspection))) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        'NanoHost object exchange has no ready physical Epoch.'
      );
    }
    const spec = HostStorageObjectSpecSchema.parse(frozen.spec);
    const expectedOp = frozen.operation === 'storage.inspect' ? 'inspect' : 'purge';
    if (spec.operation !== expectedOp) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        `Storage spec operation ${spec.operation} does not match ${frozen.operation}.`
      );
    }
    if (
      frozen.retirementInspection &&
      (frozen.operation !== 'storage.inspect' ||
        frozen.retirementInspection.requestId !== frozen.objectId ||
        frozen.retirementInspection.storageRef !== spec.storageRef ||
        frozen.retirementInspection.attachmentGeneration !== spec.attachmentGeneration ||
        frozen.retirementInspection.target.targetId !== targetId)
    ) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        'NanoHost retirement inspection request disagrees with its admitted intent.'
      );
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    const recheckAfter = beforeDelivery ? await beforeDelivery() : undefined;
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    const admission =
      readiness && deps.verifyStorageAdmission
        ? await deps.verifyStorageAdmission({
            readiness,
            operation: frozen.operation,
            objectId: frozen.objectId,
            spec,
            retirementInspection: frozen.retirementInspection,
            volumeTarget: frozen.volumeTarget,
          })
        : undefined;
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (typeof recheckAfter === 'function') {
      const check = recheckAfter();
      if (check) await check;
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);

    if (frozen.retirementInspection) {
      // Single-admission invariant: admitRetirementInspectionInDb already committed the
      // durable desired-object row; observe it directly without re-admitting want='run'.
      const record = await readDesiredObject(targetId, frozen.objectId, entry.signal);
      assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
      if (
        !record ||
        record.kind !== 'storage' ||
        record.settlementMeta?.retirementInspection !== true ||
        record.spec.operation !== 'inspect' ||
        record.spec.storageRef !== frozen.retirementInspection.storageRef ||
        record.spec.attachmentGeneration !== frozen.retirementInspection.attachmentGeneration ||
        record.originEpochId !== frozen.retirementInspection.target.physicalEpoch
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          frozen.operation,
          frozen.objectId,
          'NanoHost retirement inspection is not durably admitted in Core.'
        );
      }
      return {
        targetId,
        objectId: frozen.objectId,
        revision: record.desiredRevision,
        status: committedStatusOf(record),
      };
    }

    // R3 / RB22: No Main-side pre-read short-circuit — every live Storage admission enters the
    // worker transaction so live connection tenure and receipt conflicts decide atomically.
    const metaPayload: Record<string, unknown> | null = admission?.writerHold
      ? { writerHold: admission.writerHold }
      : null;
    let revision: number;
    try {
      revision = await upsertDesiredObject(
        targetId,
        {
          id: frozen.objectId,
          kind: 'storage',
          want: 'run',
          spec,
        },
        metaPayload,
        undefined,
        undefined,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      );
    } catch (error) {
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      if (isProvedNotCommittedStorageError(error) || waitableBoundKind !== undefined) {
        throw new NanoHostEffectNotEnqueuedError(
          frozen.operation,
          frozen.objectId,
          (error as NanoHostObjectExchangeError).message,
          { waitableBoundKind, cause: error }
        );
      }
      throw error;
    }
    const record = await readDesiredObject(targetId, frozen.objectId, entry.signal);
    return {
      targetId,
      objectId: frozen.objectId,
      revision,
      status: committedStatusOf(record),
    };
  }

  async function readStorageObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = await readDesiredObject(resolved, objectId);
    return record?.kind === 'storage' ? record : null;
  }

  async function readStoragePurgeProof(
    objectId: string,
    targetId?: string
  ): Promise<ObservedStoragePurgeProof | null> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = await readDesiredObject(resolved, objectId);
    if (!record || record.kind !== 'storage' || record.lastStatus?.phase !== 'succeeded') {
      return null;
    }
    const parsedSpec = HostStorageObjectSpecSchema.safeParse(record.spec);
    if (!parsedSpec.success || parsedSpec.data.operation !== 'purge') return null;
    const spec = parsedSpec.data;
    const sanitized = sanitizeStorageObjectResult('purge', record.lastStatus.result);
    const observedAt = record.settledAt ?? record.updatedAt;
    if (
      sanitized.state !== 'purged' ||
      sanitized.storageRef !== spec.storageRef ||
      !record.lastObservedEpoch ||
      !Number.isFinite(Date.parse(observedAt))
    ) {
      return null;
    }
    // Every admitted Epoch for a target shares one immutable receipt_store_id pin
    // (lifecycle-bindings-hosts.ts), so the stored target's pin covers earlier admitted Epochs too.
    const core = deps.readCoreDb();
    if (!core) return null;
    const durableTarget = await readNanoHostRuntimeTargetOffMain(core.dataRoot, resolved).catch(
      () => null
    );
    if (!durableTarget || durableTarget.fenced || !durableTarget.receiptStoreId) return null;
    return {
      kind: 'storage_purge_ack',
      objectId: record.objectId,
      attempt: record.lastStatus.attempt,
      storageRef: spec.storageRef,
      attachmentGeneration: spec.attachmentGeneration,
      physicalEpoch: record.lastObservedEpoch,
      receiptStoreId: durableTarget.receiptStoreId,
      observedAt,
    };
  }

  async function withdrawStorageObject(objectId: string, targetId?: string): Promise<number> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost target is unavailable for storage withdrawal.'
      );
    }
    return advanceDesiredWant(resolved, objectId, 'absent');
  }

  async function runStorageObject(
    request: HostStorageRunRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    if (
      request.operation !== 'storage.inspect' ||
      request.retirementInspection ||
      request.volumeTarget
    )
      return admitAndWaitForStorage(request);
    return admitAndWaitForStorage(request).catch((error: unknown) =>
      withdrawInterruptedPreparation(request, error)
    );
  }

  async function admitAndWaitForStorage(
    request: HostStorageRunRequest
  ): Promise<Record<string, unknown>> {
    const admitted = await admitStorageObject(request);
    if (admitted.status) {
      if (admitted.status.phase === 'succeeded') {
        const sanitized = sanitizeStorageObjectResult(
          request.spec.operation,
          admitted.status.result
        );
        if (request.spec.operation === 'purge' && sanitized.state === 'purged') {
          const erasureProof = await readStoragePurgeProof(admitted.objectId, admitted.targetId);
          return erasureProof ? { ...sanitized, erasureProof } : sanitized;
        }
        return sanitized;
      }
      if (admitted.status.phase === 'failed') {
        throw new NanoHostObjectExchangeError(
          500,
          'effect_failed',
          `NanoHost effect failed: ${admitted.status.cause}.`
        );
      }
    }

    const combinedController =
      request.deliveryDeadlineUnixMs !== undefined ? new AbortController() : null;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let externalAbort: Disposable | undefined;
    const onExternalAbort = () => combinedController?.abort(request.signal?.reason);
    if (combinedController) {
      if (request.signal) {
        externalAbort = addAbortListener(request.signal, onExternalAbort);
        if (request.signal.aborted) onExternalAbort();
      }
      const remainingMs = Math.max(0, request.deliveryDeadlineUnixMs! - Date.now());
      deadlineTimer = setTimeout(() => combinedController.abort(), remainingMs);
      deadlineTimer.unref?.();
    }
    const effectiveSignal = combinedController?.signal ?? request.signal;

    try {
      const onRetirementTerminalRecord = request.retirementInspection
        ? (record: StoredNanoHostDesiredObject) => {
            if (
              record.want === 'forget' &&
              record.settledAt !== null &&
              committedStatusOf(record) === null
            ) {
              return new NanoHostObjectExchangeError(
                409,
                'nanohost_object_absent',
                'NanoHost retirement storage inspection was cancelled before exposure.'
              );
            }
            if (record.want === 'absent') {
              return new NanoHostObjectExchangeError(
                503,
                'nanohost_object_unknown',
                'NanoHost retirement storage inspection was withdrawn after exposure without a committed terminal outcome.'
              );
            }
            return null;
          }
        : undefined;
      const status = await waitForObjectStatus(
        admitted.targetId,
        admitted.objectId,
        (observed) =>
          observed.phase === 'succeeded' ||
          observed.phase === 'failed' ||
          observed.phase === 'unknown' ||
          observed.phase === 'absent',
        effectiveSignal,
        onRetirementTerminalRecord
      );
      if (status.phase === 'succeeded') {
        const sanitized = sanitizeStorageObjectResult(request.spec.operation, status.result);
        if (request.spec.operation === 'purge' && sanitized.state === 'purged') {
          const erasureProof = await readStoragePurgeProof(admitted.objectId, admitted.targetId);
          return erasureProof ? { ...sanitized, erasureProof } : sanitized;
        }
        return sanitized;
      }
      if (status.phase === 'failed') {
        throw new NanoHostObjectExchangeError(
          500,
          'effect_failed',
          `NanoHost effect failed: ${status.cause}.`
        );
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_unknown',
        `NanoHost storage operation outcome is unknown (${status.phase}).`
      );
    } catch (error) {
      // Wait helper never withdraws the want on abort or wait failure; withdrawal is explicit (R4).
      if (effectiveSignal?.aborted) {
        throw new Error('NanoHost original effect allowance ended; outcome requires inspection.', {
          cause: error,
        });
      }
      throw error;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      externalAbort?.[Symbol.dispose]();
    }
  }

  async function admitTransferObject(
    rawRequest: HostTransferAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    return admitTransferObjectWithEntry(rawRequest);
  }

  async function admitTransferObjectWithEntry(
    rawRequest: HostTransferAdmitRequest,
    preFrozenEntry?: FrozenExchangeEntry
  ): Promise<HostObjectAdmitResult> {
    rawRequest = freezeEntry(rawRequest);
    // B-P3 / D08 / B21 / B22: Synchronously freeze objectId, operation, targetId, spec, deadline,
    // signal, and connection tenure BEFORE `await authorize()` or `await beforeDelivery()`.
    const frozen = freezePlainEntryValue({
      operation: rawRequest.operation,
      objectId: rawRequest.objectId,
      ...(rawRequest.targetId !== undefined ? { targetId: rawRequest.targetId } : {}),
      spec: rawRequest.spec,
      ...(rawRequest.deliveryDeadlineUnixMs !== undefined
        ? { deliveryDeadlineUnixMs: rawRequest.deliveryDeadlineUnixMs }
        : {}),
    });
    const signal = rawRequest.signal;
    const beforeDelivery = rawRequest.beforeDelivery;
    const importPayload = rawRequest.importPayload;
    const collectChecks = rawRequest.collectChecks;
    const entry =
      preFrozenEntry ??
      freezeExchangeEntry({
        explicitTargetId: frozen.targetId,
        deliveryDeadlineUnixMs: frozen.deliveryDeadlineUnixMs,
        signal,
      });
    const targetId = entry.targetId;
    if (!targetId) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        'NanoHost object exchange has no ready physical Epoch.'
      );
    }
    const spec = HostTransferObjectSpecSchema.parse(frozen.spec);
    const expectedOp =
      frozen.operation === 'reference.import'
        ? 'import'
        : frozen.operation === 'file.export'
          ? 'export'
          : 'collect';
    if (spec.operation !== expectedOp) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        `Transfer spec operation ${spec.operation} does not match ${frozen.operation}.`
      );
    }
    if (!hasValidTransferPath(spec)) {
      throw new NanoHostEffectNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        'Invalid NanoHost transfer path.'
      );
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (beforeDelivery) {
      const post = await beforeDelivery();
      assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
      if (typeof post === 'function') {
        const checked = post();
        if (checked) await checked;
      }
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (importPayload || collectChecks) {
      ephemeralTransferStreams.set(frozen.objectId, {
        ...(importPayload ? { importPayload } : {}),
        ...(collectChecks ? { collectChecks } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
        ...(entry.signal ? { signal: entry.signal } : {}),
      });
    }
    try {
      const revision = await upsertDesiredObject(
        targetId,
        {
          id: frozen.objectId,
          kind: 'transfer',
          want: 'run',
          spec,
        },
        null,
        undefined,
        undefined,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      );
      const record = await readDesiredObject(targetId, frozen.objectId, entry.signal);
      return {
        targetId,
        objectId: frozen.objectId,
        revision,
        status: committedStatusOf(record),
      };
    } catch (error) {
      releaseEphemeralTransferStream(frozen.objectId);
      const waitableBoundKind = waitableCapacityRefusalKind(error) ?? undefined;
      if (isProvedNotCommittedStorageError(error) || waitableBoundKind !== undefined) {
        throw new NanoHostEffectNotEnqueuedError(
          frozen.operation,
          frozen.objectId,
          (error as NanoHostObjectExchangeError).message,
          { waitableBoundKind, cause: error }
        );
      }
      throw error;
    }
  }

  async function readTransferObjectStatus(
    objectId: string,
    targetId?: string
  ): Promise<StoredNanoHostDesiredObject | null> {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = await readDesiredObject(resolved, objectId);
    return record?.kind === 'transfer' ? record : null;
  }

  async function withdrawTransferObject(objectId: string, targetId?: string): Promise<number> {
    releaseEphemeralTransferStream(objectId);
    // R3 / RB29: Freeze readiness synchronously at entry before awaiting snapshot readback
    // so withdrawal never adopts a successor connection after the snapshot wait.
    const entry = freezeExchangeEntry({ explicitTargetId: targetId });
    const resolved = entry.targetId;
    if (!resolved) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost target is unavailable for transfer object withdrawal.'
      );
    }
    const existing = await readDesiredObject(resolved, objectId);
    if (!existing || existing.kind !== 'transfer') {
      throw new NanoHostObjectExchangeError(
        404,
        'nanohost_object_not_found',
        `Transfer object ${objectId} does not exist.`
      );
    }
    return advanceDesiredWant(resolved, objectId, 'absent', undefined, {
      readiness: entry.readiness,
      readinessFrozen: true,
      deadline: entry.deadline,
    });
  }

  async function runTransferObject(
    rawRequest: HostTransferRunRequest
  ): Promise<Record<string, unknown>> {
    const request = freezeEntry(rawRequest);
    const importPayloadDesc =
      rawRequest !== null && typeof rawRequest === 'object'
        ? Object.getOwnPropertyDescriptor(rawRequest, 'importPayload')
        : undefined;
    const rawImportPayload =
      importPayloadDesc && 'value' in importPayloadDesc ? importPayloadDesc.value : undefined;
    const importBodyDesc =
      rawImportPayload !== null && typeof rawImportPayload === 'object'
        ? Object.getOwnPropertyDescriptor(rawImportPayload, 'body')
        : undefined;
    const callerImportBody =
      importBodyDesc && 'value' in importBodyDesc && importBodyDesc.value instanceof Uint8Array
        ? importBodyDesc.value
        : undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let combinedController: AbortController | undefined;
    let externalAbort: Disposable | undefined;
    let externalSignal: AbortSignal | undefined;
    try {
      externalSignal = request.signal;
      if (request.deliveryDeadlineUnixMs !== undefined) {
        combinedController = new AbortController();
        const onExternalAbort = () => combinedController?.abort(externalSignal?.reason);
        if (externalSignal) {
          externalAbort = addAbortListener(externalSignal, onExternalAbort);
          if (externalSignal.aborted) onExternalAbort();
        }
        const remainingMs = Math.max(0, request.deliveryDeadlineUnixMs - Date.now());
        deadlineTimer = setTimeout(() => combinedController?.abort(), remainingMs);
        deadlineTimer.unref?.();
      }
      const effectiveSignal = combinedController?.signal ?? externalSignal;
      // Freeze Host connection, target identity, and monotonic write deadline ONCE synchronously
      // at operation entry so pre-commit capacity retries never adopt a replacement connection or
      // target and never reset the default write allowance.
      const entry = freezeExchangeEntry({
        explicitTargetId: request.targetId,
        deliveryDeadlineUnixMs: request.deliveryDeadlineUnixMs,
        signal: effectiveSignal,
      });
      const waitForTransferCapacity = (ms: number, signal?: AbortSignal): Promise<void> => {
        if (signal?.aborted) return Promise.resolve();
        return new Promise((resolve) => {
          let unsubscribe: (() => void) | undefined;
          let abortCleanup: Disposable | undefined;
          const done = () => {
            clearTimeout(timer);
            unsubscribe?.();
            abortCleanup?.[Symbol.dispose]();
            resolve();
          };
          const timer = setTimeout(done, ms);
          timer.unref?.();
          unsubscribe = subscribeDesiredCommits(done);
          if (signal) {
            abortCleanup = addAbortListener(signal, done);
            if (signal.aborted) done();
          }
        });
      };
      let admitted: HostObjectAdmitResult;
      for (;;) {
        try {
          admitted = await admitTransferObjectWithEntry(request, entry);
          break;
        } catch (error) {
          if (
            !(error instanceof NanoHostEffectNotEnqueuedError) ||
            error.waitableBoundKind === undefined
          ) {
            throw error;
          }
          const remainingMs = remainingTimeMs(entry.deadline);
          if (entry.signal?.aborted || remainingMs <= 0) {
            throw error;
          }
          await waitForTransferCapacity(Math.min(500, remainingMs), entry.signal);
          if (entry.signal?.aborted || remainingTimeMs(entry.deadline) <= 0) {
            throw error;
          }
        }
      }
      const existingRecord = await readDesiredObject(admitted.targetId, admitted.objectId);
      if (admitted.status) {
        if (admitted.status.phase === 'succeeded') {
          releaseEphemeralTransferStream(admitted.objectId);
          const projected = projectTransferSucceededResult(
            existingRecord,
            request.spec,
            admitted.status.result
          );
          await request.consumeResult?.(projected);
          return projected;
        }
        if (admitted.status.phase === 'failed') {
          releaseEphemeralTransferStream(admitted.objectId);
          throw new NanoHostObjectExchangeError(
            500,
            'effect_failed',
            `NanoHost effect failed: ${admitted.status.cause}.`
          );
        }
      }

      try {
        const status = await waitForObjectStatus(
          admitted.targetId,
          admitted.objectId,
          (observed) =>
            observed.phase === 'succeeded' ||
            observed.phase === 'failed' ||
            observed.phase === 'unknown' ||
            observed.phase === 'absent',
          effectiveSignal
        );
        const settledRecord = await readDesiredObject(admitted.targetId, admitted.objectId);
        if (status.phase === 'succeeded') {
          const projected = projectTransferSucceededResult(
            settledRecord,
            request.spec,
            status.result
          );
          await request.consumeResult?.(projected);
          return projected;
        }
        if (status.phase === 'failed') {
          throw new NanoHostObjectExchangeError(
            500,
            'effect_failed',
            `NanoHost effect failed: ${status.cause}.`
          );
        }
        throw new NanoHostObjectExchangeError(
          409,
          'recovery_required',
          `NanoHost transfer operation outcome is unknown (${status.phase}).`
        );
      } catch (error) {
        // Wait helper never withdraws the want on abort or wait failure; withdrawal is explicit (R4).
        if (combinedController?.signal.aborted && !externalSignal?.aborted) {
          throw new NanoHostObjectExchangeError(
            409,
            'recovery_required',
            'NanoHost original effect allowance ended; outcome requires inspection.',
            { cause: error }
          );
        }
        if (effectiveSignal?.aborted) {
          throw new Error(
            'NanoHost original effect allowance ended; outcome requires inspection.',
            { cause: error }
          );
        }
        throw error;
      } finally {
        releaseEphemeralTransferStream(admitted.objectId);
      }
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      externalAbort?.[Symbol.dispose]();
      callerImportBody?.fill(0);
      request.importPayload?.body?.fill(0);
    }
  }

  function createNodeDriver(targetId: string): HostObjectNodeDriver {
    return {
      nodeId: targetId,
      upsertDesiredObject: (object) => upsertDesiredObject(targetId, object),
      advanceDesiredWant: (objectId, want) => advanceDesiredWant(targetId, objectId, want),
      readDesiredSet: async () => readDesiredSet(targetId),
      readObjectStatus: async (objectId) =>
        committedStatusOf(await readDesiredObject(targetId, objectId)),
      waitForObjectStatus: (objectId, predicate, signal) =>
        waitForObjectStatus(targetId, objectId, (status) => predicate(status), signal),
    };
  }

  return {
    exchange,
    fetchBuildInput,
    fetchTransferImportBytes,
    receiveTransferExportBytes,
    fetchTransferCollectChecks,
    receiveTransferCollectCandidate,
    registerStatusConsumer,
    upsertDesiredObject,
    advanceDesiredWant,
    readDesiredObject,
    readDesiredSet,
    readHostCensus,
    readTargetPressureTokens,
    isTargetSessionSyncReady,
    waitForObjectStatus,
    waitForSessionReady,
    admitImageObject,
    readImageObjectStatus,
    withdrawImageObject,
    waitForImageObject,
    runImageObject,
    recoverImageObject,
    admitSandboxObject,
    readSandboxObjectStatus,
    withdrawSandboxObject,
    startSandboxObject,
    awaitSandboxBridgeOpen,
    closeSandboxBridge,
    stopSandboxObject,
    recoverSandboxObject,
    admitStorageObject,
    readStorageObjectStatus,
    readStoragePurgeProof,
    withdrawStorageObject,
    runStorageObject,
    admitTransferObject,
    readTransferObjectStatus,
    withdrawTransferObject,
    runTransferObject,
    subscribeDesiredCommits,
    createNodeDriver,
  };
}

/** What a finished transfer gave to Core, with the place of the bytes that Core staged for it. */
export function projectTransferSucceededResult(
  record: StoredNanoHostDesiredObject | null,
  spec: HostTransferObjectSpec,
  rawResult: Record<string, unknown>
): Record<string, unknown> {
  if (spec.operation === 'export' && rawResult.state === 'exported') {
    const staged = record?.settlementMeta?.stagedExport as
      | {
          readonly stagingPath?: string;
          readonly byteLength?: number;
          readonly sha256?: string;
          readonly relativePath?: string;
          readonly slot?: string;
        }
      | undefined;
    if (!staged?.stagingPath) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        'Transfer export completed without staged file metadata.'
      );
    }
    return {
      stagingPath: staged.stagingPath,
      byteLength: staged.byteLength,
      sha256: staged.sha256,
      relativePath: staged.relativePath,
      slot: staged.slot,
    };
  }
  if (spec.operation === 'collect' && rawResult.outcome === 'candidate') {
    const staged = record?.settlementMeta?.stagedCollect as
      | {
          readonly stagingPath?: string;
          readonly byteLength?: number;
          readonly sha256?: string;
          readonly head?: unknown;
          readonly previousHead?: unknown;
          readonly acceptedBase?: unknown;
          readonly unstable?: boolean;
        }
      | undefined;
    if (!staged?.stagingPath) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        'Transfer collect candidate completed without staged archive metadata.'
      );
    }
    return {
      outcome: 'candidate',
      head: staged.head,
      previousHead: staged.previousHead,
      acceptedBase: staged.acceptedBase,
      unstable: staged.unstable,
      byteLength: staged.byteLength,
      sha256: staged.sha256,
      stagingPath: staged.stagingPath,
    };
  }
  return rawResult;
}

function parseDurableWriterHold(value: unknown): DurableStorageWriterHoldSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.storageRef !== 'string' ||
    typeof candidate.revision !== 'number' ||
    typeof candidate.attachmentGeneration !== 'number' ||
    typeof candidate.sandboxBindingRef !== 'string' ||
    typeof candidate.targetId !== 'string' ||
    typeof candidate.deploymentId !== 'string' ||
    typeof candidate.physicalEpoch !== 'string' ||
    typeof candidate.connectionGeneration !== 'number' ||
    typeof candidate.scopeDigest !== 'string' ||
    typeof candidate.layoutDigest !== 'string' ||
    !Array.isArray(candidate.targets)
  ) {
    return null;
  }
  return candidate as unknown as DurableStorageWriterHoldSnapshot;
}

function pickObjectFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_protocol_fault',
      'Host storage object result is invalid.'
    );
  }
  return Object.fromEntries(Object.entries(value).filter(([name]) => fields.includes(name)));
}

function sanitizeStorageObjectResult(
  operation: HostStorageObjectSpec['operation'],
  raw: Record<string, unknown>
): Record<string, unknown> {
  if (operation === 'purge') {
    return pickObjectFields(raw, ['state', 'storageRef']);
  }
  const core = pickObjectFields(raw, [
    'attachment',
    'capacity',
    'layoutDigest',
    'scopeDigest',
    'state',
    'storageRef',
    'targets',
  ]);
  if (core.attachment !== null && core.attachment !== undefined) {
    const attachment = pickObjectFields(core.attachment, ['generation', 'sandboxId']);
    if (!isEntityId('sbxi', attachment.sandboxId)) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_protocol_fault',
        'NanoHost storage attachment has an invalid Sandbox identity.'
      );
    }
    core.attachment = attachment;
  }
  core.capacity = pickObjectFields(core.capacity, ['availableBytes', 'totalBytes']);
  if (Array.isArray(core.targets)) {
    core.targets = core.targets.map((target) =>
      pickObjectFields(target, ['initialized', 'target', 'volumeRef'])
    );
  }
  return core;
}

/**
 * @returns The end of the Sandbox as the Host proved it for this request, or null. After a
 *   failed Create the failure stays the status, and the stop is kept beside it.
 */
function retainedSandboxStop(
  record: StoredNanoHostDesiredObject | null,
  request: Pick<
    HostSandboxStopRequest,
    'incarnationId' | 'sandboxId' | 'originPhysicalEpoch' | 'deleteRequestId'
  >
): HostObjectStatus | null {
  if (record?.settlementMeta?.neverStarted === true)
    return {
      ...{ id: record.objectId, kind: 'sandbox', phase: 'absent' },
      proof: { kind: 'never_started' },
    } as HostObjectStatus;
  if (
    !record ||
    !doesRetainedExactStopCoverSandboxRequest(record, {
      incarnationId: request.incarnationId,
      sandboxId: request.sandboxId,
      originPhysicalEpoch: request.originPhysicalEpoch,
      deleteRequestId: request.deleteRequestId,
    })
  ) {
    return null;
  }
  const status = record.lastStatus;
  if (status?.phase === 'absent' && status.proof.kind === 'exact_stop') return status;
  return {
    id: record.objectId,
    kind: 'sandbox',
    phase: 'absent',
    proof: record.settlementMeta!.retainedExactStopProof,
  } as HostObjectStatus;
}

function projectSandboxStopStatus(
  status: HostObjectStatus,
  originPhysicalEpoch: string,
  expectedIncarnationId?: string,
  expectedSandboxId?: string
): Record<string, unknown> {
  if (status.phase === 'absent') {
    if (status.proof.kind === 'never_started')
      return {
        ...{ state: 'deleted', proofKind: 'never_started' },
        ...{ sandboxId: expectedSandboxId, incarnationId: status.id },
        ...{ originPhysicalEpoch, observingPhysicalEpoch: originPhysicalEpoch },
      };
    if (
      status.proof.kind === 'exact_stop' &&
      status.proof.originPhysicalEpoch === originPhysicalEpoch &&
      status.proof.observingPhysicalEpoch === originPhysicalEpoch &&
      (expectedIncarnationId === undefined ||
        status.proof.incarnationId === expectedIncarnationId) &&
      (expectedSandboxId === undefined || status.proof.sandboxId === expectedSandboxId)
    ) {
      const hasWriterObservation =
        status.proof.writerObservation && Object.keys(status.proof.writerObservation).length > 0;
      return {
        state: 'deleted',
        proofKind: 'exact',
        sandboxId: status.proof.sandboxId,
        incarnationId: status.proof.incarnationId,
        originPhysicalEpoch: status.proof.originPhysicalEpoch,
        observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
        ...(hasWriterObservation ? { writerObservation: status.proof.writerObservation } : {}),
        ...(status.proof.resourceSummary ? { resourceSummary: status.proof.resourceSummary } : {}),
      };
    }
    throw new NanoHostObjectExchangeError(
      409,
      'recovery_required',
      `NanoHost Sandbox ended absent without exact same-Epoch stop proof (${status.proof.kind}, origin ${originPhysicalEpoch}).`
    );
  }
  throw new NanoHostObjectExchangeError(
    409,
    'recovery_required',
    `NanoHost Sandbox stop outcome is unknown (${status.phase}).`
  );
}

function parseImageSettlementMeta(
  value: Record<string, unknown> | null
): HostImageSettlementMeta | null {
  if (!value) return null;
  if (
    (value.operation !== 'image.acquire' && value.operation !== 'image.build') ||
    typeof value.authoredArtifactId !== 'string' ||
    value.authoredArtifactVersion !== 1 ||
    typeof value.authoredContentDigest !== 'string' ||
    typeof value.inputDigest !== 'string'
  ) {
    return null;
  }
  return {
    operation: value.operation,
    authoredArtifactId: value.authoredArtifactId,
    authoredArtifactVersion: 1,
    authoredContentDigest: value.authoredContentDigest,
    inputDigest: value.inputDigest,
  };
}

function requireSha256Field(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_protocol_fault',
      `Host object status is missing a valid ${label}.`
    );
  }
  return value;
}
