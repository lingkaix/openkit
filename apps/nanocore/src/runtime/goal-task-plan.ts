import type { PolicyDecision } from '@openkit/policy-kernel';
import { evaluatePolicyKernel } from '../policy/workspace-access.js';
import type { GoalTaskScope } from './goal-task-operations.js';

/**
 * Why the approved Plan of a Goal does not give this work now, or null when it does. The Coordinator
 * asks it when it gives the work, and Core asks it again before a Worker starts.
 */
export function whyPlanRefuses({
  domain,
  resources,
  ...work
}: Pick<GoalTaskScope, 'domain' | 'resources'> & {
  readonly workspaceId: string;
  readonly agentId: string;
  /** What the responsible person may do. The Plan never gives more. */
  readonly humanKernel: PolicyDecision;
}): { readonly code: string; readonly message: string } | null {
  const code = 'goal_task_not_allowed';
  if (!domain)
    return {
      code,
      message: 'The time of the approved Plan is over. A new Plan can give this work again.',
    };
  const { planVersionId } = domain.source;
  const { effect } = evaluatePolicyKernel({
    operation: 'turn.run',
    goal: { ...work, domain, resources, planVersionId },
  });
  return effect === 'allow'
    ? null
    : {
        code,
        message:
          'The approved Plan does not give this Agent, or one of the policy resources that the request names.',
      };
}
