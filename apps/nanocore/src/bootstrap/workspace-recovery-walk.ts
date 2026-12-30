import type { StorageDbTarget } from '../storage/core-write-entry.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import { type BootWorkspaceWalkStage, runScopedBootStep } from './readiness.js';

/**
 * Runs one step of the start for each Workspace, one after the other. A Workspace whose step fails is
 * held and named in readiness, and the others go on (A-FLT-68).
 *
 * @param shutdown Ends the walk. What fails after it is no fault of a Workspace.
 */
export async function recoverWorkspaces(
  dataRoot: string,
  stage: BootWorkspaceWalkStage,
  shutdown: AbortSignal | undefined,
  recover: (workspaceId: string, target: StorageDbTarget<'workspace'>) => Promise<void>
): Promise<void> {
  for (const target of await activeWorkspaceTargets(dataRoot)) {
    const workspaceId = target.dbKey.slice('workspace:'.length);
    await runScopedBootStep(
      {
        dataRoot,
        scope: 'workspace',
        id: workspaceId,
        check: 'recovery',
        stage,
        logEvent: 'workspace_recovery_failed',
        logContext: { workspaceId, stage },
        shutdown,
      },
      () => recover(workspaceId, target)
    );
  }
}
