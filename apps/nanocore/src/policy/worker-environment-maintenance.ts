import {
  buildPolicyEvaluatedRules,
  type PolicyDocumentV1,
  type PolicyEvaluatedRulesV1,
} from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CompiledServerPolicyRuntimeConfig,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { statementAuthorApplies } from './default-policy.js';
import { isCurrentServerPolicyAuthor } from './operation-authorizer.js';
import { evaluatedRulesOfKernelDecision, evaluatePolicyKernel } from './workspace-access.js';

type RequestedPermission = { statementId: string; statementDigest: string };

export type WorkerMaintenanceDecision =
  | {
      effect: 'deny';
      policyRevision: string;
      evaluatedRules?: PolicyEvaluatedRulesV1;
      reason: 'no_permission' | 'permission_expired' | 'permission_author_inactive';
    }
  | {
      effect: 'allow';
      reason: string;
      responsibleUserId: string;
      statementId: string;
      statementDigest: string;
      policyRevision: string;
    };

/** Only an admitted Server document may supply the scoped association. No ordinary permission grants it. */
export function evaluateWorkerMaintenance(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  requested?: RequestedPermission
): WorkerMaintenanceDecision {
  const policyRevision = policyDigest(document);
  type Refusal = Extract<WorkerMaintenanceDecision, { effect: 'deny' }>;
  let refusal: Refusal = {
    effect: 'deny',
    reason: 'no_permission',
    policyRevision,
    evaluatedRules: buildPolicyEvaluatedRules([]),
  };
  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.grant.kind !== 'worker-environment-maintenance' ||
      statement.lifetime.anchor.id !== agentId ||
      statement.author.kind !== 'human'
    )
      continue;
    const [subject] = statement.scope.subjects;
    if (
      statement.scope.subjects.length !== 1 ||
      subject?.kind !== 'human' ||
      subject.id !== statement.author.id
    )
      continue;
    const statementDigest = effectivePolicyStatementDigest(statement, document);
    if (
      requested &&
      (statement.id !== requested.statementId || statementDigest !== requested.statementDigest)
    )
      continue;
    const deny = (
      reason: Refusal['reason'],
      restriction?: ReturnType<typeof evaluatePolicyKernel>
    ): Refusal => {
      const result: Refusal = { effect: 'deny', reason, policyRevision };
      const rules = restriction ? evaluatedRulesOfKernelDecision(restriction) : [];
      if (!rules || (restriction && !rules.some((rule) => rule.role === 'decided'))) return result;
      // Quarantine is evaluated with the upkeep action. Record the original authored rule.
      const entries = [];
      for (const rule of rules) {
        const original = document.statements.find((entry) => entry.id === rule.statementId);
        if (!original || rule.document !== 'server') return result;
        entries.push({ ...rule, digest: effectivePolicyStatementDigest(original, document) });
      }
      result.evaluatedRules = buildPolicyEvaluatedRules([
        { document: 'server', statementId: statement.id, digest: statementDigest, role: 'matched' },
        ...entries,
      ]);
      return result;
    };
    if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now) {
      refusal = deny('permission_expired');
      continue;
    }
    if (!statementAuthorApplies(statement, authorCurrent)) {
      refusal = deny('permission_author_inactive');
      continue;
    }
    const userId = statement.author.id;
    // A retained author has no live session. Check their current right to activate by hand.
    const manual = evaluatePolicyKernel({
      facts: {
        userId,
        activeUser: true,
        administrator: true,
        credential: {
          kind: 'retained-author',
          current: true,
          readOnly: false,
          workspaceBound: true,
        },
      },
      operation: 'api.call',
      target: { kind: 'server' },
      mutating: true,
      serverPolicy: { document, now },
    });
    if (manual.effect !== 'allow') {
      refusal = deny('no_permission', manual);
      continue;
    }
    const operation = 'worker-environment.maintenance-apply';
    // Quarantine also suspends upkeep for the person in its exact resource range.
    const restrictions = document.statements.flatMap((entry) =>
      entry.kind === 'permission' && entry.lifetime.anchor.kind === 'quarantine'
        ? [{ ...entry, scope: { ...entry.scope, actions: [operation] } }]
        : []
    );
    const decision = evaluatePolicyKernel({
      operation,
      subject: { principal: statement.author, process: null },
      resource: {
        kind: 'container',
        container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
      },
      domain: { id: statement.id, scope: { ...statement.scope, subjects: [subject] } },
      policy: {
        documentScope: 'server',
        document: { ...document, statements: restrictions },
        now,
        authorCurrent,
        anchorCurrent: () => true,
      },
    });
    if (decision.effect === 'allow')
      return {
        effect: 'allow',
        reason: decision.reasons[0]!.code,
        responsibleUserId: userId,
        statementId: statement.id,
        statementDigest,
        policyRevision,
      };
    refusal = deny('no_permission', decision);
  }
  return refusal;
}

/** Take a new off-Main authority and Policy snapshot for each effect, not just at startup. */
export async function currentWorkerMaintenance(
  owner: { dataRoot: string; runtimeConfig: CompiledServerPolicyRuntimeConfig },
  agentId: string,
  requested?: RequestedPermission
): Promise<WorkerMaintenanceDecision> {
  const compiled = owner.runtimeConfig.current().compiledServerPolicy;
  if (compiled.invalidError) throw compiled.invalidError;
  const authors = compiled.document.statements.flatMap((statement) =>
    statement.kind === 'permission' &&
    statement.grant.kind === 'worker-environment-maintenance' &&
    statement.lifetime.anchor.id === agentId &&
    statement.author.kind === 'human'
      ? [statement.author.id]
      : []
  );
  return withWorkerWorkspaceMembership(
    owner,
    {
      mode: 'none',
      extraUserIds: authors,
      includeAdminTokensForUserIds: authors,
    },
    () => {
      if (owner.runtimeConfig.current().compiledServerPolicy !== compiled)
        return { effect: 'deny', reason: 'no_permission', policyRevision: 'unknown' } as const;
      const document = readAdmittedPolicyDocument(owner, compiled.rawInput);
      const now = Date.now();
      return evaluateWorkerMaintenance(
        document,
        agentId,
        now,
        (id) => isCurrentServerPolicyAuthor(owner, id, now),
        requested
      );
    }
  );
}
