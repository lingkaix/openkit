import { operationHttpPath } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId, PROTOCOL_VERSION } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { type AttentionRow, useHumanAttention, useSubmitKnowledgeProposalDecision } from './data';
import { KnowledgeProposalReview } from './KnowledgeProposalRow';

const workspaceId = allocateEntityId('ws');
const source = {
  type: 'knowledge' as const,
  workspaceId,
  knowledgeProposalId: 'release',
  proposalDigest: `sha256:${'a'.repeat(64)}`,
  baseRevision: '1'.repeat(64),
  candidateRevision: '2'.repeat(64),
  status: 'pending',
};
const row: AttentionRow = {
  id: 'proposal',
  workspaceId,
  kind: 'knowledge_review',
  title: 'Release notes',
  summary: 'Update two pages',
  severity: 'needs_input',
  createdAt: '2026-12-19T00:00:00.000Z',
  source,
  actions: [
    { kind: 'accept_knowledge', method: 'POST', label: 'Accept' },
    { kind: 'reject_knowledge', method: 'POST', label: 'Reject' },
    { kind: 'defer', method: 'POST', label: 'Defer' },
  ],
};

function Review() {
  const attention = useHumanAttention(workspaceId);
  const decision = useSubmitKnowledgeProposalDecision();
  const current = attention.data?.[0];
  return current ? (
    <KnowledgeProposalReview
      row={current}
      decision={decision}
      blocked={!attention.isSuccess || attention.isFetching}
    />
  ) : null;
}

// WEB-HUMAN-SCOPES-DESIGN-R2-1219, Knowledge. A lost reply must only trigger inspection.
function renderProposal() {
  const user = userEvent.setup();
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let current = source;
  let inventories = 0;
  const writes: unknown[] = [];
  const client = createCoreClient({
    baseUrl: 'http://openkit.invalid',
    fetch: async (url, init) => {
      if (new URL(String(url)).pathname === '/api/meta')
        return Response.json({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: [],
          eventFamilies: [],
        });
      const input = JSON.parse(String(init?.body));
      switch (new URL(String(url)).pathname) {
        case operationHttpPath('attention.list'):
          inventories++;
          return Response.json({ items: [{ ...row, source: current }] });
        case operationHttpPath('knowledge.proposal.read'): {
          const { proposalDigest, baseRevision, candidateRevision } = current;
          const inventory = {
            proposalId: 'release',
            proposalDigest,
            baseRevision,
            candidateRevision,
            paths: ['one.md', 'two.md'],
          };
          if (!input.path) return Response.json(inventory);
          const first = input.path === 'one.md' && !input.offset;
          return Response.json({
            ...inventory,
            path: input.path,
            before: null,
            after: first ? 'Head' : 'Tail',
            nextOffset: first ? 4 : null,
          });
        }
        case operationHttpPath('knowledge.proposal.decide'): {
          const requestId = new Headers(init?.headers).get('x-openkit-request-id');
          writes.push({ ...input, requestId });
          if (input.decision === 'accepted') throw new TypeError('Connection lost');
          return Response.json({
            review: {
              ...input,
              requestId,
              reviewId: allocateEntityId('kr'),
              ownerScope: { kind: 'workspace', workspaceId },
              actor: { kind: 'user', id: allocateEntityId('usr') },
              changedPageIds: ['one', 'two'],
              contentDigest: current.proposalDigest,
              targetAbsentAtDecision: null,
              decidedAt: '2026-12-19T01:00:00.000Z',
            },
            application: null,
          });
        }
        default:
          throw new Error('Unexpected proposal request');
      }
    },
  });
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <Review />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return {
    user,
    writes,
    inventories: () => inventories,
    replace: async (update: Partial<typeof source>) => {
      current = { ...current, ...update };
      await cache.refetchQueries({ queryKey: ['attention', workspaceId] });
    },
  };
}

const button = (name: string) => screen.getByRole('button', { name });
async function inspect(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByRole('button', { name: 'Inspect changes' });
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByText('0 of 2 pages inspected')).toBeVisible();
  button('Next unreviewed').focus();
  await user.keyboard('{Enter}');
  expect(button('Hide one.md')).toHaveFocus();
  const more = await screen.findByRole('button', { name: 'Read next part of one.md' });
  expect(button('Mark one.md inspected')).toBeDisabled();
  expect(button('Accept')).toBeDisabled();
  expect(button('Reject')).toBeEnabled();
  expect(button('Defer')).toBeEnabled();
  more.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(button('Mark one.md inspected')).toBeEnabled());
  button('Mark one.md inspected').focus();
  await user.keyboard('{Enter}');
  expect(button('Accept')).toBeDisabled();
  expect(button('Next unreviewed')).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(button('Mark two.md inspected')).toBeEnabled());
  button('Mark two.md inspected').focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(button('Accept')).toHaveFocus());
}

it('requires every part and page, then checks current state after an uncertain acceptance', async () => {
  const { user, writes, inventories } = renderProposal();
  await inspect(user);
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't confirm/i);
  for (const label of ['Accept', 'Reject', 'Defer']) expect(button(label)).toBeDisabled();
  button('Check status').focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(inventories()).toBe(2));
  await waitFor(() => expect(button('Reject')).toBeEnabled());
  expect(button('Accept')).toBeDisabled();
  expect(writes).toEqual([
    {
      workspaceId,
      proposalId: 'release',
      proposalDigest: source.proposalDigest,
      baseRevision: source.baseRevision,
      candidateRevision: source.candidateRevision,
      decision: 'accepted',
      requestId: expect.any(String),
    },
  ]);
});

it.each([
  { baseRevision: '3'.repeat(64) },
  { candidateRevision: '4'.repeat(64) },
  { proposalDigest: `sha256:${'b'.repeat(64)}` },
])('clears inspection and hides old bytes after an identity change to %o', async (change) => {
  const { user, writes, replace } = renderProposal();
  await inspect(user);
  await replace(change);
  await waitFor(() => expect(button('Inspect changes')).toHaveAttribute('aria-expanded', 'false'));
  expect(screen.queryByText('Tail')).toBeNull();
  expect(button('Accept')).toBeDisabled();
  expect(writes).toHaveLength(0);
});

it.each([
  ['Reject', 'rejected'],
  ['Defer', 'deferred'],
])('allows %s before inspection and refreshes attention', async (label, decision) => {
  const { user, writes, inventories } = renderProposal();
  (await screen.findByRole('button', { name: label })).focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(inventories()).toBe(2));
  expect(writes).toEqual([
    {
      workspaceId,
      proposalId: 'release',
      proposalDigest: source.proposalDigest,
      baseRevision: source.baseRevision,
      candidateRevision: source.candidateRevision,
      decision,
      requestId: expect.any(String),
    },
  ]);
});
