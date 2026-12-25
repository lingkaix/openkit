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
  plan: 'The Plan under which this work was given is not the approved Plan any more. Read the Goal, and give the work again under the approved Plan.',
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

function missingPlanRightsMessage(rights: readonly GoalPlanSetupRight[]): string {
  if (rights.length === 1) {
    const [right] = rights;
    return `The chosen Agent needs the right ${right} on this Workspace, and the approved Plan does not grant it. Propose a new Plan that grants ${right} on this Workspace container, and wait for approval.`;
  }
  const list = rights.join(' and ');
  return `The chosen Agent needs the rights ${list} on this Workspace, and the approved Plan does not grant them. Propose a new Plan that grants ${list} on this Workspace container, and wait for approval.`;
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
 * Why the approved Plan of a Goal does not give this work now, or null when it does. The Coordinator
 * asks it when it gives the work, and Core asks it again before a Worker starts or continues.
 */
export function whyPlanRefuses({
  domain,
  resources,
  requiredRights = [],
  ...work
}: Pick<GoalTaskScope, 'domain' | 'resources'> & {
  readonly workspaceId: string;
  readonly agentId: string;
  /** What the responsible person may do. The Plan never gives more. */
  readonly humanKernel: PolicyDecision;
  /** Workspace-container rights required by the Agent's own setup (`vault.use`, `network.egress`). */
  readonly requiredRights?: readonly GoalPlanSetupRight[];
}): GoalTaskRefusal | null {
  const code = 'goal_task_not_allowed';
  if (!domain)
    return {
      code,
      status: 403,
      message: 'The time of the approved Plan is over. A new Plan can give this work again.',
    };
  if (
    work.humanKernel.effect !== 'allow' ||
    domain.state !== 'active' ||
    domain.source.workspaceId !== work.workspaceId ||
    !domain.scope.subjects.some(
      (subject) => subject.kind === 'agent' && subject.id === work.agentId
    )
  ) {
    return {
      code,
      status: 403,
      message:
        'The approved Plan does not give this Agent, or one of the policy resources that the request names.',
    };
  }
  if (requiredRights.length > 0) {
    const workspaceDigest = policyDigest(workspaceContainerResource(work.workspaceId));
    const planHasWorkspace = domain.scope.resources.some(
      (resource) => policyDigest(resource) === workspaceDigest
    );
    const missingFromPlan = requiredRights.filter(
      (right) => !planHasWorkspace || !domain.scope.actions.includes(right)
    );
    if (missingFromPlan.length > 0) {
      return {
        code,
        status: 403,
        message: missingPlanRightsMessage(missingFromPlan),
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
  const { planVersionId } = domain.source;
  const { effect } = evaluatePolicyKernel({
    operation: 'turn.run',
    goal: { ...work, domain, resources, planVersionId },
  });
  return effect === 'allow'
    ? null
    : {
        code,
        status: 403,
        message:
          'The approved Plan does not give this Agent, or one of the policy resources that the request names.',
      };
}

/**
 * Shared Goal Task envelope gate for waiting launches, outcome continuations, and human follow-ups.
 *
 * Only waiting Coordinator-dispatched work that has not started yet (`isGiven: true`) is refused on
 * an intent revision or Plan version change. Continuations and running work are judged against what
 * the currently approved Plan grants, intersected with the Task's declared resources.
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
      message:
        'Only the person responsible for this Goal can continue its Task. You can start a Task of your own.',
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
  return whyPlanRefuses({
    domain: task.domain,
    resources: task.resources,
    workspaceId: work.workspaceId,
    agentId: work.agentId,
    humanKernel: work.humanKernel,
    ...(work.requiredRights ? { requiredRights: work.requiredRights } : {}),
  });
}

/**
 * Shared Goal Task envelope check for governed Worker effects (MCP Tools, post-approval calls,
 * Vault secrets, Codex Login, and Sandbox network supply).
 *
 * A stopped Task or cancelled Card clears the domain immediately so the existing Policy Kernel
 * returns a canonical denial. Intent revisions and wider Plans preserve running and granted work
 * while the current approved Plan still grants the Agent and resource.
 */
export function evaluateGoalTaskEnvelopeEffect(
  task: Pick<GoalTaskScope, 'domain' | 'resources' | 'responsibleUserId' | 'ended'>,
  input: Omit<GoalTaskAccessInput, 'domain' | 'resources' | 'responsibleHumanId'>
): GoalTaskAccessResult {
  return evaluateGoalTaskAccess({
    ...input,
    domain: task.ended === null ? task.domain : null,
    resources: task.resources,
    responsibleHumanId: task.responsibleUserId,
  });
}
