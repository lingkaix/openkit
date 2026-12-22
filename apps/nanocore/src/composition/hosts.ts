import {
  createNanoHostOperationImplementations,
  type NanoHostAdministratorEnroll,
} from '../auth/nanohost-operations.js';
import { registerNanoHostTransportAdmissionRoutes } from '../auth/nanohost-transport-admission.js';
import { nanoHostTransportAdminFacts } from '../auth/nanohost-transport-codecs.js';
import { fenceNanoHostTransportAuthority } from '../auth/nanohost-transport-lifecycle.js';
import {
  mutateNanoHostTransportOffMain,
  recordNanoHostTransportAuditOffMain,
} from '../auth/nanohost-transport-native.js';
import {
  createNanoHostTransportSessionAuthority,
  hasConsumedNanoHostPhysicalAdmission,
  type NanoHostTransportSessionAuthority,
} from '../auth/nanohost-transport-session.js';
import { prepareNanoHostTransportWriter } from '../auth/nanohost-transport-token-store.js';
import { scopeAuthorityFailure } from '../bootstrap/readiness.js';
import { OperationError } from '../operation-error.js';
import {
  mutateNanoHostRuntimeTargetOffMain,
  readNanoHostRuntimeTargetOffMain,
} from '../runtime/nanohost-runtime-target-records.js';
import type { NanoHostRuntimeTargetReadResult } from '../runtime/nanohost-runtime-target-status.js';
import {
  type NanoHostLiveReadiness,
  type NanoHostTransportReadinessController,
  registerNanoHostTransportReadinessRoute,
} from '../runtime/nanohost-transport-readiness.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  type AdmittedNanoHostTransportStorage,
  createTargetPublicationBarrier,
  registerOwnerPublicationBarrier,
  type TargetPublicationBarrierController,
} from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Live Hosts authority exported to later owner modules (for example Execution). */
export interface HostsCoreModule extends CoreModule {
  readonly sessionAuthority: NanoHostTransportSessionAuthority;
  readonly publicationBarrier: TargetPublicationBarrierController;
  readonly nativeStorage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
  readonly readCurrentReadiness: () => NanoHostLiveReadiness | null;
  readonly renewHostLease: (targetId: string, physicalEpoch: string) => void;
}

/** Hosts: NanoHost enrollment, transport credentials, session admission, and RuntimeTarget status. */
export function createHostsModule(services: CoreServices): HostsCoreModule {
  const { dataRoot, mode, runtimeConfig } = services;
  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const publicationBarrier = createTargetPublicationBarrier();
  const nanoHostConfig = runtimeConfig.current().openKitConfig.nanohost;
  sessionAuthority.bindPublicationBarrier?.(publicationBarrier);

  const owner: AdmittedNanoHostTransportStorage['owner'] = {
    allocateTransportConnection: async (_kernel, request, connection, _allocationId) => {
      const closed = () => connection.destroyed || connection.closed;
      if (!hasConsumedNanoHostPhysicalAdmission(connection) || closed()) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const target = await mutateNanoHostRuntimeTargetOffMain(dataRoot, request);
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
    const identityId = nanoHostConfig?.identityId;
    if (!identityId) return;
    await fenceNanoHostTransportAuthority(
      nativeStorage.value,
      sessionAuthority,
      identityId,
      new Date().toISOString()
    );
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

  return {
    owner: 'Hosts',
    sessionAuthority,
    publicationBarrier,
    nativeStorage,
    readCurrentReadiness: () => readinessController?.readCurrentReadiness() ?? null,
    renewHostLease: (targetId, physicalEpoch) => {
      readinessController?.renewHostLease(targetId, physicalEpoch);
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
      registerNanoHostTransportAdmissionRoutes({
        app,
        nativeStorage,
        ...(nanoHostConfig ? { nanoHostConfig } : {}),
        sessionAuthority,
      });
      readinessController = registerNanoHostTransportReadinessRoute({
        app,
        dataRoot,
        nativeStorage,
        ...(nanoHostConfig ? { nanoHostConfig } : {}),
        sessionAuthority,
      });
    },
    start: async () => {
      if (!nanoHostConfig || !readinessController) return;
      try {
        const target = await readNanoHostRuntimeTargetOffMain(dataRoot, nanoHostConfig.identityId);
        if (target?.ready && target.physicalEpoch) {
          readinessController.armBootLease({
            targetId: target.targetId,
            deploymentId: target.deploymentId,
            identityId: target.identityId,
            physicalEpoch: target.physicalEpoch,
          });
        }
      } catch {
        // Held or absent NanoHost storage stays closed; no boot lease can be armed.
      }
    },
    stop: async () => {
      readinessController?.stop();
      await sessionAuthority.closeAllPhysicalConnections();
    },
  };
}
