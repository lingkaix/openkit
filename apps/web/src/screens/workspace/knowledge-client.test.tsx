import type { CoreClient } from '@openkit/core-client';
import { KnowledgeBrowser } from '@openkit/knowledge-ui';
import { QueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import { repeatChange, unknownOutcome } from '../../test/sent-change';
import { KNOWLEDGE_NOTEBOOK_PAGE_LIMIT, workspaceKeys } from './data';
import { createOpenKitKnowledgeClient } from './knowledge-client';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';

function page(id: string, fields: { updatedAt?: string | null; parentId?: string | null } = {}) {
  return {
    id,
    path: `${id}.md`,
    content: 'Notes',
    contentDigest: DIGEST,
    ...fields,
  };
}

function client(operations: Partial<CoreClient['operations']>) {
  return { operations } as CoreClient;
}

describe('OpenKit knowledge cursor', () => {
  it('serves the loaded page and its server cursor without another list', async () => {
    const list = vi.fn();
    const adapter = createOpenKitKnowledgeClient({
      core: client({ 'knowledge.notebook.list': list }),
      workspaceId: WORKSPACE_ID,
      pages: [page('page-1', { updatedAt: '2026-10-16T00:00:00Z', parentId: null })],
      revision: 'rev-1',
      nextCursor: 'cursor-2',
    });

    const listed = await adapter.list(null);
    expect(listed.nodes).toEqual([
      expect.objectContaining({
        id: 'page-1',
        parentId: null,
        updatedAt: '2026-10-16T00:00:00Z',
      }),
    ]);
    expect(listed.nextCursor).toBe('cursor-2');
    expect(list).not.toHaveBeenCalled();
  });

  it('loads the next notebook page only when the server returns a cursor', async () => {
    const list = vi.fn(async (input: { cursor?: string }) =>
      input.cursor === 'cursor-2'
        ? {
            knowledgeBaseId: 'kb',
            notebookRevision: 'rev-1',
            pages: [page('page-2')],
            nextCursor: null,
          }
        : {
            knowledgeBaseId: 'kb',
            notebookRevision: 'rev-1',
            pages: [page('page-1')],
            nextCursor: 'cursor-2',
          }
    );
    const queries = new QueryClient();
    const key = workspaceKeys.knowledge(WORKSPACE_ID);
    queries.setQueryData(key, {
      knowledgeBaseId: 'kb',
      notebookRevision: 'rev-1',
      pages: [page('page-1')],
      nextCursor: 'cursor-2',
    });
    const adapter = createOpenKitKnowledgeClient({
      core: client({ 'knowledge.notebook.list': list }),
      workspaceId: WORKSPACE_ID,
      pages: [page('page-1')],
      revision: 'rev-1',
      nextCursor: 'cursor-2',
      queryClient: queries,
    });

    const listed = await adapter.list(null, 'cursor-2');
    expect(listed.nodes.map((node) => node.id)).toEqual(['page-2']);
    expect(listed.nextCursor).toBeNull();
    expect(list).toHaveBeenCalledWith({
      workspaceId: WORKSPACE_ID,
      limit: KNOWLEDGE_NOTEBOOK_PAGE_LIMIT,
      cursor: 'cursor-2',
    });
    expect(queries.getQueryData(key)).toEqual(
      expect.objectContaining({
        pages: [page('page-1'), page('page-2')],
        nextCursor: null,
      })
    );
    expect(JSON.stringify(queries.getQueryData(key))).not.toContain('cursor-2');
  });

  it('refreshes the loaded range when an earlier page belongs to a new notebook revision', async () => {
    const queries = new QueryClient();
    const first = page('one');
    const snapshot = {
      knowledgeBaseId: 'kb',
      notebookRevision: 'v1',
      pages: [first],
      nextCursor: 'more',
    };
    await queries.fetchQuery({
      queryKey: workspaceKeys.knowledge(WORKSPACE_ID),
      queryFn: async () => snapshot,
    });
    const later = page('later');
    const adapter = createOpenKitKnowledgeClient({
      core: client({
        'knowledge.notebook.list': async ({ cursor }) => ({
          ...snapshot,
          notebookRevision: 'v2',
          pages: cursor ? [later] : [{ ...first, content: 'Edited by a colleague' }, later],
          nextCursor: null,
        }),
      }),
      workspaceId: WORKSPACE_ID,
      pages: snapshot.pages,
      revision: 'v1',
      nextCursor: snapshot.nextCursor,
      queryClient: queries,
    });
    await adapter.list(null, 'more');
    expect(await adapter.read('one')).toMatchObject({
      body: 'Edited by a colleague',
      version: 'v2',
    });
    expect(await adapter.read('later')).toMatchObject({ body: 'Notes', version: 'v2' });
  });

  it('checks the same page edit after a lost reply and keeps later typing', async () => {
    const user = userEvent.setup();
    const update = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Reply lost'))
      .mockRejectedValueOnce(await coreFailure(401, 'core.auth.unauthenticated', 'Sign in.'))
      .mockRejectedValueOnce(await coreFailure(409, 'conflict', 'Changed.'))
      .mockResolvedValue({ notebookRevision: 'v2' });
    const adapter = createOpenKitKnowledgeClient({
      core: client({
        'knowledge.notebook.update': update,
        'knowledge.notebook.list': vi
          .fn()
          .mockResolvedValue({ notebookRevision: 'other-revision' }),
      }),
      workspaceId: WORKSPACE_ID,
      pages: [{ ...page('one'), content: '---\ntitle: First\n---\nNotes' }],
      revision: 'v1',
    });
    render(<KnowledgeBrowser client={adapter} parentId={null} />);
    const click = async (name: string) => user.click(await screen.findByRole('button', { name }));
    await click('First');
    await click('Edit');
    const body = screen.getByRole('textbox', { name: 'Page body' });
    await user.type(body, ' to share');
    await click('Save');
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.pageEdit('one.md'));
    await user.type(body, ' later');
    expect(body).toHaveValue('Notes to share later');
    await repeatChange(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.pageEdit('one.md'));
    expect(body).toHaveValue('Notes to share later');
    await repeatChange(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.pageEdit('one.md'));
    expect(body).toHaveValue('Notes to share later');
    await repeatChange(user);
    await screen.findByRole('button', { name: 'Save' });
    expect(body).toHaveValue('Notes to share later');
    const original = update.mock.calls[0]?.[0];
    expect(original.requestId).toBeTruthy();
    expect(original.changes[0].content).toMatch(/Notes to share$/);
    expect(update.mock.calls[1]?.[0]).toEqual(original);
    expect(update.mock.calls[2]?.[0]).toEqual(original);
    expect(update.mock.calls[3]?.[0]).toEqual(original);
  });

  it('reopens the saved text and revision while keeping a later page available', async () => {
    const queries = new QueryClient();
    const prefix = '---\ntitle: First\n---\n';
    const first = { ...page('one'), content: `${prefix}A\r\nB\r\n` };
    const snapshot = {
      knowledgeBaseId: 'kb',
      notebookRevision: 'v1',
      pages: [
        first,
        ...Array.from({ length: KNOWLEDGE_NOTEBOOK_PAGE_LIMIT - 1 }, (_, i) => page(String(i))),
        page('later'),
      ],
      nextCursor: 'more',
    };
    await queries.fetchQuery({
      queryKey: workspaceKeys.knowledge(WORKSPACE_ID),
      queryFn: async () => snapshot,
    });
    let saved = '';
    const adapter = createOpenKitKnowledgeClient({
      core: client({
        'knowledge.notebook.list': async ({ limit }) => ({
          ...snapshot,
          notebookRevision: 'v2',
          pages: [{ ...first, content: saved }, ...snapshot.pages.slice(1)].slice(0, limit),
        }),
        'knowledge.retrieval': vi
          .fn()
          .mockResolvedValue({ selected: [{ reference: { objectId: 'one' } }], nextCursor: null }),
        'knowledge.notebook.update': vi
          .fn()
          .mockImplementation(async (input: { changes: { content: string }[] }) => {
            saved = input.changes[0].content;
            return { notebookRevision: 'v2' };
          }),
      }),
      workspaceId: WORKSPACE_ID,
      pages: snapshot.pages,
      revision: 'v1',
      nextCursor: snapshot.nextCursor,
      queryClient: queries,
    });
    const opened = await adapter.read('one');
    let finish!: (value: typeof snapshot) => void;
    const earlier = new Promise<typeof snapshot>((resolve) => {
      finish = resolve;
    });
    const focus = queries.prefetchQuery({
      queryKey: workspaceKeys.knowledge(WORKSPACE_ID),
      queryFn: () => earlier,
    });
    const saving = adapter.saveText('one', opened.body!.replace('A', 'X'), opened.version);
    await vi.waitFor(() => expect(saved).not.toBe(''));
    finish({ ...snapshot, pages: snapshot.pages.slice(0, KNOWLEDGE_NOTEBOOK_PAGE_LIMIT) });
    await Promise.all([saving, focus]);
    expect(saved).toBe(`${prefix}X\r\nB\r\n`);
    expect(await adapter.read('later')).toMatchObject({ version: 'v2' });
    const hits = await adapter.search('B', 'more');
    expect(hits.nodes[0]?.snippet).toBe('X\r\nB');
    expect(await adapter.read('one')).toMatchObject({ body: 'X\r\nB', version: 'v2' });
  });
});
