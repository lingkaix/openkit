import { responsibleUserIdForActor, type Turn } from '@openkit/protocol';
import { agentRequiredPlanRights } from '../agents/setup-resolver.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { whyGoalTaskEnvelopeRefuses } from '../goals/goal-task-plan.js';
import { assertTaskKnowledgePagesAvailable } from '../goals/index.js';
import {
  evaluateTurnStartAuthority,
  type ThreadAccessOwner,
  workspaceUserCaller,
} from '../history/thread-access.js';
import { getThreadAudience, workspaceHistory } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { type AutomationStore, verifyAutomationQueueEntryForDispatch } from './automation-store.js';
import { findSchedulerAdmissionForOccurrenceOffMain } from './scheduler-storage-ops.js';
import type { AdmittedTurn, TurnStart } from './turn-execution.js';

/** A Worker Turn that has not started yet, and what admitted it. */
export interface WaitingLaunch {
  readonly turn: AdmittedTurn;
  readonly storedTurn: Pick<Turn, 'triggerActor' | 'agentId'>;
  readonly start: Pick<TurnStart, 'credential' | 'serverAdminTokenId'>;
  /** The entry of the occurrence, when an Automation started the Turn. */
  readonly queueEntryId: string;
}

/** A proved refusal that ends a waiting Worker Turn without launching it. */
export interface LaunchRefusal {
  readonly code: string;
  readonly message: string;
}

/** Outcome of checking whether a waiting Worker Turn may start under current facts. */
export type LaunchPermission =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'refused'; readonly refusal: LaunchRefusal }
  | { readonly kind: 'unavailable'; readonly cause: unknown };

const NOT_AUTHORIZED: LaunchRefusal = {
  code: 'workspace_access_denied',
  message: 'Caller no longer has authority to run this Turn.',
};

/**
 * Decides whether what admitted a Worker Turn still allows its start under current facts.
 *
 * A Turn can wait long for a Host or survive a Core restart. Everything that admitted it is asked
 * again through the single Turn-start authority rule: the responsible person's Workspace and Thread
 * rights, the Automation occurrence, and, for every Turn of a Goal Task, the current approved Plan
 * envelope (plus the exact Plan/intent basis for Coordinator-given work that has not started yet).
 * Facts that cannot be read return `unavailable` instead of a refusal or allow.
 */
export async function checkLaunchPermission(
  owner: ThreadAccessOwner & { readonly automationStore: AutomationStore | undefined },
  { turn, storedTurn, start, queueEntryId }: WaitingLaunch
): Promise<LaunchPermission> {
  const { dataRoot, runtimeConfig, automationStore } = owner;
  const { workspaceId, threadId, turnId } = turn;
  const { triggerActor, agentId } = storedTurn;
  try {
    const audience = await getThreadAudience(
      workspaceHistory(dataRoot, workspaceId, CORE_CALLER),
      threadId
    );
    if (!audience) return { kind: 'refused', refusal: NOT_AUTHORIZED };
    const humanKernel = await evaluateTurnStartAuthority(
      owner,
      {
        workspaceId,
        triggerActor,
        serverAdminTokenId: start.serverAdminTokenId,
        credentialRef: start.credential,
      },
      { kind: 'audience', audience }
    );
    if (!humanKernel) return { kind: 'refused', refusal: NOT_AUTHORIZED };
    if (triggerActor.kind === 'automation') {
      if (!automationStore) {
        return { kind: 'unavailable', cause: new Error('Automation store is not available.') };
      }
      const lookup = await findSchedulerAdmissionForOccurrenceOffMain(dataRoot, {
        queueEntryId,
        turnId,
      });
      if (lookup.kind !== 'one') return { kind: 'refused', refusal: NOT_AUTHORIZED };
      const isCurrent = await verifyAutomationQueueEntryForDispatch(automationStore, lookup.entry);
      if (!isCurrent) return { kind: 'refused', refusal: NOT_AUTHORIZED };
    }
    const responsibleUserId = responsibleUserIdForActor(triggerActor);
    const visibilityCaller = responsibleUserId
      ? await workspaceUserCaller({ dataRoot, runtimeConfig }, workspaceId, responsibleUserId)
      : CORE_CALLER;
    const task = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
      goalTaskOperations.ops.scope,
      { workspaceId, threadId, turnId, caller: CORE_CALLER, visibilityCaller }
    );
    if (!task) return { kind: 'allowed' };
    const resolvedAgentId = agentId ?? '';
    const refusal = whyGoalTaskEnvelopeRefuses(task, {
      workspaceId,
      agentId: resolvedAgentId,
      responsibleUserId,
      humanKernel,
      requiredRights: agentRequiredPlanRights(
        runtimeConfig.current(),
        workspaceId,
        resolvedAgentId
      ),
      isGiven: task.isGiven,
    });
    if (refusal) {
      if (
        refusal.code === 'goal_task_not_allowed' &&
        (task.domain === null || task.changed === 'delegation')
      ) {
        const currentHumanKernel = await evaluateTurnStartAuthority(
          owner,
          {
            workspaceId,
            triggerActor,
            serverAdminTokenId: start.serverAdminTokenId,
            credentialRef: start.credential,
          },
          { kind: 'audience', audience }
        );
        if (!currentHumanKernel) return { kind: 'refused', refusal: NOT_AUTHORIZED };
      }
      return { kind: 'refused', refusal: { code: refusal.code, message: refusal.message } };
    }
    await assertTaskKnowledgePagesAvailable(dataRoot, { workspaceId, threadId }, visibilityCaller);
    return { kind: 'allowed' };
  } catch (cause) {
    if (
      (cause instanceof StorageOperationRefusalError || cause instanceof OperationError) &&
      cause.status < 500
    ) {
      return {
        kind: 'refused',
        refusal:
          cause.status === 404 ? NOT_AUTHORIZED : { code: cause.code, message: cause.message },
      };
    }
    return { kind: 'unavailable', cause };
  }
}
