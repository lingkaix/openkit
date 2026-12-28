import { parseWorkspacePolicyDocument } from '@openkit/config-schema';
import type { PolicyDocumentV1 } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import { WorkspaceInvitationSchema, WorkspaceMemberSchema } from '@openkit/protocol/retained';
import {
  evaluatePolicyKernel,
  indexAdmittedServerPolicy,
  selectThreadBoundaries,
} from '../policy/policy-port.js';
import type { StorageReadTx, StorageWriteTx } from '../storage/control-store.js';
import type { UserStorageCaller } from '../storage/storage-caller.js';
import type { WorkspaceRecords, WorkspaceRestore } from '../storage/workspace-copy.js';
import type { Actor } from './identity.js';
import {
  isCredentialUsableInTx,
  isCurrentDeploymentAdministratorInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
} from './identity-tx.js';
import {
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  type WorkspaceInvitationRowData,
  type WorkspaceMemberRowData,
} from './workspace-membership-context.js';

/** Recheck the admitted credential in current Core before each restore effect. The caller's closed sets still apply to disclosure. */
export function isCurrentWorkspaceRestoreAdministratorInTx(
  tx: StorageReadTx,
  caller: UserStorageCaller,
  actor: Actor,
  now = new Date()
): boolean {
  if (
    !caller.isDeploymentAdministrator ||
    caller.userId !== actor.userId ||
    !Number.isFinite(now.getTime())
  )
    return false;
  if (!isCredentialUsableInTx(tx, actor, now)) return false;
  switch (actor.kind) {
    case 'local':
      return (
        tx.get<{ kind: string }>(
          "SELECT kind FROM users WHERE id=? AND status='active'",
          actor.userId
        )?.kind === 'local'
      );
    case 'token':
      return isCurrentDeploymentAdministratorInTx(tx, actor, now);
    case 'session':
      return (
        !!actor.sessionId &&
        !!actor.adminTokenId &&
        resolveSessionDeploymentAdminTokenIdInTx(tx, actor.userId, now) === actor.adminTokenId
      );
  }
}

/** Safe typed blocking issue preventing publication of an invalid or unknown restore authority state. */
export interface RestoreAuthorityBlockingIssue {
  readonly code:
    | 'server_users_unreadable'
    | 'registry_owner_unknown'
    | 'server_policy_unreadable'
    | 'workspace_policy_invalid'
    | 'server_policy_invalid'
    | 'owner_user_inactive_or_missing'
    | 'owner_not_active_at_capture'
    | 'captured_member_user_missing'
    | 'captured_invitation_user_missing'
    | 'managed_audience_reference_invalid';
  readonly message: string;
  readonly workspaceId?: string | undefined;
  readonly subjectId?: string | undefined;
  readonly resourceId?: string | undefined;
}

/** Raised when restore activation cannot satisfy active owner membership or reference integrity (A-IDN-22, A-POL-35). */
export class RestoreAuthorityBlockedError extends Error {
  public readonly issues: readonly RestoreAuthorityBlockingIssue[];

  public constructor(issues: readonly RestoreAuthorityBlockingIssue[]) {
    super(issues[0]?.message ?? 'Restore authority validation blocked publication.');
    this.name = 'RestoreAuthorityBlockedError';
    this.issues = issues;
  }
}

/** Read-only snapshot of one Workspace's memberships and invitations for restore projection and activation. */
export interface RestoreWorkspaceMembershipSnapshot {
  readonly members: readonly WorkspaceMemberRowData[];
  readonly invitations: readonly WorkspaceInvitationRowData[];
}

/** Projected member resulting from restoring one Workspace to its capture point. */
export interface ProjectedRestoredMember {
  readonly userId: string;
  readonly membershipId: string | null;
  readonly capturedStatus: WorkspaceMemberRowData['status'];
  readonly currentServerUserStatus: 'active' | 'disabled' | 'missing';
  readonly isRegistryOwner: boolean;
  readonly effectiveAccess: boolean;
}

/** Projected managed Thread boundary restored from captured Workspace Policy. */
export interface ProjectedManagedAudience {
  readonly threadId: string;
  readonly managed: boolean;
  readonly allowedHumanIds: readonly string[];
  readonly allowedAgentIds: readonly string[];
  readonly prohibitedHumanIds: readonly string[];
  readonly statementIds: readonly string[];
}

/** Input to `projectWorkspaceRestoreAuthority` (shared by M1 inspection, M1 activation under exclusion, and P report). */
export interface WorkspaceRestoreAuthorityProjectionInput {
  readonly workspaceId: string;
  readonly captured: RestoreWorkspaceMembershipSnapshot;
  readonly capturedWorkspacePolicy: unknown;
  /** A confirmed absence is an empty document. Never substitute it for a failed read. */
  readonly capturedWorkspacePolicyReadable?: boolean | undefined;
  /** Optional current live memberships for reporting gains/losses to P; never overwrites captured access. */
  readonly currentMembers?: readonly WorkspaceMemberRowData[] | null | undefined;
  /** Current Server Users (`userId -> 'active' | 'disabled'`), or null when unreadable/unknown. */
  readonly currentServerUsers: ReadonlyMap<string, 'active' | 'disabled'> | null;
  /** Current registry owner User ID, or null when unreadable/unknown. */
  readonly currentRegistryOwnerUserId: string | null;
  /** The admitted Server Policy, including a confirmed empty document. No proof blocks publication. */
  readonly currentServerPolicy: PolicyDocumentV1 | { readonly unreadable: true } | null;
  readonly nowIso?: string | undefined;
  /** Optional set of captured Thread IDs to validate managed-boundary references. */
  readonly capturedThreadIds?: ReadonlySet<string> | undefined;
}

/** Single read-only & activation projection of resulting access for one Workspace restore (P0). */
export interface WorkspaceRestoreAuthorityProjection {
  readonly scope: 'workspace';
  readonly workspaceId: string;
  readonly status: 'allowed' | 'blocked' | 'unknown';
  readonly blockingIssues: readonly RestoreAuthorityBlockingIssue[];
  readonly ownerTransfer: {
    readonly ownerUserId: string | null;
    readonly presentAtCapture: boolean;
    readonly activeAtCapture: boolean;
  };
  readonly resultingMembers: readonly ProjectedRestoredMember[];
  readonly accessDiff: {
    readonly gainedUserIds: readonly string[];
    readonly lostUserIds: readonly string[];
    readonly retainedUserIds: readonly string[];
  } | null;
  readonly revokedPendingInvitationIds: readonly string[];
  readonly managedAudiences: readonly ProjectedManagedAudience[];
}

/** Input to `projectWholeDeploymentRestoreAuthority` (P0 whole-deployment restore). */
export interface WholeDeploymentRestoreAuthorityInput {
  /** Captured Server Users (`userId -> 'active' | 'disabled'`), or null if unreadable. */
  readonly capturedUsers: ReadonlyMap<string, 'active' | 'disabled'> | null;
  /** Captured active Workspaces with their captured registry owner, memberships, invitations and Policy. */
  readonly capturedWorkspaces: readonly {
    readonly workspaceId: string;
    readonly capturedOwnerUserId: string;
    readonly captured: RestoreWorkspaceMembershipSnapshot;
    readonly capturedWorkspacePolicy: unknown;
    readonly capturedThreadIds?: ReadonlySet<string> | undefined;
  }[];
  /** Whether captured Server Policy parsed cleanly; pass `{ invalid: string }` if invalid or null if unreadable. */
  readonly capturedServerPolicy: PolicyDocumentV1 | { readonly invalid: string } | null;
  /** Outside-edge evidence comparison (sessions, codes, tokens, Vault grants/shares). */
  readonly outsideEvidence: {
    readonly matchedAccessTokenIds: readonly string[];
    readonly unprovedAccessTokenIds: readonly string[];
    readonly outsideComparisonReadable: boolean;
  };
}

/** Single read-only & activation projection for whole-deployment restore authority (P0). */
export interface WholeDeploymentRestoreAuthorityProjection {
  readonly scope: 'deployment';
  readonly status: 'allowed' | 'blocked' | 'unknown';
  readonly blockingIssues: readonly RestoreAuthorityBlockingIssue[];
  readonly workspaces: readonly WorkspaceRestoreAuthorityProjection[];
  readonly outsideResets: {
    readonly endAllSessions: true;
    readonly endAllVerificationCodes: true;
    readonly revokedPendingInvitationIds: readonly string[];
    readonly survivingAccessTokenIds: readonly string[];
    readonly revokedAccessTokenIds: readonly string[];
    readonly endAllVaultGrantsAndShares: true;
    readonly outsideComparisonReadable: boolean;
  };
}

type MembershipRowWithIdentity = WorkspaceMemberRowData & {
  readonly membership_id?: string;
};

function revokePendingInvitationProofsInTx(
  tx: StorageWriteTx,
  workspaceId: string,
  nowIso: string
): number {
  const pending = tx.all<WorkspaceInvitationRowData>(
    `SELECT * FROM workspace_invitations WHERE workspace_id = ? AND status = 'pending'`,
    workspaceId
  );
  for (const inv of pending) {
    tx.run(
      `UPDATE workspace_invitations
       SET status = 'revoked', code_digest = NULL, revoked_at = ?, revision = revision + 1, updated_at = ?
       WHERE invitation_id = ? AND status = 'pending'`,
      nowIso,
      nowIso,
      inv.invitation_id
    );
  }
  return pending.length;
}

function projectManagedAudiences(
  workspaceId: string,
  document: PolicyDocumentV1,
  knownUsers: ReadonlyMap<string, 'active' | 'disabled'>,
  capturedThreadIds: ReadonlySet<string> | undefined,
  issues: RestoreAuthorityBlockingIssue[]
): ProjectedManagedAudience[] {
  const threadIds = new Set<string>();
  for (const statement of document.statements) {
    if (statement.state !== 'active') continue;
    for (const resource of statement.scope.resources) {
      if (
        resource.kind === 'container' &&
        resource.container.owner.kind === 'workspace' &&
        resource.container.owner.workspaceId === workspaceId &&
        resource.container.kind === 'thread'
      ) {
        threadIds.add(resource.container.id);
      }
    }
    for (const subject of statement.scope.subjects) {
      if (subject.kind === 'human' && !knownUsers.has(subject.id)) {
        issues.push({
          code: 'managed_audience_reference_invalid',
          message: `Captured Workspace Policy references unknown User ${subject.id}.`,
          workspaceId,
          subjectId: subject.id,
        });
      }
    }
  }
  const boundaries = selectThreadBoundaries(document, [...threadIds].sort());
  const audiences: ProjectedManagedAudience[] = [];
  for (const boundary of boundaries) {
    if (capturedThreadIds && !capturedThreadIds.has(boundary.id)) {
      issues.push({
        code: 'managed_audience_reference_invalid',
        message: `Captured Workspace Policy references missing Thread ${boundary.id}.`,
        workspaceId,
        resourceId: boundary.id,
      });
    }
    const allowedHumans = new Set<string>();
    const allowedAgents = new Set<string>();
    const prohibitedHumans = new Set<string>();
    for (const statement of boundary.statements) {
      if (statement.kind !== 'permission' || statement.state !== 'active') continue;
      for (const subject of statement.scope.subjects) {
        if (statement.effect === 'allow') {
          if (subject.kind === 'human') allowedHumans.add(subject.id);
          if (subject.kind === 'agent') allowedAgents.add(subject.id);
        } else if (statement.effect === 'prohibit' && subject.kind === 'human') {
          prohibitedHumans.add(subject.id);
        }
      }
    }
    audiences.push({
      threadId: boundary.id,
      managed: boundary.managed,
      allowedHumanIds: [...allowedHumans].sort(),
      allowedAgentIds: [...allowedAgents].sort(),
      prohibitedHumanIds: [...prohibitedHumans].sort(),
      statementIds: boundary.statements.map((s) => s.id),
    });
  }
  return audiences;
}

/**
 * Projects one Workspace restore's captured memberships, invitations, Workspace Policy and managed
 * audiences against current Server Users, current registry owner and Server Policy (P0, A-IDN-22,
 * A-POL-35).
 *
 * Used identically for read-only inspection (M1/P) and activation under M1's exclusion. Never
 * manufactures a membership, never restores an old owner, never silently intersects with later
 * memberships, and never revives an invitation proof.
 */
export function projectWorkspaceRestoreAuthority(
  input: WorkspaceRestoreAuthorityProjectionInput
): WorkspaceRestoreAuthorityProjection {
  const issues: RestoreAuthorityBlockingIssue[] = [];
  let hasUnknown = false;

  const normalizedOwnerId =
    input.currentRegistryOwnerUserId && input.currentRegistryOwnerUserId.trim().length > 0
      ? input.currentRegistryOwnerUserId
      : null;

  if (input.currentServerUsers === null) {
    hasUnknown = true;
    issues.push({
      code: 'server_users_unreadable',
      message: 'Current Server Users are unreadable; restored Workspace authority is unknown.',
      workspaceId: input.workspaceId,
    });
  }
  if (normalizedOwnerId === null) {
    hasUnknown = true;
    issues.push({
      code: 'registry_owner_unknown',
      message: 'Current Workspace registry owner is unknown; restore cannot be verified.',
      workspaceId: input.workspaceId,
    });
  }
  const serverPolicy = input.currentServerPolicy;
  const now = input.nowIso === undefined ? Date.now() : Date.parse(input.nowIso);
  let admitted: PolicyDocumentV1 | null = null;
  if (!serverPolicy || 'unreadable' in serverPolicy || !Number.isFinite(now)) {
    hasUnknown = true;
    issues.push({
      code: 'server_policy_unreadable',
      message: 'Current Server Policy is unreadable; restore authority cannot be verified.',
      workspaceId: input.workspaceId,
    });
  } else {
    admitted = indexAdmittedServerPolicy(serverPolicy);
    if (!admitted) {
      issues.push({
        code: 'server_policy_invalid',
        message: 'Current Server Policy is invalid.',
        workspaceId: input.workspaceId,
      });
    }
  }

  let parsedPolicy: PolicyDocumentV1 | null = null;
  if (input.capturedWorkspacePolicyReadable === false) {
    hasUnknown = true;
    issues.push({
      code: 'workspace_policy_invalid',
      message: 'Captured Workspace Policy is unreadable and blocks restore publication.',
      workspaceId: input.workspaceId,
    });
  } else {
    try {
      parsedPolicy = parseWorkspacePolicyDocument(input.workspaceId, input.capturedWorkspacePolicy);
    } catch {
      issues.push({
        code: 'workspace_policy_invalid',
        message: 'Captured Workspace Policy is invalid and blocks restore publication.',
        workspaceId: input.workspaceId,
      });
    }
  }

  const capturedMembers = input.captured.members as readonly MembershipRowWithIdentity[];
  const ownerRow = normalizedOwnerId
    ? capturedMembers.find((row) => row.user_id === normalizedOwnerId)
    : undefined;
  const ownerTransfer = {
    ownerUserId: normalizedOwnerId,
    presentAtCapture: ownerRow !== undefined,
    activeAtCapture: ownerRow?.status === 'active',
  };

  if (input.currentServerUsers && normalizedOwnerId) {
    const ownerUserStatus = input.currentServerUsers.get(normalizedOwnerId);
    if (ownerUserStatus !== 'active') {
      issues.push({
        code: 'owner_user_inactive_or_missing',
        message: 'Current Workspace registry owner is not an active Server User.',
        workspaceId: input.workspaceId,
        subjectId: normalizedOwnerId,
      });
    }
    if (!ownerTransfer.activeAtCapture) {
      issues.push({
        code: 'owner_not_active_at_capture',
        message:
          'Current Workspace registry owner was not an active member at capture; publication is blocked without manufacturing a membership.',
        workspaceId: input.workspaceId,
        subjectId: normalizedOwnerId,
      });
    }
  }

  // Evaluate a member's baseline access, not a particular session or an administrator override.
  const canRead = (row: WorkspaceMemberRowData): boolean => {
    if (
      row.status !== 'active' ||
      input.currentServerUsers?.get(row.user_id) !== 'active' ||
      !admitted
    )
      return false;
    return (
      evaluatePolicyKernel({
        facts: {
          userId: row.user_id,
          activeUser: true,
          administrator: false,
          credential: {
            kind: 'retained-author',
            current: true,
            workspaceBound: true,
            readOnly: false,
          },
        },
        target: {
          kind: 'workspace',
          workspaceId: input.workspaceId,
          active: true,
          membership: row.user_id === normalizedOwnerId ? 'owner' : 'member',
        },
        operation: 'workspace.read',
        mutating: false,
        serverPolicy: { document: admitted, now },
      }).effect === 'allow'
    );
  };
  const resultingMembers: ProjectedRestoredMember[] = [];
  const capturedActiveUserIds = new Set<string>();
  for (const row of capturedMembers) {
    const userStatus = input.currentServerUsers
      ? (input.currentServerUsers.get(row.user_id) ?? 'missing')
      : 'missing';
    if (input.currentServerUsers && row.status === 'active' && userStatus === 'missing') {
      issues.push({
        code: 'captured_member_user_missing',
        message: `Captured active member ${row.user_id} does not exist in current Server Users.`,
        workspaceId: input.workspaceId,
        subjectId: row.user_id,
      });
    }
    const effectiveAccess = canRead(row);
    if (effectiveAccess) capturedActiveUserIds.add(row.user_id);
    resultingMembers.push({
      userId: row.user_id,
      membershipId: row.membership_id ?? null,
      capturedStatus: row.status,
      currentServerUserStatus: userStatus,
      isRegistryOwner: row.user_id === input.currentRegistryOwnerUserId,
      effectiveAccess,
    });
  }

  const revokedPendingInvitationIds: string[] = [];
  for (const inv of input.captured.invitations) {
    if (inv.status === 'pending') {
      revokedPendingInvitationIds.push(inv.invitation_id);
    }
    if (input.currentServerUsers) {
      if (!input.currentServerUsers.has(inv.inviter_user_id)) {
        issues.push({
          code: 'captured_invitation_user_missing',
          message: `Captured invitation ${inv.invitation_id} references unknown inviter ${inv.inviter_user_id}.`,
          workspaceId: input.workspaceId,
          subjectId: inv.inviter_user_id,
          resourceId: inv.invitation_id,
        });
      }
      if (inv.invitee_user_id !== null && !input.currentServerUsers.has(inv.invitee_user_id)) {
        issues.push({
          code: 'captured_invitation_user_missing',
          message: `Captured invitation ${inv.invitation_id} references unknown invitee ${inv.invitee_user_id}.`,
          workspaceId: input.workspaceId,
          subjectId: inv.invitee_user_id,
          resourceId: inv.invitation_id,
        });
      }
    }
  }

  const managedAudiences =
    parsedPolicy && input.currentServerUsers
      ? projectManagedAudiences(
          input.workspaceId,
          parsedPolicy,
          input.currentServerUsers,
          input.capturedThreadIds,
          issues
        )
      : [];

  let accessDiff: WorkspaceRestoreAuthorityProjection['accessDiff'] = null;
  if (input.currentMembers && admitted && input.currentServerUsers) {
    const currentActive = new Set(input.currentMembers.filter(canRead).map((row) => row.user_id));
    const gainedUserIds = [...capturedActiveUserIds].filter((id) => !currentActive.has(id)).sort();
    const lostUserIds = [...currentActive].filter((id) => !capturedActiveUserIds.has(id)).sort();
    const retainedUserIds = [...capturedActiveUserIds].filter((id) => currentActive.has(id)).sort();
    accessDiff = { gainedUserIds, lostUserIds, retainedUserIds };
  }

  const status: WorkspaceRestoreAuthorityProjection['status'] =
    issues.length === 0 ? 'allowed' : hasUnknown ? 'unknown' : 'blocked';

  return {
    scope: 'workspace',
    workspaceId: input.workspaceId,
    status,
    blockingIssues: issues,
    ownerTransfer,
    resultingMembers,
    accessDiff,
    revokedPendingInvitationIds: revokedPendingInvitationIds.sort(),
    managedAudiences,
  };
}

/** Joined M1/M2 access projection matching M1 `WorkspaceRestoreAccessProjection` (`workspace-restore-evidence.ts`). */
export interface JoinedWorkspaceRestoreAccessProjection {
  readonly valid: boolean;
  /** Current registry owner User ID, or `null` when unknown/absent (never an empty string). */
  readonly ownerUserId: string | null;
  readonly ownerActiveInCapturedMembership: boolean;
  readonly ownerActiveOnServer: boolean;
  readonly capturedActiveMemberIds: readonly string[];
  readonly liveActiveMemberIds: readonly string[] | null;
  readonly resultingActiveMemberIds: readonly string[];
  readonly gainedMemberIds: readonly string[] | null;
  readonly lostMemberIds: readonly string[] | null;
  readonly droppedInactiveServerUserIds: readonly string[];
  readonly pendingInvitationCount: number;
  readonly policyChanged: boolean | 'unknown';
  readonly knowledgeMaskChange: {
    readonly capturedMaskPageIds: readonly string[];
    readonly liveMaskPageIds: readonly string[] | null;
    readonly lostLaterMaskPageIds: readonly string[] | null;
    readonly restoredMaskPageIds: readonly string[] | null;
  };
  readonly blockingIssues: readonly {
    readonly code:
      | 'owner_not_active_in_captured_membership'
      | 'owner_inactive_on_server'
      | 'access_reference_invalid';
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>> | undefined;
  }[];
  readonly authorityProjection: WorkspaceRestoreAuthorityProjection;
}

/**
 * Joins M2's single `projectWorkspaceRestoreAuthority` decision with M1's assembled live
 * comparison and Knowledge mask facts into M1's `WorkspaceRestoreAccessProjection` contract.
 * A null/unknown registry owner or unreadable Server Policy fails closed with `valid: false`
 * and an `access_reference_invalid` blocker.
 */
export function mapWorkspaceRestoreAuthorityToEvidence(input: {
  readonly authorityInput: WorkspaceRestoreAuthorityProjectionInput;
  readonly liveWorkspacePolicy?: { readonly readable: boolean; readonly raw: unknown } | undefined;
  readonly knowledgeMaskChange: JoinedWorkspaceRestoreAccessProjection['knowledgeMaskChange'];
}): JoinedWorkspaceRestoreAccessProjection {
  const projection = projectWorkspaceRestoreAuthority(input.authorityInput);
  const ownerUserId = projection.ownerTransfer.ownerUserId;
  const ownerActiveOnServer =
    ownerUserId !== null && input.authorityInput.currentServerUsers?.get(ownerUserId) === 'active';

  const capturedActiveMemberIds = projection.resultingMembers
    .filter((member) => member.capturedStatus === 'active')
    .map((member) => member.userId)
    .sort();
  const liveActiveMemberIds = input.authorityInput.currentMembers
    ? input.authorityInput.currentMembers
        .filter((member) => member.status === 'active')
        .map((member) => member.user_id)
        .sort()
    : null;
  const resultingActiveMemberIds = projection.resultingMembers
    .filter((member) => member.effectiveAccess)
    .map((member) => member.userId)
    .sort();
  const droppedInactiveServerUserIds = projection.resultingMembers
    .filter(
      (member) => member.capturedStatus === 'active' && member.currentServerUserStatus !== 'active'
    )
    .map((member) => member.userId)
    .sort();

  let policyChanged: boolean | 'unknown' = 'unknown';
  if (
    input.liveWorkspacePolicy?.readable &&
    !projection.blockingIssues.some((issue) => issue.code === 'workspace_policy_invalid')
  ) {
    try {
      const capturedDoc = parseWorkspacePolicyDocument(
        input.authorityInput.workspaceId,
        input.authorityInput.capturedWorkspacePolicy
      );
      const liveDoc = parseWorkspacePolicyDocument(
        input.authorityInput.workspaceId,
        input.liveWorkspacePolicy.raw
      );
      policyChanged = policyDigest(capturedDoc) !== policyDigest(liveDoc);
    } catch {
      policyChanged = 'unknown';
    }
  }

  const blockingIssues: JoinedWorkspaceRestoreAccessProjection['blockingIssues'] =
    projection.blockingIssues.map((issue) => {
      const code =
        issue.code === 'owner_not_active_at_capture'
          ? ('owner_not_active_in_captured_membership' as const)
          : issue.code === 'owner_user_inactive_or_missing'
            ? ('owner_inactive_on_server' as const)
            : ('access_reference_invalid' as const);
      return {
        code,
        message: issue.message,
        details: {
          authorityCode: issue.code,
          ...(issue.subjectId ? { subjectId: issue.subjectId } : {}),
          ...(issue.resourceId ? { resourceId: issue.resourceId } : {}),
        },
      };
    });

  return {
    valid: projection.status === 'allowed',
    ownerUserId,
    ownerActiveInCapturedMembership: projection.ownerTransfer.activeAtCapture,
    ownerActiveOnServer,
    capturedActiveMemberIds,
    liveActiveMemberIds,
    resultingActiveMemberIds,
    gainedMemberIds: projection.accessDiff?.gainedUserIds ?? null,
    lostMemberIds: projection.accessDiff?.lostUserIds ?? null,
    droppedInactiveServerUserIds,
    pendingInvitationCount: projection.revokedPendingInvitationIds.length,
    policyChanged,
    knowledgeMaskChange: input.knowledgeMaskChange,
    blockingIssues,
    authorityProjection: projection,
  };
}

/**
 * Enforces the exact same Workspace restore authority projection at activation under M1's
 * exclusion: blocks before modifying rows on any invalid or unknown issue, revokes all pending
 * invitation proofs (clearing `code_digest = NULL`), and keeps captured memberships intact.
 */
export function enforceWorkspaceRestoreAuthorityInTx(
  stagedTx: StorageWriteTx,
  input: Omit<WorkspaceRestoreAuthorityProjectionInput, 'captured'> & { readonly nowIso: string }
): WorkspaceRestoreAuthorityProjection {
  const captured = readWorkspaceMembershipForRestoreInTx(stagedTx, input.workspaceId);
  const projection = projectWorkspaceRestoreAuthority({ ...input, captured });
  if (projection.status !== 'allowed') {
    throw new RestoreAuthorityBlockedError(projection.blockingIssues);
  }
  revokePendingInvitationProofsInTx(stagedTx, input.workspaceId, input.nowIso);
  return projection;
}

/**
 * Projects whole-deployment restore authority (P0): returns captured Users, captured registry
 * owners, captured memberships/invitations and both Policies to capture, while verifying active
 * owner memberships, valid references, and outside-edge resets (sessions, codes, pending
 * invitation proofs, unproved access tokens, and Vault grants/shares).
 */
export function projectWholeDeploymentRestoreAuthority(
  input: WholeDeploymentRestoreAuthorityInput
): WholeDeploymentRestoreAuthorityProjection {
  const issues: RestoreAuthorityBlockingIssue[] = [];
  let hasUnknown = false;

  if (input.capturedUsers === null) {
    hasUnknown = true;
    issues.push({
      code: 'server_users_unreadable',
      message: 'Captured Server Users are unreadable; whole-deployment restore is unknown.',
    });
  }
  if (input.capturedServerPolicy === null) {
    hasUnknown = true;
    issues.push({
      code: 'server_policy_unreadable',
      message: 'Captured Server Policy is unreadable; whole-deployment restore is unknown.',
    });
  } else if ('invalid' in input.capturedServerPolicy) {
    issues.push({
      code: 'server_policy_invalid',
      message: `Captured Server Policy is invalid: ${input.capturedServerPolicy.invalid}`,
    });
  }

  const workspaces: WorkspaceRestoreAuthorityProjection[] = [];
  const revokedPendingInvitationIds: string[] = [];
  for (const ws of input.capturedWorkspaces) {
    const projected = projectWorkspaceRestoreAuthority({
      workspaceId: ws.workspaceId,
      captured: ws.captured,
      capturedWorkspacePolicy: ws.capturedWorkspacePolicy,
      currentServerUsers: input.capturedUsers,
      currentRegistryOwnerUserId: ws.capturedOwnerUserId,
      currentServerPolicy:
        input.capturedServerPolicy === null
          ? { unreadable: true }
          : 'invalid' in input.capturedServerPolicy
            ? { unreadable: true }
            : input.capturedServerPolicy,
      capturedThreadIds: ws.capturedThreadIds,
    });
    workspaces.push(projected);
    revokedPendingInvitationIds.push(...projected.revokedPendingInvitationIds);
    if (projected.status === 'unknown') hasUnknown = true;
    issues.push(...projected.blockingIssues);
  }

  const survivingAccessTokenIds = input.outsideEvidence.outsideComparisonReadable
    ? [...input.outsideEvidence.matchedAccessTokenIds].sort()
    : [];
  const revokedAccessTokenIds = input.outsideEvidence.outsideComparisonReadable
    ? [...input.outsideEvidence.unprovedAccessTokenIds].sort()
    : [
        ...input.outsideEvidence.matchedAccessTokenIds,
        ...input.outsideEvidence.unprovedAccessTokenIds,
      ].sort();

  const status: WholeDeploymentRestoreAuthorityProjection['status'] =
    issues.length === 0 ? 'allowed' : hasUnknown ? 'unknown' : 'blocked';

  return {
    scope: 'deployment',
    status,
    blockingIssues: issues,
    workspaces,
    outsideResets: {
      endAllSessions: true,
      endAllVerificationCodes: true,
      revokedPendingInvitationIds: revokedPendingInvitationIds.sort(),
      survivingAccessTokenIds,
      revokedAccessTokenIds,
      endAllVaultGrantsAndShares: true,
      outsideComparisonReadable: input.outsideEvidence.outsideComparisonReadable,
    },
  };
}

/**
 * Restores captured Workspace members and invitation records to the capture point (P0:
 * ENG-RESTORE-POINT-IN-TIME-1227, ENG-RESTORE-ACCESS-CHANNELS-1227, A-IDN-22, A-POL-35).
 *
 * Never intersects captured memberships with later live rows, never manufactures an owner
 * membership when the current registry owner was absent or removed at capture, and revokes every
 * pending invitation proof (`code_digest = NULL`) so no spent or pending bearer revives.
 */
function restoreCapturedPeople({ copy, ownerUserId, now, replaced }: WorkspaceRestore): void {
  const { workspaceId, tx } = copy;
  const ownerMember = tx.get<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
    workspaceId,
    ownerUserId
  );
  if (ownerMember?.status !== 'active') {
    throw new RestoreAuthorityBlockedError([
      {
        code: 'owner_not_active_at_capture',
        message:
          'Current Workspace registry owner was not an active member at capture; publication is blocked without manufacturing a membership.',
        workspaceId,
        subjectId: ownerUserId,
      },
    ]);
  }
  // A Channel key or personal share outside the copy belongs to one uninterrupted stay.
  const current = replaced?.isReadable(people.name) ? replaced.tx : null;
  for (const member of tx.all<MembershipRowWithIdentity>(
    'SELECT user_id, status, membership_id FROM workspace_members WHERE workspace_id = ?',
    workspaceId
  )) {
    if (
      member.status === 'active' &&
      member.membership_id &&
      current?.get(
        `SELECT 1 FROM workspace_members
         WHERE workspace_id = ? AND user_id = ? AND membership_id = ? AND status = 'active'`,
        workspaceId,
        member.user_id,
        member.membership_id
      )
    )
      continue;
    tx.run(
      'UPDATE workspace_members SET membership_id = lower(hex(randomblob(16))) WHERE workspace_id = ? AND user_id = ?',
      workspaceId,
      member.user_id
    );
  }
  revokePendingInvitationProofsInTx(tx, workspaceId, now);
}

/** Who belonged to the Workspace, and who was invited. */
const people: WorkspaceRecords = {
  name: 'members and invitations',
  tables: ['workspace_members', 'workspace_invitations'],
  paths: [],
  restore: restoreCapturedPeople,
  restoreWarning: () => null,
  verify: (copy) => {
    // Which member owns the Workspace is decided outside a copy.
    for (const row of copy.rows<WorkspaceMemberRowData>('workspace_members'))
      WorkspaceMemberSchema.parse(projectWorkspaceMemberRow(row, ''));
    for (const row of copy.rows<WorkspaceInvitationRowData>('workspace_invitations'))
      WorkspaceInvitationSchema.parse(projectWorkspaceInvitationRow(row, new Date()));
  },
  exports: {
    leftOut: {
      workspace_members: 'Access belongs to the accounts of this deployment.',
      workspace_invitations: 'An invitation is for an account of this deployment.',
    },
  },
};

export const membershipCopy: readonly WorkspaceRecords[] = [people];

/** Result counts from reconciling one Workspace's memberships and invitations on restore. */
export interface ReconcileWorkspaceMembershipOnRestoreResult {
  readonly removedWorkspaceMembers: number;
  readonly revokedWorkspaceInvitations: number;
}

/** Reads memberships and invitations of one Workspace from a read-only Workspace DB. */
export function readWorkspaceMembershipForRestoreInTx(
  tx: StorageReadTx,
  workspaceId: string
): RestoreWorkspaceMembershipSnapshot {
  const members = tx.all<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? ORDER BY user_id',
    workspaceId
  );
  const invitations = tx.all<WorkspaceInvitationRowData>(
    'SELECT * FROM workspace_invitations WHERE workspace_id = ? ORDER BY invitation_id',
    workspaceId
  );
  return { members, invitations };
}

/**
 * Reconciles one staged Workspace's memberships and invitations during whole-deployment restore
 * under P0: returns captured memberships to capture (no later-state intersection, no fabricated
 * owner membership), revokes all pending invitation proofs (`code_digest = NULL`) so no bearer or
 * invitation proof revives, and requires active captured owner membership for live Workspaces.
 */
export function reconcileWorkspaceMembershipOnRestoreInTx(
  stagedTx: StorageWriteTx,
  input:
    | {
        readonly mode: 'capture';
        readonly workspaceId: string;
        readonly ownerUserId: string;
        readonly activeUserIds: ReadonlySet<string>;
        readonly now: Date;
      }
    | {
        readonly mode: 'compare';
        readonly workspaceId: string;
        readonly replaced: RestoreWorkspaceMembershipSnapshot;
        readonly presentOwnerUserId: string;
        readonly activeUserIds: ReadonlySet<string>;
        readonly now: Date;
      }
    | {
        readonly mode: 'deleted';
        readonly workspaceId: string;
        readonly presentOwnerUserId: string;
        readonly activeUserIds: ReadonlySet<string>;
        readonly now: Date;
      }
    | {
        readonly mode: 'unreadable-backup-accepted';
        readonly workspaceId: string;
        readonly presentOwnerUserId: string | null;
        readonly activeUserIds: ReadonlySet<string> | null;
        readonly now: Date;
      }
): ReconcileWorkspaceMembershipOnRestoreResult {
  const nowIso = input.now.toISOString();
  let removedWorkspaceMembers = 0;

  // Never revive a pending invitation proof in any restore mode.
  const revokedWorkspaceInvitations = revokePendingInvitationProofsInTx(
    stagedTx,
    input.workspaceId,
    nowIso
  );

  if (input.mode === 'unreadable-backup-accepted') {
    return { removedWorkspaceMembers, revokedWorkspaceInvitations };
  }

  const stagedMembers = stagedTx.all<WorkspaceMemberRowData>(
    'SELECT * FROM workspace_members WHERE workspace_id = ? AND status = ?',
    input.workspaceId,
    'active'
  );

  if (input.mode === 'deleted') {
    const ownerActive = input.activeUserIds.has(input.presentOwnerUserId);
    for (const member of stagedMembers) {
      if (ownerActive && member.user_id === input.presentOwnerUserId) continue;
      stagedTx.run(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND user_id = ? AND status = 'active'`,
        nowIso,
        nowIso,
        input.workspaceId,
        member.user_id
      );
      removedWorkspaceMembers += 1;
    }
    return { removedWorkspaceMembers, revokedWorkspaceInvitations };
  }

  const ownerUserId = input.mode === 'capture' ? input.ownerUserId : input.presentOwnerUserId;
  const ownerMember = stagedMembers.find((member) => member.user_id === ownerUserId);
  if (!ownerMember || !input.activeUserIds.has(ownerUserId)) {
    throw new RestoreAuthorityBlockedError([
      {
        code: !ownerMember ? 'owner_not_active_at_capture' : 'owner_user_inactive_or_missing',
        message: !ownerMember
          ? 'Workspace owner was not an active member at capture; whole-deployment restore cannot manufacture membership.'
          : 'Workspace owner is not an active captured Server User.',
        workspaceId: input.workspaceId,
        subjectId: ownerUserId,
      },
    ]);
  }

  // A disabled Server account has no access. It does not change the captured membership.
  return { removedWorkspaceMembers, revokedWorkspaceInvitations };
}
