import {
  type PolicyAdmissionSnapshot,
  readAdmittedPolicyRevisionsOffMain,
  runWithAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import type { Actor } from './identity.js';
import { readCoreAuthorityOffMain, readWorkspaceMembershipOffMain } from './identity-storage.js';
import {
  hasRegisteredWorkspaceMembershipReader,
  resolveWorkspaceMembershipSnapshot,
  runWithWorkspaceMembershipContext,
  type WorkspaceAuthorityActorInput,
  type WorkspaceAuthorityCoreSnapshot,
  type WorkspaceMembershipSelection,
  type WorkspaceMembershipSnapshot,
} from './workspace-membership-context.js';

export type WorkspaceMembershipQuerySelector = WorkspaceMembershipSelection & {
  readonly actor?: WorkspaceAuthorityActorInput | undefined;
  readonly extraUserIds?: readonly string[] | undefined;
  readonly extraTokenIds?: readonly string[] | undefined;
  readonly includeAdminTokensForUserIds?: readonly string[] | undefined;
} & (
    | { readonly mode: 'none' }
    | { readonly mode: 'workspace'; readonly workspaceId: string }
    | { readonly mode: 'all' }
  );

interface DataRootOwner {
  readonly dataRoot: string;
}

/** Builds the serializable presented-credential actor input for off-Main authority reads. */
export function authorityActorFromActor(actor: Actor): WorkspaceAuthorityActorInput {
  return {
    kind: actor.kind,
    userId: actor.userId,
    ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
    ...(actor.tokenId ? { tokenId: actor.tokenId } : {}),
    ...(actor.tokenScope ? { tokenScope: actor.tokenScope } : {}),
    ...(actor.tokenWorkspaceIds ? { tokenWorkspaceIds: [...actor.tokenWorkspaceIds] } : {}),
    ...(actor.adminTokenId ? { adminTokenId: actor.adminTokenId } : {}),
  };
}

/**
 * Fetches current Core authority facts and generation-pinned Workspace membership snapshots
 * off-Main through Identity's registered CoreStorageClient read operations (RG-TA-1).
 */
async function fetchWorkerWorkspaceAuthority(
  coreDb: DataRootOwner,
  selector: WorkspaceMembershipQuerySelector
): Promise<{
  readonly snapshots: WorkspaceMembershipSnapshot[];
  readonly authority: WorkspaceAuthorityCoreSnapshot;
}> {
  const { mode, actor, extraUserIds, extraTokenIds, includeAdminTokensForUserIds, ...scope } =
    selector;
  const { workspaceId, memberUserIds, ...selection } =
    'workspaceId' in scope ? scope : { ...scope, workspaceId: undefined };

  const coreResult = await readCoreAuthorityOffMain(coreDb.dataRoot, {
    dataRoot: coreDb.dataRoot,
    mode,
    ...(workspaceId ? { targetWorkspaceId: workspaceId } : {}),
    ...(actor ? { actor } : {}),
    ...(extraUserIds ? { extraUserIds } : {}),
    ...(extraTokenIds ? { extraTokenIds } : {}),
    ...(includeAdminTokensForUserIds ? { includeAdminTokensForUserIds } : {}),
  });

  const snapshots: WorkspaceMembershipSnapshot[] = [];
  let rowCount = 0;

  const lineageUserIds = Object.keys(coreResult.authority.users);

  for (const entry of coreResult.visibleWorkspaces) {
    const mergedUserIds = [
      ...new Set([...(memberUserIds ?? []), ...lineageUserIds, entry.ownerUserId]),
    ];
    let snapshot: WorkspaceMembershipSnapshot | null = null;
    try {
      snapshot = await readWorkspaceMembershipOffMain(coreDb.dataRoot, {
        dataRoot: coreDb.dataRoot,
        workspaceId: entry.workspaceId,
        generation: entry.generation,
        selection: {
          ...selection,
          memberUserIds: mergedUserIds,
        },
      });
    } catch (error) {
      // Archiving/archived Workspaces may be rejected by worker selection until archived reads are enabled.
      if (mode === 'workspace' && entry.lifecycleState === 'active') {
        throw error;
      }
      continue;
    }
    if (
      mode === 'workspace' ||
      snapshot.invitations.length > 0 ||
      selection.listMembers ||
      snapshot.members.some((member) => memberUserIds?.includes(member.user_id))
    ) {
      rowCount += snapshot.members.length + snapshot.invitations.length;
      if (rowCount > 4096) {
        throw new Error('Workspace membership query exceeds its row limit.');
      }
      snapshots.push(snapshot);
    }
  }

  return { snapshots, authority: coreResult.authority };
}

/** Fetches current generation-pinned membership snapshots off the Main thread via CoreStorageClient. */
export async function fetchWorkerWorkspaceMembershipSnapshots(
  coreDb: DataRootOwner,
  selector: WorkspaceMembershipQuerySelector
): Promise<WorkspaceMembershipSnapshot[]> {
  const { snapshots } = await fetchWorkerWorkspaceAuthority(coreDb, selector);
  return snapshots;
}

/**
 * Runs an async HTTP or runtime handler inside Worker-fetched Workspace membership & Core authority snapshots.
 * Never opens a Workspace DB synchronously on the Main thread; skips the Worker hop when already
 * executing inside the Storage Worker or direct unit test context.
 * A keyed caller can refuse an absent snapshot before it infers revocation.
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
  let policySnapshot: PolicyAdmissionSnapshot | undefined;
  return runWithWorkspaceMembershipContext(
    coreDb.dataRoot,
    workspaceId,
    async () => {
      const [result, loadedPolicy] = await Promise.all([
        fetchWorkerWorkspaceAuthority(coreDb, selector),
        readAdmittedPolicyRevisionsOffMain(coreDb.dataRoot).catch(() => undefined),
      ]);
      generation = result.snapshots[0]?.generation ?? null;
      policySnapshot = loadedPolicy;
      return result;
    },
    () => {
      if (
        onMissingSnapshot &&
        workspaceId &&
        !resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation)
      ) {
        onMissingSnapshot();
      }
      return policySnapshot ? runWithAdmittedPolicySnapshot(policySnapshot, fn) : fn();
    },
    selector
  );
}
