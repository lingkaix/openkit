import {
  APP_SEARCH_RESULT_LIMIT,
  type SearchSource,
  type SearchSourceResult,
} from '../entry/app-search.js';
import { publicOperationActor } from '../operation-contract.js';
import { isWorkspaceOperationAuthorized } from '../policy/operation-authorizer.js';
import { fileWorkerSearchKnowledgePages } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { mayRead } from './notebook-audience.js';
import { indexActiveSuppressions } from './suppression-impact.js';
import {
  loadNotebookForHead,
  mapKnowledgeError,
  readHeadOffMain,
  viewOf,
} from './workspace-knowledge-service.js';

/**
 * Searches Workspace Knowledge pages strictly off the Main thread (page bodies stay inside the
 * file worker) and returns only pages the caller is currently authorized to read: `knowledge.read`
 * Policy, and everything that the page came from through every page that it cites.
 */
export function searchWorkspaceKnowledge(dataRoot: string): SearchSource {
  return async ({ workspaceId, query, context }): Promise<SearchSourceResult> => {
    try {
      if (context.kind === 'public') {
        const actor = publicOperationActor(context);
        const allowed = isWorkspaceOperationAuthorized({ dataRoot }, actor, workspaceId, {
          mutating: false,
          policyOperation: 'knowledge.read',
        });
        if (!allowed) return { items: [] };
      }

      const headRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
        signal: context.signal,
      });
      if (!headRes.head) return { items: [] };

      const loaded = await loadNotebookForHead(
        workspaceId,
        resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
        headRes.head,
        context.signal
      );
      const view = viewOf(dataRoot, loaded, context);
      const revision = headRes.head.notebookCommit;
      const pages = await fileWorkerSearchKnowledgePages(
        { repoPath: view.repoPath, revision, query, identity: view.identity },
        context.signal
      );
      const suppressions = indexActiveSuppressions('workspace', headRes.suppressions ?? []);
      const matched = pages.filter((entry) => entry.matched && !suppressions.hidesPage(entry.id));
      const targetCount = APP_SEARCH_RESULT_LIMIT + 1;
      const visible: typeof matched = [];
      for (
        let offset = 0;
        offset < matched.length && visible.length < targetCount;
        offset += targetCount
      ) {
        const batch = matched.slice(offset, offset + targetCount);
        const readable = await mayRead(
          view.scope,
          batch.map(({ origins }) => origins)
        );
        for (let index = 0; index < batch.length; index += 1) {
          if (!readable[index]) continue;
          visible.push(batch[index]!);
          if (visible.length >= targetCount) break;
        }
      }
      const truncated = visible.length > APP_SEARCH_RESULT_LIMIT;
      return {
        items: visible
          .slice(0, APP_SEARCH_RESULT_LIMIT)
          .map(({ id, title }) => ({ kind: 'knowledge', id, title, workspaceId })),
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      context.signal?.throwIfAborted();
      mapKnowledgeError(error);
    }
  };
}
