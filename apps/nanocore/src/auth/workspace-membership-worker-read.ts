import { join } from 'node:path';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { serverStoragePath } from '../storage/lifecycle-commit-p03.js';
import {
  hasRegisteredWorkspaceMembershipReader,
  invalidateWorkspaceMembershipSnapshot,
  runWithWorkspaceMembershipContext,
  type WorkspaceMembershipSnapshot,
} from './workspace-membership-context.js';

export type WorkspaceMembershipQuerySelector =
  | { readonly mode: 'workspace'; readonly workspaceId: string }
  | { readonly mode: 'all' };

interface DataRootOwner {
  readonly dataRoot: string;
}

/** Fetches current generation-pinned membership snapshots off the Main thread via the Storage Worker. */
export async function fetchWorkerWorkspaceMembershipSnapshots(
  coreDb: DataRootOwner,
  selector: WorkspaceMembershipQuerySelector
): Promise<WorkspaceMembershipSnapshot[]> {
  const path = serverStoragePath(coreDb.dataRoot, 'control-kernel');
  const database = `core:${path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    contentMount: {
      root: join(coreDb.dataRoot, 'server', 'evidence', 'backend'),
      mount: 'backend-evidence',
      knowledgeBaseId: null,
    },
  });
  const reply = await client.coreSharing(database, {
    command: 'workspace.membership.query',
    mode: selector.mode,
    ...(selector.mode === 'workspace' ? { targetWorkspaceId: selector.workspaceId } : {}),
  });
  if (reply.kind !== 'membership-snapshots')
    throw new Error('Workspace membership query is unavailable.');
  return reply.value;
}

/**
 * Runs an async HTTP or runtime handler inside Worker-fetched Workspace membership snapshots.
 * Never opens a Workspace DB synchronously on the Main thread; skips the Worker hop when already
 * executing inside the Storage Worker or direct unit test context.
 */
export async function withWorkerWorkspaceMembership<T>(
  coreDb: DataRootOwner | undefined,
  selector: WorkspaceMembershipQuerySelector,
  fn: () => Promise<T> | T
): Promise<T> {
  if (!coreDb || hasRegisteredWorkspaceMembershipReader()) {
    return await fn();
  }
  const workspaceId = selector.mode === 'workspace' ? selector.workspaceId : undefined;
  return await runWithWorkspaceMembershipContext(
    coreDb.dataRoot,
    workspaceId,
    async () => {
      try {
        return await fetchWorkerWorkspaceMembershipSnapshots(coreDb, selector);
      } catch (cause) {
        invalidateWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId);
        throw cause;
      }
    },
    fn
  );
}
