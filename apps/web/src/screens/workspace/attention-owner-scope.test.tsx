import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AT, client, Harness, queryOwner, USER, WS } from '../chat/timeline/__fixtures__/tw57fix';
import { useWorkspaceStore } from '../workspace-store';
import type { AttentionRow } from './data';
import { KnowledgeProposalRow } from './KnowledgeProposalRow';
import { KnowledgeScreen } from './KnowledgeScreen';
import { OverviewScreen } from './OverviewScreen';

const caches: ReturnType<typeof queryOwner>[] = [];

afterEach(() => {
  for (const cache of caches.splice(0)) cache.clear();
  vi.unstubAllGlobals();
  useWorkspaceStore.setState({ currentWorkspaceId: null });
});

function proposalRow(input: {
  readonly id: string;
  readonly proposalId: string;
  readonly title: string;
  readonly summary: string;
  readonly ownerScope: unknown;
}): AttentionRow {
  return {
    workspaceId: WS,
    id: input.id,
    kind: 'knowledge_review',
    title: input.title,
    createdAt: AT,
    summary: input.summary,
    severity: 'needs_input',
    source: {
      type: 'knowledge',
      workspaceId: WS,
      ownerScope: input.ownerScope,
      knowledgeProposalId: input.proposalId,
      versionNumber: 1,
      baseRevision: 'a'.repeat(64),
      candidateRevision: 'b'.repeat(64),
      status: 'pending',
    },
    actions: [
      { kind: 'accept_knowledge', method: 'POST', label: 'Accept' },
      { kind: 'reject_knowledge', method: 'POST', label: 'Reject' },
      { kind: 'defer', method: 'POST', label: 'Defer' },
    ],
  } as unknown as AttentionRow;
}

function makeMixedRows() {
  return {
    workspace: proposalRow({
      id: 'knowledge-proposal:kp_ws',
      proposalId: 'kp_ws',
      title: 'Knowledge review: shared-page',
      summary: 'Update Workspace note.',
      ownerScope: { kind: 'workspace', workspaceId: WS },
    }),
    memory: proposalRow({
      id: 'memory-proposal:kp_mem',
      proposalId: 'kp_mem',
      title: 'Memory review: coffee-pref',
      summary: 'Update personal Memory note.',
      ownerScope: { kind: 'user', userId: USER },
    }),
    server: proposalRow({
      id: 'server-knowledge-proposal:kp_srv',
      proposalId: 'kp_srv',
      title: 'Server Knowledge review: backup-rule',
      summary: 'Update Server Knowledge note.',
      ownerScope: { kind: 'server' },
    }),
    unknown: proposalRow({
      id: 'unknown-proposal:kp_unk',
      proposalId: 'kp_unk',
      title: 'Future review: unknown-owner',
      summary: 'From a newer notebook owner.',
      ownerScope: { kind: 'future', id: 'f_1' },
    }),
  };
}

function previewFor(proposalId: string, path: string, afterText: string) {
  const base = {
    proposalId,
    versionNumber: 1,
    kind: 'edit' as const,
    baseRevision: 'a'.repeat(64),
    candidateRevision: 'b'.repeat(64),
    paths: [path],
  };
  return (input: { path?: string }) =>
    input.path ? { ...base, path, before: '', after: afterText, nextOffset: null } : base;
}

describe('Knowledge attention ownerScope routing', () => {
  it('routes Memory and Server Proposals in Needs you to their own operations and hides buttons on unknown ownerScope', async () => {
    const user = userEvent.setup();
    const rows = makeMixedRows();
    const decided = new Set<string>();
    const workspaceRead = vi.fn(async (input: { path?: string }) =>
      previewFor('kp_ws', 'shared-page.md', 'workspace text')(input)
    );
    const memoryRead = vi.fn(async (input: { path?: string }) =>
      previewFor('kp_mem', 'coffee-pref.md', 'memory text')(input)
    );
    const serverRead = vi.fn(async (input: { path?: string }) =>
      previewFor('kp_srv', 'backup-rule.md', 'server text')(input)
    );
    const workspaceDecide = vi.fn(async (input: { proposalId: string }) => {
      decided.add(input.proposalId);
      return {};
    });
    const memoryDecide = vi.fn(async (input: { proposalId: string }) => {
      decided.add(input.proposalId);
      return {};
    });
    const serverDecide = vi.fn(async (input: { proposalId: string }) => {
      decided.add(input.proposalId);
      return {};
    });

    const allRows = [rows.workspace, rows.memory, rows.server, rows.unknown];
    const cache = queryOwner();
    caches.push(cache);
    const api = client({
      'workspace.list': async () => ({
        items: [
          {
            workspace: { id: WS, name: 'Personal', kind: 'personal' },
            membershipStatus: 'active',
            accessCause: 'membership',
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: USER,
            registryRevision: 1,
          },
        ],
      }),
      'workspace.dashboard': async () => ({ activeWork: [], recentCompletions: [] }),
      'conversation.navigation': async () => ({ items: [], nextCursor: null }),
      'attention.list': async () => ({
        items: allRows.filter(
          (row) => row.source.type !== 'knowledge' || !decided.has(row.source.knowledgeProposalId)
        ),
      }),
      'knowledge.proposal.read': workspaceRead,
      'memory.proposal.read': memoryRead,
      'knowledge.server.proposal.read': serverRead,
      'knowledge.proposal.decide': workspaceDecide,
      'memory.proposal.decide': memoryDecide,
      'knowledge.server.proposal.decide': serverDecide,
    });

    render(
      <Harness api={api} cache={cache} entry="/">
        <OverviewScreen />
      </Harness>
    );

    // Every row is visible in Needs you; only the Workspace row offers Open in Knowledge;
    // Memory and Server rows show their notebook labels and Review; unknown ownerScope has zero buttons.
    const wsHeading = await screen.findByRole('heading', { name: rows.workspace.title });
    const wsRow = wsHeading.closest('div.min-w-0')?.parentElement?.parentElement as HTMLElement;
    expect(within(wsRow).getByRole('button', { name: 'Review' })).toBeInTheDocument();
    expect(within(wsRow).getByRole('button', { name: 'Open in Knowledge' })).toBeInTheDocument();

    const memHeading = screen.getByRole('heading', { name: rows.memory.title });
    const memRow = memHeading.closest('div.min-w-0')?.parentElement?.parentElement as HTMLElement;
    expect(within(memRow).getByText(/Personal Memory/)).toBeInTheDocument();
    expect(within(memRow).getByRole('button', { name: 'Review' })).toBeInTheDocument();
    expect(within(memRow).queryByRole('button', { name: 'Open in Knowledge' })).toBeNull();

    const srvHeading = screen.getByRole('heading', { name: rows.server.title });
    const srvRow = srvHeading.closest('div.min-w-0')?.parentElement?.parentElement as HTMLElement;
    expect(within(srvRow).getByText(/Personal · Server Knowledge/)).toBeInTheDocument();
    expect(within(srvRow).getByRole('button', { name: 'Review' })).toBeInTheDocument();
    expect(within(srvRow).queryByRole('button', { name: 'Open in Knowledge' })).toBeNull();

    const unkHeading = screen.getByRole('heading', { name: rows.unknown.title });
    const unkRow = unkHeading.closest('div.min-w-0')?.parentElement?.parentElement as HTMLElement;
    expect(within(unkRow).getByText(/Unsupported notebook/)).toBeInTheDocument();
    expect(within(unkRow).queryByRole('button', { name: 'Review' })).toBeNull();
    expect(within(unkRow).queryByRole('button', { name: 'Open in Knowledge' })).toBeNull();

    // Expand, inspect, and reject the Memory Proposal -> strictly memory.proposal.read & memory.proposal.decide.
    await user.click(within(memRow).getByRole('button', { name: 'Review' }));
    await user.click(within(memRow).getByRole('button', { name: 'Inspect changes' }));
    await screen.findByRole('button', { name: 'Read coffee-pref.md' });
    expect(memoryRead).toHaveBeenCalledWith({ proposalId: 'kp_mem' });
    expect(workspaceRead).not.toHaveBeenCalled();
    await user.click(within(memRow).getByRole('button', { name: 'Reject' }));
    await waitFor(() =>
      expect(memoryDecide).toHaveBeenCalledWith({
        proposalId: 'kp_mem',
        candidateRevision: 'b'.repeat(64),
        decision: 'rejected',
        requestId: expect.any(String),
      })
    );
    expect(workspaceDecide).not.toHaveBeenCalled();

    // Expand, inspect, and reject the Server Knowledge Proposal -> strictly knowledge.server.proposal.*.
    await user.click(within(srvRow).getByRole('button', { name: 'Review' }));
    await user.click(within(srvRow).getByRole('button', { name: 'Inspect changes' }));
    await screen.findByRole('button', { name: 'Read backup-rule.md' });
    expect(serverRead).toHaveBeenCalledWith({ proposalId: 'kp_srv' });
    expect(workspaceRead).not.toHaveBeenCalled();
    await user.click(within(srvRow).getByRole('button', { name: 'Reject' }));
    await waitFor(() =>
      expect(serverDecide).toHaveBeenCalledWith({
        proposalId: 'kp_srv',
        candidateRevision: 'b'.repeat(64),
        decision: 'rejected',
        requestId: expect.any(String),
      })
    );
    expect(workspaceDecide).not.toHaveBeenCalled();
  });

  it('shows only Workspace-owned Knowledge Proposals on KnowledgeScreen', async () => {
    const rows = makeMixedRows();
    const cache = queryOwner();
    caches.push(cache);
    useWorkspaceStore.setState({ currentWorkspaceId: WS });
    const api = client({
      'workspace.list': async () => ({
        items: [
          {
            workspace: { id: WS, name: 'Personal', kind: 'personal' },
            membershipStatus: 'active',
            accessCause: 'membership',
            isOwner: true,
            membershipRevision: 1,
            ownerUserId: USER,
            registryRevision: 1,
          },
        ],
      }),
      'attention.list': async () => ({
        items: [rows.workspace, rows.memory, rows.server, rows.unknown],
      }),
      'knowledge.notebook.list': async () => ({
        workspaceId: WS,
        notebookRevision: 'a'.repeat(64),
        pages: [],
      }),
      'knowledge.source.list': async () => ({ workspaceId: WS, items: [] }),
      'knowledge.indexes': async () => ({ workspaceId: WS, indexes: [] }),
      'knowledge.notebook.masks': async () => ({ workspaceId: WS, masks: [], nextCursor: null }),
    });

    render(
      <Harness api={api} cache={cache} entry="/knowledge">
        <KnowledgeScreen />
      </Harness>
    );

    expect(await screen.findByText(rows.workspace.title)).toBeInTheDocument();
    expect(screen.queryByText(rows.memory.title)).toBeNull();
    expect(screen.queryByText(rows.server.title)).toBeNull();
    expect(screen.queryByText(rows.unknown.title)).toBeNull();
  });

  it('renders no inspection or decision buttons when KnowledgeProposalRow receives an unknown ownerScope', () => {
    const rows = makeMixedRows();
    const cache = queryOwner();
    caches.push(cache);
    const decide = vi.fn();
    const api = client({});
    render(
      <Harness api={api} cache={cache} entry="/">
        <KnowledgeProposalRow row={rows.unknown} blocked={false} onDecide={decide} />
      </Harness>
    );

    expect(screen.getByText(rows.unknown.title)).toBeInTheDocument();
    expect(screen.getByText('Unsupported notebook')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
});
