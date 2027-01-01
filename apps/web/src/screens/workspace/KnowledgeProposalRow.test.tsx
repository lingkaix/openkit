import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { coreFailure } from '../../test/operation-failure';
import { lookAgain, unknownOutcome } from '../../test/sent-change';
import {
  type AttentionRow,
  knowledgeProposalDecisionErrorMessage,
  useSubmitKnowledgeProposalDecision,
} from './data';
import { KnowledgeProposalReview, KnowledgeProposalRow } from './KnowledgeProposalRow';
import { composeUserAuthoredKnowledgePage } from './knowledge-okf';

const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const activePage = composeUserAuthoredKnowledgePage({
  workspaceId,
  path: 'notes.md',
  title: 'Whole page',
  body: 'new tail',
});
const lifecycleLabel = /^(stable|draft, excluded from ordinary retrieval|deprecated)$/;

it.each([
  {
    lifecycle: 'draft',
    candidate: activePage.replace('status: stable', 'status: draft'),
    label: 'draft, excluded from ordinary retrieval',
  },
  {
    lifecycle: 'stable with stale freshness',
    candidate: activePage.replace('x-openkit-freshness: unknown', 'x-openkit-freshness: stale'),
    label: 'stable',
  },
  {
    lifecycle: 'deprecated',
    candidate: activePage.replace('status: stable', 'status: deprecated'),
    label: 'deprecated',
  },
  {
    lifecycle: 'duplicate lifecycle keys',
    candidate: activePage.replace('status: stable', 'status: draft\nstatus: stable'),
    label: null,
  },
  {
    lifecycle: 'unclosed frontmatter',
    candidate: activePage.replace('\n---\n', '\n'),
    label: null,
  },
  {
    lifecycle: 'malformed YAML in another field',
    candidate: activePage.replace('\n---\n', '\nreview_extra: [\n---\n'),
    label: null,
  },
  {
    lifecycle: 'non-mapping YAML',
    candidate: '---\n- status: stable\n---\nnew tail\n',
    label: null,
  },
  {
    lifecycle: 'YAML conversion failure',
    candidate: activePage.replace('\n---\n', '\nreview_extra: *missing\n---\n'),
    label: null,
  },
])(
  'keeps the exact diff and checks the lifecycle label for $lifecycle',
  async ({ candidate, label }) => {
    const user = userEvent.setup();
    const offset = candidate.indexOf('status:') + 'stat'.length;
    const firstPart = candidate.slice(0, offset);
    const after = candidate.slice(offset);
    const source = {
      type: 'knowledge' as const,
      ownerScope: { kind: 'workspace' as const, workspaceId },
      workspaceId,
      knowledgeProposalId: 'kp_00000000-0000-7000-8000-000000000001',
      versionNumber: 1,
      baseRevision: 'saved-base',
      candidateRevision: 'saved-candidate',
      status: 'pending' as const,
    };
    const identity = {
      proposalId: source.knowledgeProposalId,
      versionNumber: source.versionNumber,
      kind: 'edit' as const,
      baseRevision: source.baseRevision,
      candidateRevision: source.candidateRevision,
      paths: ['notes.md'],
    };
    let failed = false;
    const read = vi.fn(async (input: { path?: string; offset?: number }) => {
      if (!input.path) return identity;
      if (!failed) {
        failed = true;
        throw new Error('Source temporarily unavailable.');
      }
      return input.offset
        ? {
            ...identity,
            path: 'notes.md',
            before: 'old tail',
            after,
            nextOffset: null,
          }
        : {
            ...identity,
            path: 'notes.md',
            before: 'old head',
            after: firstPart,
            nextOffset: firstPart.length,
          };
    });
    const decide = vi.fn();
    const row = {
      id: 'proposal',
      kind: 'knowledge_review',
      workspaceId: source.workspaceId,
      title: 'Review notebook changes',
      summary: 'A short summary cannot prove the diff.',
      severity: 'needs_input',
      createdAt: '2026-10-17T00:00:00.000Z',
      source,
      actions: [{ kind: 'accept_knowledge', label: 'Accept', method: 'POST' }],
    } as AttentionRow;
    const client = { operations: { 'knowledge.proposal.read': read } } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <KnowledgeProposalRow row={row} blocked={false} onDecide={decide} />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    const accept = screen.getByRole('button', { name: 'Accept' });
    expect(accept).toBeDisabled();
    await user.click(accept);
    expect(decide).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Inspect changes', expanded: false })
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Inspect changes', expanded: false }));
    expect(
      screen.getByRole('button', { name: 'Hide changes', expanded: true })
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Read notes.md', expanded: false })
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Read notes.md', expanded: false }));
    expect(
      screen.getByRole('button', { name: 'Hide notes.md', expanded: true })
    ).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't read notes.md");
    expect(accept).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      (await screen.findByRole('region', { name: 'notes.md after, part 1' })).textContent
    ).toBe(firstPart);
    expect(screen.queryByText(lifecycleLabel)).toBeNull();
    expect(screen.getByRole('button', { name: 'Mark notes.md inspected' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Read next part of notes.md' }));
    expect(
      (await screen.findByRole('region', { name: 'notes.md after, part 2' })).textContent
    ).toBe(after);
    if (label) {
      expect(screen.getByText(label, { exact: true })).toBeVisible();
    } else {
      expect(screen.queryByText(lifecycleLabel)).toBeNull();
    }
    await user.click(screen.getByRole('button', { name: 'Mark notes.md inspected' }));
    await waitFor(() => expect(accept).toBeEnabled());
    await user.click(accept);
    expect(decide).toHaveBeenCalledWith({ source, decision: 'accepted' });
    expect(read).toHaveBeenLastCalledWith({
      workspaceId: source.workspaceId,
      proposalId: source.knowledgeProposalId,
      path: 'notes.md',
      offset: firstPart.length,
    });
  }
);

it('shows version 2 base-change diff (A -> B) alongside the proposed edit (B -> proposed)', async () => {
  const user = userEvent.setup();
  const source = {
    type: 'knowledge' as const,
    ownerScope: { kind: 'workspace' as const, workspaceId },
    workspaceId,
    knowledgeProposalId: 'kp_00000000-0000-7000-8000-000000000002',
    versionNumber: 2,
    baseRevision: 'b'.repeat(64),
    candidateRevision: 'c'.repeat(64),
    status: 'pending' as const,
  };
  const identity = {
    proposalId: source.knowledgeProposalId,
    versionNumber: 2,
    kind: 'edit' as const,
    baseRevision: source.baseRevision,
    candidateRevision: source.candidateRevision,
    previousVersion: {
      versionNumber: 1,
      baseRevision: 'a'.repeat(64),
      candidateRevision: 'd'.repeat(64),
    },
    paths: ['notes.md'],
  };
  const read = vi.fn(async (input: { path?: string }) =>
    input.path
      ? {
          ...identity,
          path: 'notes.md',
          previousBase: 'version 1 base text',
          before: 'updated base text B',
          after: 'revised proposed text C',
          nextOffset: null,
        }
      : identity
  );
  const row = {
    id: 'proposal-v2',
    kind: 'knowledge_review',
    workspaceId,
    title: 'Revise stale page',
    summary: 'Updated after base changed.',
    severity: 'needs_input',
    createdAt: '2026-10-17T00:00:00.000Z',
    source,
    actions: [{ kind: 'accept_knowledge', label: 'Accept', method: 'POST' }],
  } as AttentionRow;
  const client = { operations: { 'knowledge.proposal.read': read } } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <KnowledgeProposalRow row={row} blocked={false} onDecide={vi.fn()} />
      </CoreClientProvider>
    </QueryClientProvider>
  );

  expect(screen.getByText('Version 2')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Inspect changes' }));
  expect(screen.queryByText(/permanently forgets/i)).toBeNull();
  expect(
    await screen.findByText('Updated to version 2 from version 1 after the base notebook changed.')
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Read notes.md' }));
  expect(
    (await screen.findByRole('region', { name: 'notes.md version 1 base, part 1' })).textContent
  ).toBe('version 1 base text');
  expect(screen.getByRole('region', { name: 'notes.md current base, part 1' }).textContent).toBe(
    'updated base text B'
  );
  expect(screen.getByRole('region', { name: 'notes.md before, part 1' }).textContent).toBe(
    'updated base text B'
  );
  expect(screen.getByRole('region', { name: 'notes.md after, part 1' }).textContent).toBe(
    'revised proposed text C'
  );
});

it('treats 409 recovery_required on acceptance as uncertain and offers Look again', async () => {
  const user = userEvent.setup();
  expect(
    knowledgeProposalDecisionErrorMessage(
      new ApiCallError(409, 'Outcome could not be confirmed.', {
        code: 'recovery_required',
      }),
      'accepted'
    )
  ).toEqual({
    message: "We couldn't confirm the change. Check the proposal before deciding again.",
    uncertain: true,
  });

  const source = {
    type: 'knowledge' as const,
    ownerScope: { kind: 'workspace' as const, workspaceId },
    workspaceId,
    knowledgeProposalId: 'kp_00000000-0000-7000-8000-000000000004',
    versionNumber: 1,
    baseRevision: 'a'.repeat(64),
    candidateRevision: 'b'.repeat(64),
    status: 'pending' as const,
  };
  const row = {
    id: 'proposal-recovery',
    kind: 'knowledge_review',
    workspaceId,
    title: 'Publish uncertain update',
    summary: 'Core returned recovery_required.',
    severity: 'needs_input',
    createdAt: '2026-10-17T00:00:00.000Z',
    source,
    actions: [{ kind: 'accept_knowledge', label: 'Accept', method: 'POST' }],
  } as AttentionRow;
  const client = {
    operations: {
      'knowledge.proposal.read': vi.fn(async (input: { path?: string }) =>
        input.path
          ? {
              proposalId: source.knowledgeProposalId,
              versionNumber: 1,
              kind: 'edit' as const,
              baseRevision: source.baseRevision,
              candidateRevision: source.candidateRevision,
              paths: ['notes.md'],
              path: 'notes.md',
              before: 'old',
              after: 'new',
              nextOffset: null,
            }
          : {
              proposalId: source.knowledgeProposalId,
              versionNumber: 1,
              kind: 'edit' as const,
              baseRevision: source.baseRevision,
              candidateRevision: source.candidateRevision,
              paths: ['notes.md'],
            }
      ),
      'knowledge.proposal.decide': vi.fn(async () => {
        throw await coreFailure(409, 'recovery_required', 'Outcome could not be confirmed.');
      }),
    },
  } as unknown as CoreClient;

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <ProposalReviewHarness row={row} />
      </CoreClientProvider>
    </QueryClientProvider>
  );

  await user.click(screen.getByRole('button', { name: 'Inspect changes' }));
  await user.click(await screen.findByRole('button', { name: 'Read notes.md' }));
  await user.click(await screen.findByRole('button', { name: 'Mark notes.md inspected' }));
  await user.click(screen.getByRole('button', { name: 'Accept' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(unknownOutcome.proposal);
  expect(screen.getByText('You sent: accepted.')).toBeVisible();
  await lookAgain(user);
  expect(client.operations['knowledge.proposal.decide']).toHaveBeenCalledTimes(1);
});

function ProposalReviewHarness({ row }: { readonly row: AttentionRow }) {
  const decision = useSubmitKnowledgeProposalDecision();
  return <KnowledgeProposalReview row={row} blocked={false} decision={decision} />;
}

it('shows exact conflict refusal copy without claiming uncertainty when Core refuses acceptance with 409', async () => {
  const user = userEvent.setup();
  expect(
    knowledgeProposalDecisionErrorMessage(
      new ApiCallError(409, 'Conflict', {
        code: 'conflict',
        details: { reason: 'changed_page_conflict' },
      }),
      'accepted'
    )
  ).toEqual({
    message:
      'Another change updated this page before your decision. Refresh to inspect the latest version.',
    uncertain: false,
  });
  expect(
    knowledgeProposalDecisionErrorMessage(
      new ApiCallError(409, 'Conflict', {
        code: 'conflict',
        details: { reason: 'suppressed_page_conflict' },
      }),
      'accepted'
    )
  ).toEqual({
    message: 'A page in this proposal is masked and cannot be accepted.',
    uncertain: false,
  });

  const source = {
    type: 'knowledge' as const,
    ownerScope: { kind: 'workspace' as const, workspaceId },
    workspaceId,
    knowledgeProposalId: 'kp_00000000-0000-7000-8000-000000000003',
    versionNumber: 1,
    baseRevision: 'a'.repeat(64),
    candidateRevision: 'b'.repeat(64),
    status: 'pending' as const,
  };
  const row = {
    id: 'proposal-conflict',
    kind: 'knowledge_review',
    workspaceId,
    title: 'Publish update',
    summary: 'Page moved before accept.',
    severity: 'needs_input',
    createdAt: '2026-10-17T00:00:00.000Z',
    source,
    actions: [{ kind: 'accept_knowledge', label: 'Accept', method: 'POST' }],
  } as AttentionRow;
  const client = {
    operations: {
      'knowledge.proposal.read': vi.fn(async (input: { path?: string }) =>
        input.path
          ? {
              proposalId: source.knowledgeProposalId,
              versionNumber: 1,
              kind: 'edit' as const,
              baseRevision: source.baseRevision,
              candidateRevision: source.candidateRevision,
              paths: ['notes.md'],
              path: 'notes.md',
              before: 'old',
              after: 'new',
              nextOffset: null,
            }
          : {
              proposalId: source.knowledgeProposalId,
              versionNumber: 1,
              kind: 'edit' as const,
              baseRevision: source.baseRevision,
              candidateRevision: source.candidateRevision,
              paths: ['notes.md'],
            }
      ),
      'knowledge.proposal.decide': vi.fn(async () => {
        throw await coreFailure(409, 'conflict', 'Conflict', { reason: 'changed_page_conflict' });
      }),
    },
  } as unknown as CoreClient;

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <ProposalReviewHarness row={row} />
      </CoreClientProvider>
    </QueryClientProvider>
  );

  await user.click(screen.getByRole('button', { name: 'Inspect changes' }));
  await user.click(await screen.findByRole('button', { name: 'Read notes.md' }));
  await user.click(await screen.findByRole('button', { name: 'Mark notes.md inspected' }));
  await user.click(screen.getByRole('button', { name: 'Accept' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(/Another change updated this page before your decision/i);
  expect(alert).not.toHaveTextContent(/couldn't confirm/i);
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible();
});
