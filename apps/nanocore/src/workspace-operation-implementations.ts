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
  readAuthorizedWorkspaceNotebookPages,
} from './retrieval-knowledge-adapter.js';
import {
  IdempotencyKeyConflictError,
  type InflightIdempotentCommand,
  runIdempotentCommand,
} from './runtime/idempotent-command.js';
import { getControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import type { CoreDb } from './storage/db.js';
import { archiveWorkspace, unarchiveWorkspace } from './storage/workspace-lifecycle.js';
import { runWorkspaceInitialization } from './storage/workspace-owner-records.js';
import {
  publishWorkspaceOwnerMembership,
  reserveWorkspaceOwnerMembership,
} from './workspace-membership.js';
import {
  readAuthorizedWorkspaceRelation,
  readAuthorizedWorkspaces,
} from './workspace-sharing-operations.js';

/** Existing persistence and receipt owners used by Workspace commands. */
interface WorkspaceCommandDependencies {
  store: FsStore;
  coreDb: CoreDb | undefined;
  inflightCommands: WeakMap<FsStore, Map<string, InflightIdempotentCommand>>;
}

/** Projects current viewer-visible counts without rewriting retained history. */
function projectWorkspace(
  store: FsStore,
  coreDb: CoreDb | undefined,
  workspaceId: string,
  actor: Actor,
  administratorEligible: boolean
) {
  const workspace = store.getWorkspace(workspaceId);
  return WorkspaceRecordSchema.parse({
    ...workspace,
    counts: {
      ...workspace.counts,
      knowledgeEntryCount: store.getDataRoot()
        ? readAuthorizedWorkspaceNotebookPages({
            dataRoot: store.getDataRoot()!,
            workspaceId,
            access: {
              store,
              coreDb,
              actor: { kind: 'user', id: actor.userId },
              requestActor: actor,
            },
          }).pages.length
        : store.getWorkspaceResources(workspaceId).knowledge.length,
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
    },
  });
}

/** Projects admitted viewer counts and keeps known missing-record refusals. */
function readWorkspace(
  store: FsStore,
  coreDb: CoreDb | undefined,
  workspaceId: string,
  actor: Actor,
  administratorEligible: boolean
) {
  try {
    return projectWorkspace(store, coreDb, workspaceId, actor, administratorEligible);
  } catch (error) {
    workspaceCommandFailure(error, 'not_found');
  }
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
        () => projectWorkspace(store, coreDb, workspace.id, actor, administratorEligible)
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
      return projectWorkspace(
        store,
        coreDb,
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
  return {
    'workspace.create': (input, context) =>
      createWorkspace(
        input,
        workspaceDependencies,
        publicOperationActor(context),
        administrator(context),
        context.recheckAdmission
      ),
    'workspace.read': (input, context) => {
      const actor = publicOperationActor(context);
      const relation = readAuthorizedWorkspaceRelation(
        dependencies.coreDb!,
        actor,
        input.workspaceId
      );
      return {
        ...readWorkspace(
          dependencies.store!,
          dependencies.coreDb,
          input.workspaceId,
          actor,
          administrator(context)
        ),
        ownerUserId: relation.ownerUserId,
        membershipStatus: relation.membershipStatus,
        accessCause: relation.accessCause,
      };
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
    'workspace.dashboard': (input, context) =>
      readWorkspaceDashboard({
        ...input,
        ...workspaceDependencies,
        actor: publicOperationActor(context),
        runtimeConfigManager: dependencies.runtimeConfigManager!,
        administratorEligible: administrator(context),
      }),
    'workspace.list': async (_input, context) => {
      try {
        const workspaceIds =
          context.scope.kind === 'authorized-workspace-set' ? context.scope.workspaceIds : [];
        const store = dependencies.store!;
        const actor = publicOperationActor(context);
        const dataRoot = store.getDataRoot();
        if (!dataRoot)
          return readAuthorizedWorkspaces(dependencies.coreDb!, store, actor, workspaceIds);
        const targets = workspaceIds.map((workspaceId) => ({
          dataRoot,
          workspaceId,
          access: {
            store,
            coreDb: dependencies.coreDb,
            actor: { kind: 'user' as const, id: actor.userId },
            requestActor: actor,
          },
        }));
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
          return { target, notebookRead: await prepareAuthorizedWorkspaceNotebookRead(target) };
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
        const knowledgeCounts = new Map<string, number>();
        for (const entry of prepared) {
          if (!entry || !current.has(entry.target.workspaceId)) continue;
          knowledgeCounts.set(
            entry.target.workspaceId,
            readAuthorizedWorkspaceNotebookPages({
              ...entry.target,
              notebookRead: entry.notebookRead,
              requirePreparedMatch: true,
            }).pages.length
          );
        }
        return readAuthorizedWorkspaces(
          dependencies.coreDb!,
          store,
          actor,
          [...knowledgeCounts.keys()],
          knowledgeCounts
        );
      } catch (error) {
        if (error instanceof StoreRecordNotFoundError)
          throw new OperationError('not_found', error.message, 404, { cause: error });
        throw error;
      }
    },
    'workspace.resources': async (input) => {
      try {
        return await dependencies.store!.getWorkspaceResources(input.workspaceId);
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
