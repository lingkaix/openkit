import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { compareCodeUnits, isEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { NANOHOST_MAX_SANDBOX_SLOTS } from '@openkit/worker-protocol';
import type { Hono } from 'hono';
import { asApiError } from '../api-errors.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  ControlStoreBusyError,
  ControlStoreNoSpaceError,
} from '../storage/control-store-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from '../storage/core-write-time.js';
import { closeWorkerHoldersByLaterEpochOffMain } from '../vault/vault-claim.js';
import { emitDelayedHoldersStoppedAuditOffMain } from '../vault/vault-stop-wishes.js';
import {
  isNanoHostReadyObservation,
  type NanoHostRuntimeTargetRecord,
  readNanoHostRuntimeTargetOffMain,
  requireNanoHostPhysicalEpoch,
} from './nanohost-runtime-target.js';
import {
  type AdmittedNanoHostTransportStorage,
  transitionAdmittedNanoHostRuntimeTarget,
} from './nanohost-transport-owner.js';
import {
  isNanoHostPhysicalConnectionContext,
  type NanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from './nanohost-transport-session.js';

const HEX64_RE = /^[0-9a-f]{64}$/;
/** How long Core waits for the next report of a Host. The Host has its own limit; `tests/nanohost-core-time-limits.test.mjs` compares the two. */
export const DEFAULT_HOST_LEASE_TTL_MS = 60_000;
const HOST_LEASE_FAILURE_RETRY_MS = 1_000;
// Shared budget across the readiness write and durable verification read (< 20 s Host CORE_ANSWER_LIMIT).
const READINESS_TIMEOUT_MS = 15_000;

/** Live authenticated NanoHost readiness snapshot held for the active physical HTTP/2 session. */
export interface NanoHostLiveReadiness {
  readonly targetId: string;
  readonly deploymentId: string;
  readonly identityId: string;
  readonly physicalEpoch: string;
  readonly receiptStoreId: string;
  readonly connectionGeneration: number;
  readonly connectionId?: string | undefined;
  readonly slotCount: number;
  readonly machineMaxSandboxes: number;
  readonly deleteRepeatSupported: boolean;
  readonly liveSandboxes: readonly string[];
  readonly liveMounts: readonly string[];
  readonly physicalConnection: object;
}

/** Live controller managing per-target Host readiness state and H1 lease timers. */
export interface NanoHostTransportReadinessController {
  armBootLease(target: {
    readonly targetId: string;
    readonly deploymentId: string;
    readonly identityId: string;
    readonly physicalEpoch: string;
  }): void;
  readCurrentReadiness(targetId?: string): NanoHostLiveReadiness | null;
  readTargetReadiness(targetId: string): NanoHostLiveReadiness | null;
  listReadyTargets(): readonly NanoHostLiveReadiness[];
  /**
   * Monotonic timestamp (`performance.now()`) when a previously ready Host last became unavailable
   * (socket close, session fence, or lease expiry), or `null` when currently ready or never ready.
   */
  readLastDisconnectedAtMs(targetId?: string): number | null;
  readConnectionReadiness(physicalConnection: object): NanoHostLiveReadiness | null;
  readHostLease(
    targetId: string
  ): { readonly physicalEpoch: string; readonly loss: AbortSignal } | undefined;
  /**
   * Counts one report of the Host at the moment in which it arrives. Only a healthy report that is newer
   * than every earlier one on its connection gives the Host more time, and it gives nothing else.
   */
  reportArrived(
    physicalConnection: object,
    report: { readonly seq: number; readonly healthy: boolean }
  ): void;
  stop(): void;
}

class ReadinessRouteError extends Error {
  constructor(
    readonly status: 400 | 409 | 503,
    readonly code: string,
    message: string,
    options?: ErrorOptions & { readonly alreadyLogged?: boolean }
  ) {
    super(message, options);
    this.name = 'ReadinessRouteError';
    this.alreadyLogged = options?.alreadyLogged === true;
  }

  readonly alreadyLogged: boolean;
}

interface HostLease {
  readonly targetId: string;
  readonly deploymentId: string;
  readonly identityId: string;
  readonly physicalEpoch: string;
  readonly loss: AbortController;
  readonly deadline: number;
}

/**
 * Registers `POST /api/nanohost/transport/session/readiness` on the private NanoHost listener
 * and manages the authoritative live readiness state and H1 lease timer off-Main.
 */
export function registerNanoHostTransportReadinessRoute(input: {
  readonly app: Hono<{ Variables: AuthVariables }>;
  readonly dataRoot: string;
  readonly nativeStorage: AdmittedNanoHostTransportStorage;
  readonly nanoHostConfig?: OpenKitNanoHostConfig;
  readonly readConfiguredMaxSandboxes?: () => number | undefined;
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
  readonly hostLeaseTtlMs?: number;
}): NanoHostTransportReadinessController {
  const claimedReadyConnections = new WeakSet<object>();
  const readyByConnection = new WeakMap<object, NanoHostLiveReadiness>();
  const latestReportSeq = new WeakMap<object, number>();
  const hostLeaseTtlMs = input.hostLeaseTtlMs ?? DEFAULT_HOST_LEASE_TTL_MS;
  const readinessByTarget = new Map<string, NanoHostLiveReadiness>();
  const hadReadyTarget = new Set<string>();
  const lastClearedAtByTarget = new Map<string, number>();
  const leaseByTarget = new Map<string, HostLease>();
  const leaseTimerByTarget = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;

  /** Whether the time of this target's Epoch is over, also while its loss is not stored yet. */
  const wasSilentTooLong = (targetId: string, physicalEpoch: string): boolean => {
    const lease = leaseByTarget.get(targetId);
    return lease?.physicalEpoch === physicalEpoch && performance.now() >= lease.deadline;
  };

  const scheduleHostLeaseTimer = (lease: HostLease, delayMs: number): void => {
    if (stopped) return;
    const existingTimer = leaseTimerByTarget.get(lease.targetId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      if (stopped || leaseByTarget.get(lease.targetId) !== lease) return;
      leaseTimerByTarget.delete(lease.targetId);
      const remaining = lease.deadline - performance.now();
      if (remaining > 0) {
        scheduleHostLeaseTimer(lease, remaining);
        return;
      }
      const retryAfterFailure = () => {
        if (!stopped && leaseByTarget.get(lease.targetId) === lease) {
          scheduleHostLeaseTimer(lease, HOST_LEASE_FAILURE_RETRY_MS);
        }
      };
      void transitionAdmittedNanoHostRuntimeTarget(input.nativeStorage, {
        kind: 'lease-expired',
        targetId: lease.targetId,
        expectedPhysicalEpoch: lease.physicalEpoch,
        observedAt: new Date().toISOString(),
      }).then((result) => {
        if (stopped || leaseByTarget.get(lease.targetId) !== lease) return;
        if (result.state !== 'ready') {
          retryAfterFailure();
          return;
        }
        // The Epoch of this lease is over when the store no longer names it, whoever ended it.
        if (result.value?.physicalEpoch === lease.physicalEpoch) {
          retryAfterFailure();
          return;
        }
        const live = readinessByTarget.get(lease.targetId);
        if (live?.physicalEpoch === lease.physicalEpoch) {
          readinessByTarget.delete(lease.targetId);
          lastClearedAtByTarget.set(lease.targetId, performance.now());
        }
        lease.loss.abort();
      }, retryAfterFailure);
    }, delayMs);
    timer.unref?.();
    leaseTimerByTarget.set(lease.targetId, timer);
  };

  const armHostLease = (
    target: {
      readonly targetId: string;
      readonly deploymentId: string;
      readonly identityId: string;
    },
    physicalEpoch: string,
    loss = new AbortController()
  ): void => {
    const lease: HostLease = {
      ...target,
      physicalEpoch,
      loss,
      deadline: performance.now() + hostLeaseTtlMs,
    };
    leaseByTarget.set(target.targetId, lease);
    scheduleHostLeaseTimer(lease, hostLeaseTtlMs);
  };

  const verifyDurableReadiness = async (
    readiness: NanoHostLiveReadiness,
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<NanoHostRuntimeTargetRecord> => {
    const budgetMs = Math.ceil(remainingTimeMs(deadline));
    if (budgetMs <= 0) {
      throw new ReadinessRouteError(
        503,
        'nanohost_transport_storage_unavailable',
        'NanoHost RuntimeTarget storage is unavailable.'
      );
    }
    let target: NanoHostRuntimeTargetRecord | null;
    try {
      target = await readNanoHostRuntimeTargetOffMain(input.dataRoot, readiness.targetId, {
        ...(signal ? { signal } : {}),
        timeoutMs: budgetMs,
      });
    } catch (cause) {
      throw new ReadinessRouteError(
        503,
        'nanohost_transport_storage_unavailable',
        'NanoHost RuntimeTarget storage is unavailable.',
        { cause }
      );
    }
    if (
      !target ||
      target.targetId !== readiness.targetId ||
      target.identityId !== readiness.identityId ||
      target.deploymentId !== readiness.deploymentId ||
      target.connectionGeneration !== readiness.connectionGeneration ||
      target.physicalEpoch !== readiness.physicalEpoch ||
      target.receiptStoreId !== readiness.receiptStoreId ||
      !isNanoHostReadyObservation(
        { ...target, liveSandboxes: readiness.liveSandboxes, liveMounts: readiness.liveMounts },
        true
      )
    ) {
      throw new ReadinessRouteError(
        409,
        'nanohost_readiness_rejected',
        'NanoHost readiness has no current physical Epoch authority.'
      );
    }
    return target;
  };

  input.app.all('/api/nanohost/transport/session/readiness', async (c) => {
    if (c.req.method !== 'POST') {
      return c.body(null, 405, { allow: 'POST' });
    }
    try {
      const readinessDeadline = deadlineFromTimeoutMs(READINESS_TIMEOUT_MS);
      if (!input.nanoHostConfig) {
        throw new ReadinessRouteError(
          503,
          'nanohost_transport_storage_unavailable',
          'NanoHost RuntimeTarget readiness is unavailable.'
        );
      }
      if (c.req.header('content-type') !== 'application/json') {
        throw new ReadinessRouteError(
          400,
          'nanohost_readiness_invalid_request',
          'NanoHost readiness content type must be application/json.'
        );
      }
      const physicalConnection = readNanoHostPhysicalConnectionContext(
        (c.env as { readonly incoming?: unknown } | undefined)?.incoming
      );
      if (!physicalConnection || !isNanoHostPhysicalConnectionContext(physicalConnection)) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness requires a native physical connection.'
        );
      }
      if (!input.sessionAuthority.mayCarryWork(physicalConnection)) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost physical connection is not authoritative.'
        );
      }
      const connectionGeneration = input.sessionAuthority.connectionGeneration(physicalConnection);
      if (connectionGeneration === null) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness connection generation is unavailable.'
        );
      }
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (cause) {
        throw new ReadinessRouteError(
          400,
          'nanohost_readiness_invalid_request',
          'NanoHost readiness body is invalid.',
          { cause }
        );
      }
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new ReadinessRouteError(
          400,
          'nanohost_readiness_invalid_request',
          'NanoHost readiness body must be an object.'
        );
      }
      const readiness = rawBody as Record<string, unknown>;
      if (typeof readiness.physicalEpoch !== 'string') {
        throw new ReadinessRouteError(
          400,
          'nanohost_readiness_invalid_request',
          'NanoHost readiness body requires physicalEpoch.'
        );
      }
      let physicalEpoch: string;
      try {
        physicalEpoch = requireNanoHostPhysicalEpoch(readiness.physicalEpoch);
      } catch (cause) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness physicalEpoch is invalid.',
          { cause }
        );
      }
      if (
        typeof readiness.receiptStoreId !== 'string' ||
        !HEX64_RE.test(readiness.receiptStoreId)
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness receipt store identity is invalid.'
        );
      }
      const receiptStoreId = readiness.receiptStoreId;
      if (
        typeof readiness.freshEmpty !== 'boolean' ||
        typeof readiness.predecessorFenced !== 'boolean' ||
        typeof readiness.ready !== 'boolean'
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness requires Host-reported freshEmpty, predecessorFenced, and ready booleans.'
        );
      }
      if (
        typeof readiness.hostSequence !== 'number' ||
        !Number.isSafeInteger(readiness.hostSequence) ||
        readiness.hostSequence < 1
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness requires a positive hostSequence.'
        );
      }
      if (
        !Array.isArray(readiness.liveSandboxes) ||
        !readiness.liveSandboxes.every((item): item is string => isEntityId('sbxi', item)) ||
        !Array.isArray(readiness.liveMounts) ||
        !readiness.liveMounts.every((item): item is string => typeof item === 'string')
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost readiness requires Host-reported liveSandboxes and liveMounts inventories.'
        );
      }
      const advertisedSlots = readiness.slotCount;
      if (
        typeof advertisedSlots !== 'number' ||
        !Number.isSafeInteger(advertisedSlots) ||
        advertisedSlots < 1 ||
        advertisedSlots > NANOHOST_MAX_SANDBOX_SLOTS
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          `NanoHost readiness slotCount must be an integer between 1 and ${NANOHOST_MAX_SANDBOX_SLOTS}.`
        );
      }
      const rawMachineMax = readiness.machineMaxSandboxes;
      if (
        rawMachineMax !== undefined &&
        (typeof rawMachineMax !== 'number' ||
          !Number.isSafeInteger(rawMachineMax) ||
          rawMachineMax < advertisedSlots ||
          rawMachineMax > NANOHOST_MAX_SANDBOX_SLOTS)
      ) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          `NanoHost readiness machineMaxSandboxes must be an integer between slotCount and ${NANOHOST_MAX_SANDBOX_SLOTS}.`
        );
      }
      const machineMaxSandboxes = rawMachineMax ?? advertisedSlots;
      const configuredMaxSandboxes = input.readConfiguredMaxSandboxes
        ? input.readConfiguredMaxSandboxes()
        : input.nanoHostConfig.maxSandboxes;
      const effectiveSlotCount =
        configuredMaxSandboxes !== undefined
          ? Math.min(configuredMaxSandboxes, advertisedSlots, NANOHOST_MAX_SANDBOX_SLOTS)
          : Math.min(advertisedSlots, NANOHOST_MAX_SANDBOX_SLOTS);
      if (claimedReadyConnections.has(physicalConnection)) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost physical connection already claimed Ready.'
        );
      }
      claimedReadyConnections.add(physicalConnection);

      const sessionIdentity = input.sessionAuthority.sessionIdentity?.(physicalConnection) ?? null;
      const identityId = sessionIdentity?.identityId || input.nanoHostConfig?.identityId;
      const targetId = sessionIdentity?.targetId || identityId;
      const deploymentId = sessionIdentity?.deploymentId || input.nanoHostConfig?.deploymentId;
      if (!identityId || !targetId || !deploymentId) {
        throw new ReadinessRouteError(
          503,
          'nanohost_transport_storage_unavailable',
          'NanoHost deployment identity is not configured.'
        );
      }
      const applied = await transitionAdmittedNanoHostRuntimeTarget(
        input.nativeStorage,
        {
          kind: 'ready',
          connectionGeneration,
          slotCount: effectiveSlotCount,
          deploymentId,
          freshEmpty: readiness.freshEmpty,
          identityId,
          observedAt: new Date().toISOString(),
          physicalEpoch,
          receiptStoreId,
          predecessorFenced: readiness.predecessorFenced,
          ready: readiness.ready,
          hostSequence: readiness.hostSequence,
          liveSandboxes: readiness.liveSandboxes,
          liveMounts: readiness.liveMounts,
          targetId,
        },
        { deadline: readinessDeadline, signal: c.req.raw.signal }
      );
      if (applied.state !== 'ready') {
        throw new ReadinessRouteError(
          503,
          'nanohost_transport_storage_unavailable',
          'NanoHost RuntimeTarget readiness is unavailable.',
          { alreadyLogged: true }
        );
      }
      if (!applied.value?.ready) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost RuntimeTarget readiness was refused.'
        );
      }
      if (!input.sessionAuthority.mayCarryWork(physicalConnection)) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost physical connection is no longer authoritative.'
        );
      }
      const connectionId = input.sessionAuthority.connectionId?.(physicalConnection) ?? undefined;
      const accepted: NanoHostLiveReadiness = {
        targetId,
        deploymentId,
        identityId,
        physicalEpoch,
        receiptStoreId,
        connectionGeneration,
        ...(connectionId ? { connectionId } : {}),
        slotCount: effectiveSlotCount,
        machineMaxSandboxes,
        deleteRepeatSupported: readiness.deleteRepeat === true,
        liveSandboxes: readiness.liveSandboxes,
        liveMounts: readiness.liveMounts,
        physicalConnection,
      };
      await verifyDurableReadiness(accepted, readinessDeadline, c.req.raw.signal);
      // A Host accepted on a newer Epoch with the same receiptStoreId proves all earlier-Epoch Workers ended (`A-VLT-10`).
      const laterEpochClosed = await closeWorkerHoldersByLaterEpochOffMain(input.dataRoot, {
        hostId: targetId,
        receiptStoreId,
        newPhysicalEpoch: physicalEpoch,
      }).catch((error) => {
        logRedactedErrorCause('vault.host_later_epoch_holder_close_failed', error, { targetId });
        return null;
      });
      if (laterEpochClosed && laterEpochClosed.endedStopWishUses.length > 0) {
        await emitDelayedHoldersStoppedAuditOffMain(input.dataRoot, {
          endedStopWishUses: laterEpochClosed.endedStopWishUses,
        }).catch((error) =>
          logRedactedErrorCause('vault.delayed_holders_stopped_audit_failed', error, { targetId })
        );
      }
      if (!input.sessionAuthority.mayCarryWork(physicalConnection)) {
        throw new ReadinessRouteError(
          409,
          'nanohost_readiness_rejected',
          'NanoHost physical connection is no longer authoritative.'
        );
      }
      const tenureBinding = input.sessionAuthority.bindSessionTargetTenure?.(physicalConnection, {
        targetId,
        deploymentId,
        physicalEpoch,
        receiptStoreId,
      });
      if (tenureBinding) {
        input.nativeStorage.publicationBarrier?.registerActiveConnection({
          ...tenureBinding,
          connectionGeneration,
        });
      }
      readyByConnection.set(physicalConnection, accepted);
      readinessByTarget.set(targetId, accepted);
      hadReadyTarget.add(targetId);
      const conn = physicalConnection as { once?(event: 'close', listener: () => void): unknown };
      conn.once?.('close', () => {
        readyByConnection.delete(physicalConnection);
        if (readinessByTarget.get(targetId)?.physicalConnection === physicalConnection) {
          readinessByTarget.delete(targetId);
          lastClearedAtByTarget.set(targetId, performance.now());
        }
      });

      const previous = leaseByTarget.get(targetId);
      if (previous?.physicalEpoch !== physicalEpoch || previous.loss.signal.aborted) {
        armHostLease({ targetId, deploymentId, identityId }, physicalEpoch);
        previous?.loss.abort();
      }
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof ReadinessRouteError) {
        if (error.status === 503 && !error.alreadyLogged) {
          try {
            logRedactedErrorCause(
              'nanohost_transport_readiness_storage_unavailable',
              error.cause ?? error,
              { code: error.code }
            );
          } catch {
            // A cause log cannot replace the fixed result.
          }
        }
        return asApiError(error.message, error.code, error.status);
      }
      if (error instanceof StorageOperationRefusalError) {
        return asApiError(
          'NanoHost RuntimeTarget readiness was refused.',
          'nanohost_readiness_rejected',
          409
        );
      }
      if (
        error instanceof ControlStoreBusyError ||
        error instanceof ControlStoreNoSpaceError ||
        (error instanceof ControlStoreWorkerError &&
          error.code !== 'precondition' &&
          error.code !== 'invalid-request' &&
          error.code !== 'constraint')
      ) {
        try {
          logRedactedErrorCause('nanohost_transport_readiness_storage_unavailable', error, {
            stage: 'readiness',
          });
        } catch {
          // A cause log cannot replace the fixed result.
        }
        return asApiError(
          'NanoHost RuntimeTarget storage is unavailable.',
          'nanohost_transport_storage_unavailable',
          503
        );
      }
      return asApiError(
        'NanoHost RuntimeTarget readiness was refused.',
        'nanohost_readiness_rejected',
        409
      );
    }
  });

  const readTargetReadiness = (targetId: string): NanoHostLiveReadiness | null => {
    const live = readinessByTarget.get(targetId);
    if (!live) return null;
    if (!input.sessionAuthority.mayCarryWork(live.physicalConnection)) {
      readinessByTarget.delete(targetId);
      lastClearedAtByTarget.set(
        targetId,
        input.sessionAuthority.lastDisconnectedAtMs?.() ?? performance.now()
      );
      return null;
    }
    if (wasSilentTooLong(targetId, live.physicalEpoch)) return null;
    return live;
  };

  const listReadyTargets = (): readonly NanoHostLiveReadiness[] => {
    const ready: NanoHostLiveReadiness[] = [];
    for (const targetId of [...readinessByTarget.keys()]) {
      const live = readTargetReadiness(targetId);
      if (live) ready.push(live);
    }
    ready.sort((a, b) => compareCodeUnits(a.targetId, b.targetId));
    return ready;
  };

  const readCurrentReadiness = (targetId?: string): NanoHostLiveReadiness | null => {
    if (targetId !== undefined) return readTargetReadiness(targetId);
    const preferred = input.nanoHostConfig?.identityId;
    if (preferred) {
      const configuredReady = readTargetReadiness(preferred);
      if (configuredReady) return configuredReady;
    }
    return listReadyTargets()[0] ?? null;
  };

  return {
    armBootLease: (target) => {
      if (stopped || leaseByTarget.has(target.targetId)) return;
      armHostLease(target, target.physicalEpoch);
    },
    readCurrentReadiness,
    readTargetReadiness,
    listReadyTargets,
    readLastDisconnectedAtMs: (targetId?: string) => {
      if (targetId !== undefined) {
        if (readTargetReadiness(targetId)) return null;
        if (!hadReadyTarget.has(targetId)) return null;
        return lastClearedAtByTarget.get(targetId) ?? null;
      }
      if (listReadyTargets().length > 0) return null;
      if (hadReadyTarget.size === 0) return null;
      let latest = input.sessionAuthority.lastDisconnectedAtMs?.() ?? null;
      for (const clearedAt of lastClearedAtByTarget.values()) {
        latest = latest === null ? clearedAt : Math.max(latest, clearedAt);
      }
      return latest;
    },
    readConnectionReadiness: (physicalConnection) => {
      const readiness = readyByConnection.get(physicalConnection);
      if (!readiness) return null;
      if (!input.sessionAuthority.mayCarryWork(physicalConnection)) return null;
      if (wasSilentTooLong(readiness.targetId, readiness.physicalEpoch)) return null;
      return readiness;
    },
    readHostLease: (targetId) => {
      const lease = leaseByTarget.get(targetId);
      if (!lease) return undefined;
      return { physicalEpoch: lease.physicalEpoch, loss: lease.loss.signal };
    },
    reportArrived: (physicalConnection, { seq, healthy }) => {
      if (seq <= (latestReportSeq.get(physicalConnection) ?? 0)) return;
      latestReportSeq.set(physicalConnection, seq);
      const ready = readyByConnection.get(physicalConnection);
      if (!ready) return;
      const lease = leaseByTarget.get(ready.targetId);
      if (
        !healthy ||
        stopped ||
        !lease ||
        lease.physicalEpoch !== ready.physicalEpoch ||
        wasSilentTooLong(ready.targetId, lease.physicalEpoch)
      ) {
        return;
      }
      armHostLease(lease, lease.physicalEpoch, lease.loss);
    },
    stop: () => {
      stopped = true;
      readinessByTarget.clear();
      for (const timer of leaseTimerByTarget.values()) {
        clearTimeout(timer);
      }
      leaseTimerByTarget.clear();
      leaseByTarget.clear();
    },
  };
}
