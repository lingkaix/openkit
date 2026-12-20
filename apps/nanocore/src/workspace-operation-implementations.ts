import type { WORKSPACE_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  type CreateWorkspaceRequestSchema,
  type UpdateWorkspaceRequestSchema,
  WorkspaceRecordSchema,
} from '@openkit/protocol';
import type { z } from 'zod';
import { readWorkspaceDashboard } from './app-dashboard.js';
import { listOutputArtifacts } from './artifact-catalog.js';
import type { Actor } from './auth/identity.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
} from './auth/operation-authorizer.js';
import { isThreadVisible } from './auth/thread-visibility.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import { KernelCommandError } from './generative-kernel/errors.js';
import { KnowledgePageValidationError } from './knowledge/okf.js';
import type { FsStore } from './lib/store.js';
import { StoreRecordNotFoundError } from './lib/store.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { type FamilyImplementations, publicOperationActor } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import {
  prepareAuthorizedWorkspaceNotebookRead,
  prepareWorkspaceNotebookWorkHandoffs,
  readAuthorizedWorkspaceNotebookPages,
  readAuthorizedWorkspaceNotebookPagesAsync,
} from './retrieval-knowledge-adapter.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import type { CoreDb } from './storage/db.js';
import type {
  WorkspaceProductProjectionInput,
  WorkspaceProductProjectionResult,
} from './storage/workspace-file-records.js';
import { archiveWorkspace, unarchiveWorkspace } from './storage/workspace-lifecycle.js';
import {
  quickChatWorkspaceIdForUser,
  runWorkspaceInitialization,
} from './storage/workspace-owner-records.js';
import {
  publishWorkspaceOwnerMembership,
  reserveWorkspaceOwnerMembership,
} from './workspace-membership.js';
import { getWorkspaceRegistryLifecycleFact } from './workspace-sharing.js';
import {
  readAuthorizedWorkspaceRelation,
  readAuthorizedWorkspaces,
  refuseMissingWorkspaceDatabase,
} from './workspace-sharing-operations.js';

/** Existing persistence and receipt owners used by Workspace commands. */
interface WorkspaceCommandDependencies {
  store: FsStore;
  coreDb: CoreDb | undefined;
  inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
}

/** Keep only immutable content across the worker hop. Counts always use live disclosure checks. */
function notebookTarget(
  { store, coreDb }: WorkspaceCommandDependencies,
  workspaceId: string,
  actor: Actor,
  dataRoot: string,
  verifiedWorkspaceMetadata?: { readonly id: string; readonly importedFrom?: unknown }
) {
  return {
    dataRoot,
    workspaceId,
    ...(verifiedWorkspaceMetadata ? { verifiedWorkspaceMetadata } : {}),
    access: {
      store,
      coreDb,
      actor: { kind: 'user' as const, id: actor.userId },
      requestActor: actor,
    },
  };
}

/** Reads verified Workspace metadata and bounded product projections on the Storage Read Worker (MT-05). */
async function readWorkspaceProductProjectionAsync(
  dependencies: WorkspaceCommandDependencies,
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

function buildViewerProjectionInput(
  dependencies: WorkspaceCommandDependencies,
  dataRoot: string,
  workspaceId: string,
  actor: Actor,
  administratorEligible: boolean,
  mode: 'read' | 'dashboard'
): NonNullable<WorkspaceProductProjectionInput['viewer']> {
  const { store, coreDb } = dependencies;
  let policy: ReturnType<FsStore['getWorkspaceResourceAccess']> | null = null;
  let policyUnavailable = false;
  try {
    policy = store.getWorkspaceResourceAccess(workspaceId);
  } catch {
    policyUnavailable = true;
  }
  const artifacts = store.listArtifacts(workspaceId);
  const artifactOrigins = artifacts.map((artifact) => ({
    id: artifact.id,
    originKind: artifact.origin.kind,
    threadId: artifact.threadId,
    turnId: artifact.turnId,
    originThreadId: artifact.origin.kind === 'turn-output' ? artifact.origin.threadId : null,
    originTurnId: artifact.origin.kind === 'turn-output' ? artifact.origin.turnId : null,
    updatedAt: artifact.updatedAt,
    summary: artifact.summary,
  }));
  const personalWorkspaceId = quickChatWorkspaceIdForUser(actor.userId, dataRoot);
  if (mode === 'read') {
    return {
      userId: actor.userId,
      administratorEligible,
      personalWorkspaceId,
      policy,
      hasPolicyProjection: true,
      policyUnavailable,
      artifactOrigins,
    };
  }
  const approvalDecisionAuthorized =
    coreDb === undefined ||
    isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
      mutating: true,
      policyOperation: 'approval.respond',
    });
  const turnDecisionAuthorized =
    coreDb === undefined ||
    isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
      mutating: true,
      policyOperation: 'turn.run',
    });
  return {
    userId: actor.userId,
    administratorEligible,
    personalWorkspaceId,
    policy,
    hasPolicyProjection: true,
    policyUnavailable,
    approvalDecisionAuthorized,
    turnDecisionAuthorized,
    artifactOrigins,
  };
}

async function prepareInventory(target: ReturnType<typeof notebookTarget>) {
  const notebookRead = await prepareAuthorizedWorkspaceNotebookRead(target, 'inventory');
  const readNativeBackendHandoff = await prepareWorkspaceNotebookWorkHandoffs(target, notebookRead);
  return {
    ...target,
    notebookRead,
    readNativeBackendHandoff,
    requirePreparedMatch: true,
  };
}

/** Consumes an already asynchronously verified inventory without synchronous Main SQLite head reads. */
function inventoryCount(prepared: Awaited<ReturnType<typeof prepareInventory>>) {
  return readAuthorizedWorkspaceNotebookPages(prepared).pages.length;
}

/** Projects current viewer-visible counts without rewriting retained history. */
function projectWorkspace(
  store: FsStore,
  coreDb: CoreDb | undefined,
  workspaceId: string,
  actor: Actor,
  administratorEligible: boolean,
  knowledgeEntryCount: number
) {
  const counts = {
    knowledgeEntryCount,
    threadCount: store
      .listThreads(workspaceId)
      .filter((thread) => isThreadVisible(store, thread, actor.userId, administratorEligible))
      .length,
    artifactCount: listOutputArtifacts(
      store,
      coreDb,
      workspaceId,
      actor.userId,
      administratorEligible
    ).length,
  };
  return WorkspaceRecordSchema.parse(store.getWorkspace(workspaceId, counts));
}

/** Command responses stay inside their existing post-commit membership decision. */
async function projectCommandResult(
  dependencies: WorkspaceCommandDependencies,
  workspaceId: string,
  actor: Actor,
  administratorEligible: boolean
) {
  const { store, coreDb } = dependencies;
  const dataRoot = store.getDataRoot();
  const count = dataRoot
    ? (
        await readAuthorizedWorkspaceNotebookPagesAsync(
          notebookTarget(dependencies, workspaceId, actor, dataRoot)
        )
      ).pages.length
    : store.getWorkspaceResources(workspaceId).knowledge.length;
  return projectWorkspace(store, coreDb, workspaceId, actor, administratorEligible, count);
}

/** Creates or replays the existing actor-owned Workspace command. */
async function createWorkspace(
  input: z.infer<typeof CreateWorkspaceRequestSchema>,
  dependencies: WorkspaceCommandDependencies,
  actor: Actor,
  administratorEligible: boolean,
  recheckAdmission?: () => Promise<void>
) {
  const { store, coreDb, inflightCommands } = dependencies;
  try {
    const workspace = await runIdempotentCommand({
      store,
      recheckAdmission,
      inflightCommands,
      command: 'workspace.create',
      requestId: input.requestId,
      scope: { userId: actor.userId },
      input: input,
      responseKind: 'workspace',
      execute: async (receipt) => {
        const prepare = () =>
          store.createWorkspace(
            input.name,
            {
              requestId: input.requestId,
              producer: { kind: 'user', id: actor.userId },
              instructionReference: `workspace.create:${input.requestId}`,
            },
            coreDb
              ? {
                  reserve: (workspaceId) =>
                    reserveWorkspaceOwnerMembership({
                      coreDb,
                      ownerUserId: actor.userId,
                      workspaceId,
                    }),
                  publish: (workspaceId) =>
                    publishWorkspaceOwnerMembership({
                      coreDb,
                      ownerUserId: actor.userId,
                      workspaceId,
                      reserved: true,
                    }),
                }
              : undefined
          );
        const workspace = WorkspaceRecordSchema.parse(
          coreDb
            ? await runWorkspaceInitialization(
                getControlStoreWorkerClient(),
                coreDb.dataRoot,
                prepare
              )
            : await prepare()
        );

        if (store.getDataRoot() !== null) {
          const { responseKind, ...originalReceipt } = receipt;
          await store.publishCommandReceipt({
            ...originalReceipt,
            command: 'workspace.create',
            scope: { userId: actor.userId },
            response: { kind: 'workspace', id: workspace.id },
          });
        }
        return workspace;
      },
      replay: (record) => WorkspaceRecordSchema.parse(store.getWorkspace(record.response.id)),
      responseId: (result) => result.id,
    });

    // W1 can publish a Workspace after the entry's membership read.
    try {
      return await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: workspace.id, memberUserIds: [actor.userId] },
        () => projectCommandResult(dependencies, workspace.id, actor, administratorEligible)
      );
    } catch (error) {
      throw new OperationError('workspace_create_failed', 'Count projection unavailable.', 404, {
        cause: error,
      });
    }
  } catch (error) {
    workspaceCommandFailure(error, 'workspace_create_failed');
  }
}

/** Updates or replays the existing Workspace command with its original logical input hash. */
async function updateWorkspace(
  input: z.infer<typeof UpdateWorkspaceRequestSchema> & { workspaceId: string },
  dependencies: WorkspaceCommandDependencies,
  actor: Actor,
  administratorEligible: boolean
) {
  const { store, coreDb, inflightCommands } = dependencies;
  const { workspaceId, ...body } = input;
  try {
    const workspace = await runIdempotentCommand({
      store,
      inflightCommands,
      command: 'workspace.update',
      requestId: body.requestId,
      scope: { workspaceId },
      input: { ...body, workspaceId },
      responseKind: 'workspace',
      execute: async (receipt) => {
        if (
          store.getDataRoot() !== null &&
          (!coreDb ||
            !authorizeWorkspace(coreDb, actor, workspaceId, {
              policyOperation: 'workspace.lifecycle',
              mutating: true,
            }))
        )
          throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
        const workspace = WorkspaceRecordSchema.parse(
          await store.updateWorkspace(workspaceId, body)
        );
        if (store.getDataRoot() !== null) {
          const { responseKind, ...originalReceipt } = receipt;
          await store.publishCommandReceipt({
            ...originalReceipt,
            command: 'workspace.update',
            scope: { workspaceId },
            response: { kind: 'workspace', id: workspace.id },
          });
        }
        return workspace;
      },
      replay: (record) => WorkspaceRecordSchema.parse(store.getWorkspace(record.response.id)),
      responseId: (result) => result.id,
    });

    // The receipt is already owned by the command; a failed viewer projection does not undo it.
    try {
      return await projectCommandResult(
        dependencies,
        workspace.id,
        actor,
        coreDb ? isCurrentDeploymentAdministrator(coreDb, actor) : administratorEligible
      );
    } catch (error) {
      throw new OperationError('workspace_update_failed', 'Count projection unavailable.', 404, {
        cause: error,
      });
    }
  } catch (error) {
    workspaceCommandFailure(error, 'workspace_update_failed');
  }
}

/** Joins Workspace commands and reads to their existing receipts, viewer projection and admitted-set owners. */
export function createWorkspaceOperationImplementations(
  dependencies: Pick<
    OperationInvocationDependencies,
    | 'coreDb'
    | 'store'
    | 'inflightCommands'
    | 'runtimeConfigManager'
    | 'diagnosticsServices'
    | 'fileAdmission'
    | 'turnExecutor'
  >
) {
  const workspaceDependencies = {
    store: dependencies.store!,
    coreDb: dependencies.coreDb,
    inflightCommands: dependencies.inflightCommands!,
  };
  const administrator = (context: AdmittedOperationContext) =>
    isCurrentDeploymentAdministrator(dependencies.coreDb!, publicOperationActor(context));
  const prepareRead = async (
    workspaceId: string,
    context: AdmittedOperationContext,
    projectionMode: 'metadata' | 'read' | 'dashboard'
  ) => {
    const actor = publicOperationActor(context);
    const { store } = workspaceDependencies;
    const root = store.getDataRoot();
    if (!root) return { actor, prepared: undefined, projection: undefined };
    const initialProjection = await readWorkspaceProductProjectionAsync(
      workspaceDependencies,
      root,
      { workspaceId, mode: 'metadata' }
    );
    const prepared = await prepareInventory(
      notebookTarget(workspaceDependencies, workspaceId, actor, root, initialProjection.metadata)
    );
    await context.recheckAdmission?.();
    const administratorEligible = administrator(context);
    const projectionInput: WorkspaceProductProjectionInput =
      projectionMode === 'metadata'
        ? { workspaceId, mode: 'metadata' }
        : {
            workspaceId,
            mode: projectionMode,
            viewer: buildViewerProjectionInput(
              workspaceDependencies,
              root,
              workspaceId,
              actor,
              administratorEligible,
              projectionMode
            ),
          };
    const [verifiedNotebookRead, projection] = await Promise.all([
      prepareAuthorizedWorkspaceNotebookRead(prepared, 'verify'),
      readWorkspaceProductProjectionAsync(workspaceDependencies, root, projectionInput),
    ]);
    return {
      actor,
      prepared: {
        ...prepared,
        verifiedWorkspaceMetadata: projection.metadata,
        notebookRead: verifiedNotebookRead,
      },
      projection,
    };
  };
  return {
    'workspace.create': (input, context) =>
      createWorkspace(
        input,
        workspaceDependencies,
        publicOperationActor(context),
        administrator(context),
        context.recheckAdmission
      ),
    'workspace.read': async ({ workspaceId }, context) => {
      try {
        const { actor, prepared, projection } = await prepareRead(workspaceId, context, 'read');
        const knowledgeEntryCount = prepared
          ? inventoryCount(prepared)
          : workspaceDependencies.store.getWorkspaceResources(workspaceId).knowledge.length;
        const relation = readAuthorizedWorkspaceRelation(dependencies.coreDb!, actor, workspaceId);
        const workspaceRecord = projection
          ? WorkspaceRecordSchema.parse({
              ...projection.metadata,
              counts: {
                knowledgeEntryCount,
                threadCount: projection.visibleThreadCount ?? 0,
                artifactCount: projection.visibleOutputArtifactIds?.length ?? 0,
              },
            })
          : projectWorkspace(
              workspaceDependencies.store,
              dependencies.coreDb,
              workspaceId,
              actor,
              administrator(context),
              knowledgeEntryCount
            );
        return {
          ...workspaceRecord,
          ownerUserId: relation.ownerUserId,
          membershipStatus: relation.membershipStatus,
          accessCause: relation.accessCause,
        };
      } catch (error) {
        workspaceCommandFailure(error, 'not_found');
      }
    },
    'workspace.update': (input, context) =>
      updateWorkspace(
        input,
        workspaceDependencies,
        publicOperationActor(context),
        administrator(context)
      ),
    'workspace.archive': (input, context) => {
      const release = dependencies.diagnosticsServices?.releaseIdentity;
      return archiveWorkspace(
        {
          coreDb: dependencies.coreDb!,
          store: dependencies.store!,
          workspaceId: input.workspaceId,
          deletion:
            dependencies.fileAdmission && release?.sourceCommit
              ? {
                  admission: dependencies.fileAdmission,
                  release: {
                    version: release.releaseTag ?? 'source',
                    buildId: release.sourceCommit,
                  },
                }
              : undefined,
        },
        publicOperationActor(context),
        input.deleteAfter ?? false
      );
    },
    'workspace.unarchive': (input, context) =>
      unarchiveWorkspace(
        {
          coreDb: dependencies.coreDb!,
          store: dependencies.store!,
          workspaceId: input.workspaceId,
        },
        publicOperationActor(context)
      ),
    'workspace.dashboard': async ({ workspaceId }, context) => {
      try {
        const { actor, prepared, projection } = await prepareRead(
          workspaceId,
          context,
          'dashboard'
        );
        const resources = workspaceDependencies.store.getWorkspaceResources(
          workspaceId,
          prepared?.notebookRead.selection,
          projection?.metadata.id
        );
        return readWorkspaceDashboard({
          workspaceId,
          ...workspaceDependencies,
          actor,
          resources,
          knowledgeEntryCount: prepared ? inventoryCount(prepared) : resources.knowledge.length,
          runtimeConfigManager: dependencies.runtimeConfigManager!,
          administratorEligible: administrator(context),
          ...(projection?.dashboard
            ? {
                preloadedProjection: {
                  workspace: projection.metadata,
                  visibleThreadCount: projection.visibleThreadCount ?? 0,
                  visibleOutputArtifactCount: projection.visibleOutputArtifactIds?.length ?? 0,
                  recentThreads: projection.dashboard.recentThreads,
                  activeWork: [...projection.dashboard.activeWork],
                  recentCompletions: [...projection.dashboard.recentCompletions],
                  attentionNeeded: [...projection.dashboard.attentionNeeded],
                },
              }
            : {}),
        });
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('not_found', error.message, 404, { cause: error });
        throw error;
      }
    },
    'workspace.list': async (_input, context) => {
      try {
        const workspaceIds =
          context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
        const store = dependencies.store!;
        const actor = publicOperationActor(context);
        const dataRoot = store.getDataRoot();
        if (!dataRoot)
          return readAuthorizedWorkspaces(dependencies.coreDb!, store, actor, workspaceIds);
        const targets = workspaceIds.map((workspaceId) =>
          notebookTarget(workspaceDependencies, workspaceId, actor, dataRoot)
        );
        // Later batches start after an await. Admit only the key about to be prepared.
        const prepare = async (target: (typeof targets)[number]) => {
          const { workspaceId } = target;
          if (
            !authorizeWorkspace(dependencies.coreDb!, actor, workspaceId, {
              policyOperation: 'workspace.read',
              mutating: false,
            })
          )
            return;
          const initialProjection = await readWorkspaceProductProjectionAsync(
            workspaceDependencies,
            dataRoot,
            { workspaceId, mode: 'metadata' }
          );
          return prepareInventory({
            ...target,
            verifiedWorkspaceMetadata: initialProjection.metadata,
          });
        };
        const prepared = [];
        // Bound Git children without serializing every Workspace on the request path.
        for (let offset = 0; offset < targets.length; offset += 4) {
          prepared.push(
            ...(await Promise.all(
              targets.slice(offset, offset + 4).map((target) =>
                offset === 0
                  ? prepare(target)
                  : withWorkerWorkspaceMembership(
                      dependencies.coreDb,
                      {
                        mode: 'workspace',
                        workspaceId: target.workspaceId,
                        memberUserIds: [actor.userId],
                        actor: {
                          kind: actor.kind,
                          userId: actor.userId,
                          ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
                          ...(actor.tokenId ? { tokenId: actor.tokenId } : {}),
                          ...(actor.tokenScope ? { tokenScope: actor.tokenScope } : {}),
                          ...(actor.tokenWorkspaceIds
                            ? { tokenWorkspaceIds: [...actor.tokenWorkspaceIds] }
                            : {}),
                          ...(actor.adminTokenId ? { adminTokenId: actor.adminTokenId } : {}),
                        },
                      },
                      () => prepare(target)
                    )
              )
            ))
          );
        }
        await context.recheckAdmission?.();
        const current = new Set(
          context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : []
        );
        const retained = prepared.filter((entry): entry is NonNullable<typeof entry> =>
          Boolean(entry && current.has(entry.workspaceId))
        );
        const verified = [];
        // Bound verification fan-out to stay well within the 64-read client cap while preserving order.
        for (let offset = 0; offset < retained.length; offset += 4) {
          verified.push(
            ...(await Promise.all(
              retained.slice(offset, offset + 4).map(async (entry) => {
                const [notebookRead, projection] = await Promise.all([
                  prepareAuthorizedWorkspaceNotebookRead(entry, 'verify'),
                  readWorkspaceProductProjectionAsync(workspaceDependencies, dataRoot, {
                    workspaceId: entry.workspaceId,
                    mode: 'list',
                  }),
                ]);
                return {
                  ...entry,
                  verifiedWorkspaceMetadata: projection.metadata,
                  notebookRead,
                  projection,
                };
              })
            ))
          );
        }
        // Recheck current membership after the final await so a Workspace removed during
        // verification is never disclosed (A-IDN-24, A-IDN-28).
        await context.recheckAdmission?.();
        const finalAuthorized = new Set(
          context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : []
        );
        const admitted = verified.filter((entry) => finalAuthorized.has(entry.workspaceId));
        const knowledgeCounts = new Map<string, number>();
        const preloadedWorkspaces = new Map<string, ReturnType<FsStore['getWorkspace']>>();
        for (const entry of admitted) {
          const knowledgeEntryCount = inventoryCount(entry);
          knowledgeCounts.set(entry.workspaceId, knowledgeEntryCount);
          preloadedWorkspaces.set(
            entry.workspaceId,
            WorkspaceRecordSchema.parse({
              ...entry.projection.metadata,
              counts: {
                knowledgeEntryCount,
                threadCount: entry.projection.totalThreadCount ?? 0,
                artifactCount: store.listArtifacts(entry.workspaceId).length,
              },
            })
          );
        }
        return readAuthorizedWorkspaces(
          dependencies.coreDb!,
          store,
          actor,
          [...knowledgeCounts.keys()],
          knowledgeCounts,
          preloadedWorkspaces
        );
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('not_found', error.message, 404, { cause: error });
        throw error;
      }
    },
    'workspace.resources': async (input, context) => {
      try {
        const { prepared, projection } = await prepareRead(input.workspaceId, context, 'metadata');
        return dependencies.store!.getWorkspaceResources(
          input.workspaceId,
          prepared?.notebookRead.selection,
          projection?.metadata.id
        );
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('not_found', error.message, 404, { cause: error });
        throw error;
      }
    },
  } satisfies FamilyImplementations<typeof WORKSPACE_OPERATION_DEFINITIONS>;
}

/** Classifies known Workspace command refusals; unknown execution failures stay unknown. */
function workspaceCommandFailure(error: unknown, missingCode: string): never {
  if (error instanceof OperationError) throw error;
  if (error instanceof KernelCommandError) {
    const details = {
      ...(error.limit === undefined ? {} : { limit: error.limit }),
      ...(error.maximum === undefined ? {} : { maximum: error.maximum }),
    };
    throw new OperationError(error.code, error.message, error.status, {
      cause: error,
      ...(Object.keys(details).length ? { details } : {}),
      ...(error.path === undefined ? {} : { path: [error.path] }),
    });
  }
  if (error instanceof KnowledgePageValidationError || error instanceof IdempotencyKeyConflictError)
    throw new OperationError(error.code, error.message, error.status, { cause: error });
  if (error instanceof StoreRecordNotFoundError)
    throw new OperationError(missingCode, error.message, 404, { cause: error });
  throw error;
}
