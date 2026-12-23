import type { APP_SEARCH_OPERATION_DEFINITIONS, AppSearchResult } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  stillReadableWorkspaces,
} from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';

/** What a person looks for in one Workspace. */
export interface SearchRequest {
  readonly workspaceId: string;
  /** The words in lower case. They are never empty. */
  readonly query: string;
  readonly context: AdmittedOperationContext;
}

/** Finds matches in the records of one owner. It returns only what this caller may read. */
export type SearchSource = (request: SearchRequest) => Promise<readonly AppSearchResult[]>;

/** Searches every Workspace that the caller may read, one after the other. */
export function createAppSearchOperation(
  sources: readonly SearchSource[]
): FamilyImplementations<typeof APP_SEARCH_OPERATION_DEFINITIONS> {
  return {
    'app.search': async (input, context) => {
      const query = input.query.trim().toLowerCase();
      if (!query) return { items: [] };
      if (context.scope.kind !== 'authorized-workspace-set') {
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        throw new OperationError(code, message, status);
      }
      const found: { workspaceId: string; items: AppSearchResult[] }[] = [];
      for (const workspaceId of context.scope.workspaceIds) {
        try {
          const results = await Promise.all(
            sources.map((search) => search({ workspaceId, query, context }))
          );
          found.push({ workspaceId, items: results.flat() });
        } catch (error) {
          context.signal?.throwIfAborted();
          // A damaged Workspace does not hide what the healthy ones hold (A-FLT-62).
          logRedactedErrorCause('workspace_search_failed', error);
        }
      }
      const readable = await stillReadableWorkspaces(context);
      return {
        items: found.flatMap(({ workspaceId, items }) => (readable.has(workspaceId) ? items : [])),
      };
    },
  };
}
