import { join } from 'node:path';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { serverStoragePath } from '../storage/lifecycle-commit-p03.js';
import {
  hasRegisteredWorkspaceMembershipReader,
  invalidateWorkspaceMembershipSnapshot,
  resolveWorkspaceMembershipSnapshot,
  runWithWorkspaceMembershipContext,
  type WorkspaceMembershipSelection,
  type WorkspaceMembershipSnapshot,
} from './workspace-membership-context.js';

export type WorkspaceMembershipQuerySelector = WorkspaceMembershipSelection &
  ({ readonly mode: 'workspace'; readonly workspaceId: string } | { readonly mode: 'all' });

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
  const { mode, ...scope } = selector;
  const { workspaceId, memberUserIds, ...selection } =
    'workspaceId' in scope ? scope : { ...scope, workspaceId: undefined };
  const snapshots: WorkspaceMembershipSnapshot[] = [];
  let afterWorkspaceId: string | undefined;
  let rowCount = 0;
  for (let page = 0; page < 128; page += 1) {
    const reply = await client.coreSharing(database, {
      command: 'workspace.membership.query',
      mode,
      selection: { ...selection, ...(memberUserIds && { memberUserIds: [...memberUserIds] }) },
      ...(workspaceId && { targetWorkspaceId: workspaceId }),
      ...(afterWorkspaceId && { afterWorkspaceId }),
    });
    if (reply.kind !== 'membership-snapshots')
      throw new Error('Workspace membership query is unavailable.');
    for (const snapshot of reply.value) {
      rowCount += snapshot.members.length + snapshot.invitations.length;
      if (rowCount > 4096) throw new Error('Workspace membership query exceeds its row limit.');
      snapshots.push(snapshot);
    }
    if (!reply.nextWorkspaceId) return snapshots;
    afterWorkspaceId = reply.nextWorkspaceId;
  }
  throw new Error('Workspace membership query exceeds its Workspace limit.');
}

/**
 * Runs an async HTTP or runtime handler inside Worker-fetched Workspace membership snapshots.
 * Never opens a Workspace DB synchronously on the Main thread; skips the Worker hop when already
 * executing inside the Storage Worker or direct unit test context.
 * A keyed caller can refuse an absent or invalidated snapshot before it infers revocation.
 */
export async function withWorkerWorkspaceMembership<T>(
  coreDb: DataRootOwner | undefined,
  selector: WorkspaceMembershipQuerySelector,
  fn: () => Promise<T> | T,
  onMissingSnapshot?: () => never
): Promise<T> {
  if (!coreDb || hasRegisteredWorkspaceMembershipReader()) {
    return await fn();
  }
  const workspaceId = selector.mode === 'workspace' ? selector.workspaceId : undefined;
  let generation: number | null = null;
  return await runWithWorkspaceMembershipContext(
    coreDb.dataRoot,
    workspaceId,
    async () => {
      try {
        const snapshots = await fetchWorkerWorkspaceMembershipSnapshots(coreDb, selector);
        generation = snapshots[0]?.generation ?? null;
        return snapshots;
      } catch (cause) {
        invalidateWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId);
        throw cause;
      }
    },
    () => {
      if (
        onMissingSnapshot &&
        workspaceId &&
        !resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation)
      )
        onMissingSnapshot();
      return fn();
    }
  );
}
