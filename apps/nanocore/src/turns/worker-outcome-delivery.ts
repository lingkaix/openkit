import { allocateEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { agentRequiredPlanRights } from '../agents/setup-resolver.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { whyGoalTaskEnvelopeRefuses } from '../goals/goal-task-plan.js';
import {
  deliverOutcomes,
  deliverWaitingOutcomes,
  onThreadSettled,
  recoverOutcomes,
  type SettledThread,
  waitingWorker,
} from '../history/gate-delivery.js';
import {
  closedThreadsOf,
  evaluateTurnStartAuthority,
  policyAuthorFacts,
} from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import type { TurnExecution } from '../runtime/turn-execution.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { activeWorkspaceTargets, workspaceTarget } from '../storage/workspace-target.js';
import type { TurnAdmission } from './turn-admission.js';
import { admitOutcomeTurn } from './turn-commands.js';

/**
 * Starts a Worker again when the outcome of its request is ready and its Thread is idle (`A-PRT-66`).
 *
 * The Turn runs on the current authority of the person that the Worker acts for. When that person or
 * the Agent is gone, no Worker starts in anybody's name: the Thread only shows the outcome
 * (`A-PRT-70`). An Agent that is only not ready now gets the outcome with the next Turn of the Thread.
 */
export function createWorkerOutcomeDelivery(
  { dataRoot, runtimeConfig, shutdown }: CoreServices,
  admission: Pick<TurnAdmission, 'checkSetup'>,
  execution: TurnExecution
) {
  async function start({ workspaceId, threadId, held }: SettledThread): Promise<void> {
    const waiting = await waitingWorker(dataRoot, workspaceId, threadId);
    if (!waiting) return;
    const { agentId, userId, profileId } = waiting;
    const triggerActor = { kind: 'user' as const, id: userId };
    const authority = { workspaceId, triggerActor, credentialRef: null, serverAdminTokenId: null };
    const snapshot = runtimeConfig.current();
    const exists = snapshot.agentManifests.some(({ id }) => id === agentId);
    const audience = exists
      ? await getThreadAudience(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), threadId)
      : null;
    const humanKernel =
      exists && audience
        ? await evaluateTurnStartAuthority({ dataRoot, runtimeConfig }, authority, {
            kind: 'audience',
            audience,
          })
        : null;
    if (!humanKernel) {
      await deliverOutcomes(dataRoot, workspaceId, threadId, { agentId, userId });
      return;
    }
    const goalTask = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalTaskOperations.ops.scope,
      { workspaceId, threadId, turnId: null, caller: CORE_CALLER }
    );
    if (
      goalTask &&
      whyGoalTaskEnvelopeRefuses(goalTask, {
        workspaceId,
        agentId,
        responsibleUserId: userId,
        humanKernel,
        requiredRights: agentRequiredPlanRights(snapshot, workspaceId, agentId),
        isGiven: false,
      })
    ) {
      await deliverOutcomes(dataRoot, workspaceId, threadId, { agentId, userId });
      return;
    }
    if (held) return;
    const facts = admission.checkSetup('turn.start', userId, workspaceId, {
      input: '',
      agentId,
      ...(profileId ? { profileId } : {}),
    });
    const turnId = allocateEntityId('tu');
    const authors = policyAuthorFacts({ runtimeConfig }, workspaceId);
    const closed = await withWorkerWorkspaceMembership(
      { dataRoot, runtimeConfig },
      {
        mode: 'workspace',
        workspaceId,
        ...authors,
        extraUserIds: [...new Set([userId, ...(authors.extraUserIds ?? [])])],
      },
      () =>
        closedThreadsOf(
          { dataRoot, runtimeConfig },
          { kind: 'public', actor: { kind: 'local', userId } },
          [workspaceId]
        )
    );
    const caller = { kind: 'user', userId, isDeploymentAdministrator: false, closed } as const;
    const history = workspaceHistory(dataRoot, workspaceId, caller);
    if (!(await admitOutcomeTurn(history, { threadId, turnId, userId, facts }))) return;
    await execution.begin(
      { workspaceId, threadId, turnId },
      {
        requestId: turnId,
        modelId: facts.logicalModelId ?? null,
        storageChoice: null,
        credential: null,
        serverAdminTokenId: null,
        mayWaitAlways: true,
      }
    );
  }

  const offer = (thread: SettledThread) =>
    start(thread).catch((error: unknown) => {
      // The outcome stays ready, and the next event of the Thread or a restart offers it again.
      if (!shutdown.aborted)
        logRedactedErrorCause('worker_outcome_not_delivered', error, { ...thread });
    });

  let stopListening = () => {};
  return {
    /** Listens from now on, and offers what an earlier process left. */
    start: async (): Promise<void> => {
      const stopThreads = onThreadSettled(dataRoot, offer);
      // What people answered during a pause of agent work goes to every agent when the pause ends.
      const stopResumes = runtimeConfig.onAgentWorkResumed(
        () =>
          void recoverOutcomes(dataRoot).catch((error) =>
            logRedactedErrorCause('worker_outcomes_not_resumed', error)
          )
      );
      stopListening = () => {
        stopThreads();
        stopResumes();
      };
      for (const { dbKey } of await activeWorkspaceTargets(dataRoot))
        await deliverWaitingOutcomes(dataRoot, dbKey.slice('workspace:'.length));
    },
    stop: async (): Promise<void> => stopListening(),
  };
}
