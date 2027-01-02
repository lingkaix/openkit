// @vitest-environment-options {"url":"https://openkit.example.test/"}
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { deferred } from '../../test/deferred';
import { expectOpenerExplains } from '../../test/form-check';
import { coreFailure } from '../../test/operation-failure';
import { holdDeadline, pressPastDeadline } from '../../test/sent-change';
import { AdministrationScreen } from '../settings/AdministrationScreen';
import { useWorkspaceStore } from '../workspace-store';
import { RequestNotSentError } from './account-visit';
import { memberManagementKeys } from './data';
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
  expiresAt: '2099-01-02T01:00:00Z',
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
    ['idempotency_key_conflict', 409, "Couldn't create that invitation."],
    ['recovery_required', 500, "We don't know if the invitation was created."],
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
      if (code === 'recovery_required')
        await user.click(screen.getByRole('button', { name: 'Leave it' }));
      await user.clear(field);
      await user.type(field, `new-${address}`);
      await user.keyboard('{Enter}');
      await screen.findByText('Invitation created.');
      expect(create).toHaveBeenCalledTimes(2);
      for (const [body] of create.mock.calls) expect(body.requestId).toEqual(expect.any(String));
      expect(create.mock.calls[1][0].requestId).not.toBe(create.mock.calls[0][0].requestId);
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
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "We don't know if the invitation was created."
    );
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
    const transferred = {
      ...team,
      isOwner: false,
      ownerUserId: member.userId,
      registryRevision: 10,
    };
    operations['workspace.list'].mockResolvedValue({ items: [transferred, other] });
    operations['workspace.member-list'].mockResolvedValue({
      items: [
        { ...member, userId: team.ownerUserId },
        { ...member, isOwner: true },
      ],
    });
    await user.click(screen.getByRole('button', { name: 'Transfer ownership' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(operations['workspace.ownership-transfer']).toHaveBeenCalledExactlyOnceWith({
      requestId: expect.any(String),
      workspaceId: team.workspace.id,
      expectedRegistryRevision: 9,
      targetUserId: member.userId,
    });
    const successor = screen.getByRole('row', { name: new RegExp(member.userId) });
    expect(await within(successor).findByRole('status', { name: 'owner' })).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Leave Workspace' }));
    await user.click(screen.getByRole('button', { name: 'Confirm leave' }));
    expect(operations['workspace.leave']).toHaveBeenCalledExactlyOnceWith({
      requestId: expect.any(String),
      workspaceId: team.workspace.id,
      expectedRevision: 17,
    });
  });
});

async function invitePerson(baseUrl = 'https://openkit.example.test') {
  const code = crypto.randomUUID().padEnd(43, 'x');
  const links = [crypto.randomUUID(), crypto.randomUUID()];
  const denied = { ...team, workspace: { ...team.workspace, id: 'private', name: 'Restricted' } };
  const withdrawn: (typeof invitation & { workspaceId: string })[] = [];
  const operations = {
    'workspace.member-list': vi.fn().mockResolvedValue({
      items: [{ ...member, userId: team.ownerUserId, isOwner: true }, member],
    }),
    'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: true }),
    'workspace.list': vi.fn().mockResolvedValue({ items: [team, other, denied] }),
    'worker-environment.list': vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    'config.read': vi.fn().mockResolvedValue({ document: { server: { publicBaseUrl: baseUrl } } }),
    'user.registration-invite': vi.fn().mockResolvedValue({ code }),
    'workspace.invitation-list': vi.fn(async ({ workspaceId }) => {
      if (workspaceId === denied.workspace.id) throw new ApiCallError(403, 'denied');
      return { items: withdrawn.filter((item) => item.workspaceId === workspaceId) };
    }),
    'workspace.invitation-create': vi.fn().mockImplementation(async ({ workspaceId }) => ({
      invitation: { ...invitation, workspaceId },
      inviteLink: `/invite/workspace?code=${links[workspaceId === team.workspace.id ? 0 : 1]}`,
    })),
    'workspace.invitation-revoke': vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
      const revoked = { ...invitation, workspaceId, effectiveStatus: 'revoked' };
      withdrawn.push(revoked);
      return { invitation: revoked };
    }),
  };
  const client = { operations, core: { meta: async () => ({}) } } as unknown as CoreClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <AdministrationScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  async function press(name: string) {
    await user.click(await screen.findByRole('button', { name }));
  }
  await press('Invite a person');
  async function send(...names: RegExp[]) {
    await user.type(await screen.findByLabelText('Email address'), address);
    for (const name of names) await user.click(await screen.findByRole('checkbox', { name }));
    await press('Create invitation');
  }
  return { operations, code, links, press, send, cache, view, user, client };
}

function expectLinkAbsent(cache: QueryClient, code: string) {
  expect(document.body.innerHTML.includes(code)).toBe(false);
  for (const store of [cache.getQueryCache(), cache.getMutationCache()]) {
    expect(JSON.stringify(store.getAll().map((entry) => entry.state)).includes(code)).toBe(false);
  }
}

describe('One invitation for a new person', () => {
  it('keeps the invitation selectable when the browser has no clipboard', async () => {
    const { send, code } = await invitePerson();
    const browser: Partial<Navigator> = navigator;
    const clipboard = vi.spyOn(browser, 'clipboard', 'get').mockReturnValue(undefined);
    try {
      await send();
      await screen.findByText(/Copy this now/);
      expect(screen.getByText(/select the text and copy it manually/i)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
      const range = document.createRange();
      range.selectNodeContents(screen.getByText(/^Join OpenKit/));
      expect(range.toString().includes(code)).toBe(true);
    } finally {
      clipboard.mockRestore();
    }
  });

  it('waits for administrator access before continuing from a completed setup code', async () => {
    const { operations, code, send, press, cache } = await invitePerson();
    const setup = deferred<{ code: string }>();
    operations['user.registration-invite'].mockReturnValueOnce(setup.promise);
    await send(/Research/);
    const access = deferred<unknown>();
    operations['credential.list'].mockReturnValueOnce(access.promise);
    void cache.invalidateQueries({ queryKey: ['settings', 'administration', 'access'] });
    await screen.findByText('Confirm administrator access to continue.');
    await act(async () => setup.resolve({ code }));
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(operations['workspace.invitation-create']).not.toHaveBeenCalled();
    await act(async () => access.reject(new TypeError('offline')));
    await press('Check again');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    await press('Continue');
    await press('Copy invitation');
    expect((await navigator.clipboard.readText()).includes(code)).toBe(true);
    expect(operations['user.registration-invite']).toHaveBeenCalledOnce();
    expect(operations['workspace.invitation-create']).toHaveBeenCalledOnce();
  });

  it('keeps the displayed invitation after a failed access refresh but closes it on denial', async () => {
    const { operations, cache, press, send } = await invitePerson();
    await send(/Research/);
    await press('Copy invitation');
    const shown = await navigator.clipboard.readText();
    const refresh = () =>
      cache.invalidateQueries({ queryKey: ['settings', 'administration', 'access'] });
    operations['credential.list'].mockRejectedValueOnce(new TypeError('offline'));
    await act(refresh);
    await screen.findByText("Couldn't verify administrator authority.");
    await navigator.clipboard.writeText('');
    await press('Copy invitation');
    expect((await navigator.clipboard.readText()) === shown).toBe(true);
    expect(operations['user.registration-invite']).toHaveBeenCalledOnce();
    expect(operations['workspace.invitation-create']).toHaveBeenCalledOnce();
    operations['credential.list'].mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await act(refresh);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent?.includes(shown)).toBe(false);
  });

  it('copies only authorized Workspace links with the setup code and one expiry, and forgets them on close', async () => {
    const { operations, code, links, press, send, cache, view } = await invitePerson();
    await send(/Research/, /Planning/);
    await press('Copy invitation');
    const text = await navigator.clipboard.readText();
    expect(text.includes('https://openkit.example.test/?register=1')).toBe(true);
    expect(text.includes(`2. Paste this setup code:\n${code}\n3.`)).toBe(true);
    for (const link of links)
      expect(text.includes(`https://openkit.example.test/invite/workspace?code=${link}`)).toBe(
        true
      );
    expect(text.endsWith("Don't share this text.")).toBe(true);
    const expiresAt = operations['user.registration-invite'].mock.calls[0]?.[0].expiresAt;
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 7 * 86400000);
    const calls = operations['workspace.invitation-create'].mock.calls;
    expect(calls.map(([input]) => [input.workspaceId, input.delivery, input.expiresAt])).toEqual([
      [team.workspace.id, 'link', expiresAt],
      [other.workspace.id, 'link', expiresAt],
    ]);
    await press('Done');
    await press('Invite a person');
    expect(await screen.findByLabelText('Email address')).toHaveValue('');
    expect(screen.queryByRole('checkbox', { name: /Restricted/ })).toBeNull();
    view.unmount();
    const state = JSON.stringify(
      [...cache.getQueryCache().getAll(), ...cache.getMutationCache().getAll()].map(
        (entry) => entry.state
      )
    );
    for (const secret of [code, ...links]) {
      expect(
        [
          document.body.innerHTML,
          location.href,
          JSON.stringify(history.state),
          state,
          JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),
        ].some((value) => value.includes(secret))
      ).toBe(false);
    }
  });

  it('leaves a refused Workspace out without remaking the setup code or the first link', async () => {
    const { operations, send, press, links } = await invitePerson();
    const create = operations['workspace.invitation-create'];
    create
      .mockResolvedValueOnce({ invitation, inviteLink: `/invite/workspace?code=${links[0]}` })
      .mockRejectedValueOnce(
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
      );
    await send(/Research/, /Planning/);
    expect(await screen.findByText('Planning — Not created')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Planning: Workspace access denied.');
    expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
    await press('Leave this Workspace out');
    await press('Copy invitation');
    const text = await navigator.clipboard.readText();
    expect(text).toContain('Research');
    expect(text).not.toContain('Planning');
    expect(create).toHaveBeenCalledTimes(2);
    expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
  });

  it('keeps the original request through a refused repeat and replaces a stored link only after withdrawal', async () => {
    const { operations, send, press } = await invitePerson();
    const create = operations['workspace.invitation-create'];
    create
      .mockRejectedValueOnce(new TypeError('lost'))
      .mockRejectedValueOnce(
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
      )
      .mockResolvedValueOnce({ invitation: { ...invitation, workspaceId: team.workspace.id } });
    await send(/Research/);
    await press('Send the same again');
    expect(await screen.findByText(/Couldn't check just now/)).toBeVisible();
    expect(screen.getByText("We don't know if the link for Research was created.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Leave this Workspace out' })).toBeNull();
    await press('Send the same again');
    await press('Withdraw link');
    expect(operations['workspace.invitation-revoke']).toHaveBeenCalledExactlyOnceWith({
      requestId: expect.any(String),
      workspaceId: team.workspace.id,
      invitationId: invitation.invitationId,
      expectedRevision: 1,
    });
    await press('Make a new link');
    expect(await screen.findByRole('button', { name: 'Copy invitation' })).toBeVisible();
    const attempts = create.mock.calls.map(([input]) => input);
    expect(attempts).toHaveLength(4);
    expect(attempts[0].requestId).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[2]).toEqual(attempts[0]);
    expect(attempts[3].requestId).not.toBe(attempts[0].requestId);
  });

  it('never offers to withdraw or replace an accepted link returned by a repeat', async () => {
    const { operations, send, press } = await invitePerson();
    operations['workspace.invitation-create']
      .mockRejectedValueOnce(new TypeError('lost'))
      .mockResolvedValueOnce({ invitation: { ...invitation, effectiveStatus: 'accepted' } });
    await send(/Research/);
    await press('Send the same again');
    expect(await screen.findByText('Someone joined with this link.')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Withdraw link|Make a new link/ })).toBeNull();
  });

  it('allows setup without membership and never repeats a lost setup answer on its own', async () => {
    const { operations, send, press } = await invitePerson();
    operations['user.registration-invite'].mockRejectedValueOnce(new TypeError('lost'));
    await send();
    expect(await screen.findByText('Setup code — Couldn’t confirm')).toBeVisible();
    expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("We don't know if the setup code was created.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Replace setup code' })).toBeNull();
    await press('Leave it');
    expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
    await press('Replace setup code');
    await press('Copy invitation');
    expect(await navigator.clipboard.readText()).not.toContain('Workspace');
    expect(operations['workspace.invitation-create']).not.toHaveBeenCalled();
  });

  it('uses only a fresh authorized address, including after a failed refresh', async () => {
    const { operations, press, user, cache } = await invitePerson('https://old.example.test');
    await user.type(await screen.findByLabelText('Email address'), address);
    const submit = screen.getByRole('button', { name: 'Create invitation' });
    expect(submit).toBeEnabled();
    const refresh = deferred<unknown>();
    operations['config.read'].mockReturnValueOnce(refresh.promise);
    void cache.invalidateQueries({ queryKey: ['settings', 'configuration', 'entity'] });
    expect(await screen.findByText('Checking server address…')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create invitation' })).not.toBeEnabled();
    await act(async () => refresh.reject(new ApiCallError(403, 'denied')));
    expect(await screen.findByText('Couldn’t check the server address.')).toBeVisible();
    expect(submit).toBeDisabled();
    expect(operations['user.registration-invite']).not.toHaveBeenCalled();
    operations['config.read'].mockResolvedValue({
      document: { server: { publicBaseUrl: 'https://new.example.test' } },
    });
    await press('Try again');
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    await press('Copy invitation');
    expect(
      (await navigator.clipboard.readText()).includes('https://new.example.test/?register=1')
    ).toBe(true);
  });

  it('gives every part the address confirmed at first display, then keeps the text fixed', async () => {
    const { operations, press, send, cache, links } = await invitePerson(
      'https://previous.example.test'
    );
    const create = operations['workspace.invitation-create'];
    create
      .mockResolvedValueOnce({ invitation, inviteLink: `/invite/workspace?code=${links[0]}` })
      .mockRejectedValueOnce(
        await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.')
      );
    await send(/Research/, /Planning/);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    const config = operations['config.read'];
    const refresh = () =>
      cache.invalidateQueries({ queryKey: ['settings', 'configuration', 'entity'] });
    config.mockResolvedValue({ document: { server: { publicBaseUrl: 'http://localhost' } } });
    await act(refresh);
    await waitFor(() => expect(retry).toBeDisabled());
    config.mockResolvedValue({
      document: { server: { publicBaseUrl: 'https://current.example.test' } },
    });
    await act(refresh);
    await waitFor(() => expect(retry).toBeEnabled());
    await press('Try again');
    await screen.findByRole('button', { name: 'Copy invitation' });
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][0].requestId).toEqual(expect.any(String));
    expect(create.mock.calls[2][0].requestId).not.toBe(create.mock.calls[1][0].requestId);
    const shown = screen.getByText(/Join OpenKit/).textContent!;
    expect(shown.match(/https:\/\/current\.example\.test/g)).toHaveLength(3);
    expect(shown.includes('previous.example.test')).toBe(false);
    config.mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await act(refresh);
    await press('Copy invitation');
    expect((await navigator.clipboard.readText()) === shown).toBe(true);
  });

  it('withholds completed parts until an authorized address is confirmed without issuing again', async () => {
    const { operations, press, send, code } = await invitePerson();
    await screen.findByLabelText('Email address');
    const check = deferred<unknown>();
    operations['config.read'].mockReturnValueOnce(check.promise);
    await send(/Research/);
    await screen.findByText('Checking server address…');
    expect(document.body.textContent?.includes(code)).toBe(false);
    await act(async () => check.reject(new ApiCallError(403, 'denied')));
    await screen.findByText('Couldn’t check the server address.');
    expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
    await press('Check again');
    await press('Copy invitation');
    expect((await navigator.clipboard.readText()).includes(code)).toBe(true);
    expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
    expect(operations['workspace.invitation-create']).toHaveBeenCalledTimes(1);
  });

  it('checks the original link after a withdrawal conflict without a current offer', async () => {
    const { operations, send, press } = await invitePerson();
    const create = operations['workspace.invitation-create'];
    create.mockResolvedValueOnce({ invitation: { ...invitation, workspaceId: team.workspace.id } });
    operations['workspace.invitation-revoke'].mockRejectedValueOnce(
      await coreFailure(409, 'revision_conflict', 'Offer changed')
    );
    await send(/Research/);
    await press('Withdraw link');
    await screen.findByRole('button', { name: 'Check link' });
    expect(screen.queryByRole('button', { name: 'Withdraw link' })).toBeNull();
    const list = operations['workspace.invitation-list'];
    list.mockResolvedValueOnce({
      items: [
        { ...invitation, workspaceId: team.workspace.id, revision: 2, effectiveStatus: 'accepted' },
      ],
    });
    const reads = list.mock.calls.length;
    await press('Check link');
    expect(list.mock.calls.length).toBeGreaterThan(reads);
    expect(list).toHaveBeenLastCalledWith({ workspaceId: team.workspace.id });
    expect(await screen.findByText('Someone joined with this link.')).toBeVisible();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('creates a setup code alone without waiting for optional Workspace access', async () => {
    const { operations, press, send } = await invitePerson();
    await screen.findByLabelText('Email address');
    await press('Close invitation');
    const loading = deferred<{ items: never[] }>();
    operations['workspace.invitation-list'].mockReturnValueOnce(loading.promise);
    await press('Invite a person');
    expect(await screen.findByText('Checking Workspaces…')).toBeVisible();
    await send();
    await screen.findByRole('button', { name: 'Copy invitation' });
    await act(async () => loading.resolve({ items: [] }));
    expect(operations['workspace.invitation-create']).not.toHaveBeenCalled();
  });

  it('warns before issuance and preserves uncertainty when a replacement is refused', async () => {
    const { operations, send, press } = await invitePerson();
    expect(
      await screen.findByText('An earlier invitation for this address will stop working.')
    ).toBeVisible();
    operations['user.registration-invite']
      .mockRejectedValueOnce(new ApiCallError(403, 'unreadable'))
      .mockRejectedValueOnce(
        await coreFailure(
          409,
          'registration_unavailable',
          'Registration is unavailable for this account.'
        )
      );
    await send();
    expect(await screen.findByText("We don't know if the setup code was created.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Replace setup code' })).toBeNull();
    await press('Leave it');
    expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
    await press('Replace setup code');
    expect(await screen.findByText(/The replacement was not created/)).toBeVisible();
    expect(screen.getByText('Setup code — Couldn’t confirm')).toBeVisible();
    expect(screen.getByText(/earlier code may still work/)).toBeVisible();
  });

  it.each([
    [500, 'recovery_required'],
    [408, 'invalid_request'],
  ] as const)(
    'retains the same link request after an uncertain %s response',
    async (status, code) => {
      const { operations, send, press, links, cache } = await invitePerson();
      const create = operations['workspace.invitation-create'];
      create.mockRejectedValueOnce(await coreFailure(status, code, 'Private diagnostic'));
      await send(/Research/);
      expect(await screen.findByText('Research — Couldn’t confirm')).toBeVisible();
      await press('Send the same again');
      expect(await screen.findByText('The link exists but can’t be shown again.')).toBeVisible();
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
      expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
      expectLinkAbsent(cache, links[0]!);
    }
  );

  it('offers correction for a validated refusal and keeps a local preflight refusal distinct', async () => {
    const { operations, send, press } = await invitePerson();
    operations['workspace.invitation-create']
      .mockRejectedValueOnce(await coreFailure(400, 'invalid_request', 'Raw input'))
      .mockRejectedValueOnce(new RequestNotSentError());
    await send(/Research/);
    expect(await screen.findByText('Research — Not created')).toBeVisible();
    expect(screen.queryByText(/Raw input/)).toBeNull();
    await press('Try again');
    expect(await screen.findByText(/Request not sent/)).toBeVisible();
  });

  it('keeps the first link and replaces a late second link only after withdrawal', async () => {
    const { operations, send, press, cache, code, links } = await invitePerson();
    const late = deferred<unknown>();
    const lateCode = crypto.randomUUID();
    const create = operations['workspace.invitation-create'];
    create
      .mockResolvedValueOnce({ invitation, inviteLink: `/invite/workspace?code=${links[0]}` })
      .mockReturnValueOnce(late.promise);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      await send(/Research/, /Planning/);
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      await act(() => vi.advanceTimersByTimeAsync(30000));
      expect(screen.getByText('Research — Created')).toBeVisible();
      expect(screen.getByText('Planning — Couldn’t confirm')).toBeVisible();
      await act(async () =>
        late.resolve({
          invitation: { ...invitation, workspaceId: other.workspace.id },
          inviteLink: `/invite/workspace?code=${lateCode}`,
        })
      );
      expect(await screen.findByRole('button', { name: 'Withdraw link' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
      expectLinkAbsent(cache, lateCode);
      expect(create).toHaveBeenCalledTimes(2);
      await press('Withdraw link');
      expect(operations['workspace.invitation-revoke']).toHaveBeenCalledExactlyOnceWith({
        workspaceId: other.workspace.id,
        invitationId: invitation.invitationId,
        expectedRevision: 1,
        requestId: expect.any(String),
      });
      await press('Make a new link');
      await press('Copy invitation');
      const text = await navigator.clipboard.readText();
      for (const part of [code, ...links]) expect(text.includes(part)).toBe(true);
      expect(text.includes(lateCode)).toBe(false);
      expectLinkAbsent(cache, lateCode);
      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls[2][0].requestId).not.toBe(create.mock.calls[1][0].requestId);
      expect(operations['user.registration-invite']).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // A-web-late-answer-P2
  it('says once that a link was created after its dialog was closed, and never shows the link', async () => {
    const { operations, send, press, cache } = await invitePerson();
    const late = deferred<unknown>();
    const lateCode = crypto.randomUUID();
    const create = operations['workspace.invitation-create'];
    create.mockReturnValueOnce(late.promise);
    const passDeadline = holdDeadline();
    await send(/Research/);
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    await passDeadline();
    await press('Close invitation');
    await press('Invite a person');
    await screen.findByLabelText('Email address');
    await act(async () =>
      late.resolve({
        invitation: { ...invitation, workspaceId: team.workspace.id },
        inviteLink: `/invite/workspace?code=${lateCode}`,
      })
    );
    expect(await screen.findAllByText(/^(The earlier change was saved|Saved)\./)).toHaveLength(1);
    expectLinkAbsent(cache, lateCode);
    expect(create).toHaveBeenCalledOnce();
  });

  // A-web-late-answer-P2
  it.each([
    { what: 'a link made in Members', left: false },
    { what: 'a link made in Members', left: true },
    { what: 'a link made in Administration', left: false },
    { what: 'a link made in Administration', left: true },
    { what: 'a setup code', left: false },
    { what: 'a setup code', left: true },
  ])('explains $what on the page after its dialog was closed (left: $left)', async (row) => {
    const late = deferred<unknown>();
    const lateCode = crypto.randomUUID();
    const link = {
      invitation: { ...invitation, workspaceId: team.workspace.id },
      inviteLink: `/invite/workspace?code=${lateCode}`,
    };
    const notice = "We don't know if the link for Research was created.";
    if (row.what === 'a link made in Members') {
      const { operations, user, queryClient } = await openMembers();
      operations['workspace.invitation-create'].mockReturnValueOnce(late.promise);
      await user.click(screen.getByRole('button', { name: 'Copy a link' }));
      const create = await screen.findByRole('button', { name: 'Create link' });
      await waitFor(() => expect(create).toBeEnabled());
      await pressPastDeadline(create);
      await user.click(await screen.findByRole('button', { name: 'Close invitation' }));
      await expectOpenerExplains(user, { notice, left: row.left, save: () => late.resolve(link) });
      expectLinkAbsent(queryClient, lateCode);
      return;
    }
    const { operations, send, press, cache, user } = await invitePerson();
    const setup = row.what === 'a setup code';
    const write = operations[setup ? 'user.registration-invite' : 'workspace.invitation-create'];
    write.mockReturnValueOnce(late.promise);
    const passDeadline = holdDeadline();
    await send(/Research/);
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    await passDeadline();
    await press('Close invitation');
    await expectOpenerExplains(user, {
      notice: setup ? "We don't know if the setup code was created." : notice,
      left: row.left,
      save: () => late.resolve(setup ? { code: lateCode } : link),
    });
    expectLinkAbsent(cache, lateCode);
    expect(write).toHaveBeenCalledOnce();
  });

  it('checks a lost withdrawal before offering a new link', async () => {
    const { operations, send, press } = await invitePerson();
    const create = operations['workspace.invitation-create'];
    create.mockResolvedValueOnce({ invitation: { ...invitation, workspaceId: team.workspace.id } });
    const revoke = operations['workspace.invitation-revoke'];
    revoke.mockRejectedValueOnce(await coreFailure(500, 'recovery_required', 'Check outcome'));
    await send(/Research/);
    await press('Withdraw link');
    expect(await screen.findByText("We don't know if the invitation was withdrawn.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Make a new link' })).toBeNull();
    const list = operations['workspace.invitation-list'];
    list.mockResolvedValueOnce({
      items: [
        { ...invitation, workspaceId: team.workspace.id, revision: 2, effectiveStatus: 'revoked' },
      ],
    });
    const reads = list.mock.calls.length;
    await press('Look again');
    expect(await screen.findByText('This link was withdrawn.')).toBeVisible();
    expect(list.mock.calls.length).toBeGreaterThan(reads);
    expect(list).toHaveBeenLastCalledWith({ workspaceId: team.workspace.id });
    expect(create).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Make a new link' })).toBeDisabled();
    await press('Leave it');
    expect(create).toHaveBeenCalledTimes(1);
    await press('Make a new link');
    expect(await screen.findByRole('button', { name: 'Copy invitation' })).toBeVisible();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].requestId).not.toBe(create.mock.calls[0][0].requestId);
  });

  it('creates a link only for Members after cancelling a different Workspace selection in Administration', async () => {
    const { operations, user, press, view, cache, client } = await invitePerson();
    const planning = await screen.findByRole('checkbox', { name: /Planning/ });
    await user.click(planning);
    expect(planning).toBeChecked();
    await press('Cancel');
    view.unmount();
    cache.setQueryData(accountAdmissionKey, { items: [team, other] });
    useWorkspaceStore.setState({ currentWorkspaceId: team.workspace.id, selectionUserKey: null });
    render(
      <QueryClientProvider client={cache}>
        <CoreClientProvider client={client}>
          <MembersScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    );
    await screen.findByText('No invitations.');
    await press('Copy a link');
    const create = await screen.findByRole('button', { name: 'Create link' });
    expect(create).toBeEnabled();
    await user.click(create);
    expect(operations['workspace.invitation-create']).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workspaceId: team.workspace.id, requestId: expect.any(String) })
    );
    expect(operations['user.registration-invite']).not.toHaveBeenCalled();
  });

  it('checks Members access again before sending from an open dialog', async () => {
    const { operations, user, queryClient } = await openMembers();
    await user.click(screen.getByRole('button', { name: 'Copy a link' }));
    const create = await screen.findByRole('button', { name: 'Create link' });
    expect(create).toBeEnabled();
    operations['workspace.invitation-list'].mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: memberManagementKeys.invitations(team.workspace.id),
      })
    );
    await waitFor(() => expect(create).toBeDisabled());
    await user.click(create);
    expect(operations['workspace.invitation-create']).not.toHaveBeenCalled();
  });

  it('shares one expiry within seven days of Core time when the client clock is ahead', async () => {
    const { operations, send } = await invitePerson();
    const coreNow = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(coreNow + 60_000);
      await send(/Research/, /Planning/);
      const links = operations['workspace.invitation-create'];
      await waitFor(() => expect(links).toHaveBeenCalledTimes(2));
      const setup = operations['user.registration-invite'];
      expect(setup).toHaveBeenCalledTimes(1);
      const expiresAt = setup.mock.calls[0]?.[0].expiresAt;
      // Core accepts a future expiry up to seven days from its own clock.
      expect(Date.parse(expiresAt)).toBeGreaterThan(coreNow);
      expect(Date.parse(expiresAt)).toBeLessThanOrEqual(coreNow + 7 * 86_400_000);
      for (const workspaceId of [team.workspace.id, other.workspace.id]) {
        expect(links).toHaveBeenCalledWith(expect.objectContaining({ workspaceId, expiresAt }));
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it('removes the copy action and text if the deadline passed while the tab was asleep', async () => {
    const { send, press, code, operations } = await invitePerson();
    await send();
    await screen.findByRole('button', { name: 'Copy invitation' });
    const expiresAt = operations['user.registration-invite'].mock.calls[0]?.[0].expiresAt;
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt));
    try {
      await press('Copy invitation');
      expect(await screen.findByText('This invitation expired.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Copy invitation' })).toBeNull();
      expect(document.body.textContent?.includes(code)).toBe(false);
      expect((await navigator.clipboard.readText()).includes(code)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('creates nothing when the only address is loopback', async () => {
    const { operations } = await invitePerson('http://127.0.0.1');
    expect(await screen.findByText(/only works on this computer/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create invitation' })).toBeNull();
    expect(operations['user.registration-invite']).not.toHaveBeenCalled();
  });

  it('offers the same one-time link in Members without creating a new account', async () => {
    const { operations, user } = await openMembers();
    operations['workspace.invitation-create'].mockResolvedValueOnce({
      invitation,
      inviteLink: `/invite/workspace?code=${crypto.randomUUID()}`,
    });
    await user.click(screen.getByRole('button', { name: 'Copy a link' }));
    await user.click(await screen.findByRole('button', { name: 'Create link' }));
    expect(await screen.findByRole('button', { name: 'Copy invitation' })).toBeVisible();
    expect(operations['workspace.invitation-create']).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: team.workspace.id, delivery: 'link' })
    );
  });
});
