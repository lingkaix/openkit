import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createGoalCoordinator } from '../goals/goal-coordinator.js';
import { BOARD_CHANGE_APPROVAL, COMPLETION_ACCEPTANCE } from '../goals/goal-decisions.js';
import { createGoalOperationImplementations } from '../goals/goal-operation-implementations.js';
import { isGoalGateApprovable } from '../goals/index.js';
import { onThreadSettled } from '../history/gate-delivery.js';
import type { CommandIntentCheck } from '../history/pending-request-operations.js';
import { closedThreadsOf } from '../history/thread-access.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { workspaceAuthority } from '../operation-admission.js';
import { isCurrentDeploymentAdministrator } from '../policy/operation-authorizer.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import type { TurnAdmission } from '../turns/turn-admission.js';
import type { CoreModule, CoreServices } from './core-module.js';
import type { GatewayModule } from './gateway.js';

/** Goal intent, living board, delegations, and Task links belong to the History of their Workspace. */
export function createGoalsModule(
  services: CoreServices,
  gateway: GatewayModule,
  turns: AssistantTurns,
  admission: TurnAdmission,
  bindGoalScan?: (scan: (() => void) | null) => void
): CoreModule & {
  readonly answerConversation: ReturnType<typeof createGoalCoordinator>['answerConversation'];
} {
  const { admission: operationAdmission, dataRoot, runtimeConfig } = services;
  const coordinator = createGoalCoordinator(services, gateway, turns, admission);
  let stopListening = () => {};
  // `approval.respond` has admitted the person; only the Goal decides whether the request still fits.
  const approvable: CommandIntentCheck = async (
    { workspaceId, threadId, requestId, governedIntent },
    actor
  ) => {
    const caller = await withWorkerWorkspaceMembership(
      operationAdmission,
      workspaceAuthority(operationAdmission, actor, workspaceId),
      async (): Promise<StorageCaller> => {
        const closed = await closedThreadsOf(operationAdmission, { kind: 'public', actor }, [
          workspaceId,
        ]);
        return {
          kind: 'user',
          closed: closed ?? { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
          userId: actor.userId,
          isDeploymentAdministrator: isCurrentDeploymentAdministrator(operationAdmission, actor),
        };
      }
    );
    const goalId = typeof governedIntent?.goalId === 'string' ? governedIntent.goalId : null;
    await isGoalGateApprovable(
      dataRoot,
      { workspaceId, threadId, goalId, pendingRequestId: requestId },
      caller
    );
  };
  return {
    owner: 'Goals',
    answerConversation: coordinator.answerConversation,
    operations: createGoalOperationImplementations(services, coordinator, gateway.nameNewThread),
    readers: coordinator.readers,
    commandIntentChecks: {
      [BOARD_CHANGE_APPROVAL]: approvable,
      [COMPLETION_ACCEPTANCE]: approvable,
    },
    start: async () => {
      const stopThreads = onThreadSettled(dataRoot, ({ workspaceId, threadId, capacityCheck }) => {
        // Checking a waiting Task for capacity is not a change to its Goal.
        if (!capacityCheck) void coordinator.changed(workspaceId, threadId);
      });
      // The Goals that became due during a pause of agent work go on when it ends.
      const stopResumes = runtimeConfig.onAgentWorkResumed(
        () =>
          void coordinator
            .start()
            .catch((error) => logRedactedErrorCause('goals_not_resumed', error))
      );
      bindGoalScan?.(coordinator.scan);
      stopListening = () => {
        bindGoalScan?.(null);
        stopThreads();
        stopResumes();
      };
      await coordinator.start();
    },
    stop: async () => stopListening(),
  };
}
