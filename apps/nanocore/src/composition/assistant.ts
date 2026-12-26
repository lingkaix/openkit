import { createAdministrationConversation } from '../administration/administration-conversation.js';
import {
  createOperationsAgent,
  type OperationsAgentHandle,
} from '../administration/operations-agent.js';
import { workspaceHistory } from '../history/work-history.js';
import { type AssistantTurns, createAssistantTurns } from '../internal-agents/assistant-turn.js';
import { publicOperationActor } from '../operation-contract.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** The Assistant Turns of this process, which the Turn commands can stop. */
export interface AssistantCoreModule extends CoreModule {
  readonly turns: AssistantTurns;
  readonly operationsAgent: OperationsAgentHandle;
}

/** Assistant: the conversations that Core answers itself, through the model gateway. */
export function createAssistantModule(
  services: CoreServices,
  gateway: GatewayModule
): AssistantCoreModule {
  const turns = createAssistantTurns(services.dataRoot, services.shutdown);
  const administration = createAdministrationConversation(services, gateway, turns);
  const operationsAgent = createOperationsAgent(services, gateway, turns);
  return {
    owner: 'Assistant',
    turns,
    operationsAgent,
    operations: {
      'administration.conversation-submit': async (request, context) => {
        const { scope, caller, actorRef } = context;
        if (scope.kind !== 'workspace') throw new Error('Administration needs a Workspace.');
        // The connection of the caller does not limit the run, so its signal is not passed on.
        const reply = await administration({
          request,
          history: workspaceHistory(services.dataRoot, scope.workspaceId, caller),
          actor: publicOperationActor(context),
          actorRef,
          authentication: context.authentication ?? null,
        });
        if (reply.outcome === 'accepted') context.observeSuccessStatus?.(202);
        return reply;
      },
    },
    recover: turns.recover,
    stop: turns.stop,
  };
}
