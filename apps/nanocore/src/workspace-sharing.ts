import type {
  WorkspaceAccessRecoveryState,
  WorkspaceInvitation,
  WorkspaceMember,
  WorkspaceRegistryStatus,
} from '@openkit/app-api-schemas';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { allocateEntityId, verifyLifecycleGate } from '@openkit/protocol';
import { isCanonicalUserActive } from './auth/canonical-user-records.js';
import { type CoreDb, invalidateWorkspaceLifecycleProjection } from './storage/db.js';

const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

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

/** Input shared by Core-owned Workspace lifecycle mutations. */
interface WorkspaceMutationInput {
  /** Open Core database already inside the command transaction. */
  coreDb: CoreDb;
  /** Stable Workspace identifier. */
  workspaceId: string;
  /** Current time override for deterministic tests. */
  now?: Date;
}

/** Input for creating one registered-user invitation. */
export interface CreateWorkspaceInvitationInput extends WorkspaceMutationInput {
  /** Fresh common-authorizer result consumed in this synchronous command transaction. */
  authorization: PolicyDecision;
  /** Exact active member creating the invitation. */
  inviterUserId: string;
  /** Exact email lookup input; it is never stored as invitation authority. */
  inviteeEmail: string;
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

/** Result of creating one registered-user invitation. */
export type CreateWorkspaceInvitationResult =
  | { kind: 'created'; invitation: WorkspaceInvitation }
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

/** Raw invitation columns read from Core SQLite. */
interface WorkspaceInvitationRow {
  invitation_id: string;
  workspace_id: string;
  invitee_user_id: string;
  inviter_user_id: string;
  status: 'pending' | 'accepted' | 'declined' | 'revoked';
  expires_at: string;
  accepted_at: string | null;
  declined_at: string | null;
  revoked_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

/** Raw membership and owner columns read from Core SQLite. */
interface WorkspaceMemberRow {
  workspace_id: string;
  user_id: string;
  status: 'active' | 'removed';
  invitation_id: string | null;
  joined_at: string;
  removed_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  owner_user_id: string;
}

/**
 * Lists Core registry facts for the caller's currently authorized Workspace set.
 *
 * @param coreDb Core database containing registry and membership authority.
 * @param userId Active canonical caller user id.
 * @returns Stable Workspace-id-ordered registry and membership facts.
 */
export function listAuthorizedWorkspaceRegistryFacts(
  coreDb: CoreDb,
  userId: string
): AuthorizedWorkspaceRegistryFact[] {
  // ponytail: the authorized set is intentionally small; use one joined query only if measured.
  return listActiveWorkspaceIdsForActor(coreDb, userId).flatMap((workspaceId) => {
    const row = coreDb.sqlite
      .prepare(
        `SELECT registry.owner_user_id, registry.revision AS registry_revision,
                member.revision AS membership_revision
         FROM workspace_registry AS registry
         INNER JOIN workspace_members AS member
           ON member.workspace_id = registry.workspace_id
          AND member.user_id = ?
          AND member.status = 'active'
         WHERE registry.workspace_id = ? AND registry.status = 'active'`
      )
      .get(userId, workspaceId) as
      | { membership_revision: number; owner_user_id: string; registry_revision: number }
      | undefined;
    const membershipRelation = resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId);
    return row && membershipRelation
      ? [
          {
            workspaceId,
            ownerUserId: row.owner_user_id,
            isOwner: row.owner_user_id === userId,
            registryRevision: row.registry_revision,
            membershipRevision: row.membership_revision,
          },
        ]
      : [];
  });
}

/**
 * Lists every durable membership tombstone and active membership for one Workspace.
 *
 * @param coreDb Core database containing membership authority.
 * @param workspaceId Stable Workspace identifier already authorized by the caller.
 * @returns Stable user-id-ordered safe membership projections.
 */
export function listWorkspaceMembers(coreDb: CoreDb, workspaceId: string): WorkspaceMember[] {
  return (
    coreDb.sqlite
      .prepare(
        `SELECT member.*, registry.owner_user_id
         FROM workspace_members AS member
         INNER JOIN workspace_registry AS registry
           ON registry.workspace_id = member.workspace_id
         WHERE member.workspace_id = ?
         ORDER BY member.user_id`
      )
      .all(workspaceId) as WorkspaceMemberRow[]
  ).map(projectMember);
}

/**
 * Lists every durable invitation for one member-authorized Workspace.
 *
 * @param coreDb Core database containing invitation authority.
 * @param workspaceId Stable Workspace identifier already authorized by the caller.
 * @param now Current time used only for effective expiry projection.
 * @returns Newest-first safe invitation projections.
 */
export function listWorkspaceInvitations(
  coreDb: CoreDb,
  workspaceId: string,
  now = new Date()
): WorkspaceInvitation[] {
  return (
    coreDb.sqlite
      .prepare(
        `SELECT * FROM workspace_invitations
         WHERE workspace_id = ?
         ORDER BY created_at DESC, invitation_id DESC`
      )
      .all(workspaceId) as WorkspaceInvitationRow[]
  ).map((row) => projectInvitation(row, now));
}

/**
 * Lists invitations bound to one authenticated canonical user without requiring membership.
 *
 * @param coreDb Core database containing invitation authority.
 * @param userId Active canonical invitee user id.
 * @param now Current time used only for effective expiry projection.
 * @returns Newest-first safe invitation projections, or an empty list for an inactive user.
 */
export function listMyWorkspaceInvitations(
  coreDb: CoreDb,
  userId: string,
  now = new Date()
): WorkspaceInvitation[] {
  if (!isCanonicalUserActive(coreDb, userId)) {
    return [];
  }
  return (
    coreDb.sqlite
      .prepare(
        `SELECT invitation.*
         FROM workspace_invitations AS invitation
         INNER JOIN workspace_registry AS registry
           ON registry.workspace_id = invitation.workspace_id
         WHERE invitation.invitee_user_id = ? AND registry.status = 'active'
           AND registry.lifecycle_state <> 'deleted'
         ORDER BY invitation.created_at DESC, invitation.invitation_id DESC`
      )
      .all(userId) as WorkspaceInvitationRow[]
  ).map((row) => projectInvitation(row, now));
}

/**
 * Reads the only administrator-safe Workspace recovery projection.
 *
 * @param coreDb Core database containing recovery authority.
 * @param workspaceId Stable Workspace identifier.
 * @param administratorUserId Active canonical administrator user id.
 * @returns Safe recovery facts, or null without revealing a missing Workspace or inactive user.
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

/**
 * Creates one fixed-seven-day registered-user invitation inside the caller's Core transaction.
 *
 * @param input Initiating member, target and Workspace facts.
 * @returns Created invitation or a product-safe closed denial.
 * @throws Error when called outside an outer Core transaction.
 */
export function createWorkspaceInvitation(
  input: CreateWorkspaceInvitationInput
): CreateWorkspaceInvitationResult {
  requireOuterTransaction(input.coreDb);
  if (input.authorization?.effect !== 'allow') {
    return { kind: 'workspace_access_denied' };
  }
  const normalizedEmail = input.inviteeEmail.trim().toLowerCase();
  const candidates = input.coreDb.sqlite
    .prepare("SELECT id FROM users WHERE lower(trim(email)) = ? AND status = 'active'")
    .all(normalizedEmail) as Array<{ id: string }>;
  if (candidates.length !== 1) {
    return { kind: 'invitee_unavailable' };
  }
  const inviteeUserId = candidates[0]?.id;
  if (!inviteeUserId) {
    return { kind: 'invitee_unavailable' };
  }
  if (resolveWorkspaceMembershipRelation(input.coreDb, input.workspaceId, inviteeUserId)) {
    return { kind: 'invitee_unavailable' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_invitations
       SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND invitee_user_id = ? AND status = 'pending'`
    )
    .run(nowIso, nowIso, input.workspaceId, inviteeUserId);
  const invitationId = allocateEntityId('inv');
  input.coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_invitations (
        invitation_id, workspace_id, invitee_user_id, inviter_user_id,
        status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, 1, ?, ?)`
    )
    .run(
      invitationId,
      input.workspaceId,
      inviteeUserId,
      input.inviterUserId,
      new Date(now.getTime() + INVITATION_LIFETIME_MS).toISOString(),
      nowIso,
      nowIso
    );
  return { kind: 'created', invitation: requireInvitation(input.coreDb, invitationId, now) };
}

/**
 * Accepts one exact pending unexpired invitation and admits or reactivates its member.
 *
 * @param input Bound invitee and expected invitation revision.
 * @returns Accepted records or a terminal, stale, or non-enumerating denial.
 * @throws Error when called outside an outer Core transaction.
 */
export function acceptWorkspaceInvitation(
  input: InviteeInvitationTransitionInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.inviteeUserId)) {
    return { kind: 'workspace_access_denied' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_invitations
       SET status = 'accepted', accepted_at = ?, revision = revision + 1, updated_at = ?
       WHERE invitation_id = ? AND invitee_user_id = ? AND status = 'pending'
         AND julianday(expires_at) > julianday(?) AND revision = ?
         AND EXISTS (
           SELECT 1 FROM workspace_registry
           WHERE workspace_id = workspace_invitations.workspace_id
             AND status = 'active' AND lifecycle_state <> 'deleted'
         )`
    )
    .run(nowIso, nowIso, input.invitationId, input.inviteeUserId, nowIso, input.expectedRevision);
  if (changed.changes === 0) {
    return classifyInvitationFailure(
      readInvitationForInvitee(input.coreDb, input.invitationId, input.inviteeUserId),
      input.expectedRevision,
      now
    );
  }
  const invitation = requireInvitation(input.coreDb, input.invitationId, now);
  input.coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', ?, ?, NULL, 1, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        status = 'active',
        invitation_id = excluded.invitation_id,
        removed_at = NULL,
        revision = workspace_members.revision + 1,
        updated_at = excluded.updated_at
      WHERE workspace_members.status = 'removed'`
    )
    .run(invitation.workspaceId, input.inviteeUserId, input.invitationId, nowIso, nowIso, nowIso);
  const member = getWorkspaceMember(input.coreDb, invitation.workspaceId, input.inviteeUserId);
  if (!member) {
    throw new Error('Accepted invitation did not produce an active membership.');
  }
  return { kind: 'accepted', invitation, member };
}

/**
 * Declines one exact pending unexpired invitation for its bound active invitee.
 *
 * @param input Bound invitee and expected invitation revision.
 * @returns Declined invitation or a terminal, stale, or non-enumerating denial.
 * @throws Error when called outside an outer Core transaction.
 */
export function declineWorkspaceInvitation(
  input: InviteeInvitationTransitionInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.inviteeUserId)) {
    return { kind: 'workspace_access_denied' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_invitations
       SET status = 'declined', declined_at = ?, revision = revision + 1, updated_at = ?
       WHERE invitation_id = ? AND invitee_user_id = ? AND status = 'pending'
         AND julianday(expires_at) > julianday(?) AND revision = ?`
    )
    .run(nowIso, nowIso, input.invitationId, input.inviteeUserId, nowIso, input.expectedRevision);
  if (changed.changes === 0) {
    return classifyInvitationFailure(
      readInvitationForInvitee(input.coreDb, input.invitationId, input.inviteeUserId),
      input.expectedRevision,
      now
    );
  }
  return { kind: 'declined', invitation: requireInvitation(input.coreDb, input.invitationId, now) };
}

/**
 * Revokes one exact pending unexpired invitation for its active Workspace owner.
 *
 * @param input Owner, Workspace, invitation, and expected revision facts.
 * @returns Revoked invitation or a terminal, stale, or non-enumerating denial.
 * @throws Error when called outside an outer Core transaction.
 */
export function revokeWorkspaceInvitation(
  input: RevokeWorkspaceInvitationInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (input.authorization?.effect !== 'allow') {
    return { kind: 'workspace_access_denied' };
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_invitations
       SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE invitation_id = ? AND workspace_id = ? AND status = 'pending'
         AND julianday(expires_at) > julianday(?) AND revision = ?`
    )
    .run(nowIso, nowIso, input.invitationId, input.workspaceId, nowIso, input.expectedRevision);
  if (changed.changes === 0) {
    return classifyInvitationFailure(
      readInvitationForWorkspace(input.coreDb, input.invitationId, input.workspaceId),
      input.expectedRevision,
      now
    );
  }
  return { kind: 'revoked', invitation: requireInvitation(input.coreDb, input.invitationId, now) };
}

/**
 * Tombstones one active non-owner membership using its exact revision.
 *
 * @param input Initiating member, target and expected revision facts.
 * @returns Removed member or a closed denial/conflict.
 * @throws Error when called outside an outer Core transaction.
 */
export function removeWorkspaceMember(
  input: RemoveWorkspaceMemberInput
): WorkspaceMemberMutationResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  if (!registry || input.authorization?.effect !== 'allow') {
    return { kind: 'workspace_access_denied' };
  }
  if (input.memberUserId === registry.ownerUserId) {
    return { kind: 'owner_transfer_required' };
  }
  return tombstoneMember(input, input.memberUserId);
}

/**
 * Tombstones the active non-owner member membership of the current caller.
 *
 * @param input Caller membership and expected revision facts.
 * @returns Removed member or an owner, access, or revision denial.
 * @throws Error when called outside an outer Core transaction.
 */
export function leaveWorkspace(input: LeaveWorkspaceInput): WorkspaceMemberMutationResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  const member = getWorkspaceMember(input.coreDb, input.workspaceId, input.memberUserId);
  if (!registry || !member) {
    return { kind: 'workspace_access_denied' };
  }
  if (registry.ownerUserId === input.memberUserId) {
    return { kind: 'owner_transfer_required' };
  }
  if (member.status === 'removed' || member.revision !== input.expectedRevision) {
    return { kind: 'revision_conflict', member };
  }
  const role = resolveWorkspaceMembershipRelation(
    input.coreDb,
    input.workspaceId,
    input.memberUserId
  );
  if (!role) {
    return { kind: 'workspace_access_denied' };
  }
  return tombstoneMember(input, input.memberUserId);
}

/**
 * Transfers ownership to one active member while preserving both memberships.
 *
 * @param input Initiating member, target member, and expected registry revision.
 * @returns Updated registry fact or a closed access/revision denial.
 * @throws Error when called outside an outer Core transaction or if a fenced update is contradicted.
 */
export function transferWorkspaceOwnership(
  input: TransferWorkspaceOwnershipInput
): TransferWorkspaceOwnershipResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  if (!registry || input.authorization?.effect !== 'allow') {
    return { kind: 'workspace_access_denied' };
  }
  const target = getWorkspaceMember(input.coreDb, input.workspaceId, input.targetUserId);
  if (
    !target ||
    target.status !== 'active' ||
    !isCanonicalUserActive(input.coreDb, input.targetUserId)
  ) {
    return { kind: 'workspace_access_denied' };
  }
  if (registry.registryRevision !== input.expectedRegistryRevision) {
    return { kind: 'revision_conflict', registry };
  }
  if (input.targetUserId === registry.ownerUserId) {
    return { kind: 'unchanged', registry };
  }
  if (!fenceRegistry(input.coreDb, input.workspaceId, input.expectedRegistryRevision)) {
    return {
      kind: 'revision_conflict',
      registry: requireRegistryFact(input.coreDb, input.workspaceId),
    };
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_registry
       SET owner_user_id = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND owner_user_id = ? AND status = 'active' AND revision = ?`
    )
    .run(
      input.targetUserId,
      nowIso,
      input.workspaceId,
      registry.ownerUserId,
      input.expectedRegistryRevision
    );
  if (changed.changes !== 1) {
    throw new Error('Fenced Workspace ownership transfer was contradicted.');
  }
  return { kind: 'transferred', registry: requireRegistryFact(input.coreDb, input.workspaceId) };
}

/**
 * Applies one of the two bounded administrator recovery actions using registry CAS.
 *
 * @param input Administrator, action, Workspace, and expected revision facts.
 * @returns Safe recovery state or a closed access/revision denial.
 * @throws Error when called outside an outer Core transaction or if a fenced update is contradicted.
 */
export function recoverWorkspaceAccess(
  input: RecoverWorkspaceAccessInput
): RecoverWorkspaceAccessResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.administratorUserId)) {
    return { kind: 'workspace_access_denied' };
  }
  const recovery = getWorkspaceAccessRecoveryState(
    input.coreDb,
    input.workspaceId,
    input.administratorUserId
  );
  if (!recovery) {
    return { kind: 'workspace_access_denied' };
  }
  if (recovery.registryRevision !== input.expectedRegistryRevision) {
    return { kind: 'revision_conflict', recovery };
  }
  const alreadyRecovered =
    input.action === 'transfer-ownership-to-self'
      ? recovery.ownerUserId === input.administratorUserId
      : recovery.administratorMembershipStatus === 'active';
  if (alreadyRecovered) {
    return { kind: 'unchanged', recovery };
  }
  if (!fenceRegistry(input.coreDb, input.workspaceId, input.expectedRegistryRevision)) {
    return {
      kind: 'revision_conflict',
      recovery: requireRecoveryState(input.coreDb, input.workspaceId, input.administratorUserId),
    };
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_invitations
       SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND invitee_user_id = ? AND status = 'pending'`
    )
    .run(nowIso, nowIso, input.workspaceId, input.administratorUserId);
  input.coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id, user_id, status, invitation_id,
        joined_at, removed_at, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        status = 'active',
        invitation_id = CASE
          WHEN workspace_members.status = 'removed' THEN NULL
          ELSE workspace_members.invitation_id
        END,
        removed_at = NULL,
        revision = workspace_members.revision + 1,
        updated_at = excluded.updated_at
      WHERE workspace_members.status = 'removed'`
    )
    .run(input.workspaceId, input.administratorUserId, nowIso, nowIso, nowIso);
  const ownerUserId =
    input.action === 'transfer-ownership-to-self'
      ? input.administratorUserId
      : recovery.ownerUserId;
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_registry
       SET owner_user_id = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND status = 'active' AND revision = ?`
    )
    .run(ownerUserId, nowIso, input.workspaceId, input.expectedRegistryRevision);
  if (changed.changes !== 1) {
    throw new Error('Fenced Workspace access recovery was contradicted.');
  }
  return {
    kind: 'recovered',
    recovery: requireRecoveryState(input.coreDb, input.workspaceId, input.administratorUserId),
  };
}

/** Requires the transaction boundary owned by the lifecycle command wrapper. */
function requireOuterTransaction(coreDb: CoreDb): void {
  if (!coreDb.sqlite.inTransaction) {
    throw new Error('Workspace sharing mutations require an outer Core transaction.');
  }
}

/** Acquires the Core writer lock only when one registry revision still matches. */
function fenceRegistry(coreDb: CoreDb, workspaceId: string, expectedRevision: number): boolean {
  if (!getWorkspaceRegistryFact(coreDb, workspaceId)) return false;
  return (
    coreDb.sqlite
      .prepare(
        `UPDATE workspace_registry SET revision = revision
         WHERE workspace_id = ? AND status = 'active' AND revision = ?`
      )
      .run(workspaceId, expectedRevision).changes === 1
  );
}

/**
 * Retires one exact active registry without changing owner, memberships, data or runtime fences.
 * @param input Verified registry identity/revision under the native command's outer Core transaction.
 * @returns The retained terminal registry fact.
 * @throws When the exact active registry changed; no content store or Workspace database is consulted.
 */
export function retireQuarantinedWorkspaceRegistry(input: {
  readonly coreDb: CoreDb;
  readonly workspaceId: string;
  readonly expectedRegistryRevision: number;
}): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  if (!getWorkspaceRegistryFact(input.coreDb, input.workspaceId))
    throw new Error('Workspace retirement registry transition changed.');
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_registry SET status = 'retired', revision = revision + 1, updated_at = ? WHERE workspace_id = ? AND status = 'active' AND revision = ?`
    )
    .run(new Date().toISOString(), input.workspaceId, input.expectedRegistryRevision);
  if (changed.changes !== 1) throw new Error('Workspace retirement registry transition changed.');
  invalidateWorkspaceLifecycleProjection(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Moves one exact active owner registry into the deleting state. */
export function beginWorkspaceDeletion(
  input: BeginWorkspaceDeletionInput
): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
  if (
    !registry ||
    !getWorkspaceRegistryFact(input.coreDb, input.workspaceId) ||
    registry.status !== 'active' ||
    registry.ownerUserId !== input.originalOwnerUserId ||
    registry.registryRevision !== input.expectedRegistryRevision ||
    !isCanonicalUserActive(input.coreDb, input.originalOwnerUserId) ||
    resolveWorkspaceMembershipRelation(
      input.coreDb,
      input.workspaceId,
      input.originalOwnerUserId
    ) !== 'owner'
  ) {
    throw new Error('Workspace deletion active-owner predicate failed.');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_registry
       SET status = 'deleting', revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND owner_user_id = ? AND status = 'active' AND revision = ?`
    )
    .run(nowIso, input.workspaceId, input.originalOwnerUserId, input.expectedRegistryRevision);
  if (changed.changes !== 1) {
    throw new Error('Workspace deletion registry transition was contradicted.');
  }
  invalidateWorkspaceLifecycleProjection(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Removes non-owner membership while preserving the original owner as retained authority. */
export const removeWorkspaceDeletionMembersSql = `UPDATE workspace_members
       SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id <> ? AND status = 'active'`;

/** Closes pending invitations at the terminal deletion commit. */
export const revokeWorkspaceDeletionInvitationsSql = `UPDATE workspace_invitations
       SET status = 'revoked', revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND status = 'pending'`;

/** Completes one exact deleting registry and its Core membership and invitation tombstones. */
export function completeWorkspaceDeletion(
  input: CompleteWorkspaceDeletionInput
): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
  if (
    !registry ||
    registry.status !== 'deleting' ||
    registry.ownerUserId !== input.originalOwnerUserId ||
    registry.registryRevision !== input.expectedRegistryRevision
  ) {
    throw new Error('Workspace deletion terminal registry predicate failed.');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  input.coreDb.sqlite
    .prepare(removeWorkspaceDeletionMembersSql)
    .run(nowIso, nowIso, input.workspaceId, input.originalOwnerUserId);
  input.coreDb.sqlite
    .prepare(revokeWorkspaceDeletionInvitationsSql)
    .run(nowIso, nowIso, input.workspaceId);
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_registry
       SET status = 'deleted', revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND owner_user_id = ? AND status = 'deleting' AND revision = ?`
    )
    .run(nowIso, input.workspaceId, input.originalOwnerUserId, input.expectedRegistryRevision);
  if (changed.changes !== 1) {
    throw new Error('Workspace deletion terminal registry transition was contradicted.');
  }
  invalidateWorkspaceLifecycleProjection(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Reactivates only the exact deleted registry; removed members and invitations remain tombstones. */
export function recoverDeletedWorkspaceRegistry(input: {
  readonly coreDb: CoreDb;
  readonly workspaceId: string;
  readonly originalOwnerUserId: string;
  readonly expectedRegistryRevision: number;
}): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.originalOwnerUserId))
    throw new Error('The original Workspace owner is unavailable.');
  const changed = input.coreDb.sqlite
    .prepare(
      "UPDATE workspace_registry SET status='active',revision=revision+1,updated_at=? WHERE workspace_id=? AND owner_user_id=? AND status='deleted' AND revision=?"
    )
    .run(
      new Date().toISOString(),
      input.workspaceId,
      input.originalOwnerUserId,
      input.expectedRegistryRevision
    );
  if (changed.changes !== 1) throw new Error('Deleted Workspace recovery registry changed.');
  invalidateWorkspaceLifecycleProjection(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Seeds the exact first owner registry row after the caller proves its authority. */
export function insertInitialWorkspaceRegistry(
  core: CoreDb,
  workspaceId: string,
  ownerUserId: string,
  now: string
): void {
  requireOuterTransaction(core);
  const inserted = core.sqlite
    .prepare(
      `INSERT INTO workspace_registry
       (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
       VALUES (?, ?, 'active', 'restoring', NULL, 1, ?, ?)
       ON CONFLICT(workspace_id) DO NOTHING`
    )
    .run(workspaceId, ownerUserId, now, now);
  if (!inserted.changes) return;
  verifyLifecycleGate({
    ownerModule: 'Workspace',
    object: 'Workspace',
    edgeId: 'W1',
    originalKey: workspaceId,
    currentState: 'Restoring',
    nextState: 'Active',
    versionEvidence: { kind: 'revision', expected: 1, actual: 1 },
    liveAuthority: true,
  });
  // The first owner tuple publishes the already durable staged Workspace and the W1 selector together.
  const published = core.sqlite
    .prepare(
      `UPDATE workspace_registry SET lifecycle_state = 'active', active_db_generation = 1
       WHERE workspace_id = ? AND owner_user_id = ? AND lifecycle_state = 'restoring' AND active_db_generation IS NULL`
    )
    .run(workspaceId, ownerUserId);
  if (published.changes !== 1) throw new Error('Fresh Workspace publication was contradicted.');
  invalidateWorkspaceLifecycleProjection(core.dataRoot, workspaceId);
}

/** Seeds initial membership on the original Core transaction without reviving an existing row. */
export function insertInitialWorkspaceMember(
  core: CoreDb,
  workspaceId: string,
  userId: string,
  now: string,
  source: 'owner' | 'move'
): void {
  requireOuterTransaction(core);
  const existing = source === 'owner' ? 'ON CONFLICT(workspace_id,user_id) DO NOTHING' : '';
  core.sqlite
    .prepare(
      `INSERT INTO workspace_members (
        workspace_id,user_id,status,invitation_id,joined_at,removed_at,revision,created_at,updated_at
      ) VALUES (?,?,'active',NULL,?,NULL,1,?,?)
      ${existing}`
    )
    .run(workspaceId, userId, now, now, now);
}

/** Reads one Workspace registry row in any current lifecycle state. */
export function getWorkspaceRegistryLifecycleFact(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceRegistryLifecycleFact | null {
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

function requireWorkspaceRegistryLifecycleFact(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceRegistryLifecycleFact {
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, workspaceId);
  if (!registry) {
    throw new Error('Workspace registry transition lost its lifecycle row.');
  }
  return registry;
}

/**
 * Reads one active registry row without any Workspace content.
 *
 * @param coreDb Core database containing registry authority.
 * @param workspaceId Stable Workspace identifier from an already authorized owner or receipt.
 * @returns Safe registry fact, or null when no active registry row exists.
 */
export function getWorkspaceRegistryFact(
  coreDb: CoreDb,
  workspaceId: string
): WorkspaceRegistryFact | null {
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

/** Reads one required active registry row after a successful transition. */
function requireRegistryFact(coreDb: CoreDb, workspaceId: string): WorkspaceRegistryFact {
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (!registry) {
    throw new Error('Successful Workspace sharing transition lost its registry row.');
  }
  return registry;
}

/** Reads one invitation visible to its bound invitee. */
function readInvitationForInvitee(
  coreDb: CoreDb,
  invitationId: string,
  inviteeUserId: string
): WorkspaceInvitationRow | undefined {
  return coreDb.sqlite
    .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ? AND invitee_user_id = ?')
    .get(invitationId, inviteeUserId) as WorkspaceInvitationRow | undefined;
}

/** Reads one invitation visible inside its exact Workspace. */
function readInvitationForWorkspace(
  coreDb: CoreDb,
  invitationId: string,
  workspaceId: string
): WorkspaceInvitationRow | undefined {
  return coreDb.sqlite
    .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ? AND workspace_id = ?')
    .get(invitationId, workspaceId) as WorkspaceInvitationRow | undefined;
}

/** Reads and projects one required invitation after a successful transition. */
function requireInvitation(coreDb: CoreDb, invitationId: string, now: Date): WorkspaceInvitation {
  const invitation = getWorkspaceInvitation(coreDb, invitationId, now);
  if (!invitation) {
    throw new Error('Successful Workspace invitation transition lost its authority row.');
  }
  return invitation;
}

/**
 * Reads one safe invitation projection for an already authorized owner or command receipt.
 *
 * @param coreDb Core database containing invitation authority.
 * @param invitationId Stable invitation identifier.
 * @param now Current time used only for effective expiry projection.
 * @returns Safe invitation projection, or null when absent.
 */
export function getWorkspaceInvitation(
  coreDb: CoreDb,
  invitationId: string,
  now = new Date()
): WorkspaceInvitation | null {
  const row = coreDb.sqlite
    .prepare('SELECT * FROM workspace_invitations WHERE invitation_id = ?')
    .get(invitationId) as WorkspaceInvitationRow | undefined;
  return row ? projectInvitation(row, now) : null;
}

/** Projects durable invitation state plus deadline-derived effective expiry. */
function projectInvitation(row: WorkspaceInvitationRow, now: Date): WorkspaceInvitation {
  const expiresAt = Date.parse(row.expires_at);
  const effectiveStatus =
    row.status === 'pending' && (!Number.isFinite(expiresAt) || expiresAt <= now.getTime())
      ? 'expired'
      : row.status;
  return {
    invitationId: row.invitation_id,
    workspaceId: row.workspace_id,
    inviteeUserId: row.invitee_user_id,
    inviterUserId: row.inviter_user_id,
    effectiveStatus,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    declinedAt: row.declined_at,
    revokedAt: row.revoked_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as WorkspaceInvitation;
}

/** Applies the specified terminal-before-stale invitation failure precedence. */
function classifyInvitationFailure(
  row: WorkspaceInvitationRow | undefined,
  expectedRevision: number,
  now: Date
): WorkspaceInvitationTransitionResult {
  if (!row) {
    return { kind: 'workspace_access_denied' };
  }
  const invitation = projectInvitation(row, now);
  if (invitation.effectiveStatus !== 'pending') {
    return { kind: 'invitation_not_pending', invitation };
  }
  if (invitation.revision !== expectedRevision) {
    return { kind: 'revision_conflict', invitation };
  }
  return { kind: 'workspace_access_denied' };
}

/**
 * Reads one membership with its registry-derived effective role.
 *
 * @param coreDb Core database containing membership authority.
 * @param workspaceId Stable Workspace identifier from an already authorized owner or receipt.
 * @param userId Stable member user identifier.
 * @returns Safe membership projection, or null when absent.
 */
export function getWorkspaceMember(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string
): WorkspaceMember | null {
  const row = coreDb.sqlite
    .prepare(
      `SELECT member.*, registry.owner_user_id
       FROM workspace_members AS member
       INNER JOIN workspace_registry AS registry ON registry.workspace_id = member.workspace_id
       WHERE member.workspace_id = ? AND member.user_id = ?`
    )
    .get(workspaceId, userId) as WorkspaceMemberRow | undefined;
  return row ? projectMember(row) : null;
}

/** Reads one required membership after a successful transition. */
function requireMember(coreDb: CoreDb, workspaceId: string, userId: string): WorkspaceMember {
  const member = getWorkspaceMember(coreDb, workspaceId, userId);
  if (!member) {
    throw new Error('Successful Workspace membership transition lost its authority row.');
  }
  return member;
}

/** Projects one membership row into the closed public variant. */
function projectMember(row: WorkspaceMemberRow): WorkspaceMember {
  return {
    workspaceId: row.workspace_id,
    userId: row.user_id,
    status: row.status,
    isOwner: row.status === 'active' && row.user_id === row.owner_user_id,
    invitationId: row.invitation_id,
    joinedAt: row.joined_at,
    removedAt: row.removed_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as WorkspaceMember;
}

/** Classifies an unchanged membership without reviving a missing or removed edge. */
function classifyMemberFailure(
  member: WorkspaceMember | null,
  expectedRevision: number
): WorkspaceMemberMutationResult {
  return member && (member.status === 'removed' || member.revision !== expectedRevision)
    ? { kind: 'revision_conflict', member }
    : { kind: 'workspace_access_denied' };
}

/** Applies the shared removed-tombstone transition for owner removal and member leave. */
function tombstoneMember(
  input: WorkspaceMutationInput & { expectedRevision: number },
  memberUserId: string
): WorkspaceMemberMutationResult {
  const nowIso = (input.now ?? new Date()).toISOString();
  const changed = input.coreDb.sqlite
    .prepare(
      `UPDATE workspace_members
       SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
       WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND revision = ?`
    )
    .run(nowIso, nowIso, input.workspaceId, memberUserId, input.expectedRevision);
  if (changed.changes === 0) {
    return classifyMemberFailure(
      getWorkspaceMember(input.coreDb, input.workspaceId, memberUserId),
      input.expectedRevision
    );
  }
  return { kind: 'removed', member: requireMember(input.coreDb, input.workspaceId, memberUserId) };
}

/** Reads one required safe recovery state after a successful transition. */
function requireRecoveryState(
  coreDb: CoreDb,
  workspaceId: string,
  administratorUserId: string
): WorkspaceAccessRecoveryState {
  const recovery = getWorkspaceAccessRecoveryState(coreDb, workspaceId, administratorUserId);
  if (!recovery) {
    throw new Error('Successful Workspace recovery lost its safe state projection.');
  }
  return recovery;
}

/** Current ownership identity among active Workspace members; neither value limits operation eligibility. */
export type WorkspaceMembershipRelation = 'owner' | 'member';

/**
 * Resolves one actor's ownership relationship from the active Workspace registry and membership rows.
 *
 * @param coreDb Core database containing Workspace identity facts.
 * @param workspaceId Canonical Workspace identifier.
 * @param userId Canonical actor user identifier.
 * @returns Ownership relationship, or null when the facts are missing, inactive, or contradictory.
 */
export function resolveWorkspaceMembershipRelation(
  coreDb: CoreDb,
  workspaceId: string,
  userId: string
): WorkspaceMembershipRelation | null {
  const row = coreDb.sqlite
    .prepare(
      `SELECT
         registry.owner_user_id,
         registry.status AS registry_status,
         actor_user.status AS actor_status,
         member.status AS member_status,
         owner_member.status AS owner_member_status
       FROM workspace_registry AS registry
       INNER JOIN users AS actor_user
         ON actor_user.id = ?
       LEFT JOIN workspace_members AS member
         ON member.workspace_id = registry.workspace_id
        AND member.user_id = actor_user.id
       LEFT JOIN workspace_members AS owner_member
         ON owner_member.workspace_id = registry.workspace_id
        AND owner_member.user_id = registry.owner_user_id
       WHERE registry.workspace_id = ? AND registry.lifecycle_state <> 'deleted'`
    )
    .get(userId, workspaceId) as
    | {
        actor_status: string;
        member_status: string | null;
        owner_member_status: string | null;
        owner_user_id: string;
        registry_status: string;
      }
    | undefined;

  if (
    !row ||
    row.actor_status !== 'active' ||
    row.registry_status !== 'active' ||
    row.member_status !== 'active' ||
    row.owner_member_status !== 'active'
  ) {
    return null;
  }
  return row.owner_user_id === userId ? 'owner' : 'member';
}

/** Lists registered Workspace IDs across all lifecycle states for physical writer admission. */
export function listRegisteredWorkspaceIds(coreDb: CoreDb): string[] {
  const rows = coreDb.sqlite
    .prepare('SELECT workspace_id FROM workspace_registry ORDER BY workspace_id')
    .all() as Array<{ workspace_id: string }>;
  return rows.map((row) => row.workspace_id);
}

/**
 * Lists every active Workspace registry id in stable identifier order.
 *
 * @param coreDb Core database containing Workspace identity facts.
 * @returns Sorted active Workspace identifiers without consulting membership edges.
 */
export function listActiveWorkspaceIds(coreDb: CoreDb): string[] {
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

/**
 * Lists active, internally consistent Workspace candidates for one actor in stable identifier order.
 *
 * @param coreDb Core database containing Workspace identity facts.
 * @param userId Canonical actor user identifier.
 * @returns Sorted active Workspace identifiers without consulting Workspace storage.
 */
export function listActiveWorkspaceIdsForActor(coreDb: CoreDb, userId: string): string[] {
  const rows = coreDb.sqlite
    .prepare(
      `SELECT registry.workspace_id
       FROM workspace_registry AS registry
       INNER JOIN users AS actor_user
         ON actor_user.id = ?
        AND actor_user.status = 'active'
       INNER JOIN workspace_members AS member
         ON member.workspace_id = registry.workspace_id
        AND member.user_id = actor_user.id
       WHERE registry.status = 'active'
         AND registry.lifecycle_state <> 'deleted'
         AND member.status = 'active'
       ORDER BY registry.workspace_id`
    )
    .all(userId) as Array<{ workspace_id: string }>;

  return rows
    .map((row) => row.workspace_id)
    .filter(
      (workspaceId) => resolveWorkspaceMembershipRelation(coreDb, workspaceId, userId) !== null
    );
}
