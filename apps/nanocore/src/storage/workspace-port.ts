import type { deleteWorkspaceGeneration } from './workspace-lifecycle.js';

/** P09: performs an admitted deletion with the lifecycle owner's evidence and preservation checks. */
export interface WorkspacePort {
  deleteGeneration(
    actor: Parameters<typeof deleteWorkspaceGeneration>[1],
    expectedRegistryRevision: Parameters<typeof deleteWorkspaceGeneration>[2],
    requestId: Parameters<typeof deleteWorkspaceGeneration>[3]
  ): ReturnType<typeof deleteWorkspaceGeneration>;
}
