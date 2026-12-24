import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { StorageDbTarget } from '../storage/core-write-entry.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import { type BootWorkspaceWalkStage, refuseScope } from './readiness.js';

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
    shutdown?.throwIfAborted();
    try {
      await recover(workspaceId, target);
    } catch (cause) {
      shutdown?.throwIfAborted();
      logRedactedErrorCause('workspace_recovery_failed', cause, { workspaceId, stage });
      refuseScope(dataRoot, {
        scope: 'workspace',
        id: workspaceId,
        check: 'recovery',
        stage,
        cause,
      });
    }
  }
}
