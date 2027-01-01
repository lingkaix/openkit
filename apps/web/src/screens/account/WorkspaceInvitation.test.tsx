import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { AppProviders } from '../../app/providers';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { RequestNotSentError } from './account-visit';

const offer = {
  workspaceId: 'ws_field',
  workspaceName: 'Field studies',
  inviterName: 'Sam',
  membershipStatus: null,
};
const unavailable = await coreFailure(403, 'workspace_access_denied', 'Internal diagnostic');
const signedOut = new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });
const route = '/invite/workspace';

afterEach(() => window.history.replaceState(null, '', '/'));

function openLink(
  options: { signedIn?: boolean; search?: string; preview?: () => Promise<unknown> } = {}
) {
  const code = crypto.randomUUID();
  window.history.replaceState(null, '', route + (options.search ?? `?code=${code}`));
  let signedIn = options.signedIn ?? true;
  const operations = {
    'workspace.list': vi.fn(async () => {
      if (!signedIn) throw signedOut;
      return { items: [] };
    }),
    'caller.read': vi.fn().mockResolvedValue({ userId: 'member', credential: { kind: 'session' } }),
    'workspace.invitation-preview': vi.fn(options.preview ?? (async () => offer)),
    'workspace.invitation-redeem': vi
      .fn()
      .mockResolvedValue({ invitation: { effectiveStatus: 'accepted', workspaceId: 'project' } }),
    'workspace.my-invitation-decline': vi
      .fn()
      .mockResolvedValue({ invitation: { effectiveStatus: 'declined' } }),
  };
  const email = {
    lookupRegistration: vi
      .fn()
      .mockResolvedValue({ email: 'rae@example.test', expiresAt: '2099-01-01T00:00:00Z' }),
    completeRegistration: vi.fn().mockResolvedValue({ success: true }),
    signIn: vi.fn(async () => {
      signedIn = true;
    }),
    signOut: vi.fn(async () => {
      signedIn = false;
    }),
    getSession: vi.fn().mockResolvedValue({ user: { id: 'member', name: 'Rae' } }),
  };
  const client = {
    operations,
    auth: { email },
    core: { meta: async () => ({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <AppProviders client={client} queryClient={queryClient}>
      <AppRoutes />
    </AppProviders>
  );
  return { code, operations, email, queryClient, user: userEvent.setup(), view };
}

it('shows the sender, Workspace and current account before joining once by keyboard', async () => {
  const { code, operations, user, queryClient, view } = openLink();
  const accept = await screen.findByRole('button', { name: 'Accept' });
  expect(screen.getByText(/Field studies/)).toBeVisible();
  expect(screen.getByText(/Sam/)).toBeVisible();
  expect(screen.getByText(/Rae/)).toBeVisible();
  expect(window.location.search).toBe('');
  expect(window.history.state?.usr).toBeFalsy();
  expect(await axe(view.container)).toHaveNoViolations();
  const redeem = operations['workspace.invitation-redeem'];
  expect(redeem).not.toHaveBeenCalled();
  const pending = deferred<unknown>();
  redeem.mockReturnValueOnce(pending.promise);
  accept.focus();
  await user.keyboard('{Enter}{Enter}');
  expect(await screen.findByText(/Joining/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Decline' })).toBeDisabled();
  expect(redeem).toHaveBeenCalledTimes(1);
  expect(redeem.mock.calls[0]?.[0].code === code).toBe(true);
  await act(async () =>
    pending.resolve({ invitation: { effectiveStatus: 'accepted', workspaceId: 'project' } })
  );
  expect(await screen.findByText(/You joined/)).toBeVisible();
  expect(screen.getByText(/connect a desktop agent/i)).toBeVisible();
  expect(screen.getByText(/\/mcp$/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  const states = [
    ...queryClient.getQueryCache().getAll(),
    ...queryClient.getMutationCache().getAll(),
  ].map((entry) => entry.state);
  expect(JSON.stringify(states).includes(code)).toBe(false);
  expect(document.body.textContent?.includes(code)).toBe(false);
});

it('withholds a confirmed join from a different caller after an admission failure', async () => {
  const { operations, email, user } = openLink();
  const accept = await screen.findByRole('button', { name: 'Accept' });
  operations['workspace.list'].mockRejectedValueOnce(new TypeError('offline'));
  await user.click(accept);
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(document.body.textContent).not.toMatch(/Field studies|Sam|Rae/);
  operations['caller.read'].mockResolvedValue({ userId: 'other', credential: { kind: 'session' } });
  email.getSession.mockResolvedValue({ user: { id: 'other', name: 'Pat' } });
  operations['workspace.invitation-preview'].mockRejectedValue(unavailable);
  await user.click(retry);
  expect(await screen.findByText(/Signed in as Pat/)).toBeVisible();
  expect(await screen.findByRole('alert')).toHaveTextContent(/already be used/);
  expect(document.body.textContent).not.toMatch(/Field studies|You joined|Sam|Rae/);
  expect(operations['workspace.invitation-redeem']).toHaveBeenCalledTimes(1);
});

it('clears the previous join when a new invitation opens in the same tab', async () => {
  const { operations, user } = openLink();
  await user.click(await screen.findByRole('button', { name: 'Accept' }));
  expect(await screen.findByText(/You joined/)).toBeVisible();
  expect(screen.getByText(/connect a desktop agent/i)).toBeVisible();
  expect(screen.getByText(/\/mcp$/)).toBeVisible();
  operations['workspace.invitation-preview'].mockResolvedValue({
    ...offer,
    workspaceName: 'Second project',
  });
  await act(async () => {
    window.history.pushState(null, '', `${route}?code=${crypto.randomUUID()}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('Second project (ws_field)')).toBeVisible();
  expect(screen.queryByText(/You joined/)).toBeNull();
  expect(operations['workspace.invitation-redeem']).toHaveBeenCalledTimes(1);
});

it('keeps the same link through sign-in and never redeems on arrival', async () => {
  const { code, operations, user } = openLink({ signedIn: false });
  await screen.findByRole('heading', { name: 'Account access' });
  expect(window.location.search).toBe('');
  expect(operations['workspace.invitation-preview']).not.toHaveBeenCalled();
  await user.type(
    screen.getByLabelText(/Email/),
    [crypto.randomUUID(), crypto.randomUUID()].join('@')
  );
  await user.type(screen.getByLabelText(/Password/), crypto.randomUUID());
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText(/Field studies/)).toBeVisible();
  const args: unknown[][] = operations['workspace.invitation-preview'].mock.calls;
  expect((args[0]?.[0] as { code: string } | undefined)?.code === code).toBe(true);
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
});

async function setupFromOffer(failure?: Error) {
  const view = openLink({ signedIn: false });
  const { email, user } = view;
  if (failure) email.signIn.mockRejectedValueOnce(failure);
  await user.click(await screen.findByRole('button', { name: 'Set up your account' }));
  await user.type(screen.getByLabelText('Invitation code'), 'x'.repeat(43));
  await user.type(await screen.findByLabelText('Display name'), 'Rae');
  const password = crypto.randomUUID();
  await user.type(screen.getByLabelText('New password'), password);
  await user.click(screen.getByRole('button', { name: 'Finish setup' }));
  await waitFor(() => expect(email.signIn).toHaveBeenCalledTimes(1));
  expect(email.signIn).toHaveBeenCalledWith({ email: 'rae@example.test', password });
  return view;
}

it('returns to the original offer signed in after setup and waits for acceptance', async () => {
  const { operations, code } = await setupFromOffer();
  expect(await screen.findByRole('button', { name: 'Accept' })).toBeVisible();
  expect(operations['workspace.invitation-preview']).toHaveBeenCalledWith(
    { code },
    expect.anything()
  );
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
  expect(window.location.search).toBe('');
});

it.each([signedOut, new TypeError('lost')])(
  'keeps the offer and only the email if sign-in after setup fails (%#)',
  async (failure) => {
    const { user, operations } = await setupFromOffer(failure);
    expect(await screen.findByText('Your account was created. Sign in to continue.')).toBeVisible();
    expect(screen.getByLabelText('Email')).toHaveValue('rae@example.test');
    const password = screen.getByLabelText('Password');
    expect(password).toHaveValue('');
    expect(operations['workspace.invitation-preview']).not.toHaveBeenCalled();
    await user.type(password, crypto.randomUUID());
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeVisible();
  }
);

it('dismisses an open offer without using it', async () => {
  const { operations, user } = openLink();
  await user.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(await screen.findByText(/didn’t join/)).toBeVisible();
  expect(operations['workspace.my-invitation-decline']).not.toHaveBeenCalled();
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
});

it('declines an addressed offer at the displayed revision', async () => {
  const { operations, user } = openLink({
    preview: async () => ({
      ...offer,
      addressedInvitation: { invitationId: 'invite', revision: 9 },
    }),
  });
  await user.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(await screen.findByText('Invitation declined.')).toBeVisible();
  expect(operations['workspace.my-invitation-decline']).toHaveBeenCalledExactlyOnceWith({
    invitationId: 'invite',
    requestId: expect.any(String),
    expectedRevision: 9,
  });
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
});

it('keeps an existing member from consuming the invitation', async () => {
  openLink({ preview: async () => ({ ...offer, membershipStatus: 'active' }) });
  expect(await screen.findByText(/already a member/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
});

it('uses one message for used, expired, revoked and wrong-account links and offers sign-in', async () => {
  const { user, operations } = openLink({
    preview: async () => {
      throw unavailable;
    },
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /used.*expired.*revoked.*another account/
  );
  expect(document.body.textContent).not.toMatch(
    /workspace_access_denied|Internal diagnostic|Field studies/
  );
  await user.click(screen.getByRole('button', { name: /Switch account/ }));
  expect(await screen.findByRole('heading', { name: 'Account access' })).toBeVisible();
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
});

it('retries a failed preview without making a decision', async () => {
  const preview = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('diagnostic'))
    .mockResolvedValue(offer);
  const { user, operations } = openLink({ preview });
  expect(await screen.findByRole('alert')).toHaveTextContent(/connection/);
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/Field studies/)).toBeVisible();
  expect(operations['workspace.invitation-redeem']).not.toHaveBeenCalled();
});

it('says when accepting the invitation did not send a request', async () => {
  const { operations, user } = openLink();
  operations['workspace.invitation-redeem'].mockRejectedValueOnce(new RequestNotSentError());
  await user.click(await screen.findByRole('button', { name: 'Accept' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/not sent/i);
});

it.each([
  [
    await coreFailure(403, 'workspace_access_denied', 'Workspace access denied.'),
    /used.*expired.*ask for a new invitation/i,
  ],
  [
    await coreFailure(409, 'invitation_not_pending', 'Workspace invitation is no longer pending.'),
    /used.*expired.*ask for a new invitation/i,
  ],
  [new TypeError('diagnostic'), "We don't know if you joined the Workspace."],
] as const)(
  'never repeats a failed acceptance or shows stale details for %s',
  async (error, guidance) => {
    const { operations, user } = openLink();
    operations['workspace.invitation-redeem'].mockRejectedValueOnce(error);
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(guidance);
    expect(document.body).not.toHaveTextContent(error.message);
    expect(document.body.textContent).not.toMatch(/diagnostic|Field studies/);
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(operations['workspace.invitation-redeem']).toHaveBeenCalledTimes(1);
  }
);

it.each(['', '?code=short', '?code=one&code=two', '?code=one&next=two'])(
  'refuses an incomplete or ambiguous link (%s)',
  async (search) => {
    const { operations } = openLink({ search });
    expect(await screen.findByRole('alert')).toHaveTextContent(/original invitation link/);
    expect(operations['workspace.invitation-preview']).not.toHaveBeenCalled();
  }
);

it('ignores a late preview after opening another link in the same tab', async () => {
  const pending = deferred<typeof offer>();
  const preview = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ ...offer, workspaceName: 'Second project' });
  const { user, operations } = openLink({ preview });
  await screen.findByText('Checking invitation…');
  await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(1));
  const next = crypto.randomUUID();
  await act(async () => {
    window.history.pushState(null, '', `${route}?code=${next}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('Second project (ws_field)')).toBeVisible();
  await act(async () => pending.resolve(offer));
  expect(screen.queryByText(/Field studies/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Accept' }));
  expect(operations['workspace.invitation-redeem'].mock.calls[0]?.[0].code === next).toBe(true);
});

it('does not claim an addressed decline after a lost response', async () => {
  const { user, operations } = openLink({
    preview: async () => ({
      ...offer,
      addressedInvitation: { invitationId: 'offer', revision: 1 },
    }),
  });
  const decline = operations['workspace.my-invitation-decline'];
  decline.mockRejectedValueOnce(new TypeError('diagnostic'));
  await user.click(await screen.findByRole('button', { name: 'Decline' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "We don't know if the invitation was declined."
  );
  expect(screen.queryByText('Invitation declined.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  expect(decline).toHaveBeenCalledTimes(1);
});
