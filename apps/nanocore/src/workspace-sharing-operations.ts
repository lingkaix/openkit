import { createHash, randomBytes } from 'node:crypto';
import type { WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  ListAuthorizedWorkspacesResponseSchema,
  ListWorkspaceInvitationsResponseSchema,
  ListWorkspaceMembersResponseSchema,
  WorkspaceAccessRecoveryResponseSchema,
  WorkspaceInvitationMutationResponseSchema,
  WorkspaceMemberMutationResponseSchema,
} from '@openkit/app-api-schemas';
import type { WorkspaceRecordSchema } from '@openkit/protocol';
import {
  AcceptWorkspaceInvitationRequestSchema,
  AuthorizedWorkspaceSummarySchema,
  CreateWorkspaceInvitationRequestSchema,
  DeclineWorkspaceInvitationRequestSchema,
  DisableUserRequestSchema,
  DisableUserResponseSchema,
  LeaveWorkspaceRequestSchema,
  RecoverWorkspaceAccessRequestSchema,
  RedeemWorkspaceInvitationRequestSchema,
  RemoveWorkspaceMemberRequestSchema,
  RetireQuarantinedWorkspaceRequestSchema,
  RevokeWorkspaceInvitationRequestSchema,
  TransferWorkspaceOwnershipRequestSchema,
  type WorkspaceInvitation,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import type { Actor } from './auth/identity.js';
import {
  disableCanonicalUserOffMain,
  lookupCanonicalUserOffMain,
} from './auth/identity-storage.js';
import {
  currentWorkspaceAuthority,
  DeploymentAdminRequiredError,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
  requireAdministratorOperation,
} from './auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { refuseScope } from './bootstrap/readiness.js';
import { StoreRecordNotFoundError } from './lib/store-errors.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { OperationImplementations } from './operation-contract.js';
import { publicOperationActor } from './operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  WORKSPACE_ACCESS_DENIED,
} from './operation-error.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import type { CoreDb } from './storage/db.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import type {
  WorkspaceProductProjectionInput,
  WorkspaceProductProjectionResult,
} from './storage/workspace-file-records.js';
import { workspaceTarget } from './storage/workspace-target.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './storage-operations/workspace.js';
import {
  deriveWorkspaceInvitationId,
  recoverWorkspaceAccessOffMain,
  throwWorkspaceError,
  transferWorkspaceOwnershipOffMain,
} from './workspace-provisioning.js';
import {
  getWorkspaceAccessRecoveryState,
  getWorkspaceInvitation,
  getWorkspaceInvitationByCodeDigest,
  getWorkspaceMember,
  getWorkspaceRegistryFact,
  listMyWorkspaceInvitations,
} from './workspace-sharing.js';

const WORKSPACE_INVITATION_LINK_PATH = '/invite/workspace';
const WORKSPACE_INVITATION_CODE_DOMAIN = 'openkit/workspace-invite-code/v1\0';
const WORKSPACE_INVITATION_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const WORKSPACE_INVITATION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

type WorkspaceRecord = z.infer<typeof WorkspaceRecordSchema>;

/** Minimal structural store surface accepted while Entry transitions off legacy store handles. */
export interface WorkspaceProjectionStorePort {
  assertWorkspacePublicationAcknowledged?(workspaceId: string): void;
  getWorkspace?(
    workspaceId: string,
    counts?: { readonly knowledgeEntryCount?: number }
  ): WorkspaceRecord;
}

function accessDenied(): OperationError {
  return new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
}

function userCaller(coreDb: CoreDb, actor: Actor): StorageCaller {
  return {
    kind: 'user',
    userId: actor.userId,
    isDeploymentAdministrator: isCurrentDeploymentAdministrator(coreDb, actor),
  };
}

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

/** Reads verified Workspace metadata and bounded product projections off-Main via the shared storage worker (RG-TA-7). */
export async function readWorkspaceProductProjectionAsync(
  dependencies: {
    store?: WorkspaceProjectionStorePort | undefined;
    coreDb: CoreDb | undefined;
  },
  dataRoot: string,
  input: WorkspaceProductProjectionInput,
  caller?: StorageCaller
): Promise<Extract<WorkspaceProductProjectionResult, { readonly kind: 'ready' }>> {
  const { store, coreDb } = dependencies;
  store?.assertWorkspacePublicationAcknowledged?.(input.workspaceId);
  const resolvedCaller: StorageCaller =
    caller ??
    (input.viewer
      ? {
          kind: 'user',
          userId: input.viewer.userId,
          isDeploymentAdministrator: input.viewer.administratorEligible,
        }
      : CORE_CALLER);
  const target = await workspaceTarget(dataRoot, input.workspaceId, { access: 'read' });
  const result = await getCoreStorageClient(dataRoot).read(
    target,
    workspaceStorageOperations.ops.productProjection,
    { dataRoot, caller: resolvedCaller, projection: input }
  );
  if (result.kind === 'missing') {
    if (coreDb) {
      const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
        kind: 'registry',
        workspaceId: input.workspaceId,
      });
      if (reg.kind === 'registry' && reg.record !== null) {
        refuseMissingWorkspaceDatabase(dataRoot, store, input.workspaceId);
      }
    }
    throw new StoreRecordNotFoundError(`Workspace not found: ${input.workspaceId}`);
  }
  return result;
}

function inviterCanManage(coreDb: CoreDb, invitation: WorkspaceInvitation): boolean {
  return Boolean(
    currentWorkspaceAuthority(
      coreDb,
      invitation.workspaceId,
      { kind: 'user', id: invitation.inviterUserId },
      'membership.manage',
      true,
      undefined,
      { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
    )
  );
}

/** Reject every unavailable offer before fetching either display name. */
async function eligibleOfferAsync(
  coreDb: CoreDb,
  codeDigest: string,
  userId: string,
  workspaceId?: string
): Promise<WorkspaceInvitation> {
  const offer = getWorkspaceInvitationByCodeDigest(coreDb, codeDigest, workspaceId);
  if (
    offer?.effectiveStatus !== 'pending' ||
    (offer.inviteeUserId !== null && offer.inviteeUserId !== userId) ||
    !inviterCanManage(coreDb, offer)
  ) {
    throw accessDenied();
  }
  const reg = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
    kind: 'registry',
    workspaceId: offer.workspaceId,
  });
  if (reg.kind !== 'registry' || !reg.record || reg.record.lifecycleState !== 'active') {
    throw accessDenied();
  }
  return offer;
}

/** Display names can be absent or contain contact details. Neither case permits an ID fallback. */
function invitationName(name: string | null | undefined, id: string): string | null {
  const text = name?.trim();
  return text && text !== id && !text.includes('@') ? text : null;
}

async function requireShareableWorkspaceAsync(coreDb: CoreDb, workspaceId: string): Promise<void> {
  const reg = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
    kind: 'registry',
    workspaceId,
  });
  if (reg.kind !== 'registry' || !reg.record) return;
  const personal = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
    kind: 'personal-workspace',
    userId: reg.record.ownerUserId,
  });
  if (personal.kind === 'personal-workspace' && personal.workspaceId === workspaceId) {
    throw new OperationError(
      'quick_chat_not_shareable',
      'Personal Workspaces cannot be shared.',
      409
    );
  }
}

function requireRetirementAdministrator(coreDb: CoreDb, actor: Actor): void {
  try {
    requireAdministratorOperation(coreDb, actor, 'deployment.recover');
  } catch (error) {
    if (!(error instanceof DeploymentAdminRequiredError)) throw error;
    throw new OperationError(
      'deployment_admin_required',
      'Current deployment administrator authority is required.',
      403,
      { cause: error }
    );
  }
}

/**
 * Joins public Workspace sharing, recovery, and user lifecycle commands to registered off-Main storage operations.
 */
export function createWorkspaceSharingOperationImplementations(
  input: Pick<OperationInvocationDependencies, 'coreDb' | 'store' | 'afterUserDisabled'>
) {
  return {
    'workspace.member-list': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const reg = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
          kind: 'registry',
          workspaceId: value.workspaceId,
        });
        if (reg.kind !== 'registry' || !reg.record) {
          return ListWorkspaceMembersResponseSchema.parse({ items: [] });
        }
        const target = await workspaceTarget(coreDb.dataRoot, value.workspaceId, {
          access: 'read',
        });
        const items = await getCoreStorageClient(coreDb.dataRoot).read(
          target,
          workspaceStorageOperations.ops.memberList,
          {
            workspaceId: value.workspaceId,
            ownerUserId: reg.record.ownerUserId,
            caller: userCaller(coreDb, actor),
          }
        );
        return ListWorkspaceMembersResponseSchema.parse({ items });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-list': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const target = await workspaceTarget(coreDb.dataRoot, value.workspaceId, {
          access: 'read',
        });
        const items = await getCoreStorageClient(coreDb.dataRoot).read(
          target,
          workspaceStorageOperations.ops.invitationList,
          {
            workspaceId: value.workspaceId,
            caller: userCaller(coreDb, actor),
          }
        );
        return ListWorkspaceInvitationsResponseSchema.parse({ items });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-create': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const actorId = actor.userId;
        const workspaceId = value.workspaceId;
        const request = CreateWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(CreateWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const isAdmin = isCurrentDeploymentAdministrator(coreDb, actor);
        if (request.inviteeUserId && !isAdmin) {
          throw new OperationError(
            'deployment_admin_required',
            'Inviting by User ID requires an administrator.',
            403
          );
        }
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
        await requireShareableWorkspaceAsync(coreDb, workspaceId);
        const linkMode =
          request.delivery === 'link' || (!request.inviteeEmail && !request.inviteeUserId);
        let inviteeUserId: string | null = null;
        if (!linkMode) {
          if (request.inviteeUserId) {
            const found = await lookupCanonicalUserOffMain(coreDb.dataRoot, {
              targetUserId: request.inviteeUserId,
            });
            inviteeUserId = found?.status === 'active' ? found.userId : null;
          } else if (request.inviteeEmail) {
            const lookup = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
              kind: 'email-lookup',
              email: request.inviteeEmail,
            });
            inviteeUserId = lookup.kind === 'email-lookup' ? lookup.userId : null;
          }
          if (!inviteeUserId) {
            throw new OperationError(
              'workspace_invitee_unavailable',
              'The invited user is unavailable.',
              409
            );
          }
        }
        const rawCode = linkMode ? generateWorkspaceInvitationCode() : undefined;
        const codeDigest = rawCode ? hashWorkspaceInvitationCode(rawCode) : null;
        const invitationId = deriveWorkspaceInvitationId(workspaceId, actorId, request.requestId);
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, workspaceId, { access: 'write' });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationCreate,
          {
            caller: { kind: 'user', userId: actorId, isDeploymentAdministrator: isAdmin },
            create: {
              workspaceId,
              invitationId,
              requestId: request.requestId,
              inviterUserId: actorId,
              inviteeUserId,
              codeDigest,
              expiresAt: request.expiresAt ?? null,
            },
          }
        );
        return WorkspaceInvitationMutationResponseSchema.parse({
          invitation: outcome.value,
          ...(rawCode && !outcome.replayed
            ? { inviteLink: `${WORKSPACE_INVITATION_LINK_PATH}?code=${rawCode}` }
            : {}),
        });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-preview': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const store = input.store as WorkspaceProjectionStorePort | undefined;
        const actor = publicOperationActor(context);
        const { userId } = actor;
        const codeDigest = hashWorkspaceInvitationCode(value.code);
        const offer = await withWorkerWorkspaceMembership(coreDb, { mode: 'all', codeDigest }, () =>
          eligibleOfferAsync(coreDb, codeDigest, userId)
        );
        const { workspaceId } = offer;
        const { metadata } = await readWorkspaceProductProjectionAsync(
          { coreDb, store },
          coreDb.dataRoot,
          { mode: 'metadata', workspaceId },
          CORE_CALLER
        );
        if (metadata.kind === 'personal' || metadata.status !== 'active') throw accessDenied();
        await context.recheckAdmission?.();
        return await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId, actor, codeDigest, memberUserIds: [userId] },
          async () => {
            if (!context.isCurrentUserAuthorized?.()) throw accessDenied();
            const currentOffer = await eligibleOfferAsync(coreDb, codeDigest, userId, workspaceId);
            const inviter = await lookupCanonicalUserOffMain(coreDb.dataRoot, {
              targetUserId: currentOffer.inviterUserId,
            });
            return {
              workspaceName: invitationName(metadata.name, workspaceId),
              inviterName: invitationName(inviter?.displayName, currentOffer.inviterUserId),
              membershipStatus: getWorkspaceMember(coreDb, workspaceId, userId)?.status ?? null,
              ...(currentOffer.inviteeUserId === userId && {
                addressedInvitation: {
                  invitationId: currentOffer.invitationId,
                  revision: currentOffer.revision,
                },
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
        const resolvedOffer = await withWorkerWorkspaceMembership(
          coreDb,
          request.workspaceId
            ? { mode: 'workspace', workspaceId: request.workspaceId, codeDigest }
            : { mode: 'all', codeDigest },
          () => getWorkspaceInvitationByCodeDigest(coreDb, codeDigest, request.workspaceId)
        );
        if (!resolvedOffer) {
          throw accessDenied();
        }
        await requireShareableWorkspaceAsync(coreDb, resolvedOffer.workspaceId);
        if (
          resolvedOffer.effectiveStatus === 'pending' &&
          !inviterCanManage(coreDb, resolvedOffer)
        ) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, resolvedOffer.workspaceId, {
          access: 'write',
        });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationRedeem,
          {
            caller: userCaller(coreDb, actor),
            redeem: {
              workspaceId: resolvedOffer.workspaceId,
              invitationId: resolvedOffer.invitationId,
              requestId: request.requestId,
              callerUserId: actorId,
              codeDigest,
            },
          }
        );
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-list': async (_value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const activeList = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
          kind: 'active-list',
        });
        const activeIds = new Set(
          activeList.kind === 'active-list'
            ? activeList.records
                .filter((row) => row.lifecycleState === 'active')
                .map((row) => row.workspaceId)
            : []
        );
        return ListWorkspaceInvitationsResponseSchema.parse({
          items: listMyWorkspaceInvitations(coreDb, publicOperationActor(context).userId).filter(
            (invitation) => activeIds.has(invitation.workspaceId)
          ),
        });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-accept': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const invitationId = value.invitationId;
        const request = AcceptWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(AcceptWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const existing = getWorkspaceInvitation(coreDb, invitationId);
        if (!existing) throw accessDenied();
        if (existing.effectiveStatus === 'pending' && !inviterCanManage(coreDb, existing)) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, existing.workspaceId, {
          access: 'write',
        });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationAccept,
          {
            caller: userCaller(coreDb, actor),
            transition: {
              workspaceId: existing.workspaceId,
              invitationId,
              requestId: request.requestId,
              actorUserId: actor.userId,
              expectedRevision: request.expectedRevision,
            },
          }
        );
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.my-invitation-decline': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const invitationId = value.invitationId;
        const request = DeclineWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(DeclineWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const existing = getWorkspaceInvitation(coreDb, invitationId);
        if (!existing) throw accessDenied();
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, existing.workspaceId, {
          access: 'write',
        });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationDecline,
          {
            caller: userCaller(coreDb, actor),
            transition: {
              workspaceId: existing.workspaceId,
              invitationId,
              requestId: request.requestId,
              actorUserId: actor.userId,
              expectedRevision: request.expectedRevision,
            },
          }
        );
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.invitation-revoke': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        const invitationId = value.invitationId;
        const existing = getWorkspaceInvitation(coreDb, invitationId);
        assertWorkspaceLineage(workspaceId, existing?.workspaceId ?? null);
        const request = RevokeWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RevokeWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, workspaceId, { access: 'write' });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationRevoke,
          {
            caller: userCaller(coreDb, actor),
            transition: {
              workspaceId,
              invitationId,
              requestId: request.requestId,
              actorUserId: actor.userId,
              expectedRevision: request.expectedRevision,
            },
          }
        );
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.member-remove': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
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
        const reg = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
          kind: 'registry',
          workspaceId,
        });
        if (reg.kind !== 'registry' || !reg.record) throw accessDenied();
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, workspaceId, { access: 'write' });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.memberRemove,
          {
            caller: userCaller(coreDb, actor),
            remove: {
              mode: 'remove',
              workspaceId,
              ownerUserId: reg.record.ownerUserId,
              actorUserId: actor.userId,
              memberUserId,
              requestId: request.requestId,
              expectedRevision: request.expectedRevision,
            },
          }
        );
        return WorkspaceMemberMutationResponseSchema.parse({ member: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.leave': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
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
        const reg = await readCoreWorkspaceRegistryOffMain(coreDb.dataRoot, {
          kind: 'registry',
          workspaceId,
        });
        if (reg.kind !== 'registry' || !reg.record) throw accessDenied();
        await context.recheckAdmission?.();
        const target = await workspaceTarget(coreDb.dataRoot, workspaceId, { access: 'write' });
        const outcome = await getCoreStorageClient(coreDb.dataRoot).write(
          target,
          workspaceStorageOperations.ops.memberRemove,
          {
            caller: userCaller(coreDb, actor),
            remove: {
              mode: 'leave',
              workspaceId,
              ownerUserId: reg.record.ownerUserId,
              actorUserId: actorId,
              memberUserId: actorId,
              requestId: request.requestId,
              expectedRevision: request.expectedRevision,
            },
          }
        );
        return WorkspaceMemberMutationResponseSchema.parse({ member: outcome.value });
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.ownership-transfer': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        const request = TransferWorkspaceOwnershipRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(TransferWorkspaceOwnershipRequestSchema.shape, key)
            )
          )
        );
        await requireShareableWorkspaceAsync(coreDb, workspaceId);
        await context.recheckAdmission?.();
        const updatedRegistry = await transferWorkspaceOwnershipOffMain(coreDb.dataRoot, {
          caller: userCaller(coreDb, actor),
          workspaceId,
          actorUserId: actor.userId,
          targetUserId: request.targetUserId,
          requestId: request.requestId,
          expectedRegistryRevision: request.expectedRegistryRevision,
        });
        const projection = await readWorkspaceProductProjectionAsync(
          { coreDb, store: input.store as WorkspaceProjectionStorePort | undefined },
          coreDb.dataRoot,
          { workspaceId, mode: 'list', lifecycleState: updatedRegistry.lifecycleState },
          userCaller(coreDb, actor)
        );
        const workspace = {
          ...projection.metadata,
          counts: {
            knowledgeEntryCount: 0,
            threadCount: projection.totalThreadCount ?? 0,
            artifactCount: projection.totalArtifactCount ?? 0,
          },
        };
        const member = getWorkspaceMember(coreDb, workspaceId, actor.userId);
        return {
          workspace: AuthorizedWorkspaceSummarySchema.parse({
            ownerUserId: updatedRegistry.ownerUserId,
            registryRevision: updatedRegistry.registryRevision,
            isOwner: updatedRegistry.ownerUserId === actor.userId,
            membershipRevision: member?.revision ?? null,
            membershipStatus: member?.status ?? null,
            accessCause: isCurrentDeploymentAdministrator(coreDb, actor)
              ? 'administrator'
              : 'membership',
            workspace,
          }),
        };
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.retire-quarantined': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        requireRetirementAdministrator(coreDb, actor);
        const request = RetireQuarantinedWorkspaceRequestSchema.parse(value);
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
        throw new OperationError(
          'operation_unavailable',
          'Quarantined Workspace retirement is not migrated yet.',
          503
        );
      } catch (error) {
        throwSharingError(error);
      }
    },

    'workspace.access-recovery-read': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        await requireShareableWorkspaceAsync(coreDb, workspaceId);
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
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        await requireShareableWorkspaceAsync(coreDb, workspaceId);
        const request = RecoverWorkspaceAccessRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RecoverWorkspaceAccessRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const recovery = await recoverWorkspaceAccessOffMain(coreDb.dataRoot, {
          caller: userCaller(coreDb, actor),
          workspaceId,
          administratorUserId: actor.userId,
          action: request.action,
          requestId: request.requestId,
          expectedRegistryRevision: request.expectedRegistryRevision,
        });
        return WorkspaceAccessRecoveryResponseSchema.parse({ recovery });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'user.lookup': async (value) => {
      const coreDb = requireCoreDb(input.coreDb);
      const user = await lookupCanonicalUserOffMain(coreDb.dataRoot, value.selector);
      if (!user) {
        throw new OperationError('not_found', 'No unique account matches this selector.', 404);
      }
      return user;
    },

    'user.disable': async (value, context) => {
      try {
        const coreDb = requireCoreDb(input.coreDb);
        const actor = publicOperationActor(context);
        const targetUserId = value.targetUserId;
        const request = DisableUserRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(DisableUserRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const { value: user } = await disableCanonicalUserOffMain(coreDb.dataRoot, {
          actor,
          targetUserId,
          requestId: request.requestId,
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

/** Requires configured Core lifecycle storage. */
function requireCoreDb(coreDb: CoreDb | undefined): CoreDb {
  if (!coreDb) {
    throw accessDenied();
  }
  return coreDb;
}

/**
 * Reads actual relationship facts after current admission, keeping administrator eligibility separate.
 */
export function readAuthorizedWorkspaceRelation(coreDb: CoreDb, actor: Actor, workspaceId: string) {
  if (
    !isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
      mutating: false,
      policyOperation: 'workspace.read',
    })
  ) {
    throw accessDenied();
  }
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

/** Preserves typed refusals and the former sharing-specific unexpected failure outcome. */
function throwSharingError(error: unknown): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof IdempotencyKeyConflictError) {
    throw new OperationError(error.code, error.message, error.status);
  }
  if (error instanceof z.ZodError) {
    throw new OperationError('invalid_request', 'The retained record could not be read.', 400, {
      cause: error,
    });
  }
  if (error instanceof StoreRecordNotFoundError) {
    throw new OperationError(
      'workspace_sharing_failed',
      'Workspace sharing record is unavailable.',
      500,
      { cause: error }
    );
  }
  throw error;
}

/** Requires a child to remain in the declared Workspace without transport types. */
function assertWorkspaceLineage(workspaceId: string, actual: string | null): void {
  if (actual !== workspaceId) throw accessDenied();
}

/** Refuses a registered Workspace whose canonical database disappeared and reasserts admission. */
export function refuseMissingWorkspaceDatabase(
  dataRoot: string,
  store: WorkspaceProjectionStorePort | undefined,
  workspaceId: string
): never {
  refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
  store?.assertWorkspacePublicationAcknowledged?.(workspaceId);
  throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
}

/** Projects only the candidate set already admitted by the unique Workspace authorizer. */
export function readAuthorizedWorkspaces(
  coreDb: CoreDb,
  store: WorkspaceProjectionStorePort,
  actor: Actor,
  workspaceIds: readonly string[],
  knowledgeCounts?: ReadonlyMap<string, number>,
  preloadedWorkspaces?: ReadonlyMap<string, WorkspaceRecord>
) {
  try {
    return ListAuthorizedWorkspacesResponseSchema.parse({
      items: workspaceIds.map((workspaceId) => {
        const preloaded = preloadedWorkspaces?.get(workspaceId);
        const workspace =
          preloaded ??
          store.getWorkspace?.(
            workspaceId,
            knowledgeCounts?.has(workspaceId)
              ? { knowledgeEntryCount: knowledgeCounts.get(workspaceId)! }
              : undefined
          );
        if (!workspace) {
          throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
        }
        return AuthorizedWorkspaceSummarySchema.parse({
          ...readAuthorizedWorkspaceRelation(coreDb, actor, workspaceId),
          workspace,
        });
      }),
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
