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
  type HostObjectWant,
  type HostSandboxObjectSpec,
  HostSandboxObjectSpecSchema,
  type HostStorageObjectSpec,
  HostStorageObjectSpecSchema,
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import {
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  type StoredNanoHostDesiredObject,
} from '../storage/nanohost-desired-objects-native.js';
import type {
  AdmittedNanoHostTransportStorage,
  RetirementInspectionIntent,
} from '../storage/nanohost-transport-owner.js';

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
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly nativeStorage?: AdmittedNanoHostTransportStorage | undefined;
}

/** Immutable Dockerfile bytes retained in Core memory for an active image.build object. */
export interface NanoHostObjectBuildInput {
  readonly objectId: string;
  readonly body: Buffer;
  readonly byteLength: number;
  readonly sha256: string;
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

/** High-level request to execute one image operation as a durable desired object. */
export interface HostImageObjectRequest {
  readonly objectId: string;
  readonly operation: 'image.acquire' | 'image.build' | 'image.inspect';
  readonly spec: HostImageObjectSpec;
  /** Raw UTF-8 Dockerfile bytes for image.build (served on the byte route, never in snapshots). */
  readonly dockerfileBody?: Buffer | undefined;
  readonly settlementMeta?: HostImageSettlementMeta | undefined;
  /** Authenticated provenance for administrative image.acquire Core journal admission. */
  readonly imageExecution?: HostImageExecutionContext | undefined;
  /** Optional live authority recheck before durable object admission. */
  readonly authorize?: (() => void | Promise<void>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Recovery request for a previously admitted prepared image object (R10). */
export interface HostImageRecoveryRequest {
  readonly objectId: string;
  readonly operation: 'image.acquire' | 'image.build';
  readonly settlementMeta: HostImageSettlementMeta;
  readonly signal?: AbortSignal | undefined;
}

/** Request to start one standing Sandbox incarnation object (Create + Worker Shim bridge). */
export interface HostSandboxStartRequest {
  readonly spec: HostSandboxObjectSpec;
  readonly authorize?: (() => void | Promise<void>) | undefined;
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

/** Storage operation (`storage.inspect` or `storage.purge`) executed over durable storage objects. */
export interface HostStorageRunRequest {
  readonly objectId: string;
  readonly operation: 'storage.inspect' | 'storage.purge';
  readonly spec: HostStorageObjectSpec;
  readonly authorize?: (() => void) | undefined;
  readonly beforeDelivery?: (() => void | (() => void)) | undefined;
  readonly retirementInspection?: RetirementInspectionIntent | undefined;
  readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  readonly deliveryDeadlineUnixMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Domain status observer registered by each kind owner (image, sandbox, storage, transfer). */
export type HostObjectStatusConsumer = (
  record: StoredNanoHostDesiredObject,
  status: HostObjectStatus,
  readiness: NanoHostExchangeReadiness,
  observedAt: string,
  physicalConnection: object
) => Promise<{ readonly markSettledAndForget?: boolean } | void>;

/** Dependencies injected into the object exchange engine from Hosts/Execution composition. */
export interface CreateNanoHostObjectExchangeInput {
  readonly requireExchangeReadiness: (physicalConnection: object) => NanoHostExchangeReadiness;
  readonly readCurrentReadiness: () => NanoHostExchangeReadiness | null;
  readonly readFallbackTargetId: () => string | null;
  readonly readNativeStorage: () => AdmittedNanoHostTransportStorage | undefined;
  /** Sole H1 lease renewal callback, invoked ONLY on accepted healthy Sync snapshots (R2). */
  readonly onHealthySync: (readiness: NanoHostExchangeReadiness, observedAt: string) => void;
  /** Verifies deciding storage is configured before admitting prepared image work. */
  readonly requireImageDecidingStorage?: () => void;
  /** Admits Core execution journal intent (`core-image-acquire/v1`) before desired-object upsert. */
  readonly admitCoreImageJournal?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly objectId: string;
    readonly imageReference: string;
    readonly imageExecution: HostImageExecutionContext;
    readonly settlementMeta: HostImageSettlementMeta;
  }) => Promise<{
    readonly originalExecution: unknown;
    readonly abandon: (accepted: boolean) => Promise<void>;
  }>;
  /** Reads an already-durable prepared image settlement from worker_image_settlements. */
  readonly readSettledPreparedImage: (
    requestId: string,
    meta: HostImageSettlementMeta
  ) => Promise<{ readonly digest: string } | null>;
  /** Durably settles a prepared image outcome (Core journal + worker_image_settlements). */
  readonly settlePreparedImage: (input: {
    readonly objectId: string;
    readonly meta: HostImageSettlementMeta;
    readonly outcome:
      | { readonly kind: 'success'; readonly imageDigest: string }
      | { readonly kind: 'failure'; readonly failureCode: 'effect_failed' };
    readonly readiness: NanoHostExchangeReadiness;
    readonly originalExecution?: unknown;
  }) => Promise<void>;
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
  /** Validates pre-admission pins (`volumeTarget`, `retirementInspection`) and captures held writers. */
  readonly verifyStorageAdmission?: (input: {
    readonly readiness: NanoHostExchangeReadiness;
    readonly operation: 'storage.inspect' | 'storage.purge';
    readonly objectId: string;
    readonly spec: HostStorageObjectSpec;
    readonly retirementInspection?: RetirementInspectionIntent | undefined;
    readonly volumeTarget?: HostStorageVolumeTarget | undefined;
  }) => { readonly settleWriterHold?: ((result: unknown) => Promise<void>) | undefined };
  /** Durably records a `retirement-inspection-result` receipt before forgetting the storage object. */
  readonly settleRetirementInspection?: (input: {
    readonly physicalConnection: object;
    readonly readiness: NanoHostExchangeReadiness;
    readonly requestId: string;
    readonly result: Record<string, unknown>;
    readonly required: boolean;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<boolean>;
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
  /** Registers a domain consumer invoked idempotently when statuses for `kind` arrive. */
  registerStatusConsumer(kind: HostDesiredObject['kind'], consumer: HostObjectStatusConsumer): void;
  /** Durably inserts or monotonically advances one desired object in SQLite (R4). */
  upsertDesiredObject(
    targetId: string,
    object: HostDesiredObject,
    settlementMeta?: Record<string, unknown> | null
  ): Promise<number>;
  /** Monotonically advances an existing object's want (run -> absent -> forget). */
  advanceDesiredWant(
    targetId: string,
    objectId: string,
    want: HostObjectWant,
    settledAt?: string
  ): Promise<number>;
  /** Reads one durable desired object record from SQLite. */
  readDesiredObject(targetId: string, objectId: string): StoredNanoHostDesiredObject | null;
  /** Reads the complete durable active desired set from SQLite. */
  readDesiredSet(targetId: string): {
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  };
  /** Awaits a matching status for an object ID, reading SQLite immediately and on each Sync. */
  waitForObjectStatus(
    targetId: string,
    objectId: string,
    predicate: (status: HostObjectStatus, record: StoredNanoHostDesiredObject) => boolean,
    signal?: AbortSignal
  ): Promise<HostObjectStatus>;
  /** Executes one image operation (acquire, build, inspect) end to end over image objects. */
  runImageObject(request: HostImageObjectRequest): Promise<Record<string, unknown>>;
  /** Recovers a previously admitted prepared image operation without replaying it (R10). */
  recoverImageObject(request: HostImageRecoveryRequest): Promise<Record<string, unknown>>;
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
  /** Executes one storage operation (`storage.inspect` or `storage.purge`) over storage objects. */
  runStorageObject(request: HostStorageRunRequest): Promise<Record<string, unknown>>;
  /** Returns a backend-neutral node driver backed by this exchange store (R11). */
  createNodeDriver(targetId: string): HostObjectNodeDriver;
}

/** Creates Core's durable desired-object exchange engine. */
export function createNanoHostObjectExchange(
  deps: CreateNanoHostObjectExchangeInput
): NanoHostObjectExchange {
  const now = deps.now ?? (() => new Date().toISOString());
  const consumers = new Map<HostDesiredObject['kind'], HostObjectStatusConsumer[]>();
  const waiters = new Map<string, Set<() => void>>();
  /** Ephemeral byte cache for active image.build objects (verified against durable dockerfileDigest). */
  const buildInputs = new Map<string, NanoHostObjectBuildInput>();
  /** Live Core execution step references for administrative image.acquire objects. */
  const imageOriginalExecutions = new Map<string, unknown>();
  /** Tracks live stop waiters so the durable status consumer distinguishes live vs result-only stops. */
  const liveSandboxStopWaiters = new Set<string>();
  /** Tracks live storage runs (retirement inspection & writer-hold settlement) across Sync arrival. */
  const liveStorageRuns = new Map<
    string,
    {
      readonly retirementInspection?: RetirementInspectionIntent | undefined;
      readonly settleWriterHold?: ((result: unknown) => Promise<void>) | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  >();

  const waiterKey = (targetId: string, objectId: string) => `${targetId}\u0000${objectId}`;
  /** Serializes desired-object writes against the single-writer NanoHost SQLite scope. */
  let mutationChain: Promise<unknown> = Promise.resolve();
  function runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = mutationChain.then(fn, fn);
    mutationChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  function wakeWaiters(targetId: string, objectId: string): void {
    const callbacks = waiters.get(waiterKey(targetId, objectId));
    if (!callbacks) return;
    for (const wake of [...callbacks]) wake();
  }

  function requireStorage(
    readiness?: NanoHostExchangeReadiness | null
  ): AdmittedNanoHostTransportStorage {
    const storage = readiness?.nativeStorage ?? deps.readNativeStorage();
    if (!storage?.owner.desiredObjects) {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost durable desired-object storage is unavailable.'
      );
    }
    return storage;
  }

  function translateRefusal(error: unknown): never {
    if (error instanceof NanoHostDesiredObjectsRefusal) {
      throw new NanoHostObjectExchangeError(error.status, error.code, error.message);
    }
    throw error;
  }

  function readDesiredObject(
    targetId: string,
    objectId: string
  ): StoredNanoHostDesiredObject | null {
    const storage = deps.readNativeStorage();
    if (!storage) return null;
    const result = storage.owner.read((sqlite) =>
      readNanoHostDesiredObject(sqlite, targetId, objectId)
    );
    return result.state === 'ready' ? result.value : null;
  }

  function readDesiredSet(targetId: string): {
    readonly revision: number;
    readonly objects: readonly HostDesiredObject[];
  } {
    const storage = requireStorage();
    const result = storage.owner.read((sqlite) => readNanoHostDesiredSet(sqlite, targetId));
    if (result.state !== 'ready') {
      throw new NanoHostObjectExchangeError(
        503,
        'nanohost_object_storage_unavailable',
        'NanoHost durable desired-object storage is unavailable.'
      );
    }
    return { revision: result.value.revision, objects: result.value.objects };
  }

  async function upsertDesiredObject(
    targetId: string,
    object: HostDesiredObject,
    settlementMeta: Record<string, unknown> | null = null
  ): Promise<number> {
    const storage = requireStorage();
    try {
      const result = await runSerializedMutation(() =>
        storage.owner.desiredObjects!.mutate({
          kind: 'upsert',
          targetId,
          object,
          settlementMeta,
          observedAt: now(),
        })
      );
      return result.revision;
    } catch (error) {
      translateRefusal(error);
    }
  }

  async function advanceDesiredWant(
    targetId: string,
    objectId: string,
    want: HostObjectWant,
    settledAt?: string
  ): Promise<number> {
    const storage = requireStorage();
    try {
      const result = await runSerializedMutation(() =>
        storage.owner.desiredObjects!.mutate({
          kind: 'advance-want',
          targetId,
          objectId,
          want,
          ...(settledAt ? { settledAt } : {}),
          observedAt: now(),
        })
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

  // Built-in durable image status consumer: settles worker_image_settlements + Core journal
  // idempotently by object ID before advancing want -> forget (R4, compare.md Smallest first unit).
  registerStatusConsumer('image', async (record, status, readiness) => {
    if (
      status.phase !== 'succeeded' &&
      status.phase !== 'failed' &&
      status.phase !== 'unknown' &&
      status.phase !== 'absent'
    ) {
      return;
    }
    if (status.phase === 'succeeded' || status.phase === 'failed') {
      const meta = parseImageSettlementMeta(record.settlementMeta);
      if (meta && record.settledAt === null) {
        const outcome =
          status.phase === 'succeeded'
            ? {
                kind: 'success' as const,
                imageDigest: requireSha256Field(status.result.digest, 'image digest'),
              }
            : { kind: 'failure' as const, failureCode: 'effect_failed' as const };
        await deps.settlePreparedImage({
          objectId: record.objectId,
          meta,
          outcome,
          readiness,
          ...(imageOriginalExecutions.has(record.objectId)
            ? { originalExecution: imageOriginalExecutions.get(record.objectId) }
            : {}),
        });
      }
    }
    buildInputs.delete(record.objectId);
    imageOriginalExecutions.delete(record.objectId);
    return { markSettledAndForget: true };
  });

  // Built-in durable sandbox status consumer: settles Create and Stop receipts idempotently
  // from HostObjectInventory without separate receipt poll/report routes (compare.md Correction 1, R5, R6).
  registerStatusConsumer('sandbox', async (record, status, readiness, _observedAt, connection) => {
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
      } else if (status.cause === 'prior_epoch_receipt') {
        const receiptStatus = detail.receiptStatus;
        const receiptRecord = detail.receiptRecord as
          | { readonly outcome?: Record<string, unknown> | null }
          | null
          | undefined;
        const outcome = receiptRecord?.outcome;
        if (
          receiptStatus === 'settled' &&
          outcome &&
          typeof outcome.outcomeDigest === 'string' &&
          (outcome.kind === 'created' ||
            (outcome.kind === 'effect_failed' && outcome.storageEvidence !== undefined))
        ) {
          await deps.settleSandboxCreateReceipt?.({
            physicalConnection: connection,
            readiness,
            spec,
            outcome:
              outcome.kind === 'created'
                ? { kind: 'created', outcomeDigest: outcome.outcomeDigest }
                : {
                    kind: 'effect_failed',
                    outcomeDigest: outcome.outcomeDigest,
                    storageEvidence: outcome.storageEvidence,
                  },
          });
        } else if (
          receiptStatus === 'admitted' ||
          receiptStatus === 'absent' ||
          receiptStatus === 'retired' ||
          receiptStatus === 'unknown'
        ) {
          await deps.settleSandboxCreateReceipt?.({
            physicalConnection: connection,
            readiness,
            spec,
            unprovedStatus: receiptStatus,
          });
        }
      }
      if (status.residue === 'none') {
        return { markSettledAndForget: true };
      }
      return;
    }

    if (status.phase === 'absent') {
      if (status.proof.kind === 'exact_stop') {
        if (
          status.proof.observingPhysicalEpoch !== readiness.physicalEpoch ||
          status.proof.incarnationId !== spec.incarnationId ||
          status.proof.sandboxId !== spec.sandboxId
        ) {
          throw new NanoHostObjectExchangeError(
            409,
            'nanohost_object_protocol_fault',
            'Host Sandbox absence proof conflicts with its original incarnation or authenticated readiness.'
          );
        }
        await deps.settleSandboxStopReceipt?.({
          physicalConnection: connection,
          readiness,
          resultOnly: !liveSandboxStopWaiters.has(record.objectId),
          result: {
            requestId: spec.deleteRequestId,
            state: 'deleted',
            proofKind: 'exact',
            sandboxId: status.proof.sandboxId,
            incarnationId: status.proof.incarnationId,
            originPhysicalEpoch: status.proof.originPhysicalEpoch,
            observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
            writerObservation: status.proof.writerObservation,
          },
        });
      }
      return { markSettledAndForget: true };
    }
  });

  // Built-in durable status consumer for storage objects (`storage.inspect`, `storage.purge`).
  registerStatusConsumer('storage', async (record, status, readiness, _observedAt, connection) => {
    const parsedSpec = HostStorageObjectSpecSchema.safeParse(record.spec);
    if (!parsedSpec.success) return;
    const spec = parsedSpec.data;
    const live = liveStorageRuns.get(record.objectId);

    if (status.phase === 'succeeded') {
      const sanitized = sanitizeStorageObjectResult(spec.operation, status.result);
      if (spec.operation === 'inspect') {
        if (live?.retirementInspection || !live) {
          await deps.settleRetirementInspection?.({
            physicalConnection: connection,
            readiness,
            requestId: record.objectId,
            result: sanitized,
            required: Boolean(live?.retirementInspection),
            signal: live?.signal,
          });
        }
        await live?.settleWriterHold?.(sanitized);
      }
      return { markSettledAndForget: true };
    }

    if (status.phase === 'failed') {
      if (spec.operation === 'inspect' && (live?.retirementInspection || !live)) {
        await deps.settleRetirementInspection?.({
          physicalConnection: connection,
          readiness,
          requestId: record.objectId,
          result: { failureCode: 'effect_failed' },
          required: Boolean(live?.retirementInspection),
          signal: live?.signal,
        });
      }
      return { markSettledAndForget: true };
    }

    if (status.phase === 'unknown' || status.phase === 'absent') {
      return { markSettledAndForget: true };
    }
  });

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

    const storage = requireStorage(readiness);
    const observedAt = now();
    const syncResult = await runSerializedMutation(() =>
      storage.owner.desiredObjects!.mutate({
        kind: 'apply-sync',
        targetId: readiness.targetId,
        inventory,
        observedAt,
      })
    ).catch((error) => translateRefusal(error));

    // R2 + R7: Only a kernel-attested healthy Sync renews the H1 lease.
    if (inventory.health.status === 'healthy') {
      deps.onHealthySync(readiness, observedAt);
    }

    // Consume reported statuses idempotently through registered kind owners before projecting Desired.
    const forgetIds: string[] = [];
    for (const update of syncResult.observedUpdates) {
      const kindConsumers = consumers.get(update.record.kind) ?? [];
      let shouldForget = false;
      for (const consumer of kindConsumers) {
        const decision = await consumer(
          update.record,
          update.status,
          readiness,
          observedAt,
          physicalConnection
        );
        if (decision?.markSettledAndForget) shouldForget = true;
      }
      if (shouldForget && update.record.want !== 'forget') {
        forgetIds.push(update.record.objectId);
      }
    }
    for (const objectId of forgetIds) {
      await advanceDesiredWant(readiness.targetId, objectId, 'forget', observedAt);
    }
    for (const update of syncResult.observedUpdates) {
      wakeWaiters(readiness.targetId, update.record.objectId);
    }

    const latest = readDesiredSet(readiness.targetId);
    const desired: HostDesiredSet = HostDesiredSetSchema.parse({
      schemaVersion: 1,
      session: {
        physicalEpoch: readiness.physicalEpoch,
        connectionGeneration: readiness.connectionGeneration,
      },
      revision: latest.revision,
      objects: latest.objects,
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
    const staged = buildInputs.get(objectId);
    if (
      !staged ||
      staged.sha256 !== dockerfileDigest ||
      staged.byteLength !== durable.spec.dockerfileByteLength
    ) {
      throw new NanoHostObjectExchangeError(
        409,
        'nanohost_build_input_unavailable',
        'Staged Dockerfile bytes are unavailable for this image object.'
      );
    }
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

  async function runImageObject(request: HostImageObjectRequest): Promise<Record<string, unknown>> {
    if (request.settlementMeta) {
      const known = await deps.readSettledPreparedImage(request.objectId, request.settlementMeta);
      if (known) return { digest: known.digest };
      deps.requireImageDecidingStorage?.();
    }
    const readiness = deps.readCurrentReadiness();
    if (!readiness) {
      throw deps.createNotEnqueuedError(
        request.operation,
        request.objectId,
        'NanoHost is not ready for image object admission.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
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
      buildInputs.set(request.objectId, {
        objectId: request.objectId,
        body,
        byteLength: body.byteLength,
        sha256: computedDigest,
      });
    }

    let journal: {
      readonly originalExecution: unknown;
      readonly abandon: (accepted: boolean) => Promise<void>;
    } | null = null;
    if (
      request.operation === 'image.acquire' &&
      request.spec.operation === 'acquire' &&
      request.settlementMeta &&
      request.imageExecution
    ) {
      if (!deps.admitCoreImageJournal) {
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
      imageOriginalExecutions.set(request.objectId, journal.originalExecution);
    }
    try {
      await upsertDesiredObject(
        readiness.targetId,
        {
          id: request.objectId,
          kind: 'image',
          want: 'run',
          spec: request.spec,
        },
        request.settlementMeta ? { ...request.settlementMeta } : null
      );
    } catch (error) {
      buildInputs.delete(request.objectId);
      imageOriginalExecutions.delete(request.objectId);
      if (journal) await journal.abandon(false);
      if (error instanceof NanoHostObjectExchangeError && error.status === 503) {
        throw deps.createNotEnqueuedError(request.operation, request.objectId, error.message);
      }
      throw error;
    }

    let status: HostObjectStatus;
    try {
      status = await waitForObjectStatus(
        readiness.targetId,
        request.objectId,
        (observed, record) => {
          if (observed.phase === 'succeeded' || observed.phase === 'failed') {
            return request.settlementMeta ? record.settledAt !== null : true;
          }
          return observed.phase === 'unknown' || observed.phase === 'absent';
        },
        request.signal
      );
    } catch (error) {
      // Explicit withdrawal via want=absent; never rely on omission (R6).
      const current = readDesiredObject(readiness.targetId, request.objectId);
      const possiblyStarted =
        current?.lastStatus !== null &&
        current?.lastStatus !== undefined &&
        current.lastStatus.phase !== 'queued';
      if (current && current.want === 'run') {
        await advanceDesiredWant(readiness.targetId, request.objectId, 'absent').catch(() => {});
      }
      if (journal) await journal.abandon(possiblyStarted).catch(() => {});
      throw error;
    }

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
      if (journal) await journal.abandon(true).catch(() => {});
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost image object ${request.objectId} outcome is unknown: ${status.what}.`
      );
    }
    if (journal) await journal.abandon(false).catch(() => {});
    const absentReason = status.phase === 'absent' ? status.proof.kind : status.phase;
    throw new NanoHostObjectExchangeError(
      409,
      'nanohost_object_absent',
      `NanoHost image object ${request.objectId} ended absent (${absentReason}).`
    );
  }

  async function recoverImageObject(
    request: HostImageRecoveryRequest
  ): Promise<Record<string, unknown>> {
    const known = await deps.readSettledPreparedImage(request.objectId, request.settlementMeta);
    if (known) return { digest: known.digest };
    const targetId = deps.readCurrentReadiness()?.targetId ?? deps.readFallbackTargetId();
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
    const status = await waitForObjectStatus(
      targetId,
      request.objectId,
      (observed, record) => {
        if (observed.phase === 'succeeded' || observed.phase === 'failed') {
          return record.settledAt !== null;
        }
        return observed.phase === 'unknown' || observed.phase === 'absent';
      },
      request.signal
    );
    if (status.phase === 'succeeded') return { ...status.result };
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
      `NanoHost image object ${request.objectId} did not settle cleanly (${status.phase}).`
    );
  }

  async function startSandboxObject(
    request: HostSandboxStartRequest
  ): Promise<Record<string, unknown>> {
    const spec = HostSandboxObjectSpecSchema.parse(request.spec);
    deps.validateSandboxSpec?.(spec);
    const readiness = deps.readCurrentReadiness();
    if (!readiness || readiness.physicalEpoch !== spec.originPhysicalEpoch) {
      throw deps.createNotEnqueuedError(
        'sandbox.create',
        spec.createRequestId,
        'NanoHost is not ready on the selected physical Epoch for Sandbox admission.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
    try {
      await upsertDesiredObject(readiness.targetId, {
        id: spec.incarnationId,
        kind: 'sandbox',
        want: 'run',
        spec,
      });
    } catch (error) {
      if (error instanceof NanoHostObjectExchangeError && error.status === 503) {
        throw deps.createNotEnqueuedError('sandbox.create', spec.createRequestId, error.message);
      }
      throw error;
    }

    const status = await waitForObjectStatus(
      readiness.targetId,
      spec.incarnationId,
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
            : readiness.physicalEpoch,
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
              : readiness.physicalEpoch,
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
              : readiness.physicalEpoch,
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
    const readiness = deps.readCurrentReadiness();
    if (!readiness) {
      throw deps.createNotEnqueuedError(
        'bridge.close',
        request.incarnationId,
        'NanoHost is not ready for Sandbox bridge close.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
    const durable = readDesiredObject(readiness.targetId, request.incarnationId);
    if (!durable || durable.kind !== 'sandbox') {
      throw deps.createNotEnqueuedError(
        'bridge.close',
        request.incarnationId,
        `NanoHost Sandbox object ${request.incarnationId} is absent from durable desired state.`
      );
    }
    if (durable.want === 'run') {
      await advanceDesiredWant(readiness.targetId, request.incarnationId, 'absent');
    }
    const status = await waitForObjectStatus(
      readiness.targetId,
      request.incarnationId,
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
    const readiness = deps.readCurrentReadiness();
    const opLabel = request.operationLabel ?? 'sandbox.stop';
    if (!readiness) {
      throw deps.createNotEnqueuedError(
        opLabel,
        request.deleteRequestId,
        'NanoHost is not ready for Sandbox stop admission.'
      );
    }
    if (request.authorize) {
      await request.authorize();
    }
    const durable = readDesiredObject(readiness.targetId, request.incarnationId);
    if (!durable || durable.kind !== 'sandbox') {
      throw deps.createNotEnqueuedError(
        opLabel,
        request.deleteRequestId,
        `NanoHost Sandbox object ${request.incarnationId} is absent from durable desired state.`
      );
    }
    liveSandboxStopWaiters.add(request.incarnationId);
    try {
      if (durable.want === 'run') {
        await advanceDesiredWant(readiness.targetId, request.incarnationId, 'absent');
      }
      const status = await waitForObjectStatus(
        readiness.targetId,
        request.incarnationId,
        (observed) =>
          observed.phase === 'absent' ||
          observed.phase === 'failed' ||
          observed.phase === 'unknown',
        request.signal
      );
      return projectSandboxStopStatus(status, request.originPhysicalEpoch);
    } finally {
      liveSandboxStopWaiters.delete(request.incarnationId);
    }
  }

  async function recoverSandboxObject(
    request: HostSandboxRecoveryRequest
  ): Promise<Record<string, unknown>> {
    const targetId = deps.readCurrentReadiness()?.targetId ?? deps.readFallbackTargetId();
    if (!targetId) {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        'NanoHost target is unavailable for Sandbox cleanup recovery.'
      );
    }
    const durable = readDesiredObject(targetId, request.incarnationId);
    if (!durable || durable.kind !== 'sandbox') {
      throw new NanoHostObjectExchangeError(
        409,
        'recovery_required',
        `NanoHost Sandbox recovery has no durable object record for ${request.incarnationId}.`
      );
    }
    const status = await waitForObjectStatus(
      targetId,
      request.incarnationId,
      (observed) =>
        request.operation === 'bridge.close'
          ? observed.phase === 'releasing' ||
            observed.phase === 'absent' ||
            observed.phase === 'failed' ||
            observed.phase === 'unknown'
          : observed.phase === 'absent' ||
            observed.phase === 'failed' ||
            observed.phase === 'unknown',
      request.signal
    );
    const result =
      request.operation === 'bridge.close'
        ? { sandboxId: request.sandboxId, state: 'closed' }
        : projectSandboxStopStatus(status, request.originPhysicalEpoch);
    await request.consumeResult?.(result);
    return result;
  }

  async function runStorageObject(
    request: HostStorageRunRequest
  ): Promise<Record<string, unknown>> {
    const readiness = deps.readCurrentReadiness();
    if (!readiness) {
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
    const admission = deps.verifyStorageAdmission?.({
      readiness,
      operation: request.operation,
      objectId: request.objectId,
      spec,
      retirementInspection: request.retirementInspection,
      volumeTarget: request.volumeTarget,
    });
    if (typeof recheckAfter === 'function') recheckAfter();

    const existing = readDesiredObject(readiness.targetId, request.objectId);
    if (existing?.lastStatus) {
      if (existing.lastStatus.phase === 'succeeded') {
        return sanitizeStorageObjectResult(spec.operation, existing.lastStatus.result);
      }
      if (existing.lastStatus.phase === 'failed') {
        throw new NanoHostObjectExchangeError(
          500,
          'effect_failed',
          `NanoHost effect failed: ${existing.lastStatus.cause}.`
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

    liveStorageRuns.set(request.objectId, {
      retirementInspection: request.retirementInspection,
      settleWriterHold: admission?.settleWriterHold,
      signal: effectiveSignal,
    });

    try {
      await upsertDesiredObject(readiness.targetId, {
        id: request.objectId,
        kind: 'storage',
        want: 'run',
        spec,
      });
      const status = await waitForObjectStatus(
        readiness.targetId,
        request.objectId,
        (observed) =>
          observed.phase === 'succeeded' ||
          observed.phase === 'failed' ||
          observed.phase === 'unknown' ||
          observed.phase === 'absent',
        effectiveSignal
      );
      if (status.phase === 'succeeded') {
        return sanitizeStorageObjectResult(spec.operation, status.result);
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
      if (effectiveSignal?.aborted) {
        if (!request.retirementInspection) {
          void advanceDesiredWant(readiness.targetId, request.objectId, 'absent').catch(
            () => undefined
          );
        }
        throw new Error('NanoHost original effect allowance ended; outcome requires inspection.');
      }
      throw error;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (combinedController && request.signal) {
        request.signal.removeEventListener('abort', onExternalAbort);
      }
      liveStorageRuns.delete(request.objectId);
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
    registerStatusConsumer,
    upsertDesiredObject,
    advanceDesiredWant,
    readDesiredObject,
    readDesiredSet,
    waitForObjectStatus,
    runImageObject,
    recoverImageObject,
    startSandboxObject,
    awaitSandboxBridgeOpen,
    closeSandboxBridge,
    stopSandboxObject,
    recoverSandboxObject,
    runStorageObject,
    createNodeDriver,
  };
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

function projectSandboxStopStatus(
  status: HostObjectStatus,
  originPhysicalEpoch: string
): Record<string, unknown> {
  if (status.phase === 'absent') {
    if (status.proof.kind === 'exact_stop') {
      return {
        state: 'deleted',
        proofKind: 'exact',
        sandboxId: status.proof.sandboxId,
        incarnationId: status.proof.incarnationId,
        originPhysicalEpoch: status.proof.originPhysicalEpoch,
        observingPhysicalEpoch: status.proof.observingPhysicalEpoch,
        writerObservation: status.proof.writerObservation,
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
