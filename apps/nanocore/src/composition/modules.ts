import { createActionCalls, isActionApproval } from '../action-calls.js';
import { createTurnAdmission } from '../runtime/turn-admission.js';
import type { SteerDeliveries } from '../runtime/turn-steer.js';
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
  const gateway = createGatewayModule(services);
  const hosts = createHostsModule(services);
  const appUpdate = createAppUpdateModule(services);
  const execution = createExecutionModule(services, hosts, gateway);
  const assistant = createAssistantModule(services, gateway);
  const steerDeliveries: SteerDeliveries = new Map();
  const actions = createActionCalls(services.admission);
  const admission = createTurnAdmission(services, {
    providerCredentialConfigured: gateway.providerCredentialConfigured,
    subscriptionAccounts: gateway.providerSubscriptionAccountManager,
    assistantTurns: assistant.turns,
    execution: execution.turnExecution,
  });
  const history = createHistoryModule(
    services,
    execution.readTurnFacts,
    // An Action needs no Worker, so its owner runs it.
    (approval) =>
      isActionApproval(approval) ? actions.runApproved(approval) : execution.capturedCall(approval),
    admission,
    () => [...steerDeliveries.keys()]
  );
  const owners: readonly CoreModule[] = [
    createIdentityModule(services),
    createWorkspaceModule(services),
    createPolicyModule(services),
    gateway,
    createVaultModule(services, gateway, execution),
    history,
    createAgentsModule(services),
    createGoalsModule(services, gateway, assistant.turns, admission),
    createFilesModule(services),
    createKnowledgeModule(services, gateway, assistant.turns, execution.bindKnowledgeScan),
    hosts,
    execution,
    createLightAppsModule(services, actions),
    createChannelsModule(services),
    createConfigModule(services),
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
      history.attention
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
