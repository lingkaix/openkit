import { allocateEntityId, ItemSchema } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { type GoalMentionDelivery, ItemView } from './ItemView';

it('A-MED-27: only the person addressed by a Goal note sees “To you” in the feed', () => {
  const reader = allocateEntityId('usr');
  const other = allocateEntityId('usr');
  const body = 'Check the coastal route before printing.';
  const item = ItemSchema.parse({
    id: allocateEntityId('it'),
    owner: { kind: 'workspace', workspaceId: allocateEntityId('ws') },
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    type: 'status',
    status: 'completed',
    level: 'info',
    title: 'Goal note',
    summary: body,
    goalEntry: {
      kind: 'note',
      author: { kind: 'agent', id: 'map-maker', responsibleUserId: other },
      goalId: 'atlas',
      cardId: 'coast',
      cardRevision: 1,
      body,
      mentions: [{ kind: 'person', userId: reader }],
    },
    createdAt: '2026-09-16T05:20:01.000Z',
    completedAt: '2026-09-16T05:20:01.000Z',
  });
  const { rerender } = render(<ItemView item={item} viewerUserId={reader} />);
  expect(screen.getByText(body)).toBeVisible();
  expect(screen.getByText('To you')).toBeVisible();
  expect(screen.queryByText(/delivered|read receipt/i)).toBeNull();

  for (const viewer of [other, null]) {
    rerender(<ItemView item={item} viewerUserId={viewer} />);
    expect(screen.getByText(body)).toBeVisible();
    expect(screen.queryByText('To you')).toBeNull();
  }
});

it('shows role mention delivery states only to the sender and uses Received alone when recipientAgentId is withheld', () => {
  const sender = allocateEntityId('usr');
  const other = allocateEntityId('usr');
  const itemId = allocateEntityId('it');
  const body = 'Include a scale on the map.';
  const reviewerMention = {
    kind: 'card-role' as const,
    cardId: 'coast',
    role: 'reviewer' as const,
  };
  const coordinatorMention = { kind: 'goal-holder' as const };
  const item = ItemSchema.parse({
    id: itemId,
    owner: { kind: 'workspace', workspaceId: allocateEntityId('ws') },
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    type: 'status',
    status: 'completed',
    level: 'info',
    title: 'Goal note',
    summary: body,
    goalEntry: {
      kind: 'note',
      author: { kind: 'user', id: sender },
      goalId: 'atlas',
      cardId: 'coast',
      cardRevision: 1,
      body,
      // Repeated role target should produce one delivery line, and person mention never gets a receipt.
      mentions: [
        reviewerMention,
        reviewerMention,
        coordinatorMention,
        { kind: 'person', userId: other },
      ],
    },
    createdAt: '2026-09-16T05:20:01.000Z',
    completedAt: '2026-09-16T05:20:01.000Z',
  });

  const participants = new Map<string, string>([
    ['agent:agent_pi', 'Pi Worker'],
    [`user:${other}`, 'Sam'],
  ]);

  const waiting: GoalMentionDelivery[] = [
    { itemId, mention: reviewerMention, state: 'waiting' },
    { itemId, mention: coordinatorMention, state: 'refused' },
  ];
  const { rerender } = render(
    <ItemView
      item={item}
      viewerUserId={sender}
      participantNames={participants}
      mentionDeliveries={waiting}
    />
  );
  expect(screen.getAllByText('Reviewer: Waiting')).toHaveLength(1);
  expect(screen.getByText('Coordinator: Refused')).toBeVisible();
  expect(screen.queryByText(/Sam:/)).toBeNull();

  // Received with known agent ID shows participant name.
  rerender(
    <ItemView
      item={item}
      viewerUserId={sender}
      participantNames={participants}
      mentionDeliveries={[
        { itemId, mention: reviewerMention, state: 'received', recipientAgentId: 'agent_pi' },
        { itemId, mention: coordinatorMention, state: 'unknown' },
      ]}
    />
  );
  expect(screen.getByText('Reviewer: Received by Pi Worker')).toBeVisible();
  expect(screen.getByText('Coordinator: Status unknown')).toBeVisible();

  // Received with withheld recipientAgentId renders 'Received' alone.
  rerender(
    <ItemView
      item={item}
      viewerUserId={sender}
      participantNames={participants}
      mentionDeliveries={[{ itemId, mention: reviewerMention, state: 'received' }]}
    />
  );
  expect(screen.getByText('Reviewer: Received')).toBeVisible();
  expect(screen.queryByText(/Received by/)).toBeNull();

  // Non-sender or unverified/omitted viewer never sees sender delivery states.
  for (const viewer of [other, null, undefined]) {
    rerender(
      <ItemView
        item={item}
        viewerUserId={viewer}
        participantNames={participants}
        mentionDeliveries={[
          { itemId, mention: reviewerMention, state: 'received', recipientAgentId: 'agent_pi' },
        ]}
      />
    );
    expect(screen.queryByText(/Reviewer:/)).toBeNull();
  }
});

it('shows role mention delivery state to the responsible person of an Agent-authored Goal note', () => {
  const responsible = allocateEntityId('usr');
  const itemId = allocateEntityId('it');
  const mention = { kind: 'card-role' as const, cardId: 'coast', role: 'holder' as const };
  const item = ItemSchema.parse({
    id: itemId,
    owner: { kind: 'workspace', workspaceId: allocateEntityId('ws') },
    threadId: allocateEntityId('th'),
    turnId: allocateEntityId('tu'),
    type: 'status',
    status: 'completed',
    level: 'info',
    title: 'Goal note',
    summary: 'Ready for contour check.',
    goalEntry: {
      kind: 'note',
      author: { kind: 'agent', id: 'agent_pi', responsibleUserId: responsible },
      goalId: 'atlas',
      cardId: 'coast',
      cardRevision: 1,
      body: 'Ready for contour check.',
      mentions: [mention],
    },
    createdAt: '2026-09-16T05:20:01.000Z',
    completedAt: '2026-09-16T05:20:01.000Z',
  });
  render(
    <ItemView
      item={item}
      viewerUserId={responsible}
      mentionDeliveries={[{ itemId, mention, state: 'received' }]}
    />
  );
  expect(screen.getByText('Card holder: Received')).toBeVisible();
});
