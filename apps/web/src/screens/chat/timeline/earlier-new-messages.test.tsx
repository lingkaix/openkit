import type { ThreadTimelineResponse } from '@openkit/app-api-schemas';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { CatchUpDivider, EarlierMessages } from './CatchUpDivider';

const oldest = { turnId: 'tu_old', itemId: 'it_outside' };

function ShownSearch() {
  const location = useLocation();
  return <output aria-label="Current address">{location.search}</output>;
}

function messages(recorded: ThreadTimelineResponse['earlierUnread']) {
  return (
    <MemoryRouter>
      <EarlierMessages recorded={recorded} />
      <ShownSearch />
    </MemoryRouter>
  );
}

afterEach(cleanup);

describe('earlier new messages', () => {
  it('shows no link when older unread is unknown or empty', () => {
    const view = render(messages(null));
    expect(screen.queryByRole('link', { name: 'Earlier new messages · Load' })).toBeNull();
    view.rerender(messages({ count: 0, capped: false, oldest: null }));
    expect(screen.queryByRole('link', { name: 'Earlier new messages · Load' })).toBeNull();
    view.rerender(messages(undefined));
    expect(screen.queryByRole('link', { name: 'Earlier new messages · Load' })).toBeNull();
  });

  it('jumps to the oldest unread item from the top-edge link', async () => {
    const user = userEvent.setup();
    render(messages({ count: 3, capped: true, oldest }));
    const link = screen.getByRole('link', { name: 'Earlier new messages · Load' });
    expect(link).toBeVisible();
    await user.click(link);
    expect(screen.getByLabelText('Current address')).toHaveTextContent('item=it_outside');
  });

  it('keeps the divider as New since you were here with no second unread line', () => {
    render(
      <MemoryRouter>
        <CatchUpDivider />
      </MemoryRouter>
    );
    expect(screen.getByRole('group', { name: 'New since you were here' })).toBeVisible();
    expect(screen.queryByText(/earlier unread/i)).toBeNull();
    expect(screen.queryByText('Earlier unread is not in this window.')).toBeNull();
  });
});
