import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { InvitationsPanel } from './InvitationsPanel';
import { myInvitationsKey } from './session';

const pending = {
  workspaceId: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
  invitationId: 'inv_00000000-0000-7d98-aedf-51772368ee4c',
  revision: 21,
  effectiveStatus: 'pending',
  expiresAt: '2027-01-03T01:00:00Z',
};
const accepted = { ...pending, revision: 31, effectiveStatus: 'accepted' };
const joined = {
  workspace: { id: pending.workspaceId, name: 'Research' },
  membershipStatus: 'active',
};

async function openInvitations() {
  const operations = {
    'workspace.my-invitation-list': vi.fn().mockResolvedValue({ items: [pending] }),
    'workspace.my-invitation-accept': vi.fn().mockResolvedValue({ invitation: accepted }),
    'workspace.my-invitation-decline': vi
      .fn()
      .mockResolvedValue({ invitation: { ...pending, revision: 22, effectiveStatus: 'declined' } }),
    'workspace.list': vi.fn().mockResolvedValue({ items: [joined] }),
  };
  const client = {
    operations,
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <InvitationsPanel />
        </CoreClientProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const user = userEvent.setup();
  await screen.findByText('pending');
  async function confirm(action: 'Accept' | 'Decline') {
    await user.click(screen.getByRole('button', { name: action }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent?.includes(pending.workspaceId)).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
  }
  return { user, operations, confirm, queryClient };
}

describe('workspace.my-invitation-accept and workspace.my-invitation-decline · pending revision', () => {
  it('offers the joined Workspace even when another membership has the same name', async () => {
    const { operations, user, confirm } = await openInvitations();
    await confirm('Accept');
    operations['workspace.my-invitation-list'].mockResolvedValue({ items: [accepted] });
    operations['workspace.list'].mockResolvedValue({
      items: [
        {
          workspace: { id: 'ws_00000000-0000-7288-a428-32334d5b78c6', name: 'Research' },
          membershipStatus: 'active',
        },
        joined,
      ],
    });
    await user.click(await screen.findByRole('button', { name: 'Refresh access' }));
    expect(
      await screen.findByRole('button', { name: `Open Research (${pending.workspaceId})` })
    ).toBeVisible();
  });

  it('cancels a stale confirmation and requires a new choice on the refreshed revision', async () => {
    const { user, operations, confirm, queryClient } = await openInvitations();
    expect(screen.getByText(/Expires/)).toBeVisible();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog')).toHaveTextContent(/full member/);
    act(() =>
      queryClient.setQueryData(myInvitationsKey, { items: [{ ...pending, revision: 23 }] })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(operations['workspace.my-invitation-accept']).not.toHaveBeenCalled();
    await confirm('Decline');
    expect(operations['workspace.my-invitation-decline']).toHaveBeenCalledExactlyOnceWith({
      invitationId: pending.invitationId,
      expectedRevision: 23,
    });
    expect(await screen.findByText('declined')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  });

  it.each([true, false])(
    'shows one refusal after confirmed decline and does not replay (retryable: %s)',
    async (retryable) => {
      const { user, operations, confirm } = await openInvitations();
      const decline = operations['workspace.my-invitation-decline'];
      decline.mockRejectedValueOnce(
        new ApiCallError(409, 'Refused', {
          code: retryable ? 'workspace_frozen' : 'workspace_blocked',
          details: {
            workspaceId: pending.workspaceId,
            operation: retryable ? 'capture' : 'delete',
            retryable,
            blockers: [
              {
                kind: 'publication',
                reason: retryable ? 'frozen' : 'pending-publication',
                reference: { workspaceId: pending.workspaceId },
                actions: [],
              },
            ],
          },
        })
      );
      await user.click(screen.getByRole('button', { name: 'Decline' }));
      expect(decline).not.toHaveBeenCalled();
      await user.keyboard('{Escape}');
      await confirm('Decline');
      expect(await screen.findByRole('alert')).toHaveTextContent(
        retryable ? /backup is in progress/i : /workspace sharing operation failed/i
      );
      expect(decline).toHaveBeenCalledTimes(1);
      expect(screen.getByText('pending')).toBeVisible();
    }
  );

  it.each([
    ['workspace_access_denied', 403],
    ['idempotency_key_conflict', 409],
    ['recovery_required', 500],
  ] as const)(
    'rereads and reconfirms after %s before accepting, and verifies access before Open',
    async (code, status) => {
      const { operations, user, confirm } = await openInvitations();
      const accept = operations['workspace.my-invitation-accept'];
      const list = operations['workspace.my-invitation-list'];
      accept.mockRejectedValueOnce(new ApiCallError(status, 'Failed', { code }));
      const reread = deferred<{ items: (typeof pending)[] }>();
      list.mockReturnValueOnce(reread.promise);
      await confirm('Accept');
      await screen.findByRole('alert');
      expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
      await act(async () => reread.resolve({ items: [{ ...pending, revision: 29 }] }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: 'Accept' }));
      expect(accept).toHaveBeenCalledTimes(1);
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }));
      expect(accept).toHaveBeenNthCalledWith(2, {
        invitationId: pending.invitationId,
        expectedRevision: 29,
      });
      await screen.findByText('accepted');
      expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
      list.mockResolvedValueOnce({ items: [accepted] });
      await user.click(screen.getByRole('button', { name: 'Refresh access' }));
      expect(
        await screen.findByRole('button', { name: `Open Research (${accepted.workspaceId})` })
      ).toBeVisible();
      expect(operations['workspace.list']).toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(3);
    }
  );

  it('displays Core-projected Workspace and inviter names on an unfamiliar pending invitation and retains them after accepting', async () => {
    const projectedPending = {
      ...pending,
      workspaceName: 'Trail Team',
      inviterName: 'Ada Lovelace',
    };
    const operations = {
      'workspace.my-invitation-list': vi.fn().mockResolvedValue({ items: [projectedPending] }),
      'workspace.my-invitation-accept': vi.fn().mockResolvedValue({ invitation: accepted }),
      'workspace.my-invitation-decline': vi.fn(),
      'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
    };
    const client = {
      operations,
      core: { meta: vi.fn().mockResolvedValue({}) },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <InvitationsPanel />
          </CoreClientProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    const user = userEvent.setup();
    const offer = `Trail Team (${pending.workspaceId})`;
    expect(await screen.findByText(offer)).toBeVisible();
    expect(screen.getByText('Invited by Ada Lovelace')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Accept' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(`Join ${offer} as a full member?`);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('accepted')).toBeVisible();
    expect(screen.getByText(`Trail Team (${pending.workspaceId})`)).toBeVisible();
    expect(screen.getByText('Invited by Ada Lovelace')).toBeVisible();
  });
});
