import type { PolicyDocumentV1 } from '@openkit/protocol';
import {
  buildPolicySnapshotFromActiveServerPolicy,
  compiledServerPolicyFromRuntimeConfig,
  type PolicyAdmissionSnapshot,
  type PolicySnapshotOwner,
  readAdmittedPolicyRevisionsOffMain,
  runWithAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import type { Actor } from './identity.js';
import {
  type ActiveServerPolicyAuthorityFact,
  readCoreAuthorityOffMain,
  readWorkspaceMembershipOffMain,
  type WorkspaceMembershipWithPolicy,
} from './identity-storage.js';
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

type DataRootOwner = PolicySnapshotOwner;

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
  readonly serverPolicy?: ActiveServerPolicyAuthorityFact | undefined;
  readonly workspacePolicies: ReadonlyMap<string, PolicyDocumentV1>;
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
  const workspacePolicies = new Map<string, PolicyDocumentV1>();
  const wsPolicyAuthors = new Set<string>();
  let rowCount = 0;

  const lineageUserIds = Object.keys(coreResult.authority.users);

  for (const entry of coreResult.visibleWorkspaces) {
    const mergedUserIds = [
      ...new Set([...(memberUserIds ?? []), ...lineageUserIds, entry.ownerUserId]),
    ];
    let snapshot: WorkspaceMembershipWithPolicy | null = null;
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
    if (snapshot.workspacePolicy) {
      workspacePolicies.set(entry.workspaceId, snapshot.workspacePolicy);
      for (const statement of snapshot.workspacePolicy.statements) {
        if (statement.state !== 'inactive' && statement.author.kind === 'human') {
          wsPolicyAuthors.add(statement.author.id);
        }
      }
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

  let authority = coreResult.authority;
  const missingWsAuthors = [...wsPolicyAuthors].filter(
    (userId) => authority.users[userId]?.ownedServerAdminTokens === undefined
  );
  if (missingWsAuthors.length > 0) {
    const authorResult = await readCoreAuthorityOffMain(coreDb.dataRoot, {
      dataRoot: coreDb.dataRoot,
      mode: 'none',
      extraUserIds: missingWsAuthors,
      includeAdminTokensForUserIds: missingWsAuthors,
    });
    authority = {
      ...authority,
      users: { ...authority.users, ...authorResult.authority.users },
      tokensById: { ...authority.tokensById, ...authorResult.authority.tokensById },
    };
  }

  return {
    snapshots,
    authority,
    workspacePolicies,
    ...(coreResult.serverPolicy !== undefined ? { serverPolicy: coreResult.serverPolicy } : {}),
  };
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
      const result = await fetchWorkerWorkspaceAuthority(coreDb, selector);
      generation = result.snapshots[0]?.generation ?? null;
      if (result.serverPolicy) {
        policySnapshot = buildPolicySnapshotFromActiveServerPolicy(
          coreDb.dataRoot,
          result.serverPolicy,
          result.workspacePolicies
        );
      } else {
        const compiledPolicy = compiledServerPolicyFromRuntimeConfig(coreDb.runtimeConfig);
        const fallbackSnapshot = await readAdmittedPolicyRevisionsOffMain(
          coreDb.dataRoot,
          compiledPolicy
        ).catch(() => undefined);
        policySnapshot = fallbackSnapshot
          ? {
              ...fallbackSnapshot,
              ...(result.workspacePolicies.size > 0
                ? { workspacePolicies: result.workspacePolicies }
                : {}),
            }
          : result.workspacePolicies.size > 0
            ? {
                dataRoot: coreDb.dataRoot,
                admittedRevisions: new Set(),
                writes: 0,
                workspacePolicies: result.workspacePolicies,
              }
            : undefined;
      }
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
