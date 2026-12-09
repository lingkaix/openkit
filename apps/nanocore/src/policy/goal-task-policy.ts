import type { PolicyDecision } from '@openkit/policy-kernel';
import {
  AgentIdSchema,
  PolicyResourceV1Schema,
  type PolicySubjectV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { readNativeGoalView } from '../runtime/goal-owner.js';
import {
  type GoalTaskPolicyContext,
  type GoalTaskPolicyReadPort,
  readGoalTaskPolicyContext,
} from '../runtime/goal-task-policy-context.js';
import type { SchedulerExecutionLineage } from '../scheduler-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import type { GoalDomainPolicyService } from './goal-domains.js';
import type { PolicyUseDecision } from './permission-decisions.js';
import { evaluateGoalTaskAccess, evaluatePolicyKernel } from './workspace-access.js';

/** Actual native Worker facts; the live and captured entry owners keep their own lifecycle guards. */
export interface GoalTaskEvaluationInput {
  readonly workspaceDb: WorkspaceDb;
  readonly lineage: SchedulerExecutionLineage;
  readonly subject: z.infer<typeof PolicySubjectV1Schema>;
  readonly operation: string;
  readonly resource: z.infer<typeof PolicyResourceV1Schema>;
  readonly humanKernel: PolicyDecision;
  /** Optional already-sampled current Task context from the enclosing synchronous policy check. */
  readonly context?: GoalTaskPolicyContext | null;
}

/** Joins the canonical Task reader and current Policy owner without retaining another envelope. */
export function createGoalTaskPolicyService(deps: {
  readonly coreDb: CoreDb;
  readonly store: GoalTaskPolicyReadPort;
  readonly domains?: Pick<GoalDomainPolicyService, 'read' | 'readForDecision' | 'readPermissions'>;
}) {
  function evaluate(input: GoalTaskEvaluationInput, decision?: PolicyUseDecision) {
    const context =
      input.context !== undefined
        ? input.context
        : readGoalTaskPolicyContext({
            coreDb: deps.coreDb,
            store: deps.store,
            db: input.workspaceDb,
            lineage: input.lineage,
          });
    if (!context) return null;
    if (
      input.subject.principal.kind !== 'agent' ||
      input.subject.principal.id !== context.agentId ||
      input.subject.responsibleHumanId !== context.responsibleUserId ||
      input.subject.process?.workspaceId !== context.workspaceId ||
      input.subject.process.threadId !== context.taskThreadId ||
      input.subject.process.turnId !== context.turnId
    )
      throw new Error('Goal Task Policy subject must match the canonical current Task context.');
    const key =
      context.goalId === null ? null : { workspaceId: context.workspaceId, goalId: context.goalId };
    if (key && !deps.domains) throw new Error('Goal Task Policy domain is unavailable.');
    const domain =
      key && deps.domains
        ? decision
          ? deps.domains.readForDecision({ ...key, decision })
          : deps.domains.read(key)
        : null;
    const result = evaluateGoalTaskAccess({
      ...input,
      domain,
      goalRequired: key !== null,
      permissions:
        key && deps.domains
          ? deps.domains.readPermissions({ context, ...(decision ? { decision } : {}) })
          : [],
      responsibleHumanId: context.responsibleUserId,
      resources: context.resources,
    });
    return {
      ...result,
      authorizationRevision: policyDigest({
        scope: result.authorizationRevision,
        requestInputHash: context.requestInputHash,
        environmentRevision: context.environmentRevision ?? null,
      }),
      authorizationUses:
        result.kernel.effect === 'allow'
          ? [domain, result.permission].flatMap((statement) =>
              statement?.lifetime.uses !== undefined
                ? [
                    {
                      statement: { id: statement.id, digest: policyDigest(statement) },
                      limit: statement.lifetime.uses,
                    },
                  ]
                : []
            )
          : [],
    };
  }
  return {
    /** Null means non-Task execution; every Task retains its finite native selection. */
    evaluateTask(input: GoalTaskEvaluationInput) {
      return evaluate(input);
    },
    /** Rechecks this same effect after its final atomic allow; never use this to authorize a new call. */
    readTaskDecision(input: GoalTaskEvaluationInput & { readonly decision: PolicyUseDecision }) {
      const result = evaluate(input, input.decision);
      if (!result) return null;
      const { authorizationUses: _uses, ...current } = result;
      return current;
    },
    /** Prepared Task facts precede any Session; this admission does not grant or consume an effect. */
    evaluateAdmission(input: {
      readonly workspaceDb: WorkspaceDb;
      readonly goalId: string;
      readonly planVersionId: string;
      readonly agentId: string;
      readonly responsibleHumanId: string;
      readonly resources: readonly z.infer<typeof PolicyResourceV1Schema>[];
      readonly humanKernel: PolicyDecision;
    }) {
      if (!deps.domains) throw new Error('Goal Task Policy domain is unavailable.');
      const workspaceId = input.workspaceDb.workspaceId;
      const goal = readNativeGoalView(input.workspaceDb, input.goalId).goal;
      if (
        !goal ||
        goal.disposition ||
        goal.workspaceId !== workspaceId ||
        goal.responsibleUserId !== input.responsibleHumanId ||
        goal.activePlanVersionId !== input.planVersionId
      )
        throw new Error(
          'Prepared Task Policy admission requires the current Goal, Plan and responsible human.'
        );
      const agentId = AgentIdSchema.parse(input.agentId);
      const resources = input.resources.map((value) => PolicyResourceV1Schema.parse(value));
      const domain = deps.domains.read({ workspaceId, goalId: input.goalId });
      return {
        domainAvailable: domain?.state === 'active',
        kernel: evaluatePolicyKernel({
          operation: 'turn.run',
          goal: {
            domain,
            workspaceId,
            planVersionId: input.planVersionId,
            agentId,
            resources,
            humanKernel: input.humanKernel,
          },
        }),
        authorizationRevision: policyDigest({
          domain,
          workspaceId,
          planVersionId: input.planVersionId,
          agentId,
          resources,
          humanKernel: input.humanKernel,
        }),
      };
    },
  };
}

/** Native Goal/Task consumers use the service without importing transport bindings. */
export type GoalTaskPolicyService = ReturnType<typeof createGoalTaskPolicyService>;
