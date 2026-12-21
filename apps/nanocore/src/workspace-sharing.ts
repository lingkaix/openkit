import type { PolicyDecision } from '@openkit/policy-kernel';
import type {
  WorkspaceAccessRecoveryState,
  WorkspaceInvitation,
  WorkspaceMember,
  WorkspaceRegistryStatus,
} from '@openkit/protocol/retained';
import { isCanonicalUserActive } from './auth/canonical-user-records.js';
import {
  invalidateWorkspaceMembershipSnapshot,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  requireWorkspaceMembershipWriter,
  resolveAllWorkspaceMembershipSnapshots,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
  type WorkspaceAuthorityRegistryFact,
  type WorkspaceMembershipReceiptInput,
} from './auth/identity-port.js';
import {
  type CoreDb,
  invalidateWorkspaceLifecycleProjection,
  readWorkspaceLifecycle,
} from './storage/db.js';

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

const WORKSPACE_SHARING_ACCESS_DENIED = { kind: 'workspace_access_denied' } as const;

/**
 * Creates one fixed-seven-day registered-user invitation in the selected Workspace DB via Identity P04.
 */
export function createWorkspaceInvitation(
  input: CreateWorkspaceInvitationInput
): CreateWorkspaceInvitationResult {
  requireOuterTransaction(input.coreDb);
  if (input.authorization?.effect !== 'allow') {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  if (generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  let inviteeUserId: string | null = null;
  if ('linkOnly' in input && input.linkOnly) {
    if (!input.codeDigest) {
      return WORKSPACE_SHARING_ACCESS_DENIED;
    }
    inviteeUserId = null;
  } else {
    let resolvedInvitee: string | undefined;
    if ('inviteeUserId' in input) {
      if (isCanonicalUserActive(input.coreDb, input.inviteeUserId))
        resolvedInvitee = input.inviteeUserId;
    } else if ('inviteeEmail' in input) {
      const normalizedEmail = input.inviteeEmail.trim().toLowerCase();
      const candidates = input.coreDb.sqlite
        .prepare("SELECT id FROM users WHERE lower(trim(email)) = ? AND status = 'active'")
        .all(normalizedEmail) as Array<{ id: string }>;
      if (candidates.length === 1) resolvedInvitee = candidates[0]?.id;
    }
    if (!resolvedInvitee) {
      return { kind: 'invitee_unavailable' };
    }
    if (resolveWorkspaceMembershipRelation(input.coreDb, input.workspaceId, resolvedInvitee)) {
      return { kind: 'invitee_unavailable' };
    }
    inviteeUserId = resolvedInvitee;
  }
  const now = input.now ?? new Date();
  const created = requireWorkspaceMembershipWriter().writeInvitation(
    input.coreDb.dataRoot,
    generation,
    {
      action: 'create',
      workspaceId: input.workspaceId,
      inviterUserId: input.inviterUserId,
      inviteeUserId,
      ...(input.codeDigest !== undefined ? { codeDigest: input.codeDigest } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      now,
      ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
    }
  );
  if (created.kind !== 'created') {
    return inviteeUserId === null
      ? WORKSPACE_SHARING_ACCESS_DENIED
      : { kind: 'invitee_unavailable' };
  }
  return {
    kind: 'created',
    invitation: created.invitation,
    ...(created.replayed ? { replayed: true } : {}),
  };
}

/**
 * Redeems one pending unexpired invitation link by code digest and admits or reactivates the caller.
 */
export function redeemWorkspaceInvitation(
  input: RedeemWorkspaceInvitationInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.callerUserId)) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  if (!registry || generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const now = input.now ?? new Date();
  const res = requireWorkspaceMembershipWriter().writeInvitation(
    input.coreDb.dataRoot,
    generation,
    {
      action: 'redeem',
      workspaceId: input.workspaceId,
      ownerUserId: registry.ownerUserId,
      codeDigest: input.codeDigest,
      callerUserId: input.callerUserId,
      now,
      ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
    }
  );
  if (res.kind === 'created' || res.kind === 'denied') return WORKSPACE_SHARING_ACCESS_DENIED;
  return res;
}

/**
 * Accepts one exact pending unexpired invitation and admits or reactivates its member in Workspace DB.
 */
export function acceptWorkspaceInvitation(
  input: InviteeInvitationTransitionInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.inviteeUserId)) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const workspaceId =
    input.workspaceId ?? getWorkspaceInvitation(input.coreDb, input.invitationId)?.workspaceId;
  if (!workspaceId) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const registry = getWorkspaceRegistryFact(input.coreDb, workspaceId);
  const generation = resolveVisibleGeneration(input.coreDb, workspaceId);
  if (!registry || generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const now = input.now ?? new Date();
  const res = requireWorkspaceMembershipWriter().writeInvitation(
    input.coreDb.dataRoot,
    generation,
    {
      action: 'accept',
      workspaceId,
      ownerUserId: registry.ownerUserId,
      invitationId: input.invitationId,
      inviteeUserId: input.inviteeUserId,
      expectedRevision: input.expectedRevision,
      now,
      ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
    }
  );
  if (res.kind === 'created' || res.kind === 'denied') return WORKSPACE_SHARING_ACCESS_DENIED;
  return res;
}

/**
 * Declines one exact pending unexpired invitation in Workspace DB.
 */
export function declineWorkspaceInvitation(
  input: InviteeInvitationTransitionInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.inviteeUserId)) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const workspaceId =
    input.workspaceId ?? getWorkspaceInvitation(input.coreDb, input.invitationId)?.workspaceId;
  if (!workspaceId) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const registry = getWorkspaceRegistryFact(input.coreDb, workspaceId);
  const generation = resolveVisibleGeneration(input.coreDb, workspaceId);
  if (!registry || generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const now = input.now ?? new Date();
  const res = requireWorkspaceMembershipWriter().writeInvitation(
    input.coreDb.dataRoot,
    generation,
    {
      action: 'decline',
      workspaceId,
      invitationId: input.invitationId,
      inviteeUserId: input.inviteeUserId,
      expectedRevision: input.expectedRevision,
      now,
      ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
    }
  );
  if (res.kind === 'created' || res.kind === 'denied') return WORKSPACE_SHARING_ACCESS_DENIED;
  return res;
}

/**
 * Revokes one exact pending unexpired invitation in Workspace DB.
 */
export function revokeWorkspaceInvitation(
  input: RevokeWorkspaceInvitationInput
): WorkspaceInvitationTransitionResult {
  requireOuterTransaction(input.coreDb);
  if (input.authorization?.effect !== 'allow') {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  if (generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const now = input.now ?? new Date();
  const res = requireWorkspaceMembershipWriter().writeInvitation(
    input.coreDb.dataRoot,
    generation,
    {
      action: 'revoke',
      workspaceId: input.workspaceId,
      invitationId: input.invitationId,
      expectedRevision: input.expectedRevision,
      now,
      ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
    }
  );
  if (res.kind === 'created' || res.kind === 'denied') return WORKSPACE_SHARING_ACCESS_DENIED;
  return res;
}

/**
 * Removes one active non-owner member in Workspace DB while retaining their tombstone row.
 */
export function removeWorkspaceMember(
  input: RemoveWorkspaceMemberInput
): WorkspaceMemberMutationResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  if (!registry || generation === null || input.authorization?.effect !== 'allow') {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const res = requireWorkspaceMembershipWriter().removeMember(input.coreDb.dataRoot, generation, {
    workspaceId: input.workspaceId,
    ownerUserId: registry.ownerUserId,
    memberUserId: input.memberUserId,
    expectedRevision: input.expectedRevision,
    nowIso: (input.now ?? new Date()).toISOString(),
    ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
  });
  return res.kind === 'denied' ? WORKSPACE_SHARING_ACCESS_DENIED : res;
}

/**
 * Removes the calling active non-owner member in Workspace DB while retaining their tombstone row.
 */
export function leaveWorkspace(input: LeaveWorkspaceInput): WorkspaceMemberMutationResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  if (
    !registry ||
    generation === null ||
    !isCanonicalUserActive(input.coreDb, input.memberUserId)
  ) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const relation = resolveWorkspaceMembershipRelation(
    input.coreDb,
    input.workspaceId,
    input.memberUserId
  );
  if (!relation) {
    const member = getWorkspaceMember(input.coreDb, input.workspaceId, input.memberUserId);
    return member && (member.status === 'removed' || member.revision !== input.expectedRevision)
      ? { kind: 'revision_conflict', member }
      : WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const res = requireWorkspaceMembershipWriter().removeMember(input.coreDb.dataRoot, generation, {
    workspaceId: input.workspaceId,
    ownerUserId: registry.ownerUserId,
    memberUserId: input.memberUserId,
    expectedRevision: input.expectedRevision,
    nowIso: (input.now ?? new Date()).toISOString(),
    ...(input.workspaceReceipt ? { receipt: input.workspaceReceipt } : {}),
  });
  return res.kind === 'denied' ? WORKSPACE_SHARING_ACCESS_DENIED : res;
}

/**
 * Transfers ownership to one active member (L0 order: prove active member in Workspace DB -> CAS Core owner/revision).
 * Serialized with member removal under the Workspace exclusive gate.
 */
export function transferWorkspaceOwnership(
  input: TransferWorkspaceOwnershipInput
): TransferWorkspaceOwnershipResult {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryFact(input.coreDb, input.workspaceId);
  if (!registry || input.authorization?.effect !== 'allow') {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const target = getWorkspaceMember(input.coreDb, input.workspaceId, input.targetUserId);
  if (
    !target ||
    target.status !== 'active' ||
    !isCanonicalUserActive(input.coreDb, input.targetUserId)
  ) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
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
  invalidateWorkspaceMembershipSnapshot(input.coreDb.dataRoot, input.workspaceId);
  return { kind: 'transferred', registry: requireRegistryFact(input.coreDb, input.workspaceId) };
}

/**
 * Applies one of the two bounded administrator recovery actions (L0 order: admit admin in Workspace DB -> CAS Core registry).
 */
export function recoverWorkspaceAccess(
  input: RecoverWorkspaceAccessInput
): RecoverWorkspaceAccessResult {
  requireOuterTransaction(input.coreDb);
  if (!isCanonicalUserActive(input.coreDb, input.administratorUserId)) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  const generation = resolveVisibleGeneration(input.coreDb, input.workspaceId);
  const recovery = getWorkspaceAccessRecoveryState(
    input.coreDb,
    input.workspaceId,
    input.administratorUserId
  );
  if (!recovery || generation === null) {
    return WORKSPACE_SHARING_ACCESS_DENIED;
  }
  if (recovery.registryRevision !== input.expectedRegistryRevision) {
    return { kind: 'revision_conflict', recovery };
  }
  const alreadyRecovered =
    input.action === 'transfer-ownership-to-self'
      ? recovery.ownerUserId === input.administratorUserId &&
        recovery.administratorMembershipStatus === 'active'
      : recovery.administratorMembershipStatus === 'active';
  if (alreadyRecovered && !input.membershipAdmitted) {
    return { kind: 'unchanged', recovery };
  }
  if (!fenceRegistry(input.coreDb, input.workspaceId, input.expectedRegistryRevision)) {
    return {
      kind: 'revision_conflict',
      recovery: requireRecoveryState(input.coreDb, input.workspaceId, input.administratorUserId),
    };
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const ownerUserId =
    input.action === 'transfer-ownership-to-self'
      ? input.administratorUserId
      : recovery.ownerUserId;
  // L0 step 1: admit/restore admin membership and revoke pending admin invites in Workspace DB first.
  if (!input.membershipAdmitted) {
    requireWorkspaceMembershipWriter().admitMember(input.coreDb.dataRoot, generation, {
      workspaceId: input.workspaceId,
      userId: input.administratorUserId,
      ownerUserId,
      invitationId: null,
      nowIso,
      allowRejoin: true,
      revokePendingInvites: true,
      ...(input.workspaceReceipt && { recoveryReceipt: input.workspaceReceipt }),
    });
  }
  // L0 step 2: CAS Core workspace_registry owner & revision while holding the Workspace exclusive gate.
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

/** Retires one exact active registry without changing owner, memberships, data or runtime fences. */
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
  invalidateWorkspaceMembershipSnapshot(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Begins deletion for the exact owner and revision of an Archived Workspace. */
export function beginWorkspaceDeletion(
  input: BeginWorkspaceDeletionInput
): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
  if (
    !registry ||
    registry.status !== 'active' ||
    readWorkspaceLifecycle(input.coreDb.sqlite, input.workspaceId)?.state !== 'archived' ||
    registry.ownerUserId !== input.originalOwnerUserId ||
    registry.registryRevision !== input.expectedRegistryRevision
  ) {
    throw new Error('Workspace deletion registry predicate failed.');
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
  invalidateWorkspaceMembershipSnapshot(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Completes deletion for the exact deleting registry of an Archived Workspace. */
export function completeWorkspaceDeletion(
  input: CompleteWorkspaceDeletionInput
): WorkspaceRegistryLifecycleFact {
  requireOuterTransaction(input.coreDb);
  const registry = getWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
  if (
    !registry ||
    registry.status !== 'deleting' ||
    readWorkspaceLifecycle(input.coreDb.sqlite, input.workspaceId)?.state !== 'archived' ||
    registry.ownerUserId !== input.originalOwnerUserId ||
    registry.registryRevision !== input.expectedRegistryRevision
  ) {
    throw new Error('Workspace deletion terminal registry predicate failed.');
  }
  const nowIso = (input.now ?? new Date()).toISOString();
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
  invalidateWorkspaceMembershipSnapshot(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Reactivates only the exact deleted registry. */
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
  invalidateWorkspaceMembershipSnapshot(input.coreDb.dataRoot, input.workspaceId);
  return requireWorkspaceRegistryLifecycleFact(input.coreDb, input.workspaceId);
}

/** Seeds the exact first owner registry row after the caller proves its authority. */
export function insertInitialWorkspaceRegistry(
  core: CoreDb,
  workspaceId: string,
  ownerUserId: string,
  now: string,
  _publish = true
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
  if (inserted.changes) {
    invalidateWorkspaceLifecycleProjection(core.dataRoot, workspaceId);
    invalidateWorkspaceMembershipSnapshot(core.dataRoot, workspaceId);
  }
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

function requireRegistryFact(coreDb: CoreDb, workspaceId: string): WorkspaceRegistryFact {
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (!registry) {
    throw new Error('Successful Workspace registry transition lost its active row.');
  }
  return registry;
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
