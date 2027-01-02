import {
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
} from '../config/configuration-revisions.js';
import { createActionCalls, isActionApproval } from '../generative-kernel/action-calls.js';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { revokeAdmittedNanoHostInboundCredential } from '../hosts/nanohost-operations.js';
import { listNanoHostTransportTokensOffMain } from '../hosts/nanohost-transport-native.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { policyRevisionKind } from '../policy/policy-revision-kind.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { createTurnAdmission } from '../turns/turn-admission.js';
import type { SteerDeliveries } from '../turns/turn-steer.js';
import { createAgentsModule } from './agents.js';
import { createAppUpdateModule } from './app-update.js';
import { createAssistantModule } from './assistant.js';
import { createChannelsModule } from './channels.js';
import { createConfigModule } from './config.js';
import { createConversationsModule } from './conversations.js';
import type { CoreModule, CoreServices } from './core-module.js';
import { createDiagnosticsModule } from './diagnostics.js';
import { createEntryModule } from './entry.js';
import { createEvaluationModule } from './evaluation.js';
import { createExecutionModule } from './execution.js';
import { createFilesModule } from './files.js';
import { createGatewayModule } from './gateway.js';
import { createGoalsModule } from './goals.js';
import { createHistoryModule } from './history.js';
import { createHostsModule } from './hosts.js';
import { createIdentityModule } from './identity.js';
import { createKnowledgeModule } from './knowledge.js';
import { createLightAppsModule } from './light-apps.js';
import { createPolicyModule } from './policy.js';
import { createSupplyModule } from './supply.js';
import { createTurnsModule } from './turns.js';
import { createVaultModule } from './vault.js';
import { createWorkspaceModule } from './workspace.js';

/**
 * Creates the owner modules in dependency order.
 *
 * Each owner has one file here. A module that needs a live object of another one receives it as an
 * argument, so its creator is above it in this list.
 */
export function createModules(services: CoreServices): readonly CoreModule[] {
  const configurationRevisions = createConfigurationRevisionService(
    createConfigurationRevisionRegistry([policyRevisionKind])
  );
  const gateway = createGatewayModule(services);
  const hosts = createHostsModule(services);
  const appUpdate = createAppUpdateModule(services);
  const execution = createExecutionModule(services, hosts, gateway);
  const assistant = createAssistantModule(services, gateway);
  assistant.operationsAgent.bindInspectImage(execution.inspectWorkerImage);
  execution.bindWorkerImageOutcome((judgment) =>
    assistant.operationsAgent.handleWorkerImageOutcome(judgment)
  );
  const steerDeliveries: SteerDeliveries = new Map();
  const actions = createActionCalls(services.admission, {
    vault: services.vault,
    workerMcpGateway: gateway.workerMcpGateway,
    ...(services.connectorExchange ? { connectorExchange: services.connectorExchange } : {}),
  });
  const admission = createTurnAdmission(services, {
    providerCredentialConfigured: gateway.providerCredentialConfigured,
    subscriptionAccounts: gateway.providerSubscriptionAccountManager,
    assistantTurns: assistant.turns,
    execution: execution.turnExecution,
  });
  execution.bindTurnInterruptAdmission((input, context, options) =>
    admission.interrupt(input, context, options)
  );
  const channels = createChannelsModule(services);
  const history = createHistoryModule(
    services,
    execution.readTurnFacts,
    // An Action needs no Worker, so its owner runs it.
    (approval) =>
      isActionApproval(approval) ? actions.runApproved(approval) : execution.capturedCall(approval),
    admission,
    () => [...steerDeliveries.keys()],
    execution.turnExecution.startWait,
    execution.readTurnSandboxDrain,
    channels.readWorkspaceConnectedChannels
  );
  const goals = createGoalsModule(
    services,
    gateway,
    assistant.turns,
    admission,
    execution.bindGoalScan
  );
  const owners: readonly CoreModule[] = [
    // Hydrate standing S2 configuration once before any recovery consumer (Workspace, Gateway,
    // Execution, Channels, Assistant). Config has no start/stop hooks, so start and reverse-stop
    // ordering of every other module stays unchanged.
    createConfigModule(services, configurationRevisions),
    createIdentityModule(services, {
      workerControlGateway: execution.workerControlGateway,
      store: {
        // A Turn whose Workspace or record is gone answers as unknown; the run then reads open and
        // its revocation interrupts, which a Turn that ended first tolerates.
        getTurnById: async ({ workspaceId, turnId }) => {
          try {
            const turn = await getTurnMetadata(
              {
                ...workspaceHistory(services.dataRoot, workspaceId, CORE_CALLER),
                signal: services.shutdown,
              },
              turnId
            );
            return { status: turn.status };
          } catch (error) {
            if (error instanceof StoreRecordNotFoundError) return null;
            throw error;
          }
        },
      },
      interruptWorkerTurn: (input, context) =>
        admission.interrupt(
          {
            workspaceId: input.workspaceId,
            threadId: input.threadId,
            turnId: input.turnId,
            requestId: input.requestId,
          },
          context
        ),
      // A failed read reaches the inventory as its typed failure: a partial list that reads
      // complete would hide every Host Token behind the same answer as a deployment with none.
      listNanoHostTransportTokens: (signal) =>
        listNanoHostTransportTokensOffMain(services.dataRoot, { signal }),
      revokeNanoHostTransportToken: (tokenId, context) =>
        revokeAdmittedNanoHostInboundCredential(
          {
            coreDb: { dataRoot: services.dataRoot },
            storage: hosts.nativeStorage,
            sessionAuthority: hosts.sessionAuthority,
          },
          tokenId,
          context
        ),
      extensionKeys: channels.keys,
    }),
    createWorkspaceModule(
      services,
      channels.readWorkspaceConnectedChannels,
      execution.workspaceArchive
    ),
    createPolicyModule(services, configurationRevisions),
    gateway,
    createVaultModule(services, gateway, execution),
    history,
    createAgentsModule(services),
    goals,
    createFilesModule(services),
    createKnowledgeModule(
      services,
      gateway,
      assistant.turns,
      execution.bindKnowledgeScan,
      assistant.operationsAgent.bindServerKnowledgeFinding
    ),
    hosts,
    execution,
    createLightAppsModule(services, actions),
    channels,
    appUpdate,
    createDiagnosticsModule(services, gateway, hosts, appUpdate),
    createEvaluationModule(services),
    createSupplyModule(services),
    assistant,
    createTurnsModule(
      services,
      admission,
      assistant.turns,
      execution.turnExecution,
      steerDeliveries
    ),
    createConversationsModule(
      services,
      gateway,
      assistant.turns,
      execution.turnExecution,
      admission,
      history.attention,
      goals.answerConversation
    ),
  ];
  // Entry joins what the other owners offer, so it is the last one.
  return [
    ...owners,
    createEntryModule(
      services,
      owners.flatMap(({ attention }) => attention ?? []),
      owners.flatMap(({ search }) => search ?? [])
    ),
  ];
}
