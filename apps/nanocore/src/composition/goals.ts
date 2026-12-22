import { createGoalOperationImplementations } from '../goal-operation-implementations.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { createGoalCoordinator } from '../internal-agents/goal-coordinator.js';
import { onThreadSettled } from '../runtime/gate-delivery.js';
import { goalOperations } from '../runtime/goal-commands.js';
import { PLAN_APPROVAL } from '../runtime/goal-decisions.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Goal intent, cards and immutable Plans belong to the History of their Workspace. */
export function createGoalsModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns
): CoreModule {
  const { dataRoot } = services;
  const coordinator = createGoalCoordinator(services, gateway, turns);
  let stopListening = () => {};
  return {
    owner: 'Goals',
    operations: createGoalOperationImplementations(services, coordinator),
    readers: coordinator.readers,
    commandIntentChecks: {
      // `approval.respond` has admitted the person; only the Goal decides whether the Plan still fits.
      [PLAN_APPROVAL]: async ({ workspaceId, requestId }) => {
        await getCoreStorageClient(dataRoot).read(
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          goalOperations.ops.approvable,
          { workspaceId, pendingRequestId: requestId, caller: CORE_CALLER }
        );
      },
    },
    start: async () => {
      stopListening = onThreadSettled(
        dataRoot,
        (workspaceId, threadId) => void coordinator.wake(workspaceId, threadId)
      );
      await coordinator.start();
    },
    stop: async () => stopListening(),
  };
}
