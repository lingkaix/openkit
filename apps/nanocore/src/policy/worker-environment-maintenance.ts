import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  isPolicyAdmissionUnavailable,
  type PolicySnapshotOwner as Owner,
  readAdmittedPolicyDocument,
  readAdmittedPolicyRevisionsOffMain,
  resolveAdmittedPolicySnapshot,
  runWithAdmittedPolicySnapshot,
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
  try {
    const bound =
      resolveAdmittedPolicySnapshot(owner.dataRoot) ??
      (await readAdmittedPolicyRevisionsOffMain(owner.dataRoot));
    return await runWithAdmittedPolicySnapshot(bound, () => {
      const document = readAdmittedPolicyDocument(owner);
      const authors = compiledPolicyDocument(document).authorIds;
      return withWorkerWorkspaceMembership(
        owner,
        { mode: 'none', extraUserIds: authors, includeAdminTokensForUserIds: authors },
        () => {
          // Even an edit with identical content can replace the head during identity capture.
          const current = readAdmittedPolicyDocument(owner);
          if (
            resolveAdmittedPolicySnapshot(owner.dataRoot)?.headRevisionId !== bound.headRevisionId
          )
            return unknown('policy_changed');
          const now = Date.now();
          return evaluateMaintenance(
            current,
            agentId,
            now,
            (id) => isCurrentServerPolicyAuthor(owner, id, now),
            operations,
            requested
          );
        }
      );
    });
  } catch (error) {
    if (isPolicyAdmissionUnavailable(error)) return unknown('policy_unreadable');
    throw error;
  }
}

export async function currentWorkerMaintenance(
  owner: Owner,
  agentId: string,
  requested?: RequestedWorkerMaintenancePermission
): Promise<WorkerMaintenanceDecision> {
  return selectionMaintenanceDecision(await currentMaintenance(owner, agentId, [apply], requested));
}
