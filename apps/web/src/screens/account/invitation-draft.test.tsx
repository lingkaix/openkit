import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { coreFailure } from '../../test/operation-failure';
import { useWorkspaceStore } from '../workspace-store';
import { RequestNotSentError } from './account-visit';
import { MembersScreen } from './MembersScreen';
import { accountAdmissionKey } from './session';

const team = {
  workspace: { id: 'ws_00000000-0000-7d15-8bb9-5d57f3c7a053', name: 'Research', kind: 'general' },
  accessCause: 'membership',
  membershipStatus: 'active',
  membershipRevision: 17,
  registryRevision: 9,
  isOwner: true,
  ownerUserId: 'usr_00000000-0000-7108-840f-833c46c69722',
};
const other = {
  ...team,
  workspace: { ...team.workspace, id: 'ws_00000000-0000-71f5-922f-6fd42f52f580', name: 'Planning' },
};
const member = {
  userId: 'usr_00000000-0000-732c-ad36-35686dc3d29f',
  revision: 12,
  isOwner: false,
  status: 'active',
};
const address = ['person', 'example.invalid'].join('@');
const invitation = {
  invitationId: 'inv_00000000-0000-7d98-aedf-51772368ee4c',
  inviteeUserId: member.userId,
  revision: 1,
  effectiveStatus: 'pending',
  expiresAt: '2027-01-02T01:00:00Z',
};

async function openMembers(administrator = false) {
  const items = [
    administrator
      ? {
          ...team,
          accessCause: 'administrator',
          membershipStatus: null,
          membershipRevision: null,
          isOwner: false,
        }
      : team,
    other,
  ];
  const operations = {
    'workspace.list': vi.fn().mockResolvedValue({ items }),
    'workspace.member-list': vi.fn().mockResolvedValue({
      items: [{ ...member, userId: team.ownerUserId, isOwner: true }, member],
    }),
    'workspace.invitation-list': vi.fn().mockResolvedValue({ items: [] }),
    'workspace.invitation-create': vi.fn().mockResolvedValue({ invitation }),
    'workspace.ownership-transfer': vi.fn().mockResolvedValue({
      workspace: { ...team, isOwner: false, ownerUserId: member.userId, registryRevision: 10 },
    }),
    'workspace.member-remove': vi.fn(),
    'workspace.leave': vi.fn().mockResolvedValue({
      member: { ...member, workspaceId: team.workspace.id, status: 'removed' },
    }),
  };
  const client = {
    operations,
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(accountAdmissionKey, { items });
  useWorkspaceStore.setState({ currentWorkspaceId: team.workspace.id, selectionUserKey: null });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MembersScreen />
      </CoreClientProvider>
    </QueryClientProvider>
  );
  await screen.findByText('No invitations.');
  const field = screen.getByRole('textbox', { name: 'Invitee email' });
  return { operations, queryClient, field, user: userEvent.setup() };
}

afterEach(() => useWorkspaceStore.setState({ currentWorkspaceId: null, selectionUserKey: null }));

describe('workspace.invitation-create · full membership and a transient address', () => {
  it.each([
    ['invitee_unavailable', 409, /The invited user is unavailable/i],
    ['workspace_access_denied', 403, /access denied/i],
    [
      'idempotency_key_conflict',
      409,
      /OpenKit refused the change. Check the current Workspace records/i,
    ],
    [
      'recovery_required',
      500,
      /We couldn't confirm the change. Check the current records before trying again/i,
    ],
  ] as const)(
    'retains only the live field on %s and clears after a confirmed correction',
    async (code, status, outcome) => {
      const { operations, field, queryClient, user } = await openMembers();
      const create = operations['workspace.invitation-create'];
      const reason =
        code === 'workspace_access_denied'
          ? 'Workspace access denied.'
          : code === 'invitee_unavailable'
            ? 'The invited user is unavailable.'
            : `Private detail for ${address}.`;
      create.mockRejectedValueOnce(await coreFailure(status, code, reason));
      expect(screen.getByText(/full membership in Research/)).toBeVisible();
      await user.click(field);
      await user.keyboard(address);
      await user.tab();
      await user.keyboard('{Enter}');
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(outcome);
      expect(alert.textContent?.includes(address)).toBe(false);
      expect(document.body.textContent?.includes(address)).toBe(false);
      expect(field).toHaveValue(address);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].inviteeEmail === address).toBe(true);
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((m) => m.state)
        ).includes(address)
      ).toBe(false);
      expect(
        JSON.stringify(
          queryClient
            .getQueryCache()
            .getAll()
            .map((q) => q.state)
        ).includes(address)
      ).toBe(false);
      expect(JSON.stringify([localStorage, sessionStorage, location.href]).includes(address)).toBe(
        false
      );
      await user.clear(field);
      await user.type(field, `new-${address}`);
      await user.keyboard('{Enter}');
      await screen.findByText('Invitation created.');
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1][0].inviteeEmail === `new-${address}`).toBe(true);
      expect(field).toHaveValue('');
    }
  );

  it('keeps the invitation draft and says when the request was not sent', async () => {
    const { operations, user, field } = await openMembers();
    operations['workspace.invitation-create'].mockRejectedValueOnce(new RequestNotSentError());
    await user.type(field, address);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(/not sent/i);
    expect(field).toHaveValue(address);
  });

  it('checks outstanding invitations after an uncertain result and never resends automatically', async () => {
    const { operations, user, field } = await openMembers();
    operations['workspace.invitation-create'].mockRejectedValueOnce(new Error(address));
    operations['workspace.invitation-list'].mockResolvedValueOnce({ items: [invitation] });
    await user.type(field, address);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn't confirm the change/);
    expect(await screen.findByRole('button', { name: 'Revoke invitation' })).toBeEnabled();
    expect(operations['workspace.invitation-create']).toHaveBeenCalledTimes(1);
    expect(field).toHaveValue(address);
  });

  it('discards the draft and ignores late settlement after a Workspace switch', async () => {
    const { operations, user, field, queryClient } = await openMembers();
    let fail = () => {};
    operations['workspace.invitation-create'].mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error(address));
        })
    );
    await user.type(field, address);
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Creating invitation…')).toBeVisible();
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((m) => m.state.variables)
      ).includes(address)
    ).toBe(false);
    act(() => useWorkspaceStore.getState().setCurrentWorkspaceId(other.workspace.id));
    const fresh = await screen.findByRole('textbox', { name: 'Invitee email' });
    expect(fresh).toHaveValue('');
    await user.type(fresh, 'draft');
    await act(async () => fail());
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(fresh).toHaveValue('draft');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(operations['workspace.invitation-create'].mock.calls[0][0].workspaceId).toBe(
      team.workspace.id
    );
  });
});

describe('workspace.member-list and workspace.ownership-transfer', () => {
  it('describes administrator access without fabricating a membership or hiding person controls', async () => {
    const { user } = await openMembers(true);
    expect(screen.getByText('You have administrator access')).toBeVisible();
    const members = within(screen.getByRole('table', { name: 'Workspace member records' }));
    expect(members.getAllByRole('row')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Leave Workspace' })).toBeNull();
    for (const name of ['Remove member', 'Transfer ownership']) {
      await user.click(members.getByRole('button', { name }));
      expect(screen.getByRole('dialog')).toHaveTextContent(member.userId);
      await user.keyboard('{Escape}');
    }
  });

  it('requires transfer before leave and uses the independent registry and membership revisions', async () => {
    const { operations, user } = await openMembers();
    expect(screen.queryByRole('button', { name: 'Leave Workspace' })).toBeNull();
    expect(screen.getByText(/Transfer ownership before leaving/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(operations['workspace.ownership-transfer']).toHaveBeenCalledExactlyOnceWith({
      workspaceId: team.workspace.id,
      expectedRegistryRevision: 9,
      targetUserId: member.userId,
    });
    const successor = screen.getByRole('row', { name: new RegExp(member.userId) });
    expect(within(successor).getByRole('status', { name: 'owner' })).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Leave Workspace' }));
    await user.click(screen.getByRole('button', { name: 'Confirm leave' }));
    expect(operations['workspace.leave']).toHaveBeenCalledExactlyOnceWith({
      workspaceId: team.workspace.id,
      expectedRevision: 17,
    });
  });
});
