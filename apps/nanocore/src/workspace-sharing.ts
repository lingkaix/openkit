import type { PolicyDecision } from '@openkit/policy-kernel';
import type {
  WorkspaceAccessRecoveryState,
  WorkspaceInvitation,
  WorkspaceMember,
  WorkspaceRegistryStatus,
} from '@openkit/protocol/retained';
import { isCanonicalUserActive } from './auth/canonical-user-records.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  resolveAllWorkspaceMembershipSnapshots,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  type WorkspaceAuthorityRegistryFact,
  type WorkspaceMembershipReceiptInput,
} from './auth/identity-port.js';
import { type CoreDb, readWorkspaceLifecycle } from './storage/db.js';

/** Core-only Workspace registry facts that do not expose Workspace content. */
export interface WorkspaceRegistryFact {
  /** Stable Workspace identifier. */
  workspaceId: string;
  /** Current canonical owner user identifier. */
  ownerUserId: string;
  /** Positive registry compare-and-set revision. */
  registryRevision: number;
}

/** Core-only Workspace registry lifecycle facts, including deletion tombstones. */
export interface WorkspaceRegistryLifecycleFact extends WorkspaceRegistryFact {
  /** Registry lifecycle status that gates every ordinary Workspace authorization. */
  status: WorkspaceRegistryStatus;
}

/** Registry and membership facts needed to project one authorized Workspace. */
export interface AuthorizedWorkspaceRegistryFact extends WorkspaceRegistryFact {
  /** Whether the caller is the registry owner; this grants no higher operation eligibility. */
  isOwner: boolean;
  /** Positive revision of the caller's active membership. */
  membershipRevision: number;
}

/** Input shared by Workspace sharing/lifecycle mutations. */
interface WorkspaceMutationInput {
  /** Open Core database already inside the command transaction. */
  coreDb: CoreDb;
  /** Stable Workspace identifier. */
  workspaceId: string;
  /** Current time override for deterministic tests. */
  now?: Date;
  /** Optional command receipt committed atomically inside the Workspace DB transaction. */
  workspaceReceipt?: WorkspaceMembershipReceiptInput;
}

/** Input for creating one Workspace invitation (targeted user or one-time link). */
export type CreateWorkspaceInvitationInput = WorkspaceMutationInput & {
  /** Fresh common-authorizer result consumed in this synchronous command transaction. */
  authorization: PolicyDecision;
  /** Exact active member creating the invitation. */
  inviterUserId: string;
  /** Optional SHA-256 digest of a one-time invitation link code. */
  codeDigest?: string | null | undefined;
  /** Optional explicit expiry (must be in the future and within seven days). */
  expiresAt?: Date | undefined;
} & ({ inviteeEmail: string } | { inviteeUserId: string } | { linkOnly: true });

/** Input for redeeming one one-time Workspace invitation link code. */
export interface RedeemWorkspaceInvitationInput extends WorkspaceMutationInput {
  /** SHA-256 digest of the presented one-time link code. */
  codeDigest: string;
  /** Canonical active user redeeming the link. */
  callerUserId: string;
}

/** Input for one invitee-owned invitation transition. */
export interface InviteeInvitationTransitionInput extends WorkspaceMutationInput {
  /** Stable invitation identifier. */
  invitationId: string;
  /** Canonical active user bound to the invitation. */
  inviteeUserId: string;
  /** Positive invitation revision supplied by the caller. */
  expectedRevision: number;
}

/** Input for revoking one member-visible invitation. */
export interface RevokeWorkspaceInvitationInput extends WorkspaceMutationInput {
  /** Fresh common-authorizer result consumed in this synchronous command transaction. */
  authorization: PolicyDecision;
  /** Stable invitation identifier. */
  invitationId: string;
  /** Current active member requesting revocation. */
  actorUserId: string;
  /** Positive invitation revision supplied by the caller. */
  expectedRevision: number;
}

/** Input for removing one active non-owner membership. */
export interface RemoveWorkspaceMemberInput extends WorkspaceMutationInput {
  /** Fresh common-authorizer result consumed in this synchronous command transaction. */
  authorization: PolicyDecision;
  /** Current active member requesting removal. */
  actorUserId: string;
  /** Canonical member being removed. */
  memberUserId: string;
  /** Current membership revision supplied by the caller. */
  expectedRevision: number;
}

/** Input for a non-owner member leaving one Workspace. */
export interface LeaveWorkspaceInput extends WorkspaceMutationInput {
  /** Canonical active member leaving the Workspace. */
  memberUserId: string;
  /** Current membership revision supplied by the caller. */
  expectedRevision: number;
}

/** Input for member-authorized ownership transfer. */
export interface TransferWorkspaceOwnershipInput extends WorkspaceMutationInput {
  /** Fresh common-authorizer result consumed in this synchronous command transaction. */
  authorization: PolicyDecision;
  /** Active member initiating the ownership transfer. */
  actorUserId: string;
  /** Active member becoming owner. */
  targetUserId: string;
  /** Current registry revision supplied by the caller. */
  expectedRegistryRevision: number;
}

/** Input for one of the two bounded deployment-administrator recovery actions. */
export interface RecoverWorkspaceAccessInput extends WorkspaceMutationInput {
  /** Closed recovery action selected by the deployment administrator. */
  action: 'add-self-as-member' | 'transfer-ownership-to-self';
  /** Active canonical user represented by the administrator credential. */
  administratorUserId: string;
  /** Current registry revision supplied by the caller. */
  expectedRegistryRevision: number;
  /** Exact Workspace admission already committed for this Core command key. */
  membershipAdmitted?: boolean;
}

/** Input for the active-to-deleting Workspace registry transition. */
export interface BeginWorkspaceDeletionInput extends WorkspaceMutationInput {
  /** Original recovery owner bound by the deletion request. */
  originalOwnerUserId: string;
  /** Exact active registry revision bound by the deletion request. */
  expectedRegistryRevision: number;
}

/** Input for the deleting-to-deleted terminal Workspace transition. */
export interface CompleteWorkspaceDeletionInput extends WorkspaceMutationInput {
  /** Exact original owner retained by the permanent registry tombstone. */
  originalOwnerUserId: string;
  /** Exact deleting registry revision established by the same request. */
  expectedRegistryRevision: number;
}

/** Result of creating one Workspace invitation. */
export type CreateWorkspaceInvitationResult =
  | { kind: 'created'; invitation: WorkspaceInvitation; replayed?: boolean }
  | { kind: 'invitee_unavailable' }
  | { kind: 'workspace_access_denied' };

/** Closed result of invitation accept, decline, or revoke. */
export type WorkspaceInvitationTransitionResult =
  | { kind: 'accepted'; invitation: WorkspaceInvitation; member: WorkspaceMember }
  | { kind: 'declined' | 'revoked'; invitation: WorkspaceInvitation }
  | { kind: 'invitation_not_pending'; invitation: WorkspaceInvitation }
  | { kind: 'revision_conflict'; invitation: WorkspaceInvitation }
  | { kind: 'workspace_access_denied' };

/** Closed result of a membership tombstone mutation. */
export type WorkspaceMemberMutationResult =
  | { kind: 'removed'; member: WorkspaceMember }
  | { kind: 'revision_conflict'; member: WorkspaceMember }
  | { kind: 'owner_transfer_required' }
  | { kind: 'workspace_access_denied' };

/** Closed result of ordinary ownership transfer. */
export type TransferWorkspaceOwnershipResult =
  | { kind: 'transferred'; registry: WorkspaceRegistryFact }
  | { kind: 'unchanged'; registry: WorkspaceRegistryFact }
  | { kind: 'revision_conflict'; registry: WorkspaceRegistryFact }
  | { kind: 'workspace_access_denied' };

/** Closed result of bounded administrator Workspace recovery. */
export type RecoverWorkspaceAccessResult =
  | { kind: 'recovered'; recovery: WorkspaceAccessRecoveryState }
  | { kind: 'unchanged'; recovery: WorkspaceAccessRecoveryState }
  | { kind: 'revision_conflict'; recovery: WorkspaceAccessRecoveryState }
  | { kind: 'workspace_access_denied' };

function authorityWorkspaceRow(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceAuthorityRegistryFact | null | undefined {
  const authority = resolveWorkspaceAuthoritySnapshot(coreDb.dataRoot);
  if (
    !authority?.workspacesComplete ||
    (authority.mode !== 'all' && authority.targetWorkspaceId !== workspaceId)
  ) {
    return undefined;
  }
  return authority.workspaces[workspaceId] ?? null;
}

function isUserActiveWithAuthority(coreDb: CoreDb, userId: string): boolean {
  const authority = resolveWorkspaceAuthoritySnapshot(coreDb.dataRoot);
  if (authority && Object.hasOwn(authority.users, userId)) {
    return authority.users[userId]!.active;
  }
  return isCanonicalUserActive(coreDb, userId);
}

/** Resolves the exact admitted Workspace generation for active non-deleted Workspaces. */
function resolveVisibleGeneration(coreDb: CoreDb, workspaceId: string): number | null {
  const authorityRow = authorityWorkspaceRow(coreDb, workspaceId);
  if (authorityRow !== undefined) {
    if (
      !authorityRow ||
      authorityRow.lifecycleState === 'deleted' ||
      authorityRow.lifecycleState === 'restoring' ||
      authorityRow.generation === null
    ) {
      return null;
    }
    return authorityRow.generation;
  }
  const fact = readWorkspaceLifecycle(coreDb.sqlite, workspaceId);
  if (!fact || fact.state === 'deleted' || fact.state === 'restoring' || fact.generation === null) {
    return null;
  }
  return fact.generation;
}

/** Lists active non-deleted Workspaces with their selected generation for Identity P04 scans. */
function listVisibleWorkspaceGenerations(
  coreDb: CoreDb
): Array<{ readonly workspaceId: string; readonly generation: number }> {
  const result: Array<{ readonly workspaceId: string; readonly generation: number }> = [];
  for (const workspaceId of listActiveWorkspaceIds(coreDb)) {
    const generation = resolveVisibleGeneration(coreDb, workspaceId);
    if (generation !== null) {
      result.push({ workspaceId, generation });
    }
  }
  return result;
}

/**
 * Lists Core registry facts for the caller's currently authorized Workspace set.
 */
export function listAuthorizedWorkspaceRegistryFacts(
  coreDb: CoreDb,
  userId: string
): AuthorizedWorkspaceRegistryFact[] {
  return listActiveWorkspaceIdsForActor(coreDb, userId).flatMap((workspaceId) => {
    const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
    const member = getWorkspaceMember(coreDb, workspaceId, userId);
    const membershipRelation = resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId);
    return registry && member && member.status === 'active' && membershipRelation
      ? [
          {
            workspaceId,
            ownerUserId: registry.ownerUserId,
            isOwner: registry.ownerUserId === userId,
            registryRevision: registry.registryRevision,
            membershipRevision: member.revision,
          },
        ]
      : [];
  });
}

/**
 * Lists every durable membership tombstone and active membership for one Workspace from Workspace DB.
 */
export function listWorkspaceMembers(coreDb: CoreDb, workspaceId: string): WorkspaceMember[] {
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, workspaceId);
  if (!registry) return [];
  const generation = resolveVisibleGeneration(coreDb, workspaceId);
  const snapshot = resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation, {
    listMembers: true,
  });
  if (!snapshot) return [];
  return [...snapshot.members]
    .sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0))
    .map((row) => projectWorkspaceMemberRow(row, registry.ownerUserId));
}

/**
 * Lists every durable invitation for one member-authorized Workspace from Workspace DB.
 */
export function listWorkspaceInvitations(
  coreDb: CoreDb,
  workspaceId: string,
  now = new Date()
): WorkspaceInvitation[] {
  const generation = resolveVisibleGeneration(coreDb, workspaceId);
  const snapshot = resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation, {
    listInvitations: true,
  });
  if (!snapshot) return [];
  return [...snapshot.invitations]
    .sort((a, b) =>
      a.created_at !== b.created_at
        ? a.created_at > b.created_at
          ? -1
          : 1
        : a.invitation_id > b.invitation_id
          ? -1
          : a.invitation_id < b.invitation_id
            ? 1
            : 0
    )
    .map((row) => projectWorkspaceInvitationRow(row, now));
}

/**
 * Lists invitations bound to one authenticated canonical user without requiring membership.
 */
export function listMyWorkspaceInvitations(
  coreDb: CoreDb,
  userId: string,
  now = new Date()
): WorkspaceInvitation[] {
  if (!isCanonicalUserActive(coreDb, userId)) {
    return [];
  }
  const snapshots = resolveAllWorkspaceMembershipSnapshots(
    coreDb.dataRoot,
    listVisibleWorkspaceGenerations(coreDb),
    { inviteeUserId: userId }
  );
  const rows = snapshots.flatMap((snapshot) =>
    snapshot.invitations.filter((inv) => inv.invitee_user_id === userId)
  );
  return rows
    .sort((a, b) =>
      a.created_at !== b.created_at
        ? a.created_at > b.created_at
          ? -1
          : 1
        : a.invitation_id > b.invitation_id
          ? -1
          : a.invitation_id < b.invitation_id
            ? 1
            : 0
    )
    .map((row) => projectWorkspaceInvitationRow(row, now));
}

/**
 * Reads the only administrator-safe Workspace recovery projection.
 */
export function getWorkspaceAccessRecoveryState(
  coreDb: CoreDb,
  workspaceId: string,
  administratorUserId: string
): WorkspaceAccessRecoveryState | null {
  if (!isCanonicalUserActive(coreDb, administratorUserId)) {
    return null;
  }
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (!registry) {
    return null;
  }
  return {
    workspaceId,
    ownerUserId: registry.ownerUserId,
    administratorMembershipStatus:
      getWorkspaceMember(coreDb, workspaceId, administratorUserId)?.status ?? null,
    registryRevision: registry.registryRevision,
  };
}

/** Reads one Workspace registry row in any current lifecycle state. */
export function getWorkspaceRegistryLifecycleFact(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceRegistryLifecycleFact | null {
  const authorityRow = authorityWorkspaceRow(coreDb, workspaceId);
  if (authorityRow !== undefined) {
    return authorityRow
      ? {
          workspaceId: authorityRow.workspaceId,
          ownerUserId: authorityRow.ownerUserId,
          registryRevision: authorityRow.revision,
          status: authorityRow.status,
        }
      : null;
  }
  const row = coreDb.sqlite
    .prepare(
      `SELECT workspace_id, owner_user_id, status, revision
       FROM workspace_registry WHERE workspace_id = ?`
    )
    .get(workspaceId) as
    | {
        owner_user_id: string;
        revision: number;
        status: WorkspaceRegistryStatus;
        workspace_id: string;
      }
    | undefined;
  return row
    ? {
        workspaceId: row.workspace_id,
        ownerUserId: row.owner_user_id,
        registryRevision: row.revision,
        status: row.status,
      }
    : null;
}

/** Reads one active registry row without any Workspace content. */
export function getWorkspaceRegistryFact(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceRegistryFact | null {
  const authorityRow = authorityWorkspaceRow(coreDb, workspaceId);
  if (authorityRow !== undefined) {
    return authorityRow &&
      authorityRow.status === 'active' &&
      authorityRow.lifecycleState !== 'deleted'
      ? {
          workspaceId: authorityRow.workspaceId,
          ownerUserId: authorityRow.ownerUserId,
          registryRevision: authorityRow.revision,
        }
      : null;
  }
  const row = coreDb.sqlite
    .prepare(
      `SELECT workspace_id, owner_user_id, revision
       FROM workspace_registry
       WHERE workspace_id = ? AND status = 'active' AND lifecycle_state <> 'deleted'`
    )
    .get(workspaceId) as
    | { owner_user_id: string; revision: number; workspace_id: string }
    | undefined;
  return row
    ? {
        workspaceId: row.workspace_id,
        ownerUserId: row.owner_user_id,
        registryRevision: row.revision,
      }
    : null;
}

/** Reads one safe invitation projection from the selected Workspace DB via Identity P04. */
export function getWorkspaceInvitation(
  coreDb: CoreDb,
  invitationId: string,
  now = new Date()
): WorkspaceInvitation | null {
  for (const { workspaceId, generation } of listVisibleWorkspaceGenerations(coreDb)) {
    const snapshot = resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation, {
      invitationId,
    });
    const found = snapshot?.invitations.find((inv) => inv.invitation_id === invitationId);
    if (found) return projectWorkspaceInvitationRow(found, now);
  }
  return null;
}

/** Reads one safe invitation projection by link code digest from the selected or visible Workspace DBs. */
export function getWorkspaceInvitationByCodeDigest(
  coreDb: CoreDb,
  codeDigest: string,
  workspaceId?: string,
  now = new Date()
): WorkspaceInvitation | null {
  const targets =
    workspaceId !== undefined
      ? (() => {
          const generation = resolveVisibleGeneration(coreDb, workspaceId);
          return generation === null ? [] : [{ workspaceId, generation }];
        })()
      : listVisibleWorkspaceGenerations(coreDb);
  for (const target of targets) {
    const snapshot = resolveWorkspaceMembershipSnapshot(
      coreDb.dataRoot,
      target.workspaceId,
      target.generation,
      { codeDigest }
    );
    const found = snapshot?.invitations.find((inv) => inv.code_digest === codeDigest);
    if (found) return projectWorkspaceInvitationRow(found, now);
  }
  return null;
}

/** Reads one membership with its registry-derived effective role from Workspace DB via Identity P04. */
export function getWorkspaceMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string
): WorkspaceMember | null {
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, workspaceId);
  if (!registry) return null;
  const generation = resolveVisibleGeneration(coreDb, workspaceId);
  const snapshot = resolveWorkspaceMembershipSnapshot(coreDb.dataRoot, workspaceId, generation, {
    memberUserIds: [userId],
  });
  if (!snapshot) return null;
  const row = snapshot.members.find((m) => m.user_id === userId);
  return row ? projectWorkspaceMemberRow(row, registry.ownerUserId) : null;
}

/** Current ownership identity among active Workspace members; neither value limits operation eligibility. */
export type WorkspaceMembershipRelation = 'owner' | 'member';

/**
 * Resolves one actor's ownership relationship from active canonical user, active Workspace registry,
 * admitted generation, AND active caller + owner rows in the selected Workspace DB.
 * Never grants access solely because owner_user_id === userId.
 */
export function resolveWorkspaceMembershipRelation(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string,
  dependencyFailure?: 'throw'
): WorkspaceMembershipRelation | null {
  if (!isUserActiveWithAuthority(coreDb, userId)) {
    return null;
  }
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (!registry) {
    return null;
  }
  const generation = resolveVisibleGeneration(coreDb, workspaceId);
  const snapshot = resolveWorkspaceMembershipSnapshot(
    coreDb.dataRoot,
    workspaceId,
    generation,
    { memberUserIds: [userId, registry.ownerUserId] },
    dependencyFailure
  );
  if (!snapshot) {
    // A selected generation needs a successful read, even to prove nonmembership.
    if (generation !== null && dependencyFailure === 'throw') {
      throw new Error(`Workspace membership authority is unavailable for ${workspaceId}.`);
    }
    return null;
  }
  const member = snapshot.members.find((m) => m.user_id === userId);
  const ownerMember = snapshot.members.find((m) => m.user_id === registry.ownerUserId);
  if (member?.status !== 'active' || ownerMember?.status !== 'active') {
    return null;
  }
  return registry.ownerUserId === userId ? 'owner' : 'member';
}

/** Lists registered Workspace IDs across all lifecycle states for physical writer admission. */
export function listRegisteredWorkspaceIds(coreDb: CoreDb): string[] {
  const rows = coreDb.sqlite
    .prepare('SELECT workspace_id FROM workspace_registry ORDER BY workspace_id')
    .all() as Array<{ workspace_id: string }>;
  return rows.map((row) => row.workspace_id);
}

/** Lists every active Workspace registry id in stable identifier order. */
export function listActiveWorkspaceIds(coreDb: CoreDb): string[] {
  const authority = resolveWorkspaceAuthoritySnapshot(coreDb.dataRoot);
  if (authority?.mode === 'all' && authority.workspacesComplete && authority.activeWorkspaceIds) {
    return [...authority.activeWorkspaceIds];
  }
  const rows = coreDb.sqlite
    .prepare(
      `SELECT workspace_id
       FROM workspace_registry
       WHERE status = 'active' AND lifecycle_state <> 'deleted'
       ORDER BY workspace_id`
    )
    .all() as Array<{ workspace_id: string }>;
  return rows.map((row) => row.workspace_id);
}

/** Lists active Workspace IDs for which the caller holds a live active membership in Workspace DB. */
export function listActiveWorkspaceIdsForActor(coreDb: CoreDb, userId: string): string[] {
  if (!isUserActiveWithAuthority(coreDb, userId)) {
    return [];
  }
  const result: string[] = [];
  for (const workspaceId of listActiveWorkspaceIds(coreDb)) {
    if (resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId) !== null) {
      result.push(workspaceId);
    }
  }
  return result;
}
