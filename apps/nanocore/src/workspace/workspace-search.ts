import type { SearchSource } from '../entry/app-search.js';
import { containsQuery } from '../search-text.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';

/** Finds a Workspace by its name. */
export function searchWorkspaceName(dataRoot: string): SearchSource {
  return async ({ workspaceId, query, context: { caller, signal } }) => {
    const found = await getCoreStorageClient(dataRoot).read(
      await workspaceTarget(dataRoot, workspaceId, { access: 'read', signal }),
      workspaceStorageOperations.ops.productProjection,
      { dataRoot, caller, projection: { workspaceId, mode: 'list' } },
      { signal }
    );
    if (found.kind !== 'ready' || !containsQuery(found.metadata.name, query)) {
      return { items: [] };
    }
    return { items: [{ kind: 'workspace', id: workspaceId, title: found.metadata.name }] };
  };
}
