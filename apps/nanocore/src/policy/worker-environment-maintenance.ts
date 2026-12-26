import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { isCurrentServerPolicyAuthor } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CompiledServerPolicyRuntimeConfig,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { statementAuthorApplies } from './default-policy.js';
import { evaluatePolicyKernel } from './workspace-access.js';

export type WorkerMaintenanceDecision =
  | {
      effect: 'deny';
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
  authorCurrent: (id: string) => boolean
): WorkerMaintenanceDecision {
  let reason: Extract<WorkerMaintenanceDecision, { effect: 'deny' }>['reason'] = 'no_permission';
  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.grant.kind !== 'worker-environment-maintenance' ||
      statement.lifetime.anchor.id !== agentId ||
      statement.author.kind !== 'human'
    )
      continue;
    if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now) {
      reason = 'permission_expired';
      continue;
    }
    if (!statementAuthorApplies(statement, authorCurrent)) {
      reason = 'permission_author_inactive';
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
      reason = 'no_permission';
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
      domain: statement,
      policy: {
        document: { schemaVersion: 1, statements: restrictions },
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
        statementDigest: policyDigest(statement),
        policyRevision: policyDigest(document),
      };
    reason = 'no_permission';
  }
  return { effect: 'deny', reason };
}

/** Take a new off-Main authority and Policy snapshot for each effect, not just at startup. */
export async function currentWorkerMaintenance(
  owner: { dataRoot: string; runtimeConfig: CompiledServerPolicyRuntimeConfig },
  agentId: string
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
        return { effect: 'deny', reason: 'no_permission' } as const;
      const document = readAdmittedPolicyDocument(owner, compiled.rawInput);
      const now = Date.now();
      return evaluateWorkerMaintenance(document, agentId, now, (id) =>
        isCurrentServerPolicyAuthor(owner, id, now)
      );
    }
  );
}
