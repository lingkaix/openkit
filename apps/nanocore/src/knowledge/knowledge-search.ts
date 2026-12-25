import type { AppSearchResult } from '@openkit/app-api-schemas';
import type { SearchSource } from '../app-search.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { publicOperationActor } from '../operation-contract.js';
import { fileWorkerSearchKnowledgePages } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import { compareForReader } from './notebook-audience.js';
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
  return async ({ workspaceId, query, context }): Promise<AppSearchResult[]> => {
    try {
      if (context.kind === 'public') {
        const actor = publicOperationActor(context);
        const allowed = isWorkspaceOperationAuthorized({ dataRoot }, actor, workspaceId, {
          mutating: false,
          policyOperation: 'knowledge.read',
        });
        if (!allowed) return [];
      }

      const headRes = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
        signal: context.signal,
      });
      if (!headRes.head) return [];

      const loaded = await loadNotebookForHead(
        workspaceId,
        resolveDataRootPath(dataRoot, 'workspaces', workspaceId),
        headRes.head,
        context.signal
      );
      const view = viewOf(dataRoot, loaded, context);
      const revision = headRes.head.notebookCommit;
      const matches = await fileWorkerSearchKnowledgePages(
        { repoPath: view.repoPath, revision, query },
        context.signal
      );
      const compared = await compareForReader(
        view,
        matches.map(({ id }) => ({ before: null, after: revision, paths: [`${id}.md`] }))
      );
      return matches
        .filter((_, index) => compared[index]?.isVisible)
        .map(({ id, title }) => ({ kind: 'knowledge', id, title, workspaceId }));
    } catch (error) {
      mapKnowledgeError(error);
    }
  };
}
