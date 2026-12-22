import type { Actor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import { requireAdministratorOperation } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAutomationOperationImplementations } from '../automation-operations.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { AutomationStore } from '../lib/automation-store.js';
import { workspaceAuthority } from '../operation-admission.js';
import { publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { buildTurnImageObjectInput } from '../runtime/nanohost-image-journal.js';
import { createSchedulerAdmissionOperationImplementations } from '../runtime/scheduler-admission-operations.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { findWorkerCheckpointByTurnOffMain } from '../runtime/worker-checkpoints.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { createRecoveryOperationImplementations } from '../runtime/worker-recovery-operations.js';
import { createWorkerTurnRunner, type WorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import type { CoreDb } from '../storage/db.js';
import {
  findWorkerAdmissionForInferenceOffMain,
  listOpenExecutionSandboxesOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import type { ReadTurnExecutionFacts } from '../turn-operations.js';
import {
  createWorkerEnvironmentActivation,
  createWorkerEnvironmentAffectedStorageDeriver,
} from '../worker-environments/worker-environment-activation.js';
import { createWorkerEnvironmentOperationImplementations } from '../worker-environments/worker-environment-operation-implementations.js';
import { createWorkerEnvironmentOperations } from '../worker-environments/worker-environment-operations.js';
import { createWorkerEnvironmentPreparation } from '../worker-environments/worker-environment-preparation.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';
import type { HostsCoreModule } from './hosts.js';

/** Live Execution objects exported to later owner modules as Execution grows. */
export interface ExecutionCoreModule extends CoreModule {
  readonly automationStore: AutomationStore;
  /** Reads Execution-owned Turn facts (`contextPackageDigest` and `preparation`) for `turn.read`. */
  readonly readTurnFacts: ReadTurnExecutionFacts;
  /** Runs admitted Worker Turns. */
  readonly turnExecution: TurnExecution;
  /** Delivers one live steering instruction to a running Worker Harness. */
  readonly steerWorkerTurn: WorkerTurnRunner['steer'];
}

/** Execution: Automations, Scheduler queue operations, Worker environments, and Worker execution loops. */
export function createExecutionModule(
  services: CoreServices,
  hosts: HostsCoreModule,
  gateway: GatewayModule
): ExecutionCoreModule {
  const { admission, dataRoot, mode, releaseIdentity, runtimeConfig, shutdown } = services;
  const automationStore = new AutomationStore({ dataRoot } as CoreDb);

  const requireCurrentAdministrator = async (actor: Actor): Promise<void> => {
    await withWorkerWorkspaceMembership(
      admission,
      { ...workspaceAuthority(admission, actor), mode: 'all' },
      () => {
        requireAdministratorOperation(admission, actor, 'workspace.configure');
      }
    );
  };

  const isUserStillAdministrator = async (userId: string): Promise<boolean> => {
    try {
      const authority = await readCoreAuthorityOffMain(dataRoot, {
        dataRoot,
        mode: 'none',
        extraUserIds: [userId],
        includeAdminTokensForUserIds: [userId],
      });
      const user = authority.authority.users[userId];
      if (!user?.active) return false;
      if (mode === 'local') return true;
      const tokens = user.ownedServerAdminTokens ?? [];
      const nowMs = Date.now();
      return tokens.some(
        (token) =>
          token.revokedAt === null &&
          (token.expiresAt === null || Date.parse(token.expiresAt) > nowMs)
      );
    } catch {
      return false;
    }
  };

  const resolvePersonalWorkspaceId = async (userId: string): Promise<string> => {
    const reader = admission.readers.personalWorkspace;
    if (!reader) {
      throw new OperationError(
        'operation_unavailable',
        'Personal Workspace reader is unavailable.',
        503
      );
    }
    return reader(userId);
  };

  const configFilesForUser = (userId: string, actor?: Actor) =>
    new RuntimeConfigFileService({
      actor: { kind: 'user', id: actor?.userId ?? userId },
      dataRoot,
      workspaceIds: [],
      userId,
      runtimeConfigManager: runtimeConfig,
      readRuntimeConfigStatus: () => runtimeConfig.status(),
    });

  const workerEnvironmentRuntimeEffects = createWorkerEnvironmentRuntimeEffects(
    { objectExchange: hosts.objectExchange },
    releaseIdentity
  );

  const workerEnvironmentOperations = createWorkerEnvironmentOperations({
    dataRoot,
    admission,
    runtimeEffects: workerEnvironmentRuntimeEffects,
  });

  const deriveAffectedStorage = createWorkerEnvironmentAffectedStorageDeriver({
    dataRoot,
    admission,
  });

  const workerEnvironmentPreparation = createWorkerEnvironmentPreparation({
    dataRoot,
    shutdown,
    imageObjects: {
      waitForReady: (signal) => hosts.objectExchange.waitForSessionReady(signal),
      read: (objectId) => hosts.objectExchange.readImageObjectStatus(objectId),
      describe(operation, image) {
        return buildTurnImageObjectInput(
          operation,
          image.kind === 'reference'
            ? { imageReference: image.ref }
            : {
                ...image,
                dockerfile: image.input.content,
                dockerfileDigest: image.input.digest,
              }
        );
      },
      async admit({ objectId, operation, spec, dockerfileBody, settlementMeta, authorize }) {
        if (!(await authorize())) throw new Error('Worker image authorization changed.');
        await hosts.objectExchange.admitImageObject({
          objectId,
          operation,
          spec,
          ...(dockerfileBody ? { dockerfileBody } : {}),
          settlementMeta,
        });
      },
      result({ objectId, targetId }) {
        return hosts.objectExchange.waitForImageObject({
          objectId,
          targetId,
          requireDurableSettlement: true,
          observeHostLoss: true,
          signal: shutdown,
        });
      },
    },
    requireCurrentAdministrator,
    isUserStillAdministrator,
    resolvePersonalWorkspaceId,
    deriveAffectedStorage,
    configFilesForUser: (userId) => configFilesForUser(userId),
    runtimeEffects: workerEnvironmentRuntimeEffects,
  });

  const workerEnvironmentActivation = createWorkerEnvironmentActivation({
    dataRoot,
    admission,
    runtimeEffects: workerEnvironmentRuntimeEffects,
    configFilesForActor: (actor) => configFilesForUser(actor.userId, actor),
    preparation: workerEnvironmentPreparation,
    requireCurrentAdministrator,
    reloadRuntimeConfig: () => runtimeConfig.reload({ dryRun: false, mode: 'safe' }),
  });

  let turnRunnerRef: WorkerTurnRunner | null = null;
  const workerHarnessBroker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission: (scope) =>
      findWorkerAdmissionForInferenceOffMain(dataRoot, scope, shutdown),
    isLingeringSandboxBinding: async (sandboxBindingRef, integrationBindingRef) => {
      const open = await listOpenExecutionSandboxesOffMain(dataRoot, shutdown);
      return open.some(
        (row) =>
          row.sandboxBindingRef === sandboxBindingRef &&
          row.sandboxIntegrationBindingRef === integrationBindingRef
      );
    },
    onRawOutputStop: async (scope) => {
      await turnRunnerRef?.turnExecution.stop(scope);
    },
  });
  const turnRunner = createWorkerTurnRunner({
    dataRoot,
    hosts,
    gateway,
    runtimeConfig,
    runtimeEffects: workerEnvironmentRuntimeEffects,
    broker: workerHarnessBroker,
    shutdown,
  });
  turnRunnerRef = turnRunner;

  const readTurnFacts: ReadTurnExecutionFacts = async (input, context) => {
    const [checkpoint, preparation] = await Promise.all([
      findWorkerCheckpointByTurnOffMain(dataRoot, input.workspaceId, input.turnId).catch(
        () => null
      ),
      workerEnvironmentPreparation
        .observe(
          {
            actor: publicOperationActor(context),
            caller: context.caller,
            signal: context.signal,
          },
          input
        )
        .catch(() => undefined),
    ]);
    const contextPackageDigest =
      checkpoint?.contextDigest && /^ctxpkg_sha256_[a-f0-9]{64}$/.test(checkpoint.contextDigest)
        ? checkpoint.contextDigest
        : null;
    return {
      contextPackageDigest,
      ...(preparation ? { preparation } : {}),
    };
  };

  return {
    owner: 'Execution',
    automationStore,
    readTurnFacts,
    turnExecution: turnRunner.turnExecution,
    steerWorkerTurn: turnRunner.steer,
    selfAuthenticatedRoutes: (app) => {
      workerHarnessBroker.mountRoutes(app);
    },
    operations: {
      ...createAutomationOperationImplementations({
        automationStore,
        dataRoot,
      }),
      ...createSchedulerAdmissionOperationImplementations({
        dataRoot,
        runtimeConfig,
      }),
      ...createRecoveryOperationImplementations({
        dataRoot,
      }),
      ...createWorkerEnvironmentOperationImplementations({
        operations: workerEnvironmentOperations,
        preparation: workerEnvironmentPreparation,
        activation: workerEnvironmentActivation,
      }),
    },
    readers: {
      automation: (automationId) => automationStore.getAutomationLineage(automationId),
      recoveryCheckpoint: async (workspaceId, turnId) => {
        const checkpoint = await findWorkerCheckpointByTurnOffMain(dataRoot, workspaceId, turnId);
        if (!checkpoint) {
          throw new OperationError('not_found', 'Worker checkpoint not found.', 404);
        }
        return {
          workspaceId: checkpoint.workspaceId,
          threadId: checkpoint.threadId,
        };
      },
    },
    recover: async () => {
      await turnRunner.recover();
    },
    start: () => {
      turnRunner.start();
      void activeWorkspaceTargets(dataRoot)
        .then((targets) =>
          workerEnvironmentPreparation.resumePendingInWorkspaces(
            targets.map((target) => target.dbKey.slice('workspace:'.length))
          )
        )
        .catch(() => {});
    },
    stop: async () => {
      await turnRunner.stop();
    },
  };
}
