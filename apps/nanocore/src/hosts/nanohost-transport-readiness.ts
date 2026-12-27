import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { isEntityId } from '@openkit/protocol';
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

/** Live controller managing Host readiness state and the H1 lease timer. */
export interface NanoHostTransportReadinessController {
  armBootLease(target: {
    readonly targetId: string;
    readonly deploymentId: string;
    readonly identityId: string;
    readonly physicalEpoch: string;
  }): void;
  readCurrentReadiness(): NanoHostLiveReadiness | null;
  /**
   * Monotonic timestamp (`performance.now()`) when a previously ready Host last became unavailable
   * (socket close, session fence, or lease expiry), or `null` when currently ready or never ready.
   */
  readLastDisconnectedAtMs(): number | null;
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
  let currentReadiness: NanoHostLiveReadiness | null = null;
  let hadReadySession = false;
  let lastReadinessClearedAtMs: number | null = null;
  let hostLease: HostLease | null = null;
  let hostLeaseTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  /** Whether the time of this Epoch is over, also while its loss is not stored yet. */
  const wasSilentTooLong = (physicalEpoch: string): boolean =>
    hostLease?.physicalEpoch === physicalEpoch && performance.now() >= hostLease.deadline;

  const scheduleHostLeaseTimer = (lease: HostLease, delayMs: number): void => {
    if (stopped) return;
    if (hostLeaseTimer) clearTimeout(hostLeaseTimer);
    hostLeaseTimer = setTimeout(() => {
      if (stopped || hostLease !== lease) return;
      hostLeaseTimer = null;
      const remaining = lease.deadline - performance.now();
      if (remaining > 0) {
        scheduleHostLeaseTimer(lease, remaining);
        return;
      }
      const retryAfterFailure = () => {
        if (!stopped && hostLease === lease) {
          scheduleHostLeaseTimer(lease, HOST_LEASE_FAILURE_RETRY_MS);
        }
      };
      void transitionAdmittedNanoHostRuntimeTarget(input.nativeStorage, {
        kind: 'lease-expired',
        targetId: lease.targetId,
        expectedPhysicalEpoch: lease.physicalEpoch,
        observedAt: new Date().toISOString(),
      }).then((result) => {
        if (stopped || hostLease !== lease) return;
        if (result.state !== 'ready') {
          retryAfterFailure();
          return;
        }
        // The Epoch of this lease is over when the store no longer names it, whoever ended it.
        if (result.value?.physicalEpoch === lease.physicalEpoch) {
          retryAfterFailure();
          return;
        }
        if (currentReadiness?.physicalEpoch === lease.physicalEpoch) {
          currentReadiness = null;
          lastReadinessClearedAtMs = performance.now();
        }
        lease.loss.abort();
      }, retryAfterFailure);
    }, delayMs);
    hostLeaseTimer.unref?.();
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
    hostLease = {
      ...target,
      physicalEpoch,
      loss,
      deadline: performance.now() + hostLeaseTtlMs,
    };
    scheduleHostLeaseTimer(hostLease, hostLeaseTtlMs);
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

      const targetId = input.nanoHostConfig.identityId;
      const deploymentId = input.nanoHostConfig.deploymentId;
      const identityId = input.nanoHostConfig.identityId;
      if (!deploymentId) {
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
      currentReadiness = accepted;
      hadReadySession = true;
      const conn = physicalConnection as { once?(event: 'close', listener: () => void): unknown };
      conn.once?.('close', () => {
        readyByConnection.delete(physicalConnection);
        if (currentReadiness?.physicalConnection === physicalConnection) {
          currentReadiness = null;
          lastReadinessClearedAtMs = performance.now();
        }
      });

      const previous = hostLease;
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

  return {
    armBootLease: (target) => {
      if (stopped || hostLease) return;
      armHostLease(target, target.physicalEpoch);
    },
    readCurrentReadiness: () => {
      if (!currentReadiness) return null;
      if (!input.sessionAuthority.mayCarryWork(currentReadiness.physicalConnection)) {
        currentReadiness = null;
        lastReadinessClearedAtMs =
          input.sessionAuthority.lastDisconnectedAtMs?.() ?? performance.now();
        return null;
      }
      if (wasSilentTooLong(currentReadiness.physicalEpoch)) return null;
      return currentReadiness;
    },
    readLastDisconnectedAtMs: () => {
      if (currentReadiness) {
        if (input.sessionAuthority.mayCarryWork(currentReadiness.physicalConnection)) {
          return null;
        }
        currentReadiness = null;
        lastReadinessClearedAtMs =
          input.sessionAuthority.lastDisconnectedAtMs?.() ?? performance.now();
      }
      if (!hadReadySession) return null;
      const authorityClosedAt = input.sessionAuthority.lastDisconnectedAtMs?.() ?? null;
      if (authorityClosedAt === null) return lastReadinessClearedAtMs;
      if (lastReadinessClearedAtMs === null) return authorityClosedAt;
      return Math.max(authorityClosedAt, lastReadinessClearedAtMs);
    },
    readConnectionReadiness: (physicalConnection) => {
      const readiness = readyByConnection.get(physicalConnection);
      if (!readiness) return null;
      if (!input.sessionAuthority.mayCarryWork(physicalConnection)) return null;
      if (wasSilentTooLong(readiness.physicalEpoch)) return null;
      return readiness;
    },
    readHostLease: (targetId) => {
      if (!hostLease || hostLease.targetId !== targetId) return undefined;
      return { physicalEpoch: hostLease.physicalEpoch, loss: hostLease.loss.signal };
    },
    reportArrived: (physicalConnection, { seq, healthy }) => {
      if (seq <= (latestReportSeq.get(physicalConnection) ?? 0)) return;
      latestReportSeq.set(physicalConnection, seq);
      const { physicalEpoch } = readyByConnection.get(physicalConnection) ?? {};
      if (
        !healthy ||
        stopped ||
        !hostLease ||
        hostLease.physicalEpoch !== physicalEpoch ||
        wasSilentTooLong(hostLease.physicalEpoch)
      ) {
        return;
      }
      armHostLease(hostLease, hostLease.physicalEpoch, hostLease.loss);
    },
    stop: () => {
      stopped = true;
      currentReadiness = null;
      if (hostLeaseTimer) {
        clearTimeout(hostLeaseTimer);
        hostLeaseTimer = null;
      }
      hostLease = null;
    },
  };
}
