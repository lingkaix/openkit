import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import {
  boardDefaults,
  boardRequest,
  firstAssignment,
  selectedCard,
} from '../../test/goal-fixtures';
import { repeatChange, unknownOutcome } from '../../test/sent-change';
import type { GoalView } from './data';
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
/** One joined view: current intent, an exact board change and a linked Worker Task. */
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
      ...boardDefaults,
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
        ...selectedCard,
        boardOrder: 0,
        revision: 2,
        createdAt: at,
        updatedAt: at,
      },
    ],
    tasks: [
      {
        goalId: 'g1',
        cardId: 'c1',
        threadId: 'th_00000000-0000-7c8c-8c46-80c1c4a0361b',
        ...firstAssignment,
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
    requests: [boardRequest()],
  };
}
function mount(data = view()) {
  const operations = {
    'caller.read': vi.fn().mockResolvedValue({
      userId: data.goal?.responsibleUserId ?? 'usr_00000000-0000-7000-8000-000000000001',
    }),
    'goal.read': vi.fn().mockResolvedValue(data),
    'goal.card.edit': vi.fn().mockResolvedValue(data),
    'goal.card.create': vi.fn().mockResolvedValue(data),
    'goal.intent.revise': vi.fn().mockResolvedValue(data),
    'approval.respond': vi.fn().mockResolvedValue({}),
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
it('shows current cards, the proposed edit and linked Task completion without ending the Goal', async () => {
  mount();
  expect(await screen.findByRole('region', { name: 'Goal board' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Approve Plan' })).not.toBeInTheDocument();
  expect(screen.getByText(/Check the signed release/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Verify release (worker)' })).toHaveAttribute(
    'href',
    '/w/ws_00000000-0000-7b10-9af8-12fd37a880e0/t/th_00000000-0000-7c8c-8c46-80c1c4a0361b'
  );
  expect(screen.getByText('Active')).toBeVisible();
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
      evidence: [],
      acceptedCards: [],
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
  expect(screen.getByText('Active')).toBeVisible();
});
it('edits a card with its read revision and decides the exact pending proposal', async () => {
  const operations = mount();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Details' }));
  const description = screen.getByRole('textbox', { name: /^Card description$/ });
  await user.clear(description);
  await user.type(description, 'Verify build');
  await user.click(screen.getByRole('button', { name: 'Save card' }));
  await waitFor(() =>
    expect(operations['goal.card.edit']).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 'c1', expectedRevision: 2, description: 'Verify build' })
    )
  );
  await user.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() =>
    expect(operations['approval.respond']).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
        turnId: 'tu_00000000-0000-7da3-a7fc-80982f9b215e',
        approvalRequestId: 'ap1',
        decision: 'granted',
      })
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
        evidence: [],
        acceptedCards: [],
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
    tasks: [],
    requests: [],
  } as unknown as ReturnType<typeof view>);
  operations['goal.create'].mockRejectedValueOnce(new TypeError('Unknown transport result'));
  const user = userEvent.setup();
  await user.type(await screen.findByRole('textbox', { name: 'Goal intent' }), 'Review a design');
  await user.click(screen.getByRole('button', { name: 'Create Goal' }));
  await waitFor(() => expect(operations['goal.create']).toHaveBeenCalledOnce());
  await screen.findByText(unknownOutcome.goal);
  const first = structuredClone(operations['goal.create'].mock.calls[0]!);
  expect(first[0].requestId).toEqual(expect.any(String));
  await repeatChange(user);
  await waitFor(() => expect(operations['goal.create']).toHaveBeenCalledTimes(2));
  expect(operations['goal.create'].mock.calls[1]).toEqual(first);
  expect(first[0]).toMatchObject({
    originThreadId: 'th_00000000-0000-70a0-9cde-4561f64881c6',
    intent: 'Review a design',
  });
});

it('moves focus to the accepted completion when the decision comes back', async () => {
  const data = view();
  const candidate = {
    intentRevision: 0,
    intent: data.goal!.intent,
    evidence: [],
    acceptedCards: [],
    unresolvedWork: ['Publication remains'],
    summary: 'Review release evidence',
  };
  const request: (typeof data.requests)[number] = {
    ...boardRequest(),
    operation: 'goal.completion.accept',
    exactIntent: { candidate },
  };
  data.requests = [request];
  const accepted = view();
  accepted.goal!.disposition = {
    kind: 'accepted',
    actorId: data.goal!.responsibleUserId,
    pendingRequestId: request.requestId,
    at,
    candidate,
  };
  const operations = mount(data);
  const accept = await screen.findByRole('button', { name: 'Accept completion' });
  operations['goal.completion.accept'].mockResolvedValue(accepted);
  operations['goal.read'].mockResolvedValue(accepted);
  await userEvent.click(accept);
  expect(await screen.findByRole('heading', { name: 'Accepted completion' })).toHaveFocus();
});
