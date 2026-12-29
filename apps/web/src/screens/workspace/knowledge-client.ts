import { ApiCallError, type CoreClient, createRequestId } from '@openkit/core-client';
import {
  type KnowledgeClient,
  type KnowledgeNode,
  UnknownKnowledgeSave,
} from '@openkit/knowledge-ui';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useCoreClient } from '../../app/core-client';
import {
  KNOWLEDGE_NOTEBOOK_PAGE_LIMIT,
  type KnowledgeNotebookPage,
  useKnowledge,
  workspaceKeys,
} from './data';
import {
  composeUserAuthoredKnowledgePage,
  patchKnowledgePageTitleBody,
  readKnowledgePageDisplay,
} from './knowledge-okf';

const TEXT_PREVIEW = 240;

/** A lost reply, server failure or missing publication evidence can follow a committed edit. */
export function knowledgeSaveUnconfirmed(error: unknown) {
  return (
    !(error instanceof ApiCallError) || error.status >= 500 || error.code === 'recovery_required'
  );
}

function nodeFromPage(page: KnowledgeNotebookPage): KnowledgeNode {
  const display = readKnowledgePageDisplay(page.path, page.content);
  const published = page.updatedAt;
  return {
    id: page.id,
    parentId: page.parentId ?? null,
    title: display.title,
    kind: 'page',
    mediaType: 'text/markdown',
    updatedAt:
      typeof published === 'string' && published.length > 0 ? published : display.updatedAt,
  };
}

/** A missing, empty, or repeated cursor stops the read. The cursor stays opaque. */
function continuedCursor(
  nextCursor: string | null | undefined,
  requested: string | undefined
): string | null {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) return null;
  if (requested !== undefined && nextCursor === requested) return null;
  return nextCursor;
}

function isTextFile(file: Blob, name: string): boolean {
  return (
    file.type.startsWith('text/') ||
    file.type === 'application/json' ||
    file.type === 'application/markdown' ||
    name.endsWith('.md') ||
    name.endsWith('.txt')
  );
}

function fileName(file: Blob): string {
  return file instanceof File && file.name.trim() ? file.name.trim() : 'Imported file';
}

/**
 * OpenKit adapter over the notebook the screen already loaded.
 * The first `list` serves that snapshot, so opening Knowledge does not add a second
 * `knowledge.notebook.list`. A later list sends the server cursor unchanged.
 */
export function useOpenKitKnowledgeClient(workspaceId: string | null): KnowledgeClient {
  const core = useCoreClient();
  const queries = useQueryClient();
  const knowledge = useKnowledge(workspaceId);
  const pages = knowledge.data?.pages;
  const revision = knowledge.data?.notebookRevision ?? null;
  const nextCursor = knowledge.data?.nextCursor ?? null;

  return useMemo(
    () =>
      createOpenKitKnowledgeClient({
        core,
        workspaceId,
        pages: pages ?? [],
        revision,
        nextCursor,
        queryClient: queries,
      }),
    [core, workspaceId, pages, revision, nextCursor, queries]
  );
}

export function createOpenKitKnowledgeClient(input: {
  core: CoreClient;
  workspaceId: string | null;
  pages: readonly KnowledgeNotebookPage[];
  revision: string | null;
  nextCursor?: string | null;
  queryClient?: QueryClient;
}): KnowledgeClient {
  const { core, workspaceId, pages, revision, nextCursor = null, queryClient } = input;

  const key = workspaceKeys.knowledge(workspaceId ?? '');
  type Notebook = Awaited<ReturnType<CoreClient['operations']['knowledge.notebook.list']>>;
  const current = () => queryClient?.getQueryData<Notebook>(key);

  // Read one generation of the loaded range. A pre-publication fetch cannot serve a later save.
  async function refreshRange(id: string, more = 0) {
    if (!queryClient) return;
    const limit =
      Math.max(KNOWLEDGE_NOTEBOOK_PAGE_LIMIT, pages.length, current()?.pages.length ?? 0) + more;
    await queryClient.cancelQueries({ queryKey: key, exact: true });
    await queryClient.prefetchQuery({
      queryKey: key,
      staleTime: 0,
      queryFn: () => core.operations['knowledge.notebook.list']({ workspaceId: id, limit }),
    });
  }

  return {
    async list(parentId, cursor) {
      const visible = (source: readonly KnowledgeNotebookPage[]) =>
        source.filter((page) => (page.parentId ?? null) === parentId).map(nodeFromPage);
      if (!cursor) return { nodes: visible(pages), nextCursor };
      if (!workspaceId) return { nodes: [], nextCursor: null };
      const page = await core.operations['knowledge.notebook.list']({
        workspaceId,
        limit: KNOWLEDGE_NOTEBOOK_PAGE_LIMIT,
        cursor,
      });
      if (page.notebookRevision !== revision) {
        if (current()?.notebookRevision === revision)
          await refreshRange(workspaceId, KNOWLEDGE_NOTEBOOK_PAGE_LIMIT);
        const fresh = current();
        if (!fresh || fresh.notebookRevision === revision) throw new Error('Reload the notebook.');
        const seen = new Set(pages.map((item) => item.id));
        return {
          nodes: visible(fresh.pages.filter((item) => !seen.has(item.id))),
          nextCursor: fresh.nextCursor ?? null,
        };
      }
      const continued = continuedCursor(page.nextCursor, cursor);
      queryClient?.setQueryData(
        workspaceKeys.knowledge(workspaceId),
        (current: typeof page | undefined) => {
          if (!current || current.nextCursor !== cursor || current.notebookRevision !== revision)
            return current;
          const seen = new Set(current.pages.map((item) => item.id));
          return {
            ...current,
            pages: [...current.pages, ...page.pages.filter((item) => !seen.has(item.id))],
            nextCursor: continued,
          };
        }
      );
      return { nodes: visible(page.pages), nextCursor: continued };
    },

    async read(id) {
      const snapshot = current();
      const page = (snapshot?.pages ?? pages).find((candidate) => candidate.id === id);
      const version = snapshot?.notebookRevision ?? revision;
      if (!page || !version || queryClient?.getQueryState(key)?.status === 'error')
        throw new Error('That page is not loaded.');
      const display = readKnowledgePageDisplay(page.path, page.content);
      return {
        node: nodeFromPage(page),
        body: display.body,
        version,
      };
    },

    async search(query, cursor) {
      if (!workspaceId) return { nodes: [], nextCursor: null };
      const result = await core.operations['knowledge.retrieval']({
        workspaceId,
        query,
        ...(cursor ? { cursor } : {}),
      });
      const loaded = current()?.pages ?? pages;
      const nodes = result.selected.map((candidate) => {
        const page = loaded.find(
          (item) =>
            item.id === candidate.reference.objectId ||
            item.path.replace(/\.md$/, '') === candidate.reference.objectId
        );
        const node = page
          ? nodeFromPage(page)
          : {
              id: candidate.reference.objectId,
              parentId: null,
              title: 'Untitled page',
              kind: 'page' as const,
              mediaType: 'text/markdown',
              updatedAt: null,
            };
        const snippet = page
          ? readKnowledgePageDisplay(page.path, page.content).body.slice(0, TEXT_PREVIEW)
          : '';
        return { node, snippet };
      });
      return { nodes, nextCursor: continuedCursor(result.nextCursor, cursor) };
    },

    async saveText(id, body, expectedVersion) {
      const page = (current()?.pages ?? pages).find((candidate) => candidate.id === id);
      if (!page || !workspaceId) throw new Error('That page is not loaded.');
      const content = patchKnowledgePageTitleBody({
        path: page.path,
        content: page.content,
        body,
      });
      const command = {
        workspaceId,
        requestId: createRequestId(),
        baseRevision: expectedVersion,
        summary: `Edit ${page.path}`,
        changes: [{ path: page.path, content }],
      };
      const publish = async (): Promise<{ version: string }> => {
        const published = await core.operations['knowledge.notebook.update'](command).catch(
          async (error) => {
            if (knowledgeSaveUnconfirmed(error)) throw new UnknownKnowledgeSave(publish);
            if (
              error instanceof ApiCallError &&
              (error.code === 'conflict' || error.code === 'stale')
            ) {
              const fresh = await core.operations['knowledge.notebook.list']({ workspaceId });
              throw { kind: 'version-conflict' as const, currentVersion: fresh.notebookRevision };
            }
            throw error;
          }
        );
        // A failed refresh does not reverse a confirmed publication.
        await refreshRange(workspaceId);
        return { version: published.notebookRevision };
      };
      return publish();
    },

    async importFile(_parentId, file) {
      const name = fileName(file);
      if (!isTextFile(file, name)) {
        throw new Error('OpenKit has no binary knowledge file store.');
      }
      if (!workspaceId || !revision) throw new Error('That folder is not ready.');
      const requestId = createRequestId();
      const path = `notes/${requestId}.md`;
      const title = name.replace(/\.(md|txt)$/i, '');
      const content = composeUserAuthoredKnowledgePage({
        workspaceId,
        path,
        title,
        body: await file.text(),
      });
      await core.operations['knowledge.notebook.create']({
        workspaceId,
        requestId,
        baseRevision: revision,
        path,
        content,
        summary: `Create ${path}`,
      });
      return {
        id: requestId,
        parentId: null,
        title,
        kind: 'page' as const,
        mediaType: file.type || 'text/markdown',
        updatedAt: null,
      };
    },
  };
}
