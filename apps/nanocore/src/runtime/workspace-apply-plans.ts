import { type WorkspaceApplyPlan, WorkspaceApplyPlanSchema } from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';

export {
  listExportableWorkspaceApplyPlans,
  listWorkspaceApplyPlans,
  StoredWorkspaceApplyPlanV1Schema,
} from '../storage/workspace-apply-plan-records.js';

/**
 * Publishes the original immutable Plan through the shared off-Main storage worker.
 */
export async function recordWorkspaceApplyPlan(
  workspaceDb: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  plan: WorkspaceApplyPlan,
  beforeSubmit?: () => void,
  caller: StorageCaller = CORE_CALLER
): Promise<WorkspaceApplyPlan> {
  const input = WorkspaceApplyPlanSchema.parse(plan);
  const target = await workspaceTarget(workspaceDb.dataRoot, workspaceDb.workspaceId, {
    access: 'write',
  });
  beforeSubmit?.();
  const outcome = await getCoreStorageClient(workspaceDb.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.applyPlanRecord,
    {
      workspaceId: workspaceDb.workspaceId,
      caller,
      plan: input,
    }
  );
  return outcome.value;
}
