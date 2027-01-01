import type { CoreClient } from '@openkit/core-client';
import type { KnowledgeClient, KnowledgeNode } from '@openkit/knowledge-ui';
import { QueryClient, useQueryClient } from '@tanstack/react-query';
import { createElement, useMemo } from 'react';
import { defineForm } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { held, sentChanges, useSentChanges } from '../../app/sent-change';
import {
  KNOWLEDGE_NOTEBOOK_PAGE_LIMIT,
  type KnowledgeNotebookPage,
  notebookPage,
  pageFields,
  pageHome,
  refreshNotebook,
  saveBrowserPage,
  useKnowledge,
  workspaceKeys,
} from './data';
import { composeUserAuthoredKnowledgePage, readKnowledgePageDisplay } from './knowledge-okf';
import { BrowserPageEditor, PageStatus } from './NotebookPageEditor';

const TEXT_PREVIEW = 240;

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

const fileImport = defineForm<
  { workspaceId: string; path: string; title: string; file: Blob },
  Record<never, never>,
  string
>()({
  id: 'notebook-import',
  operation: 'knowledge.notebook.create',
  creates: true,
  identity: (t) => [t.workspaceId],
  things: (t) => [notebookPage(t.workspaceId, t.path)],
  home: (t) => pageHome(t.workspaceId),
  verb: () => 'Import file',
  words: (t) => 'the file ' + fileName(t.file) + ' was imported',
  refusal: "Couldn't import that file.",
  reference: (t) => t.path,
  labels: {},
  async input({ workspaceId, path, title, file }, _, base) {
    const content = composeUserAuthoredKnowledgePage({
      workspaceId,
      path,
      title,
      body: await file.text(),
    });
    return { workspaceId, path, content, baseRevision: base.revision, summary: 'Create ' + path };
  },
  refresh: (cache, t) => refreshNotebook(cache, t.workspaceId),
});
/**
 * OpenKit adapter over the notebook the screen already loaded.
 * The first `list` serves that snapshot, so opening Knowledge does not add a second
 * `knowledge.notebook.list`. A later list sends the server cursor unchanged.
 */
export function useOpenKitKnowledgeClient(
  workspaceId: string | null,
  disabled: boolean
): KnowledgeClient {
  const core = useCoreClient();
  const queries = useQueryClient();
  const knowledge = useKnowledge(workspaceId);
  const pages = knowledge.data?.pages;
  const revision = knowledge.data?.notebookRevision ?? null;
  const nextCursor = knowledge.data?.nextCursor ?? null;

  const owner = useSentChanges(core);
  const status = owner
    .read()
    .find((s) => s.home === pageHome(workspaceId ?? '') && s.verb === 'Import file');
  return useMemo(
    () => ({
      ...createOpenKitKnowledgeClient({
        core,
        workspaceId,
        pages: pages ?? [],
        revision,
        nextCursor,
        queryClient: queries,
        disabled,
      }),
      importState: {
        disabled: disabled || held(status),
        notice:
          status && status.phase !== 'confirmed'
            ? createElement(PageStatus, {
                state: status,
                changes: owner,
                refresh: () => refreshNotebook(queries, workspaceId!),
                blocked: disabled,
              })
            : null,
      },
    }),
    [core, workspaceId, pages, revision, nextCursor, queries, disabled, owner, status]
  );
}

export function createOpenKitKnowledgeClient(input: {
  core: CoreClient;
  workspaceId: string | null;
  pages: readonly KnowledgeNotebookPage[];
  revision: string | null;
  nextCursor?: string | null;
  queryClient?: QueryClient;
  disabled?: boolean;
}): KnowledgeClient {
  const { core, workspaceId, pages, revision, nextCursor = null, queryClient } = input;

  const cache = queryClient ?? new QueryClient();
  const key = workspaceKeys.knowledge(workspaceId ?? '');
  type Notebook = Awaited<ReturnType<CoreClient['operations']['knowledge.notebook.list']>>;
  const current = () => cache.getQueryData<Notebook>(key);

  // Read one generation of the loaded range. A pre-publication fetch cannot serve a later save.
  async function refreshRange(id: string, more = 0) {
    const limit =
      Math.max(KNOWLEDGE_NOTEBOOK_PAGE_LIMIT, pages.length, current()?.pages?.length ?? 0) + more;
    await cache.cancelQueries({ queryKey: key, exact: true });
    await cache.fetchQuery({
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
      const result = await sentChanges(core).retrieveKnowledge({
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
    renderEditor(opened, saved) {
      const snapshot = current();
      const page = (snapshot?.pages ?? pages).find((p) => p.id === opened.node.id);
      const head = snapshot?.notebookRevision ?? revision;
      if (!workspaceId || !page || !head) return 'That page is not loaded.';
      return createElement(BrowserPageEditor, {
        key: page.id,
        core,
        cache,
        workspaceId,
        path: page.path,
        raw: page.content,
        revision: head,
        opened,
        saved,
        disabled: !!input.disabled,
        refresh: () => refreshRange(workspaceId),
      });
    },
    async saveText(id, body, expectedVersion) {
      const page = (current()?.pages ?? pages).find((p) => p.id === id);
      if (!page || !workspaceId || input.disabled) throw new Error('That page is not loaded.');
      const head = current()?.notebookRevision ?? revision;
      if (head !== expectedVersion) throw { kind: 'version-conflict', currentVersion: head };
      let refreshed: Promise<void> | undefined;
      const bind = () =>
        sentChanges(core).forms.bind(
          {
            ...saveBrowserPage,
            refresh: () => {
              refreshed = refreshRange(workspaceId);
              return refreshed;
            },
          },
          { workspaceId, path: page.path, original: page.content },
          { revision: expectedVersion, values: pageFields(page.path, page.content) },
          cache
        );
      const form = bind();
      if (!form.send || form.dirty) throw new Error('Review the current draft before saving.');
      form.edit({ content: body });
      let version: string | undefined;
      const answer = await bind().send?.(undefined, {
        signal: new AbortController().signal,
        confirmed(result) {
          version = result.notebookRevision;
        },
      });
      if (!version || answer?.phase !== 'confirmed') throw new Error('Could not save this page.');
      await refreshed?.catch(() => {});
      return { version };
    },
    async importFile(_parentId, file) {
      const name = fileName(file);
      if (!isTextFile(file, name)) throw new Error('OpenKit has no binary knowledge file store.');
      if (!workspaceId || !revision || input.disabled) throw new Error('That folder is not ready.');
      const owner = sentChanges(core);
      const path = owner.newNotebookPath();
      const title = name.replace(/\.(md|txt)$/i, '');
      const form = owner.forms.bind(
        fileImport,
        { workspaceId, title, path, file },
        { revision, values: {} },
        cache
      );
      const answer = await form.send?.();
      if (answer?.phase !== 'confirmed') throw new Error('Could not confirm the import.');
      return {
        id: path.slice(0, -3),
        parentId: null,
        title,
        kind: 'page',
        mediaType: file.type || 'text/markdown',
        updatedAt: null,
      };
    },
  };
}
