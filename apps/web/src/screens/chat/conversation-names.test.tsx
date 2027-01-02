import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { expect, it } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { ThreadStream } from './ThreadStream';
import { timelineFixture } from './timeline/tw4fix2-fixture';

type Fixture = ReturnType<typeof timelineFixture>;

function conversation(
  f: Fixture,
  timeline: ReturnType<Fixture['page']>,
  participants: ReturnType<Fixture['page']>['participants'] = []
) {
  const client = {
    core: { meta: async () => ({}) },
    operations: {
      'thread.timeline': async () => timeline,
      'thread.dashboard': async () => ({ ...f.dashboard([]), participants }),
      'attention.list': async () => ({ items: [] }),
      'thread.items': async () => ({ items: [], nextCursor: null }),
      'thread.read-state': async () => ({ scope: 'window', readItemIds: [], unreadItemIds: [] }),
      'conversation.targets': async () => ({ targets: [], defaultTargetRef: null }),
    },
  } as unknown as CoreClient;
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <ThreadStream workspaceId={f.workspaceId} threadId={f.threadId} mode="chat" />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

it('names the earlier writer and the person who stopped the run from the admitted timeline', async () => {
  const user = userEvent.setup();
  const f = timelineFixture();
  const id = allocateEntityId('tu');
  const stopped = { kind: 'user' as const, id: allocateEntityId('usr') };
  const run = f.run(1, id, [f.detail(f.message(id, 'Review these changes'))], 0, {
    status: 'interrupted',
    interruptedBy: { visibility: 'available', actor: stopped },
  });
  conversation(
    f,
    f.page([run], {
      participants: [
        { kind: 'user', id: f.userId, displayName: 'Jo' },
        { ...stopped, displayName: 'Sam' },
      ],
    })
  );
  await screen.findByText('Review these changes');
  expect(await screen.findByText('Jo')).toBeVisible();
  expect(screen.queryByText('Someone')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Details' }));
  expect(await screen.findByText(/Stopped by Sam/)).toBeVisible();
});

it('keeps the client names supplied for two agents acting for the same person', async () => {
  const f = timelineFixture();
  const participants = ['Desktop', 'Editor'].map((client) => ({
    kind: 'integration' as const,
    id: `external-${client}`,
    displayName: `Jo’s agent (${client})`,
  }));
  const runs = participants.map(({ kind, id }, index) => {
    const turn = allocateEntityId('tu');
    const actor = { kind, id, responsibleUserId: f.userId };
    const message = f.item(turn, { type: 'user-message', text: `Request ${index}`, actor });
    return f.run(index + 1, turn, [f.detail(message)], 0, { triggerActor: actor });
  });
  conversation(f, f.page(runs, { participants }));
  await screen.findByText('Request 1');
  expect(await screen.findByText('Jo’s agent (Desktop)')).toBeVisible();
  expect(screen.getByText('Jo’s agent (Editor)')).toBeVisible();
  expect(screen.queryByText(/external-/)).toBeNull();
});

it('distinguishes a Goal writer from a person with the same ID and never infers a restricted stop', async () => {
  const user = userEvent.setup();
  const f = timelineFixture();
  const id = allocateEntityId('tu');
  const note = f.item(id, {
    type: 'status',
    level: 'info',
    title: 'Goal note',
    summary: 'Check the route.',
    goalEntry: {
      kind: 'note',
      goalId: 'atlas',
      cardId: 'route',
      cardRevision: 1,
      body: 'Check the route.',
      author: { kind: 'agent', id: f.userId, responsibleUserId: f.userId },
    },
  });
  const run = f.run(1, id, [f.detail(note)], 0, {
    status: 'interrupted',
    interruptedBy: { visibility: 'restricted' },
  });
  conversation(
    f,
    f.page([run], {
      participants: [{ kind: 'agent', id: f.userId, displayName: 'Map maker' }],
    }),
    [{ kind: 'user', id: f.userId, displayName: 'Jo' }]
  );
  expect(await screen.findByText('Started by Jo')).toBeVisible();
  expect(screen.getByText('by Map maker')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Details' }));
  expect(await screen.findByText('Run details')).toBeVisible();
  expect(screen.queryByText(/Stopped by/)).toBeNull();
});
