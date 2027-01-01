import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { focusManager, QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { AppProviders } from '../../app/providers';
import { AppRoutes } from '../../app/routes';
import { coreFailure } from '../../test/operation-failure';

afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(true);
  window.history.replaceState(null, '', '/');
});

function visit(
  signedIn = true,
  workspaces = [
    { id: 'first', name: 'Notes' },
    { id: 'second', name: 'Plans' },
  ]
) {
  let member = 'member';
  const query = `?client_id=${crypto.randomUUID()}`;
  const consentToken = crypto.randomUUID();
  const tokenId = `tok_${crypto.randomUUID()}`;
  const redirectUri = 'http://127.0.0.1:3911/return';
  const resource = 'https://core.example.invalid/mcp';
  const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  window.history.replaceState(null, '', `/oauth/authorize${query}`);
  const preview = vi.fn().mockResolvedValue({
    userId: member,
    consentToken,
    clientName: 'Desktop',
    redirectUri,
    resource,
    expiresAt,
    canWrite: true,
    workspaces,
  });
  const approve = vi.fn().mockResolvedValue({ tokenId, expiresAt, redirectTo: redirectUri });
  const caller = vi.fn(async () => ({ userId: member, credential: { kind: 'session' } }));
  const admission = vi.fn(async () => {
    if (!signedIn) throw new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });
    return { items: [] };
  });
  const client = {
    operations: {
      'workspace.list': admission,
      'caller.read': caller,
      'mcp.oauth-preview': preview,
      'mcp.oauth-approve': approve,
    },
    auth: {
      email: {
        signIn: async () => {
          signedIn = true;
        },
        getSession: async () => ({
          user: { id: member, name: member === 'member' ? 'Member' : 'Other' },
        }),
      },
    },
    core: { meta: async () => ({}) },
  } as unknown as CoreClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <AppProviders client={client} queryClient={cache}>
      <AppRoutes />
    </AppProviders>
  );
  return {
    query,
    consentToken,
    tokenId,
    redirectUri,
    resource,
    expiresAt,
    preview,
    approve,
    caller,
    admission,
    changeAccount: () => {
      member = 'other';
    },
    cache,
    view,
    user: userEvent.setup(),
  };
}

it('keeps Workspaces that share a name and shows each as Name (ID)', async () => {
  const { user, approve } = visit(true, [
    { id: 'first', name: 'Notes' },
    { id: 'second', name: ' Notes ' },
    { id: 'third', name: 'Plans' },
  ]);
  const choice = await screen.findByRole('checkbox', { name: 'Plans (third)' });
  expect(choice).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'Notes (first)' })).toBeVisible();
  expect(screen.getByRole('checkbox', { name: 'Notes (second)' })).toBeVisible();
  expect(screen.getAllByRole('checkbox')).toHaveLength(3);
  expect(screen.queryByText(/Each name must be unique/)).toBeNull();
  const allow = screen.getByRole('button', { name: 'Approve' });
  expect(allow).toBeDisabled();
  await user.click(choice);
  await user.click(allow);
  await screen.findByRole('link', { name: 'Continue to client' });
  expect(approve.mock.calls[0]?.[0].choice.workspaceIds).toEqual(['third']);
});

it('keeps one request through sign-in, starts read-only with nothing selected and identifies the Token', async () => {
  const {
    query,
    consentToken,
    tokenId,
    redirectUri,
    resource,
    expiresAt,
    preview,
    approve,
    cache,
    view,
    user,
  } = visit(false);
  await screen.findByRole('button', { name: 'Sign in' });
  expect(window.location.search).toBe('');
  expect(window.history.state?.usr).toBeFalsy();
  expect(preview).not.toHaveBeenCalled();
  await user.type(
    screen.getByLabelText(/Email/),
    [crypto.randomUUID(), crypto.randomUUID()].join('@')
  );
  await user.type(screen.getByLabelText(/Password/), crypto.randomUUID());
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  const allow = await screen.findByRole('button', { name: 'Approve' });
  expect(preview.mock.calls[0]?.[0].query === query).toBe(true);
  expect(screen.getByText('Desktop').parentElement?.parentElement).toHaveTextContent(
    'name not verified'
  );
  expect(screen.getByText(redirectUri)).toBeVisible();
  expect(screen.getByText(resource)).toBeVisible();
  expect(screen.getByRole('radio', { name: 'Read-only' })).toBeChecked();
  expect(
    screen.getByText(/Read-only lets the client read Workspaces and ask team Knowledge/i)
  ).toBeVisible();
  expect(allow).toBeDisabled();
  expect(await axe(view.container)).toHaveNoViolations();
  await user.click(screen.getByRole('checkbox', { name: 'Plans (second)' }));
  await user.click(allow);
  expect(await screen.findByText(tokenId)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Access Tokens' })).toHaveAttribute(
    'href',
    '/settings/access-tokens'
  );
  expect(approve).toHaveBeenCalledTimes(1);
  expect(approve.mock.calls[0]?.[0].choice).toEqual({
    decision: 'approve',
    workspaceIds: ['second'],
    access: 'read',
    expiresAt,
  });
  const stored = [...cache.getQueryCache().getAll(), ...cache.getMutationCache().getAll()].map(
    (item) => item.state
  );
  expect(JSON.stringify(stored).includes(consentToken)).toBe(false);
});

it('lets a person deny without choosing Workspaces', async () => {
  const { approve, redirectUri, user } = visit();
  approve.mockResolvedValue({ redirectTo: redirectUri });
  await user.click(await screen.findByRole('button', { name: 'Deny' }));
  expect(await screen.findByText('Access denied.')).toBeVisible();
  expect(approve.mock.calls[0]?.[0].choice).toEqual({ decision: 'deny' });
  expect(screen.getByRole('link', { name: 'Continue to client' })).toHaveAttribute(
    'href',
    redirectUri
  );
});

it('keeps an invalid request on OpenKit without offering a return link', async () => {
  const { preview, approve } = visit();
  preview.mockRejectedValue(new ApiCallError(400, 'Invalid client', { code: 'invalid_client' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Start the connection again/);
  expect(screen.queryByRole('link')).toBeNull();
  expect(approve).not.toHaveBeenCalled();
});

const unavailable = 'Browser sign-in requires HTTPS outside loopback.';
const unverified = 'Couldn’t verify this request. Start the connection again in your client.';

it.each([
  ['public reason', () => coreFailure(503, 'mcp_sign_in_unavailable', unavailable), unavailable],
  [
    'local error',
    () => new ApiCallError(503, 'Local fallback', { code: 'mcp_sign_in_unavailable' }),
    unverified,
  ],
  [
    'private detail',
    () => coreFailure(503, 'internal_error', 'Private preview detail'),
    unverified,
  ],
] as const)(
  'shows only safe guidance for a refused connection preview (%s)',
  async (_kind, failure, expected) => {
    const error = await failure();
    const { preview, approve } = visit();
    preview.mockRejectedValue(error);
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
    expect(document.body).not.toHaveTextContent(/Local fallback|Private preview detail/);
    expect(screen.queryByRole('link', { name: 'Continue to client' })).toBeNull();
    expect(approve).not.toHaveBeenCalled();
  }
);

it('retries the same preview after losing the connection without making a decision', async () => {
  const { query, preview, approve, user } = visit();
  preview.mockRejectedValueOnce(new TypeError('offline'));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Can’t reach OpenKit. Check your connection.'
  );
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeDisabled();
  expect(preview).toHaveBeenCalledTimes(2);
  expect(preview.mock.calls.every(([input]) => input.query === query)).toBe(true);
  expect(window.location.search).toBe('');
  expect(approve).not.toHaveBeenCalled();
});

it('stops when the account changes between sign-in and preview', async () => {
  const { preview, approve } = visit();
  preview.mockResolvedValue({ userId: 'other' });
  expect(await screen.findByRole('alert')).toHaveTextContent(/Start the connection again/);
  expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  expect(approve).not.toHaveBeenCalled();
});

/** The query defaults here make the account stale as soon as the tab regains focus. */
function refocus() {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
}

async function complete(choice: 'Approve' | 'Deny') {
  const page = visit();
  const { user, approve, tokenId, expiresAt } = page;
  // A same-document target lets jsdom perform the navigation and report each return.
  const redirectTo = '#client-return';
  approve.mockResolvedValue(
    choice === 'Approve' ? { tokenId, expiresAt, redirectTo } : { redirectTo }
  );
  const button = await screen.findByRole('button', { name: choice });
  if (choice === 'Approve')
    await user.click(screen.getByRole('checkbox', { name: 'Notes (first)' }));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  const returned = vi.fn();
  const observe = (event: HashChangeEvent) => {
    if (event.newURL.endsWith(redirectTo)) returned();
  };
  window.addEventListener('hashchange', observe);
  onTestFinished(() => window.removeEventListener('hashchange', observe));
  await user.click(button);
  await screen.findByRole('link', { name: 'Continue to client' });
  return { ...page, returned, redirectTo };
}

it('continues immediately without saving the return address or adding a history entry', async () => {
  const { cache, user, returned, redirectTo } = await complete('Approve');
  const states = [...cache.getQueryCache().getAll(), ...cache.getMutationCache().getAll()].map(
    (item) => item.state
  );
  expect(
    JSON.stringify([states, window.history.state, localStorage, sessionStorage])
  ).not.toContain(redirectTo);
  const length = window.history.length;
  await user.click(screen.getByRole('link', { name: 'Continue to client' }));
  await waitFor(() => expect(returned).toHaveBeenCalledTimes(1));
  expect(window.history.length).toBe(length);
});

it.each(['Approve', 'Deny'] as const)(
  'returns once after %s when the same account refreshes',
  async (choice) => {
    const { admission, caller, returned, preview, approve } = await complete(choice);
    if (choice === 'Approve') {
      expect(screen.getByRole('link', { name: 'Access Tokens' })).toHaveAttribute(
        'target',
        '_blank'
      );
    }
    const before = caller.mock.calls.length;
    refocus();
    await waitFor(() => expect(admission.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(caller.mock.calls.length).toBeGreaterThan(before));
    await screen.findByRole('link', { name: 'Continue to client' });
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    await waitFor(() => expect(returned).toHaveBeenCalledTimes(1));
  }
);

it.each(['changed', 'signed out'])('ends the return when the account is %s', async (change) => {
  const { admission, changeAccount, approve, returned } = await complete('Approve');
  if (change === 'changed') changeAccount();
  else
    admission.mockRejectedValue(
      new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' })
    );
  refocus();
  if (change === 'changed') await screen.findByText('Signed in as Other');
  else await screen.findByRole('button', { name: 'Sign in' });
  expect(screen.queryByRole('link', { name: 'Continue to client' })).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5100);
  });
  expect(returned).not.toHaveBeenCalled();
  expect(approve).toHaveBeenCalledTimes(1);
});

it.each([
  ['Deny', 409, 'connection_offer_ended', 'The offer ended. Start again in the client.'],
  ['Approve', 409, 'connection_choice_refused', 'Reload this page and choose again.'],
  ['Approve', 429, 'temporarily_unavailable', 'Try again in one minute.'],
] as const)(
  'shows the reason when %s is refused with %s %s',
  async (decision, status, code, reason) => {
    const { user, approve } = visit();
    approve.mockRejectedValue(await coreFailure(status, code, reason));
    await user.click(await screen.findByRole('checkbox', { name: 'Notes (first)' }));
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: decision }));
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(document.body).not.toHaveTextContent('Start the connection again in your client.');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
    expect(approve).toHaveBeenCalledOnce();
    expect(screen.queryByRole('link', { name: 'Continue to client' })).toBeNull();
  }
);

it.each([
  new TypeError('offline'),
  new ApiCallError(409, 'Local fallback', { code: 'connection_offer_ended' }),
])(
  'keeps an unconfirmed connection decision unknown without a valid Core answer',
  async (error) => {
    const { user, approve } = visit();
    approve.mockRejectedValue(error);
    await user.click(await screen.findByRole('button', { name: 'Deny' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Check Access Tokens/);
  }
);
