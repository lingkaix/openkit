import { createHash, randomBytes } from 'node:crypto';
import type { WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  ListAuthorizedWorkspacesResponseSchema,
  ListWorkspaceInvitationsResponseSchema,
  ListWorkspaceMembersResponseSchema,
  WorkspaceAccessRecoveryResponseSchema,
  WorkspaceInvitationMutationResponseSchema,
  WorkspaceMemberMutationResponseSchema,
  WorkspaceOwnershipMutationResponseSchema,
} from '@openkit/app-api-schemas';
import {
  AcceptWorkspaceInvitationRequestSchema,
  type AuthorizedWorkspaceSummary,
  AuthorizedWorkspaceSummarySchema,
  CreateWorkspaceInvitationRequestSchema,
  DeclineWorkspaceInvitationRequestSchema,
  DisableUserRequestSchema,
  DisableUserResponseSchema,
  LeaveWorkspaceRequestSchema,
  RecoverWorkspaceAccessRequestSchema,
  RedeemWorkspaceInvitationRequestSchema,
  RemoveWorkspaceMemberRequestSchema,
  type RetireQuarantinedWorkspaceRequest,
  RetireQuarantinedWorkspaceRequestSchema,
  RevokeWorkspaceInvitationRequestSchema,
  TransferWorkspaceOwnershipRequestSchema,
  type WorkspaceAccessRecoveryState,
  type WorkspaceInvitation,
  type WorkspaceMember,
  type WorkspaceRetirementResponse,
  WorkspaceRetirementResponseSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import type { Actor } from './auth/identity.js';
import { lookupCanonicalUser } from './auth/identity-port.js';
import {
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
} from './auth/operation-authorizer.js';
import type { DisabledCanonicalUser } from './auth/user-lifecycle.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { refuseScope, scopeAdmissionFailures } from './bootstrap/readiness.js';
import type { CommandRequestRecord, CommandRequestScope, FsStore } from './lib/store.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { OperationImplementations } from './operation-contract.js';
import { publicOperationActor } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { readAuditEventRowV1 } from './policy/retained-records-v1.js';
import type { IdempotentCommandReceipt } from './runtime/idempotent-command.js';
import {
  commandInputHash,
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import {
  commandRequestExpiresAt,
  commandRequestKey,
  getCommandRequestRecordFromDb,
} from './storage/command-request-records.js';
import {
  ControlStoreWorkerError,
  getControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import type { CoreDb } from './storage/db.js';
import { isWorkspaceMutationGateClosed } from './storage/server-owner-bindings.js';
import {
  nativeProductScope,
  type WorkspaceProductProjectionInput,
  type WorkspaceProductProjectionResult,
} from './storage/workspace-file-records.js';
import {
  accessDenied,
  CORE_RECEIPT_OWNER,
  recoveryRequired,
  requireDisabledUser,
  requireNoRetirementDeletion,
  requireRetirableRegistryVersion,
  requireRetirementAdministrator,
} from './storage/workspace-lifecycle-receipts.js';
import { quickChatWorkspaceIdForUser } from './storage/workspace-owner-records.js';
import {
  type ControlCoreSharingResult,
  ControlCoreSharingSchema,
  type CoreSharingDraft,
} from './storage/workspace-sharing-codecs.js';
import {
  getWorkspaceAccessRecoveryState,
  getWorkspaceInvitation,
  getWorkspaceInvitationByCodeDigest,
  getWorkspaceMember,
  getWorkspaceRegistryFact,
  getWorkspaceRegistryLifecycleFact,
  listMyWorkspaceInvitations,
  listWorkspaceInvitations,
  listWorkspaceMembers,
} from './workspace-sharing.js';

const WORKSPACE_INVITATION_LINK_PATH = '/invite/workspace';
const WORKSPACE_INVITATION_CODE_DOMAIN = 'openkit/workspace-invite-code/v1\0';
const WORKSPACE_INVITATION_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const WORKSPACE_INVITATION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

function generateWorkspaceInvitationCode(): string {
  return randomBytes(32).toString('base64url');
}

function hashWorkspaceInvitationCode(code: string): string {
  return createHash('sha256').update(WORKSPACE_INVITATION_CODE_DOMAIN).update(code).digest('hex');
}

function parseWorkspaceInvitationCode(request: {
  readonly code?: string | undefined;
  readonly link?: string | undefined;
}): string {
  if (request.code !== undefined) {
    if (!WORKSPACE_INVITATION_CODE_PATTERN.test(request.code)) {
      throw new OperationError('invalid_request', 'Invitation code is invalid.', 400);
    }
    return request.code;
  }
  const rawLink = request.link;
  if (!rawLink || rawLink.includes('#')) {
    throw new OperationError('invalid_request', 'Invitation link is invalid.', 400);
  }
  let url: URL;
  try {
    url = rawLink.startsWith('/') ? new URL(rawLink, 'https://invite.invalid') : new URL(rawLink);
  } catch (error) {
    throw new OperationError('invalid_request', 'Invitation link is invalid.', 400, {
      cause: error,
    });
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== WORKSPACE_INVITATION_LINK_PATH
  ) {
    throw new OperationError('invalid_request', 'Invitation link is invalid.', 400);
  }
  const entries = [...url.searchParams.entries()];
  if (entries.length !== 1 || entries[0]?.[0] !== 'code') {
    throw new OperationError('invalid_request', 'Invitation link is invalid.', 400);
  }
  const code = entries[0][1];
  if (!WORKSPACE_INVITATION_CODE_PATTERN.test(code)) {
    throw new OperationError('invalid_request', 'Invitation link is invalid.', 400);
  }
  return code;
}

/** Reads verified Workspace metadata and bounded product projections on the Storage Read Worker (MT-05). */
export async function readWorkspaceProductProjectionAsync(
  dependencies: { store: FsStore; coreDb: CoreDb | undefined },
  dataRoot: string,
  input: WorkspaceProductProjectionInput
): Promise<Extract<WorkspaceProductProjectionResult, { readonly kind: 'ready' }>> {
  const { store, coreDb } = dependencies;
  store.assertWorkspacePublicationAcknowledged(input.workspaceId);
  const reply = await getControlStoreWorkerClient().readWorkspaceSnapshotAtRoot(
    dataRoot,
    input.workspaceId,
    'workspace.product-projection',
    input
  );
  if (
    (reply.state === 'unavailable' && reply.reason === 'missing') ||
    (reply.state === 'value' && reply.value.kind === 'missing')
  ) {
    if (coreDb && getWorkspaceRegistryLifecycleFact(coreDb, input.workspaceId)) {
      refuseMissingWorkspaceDatabase(dataRoot, store, input.workspaceId);
    }
    throw new StoreRecordNotFoundError(`Workspace not found: ${input.workspaceId}`);
  }
  if (reply.state !== 'value' || reply.value.kind !== 'ready') {
    throw new Error(`Workspace product projection is unavailable (${reply.state}).`);
  }
  return reply.value;
}

function inviterCanManage(coreDb: CoreDb, invitation: WorkspaceInvitation) {
  return currentWorkspaceAuthority(
    coreDb,
    invitation.workspaceId,
    { kind: 'user', id: invitation.inviterUserId },
    'membership.manage',
    true,
    undefined,
    { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
  );
}

/** Reject every unavailable offer before fetching either display name. */
function eligibleOffer(coreDb: CoreDb, codeDigest: string, userId: string, workspaceId?: string) {
  const offer = getWorkspaceInvitationByCodeDigest(coreDb, codeDigest, workspaceId);
  if (
    offer?.effectiveStatus !== 'pending' ||
    (offer.inviteeUserId !== null && offer.inviteeUserId !== userId) ||
    getControlStoreWorkerClient().isWorkspaceLifecycleClosed(coreDb.dataRoot, offer.workspaceId) ||
    !inviterCanManage(coreDb, offer)
  )
    throw accessDenied();
  return offer;
}

/** Display names can be absent or contain contact details. Neither case permits an ID fallback. */
function invitationName(name: string | null | undefined, id: string) {
  const text = name?.trim();
  return text && text !== id && !text.includes('@') ? text : null;
}

/** Runs one Workspace-owned sharing command with in-flight collapse while delegating durable receipt authority to the Workspace DB transaction on the Storage Worker. */
async function runWorkspaceSharingIdempotentCommand<T>(options: {
  readonly store: FsStore;
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  readonly command:
    | 'workspace.invitation.create'
    | 'workspace.invitation.accept'
    | 'workspace.invitation.decline'
    | 'workspace.invitation.revoke'
    | 'workspace.invitation.redeem'
    | 'workspace.member.remove'
    | 'workspace.leave';
  readonly requestId: string;
  readonly scope: CommandRequestScope;
  readonly input: unknown;
  readonly responseKind: 'workspace_invitation' | 'workspace_member';
  readonly execute: (receipt: IdempotentCommandReceipt) => Promise<T>;
}): Promise<T> {
  const inputHash = commandInputHash(options.input);
  const key = commandRequestKey(options.command, options.requestId, options.scope);
  let inflight = options.inflightCommands.get(options.store);
  if (!inflight) {
    inflight = new Map();
    options.inflightCommands.set(options.store, inflight);
  }
  const prior = inflight.get(key);
  if (prior) {
    if (prior.inputHash !== inputHash) throw new IdempotencyKeyConflictError();
    return (await prior.promise) as T;
  }
  const createdAt = new Date().toISOString();
  const receipt: IdempotentCommandReceipt = {
    key,
    command: options.command,
    requestId: options.requestId,
    scope: { ...options.scope },
    inputHash,
    responseKind: options.responseKind,
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  };
  const promise = options.execute(receipt);
  inflight.set(key, { inputHash, promise });
  try {
    return await promise;
  } finally {
    if (inflight.get(key)?.promise === promise) {
      inflight.delete(key);
    }
  }
}

/** Submits only a complete Core sharing tuple after existing public admission and readonly preparation. */
async function executeCoreSharingRaw(
  coreDb: CoreDb,
  store: FsStore,
  draft: CoreSharingDraft,
  receipt: IdempotentCommandReceipt,
  recheck?: () => Promise<void>
): Promise<ControlCoreSharingResult> {
  const snapshot = structuredClone(draft);
  const scope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
  // The new User tuple must use the supplied Main connection's exact physical Core before any open/post.
  if (
    snapshot.command === 'user.disable' &&
    (coreDb.scope !== 'core' || coreDb.sqlite.name !== scope.path)
  )
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  const database = `core:${scope.path}`;
  const client = getControlStoreWorkerClient();
  await client.open({
    database,
    path: scope.path,
    dataRoot: coreDb.dataRoot,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  await recheck?.();
  if (snapshot.command === 'workspace.invitation.accept') {
    const current = getWorkspaceInvitation(coreDb, snapshot.invitationId);
    if (!current || (current.effectiveStatus === 'pending' && !inviterCanManage(coreDb, current)))
      throw accessDenied();
  }
  const prepared = ControlCoreSharingSchema.parse({
    ...snapshot,
    receipt,
    ...(snapshot.command === 'workspace.ownership.transfer'
      ? { workspace: store.getWorkspace(snapshot.workspaceId) }
      : {}),
  });
  const requiresExclusiveGate =
    (snapshot.command === 'workspace.ownership.transfer' ||
      snapshot.command === 'workspace.access.recover' ||
      snapshot.command === 'workspace.member.remove' ||
      snapshot.command === 'workspace.leave') &&
    'workspaceId' in snapshot;
  const result = requiresExclusiveGate
    ? await client.runWorkspaceDeletionExclusive(coreDb.dataRoot, snapshot.workspaceId, () =>
        client.coreSharing(database, prepared)
      )
    : await client.coreSharing(database, prepared);
  const expectedKind =
    snapshot.command === 'user.disable'
      ? 'user'
      : snapshot.command.startsWith('workspace.invitation.')
        ? 'invitation'
        : snapshot.command === 'workspace.ownership.transfer'
          ? 'workspace'
          : snapshot.command === 'workspace.access.recover'
            ? 'recovery'
            : 'member';
  if (
    result.kind !== expectedKind ||
    (snapshot.command === 'user.disable' &&
      (result.kind !== 'user' || result.value.userId !== snapshot.targetUserId))
  )
    throw new OperationError(
      'recovery_required',
      'The command outcome cannot be proven from its current durable owners.',
      409
    );
  return result;
}

/** Submits only a complete Core sharing tuple and returns its typed domain value. */
async function executeCoreSharing<T>(
  coreDb: CoreDb,
  store: FsStore,
  draft: CoreSharingDraft,
  receipt: IdempotentCommandReceipt,
  recheck?: () => Promise<void>
): Promise<T> {
  const result = await executeCoreSharingRaw(coreDb, store, draft, receipt, recheck);
  if (result.kind === 'membership-reconciled') {
    throw new OperationError(
      'recovery_required',
      'The command outcome cannot be proven from its current durable owners.',
      409
    );
  }
  return result.value as T;
}

/**
 * Joins public sharing commands to the native Core tuple owner and current readonly projections.
 * Existing receipt hashes retain the original command bodies; logical selectors remain in their canonical receipt scopes.
 */
export function createWorkspaceSharingOperationImplementations(
  input: Pick<
    OperationInvocationDependencies,
    'inflightCommands' | 'coreDb' | 'store' | 'afterUserDisabled'
  >
) {
  const inflightCommands = input.inflightCommands!;
  return {
    'workspace.member-list': (value, _context) => {
      try {
        return ListWorkspaceMembersResponseSchema.parse({
          items: listWorkspaceMembers(requireCoreDb(input.coreDb), value.workspaceId),
        });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-list': (value, _context) => {
      try {
        return ListWorkspaceInvitationsResponseSchema.parse({
          items: listWorkspaceInvitations(requireCoreDb(input.coreDb), value.workspaceId),
        });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-create': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const workspaceId = value.workspaceId;
        const request = CreateWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(CreateWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        if (
          request.inviteeUserId &&
          !isCurrentDeploymentAdministrator(coreDb, publicOperationActor(context))
        )
          throw new OperationError(
            'deployment_admin_required',
            'Inviting by User ID requires an administrator.',
            403
          );
        if (request.expiresAt !== undefined) {
          const parsed = Date.parse(request.expiresAt);
          const nowMs = Date.now();
          if (
            !Number.isFinite(parsed) ||
            parsed <= nowMs ||
            parsed > nowMs + WORKSPACE_INVITATION_MAX_LIFETIME_MS
          ) {
            throw new OperationError(
              'invalid_request',
              'Invitation expiry must be in the future and within seven days.',
              400
            );
          }
        }
        requireShareableWorkspace(coreDb, workspaceId);
        const linkMode =
          request.delivery === 'link' || (!request.inviteeEmail && !request.inviteeUserId);
        const created = await runWorkspaceSharingIdempotentCommand({
          command: 'workspace.invitation.create',
          execute: async (receipt) => {
            // Generate the one-time code inside the single committing execution so concurrent
            // duplicate callers share the committed link while durable replays omit it.
            const rawCode = linkMode ? generateWorkspaceInvitationCode() : undefined;
            const codeDigest = rawCode ? hashWorkspaceInvitationCode(rawCode) : undefined;
            const raw = await executeCoreSharingRaw(
              coreDb,
              store,
              {
                command: 'workspace.invitation.create',
                actor: publicOperationActor(context),
                workspaceId,
                ...(codeDigest ? { codeDigest } : {}),
                request,
              },
              receipt,
              context.recheckAdmission
            );
            if (raw.kind !== 'invitation') throw recoveryRequired();
            return {
              invitation: raw.value,
              ...(rawCode && !raw.replayed
                ? { inviteLink: `${WORKSPACE_INVITATION_LINK_PATH}?code=${rawCode}` }
                : {}),
            };
          },
          inflightCommands,
          input: request,
          requestId: request.requestId,
          responseKind: 'workspace_invitation',
          scope: { ...CORE_RECEIPT_OWNER, actorId, targetWorkspaceId: workspaceId },
          store,
        });
        return WorkspaceInvitationMutationResponseSchema.parse(created);
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-preview': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actor = publicOperationActor(context);
        const { userId } = actor;
        const codeDigest = hashWorkspaceInvitationCode(value.code);
        const { workspaceId } = await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'all', codeDigest },
          () => eligibleOffer(coreDb, codeDigest, userId)
        );
        const { metadata } = await readWorkspaceProductProjectionAsync(
          { coreDb, store },
          coreDb.dataRoot,
          { mode: 'metadata', workspaceId }
        );
        if (metadata.kind === 'personal' || metadata.status !== 'active') throw accessDenied();
        // The offer or the session can change while the metadata read is in flight.
        await context.recheckAdmission?.();
        return await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId, actor, codeDigest, memberUserIds: [userId] },
          () => {
            // Decide caller and offer together after the last worker wait.
            if (!context.isCurrentUserAuthorized?.()) throw accessDenied();
            const offer = eligibleOffer(coreDb, codeDigest, userId, workspaceId);
            const inviter = lookupCanonicalUser(coreDb, { targetUserId: offer.inviterUserId });
            return {
              workspaceName: invitationName(metadata.name, workspaceId),
              inviterName: invitationName(inviter?.displayName, offer.inviterUserId),
              membershipStatus: getWorkspaceMember(coreDb, workspaceId, userId)?.status ?? null,
              ...(offer.inviteeUserId === userId && {
                addressedInvitation: { invitationId: offer.invitationId, revision: offer.revision },
              }),
            };
          }
        );
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-redeem': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actor = publicOperationActor(context);
        const actorId = actor.userId;
        const request = RedeemWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RedeemWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const rawCode = parseWorkspaceInvitationCode(request);
        const codeDigest = hashWorkspaceInvitationCode(rawCode);
        const resolvedWorkspaceId =
          request.workspaceId ??
          (await withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'all', codeDigest },
            () => getWorkspaceInvitationByCodeDigest(coreDb, codeDigest)?.workspaceId
          ));
        const nativeRequest = {
          requestId: request.requestId,
          ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
          codeDigest,
        };
        const invitation = await runWorkspaceSharingIdempotentCommand({
          command: 'workspace.invitation.redeem',
          execute: (receipt) =>
            executeCoreSharing<WorkspaceInvitation>(
              coreDb,
              store,
              {
                command: 'workspace.invitation.redeem',
                actor,
                ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
                codeDigest,
                request: nativeRequest,
              },
              receipt,
              context.recheckAdmission
            ),
          inflightCommands,
          input: nativeRequest,
          requestId: request.requestId,
          responseKind: 'workspace_invitation',
          scope: {
            ...CORE_RECEIPT_OWNER,
            actorId,
            ...(resolvedWorkspaceId ? { targetWorkspaceId: resolvedWorkspaceId } : {}),
            codeDigest,
          },
          store,
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-list': (_value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        return ListWorkspaceInvitationsResponseSchema.parse({
          items: listMyWorkspaceInvitations(coreDb, publicOperationActor(context).userId).filter(
            (invitation) =>
              !getControlStoreWorkerClient().isWorkspaceLifecycleClosed(
                coreDb.dataRoot,
                invitation.workspaceId
              )
          ),
        });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-accept': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const invitationId = value.invitationId;
        const request = AcceptWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(AcceptWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const invitation = await runInvitationTransition({
          recheckAdmission: context.recheckAdmission,
          action: 'workspace.invitation.accept',
          actorId,
          coreDb,
          inflightCommands,
          invitationId,
          actor: publicOperationActor(context),
          request,
          store,
          summary: 'Workspace invitation accepted.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-decline': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const invitationId = value.invitationId;
        const request = DeclineWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(DeclineWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const invitation = await runInvitationTransition({
          recheckAdmission: context.recheckAdmission,
          action: 'workspace.invitation.decline',
          actorId,
          coreDb,
          inflightCommands,
          invitationId,
          actor: publicOperationActor(context),
          request,
          store,
          summary: 'Workspace invitation declined.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-revoke': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const workspaceId = value.workspaceId;
        const invitationId = value.invitationId;
        const existing = getWorkspaceInvitation(coreDb, invitationId);
        assertWorkspaceLineage(value.workspaceId, existing?.workspaceId ?? null);
        const request = RevokeWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RevokeWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const invitation = await runInvitationTransition({
          recheckAdmission: context.recheckAdmission,
          action: 'workspace.invitation.revoke',
          actorId,
          coreDb,
          inflightCommands,
          invitationId,
          actor: publicOperationActor(context),
          request,
          store,
          summary: 'Workspace invitation revoked.',
          workspaceId,
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.member-remove': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const workspaceId = value.workspaceId;
        const memberUserId = value.targetUserId;
        assertMemberLineage(coreDb, workspaceId, memberUserId);
        const request = RemoveWorkspaceMemberRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RemoveWorkspaceMemberRequestSchema.shape, key)
            )
          )
        );
        const member = await runMemberMutation({
          actor: publicOperationActor(context),
          recheckAdmission: context.recheckAdmission,
          action: 'workspace.member.remove',
          actorId,
          coreDb,
          inflightCommands,
          memberUserId,
          request,
          store,
          summary: 'Workspace member removed.',
          workspaceId,
        });
        return WorkspaceMemberMutationResponseSchema.parse({ member });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.leave': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actor = publicOperationActor(context);
        const actorId = actor.userId;
        const workspaceId = value.workspaceId;
        const request = LeaveWorkspaceRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(LeaveWorkspaceRequestSchema.shape, key)
            )
          )
        );
        const currentlyAuthorized = isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
          mutating: true,
          policyOperation: 'workspace.leave',
        });
        const removedSelf = getWorkspaceMember(coreDb, workspaceId, actorId)?.status === 'removed';
        if (!currentlyAuthorized && !removedSelf) {
          throw accessDenied();
        }
        const member = await runMemberMutation({
          actor: publicOperationActor(context),
          recheckAdmission: context.recheckAdmission,
          action: 'workspace.leave',
          actorId,
          coreDb,
          inflightCommands,
          memberUserId: actorId,
          request,
          store,
          summary: 'Workspace member left.',
          workspaceId,
        });
        return WorkspaceMemberMutationResponseSchema.parse({ member });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.ownership-transfer': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actorId = publicOperationActor(context).userId;
        const workspaceId = value.workspaceId;
        const request = TransferWorkspaceOwnershipRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(TransferWorkspaceOwnershipRequestSchema.shape, key)
            )
          )
        );
        requireShareableWorkspace(coreDb, workspaceId);
        const workspace = await runIdempotentCommand({
          command: 'workspace.ownership.transfer',
          receiptDb: coreDb,
          execute: (receipt) =>
            executeCoreSharing<AuthorizedWorkspaceSummary>(
              coreDb,
              store,
              {
                command: 'workspace.ownership.transfer',
                actor: publicOperationActor(context),
                workspaceId,
                request,
              },
              receipt,
              context.recheckAdmission
            ),
          inflightCommands,
          input: request,
          replay: (record) => {
            requireReceiptPointer(record, 'workspace', workspaceId);
            return authorizedWorkspaceSummary(
              coreDb,
              store,
              actorId,
              workspaceId,
              isCurrentDeploymentAdministrator(coreDb, publicOperationActor(context))
            );
          },
          requestId: request.requestId,
          responseId: (result) => result.workspace.id,
          responseKind: 'workspace',
          scope: { ...CORE_RECEIPT_OWNER, actorId, targetWorkspaceId: workspaceId },
          store,
        });
        return WorkspaceOwnershipMutationResponseSchema.parse({ workspace });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.retire-quarantined': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        requireRetirementAdministrator(coreDb, actor);
        const request = RetireQuarantinedWorkspaceRequestSchema.parse(value);
        // Semantic target confirmation follows administrator admission, including unknown targets.
        if (
          request.confirmation !==
          `retire-quarantined-workspace:${request.workspaceId}:${request.expectedRegistryRevision}`
        ) {
          throw new OperationError(
            'invalid_request',
            'Retirement confirmation must name the exact Workspace and registry revision.',
            400
          );
        }
        return await getControlStoreWorkerClient().runWorkspaceDeletionExclusive(
          coreDb.dataRoot,
          request.workspaceId,
          async () => {
            requireRetirementAdministrator(coreDb, actor);
            const replay = readRetirementReceipt(coreDb, actor.userId, request);
            if (replay) {
              refuseScope(coreDb.dataRoot, {
                scope: 'workspace',
                id: request.workspaceId,
                check: 'retired',
              });
              getControlStoreWorkerClient().restoreWorkspaceMutationsClosed(
                coreDb.dataRoot,
                request.workspaceId
              );
              return replay;
            }
            requireRetirableRegistry(coreDb, request);
            await getControlStoreWorkerClient().closeWorkspaceMutations(
              coreDb.dataRoot,
              request.workspaceId
            );
            const nativeScope = nativeProductScope(coreDb.dataRoot, { kind: 'server' });
            if (coreDb.scope !== 'core' || coreDb.sqlite.name !== nativeScope.path)
              throw new ControlStoreWorkerError('invalid-request', 'not-committed');
            const client = getControlStoreWorkerClient();
            const database = `core:${nativeScope.path}`;
            await client.open({
              database,
              path: nativeScope.path,
              dataRoot: coreDb.dataRoot,
              create: false,
              initialize: 'core',
              productOwner: nativeScope.owner,
              contentMount: nativeScope.contentMount,
            });
            const recheck = () => {
              if (
                !isWorkspaceMutationGateClosed(
                  getControlStoreWorkerClient(),
                  coreDb.dataRoot,
                  request.workspaceId
                )
              )
                throw recoveryRequired();
              requireRetirableRegistry(coreDb, request);
            };
            recheck();
            const prepared = ControlCoreSharingSchema.parse({
              command: 'workspace.retire-quarantined',
              actor,
              request,
            });
            const published = await client.coreSharing(database, prepared, recheck);
            if (published.kind !== 'retirement')
              throw new ControlStoreWorkerError('invalid-request', 'unknown');
            const result = published.value;
            // This projection cannot release anything; the gate already drained before Core committed.
            refuseScope(coreDb.dataRoot, {
              scope: 'workspace',
              id: request.workspaceId,
              check: 'retired',
            });
            return result;
          }
        );
      } catch (error) {
        if (
          error instanceof OperationError ||
          error instanceof IdempotencyKeyConflictError ||
          error instanceof z.ZodError
        )
          throwSharingError(error);
        throw new OperationError(
          'recovery_required',
          'Retirement outcome requires inspection of the original request.',
          409,
          { cause: error }
        );
      }
    },

    'workspace.access-recovery-read': (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        requireShareableWorkspace(coreDb, workspaceId);
        const recovery = getWorkspaceAccessRecoveryState(coreDb, workspaceId, actor.userId);
        if (!recovery) {
          throw accessDenied();
        }
        return WorkspaceAccessRecoveryResponseSchema.parse({ recovery });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.access-recover': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actor = publicOperationActor(context);
        const actorId = actor.userId;
        const workspaceId = value.workspaceId;
        requireShareableWorkspace(coreDb, workspaceId);
        const request = RecoverWorkspaceAccessRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RecoverWorkspaceAccessRequestSchema.shape, key)
            )
          )
        );
        const recovery = await runIdempotentCommand({
          command: 'workspace.access.recover',
          receiptDb: coreDb,
          execute: (receipt) =>
            executeCoreSharing<WorkspaceAccessRecoveryState>(
              coreDb,
              store,
              { command: 'workspace.access.recover', actor, workspaceId, request },
              receipt,
              context.recheckAdmission
            ),
          inflightCommands,
          input: request,
          replay: (record) => {
            requireReceiptPointer(record, 'workspace_recovery', workspaceId);
            return requireRecoveryState(coreDb, workspaceId, actorId);
          },
          requestId: request.requestId,
          responseId: (result) => result.workspaceId,
          responseKind: 'workspace_recovery',
          scope: { ...CORE_RECEIPT_OWNER, actorId, targetWorkspaceId: workspaceId },
          store,
        });
        return WorkspaceAccessRecoveryResponseSchema.parse({ recovery });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'user.lookup': (value) => {
      const user = lookupCanonicalUser(requireCoreDb(input.coreDb), value.selector);
      if (!user)
        throw new OperationError('not_found', 'No unique account matches this selector.', 404);
      return user;
    },
    'user.disable': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store!;
        const actor = publicOperationActor(context);
        const actorId = actor.userId;
        const targetUserId = value.targetUserId;
        const request = DisableUserRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(DisableUserRequestSchema.shape, key)
            )
          )
        );
        const user = await runIdempotentCommand({
          command: 'user.disable',
          receiptDb: coreDb,
          execute: (receipt) =>
            executeCoreSharing<DisabledCanonicalUser>(
              coreDb,
              store,
              { command: 'user.disable', actor, targetUserId, request },
              receipt,
              context.recheckAdmission
            ),
          inflightCommands,
          input: request,
          replay: (record) => {
            requireReceiptPointer(record, 'user', targetUserId);
            return requireDisabledUser(coreDb, targetUserId);
          },
          requestId: request.requestId,
          responseId: (result) => result.userId,
          responseKind: 'user',
          scope: { ...CORE_RECEIPT_OWNER, actorId, targetUserId },
          store,
        });
        await input.afterUserDisabled?.(targetUserId);
        return DisableUserResponseSchema.parse({ user });
      } catch (error) {
        throwSharingError(error);
      }
    },
  } satisfies Pick<
    OperationImplementations,
    Exclude<
      keyof typeof WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS,
      'workspace.delete' | 'workspace.deleted-recover'
    >
  >;
}

/** Validates exact active registry, attributable quarantine and absence of another deletion owner. */
function requireRetirableRegistry(
  coreDb: CoreDb,
  request: RetireQuarantinedWorkspaceRequest
): void {
  requireRetirableRegistryVersion(coreDb, request);
  const quarantined = scopeAdmissionFailures(coreDb.dataRoot).some(
    (failure) =>
      failure.scope === 'workspace' &&
      failure.id === request.workspaceId &&
      failure.check !== 'index' &&
      failure.check !== 'retired'
  );
  if (!quarantined) throw recoveryRequired();
  requireNoRetirementDeletion(coreDb, request);
}

/** Reads only the original Core receipt, registry and matching AuditEvent; no unavailable Workspace is opened. */
function readRetirementReceipt(
  coreDb: CoreDb,
  actorId: string,
  request: RetireQuarantinedWorkspaceRequest
): WorkspaceRetirementResponse | null {
  const scope = { ...CORE_RECEIPT_OWNER, actorId };
  const receipt = getCommandRequestRecordFromDb(
    coreDb,
    commandRequestKey('workspace.retire-quarantined', request.requestId, scope),
    new Date().toISOString()
  );
  if (!receipt) return null;
  if (receipt.inputHash !== commandInputHash(request)) throw new IdempotencyKeyConflictError();
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, request.workspaceId);
  if (
    receipt.command !== 'workspace.retire-quarantined' ||
    receipt.scope.coreId !== 'server' ||
    receipt.scope.actorId !== actorId ||
    receipt.response.kind !== 'workspace' ||
    receipt.response.id !== request.workspaceId ||
    !registry ||
    registry.status !== 'retired' ||
    registry.registryRevision !== request.expectedRegistryRevision + 1
  )
    throw recoveryRequired();
  const audit = coreDb.sqlite
    .prepare(
      "SELECT * FROM audit_events WHERE action = 'workspace.retire-quarantined' AND request_id = ? AND workspace_id = ? AND outcome = 'succeeded'"
    )
    .all(request.requestId, request.workspaceId)
    .map(readAuditEventRowV1);
  const event = audit[0];
  if (
    audit.length !== 1 ||
    event?.actor?.kind !== 'user' ||
    event.actor.id !== actorId ||
    event.resource !== `workspace:${request.workspaceId}` ||
    event.resourceRevision !== registry.registryRevision ||
    (event.subject?.id ?? event.actor.id) !== registry.ownerUserId
  )
    throw recoveryRequired();
  return WorkspaceRetirementResponseSchema.parse({
    retirement: { ...registry, dataRetained: true, storageReclaimed: false },
  });
}

/** Input shared by the three invitation terminal command wrappers. */
interface RunInvitationTransitionInput {
  /** Stable lifecycle audit and command name. */
  readonly action:
    | 'workspace.invitation.accept'
    | 'workspace.invitation.decline'
    | 'workspace.invitation.revoke';
  /** Authenticated canonical actor id. */
  readonly actorId: string;
  /** Open Core database. */
  readonly coreDb: CoreDb;
  /** Existing public admission rechecked after native opening. */
  readonly recheckAdmission?: (() => Promise<void>) | undefined;
  /** Existing in-flight collapse owner. */
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Exact path invitation id. */
  readonly invitationId: string;
  /** Parsed request used for stable input hashing. */
  readonly request: { readonly expectedRevision: number; readonly requestId: string };
  /** Existing shared Workspace store. */
  readonly store: FsStore;
  /** Redacted lifecycle audit summary. */
  readonly summary: string;
  /** Exact Workspace for member-authorized revocation. */
  readonly workspaceId?: string;
  /** Actual request actor for current invitation replay admission. */
  readonly actor: Actor;
}

/** Runs one invitation terminal transition through the Workspace DB receipt boundary. */
async function runInvitationTransition(
  input: RunInvitationTransitionInput
): Promise<WorkspaceInvitation> {
  return runWorkspaceSharingIdempotentCommand({
    command: input.action,
    execute: (receipt) =>
      executeCoreSharing<WorkspaceInvitation>(
        input.coreDb,
        input.store,
        input.action === 'workspace.invitation.revoke'
          ? {
              command: input.action,
              actor: input.actor,
              request: input.request,
              invitationId: input.invitationId,
              workspaceId: input.workspaceId!,
            }
          : {
              command: input.action,
              actor: input.actor,
              request: input.request,
              invitationId: input.invitationId,
            },
        receipt,
        input.recheckAdmission
      ),
    inflightCommands: input.inflightCommands,
    input: input.request,
    requestId: input.request.requestId,
    responseKind: 'workspace_invitation',
    scope: {
      ...CORE_RECEIPT_OWNER,
      actorId: input.actorId,
      targetInvitationId: input.invitationId,
      ...(input.workspaceId ? { targetWorkspaceId: input.workspaceId } : {}),
    },
    store: input.store,
  });
}

/** Input shared by membership removal and leave command wrappers. */
interface RunMemberMutationInput {
  /** Stable lifecycle command name. */
  readonly action: 'workspace.member.remove' | 'workspace.leave';
  /** Authenticated actor id. */
  readonly actorId: string;
  /** Open Core database. */
  readonly coreDb: CoreDb;
  /** Exact authenticated actor; the native owner evaluates current Core facts. */
  readonly actor: Actor;
  /** Existing public admission rechecked after native opening. */
  readonly recheckAdmission?: (() => Promise<void>) | undefined;
  /** Existing in-flight collapse owner. */
  readonly inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
  /** Membership subject and response pointer id. */
  readonly memberUserId: string;
  /** Parsed request used for input hashing. */
  readonly request: { readonly requestId: string; readonly expectedRevision: number };
  /** Existing shared Workspace store. */
  readonly store: FsStore;
  /** Redacted lifecycle audit summary. */
  readonly summary: string;
  /** Exact Workspace containing the membership. */
  readonly workspaceId: string;
}

/** Runs one membership mutation through the Workspace DB receipt boundary. */
async function runMemberMutation(input: RunMemberMutationInput): Promise<WorkspaceMember> {
  return runWorkspaceSharingIdempotentCommand({
    command: input.action,
    execute: (receipt) =>
      executeCoreSharing<WorkspaceMember>(
        input.coreDb,
        input.store,
        {
          command: input.action,
          actor: input.actor,
          request: input.request,
          workspaceId: input.workspaceId,
          memberUserId: input.memberUserId,
        },
        receipt,
        input.recheckAdmission
      ),
    inflightCommands: input.inflightCommands,
    input: input.request,
    requestId: input.request.requestId,
    responseKind: 'workspace_member',
    scope: {
      ...CORE_RECEIPT_OWNER,
      actorId: input.actorId,
      targetUserId: input.memberUserId,
      targetWorkspaceId: input.workspaceId,
    },
    store: input.store,
  });
}

/** Requires configured Core lifecycle storage. */
function requireCoreDb(coreDb: CoreDb | undefined): CoreDb {
  if (!coreDb) {
    throw accessDenied();
  }
  return coreDb;
}

/** Rejects the current owner-only personal Workspace without opening its content. */
function requireShareableWorkspace(coreDb: CoreDb, workspaceId: string): void {
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (
    registry &&
    workspaceId === quickChatWorkspaceIdForUser(registry.ownerUserId, coreDb.dataRoot)
  ) {
    throw new OperationError(
      'quick_chat_not_shareable',
      'Personal Workspaces cannot be shared.',
      409
    );
  }
}

/**
 * Reads actual relationship facts after current admission, keeping administrator eligibility separate.
 *
 * @param coreDb Current Workspace, User and Token authority.
 * @param actor Authenticated caller.
 * @param workspaceId Exact Workspace selected by the caller or its admitted candidate set.
 * @returns Actual owner, membership and revision facts plus the current Workspace access cause.
 */
export function readAuthorizedWorkspaceRelation(coreDb: CoreDb, actor: Actor, workspaceId: string) {
  if (
    !isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
      mutating: false,
      policyOperation: 'workspace.read',
    })
  )
    throw accessDenied();
  return projectWorkspaceRelation(
    coreDb,
    actor.userId,
    workspaceId,
    isCurrentDeploymentAdministrator(coreDb, actor)
  );
}

/** Projects actual Core relationship facts for current reads and already admitted lifecycle outcomes. */
function projectWorkspaceRelation(
  coreDb: CoreDb,
  userId: string,
  workspaceId: string,
  administratorEligible: boolean
) {
  const registry = getWorkspaceRegistryFact(coreDb, workspaceId);
  if (!registry) {
    throw accessDenied();
  }
  const member = getWorkspaceMember(coreDb, workspaceId, userId);
  return {
    ownerUserId: registry.ownerUserId,
    registryRevision: registry.registryRevision,
    isOwner: registry.ownerUserId === userId,
    membershipRevision: member?.revision ?? null,
    membershipStatus: member?.status ?? null,
    accessCause: administratorEligible ? ('administrator' as const) : ('membership' as const),
  };
}

/** Requires exact current Core child lineage for one member operation. */
function assertMemberLineage(coreDb: CoreDb, workspaceId: string, userId: string): void {
  const member = getWorkspaceMember(coreDb, workspaceId, userId);
  assertWorkspaceLineage(workspaceId, member?.workspaceId ?? null);
}

/** Builds one current authorized Workspace summary from Core and Workspace owners. */
function authorizedWorkspaceSummary(
  coreDb: CoreDb,
  store: FsStore,
  userId: string,
  workspaceId: string,
  administratorEligible = false
): AuthorizedWorkspaceSummary {
  return AuthorizedWorkspaceSummarySchema.parse({
    ...projectWorkspaceRelation(coreDb, userId, workspaceId, administratorEligible),
    workspace: store.getWorkspace(workspaceId),
  });
}

/** Requires one receipt to retain its exact resource-pointer contract. */
function requireReceiptPointer(
  record: CommandRequestRecord,
  kind: CommandRequestRecord['response']['kind'],
  id: string
): void {
  if (record.response.kind !== kind || record.response.id !== id) {
    throw recoveryRequired();
  }
}

/** Reads one safe recovery projection for central receipt replay. */
function requireRecoveryState(
  coreDb: CoreDb,
  workspaceId: string,
  administratorUserId: string
): WorkspaceAccessRecoveryState {
  const recovery = getWorkspaceAccessRecoveryState(coreDb, workspaceId, administratorUserId);
  if (!recovery) {
    throw recoveryRequired();
  }
  return recovery;
}

/** Preserves typed refusals and the former sharing-specific unexpected failure outcome. */
function throwSharingError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof IdempotencyKeyConflictError)
    throw new OperationError(error.code, error.message, error.status);
  if (error instanceof z.ZodError)
    throw new OperationError('invalid_request', 'The retained record could not be read.', 400, {
      cause: error,
    });
  if (error instanceof StoreRecordNotFoundError)
    throw new OperationError(
      'workspace_sharing_failed',
      'Workspace sharing record is unavailable.',
      500,
      { cause: error }
    );
  throw error;
}

/** Requires a child to remain in the declared Workspace without transport types. */
function assertWorkspaceLineage(workspaceId: string, actual: string | null): void {
  if (actual !== workspaceId) throw accessDenied();
}

/** Refuses a registered Workspace whose canonical database disappeared and reasserts admission (MT-05). */
export function refuseMissingWorkspaceDatabase(
  dataRoot: string,
  store: FsStore,
  workspaceId: string
): never {
  refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
  store.assertWorkspacePublicationAcknowledged(workspaceId);
  throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
}

/** Projects only the candidate set already admitted by the unique Workspace authorizer. */
export function readAuthorizedWorkspaces(
  coreDb: CoreDb,
  store: FsStore,
  actor: Actor,
  workspaceIds: readonly string[],
  knowledgeCounts?: ReadonlyMap<string, number>,
  preloadedWorkspaces?: ReadonlyMap<string, ReturnType<FsStore['getWorkspace']>>
) {
  try {
    return ListAuthorizedWorkspacesResponseSchema.parse({
      items: workspaceIds.map((workspaceId) =>
        AuthorizedWorkspaceSummarySchema.parse({
          ...readAuthorizedWorkspaceRelation(coreDb, actor, workspaceId),
          workspace:
            preloadedWorkspaces?.get(workspaceId) ??
            store.getWorkspace(
              workspaceId,
              knowledgeCounts?.has(workspaceId)
                ? { knowledgeEntryCount: knowledgeCounts.get(workspaceId)! }
                : undefined
            ),
        })
      ),
    });
  } catch (error) {
    throwSharingError(error);
  }
}

/** Resolves invitation mutation targets from Identity P04 without querying Core DB. */
export function readInvitationOperationLineage(coreDb: CoreDb, invitationId: string) {
  const invitation = getWorkspaceInvitation(coreDb, invitationId);
  return invitation
    ? { workspaceId: invitation.workspaceId, inviteeUserId: invitation.inviteeUserId }
    : undefined;
}
