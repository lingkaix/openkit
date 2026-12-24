import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { createGoalOperationImplementations } from '../goal-operation-implementations.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { createGoalCoordinator } from '../internal-agents/goal-coordinator.js';
import type { CommandIntentCheck } from '../pending-request-operations.js';
import { onThreadSettled } from '../runtime/gate-delivery.js';
import { goalOperations } from '../runtime/goal-commands.js';
import { COMPLETION_ACCEPTANCE, PLAN_APPROVAL } from '../runtime/goal-decisions.js';
import type { TurnAdmission } from '../runtime/turn-admission.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Goal intent, cards and immutable Plans belong to the History of their Workspace. */
export function createGoalsModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  admission: TurnAdmission
): CoreModule {
  const { dataRoot, runtimeConfig } = services;
  const coordinator = createGoalCoordinator(services, gateway, turns, admission);
  let stopListening = () => {};
  // `approval.respond` has admitted the person; only the Goal decides whether the request still fits.
  const approvable: CommandIntentCheck = async ({ workspaceId, requestId }) => {
    await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalOperations.ops.approvable,
      { workspaceId, pendingRequestId: requestId, caller: CORE_CALLER }
    );
  };
  return {
    owner: 'Goals',
    operations: createGoalOperationImplementations(services, coordinator, gateway.nameNewThread),
    readers: coordinator.readers,
    commandIntentChecks: { [PLAN_APPROVAL]: approvable, [COMPLETION_ACCEPTANCE]: approvable },
    start: async () => {
      const stopThreads = onThreadSettled(
        dataRoot,
        ({ workspaceId, threadId }) => void coordinator.changed(workspaceId, threadId)
      );
      // The Goals that became due during a pause of agent work go on when it ends.
      const stopResumes = runtimeConfig.onAgentWorkResumed(
        () =>
          void coordinator
            .start()
            .catch((error) => logRedactedErrorCause('goals_not_resumed', error))
      );
      stopListening = () => {
        stopThreads();
        stopResumes();
      };
      await coordinator.start();
    },
    stop: async () => stopListening(),
  };
}
