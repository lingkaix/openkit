import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';

function Address({ visits }: { visits: Set<QueryClient> }) {
  const client = useQueryClient();
  useEffect(() => {
    visits.add(client);
  }, [client, visits]);
  const { pathname, search, hash } = useLocation();
  return (
    <output aria-label="Address">
      {pathname}
      {search}
      {hash}
    </output>
  );
}

const validCode = 'x'.repeat(43);
const unauthenticated = new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });

function open(
  path = '/?register=1',
  refusal: unknown = unauthenticated,
  options?: {
    registrationOpen?: ReturnType<typeof vi.fn>;
    getSession?: ReturnType<typeof vi.fn>;
    lookupRegistration?: ReturnType<typeof vi.fn>;
    workspaceList?: ReturnType<typeof vi.fn>;
    /** The name of the person who is already signed in here. */
    signedInAs?: string;
  }
) {
  const result = deferred<{ success: boolean }>();
  const completeRegistration = vi.fn(() => result.promise);
  const email = {
    completeRegistration,
    lookupRegistration:
      options?.lookupRegistration ??
      vi.fn().mockResolvedValue({
        email: 'robin@example.test',
        expiresAt: '2099-01-01T00:00:00.000Z',
      }),
    registrationOpen: options?.registrationOpen ?? vi.fn().mockResolvedValue({ open: false }),
    signUp: vi.fn(),
    signIn: vi.fn(),
    getSession:
      options?.getSession ??
      vi.fn().mockResolvedValue({ user: { id: 'reader', name: options?.signedInAs } }),
  };
  const list =
    options?.workspaceList ??
    (options?.signedInAs
      ? vi.fn().mockResolvedValue({ items: [] })
      : vi.fn().mockRejectedValue(refusal));
  const caller = { userId: 'reader', credential: { kind: 'session' } };
  const client = {
    auth: { email },
    operations: { 'workspace.list': list, 'caller.read': vi.fn().mockResolvedValue(caller) },
    core: { meta: async () => ({}) },
  } as unknown as CoreClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const visits = new Set<QueryClient>();
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
          <Address visits={visits} />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { cache, visits, email, list, result, user: userEvent.setup() };
}

/** Nothing of an account is there to fill in or to send while the code does not match one. */
function expectNoAccount() {
  for (const label of ['Email', 'Display name', 'New password'])
    expect(screen.queryByLabelText(label)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
}

/** Fills the profile that the page shows once the code matches an account. */
async function fillProfile({ user }: Pick<ReturnType<typeof open>, 'user'>, name: string) {
  await user.type(await screen.findByLabelText('Display name'), name);
  await user.type(screen.getByLabelText('New password'), 'example-password');
}

async function submit() {
  const view = open();
  const { user, email } = view;
  const code = await screen.findByLabelText('Invitation code');
  expect(code).toHaveAttribute('type', 'password');
  await user.type(code, validCode);
  expect(await screen.findByDisplayValue('robin@example.test')).toBeVisible();
  const password = screen.getByLabelText('New password');
  expect(password).toHaveAttribute('type', 'password');
  const submitButton = screen.getByRole('button', { name: 'Finish setup' });
  await user.type(screen.getByLabelText('Display name'), 'Robin');
  await user.type(password, 'short');
  expect(submitButton).toBeDisabled();
  await user.clear(password);
  await user.type(password, 'example-password');
  await user.click(submitButton);
  // Nobody can change the code or send it twice while Core works on it.
  await user.type(screen.getByLabelText('Invitation code'), 'y{Enter}');
  expect(screen.getByLabelText('Invitation code')).toHaveValue(validCode);
  expect(email.completeRegistration).toHaveBeenCalledExactlyOnceWith({
    name: 'Robin',
    code: validCode,
    password: 'example-password',
  });
  return view;
}

// Core Identity and the protected Account gate. Sign-in follows confirmed setup.
describe('Invitation setup', () => {
  it('asks for the account only once a complete invitation code matches one, and for a valid display name', async () => {
    const { user, email } = open();
    const code = await screen.findByLabelText('Invitation code');
    await user.type(code, validCode.slice(1));
    expectNoAccount();
    await user.type(code, '!');
    expectNoAccount();
    expect(code).toHaveAccessibleDescription(/check the invitation code/i);
    expect(email.lookupRegistration).not.toHaveBeenCalled();
    await user.clear(code);
    await user.type(code, validCode);
    await fillProfile({ user }, 'Robin');
    expect(screen.getByDisplayValue('robin@example.test')).toBeVisible();
    expect(email.lookupRegistration).toHaveBeenCalledExactlyOnceWith({ code: validCode });
    const name = screen.getByLabelText('Display name');
    const button = screen.getByRole('button', { name: 'Finish setup' });
    expect(button).toBeEnabled();
    await user.clear(name);
    expect(name).not.toHaveAccessibleDescription(/too long/i);
    await user.paste(' '.repeat(257));
    expect(button).toBeDisabled();
    expect(name).toHaveValue(' '.repeat(257));
    expect(name).toHaveAccessibleDescription(/name is too long.*256/i);
    await user.clear(name);
    await user.paste('a'.repeat(257));
    expect(button).toBeDisabled();
    expect(name).toHaveValue('a'.repeat(257));
    expect(name).toHaveAccessibleDescription(/name is too long.*256/i);
    await user.keyboard('{Backspace}');
    expect(name).toHaveValue('a'.repeat(256));
    expect(name).not.toHaveAccessibleDescription(/too long/i);
    expect(button).toBeEnabled();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });

  it('signs in once after confirmed setup and opens the start page', async () => {
    const { email, result, visits, list } = await submit();
    expect(email.signIn).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Address')).toHaveTextContent('/?register=1');
    const signedIn = deferred<{ user: { id: string } }>();
    email.signIn.mockReturnValueOnce(signedIn.promise);
    result.resolve({ success: true });
    await waitFor(() => expect(email.signIn).toHaveBeenCalledTimes(1));
    expect(email.signIn).toHaveBeenCalledWith({
      email: 'robin@example.test',
      password: 'example-password',
    });

    // Check the pending sign-in too. A new visit clears the old query client.
    const expectSetupCleared = () => {
      const stored = [...visits].flatMap((client) => [
        ...client
          .getQueryCache()
          .getAll()
          .map((query) => [query.queryKey, query.state]),
        ...client
          .getMutationCache()
          .getAll()
          .map((mutation) => [mutation.options.mutationKey, mutation.state]),
      ]);
      const fields = Array.from(document.querySelectorAll('input'), (input) => input.value);
      const exposed = JSON.stringify([stored, document.body.innerHTML, fields]);
      for (const value of [validCode, 'example-password'])
        expect(exposed.includes(value)).toBe(false);
    };
    expectSetupCleared();
    list.mockResolvedValue({ items: [] });
    signedIn.resolve({ user: { id: 'reader' } });
    expect(await screen.findByRole('main', { name: 'Workspace' })).toBeVisible();
    expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/$/);
    expect(screen.queryByLabelText('Invitation code')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(email.completeRegistration).toHaveBeenCalledTimes(1);
    expect(email.signIn).toHaveBeenCalledTimes(1);
    expect(email.signUp).not.toHaveBeenCalled();
    expectSetupCleared();
  });
  it.each([400, 403, 410])(
    'does not disclose a reason for a refused invitation code (%s)',
    async (status) => {
      const { cache, email, result } = await submit();
      result.reject(new ApiCallError(status, `${validCode} example-password`));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t finish setup. Check your invitation code or request a new one.'
      );
      expect(document.body.innerHTML).not.toMatch(new RegExp(`${validCode}|example-password`));
      expect(
        JSON.stringify(
          cache
            .getQueryCache()
            .getAll()
            .map((q) => [q.queryKey, q.state])
        )
      ).not.toMatch(new RegExp(`${validCode}|example-password`));
      expect(cache.getMutationCache().getAll()).toHaveLength(0);
      expect(email.completeRegistration).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('Invitation code')).toHaveValue('');
      expectNoAccount();
    }
  );
  it('offers sign-in after an uncertain result without resubmission', async () => {
    const { user, email, result } = await submit();
    result.reject(new TypeError(validCode));
    // The form is gone with everything that the person typed. Only the way to sign in is left.
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        /We can['’]t tell whether your account was created\. Try to sign in with the email and the password you chose\. If that does not work, open the invitation link again\./
      )
    );
    expect(screen.queryByLabelText('Invitation code')).toBeNull();
    expectNoAccount();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(email.completeRegistration).toHaveBeenCalledTimes(1);
    expect(email.signIn).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(validCode);
    await user.click(screen.getByRole('button', { name: 'Go to sign in' }));
    expect(await screen.findByRole('form', { name: 'Account access' })).toBeVisible();
    expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/$/);
    expect(email.completeRegistration).toHaveBeenCalledTimes(1);
  });
  it('does not treat the setup link as authority when admission fails', async () => {
    const { email } = open('/?register=1', new ApiCallError(403, 'Denied'));
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Invitation code')).toBeNull();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });
  it('fills the invitation code from the fragment and removes it from the address', async () => {
    const { email } = open(`/?register=1#${validCode}`);
    expect(await screen.findByLabelText('Invitation code')).toHaveValue(validCode);
    await waitFor(() =>
      expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/\?register=1$/)
    );
    expect(screen.getByLabelText('Address').textContent).not.toContain(validCode);
    expect(await screen.findByDisplayValue('robin@example.test')).toBeVisible();
    expect(
      screen.getByText(
        'This creates your account on this OpenKit server. You join Workspaces afterwards.'
      )
    ).toBeVisible();
    expect(email.lookupRegistration).toHaveBeenCalledExactlyOnceWith({ code: validCode });
  });
  it('shows and finishes only the account that matches the code in the field', async () => {
    const codeA = 'a'.repeat(43);
    const codeB = 'b'.repeat(43);
    const first = deferred<{ email: string; expiresAt: string }>();
    const second = deferred<{ email: string; expiresAt: string }>();
    const lookupRegistration = vi.fn((input: { code: string }) =>
      input.code === codeA ? first.promise : second.promise
    );
    const { user, email } = open('/?register=1', unauthenticated, { lookupRegistration });
    const code = await screen.findByLabelText('Invitation code');
    await user.type(code, codeA);
    expectNoAccount();
    await act(async () => {
      first.resolve({ email: 'ada@example.test', expiresAt: '2099-01-01T00:00:00.000Z' });
    });
    expect(await screen.findByDisplayValue('ada@example.test')).toBeVisible();
    await fillProfile({ user }, 'Ada');
    expect(screen.getByRole('button', { name: 'Finish setup' })).toBeEnabled();
    await user.clear(code);
    await user.paste(codeB);
    expectNoAccount();
    await user.type(code, '{Enter}');
    expect(email.completeRegistration).not.toHaveBeenCalled();
    await act(async () => {
      second.resolve({ email: 'blake@example.test', expiresAt: '2099-01-01T00:00:00.000Z' });
    });
    expect(await screen.findByDisplayValue('blake@example.test')).toBeVisible();
    expect(screen.queryByDisplayValue('ada@example.test')).toBeNull();
    await user.clear(screen.getByLabelText('Display name'));
    await user.clear(screen.getByLabelText('New password'));
    await fillProfile({ user }, 'Blake');
    await user.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(email.completeRegistration).toHaveBeenCalledExactlyOnceWith({
      name: 'Blake',
      code: codeB,
      password: 'example-password',
    });
  });

  it('does not finish setup when the invitation lookup fails', async () => {
    const lookupRegistration = vi.fn().mockRejectedValue(new Error('missing'));
    const { user, email } = open('/?register=1', unauthenticated, { lookupRegistration });
    const code = await screen.findByLabelText('Invitation code');
    await user.type(code, validCode);
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(lookupRegistration).toHaveBeenCalledTimes(1);
    expectNoAccount();
    await user.type(code, '{Enter}');
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });

  it('removes a malformed invitation fragment before it can throw', async () => {
    open('/?register=1#%E0%A4%A');
    await waitFor(() =>
      expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/\?register=1$/)
    );
    expect(screen.getByLabelText('Address').textContent).not.toContain('%');
    expect(await screen.findByLabelText('Invitation code')).toHaveValue('');
  });

  it('removes the invitation fragment while admission is still pending', async () => {
    const workspaceList = vi.fn(() => new Promise(() => undefined));
    open(`/?register=1#${validCode}`, unauthenticated, { workspaceList });
    await waitFor(() =>
      expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/\?register=1$/)
    );
    expect(screen.getByLabelText('Address').textContent).not.toContain(validCode);
    expect(workspaceList).toHaveBeenCalled();
  });

  it('names the person who is already signed in, and does not use the invitation in the link', async () => {
    const { email } = open(`/?register=1#${validCode}`, unauthenticated, { signedInAs: 'Robin' });
    await waitFor(() =>
      expect(document.body).toHaveTextContent(/You are signed in as .*Robin.*sign out/i)
    );
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/\?register=1$/);
    expect(screen.queryByLabelText('Invitation code')).toBeNull();
    expectNoAccount();
    expect(email.lookupRegistration).not.toHaveBeenCalled();
  });

  it('changes neither the gate nor the text after # on a different route', async () => {
    const path = `/needs-you?register=1#${validCode}`;
    const { email } = open(path);
    await waitFor(() => expect(screen.getByLabelText('Email')).toBeVisible());
    expect(screen.queryByLabelText('Invitation code')).toBeNull();
    expect(screen.getByLabelText('Address').textContent).toBe(path);
    expect(email.lookupRegistration).not.toHaveBeenCalled();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });
});

describe('Invitation recovery', () => {
  it('keeps the arrival code for a failed admission read without using a lookup attempt', async () => {
    const workspaceList = vi
      .fn()
      .mockRejectedValueOnce(new TypeError())
      .mockRejectedValue(unauthenticated);
    const { email, user } = open(`/?register=1#${validCode}`, unauthenticated, { workspaceList });
    expect(await screen.findByRole('alert')).toHaveTextContent(/connection/i);
    expect(email.lookupRegistration).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue('robin@example.test')).toBeVisible();
    expect(email.lookupRegistration).toHaveBeenCalledExactlyOnceWith({ code: validCode });
  });

  it('explains a refusal without retrying the same code on its own', async () => {
    const lookupRegistration = vi
      .fn()
      .mockRejectedValue(new ApiCallError(400, 'Invalid', { code: 'registration_invalid' }));
    const { user } = open(`/?register=1#${validCode}`, unauthenticated, { lookupRegistration });
    expect(await screen.findByRole('alert')).toHaveTextContent(/new invitation/i);
    expectNoAccount();
    const field = screen.getByLabelText('Invitation code');
    await user.clear(field);
    await user.paste(validCode);
    expect(screen.getByRole('alert')).toHaveTextContent(/new invitation/i);
    expect(lookupRegistration).toHaveBeenCalledTimes(1);
  });

  it('retries a limited lookup only on request and shows the server wait', async () => {
    const lookupRegistration = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(429, 'Wait', { retryAfter: '90' }))
      .mockResolvedValue({ email: 'robin@example.test', expiresAt: '2099-01-01T00:00:00Z' });
    const { user } = open(`/?register=1#${validCode}`, unauthenticated, { lookupRegistration });
    expect(await screen.findByText(/too many attempts/i)).toHaveTextContent(/90 seconds/);
    expectNoAccount();
    expect(lookupRegistration).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue('robin@example.test')).toBeVisible();
    expect(lookupRegistration).toHaveBeenCalledTimes(2);
  });

  it('keeps the matched account for a limited Finish without spending another lookup', async () => {
    const { result, email } = await submit();
    result.reject(new ApiCallError(429, 'Wait'));
    await screen.findByText(/too many attempts/i);
    expect(screen.getByLabelText('Display name')).toHaveValue('Robin');
    expect(screen.getByLabelText('New password')).toHaveValue('');
    expect(screen.getByLabelText('Email')).toHaveValue('robin@example.test');
    expect(email.lookupRegistration).toHaveBeenCalledTimes(1);
    expect(email.completeRegistration).toHaveBeenCalledTimes(1);
  });
});

describe('Invitation access and the final answer', () => {
  it('can finish an invitation even when public sign-up status is unavailable', async () => {
    const registrationOpen = vi.fn().mockRejectedValue(new TypeError());
    const view = open(`/?register=1#${validCode}`, unauthenticated, { registrationOpen });
    await fillProfile(view, 'Robin');
    await view.user.click(screen.getByRole('button', { name: 'Finish setup' }));
    expect(view.email.completeRegistration).toHaveBeenCalledTimes(1);
    expect(registrationOpen).not.toHaveBeenCalled();
  });

  it.each(['lookup', 'Finish'])(
    'explains a refused address at %s without blaming the code',
    async (stage) => {
      const error = new ApiCallError(403, 'Origin', { code: 'cors_origin_forbidden' });
      if (stage === 'lookup') {
        open(`/?register=1#${validCode}`, unauthenticated, {
          lookupRegistration: vi.fn().mockRejectedValue(error),
        });
      } else {
        (await submit()).result.reject(error);
      }
      expect(await screen.findByRole('alert')).toHaveTextContent(/Open OpenKit at its own address/);
    }
  );

  it('bounds admission and the signed-in person together and offers another read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const admission = deferred<{ items: [] }>();
      const workspaceList = vi
        .fn()
        .mockReturnValueOnce(admission.promise)
        .mockResolvedValue({ items: [] });
      const getSession = vi
        .fn()
        .mockReturnValueOnce(deferred().promise)
        .mockResolvedValue({ user: { id: 'reader', name: 'Robin' } });
      const view = open(`/?register=1#${validCode}`, unauthenticated, {
        workspaceList,
        getSession,
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      await act(async () => admission.resolve({ items: [] }));
      await waitFor(() => expect(getSession).toHaveBeenCalledTimes(1));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(screen.getByRole('alert')).toHaveTextContent(/connection/i);
      await view.user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('Robin')).toBeVisible();
      expect(view.email.lookupRegistration).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['created', 'refused'])(
    'settles a timed-out Finish when the answer arrives (%s)',
    async (outcome) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        const { result, email } = await submit();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(screen.getByRole('button', { name: 'Go to sign in' })).toBeVisible();
        expect(screen.queryByRole('form')).toBeNull();
        if (outcome === 'created') {
          result.resolve({ success: true });
          expect(
            await screen.findByText('Your account was created. Sign in to continue.')
          ).toBeVisible();
          expect(screen.getByLabelText('Email')).toHaveValue('robin@example.test');
          expect(screen.getByLabelText('Password')).toHaveValue('');
          expect(email.signIn).not.toHaveBeenCalled();
        } else {
          result.reject(new ApiCallError(400, 'Invalid'));
          expect(
            await screen.findByText(/not valid.*open the invitation link again/i)
          ).toBeVisible();
          expect(screen.queryByRole('form')).toBeNull();
        }
        expect(email.completeRegistration).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
