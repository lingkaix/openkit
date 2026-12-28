import type { PolicyDecision } from '@openkit/policy-kernel';
import { policyDigest } from '@openkit/protocol/digest';
import type { GoalPlanSetupRight } from '../agents/setup-resolver.js';
import {
  evaluateGoalTaskAccess,
  evaluatePolicyKernel,
  type GoalTaskAccessInput,
  type GoalTaskAccessResult,
} from '../policy/workspace-access.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import type { GoalTaskScope } from './goal-task-operations.js';

/** Refusal produced by the shared Goal Task envelope evaluator. */
export interface GoalTaskRefusal {
  readonly code: string;
  readonly message: string;
  readonly status: 403 | 409;
}

/** Why work that waits does not start after a change of its Goal, in words for the Coordinator. */
export const CHANGED_SINCE = {
  delegation:
    'The delegation under which this work was given has changed or ended. Read the Goal, and give the work again under the current delegation.',
  intent:
    'The intent of the Goal has changed since this work was given. Read the Goal, and give the work again if it still serves the intent.',
} as const;

/** Canonical Workspace container resource used by Workspace-level setup rights (`vault.use`, `network.egress`). */
export const workspaceContainerResource = (workspaceId: string) => ({
  kind: 'container' as const,
  container: {
    kind: 'workspace' as const,
    id: workspaceId,
    owner: { kind: 'workspace' as const, workspaceId },
  },
});

function missingDelegationRightsMessage(rights: readonly GoalPlanSetupRight[]): string {
  if (rights.length === 1) {
    const [right] = rights;
    return `The chosen Agent needs the right ${right} on this Workspace, and the current Goal delegation does not grant it. A person must update the Goal delegation to grant ${right} on this Workspace container.`;
  }
  const list = rights.join(' and ');
  return `The chosen Agent needs the rights ${list} on this Workspace, and the current Goal delegation does not grant them. A person must update the Goal delegation to grant ${list} on this Workspace container.`;
}

function missingTaskWorkspaceResourceMessage(rights: readonly GoalPlanSetupRight[]): string {
  if (rights.length === 1) {
    const [right] = rights;
    return `The chosen Agent needs the right ${right} on this Workspace, and this Task request does not name this Workspace container in its policy resources. Include this Workspace container in the Task policy resources and give the work again.`;
  }
  const list = rights.join(' and ');
  return `The chosen Agent needs the rights ${list} on this Workspace, and this Task request does not name this Workspace container in its policy resources. Include this Workspace container in the Task policy resources and give the work again.`;
}

/**
 * Why the current human delegation on a Goal does not allow this work now, or null when it does.
 * Uses Policy's native prepared Goal evaluation directly (present person rights ∩ live active
 * delegation bound to the verified Goal, granting intent revision, and live card ancestry ∩ what
 * the Task declares). Never synthesizes `inGoalEnvelope: true`.
 */
export function whyPlanRefuses({
  domain,
  resources,
  requiredRights = [],
  ...work
}: Pick<GoalTaskScope, 'domain' | 'resources'> & {
  readonly workspaceId: string;
  readonly goalId: string;
  /** Independently verified granting intent revision from the Goal owner (null when none active). */
  readonly intentRevision: number | null;
  readonly currentCardPath?: readonly string[] | null;
  readonly agentId: string;
  /** What the responsible person may do. The delegation never gives more. */
  readonly humanKernel: PolicyDecision;
  /** Workspace-container rights required by the Agent's own setup (`vault.use`, `network.egress`). */
  readonly requiredRights?: readonly GoalPlanSetupRight[];
}): GoalTaskRefusal | null {
  const code = 'goal_task_not_allowed';
  if (!domain || work.intentRevision === null)
    return {
      code,
      status: 403,
      message:
        'This Goal has no active unexpired delegation. A person must grant or renew delegation before Workers can run.',
    };
  if (requiredRights.length > 0) {
    const workspaceDigest = policyDigest(workspaceContainerResource(work.workspaceId));
    const delegationHasWorkspace = domain.scope.resources.some(
      (resource) => policyDigest(resource) === workspaceDigest
    );
    const missingFromDelegation = requiredRights.filter(
      (right) => !delegationHasWorkspace || !domain.scope.actions.includes(right)
    );
    if (missingFromDelegation.length > 0) {
      return {
        code,
        status: 403,
        message: missingDelegationRightsMessage(missingFromDelegation),
      };
    }
    const taskHasWorkspace = resources.some(
      (resource) => policyDigest(resource) === workspaceDigest
    );
    if (!taskHasWorkspace) {
      return {
        code,
        status: 403,
        message: missingTaskWorkspaceResourceMessage(requiredRights),
      };
    }
  }
  const { effect } = evaluatePolicyKernel({
    operation: 'turn.run',
    goal: {
      domain,
      workspaceId: work.workspaceId,
      goalId: work.goalId,
      intentRevision: work.intentRevision,
      ...(work.currentCardPath ? { currentCardPath: work.currentCardPath } : {}),
      agentId: work.agentId,
      resources,
      humanKernel: work.humanKernel,
    },
  });
  return effect === 'allow'
    ? null
    : {
        code,
        status: 403,
        message:
          'The current Goal delegation does not allow this Agent, action, or policy resource.',
      };
}

/**
 * Shared Goal Task envelope gate for waiting launches, outcome continuations, and human follow-ups.
 *
 * Only waiting Coordinator-dispatched work that has not started yet (`isGiven: true`) is refused on
 * an intent revision or delegation revision change. Running work and continuations are judged
 * against what the current Goal delegation grants, intersected with the Task's declared resources.
 */
export function whyGoalTaskEnvelopeRefuses(
  task: GoalTaskScope,
  work: {
    readonly workspaceId: string;
    readonly agentId: string;
    readonly responsibleUserId: string | null;
    readonly humanKernel: PolicyDecision;
    readonly requiredRights?: readonly GoalPlanSetupRight[];
    readonly isGiven?: boolean;
  }
): GoalTaskRefusal | null {
  if (work.responsibleUserId !== task.responsibleUserId) {
    return {
      code: 'goal_task_not_allowed',
      status: 403,
      message: APPROVED_STORAGE_REFUSALS.goal_task_not_allowed.message,
    };
  }
  if (task.ended === 'card') {
    return {
      code: 'card_cancelled',
      status: 409,
      message: APPROVED_STORAGE_REFUSALS.card_cancelled.message,
    };
  }
  if (task.ended === 'task') {
    return {
      code: 'task_ended',
      status: 409,
      message: APPROVED_STORAGE_REFUSALS.task_ended.message,
    };
  }
  if (work.isGiven && task.changed) {
    return {
      code: 'goal_task_not_allowed',
      status: 403,
      message: CHANGED_SINCE[task.changed],
    };
  }
  if (task.boundaryRefusal) {
    return task.boundaryRefusal;
  }
  return whyPlanRefuses({
    domain: task.domain,
    resources: task.resources,
    workspaceId: work.workspaceId,
    goalId: task.goalId,
    intentRevision: task.grantIntentRevision,
    currentCardPath: task.currentCardPath,
    agentId: work.agentId,
    humanKernel: work.humanKernel,
    ...(work.requiredRights ? { requiredRights: work.requiredRights } : {}),
  });
}

/**
 * Shared Goal Task envelope check for governed Worker effects (MCP Tools, post-approval calls,
 * Vault secrets, Codex Login, and Sandbox network supply).
 *
 * Passes live Goal-owner identity, verified granting intent revision, and verified card ancestry
 * directly into Policy's `evaluateGoalTaskAccess`. A stopped Task, cancelled/archived Card, paused
 * Goal, card moved out of subtree root, or withdrawn/expired delegation denies immediately.
 */
export function evaluateGoalTaskEnvelopeEffect(
  task: Pick<
    GoalTaskScope,
    | 'goalId'
    | 'grantIntentRevision'
    | 'currentCardPath'
    | 'domain'
    | 'resources'
    | 'responsibleUserId'
    | 'ended'
  >,
  input: Omit<
    GoalTaskAccessInput,
    'domain' | 'goalId' | 'intentRevision' | 'currentCardPath' | 'resources' | 'responsibleHumanId'
  >
): GoalTaskAccessResult {
  return evaluateGoalTaskAccess({
    ...input,
    domain: task.ended === null ? task.domain : null,
    goalId: task.goalId,
    ...(task.grantIntentRevision !== null ? { intentRevision: task.grantIntentRevision } : {}),
    ...(task.currentCardPath ? { currentCardPath: task.currentCardPath } : {}),
    resources: task.resources,
    responsibleHumanId: task.responsibleUserId,
  });
}
