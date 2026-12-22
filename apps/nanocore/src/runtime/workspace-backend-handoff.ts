import type {
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
} from '@openkit/protocol/retained';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { WorkspaceDb } from '../storage/db.js';
import { CORE_CALLER, type StorageCaller } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';

/**
 * Atomically publishes the exact input-snapshot and backend-handle handoff for one package off-Main.
 */
export async function recordWorkspaceBackendHandoff(
  workspaceDb: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'>,
  inputSnapshots: readonly WorkspaceInputSnapshot[],
  materializationRecords: readonly WorkspaceMaterializationRecord[],
  caller: StorageCaller = CORE_CALLER
): Promise<{
  readonly inputSnapshots: WorkspaceInputSnapshot[];
  readonly materializationRecords: WorkspaceMaterializationRecord[];
}> {
  const target = await workspaceTarget(workspaceDb.dataRoot, workspaceDb.workspaceId, {
    access: 'write',
  });
  const outcome = await getCoreStorageClient(workspaceDb.dataRoot).write(
    target,
    filesSyncStorageOperations.ops.backendHandoffRecord,
    {
      workspaceId: workspaceDb.workspaceId,
      caller,
      inputSnapshots: [...inputSnapshots],
      materializationRecords: [...materializationRecords],
    }
  );
  return outcome.value;
}
