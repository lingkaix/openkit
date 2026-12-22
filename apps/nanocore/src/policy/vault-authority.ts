import type { PolicyDecision } from '@openkit/policy-kernel';
import { policyDigest } from '@openkit/protocol/digest';
import { requireNativeCoordinatorGoal } from '../runtime/goal-owner.js';
import type { GoalTaskPolicyReadPort } from '../runtime/goal-task-policy-context.js';
import { readVaultRequesterAuthority } from '../runtime/worker-credential-authority.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { VaultBindingRequester } from '../storage/vault-native-codecs.js';
import { createGoalTaskPolicyService } from './goal-task-policy.js';
import type { InterceptionInput } from './interception.js';
import type { PolicyUseDecision } from './permission-decisions.js';
import type { PolicyProposal } from './statements.js';
import type { GoalTaskAccessResult } from './workspace-access.js';

/** Repeats the actual caller, Coordinator and optional Task composition for all governed Vault operations. */
export function readVaultAuthority(input: {
  readonly coreDb: CoreDb;
  readonly store: GoalTaskPolicyReadPort;
  readonly workspaceDb: WorkspaceDb;
  readonly workspaceId: string;
  readonly requester: VaultBindingRequester;
  readonly coordinator: Parameters<typeof requireNativeCoordinatorGoal>[1] | null;
  readonly worker: {
    readonly lineage: SchedulerExecutionLineage;
    readonly goalLinked: boolean;
  } | null;
  readonly subject: PolicyProposal['subject'];
  readonly resource: PolicyProposal['resource'];
  readonly operation: string;
  readonly mutating: boolean;
  readonly taskPolicy:
    | Pick<ReturnType<typeof createGoalTaskPolicyService>, 'evaluateTask' | 'readTaskDecision'>
    | null
    | undefined;
  readonly decision?: PolicyUseDecision;
}): {
  kernel: PolicyDecision;
  goal: GoalTaskAccessResult | null;
  revision: string;
  authorizationUses: InterceptionInput['authorizationUses'];
  callerRevision: string;
  coordinator: ReturnType<typeof requireNativeCoordinatorGoal> | null;
} {
  const evaluated = readVaultRequesterAuthority(
    input.coreDb,
    input.workspaceId,
    input.requester,
    input.operation,
    input.mutating
  );
  const currentCoordinator = input.coordinator
    ? requireNativeCoordinatorGoal(input.workspaceDb, input.coordinator)
    : null;
  const goalInput = input.worker
    ? {
        workspaceDb: input.workspaceDb,
        lineage: input.worker.lineage,
        subject: input.subject,
        operation: input.operation,
        resource: input.resource,
        humanKernel: evaluated.decision,
      }
    : null;
  const taskPolicy =
    input.worker && !input.worker.goalLinked && input.subject.principal.kind === 'agent'
      ? createGoalTaskPolicyService({ coreDb: input.coreDb, store: input.store })
      : input.taskPolicy;
  let goal: GoalTaskAccessResult | null = null;
  let authorizationUses: InterceptionInput['authorizationUses'] = [];
  if (taskPolicy && goalInput) {
    if (input.decision)
      goal = taskPolicy.readTaskDecision({ ...goalInput, decision: input.decision });
    else {
      const evaluatedTask = taskPolicy.evaluateTask(goalInput);
      goal = evaluatedTask;
      authorizationUses = evaluatedTask?.authorizationUses ?? [];
    }
  }
  if (
    input.worker &&
    (input.worker.goalLinked || input.subject.principal.kind === 'agent') &&
    !goal
  )
    throw new Error('Current Goal Task authority is unavailable.');
  return {
    kernel: goal?.kernel ?? evaluated.decision,
    goal,
    revision: policyDigest({
      caller: evaluated,
      goalTask: goal?.authorizationRevision ?? null,
      coordinator: currentCoordinator,
    }),
    authorizationUses,
    callerRevision: policyDigest(evaluated),
    coordinator: currentCoordinator,
  };
}
