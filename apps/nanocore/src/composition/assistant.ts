import { createAdministrationConversation } from '../administration/administration-conversation.js';
import { createAssistantTurns } from '../internal-agents/assistant-turn.js';
import { publicOperationActor } from '../operation-contract.js';
import { workspaceHistory } from '../runtime/work-history.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Assistant: the conversations that Core answers itself, through the model gateway. */
export function createAssistantModule(services: CoreServices, gateway: GatewayModule): CoreModule {
  const turns = createAssistantTurns(services.dataRoot, services.shutdown);
  const administration = createAdministrationConversation(services, gateway, turns);
  return {
    owner: 'Assistant',
    operations: {
      'administration.conversation-submit': async (request, context) => {
        const { scope, caller, actorRef } = context;
        if (scope.kind !== 'workspace') throw new Error('Administration needs a Workspace.');
        // The connection of the caller does not limit the run, so its signal is not passed on.
        return await administration({
          request,
          history: workspaceHistory(services.dataRoot, scope.workspaceId, caller),
          actor: publicOperationActor(context),
          actorRef,
          authentication: context.authentication ?? null,
        });
      },
    },
    recover: turns.recover,
    stop: turns.stop,
  };
}
