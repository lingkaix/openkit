import { addAbortListener } from 'node:events';
import { join } from 'node:path';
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
import type {
  CoreWriteClassifiedOutcome,
  CoreWriteOriginalKey,
  HostTenureBinding,
} from '../storage/core-write-ports.js';
import {
  type AbsoluteMonotonicDeadline,
  attachClassifiedWriteInputDigest,
  deadlineFromTimeoutMs,
  freezeEntry,
  freezePlainEntryValue,
  readClassifiedWriteInputDigest,
  remainingTimeMs,
} from '../storage/core-write-ports.js';
import {
  type ControlNanoHostDesiredObjectsInput,
  type ControlNanoHostDesiredObjectsResult,
  ControlNanoHostDesiredObjectsResultSchema,
  doesRetainedExactStopCoverSandboxRequest,
  type HostExternalDesiredWant,
  NanoHostDesiredObjectsRefusal,
  type StoredHostDesiredSyncCoordinates,
  type StoredNanoHostDesiredObject,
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

/**
 * Shared process-wide commit-notice bus keyed by `(dataRoot, targetId, objectId)` (Ruling 8 / RB12).
 * Holds ONLY wake callbacks — zero cached desired-object rows or answers.
 */
const sharedCommitWaiters = new Map<string, Set<() => void>>();

function sharedCommitNoticeKey(dataRoot: string, targetId: string, objectId: string): string {
  return `${dataRoot}\u0000${targetId}\u0000${objectId}`;
}

function subscribeSharedCommitNotice(
  dataRoot: string,
  targetId: string,
  objectId: string,
  onCommit: () => void
): () => void {
  const key = sharedCommitNoticeKey(dataRoot, targetId, objectId);
  let set = sharedCommitWaiters.get(key);
  if (!set) {
    set = new Set();
    sharedCommitWaiters.set(key, set);
  }
  set.add(onCommit);
  return () => {
    set?.delete(onCommit);
    if (set?.size === 0) sharedCommitWaiters.delete(key);
  };
}

function emitSharedCommitNotice(dataRoot: string, targetId: string, objectId: string): void {
  const callbacks = sharedCommitWaiters.get(sharedCommitNoticeKey(dataRoot, targetId, objectId));
  if (!callbacks) return;
  for (const notify of [...callbacks]) notify();
}

export { readClassifiedWriteInputDigest };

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
  readonly signal?: AbortSignal | undefined;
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
  readonly authorize?: (() => void | Promise<void>) | undefined;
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
  readonly authorize?: (() => void | Promise<void>) | undefined;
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
    readonly originalExecutionRef?: DurableExecutionStepRefMeta | undefined;
    /** True when Core `image-result` already committed inside `apply-sync` (S3/S8). */
    readonly coreSettled?: boolean | undefined;
    /** Exact Core acquisition decision digest emitted by committed `apply-sync` handoff (B-P5 / D30). */
    readonly acquisitionDecisionDigest?: string | undefined;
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
  }) =>
    | { readonly writerHold?: DurableStorageWriterHoldSnapshot | undefined }
    | Promise<{ readonly writerHold?: DurableStorageWriterHoldSnapshot | undefined }>;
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
  /** Committed projection cache updated exclusively from committed worker replies and off-Main reader snapshots (B-P5 / D30). */
  const committedRecordsByTarget = new Map<string, Map<string, StoredNanoHostDesiredObject>>();
  const committedRevisionByTarget = new Map<string, number>();
  const committedObjectsByTarget = new Map<string, readonly HostDesiredObject[]>();
  /** Waiters receive committed worker records directly with zero Main-thread SQLite reads (B-P5 / D30). */
  const waiters = new Map<string, Set<(record: StoredNanoHostDesiredObject) => void>>();
  /** Per-connection monotonic Sync cursor advancing on write-free heartbeats as well as Core writes (RB01 / Ruling 7). */
  const syncCursorByConnection = new WeakMap<
    object,
    {
      readonly physicalEpoch: string;
      readonly connectionGeneration: number;
      readonly lastAcceptedSeq: number;
      readonly lastSyncDigest: string;
      readonly lastReply: HostDesiredSet;
    }
  >();

  function committedStatusOf(
    record: StoredNanoHostDesiredObject | null | undefined
  ): HostObjectStatus | null {
    return record?.lastStatus ?? null;
  }

  function cacheCommittedRecord(record: StoredNanoHostDesiredObject): void {
    const frozenRecord = freezePlainEntryValue(record);
    let byId = committedRecordsByTarget.get(frozenRecord.targetId);
    if (!byId) {
      byId = new Map();
      committedRecordsByTarget.set(frozenRecord.targetId, byId);
    }
    byId.set(frozenRecord.objectId, frozenRecord);
    const prevRev = committedRevisionByTarget.get(frozenRecord.targetId) ?? 0;
    if (frozenRecord.desiredRevision > prevRev) {
      committedRevisionByTarget.set(frozenRecord.targetId, frozenRecord.desiredRevision);
    }
    const existingSet = committedObjectsByTarget.get(frozenRecord.targetId);
    if (existingSet) {
      const nextSet = existingSet.filter((obj) => obj.id !== frozenRecord.objectId);
      if (frozenRecord.forgottenAt === null) {
        nextSet.push({
          id: frozenRecord.objectId,
          kind: frozenRecord.kind,
          want: frozenRecord.want,
          spec: frozenRecord.spec,
        } as HostDesiredObject);
      }
      committedObjectsByTarget.set(frozenRecord.targetId, nextSet);
    }
  }

  function cacheCommittedSet(
    targetId: string,
    revision: number,
    objects: readonly HostDesiredObject[],
    records: readonly StoredNanoHostDesiredObject[]
  ): void {
    let byId = committedRecordsByTarget.get(targetId);
    if (!byId) {
      byId = new Map();
      committedRecordsByTarget.set(targetId, byId);
    }
    for (const record of records) {
      byId.set(record.objectId, freezePlainEntryValue(record));
    }
    committedRevisionByTarget.set(targetId, revision);
    committedObjectsByTarget.set(targetId, objects);
  }

  function cacheMutationResult(result: ControlNanoHostDesiredObjectsResult): void {
    switch (result.kind) {
      case 'upsert':
      case 'admit-sandbox-allocation':
        notifyWaiters(result.record.targetId, result.record);
        committedRevisionByTarget.set(result.record.targetId, result.revision);
        break;
      case 'advance-want':
        if (result.record) {
          notifyWaiters(result.record.targetId, result.record);
          committedRevisionByTarget.set(result.record.targetId, result.revision);
        }
        break;
      case 'apply-sync':
        if (result.records.length > 0) {
          cacheCommittedSet(
            result.records[0]!.targetId,
            result.revision,
            result.objects,
            result.records
          );
        }
        for (const update of result.observedUpdates) {
          cacheCommittedRecord(update.record);
          committedRevisionByTarget.set(update.record.targetId, result.revision);
        }
        break;
      case 'withdraw-core-sandbox-allocation':
        break;
    }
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

  const waiterKey = (targetId: string, objectId: string) => `${targetId}\u0000${objectId}`;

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
              : `withdraw:${mutation.object.id}:${mutation.object.want}:${sha256Hex(
                  canonicalJsonText({
                    spec: mutation.object.spec,
                    settlementMeta: mutation.settlementMeta ?? null,
                  })
                ).slice(0, 16)}`,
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
            `advance-want:${mutation.objectId}:${mutation.want}:${sha256Hex(
              canonicalJsonText(mutation.settlementMetaPatch ?? null)
            ).slice(0, 16)}`,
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

  function notifyWaiters(targetId: string, record: StoredNanoHostDesiredObject): void {
    const cloned = structuredClone(record);
    cacheCommittedRecord(cloned);
    const callbacks = waiters.get(waiterKey(targetId, cloned.objectId));
    if (callbacks) {
      for (const notify of [...callbacks]) notify(structuredClone(cloned));
    }
    const coreDb = deps.readCoreDb();
    if (coreDb) {
      emitSharedCommitNotice(coreDb.dataRoot, targetId, cloned.objectId);
    }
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
    const deadline = options?.deadline ?? deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS);
    const hasExplicitConnectionId = Boolean(effectiveReadiness?.connectionId);
    const tenure = buildHostTenureBinding(effectiveReadiness);
    const originalKey = options?.originalKey ?? buildMutationOriginalKey(mutation);
    const barrier = v2?.publicationBarrier ?? storage?.publicationBarrier;
    if (v2 && mutation.kind !== 'admit-sandbox-allocation') {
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
        const { result: submitted, inputDigest } = await v2.client.coreJournalClassified(
          v2.coreOpening.databaseKey,
          { kind: 'host-desired-objects' as const, mutation },
          {
            originalKey,
            expectedTenure: tenure,
            deadline,
            ...(options?.signal ? { signal: options.signal } : {}),
          }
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
          const parsed = ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(rawValue));
          cacheMutationResult(parsed);
          return parsed;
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
          attachClassifiedWriteInputDigest(classified, inputDigest);
          throw classified;
        }
        const classified = new NanoHostClassifiedWriteError(submitted.outcome);
        attachClassifiedWriteInputDigest(classified, inputDigest);
        throw classified;
      }
    }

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
      return (
        await client.coreJournal(
          database,
          { kind: 'host-desired-objects', mutation },
          {
            originalKey,
            expectedTenure: tenure,
            deadline,
            ...(options?.signal ? { signal: options.signal } : {}),
          }
        )
      ).result;
    });
    if (raw === null) {
      throw new NanoHostObjectExchangeError(
        500,
        'nanohost_object_protocol_fault',
        'Host desired-object mutation returned no result.'
      );
    }
    const parsed = ControlNanoHostDesiredObjectsResultSchema.parse(JSON.parse(raw));
    cacheMutationResult(parsed);
    return parsed;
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
    const cached = committedRecordsByTarget.get(targetId)?.get(objectId) ?? null;
    return cached ? structuredClone(cached) : null;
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
      if (observed.state === 'value') {
        if (observed.value) cacheCommittedRecord(observed.value);
        return observed.value ? structuredClone(observed.value) : null;
      }
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        `Core desired-object snapshot unavailable (${observed.state}).`
      );
    }
    return readDesiredObject(targetId, objectId);
  }

  async function readObjectBlobAsync(
    digest: string,
    signal?: AbortSignal
  ): Promise<{
    readonly digest: string;
    readonly byteLength: number;
    readonly body: Buffer;
  } | null> {
    const v2 = deps.readNativeStorage()?.v2;
    if (!v2) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'Off-Main Core blob reader is unavailable.'
      );
    }
    const observed = await v2.client.reader.readSnapshot(
      {
        commandClass: 'read',
        databaseKey: v2.coreOpening.databaseKey,
        expectedOpeningGeneration: v2.coreOpening.openingGeneration as never,
        queryName: 'nanohost.object-blob',
        params: { digest },
        deadline: deadlineFromTimeoutMs(EXCHANGE_WRITE_TIMEOUT_MS),
      },
      signal
    );
    if (observed.state === 'proved-absent') return null;
    if (observed.state === 'value') return observed.value;
    throw new NanoHostObjectExchangeError(
      503,
      'nanohost_object_storage_unavailable',
      `Core object-blob snapshot unavailable (${observed.state}).`
    );
  }

  function readDesiredSet(targetId: string): {
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  } {
    const revision = committedRevisionByTarget.get(targetId) ?? 0;
    const objects = committedObjectsByTarget.get(targetId);
    if (objects) {
      return { revision, objects };
    }
    const records = committedRecordsByTarget.get(targetId);
    if (!records) {
      return { revision, objects: [] };
    }
    const derived: HostDesiredObject[] = [];
    for (const record of records.values()) {
      if (record.forgottenAt !== null) continue;
      derived.push({
        id: record.objectId,
        kind: record.kind,
        want: record.want,
        spec: record.spec,
      } as HostDesiredObject);
    }
    return { revision, objects: derived };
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
        cacheCommittedSet(
          targetId,
          observed.value.revision,
          observed.value.objects,
          observed.value.records
        );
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
    const cached = readDesiredSet(targetId);
    const records = [...(committedRecordsByTarget.get(targetId)?.values() ?? [])];
    return {
      revision: cached.revision,
      objects: cached.objects,
      records,
      lastSync: null,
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
    if (want === 'run' && !effectiveReadiness?.connectionId) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host desired-object advance to run requires an authenticated live connection.'
      );
    }
    let normalizedPatch: Record<string, unknown> | null | undefined = settlementMetaPatch;
    if (settlementMetaPatch && typeof settlementMetaPatch === 'object') {
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(settlementMetaPatch)) {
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
    signal?: AbortSignal,
    onTerminalRecord?: (record: StoredNanoHostDesiredObject) => Error | null
  ): Promise<HostObjectStatus> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('NanoHost object wait aborted.');
    }
    // Ruling 8 / RB12: Never strand a durable waiter on a stale per-instance cached Run;
    // when the off-Main reader is available, ALWAYS read fresh committed state from Core.
    const initial = deps.readNativeStorage()?.v2
      ? await readDesiredObjectAsync(targetId, objectId, signal)
      : readDesiredObject(targetId, objectId);
    const initialStatus = committedStatusOf(initial);
    if (initial && initialStatus && predicate(initialStatus, initial)) {
      return structuredClone(initialStatus);
    }
    if (initial && onTerminalRecord) {
      const terminalErr = onTerminalRecord(initial);
      if (terminalErr) throw terminalErr;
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
      let settled = false;
      let abortCleanup: Disposable | undefined;
      let sharedUnsubscribe: (() => void) | undefined;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        set?.delete(onRecord);
        if (set?.size === 0) waiters.delete(key);
        sharedUnsubscribe?.();
        abortCleanup?.[Symbol.dispose]();
      };
      const onRecord = (record: StoredNanoHostDesiredObject) => {
        if (settled) return;
        const observed = committedStatusOf(record);
        if (observed && predicate(observed, record)) {
          cleanup();
          resolve(structuredClone(observed));
          return;
        }
        if (onTerminalRecord) {
          const terminalErr = onTerminalRecord(record);
          if (terminalErr) {
            cleanup();
            reject(terminalErr);
          }
        }
      };
      const reloadFromCore = () => {
        if (settled || !deps.readNativeStorage()?.v2) return;
        void readDesiredObjectAsync(targetId, objectId, signal).then(
          (loaded) => {
            if (loaded) onRecord(loaded);
          },
          () => {
            // Keep waiting for live Sync commits if off-Main snapshot read is temporarily unavailable.
          }
        );
      };
      const onAbort = () => {
        cleanup();
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : new Error('NanoHost object wait aborted.')
        );
      };
      set.add(onRecord);
      const coreDb = deps.readCoreDb();
      if (coreDb) {
        sharedUnsubscribe = subscribeSharedCommitNotice(
          coreDb.dataRoot,
          targetId,
          objectId,
          reloadFromCore
        );
      }
      if (signal) {
        abortCleanup = addAbortListener(signal, onAbort);
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      if (deps.readNativeStorage()?.v2) {
        reloadFromCore();
      } else {
        const recheck = readDesiredObject(targetId, objectId);
        if (recheck) onRecord(recheck);
      }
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
    const syncBodyDigest = sha256Hex(canonicalJsonText(inventory));

    // RB01 / Ruling 7: Enforce monotonic per-connection replay cursor even across write-free heartbeats.
    const existingCursor = syncCursorByConnection.get(physicalConnection);
    if (
      existingCursor &&
      existingCursor.physicalEpoch === readiness.physicalEpoch &&
      existingCursor.connectionGeneration === readiness.connectionGeneration
    ) {
      if (inventory.seq < existingCursor.lastAcceptedSeq) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_sync_invalid',
          `Host inventory seq ${inventory.seq} regressed behind accepted cursor ${existingCursor.lastAcceptedSeq}.`
        );
      }
      if (inventory.seq === existingCursor.lastAcceptedSeq) {
        if (syncBodyDigest !== existingCursor.lastSyncDigest) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_sync_invalid',
            `Host inventory seq ${inventory.seq} replay body conflicts with previously accepted Sync.`
          );
        }
        return structuredClone(existingCursor.lastReply);
      }
    }

    // B-P5 (D01 / B01 / B07 / D02 / D30): Core `apply-sync` ALWAYS commits first with the
    // unmodified authenticated inventory (zero pre-Sync SQLite reads, zero pre-Sync Native writes,
    // zero synthetic inventory rewriting). All cross-store handoffs run strictly from committed
    // `syncResult.pendingNativeHandoffs` (covering initial commits AND replays).
    if (tenure && barrier && !barrier.isOriginalConnectionCurrent(tenure)) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_object_session_mismatch',
        'Host connection tenure was revoked before object exchange.'
      );
    }
    const v2 = readiness.nativeStorage?.v2;
    if (v2) {
      const liveTarget = await v2.readNanoHostSnapshot(
        'nanohost.runtime-target',
        { targetId: readiness.targetId },
        exchangeDeadline
      );
      if (
        liveTarget.state === 'value' &&
        liveTarget.value !== null &&
        (!liveTarget.value.ready ||
          liveTarget.value.identityId !== readiness.identityId ||
          liveTarget.value.deploymentId !== readiness.deploymentId ||
          liveTarget.value.connectionGeneration !== readiness.connectionGeneration ||
          liveTarget.value.physicalEpoch !== readiness.physicalEpoch ||
          liveTarget.value.receiptStoreId !== readiness.receiptStoreId)
      ) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'Host inventory session does not match the current authoritative readiness.'
        );
      }
    }

    const syncResult = await (async () => {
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
    })().catch((error) => {
      syncCursorByConnection.delete(physicalConnection);
      return translateRefusal(error);
    });

    let finalRevision = syncResult.revision;
    let finalObjects = syncResult.objects;
    const recordById = new Map<string, StoredNanoHostDesiredObject>();
    for (const record of syncResult.records) {
      recordById.set(record.objectId, structuredClone(record));
    }
    for (const update of syncResult.observedUpdates) {
      recordById.set(update.record.objectId, structuredClone(update.record));
    }
    const notifiedRecordsById = new Map<string, StoredNanoHostDesiredObject>();
    for (const update of syncResult.observedUpdates) {
      await runBuiltinStatusObserver(
        structuredClone(update.record),
        structuredClone(update.status),
        readiness,
        observedAt,
        physicalConnection
      );
      notifiedRecordsById.set(update.record.objectId, structuredClone(update.record));
    }

    const completeOutboxHandoff = async (handoffInput: {
      readonly targetId: string;
      readonly objectId: string;
      readonly handoffKind: 'image-prepared' | 'sandbox-runtime';
      readonly observedAt: string;
    }) => {
      const storage = readiness.nativeStorage ?? deps.readNativeStorage();
      const v2 = storage?.v2;
      const rawValue = v2
        ? await (v2.client.reconciler.pumpNativeHandoffOutbox?.({
            databaseKey: v2.coreOpening.databaseKey,
            targetId: handoffInput.targetId,
            objectId: handoffInput.objectId,
            handoffKind: handoffInput.handoffKind,
            observedAt: handoffInput.observedAt,
          }) ?? Promise.resolve(null))
        : await (async () => {
            const serverRoot = join(coreDb.dataRoot, 'server');
            const path = join(serverRoot, 'db', 'core.sqlite');
            const database = `core:${path}`;
            const client = getControlStoreWorkerClient();
            return client.runOperation(async () => {
              await client.open({
                database,
                path,
                create: false,
                dataRoot: coreDb.dataRoot,
                productOwner: { kind: 'server' },
              });
              return client.reconciler.pumpNativeHandoffOutbox({
                databaseKey: database,
                targetId: handoffInput.targetId,
                objectId: handoffInput.objectId,
                handoffKind: handoffInput.handoffKind,
                observedAt: handoffInput.observedAt,
              });
            });
          })();
      if (rawValue === null) {
        return;
      }
      const completed = JSON.parse(rawValue) as {
        readonly revision: number;
        readonly record: StoredNanoHostDesiredObject;
        readonly objects?: readonly HostDesiredObject[];
      };
      notifyWaiters(completed.record.targetId, completed.record);
      committedRevisionByTarget.set(completed.record.targetId, completed.revision);
      if (completed.objects) {
        committedObjectsByTarget.set(completed.record.targetId, completed.objects);
      }
      finalRevision = completed.revision;
      if (completed.objects) {
        finalObjects = [...completed.objects];
      }
      recordById.set(completed.record.objectId, completed.record);
      notifiedRecordsById.set(completed.record.objectId, completed.record);
    };

    // B-P5 / R8 / SUP-W1-OUTBOX-SEAL-1214: Drain pending outbox rows strictly via the sealed internal pump
    // carrying only `(targetId, objectId, handoffKind, observedAt)`; Core verifies all Native/Core facts in-tx.
    for (const handoff of syncResult.pendingNativeHandoffs ?? []) {
      const record =
        recordById.get(handoff.objectId) ?? readDesiredObject(readiness.targetId, handoff.objectId);
      if (!record) continue;
      if (handoff.handoffKind === 'image-prepared' && record.kind === 'image') {
        if (deps.settlePreparedImage) {
          const meta = parseImageSettlementMeta(record.settlementMeta);
          if (meta) {
            const outcome =
              handoff.resultDigest === 'failure:effect_failed'
                ? { kind: 'failure' as const, failureCode: 'effect_failed' as const }
                : {
                    kind: 'success' as const,
                    imageDigest: requireSha256Field(handoff.resultDigest, 'image digest'),
                  };
            const originalExecutionRef = parseExecutionStepRefMeta(
              record.settlementMeta?.originalExecutionRef
            );
            await deps.settlePreparedImage({
              objectId: record.objectId,
              meta,
              outcome,
              readiness,
              ...(originalExecutionRef ? { originalExecutionRef } : {}),
              coreSettled: true,
              ...(handoff.acquisitionDecisionDigest !== undefined
                ? { acquisitionDecisionDigest: handoff.acquisitionDecisionDigest }
                : {}),
            });
          }
        }
        await completeOutboxHandoff({
          targetId: readiness.targetId,
          objectId: handoff.objectId,
          handoffKind: 'image-prepared',
          observedAt,
        }).catch((error) => translateRefusal(error));
      } else if (handoff.handoffKind === 'sandbox-runtime' && record.kind === 'sandbox') {
        const parsedSpec = HostSandboxObjectSpecSchema.safeParse(record.spec);
        const status = committedStatusOf(record);
        if (
          parsedSpec.success &&
          status?.kind === 'sandbox' &&
          status.phase === 'absent' &&
          status.proof.kind === 'exact_stop'
        ) {
          if (deps.settleSandboxStopReceipt) {
            const idleDeleteReceiptRequired =
              record.settlementMeta?.idleDeleteReceiptRequired === true ? true : undefined;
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
            if (accepted) {
              await completeOutboxHandoff({
                targetId: readiness.targetId,
                objectId: handoff.objectId,
                handoffKind: 'sandbox-runtime',
                observedAt,
              }).catch((error) => translateRefusal(error));
            }
          } else {
            await completeOutboxHandoff({
              targetId: readiness.targetId,
              objectId: handoff.objectId,
              handoffKind: 'sandbox-runtime',
              observedAt,
            }).catch((error) => translateRefusal(error));
          }
        }
      }
    }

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

    for (const record of notifiedRecordsById.values()) {
      notifyWaiters(readiness.targetId, structuredClone(record));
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
    syncCursorByConnection.set(physicalConnection, {
      physicalEpoch: readiness.physicalEpoch,
      connectionGeneration: readiness.connectionGeneration,
      lastAcceptedSeq: inventory.seq,
      lastSyncDigest: syncBodyDigest,
      lastReply: structuredClone(desired),
    });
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
    const durable = await readDesiredObjectAsync(readiness.targetId, objectId, request.signal);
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
    const durable = await readDesiredObjectAsync(readiness.targetId, objectId, request.signal);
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
    const durable = await readDesiredObjectAsync(readiness.targetId, objectId, request.signal);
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
    const exportBarrier =
      readiness.nativeStorage?.v2?.publicationBarrier ??
      readiness.nativeStorage?.publicationBarrier;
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
    const durable = await readDesiredObjectAsync(readiness.targetId, objectId, request.signal);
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
    const durable = await readDesiredObjectAsync(readiness.targetId, objectId, request.signal);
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
    const collectBarrier =
      readiness.nativeStorage?.v2?.publicationBarrier ??
      readiness.nativeStorage?.publicationBarrier;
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
            authorize: rawRequest.imageExecution.authorize.bind(rawRequest.imageExecution),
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
      ...(rawRequest.authorize !== undefined ? { authorize: rawRequest.authorize } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    const entry = freezeExchangeEntry({ explicitTargetId: request.targetId, signal });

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
          ? await readDesiredObjectAsync(targetId, request.objectId, entry.signal)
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
    try {
      // Production `admitCoreImageJournal` commits both `control_execution_steps` and
      // `host_desired_objects` atomically in one `core.sqlite` transaction; never perform a
      // second repair upsert if the committed desired row is missing (W1-U2 A3).
      if (journal?.desiredCommitted) {
        const committed = await readDesiredObjectAsync(targetId, request.objectId, entry.signal);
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
        undefined,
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
        status: committedStatusOf(record),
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
      }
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
    request = freezeEntry(request);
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
    const durable = await readDesiredObjectAsync(targetId, request.objectId, request.signal);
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
    const authorize = rawRequest.authorize;
    const spec = HostSandboxObjectSpecSchema.parse(frozenInput.spec);
    deps.validateSandboxSpec?.(spec);
    const entry = freezeExchangeEntry({ explicitTargetId: frozenInput.targetId, signal });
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
    if (authorize) {
      await authorize();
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
          observedAt: now(),
        },
        {
          readiness: entry.readiness,
          readinessFrozen: true,
          deadline: entry.deadline,
          signal: entry.signal,
        }
      ).catch((error) => translateRefusal(error));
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
      if (
        error instanceof NanoHostObjectExchangeError &&
        (error.status === 503 ||
          error.code === 'sandbox_allocation_authority_closed' ||
          error.message.includes('Sandbox allocation authority'))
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
    const authorize = rawRequest.authorize;
    const signal = rawRequest.signal;
    const entry =
      preFrozenEntry ?? freezeExchangeEntry({ explicitTargetId: frozen.targetId, signal });
    const targetId = entry.targetId;
    const opLabel = frozen.operationLabel;
    const opId = frozen.deleteRequestId ?? frozen.incarnationId;
    if (!targetId) {
      throw deps.createNotEnqueuedError(
        opLabel,
        opId,
        'NanoHost is not ready for Sandbox withdrawal.'
      );
    }
    assertFrozenEntryActive(entry, opLabel, opId);
    if (authorize) {
      await authorize();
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
    const durable = await readDesiredObjectAsync(targetId, frozen.incarnationId, entry.signal);
    assertFrozenEntryActive(entry, opLabel, opId);
    if (!durable) {
      if (!frozen.spec) {
        throw deps.createNotEnqueuedError(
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
      throw deps.createNotEnqueuedError(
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
    const revision = await advanceDesiredWant(targetId, frozen.incarnationId, 'absent', metaPatch, {
      readiness: entry.readiness,
      readinessFrozen: true,
      deadline: entry.deadline,
      signal: entry.signal,
    });
    return { targetId, objectId: frozen.incarnationId, revision };
  }

  async function startSandboxObject(
    request: HostSandboxStartRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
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
    request = freezeEntry(request);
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
    const durable = await readDesiredObjectAsync(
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

  async function closeSandboxBridge(
    request: HostSandboxBridgeCloseRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const withdrawn = await withdrawSandboxObject({
      incarnationId: request.incarnationId,
      stopMode: 'live',
      bridgeCloseObligationRegistered: true,
      ...(request.deleteObligationRegistered ? { deleteObligationRegistered: true } : {}),
      operationLabel: 'bridge.close',
      authorize: request.authorize,
      signal: request.signal,
    });
    const status = await waitForObjectStatus(
      withdrawn.targetId,
      withdrawn.objectId,
      (observed) =>
        observed.phase === 'releasing' ||
        observed.phase === 'absent' ||
        (observed.phase === 'failed' &&
          observed.kind === 'sandbox' &&
          observed.residue === 'none') ||
        observed.phase === 'unknown',
      request.signal
    );
    if (
      status.phase === 'unknown' ||
      (status.phase === 'failed' && status.kind === 'sandbox' && status.residue !== 'none')
    ) {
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
      deleteRequestId: rawRequest.deleteRequestId,
      originPhysicalEpoch: rawRequest.originPhysicalEpoch,
      ...(rawRequest.operationLabel !== undefined
        ? { operationLabel: rawRequest.operationLabel }
        : {}),
      idleDeleteReceiptRequired: Boolean(rawRequest.idleDeleteReceiptRequired),
    });
    const authorize = rawRequest.authorize;
    const signal = rawRequest.signal;
    // WB4 / DB23: Freeze original Ready tenure synchronously BEFORE awaiting retained-proof snapshot read
    // so a delayed stop never adopts a successor Ready connection.
    const entry = freezeExchangeEntry({ signal });
    const stopOpLabel = frozen.operationLabel ?? 'sandbox.stop';
    // S6 (B16 / D27): Evaluate late live Delete against already-retained exact_stop proof using
    // the ONE shared coverage predicate without Host contact or want regression.
    // An idle Delete (`idleDeleteReceiptRequired === true`) MUST NOT bypass occurrence verification.
    const existingTargetId = entry.targetId;
    const existing =
      existingTargetId && !frozen.idleDeleteReceiptRequired
        ? await readDesiredObjectAsync(existingTargetId, frozen.incarnationId, signal)
        : null;
    const existingStatus = committedStatusOf(existing);
    if (
      existing &&
      !frozen.idleDeleteReceiptRequired &&
      doesRetainedExactStopCoverSandboxRequest(existing, {
        incarnationId: frozen.incarnationId,
        sandboxId: frozen.sandboxId,
        originPhysicalEpoch: frozen.originPhysicalEpoch,
        deleteRequestId: frozen.deleteRequestId,
      })
    ) {
      if (authorize) {
        await authorize();
      }
      // RB14: Use lastStatus when absent/exact_stop, or retainedExactStopProof when lastStatus is locked to failed.
      const stopStatus: HostObjectStatus =
        existingStatus?.kind === 'sandbox' &&
        existingStatus.phase === 'absent' &&
        existingStatus.proof.kind === 'exact_stop'
          ? existingStatus
          : ({
              id: existing.objectId,
              kind: 'sandbox',
              phase: 'absent',
              proof: existing.settlementMeta!.retainedExactStopProof,
            } as HostObjectStatus);
      return projectSandboxStopStatus(
        stopStatus,
        frozen.originPhysicalEpoch,
        frozen.incarnationId,
        frozen.sandboxId
      );
    }
    assertFrozenEntryActive(entry, stopOpLabel, frozen.deleteRequestId);
    const withdrawn = await withdrawSandboxObject(
      {
        incarnationId: frozen.incarnationId,
        sandboxId: frozen.sandboxId,
        originPhysicalEpoch: frozen.originPhysicalEpoch,
        stopMode: 'live',
        ...(frozen.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true as const } : {}),
        deleteRequestId: frozen.deleteRequestId,
        operationLabel: frozen.operationLabel,
        authorize,
        signal,
      },
      entry
    );
    const status = await waitForObjectStatus(
      withdrawn.targetId,
      withdrawn.objectId,
      (observed) =>
        observed.phase === 'absent' || observed.phase === 'failed' || observed.phase === 'unknown',
      signal
    );
    return projectSandboxStopStatus(
      status,
      frozen.originPhysicalEpoch,
      frozen.incarnationId,
      frozen.sandboxId
    );
  }

  async function recoverSandboxObject(
    request: HostSandboxRecoveryRequest
  ): Promise<Record<string, unknown>> {
    request = freezeEntry(request);
    const targetId = resolveTargetId();
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for Sandbox cleanup recovery.'
      );
    }
    const durable = await readDesiredObjectAsync(targetId, request.incarnationId, request.signal);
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
    const authorize = rawRequest.authorize;
    const beforeDelivery = rawRequest.beforeDelivery;
    const entry = freezeExchangeEntry({
      explicitTargetId: frozen.targetId,
      deliveryDeadlineUnixMs: frozen.deliveryDeadlineUnixMs,
      signal,
    });
    const readiness = entry.readiness;
    const targetId = entry.targetId;
    if (!targetId || (!readiness && (frozen.volumeTarget || frozen.retirementInspection))) {
      throw deps.createNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        'NanoHost object exchange has no ready physical Epoch.'
      );
    }
    const spec = HostStorageObjectSpecSchema.parse(frozen.spec);
    const expectedOp = frozen.operation === 'storage.inspect' ? 'inspect' : 'purge';
    if (spec.operation !== expectedOp) {
      throw deps.createNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        `Storage spec operation ${spec.operation} does not match ${frozen.operation}.`
      );
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (authorize) {
      await authorize();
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
    if (typeof recheckAfter === 'function') recheckAfter();
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);

    // R3 / RB22: No Main-side pre-read short-circuit — every live Storage admission enters the
    // worker transaction so live connection tenure and receipt conflicts decide atomically.
    const metaPayload: Record<string, unknown> | null =
      frozen.retirementInspection || admission?.writerHold
        ? {
            ...(frozen.retirementInspection ? { retirementInspection: true } : {}),
            ...(admission?.writerHold ? { writerHold: admission.writerHold } : {}),
          }
        : null;
    const revision = await upsertDesiredObject(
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
    const record = readDesiredObject(targetId, frozen.objectId);
    return {
      targetId,
      objectId: frozen.objectId,
      revision,
      status: committedStatusOf(record),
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
    request = freezeEntry(request);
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
    rawRequest: HostTransferAdmitRequest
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
    const authorize = rawRequest.authorize;
    const beforeDelivery = rawRequest.beforeDelivery;
    const importPayload = rawRequest.importPayload;
    const collectChecks = rawRequest.collectChecks;
    const entry = freezeExchangeEntry({
      explicitTargetId: frozen.targetId,
      deliveryDeadlineUnixMs: frozen.deliveryDeadlineUnixMs,
      signal,
    });
    const targetId = entry.targetId;
    if (!targetId) {
      throw deps.createNotEnqueuedError(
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
      throw deps.createNotEnqueuedError(
        frozen.operation,
        frozen.objectId,
        `Transfer spec operation ${spec.operation} does not match ${frozen.operation}.`
      );
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (authorize) await authorize();
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (beforeDelivery) {
      const post = await beforeDelivery();
      if (typeof post === 'function') post();
    }
    assertFrozenEntryActive(entry, frozen.operation, frozen.objectId);
    if (importPayload || collectChecks) {
      ephemeralTransferStreams.set(frozen.objectId, {
        ...(importPayload ? { importPayload } : {}),
        ...(collectChecks ? { collectChecks } : {}),
        ...(beforeDelivery ? { beforeDelivery } : {}),
        ...(signal ? { signal } : {}),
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
      const record = readDesiredObject(targetId, frozen.objectId);
      return {
        targetId,
        objectId: frozen.objectId,
        revision,
        status: committedStatusOf(record),
      };
    } catch (error) {
      releaseEphemeralTransferStream(frozen.objectId);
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
    const existing = await readDesiredObjectAsync(resolved, objectId);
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
    request = freezeEntry(request);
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
      readDesiredSet: async () => readDesiredSetAsync(targetId),
      readObjectStatus: async (objectId) =>
        committedStatusOf(await readDesiredObjectAsync(targetId, objectId)),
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
    : projectSandboxStopStatus(
        status,
        request.originPhysicalEpoch,
        request.incarnationId,
        request.sandboxId
      );
}

function projectSandboxStopStatus(
  status: HostObjectStatus,
  originPhysicalEpoch: string,
  expectedIncarnationId?: string,
  expectedSandboxId?: string
): Record<string, unknown> {
  if (status.phase === 'absent') {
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
