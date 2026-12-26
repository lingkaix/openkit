import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CompiledServerPolicyRuntimeConfig,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { compiledPolicyDocument } from './compiled-policy.js';
import { statementAuthorApplies } from './default-policy.js';
import { isCurrentServerPolicyAuthor } from './operation-authorizer.js';
import { evaluatePolicyKernel } from './workspace-access.js';

/** Closed set of operations an administrator may grant the autonomous operations agent. */
export const OPERATIONS_AGENT_OPERATIONS = [
  'status',
  'image-diff',
  'failed-step',
  'server-knowledge',
  'propose-server-knowledge-finding',
] as const;

export type OperationsAgentOperation = (typeof OPERATIONS_AGENT_OPERATIONS)[number];

/** Minimum trio of operations required before the operations agent may start a Turn. */
export const REQUIRED_OPERATIONS_AGENT_OPERATIONS = [
  'status',
  'image-diff',
  'failed-step',
] as const satisfies readonly OperationsAgentOperation[];

const OPERATION_LABELS: Readonly<Record<OperationsAgentOperation, string>> = {
  status: 'read Agent status, readiness, and RuntimeTarget projection',
  'image-diff': 'compare active and target Worker image defaults and layout metadata',
  'failed-step': 'read audited Worker image maintenance failure records',
  'server-knowledge': 'search and read active non-masked Server Knowledge pages',
  'propose-server-knowledge-finding':
    'propose a redacted operational finding to Server Knowledge for administrator review',
};

const VALID_OPERATION_SET: ReadonlySet<string> = new Set(OPERATIONS_AGENT_OPERATIONS);

/** Canonical Policy Kernel action name for one operations-agent operation. */
export function operationsAgentKernelAction(operation: OperationsAgentOperation): string {
  return `worker-environment.maintenance.agent.${operation}`;
}

/**
 * Generates the exact administrator-facing approval text directly from `agentOperations`
 * so what the administrator approves and what the Policy Kernel enforces cannot diverge.
 */
export function describeWorkerEnvironmentMaintenanceGrant(
  agentId: string,
  agentOperations?: readonly OperationsAgentOperation[] | undefined
): string {
  const base = `Allow unattended selection of the paired Worker image for Agent ${agentId} when defaults and storage layout stay unchanged.`;
  if (!agentOperations || agentOperations.length === 0) {
    return `${base} No autonomous operations agent is permitted to start.`;
  }
  const canonical = OPERATIONS_AGENT_OPERATIONS.filter((name) => agentOperations.includes(name));
  const labels = canonical.map((name) => `${name} (${OPERATION_LABELS[name]})`).join('; ');
  const canStart = REQUIRED_OPERATIONS_AGENT_OPERATIONS.every((name) => canonical.includes(name));
  const startClause = canStart
    ? 'The autonomous operations agent may start when judgment is needed and may perform only these operations:'
    : 'The autonomous operations agent cannot start because status, image-diff, and failed-step are not all listed; listed operations:';
  return `${base} ${startClause} ${labels}.`;
}

/** Narrow pin for re-checking an already started autonomous administration Turn. */
export interface OperationsAgentStatementPin {
  readonly responsibleUserId: string;
  readonly statementId: string;
  readonly statementDigest: string;
}

/** Result of asking the Policy Kernel for one operations-agent operation on one Agent. */
export type OperationsAgentPolicyDecision =
  | {
      readonly effect: 'allow';
      readonly reason: string;
      readonly responsibleUserId: string;
      readonly statementId: string;
      readonly statementDigest: string;
      readonly policyRevision: string;
    }
  | {
      readonly effect: 'deny';
      readonly reason:
        | 'no_permission'
        | 'operation_not_granted'
        | 'permission_expired'
        | 'permission_author_inactive';
    };

/**
 * Extracts validated `agentOperations` from a `worker-environment-maintenance` grant when present.
 * Unknown or malformed shapes fail closed to null so no agent operation is granted.
 */
function readWorkerMaintenanceAgentOperations(
  grant: unknown
): readonly OperationsAgentOperation[] | null {
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return null;
  const record = grant as { readonly kind?: unknown; readonly agentOperations?: unknown };
  if (record.kind !== 'worker-environment-maintenance') return null;
  if (record.agentOperations === undefined) return [];
  if (!Array.isArray(record.agentOperations) || record.agentOperations.length === 0) return null;
  const seen = new Set<OperationsAgentOperation>();
  for (const entry of record.agentOperations) {
    if (typeof entry !== 'string' || !VALID_OPERATION_SET.has(entry)) return null;
    const typed = entry as OperationsAgentOperation;
    if (seen.has(typed)) return null;
    seen.add(typed);
  }
  return [...seen];
}

function serverActionRequiredFor(operation: OperationsAgentOperation): string {
  if (operation === 'server-knowledge') return 'knowledge.read';
  if (operation === 'propose-server-knowledge-finding') return 'knowledge.write';
  return 'api.call';
}

/**
 * Evaluates ONE exact operations-agent operation for ONE Agent through the single Policy Kernel.
 *
 * The agent receives ONLY the operations named in `grant.agentOperations` via a narrowed agent
 * principal (`{ kind: 'agent', id: 'assistant' }`) and NEVER borrows broad human administrator
 * authority (A-POL-64). Prohibitions and quarantines always win, and withdrawal, expiry, or loss
 * of the author's current administrator authority denies immediately (A-POL-93).
 */
export function evaluateOperationsAgentOperation(
  document: PolicyDocumentV1,
  agentId: string,
  operation: OperationsAgentOperation,
  now: number,
  authorCurrent: (id: string) => boolean,
  pinned?: OperationsAgentStatementPin | undefined
): OperationsAgentPolicyDecision {
  const kernelAction = operationsAgentKernelAction(operation);
  const agentResource = {
    kind: 'container',
    container: { owner: { kind: 'server' }, kind: 'agent', id: agentId },
  } as const;
  let denyReason: Extract<OperationsAgentPolicyDecision, { effect: 'deny' }>['reason'] =
    'no_permission';

  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'allow' ||
      statement.author.kind !== 'human' ||
      statement.authority.kind !== 'human' ||
      statement.author.id !== statement.authority.userId ||
      statement.lifetime.anchor.owner.kind !== 'server' ||
      statement.lifetime.anchor.kind !== 'agent' ||
      statement.lifetime.anchor.id !== agentId
    ) {
      continue;
    }
    const grantedOps = readWorkerMaintenanceAgentOperations(statement.grant);
    if (grantedOps === null) continue;
    const statementDigest = policyDigest(statement);
    if (
      pinned &&
      (statement.id !== pinned.statementId ||
        statementDigest !== pinned.statementDigest ||
        statement.author.id !== pinned.responsibleUserId)
    ) {
      continue;
    }
    if (statement.lifetime.notAfter && Date.parse(statement.lifetime.notAfter) <= now) {
      denyReason = 'permission_expired';
      continue;
    }
    if (!statementAuthorApplies(statement, authorCurrent)) {
      denyReason = 'permission_author_inactive';
      continue;
    }
    const userId = statement.author.id;
    // The author must still hold current Server administration authority and not be prohibited
    // from the underlying Server action or mechanical maintenance.
    const authorManual = evaluatePolicyKernel({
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
    if (authorManual.effect !== 'allow') {
      denyReason = 'no_permission';
      continue;
    }
    const requiredServerAction = serverActionRequiredFor(operation);
    if (requiredServerAction !== 'api.call') {
      const authorSurface = evaluatePolicyKernel({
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
        operation: requiredServerAction,
        target: { kind: 'server', family: 'knowledge' },
        mutating: requiredServerAction === 'knowledge.write',
        serverPolicy: { document, now },
      });
      if (authorSurface.effect !== 'allow') {
        denyReason = 'operation_not_granted';
        continue;
      }
    }

    // Active quarantines and explicit prohibitions on the agent, responsible human, or server bind the agent principal.
    const restrictions = document.statements.flatMap((entry) => {
      if (entry.kind !== 'permission' || entry.state !== 'active' || entry.effect !== 'prohibit') {
        return [];
      }
      if (entry.lifetime.anchor.kind === 'quarantine') {
        return [{ ...entry, scope: { ...entry.scope, actions: [kernelAction] } }];
      }
      const touchesAgentOrServer = entry.scope.resources.some(
        (resource) =>
          resource.kind === 'container' &&
          resource.container.owner.kind === 'server' &&
          ((resource.container.kind === 'agent' && resource.container.id === agentId) ||
            (resource.container.kind === 'server' && resource.container.id === 'server'))
      );
      if (!touchesAgentOrServer) return [];
      const mapsToKernelAction = entry.scope.actions.some(
        (action) =>
          action === kernelAction ||
          action === 'worker-environment.maintenance-apply' ||
          action === 'api.call' ||
          action === requiredServerAction
      );
      if (!mapsToKernelAction) return [];
      return [
        {
          ...entry,
          scope: {
            ...entry.scope,
            actions: [kernelAction],
            resources: [agentResource],
          },
        },
      ];
    });

    const domain = {
      id: statement.id,
      scope: {
        subjects: [{ kind: 'agent' as const, id: ADMINISTRATION_AGENT_ID }],
        actions: grantedOps.map(operationsAgentKernelAction),
        resources: [agentResource],
      },
    };
    const decision = evaluatePolicyKernel({
      operation: kernelAction,
      subject: {
        principal: { kind: 'agent', id: ADMINISTRATION_AGENT_ID },
        responsibleHumanId: userId,
        process: null,
      },
      resource: agentResource,
      domain,
      policy: {
        document: {
          schemaVersion: 1,
          ...(document.groups ? { groups: document.groups } : {}),
          statements: restrictions,
        },
        documentScope: 'server',
        now,
        authorCurrent,
        anchorCurrent: () => true,
      },
    });
    if (decision.effect === 'allow') {
      return {
        effect: 'allow',
        reason: decision.reasons[0]?.code ?? 'granted',
        responsibleUserId: userId,
        statementId: statement.id,
        statementDigest,
        policyRevision: policyDigest(document),
      };
    }
    if (grantedOps.length > 0 && denyReason === 'no_permission') {
      denyReason = 'operation_not_granted';
    }
  }
  return { effect: 'deny', reason: denyReason };
}

/**
 * Evaluates whether the autonomous operations agent may start for `agentId`.
 * All three required operations (`status`, `image-diff`, `failed-step`) must be permitted
 * by the same current active Server Policy statement through the one Policy Kernel.
 */
export function evaluateOperationsAgentStart(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean
): OperationsAgentPolicyDecision {
  let firstDeny: OperationsAgentPolicyDecision = { effect: 'deny', reason: 'no_permission' };
  for (const statement of document.statements) {
    if (
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.effect !== 'allow' ||
      statement.author.kind !== 'human' ||
      statement.lifetime.anchor.owner.kind !== 'server' ||
      statement.lifetime.anchor.kind !== 'agent' ||
      statement.lifetime.anchor.id !== agentId
    ) {
      continue;
    }
    if (readWorkerMaintenanceAgentOperations(statement.grant) === null) continue;
    const pin: OperationsAgentStatementPin = {
      responsibleUserId: statement.author.id,
      statementId: statement.id,
      statementDigest: policyDigest(statement),
    };
    let lastAllow: Extract<OperationsAgentPolicyDecision, { effect: 'allow' }> | null = null;
    let allAllowed = true;
    for (const required of REQUIRED_OPERATIONS_AGENT_OPERATIONS) {
      const decision = evaluateOperationsAgentOperation(
        document,
        agentId,
        required,
        now,
        authorCurrent,
        pin
      );
      if (decision.effect !== 'allow') {
        if (firstDeny.effect === 'deny' && firstDeny.reason === 'no_permission') {
          firstDeny = decision;
        }
        allAllowed = false;
        break;
      }
      lastAllow = decision;
    }
    if (allAllowed && lastAllow) return lastAllow;
  }
  return firstDeny;
}

/** Reads a fresh off-Main Policy and authority snapshot and asks the Policy Kernel for one operation. */
export async function currentOperationsAgentOperation(
  owner: { readonly dataRoot: string; readonly runtimeConfig: CompiledServerPolicyRuntimeConfig },
  agentId: string,
  operation: OperationsAgentOperation,
  pinned?: OperationsAgentStatementPin | undefined
): Promise<OperationsAgentPolicyDecision> {
  const compiled = owner.runtimeConfig.current().compiledServerPolicy;
  if (compiled.invalidError) throw compiled.invalidError;
  const authors = collectMaintenanceAuthors(compiled.document, agentId, pinned);
  return withWorkerWorkspaceMembership(
    owner,
    {
      mode: 'none',
      extraUserIds: authors,
      includeAdminTokensForUserIds: authors,
    },
    () => {
      if (owner.runtimeConfig.current().compiledServerPolicy !== compiled) {
        return { effect: 'deny', reason: 'no_permission' } as const;
      }
      const document = readAdmittedPolicyDocument(
        owner,
        compiled.invalidError ? compiled.rawInput : compiled.document
      );
      const now = Date.now();
      return evaluateOperationsAgentOperation(
        document,
        agentId,
        operation,
        now,
        (id) => isCurrentServerPolicyAuthor(owner, id, now),
        pinned
      );
    }
  );
}

/** Reads a fresh off-Main Policy and authority snapshot and asks the Policy Kernel whether the agent may start. */
export async function currentOperationsAgentStart(
  owner: { readonly dataRoot: string; readonly runtimeConfig: CompiledServerPolicyRuntimeConfig },
  agentId: string,
  pinned?: OperationsAgentStatementPin | undefined
): Promise<OperationsAgentPolicyDecision> {
  const compiled = owner.runtimeConfig.current().compiledServerPolicy;
  if (compiled.invalidError) throw compiled.invalidError;
  const authors = collectMaintenanceAuthors(compiled.document, agentId, pinned);
  return withWorkerWorkspaceMembership(
    owner,
    {
      mode: 'none',
      extraUserIds: authors,
      includeAdminTokensForUserIds: authors,
    },
    () => {
      if (owner.runtimeConfig.current().compiledServerPolicy !== compiled) {
        return { effect: 'deny', reason: 'no_permission' } as const;
      }
      const document = readAdmittedPolicyDocument(
        owner,
        compiled.invalidError ? compiled.rawInput : compiled.document
      );
      const now = Date.now();
      const authorCurrent = (id: string) => isCurrentServerPolicyAuthor(owner, id, now);
      if (pinned) {
        let lastAllow: Extract<OperationsAgentPolicyDecision, { effect: 'allow' }> | null = null;
        for (const required of REQUIRED_OPERATIONS_AGENT_OPERATIONS) {
          const decision = evaluateOperationsAgentOperation(
            document,
            agentId,
            required,
            now,
            authorCurrent,
            pinned
          );
          if (decision.effect !== 'allow') return decision;
          lastAllow = decision;
        }
        return lastAllow ?? ({ effect: 'deny', reason: 'no_permission' } as const);
      }
      return evaluateOperationsAgentStart(document, agentId, now, authorCurrent);
    }
  );
}

function collectMaintenanceAuthors(
  document: PolicyDocumentV1,
  agentId: string,
  pinned?: OperationsAgentStatementPin | undefined
): string[] {
  // Include every Policy statement author so prohibitions/quarantines authored by another
  // administrator always have their current authority loaded in the off-Main snapshot.
  const authors = new Set<string>(compiledPolicyDocument(document).authorIds);
  if (pinned) authors.add(pinned.responsibleUserId);
  for (const statement of document.statements) {
    if (
      statement.kind === 'permission' &&
      readWorkerMaintenanceAgentOperations(statement.grant) !== null &&
      statement.lifetime.anchor.owner.kind === 'server' &&
      statement.lifetime.anchor.kind === 'agent' &&
      statement.lifetime.anchor.id === agentId &&
      statement.author.kind === 'human'
    ) {
      authors.add(statement.author.id);
    }
  }
  return [...authors];
}
