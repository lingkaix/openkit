import type { PolicyDocumentV1 } from '@openkit/protocol';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  type CompiledServerPolicyRuntimeConfig,
  isPolicyAdmissionUnavailable,
  readAdmittedPolicyDocument,
} from './admitted-document.js';
import { compiledPolicyDocument } from './compiled-policy.js';
import {
  evaluateMaintenance,
  evaluateWorkerMaintenance,
  type MaintenanceDecision,
  type OperationsAgentOperation,
  operationsAgentKernelAction,
  type RequestedWorkerMaintenancePermission,
  selectionMaintenanceDecision,
  type WorkerMaintenanceDecision,
} from './config-publication-authority.js';
import { isCurrentServerPolicyAuthor } from './operation-authorizer.js';

export {
  evaluateMaintenance,
  evaluateWorkerMaintenance,
  type MaintenanceDecision,
  type OperationsAgentOperation,
  operationsAgentKernelAction,
  type WorkerMaintenanceDecision,
};

const apply = 'worker-environment.maintenance-apply';
type Operation = OperationsAgentOperation | typeof apply;
type Owner = { dataRoot: string; runtimeConfig: CompiledServerPolicyRuntimeConfig };

export async function currentMaintenance(
  owner: Owner,
  agentId: string,
  operations: readonly [Operation, ...Operation[]],
  requested?: RequestedWorkerMaintenancePermission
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

export async function currentWorkerMaintenance(
  owner: Owner,
  agentId: string,
  requested?: RequestedWorkerMaintenancePermission
): Promise<WorkerMaintenanceDecision> {
  return selectionMaintenanceDecision(await currentMaintenance(owner, agentId, [apply], requested));
}
