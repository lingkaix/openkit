import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { createTurnAdmission } from '../runtime/turn-admission.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { getTurn, workspaceHistory } from '../runtime/work-history.js';
import { projectProductTurn } from '../turn-error-presentation.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Turn commands: they join History, the Agents, Worker execution and the Assistants. */
export function createTurnsModule(
  services: CoreServices,
  gateway: GatewayModule,
  assistantTurns: AssistantTurns,
  execution: TurnExecution | undefined
): CoreModule {
  const admission = createTurnAdmission(services, {
    providerCredentialConfigured: gateway.providerCredentialConfigured,
    subscriptionAccounts: gateway.providerSubscriptionAccountManager,
    assistantTurns,
    execution,
  });
  return {
    owner: 'Turn commands',
    operations: {
      'turn.start': async (input, context) => {
        const { id } = await admission.start(input, context);
        const history = workspaceHistory(services.dataRoot, input.workspaceId, context.caller);
        return projectProductTurn(await getTurn(history, id));
      },
      'turn.interrupt': async (input, context) => {
        await admission.interrupt(input, context);
        const history = workspaceHistory(services.dataRoot, input.workspaceId, context.caller);
        return projectProductTurn(await getTurn(history, input.turnId));
      },
    },
  };
}
