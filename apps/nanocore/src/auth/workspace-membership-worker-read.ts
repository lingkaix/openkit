import type { PolicyDocumentV1 } from '@openkit/protocol';
import { OperationError } from '../operation-error-core.js';
import {
  buildPolicySnapshotFromActiveServerPolicy,
  type PolicyAdmissionSnapshot,
  type PolicySnapshotOwner,
  policyAdmissionFailure,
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
  /** Selected only by operation admission, never from request fields. */
  readonly policyRead?: 'self-protection' | 'decision-comparison';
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
  readonly workspaceHeadRevisionIds: ReadonlyMap<string, string>;
}> {
  const {
    mode,
    actor,
    policyRead,
    extraUserIds,
    extraTokenIds,
    includeAdminTokensForUserIds,
    ...scope
  } = selector;
  const { workspaceId, memberUserIds, ...selection } =
    'workspaceId' in scope ? scope : { ...scope, workspaceId: undefined };

  const selfProtection = policyRead === 'self-protection' ? { selfProtection: true as const } : {};
  const coreResult = await readCoreAuthorityOffMain(coreDb.dataRoot, {
    dataRoot: coreDb.dataRoot,
    mode,
    ...selfProtection,
    ...(workspaceId ? { targetWorkspaceId: workspaceId } : {}),
    ...(actor ? { actor } : {}),
    ...(extraUserIds ? { extraUserIds } : {}),
    ...(extraTokenIds ? { extraTokenIds } : {}),
    ...(includeAdminTokensForUserIds ? { includeAdminTokensForUserIds } : {}),
  });

  const snapshots: WorkspaceMembershipSnapshot[] = [];
  const workspacePolicies = new Map<string, PolicyDocumentV1>();
  const workspaceHeadRevisionIds = new Map<string, string>();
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
        ...(policyRead === 'decision-comparison' ? { compareDecision: true } : {}),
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
    if (snapshot.workspacePolicy && snapshot.workspacePolicyHeadId) {
      workspacePolicies.set(entry.workspaceId, snapshot.workspacePolicy);
      workspaceHeadRevisionIds.set(entry.workspaceId, snapshot.workspacePolicyHeadId);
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
      ...selfProtection,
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
    workspaceHeadRevisionIds,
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
      const result = await fetchWorkerWorkspaceAuthority(coreDb, selector).catch(
        policyAdmissionFailure
      );
      generation = result.snapshots[0]?.generation ?? null;
      if (!result.serverPolicy && selector.policyRead === 'self-protection') {
        // Shadow any outer snapshot. Server Policy reads must still refuse, including administrator expansion.
        policySnapshot = {
          dataRoot: coreDb.dataRoot,
          admittedRevisions: new Set(),
          policyWriteEffect: 'unknown',
          workspacePolicies: result.workspacePolicies,
          workspaceHeadRevisionIds: result.workspaceHeadRevisionIds,
        };
        return result;
      }
      if (!result.serverPolicy) {
        throw new OperationError(
          'policy_admission_unavailable',
          'The active Server Policy is missing.',
          503
        );
      }
      policySnapshot = buildPolicySnapshotFromActiveServerPolicy(
        coreDb.dataRoot,
        result.serverPolicy,
        result.workspacePolicies,
        result.workspaceHeadRevisionIds
      );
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
