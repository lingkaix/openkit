import { canonicalJsonText } from '@openkit/protocol';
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
  NANOHOST_OBJECT_EXCHANGE_MAX_BYTES,
} from '@openkit/worker-protocol';
import {
  NanoHostDesiredObjectsRefusal,
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
  type StoredNanoHostDesiredObject,
} from '../storage/nanohost-desired-objects-native.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';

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

/** Domain status observer registered by each kind owner (image, sandbox, storage, transfer). */
export type HostObjectStatusConsumer = (
  record: StoredNanoHostDesiredObject,
  status: HostObjectStatus,
  readiness: NanoHostExchangeReadiness,
  observedAt: string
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

  const waiterKey = (targetId: string, objectId: string) => `${targetId}\u0000${objectId}`;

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
      const result = await storage.owner.desiredObjects!.mutate({
        kind: 'upsert',
        targetId,
        object,
        settlementMeta,
        observedAt: now(),
      });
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
      const result = await storage.owner.desiredObjects!.mutate({
        kind: 'advance-want',
        targetId,
        objectId,
        want,
        ...(settledAt ? { settledAt } : {}),
        observedAt: now(),
      });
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
    const syncResult = await storage.owner
      .desiredObjects!.mutate({
        kind: 'apply-sync',
        targetId: readiness.targetId,
        inventory,
        observedAt,
      })
      .catch((error) => translateRefusal(error));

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
        const decision = await consumer(update.record, update.status, readiness, observedAt);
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
    createNodeDriver,
  };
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
