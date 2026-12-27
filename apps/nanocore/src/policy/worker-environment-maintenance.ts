import { expandRestrictedOperations } from '@openkit/config-schema';
import {
  type PolicyDocumentV1,
  type PolicyEvaluatedRulesV1,
  type PolicyEvaluatedRuleV1,
  WorkerMaintenanceAgentOperationsSchema,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest } from '@openkit/protocol/digest';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CompiledServerPolicyRuntimeConfig,
  isPolicyAdmissionUnavailable,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { compiledPolicyDigest, compiledPolicyDocument } from './compiled-policy.js';
import { statementAuthorApplies } from './default-policy.js';
import { isCurrentServerPolicyAuthor } from './operation-authorizer.js';
import {
  buildEvaluatedRulesOrUndefined,
  evaluatedRulesOfKernelDecision,
  evaluatePolicyKernel,
} from './workspace-access.js';

const apply = 'worker-environment.maintenance-apply';
export type OperationsAgentOperation =
  (typeof WorkerMaintenanceAgentOperationsSchema.element.options)[number];
type Operation = OperationsAgentOperation | typeof apply;
type RequestedPermission = {
  statementId: string;
  statementDigest: string;
  responsibleUserId?: string;
};
type Owner = { dataRoot: string; runtimeConfig: CompiledServerPolicyRuntimeConfig };
type Denial = 'no_permission' | 'permission_expired' | 'permission_author_inactive';
type Permission = {
  effect: 'allow';
  reason: string;
  responsibleUserId: string;
  statementId: string;
  statementDigest: string;
  policyRevision: string;
};
export type WorkerMaintenanceDecision =
  | Permission
  | {
      effect: 'deny';
      reason: Denial;
      policyRevision: string;
      evaluatedRules?: PolicyEvaluatedRulesV1;
    };
export type MaintenanceDecision = (
  | Permission
  | {
      effect: 'deny';
      reason:
        | Denial
        | 'operation_not_granted'
        | 'prohibited'
        | 'policy_changed'
        | 'policy_unreadable';
      policyRevision: string;
    }
) & { evaluatedRules: PolicyEvaluatedRulesV1 | undefined };

export function operationsAgentKernelAction(operation: OperationsAgentOperation): string {
  return `worker-environment.maintenance.agent.${operation}`;
}

// A projected restriction must point back to the original rule in the deciding Policy revision.
function refusingRules(
  document: PolicyDocumentV1,
  decision: ReturnType<typeof evaluatePolicyKernel>,
  matched: PolicyEvaluatedRuleV1
) {
  const rules = evaluatedRulesOfKernelDecision(decision);
  if (!rules?.some((entry) => entry.role === 'decided')) return undefined;
  const entries = [matched];
  for (const rule of rules) {
    const original = document.statements.find((statement) => statement.id === rule.statementId);
    if (rule.document !== 'server' || !original) return undefined;
    entries.push({ ...rule, digest: effectivePolicyStatementDigest(original, document) });
  }
  return buildEvaluatedRulesOrUndefined(entries);
}

function agentResource(agentId: string) {
  return {
    kind: 'container',
    container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
  } as const;
}

function maintenanceRestrictions(
  document: PolicyDocumentV1,
  resource: ReturnType<typeof agentResource>,
  action: string,
  knowledge: 'knowledge.read' | 'knowledge.write' | null
) {
  return document.statements.flatMap((entry) => {
    if (entry.kind !== 'permission' || entry.state !== 'active' || entry.effect !== 'prohibit')
      return [];
    if (entry.lifetime.anchor.kind === 'quarantine')
      return [{ ...entry, scope: { ...entry.scope, actions: [action] } }];
    if (
      !entry.scope.resources.some(
        (item) =>
          item.kind === 'container' &&
          item.container.owner.kind === 'server' &&
          ((item.container.kind === 'agent' && item.container.id === resource.container.id) ||
            (item.container.kind === 'server' && item.container.id === 'server') ||
            (knowledge && item.container.kind === 'knowledge'))
      )
    )
      return [];
    if (
      !expandRestrictedOperations(entry.scope.actions).some(
        (name) =>
          name === action ||
          name === apply ||
          name === 'api.call' ||
          name === knowledge ||
          (knowledge === 'knowledge.write' && name === 'knowledge.propose')
      )
    )
      return [];
    return [{ ...entry, scope: { ...entry.scope, actions: [action], resources: [resource] } }];
  });
}

/** One current statement must authorize every operation in the request. */
export function evaluateMaintenance(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  operations: readonly [Operation, ...Operation[]],
  requested?: RequestedPermission
): MaintenanceDecision {
  const policyRevision = compiledPolicyDigest(document);
  const resource = agentResource(agentId);
  type Refusal = Extract<MaintenanceDecision, { effect: 'deny' }>;
  let refusal: Refusal = {
    effect: 'deny',
    reason: 'no_permission',
    policyRevision,
    evaluatedRules: buildEvaluatedRulesOrUndefined([]),
  };
  grants: for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'allow' ||
      statement.grant.kind !== 'worker-environment-maintenance' ||
      statement.author.kind !== 'human' ||
      statement.authority.kind !== 'human' ||
      statement.author.id !== statement.authority.userId ||
      statement.lifetime.anchor.owner.kind !== 'server' ||
      statement.lifetime.anchor.kind !== 'agent' ||
      statement.lifetime.anchor.id !== agentId
    )
      continue;
    const userId = statement.author.id;
    const [subject] = statement.scope.subjects;
    if (statement.scope.subjects.length !== 1 || subject?.kind !== 'human' || subject.id !== userId)
      continue;
    const digest = effectivePolicyStatementDigest(statement, document);
    if (
      requested &&
      (requested.statementId !== statement.id ||
        requested.statementDigest !== digest ||
        (requested.responsibleUserId !== undefined && requested.responsibleUserId !== userId))
    )
      continue;

    const matched = {
      document: 'server',
      statementId: statement.id,
      digest,
      role: 'matched',
    } as const;
    function deny(
      reason: Refusal['reason'],
      restriction?: ReturnType<typeof evaluatePolicyKernel>
    ) {
      if (refusal.reason === 'no_permission' || reason === 'prohibited') {
        refusal = {
          effect: 'deny',
          reason,
          policyRevision,
          evaluatedRules: restriction
            ? refusingRules(document, restriction, matched)
            : buildEvaluatedRulesOrUndefined([matched]),
        };
      }
    }
    if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now) {
      deny('permission_expired');
      continue;
    }
    if (!statementAuthorApplies(statement, authorCurrent)) {
      deny('permission_author_inactive');
      continue;
    }
    const facts = {
      userId,
      activeUser: true,
      administrator: true,
      credential: { kind: 'retained-author', current: true, readOnly: false, workspaceBound: true },
    } as const;
    const manual = evaluatePolicyKernel({
      facts,
      operation: 'api.call',
      target: { kind: 'server' },
      mutating: true,
      serverPolicy: { document, now },
    });
    if (manual.effect !== 'allow') {
      deny('prohibited', manual);
      continue;
    }
    const granted = statement.grant.agentOperations;
    if (
      operations[0] !== apply &&
      (!granted || !WorkerMaintenanceAgentOperationsSchema.safeParse(granted).success)
    ) {
      deny('no_permission');
      continue;
    }
    let reason = 'granted';
    for (const operation of operations) {
      const action = operation === apply ? apply : operationsAgentKernelAction(operation);
      const knowledge =
        operation === 'server-knowledge'
          ? 'knowledge.read'
          : operation === 'propose-server-knowledge-finding'
            ? 'knowledge.write'
            : null;
      if (knowledge) {
        const surface = evaluatePolicyKernel({
          facts,
          operation: knowledge,
          target: { kind: 'server', family: 'knowledge' },
          mutating: knowledge === 'knowledge.write',
          serverPolicy: { document, now },
        });
        if (surface.effect !== 'allow') {
          deny('prohibited', surface);
          continue grants;
        }
      }
      const principal =
        operation === apply ? subject : ({ kind: 'agent', id: ADMINISTRATION_AGENT_ID } as const);
      const decision = evaluatePolicyKernel({
        operation: action,
        subject: {
          principal,
          process: null,
          ...(operation === apply ? {} : { responsibleHumanId: userId }),
        },
        resource,
        domain: {
          id: statement.id,
          scope:
            operation === apply
              ? { ...statement.scope, subjects: [subject] }
              : {
                  subjects: [principal],
                  actions: (granted ?? []).map(operationsAgentKernelAction),
                  resources: [resource],
                },
        },
        policy: {
          document: {
            ...document,
            statements: maintenanceRestrictions(document, resource, action, knowledge),
          },
          documentScope: 'server',
          now,
          authorCurrent,
          anchorCurrent: () => true,
        },
      });
      if (decision.effect !== 'allow') {
        if (decision.trace.matchedProhibitions.length) deny('prohibited', decision);
        else deny(operation === apply ? 'no_permission' : 'operation_not_granted');
        continue grants;
      }
      reason = decision.reasons[0]?.code ?? 'granted';
    }
    return {
      effect: 'allow',
      reason,
      responsibleUserId: userId,
      statementId: statement.id,
      statementDigest: digest,
      policyRevision,
      evaluatedRules: buildEvaluatedRulesOrUndefined([{ ...matched, role: 'decided' }]),
    };
  }
  return refusal;
}

export async function currentMaintenance(
  owner: Owner,
  agentId: string,
  operations: readonly [Operation, ...Operation[]],
  requested?: RequestedPermission
): Promise<MaintenanceDecision> {
  const unknown = (reason: 'policy_changed' | 'policy_unreadable'): MaintenanceDecision => ({
    effect: 'deny',
    reason,
    policyRevision: 'unknown',
    evaluatedRules: undefined,
  });
  const compiled = owner.runtimeConfig.current().compiledServerPolicy;
  if (compiled.invalidError) return unknown('policy_unreadable');
  const authors = compiledPolicyDocument(compiled.document).authorIds;
  return withWorkerWorkspaceMembership(
    owner,
    { mode: 'none', extraUserIds: authors, includeAdminTokensForUserIds: authors },
    () => {
      if (owner.runtimeConfig.current().compiledServerPolicy !== compiled)
        return unknown('policy_changed');
      let document: PolicyDocumentV1;
      try {
        document = readAdmittedPolicyDocument(owner, compiled.document);
      } catch (error) {
        if (isPolicyAdmissionUnavailable(error)) return unknown('policy_unreadable');
        throw error;
      }
      const now = Date.now();
      return evaluateMaintenance(
        document,
        agentId,
        now,
        (id) => isCurrentServerPolicyAuthor(owner, id, now),
        operations,
        requested
      );
    }
  );
}

// Selection storage derives an allow from the permission identity and takes evaluated rules only on a refusal.
function selectionDecision(decision: MaintenanceDecision): WorkerMaintenanceDecision {
  const { evaluatedRules, ...result } = decision;
  if (result.effect === 'allow') return result;
  const { reason, policyRevision } = result;
  return {
    effect: 'deny',
    reason:
      reason === 'permission_expired' || reason === 'permission_author_inactive'
        ? reason
        : 'no_permission',
    policyRevision,
    ...(evaluatedRules ? { evaluatedRules } : {}),
  };
}

export function evaluateWorkerMaintenance(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  requested?: RequestedPermission
): WorkerMaintenanceDecision {
  return selectionDecision(
    evaluateMaintenance(document, agentId, now, authorCurrent, [apply], requested)
  );
}

export async function currentWorkerMaintenance(
  owner: Owner,
  agentId: string,
  requested?: RequestedPermission
): Promise<WorkerMaintenanceDecision> {
  return selectionDecision(await currentMaintenance(owner, agentId, [apply], requested));
}
