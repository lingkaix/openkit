import type { AttentionSource } from '../attention.js';
import { createConversationOperations } from '../conversation/conversation-operations.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import type { TurnAdmission } from '../runtime/turn-admission.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Conversations: they join History, the Assistants, the model Gateway and Worker execution. */
export function createConversationsModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  execution: TurnExecution | undefined,
  admission: TurnAdmission,
  attention: AttentionSource
): CoreModule {
  return {
    owner: 'Conversations',
    operations: createConversationOperations(
      services,
      gateway,
      turns,
      execution,
      admission,
      attention
    ),
  };
}
