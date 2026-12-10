import { deleteWorkspaceGeneration } from './workspace-lifecycle.js';
import type { WorkspacePort } from './workspace-port.js';

/** Binds the deletion intent to its scoped lifecycle owner, never to a raw lifecycle edge. */
export function bindWorkspacePort(
  owner: Parameters<typeof deleteWorkspaceGeneration>[0]
): WorkspacePort {
  return { deleteGeneration: deleteWorkspaceGeneration.bind(undefined, owner) };
}
