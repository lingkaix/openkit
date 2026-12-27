import { createAssistantHandoffs } from '../conversation/assistant-handoffs.js';
import { createConversationOperations } from '../conversation/conversation-operations.js';
import type { AttentionSource } from '../entry/attention.js';
import type { GoalCoordinator } from '../goals/goal-coordinator.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Conversations: they join History, the Assistants, the model Gateway and Worker execution. */
export function createConversationsModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  execution: TurnExecution | undefined,
  admission: TurnAdmission,
  attention: AttentionSource,
  answerGoalConversation?: GoalCoordinator['answerConversation']
): CoreModule {
  const handoffs = createAssistantHandoffs(services, admission, gateway.nameNewThread);
  return {
    owner: 'Conversations',
    ...createConversationOperations(
      services,
      gateway,
      turns,
      execution,
      admission,
      handoffs,
      attention,
      answerGoalConversation
    ),
    start: handoffs.start,
    stop: handoffs.stop,
  };
}
