import { describe, expect, it, vi } from 'vitest';
import { APP_SEARCH_RESULT_LIMIT } from '../entry/app-search.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { CORE_CALLER } from '../storage/storage-caller.js';

const { mockSearchPages, mockMayRead, mockReadHead, mockLoadNotebook } = vi.hoisted(() => ({
  mockSearchPages: vi.fn(),
  mockMayRead: vi.fn(),
  mockReadHead: vi.fn(),
  mockLoadNotebook: vi.fn(),
}));

vi.mock('../storage/file-worker-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/file-worker-client.js')>();
  return {
    ...actual,
    fileWorkerSearchKnowledgePages: mockSearchPages,
  };
});

vi.mock('./notebook-audience.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./notebook-audience.js')>();
  return {
    ...actual,
    mayRead: mockMayRead,
  };
});

vi.mock('./workspace-knowledge-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspace-knowledge-service.js')>();
  return {
    ...actual,
    readHeadOffMain: mockReadHead,
    loadNotebookForHead: mockLoadNotebook,
  };
});

import { searchWorkspaceKnowledge } from './knowledge-search.js';

const WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const REVISION = 'a'.repeat(64);
const CONTEXT: AdmittedOperationContext = {
  kind: 'coordinator',
  actor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
  actorRef: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
  workspaceId: WORKSPACE_ID,
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  goalId: 'go_00000000-0000-7000-8000-000000000001',
  turnId: 'tu_00000000-0000-7000-8000-000000000001',
  requestId: 'req_00000000-0000-7000-8000-000000000001',
  caller: CORE_CALLER,
  modelRole: null,
  scope: { kind: 'workspace', workspaceId: WORKSPACE_ID },
  delivery: 'human',
};

function setupNotebookMocks() {
  const head = {
    knowledgeBaseId: 'kb_00000000-0000-7000-8000-000000000001',
    notebookCommit: REVISION,
  };
  mockReadHead.mockResolvedValue({ head, suppressions: [] });
  mockLoadNotebook.mockResolvedValue({
    workspaceId: WORKSPACE_ID,
    workspaceRoot: '/tmp/fake-workspace',
    head,
    scopeSchemaText: '{}',
    notebook: { path: '/tmp/fake-repo' },
  });
}

describe('searchWorkspaceKnowledge bounded authorization (L153)', () => {
  it('stops authorizing matched pages once APP_SEARCH_RESULT_LIMIT + 1 readable matches are found', async () => {
    vi.clearAllMocks();
    setupNotebookMocks();
    const pages = Array.from({ length: 180 }, (_, index) => ({
      id: `page-${String(index).padStart(3, '0')}`,
      title: `Page ${index}`,
      matched: index < 150,
      origins: { threadIds: [`th_${index}`], turnIds: [], itemIds: [] },
    }));
    mockSearchPages.mockResolvedValue(pages);
    mockMayRead.mockImplementation(async (_scope: unknown, origins: readonly unknown[]) =>
      origins.map(() => true)
    );

    const search = searchWorkspaceKnowledge('/tmp/fake-root');
    const result = await search({ workspaceId: WORKSPACE_ID, query: 'signal', context: CONTEXT });

    expect(result.items).toHaveLength(APP_SEARCH_RESULT_LIMIT);
    expect(result.items[0]?.id).toBe('page-000');
    expect(result.items[APP_SEARCH_RESULT_LIMIT - 1]?.id).toBe('page-049');
    expect(result.truncated).toBe(true);

    const totalCompared = mockMayRead.mock.calls.reduce(
      (sum, call) => sum + (call[1] as readonly unknown[]).length,
      0
    );
    expect(totalCompared).toBe(APP_SEARCH_RESULT_LIMIT + 1);

    // Denying the first matched page proves authorization is actually applied rather than skipped.
    mockMayRead.mockClear();
    mockMayRead.mockImplementation(
      async (_scope: unknown, origins: readonly { readonly threadIds: readonly string[] }[]) =>
        origins.map((origin) => origin.threadIds[0] !== 'th_0')
    );
    const filtered = await search({ workspaceId: WORKSPACE_ID, query: 'signal', context: CONTEXT });
    expect(filtered.items.map(({ id }) => id)).toEqual(
      Array.from(
        { length: APP_SEARCH_RESULT_LIMIT },
        (_, index) => `page-${String(index + 1).padStart(3, '0')}`
      )
    );
    expect(filtered.truncated).toBe(true);
    const filteredCompared = mockMayRead.mock.calls.reduce(
      (sum, call) => sum + (call[1] as readonly unknown[]).length,
      0
    );
    expect(filteredCompared).toBeGreaterThanOrEqual(APP_SEARCH_RESULT_LIMIT + 2);
    expect(filteredCompared).toBeLessThanOrEqual(2 * (APP_SEARCH_RESULT_LIMIT + 1));
  });

  it('skips unmatched pages completely and preserves exact results across hidden prefixes and concurrent searches', async () => {
    vi.clearAllMocks();
    setupNotebookMocks();
    const pages = Array.from({ length: 140 }, (_, index) => ({
      id: `page-${String(index).padStart(3, '0')}`,
      title: `Page ${index}`,
      matched: index < 110,
      origins: { threadIds: [`th_${index}`], turnIds: [], itemIds: [] },
    }));
    mockSearchPages.mockResolvedValue(pages);
    mockMayRead.mockImplementation(
      async (_scope: unknown, origins: readonly { readonly threadIds: readonly string[] }[]) =>
        origins.map((origin) => {
          const num = Number((origin.threadIds[0] ?? 'th_0').slice(3));
          return num >= 60;
        })
    );

    const search = searchWorkspaceKnowledge('/tmp/fake-root');
    const [first, second] = await Promise.all([
      search({ workspaceId: WORKSPACE_ID, query: 'lantern', context: CONTEXT }),
      search({ workspaceId: WORKSPACE_ID, query: 'lantern', context: CONTEXT }),
    ]);

    for (const res of [first, second]) {
      expect(res.items.map(({ id }) => id)).toEqual(
        Array.from({ length: 50 }, (_, index) => `page-${String(index + 60).padStart(3, '0')}`)
      );
      expect(res.truncated).toBeUndefined();
    }

    // 110 matched pages per search, 0 unmatched pages (indices 110..139) sent to mayRead.
    for (const call of mockMayRead.mock.calls) {
      for (const origin of call[1] as readonly { readonly threadIds: readonly string[] }[]) {
        const num = Number((origin.threadIds[0] ?? 'th_0').slice(3));
        expect(num).toBeLessThan(110);
      }
    }
  });

  it('excludes actively suppressed pages through the suppression owner while keeping unmasked pages visible', async () => {
    vi.clearAllMocks();
    const head = {
      knowledgeBaseId: 'kb_00000000-0000-7000-8000-000000000001',
      notebookCommit: REVISION,
    };
    mockReadHead.mockResolvedValue({
      head,
      suppressions: [
        {
          suppressionId: 'sup_active',
          pageId: 'masked-page',
          pageDigest: `sha256:${'1'.repeat(64)}`,
          sourceReferences: [`source:ks_1@sha256:${'2'.repeat(64)}`],
          reason: 'Withdrawn.',
          createdAt: '2026-05-15T05:00:00.000Z',
          createdByUserId: 'usr_00000000-0000-7000-8000-000000000001',
          liftedAt: null,
          liftedByUserId: null,
          liftReason: null,
        },
        {
          suppressionId: 'sup_lifted',
          pageId: 'returned-page',
          pageDigest: `sha256:${'3'.repeat(64)}`,
          sourceReferences: [],
          reason: 'Temporarily withdrawn.',
          createdAt: '2026-05-15T05:00:00.000Z',
          createdByUserId: 'usr_00000000-0000-7000-8000-000000000001',
          liftedAt: '2026-05-15T06:00:00.000Z',
          liftedByUserId: 'usr_00000000-0000-7000-8000-000000000001',
          liftReason: 'Restored.',
        },
      ],
    });
    mockLoadNotebook.mockResolvedValue({
      workspaceId: WORKSPACE_ID,
      workspaceRoot: '/tmp/fake-workspace',
      head,
      scopeSchemaText: '{}',
      notebook: { path: '/tmp/fake-repo' },
    });
    mockSearchPages.mockResolvedValue([
      {
        id: 'masked-page',
        title: 'Masked Page',
        matched: true,
        origins: { threadIds: ['th_masked'], turnIds: [], itemIds: [] },
      },
      {
        id: 'returned-page',
        title: 'Returned Page',
        matched: true,
        origins: { threadIds: ['th_returned'], turnIds: [], itemIds: [] },
      },
      {
        id: 'citing-page',
        title: 'Citing Page',
        matched: true,
        origins: { threadIds: ['th_citing'], turnIds: [], itemIds: [] },
      },
    ]);
    mockMayRead.mockImplementation(async (_scope: unknown, origins: readonly unknown[]) =>
      origins.map(() => true)
    );

    const search = searchWorkspaceKnowledge('/tmp/fake-root');
    const result = await search({ workspaceId: WORKSPACE_ID, query: 'page', context: CONTEXT });

    expect(result.items.map(({ id }) => id)).toEqual(['returned-page', 'citing-page']);
    const checkedThreadIds = mockMayRead.mock.calls.flatMap((call) =>
      (call[1] as readonly { readonly threadIds: readonly string[] }[]).flatMap(
        (origin) => origin.threadIds
      )
    );
    expect(checkedThreadIds).toEqual(['th_returned', 'th_citing']);
  });
});
