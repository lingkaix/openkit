import { join } from 'node:path';
import type { AppSearchResult } from '@openkit/app-api-schemas';
import type { SearchSource } from '../app-search.js';
import { isWorkspaceOperationAuthorized } from '../auth/operation-authorizer.js';
import { publicOperationActor } from '../operation-contract.js';
import { fileWorkerSearchKnowledgePages } from '../storage/file-worker-client.js';
import { resolveDataRootPath } from '../storage/fs-layout.js';
import {
  checkSourcesLineageVisibility,
  decodeWorkspaceSourcePointers,
  isSourceLineageReadable,
  loadNotebookForHead,
  mapKnowledgeError,
  readHeadOffMain,
} from './workspace-knowledge-service.js';

/**
 * Searches Workspace Knowledge pages strictly off the Main thread (page bodies stay inside the
 * file worker) and returns only pages the caller is currently authorized to read (`knowledge.read`
 * Policy and readable originating Thread/Turn/Item/Source lineage).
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

      const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', workspaceId);
      const repoPath = join(workspaceRoot, 'knowledge', 'notebook.git');
      const matches = await fileWorkerSearchKnowledgePages(
        { repoPath, revision: headRes.head.notebookCommit, query },
        context.signal
      );
      if (matches.length === 0) return [];

      // Collect referenced Turns, Items, and Sources across matched pages so restricted lineage stays hidden.
      const turnIds = new Set<string>();
      const itemIds = new Set<string>();
      const referencedSourceIds = new Set<string>();
      for (const match of matches) {
        for (const ref of match.sourceRefs) {
          if (ref.startsWith('turn:')) turnIds.add(ref.slice('turn:'.length));
          else if (ref.startsWith('item:')) itemIds.add(ref.slice('item:'.length));
          else if (ref.startsWith('source:')) {
            const id = ref.slice('source:'.length).split('@')[0];
            if (id) referencedSourceIds.add(id);
          }
        }
      }

      let readableTurns: Readonly<
        Record<string, { readonly exists: boolean; readonly readable: boolean }>
      > = {};
      let readableItems: Readonly<
        Record<string, { readonly exists: boolean; readonly readable: boolean }>
      > = {};
      if (turnIds.size > 0 || itemIds.size > 0) {
        const checked = await readHeadOffMain(dataRoot, workspaceId, context.caller, {
          checkTurnIds: [...turnIds],
          checkItemIds: [...itemIds],
          signal: context.signal,
        });
        readableTurns = checked.turns;
        readableItems = checked.items;
      }

      const readableSourceIds = new Set<string>();
      if (referencedSourceIds.size > 0) {
        const loaded = await loadNotebookForHead(workspaceRoot, headRes.head, context.signal);
        const rawPointers = await loaded.notebook.readSourcePointersAsync(
          headRes.head.notebookCommit
        );
        const pointers = await decodeWorkspaceSourcePointers(
          workspaceId,
          loaded.head,
          loaded.scopeSchemaText,
          rawPointers
        );
        const referencedPointers = [...pointers.entries()]
          .filter(([id]) => referencedSourceIds.has(id))
          .map(([, pointer]) => pointer);
        const lineage = await checkSourcesLineageVisibility(
          dataRoot,
          workspaceId,
          context.caller,
          referencedPointers,
          context.signal
        );
        for (const pointer of referencedPointers) {
          if (isSourceLineageReadable(pointer, lineage.threads, lineage.turns)) {
            readableSourceIds.add(pointer.source.id);
          }
        }
      }

      const results: AppSearchResult[] = [];
      for (const match of matches) {
        let permitted = true;
        for (const ref of match.sourceRefs) {
          if (ref.startsWith('turn:')) {
            const t = readableTurns[ref.slice('turn:'.length)];
            if (!t?.exists || !t.readable) {
              permitted = false;
              break;
            }
          } else if (ref.startsWith('item:')) {
            const item = readableItems[ref.slice('item:'.length)];
            if (!item?.exists || !item.readable) {
              permitted = false;
              break;
            }
          } else if (ref.startsWith('source:')) {
            const id = ref.slice('source:'.length).split('@')[0];
            if (!id || !readableSourceIds.has(id)) {
              permitted = false;
              break;
            }
          }
        }
        if (!permitted) continue;
        results.push({
          kind: 'knowledge',
          id: match.id,
          title: match.title,
          workspaceId,
        });
      }
      return results;
    } catch (error) {
      mapKnowledgeError(error);
    }
  };
}
