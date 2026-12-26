import type { APP_SEARCH_OPERATION_DEFINITIONS, AppSearchResult } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  stillReadableWorkspaces,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { parseSearchQuery } from '../search-text.js';

/** Most hits returned per category (Artifacts, Threads, Messages, Knowledge) in one Workspace. */
export const APP_SEARCH_RESULT_LIMIT = 50;

/** What a person looks for in one Workspace. */
export interface SearchRequest {
  readonly workspaceId: string;
  /** The trimmed query as the person typed it. It is never empty. */
  readonly query: string;
  readonly context: AdmittedOperationContext;
}

/** Result of one bounded search source for one Workspace. */
export interface SearchSourceResult {
  readonly items: readonly AppSearchResult[];
  readonly truncated?: boolean | undefined;
}

/** Finds matches in the records of one owner. It returns only what this caller may read. */
export type SearchSource = (request: SearchRequest) => Promise<SearchSourceResult>;

/** Searches every Workspace that the caller may read, one after the other. */
export function createAppSearchOperation(
  sources: readonly SearchSource[]
): FamilyImplementations<typeof APP_SEARCH_OPERATION_DEFINITIONS> {
  return {
    'app.search': async (input, context) => {
      const query = input.query.trim();
      if (!query) return { items: [] };
      const parsed = parseSearchQuery(query);
      if (!parsed.ok) {
        throw new OperationError('invalid_request', parsed.message, 400);
      }
      if (parsed.query.terms.length === 0) return { items: [] };
      if (context.scope.kind !== 'authorized-workspace-set') {
        const { code, message, status } = WORKSPACE_ACCESS_DENIED;
        throw new OperationError(code, message, status);
      }
      const found: {
        workspaceId: string;
        items: AppSearchResult[];
        truncated: boolean;
      }[] = [];
      for (const workspaceId of context.scope.workspaceIds) {
        try {
          const results = await Promise.all(
            sources.map((search) => search({ workspaceId, query, context }))
          );
          const items: AppSearchResult[] = [];
          let truncated = false;
          for (const result of results) {
            items.push(...result.items);
            if (result.truncated) truncated = true;
          }
          found.push({ workspaceId, items, truncated });
        } catch (error) {
          context.signal?.throwIfAborted();
          // A damaged Workspace does not hide what the healthy ones hold (A-FLT-62).
          logRedactedErrorCause('workspace_search_failed', error);
        }
      }
      const readable = await stillReadableWorkspaces(context);
      const visible = found.filter(({ workspaceId }) => readable.has(workspaceId));
      const truncated = visible.some((entry) => entry.truncated);
      return {
        items: visible.flatMap(({ items }) => items),
        ...(truncated ? { truncated: true } : {}),
      };
    },
  };
}
