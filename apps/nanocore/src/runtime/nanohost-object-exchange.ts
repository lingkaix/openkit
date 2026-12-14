import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, isEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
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
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import {
  freezeCoreWriteCommand,
  projectFrozenCommandPayloadCopy,
} from '../storage/core-write-command.js';
import type { CoreWriteOriginalKey } from '../storage/core-write-original-key.js';
import type { CoreWriteClassifiedOutcome } from '../storage/core-write-outcomes.js';
import type { HostTenureBinding } from '../storage/core-write-tenure.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from '../storage/core-write-time.js';
import {
  type ControlNanoHostDesiredObjectsInput,
  type ControlNanoHostDesiredObjectsResult,
  ControlNanoHostDesiredObjectsResultSchema,
  doesRetainedExactStopCoverSandboxRequest,
  type HostExternalDesiredWant,
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  readNanoHostObjectBlob,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
  validateHostObjectSyncEnvelope,
} from '../storage/nanohost-desired-objects-native.js';
import {
  type AdmittedNanoHostTransportStorage,
  NanoHostClassifiedWriteError,
  type RetirementInspectionIntent,
} from '../storage/nanohost-transport-owner.js';
import type { CoreDb } from '../storage/vault-homes.js';
import { WorkerImageSettlementIdentitySchema } from './worker-image-settlements-records.js';

const HEX64_RE = /^[0-9a-f]{64}$/;
const EXCHANGE_WRITE_TIMEOUT_MS = 10_000;
const EXCHANGE_TEMPORARY_RETRY_DELAY_MS = 25;
let exchangeCommandSeq = 1_000_000;

/** Carries the exact frozen command `inputDigest` alongside `NanoHostClassifiedWriteError` for W8/B11 reconciliation. */
const classifiedWriteInputDigests = new WeakMap<NanoHostClassifiedWriteError, string>();

/** Reads the frozen command `inputDigest` associated with a classified exchange write failure (B11). */
export function readClassifiedWriteInputDigest(error: NanoHostClassifiedWriteError): string {
  return classifiedWriteInputDigests.get(error) ?? '';
}

/**
 * Shared S4 validator for image settlement request IDs (64 lowercase hex), used at both
 * desired-object admission (`admitImageObject`) and receipt/journal settlement (`nanohost-session-dispatch.ts`).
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
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'NanoHostObjectExchangeError';
  }
}

/** Active authenticated NanoHost session facts verified on every exchange request. */
export interface NanoHostExchangeReadiness {
  readonly targetId: string;
  readonly identityId: string;
  readonly deploymentId: string;
  readonly connectionGeneration: number;
  readonly connectionId?: string | undefined;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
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
  readonly authorize: () => boolean;
}

/** Non-blocking request to durably admit one image object with a caller-chosen deterministic objectId. */
export interface HostImageAdmitRequest {
  readonly objectId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'image.acquire' | 'image.build' | 'image.inspect';
  readonly spec: HostImageObjectSpec;
  /** Raw UTF-8 Dockerfile bytes for image.build (persisted in `host_object_blobs`, FORMAT-03). */
  readonly dockerfileBody?: Buffer | undefined;
  readonly settlementMeta?: HostImageSettlementMeta | undefined;
  /** Authenticated provenance for administrative image.acquire Core journal admission. */
  readonly imageExecution?: HostImageExecutionContext | undefined;
  /** Optional live authority recheck before durable object admission. */
  readonly authorize?: (() => void | Promise<void>) | undefined;
}

/** Synchronous wait request for an already-admitted image object (never withdraws on wait failure). */
export interface HostImageWaitRequest {
  readonly targetId?: string | undefined;
  readonly objectId: string;
  readonly requireDurableSettlement?: boolean | undefined;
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
  /** When true, commits the Core Sandbox allocation decision and desired Run in one core.sqlite transaction. */
  readonly commitAllocationDecision?: boolean | undefined;
  readonly authorize?: (() => void | Promise<void>) | undefined;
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
  readonly authorize?: (() => void | Promise<void>) | undefined;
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
  readonly authorize?: (() => void | Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to initiate teardown (bridge close + stop) on an existing standing Sandbox object. */
export interface HostSandboxBridgeCloseRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly deleteObligationRegistered?: true | undefined;
  readonly authorize?: (() => void | Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Request to explicitly withdraw a Sandbox incarnation and await exact absence proof (R6). */
export interface HostSandboxStopRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly deleteRequestId: string;
  readonly originPhysicalEpoch: string;
  readonly operationLabel?: string | undefined;
  readonly authorize?: (() => void | Promise<void>) | undefined;
  readonly idleDeleteReceiptRequired?: true | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Recovery request for an already-admitted Sandbox teardown without re-issuing Create. */
export interface HostSandboxRecoveryRequest {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly operation: 'bridge.close' | 'sandbox.delete';
  readonly originPhysicalEpoch: string;
  readonly deleteRequestId: string;
  readonly idleDeleteReceiptRequired?: true | undefined;
  readonly consumeResult?:
    | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly signal?: AbortSignal | undefined;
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
  readonly objectId: string;
  readonly targetId?: string | undefined;
  readonly operation: 'storage.inspect' | 'storage.purge';
  readonly spec: HostStorageObjectSpec;
  readonly authorize?: (() => void) | undefined;
  readonly beforeDelivery?: (() => undefined | (() => void)) | undefined;
  readonly retirementInspection?: RetirementInspectionIntent | undefined;
  readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Synchronous helper composing `admitStorageObject` + status wait (never withdraws on wait failure). */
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
  readonly authorize?: (() => void | Promise<void>) | undefined;
  readonly beforeDelivery?:
    | (() => Promise<() => void> | (() => void) | Promise<void> | void)
    | undefined;
  readonly consumeResult?:
    | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
    | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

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

/** Dependencies injected into the object exchange engine from Hosts/Execution composition. */
export interface CreateNanoHostObjectExchangeInput {
  readonly requireExchangeReadiness: (physicalConnection: object) => NanoHostExchangeReadiness;
  readonly readCurrentReadiness: () => NanoHostExchangeReadiness | null;
  readonly readFallbackTargetId: () => string | null;
  readonly readNativeStorage: () => AdmittedNanoHostTransportStorage | undefined;
  readonly readCoreDb: () => CoreDb | undefined;
  /** Sole H1 lease renewal callback, invoked ONLY on accepted healthy Sync snapshots (R2). */
  readonly onHealthySync: (readiness: NanoHostExchangeReadiness, observedAt: string) => void;
  /** Verifies deciding storage is configured before admitting prepared image work. */
  readonly requireImageDecidingStorage?: () => void;
  /** Admits Core execution journal intent (`core-image-acquire/v1`) before desired-object upsert (idempotent). */
  readonly admitCoreImageJournal?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly objectId: string;
    readonly imageReference: string;
    readonly imageExecution: HostImageExecutionContext;
    readonly settlementMeta: HostImageSettlementMeta;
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
  /** Durably settles a prepared image outcome (Core journal when not already settled in-tx + Native S8 handoff). */
  readonly settlePreparedImage: (input: {
    readonly objectId: string;
    readonly meta: HostImageSettlementMeta;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' };
    readonly readiness: NanoHostExchangeReadiness;
    readonly originalExecutionRef?: DurableExecutionStepRefMeta | undefined;
    /** True when C2b already committed the Core `image-result` inside `apply-sync` (S3/S8). */
    readonly coreSettled?: boolean | undefined;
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
  /** Durably settles an idle Sandbox Stop receipt observed through HostObjectInventory (R5, R6). */
  readonly settleSandboxStopReceipt?: (input: {
    readonly physicalConnection: object;
    readonly readiness: NanoHostExchangeReadiness;
    readonly resultOnly: boolean;
    readonly result: Record<string, unknown>;
    readonly idleDeleteReceiptRequired?: true | undefined;
  }) => Promise<boolean>;
  /** Validates pre-admission pins (`volumeTarget`, `retirementInspection`) and returns durable writer-hold snapshot. */
  readonly verifyStorageAdmission?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly operation: 'storage.inspect' | 'storage.purge';
    readonly objectId: string;
    readonly spec: HostStorageObjectSpec;
    readonly retirementInspection?: RetirementInspectionIntent | undefined;
    readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  }) => { readonly writerHold?: DurableStorageWriterHoldSnapshot | undefined };
  /** Durably resolves a captured storage writer hold from durable `settlementMeta.writerHold` (R4). */
  readonly resolveStorageWriterHold?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly writerHold: DurableStorageWriterHoldSnapshot;
    readonly observed: Record<string, unknown>;
  }) => Promise<void>;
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
  /** Throws the exact pre-admission not-enqueued error expected by existing callers. */
  readonly createNotEnqueuedError: (operation: string, objectId: string, message: string) => Error;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => string;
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
  /** Reads one durable desired object record from `core.sqlite`. */
  readDesiredObject(targetId: string, objectId: string): StoredNanoHostDesiredObject | null;
  /** Reads one durable desired object record asynchronously via off-Main `BoundedSnapshotReader` (W6). */
  readDesiredObjectAsync?(
    targetId: string,
    objectId: string,
    signal?: AbortSignal
  ): Promise<StoredNanoHostDesiredObject | null>;
  /** Reads the complete durable active desired set from `core.sqlite`. */
  readDesiredSet(targetId: string): {
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  };
  /** Reads the complete durable active desired set asynchronously via off-Main `BoundedSnapshotReader` (W6). */
  readDesiredSetAsync?(
    targetId: string,
    signal?: AbortSignal
  ): Promise<{
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  }>;
  /** Awaits a matching status for an object ID, reading SQLite immediately and on each Sync. */
  waitForObjectStatus(
    targetId: string,
    objectId: string,
    predicate: (status: HostObjectStatus, record: StoredNanoHostDesiredObject) => boolean,
    signal?: AbortSignal
  ): Promise<HostObjectStatus>;
  /** Durably admits one image object (idempotent by objectId; persists build input blob; never waits). */
  admitImageObject(request: HostImageAdmitRequest): Promise<HostImageAdmitResult>;
  /** Reads durable status for one image object. */
  readImageObjectStatus(objectId: string, targetId?: string): StoredNanoHostDesiredObject | null;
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
  ): StoredNanoHostDesiredObject | null;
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
  readStorageObjectStatus(objectId: string, targetId?: string): StoredNanoHostDesiredObject | null;
  /** Explicitly withdraws one storage object (`want = absent`). */
  withdrawStorageObject(objectId: string, targetId?: string): Promise<number>;
  /** Synchronous helper composing `admitStorageObject` + status wait (never withdraws on wait failure). */
  runStorageObject(request: HostStorageRunRequest): Promise<Record<string, unknown>>;
  /** Durably admits one transfer object (`reference.import`, `file.export`, `workspace.collect`; idempotent; never waits). */
  admitTransferObject(request: HostTransferAdmitRequest): Promise<HostObjectAdmitResult>;
  /** Reads durable status for one transfer object. */
  readTransferObjectStatus(objectId: string, targetId?: string): StoredNanoHostDesiredObject | null;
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
  /** Notification-only wakeups; never a source of truth (waiters always read SQLite first, R4). */
  const waiters = new Map<string, Set<() => void>>();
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

  const waiterKey = (targetId: string, objectId: string) => `${targetId}\u0000${objectId}`;

  function buildHostTenureBinding(
    readiness: NanoHostExchangeReadiness | null | undefined
  ): HostTenureBinding | null {
    if (!readiness) return null;
    const connectionId =
      readiness.connectionId ??
      `${readiness.targetId}:${readiness.physicalEpoch}:${readiness.connectionGeneration}`;
    return {
      targetId: readiness.targetId,
      deploymentId: readiness.deploymentId,
      identityId: readiness.identityId,
      physicalEpoch: readiness.physicalEpoch,
      connectionGeneration: readiness.connectionGeneration,
      connectionId,
      receiptStoreId: readiness.receiptStoreId,
    };
  }

  function buildMutationOriginalKey(
    mutation: ControlNanoHostDesiredObjectsInput
  ): CoreWriteOriginalKey {
    switch (mutation.kind) {
      case 'upsert':
        return {
          kind: 'host-desired-object',
          scope: mutation.targetId,
          key:
            mutation.object.want === 'run'
              ? mutation.object.id
              : `withdraw:${mutation.object.id}:${mutation.object.want}:${exchangeCommandSeq++}`,
        };
      case 'admit-sandbox-allocation':
        return {
          kind: 'host-desired-object',
          scope: mutation.targetId,
          key: mutation.spec.incarnationId,
        };
      case 'advance-want':
        return {
          kind: 'host-desired-object',
          scope: mutation.targetId,
          key:
            mutation.advanceRequestId ??
            `advance-want:${mutation.objectId}:${mutation.want}:${exchangeCommandSeq++}`,
        };
      case 'complete-handoff':
        return {
          kind: 'host-desired-object',
          scope: mutation.targetId,
          key: `complete-handoff:${mutation.objectId}:${mutation.handoffKind}`,
        };
      case 'withdraw-core-sandbox-allocation':
        return {
          kind: 'host-desired-object',
          scope: mutation.targetId,
          key: `withdraw-allocation:${mutation.createRequestId}`,
        };
      case 'apply-sync':
        return {
          kind: 'revision',
          scope: mutation.targetId,
          key: `sync:${mutation.inventory.session.physicalEpoch}:${mutation.inventory.session.connectionGeneration}:${mutation.inventory.seq}`,
        };
    }
  }

  function wakeWaiters(targetId: string, objectId: string): void {
    const callbacks = waiters.get(waiterKey(targetId, objectId));
    if (!callbacks) return;
    for (const wake of [...callbacks]) wake();
  }

  function requireCoreDb(): CoreDb {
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
    readonly explicitTargetId?: string | undefined;
    readonly deliveryDeadlineUnixMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): FrozenExchangeEntry {
    const rawReadiness = deps.readCurrentReadiness();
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
    const deadline = deadlineFromTimeoutMs(timeoutMs);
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
      throw deps.createNotEnqueuedError(
        operation,
        objectId,
        'NanoHost operation allowance ended before commit.'
      );
    }
    const storage = entry.readiness?.nativeStorage ?? deps.readNativeStorage();
    const barrier = storage?.v2?.publicationBarrier ?? storage?.publicationBarrier;
    if (
      entry.readiness?.connectionId &&
      entry.tenure &&
      barrier &&
      !barrier.isOriginalConnectionCurrent(entry.tenure)
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host connection tenure was revoked before desired-object write.'
      );
    }
  }

  async function mutateHostDesiredObjects(
    coreDb: CoreDb,
    mutation: ControlNanoHostDesiredObjectsInput,
    options?: {
      readonly readiness?: NanoHostExchangeReadiness | null | undefined;
      readonly readinessFrozen?: boolean | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly originalKey?: CoreWriteOriginalKey | undefined;
    }
  ): Promise<ControlNanoHostDesiredObjectsResult> {
    const effectiveReadiness = options?.readinessFrozen
      ? (options.readiness ?? null)
      : (options?.readiness ?? deps.readCurrentReadiness());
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
    const v2 = storage?.v2;
    if (v2) {
      const deadline = options?.deadline ?? deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS);
      const hasExplicitConnectionId = Boolean(effectiveReadiness?.connectionId);
      const tenure = buildHostTenureBinding(effectiveReadiness);
      const originalKey = options?.originalKey ?? buildMutationOriginalKey(mutation);
      const barrier = v2.publicationBarrier ?? storage?.publicationBarrier;
      let lastTemporaryOutcome:
        | Extract<CoreWriteClassifiedOutcome, { readonly outcomeClass: 'temporary' }>
        | undefined;
      for (;;) {
        if (options?.signal?.aborted || remainingTimeMs(deadline) <= 0) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_write_cancelled',
            'Desired-object write was cancelled or expired before commit.'
          );
        }
        if (
          hasExplicitConnectionId &&
          tenure &&
          barrier &&
          !barrier.isOriginalConnectionCurrent(tenure)
        ) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_session_mismatch',
            'Host connection tenure was revoked before desired-object write.'
          );
        }
        const command = freezeCoreWriteCommand({
          family: 'host-desired-objects',
          operation: 'core-journal',
          commandId: exchangeCommandSeq++,
          owner: v2.coreOpening,
          originalKey,
          expectedTenure: tenure,
          deadline,
          payload: {
            database: v2.coreOpening.databaseKey,
            operation: 'core-journal' as const,
            input: { kind: 'host-desired-objects' as const, mutation },
          },
          ...(options?.signal ? { liveControl: { signal: options.signal } } : {}),
        });
        const submitted = await v2.client.submitWrite(
          command,
          options?.signal ? { signal: options.signal } : undefined
        );
        if (submitted.ok) {
          const rawValue = submitted.value.result;
          if (rawValue === null) {
            throw new NanoHostObjectExchangeError(
              500,
              'nanohost_object_protocol_fault',
              'Host desired-object mutation returned no result.'
            );
          }
          return ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(rawValue));
        }
        if (submitted.outcome.outcomeClass === 'temporary') {
          lastTemporaryOutcome = submitted.outcome;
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
        if (
          lastTemporaryOutcome &&
          submitted.outcome.outcomeClass === 'refused' &&
          submitted.outcome.provedNotCommitted &&
          (submitted.outcome.domainCode === 'expired' ||
            submitted.outcome.domainCode === 'busy' ||
            submitted.outcome.domainCode === 'revoked')
        ) {
          const classified = new NanoHostClassifiedWriteError(lastTemporaryOutcome);
          classifiedWriteInputDigests.set(classified, command.inputDigest);
          throw classified;
        }
        const classified = new NanoHostClassifiedWriteError(submitted.outcome);
        classifiedWriteInputDigests.set(classified, command.inputDigest);
        throw classified;
      }
    }

    const serverRoot = join(coreDb.dataRoot, 'server');
    const path = join(serverRoot, 'db', 'core.sqlite');
    const database = `core:${path}`;
    const client = getControlStoreWorkerClient();
    const raw = await client.runOperation(async () => {
      await client.open({
        database,
        path,
        dataRoot: coreDb.dataRoot,
        create: false,
        initialize: 'core',
        productOwner: { kind: 'server' },
        contentMount: {
          root: join(serverRoot, 'evidence', 'backend'),
          mount: 'backend-evidence',
          knowledgeBaseId: null,
        },
      });
      return client.coreJournal(database, { kind: 'host-desired-objects', mutation });
    });
    if (raw === null) {
      throw new NanoHostObjectExchangeError(
        500,
        'nanohost_object_protocol_fault',
        'Host desired-object mutation returned no result.'
      );
    }
    return ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(raw));
  }

  function translateRefusal(error: unknown): never {
    if (error instanceof NanoHostDesiredObjectsRefusal) {
      throw new NanoHostObjectExchangeError(error.status, error.code, error.message);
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
      throw new NanoHostObjectExchangeError(status, code, error.outcome.message);
    }
    throw error;
  }

  function readDesiredObject(
    targetId: string,
    objectId: string
  ): StoredNanoHostDesiredObject | null {
    const coreDb = deps.readCoreDb();
    if (!coreDb) return null;
    return readNanoHostDesiredObject(coreDb.sqlite, targetId, objectId);
  }

  async function readDesiredObjectAsync(
    targetId: string,
    objectId: string,
    signal?: AbortSignal
  ): Promise<StoredNanoHostDesiredObject | null> {
    const v2 = deps.readNativeStorage()?.v2;
    if (v2) {
      const observed = await v2.client.reader.readSnapshot(
        {
          commandClass: 'read',
          databaseKey: v2.coreOpening.databaseKey,
          expectedOpeningGeneration: v2.coreOpening.openingGeneration as never,
          queryName: 'nanohost.desired-object',
          params: { targetId, objectKey: objectId },
          deadline: deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS),
        },
        signal
      );
      if (observed.state === 'proved-absent') return null;
      if (observed.state === 'value') return observed.value;
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        `Core desired-object snapshot unavailable (${observed.state}).`
      );
    }
    return readDesiredObject(targetId, objectId);
  }

  function readDesiredSet(targetId: string): {
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  } {
    const coreDb = requireCoreDb();
    const result = readNanoHostDesiredSet(coreDb.sqlite, targetId);
    return { revision: result.revision, objects: result.objects };
  }

  async function readDesiredSetAsync(
    targetId: string,
    signal?: AbortSignal
  ): Promise<{
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
    readonly records: readonly StoredNanoHostDesiredObject[];
    readonly lastSync: StoredHostDesiredSyncCoordinates | null;
  }> {
    const v2 = deps.readNativeStorage()?.v2;
    if (v2) {
      const observed = await v2.client.reader.readSnapshot(
        {
          commandClass: 'read',
          databaseKey: v2.coreOpening.databaseKey,
          expectedOpeningGeneration: v2.coreOpening.openingGeneration as never,
          queryName: 'nanohost.desired-set',
          params: { targetId },
          deadline: deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS),
        },
        signal
      );
      if (observed.state === 'proved-absent') {
        return { revision: 0, objects: [], records: [], lastSync: null };
      }
      if (observed.state === 'value') {
        return {
          revision: observed.value.revision,
          objects: observed.value.objects,
          records: observed.value.records,
          lastSync: observed.value.lastSync,
        };
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        `Core desired-set snapshot unavailable (${observed.state}).`
      );
    }
    const coreDb = requireCoreDb();
    const result = readNanoHostDesiredSet(coreDb.sqlite, targetId);
    return {
      revision: result.revision,
      objects: result.objects,
      records: result.records,
      lastSync: result.lastSync,
    };
  }

  function resolveTargetId(explicitTargetId?: string): string | null {
    return explicitTargetId ?? deps.readCurrentReadiness()?.targetId ?? deps.readFallbackTargetId();
  }

  async function upsertDesiredObject(
    targetId: string,
    object: HostDesiredObject,
    settlementMeta: Record<string, unknown> | null = null,
    blob?: { readonly digest: string; readonly byteLength: number; readonly contentBase64: string },
    originEpochId?: string | null,
    writeOptions?: {
      readonly readiness?: NanoHostExchangeReadiness | null | undefined;
      readonly readinessFrozen?: boolean | undefined;
      readonly deadline?: AbsoluteMonotonicDeadline | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<number> {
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
          ...(deps.settleSandboxStopReceipt ? { hasStopReceiptReceiver: true } : {}),
          observedAt: now(),
        },
        {
          readiness: effectiveReadiness,
          readinessFrozen: true,
          deadline: writeOptions?.deadline ?? entry?.deadline,
          signal: writeOptions?.signal,
        }
      );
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
    let normalizedPatch: Record<string, unknown> | null | undefined = settlementMetaPatch;
    if (settlementMetaPatch && typeof settlementMetaPatch === 'object') {
      const existing = readDesiredObject(targetId, objectId);
      const existingMeta = existing?.settlementMeta ?? null;
      const immutableKeys = [
        'originalExecutionRef',
        'operation',
        'authoredArtifactId',
        'authoredArtifactVersion',
        'authoredContentDigest',
        'inputDigest',
        'stagedExport',
        'stagedCollect',
        'attemptId',
        'createRequestId',
        'incarnationId',
        'deleteRequestId',
        'sandboxBindingRef',
      ] as const;
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(settlementMetaPatch)) {
        if (value === undefined) continue;
        if (
          existingMeta &&
          (immutableKeys as readonly string[]).includes(key) &&
          existingMeta[key] !== undefined &&
          !isDeepStrictEqual(existingMeta[key], value)
        ) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_spec_conflict',
            `Desired object immutable settlement metadata (${key}) cannot be overwritten.`
          );
        }
        cleaned[key] = value;
      }
      normalizedPatch = Object.keys(cleaned).length > 0 ? cleaned : undefined;
    }
    const coreDb = requireCoreDb();
    const advanceRequestId = `advance-want:${objectId}:${want}:${exchangeCommandSeq++}`;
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
          observedAt: now(),
        },
        {
          readiness: effectiveReadiness,
          readinessFrozen: true,
          deadline: writeOptions?.deadline ?? entry?.deadline,
          signal: writeOptions?.signal,
          originalKey: {
            kind: 'host-desired-object',
            scope: targetId,
            key: advanceRequestId,
          },
        }
      );
      return result.revision;
    } catch (error) {
      translateRefusal(error);
    }
  }

  async function waitForObjectStatus(
    targetId: string,
    objectId: string,
    predicate: (status: HostObjectStatus, record: StoredNanoHostDesiredObject) => boolean,
    signal?: AbortSignal
  ): Promise<HostObjectStatus> {
    const existing = readDesiredObject(targetId, objectId);
    if (existing?.lastStatus && predicate(existing.lastStatus, existing)) {
      return existing.lastStatus;
    }
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('NanoHost object wait aborted.');
    }
    return new Promise<HostObjectStatus>((resolve, reject) => {
      const key = waiterKey(targetId, objectId);
      let set = waiters.get(key);
      if (!set) {
        set = new Set();
        waiters.set(key, set);
      }
      const cleanup = () => {
        set?.delete(onWake);
        if (set?.size === 0) waiters.delete(key);
        signal?.removeEventListener('abort', onAbort);
      };
      const onWake = () => {
        const current = readDesiredObject(targetId, objectId);
        if (current?.lastStatus && predicate(current.lastStatus, current)) {
          cleanup();
          resolve(current.lastStatus);
        }
      };
      const onAbort = () => {
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('NanoHost object wait aborted.')
        );
      };
      set.add(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
      // Recheck after registering in case a Sync committed before listener registration.
      onWake();
    });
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
  // atomically inside `apply-sync`.
  async function runBuiltinStatusObserver(
    record: StoredNanoHostDesiredObject,
    status: HostObjectStatus,
    readiness: NanoHostExchangeReadiness,
    _observedAt: string,
    connection: object,
    context: {
      readonly wasSettled: boolean;
      readonly coreSettled: boolean;
      readonly buildPreSettled?: boolean;
    }
  ): Promise<void> {
    if (record.kind === 'image') {
      if (status.phase === 'succeeded' || status.phase === 'failed') {
        const meta = parseImageSettlementMeta(record.settlementMeta);
        if (meta && !context.wasSettled && !context.buildPreSettled) {
          const outcome =
            status.phase === 'succeeded'
              ? {
                  kind: 'success' as const,
                  imageDigest: requireSha256Field(status.result.digest, 'image digest'),
                }
              : { kind: 'failure' as const, failureCode: 'effect_failed' as const };
          const originalExecutionRef = parseExecutionStepRefMeta(
            record.settlementMeta?.originalExecutionRef
          );
          await deps.settlePreparedImage({
            objectId: record.objectId,
            meta,
            outcome,
            readiness,
            ...(originalExecutionRef ? { originalExecutionRef } : {}),
            coreSettled: context.coreSettled,
          });
        }
      }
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

  async function exchange(physicalConnection: object, body: Uint8Array): Promise<HostDesiredSet> {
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
    } catch {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_object_sync_invalid',
        'Host inventory snapshot is not valid JSON.'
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
    const inventory: HostObjectInventory = parsedInventory.data;
    const readiness = deps.requireExchangeReadiness(physicalConnection);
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

    const coreDb = requireCoreDb();
    const observedAt = now();
    const exchangeDeadline = deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS);
    const tenure = buildHostTenureBinding(readiness);
    const barrier =
      readiness.nativeStorage?.v2?.publicationBarrier ??
      readiness.nativeStorage?.publicationBarrier;

    // Class 2 + Class 4 (B01, B07, B13, S4/S7/S8):
    // - Never read Core `host_desired_objects` synchronously on the serving thread (W6/B13).
    // - When an incoming Sync carries an image terminal report or requires an external stop-receipt
    //   receiver, load the active set + lastSync coordinates OFF MAIN via the bounded WAL read worker
    //   and run the exact shared `validateHostObjectSyncEnvelope` check BEFORE any Native `image.build`
    //   receipt can be published (B01), while keeping `image.build` pre-settled so an aborted Native
    //   build receipt leaves Core untouched (S8).
    // - `image.acquire` NEVER settles Native before Core `apply-sync`: Core settles the step and holds
    //   `pendingNativeHandoff` (want stays non-forget, settledAt null), Native receipt commits next,
    //   and `complete-handoff` advances want -> forget atomically (B07).
    const needsPreflight = inventory.objects.some(
      (status) =>
        (status.kind === 'image' && (status.phase === 'succeeded' || status.phase === 'failed')) ||
        (Boolean(deps.settleSandboxStopReceipt) &&
          status.kind === 'sandbox' &&
          status.phase === 'absent' &&
          status.proof.kind === 'exact_stop')
    );
    const preflightById = new Map<string, StoredNanoHostDesiredObject>();
    if (needsPreflight) {
      if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host connection tenure was revoked before object exchange preflight.'
        );
      }
      const preflightSet = await readDesiredSetAsync(readiness.targetId).catch((error) =>
        translateRefusal(error)
      );
      try {
        validateHostObjectSyncEnvelope({
          currentRevision: preflightSet.revision,
          lastSync: preflightSet.lastSync,
          activeObjects: preflightSet.records,
          inventory,
          observerReceiptStoreId: readiness.receiptStoreId,
        });
      } catch (error) {
        translateRefusal(error);
      }
      for (const record of preflightSet.records) {
        preflightById.set(record.objectId, record);
      }
    }

    const acceptedInventoryObjects: HostObjectStatus[] = [];
    const preSettledBuildImageIds = new Set<string>();
    let inventoryModified = false;
    for (const status of inventory.objects) {
      if (status.kind === 'image' && (status.phase === 'succeeded' || status.phase === 'failed')) {
        const durable = preflightById.get(status.id) ?? null;
        const meta =
          durable?.kind === 'image' ? parseImageSettlementMeta(durable.settlementMeta) : null;
        const hasValidDigest =
          status.phase !== 'succeeded' ||
          (typeof status.result.digest === 'string' &&
            /^sha256:[0-9a-f]{64}$/.test(status.result.digest));
        if (
          durable &&
          meta &&
          meta.operation === 'image.build' &&
          durable.settledAt === null &&
          hasValidDigest
        ) {
          const outcome =
            status.phase === 'succeeded'
              ? {
                  kind: 'success' as const,
                  imageDigest: requireSha256Field(status.result.digest, 'image digest'),
                }
              : { kind: 'failure' as const, failureCode: 'effect_failed' as const };
          const originalExecutionRef = parseExecutionStepRefMeta(
            durable.settlementMeta?.originalExecutionRef
          );
          await deps.settlePreparedImage({
            objectId: durable.objectId,
            meta,
            outcome,
            readiness,
            ...(originalExecutionRef ? { originalExecutionRef } : {}),
            coreSettled: false,
          });
          preSettledBuildImageIds.add(durable.objectId);
        }
      }
      if (
        deps.settleSandboxStopReceipt &&
        status.kind === 'sandbox' &&
        status.phase === 'absent' &&
        status.proof.kind === 'exact_stop'
      ) {
        const durable = preflightById.get(status.id) ?? null;
        const parsedSpec =
          durable?.kind === 'sandbox' ? HostSandboxObjectSpecSchema.safeParse(durable.spec) : null;
        if (durable && parsedSpec?.success) {
          const idleDeleteReceiptRequired =
            durable.settlementMeta?.idleDeleteReceiptRequired === true ? true : undefined;
          const hasWriterObservation =
            status.proof.writerObservation &&
            Object.keys(status.proof.writerObservation).length > 0;
          const accepted = await deps.settleSandboxStopReceipt({
            physicalConnection,
            readiness,
            resultOnly: false,
            idleDeleteReceiptRequired,
            result: {
              requestId: parsedSpec.data.deleteRequestId,
              state: 'deleted',
              proofKind: 'exact',
              sandboxId: status.proof.sandboxId,
              incarnationId: status.proof.incarnationId,
              originPhysicalEpoch: status.proof.originPhysicalEpoch,
              observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
              ...(hasWriterObservation
                ? { writerObservation: status.proof.writerObservation }
                : {}),
            },
          });
          if (!accepted) {
            // S4/S7: Refused receipt leaves obligation open (`want: absent`, never forgets) and does not fail the exchange or block H1 renewal.
            inventoryModified = true;
            const nowMs = Date.now();
            acceptedInventoryObjects.push({
              id: status.id,
              kind: 'sandbox',
              phase: 'releasing',
              attempt: 1,
              step: 'receipt_refused',
              startedAtMs: nowMs,
              deadlineMs: nowMs + 60_000,
            });
            continue;
          }
        }
      }
      acceptedInventoryObjects.push(status);
    }

    const effectiveInventory: HostObjectInventory = inventoryModified
      ? { ...inventory, objects: acceptedInventoryObjects }
      : inventory;

    const syncResult = await (async () => {
      const reply = await mutateHostDesiredObjects(
        coreDb,
        {
          kind: 'apply-sync',
          targetId: readiness.targetId,
          inventory: effectiveInventory,
          observer: {
            identityId: readiness.identityId,
            deploymentId: readiness.deploymentId,
            receiptStoreId: readiness.receiptStoreId,
          },
          hasStopReceiptReceiver: Boolean(deps.settleSandboxStopReceipt),
          hasPreparedImageHandoff: true,
          observedAt,
        },
        { readiness, readinessFrozen: true, deadline: exchangeDeadline }
      );
      if (reply.kind !== 'apply-sync') {
        throw new NanoHostObjectExchangeError(
          500,
          'nanohost_object_protocol_fault',
          'Unexpected desired-object mutation result for apply-sync.'
        );
      }
      return reply;
    })().catch((error) => translateRefusal(error));

    let finalRevision = syncResult.revision;
    let finalObjects = syncResult.objects;
    const coreSettledIds = new Set(syncResult.coreSettledObjectIds);
    const pendingHandoffById = new Map(
      (syncResult.pendingNativeHandoffs ?? []).map((handoff) => [handoff.objectId, handoff])
    );
    for (const update of syncResult.observedUpdates) {
      await runBuiltinStatusObserver(
        update.record,
        update.status,
        readiness,
        observedAt,
        physicalConnection,
        {
          wasSettled: update.wasSettled,
          coreSettled: coreSettledIds.has(update.record.objectId),
          buildPreSettled: preSettledBuildImageIds.has(update.record.objectId),
        }
      );
      const pendingImageHandoff = pendingHandoffById.get(update.record.objectId);
      if (pendingImageHandoff && pendingImageHandoff.handoffKind === 'image-prepared') {
        const completed = await mutateHostDesiredObjects(
          coreDb,
          {
            kind: 'complete-handoff',
            targetId: readiness.targetId,
            objectId: pendingImageHandoff.objectId,
            handoffKind: 'image-prepared',
            originalKey: pendingImageHandoff.originalKey,
            resultDigest: pendingImageHandoff.resultDigest,
            observedAt,
          },
          { readiness, readinessFrozen: true, deadline: exchangeDeadline }
        ).catch((error) => translateRefusal(error));
        if (completed.kind === 'complete-handoff') {
          finalRevision = completed.revision;
          if (completed.objects) {
            finalObjects = completed.objects;
          }
        }
      }
      const kindConsumers = consumers.get(update.record.kind) ?? [];
      for (const consumer of kindConsumers) {
        await consumer(update.record, update.status, readiness, observedAt, physicalConnection);
      }
    }

    // D1-W5: Recheck original connection tenure before H1 lease renewal and before returning desired objects.
    if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host connection tenure changed before object exchange completed.'
      );
    }

    // R2 + R7 + S7: Only an accepted kernel-attested healthy Sync renews the H1 lease.
    if (inventory.health.status === 'healthy') {
      deps.onHealthySync(readiness, observedAt);
    }

    for (const update of syncResult.observedUpdates) {
      wakeWaiters(readiness.targetId, update.record.objectId);
    }

    // S1: Build desired set strictly from the committed `apply-sync` / `complete-handoff` result.
    const desired: HostDesiredSet = HostDesiredSetSchema.parse({
      schemaVersion: 1,
      session: {
        physicalEpoch: readiness.physicalEpoch,
        connectionGeneration: readiness.connectionGeneration,
      },
      revision: finalRevision,
      objects: finalObjects,
    });
    const encodedBytes = Buffer.byteLength(canonicalJsonText(desired), 'utf8');
    if (encodedBytes > NANOHOST_OBJECT_EXCHANGE_MAX_BYTES) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_set_bound_exceeded',
        `Desired set snapshot (${encodedBytes} bytes) exceeds ${NANOHOST_OBJECT_EXCHANGE_MAX_BYTES} bytes.`
      );
    }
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
    } catch {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_build_input_invalid',
        'Build input request body must be valid JSON.'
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
    const durable = readDesiredObject(readiness.targetId, objectId);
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
    const coreDb = requireCoreDb();
    const durableBlob = readNanoHostObjectBlob(coreDb.sqlite, dockerfileDigest);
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
    const readiness = deps.requireExchangeReadiness(physicalConnection);
    recheckAdmission();
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer import bytes request body must be valid JSON.'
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
    const durable = readDesiredObject(readiness.targetId, objectId);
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
        if (typeof postCheck === 'function') postCheck();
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
    const durable = readDesiredObject(readiness.targetId, objectId);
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
    const assertCurrent = () => {
      const current = deps.requireExchangeReadiness(physicalConnection);
      if (current.physicalEpoch !== readiness.physicalEpoch) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host physical Epoch changed during transfer export upload.'
        );
      }
    };
    const staged = await stageExport(spec, objectId, request, assertCurrent);
    assertCurrent();
    await advanceDesiredWant(readiness.targetId, objectId, 'run', {
      stagedExport: staged,
    });
  }

  async function fetchTransferCollectChecks(
    physicalConnection: object,
    request: Request,
    recheckAdmission: () => void
  ): Promise<{ readonly objectId: string; readonly checks: HostTransferCollectChecks }> {
    const readiness = deps.requireExchangeReadiness(physicalConnection);
    recheckAdmission();
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      throw new NanoHostObjectExchangeError(
        400,
        'nanohost_transfer_bytes_invalid',
        'Transfer collect checks request body must be valid JSON.'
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
    const durable = readDesiredObject(readiness.targetId, objectId);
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
    if (typeof postCheck === 'function') postCheck();
    deps.requireExchangeReadiness(physicalConnection);
    recheckAdmission();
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
    const durable = readDesiredObject(readiness.targetId, objectId);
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
    const assertCurrent = () => {
      const current = deps.requireExchangeReadiness(physicalConnection);
      if (current.physicalEpoch !== readiness.physicalEpoch) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host physical Epoch changed during transfer collect candidate upload.'
        );
      }
    };
    const staged = await stageCandidate(spec, objectId, request, assertCurrent);
    assertCurrent();
    await advanceDesiredWant(readiness.targetId, objectId, 'run', {
      stagedCollect: staged,
    });
  }

  async function admitImageObject(
    rawRequest: HostImageAdmitRequest
  ): Promise<HostImageAdmitResult> {
    // X1 / D1-W1 (B04): Freeze and copy all plain data fields (including imageExecution actor + workId)
    // and byte slices synchronously at entry before any `await`.
    const frozenEntry = freezeCoreWriteCommand({
      family: 'host-desired-objects',
      operation: 'core-journal',
      commandId: exchangeCommandSeq++,
      owner: {
        kind: 'server',
        ownerId: 'server',
        databaseKey: 'core:image-admit',
        openingGeneration: 0,
      },
      originalKey: { kind: 'host-desired-object', scope: 'image-admit', key: 'entry' },
      deadline: deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS),
      payload: {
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
      },
    });
    const owned = projectFrozenCommandPayloadCopy(frozenEntry) as {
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
            authorize: rawRequest.imageExecution.authorize,
          })
        : undefined;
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
      ...(rawRequest.authorize !== undefined ? { authorize: rawRequest.authorize } : {}),
    };
    const entry = freezeExchangeEntry({ explicitTargetId: request.targetId });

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
    if (request.settlementMeta) {
      const known = await deps.readSettledPreparedImage(request.objectId, request.settlementMeta);
      if (known) {
        const targetId = entry.targetId ?? resolveTargetId(request.targetId) ?? '';
        const existing = targetId ? readDesiredObject(targetId, request.objectId) : null;
        return {
          targetId,
          objectId: request.objectId,
          revision: existing?.desiredRevision ?? 0,
          status: existing?.lastStatus ?? null,
          alreadySettled: { digest: known.digest },
        };
      }
      deps.requireImageDecidingStorage?.();
    }
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (!readiness && request.imageExecution)) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost is not ready for image object admission.'
      );
    }
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    if (request.authorize) {
      await request.authorize();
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
        throw deps.createNotEnqueuedError(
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
      });
    }
    const metaPayload: Record<string, unknown> | null =
      request.settlementMeta || journal
        ? {
            ...(request.settlementMeta ?? {}),
            ...(journal ? { originalExecutionRef: journal.originalExecutionRef } : {}),
          }
        : null;
    try {
      // Production `admitCoreImageJournal` commits both `control_execution_steps` and
      // `host_desired_objects` atomically in one `core.sqlite` transaction; never perform a
      // second repair upsert if the committed desired row is missing (W1-U2 A3).
      if (journal?.desiredCommitted) {
        const committed = readDesiredObject(targetId, request.objectId);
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
          status: committed.lastStatus ?? null,
        };
      }
      const revision = await upsertDesiredObject(
        targetId,
        {
          id: request.objectId,
          kind: 'image',
          want: 'run',
          spec: request.spec,
        },
        metaPayload,
        buildBlob,
        readiness?.physicalEpoch ?? null,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
        }
      );
      const record = readDesiredObject(targetId, request.objectId);
      return {
        targetId,
        objectId: request.objectId,
        revision,
        status: record?.lastStatus ?? null,
      };
    } catch (error) {
      if (error instanceof NanoHostObjectExchangeError && error.status === 503) {
        throw deps.createNotEnqueuedError(request.operation, request.objectId, error.message);
      }
      throw error;
    }
  }

  function readImageObjectStatus(
    objectId: string,
    targetId?: string
  ): StoredNanoHostDesiredObject | null {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = readDesiredObject(resolved, objectId);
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
        if (observed.phase === 'succeeded' || observed.phase === 'failed') {
          return request.requireDurableSettlement ? record.settledAt !== null : true;
        }
        return observed.phase === 'unknown' || observed.phase === 'absent';
      },
      request.signal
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

  async function runImageObject(request: HostImageObjectRequest): Promise<Record<string, unknown>> {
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
    const durable = readDesiredObject(targetId, request.objectId);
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
    request: HostSandboxAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    const spec = HostSandboxObjectSpecSchema.parse(request.spec);
    deps.validateSandboxSpec?.(spec);
    const entry = freezeExchangeEntry({ explicitTargetId: request.targetId });
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (readiness && readiness.physicalEpoch !== spec.originPhysicalEpoch)) {
      throw deps.createNotEnqueuedError(
        'sandbox.create',
        spec.createRequestId,
        'NanoHost is not ready on the selected physical Epoch for Sandbox admission.'
      );
    }
    assertFrozenEntryActive(entry, 'sandbox.create', spec.createRequestId);
    if (request.authorize) {
      await request.authorize();
    }
    assertFrozenEntryActive(entry, 'sandbox.create', spec.createRequestId);
    try {
      let revision: number;
      if (request.commitAllocationDecision) {
        const coreDb = requireCoreDb();
        let result: Awaited<ReturnType<typeof mutateHostDesiredObjects>>;
        try {
          result = await mutateHostDesiredObjects(
            coreDb,
            {
              kind: 'admit-sandbox-allocation',
              targetId,
              spec,
              observedAt: now(),
            },
            {
              readiness: entry.readiness,
              readinessFrozen: true,
              deadline: entry.deadline,
              originalKey: {
                kind: 'host-desired-object',
                scope: targetId,
                key: spec.incarnationId,
              },
            }
          );
        } catch (error) {
          translateRefusal(error);
        }
        if (result.kind !== 'admit-sandbox-allocation') {
          throw new NanoHostObjectExchangeError(
            500,
            'nanohost_object_store_unavailable',
            'Unexpected Core Sandbox allocation admission result.'
          );
        }
        revision = result.revision;
      } else {
        revision = await upsertDesiredObject(
          targetId,
          {
            id: spec.incarnationId,
            kind: 'sandbox',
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
          }
        );
      }
      const record = readDesiredObject(targetId, spec.incarnationId);
      return {
        targetId,
        objectId: spec.incarnationId,
        revision,
        status: record?.lastStatus ?? null,
      };
    } catch (error) {
      if (
        (error instanceof NanoHostObjectExchangeError && error.status === 503) ||
        (request.commitAllocationDecision &&
          error instanceof NanoHostObjectExchangeError &&
          error.status === 409)
      ) {
        throw deps.createNotEnqueuedError('sandbox.create', spec.createRequestId, error.message);
      }
      throw error;
    }
  }

  function readSandboxObjectStatus(
    incarnationId: string,
    targetId?: string
  ): StoredNanoHostDesiredObject | null {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = readDesiredObject(resolved, incarnationId);
    return record?.kind === 'sandbox' ? record : null;
  }

  async function withdrawSandboxObject(
    request: HostSandboxWithdrawRequest
  ): Promise<{ readonly targetId: string; readonly objectId: string; readonly revision: number }> {
    const targetId = resolveTargetId(request.targetId);
    const opLabel = request.operationLabel ?? 'sandbox.stop';
    if (!targetId) {
      throw deps.createNotEnqueuedError(
        opLabel,
        request.deleteRequestId ?? request.incarnationId,
        'NanoHost is not ready for Sandbox withdrawal.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
    if (request.spec) {
      const parsed = HostSandboxObjectSpecSchema.safeParse(request.spec);
      if (
        !parsed.success ||
        !isEntityId('sbxi', request.incarnationId) ||
        parsed.data.incarnationId !== request.incarnationId ||
        parsed.data.sandboxId !== request.incarnationId ||
        parsed.data.backendSessionId !== request.incarnationId
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_protocol_fault',
          `Sandbox withdrawal incarnation ${request.incarnationId} conflicts with the provided Sandbox spec.`
        );
      }
    }
    const metaPatch: Record<string, unknown> = {
      stopMode: request.stopMode ?? 'live',
      ...(request.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
      ...(request.bridgeCloseObligationRegistered ? { bridgeCloseObligationRegistered: true } : {}),
      ...(request.deleteObligationRegistered ? { deleteObligationRegistered: true } : {}),
    };
    const durable = readDesiredObject(targetId, request.incarnationId);
    if (!durable) {
      if (!request.spec) {
        throw deps.createNotEnqueuedError(
          opLabel,
          request.deleteRequestId ?? request.incarnationId,
          `NanoHost Sandbox object ${request.incarnationId} is absent from durable desired state.`
        );
      }
      const parsed = HostSandboxObjectSpecSchema.parse(request.spec);
      const revision = await upsertDesiredObject(
        targetId,
        {
          id: request.incarnationId,
          kind: 'sandbox',
          want: 'absent',
          spec: parsed,
        },
        metaPatch
      );
      return { targetId, objectId: request.incarnationId, revision };
    }
    if (durable.kind !== 'sandbox') {
      throw deps.createNotEnqueuedError(
        opLabel,
        request.deleteRequestId ?? request.incarnationId,
        `NanoHost object ${request.incarnationId} is not a Sandbox object.`
      );
    }
    // S6 (B16): Never regress want from `forget` to `absent`. Evaluate retained proof using the ONE
    // shared coverage predicate (incarnation, sandbox, originPhysicalEpoch, deleteRequestId).
    if (durable.want === 'forget') {
      if (
        doesRetainedExactStopCoverSandboxRequest(durable, {
          incarnationId: request.incarnationId,
          sandboxId: request.sandboxId,
          originPhysicalEpoch: request.originPhysicalEpoch,
          deleteRequestId: request.deleteRequestId,
        })
      ) {
        return {
          targetId,
          objectId: request.incarnationId,
          revision: durable.desiredRevision,
        };
      }
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox object ${request.incarnationId} is already forgotten without covering stop proof.`
      );
    }
    const revision = await advanceDesiredWant(targetId, request.incarnationId, 'absent', metaPatch);
    return { targetId, objectId: request.incarnationId, revision };
  }

  async function startSandboxObject(
    request: HostSandboxStartRequest
  ): Promise<Record<string, unknown>> {
    const admitted = await admitSandboxObject(request);
    const readiness = deps.readCurrentReadiness();
    const spec = request.spec;

    const status = await waitForObjectStatus(
      admitted.targetId,
      admitted.objectId,
      (observed) => {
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
    const readiness = deps.readCurrentReadiness();
    if (!readiness) {
      throw deps.createNotEnqueuedError(
        'bridge.open',
        request.incarnationId,
        'NanoHost is not ready for Sandbox bridge observation.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
    const durable = readDesiredObject(readiness.targetId, request.incarnationId);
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

  async function closeSandboxBridge(
    request: HostSandboxBridgeCloseRequest
  ): Promise<Record<string, unknown>> {
    const withdrawn = await withdrawSandboxObject({
      incarnationId: request.incarnationId,
      stopMode: 'live',
      bridgeCloseObligationRegistered: true,
      ...(request.deleteObligationRegistered ? { deleteObligationRegistered: true } : {}),
      operationLabel: 'bridge.close',
      authorize: request.authorize,
    });
    const status = await waitForObjectStatus(
      withdrawn.targetId,
      withdrawn.objectId,
      (observed) =>
        observed.phase === 'releasing' ||
        observed.phase === 'absent' ||
        observed.phase === 'failed' ||
        observed.phase === 'unknown',
      request.signal
    );
    if (status.phase === 'unknown') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox ${request.incarnationId} bridge close ended unknown.`
      );
    }
    return { sandboxId: request.sandboxId, state: 'closed' };
  }

  async function stopSandboxObject(
    request: HostSandboxStopRequest
  ): Promise<Record<string, unknown>> {
    // S6 (B16): Evaluate late Delete against already-retained exact_stop proof using the ONE shared
    // coverage predicate without Host contact or want regression.
    const existingTargetId = resolveTargetId();
    const existing = existingTargetId
      ? readDesiredObject(existingTargetId, request.incarnationId)
      : null;
    if (
      existing?.lastStatus &&
      doesRetainedExactStopCoverSandboxRequest(existing, {
        incarnationId: request.incarnationId,
        sandboxId: request.sandboxId,
        originPhysicalEpoch: request.originPhysicalEpoch,
        deleteRequestId: request.deleteRequestId,
      })
    ) {
      if (request.authorize) {
        await request.authorize();
      }
      return projectSandboxStopStatus(existing.lastStatus, request.originPhysicalEpoch);
    }
    const withdrawn = await withdrawSandboxObject({
      incarnationId: request.incarnationId,
      sandboxId: request.sandboxId,
      originPhysicalEpoch: request.originPhysicalEpoch,
      stopMode: 'live',
      idleDeleteReceiptRequired: request.idleDeleteReceiptRequired,
      deleteRequestId: request.deleteRequestId,
      operationLabel: request.operationLabel,
      authorize: request.authorize,
    });
    const status = await waitForObjectStatus(
      withdrawn.targetId,
      withdrawn.objectId,
      (observed) =>
        observed.phase === 'absent' || observed.phase === 'failed' || observed.phase === 'unknown',
      request.signal
    );
    return projectSandboxStopStatus(status, request.originPhysicalEpoch);
  }

  async function recoverSandboxObject(
    request: HostSandboxRecoveryRequest
  ): Promise<Record<string, unknown>> {
    const targetId = resolveTargetId();
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for Sandbox cleanup recovery.'
      );
    }
    const durable = readDesiredObject(targetId, request.incarnationId);
    if (!durable || durable.kind !== 'sandbox') {
      projectSandboxCleanupRecovery(durable, null, request);
    }
    const status = await waitForObjectStatus(
      targetId,
      request.incarnationId,
      (observed) => matchesSandboxCleanupRecoveryStatus(request.operation, observed),
      request.signal
    );
    const result = projectSandboxCleanupRecovery(durable, status, request);
    await request.consumeResult?.(result);
    return result;
  }

  async function admitStorageObject(
    request: HostStorageAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    const readiness = deps.readCurrentReadiness();
    const targetId = request.targetId ?? readiness?.targetId ?? deps.readFallbackTargetId();
    if (!targetId || (!readiness && (request.volumeTarget || request.retirementInspection))) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost object exchange has no ready physical Epoch.'
      );
    }
    const spec = HostStorageObjectSpecSchema.parse(request.spec);
    const expectedOp = request.operation === 'storage.inspect' ? 'inspect' : 'purge';
    if (spec.operation !== expectedOp) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        `Storage spec operation ${spec.operation} does not match ${request.operation}.`
      );
    }
    if (
      request.signal?.aborted ||
      (request.deliveryDeadlineUnixMs !== undefined && request.deliveryDeadlineUnixMs <= Date.now())
    ) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost storage operation allowance ended before admission.'
      );
    }
    request.authorize?.();
    const recheckAfter = request.beforeDelivery?.();
    const admission =
      readiness && deps.verifyStorageAdmission
        ? deps.verifyStorageAdmission({
            readiness,
            operation: request.operation,
            objectId: request.objectId,
            spec,
            retirementInspection: request.retirementInspection,
            volumeTarget: request.volumeTarget,
          })
        : undefined;
    if (typeof recheckAfter === 'function') recheckAfter();

    const metaPayload: Record<string, unknown> | null =
      request.retirementInspection || admission?.writerHold
        ? {
            ...(request.retirementInspection ? { retirementInspection: true } : {}),
            ...(admission?.writerHold ? { writerHold: admission.writerHold } : {}),
          }
        : null;
    const revision = await upsertDesiredObject(
      targetId,
      {
        id: request.objectId,
        kind: 'storage',
        want: 'run',
        spec,
      },
      metaPayload,
      undefined,
      readiness?.physicalEpoch ?? null
    );
    const record = readDesiredObject(targetId, request.objectId);
    return {
      targetId,
      objectId: request.objectId,
      revision,
      status: record?.lastStatus ?? null,
    };
  }

  function readStorageObjectStatus(
    objectId: string,
    targetId?: string
  ): StoredNanoHostDesiredObject | null {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = readDesiredObject(resolved, objectId);
    return record?.kind === 'storage' ? record : null;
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
    const admitted = await admitStorageObject(request);
    if (admitted.status) {
      if (admitted.status.phase === 'succeeded') {
        return sanitizeStorageObjectResult(request.spec.operation, admitted.status.result);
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
    const onExternalAbort = () => combinedController?.abort(request.signal?.reason);
    if (combinedController) {
      if (request.signal) {
        request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const remainingMs = Math.max(0, request.deliveryDeadlineUnixMs! - Date.now());
      deadlineTimer = setTimeout(() => combinedController.abort(), remainingMs);
      deadlineTimer.unref?.();
    }
    const effectiveSignal = combinedController?.signal ?? request.signal;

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
      if (status.phase === 'succeeded') {
        return sanitizeStorageObjectResult(request.spec.operation, status.result);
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
        throw new Error('NanoHost original effect allowance ended; outcome requires inspection.');
      }
      throw error;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (combinedController && request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async function admitTransferObject(
    request: HostTransferAdmitRequest
  ): Promise<HostObjectAdmitResult> {
    const entry = freezeExchangeEntry({
      explicitTargetId: request.targetId,
      deliveryDeadlineUnixMs: request.deliveryDeadlineUnixMs,
      signal: request.signal,
    });
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost object exchange has no ready physical Epoch.'
      );
    }
    const spec = HostTransferObjectSpecSchema.parse(request.spec);
    const expectedOp =
      request.operation === 'reference.import'
        ? 'import'
        : request.operation === 'file.export'
          ? 'export'
          : 'collect';
    if (spec.operation !== expectedOp) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        `Transfer spec operation ${spec.operation} does not match ${request.operation}.`
      );
    }
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    if (request.authorize) await request.authorize();
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    if (request.beforeDelivery) {
      const post = await request.beforeDelivery();
      if (typeof post === 'function') post();
    }
    assertFrozenEntryActive(entry, request.operation, request.objectId);
    if (request.importPayload || request.collectChecks) {
      ephemeralTransferStreams.set(request.objectId, {
        ...(request.importPayload ? { importPayload: request.importPayload } : {}),
        ...(request.collectChecks ? { collectChecks: request.collectChecks } : {}),
        ...(request.beforeDelivery ? { beforeDelivery: request.beforeDelivery } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    }
    try {
      const revision = await upsertDesiredObject(
        targetId,
        {
          id: request.objectId,
          kind: 'transfer',
          want: 'run',
          spec,
        },
        null,
        undefined,
        readiness?.physicalEpoch ?? null,
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      );
      const record = readDesiredObject(targetId, request.objectId);
      return {
        targetId,
        objectId: request.objectId,
        revision,
        status: record?.lastStatus ?? null,
      };
    } catch (error) {
      releaseEphemeralTransferStream(request.objectId);
      throw error;
    }
  }

  function readTransferObjectStatus(
    objectId: string,
    targetId?: string
  ): StoredNanoHostDesiredObject | null {
    const resolved = resolveTargetId(targetId);
    if (!resolved) return null;
    const record = readDesiredObject(resolved, objectId);
    return record?.kind === 'transfer' ? record : null;
  }

  async function withdrawTransferObject(objectId: string, targetId?: string): Promise<number> {
    releaseEphemeralTransferStream(objectId);
    const resolved = resolveTargetId(targetId);
    if (!resolved) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost target is unavailable for transfer object withdrawal.'
      );
    }
    const existing = readDesiredObject(resolved, objectId);
    if (!existing || existing.kind !== 'transfer') {
      throw new NanoHostObjectExchangeError(
        404,
        'nanohost_object_not_found',
        `Transfer object ${objectId} does not exist.`
      );
    }
    return advanceDesiredWant(resolved, objectId, 'absent');
  }

  function projectTransferSucceededResult(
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

  async function runTransferObject(
    request: HostTransferRunRequest
  ): Promise<Record<string, unknown>> {
    const admitted = await admitTransferObject(request);
    const existingRecord = readDesiredObject(admitted.targetId, admitted.objectId);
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

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const combinedController =
      request.deliveryDeadlineUnixMs !== undefined ? new AbortController() : undefined;
    const onExternalAbort = () => combinedController?.abort(request.signal?.reason);
    if (combinedController) {
      if (request.signal) {
        if (request.signal.aborted) combinedController.abort(request.signal.reason);
        else request.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const remainingMs = Math.max(0, request.deliveryDeadlineUnixMs! - Date.now());
      deadlineTimer = setTimeout(() => combinedController.abort(), remainingMs);
      deadlineTimer.unref?.();
    }
    const effectiveSignal = combinedController?.signal ?? request.signal;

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
      const settledRecord = readDesiredObject(admitted.targetId, admitted.objectId);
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
        503,
        'nanohost_object_unknown',
        `NanoHost transfer operation outcome is unknown (${status.phase}).`
      );
    } catch (error) {
      // Wait helper never withdraws the want on abort or wait failure; withdrawal is explicit (R4).
      if (effectiveSignal?.aborted) {
        throw new Error('NanoHost original effect allowance ended; outcome requires inspection.');
      }
      throw error;
    } finally {
      releaseEphemeralTransferStream(admitted.objectId);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (combinedController && request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  function createNodeDriver(targetId: string): HostObjectNodeDriver {
    return {
      nodeId: targetId,
      upsertDesiredObject: (object) => upsertDesiredObject(targetId, object),
      advanceDesiredWant: (objectId, want) => advanceDesiredWant(targetId, objectId, want),
      readDesiredSet: async () => readDesiredSet(targetId),
      readObjectStatus: async (objectId) =>
        readDesiredObject(targetId, objectId)?.lastStatus ?? null,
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
    readDesiredObjectAsync,
    readDesiredSet,
    readDesiredSetAsync,
    waitForObjectStatus,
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
    withdrawStorageObject,
    runStorageObject,
    admitTransferObject,
    readTransferObjectStatus,
    withdrawTransferObject,
    runTransferObject,
    createNodeDriver,
  };
}

function parseExecutionStepRefMeta(value: unknown): DurableExecutionStepRefMeta | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.executionId !== 'string' || typeof candidate.stepId !== 'string') {
    return null;
  }
  return { executionId: candidate.executionId, stepId: candidate.stepId };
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

function matchesSandboxCleanupRecoveryStatus(
  operation: HostSandboxRecoveryRequest['operation'],
  observed: HostObjectStatus
): boolean {
  return operation === 'bridge.close'
    ? observed.phase === 'releasing' ||
        observed.phase === 'absent' ||
        observed.phase === 'failed' ||
        observed.phase === 'unknown'
    : observed.phase === 'absent' || observed.phase === 'failed' || observed.phase === 'unknown';
}

/**
 * Projects a Sandbox cleanup recovery outcome from a durable desired-object record, its observed
 * Host status, and the recovery request, or throws the typed `409 recovery_required` /
 * `500 effect_failed` error.
 */
export function projectSandboxCleanupRecovery(
  durable: Pick<StoredNanoHostDesiredObject, 'kind'> | null | undefined,
  status: HostObjectStatus | null | undefined,
  request: Pick<
    HostSandboxRecoveryRequest,
    'incarnationId' | 'sandboxId' | 'operation' | 'originPhysicalEpoch'
  >
): Record<string, unknown> {
  if (!durable || durable.kind !== 'sandbox') {
    throw new NanoHostObjectExchangeError(
      409,
      'recovery_required',
      `NanoHost Sandbox recovery has no durable object record for ${request.incarnationId}.`
    );
  }
  if (!status || !matchesSandboxCleanupRecoveryStatus(request.operation, status)) {
    throw new NanoHostObjectExchangeError(
      409,
      'recovery_required',
      `NanoHost Sandbox ${request.operation} for ${request.incarnationId} has no settled recovery status.`
    );
  }
  return request.operation === 'bridge.close'
    ? { sandboxId: request.sandboxId, state: 'closed' }
    : projectSandboxStopStatus(status, request.originPhysicalEpoch);
}

function projectSandboxStopStatus(
  status: HostObjectStatus,
  originPhysicalEpoch: string
): Record<string, unknown> {
  if (status.phase === 'absent') {
    if (
      status.proof.kind === 'exact_stop' &&
      status.proof.originPhysicalEpoch === originPhysicalEpoch &&
      status.proof.observingPhysicalEpoch === originPhysicalEpoch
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
  if (status.phase === 'failed') {
    if (status.detail?.failureCode === 'effect_failed') {
      return { failureCode: 'effect_failed' };
    }
    throw new NanoHostObjectExchangeError(
      500,
      'effect_failed',
      `NanoHost Sandbox stop failed: ${status.cause}.`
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
