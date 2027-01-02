import { readReadableCounts } from '../history/readable-counts.js';
import { workspaceHistory } from '../history/work-history.js';
import { publicOperationActor } from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { readWorkspaceMemberStatusOffMain } from '../workspace/workspace-provisioning.js';
import { readCoreWorkspaceRegistryOffMain } from '../workspace/workspace-storage-operations.js';
import type { ReadOwnedWorkspace } from './caller-operation-implementations.js';

/**
 * Reads what the caller keeps in one Workspace that they own.
 *
 * A Workspace of somebody else, a deleted one and one that never existed give the same refusal.
 */
export async function readOwnedWorkspace(
  dataRoot: string,
  workspaceId: string,
  context: Parameters<ReadOwnedWorkspace>[1]
): ReturnType<ReadOwnedWorkspace> {
  const { userId } = publicOperationActor(context);
  const { caller } = context;
  const observedAt = new Date().toISOString();
  const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  const record = registry.kind === 'registry' ? registry.record : null;
  const owned = record?.ownerUserId === userId && record.lifecycleState === 'active';
  const membershipStatus = owned
    ? ((await readWorkspaceMemberStatusOffMain(dataRoot, workspaceId, userId, CORE_CALLER))
        ?.status ?? null)
    : null;
  const administrator = caller.kind === 'user' && caller.isDeploymentAdministrator;
  if (!owned || !(administrator || membershipStatus === 'active'))
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  return {
    workspaceId,
    ownerUserId: userId,
    membershipStatus,
    accessCause: administrator ? 'administrator' : 'membership',
    observedAt,
    counts: await readReadableCounts({
      ...workspaceHistory(dataRoot, workspaceId, caller),
      signal: context.signal,
    }),
  };
}
