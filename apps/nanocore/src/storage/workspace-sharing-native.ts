import { isDeepStrictEqual } from 'node:util';
import { AuthorizedWorkspaceSummarySchema } from '@openkit/protocol/retained';
import { sql } from 'drizzle-orm';
import { recordServerAuditEvent } from '../audit-events.js';
import { type Actor, auditAuthenticationFromActor } from '../auth/identity-port.js';
import {
  currentAccessTokenActor,
  currentWorkspaceAuthority,
  DeploymentAdminRequiredError,
  evaluateProductAuthorization,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
  permitsNativeEntry,
  requireAdministratorOperation,
} from '../auth/operation-authorizer.js';
import { applyControlUserDisable } from '../auth/user-disable-native.js';
import {
  closeWorkspaceMembershipReaderHandle,
  readWorkspaceCommandReceiptInWorker,
  readWorkspaceMembershipSnapshotInWorker,
  reconcileRestoredWorkspaceMembershipInDb,
  registerWorkspaceMembershipNativeWorker,
  seedMovedWorkspaceMembershipInDb,
} from '../auth/workspace-membership-native.js';

registerWorkspaceMembershipNativeWorker();

import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  declineWorkspaceInvitation,
  getWorkspaceAccessRecoveryState,
  getWorkspaceInvitation,
  getWorkspaceInvitationByCodeDigest,
  getWorkspaceMember,
  getWorkspaceRegistryFact,
  leaveWorkspace,
  recoverWorkspaceAccess,
  redeemWorkspaceInvitation,
  removeWorkspaceMember,
  revokeWorkspaceInvitation,
  transferWorkspaceOwnership,
} from '../workspace-sharing.js';
import { commandRequestKey, getCommandRequestRecordFromDb } from './command-request-records.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { commandInputHash, presentControlFacts } from './control-store-input.js';
import type { CoreDb } from './db.js';
import { openWorkspaceGenerationSqliteForWorker, readWorkspaceLifecycle } from './db.js';
import { recordControlCommandRequestRecordInDb } from './receipt-table-writes.js';
import { accessDenied, applyControlWorkspaceRetirement } from './workspace-lifecycle-receipts.js';
import { quickChatWorkspaceIdForUser } from './workspace-owner-records.js';
import {
  type ControlCoreSharing,
  type ControlCoreSharingResult,
  ControlCoreSharingSchema,
} from './workspace-sharing-codecs.js';

type WorkspaceOnlySharing = Extract<
  ControlCoreSharing,
  {
    command:
      | 'workspace.invitation.create'
      | 'workspace.invitation.accept'
      | 'workspace.invitation.decline'
      | 'workspace.invitation.revoke'
      | 'workspace.invitation.redeem'
      | 'workspace.member.remove'
      | 'workspace.leave';
  }
>;

/** Workspace-only sharing mutations store their idempotency receipt exclusively in Workspace DB. */
function isWorkspaceOnlySharingCommand(command: ControlCoreSharing['command']): boolean {
  return (
    command === 'workspace.invitation.create' ||
    command === 'workspace.invitation.accept' ||
    command === 'workspace.invitation.decline' ||
    command === 'workspace.invitation.revoke' ||
    command === 'workspace.invitation.redeem' ||
    command === 'workspace.member.remove' ||
    command === 'workspace.leave'
  );
}

/** Derives the Workspace-owned receipt scope for Workspace DB idempotency_requests rows. */
function workspaceSharingReceiptScope(
  workspaceId: string,
  actorId: string,
  input: WorkspaceOnlySharing | Extract<ControlCoreSharing, { command: 'workspace.access.recover' }>
): Record<string, string> {
  return {
    workspaceId,
    actorId,
    ...('invitationId' in input ? { targetInvitationId: input.invitationId } : {}),
    ...(input.command === 'workspace.invitation.redeem' ? { codeDigest: input.codeDigest } : {}),
    ...('memberUserId' in input ? { targetUserId: input.memberUserId } : {}),
  };
}

/** Builds the Workspace-owned receipt payload stored inside the Workspace database. */
function buildWorkspaceSharingReceipt(
  workspaceId: string,
  actorId: string,
  input: WorkspaceOnlySharing | Extract<ControlCoreSharing, { command: 'workspace.access.recover' }>
) {
  const scope = workspaceSharingReceiptScope(workspaceId, actorId, input);
  return {
    key: commandRequestKey(input.command, input.receipt.requestId, scope),
    command: input.receipt.command,
    requestId: input.receipt.requestId,
    scopeJson: JSON.stringify(scope),
    inputHash: input.receipt.inputHash,
    responseKind: input.receipt.responseKind,
    createdAt: input.receipt.createdAt,
    expiresAt: input.receipt.expiresAt,
  };
}

function readPriorWorkspaceSharingReceipt(
  db: CoreDb,
  input: WorkspaceOnlySharing | Extract<ControlCoreSharing, { command: 'workspace.access.recover' }>
): {
  readonly workspaceId: string;
  readonly command: string;
  readonly requestId: string;
  readonly scope: Record<string, string>;
  readonly inputHash: string;
  readonly response: { readonly kind: string; readonly id: string };
  readonly responseJson: string | null;
} | null {
  const targetWorkspaceId =
    input.command === 'workspace.invitation.redeem'
      ? (input.workspaceId ?? getWorkspaceInvitationByCodeDigest(db, input.codeDigest)?.workspaceId)
      : 'workspaceId' in input
        ? input.workspaceId
        : getWorkspaceInvitation(db, input.invitationId)?.workspaceId;
  if (!targetWorkspaceId) return null;
  const lifecycle = readWorkspaceLifecycle(db.sqlite, targetWorkspaceId);
  if (!lifecycle || lifecycle.generation === null) return null;
  const expectedWorkspaceScope = workspaceSharingReceiptScope(
    targetWorkspaceId,
    input.actor.userId,
    input
  );
  const key = commandRequestKey(input.command, input.receipt.requestId, expectedWorkspaceScope);
  const row = readWorkspaceCommandReceiptInWorker(
    db.dataRoot,
    targetWorkspaceId,
    lifecycle.generation,
    key,
    input.receipt.createdAt
  );
  if (!row) return null;
  return {
    workspaceId: targetWorkspaceId,
    command: row.command_name,
    requestId: row.request_id,
    scope: JSON.parse(row.scope_json) as Record<string, string>,
    inputHash: row.input_hash,
    response: { kind: row.response_kind, id: row.response_id ?? '' },
    responseJson: row.response_json,
  };
}

/** The existing non-enumerating Core authorization refusal. */
function denied(): never {
  throw accessDenied();
}
/** A missing original effect/receipt is never reconstructed. */
function recovery(): never {
  throw new OperationError(
    'recovery_required',
    'The command outcome cannot be proven from its current durable owners.',
    409
  );
}
/** Projects only live Core relation facts; the Workspace content snapshot supplies no authority. */
function summary(
  db: CoreDb,
  input: Extract<ControlCoreSharing, { command: 'workspace.ownership.transfer' }>
) {
  const registry = getWorkspaceRegistryFact(db, input.workspaceId);
  if (!registry) return denied();
  const member = getWorkspaceMember(db, input.workspaceId, input.actor.userId);
  return AuthorizedWorkspaceSummarySchema.parse({
    workspace: input.workspace,
    ownerUserId: registry.ownerUserId,
    registryRevision: registry.registryRevision,
    isOwner: registry.ownerUserId === input.actor.userId,
    membershipRevision: member?.revision ?? null,
    membershipStatus: member?.status ?? null,
    accessCause: isCurrentDeploymentAdministrator(db, presentControlFacts(input.actor))
      ? 'administrator'
      : 'membership',
  });
}
/** Maps exactly the existing closed domain refusals, including their typed current-record details. */
function domainFailure(
  result:
    | ReturnType<typeof createWorkspaceInvitation>
    | ReturnType<typeof acceptWorkspaceInvitation>
    | ReturnType<typeof removeWorkspaceMember>
    | ReturnType<typeof recoverWorkspaceAccess>
): never {
  switch (result.kind) {
    case 'workspace_access_denied':
      return denied();
    case 'invitee_unavailable':
      throw new OperationError('invitee_unavailable', 'The invitation target is unavailable.', 404);
    case 'owner_transfer_required':
      throw new OperationError(
        'owner_transfer_required',
        'Workspace ownership must be transferred first.',
        409
      );
    case 'invitation_not_pending':
      throw new OperationError(
        'invitation_not_pending',
        'Workspace invitation is not pending.',
        409,
        { details: { current: result.invitation } }
      );
    case 'revision_conflict':
      if ('invitation' in result)
        throw new OperationError(
          'revision_conflict',
          'Workspace invitation revision conflict.',
          409,
          { details: { current: result.invitation, resource: 'invitation' } }
        );
      if ('member' in result)
        throw new OperationError(
          'revision_conflict',
          'Workspace membership revision conflict.',
          409,
          { details: { current: result.member, resource: 'membership' } }
        );
      throw new OperationError('revision_conflict', 'Workspace recovery revision conflict.', 409, {
        details: { current: result.recovery, resource: 'workspace_recovery' },
      });
    default:
      throw new Error('Unexpected successful Workspace sharing result.');
  }
}
function hasSharingAudit(
  db: CoreDb,
  action: string,
  actorId: string,
  requestId: string,
  resource?: string,
  workspaceId?: string
): boolean {
  const predicates = [
    sql`request_id = ${requestId}`,
    sql`action = ${action}`,
    sql`outcome = 'succeeded'`,
    sql`((json_extract(actor_json, '$.kind') = 'user' AND json_extract(actor_json, '$.id') = ${actorId}) OR (json_extract(actor_json, '$.kind') = 'integration' AND json_extract(actor_json, '$.responsibleUserId') = ${actorId}))`,
  ];
  if (resource) predicates.push(sql`resource = ${resource}`);
  if (workspaceId) predicates.push(sql`workspace_id = ${workspaceId}`);
  return (
    db.db.get(sql`SELECT 1 FROM audit_events WHERE ${sql.join(predicates, sql` AND `)} LIMIT 1`) !==
    undefined
  );
}

/** Refuses an effect-owned Audit without its original receipt. */
function requireNoAudit(...input: Parameters<typeof hasSharingAudit>): void {
  if (hasSharingAudit(...input))
    throw new OperationError(
      'recovery_required',
      'The command effect exists without its matching receipt.',
      409
    );
}
/** Existing Audit owner, joined only to this family's exact native command savepoint. */
function audit(
  db: CoreDb,
  input: {
    action: string;
    actorId: string;
    requester?: Actor;
    requestId: string;
    resource: string;
    resourceRevision: number;
    summary: string;
    workspaceId: string;
    subjectId?: string;
    now?: Date;
  }
): void {
  const requester = input.requester;
  recordServerAuditEvent({
    coreDb: db,
    action: input.action,
    actor:
      requester?.kind === 'token'
        ? currentAccessTokenActor(db, requester)
        : { kind: 'user', id: input.actorId },
    ...(requester?.kind === 'token'
      ? { authentication: auditAuthenticationFromActor(requester) }
      : {}),
    category: 'command',
    outcome: 'succeeded',
    requestId: input.requestId,
    resource: input.resource,
    resourceRevision: input.resourceRevision,
    summary: input.summary,
    workspaceId: input.workspaceId,
    ...(input.now && { now: input.now }),
    ...(input.subjectId && input.subjectId !== input.actorId
      ? { subject: { kind: 'user' as const, id: input.subjectId } }
      : {}),
  });
}

const sharingAuditSummaries: Record<WorkspaceOnlySharing['command'], string> = {
  'workspace.invitation.create': 'Workspace invitation created.',
  'workspace.invitation.accept': 'Workspace invitation accepted.',
  'workspace.invitation.decline': 'Workspace invitation declined.',
  'workspace.invitation.revoke': 'Workspace invitation revoked.',
  'workspace.invitation.redeem': 'Workspace invitation link redeemed.',
  'workspace.member.remove': 'Workspace member removed.',
  'workspace.leave': 'Workspace member left.',
};

/** Completes the original Core Audit from the committed Workspace effect and request. */
function settleSharingAudit(
  db: CoreDb,
  input: WorkspaceOnlySharing,
  result: ControlCoreSharingResult
) {
  if (result.kind !== 'invitation' && result.kind !== 'member') return recovery();
  const action = input.command;
  const { requestId, createdAt } = input.receipt;
  const { userId: actorId } = input.actor;
  const { workspaceId } = result.value;
  const resource =
    result.kind === 'invitation'
      ? `workspace-invitation:${result.value.invitationId}`
      : `workspace-member:${workspaceId}:${result.value.userId}`;
  if (hasSharingAudit(db, action, actorId, requestId, resource, workspaceId)) return;
  const resourceRevision =
    'expectedRevision' in input.request
      ? input.request.expectedRevision + 1
      : action === 'workspace.invitation.redeem'
        ? result.value.revision
        : 1;
  if (result.value.revision < resourceRevision) return recovery();
  const subjectId =
    result.kind === 'member'
      ? result.value.userId
      : action === 'workspace.invitation.create' || action === 'workspace.invitation.revoke'
        ? (result.value.inviteeUserId ?? undefined)
        : undefined;
  audit(db, {
    action,
    actorId,
    requester: presentControlFacts(input.actor),
    requestId,
    resource,
    resourceRevision,
    workspaceId,
    ...(subjectId && { subjectId }),
    summary: sharingAuditSummaries[action],
    now: new Date(createdAt),
  });
}

/** Selects the retained result without producing another Workspace effect. */
function replay(
  db: CoreDb,
  input: Exclude<
    ControlCoreSharing,
    {
      command:
        | 'user.disable'
        | 'workspace.retire-quarantined'
        | 'workspace.membership.reconcile-restore'
        | 'workspace.membership.seed-move';
    }
  >,
  id: string
): ControlCoreSharingResult {
  switch (input.command) {
    case 'workspace.invitation.create':
    case 'workspace.invitation.accept':
    case 'workspace.invitation.decline':
    case 'workspace.invitation.revoke':
    case 'workspace.invitation.redeem': {
      const invitation = getWorkspaceInvitation(db, id);
      if (!invitation) return recovery();
      if (
        ('invitationId' in input && invitation.invitationId !== input.invitationId) ||
        ('workspaceId' in input &&
          input.workspaceId !== undefined &&
          invitation.workspaceId !== input.workspaceId)
      )
        return recovery();
      return {
        kind: 'invitation',
        value: invitation,
        ...(input.command === 'workspace.invitation.create' ? { replayed: true } : {}),
      };
    }
    case 'workspace.member.remove':
    case 'workspace.leave': {
      if (id !== input.memberUserId) return recovery();
      const member = getWorkspaceMember(db, input.workspaceId, id);
      if (!member) return recovery();
      return { kind: 'member', value: member };
    }
    case 'workspace.ownership.transfer':
      if (id !== input.workspaceId) return recovery();
      return { kind: 'workspace', value: summary(db, input) };
    case 'workspace.access.recover': {
      if (id !== input.workspaceId) return recovery();
      const current = getWorkspaceAccessRecoveryState(db, input.workspaceId, input.actor.userId);
      if (!current) return recovery();
      return { kind: 'recovery', value: current };
    }
  }
}
/** Commits one complete public sharing mutation, required Audit and original receipt on the owning Core savepoint. */
export function applyControlCoreSharing(
  db: CoreDb,
  value: ControlCoreSharing
): ControlCoreSharingResult {
  const input = ControlCoreSharingSchema.parse(value);
  assertControlProductWriter(db.sqlite);
  if (input.command === 'workspace.membership.reconcile-restore') {
    const lifecycle = readWorkspaceLifecycle(db.sqlite, input.targetWorkspaceId);
    if (lifecycle?.state !== 'restoring' || lifecycle.generation === null)
      throw new ControlProductPreconditionError();
    closeWorkspaceMembershipReaderHandle(db.dataRoot, input.targetWorkspaceId);
    const predecessor = readWorkspaceMembershipSnapshotInWorker(
      db.dataRoot,
      input.targetWorkspaceId,
      lifecycle.generation
    );
    if (
      !predecessor?.members.some(
        (member) => member.user_id === lifecycle.ownerId && member.status === 'active'
      )
    ) {
      closeWorkspaceMembershipReaderHandle(db.dataRoot, input.targetWorkspaceId);
      throw new ControlProductPreconditionError();
    }
    let candidateSqlite: ReturnType<typeof openWorkspaceGenerationSqliteForWorker> | undefined;
    try {
      candidateSqlite = openWorkspaceGenerationSqliteForWorker(input.candidateDbPath, {
        readonly: false,
        busyTimeoutMs: 5000,
      });
      reconcileRestoredWorkspaceMembershipInDb(candidateSqlite, {
        workspaceId: input.targetWorkspaceId,
        ownerUserId: lifecycle.ownerId,
        dataRoot: db.dataRoot,
        predecessorGeneration: lifecycle.generation,
        predecessorMembers: predecessor.members,
        predecessorInvitations: predecessor.invitations,
        nowIso: input.nowIso,
      });
      if (candidateSqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete')
        throw new ControlProductPreconditionError();
    } finally {
      closeWorkspaceMembershipReaderHandle(db.dataRoot, input.targetWorkspaceId);
      candidateSqlite?.close();
    }
    return { kind: 'membership-reconciled' };
  }
  if (input.command === 'workspace.membership.seed-move') {
    const candidateSqlite = openWorkspaceGenerationSqliteForWorker(input.candidateDbPath, {
      readonly: false,
      busyTimeoutMs: 5000,
    });
    try {
      seedMovedWorkspaceMembershipInDb(candidateSqlite, {
        workspaceId: input.targetWorkspaceId,
        targetOwnerId: input.targetOwnerId,
        targetMemberUserIds: input.targetMemberUserIds,
        nowIso: input.nowIso,
      });
      if (candidateSqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete')
        throw new ControlProductPreconditionError();
    } finally {
      candidateSqlite.close();
    }
    return { kind: 'membership-reconciled' };
  }
  if (input.command === 'user.disable') return applyControlUserDisable(db, input);
  if (input.command === 'workspace.retire-quarantined')
    return {
      kind: 'retirement',
      value: applyControlWorkspaceRetirement(db, presentControlFacts(input.actor), input.request, {
        recordControlCommandRequestRecordInDb,
      }),
    };
  const { receipt, request, command } = input;
  const actor = presentControlFacts(input.actor);
  const actorId = actor.userId;
  const operation = {
    'workspace.invitation.create': 'workspace.invitation-create',
    'workspace.invitation.accept': 'workspace.my-invitation-accept',
    'workspace.invitation.decline': 'workspace.my-invitation-decline',
    'workspace.invitation.revoke': 'workspace.invitation-revoke',
    'workspace.invitation.redeem': 'workspace.invitation-redeem',
    'workspace.member.remove': 'workspace.member-remove',
    'workspace.ownership.transfer': 'workspace.ownership-transfer',
    'workspace.access.recover': 'workspace.access-recover',
    'workspace.leave': 'workspace.leave',
  } as const;
  if (!permitsNativeEntry(db, actor, operation[command])) return denied();
  if (
    input.command === 'workspace.invitation.create' &&
    input.request.inviteeUserId &&
    !isCurrentDeploymentAdministrator(db, actor)
  )
    return denied();
  const expectedKind = command.startsWith('workspace.invitation.')
    ? 'workspace_invitation'
    : command === 'workspace.ownership.transfer'
      ? 'workspace'
      : command === 'workspace.access.recover'
        ? 'workspace_recovery'
        : 'workspace_member';
  const expectedScope: Record<string, string> = {
    coreId: 'server',
    actorId,
    ...('workspaceId' in input && input.workspaceId
      ? { targetWorkspaceId: input.workspaceId }
      : {}),
    ...('invitationId' in input ? { targetInvitationId: input.invitationId } : {}),
    ...(input.command === 'workspace.invitation.redeem' ? { codeDigest: input.codeDigest } : {}),
    ...('memberUserId' in input ? { targetUserId: input.memberUserId } : {}),
  };
  if (
    receipt.command !== command ||
    receipt.requestId !== request.requestId ||
    receipt.responseKind !== expectedKind ||
    !isDeepStrictEqual(receipt.scope, expectedScope) ||
    receipt.key !== commandRequestKey(command, receipt.requestId, expectedScope) ||
    receipt.inputHash !== commandInputHash(request) ||
    receipt.expiresAt <= receipt.createdAt ||
    ('workspace' in input && input.workspace.id !== input.workspaceId)
  )
    throw new ControlProductPreconditionError();
  const prior = isWorkspaceOnlySharingCommand(command)
    ? readPriorWorkspaceSharingReceipt(db, input as WorkspaceOnlySharing)
    : getCommandRequestRecordFromDb(db, receipt.key, receipt.createdAt);
  // The public admission may precede other queued Core commands; use current native facts again.
  if (command === 'workspace.access.recover') {
    try {
      requireAdministratorOperation(db, actor, 'deployment.recover');
    } catch (error) {
      if (!(error instanceof DeploymentAdminRequiredError)) throw error;
      throw new OperationError(
        'deployment_admin_required',
        'Current deployment administrator authority is required.',
        403,
        { cause: error }
      );
    }
  } else if (
    command === 'workspace.invitation.accept' ||
    command === 'workspace.invitation.decline'
  ) {
    if (
      evaluateProductAuthorization(
        db,
        actor,
        { kind: 'invitation', invitationId: input.invitationId },
        'invitation.respond',
        true
      ).effect !== 'allow'
    )
      return denied();
  } else if (command === 'workspace.invitation.redeem') {
    if (
      evaluateProductAuthorization(db, actor, { kind: 'user' }, 'invitation.respond', true)
        .effect !== 'allow'
    )
      return denied();
  } else if (command === 'workspace.leave') {
    const exactRemoved =
      prior?.response.kind === 'workspace_member' &&
      prior.response.id === actorId &&
      input.memberUserId === actorId &&
      getWorkspaceMember(db, input.workspaceId, actorId)?.status === 'removed';
    if (
      input.memberUserId !== actorId ||
      (!exactRemoved &&
        !isWorkspaceOperationAuthorized(db, actor, input.workspaceId, {
          mutating: true,
          policyOperation: 'workspace.leave',
        }))
    )
      return denied();
  } else if (
    evaluateProductAuthorization(
      db,
      actor,
      { kind: 'workspace', workspaceId: input.workspaceId },
      'membership.manage',
      true
    ).effect !== 'allow'
  )
    return denied();
  if (prior) {
    if (prior.inputHash !== receipt.inputHash) throw new IdempotencyKeyConflictError();
    const expectedPriorScope =
      isWorkspaceOnlySharingCommand(command) && 'workspaceId' in prior
        ? workspaceSharingReceiptScope(prior.workspaceId, actorId, input as WorkspaceOnlySharing)
        : expectedScope;
    if (
      prior.command !== command ||
      prior.requestId !== receipt.requestId ||
      !isDeepStrictEqual(prior.scope, expectedPriorScope) ||
      prior.response.kind !== expectedKind
    )
      return recovery();
    const result = replay(db, input, prior.response.id);
    if (isWorkspaceOnlySharingCommand(command))
      settleSharingAudit(db, input as WorkspaceOnlySharing, result);
    return result;
  }
  if (
    input.command === 'workspace.invitation.create' ||
    input.command === 'workspace.ownership.transfer' ||
    input.command === 'workspace.access.recover'
  ) {
    const registry = getWorkspaceRegistryFact(db, input.workspaceId);
    if (
      registry &&
      input.workspaceId === quickChatWorkspaceIdForUser(registry.ownerUserId, db.dataRoot)
    )
      throw new OperationError(
        'quick_chat_not_shareable',
        'Personal Workspaces cannot be shared.',
        409
      );
  }
  const authorization = (workspaceId: string) =>
    evaluateProductAuthorization(
      db,
      actor,
      { kind: 'workspace', workspaceId },
      'membership.manage',
      true
    );
  const workspaceReceiptFor = (
    workspaceId: string,
    workspaceInput:
      | WorkspaceOnlySharing
      | Extract<ControlCoreSharing, { command: 'workspace.access.recover' }>
  ) => buildWorkspaceSharingReceipt(workspaceId, actorId, workspaceInput);
  let result: Exclude<
    ControlCoreSharingResult,
    { kind: 'user' | 'retirement' | 'membership-reconciled' }
  >;
  switch (command) {
    case 'workspace.invitation.create': {
      requireNoAudit(db, command, actorId, request.requestId, undefined, input.workspaceId);
      const linkMode =
        input.request.delivery === 'link' ||
        (!input.request.inviteeEmail && !input.request.inviteeUserId);
      if (linkMode && !input.codeDigest) throw new ControlProductPreconditionError();
      let expiresAt: Date | undefined;
      if (input.request.expiresAt !== undefined) {
        const parsed = Date.parse(input.request.expiresAt);
        const nowMs = Date.now();
        if (
          !Number.isFinite(parsed) ||
          parsed <= nowMs ||
          parsed > nowMs + 7 * 24 * 60 * 60 * 1000
        ) {
          throw new OperationError(
            'invalid_request',
            'Invitation expiry must be in the future and within seven days.',
            400
          );
        }
        expiresAt = new Date(parsed);
      }
      const created = createWorkspaceInvitation({
        coreDb: db,
        inviterUserId: actorId,
        authorization: authorization(input.workspaceId),
        workspaceId: input.workspaceId,
        ...(input.codeDigest ? { codeDigest: input.codeDigest } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(input.request.inviteeUserId
          ? { inviteeUserId: input.request.inviteeUserId }
          : input.request.inviteeEmail
            ? { inviteeEmail: input.request.inviteeEmail }
            : { linkOnly: true as const }),
        workspaceReceipt: workspaceReceiptFor(input.workspaceId, input),
      });
      if (created.kind !== 'created') return domainFailure(created);
      const invitation = created.invitation;
      result = {
        kind: 'invitation',
        value: invitation,
        ...(created.replayed ? { replayed: true } : {}),
      };
      break;
    }
    case 'workspace.invitation.redeem': {
      const current = getWorkspaceInvitationByCodeDigest(db, input.codeDigest, input.workspaceId);
      if (!current) return denied();
      if (input.workspaceId && current.workspaceId !== input.workspaceId) return denied();
      const registry = getWorkspaceRegistryFact(db, current.workspaceId);
      if (
        !registry ||
        current.workspaceId === quickChatWorkspaceIdForUser(registry.ownerUserId, db.dataRoot)
      )
        return denied();
      requireNoAudit(
        db,
        command,
        actorId,
        request.requestId,
        `workspace-invitation:${current.invitationId}`,
        current.workspaceId
      );
      if (
        !currentWorkspaceAuthority(
          db,
          current.workspaceId,
          { kind: 'user', id: current.inviterUserId },
          'membership.manage',
          true,
          undefined,
          { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
        )
      )
        return denied();
      const transitioned = redeemWorkspaceInvitation({
        coreDb: db,
        workspaceId: current.workspaceId,
        codeDigest: input.codeDigest,
        callerUserId: actorId,
        workspaceReceipt: workspaceReceiptFor(current.workspaceId, input),
      });
      if (transitioned.kind !== 'accepted') return domainFailure(transitioned);
      result = { kind: 'invitation', value: transitioned.invitation };
      break;
    }
    case 'workspace.invitation.accept':
    case 'workspace.invitation.decline':
    case 'workspace.invitation.revoke': {
      requireNoAudit(
        db,
        command,
        actorId,
        request.requestId,
        `workspace-invitation:${input.invitationId}`
      );
      const current = getWorkspaceInvitation(db, input.invitationId);
      if (!current) return denied();
      if (command === 'workspace.invitation.revoke' && current.workspaceId !== input.workspaceId)
        return denied();
      if (
        command !== 'workspace.invitation.revoke' &&
        evaluateProductAuthorization(
          db,
          actor,
          { kind: 'invitation', invitationId: input.invitationId },
          'invitation.respond',
          true
        ).effect !== 'allow'
      )
        return denied();
      let transitioned: ReturnType<typeof acceptWorkspaceInvitation>;
      if (command === 'workspace.invitation.accept') {
        if (!current.inviteeUserId) return denied();
        if (
          !currentWorkspaceAuthority(
            db,
            current.workspaceId,
            { kind: 'user', id: current.inviterUserId },
            'membership.manage',
            true,
            undefined,
            { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
          )
        )
          return denied();
        transitioned = acceptWorkspaceInvitation({
          coreDb: db,
          invitationId: input.invitationId,
          workspaceId: current.workspaceId,
          inviteeUserId: current.inviteeUserId,
          expectedRevision: input.request.expectedRevision,
          workspaceReceipt: workspaceReceiptFor(current.workspaceId, input),
        });
      } else if (command === 'workspace.invitation.decline') {
        if (!current.inviteeUserId) return denied();
        transitioned = declineWorkspaceInvitation({
          coreDb: db,
          invitationId: input.invitationId,
          workspaceId: current.workspaceId,
          inviteeUserId: current.inviteeUserId,
          expectedRevision: input.request.expectedRevision,
          workspaceReceipt: workspaceReceiptFor(current.workspaceId, input),
        });
      } else
        transitioned = revokeWorkspaceInvitation({
          coreDb: db,
          invitationId: input.invitationId,
          workspaceId: input.workspaceId,
          actorUserId: actorId,
          authorization: authorization(input.workspaceId),
          expectedRevision: input.request.expectedRevision,
          workspaceReceipt: workspaceReceiptFor(input.workspaceId, input),
        });
      if (
        transitioned.kind !== 'accepted' &&
        transitioned.kind !== 'declined' &&
        transitioned.kind !== 'revoked'
      )
        return domainFailure(transitioned);
      const invitation = transitioned.invitation;
      result = { kind: 'invitation', value: invitation };
      break;
    }
    case 'workspace.member.remove':
    case 'workspace.leave': {
      requireNoAudit(
        db,
        command,
        actorId,
        request.requestId,
        `workspace-member:${input.workspaceId}:${input.memberUserId}`
      );
      if (
        command === 'workspace.leave' &&
        (input.memberUserId !== actorId ||
          !isWorkspaceOperationAuthorized(db, actor, input.workspaceId, {
            mutating: true,
            policyOperation: 'workspace.leave',
          }))
      )
        return denied();
      const changed =
        command === 'workspace.leave'
          ? leaveWorkspace({
              coreDb: db,
              workspaceId: input.workspaceId,
              memberUserId: input.memberUserId,
              expectedRevision: input.request.expectedRevision,
              workspaceReceipt: workspaceReceiptFor(input.workspaceId, input),
            })
          : removeWorkspaceMember({
              coreDb: db,
              workspaceId: input.workspaceId,
              memberUserId: input.memberUserId,
              actorUserId: actorId,
              authorization: authorization(input.workspaceId),
              expectedRevision: input.request.expectedRevision,
              workspaceReceipt: workspaceReceiptFor(input.workspaceId, input),
            });
      if (changed.kind !== 'removed') return domainFailure(changed);
      result = { kind: 'member', value: changed.member };
      break;
    }
    case 'workspace.ownership.transfer': {
      requireNoAudit(db, command, actorId, request.requestId, undefined, input.workspaceId);
      const changed = transferWorkspaceOwnership({
        coreDb: db,
        workspaceId: input.workspaceId,
        actorUserId: actorId,
        authorization: authorization(input.workspaceId),
        targetUserId: input.request.targetUserId,
        expectedRegistryRevision: input.request.expectedRegistryRevision,
      });
      if (changed.kind === 'revision_conflict')
        throw new OperationError('revision_conflict', 'Workspace revision conflict.', 409, {
          details: { current: summary(db, input), resource: 'workspace' },
        });
      if (changed.kind !== 'transferred' && changed.kind !== 'unchanged') return denied();
      if (changed.kind === 'transferred')
        audit(db, {
          action: command,
          actorId,
          requestId: request.requestId,
          resource: `workspace:${input.workspaceId}`,
          resourceRevision: changed.registry.registryRevision,
          subjectId: input.request.targetUserId,
          summary: 'Workspace ownership transferred.',
          workspaceId: input.workspaceId,
        });
      result = { kind: 'workspace', value: summary(db, input) };
      break;
    }
    case 'workspace.access.recover': {
      try {
        requireAdministratorOperation(db, actor, 'deployment.recover');
      } catch (error) {
        if (!(error instanceof DeploymentAdminRequiredError)) throw error;
        throw new OperationError(
          'deployment_admin_required',
          'Current deployment administrator authority is required.',
          403,
          { cause: error }
        );
      }
      const action = `workspace.access.recover.${input.request.action}`;
      requireNoAudit(db, action, actorId, request.requestId, `workspace:${input.workspaceId}`);
      const formerOwnerUserId = getWorkspaceAccessRecoveryState(
        db,
        input.workspaceId,
        actorId
      )?.ownerUserId;
      const stage = readPriorWorkspaceSharingReceipt(db, input);
      if (stage && stage.inputHash !== receipt.inputHash) throw new IdempotencyKeyConflictError();
      if (stage) {
        const member = getWorkspaceMember(db, input.workspaceId, actorId);
        if (
          stage.command !== command ||
          stage.requestId !== receipt.requestId ||
          !isDeepStrictEqual(
            stage.scope,
            workspaceSharingReceiptScope(input.workspaceId, actorId, input)
          ) ||
          stage.response.kind !== 'workspace_recovery_admission' ||
          stage.response.id !== actorId ||
          member?.status !== 'active' ||
          stage.responseJson !== JSON.stringify({ revision: member.revision })
        )
          return recovery();
      }
      const changed = recoverWorkspaceAccess({
        coreDb: db,
        workspaceId: input.workspaceId,
        administratorUserId: actorId,
        action: input.request.action,
        expectedRegistryRevision: input.request.expectedRegistryRevision,
        workspaceReceipt: workspaceReceiptFor(input.workspaceId, input),
        membershipAdmitted: stage !== null,
      });
      if (changed.kind !== 'recovered' && changed.kind !== 'unchanged')
        return domainFailure(changed);
      if (changed.kind === 'recovered')
        audit(db, {
          action,
          actorId,
          requestId: request.requestId,
          resource: `workspace:${input.workspaceId}`,
          resourceRevision: changed.recovery.registryRevision,
          ...(input.request.action === 'transfer-ownership-to-self' &&
          formerOwnerUserId &&
          formerOwnerUserId !== actorId
            ? { subjectId: formerOwnerUserId }
            : {}),
          summary: 'Workspace access recovered.',
          workspaceId: input.workspaceId,
        });
      result = { kind: 'recovery', value: changed.recovery };
      break;
    }
  }
  if (isWorkspaceOnlySharingCommand(command)) {
    settleSharingAudit(db, input as WorkspaceOnlySharing, result);
  } else {
    const id =
      result.kind === 'invitation'
        ? result.value.invitationId
        : result.kind === 'member'
          ? result.value.userId
          : result.kind === 'workspace'
            ? result.value.workspace.id
            : result.value.workspaceId;
    recordControlCommandRequestRecordInDb(db, {
      ...receipt,
      scope: expectedScope,
      response: { kind: receipt.responseKind, id },
    });
  }
  return result;
}
