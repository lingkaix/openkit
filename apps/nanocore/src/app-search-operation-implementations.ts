import type { APP_SEARCH_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { workspaceIdForOwner } from '@openkit/protocol';
import { listOutputArtifacts } from './artifact-catalog.js';
import {
  isCurrentDeploymentAdministrator,
  isWorkspaceOperationAuthorized,
} from './auth/operation-authorizer.js';
import { isThreadVisible } from './auth/thread-visibility.js';
import { isScopeAdmitted } from './bootstrap/readiness.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import { type FamilyImplementations, publicOperationActor } from './operation-contract.js';
import { OperationError } from './operation-error.js';
import { prepareAuthorizedWorkspaceNotebookRead } from './retrieval-knowledge-adapter.js';
import {
  resolveWorkspaceKnowledgeRetrievalPagesAsync,
  retrieveWorkspaceKnowledge,
} from './storage/index-rebuild.js';
/** Searches only the admitted Workspace candidates and visible Thread-derived content. */
export function createAppSearchOperationImplementations(
  dependencies: Pick<OperationInvocationDependencies, 'coreDb' | 'store'>
) {
  return {
    'app.search': async (input, context) => {
      const query = input.query.trim().toLowerCase();

      if (!query) {
        return { items: [] };
      }

      const store = dependencies.store!;
      const actor = publicOperationActor(context);
      const userId = actor.userId;
      const administratorEligible = Boolean(
        dependencies.coreDb && isCurrentDeploymentAdministrator(dependencies.coreDb, actor)
      );
      if (context.scope.kind !== 'authorized-workspace-set')
        throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
      const dataRoot = store.getDataRoot();
      const workspaces = context.scope.workspaceIds
        .filter((workspaceId) => !dataRoot || isScopeAdmitted(dataRoot, 'workspace', workspaceId))
        .map((workspaceId) => store.getWorkspace(workspaceId));
      const matches = (value: string | null | undefined) => value?.toLowerCase().includes(query);
      const items: Array<{
        kind: 'workspace' | 'thread' | 'knowledge' | 'artifact' | 'item';
        id: string;
        title: string;
        workspaceId?: string;
        threadId?: string;
      }> = [];

      for (const workspace of workspaces) {
        if (matches(workspace.name)) {
          items.push({ kind: 'workspace', id: workspace.id, title: workspace.name });
        }

        const knowledgeReadable = dependencies.coreDb
          ? isWorkspaceOperationAuthorized(dependencies.coreDb, actor, workspace.id, {
              mutating: false,
              policyOperation: 'knowledge.read',
            })
          : false;
        if (knowledgeReadable) {
          const dataRoot = store.getDataRoot();
          if (!dataRoot)
            throw new OperationError(
              'data_root_required',
              'Knowledge retrieval requires durable storage.',
              409
            );
          const access = {
            store,
            coreDb: dependencies.coreDb,
            actor: context.actorRef,
            requestActor: actor,
          };
          const trace = await retrieveWorkspaceKnowledge({
            dataRoot,
            workspaceId: workspace.id,
            access,
            caller: 'app-api',
            query: input.query,
            limit: 20,
          });
          // Prepare immutable bytes here; the resolver still rechecks current disclosure authority.
          const notebookRead =
            trace.notebookRevision === null
              ? undefined
              : await prepareAuthorizedWorkspaceNotebookRead({
                  dataRoot,
                  workspaceId: workspace.id,
                  access,
                  notebookRevision: trace.notebookRevision,
                });
          const pages = await resolveWorkspaceKnowledgeRetrievalPagesAsync({
            dataRoot,
            workspaceId: workspace.id,
            access,
            caller: 'app-api',
            selection: trace,
            notebookRead,
          });
          if (!pages)
            throw new OperationError(
              'knowledge_retrieval_failed',
              'Knowledge source is unavailable.',
              503
            );
          for (const page of pages)
            items.push({
              kind: 'knowledge',
              id: page.knowledgePageId,
              title: page.title,
              workspaceId: workspace.id,
            });
        }

        for (const artifact of listOutputArtifacts(
          store,
          dependencies.coreDb,
          workspace.id,
          userId,
          administratorEligible
        )) {
          if (matches(artifact.title) || matches(artifact.summary)) {
            const result = {
              kind: 'artifact',
              id: artifact.id,
              title: artifact.title,
              workspaceId: workspace.id,
              ...(artifact.threadId ? { threadId: artifact.threadId } : {}),
            } as const;
            items.push(result);
          }
        }
      }

      for (const workspace of workspaces) {
        for (const thread of store.listThreads(workspace.id)) {
          if (!isThreadVisible(store, thread, userId, administratorEligible)) continue;
          if (matches(thread.name) || matches(thread.preview)) {
            items.push({
              kind: 'thread',
              id: thread.id,
              title: thread.name ?? thread.id,
              workspaceId: workspaceIdForOwner(thread.owner),
            });
          }

          for (const item of store.listThreadItems(workspace.id, thread.id)) {
            if ('text' in item && matches(item.text)) {
              items.push({
                kind: 'item',
                id: item.id,
                title: item.text ?? item.id,
                workspaceId: workspaceIdForOwner(item.owner),
                threadId: item.threadId,
              });
            }
          }
        }
      }

      return { items };
    },
  } satisfies FamilyImplementations<typeof APP_SEARCH_OPERATION_DEFINITIONS>;
}
