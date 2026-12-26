import type { CoreClient } from '@openkit/core-client';
import type { GoalView } from '@openkit/protocol/retained';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { GoalScreen } from './GoalScreen';

vi.mock('../../app/core-client', async (original) => ({
  ...(await original<typeof import('../../app/core-client')>()),
  useConnection: () => ({ checking: false, failed: false }),
}));
vi.mock('../chat/data', async (original) => ({
  ...(await original<typeof import('../chat/data')>()),
  useCurrentWorkspaceId: (id: string) => id,
}));
const at = '2026-10-03T00:00:00.000Z';
/** One joined view: editable current intent, exact proposed bytes and retained ordinary Task state. */
function view(): GoalView {
  return {
    goal: {
      goalId: 'g1',
      workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
      threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
      responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
      responsibleActorContext: {
        kind: 'local',
        userId: 'usr_00000000-0000-7000-8000-000000000001',
      },
      intent: 'Ship release',
      intentRevision: 0,
      intentHistory: [],
      activePlanVersionId: null,
      proposedPlanVersionId: 'p1',
      disposition: null,
      changeRevision: 1,
      consideredRevision: 1,
      createdAt: at,
      updatedAt: at,
    },
    cards: [
      {
        cardId: 'c1',
        goalId: 'g1',
        description: 'Verify release',
        priority: 0,
        revision: 2,
        cancelled: false,
        cancellationReason: null,
        createdAt: at,
        updatedAt: at,
      },
    ],
    versions: [
      {
        planVersionId: 'p1',
        goalId: 'g1',
        sequence: 1,
        bytes: 'Exact commitment',
        digest: `sha256:${'a'.repeat(64)}`,
        pendingRequestId: 'ap1',
        createdAt: at,
        commitment: {
          intentBasis: { intent: 'Ship release', revision: 0 },
          cards: [],
          permittedAdjustments: 'Reorder',
          completionEvidence: ['Report'],
          boundaries: 'No publication',
        },
      },
    ],
    tasks: [
      {
        goalId: 'g1',
        cardId: 'c1',
        threadId: 'th_00000000-0000-7c8c-8c46-80c1c4a0361b',
        planVersionId: 'p1',
        cardRevision: 1,
        intentRevision: 0,
        admittedAt: at,
        missing: false,
        turns: [
          {
            turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
            status: 'completed',
            completedAt: at,
          },
        ],
      },
    ],
    requests: [
      {
        requestId: 'ap1',
        operation: 'goal.plan.approve',
        state: 'pending',
        resolution: null,
        reason: null,
        decidingActorId: null,
        claim: 'unclaimed',
        disposition: null,
        exactIntent: { bytes: 'Exact commitment' },
      },
    ],
  };
}
function mount(data = view()) {
  const operations = {
    'goal.read': vi.fn().mockResolvedValue(data),
    'goal.card.edit': vi.fn().mockResolvedValue(data),
    'goal.card.create': vi.fn().mockResolvedValue(data),
    'goal.intent.revise': vi.fn().mockResolvedValue(data),
    'goal.plan.approve': vi.fn().mockResolvedValue(data),
    'goal.completion.accept': vi.fn().mockResolvedValue(data),
    'goal.cancel': vi.fn().mockResolvedValue(data),
    'goal.create': vi.fn().mockResolvedValue(data),
    'thread.items': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    'thread.dashboard': vi.fn().mockResolvedValue({
      turns: [],
      pendingRequests: [],
      artifacts: [],
      taskInputs: [],
      participants: [],
      thread: {
        id: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        owner: {
          kind: 'workspace',
          workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        },
        name: 'Ship release',
        preview: 'Ship release',
        status: 'active',
        visibility: 'workspace',
        entryPath: 'conversation',
        createdAt: at,
        updatedAt: at,
      },
      viewerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workStatus: null,
      composer: { disabled: true, defaultAgentId: null },
      itemLog: { href: '/' },
    }),
    'attention.list': vi.fn().mockResolvedValue({ items: [] }),
  };
  const client = { operations } as unknown as CoreClient;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider client={client}>
        <MemoryRouter
          initialEntries={[
            '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-70a0-9cde-4561f64881c6',
          ]}
        >
          <Routes>
            <Route path="/w/:workspaceId/t/:threadId" element={<GoalScreen />} />
          </Routes>
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return operations;
}
afterEach(cleanup);
it('shows current cards, exact proposed commitment, and linked Task completion without ending the Goal', async () => {
  mount();
  expect(await screen.findByRole('heading', { name: 'Cards' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Proposed Plan' })).toBeVisible();
  expect(screen.getByText('Exact commitment')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Verify release' })).toHaveAttribute(
    'href',
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-7c8c-8c46-80c1c4a0361b'
  );
  expect(screen.getByText('Open')).toBeVisible();
});

it('withholds over-cap plan bytes inline', async () => {
  const data = view();
  const large = 'x'.repeat(1_000_001);
  data.versions[0] = { ...data.versions[0]!, bytes: large };
  mount(data);
  expect(await screen.findByText('This output is over 1 MB.')).toBeInTheDocument();
  expect(screen.queryByText(large)).not.toBeInTheDocument();
});
it('distinguishes a granted request from consumption and shows the actual deciding actor', async () => {
  const data = view();
  data.requests[0] = {
    ...data.requests[0]!,
    state: 'resolved',
    resolution: 'granted',
    decidingActorId: 'administrator',
  };
  mount(data);
  expect(
    await screen.findByText('Granted; waiting for the Goal owner to apply this exact decision.')
  ).toBeVisible();
  expect(screen.getByText('Decision by administrator')).toBeVisible();
  expect(screen.queryByText(/usr_/)).not.toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Inspect goal' }));
  expect(screen.getByRole('complementary', { name: 'Inspector' })).toHaveTextContent(
    'usr_00000000-0000-7000-8000-000000000001'
  );
  expect(screen.getByText('Open')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Approve Plan' })).not.toBeInTheDocument();
});
it('shows the accepted candidate and unresolved work with its actual decider', async () => {
  const data = view();
  data.goal!.disposition = {
    kind: 'accepted',
    actorId: 'administrator',
    pendingRequestId: 'completion1',
    at,
    candidate: {
      intentRevision: 0,
      intent: data.goal!.intent,
      planVersionId: 'p1',
      evidence: [],
      unresolvedWork: ['Publication remains'],
      summary: 'Reviewed release evidence',
    },
  };
  mount(data);
  expect(await screen.findByRole('heading', { name: 'Accepted completion' })).toBeVisible();
  expect(screen.getByText('Accepted by administrator')).toBeVisible();
  expect(screen.getByText('Reviewed release evidence')).toBeVisible();
  expect(screen.getByText('Publication remains')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Cancel Goal' })).not.toBeInTheDocument();
});
it('shows a reservation without an admitted Turn as unadmitted work', async () => {
  const data = view();
  data.tasks[0] = { ...data.tasks[0]!, admittedAt: null, turns: [] };
  mount(data);
  expect(await screen.findByText('Reserved; this Task has not started.')).toBeVisible();
  expect(screen.getByText('Open')).toBeVisible();
});
it('edits a card with its read revision and decides the exact pending proposal', async () => {
  const operations = mount();
  const user = userEvent.setup();
  await screen.findByRole('heading', { name: 'Cards' });
  const description = screen.getByRole('textbox', { name: /^Card description$/ });
  await user.clear(description);
  await user.type(description, 'Verify build');
  await user.click(screen.getByRole('button', { name: 'Save card' }));
  await waitFor(() =>
    expect(operations['goal.card.edit']).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 'c1', expectedRevision: 2, description: 'Verify build' })
    )
  );
  await user.click(screen.getByRole('button', { name: 'Approve Plan' }));
  await waitFor(() =>
    expect(operations['goal.plan.approve']).toHaveBeenCalledWith(
      expect.objectContaining({ pendingRequestId: 'ap1', decision: 'granted' })
    )
  );
});
it('accepts only the exact captured completion request and sends revision-bound cancellation', async () => {
  const data = view();
  data.requests[0] = {
    ...data.requests[0]!,
    operation: 'goal.completion.accept',
    exactIntent: {
      candidate: {
        intentRevision: 0,
        intent: 'Review release evidence',
        planVersionId: 'plan-one',
        evidence: [],
        unresolvedWork: ['Publication remains'],
        summary: 'Review release evidence',
      },
    },
  } as (typeof data.requests)[number];
  const operations = mount(data);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Accept completion' }));
  await waitFor(() =>
    expect(operations['goal.completion.accept']).toHaveBeenCalledWith(
      expect.objectContaining({ pendingRequestId: 'ap1', decision: 'granted' })
    )
  );
  await user.type(
    screen.getByRole('textbox', { name: 'Goal cancellation reason' }),
    'Stop this outcome'
  );
  await user.click(screen.getByRole('button', { name: 'Cancel Goal' }));
  expect(operations['goal.cancel']).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Confirm cancel' }));
  await waitFor(() =>
    expect(operations['goal.cancel']).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 1, reason: 'Stop this outcome' })
    )
  );
});
it('keeps intent revision available on the Goal screen', async () => {
  const operations = mount();
  const user = userEvent.setup();
  await user.type(
    await screen.findByRole('textbox', { name: 'Revised intent' }),
    'The person revised this'
  );
  await user.click(screen.getByRole('button', { name: 'Save intent' }));
  await waitFor(() =>
    expect(operations['goal.intent.revise']).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_00000000-0000-7b10-9af8-12fd37a880e0',
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        goalId: 'g1',
        expectedRevision: 0,
        intent: 'The person revised this',
      })
    )
  );
});
it('creates one Goal with the origin Thread and retries the same command identity after an uncertain response', async () => {
  const operations = mount({
    ...view(),
    goal: null,
    cards: [],
    versions: [],
    tasks: [],
    requests: [],
  } as unknown as ReturnType<typeof view>);
  operations['goal.create'].mockRejectedValueOnce(new Error('Unknown transport result'));
  const user = userEvent.setup();
  await user.type(await screen.findByRole('textbox', { name: 'Goal intent' }), 'Review a design');
  await user.click(screen.getByRole('button', { name: 'Create Goal' }));
  await waitFor(() => expect(operations['goal.create']).toHaveBeenCalledOnce());
  await user.click(await screen.findByRole('button', { name: /try again/i }));
  await waitFor(() => expect(operations['goal.create']).toHaveBeenCalledTimes(2));
  expect(operations['goal.create'].mock.calls[0]![0]).toEqual(
    operations['goal.create'].mock.calls[1]![0]
  );
  expect(operations['goal.create'].mock.calls[0]![0]).toMatchObject({
    originThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    intent: 'Review a design',
  });
});
