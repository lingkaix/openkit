import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { computeReadiness, isAgentLaunchable } from '../agents/readiness.js';
import { selectAgent } from '../agents/selector.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { Actor } from '../auth/identity.js';
import { readCoreAuthorityOffMain } from '../auth/identity-storage.js';
import { requireAdministratorOperation } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createAutomationOperationImplementations } from '../automation-operations.js';
import { captureCoverageOf, resolveDefaultAgentId } from '../config/runtime-config.js';
import { RuntimeConfigFileService } from '../config/runtime-config-files.js';
import { findWorkspaceConfig } from '../config/workspace-config-lookup.js';
import { AutomationStore } from '../lib/automation-store.js';
import { workspaceAuthority } from '../operation-admission.js';
import { publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { CapturedCall } from '../runtime/approved-commands.js';
import {
  type AutomationSelectionOutcome,
  runAutomationScanOnce,
} from '../runtime/automation-admission.js';
import { createEnvironmentOperationImplementations } from '../runtime/environment-operation-implementations.js';
import { createExecutionAttentionSource } from '../runtime/execution-attention.js';
import { createExternalTriggerOperationImplementations } from '../runtime/external-trigger-operations.js';
import { buildTurnImageObjectInput } from '../runtime/nanohost-image-journal.js';
import { createSchedulerAdmissionOperationImplementations } from '../runtime/scheduler-admission-operations.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { findWorkerCheckpointByTurnOffMain } from '../runtime/worker-checkpoints.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { createWorkerHarnessBroker } from '../runtime/worker-harness-broker.js';
import { createRecoveryOperationImplementations } from '../runtime/worker-recovery-operations.js';
import { createWorkerTools, type WorkerToolPorts } from '../runtime/worker-tools.js';
import { createWorkerTurnRunner, type WorkerTurnRunner } from '../runtime/worker-turn-runner.js';
import { automationStorageOps } from '../storage/automation-storage-ops.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { CoreDb } from '../storage/db.js';
import {
  findWorkerAdmissionForInferenceOffMain,
  listOpenExecutionSandboxesOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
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
  /** Runs a call of a Worker that a person approved. */
  readonly capturedCall: CapturedCall;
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
  const readWorkerAdmission: WorkerToolPorts['readWorkerAdmission'] = (scope) =>
    findWorkerAdmissionForInferenceOffMain(dataRoot, scope, shutdown);
  const workerHarnessBroker = createWorkerHarnessBroker({
    dataRoot,
    gateway,
    runtimeConfig,
    readWorkerAdmission,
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
    automationStore,
    shutdown,
  });
  turnRunnerRef = turnRunner;
  const workerTools = createWorkerTools(services, {
    gateway: workerHarnessBroker.gateway,
    readWorkerAdmission,
    captureFile: turnRunner.captureFile,
    secretsOf: turnRunner.secretsOf,
  });

  const resolveAutomationSelection = async (
    occurrence: Parameters<Parameters<typeof runAutomationScanOnce>[0]['resolveSelection']>[0]
  ): Promise<AutomationSelectionOutcome> => {
    const snapshot = runtimeConfig.current();
    if (snapshot.openKitConfig.security?.pauseAgentWork) {
      return { kind: 'refused', reason: 'authority_denied' };
    }
    const responsibleUserId = occurrence.snapshot.actor.responsibleUserId;
    if (!responsibleUserId) {
      return { kind: 'refused', reason: 'authority_denied' };
    }
    try {
      const wsTarget = await workspaceTarget(dataRoot, occurrence.workspaceId, {
        access: 'read',
        signal: shutdown,
      });
      const activeMember = await getCoreStorageClient(dataRoot).read(
        wsTarget,
        automationStorageOps.isActiveMember,
        {
          workspaceId: occurrence.workspaceId,
          caller: CORE_CALLER,
          userId: responsibleUserId,
        },
        { signal: shutdown }
      );
      if (!activeMember) {
        return { kind: 'refused', reason: 'authority_denied' };
      }
    } catch {
      return { kind: 'refused', reason: 'authority_denied' };
    }

    const workspaceConfig = findWorkspaceConfig(snapshot, occurrence.workspaceId)?.config;
    const userConfig = snapshot.userConfigs.find(
      ({ userId }) => userId === responsibleUserId
    )?.config;
    const {
      agentId: targetAgentId,
      profileId: targetProfileId,
      modelId: targetModelId,
    } = occurrence.snapshot;
    const requestedAgentId =
      targetAgentId ?? resolveDefaultAgentId(snapshot, occurrence.workspaceId, responsibleUserId);
    const agent = selectAgent(
      { defaultAgentId: requestedAgentId ?? null },
      targetAgentId ? { agentId: targetAgentId } : {},
      snapshot.agentManifests
    );
    if (!('id' in agent) || !isAgentLaunchable(computeReadiness(agent))) {
      return { kind: 'refused', reason: 'selection_unavailable' };
    }
    const { setup, diagnostics } = resolveAgentSetup(agent, {
      supportedRequiredFeatures: turnRunner.turnExecution.supportedFeatures,
      gatewayConfig: snapshot.gatewayConfig,
      providerRegistry: snapshot.providerRegistry,
      providerCredentialConfigured: gateway.providerCredentialConfigured,
      subscriptionAccounts: gateway.providerSubscriptionAccountManager,
      selectedProfileId: targetProfileId ?? null,
      requestedLogicalModelId: targetModelId ?? null,
      workspaceId: occurrence.workspaceId,
      ...(workspaceConfig ? { workspaceConfig } : {}),
      ...(userConfig ? { userConfig } : {}),
    });
    if (!setup || diagnostics.length > 0) {
      return { kind: 'refused', reason: 'selection_unavailable' };
    }
    return {
      kind: 'ready',
      agentId: agent.id,
      profileRef: targetProfileId ?? null,
      modelId: targetModelId ?? null,
      captureCoverage: captureCoverageOf(snapshot, occurrence.workspaceId),
      backendId: 'openshell',
    };
  };

  let automationScanTimer: ReturnType<typeof setInterval> | null = null;
  let automationScanInFlight: Promise<void> | null = null;
  const runScheduledScanTick = (): void => {
    if (shutdown.aborted || automationScanInFlight) return;
    automationScanInFlight = (async () => {
      try {
        const results = await runAutomationScanOnce({
          schedules: automationStore,
          resolveSelection: resolveAutomationSelection,
          onError: (error) => {
            if (!shutdown.aborted) {
              logRedactedErrorCause('automation_scan_error', error, {});
            }
          },
        });
        for (const result of results) {
          if (result.status === 'accepted') {
            await turnRunner
              .beginAutomationTurn({
                workspaceId: result.occurrence.workspaceId,
                threadId: result.occurrence.snapshot.threadId,
                turnId: result.turn.id,
                queueEntryId: result.occurrence.queueEntryId,
              })
              .catch((error) => {
                if (!shutdown.aborted) {
                  logRedactedErrorCause('automation_dispatch_error', error, {
                    workspaceId: result.occurrence.workspaceId,
                    turnId: result.turn.id,
                  });
                }
              });
          }
        }
      } catch (error) {
        if (!shutdown.aborted) {
          logRedactedErrorCause('automation_scan_tick_error', error, {});
        }
      }
    })().finally(() => {
      automationScanInFlight = null;
    });
  };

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
    capturedCall: workerTools.capturedCall,
    turnExecution: turnRunner.turnExecution,
    steerWorkerTurn: turnRunner.steer,
    selfAuthenticatedRoutes: (app) => {
      workerHarnessBroker.mountRoutes(app);
      workerTools.mountRoutes(app);
    },
    operations: {
      ...createAutomationOperationImplementations({
        automationStore,
        dataRoot,
      }),
      ...createExternalTriggerOperationImplementations({
        dataRoot,
        automationStore,
        resolveSelection: resolveAutomationSelection,
        beginAutomationTurn: (input) => turnRunner.beginAutomationTurn(input),
        shutdown,
      }),
      ...createSchedulerAdmissionOperationImplementations({
        dataRoot,
        runtimeConfig,
      }),
      ...createRecoveryOperationImplementations({
        dataRoot,
      }),
      ...createEnvironmentOperationImplementations({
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
    attention: createExecutionAttentionSource(dataRoot),
    recover: async () => {
      await turnRunner.recover();
    },
    start: () => {
      turnRunner.start();
      runScheduledScanTick();
      automationScanTimer = setInterval(runScheduledScanTick, 500);
      automationScanTimer.unref?.();
      void activeWorkspaceTargets(dataRoot)
        .then((targets) =>
          workerEnvironmentPreparation.resumePendingInWorkspaces(
            targets.map((target) => target.dbKey.slice('workspace:'.length))
          )
        )
        .catch(() => {});
    },
    stop: async () => {
      if (automationScanTimer) {
        clearInterval(automationScanTimer);
        automationScanTimer = null;
      }
      await automationScanInFlight?.catch(() => {});
      await turnRunner.stop();
    },
  };
}
