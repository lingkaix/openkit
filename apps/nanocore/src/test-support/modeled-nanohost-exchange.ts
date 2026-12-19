import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import {
  type HostDesiredSet,
  type HostObjectStatus,
  type HostSandboxObjectSpec,
  HostSandboxObjectSpecSchema,
} from '@openkit/worker-protocol';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempt-records.js';
import {
  createNanoHostObjectExchange,
  type HostImageObjectRequest,
  type HostSandboxRecoveryRequest,
  type HostSandboxStartRequest,
  type HostSandboxStopRequest,
  type HostStorageRunRequest,
  type HostTransferRunRequest,
  type NanoHostExchangeReadiness,
  type NanoHostObjectExchange,
} from '../runtime/nanohost-object-exchange.js';
import type { NanoHostRuntimeTargetRecord } from '../runtime/nanohost-runtime-target-records.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { formatCloseOccurrenceKey } from '../storage/core-write-ports.js';
import { type CoreDb, openCoreDb } from '../storage/db.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { applyMigrations } from '../storage/migrate.js';
import {
  type AdmittedNanoHostTransportStorage,
  type TargetPublicationBarrierController,
  transitionAdmittedNanoHostRuntimeTarget,
} from '../storage/nanohost-transport-owner.js';
import { openAdmittedTestNanoHost } from './admitted-nanohost.js';
import { ensureLocalUser } from './local-user.js';

const MODELED_RECEIPT_STORE_ID = 'b'.repeat(64);
const DEFAULT_MODELED_PHYSICAL_EPOCH = 'hepoch_019af584-0000-7abc-8123-456789abcdef';

/** Continues the shared target's Sync sequence so a modeled status does not regress it. */
export function readNextSharedSyncSeq(
  coreDb: CoreDb,
  targetId: string,
  physicalEpoch: string,
  connectionGeneration: number
): number {
  const row = coreDb.sqlite
    .prepare(
      `SELECT last_sync_seq AS lastSyncSeq, last_sync_epoch AS lastSyncEpoch, last_sync_generation AS lastSyncGeneration
       FROM host_desired_revisions
       WHERE target_id = ?`
    )
    .get(targetId) as
    | {
        lastSyncSeq: number | null;
        lastSyncEpoch: string | null;
        lastSyncGeneration: number | null;
      }
    | undefined;
  const lastSeq =
    row &&
    row.lastSyncEpoch === physicalEpoch &&
    row.lastSyncGeneration === connectionGeneration &&
    typeof row.lastSyncSeq === 'number'
      ? row.lastSyncSeq
      : 0;
  return lastSeq + 1;
}

const tempRoots: string[] = [];
const openCoreDbs: CoreDb[] = [];
let exitCleanupRegistered = false;

function registerTempRootCleanup(dir: string, coreDb?: CoreDb): void {
  tempRoots.push(dir);
  if (coreDb) openCoreDbs.push(coreDb);
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const db of openCoreDbs) {
      try {
        db.sqlite.close();
      } catch {
        // Best-effort cleanup of test-support SQLite handles on process exit.
      }
    }
    for (const root of tempRoots) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of test-support SQLite roots on process exit.
      }
    }
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Builds a schema-valid `HostSandboxObjectSpec` ONLY when a test calls `closeSandboxBridge` or
 * `stopSandboxObject` directly without a prior `admitSandboxObject`/`startSandboxObject`, so
 * production `withdrawSandboxObject` can admit the `want = absent` row in SQLite.
 */
function buildStandaloneWithdrawSpec(input: {
  readonly incarnationId: string;
  readonly sandboxId: string;
  readonly originPhysicalEpoch: string;
  readonly deleteRequestId?: string | undefined;
}): HostSandboxObjectSpec {
  const zeroDigest = `sha256:${'0'.repeat(64)}`;
  return HostSandboxObjectSpecSchema.parse({
    incarnationId: input.incarnationId,
    sandboxId: input.sandboxId,
    attemptId: `modeled-attempt-${input.incarnationId}`,
    leaseId: `modeled-lease-${input.incarnationId}`,
    packageSnapshotId: `modeled-pkg-${input.incarnationId}`,
    backendSessionId: input.incarnationId,
    originPhysicalEpoch: input.originPhysicalEpoch,
    createRequestId: `modeled-create-${input.incarnationId}`,
    deleteRequestId: input.deleteRequestId ?? `modeled-delete-${input.incarnationId}`,
    imageDigest: zeroDigest,
    sandboxBindingRef: `modeled-binding-${input.incarnationId}`,
    sandboxIntegrationBindingRef: `modeled-integration-${input.incarnationId}`,
    policyIntent: {},
    storage: {
      attachmentGeneration: 1,
      layoutDigest: zeroDigest,
      scopeDigest: zeroDigest,
      storageRef: `modeled-storage-${input.incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `modeled-vol-${input.incarnationId}` }],
    },
  });
}

/**
 * Tracks single-shot result consumption when a carriage-era mock may either invoke
 * `request.consumeResult` itself or let the exchange consume the returned value.
 */
function trackConsume(
  consumeResult?: (value: Readonly<Record<string, unknown>>) => Promise<void> | unknown
) {
  let consumed = false;
  const pass = consumeResult
    ? async (value: Readonly<Record<string, unknown>>) => {
        consumed = true;
        await consumeResult(value);
      }
    : undefined;
  const settle = async (result: unknown) => {
    if (consumeResult && !consumed) {
      await consumeResult(result as Readonly<Record<string, unknown>>);
    }
  };
  return { pass, settle };
}

/**
 * Builds the `HostObjectStatus` for a Sandbox stop ONLY from explicit fields present in the
 * fixture outcome. Missing `proofKind`, IDs, or Epochs are never filled from the request.
 */
function exactStopOrFailureStatusFromOutcome(
  objectId: string,
  outcome: unknown
): HostObjectStatus | null {
  if (!isPlainRecord(outcome)) return null;
  if (
    outcome.state === 'deleted' &&
    outcome.proofKind === 'exact' &&
    isNonEmptyString(outcome.incarnationId) &&
    isNonEmptyString(outcome.sandboxId) &&
    isNonEmptyString(outcome.originPhysicalEpoch) &&
    isNonEmptyString(outcome.observingPhysicalEpoch)
  ) {
    return {
      id: objectId,
      kind: 'sandbox',
      phase: 'absent',
      proof: {
        kind: 'exact_stop',
        incarnationId: outcome.incarnationId,
        sandboxId: outcome.sandboxId,
        originPhysicalEpoch: outcome.originPhysicalEpoch,
        observingPhysicalEpoch: outcome.observingPhysicalEpoch,
        writerObservation: isPlainRecord(outcome.writerObservation)
          ? outcome.writerObservation
          : {},
        ...(isPlainRecord(outcome.resourceSummary)
          ? { resourceSummary: outcome.resourceSummary }
          : {}),
      },
    };
  }
  if (outcome.failureCode === 'effect_failed') {
    return {
      id: objectId,
      kind: 'sandbox',
      phase: 'failed',
      attempt: 1,
      cause: 'effect_failed',
      residue: 'present',
      detail: { failureCode: 'effect_failed' },
    };
  }
  return null;
}

export interface RealBackedModeledExchangeConfig {
  readonly effect: (request: NanoHostSessionEffectRequest) => Promise<unknown> | unknown;
  readonly buildImageEffectInput: (request: HostImageObjectRequest) => Record<string, unknown>;
  readonly buildSandboxCreateEffectInput: (
    spec: Record<string, unknown>
  ) => Record<string, unknown>;
  readonly buildBridgeOpenEffectRequest: (
    request: Parameters<NanoHostObjectExchange['awaitSandboxBridgeOpen']>[0],
    spec: HostSandboxObjectSpec | undefined
  ) => NanoHostSessionEffectRequest;
  readonly buildBridgeCloseEffectRequest: (
    request: Parameters<NanoHostObjectExchange['closeSandboxBridge']>[0],
    spec: HostSandboxObjectSpec | undefined
  ) => NanoHostSessionEffectRequest;
  readonly buildSandboxStopEffectRequest: (
    request: HostSandboxStopRequest
  ) => NanoHostSessionEffectRequest;
  readonly buildStorageEffectRequest: (
    request: HostStorageRunRequest
  ) => NanoHostSessionEffectRequest;
  readonly buildTransferEffectRequest: (
    request: HostTransferRunRequest,
    consumePass: ((value: Readonly<Record<string, unknown>>) => Promise<void>) | undefined
  ) => NanoHostSessionEffectRequest;
  readonly startSandbox?:
    | ((request: HostSandboxStartRequest) => Promise<Record<string, unknown>>)
    | undefined;
  readonly inspectStorage?:
    | ((request: HostStorageRunRequest) => Promise<Record<string, unknown>>)
    | undefined;
  readonly stopSandbox?:
    | ((request: HostSandboxStopRequest) => Promise<Record<string, unknown>>)
    | undefined;
  /**
   * Create and Stop share this Core, target, and epoch. The modeled host does not exchange a
   * discharge before the caller's stock Stop observes the same desired row.
   */
  readonly sharedLifecycle?: {
    readonly readConnectionId?: () => string;
    readonly coreDb: CoreDb;
    readonly storage: AdmittedNanoHostTransportStorage;
    readonly targetId: string;
    readonly identityId: string;
    readonly deploymentId: string;
    readonly physicalEpoch: string;
    readonly connectionGeneration: number;
    readonly receiptStoreId: string;
    readonly reportCleanupStatus?: boolean | undefined;
  };
}

/**
 * Option (a) test-support exchange: the Core side is the REAL `createNanoHostObjectExchange`
 * backed by the REAL Native desired-object store (`storage/nanohost-desired-objects-native.ts`
 * on a private test SQLite root). Only the Host side is simulated: it reads desired objects from
 * the real exchange, invokes the fixture effect handler, and posts Host status snapshots back
 * through `realExchange.exchange` strictly as provided by the fixture.
 */
/**
 * Seeds the durable scheduler lineage a Sandbox admission resolves against. A modeled
 * Turn reaches the object exchange only after the scheduler admitted it, so the modeled
 * Core carries the same open attempt the real dispatch would carry.
 */
async function seedModeledSandboxLineage(
  coreDb: CoreDb,
  spec: {
    readonly attemptId: string;
    readonly sandboxBindingRef: string;
    readonly packageSnapshotId: string;
  }
) {
  const existing = coreDb.sqlite
    .prepare('SELECT attempt_id AS id FROM scheduler_execution_attempts WHERE attempt_id = ?')
    .get(spec.attemptId);
  if (existing) return;
  // Both setup modules register a synchronous reader. Importing the peer alone must leave Main unregistered.
  const { createTestStore } = await import('./store.js');
  const { recordWorkspaceOwnerMembership } = await import('./workspace-membership.js');
  const store = createTestStore({ dataRoot: coreDb.dataRoot });
  const ownerUserId = ensureLocalUser(coreDb);
  const { id: workspaceId } = await store.createWorkspace('Modeled lineage');
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const { id: threadId } = await store.createThread(workspaceId, 'Modeled lineage');
  const admission = createSchedulerAdmissionEntry(coreDb, {
    workspaceId,
    threadId,
    turnId: allocateEntityId('tu'),
    queueEntryId: `queue-modeled-${spec.attemptId}`,
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: ownerUserId },
    inputRef: {
      owner: { kind: 'workspace', workspaceId },
      inputId: `in_modeled_${spec.attemptId}`,
      digest: '1'.repeat(64),
    },
    requestedAgentId: 'agent_worker',
  });
  const { attemptId } = createSchedulerExecutionAttempt(coreDb, {
    entry: admission,
    attemptId: spec.attemptId,
    preparationInput: {},
  });
  bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId: allocateEntityId('launch'),
  });
  finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: spec.packageSnapshotId,
    bindingRef: spec.sandboxBindingRef,
  });
}

export function createRealBackedModeledNanoHostExchange(
  config: RealBackedModeledExchangeConfig
): NanoHostObjectExchange {
  const physicalConnection = { connectionId: randomUUID() };
  const allocatedTargets = new Set<string>();
  const readyKeyByTarget = new Map<string, string>();

  const shared = config.sharedLifecycle;
  let storage: AdmittedNanoHostTransportStorage | undefined = shared?.storage;
  let coreDb: CoreDb | undefined = shared?.coreDb;
  let deploymentId = shared?.deploymentId ?? 'modeled-deployment';
  let storageInit: Promise<AdmittedNanoHostTransportStorage> | undefined = shared
    ? Promise.resolve(shared.storage)
    : undefined;

  let activeTargetId = shared?.targetId ?? 'modeled-target';
  let activeIdentityId = shared?.identityId ?? activeTargetId;
  let activePhysicalEpoch = shared?.physicalEpoch ?? DEFAULT_MODELED_PHYSICAL_EPOCH;
  let epochPinned = false;
  let connectionGeneration = shared?.connectionGeneration ?? 1;
  const sessionReceiptStoreId = shared?.receiptStoreId ?? MODELED_RECEIPT_STORE_ID;
  let syncSeq = 0;
  // The Host side of each target: the last Sync reply it received and applied, and the
  // objects it holds after applying it. Only received replies change this state.
  const hostInventoryByTarget = new Map<
    string,
    {
      applied: { readonly epoch: string; readonly revision: number } | null;
      readonly held: Map<string, HostDesiredSet['objects'][number]['kind']>;
    }
  >();
  /** Applies one received Sync reply on every exchange path, in receipt order. */
  const applySyncReply = (targetId: string, reply: HostDesiredSet) => {
    const inventory = hostInventoryByTarget.get(targetId) ?? { applied: null, held: new Map() };
    hostInventoryByTarget.set(targetId, inventory);
    const replied = new Set<string>();
    for (const object of reply.objects) {
      replied.add(object.id);
      // A Host executes a received Forget and then omits the object.
      if (object.want === 'forget') inventory.held.delete(object.id);
      else inventory.held.set(object.id, object.kind);
    }
    // The reply is the complete desired set: an object outside it is closed in Core.
    for (const id of [...inventory.held.keys()]) {
      if (!replied.has(id)) inventory.held.delete(id);
    }
    inventory.applied = { epoch: reply.session.physicalEpoch, revision: reply.revision };
  };
  /**
   * A modeled Host that has received no reply for this target in this process continues the
   * same Host: it still holds each object Core exposed and has not sent Forget for.
   */
  const seedHostInventory = async (targetId: string) => {
    if (hostInventoryByTarget.has(targetId)) return;
    const held = new Map<string, HostDesiredSet['objects'][number]['kind']>();
    for (const obj of (await realExchange.readDesiredSet(targetId)).objects) {
      const stored = await realExchange.readDesiredObject(targetId, obj.id);
      if (!stored || stored.contactLevel === 0) continue;
      if (typeof stored.settlementMeta?.forgetSentRevision === 'number') continue;
      held.set(obj.id, obj.kind);
    }
    if (!hostInventoryByTarget.has(targetId)) {
      hostInventoryByTarget.set(targetId, { applied: null, held });
    }
  };
  if (shared) allocatedTargets.add(shared.targetId);

  const setSessionEpoch = (epoch: string, pin: boolean) => {
    if (epoch !== activePhysicalEpoch) {
      activePhysicalEpoch = epoch;
      if (readyKeyByTarget.size > 0 || shared) {
        connectionGeneration += 1;
        if (!shared) physicalConnection.connectionId = randomUUID();
      }
      syncSeq = 0;
    }
    if (pin) epochPinned = true;
  };

  // The exchange reads this tuple synchronously. syncSharedBarrierConnection awaits
  // readRuntimeTarget and stores the result before that read.
  let sharedRuntimeTarget: NanoHostRuntimeTargetRecord | null = null;

  const currentReadiness = (): NanoHostExchangeReadiness => {
    if (!shared) {
      return {
        targetId: activeTargetId,
        identityId: activeIdentityId,
        deploymentId,
        connectionGeneration,
        connectionId: physicalConnection.connectionId,
        physicalEpoch: activePhysicalEpoch,
        receiptStoreId: sessionReceiptStoreId,
        ...(storage ? { nativeStorage: storage } : {}),
      };
    }
    const read = sharedRuntimeTarget;
    if (!storage || read === null || read.physicalEpoch === null || read.receiptStoreId === null) {
      throw new Error(
        'Modeled exchange has no current RuntimeTarget tuple for the live connection.'
      );
    }
    return {
      targetId: read.targetId,
      identityId: read.identityId,
      deploymentId: read.deploymentId,
      connectionGeneration: read.connectionGeneration,
      connectionId: shared.readConnectionId?.() ?? physicalConnection.connectionId,
      physicalEpoch: read.physicalEpoch,
      receiptStoreId: read.receiptStoreId,
      nativeStorage: storage,
    };
  };

  const syncSharedBarrierConnection = async () => {
    if (!shared || !storage) return;
    const read = await storage.owner.readRuntimeTarget?.(activeTargetId);
    const liveTarget = read?.state === 'ready' ? (read.value ?? undefined) : undefined;
    sharedRuntimeTarget =
      read?.state === 'ready' &&
      read.value !== null &&
      read.value.physicalEpoch !== null &&
      read.value.receiptStoreId !== null
        ? read.value
        : null;
    // A real H2 session registers its own Ready. The modeled host must not replace it.
    if (shared.readConnectionId) return;
    if (!liveTarget?.ready || !liveTarget.physicalEpoch) return;
    const barrier = storage.v2?.publicationBarrier ?? storage.publicationBarrier;
    const binding = {
      targetId: activeTargetId,
      identityId: activeIdentityId,
      deploymentId,
      connectionGeneration: liveTarget.connectionGeneration,
      connectionId: physicalConnection.connectionId,
      physicalEpoch: liveTarget.physicalEpoch,
      receiptStoreId: liveTarget.receiptStoreId ?? sessionReceiptStoreId,
    };
    if (
      liveTarget.connectionGeneration !== connectionGeneration ||
      (barrier && !barrier.isOriginalConnectionCurrent(binding))
    ) {
      connectionGeneration = liveTarget.connectionGeneration;
      activePhysicalEpoch = liveTarget.physicalEpoch;
      physicalConnection.connectionId = randomUUID();
      if (
        barrier &&
        'registerActiveConnection' in barrier &&
        typeof barrier.registerActiveConnection === 'function'
      ) {
        barrier.registerActiveConnection({
          ...binding,
          connectionId: physicalConnection.connectionId,
        });
      }
    }
  };

  const ensureStorage = async (
    targetId?: string,
    initialEpoch?: string
  ): Promise<AdmittedNanoHostTransportStorage> => {
    if (!storageInit) {
      storageInit = (async () => {
        const dir = mkdtempSync(join(tmpdir(), 'openkit-modeled-nh-'));
        const openedCore = openCoreDb(dir);
        registerTempRootCleanup(dir, openedCore);
        applyMigrations(openedCore);
        deploymentId = readDataRootLayoutMarker(dir).deploymentId;
        const admitted = await openAdmittedTestNanoHost(openedCore);
        coreDb = openedCore;
        storage = admitted.value;
        return storage;
      })();
    }
    const readyStorage = await storageInit;
    if (shared) {
      await syncSharedBarrierConnection();
    }
    if (!shared && targetId && allocatedTargets.size === 0) {
      activeTargetId = targetId;
      activeIdentityId = targetId;
    }
    const resolvedTarget = targetId ?? activeTargetId;
    if (initialEpoch && !readyKeyByTarget.has(resolvedTarget)) {
      setSessionEpoch(initialEpoch, true);
    }
    const desiredReadyKey = `${activePhysicalEpoch}:${connectionGeneration}`;
    const needsReady = !shared && readyKeyByTarget.get(resolvedTarget) !== desiredReadyKey;
    const replacing = needsReady && readyKeyByTarget.has(resolvedTarget);
    if (replacing) {
      const closedGeneration = Math.max(1, connectionGeneration - 1);
      const closed = await transitionAdmittedNanoHostRuntimeTarget(
        readyStorage,
        {
          kind: 'close',
          targetId: resolvedTarget,
          closedGeneration,
          authoritativeGeneration: null,
          observedAt: new Date().toISOString(),
        },
        {
          closeIdentity: {
            originalOccurrenceKey: formatCloseOccurrenceKey({
              form: 'session-close',
              targetId: resolvedTarget,
              generation: closedGeneration,
              id: randomUUID(),
            }),
            closedGeneration,
            observedAuthorityGeneration: null,
            entry: 'session-close',
          },
        }
      );
      if (closed.state !== 'ready') {
        throw new Error(`Modeled NanoHost target close failed: ${closed.state}.`);
      }
    }
    if (!allocatedTargets.has(resolvedTarget) || replacing) {
      const allocated = await transitionAdmittedNanoHostRuntimeTarget(readyStorage, {
        kind: 'allocate',
        targetId: resolvedTarget,
        identityId: resolvedTarget,
        deploymentId,
        observedAt: new Date().toISOString(),
      });
      if (allocated.state !== 'ready') {
        throw new Error(`Modeled NanoHost target allocation failed: ${allocated.state}.`);
      }
      if (!shared && allocated.value?.connectionGeneration !== connectionGeneration) {
        throw new Error('Modeled NanoHost generation differs from its allocation.');
      }
      allocatedTargets.add(resolvedTarget);
    }
    if (needsReady) {
      const ready = await transitionAdmittedNanoHostRuntimeTarget(readyStorage, {
        kind: 'ready',
        connectionGeneration,
        deploymentId,
        identityId: resolvedTarget,
        targetId: resolvedTarget,
        freshEmpty: true,
        observedAt: new Date().toISOString(),
        physicalEpoch: activePhysicalEpoch,
        receiptStoreId: sessionReceiptStoreId,
        predecessorFenced: true,
        ready: true,
      });
      if (ready.state !== 'ready') {
        throw new Error(`Modeled NanoHost target readiness failed: ${ready.state}.`);
      }
      readyKeyByTarget.set(resolvedTarget, desiredReadyKey);
    }
    if (!shared) {
      const barrier = (readyStorage.v2?.publicationBarrier ?? readyStorage.publicationBarrier) as
        | TargetPublicationBarrierController
        | undefined;
      barrier?.registerActiveConnection?.({
        targetId: resolvedTarget,
        identityId: activeIdentityId,
        deploymentId,
        connectionGeneration,
        connectionId: physicalConnection.connectionId,
        physicalEpoch: activePhysicalEpoch,
        receiptStoreId: sessionReceiptStoreId,
      });
    }
    if (targetId) {
      activeTargetId = targetId;
      if (!shared) activeIdentityId = targetId;
    }
    return readyStorage;
  };

  const realExchange = createNanoHostObjectExchange({
    requireExchangeReadiness: () => currentReadiness(),
    readCurrentReadiness: () => currentReadiness(),
    readFallbackTargetId: () => activeTargetId,
    readNativeStorage: () => storage,
    readCoreDb: () => coreDb,
    onHealthySync: () => {},
    readSettledPreparedImage: async () => null,
    settlePreparedImage: async () => {},
    createNotEnqueuedError: (_op, _id, msg) => new Error(msg),
  });

  const readAdmittedSandboxSpec = async (
    incarnationId: string
  ): Promise<HostSandboxObjectSpec | undefined> => {
    if (!storage) return undefined;
    const record = await realExchange.readDesiredObject(activeTargetId, incarnationId);
    if (!record || record.kind !== 'sandbox') return undefined;
    const parsed = HostSandboxObjectSpecSchema.safeParse(record.spec);
    return parsed.success ? parsed.data : undefined;
  };

  /**
   * Simulated Host posting one full-snapshot inventory into the real Core exchange.
   * A null status is a plain poll: the Host reports only objects Core has already sent.
   */
  const reportHostStatus = async (
    targetId: string,
    status: HostObjectStatus | null
  ): Promise<HostDesiredSet> => {
    await seedHostInventory(targetId);
    // Take the applied reply and the objects it left in one synchronous read. The Host
    // reports exactly these objects: it omits only objects Core never sent (contact 0)
    // and objects whose received Forget it applied. Core's current want is not read.
    const hostInventory = hostInventoryByTarget.get(targetId)!;
    // Core accepts appliedRevision only up to the revision it sent in a Sync reply
    // for this Epoch. The first report in an Epoch has received nothing, so it is 0.
    const appliedRevision =
      hostInventory.applied !== null && hostInventory.applied.epoch === activePhysicalEpoch
        ? hostInventory.applied.revision
        : 0;
    const held = [...hostInventory.held];
    const byId = new Map<string, HostObjectStatus>();
    for (const [id, kind] of held) {
      const stored = await realExchange.readDesiredObject(targetId, id);
      byId.set(id, stored?.lastStatus ?? { id, kind, phase: 'queued', waitsFor: [] });
    }
    if (status !== null) byId.set(status.id, status);
    let seq: number;
    if (shared && coreDb) {
      seq = readNextSharedSyncSeq(coreDb, targetId, activePhysicalEpoch, connectionGeneration);
    } else {
      syncSeq += 1;
      seq = syncSeq;
    }
    const inventory = {
      schemaVersion: 1 as const,
      session: {
        physicalEpoch: activePhysicalEpoch,
        connectionGeneration,
        receiptStoreId: sessionReceiptStoreId,
      },
      seq,
      appliedRevision,
      health: { status: 'healthy' as const, ownerReviewLagMs: 0 },
      objects: [...byId.values()],
    };
    const reply = await realExchange.exchange(
      physicalConnection,
      Buffer.from(JSON.stringify(inventory))
    );
    applySyncReply(targetId, reply);
    return reply;
  };

  const gateOptional = async (request: {
    readonly beforeDelivery?: (() => unknown) | undefined;
  }) => {
    if (request.beforeDelivery) {
      const post = await request.beforeDelivery();
      if (typeof post === 'function') post();
    }
  };

  return {
    async waitForSessionReady(signal) {
      await ensureStorage();
      await realExchange.waitForSessionReady(signal);
    },
    async exchange(conn, body) {
      await ensureStorage();
      const targetId = activeTargetId;
      const reply = await realExchange.exchange(conn, body);
      // The same Host receives this reply, so it applies it like its own.
      applySyncReply(targetId, reply);
      return reply;
    },
    async fetchBuildInput(conn, request, recheckAdmission, send) {
      await ensureStorage();
      return realExchange.fetchBuildInput(conn, request, recheckAdmission, send);
    },
    async fetchTransferImportBytes(conn, request, recheckAdmission, send) {
      await ensureStorage();
      return realExchange.fetchTransferImportBytes(conn, request, recheckAdmission, send);
    },
    async receiveTransferExportBytes(conn, request, stageExport) {
      await ensureStorage();
      return realExchange.receiveTransferExportBytes(conn, request, stageExport);
    },
    async fetchTransferCollectChecks(conn, request, recheckAdmission) {
      await ensureStorage();
      return realExchange.fetchTransferCollectChecks(conn, request, recheckAdmission);
    },
    async receiveTransferCollectCandidate(conn, request, stageCandidate) {
      await ensureStorage();
      return realExchange.receiveTransferCollectCandidate(conn, request, stageCandidate);
    },
    registerStatusConsumer(kind, consumer) {
      realExchange.registerStatusConsumer(kind, consumer);
    },
    async upsertDesiredObject(targetId, object, settlementMeta, blob) {
      await ensureStorage(targetId);
      return realExchange.upsertDesiredObject(targetId, object, settlementMeta, blob);
    },
    async advanceDesiredWant(targetId, objectId, want, settlementMetaPatch) {
      await ensureStorage(targetId);
      return realExchange.advanceDesiredWant(targetId, objectId, want, settlementMetaPatch);
    },
    async readDesiredObject(targetId, objectId) {
      if (!storage) return null;
      return realExchange.readDesiredObject(targetId, objectId);
    },
    async readHostCensus(targetId, signal) {
      await ensureStorage();
      return realExchange.readHostCensus(targetId, signal);
    },
    async readDesiredSet(targetId) {
      if (!storage) return { revision: 0, objects: [] };
      return realExchange.readDesiredSet(targetId);
    },
    async waitForObjectStatus(targetId, objectId, predicate, signal) {
      await ensureStorage(targetId);
      return realExchange.waitForObjectStatus(targetId, objectId, predicate, signal);
    },

    async admitImageObject(request) {
      await ensureStorage(request.targetId);
      return realExchange.admitImageObject(request);
    },
    async readImageObjectStatus(objectId, targetId) {
      if (!storage) return null;
      if (shared) await ensureStorage(targetId);
      return realExchange.readImageObjectStatus(objectId, targetId);
    },
    async withdrawImageObject(objectId, targetId) {
      await ensureStorage(targetId);
      return realExchange.withdrawImageObject(objectId, targetId);
    },
    async waitForImageObject(request) {
      await ensureStorage(request.targetId);
      return realExchange.waitForImageObject(request);
    },
    async runImageObject(request) {
      const requestWithExtras = request as HostImageObjectRequest & {
        readonly beforeDelivery?: (() => unknown) | undefined;
        readonly consumeResult?:
          | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
          | undefined;
      };
      await ensureStorage(request.targetId);
      const admitted = await realExchange.admitImageObject(request);
      if (admitted.alreadySettled) {
        return { digest: admitted.alreadySettled.digest };
      }
      if (requestWithExtras.beforeDelivery) {
        const post = await requestWithExtras.beforeDelivery();
        if (typeof post === 'function') post();
      }
      const consume = trackConsume(requestWithExtras.consumeResult);
      const result = (await config.effect({
        kind: request.operation,
        requestId: request.objectId,
        input: config.buildImageEffectInput(request),
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      })) as Record<string, unknown>;
      await consume.settle(result);
      if (isPlainRecord(result)) {
        await reportHostStatus(admitted.targetId, {
          id: request.objectId,
          kind: 'image',
          phase: 'succeeded',
          attempt: 1,
          result,
        });
      }
      return result;
    },
    async recoverImageObject(request) {
      await ensureStorage();
      return realExchange.recoverImageObject(request);
    },

    async admitSandboxObject(request) {
      await ensureStorage(
        request.targetId,
        isNonEmptyString(request.spec.originPhysicalEpoch)
          ? request.spec.originPhysicalEpoch
          : undefined
      );
      if (isNonEmptyString(request.spec.originPhysicalEpoch)) {
        setSessionEpoch(request.spec.originPhysicalEpoch, true);
        await ensureStorage(request.targetId);
      }
      if (!shared && coreDb) await seedModeledSandboxLineage(coreDb, request.spec);
      return realExchange.admitSandboxObject(request);
    },
    async readSandboxObjectStatus(incarnationId, targetId) {
      if (!storage) return null;
      return realExchange.readSandboxObjectStatus(incarnationId, targetId);
    },
    async withdrawSandboxObject(request) {
      await ensureStorage(request.targetId);
      return realExchange.withdrawSandboxObject(request);
    },
    async startSandboxObject(request) {
      const requestWithExtras = request as HostSandboxStartRequest & {
        readonly beforeDelivery?: (() => unknown) | undefined;
      };
      const parsedSpec = HostSandboxObjectSpecSchema.safeParse(request.spec);
      if (config.startSandbox) {
        const result = await config.startSandbox(request);
        if (parsedSpec.success) {
          await ensureStorage(request.targetId);
          const targetId = request.targetId ?? activeTargetId;
          if (!(await realExchange.readDesiredObject(targetId, parsedSpec.data.incarnationId))) {
            setSessionEpoch(parsedSpec.data.originPhysicalEpoch, true);
            await ensureStorage(request.targetId);
            if (!shared && coreDb) await seedModeledSandboxLineage(coreDb, parsedSpec.data);
            await realExchange.admitSandboxObject({
              spec: parsedSpec.data,
              ...(request.targetId ? { targetId: request.targetId } : {}),
            });
          }
        }
        return result;
      }
      await gateOptional({ beforeDelivery: requestWithExtras.beforeDelivery });
      await ensureStorage(request.targetId);
      let admittedTargetId = request.targetId ?? activeTargetId;
      if (parsedSpec.success) {
        setSessionEpoch(parsedSpec.data.originPhysicalEpoch, true);
        await ensureStorage(request.targetId);
        if (!shared && coreDb) await seedModeledSandboxLineage(coreDb, parsedSpec.data);
        const admitted = await realExchange.admitSandboxObject({
          spec: parsedSpec.data,
          ...(request.targetId ? { targetId: request.targetId } : {}),
        });
        admittedTargetId = admitted.targetId;
        const polled = await reportHostStatus(admittedTargetId, null);
        if (
          !polled.objects.some(
            (object) => object.id === parsedSpec.data.incarnationId && object.want === 'run'
          )
        ) {
          throw new Error('Modeled Host polled before Core sent Run.');
        }
      }
      const rawSpec = request.spec as Record<string, unknown>;
      const consume = trackConsume(request.consumeResult);
      const effectRequest: NanoHostSessionEffectRequest = {
        kind: 'sandbox.create',
        input: config.buildSandboxCreateEffectInput(rawSpec),
        ...(typeof rawSpec.createRequestId === 'string'
          ? { requestId: rawSpec.createRequestId }
          : {}),
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      };
      const result = (await config.effect(effectRequest)) as Record<string, unknown>;
      await consume.settle(result);
      if (parsedSpec.success && isPlainRecord(result)) {
        await reportHostStatus(admittedTargetId, {
          id: parsedSpec.data.incarnationId,
          kind: 'sandbox',
          phase: 'running',
          attempt: 1,
          facts: result,
        });
      }
      return result;
    },
    async awaitSandboxBridgeOpen(request) {
      const spec = await readAdmittedSandboxSpec(request.incarnationId);
      return (await config.effect(config.buildBridgeOpenEffectRequest(request, spec))) as Record<
        string,
        unknown
      >;
    },
    async closeSandboxBridge(request) {
      await ensureStorage();
      const existing = await realExchange.readDesiredObject(activeTargetId, request.incarnationId);
      if (existing?.kind !== 'sandbox' || existing.want !== 'forget') {
        await realExchange.withdrawSandboxObject({
          incarnationId: request.incarnationId,
          stopMode: 'live',
          operationLabel: 'bridge.close',
          ...(!existing && !shared
            ? {
                spec: buildStandaloneWithdrawSpec({
                  incarnationId: request.incarnationId,
                  sandboxId: request.sandboxId ?? request.incarnationId,
                  originPhysicalEpoch: activePhysicalEpoch,
                }),
              }
            : {}),
        });
      }
      const spec = await readAdmittedSandboxSpec(request.incarnationId);
      const result = (await config.effect(
        config.buildBridgeCloseEffectRequest(request, spec)
      )) as Record<string, unknown>;
      const reportCleanup = !shared || shared.reportCleanupStatus === true;
      if (reportCleanup && isPlainRecord(result)) {
        const current = await realExchange.readDesiredObject(activeTargetId, request.incarnationId);
        if (current?.kind === 'sandbox' && current.lastStatus?.phase !== 'absent') {
          await reportHostStatus(activeTargetId, null);
          await reportHostStatus(activeTargetId, {
            id: request.incarnationId,
            kind: 'sandbox',
            phase: 'releasing',
            attempt: 1,
            step: 'bridge.close',
            startedAtMs: 0,
            deadlineMs: 0,
          });
        }
      }
      return result;
    },
    async stopSandboxObject(request) {
      await ensureStorage();
      const explicitOriginEpoch = isNonEmptyString(request.originPhysicalEpoch)
        ? request.originPhysicalEpoch
        : undefined;
      if (explicitOriginEpoch) {
        setSessionEpoch(explicitOriginEpoch, true);
        await ensureStorage();
      }
      const existing = await realExchange.readDesiredObject(activeTargetId, request.incarnationId);
      const effectiveSandboxId = request.sandboxId ?? request.incarnationId;
      const deferStandaloneWithdraw = !existing && !explicitOriginEpoch;
      if (
        !deferStandaloneWithdraw &&
        (existing?.kind !== 'sandbox' || existing.want !== 'forget')
      ) {
        await realExchange.withdrawSandboxObject({
          incarnationId: request.incarnationId,
          stopMode: 'live',
          ...(request.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
          ...(request.deleteRequestId ? { deleteRequestId: request.deleteRequestId } : {}),
          ...(request.operationLabel ? { operationLabel: request.operationLabel } : {}),
          ...(!existing && !shared
            ? {
                spec: buildStandaloneWithdrawSpec({
                  incarnationId: request.incarnationId,
                  sandboxId: effectiveSandboxId,
                  originPhysicalEpoch: explicitOriginEpoch ?? activePhysicalEpoch,
                  deleteRequestId: request.deleteRequestId,
                }),
              }
            : {}),
        });
      }
      const result = config.stopSandbox
        ? await config.stopSandbox(request)
        : ((await config.effect(config.buildSandboxStopEffectRequest(request))) as Record<
            string,
            unknown
          >);
      const hostStatus = exactStopOrFailureStatusFromOutcome(request.incarnationId, result);
      if (
        !epochPinned &&
        hostStatus?.phase === 'absent' &&
        hostStatus.proof.kind === 'exact_stop'
      ) {
        setSessionEpoch(hostStatus.proof.observingPhysicalEpoch, false);
        await ensureStorage();
      }
      if (deferStandaloneWithdraw && !shared) {
        await realExchange.withdrawSandboxObject({
          incarnationId: request.incarnationId,
          stopMode: 'live',
          ...(request.idleDeleteReceiptRequired ? { idleDeleteReceiptRequired: true } : {}),
          ...(request.deleteRequestId ? { deleteRequestId: request.deleteRequestId } : {}),
          ...(request.operationLabel ? { operationLabel: request.operationLabel } : {}),
          spec: buildStandaloneWithdrawSpec({
            incarnationId: request.incarnationId,
            sandboxId: effectiveSandboxId,
            originPhysicalEpoch: activePhysicalEpoch,
            deleteRequestId: request.deleteRequestId,
          }),
        });
      }
      const reportCleanup = !shared || shared.reportCleanupStatus === true;
      if (hostStatus && reportCleanup) {
        await reportHostStatus(activeTargetId, null);
        await reportHostStatus(activeTargetId, hostStatus);
      }
      return result;
    },
    async recoverSandboxObject(request: HostSandboxRecoveryRequest) {
      await ensureStorage();
      return realExchange.recoverSandboxObject(request);
    },

    async admitStorageObject(request) {
      await ensureStorage(request.targetId);
      return realExchange.admitStorageObject(request);
    },
    async readStorageObjectStatus(objectId, targetId) {
      if (!storage) return null;
      return realExchange.readStorageObjectStatus(objectId, targetId);
    },
    async withdrawStorageObject(objectId, targetId) {
      await ensureStorage(targetId);
      return realExchange.withdrawStorageObject(objectId, targetId);
    },
    async runStorageObject(request) {
      const requestWithExtras = request as HostStorageRunRequest & {
        readonly consumeResult?:
          | ((value: Readonly<Record<string, unknown>>) => Promise<void>)
          | undefined;
      };
      if (config.inspectStorage && request.operation === 'storage.inspect') {
        return config.inspectStorage(request);
      }
      await ensureStorage(request.targetId);
      await realExchange.admitStorageObject(request);
      const consume = trackConsume(requestWithExtras.consumeResult);
      const effectReq = config.buildStorageEffectRequest(request);
      const result = (await config.effect({
        ...effectReq,
        ...(consume.pass ? { consumeResult: consume.pass } : {}),
      })) as Record<string, unknown>;
      await consume.settle(result);
      return result;
    },

    async admitTransferObject(request) {
      await ensureStorage(request.targetId);
      return realExchange.admitTransferObject(request);
    },
    async readTransferObjectStatus(objectId, targetId) {
      if (!storage) return null;
      return realExchange.readTransferObjectStatus(objectId, targetId);
    },
    async withdrawTransferObject(objectId, targetId) {
      await ensureStorage(targetId);
      return realExchange.withdrawTransferObject(objectId, targetId);
    },
    async runTransferObject(request) {
      await ensureStorage(request.targetId);
      await realExchange.admitTransferObject(request);
      const consume = trackConsume(request.consumeResult);
      const result = (await config.effect(
        config.buildTransferEffectRequest(request, consume.pass)
      )) as Record<string, unknown>;
      await consume.settle(result);
      return result;
    },

    createNodeDriver(targetId) {
      return {
        nodeId: targetId,
        upsertDesiredObject: (object) => this.upsertDesiredObject(targetId, object),
        advanceDesiredWant: (objectId, want) => this.advanceDesiredWant(targetId, objectId, want),
        readDesiredSet: async () => this.readDesiredSet(targetId),
        readObjectStatus: async (objectId) =>
          (await this.readDesiredObject(targetId, objectId))?.lastStatus ?? null,
        waitForObjectStatus: (objectId, predicate, signal) =>
          this.waitForObjectStatus(targetId, objectId, (status) => predicate(status), signal),
      };
    },
  };
}
