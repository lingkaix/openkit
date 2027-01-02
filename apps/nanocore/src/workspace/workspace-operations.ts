import { createHash, randomBytes } from 'node:crypto';
import {
  ListAuthorizedWorkspacesResponseSchema,
  ListWorkspaceInvitationsResponseSchema,
  ListWorkspaceMembersResponseSchema,
  OPERATION_DEFINITIONS,
  WorkspaceAccessRecoveryResponseSchema,
  WorkspaceDashboardResponseSchema,
  WorkspaceDeletionResponseSchema,
  WorkspaceInvitationMutationResponseSchema,
  WorkspaceMemberMutationResponseSchema,
  WorkspaceOwnershipMutationResponseSchema,
  WorkspaceReadResponseSchema,
} from '@openkit/app-api-schemas';
import {
  deriveEntityId,
  RequestIdSchema,
  WorkspaceRecordSchema,
  WorkspaceResourcesResponseSchema,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  AcceptWorkspaceInvitationRequestSchema,
  AuthorizedWorkspaceSummarySchema,
  CreateWorkspaceInvitationRequestSchema,
  DeclineWorkspaceInvitationRequestSchema,
  LeaveWorkspaceRequestSchema,
  RecoverWorkspaceAccessRequestSchema,
  RedeemWorkspaceInvitationRequestSchema,
  RemoveWorkspaceMemberRequestSchema,
  RevokeWorkspaceInvitationRequestSchema,
  TransferWorkspaceOwnershipRequestSchema,
  type WorkspaceInvitation,
} from '@openkit/protocol/retained';
import { projectAgentCatalogEntries } from '../agents/catalog-projection.js';
import { asOperationError } from '../api-errors.js';
import { safeDisplayLabel } from '../auth/canonical-user-records.js';
import {
  type Actor,
  lookupActiveDisplayNamesOffMain,
  lookupCanonicalUserOffMain,
} from '../auth/identity.js';
import {
  invalidateWorkspaceMembershipSnapshot,
  listLoadedWorkspaceMembershipSnapshots,
  projectWorkspaceInvitationRow,
  projectWorkspaceMemberRow,
  resolveWorkspaceAuthoritySnapshot,
  resolveWorkspaceMembershipSnapshot,
} from '../auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { CoreModule, CoreServices } from '../composition/core-module.js';
import { publishActiveWorkspaceConfigFromS2Storage } from '../config/config-operation-implementations.js';
import {
  projectedWorkspaceSettings,
  workspaceSettingsKey,
} from '../config/workspace-config-lookup.js';
import { workspaceResourcePolicy } from '../history/thread-access.js';
import { mayRead } from '../knowledge/notebook-audience.js';
import {
  loadNotebookForHead,
  readHeadOffMain,
  viewOf,
} from '../knowledge/workspace-knowledge-service.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { registerAppApiRoute } from '../openapi.js';
import { prepareOperation } from '../operation-admission.js';
import {
  type AdmittedOperationContext,
  publicOperationActor,
  stillReadableWorkspaces,
} from '../operation-contract.js';
import {
  IdempotencyKeyConflictError,
  OperationError,
  projectOperationError,
  WORKSPACE_ACCESS_DENIED,
} from '../operation-error.js';
import { requireScopedPolicy } from '../policy/admitted-document.js';
import {
  currentWorkspaceAuthority,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
} from '../policy/operation-authorizer.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { fileWorkerListNotebookPageOrigins } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { CORE_CALLER, type UserStorageCaller } from '../storage/storage-caller.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { removeWorkspaceBackup } from './backup-removal.js';
import { getChannelRefusalShutdownFence } from './channel-refusal.js';
import { exportWorkspaceOffMain, streamWorkspaceExportArchiveOffMain } from './export-service.js';
import { createWorkspaceRepositoryOperations } from './repository-supply.js';
import {
  checkChoice as checkWorkspaceRestoreChoice,
  compare as compareWorkspaceRestore,
  result as readWorkspaceRestoreResult,
  recover as recoverWorkspaceRestore,
} from './restore-report.js';
import {
  archiveWorkspaceOffMain,
  deleteWorkspaceOffMain,
  unarchiveWorkspaceOffMain,
} from './workspace-lifecycle-service.js';
import {
  createWorkspaceOffMain,
  deriveWorkspaceInvitationId,
  readWorkspaceMemberStatusOffMain,
  recoverWorkspaceAccessOffMain,
  removeWorkspaceMemberOffMain,
  settleWorkspaceSharingServerAuditOffMain,
  throwWorkspaceError,
  transferWorkspaceOwnershipOffMain,
} from './workspace-provisioning.js';
import { retireQuarantinedWorkspace } from './workspace-recovery-service.js';
import type { ReloadRestoredWorkspace } from './workspace-restore-steps.js';
import {
  captureWorkspaceBackupOffMain,
  confirmWorkspaceRestore,
  downloadWorkspaceBackupOffMain,
  verifyWorkspaceBackupOffMain,
} from './workspace-snapshot-service.js';
import {
  readCoreWorkspaceRegistryOffMain,
  workspaceStorageOperations,
} from './workspace-storage-operations.js';

const WORKSPACE_INVITATION_LINK_PATH = '/invite/workspace';
const WORKSPACE_INVITATION_CODE_DOMAIN = 'openkit/workspace-invite-code/v1\0';
const WORKSPACE_INVITATION_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const WORKSPACE_INVITATION_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** Pages `knowledge.notebook.list` returns. A missing head is zero; a failed notebook read throws. */
async function countListedNotebookPages(
  dataRoot: string,
  workspaceId: string,
  caller: UserStorageCaller,
  signal?: AbortSignal
): Promise<number> {
  const head = await readHeadOffMain(dataRoot, workspaceId, caller, { signal });
  if (!head.head) return 0;
  const loaded = await loadNotebookForHead(
    workspaceId,
    resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
    head.head,
    signal
  );
  const view = viewOf(dataRoot, loaded, { caller, signal });
  const pages = await fileWorkerListNotebookPageOrigins(
    {
      repoPath: view.repoPath,
      revision: loaded.head.notebookCommit,
      identity: view.identity,
    },
    signal
  );
  const readable = await mayRead(
    view.scope,
    pages.map(({ origins }) => origins)
  );
  return readable.filter(Boolean).length;
}

/** The live count. A failed notebook read is unknown; an aborted read still fails the request. */
async function listedKnowledgeEntryCount(
  dataRoot: string,
  workspaceId: string,
  caller: UserStorageCaller,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    return await countListedNotebookPages(dataRoot, workspaceId, caller, signal);
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    return null;
  }
}

function accessDenied(): OperationError {
  return new OperationError(
    WORKSPACE_ACCESS_DENIED.code,
    WORKSPACE_ACCESS_DENIED.message,
    WORKSPACE_ACCESS_DENIED.status
  );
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

function findLoadedInvitation(
  dataRoot: string,
  predicate: (inv: WorkspaceInvitation) => boolean,
  now = new Date()
): WorkspaceInvitation | null {
  for (const snapshot of listLoadedWorkspaceMembershipSnapshots(dataRoot)) {
    for (const row of snapshot.invitations) {
      const projected = projectWorkspaceInvitationRow(row, now);
      if (predicate(projected)) return projected;
    }
  }
  return null;
}

function findLoadedInvitationByCodeDigest(
  dataRoot: string,
  codeDigest: string,
  workspaceId?: string,
  now = new Date()
): WorkspaceInvitation | null {
  for (const snapshot of listLoadedWorkspaceMembershipSnapshots(dataRoot)) {
    if (workspaceId !== undefined && snapshot.workspaceId !== workspaceId) continue;
    for (const row of snapshot.invitations) {
      if (row.code_digest === codeDigest) {
        return projectWorkspaceInvitationRow(row, now);
      }
    }
  }
  return null;
}

function listLoadedMyInvitations(
  dataRoot: string,
  userId: string,
  now = new Date()
): WorkspaceInvitation[] {
  const rows = listLoadedWorkspaceMembershipSnapshots(dataRoot).flatMap((snapshot) =>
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

function readLoadedMember(
  dataRoot: string,
  workspaceId: string,
  userId: string
): { readonly status: 'active' | 'removed'; readonly revision: number } | null {
  const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
  const reg = authority?.workspaces[workspaceId];
  if (!reg || reg.generation === null) return null;
  const snapshot = resolveWorkspaceMembershipSnapshot(dataRoot, workspaceId, reg.generation);
  const row = snapshot?.members.find((entry) => entry.user_id === userId);
  if (!row) return null;
  const projected = projectWorkspaceMemberRow(row, reg.ownerUserId);
  return { status: projected.status, revision: projected.revision };
}

function inviterCanManage(dataRoot: string, invitation: WorkspaceInvitation): boolean {
  return Boolean(
    currentWorkspaceAuthority(
      { dataRoot },
      invitation.workspaceId,
      { kind: 'user', id: invitation.inviterUserId },
      'membership.manage',
      true,
      undefined,
      { retainedPolicyAuthor: true, dependencyFailure: 'throw' }
    )
  );
}

/** Only a rejected command can undo its provisional block. A failed write cannot. */
function rejectedWorkspaceUpdate(error: unknown): boolean {
  if (error instanceof IdempotencyKeyConflictError) return true;
  if (!(error instanceof OperationError)) return false;
  if (error.storageCheck === 'authority') {
    return error.code === WORKSPACE_ACCESS_DENIED.code || error.code === 'forbidden';
  }
  return (
    error.code === 'invalid_request' &&
    (error.storageCheck === 'workspace-record-update' ||
      error.storageCheck === 'workspace-name-empty' ||
      error.storageCheck === 'workspace-kind-immutable' ||
      error.storageCheck === 'text')
  );
}

function makeUserCaller(
  owner: { readonly dataRoot: string },
  actor: Actor,
  context: AdmittedOperationContext
): UserStorageCaller {
  return context.caller.kind === 'user'
    ? context.caller
    : {
        kind: 'user',
        userId: actor.userId,
        isDeploymentAdministrator: isCurrentDeploymentAdministrator(owner, actor),
      };
}

/** Registers Workspace streaming HTTP routes (`workspace.backup-download`). */
export function registerWorkspaceRoutes(
  app: Parameters<NonNullable<CoreModule['routes']>>[0],
  services: Pick<CoreServices, 'admission' | 'dataRoot'>
): void {
  const { admission, dataRoot } = services;
  const owner = { dataRoot };
  registerAppApiRoute(app, 'workspace.backup-download', async (c) => {
    c.res.headers.set('Cache-Control', 'no-store');
    try {
      const definition = OPERATION_DEFINITIONS['workspace.backup-download'];
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch (error) {
        throw new OperationError('invalid_request', 'Invalid operation input.', 400, {
          cause: error,
        });
      }
      const call = await prepareOperation(admission, definition, rawBody, {
        kind: 'public',
        actor: c.get('actor'),
        signal: c.req.raw.signal,
      });
      return await call.run(async ({ input, context }) => {
        if (context.kind !== 'public') {
          throw accessDenied();
        }
        const parsed = definition.inputSchema.parse(input);
        const actor = publicOperationActor(context);
        return downloadWorkspaceBackupOffMain(dataRoot, {
          caller: makeUserCaller(owner, actor, context),
          workspaceId: parsed.workspaceId,
          backupId: parsed.backupId,
          signal: c.req.raw.signal,
        });
      });
    } catch (error) {
      return asOperationError(error, projectOperationError(error), c.get('actor'));
    }
  });

  registerAppApiRoute(app, 'workspace.archive-download', async (c) => {
    c.res.headers.set('Cache-Control', 'no-store');
    try {
      const definition = OPERATION_DEFINITIONS['workspace.archive-download'];
      const rawInput = {
        workspaceId: c.req.param('workspaceId'),
        exportId: c.req.param('exportId'),
      };
      const call = await prepareOperation(admission, definition, rawInput, {
        kind: 'public',
        actor: c.get('actor'),
        signal: c.req.raw.signal,
      });
      return await call.run(async ({ input, context }) => {
        if (context.kind !== 'public') {
          throw accessDenied();
        }
        const parsed = definition.inputSchema.parse(input);
        const actor = publicOperationActor(context);
        return streamWorkspaceExportArchiveOffMain({
          dataRoot,
          workspaceId: parsed.workspaceId,
          exportId: parsed.exportId,
          caller: makeUserCaller(owner, actor, context),
          signal: context.signal,
        });
      });
    } catch (error) {
      return asOperationError(error, projectOperationError(error), c.get('actor'));
    }
  });
}

/** Workspace App API operation implementations (lifecycle, projections, membership, sharing, backup/restore, export). */
export function createWorkspaceOperations(
  services: Pick<
    CoreServices,
    'dataRoot' | 'runtimeConfig' | 'fileAdmission' | 'releaseWorkerImage'
  > & {
    readonly readWorkspaceConnectedChannels?:
      | ((workspaceId: string) => Promise<readonly string[] | null>)
      | undefined;
  }
): NonNullable<CoreModule['operations']> {
  const {
    dataRoot,
    runtimeConfig,
    fileAdmission,
    releaseWorkerImage,
    readWorkspaceConnectedChannels,
  } = services;
  const owner = { dataRoot };

  const shutdownFence = getChannelRefusalShutdownFence(dataRoot);
  const workspaceUpdateGates = new Map<string, Promise<void>>();
  const withWorkspaceUpdateGate = async <T>(
    workspaceId: string,
    fn: () => Promise<T>
  ): Promise<T> => {
    const leaveShutdownFence = shutdownFence.enterAdmittedUpdate(workspaceId);
    const previous = workspaceUpdateGates.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => next);
    workspaceUpdateGates.set(workspaceId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      leaveShutdownFence();
      if (workspaceUpdateGates.get(workspaceId) === tail) {
        workspaceUpdateGates.delete(workspaceId);
      }
    }
  };

  const publishActiveWorkspace = (workspaceId: string, signal?: AbortSignal) =>
    publishActiveWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, workspaceId, {
      signal,
    }).then(() => undefined);

  const userCaller = (actor: Actor, context: AdmittedOperationContext): UserStorageCaller =>
    makeUserCaller(owner, actor, context);

  const reloadRecoveredWorkspace: ReloadRestoredWorkspace = async (workspaceId, loaded) => {
    await publishActiveWorkspaceConfigFromS2Storage(dataRoot, runtimeConfig, workspaceId, {
      preloaded: loaded,
    });
  };

  const lifecycleRequestId = (context: AdmittedOperationContext) => {
    const result = RequestIdSchema.safeParse(context.publicRequestId);
    if (!result.success)
      throw new OperationError('invalid_request', 'Invalid operation input.', 400);
    return result.data;
  };

  const restoreRequest = (workspaceId: string, context: AdmittedOperationContext) => {
    if (context.kind !== 'public' || context.caller.kind !== 'user' || !context.recheckAdmission)
      throw accessDenied();
    return {
      workspaceId,
      workspaceName: () =>
        projectedWorkspaceSettings(runtimeConfig.current(), workspaceId)?.config.workspace.name,
      caller: context.caller,
      actor: publicOperationActor(context),
      recheck: context.recheckAdmission,
      signal: context.signal,
    };
  };

  const requireShareableWorkspace = async (workspaceId: string): Promise<void> => {
    const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
      kind: 'registry',
      workspaceId,
    });
    if (reg.kind !== 'registry' || !reg.record) return;
    const personal = await readCoreWorkspaceRegistryOffMain(dataRoot, {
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
  };

  const readWorkspaceRelationFromSnapshot = (
    actor: Actor,
    workspaceId: string,
    allowPendingDelete = false
  ) => {
    const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
    const reg = authority?.workspaces[workspaceId];
    if (
      !reg ||
      (reg.status !== 'active' &&
        !(allowPendingDelete && reg.status === 'deleting' && reg.lifecycleState === 'archived')) ||
      reg.lifecycleState === 'deleted'
    ) {
      throw accessDenied();
    }
    const member = readLoadedMember(dataRoot, workspaceId, actor.userId);
    const administratorEligible = isCurrentDeploymentAdministrator(owner, actor);
    return {
      ownerUserId: reg.ownerUserId,
      registryRevision: reg.revision,
      isOwner: reg.ownerUserId === actor.userId,
      membershipRevision: member?.revision ?? null,
      membershipStatus: member?.status ?? null,
      accessCause: administratorEligible ? ('administrator' as const) : ('membership' as const),
      lifecycleState: reg.lifecycleState,
    };
  };

  const buildViewerProjection = (
    workspaceId: string,
    actor: Actor,
    administratorEligible: boolean,
    mode: 'read' | 'dashboard'
  ) => {
    const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
    const personalWorkspaceId =
      authority?.users[actor.userId]?.personalWorkspaceId ??
      deriveEntityId('ws', ['quick_chat', actor.userId]);
    const viewer = {
      userId: actor.userId,
      administratorEligible,
      personalWorkspaceId,
      policyHeadRevisionId: requireScopedPolicy(dataRoot, workspaceId).workspaceHead,
      policy: workspaceResourcePolicy(owner, workspaceId),
    };
    if (mode === 'read') return viewer;
    return {
      ...viewer,
      approvalDecisionAuthorized: isWorkspaceOperationAuthorized(owner, actor, workspaceId, {
        mutating: true,
        policyOperation: 'approval.respond',
      }),
      turnDecisionAuthorized: isWorkspaceOperationAuthorized(owner, actor, workspaceId, {
        mutating: true,
        policyOperation: 'turn.run',
      }),
    };
  };

  /** The pending offer of a code in the loaded snapshots, for a person who may take it. */
  const findEligibleOffer = (
    codeDigest: string,
    userId: string,
    workspaceId?: string
  ): WorkspaceInvitation => {
    const offer = findLoadedInvitationByCodeDigest(dataRoot, codeDigest, workspaceId);
    if (
      offer?.effectiveStatus !== 'pending' ||
      (offer.inviteeUserId !== null && offer.inviteeUserId !== userId)
    )
      throw accessDenied();
    return offer;
  };

  /** Shows a refusal that stands although the settings could not take it over. */
  const asItStands = <T extends { readonly id: string }>(workspace: T) =>
    runtimeConfig.isBlockingChannels(workspace.id)
      ? { ...workspace, channels: 'off' as const }
      : workspace;

  const repositorySupply = createWorkspaceRepositoryOperations({
    dataRoot,
    runtimeConfig,
    releaseWorkerImage,
  });

  return {
    ...repositorySupply.operations,
    'workspace.create': async (input, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        const caller = userCaller(actor, context);
        const created = await createWorkspaceOffMain(dataRoot, {
          caller,
          name: input.name,
          requestId: input.requestId,
          publishActiveWorkspace: (workspaceId) =>
            publishActiveWorkspace(workspaceId, context.signal),
        });
        return WorkspaceRecordSchema.parse({
          ...created,
          counts: {
            ...created.counts,
            knowledgeEntryCount: await listedKnowledgeEntryCount(
              dataRoot,
              created.id,
              caller,
              context.signal
            ),
          },
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.list': async (_input, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const workspaceIds =
          context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
        const authority = resolveWorkspaceAuthoritySnapshot(dataRoot);
        const loaded: Array<{
          readonly workspaceId: string;
          readonly workspace: ReturnType<typeof WorkspaceRecordSchema.parse>;
        }> = [];
        for (let offset = 0; offset < workspaceIds.length; offset += 4) {
          const batch = await Promise.all(
            workspaceIds.slice(offset, offset + 4).map(async (workspaceId) => {
              try {
                const lifecycleState = authority?.workspaces[workspaceId]?.lifecycleState;
                const target = await workspaceTarget(dataRoot, workspaceId, {
                  access: 'read',
                  signal: context.signal,
                });
                const projection = await getCoreStorageClient(dataRoot).read(
                  target,
                  workspaceStorageOperations.ops.productProjection,
                  {
                    dataRoot,
                    caller,
                    projection: { workspaceId, mode: 'list', lifecycleState },
                  },
                  { signal: context.signal }
                );
                if (projection.kind !== 'ready') {
                  return null;
                }
                return {
                  workspaceId,
                  workspace: WorkspaceRecordSchema.parse({
                    ...asItStands(projection.metadata),
                    counts: {
                      knowledgeEntryCount: await listedKnowledgeEntryCount(
                        dataRoot,
                        workspaceId,
                        caller,
                        context.signal
                      ),
                      threadCount: projection.totalThreadCount ?? 0,
                      artifactCount: projection.totalArtifactCount ?? 0,
                    },
                  }),
                };
              } catch {
                // Isolate a damaged, missing, or retired Workspace so healthy Workspaces remain listable (A-FLT-62).
                return null;
              }
            })
          );
          for (const item of batch) {
            if (item) loaded.push(item);
          }
        }
        // Recheck current membership after the final await so a removed Workspace is never disclosed (A-IDN-24, A-IDN-28).
        const readable = await stillReadableWorkspaces(context);
        return ListAuthorizedWorkspacesResponseSchema.parse({
          items: loaded
            .filter((entry) => readable.has(entry.workspaceId))
            .map((entry) => {
              const { lifecycleState: _ls, ...relation } = readWorkspaceRelationFromSnapshot(
                actor,
                entry.workspaceId
              );
              return AuthorizedWorkspaceSummarySchema.parse({
                ...relation,
                workspace: entry.workspace,
              });
            }),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.read': async ({ workspaceId }, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const administratorEligible = isCurrentDeploymentAdministrator(owner, actor);
        const relation = readWorkspaceRelationFromSnapshot(actor, workspaceId, true);
        const registered = resolveWorkspaceAuthoritySnapshot(dataRoot)?.workspaces[workspaceId];
        const pending = registered?.status === 'deleting';
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        if (
          pending &&
          (registered.deleteAfter !== 1 ||
            registered.lifecycleState !== 'archived' ||
            registered.generation !== target.generation ||
            caller.userId !== actor.userId ||
            (!relation.isOwner && !administratorEligible))
        )
          throw accessDenied();
        const projection = await getCoreStorageClient(dataRoot).read(
          target,
          workspaceStorageOperations.ops.productProjection,
          {
            dataRoot,
            caller,
            projection: {
              workspaceId,
              lifecycleState: relation.lifecycleState,
              ...(pending
                ? { mode: 'metadata' as const }
                : {
                    mode: 'read' as const,
                    viewer: buildViewerProjection(
                      workspaceId,
                      actor,
                      administratorEligible,
                      'read'
                    ),
                  }),
            },
          },
          { signal: context.signal }
        );
        if (projection.kind !== 'ready') {
          throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
        }
        if (pending) {
          // Deletion admission opens the status only. No Thread, Artifact or repository is visible.
          const membership = await readWorkspaceMemberStatusOffMain(
            dataRoot,
            workspaceId,
            actor.userId,
            caller,
            context.signal
          );
          if (relation.isOwner && membership?.status !== 'active') throw accessDenied();
          const current = await readCoreWorkspaceRegistryOffMain(dataRoot, {
            kind: 'registry',
            workspaceId,
          });
          if (
            current.kind !== 'registry' ||
            current.record?.status !== 'deleting' ||
            current.record.lifecycleState !== 'archived' ||
            !current.record.deleteAfter ||
            current.record.ownerUserId !== registered.ownerUserId ||
            current.record.registryRevision !== registered.revision ||
            current.record.activeDbGeneration !== target.generation
          )
            throw accessDenied();
          if (!context.recheckAdmission) throw accessDenied();
          await context.recheckAdmission();
          return WorkspaceReadResponseSchema.parse({
            ...asItStands(projection.metadata),
            counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: null },
            deletionPending: true,
            ownerUserId: relation.ownerUserId,
            membershipStatus: membership?.status ?? null,
            accessCause: relation.accessCause,
          });
        }
        const repositoryView = await repositorySupply.read(workspaceId, context);
        await context.recheckAdmission?.();
        const finalRelation = readWorkspaceRelationFromSnapshot(actor, workspaceId);
        if (relation.registryRevision !== finalRelation.registryRevision) throw accessDenied();
        const workspaceRecord = WorkspaceRecordSchema.parse({
          ...asItStands(projection.metadata),
          counts: {
            knowledgeEntryCount: await listedKnowledgeEntryCount(
              dataRoot,
              workspaceId,
              caller,
              context.signal
            ),
            threadCount: projection.visibleThreadCount ?? 0,
            artifactCount: projection.visibleOutputArtifactIds?.length ?? 0,
          },
        });
        return WorkspaceReadResponseSchema.parse({
          ...workspaceRecord,
          ownerUserId: finalRelation.ownerUserId,
          membershipStatus: finalRelation.membershipStatus,
          accessCause: finalRelation.accessCause,
          ...(repositoryView ? { repositorySupply: repositoryView } : {}),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.resources': async ({ workspaceId }, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const relation = readWorkspaceRelationFromSnapshot(actor, workspaceId, true);
        const headRes = await readHeadOffMain(dataRoot, workspaceId, caller, {
          signal: context.signal,
        });
        let knowledge: Array<{
          readonly id: string;
          readonly path: string;
          readonly content: string;
          readonly contentDigest: string;
        }> = [];
        if (headRes.head) {
          const loaded = await loadNotebookForHead(
            workspaceId,
            resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
            headRes.head
          );
          const snapshot = await loaded.notebook.readRevisionWithSourcesAsync(
            loaded.head.notebookCommit,
            { sources: false }
          );
          knowledge = Object.entries(snapshot.files)
            .map(([path, content]) => ({
              id: path.slice(0, -3),
              path,
              content,
              contentDigest: `sha256:${sha256Hex(content)}`,
            }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        }
        await context.recheckAdmission?.();
        const finalRelation = readWorkspaceRelationFromSnapshot(actor, workspaceId, true);
        if (relation.registryRevision !== finalRelation.registryRevision) throw accessDenied();
        return WorkspaceResourcesResponseSchema.parse({
          knowledge,
          skills: [],
          agents: projectAgentCatalogEntries(runtimeConfig.current().agentManifests),
          models: [],
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.update': async (input, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const { workspaceId, requestId, name, kind, channels } = input;
        await context.recheckAdmission?.();
        return await withWorkspaceUpdateGate(workspaceId, async () => {
          const client = getCoreStorageClient(dataRoot);
          // Exclude restore from target selection through publication and confirmation.
          const leaveWorkspace = client.enterWorkspace(workspaceId);
          try {
            const target = await workspaceTarget(dataRoot, workspaceId, {
              access: 'write',
              signal: context.signal,
            });
            const priorHold = shutdownFence.hasLiveOnlyRefusal(workspaceId);
            const priorBlock = runtimeConfig.isBlockingChannels(workspaceId);
            // Block pending releases before the write, even when this may be a repeat.
            if (channels === 'off') {
              runtimeConfig.blockChannels(workspaceId);
              shutdownFence.recordLiveOnlyRefusal(workspaceId);
            }
            const write = client.write(
              target,
              workspaceStorageOperations.ops.recordUpdate,
              {
                caller,
                update: {
                  dataRoot,
                  workspaceId,
                  requestId,
                  updatedAt: new Date().toISOString(),
                  ...(name !== undefined ? { name } : {}),
                  ...(kind !== undefined ? { kind } : {}),
                  ...(channels !== undefined ? { channels } : {}),
                  ...(input.expectedReadSet ? { expectedReadSet: input.expectedReadSet } : {}),
                },
              },
              { signal: context.signal }
            );
            const committed = await write.catch((error: unknown) => {
              if (channels !== 'off') throw error;
              const failure = projectOperationError(error);
              if (rejectedWorkspaceUpdate(error) || failure?.code === 'workspace_frozen') {
                // Roll back only what this request added, not a startup or live-only refusal.
                if (!priorHold) shutdownFence.markDurableRefusalRecorded(workspaceId);
                if (!priorBlock && !priorHold) runtimeConfig.unblockChannels(workspaceId);
                throw error;
              }
              // Without a durable record of the request, keep both the live block and the
              // live-only shutdown hold observable so cutover cannot drop this refusal.
              const { code, status } = failure ?? {
                code: 'recovery_required',
                status: 409,
              };
              throw new OperationError(
                code,
                'OpenKit could not confirm that it saved the refusal of Channels. This Workspace refuses them now, but possibly only until OpenKit stops. Refuse Channels again.',
                status,
                { cause: error }
              );
            });
            if (name !== undefined || channels !== undefined) {
              const { configSyncCompleted, settingsRevision } = committed.value;
              if (!configSyncCompleted || (channels !== undefined && !settingsRevision)) {
                throw new OperationError(
                  'recovery_required',
                  'Workspace update cannot prove whether SQLite configuration publication completed.',
                  409
                );
              }
              // recordUpdate projects the current settings head even for an older request.
              // Never patch it with that request's Channels choice or replay an old name.
              const rename = name !== undefined && !committed.replayed;
              if (settingsRevision && (channels !== undefined || rename)) {
                runtimeConfig.publishCommittedConfigRevision(
                  workspaceSettingsKey(workspaceId),
                  settingsRevision.document,
                  false,
                  {
                    revisionId: settingsRevision.revisionId,
                    documentDigest: settingsRevision.documentDigest,
                    ...(rename ? { workspaceName: name } : {}),
                  }
                );
              }
              if (channels !== undefined && settingsRevision) {
                // A new choice settles prior refusals only after installation. A repeat can
                // confirm a saved refusal but cannot discharge an unrecorded one with an allow.
                if (
                  !committed.replayed ||
                  (channels === 'off' &&
                    (!priorHold || settingsRevision.document.channels === 'off'))
                ) {
                  shutdownFence.markDurableRefusalRecorded(workspaceId);
                }
                if (
                  !shutdownFence.hasLiveOnlyRefusal(workspaceId) &&
                  runtimeConfig.isBlockingChannels(workspaceId)
                ) {
                  // Startup also blocks on unresolved Audit evidence, independently of the head.
                  if (
                    !committed.replayed ||
                    (await client.read(
                      target,
                      workspaceStorageOperations.ops.openChannelRefusal,
                      { workspaceId },
                      { signal: context.signal }
                    )) === false
                  ) {
                    runtimeConfig.unblockChannels(workspaceId);
                  }
                }
              }
              if (rename) {
                await publishActiveWorkspace(workspaceId, context.signal).catch(
                  (publishError: unknown) => {
                    throw new OperationError(
                      'recovery_required',
                      'Workspace configuration updated, but the running server did not take it over. Change the setting again.',
                      409,
                      { cause: publishError }
                    );
                  }
                );
              }
            }
            const administratorEligible = isCurrentDeploymentAdministrator(owner, actor);
            const projection = await client.read(
              target,
              workspaceStorageOperations.ops.productProjection,
              {
                dataRoot,
                caller,
                projection: {
                  workspaceId,
                  mode: 'read',
                  lifecycleState: 'active',
                  viewer: buildViewerProjection(workspaceId, actor, administratorEligible, 'read'),
                },
              },
              { signal: context.signal }
            );
            if (projection.kind !== 'ready') {
              throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
            }
            return WorkspaceRecordSchema.parse({
              ...asItStands(projection.metadata),
              counts: {
                knowledgeEntryCount: await listedKnowledgeEntryCount(
                  dataRoot,
                  workspaceId,
                  caller,
                  context.signal
                ),
                threadCount: projection.visibleThreadCount ?? 0,
                artifactCount: projection.visibleOutputArtifactIds?.length ?? 0,
              },
            });
          } finally {
            leaveWorkspace();
          }
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.dashboard': async ({ workspaceId }, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const administratorEligible = isCurrentDeploymentAdministrator(owner, actor);
        const relation = readWorkspaceRelationFromSnapshot(actor, workspaceId);
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const projection = await getCoreStorageClient(dataRoot).read(
          target,
          workspaceStorageOperations.ops.productProjection,
          {
            dataRoot,
            caller,
            projection: {
              workspaceId,
              mode: 'dashboard',
              lifecycleState: relation.lifecycleState,
              viewer: buildViewerProjection(workspaceId, actor, administratorEligible, 'dashboard'),
            },
          },
          { signal: context.signal }
        );
        if (projection.kind !== 'ready') {
          throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
        }
        const snapshot = runtimeConfig.current();
        const wsConfig = projectedWorkspaceSettings(snapshot, workspaceId)?.config;
        const counts = {
          threadCount: projection.visibleThreadCount ?? 0,
          artifactCount: projection.visibleOutputArtifactIds?.length ?? 0,
          knowledgeEntryCount: await listedKnowledgeEntryCount(
            dataRoot,
            workspaceId,
            caller,
            context.signal
          ),
        };
        return WorkspaceDashboardResponseSchema.parse({
          workspace: WorkspaceRecordSchema.parse({ ...asItStands(projection.metadata), counts }),
          counts: {
            ...counts,
            providerCount: snapshot.providerRegistry.list().length,
          },
          defaultContext: {
            agentId: wsConfig?.workspace.defaultAgentId ?? null,
          },
          agentHealth: projectAgentCatalogEntries(snapshot.agentManifests).map(
            ({ id, health }) => ({
              ...health,
              agentId: id,
            })
          ),
          recentThreads: projection.dashboard?.recentThreads ?? [],
          activeWork: [...(projection.dashboard?.activeWork ?? [])],
          recentCompletions: [...(projection.dashboard?.recentCompletions ?? [])],
          attentionNeeded: [...(projection.dashboard?.attentionNeeded ?? [])],
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.member-list': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: value.workspaceId,
        });
        if (reg.kind !== 'registry' || !reg.record) {
          return ListWorkspaceMembersResponseSchema.parse({ items: [] });
        }
        const target = await workspaceTarget(dataRoot, value.workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const items = await getCoreStorageClient(dataRoot).read(
          target,
          workspaceStorageOperations.ops.memberList,
          {
            workspaceId: value.workspaceId,
            caller: userCaller(actor, context),
          },
          { signal: context.signal }
        );
        const names = await lookupActiveDisplayNamesOffMain(
          dataRoot,
          items.filter((item) => item.status === 'active').map((item) => item.userId)
        );
        await context.recheckAdmission?.();
        return ListWorkspaceMembersResponseSchema.parse({
          items: items.map((item) => ({
            ...item,
            displayName: item.status === 'active' ? (names.get(item.userId) ?? null) : null,
          })),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.invitation-list': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId: value.workspaceId,
        });
        const target = await workspaceTarget(dataRoot, value.workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const client = getCoreStorageClient(dataRoot);
        const [items, members, projection] = await Promise.all([
          client.read(
            target,
            workspaceStorageOperations.ops.invitationList,
            { workspaceId: value.workspaceId, caller },
            { signal: context.signal }
          ),
          client.read(
            target,
            workspaceStorageOperations.ops.memberList,
            { workspaceId: value.workspaceId, caller },
            { signal: context.signal }
          ),
          reg.kind === 'registry' &&
          reg.record?.status === 'active' &&
          reg.record.lifecycleState === 'active'
            ? client
                .read(
                  target,
                  workspaceStorageOperations.ops.productProjection,
                  {
                    dataRoot,
                    caller: CORE_CALLER,
                    projection: {
                      workspaceId: value.workspaceId,
                      mode: 'metadata',
                      lifecycleState: 'active',
                    },
                  },
                  { signal: context.signal }
                )
                .catch((error: unknown) => {
                  if (
                    context.signal?.aborted ||
                    (error instanceof Error && error.name === 'AbortError')
                  ) {
                    throw error;
                  }
                  return null;
                })
            : Promise.resolve(null),
        ]);
        const workspaceName =
          projection?.kind === 'ready' && projection.metadata.status === 'active'
            ? safeDisplayLabel(projection.metadata.name, value.workspaceId)
            : null;
        const activeMemberIds = new Set(
          members.filter((member) => member.status === 'active').map((member) => member.userId)
        );
        const canSeeUser = (userId: string) =>
          userId === actor.userId || activeMemberIds.has(userId);
        const visibleUserIds = new Set<string>();
        for (const item of items) {
          if (item.effectiveStatus !== 'pending' && item.effectiveStatus !== 'accepted') continue;
          if (canSeeUser(item.inviterUserId)) visibleUserIds.add(item.inviterUserId);
          if (item.inviteeUserId && canSeeUser(item.inviteeUserId)) {
            visibleUserIds.add(item.inviteeUserId);
          }
        }
        const names = await lookupActiveDisplayNamesOffMain(dataRoot, visibleUserIds);
        await context.recheckAdmission?.();
        return ListWorkspaceInvitationsResponseSchema.parse({
          items: items.map((item) => {
            if (item.effectiveStatus !== 'pending' && item.effectiveStatus !== 'accepted') {
              return { ...item, workspaceName: null, inviterName: null, inviteeName: null };
            }
            return {
              ...item,
              workspaceName,
              inviterName: canSeeUser(item.inviterUserId)
                ? (names.get(item.inviterUserId) ?? null)
                : null,
              inviteeName:
                item.inviteeUserId !== null && canSeeUser(item.inviteeUserId)
                  ? (names.get(item.inviteeUserId) ?? null)
                  : null,
            };
          }),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.invitation-create': async (value, context) => {
      try {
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
        const isAdmin = isCurrentDeploymentAdministrator(owner, actor);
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
        await requireShareableWorkspace(workspaceId);
        const linkMode =
          request.delivery === 'link' || (!request.inviteeEmail && !request.inviteeUserId);
        let inviteeUserId: string | null = null;
        let inviteeActive = true;
        if (!linkMode) {
          if (request.inviteeUserId) {
            const found = await lookupCanonicalUserOffMain(dataRoot, {
              targetUserId: request.inviteeUserId,
            });
            inviteeUserId = found?.userId ?? null;
            inviteeActive = found?.status === 'active';
          } else if (request.inviteeEmail) {
            const lookup = await readCoreWorkspaceRegistryOffMain(dataRoot, {
              kind: 'email-lookup',
              email: request.inviteeEmail,
            });
            inviteeUserId = lookup.kind === 'email-lookup' ? lookup.userId : null;
            inviteeActive = lookup.kind === 'email-lookup' ? lookup.active : false;
          }
          if (!inviteeUserId) {
            await context.recheckAdmission?.();
            await workspaceTarget(dataRoot, workspaceId, {
              access: 'write',
              signal: context.signal,
            });
            throw new OperationError(
              'invitee_unavailable',
              APPROVED_STORAGE_REFUSALS.workspace_invitee_unavailable.message,
              APPROVED_STORAGE_REFUSALS.workspace_invitee_unavailable.status
            );
          }
        }
        const rawCode = linkMode ? generateWorkspaceInvitationCode() : undefined;
        const codeDigest = rawCode ? hashWorkspaceInvitationCode(rawCode) : null;
        const invitationId = deriveWorkspaceInvitationId(workspaceId, actorId, request.requestId);
        await context.recheckAdmission?.();
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationCreate,
          {
            caller: userCaller(actor, context),
            create: {
              workspaceId,
              invitationId,
              requestId: request.requestId,
              inviteeUserId,
              inviteeActive,
              codeDigest,
              expiresAt: request.expiresAt ?? null,
            },
          },
          { signal: context.signal }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
        await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
          workspaceId,
          action: 'workspace.invitation.create',
          actorUserId: actorId,
          ...(outcome.value.inviteeUserId ? { subjectUserId: outcome.value.inviteeUserId } : {}),
          requestId: request.requestId,
          resource: `workspace-invitation:${outcome.value.invitationId}`,
          resourceRevision: outcome.value.revision,
          summary: 'Workspace invitation created.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({
          invitation: outcome.value,
          ...(rawCode && !outcome.replayed
            ? { inviteLink: `${WORKSPACE_INVITATION_LINK_PATH}?code=${rawCode}` }
            : {}),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.invitation-preview': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const { userId } = actor;
        const codeDigest = hashWorkspaceInvitationCode(value.code);
        const { workspaceId, inviterUserId } = await withWorkerWorkspaceMembership(
          owner,
          { mode: 'all', codeDigest },
          () => findEligibleOffer(codeDigest, userId)
        );
        const registry = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId,
        });
        if (registry.kind !== 'registry' || registry.record?.lifecycleState !== 'active')
          throw accessDenied();
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const projection = await getCoreStorageClient(dataRoot).read(
          target,
          workspaceStorageOperations.ops.productProjection,
          {
            dataRoot,
            caller: CORE_CALLER,
            projection: { workspaceId, mode: 'metadata', lifecycleState: 'active' },
          },
          { signal: context.signal }
        );
        if (
          projection.kind !== 'ready' ||
          projection.metadata.kind === 'personal' ||
          projection.metadata.status !== 'active'
        ) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        return await withWorkerWorkspaceMembership(
          owner,
          {
            mode: 'workspace',
            workspaceId,
            actor,
            codeDigest,
            memberUserIds: [userId, inviterUserId],
            extraUserIds: [inviterUserId],
            includeAdminTokensForUserIds: [inviterUserId],
          },
          async () => {
            if (!context.isCurrentUserAuthorized?.()) throw accessDenied();
            const currentOffer = findEligibleOffer(codeDigest, userId, workspaceId);
            if (!inviterCanManage(dataRoot, currentOffer)) throw accessDenied();
            const inviterNames = await lookupActiveDisplayNamesOffMain(dataRoot, [
              currentOffer.inviterUserId,
            ]);
            const member = readLoadedMember(dataRoot, workspaceId, userId);
            return {
              workspaceId,
              workspaceName: safeDisplayLabel(projection.metadata.name, workspaceId),
              inviterName: inviterNames.get(currentOffer.inviterUserId) ?? null,
              membershipStatus: member?.status ?? null,
              ...(currentOffer.inviteeUserId === userId
                ? {
                    addressedInvitation: {
                      invitationId: currentOffer.invitationId,
                      revision: currentOffer.revision,
                    },
                  }
                : {}),
            };
          }
        );
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.invitation-redeem': async (value, context) => {
      try {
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
          owner,
          request.workspaceId
            ? { mode: 'workspace', workspaceId: request.workspaceId, codeDigest }
            : { mode: 'all', codeDigest },
          () => findLoadedInvitationByCodeDigest(dataRoot, codeDigest, request.workspaceId)
        );
        if (!resolvedOffer) {
          throw accessDenied();
        }
        await requireShareableWorkspace(resolvedOffer.workspaceId);
        if (
          resolvedOffer.effectiveStatus === 'pending' &&
          !(await withWorkerWorkspaceMembership(
            owner,
            {
              mode: 'workspace',
              workspaceId: resolvedOffer.workspaceId,
              memberUserIds: [resolvedOffer.inviterUserId],
              extraUserIds: [resolvedOffer.inviterUserId],
              includeAdminTokensForUserIds: [resolvedOffer.inviterUserId],
            },
            () => inviterCanManage(dataRoot, resolvedOffer)
          ))
        ) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        const target = await workspaceTarget(dataRoot, resolvedOffer.workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationRedeem,
          {
            caller: userCaller(actor, context),
            redeem: {
              workspaceId: resolvedOffer.workspaceId,
              invitationId: resolvedOffer.invitationId,
              requestId: request.requestId,
              codeDigest,
            },
          },
          { signal: context.signal }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, resolvedOffer.workspaceId);
        await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
          workspaceId: resolvedOffer.workspaceId,
          action: 'workspace.invitation.redeem',
          actorUserId: actorId,
          requestId: request.requestId,
          resource: `workspace-invitation:${outcome.value.invitationId}`,
          resourceRevision: outcome.value.revision,
          summary: 'Workspace invitation link redeemed.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.my-invitation-list': async (_value, context) => {
      try {
        const actor = publicOperationActor(context);
        const activeList = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'active-list',
        });
        const activeIds = new Set(
          activeList.kind === 'active-list'
            ? activeList.records
                .filter((row) => row.lifecycleState === 'active')
                .map((row) => row.workspaceId)
            : []
        );
        const invitations = listLoadedMyInvitations(dataRoot, actor.userId).filter((invitation) =>
          activeIds.has(invitation.workspaceId)
        );
        const byWorkspace = new Map<string, WorkspaceInvitation[]>();
        for (const invitation of invitations) {
          if (invitation.effectiveStatus !== 'pending' && invitation.effectiveStatus !== 'accepted')
            continue;
          const group = byWorkspace.get(invitation.workspaceId);
          if (group) group.push(invitation);
          else byWorkspace.set(invitation.workspaceId, [invitation]);
        }

        const resolvedById = new Map<
          string,
          {
            readonly invitation: WorkspaceInvitation;
            readonly workspaceName: string | null;
            readonly inviterUserId: string | null;
          }
        >();
        const visibleInviterIds = new Set<string>();
        const workspaceEntries = [...byWorkspace.entries()];
        for (let offset = 0; offset < workspaceEntries.length; offset += 4) {
          await Promise.all(
            workspaceEntries.slice(offset, offset + 4).map(async ([workspaceId, group]) => {
              try {
                const target = await workspaceTarget(dataRoot, workspaceId, {
                  access: 'read',
                  signal: context.signal,
                });
                const projection = await getCoreStorageClient(dataRoot).read(
                  target,
                  workspaceStorageOperations.ops.productProjection,
                  {
                    dataRoot,
                    caller: CORE_CALLER,
                    projection: { workspaceId, mode: 'metadata', lifecycleState: 'active' },
                  },
                  { signal: context.signal }
                );
                if (
                  projection.kind !== 'ready' ||
                  projection.metadata.kind === 'personal' ||
                  projection.metadata.status !== 'active'
                ) {
                  return;
                }
                const workspaceName = safeDisplayLabel(projection.metadata.name, workspaceId);
                const inviterIds = [...new Set(group.map((entry) => entry.inviterUserId))];
                await withWorkerWorkspaceMembership(
                  owner,
                  {
                    mode: 'workspace',
                    workspaceId,
                    actor,
                    inviteeUserId: actor.userId,
                    memberUserIds: [actor.userId, ...inviterIds],
                    extraUserIds: inviterIds,
                    includeAdminTokensForUserIds: inviterIds,
                  },
                  () => {
                    if (context.isCurrentUserAuthorized && !context.isCurrentUserAuthorized()) {
                      throw accessDenied();
                    }
                    const now = new Date();
                    const callerActive =
                      readLoadedMember(dataRoot, workspaceId, actor.userId)?.status === 'active';
                    for (const entry of group) {
                      const fresh = findLoadedInvitation(
                        dataRoot,
                        (candidate) =>
                          candidate.invitationId === entry.invitationId &&
                          candidate.workspaceId === workspaceId &&
                          candidate.inviteeUserId === actor.userId,
                        now
                      );
                      if (!fresh) continue;
                      if (fresh.effectiveStatus === 'pending') {
                        if (inviterCanManage(dataRoot, fresh)) {
                          visibleInviterIds.add(fresh.inviterUserId);
                          resolvedById.set(entry.invitationId, {
                            invitation: fresh,
                            workspaceName,
                            inviterUserId: fresh.inviterUserId,
                          });
                        } else {
                          resolvedById.set(entry.invitationId, {
                            invitation: fresh,
                            workspaceName: null,
                            inviterUserId: null,
                          });
                        }
                      } else if (fresh.effectiveStatus === 'accepted') {
                        if (callerActive) {
                          const inviterActiveMember =
                            fresh.inviterUserId === actor.userId ||
                            readLoadedMember(dataRoot, workspaceId, fresh.inviterUserId)?.status ===
                              'active';
                          if (inviterActiveMember) visibleInviterIds.add(fresh.inviterUserId);
                          resolvedById.set(entry.invitationId, {
                            invitation: fresh,
                            workspaceName,
                            inviterUserId: inviterActiveMember ? fresh.inviterUserId : null,
                          });
                        } else {
                          resolvedById.set(entry.invitationId, {
                            invitation: fresh,
                            workspaceName: null,
                            inviterUserId: null,
                          });
                        }
                      } else {
                        resolvedById.set(entry.invitationId, {
                          invitation: fresh,
                          workspaceName: null,
                          inviterUserId: null,
                        });
                      }
                    }
                  }
                );
              } catch (error) {
                if (
                  context.signal?.aborted ||
                  (error instanceof Error && error.name === 'AbortError') ||
                  (error instanceof OperationError && error.code === WORKSPACE_ACCESS_DENIED.code)
                ) {
                  throw error;
                }
                // Fail closed on any unreadable Workspace: its invitation labels stay null.
              }
            })
          );
        }

        const inviterNames = await lookupActiveDisplayNamesOffMain(dataRoot, visibleInviterIds);
        await context.recheckAdmission?.();
        return ListWorkspaceInvitationsResponseSchema.parse({
          items: invitations.map((entry) => {
            const resolved = resolvedById.get(entry.invitationId);
            const current = resolved?.invitation ?? entry;
            if (current.effectiveStatus !== 'pending' && current.effectiveStatus !== 'accepted') {
              return { ...current, workspaceName: null, inviterName: null };
            }
            return {
              ...current,
              workspaceName: resolved?.workspaceName ?? null,
              inviterName: resolved?.inviterUserId
                ? (inviterNames.get(resolved.inviterUserId) ?? null)
                : null,
            };
          }),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.my-invitation-accept': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const invitationId = value.invitationId;
        const request = AcceptWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(AcceptWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const existing = findLoadedInvitation(dataRoot, (inv) => inv.invitationId === invitationId);
        if (!existing) throw accessDenied();
        if (
          existing.effectiveStatus === 'pending' &&
          !(await withWorkerWorkspaceMembership(
            owner,
            {
              mode: 'workspace',
              workspaceId: existing.workspaceId,
              memberUserIds: [existing.inviterUserId],
              extraUserIds: [existing.inviterUserId],
              includeAdminTokensForUserIds: [existing.inviterUserId],
            },
            () => inviterCanManage(dataRoot, existing)
          ))
        ) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        const target = await workspaceTarget(dataRoot, existing.workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationAccept,
          {
            caller: userCaller(actor, context),
            transition: {
              workspaceId: existing.workspaceId,
              invitationId,
              requestId: request.requestId,
              expectedRevision: request.expectedRevision,
            },
          },
          { signal: context.signal }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, existing.workspaceId);
        await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
          workspaceId: existing.workspaceId,
          action: 'workspace.invitation.accept',
          actorUserId: actor.userId,
          requestId: request.requestId,
          resource: `workspace-invitation:${outcome.value.invitationId}`,
          resourceRevision: outcome.value.revision,
          summary: 'Workspace invitation accepted.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.my-invitation-decline': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const invitationId = value.invitationId;
        const request = DeclineWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(DeclineWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        const existing = findLoadedInvitation(dataRoot, (inv) => inv.invitationId === invitationId);
        if (!existing) throw accessDenied();
        await context.recheckAdmission?.();
        const target = await workspaceTarget(dataRoot, existing.workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationDecline,
          {
            caller: userCaller(actor, context),
            transition: {
              workspaceId: existing.workspaceId,
              invitationId,
              requestId: request.requestId,
              expectedRevision: request.expectedRevision,
            },
          },
          { signal: context.signal }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, existing.workspaceId);
        await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
          workspaceId: existing.workspaceId,
          action: 'workspace.invitation.decline',
          actorUserId: actor.userId,
          requestId: request.requestId,
          resource: `workspace-invitation:${outcome.value.invitationId}`,
          resourceRevision: outcome.value.revision,
          summary: 'Workspace invitation declined.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.invitation-revoke': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        const invitationId = value.invitationId;
        const existing = findLoadedInvitation(dataRoot, (inv) => inv.invitationId === invitationId);
        if (existing?.workspaceId !== workspaceId) throw accessDenied();
        const request = RevokeWorkspaceInvitationRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RevokeWorkspaceInvitationRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'write',
          signal: context.signal,
        });
        const outcome = await getCoreStorageClient(dataRoot).write(
          target,
          workspaceStorageOperations.ops.invitationRevoke,
          {
            caller: userCaller(actor, context),
            transition: {
              workspaceId,
              invitationId,
              requestId: request.requestId,
              expectedRevision: request.expectedRevision,
            },
          },
          { signal: context.signal }
        );
        invalidateWorkspaceMembershipSnapshot(dataRoot, workspaceId);
        await settleWorkspaceSharingServerAuditOffMain(dataRoot, {
          workspaceId,
          action: 'workspace.invitation.revoke',
          actorUserId: actor.userId,
          ...(outcome.value.inviteeUserId ? { subjectUserId: outcome.value.inviteeUserId } : {}),
          requestId: request.requestId,
          resource: `workspace-invitation:${outcome.value.invitationId}`,
          resourceRevision: outcome.value.revision,
          summary: 'Workspace invitation revoked.',
        });
        return WorkspaceInvitationMutationResponseSchema.parse({ invitation: outcome.value });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.member-remove': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        const memberUserId = value.targetUserId;
        const request = RemoveWorkspaceMemberRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RemoveWorkspaceMemberRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const member = await removeWorkspaceMemberOffMain(dataRoot, {
          caller: userCaller(actor, context),
          mode: 'remove',
          workspaceId,
          memberUserId,
          requestId: request.requestId,
          expectedRevision: request.expectedRevision,
        });
        return WorkspaceMemberMutationResponseSchema.parse({ member });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.leave': async (value, context) => {
      try {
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
        const currentlyAuthorized = isWorkspaceOperationAuthorized(owner, actor, workspaceId, {
          mutating: true,
          policyOperation: 'workspace.leave',
          ignoreServerRestrictions: true,
        });
        const removedSelf = readLoadedMember(dataRoot, workspaceId, actorId)?.status === 'removed';
        if (!currentlyAuthorized && !removedSelf) {
          throw accessDenied();
        }
        await context.recheckAdmission?.();
        const member = await removeWorkspaceMemberOffMain(dataRoot, {
          caller: userCaller(actor, context),
          mode: 'leave',
          workspaceId,
          memberUserId: actorId,
          requestId: request.requestId,
          expectedRevision: request.expectedRevision,
        });
        return WorkspaceMemberMutationResponseSchema.parse({ member });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.ownership-transfer': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const caller = userCaller(actor, context);
        const workspaceId = value.workspaceId;
        const request = TransferWorkspaceOwnershipRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(TransferWorkspaceOwnershipRequestSchema.shape, key)
            )
          )
        );
        await requireShareableWorkspace(workspaceId);
        await context.recheckAdmission?.();
        const updatedRegistry = await transferWorkspaceOwnershipOffMain(dataRoot, {
          caller,
          workspaceId,
          targetUserId: request.targetUserId,
          requestId: request.requestId,
          expectedRegistryRevision: request.expectedRegistryRevision,
        });
        const target = await workspaceTarget(dataRoot, workspaceId, {
          access: 'read',
          signal: context.signal,
        });
        const [projection, actorMember] = await Promise.all([
          getCoreStorageClient(dataRoot).read(
            target,
            workspaceStorageOperations.ops.productProjection,
            {
              dataRoot,
              caller,
              projection: {
                workspaceId,
                mode: 'list',
                lifecycleState: updatedRegistry.lifecycleState,
              },
            },
            { signal: context.signal }
          ),
          readWorkspaceMemberStatusOffMain(
            dataRoot,
            workspaceId,
            actor.userId,
            CORE_CALLER,
            context.signal
          ),
        ]);
        if (projection.kind !== 'ready') {
          throw new StoreRecordNotFoundError(`Workspace not found: ${workspaceId}`);
        }
        const administratorEligible = isCurrentDeploymentAdministrator(owner, actor);
        const workspace = WorkspaceRecordSchema.parse({
          ...asItStands(projection.metadata),
          counts: {
            knowledgeEntryCount: await listedKnowledgeEntryCount(
              dataRoot,
              workspaceId,
              caller,
              context.signal
            ),
            threadCount: projection.totalThreadCount ?? 0,
            artifactCount: projection.totalArtifactCount ?? 0,
          },
        });
        return WorkspaceOwnershipMutationResponseSchema.parse({
          workspace: AuthorizedWorkspaceSummarySchema.parse({
            ownerUserId: updatedRegistry.ownerUserId,
            registryRevision: updatedRegistry.registryRevision,
            isOwner: updatedRegistry.ownerUserId === actor.userId,
            membershipRevision: actorMember?.revision ?? null,
            membershipStatus: actorMember?.status ?? null,
            accessCause: administratorEligible ? 'administrator' : 'membership',
            workspace,
          }),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.access-recovery-read': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        await requireShareableWorkspace(workspaceId);
        const reg = await readCoreWorkspaceRegistryOffMain(dataRoot, {
          kind: 'registry',
          workspaceId,
        });
        if (reg.kind !== 'registry' || !reg.record || reg.record.lifecycleState === 'deleted') {
          throw accessDenied();
        }
        const adminMember =
          reg.record.activeDbGeneration !== null
            ? await readWorkspaceMemberStatusOffMain(
                dataRoot,
                workspaceId,
                actor.userId,
                CORE_CALLER,
                context.signal
              )
            : null;
        return WorkspaceAccessRecoveryResponseSchema.parse({
          recovery: {
            workspaceId,
            ownerUserId: reg.record.ownerUserId,
            administratorMembershipStatus: adminMember?.status ?? null,
            registryRevision: reg.record.registryRevision,
          },
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.access-recover': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        const workspaceId = value.workspaceId;
        await requireShareableWorkspace(workspaceId);
        const request = RecoverWorkspaceAccessRequestSchema.parse(
          Object.fromEntries(
            Object.entries(value).filter(([key]) =>
              Object.hasOwn(RecoverWorkspaceAccessRequestSchema.shape, key)
            )
          )
        );
        await context.recheckAdmission?.();
        const recovery = await recoverWorkspaceAccessOffMain(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId,
          action: request.action,
          requestId: request.requestId,
          expectedRegistryRevision: request.expectedRegistryRevision,
        });
        return WorkspaceAccessRecoveryResponseSchema.parse({ recovery });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.archive': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        if (context.modelRole === undefined) {
          throw new OperationError(
            'forbidden',
            'Missing admission modelRole; cannot verify cascade caller authority.',
            403
          );
        }
        return await archiveWorkspaceOffMain(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId: value.workspaceId,
          deleteAfter: value.deleteAfter,
          modelRole: context.modelRole,
          ...(value.confirmCascadeDigest !== undefined
            ? { confirmCascadeDigest: value.confirmCascadeDigest }
            : {}),
          readWorkspaceConnectedChannels,
          requestId: lifecycleRequestId(context),
          fileAdmission,
          signal: context.signal,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.unarchive': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await unarchiveWorkspaceOffMain(dataRoot, {
          caller: userCaller(actor, context),
          requestId: lifecycleRequestId(context),
          workspaceId: value.workspaceId,
          signal: context.signal,
          publishActiveWorkspace: (workspaceId) =>
            publishActiveWorkspace(workspaceId, context.signal),
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.delete': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        const deletion = await deleteWorkspaceOffMain(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId: value.workspaceId,
          expectedRegistryRevision: value.expectedRegistryRevision,
          confirmation: value.confirmation,
          requestId: lifecycleRequestId(context),
          fileAdmission,
          signal: context.signal,
        });
        return WorkspaceDeletionResponseSchema.parse({ deletion });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.backup-capture': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await captureWorkspaceBackupOffMain(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId: value.workspaceId,
          backupId: value.backupId,
          purpose: value.purpose,
          requestId: lifecycleRequestId(context),
          fileAdmission,
          signal: context.signal,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.backup-verify': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await verifyWorkspaceBackupOffMain(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId: value.workspaceId,
          backupId: value.backupId,
          signal: context.signal,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.backup-remove': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await removeWorkspaceBackup(dataRoot, {
          caller: userCaller(actor, context),
          workspaceId: value.workspaceId,
          backupId: value.backupId,
          confirmation: value.confirmation,
          requestId: lifecycleRequestId(context),
          recheck: context.recheckAdmission,
          signal: context.signal,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.export': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await exportWorkspaceOffMain({
          dataRoot,
          fileAdmission,
          workspaceId: value.workspaceId,
          caller: userCaller(actor, context),
          requestId: lifecycleRequestId(context),
          recheck: context.recheckAdmission,
          signal: context.signal,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.restore-confirm': async (value, context) => {
      try {
        if (
          context.kind !== 'public' ||
          context.modelRole !== null ||
          context.ingress === 'remote-mcp'
        )
          throw accessDenied();
        const actor = context.actor;
        await context.recheckAdmission?.();
        return await confirmWorkspaceRestore(dataRoot, actor, value);
      } catch (error) {
        throwWorkspaceError(error);
      }
    },

    'workspace.backup-restore-preview': (value, context) =>
      compareWorkspaceRestore(dataRoot, {
        ...restoreRequest(value.workspaceId, context),
        backupId: value.backupId,
        acceptDamagedState: value.acceptDamagedState,
      }).catch(throwWorkspaceError),

    'workspace.backup-restore': (value, context) =>
      checkWorkspaceRestoreChoice(dataRoot, {
        ...restoreRequest(value.workspaceId, context),
        backupId: value.backupId,
        requestId: value.requestId,
        confirmedChoice: value.confirmedChoice,
        acceptDamagedState: value.acceptDamagedState,
        fileAdmission,
        publishActiveWorkspace: (workspaceId) =>
          publishActiveWorkspace(workspaceId, context.signal),
        reloadRecoveredWorkspace,
        channelsBlocked: () => runtimeConfig.isBlockingChannels(value.workspaceId),
      }).catch(throwWorkspaceError),

    'workspace.recovery-inspect': (value, context) =>
      readWorkspaceRestoreResult(dataRoot, {
        ...restoreRequest(value.workspaceId, context),
        command: 'inspect',
        selector: value.selection,
      }).catch(throwWorkspaceError),

    'workspace.recovery-finish': async (value, context) => {
      if (value.moveTarget || value.targetW1Receipt)
        throw new OperationError(
          'invalid_request',
          'This version of OpenKit cannot move a Workspace to another server. Finish the restore without the move fields.',
          400
        );
      return recoverWorkspaceRestore(dataRoot, {
        ...restoreRequest(value.workspaceId, context),
        command: 'finish',
        selection: value.selection,
        requestId: lifecycleRequestId(context),
        fileAdmission,
        reloadRecoveredWorkspace,
        channelsBlocked: () => runtimeConfig.isBlockingChannels(value.workspaceId),
      }).catch(throwWorkspaceError);
    },

    'workspace.recovery-abandon': (value, context) =>
      recoverWorkspaceRestore(dataRoot, {
        ...restoreRequest(value.workspaceId, context),
        command: 'abandon',
        selection: value.selection,
        requestId: lifecycleRequestId(context),
        reloadRecoveredWorkspace,
      }).catch(throwWorkspaceError),

    'workspace.retire-quarantined': async (value, context) => {
      try {
        const actor = publicOperationActor(context);
        await context.recheckAdmission?.();
        return await retireQuarantinedWorkspace(dataRoot, {
          caller: userCaller(actor, context),
          request: value,
        });
      } catch (error) {
        throwWorkspaceError(error);
      }
    },
  };
}
