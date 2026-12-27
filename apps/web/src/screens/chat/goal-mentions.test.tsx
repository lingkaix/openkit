import { allocateEntityId, ItemSchema } from '@openkit/protocol';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ItemView } from './ItemView';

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
