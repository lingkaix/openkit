import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppProviders } from '../../app/providers';
import { AppRoutes } from '../../app/routes';
import { readSentChanges } from '../../app/sent-change';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, lookAgain, unknownOutcome } from '../../test/sent-change';
import { InvitationsPanel } from './InvitationsPanel';
import { myInvitationsKey } from './session';

const pending = {
  workspaceId: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053',
  invitationId: 'inv_00000000-0000-7d98-aedf-51772368ee4c',
  revision: 21,
  effectiveStatus: 'pending',
  expiresAt: '2099-01-03T01:00:00Z',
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
    'workspace.my-invitation-decline': vi.fn(async ({ expectedRevision }) => ({
      invitation: { ...pending, revision: expectedRevision + 1, effectiveStatus: 'declined' },
    })),
    'workspace.list': vi.fn().mockResolvedValue({ items: [joined] }),
  };
  const client = {
    operations,
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mount = () =>
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <InvitationsPanel />
          </CoreClientProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  const view = mount();
  const user = userEvent.setup();
  await screen.findByText('pending');
  async function confirm(action: 'Accept' | 'Decline') {
    await user.click(screen.getByRole('button', { name: action }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent?.includes(pending.workspaceId)).toBe(true);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
  }
  return { user, operations, confirm, queryClient, view, mount };
}

describe('workspace.my-invitation-accept and workspace.my-invitation-decline · pending revision', () => {
  it('still reports acceptance on return without the invitation in the list', async () => {
    const { operations, confirm, queryClient, view, mount } = await openInvitations();
    await confirm('Accept');
    expect(await screen.findByText('Invitation accepted.')).toBeVisible();
    view.unmount();
    queryClient.removeQueries({ queryKey: myInvitationsKey, exact: true });
    operations['workspace.my-invitation-list'].mockResolvedValue({ items: [] });
    mount();
    await screen.findByText('No invitations.');
    expect(screen.getByText('Invitation accepted.')).toBeVisible();
    expect(screen.queryByText('Invitation declined.')).toBeNull();
    expect(operations['workspace.my-invitation-accept']).toHaveBeenCalledOnce();
    expect(operations['workspace.my-invitation-decline']).not.toHaveBeenCalled();
  });

  it('offers the joined Workspace even when another membership has the same name', async () => {
    const { operations, user, confirm } = await openInvitations();
    operations['workspace.my-invitation-list'].mockResolvedValue({ items: [accepted] });
    await confirm('Accept');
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
    operations['workspace.my-invitation-list'].mockResolvedValue({
      items: [{ ...pending, revision: 24, effectiveStatus: 'declined' }],
    });
    await confirm('Decline');
    expect(operations['workspace.my-invitation-decline']).toHaveBeenCalledExactlyOnceWith({
      invitationId: pending.invitationId,
      expectedRevision: 23,
      requestId: expect.any(String),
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
        await coreFailure(409, retryable ? 'workspace_frozen' : 'workspace_blocked', 'Refused', {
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
      accept.mockRejectedValueOnce(await coreFailure(status, code, 'Failed'));
      const reread = deferred<{ items: (typeof pending)[] }>();
      list.mockReturnValueOnce(reread.promise);
      await confirm('Accept');
      await screen.findByRole('alert');
      expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
      await act(async () => reread.resolve({ items: [{ ...pending, revision: 29 }] }));
      if (code === 'recovery_required') {
        expect(screen.getByRole('alert')).toHaveTextContent(unknownOutcome.invitationAccepted);
        expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
        await leaveChange(user);
      }
      await waitFor(() => expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled());
      await user.click(screen.getByRole('button', { name: 'Accept' }));
      expect(accept).toHaveBeenCalledTimes(1);
      list.mockResolvedValue({ items: [accepted] });
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }));
      expect(accept).toHaveBeenNthCalledWith(2, {
        invitationId: pending.invitationId,
        expectedRevision: 29,
        requestId: expect.any(String),
      });
      expect(accept.mock.calls[0]?.[0].requestId).toEqual(expect.any(String));
      expect(accept.mock.calls[1]?.[0].requestId).not.toBe(accept.mock.calls[0]?.[0].requestId);
      await screen.findByText('accepted');
      expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
      const listReads = list.mock.calls.length;
      await user.click(screen.getByRole('button', { name: 'Refresh access' }));
      expect(
        await screen.findByRole('button', { name: `Open Research (${accepted.workspaceId})` })
      ).toBeVisible();
      expect(operations['workspace.list']).toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(listReads + 1);
    }
  );

  it('shows an unanswered join in My invitations', async () => {
    const code = crypto.randomUUID();
    const other = {
      ...pending,
      workspaceId: 'ws_00000000-0000-7288-a428-32334d5b78c6',
      invitationId: 'inv_00000000-0000-7d98-aedf-51772368ee5d',
    };
    const list = vi.fn().mockResolvedValue({ items: [pending, other] });
    const redeem = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const client = {
      core: { meta: async () => ({}) },
      auth: { email: { getSession: async () => ({ user: { id: 'member', name: 'Rae' } }) } },
      operations: {
        'workspace.list': async () => ({ items: [] }),
        'caller.read': async () => ({ userId: 'member', credential: { kind: 'session' } }),
        'workspace.invitation-preview': async () => ({
          workspaceId: pending.workspaceId,
          workspaceName: 'Research',
          inviterName: 'Sam',
          membershipStatus: null,
          addressedInvitation: { invitationId: pending.invitationId, revision: pending.revision },
        }),
        'workspace.invitation-redeem': redeem,
        'workspace.my-invitation-list': list,
      },
    } as unknown as CoreClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    const sentence = "We don't know if you joined the Workspace.";
    function privateCode() {
      expect(document.body.innerHTML.includes(code)).toBe(false);
      expect(JSON.stringify(readSentChanges(client)).includes(code)).toBe(false);
      for (const cache of [queryClient.getQueryCache(), queryClient.getMutationCache()]) {
        expect(JSON.stringify(cache.getAll().map((entry) => entry.state)).includes(code)).toBe(
          false
        );
      }
    }
    window.history.replaceState(null, '', `/invite/workspace?code=${code}`);
    const visit = render(
      <AppProviders client={client} queryClient={queryClient}>
        <AppRoutes />
      </AppProviders>
    );
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByText(sentence)).toBeVisible();
    expect(redeem.mock.calls[0]?.[0].code === code).toBe(true);
    privateCode();
    visit.unmount();
    window.history.replaceState(null, '', '/');
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>
            <InvitationsPanel />
          </CoreClientProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
    await screen.findByRole('table', { name: 'My invitation records' });
    const decision = (id: string, name: string) =>
      within(screen.getByRole('row', { name: new RegExp(id) })).getByRole('button', { name });
    function held() {
      expect(screen.getByText(sentence)).toBeVisible();
      for (const name of ['Accept', 'Decline']) {
        expect(decision(pending.workspaceId, name)).toBeDisabled();
        expect(decision(other.workspaceId, name)).toBeEnabled();
      }
      expect(redeem).toHaveBeenCalledTimes(1);
      privateCode();
    }
    held();
    const before = list.mock.calls.length;
    await lookAgain(user);
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    await screen.findByText('The list is up to date now. Check whether your change is there.');
    held();
    await leaveChange(user);
    expect(screen.queryByText(sentence)).toBeNull();
    for (const name of ['Accept', 'Decline'])
      expect(decision(pending.workspaceId, name)).toBeEnabled();
    expect(redeem).toHaveBeenCalledTimes(1);
    privateCode();
  });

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
    operations['workspace.my-invitation-list'].mockResolvedValue({
      items: [{ ...accepted, workspaceName: 'Trail Team', inviterName: 'Ada Lovelace' }],
    });
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('accepted')).toBeVisible();
    expect(screen.getByText(`Trail Team (${pending.workspaceId})`)).toBeVisible();
    expect(screen.getByText('Invited by Ada Lovelace')).toBeVisible();
  });
});
