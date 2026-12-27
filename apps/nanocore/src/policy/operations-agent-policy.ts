import { type PolicyDocumentV1, WorkerMaintenanceAgentOperationsSchema } from '@openkit/protocol';
import type { CompiledServerPolicyRuntimeConfig } from './admitted-document.js';
import {
  currentMaintenance,
  evaluateMaintenance,
  type OperationsAgentOperation,
  type MaintenanceDecision as OperationsAgentPolicyDecision,
} from './worker-environment-maintenance.js';

export { operationsAgentKernelAction } from './worker-environment-maintenance.js';
export type { OperationsAgentOperation, OperationsAgentPolicyDecision };

export const OPERATIONS_AGENT_OPERATIONS = WorkerMaintenanceAgentOperationsSchema.element.options;

/** Minimum trio of operations required before the operations agent may start a Turn. */
export const REQUIRED_OPERATIONS_AGENT_OPERATIONS = [
  'status',
  'image-diff',
  'failed-step',
] as const satisfies readonly OperationsAgentOperation[];

const OPERATION_LABELS: Readonly<Record<OperationsAgentOperation, string>> = {
  status: 'read Agent status, readiness, and RuntimeTarget posture',
  'image-diff': 'compare active and target Worker image defaults and layout metadata',
  'failed-step': 'read audited Worker image maintenance failure records',
  'server-knowledge': 'search and read active non-masked Server Knowledge pages',
  'propose-server-knowledge-finding':
    'propose a redacted operational finding to Server Knowledge for administrator review (the Knowledge Manager reads Server Knowledge to place the finding; the operations agent receives only the outcome and Proposal reference)',
};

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

type Owner = { dataRoot: string; runtimeConfig: CompiledServerPolicyRuntimeConfig };

export function evaluateOperationsAgentOperation(
  document: PolicyDocumentV1,
  agentId: string,
  operation: OperationsAgentOperation,
  now: number,
  authorCurrent: (id: string) => boolean,
  pinned?: OperationsAgentStatementPin
): OperationsAgentPolicyDecision {
  return evaluateMaintenance(document, agentId, now, authorCurrent, [operation], pinned);
}

export function evaluateOperationsAgentStart(
  document: PolicyDocumentV1,
  agentId: string,
  now: number,
  authorCurrent: (id: string) => boolean,
  pinned?: OperationsAgentStatementPin
): OperationsAgentPolicyDecision {
  return evaluateMaintenance(
    document,
    agentId,
    now,
    authorCurrent,
    REQUIRED_OPERATIONS_AGENT_OPERATIONS,
    pinned
  );
}

export function currentOperationsAgentOperation(
  owner: Owner,
  agentId: string,
  operation: OperationsAgentOperation,
  pinned?: OperationsAgentStatementPin
) {
  return currentMaintenance(owner, agentId, [operation], pinned);
}

export function currentOperationsAgentStart(
  owner: Owner,
  agentId: string,
  pinned?: OperationsAgentStatementPin
) {
  return currentMaintenance(owner, agentId, REQUIRED_OPERATIONS_AGENT_OPERATIONS, pinned);
}
