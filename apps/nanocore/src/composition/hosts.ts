import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { createNanoHostCalls, type NanoHostCalls } from '../hosts/nanohost-calls.js';
import {
  readNanoHostDesiredObjectOffMain,
  readWorkerImageSettlementOffMain,
  recordWorkerImageSettlementOffMain,
} from '../hosts/nanohost-desired-objects-storage-ops.js';
import {
  NanoHostEffectNotEnqueuedError,
  workerEnvironmentEffectRequestId,
} from '../hosts/nanohost-effect-identity.js';
import {
  listNanoHostRuntimeTargetsOffMain,
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../hosts/nanohost-lifecycle.js';
import {
  createNanoHostObjectExchange,
  type NanoHostExchangeReadiness,
  type NanoHostObjectExchange,
  NanoHostObjectExchangeError,
  validatePreparedImageAdmission,
} from '../hosts/nanohost-object-exchange.js';
import {
  createNanoHostOperationImplementations,
  type NanoHostAdministratorEnroll,
} from '../hosts/nanohost-operations.js';
import type { NanoHostRuntimeTargetReadResult } from '../hosts/nanohost-runtime-target-status.js';
import { registerNanoHostTransportAdmissionRoutes } from '../hosts/nanohost-transport-admission.js';
import { nanoHostTransportAdminFacts } from '../hosts/nanohost-transport-codecs.js';
import { fenceNanoHostTransportAuthority } from '../hosts/nanohost-transport-lifecycle.js';
import {
  mutateNanoHostTransportOffMain,
  recordNanoHostTransportAuditOffMain,
} from '../hosts/nanohost-transport-native.js';
import {
  createNanoHostTransferStagers,
  registerNanoHostTransportObjectRoutes,
} from '../hosts/nanohost-transport-objects.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
  registerOwnerPublicationBarrier,
  type TargetPublicationBarrierController,
} from '../hosts/nanohost-transport-owner.js';
import {
  type NanoHostLiveReadiness,
  type NanoHostTransportReadinessController,
  registerNanoHostTransportReadinessRoute,
} from '../hosts/nanohost-transport-readiness.js';
import {
  createNanoHostTransportSessionAuthority,
  hasConsumedNanoHostPhysicalAdmission,
  type NanoHostTransportSessionAuthority,
} from '../hosts/nanohost-transport-session.js';
import { prepareNanoHostTransportWriter } from '../hosts/nanohost-transport-token-store.js';
import { OperationError } from '../operation-error.js';
import { readWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { remainingTimeMs } from '../storage/core-write-time.js';
import type { StorageResult } from '../storage/storage-owner.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live Hosts authority exported to later owner modules (for example Execution). */
export interface HostsCoreModule extends CoreModule {
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
  readonly publicationBarrier: TargetPublicationBarrierController;
  readonly nativeStorage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
  readonly objectExchange: NanoHostObjectExchange;
  /** Startup membership and credential slots stay fixed until restart. */
  readonly configured:
    | (NonNullable<ReturnType<typeof configuredHost>> & {
        readonly identities: ReadonlySet<string>;
      })
    | undefined;
  /** What this process heard of its Hosts. */
  readonly calls: NanoHostCalls;
  readonly readCurrentReadiness: (targetId?: string) => NanoHostLiveReadiness | null;
  readonly listReadyTargets: () => readonly NanoHostLiveReadiness[];
  readonly readLastDisconnectedAtMs?: (targetId?: string) => number | null;
  /**
   * Tells once how the time of this Epoch ended: a new one took its place, or Core gave the Host up. The
   * same Epoch can come back after that, but nothing of its earlier work goes on. Returns how to stop
   * the watch.
   */
  readonly watchEpochEnd: (
    targetId: string,
    physicalEpoch: string,
    onEnd: (end: 'replaced' | 'lost') => void
  ) => () => void;
  readonly readNanoHostTargetAsync: (
    targetId: string,
    signal?: AbortSignal
  ) => Promise<NanoHostRuntimeTargetReadResult>;
  readonly onStoragePurgeObserved?: (
    listener: (input: {
      readonly targetId: string;
      readonly objectId: string;
      readonly storageRef: string;
      readonly observedAt: string;
    }) => void | Promise<void>
  ) => () => void;
}

/**
 * The Host of the current configuration. An operator does not have to name the deployment there: the
 * Data Root says which one it is.
 */
export function configuredHost({
  deploymentId,
  runtimeConfig,
}: Pick<CoreServices, 'deploymentId' | 'runtimeConfig'>) {
  const authored = runtimeConfig.current().openKitConfig.nanohost;
  return authored && { ...authored, deploymentId: authored.deploymentId ?? deploymentId };
}

/** Hosts: NanoHost enrollment, transport credentials, session admission, and RuntimeTarget status. */
export function createHostsModule(services: CoreServices): HostsCoreModule {
  const { dataRoot, fileAdmission, mode, runtimeConfig } = services;
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const calls = createNanoHostCalls();
  const publicationBarrier = createTargetPublicationBarrier();
  const storagePurgeListeners = new Set<
    (input: {
      readonly targetId: string;
      readonly objectId: string;
      readonly storageRef: string;
      readonly observedAt: string;
    }) => void | Promise<void>
  >();
  const nanoHostConfig = configuredHost(services);
  const configured = nanoHostConfig && {
    ...nanoHostConfig,
    identities: new Set([
      nanoHostConfig.identityId,
      ...(nanoHostConfig.additionalIdentityIds ?? []),
    ]),
  };
  const canAdmit = (identityId: string, deploymentId: string) =>
    !!configured &&
    configured.identities.has(identityId) &&
    deploymentId === services.deploymentId &&
    deploymentId === configured.deploymentId &&
    !nanoHostRestartRequired();
  sessionAuthority.bindPublicationBarrier?.(publicationBarrier);

  const owner: AdmittedNanoHostTransportStorage['owner'] = {
    allocateTransportConnection: async (_kernel, request, connection, _allocationId, options) => {
      const closed = () => connection.destroyed || connection.closed;
      if (
        !hasConsumedNanoHostPhysicalAdmission(connection) ||
        closed() ||
        request.targetId !== request.identityId ||
        !canAdmit(request.identityId, request.deploymentId)
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const timeoutMs = options?.deadline
        ? Math.ceil(remainingTimeMs(options.deadline))
        : undefined;
      if (timeoutMs !== undefined && timeoutMs <= 0) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
      const target = await mutateNanoHostRuntimeTargetOffMain(dataRoot, request, {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (!target) {
        throw new ControlStoreWorkerError('owner-recovery-required', 'unknown');
      }
      let consumed = false;
      return {
        target,
        closeDisconnected: async (authoritativeGeneration) => {
          if (consumed || !closed()) {
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          }
          consumed = true;
          await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
            kind: 'close',
            targetId: target.targetId,
            closedGeneration: target.connectionGeneration,
            authoritativeGeneration,
            observedAt: new Date().toISOString(),
          });
        },
      };
    },
    readSnapshot: async () => ({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'missing',
    }),
    readIngressSealed: async () => ({
      state: 'unavailable',
      owner: 'nanohost',
      reason: 'missing',
    }),
    readRuntimeTarget: async (targetId) => {
      try {
        const value = await readNanoHostRuntimeTargetOffMain(dataRoot, targetId);
        return { state: 'ready', value };
      } catch {
        return { state: 'unavailable', owner: 'nanohost', reason: 'missing' };
      }
    },
    transport: async (input) => {
      if (input.kind === 'lifecycle-audit' || input.kind === 'decommission-audit') {
        await recordNanoHostTransportAuditOffMain(dataRoot, input);
        return { kind: 'audit' };
      }
      return mutateNanoHostTransportOffMain(dataRoot, input);
    },
    harnessLifecycle: async () => {
      throw new OperationError(
        'nanohost_transport_storage_unavailable',
        'NanoHost harness lifecycle is unavailable.',
        503
      );
    },
    transitionRuntimeTarget: async (_kernel, original) => ({
      state: 'ready',
      value: await mutateNanoHostRuntimeTargetOffMain(dataRoot, original),
    }),
  };
  registerOwnerPublicationBarrier(owner, publicationBarrier);

  const nativeStorage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage> = {
    state: 'ready',
    value: {
      dataRoot,
      publicationBarrier,
      owner,
      kernel: {},
    },
  };

  const nanoHostRestartRequired = runtimeConfig.bindNanoHostTransportFence(async () => {
    if (!configured) return;
    // Fence every live connection before waiting for any durable close acknowledgement.
    const observedAt = new Date().toISOString();
    const outcomes = await Promise.allSettled(
      Array.from(configured.identities, (identityId) =>
        fenceNanoHostTransportAuthority(
          nativeStorage.value,
          sessionAuthority,
          identityId,
          observedAt
        )
      )
    );
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
  });
  const admitNanoHostSession = sessionAuthority.admit.bind(sessionAuthority);
  sessionAuthority.admit = (input) =>
    nanoHostRestartRequired()
      ? {
          connectionGeneration: input.connectionGeneration,
          identityId: input.identityId,
          role: 'rejected',
        }
      : admitNanoHostSession(input);

  const readNanoHostTargetAsync = async (
    targetId: string,
    signal?: AbortSignal
  ): Promise<NanoHostRuntimeTargetReadResult> => {
    try {
      const value = await readNanoHostRuntimeTargetOffMain(dataRoot, targetId, {
        ...(signal ? { signal } : {}),
      });
      return { state: 'value', value };
    } catch (error) {
      const heldCategory = scopeAuthorityFailure(dataRoot, 'extension', 'nanohost')?.reasonCategory;
      if (
        heldCategory === 'corrupt' ||
        heldCategory === 'unsupported' ||
        heldCategory === 'migration-failed'
      ) {
        return { state: 'failed-verification', reason: heldCategory };
      }
      if (heldCategory === 'missing' || heldCategory === 'full') {
        return { state: 'unavailable', reason: heldCategory };
      }
      if (error instanceof ControlStoreWorkerError) {
        if (error.code === 'integrity') return { state: 'failed-verification', reason: 'corrupt' };
        if (error.code === 'owner-unsupported')
          return { state: 'failed-verification', reason: 'unsupported' };
        if (error.code === 'not-open') return { state: 'unavailable', reason: 'missing' };
      }
      return { state: 'unavailable', reason: 'nanohost_storage_unavailable' };
    }
  };

  const commitEnroll: NanoHostAdministratorEnroll = async ({ actor, ...enrollment }) => {
    const writer = await prepareNanoHostTransportWriter({ dataRoot });
    const result = await writer.submit({
      ...enrollment,
      actor: nanoHostTransportAdminFacts(actor),
    });
    if (result.kind !== 'record') {
      throw new OperationError(
        'nanohost_transport_storage_unavailable',
        'NanoHost enrollment returned an unexpected result.',
        503
      );
    }
    return result;
  };

  const administratorTransport = {
    storage: nativeStorage,
    submit: async (
      input: Parameters<AdmittedNanoHostTransportStorage['owner']['transport']>[0]
    ) => {
      const writer = await prepareNanoHostTransportWriter({ dataRoot });
      return writer.submit(input);
    },
  };

  let readinessController: NanoHostTransportReadinessController | null = null;

  const toExchangeReadiness = (live: NanoHostLiveReadiness): NanoHostExchangeReadiness => ({
    targetId: live.targetId,
    identityId: live.identityId,
    deploymentId: live.deploymentId,
    connectionGeneration: live.connectionGeneration,
    ...(live.connectionId !== undefined ? { connectionId: live.connectionId } : {}),
    physicalEpoch: live.physicalEpoch,
    receiptStoreId: live.receiptStoreId,
    ...(nativeStorage.state === 'ready' ? { nativeStorage: nativeStorage.value } : {}),
  });

  const transferStagers = createNanoHostTransferStagers({
    dataRoot,
    fileAdmission,
  });

  const readCurrentReadiness = (targetId?: string) =>
    readinessController?.readCurrentReadiness(targetId) ?? null;
  const listReadyTargets = () => readinessController?.listReadyTargets() ?? [];
  const readExchangeReadiness = (targetId?: string) => {
    const live = readCurrentReadiness(targetId);
    return live ? toExchangeReadiness(live) : null;
  };
  const objectExchange = createNanoHostObjectExchange({
    requireExchangeReadiness: (physicalConnection) => {
      calls.heard(physicalConnection);
      const live = readinessController?.readConnectionReadiness(physicalConnection);
      if (!live) {
        throw new NanoHostObjectExchangeError(
          409,
          'nanohost_object_session_mismatch',
          'NanoHost physical connection has not established current readiness.'
        );
      }
      return toExchangeReadiness(live);
    },
    readCurrentReadiness: readExchangeReadiness,
    readTargetReadiness: readExchangeReadiness,
    listReadyTargets: () => listReadyTargets().map(toExchangeReadiness),
    readFallbackTargetId: () => nanoHostConfig?.identityId ?? null,
    readHostLease: (targetId) => readinessController?.readHostLease(targetId),
    readNativeStorage: () => (nativeStorage.state === 'ready' ? nativeStorage.value : undefined),
    readCoreDb: () => ({ dataRoot }),
    onReport: (physicalConnection, report) => {
      readinessController?.reportArrived(physicalConnection, report);
    },
    validatePreparedImage: validatePreparedImageAdmission,
    readSettledPreparedImage: async (requestId, meta) => {
      const stored = await readWorkerImageSettlementOffMain(dataRoot, requestId);
      if (!stored) return null;
      if (
        stored.operation !== meta.operation ||
        stored.authoredArtifactId !== meta.authoredArtifactId ||
        stored.authoredArtifactVersion !== meta.authoredArtifactVersion ||
        stored.authoredContentDigest !== meta.authoredContentDigest ||
        stored.inputDigest !== meta.inputDigest
      ) {
        return null;
      }
      return stored.outcome.kind === 'success' ? { digest: stored.outcome.imageDigest } : null;
    },
    settlePreparedImage: async ({ objectId, meta, outcome, readiness, timeoutMs }) => {
      await recordWorkerImageSettlementOffMain(
        dataRoot,
        {
          targetId: readiness.targetId,
          settlement: {
            requestId: objectId,
            operation: meta.operation,
            authoredArtifactId: meta.authoredArtifactId,
            authoredArtifactVersion: meta.authoredArtifactVersion,
            authoredContentDigest: meta.authoredContentDigest,
            inputDigest: meta.inputDigest,
            outcome,
          },
        },
        { timeoutMs }
      );
    },
    stageTransferExport: transferStagers.stageTransferExport,
    stageTransferCollectCandidate: transferStagers.stageTransferCollectCandidate,
    verifyStorageAdmission: async ({
      readiness,
      operation,
      objectId,
      spec,
      retirementInspection,
      volumeTarget,
    }) => {
      const live = readCurrentReadiness(readiness.targetId);
      if (
        !live ||
        live.targetId !== readiness.targetId ||
        live.identityId !== readiness.identityId ||
        live.deploymentId !== readiness.deploymentId ||
        live.physicalEpoch !== readiness.physicalEpoch ||
        live.connectionGeneration !== readiness.connectionGeneration ||
        live.receiptStoreId !== readiness.receiptStoreId
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          operation,
          objectId,
          'NanoHost physical readiness changed before storage admission.'
        );
      }
      const durableTarget = await readNanoHostRuntimeTargetOffMain(dataRoot, live.targetId);
      if (
        !durableTarget ||
        durableTarget.fenced ||
        !durableTarget.ready ||
        !durableTarget.predecessorFenced ||
        durableTarget.targetId !== live.targetId ||
        durableTarget.identityId !== live.identityId ||
        durableTarget.deploymentId !== live.deploymentId ||
        durableTarget.connectionGeneration !== live.connectionGeneration ||
        durableTarget.physicalEpoch !== live.physicalEpoch ||
        durableTarget.receiptStoreId !== live.receiptStoreId
      ) {
        throw new NanoHostEffectNotEnqueuedError(
          operation,
          objectId,
          'NanoHost durable RuntimeTarget does not match current authenticated readiness.'
        );
      }
      if (volumeTarget) {
        if (
          volumeTarget.targetId !== live.targetId ||
          volumeTarget.identityId !== live.identityId ||
          volumeTarget.deploymentId !== live.deploymentId ||
          volumeTarget.connectionGeneration !== live.connectionGeneration ||
          volumeTarget.physicalEpoch !== live.physicalEpoch ||
          volumeTarget.hostStoreId !== live.receiptStoreId
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost volume target pin does not match current authenticated readiness.'
          );
        }
      }
      if (operation === 'storage.purge') {
        if (!volumeTarget) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'Destructive storage purge requires an authenticated volume target pin.'
          );
        }
        const binding = await readWorkerStorageBindingOffMain(dataRoot, spec.storageRef);
        const deadlineMs = binding?.deleteDeadlineAt
          ? Date.parse(binding.deleteDeadlineAt)
          : Number.NaN;
        if (
          !binding ||
          binding.state !== 'purge-pending' ||
          binding.runtimeTargetId !== live.targetId ||
          binding.deploymentId !== live.deploymentId ||
          binding.hostStoreId !== live.receiptStoreId ||
          binding.attachmentGeneration !== spec.attachmentGeneration ||
          !binding.deleteRequestId ||
          !Number.isFinite(deadlineMs) ||
          deadlineMs <= Date.now() ||
          workerEnvironmentEffectRequestId(binding.deleteRequestId, 'storage.purge') !== objectId
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost storage purge does not match the committed Deleting Volume pin and active deadline.'
          );
        }
        return {};
      }
      if (retirementInspection) {
        if (
          operation !== 'storage.inspect' ||
          retirementInspection.requestId !== objectId ||
          retirementInspection.storageRef !== spec.storageRef ||
          retirementInspection.attachmentGeneration !== spec.attachmentGeneration ||
          retirementInspection.target.targetId !== live.targetId ||
          retirementInspection.target.identityId !== live.identityId ||
          retirementInspection.target.deploymentId !== live.deploymentId ||
          retirementInspection.target.connectionGeneration !== live.connectionGeneration ||
          retirementInspection.target.physicalEpoch !== live.physicalEpoch ||
          retirementInspection.target.receiptStoreId !== live.receiptStoreId
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost retirement inspection pin does not match current authenticated readiness.'
          );
        }
        const durableInspection = await readNanoHostDesiredObjectOffMain(
          dataRoot,
          live.targetId,
          retirementInspection.requestId
        );
        if (
          !durableInspection ||
          durableInspection.kind !== 'storage' ||
          durableInspection.settlementMeta?.retirementInspection !== true ||
          durableInspection.spec.operation !== 'inspect' ||
          durableInspection.spec.storageRef !== retirementInspection.storageRef ||
          durableInspection.spec.attachmentGeneration !==
            retirementInspection.attachmentGeneration ||
          durableInspection.originEpochId !== live.physicalEpoch
        ) {
          throw new NanoHostEffectNotEnqueuedError(
            operation,
            objectId,
            'NanoHost retirement inspection is not durably admitted in Core.'
          );
        }
        return {};
      }
      const binding = await readWorkerStorageBindingOffMain(dataRoot, spec.storageRef);
      const writerHold =
        binding?.writerHold &&
        binding.currentSandboxBindingRef &&
        binding.attachmentGeneration === spec.attachmentGeneration &&
        binding.runtimeTargetId === live.targetId &&
        binding.deploymentId === live.deploymentId
          ? {
              storageRef: spec.storageRef,
              revision: binding.revision,
              attachmentGeneration: binding.attachmentGeneration,
              sandboxBindingRef: binding.currentSandboxBindingRef,
              targetId: live.targetId,
              deploymentId: live.deploymentId,
              physicalEpoch: live.physicalEpoch,
              connectionGeneration: live.connectionGeneration,
              scopeDigest: binding.scopeDigest,
              layoutDigest: binding.layoutDigest,
              targets: binding.targets.map(({ target, volumeRef }) => ({ target, volumeRef })),
            }
          : undefined;
      return { writerHold };
    },
    onStoragePurgeObserved: async (observed) => {
      for (const listener of [...storagePurgeListeners]) {
        await listener(observed);
      }
    },
  });

  return {
    owner: 'Hosts',
    sessionAuthority,
    publicationBarrier,
    nativeStorage,
    objectExchange,
    configured,
    calls,
    readCurrentReadiness,
    listReadyTargets,
    readLastDisconnectedAtMs: (targetId) =>
      readinessController?.readLastDisconnectedAtMs(targetId) ?? null,
    watchEpochEnd: (targetId, physicalEpoch, onEnd) => {
      const lease = readinessController?.readHostLease(targetId);
      if (!lease) return () => {};
      const tell = () => {
        const current = readinessController?.readHostLease(targetId);
        onEnd(current && current.physicalEpoch !== physicalEpoch ? 'replaced' : 'lost');
      };
      if (lease.physicalEpoch !== physicalEpoch || lease.loss.aborted) {
        tell();
        return () => {};
      }
      lease.loss.addEventListener('abort', tell, { once: true });
      return () => lease.loss.removeEventListener('abort', tell);
    },
    readNanoHostTargetAsync,
    onStoragePurgeObserved: (listener) => {
      storagePurgeListeners.add(listener);
      return () => {
        storagePurgeListeners.delete(listener);
      };
    },
    facts: {
      readNanoHostSandboxCapacity: () => {
        const live = readinessController?.readCurrentReadiness();
        return live ? { effective: live.slotCount, machineMax: live.machineMaxSandboxes } : null;
      },
    },
    operations: createNanoHostOperationImplementations({
      coreDb: { dataRoot },
      mode,
      ...(nanoHostConfig ? { nanoHostConfig } : {}),
      sessionAuthority,
      readNanoHostTargetAsync,
      nanoHostEnrollment: {
        storage: nativeStorage,
        commitEnroll,
      },
      administratorTransport,
    }),
    selfAuthenticatedRoutes: (app) => {
      const readConfiguredMaxSandboxes = () =>
        runtimeConfig.current().openKitConfig.nanohost?.maxSandboxes;
      registerNanoHostTransportAdmissionRoutes({
        canAdmit,
        app,
        nativeStorage,
        ...(nanoHostConfig ? { nanoHostConfig } : {}),
        readConfiguredMaxSandboxes,
        sessionAuthority,
        calls,
      });
      readinessController = registerNanoHostTransportReadinessRoute({
        app,
        dataRoot,
        nativeStorage: nativeStorage.value,
        ...(nanoHostConfig ? { nanoHostConfig } : {}),
        readConfiguredMaxSandboxes,
        sessionAuthority,
      });
      registerNanoHostTransportObjectRoutes({
        app,
        sessionAuthority,
        objectExchange,
      });
    },
    start: async () => {
      if (!nanoHostConfig || !readinessController) return;
      try {
        // A retained Epoch needs a silence deadline even if its Host never reconnects.
        for (const target of await listNanoHostRuntimeTargetsOffMain(dataRoot)) {
          if (
            target.fenced ||
            !target.physicalEpoch ||
            target.deploymentId !== nanoHostConfig.deploymentId
          )
            continue;
          readinessController.armBootLease({
            targetId: target.targetId,
            deploymentId: target.deploymentId,
            identityId: target.identityId,
            physicalEpoch: target.physicalEpoch,
          });
        }
      } catch (error) {
        // The storage of the Hosts stays closed, so nothing about the Host can be proved now.
        logRedactedErrorCause('nanohost_boot_lease_not_armed', error, {});
      }
    },
    stop: async () => {
      readinessController?.stop();
      await sessionAuthority.closeAllPhysicalConnections();
    },
  };
}
