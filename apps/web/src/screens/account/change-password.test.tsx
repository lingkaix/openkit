import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';

const USER_ID = 'usr_00000000-0000-7108-840f-833c46c69722';
const SESSION_CALLER = { userId: USER_ID, credential: { kind: 'session', scope: null } };
const LOCAL_CALLER = { userId: 'local', credential: { kind: 'local', scope: null } };
const DENIED = new ApiCallError(403, 'Not authorized', { code: 'forbidden' });

function renderAccount(options?: {
  readonly caller?: typeof SESSION_CALLER | typeof LOCAL_CALLER;
  readonly changePassword?: ReturnType<typeof vi.fn>;
}) {
  const caller = options?.caller ?? SESSION_CALLER;
  const changePassword =
    options?.changePassword ??
    vi.fn().mockResolvedValue({
      token: 'rotated-session-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
  const operations = {
    'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
    'workspace.my-invitation-list': vi.fn().mockResolvedValue({ items: [] }),
    'caller.read': vi.fn().mockResolvedValue(caller),
    'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: false }),
    'credential.revoke': vi.fn().mockResolvedValue({ status: 'revoked' }),
    'vault.status': vi.fn().mockRejectedValue(DENIED),
    'token.my-admin-list': vi.fn().mockResolvedValue({ items: [] }),
    'config.list': vi.fn().mockRejectedValue(DENIED),
    'provider-subscription.provider-list': vi.fn().mockRejectedValue(DENIED),
  };
  const email = {
    getSession: vi.fn().mockResolvedValue({
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    }),
    completeRegistration: vi.fn(),
    signUp: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn().mockResolvedValue({ success: true }),
    changePassword,
  };
  const client = {
    operations,
    auth: { email },
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/account']}>
          <AppRoutes />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...view, operations, email, changePassword, queryClient, user: userEvent.setup() };
}

describe('Account password change (change-password-rc8)', () => {
  it('hides Password section for local mode and shows pre-submit disclosures plus Access tokens jump for signed-in sessions', async () => {
    const localView = renderAccount({ caller: LOCAL_CALLER });
    expect(await screen.findByText('Local account')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Password' })).not.toBeInTheDocument();
    localView.unmount();

    const { user, container } = renderAccount({ caller: SESSION_CALLER });
    const passwordToggle = await screen.findByRole('button', { name: 'Password' });
    await user.click(passwordToggle);

    expect(
      screen.getByText(
        /Changing your password ends all other browser sign-ins for your account\. This browser stays signed in\./
      )
    ).toBeVisible();
    expect(screen.getByText(/Access tokens and MCP clients stay active\./)).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();

    // Jumping to Access tokens opens the Credentials view where tokens and MCP clients can be revoked.
    await user.click(screen.getByRole('button', { name: 'Manage access tokens' }));
    expect(await screen.findByRole('heading', { name: 'Credentials' })).toBeVisible();
  });

  it('enforces registration password rules, submits revokeOtherSessions: true, clears fields, and refreshes sign-in credentials', async () => {
    const received: Array<Record<string, unknown>> = [];
    const changePassword = vi.fn(async (input: Record<string, unknown>) => {
      received.push({ ...input });
      return {
        token: 'rotated-session-token',
        user: {
          id: USER_ID,
          email: 'person@example.invalid',
          name: 'Robin',
          emailVerified: true,
          createdAt: '2026-12-26T00:00:00.000Z',
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
      };
    });
    const { user, operations } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));
    const currentInput = form.getByLabelText('Current password');
    const newInput = form.getByLabelText('New password');
    const confirmInput = form.getByLabelText('Confirm new password');
    const submit = form.getByRole('button', { name: 'Change password' });

    expect(currentInput).toHaveAttribute('type', 'password');
    expect(newInput).toHaveAttribute('type', 'password');
    expect(confirmInput).toHaveAttribute('type', 'password');
    expect(submit).toBeDisabled();

    // Too short (< 8) and too long (> 128) match registration rules and stay disabled.
    await user.type(currentInput, 'old-secret-1');
    await user.type(newInput, 'short');
    await user.type(confirmInput, 'short');
    expect(submit).toBeDisabled();
    expect(newInput).toHaveAccessibleDescription(/8 to 128 characters/i);

    await user.clear(newInput);
    await user.clear(confirmInput);
    const overLimit = 'a'.repeat(129);
    await user.click(newInput);
    await user.paste(overLimit);
    await user.click(confirmInput);
    await user.paste(overLimit);
    expect(submit).toBeDisabled();

    // Mismatched confirmation stays disabled with an accessible hint.
    await user.clear(newInput);
    await user.clear(confirmInput);
    await user.type(newInput, 'new-strong-password-9');
    await user.type(confirmInput, 'different-password-9');
    expect(submit).toBeDisabled();
    expect(confirmInput).toHaveAccessibleDescription(/do not match/i);

    // Exact match submits with revokeOtherSessions: true and clears every field immediately.
    await user.clear(confirmInput);
    await user.type(confirmInput, 'new-strong-password-9');
    expect(submit).toBeEnabled();
    const listCallsBefore = operations['credential.list'].mock.calls.length;
    await user.click(submit);

    expect(received).toEqual([
      {
        currentPassword: 'old-secret-1',
        newPassword: 'new-strong-password-9',
        revokeOtherSessions: true,
      },
    ]);
    // Submitted request object is scrubbed in-place on settlement so passwords do not linger.
    expect(changePassword.mock.calls[0]?.[0]).toEqual({
      currentPassword: '',
      newPassword: '',
      revokeOtherSessions: true,
    });
    expect(currentInput).toHaveValue('');
    expect(newInput).toHaveValue('');
    expect(confirmInput).toHaveValue('');
    expect(
      await screen.findByText(/Password changed\. All other browser sign-ins have ended\./)
    ).toBeVisible();
    expect(document.body.textContent).not.toContain('old-secret-1');
    expect(document.body.textContent).not.toContain('new-strong-password-9');
    await waitFor(() =>
      expect(operations['credential.list'].mock.calls.length).toBeGreaterThan(listCallsBefore)
    );
  });

  it('shows a plain message on wrong current password without leaking password text', async () => {
    const changePassword = vi
      .fn()
      .mockRejectedValue(new ApiCallError(400, 'HTTP 400', { code: 'INVALID_PASSWORD' }));
    const { user } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'wrong-secret-42');
    await user.type(form.getByLabelText('New password'), 'candidate-secret-99');
    await user.type(form.getByLabelText('Confirm new password'), 'candidate-secret-99');
    await user.click(form.getByRole('button', { name: 'Change password' }));

    expect(
      await screen.findByText('Your current password is incorrect. Your password was not changed.')
    ).toBeVisible();
    expect(screen.queryByText(/Password changed/i)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('wrong-secret-42');
    expect(document.body.textContent).not.toContain('candidate-secret-99');
  });

  it('keeps pending guard and outcome across collapse/reopen and identity refresh for the same person without retaining passwords', async () => {
    let resolveChange!: (value: unknown) => void;
    const changePassword = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveChange = resolve;
        })
    );
    const { user, operations, queryClient } = renderAccount({ changePassword });
    const passwordToggle = await screen.findByRole('button', { name: 'Password' });
    await user.click(passwordToggle);
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'first-secret-11');
    await user.type(form.getByLabelText('New password'), 'replacement-secret-22');
    await user.type(form.getByLabelText('Confirm new password'), 'replacement-secret-22');
    await user.click(form.getByRole('button', { name: 'Change password' }));

    expect(changePassword).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Changing password…')).toBeVisible();

    // 1. Collapse and reopen Password while the request is still in flight: pending state stays, passwords stay cleared.
    await user.click(passwordToggle);
    expect(screen.queryByRole('form', { name: 'Change password' })).not.toBeInTheDocument();
    await user.click(passwordToggle);

    const reopenedForm = within(screen.getByRole('form', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();
    expect(reopenedForm.getByLabelText('Current password')).toBeDisabled();
    expect(reopenedForm.getByLabelText('Current password')).toHaveValue('');
    expect(reopenedForm.getByLabelText('New password')).toBeDisabled();
    expect(reopenedForm.getByLabelText('New password')).toHaveValue('');
    expect(reopenedForm.getByLabelText('Confirm new password')).toBeDisabled();
    expect(reopenedForm.getByRole('button', { name: 'Change password' })).toBeDisabled();
    expect(changePassword).toHaveBeenCalledTimes(1);

    // 2. Ordinary identity refresh temporarily unmounts the section while fetching, then remounts for the same person.
    let resolveCallerRefresh!: (value: typeof SESSION_CALLER) => void;
    operations['caller.read'].mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCallerRefresh = resolve;
        })
    );
    void queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Password' })).not.toBeInTheDocument()
    );
    resolveCallerRefresh(SESSION_CALLER);
    const refreshedForm = within(await screen.findByRole('form', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();
    expect(refreshedForm.getByRole('button', { name: 'Change password' })).toBeDisabled();
    expect(changePassword).toHaveBeenCalledTimes(1);

    // 3. Fold while settling, then reopen to verify the plain outcome is preserved honestly.
    await user.click(screen.getByRole('button', { name: 'Password' }));
    resolveChange({
      token: 'rotated-session-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: 'Password' }));
    expect(
      await screen.findByText(
        'Password changed. All other browser sign-ins have ended. This browser stays signed in.'
      )
    ).toBeVisible();
    expect(document.body.textContent).not.toContain('first-secret-11');
    expect(document.body.textContent).not.toContain('replacement-secret-22');
  });

  it('clears pending state and outcome when a different person signs in and gives sign-in guidance on an unclear result', async () => {
    const OTHER_USER_ID = 'usr_00000000-0000-7108-840f-833c46c69799';
    let resolveFirst!: (value: unknown) => void;
    const changePassword = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        })
    );
    const { user, operations, email, queryClient } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'user-a-secret-1');
    await user.type(form.getByLabelText('New password'), 'user-a-new-secret-2');
    await user.type(form.getByLabelText('Confirm new password'), 'user-a-new-secret-2');
    await user.click(form.getByRole('button', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();

    // Another person takes over the verified session; pending state must vanish and late settlement must not leak.
    operations['caller.read'].mockResolvedValue({
      userId: OTHER_USER_ID,
      credential: { kind: 'session', scope: null },
    });
    email.getSession.mockResolvedValue({
      user: {
        id: OTHER_USER_ID,
        email: 'other@example.invalid',
        name: 'Avery',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
    await queryClient.invalidateQueries();
    expect(await screen.findByText('Avery')).toBeVisible();

    resolveFirst({
      token: 'stale-user-a-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });

    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const otherForm = within(screen.getByRole('form', { name: 'Change password' }));
    expect(screen.queryByText('Changing password…')).not.toBeInTheDocument();
    expect(screen.queryByText(/Password changed/i)).not.toBeInTheDocument();
    expect(otherForm.getByLabelText('Current password')).toBeEnabled();

    // Unclear/network error gives distinct retry + sign-in guidance.
    changePassword.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.type(otherForm.getByLabelText('Current password'), 'user-b-secret-1');
    await user.type(otherForm.getByLabelText('New password'), 'user-b-new-secret-2');
    await user.type(otherForm.getByLabelText('Confirm new password'), 'user-b-new-secret-2');
    await user.click(otherForm.getByRole('button', { name: 'Change password' }));

    expect(
      await screen.findByText(
        "Couldn't confirm the password change. Try again. If it fails again, sign in with the new password."
      )
    ).toBeVisible();
  });

  it('keeps pending guard and outcome across a failed sign-out attempt and across a failed identity refresh that re-verifies the same person', async () => {
    let resolveChange!: (value: unknown) => void;
    const changePassword = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveChange = resolve;
        })
    );
    const { user, operations, email, queryClient } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'stay-guarded-secret-1');
    await user.type(form.getByLabelText('New password'), 'stay-guarded-secret-2');
    await user.type(form.getByLabelText('Confirm new password'), 'stay-guarded-secret-2');
    await user.click(form.getByRole('button', { name: 'Change password' }));
    expect(changePassword).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Changing password…')).toBeVisible();

    // 1. Failed Sign out does NOT clear the pending guard or lose the in-flight request.
    email.signOut.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(
      await screen.findByText("Couldn't confirm the result. Check your connection and try again.")
    ).toBeVisible();
    expect(screen.getByText('Changing password…')).toBeVisible();
    expect(form.getByRole('button', { name: 'Change password' })).toBeDisabled();
    expect(changePassword).toHaveBeenCalledTimes(1);

    // 2. Failed identity refresh hides the form while unverified, then retry for the same person preserves pending state.
    operations['caller.read'].mockRejectedValueOnce(new TypeError('Transient network drop'));
    void queryClient.invalidateQueries({ queryKey: ['account', 'session-user'] });
    expect(await screen.findByText("Couldn't verify your account name.")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Password' })).not.toBeInTheDocument();

    // Retry verifies the same person; pending state is still active and cannot submit a second call.
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    const restoredForm = within(await screen.findByRole('form', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();
    expect(restoredForm.getByRole('button', { name: 'Change password' })).toBeDisabled();
    expect(changePassword).toHaveBeenCalledTimes(1);

    // Settlement still lands honestly after both transient failures.
    resolveChange({
      token: 'rotated-session-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
    expect(
      await screen.findByText(
        'Password changed. All other browser sign-ins have ended. This browser stays signed in.'
      )
    ).toBeVisible();
    expect(changePassword).toHaveBeenCalledTimes(1);
  });

  it('shows the next person nothing of a password change that was under way when Core ended the sign-in', async () => {
    let resolveChange!: (value: unknown) => void;
    const changePassword = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveChange = resolve;
        })
    );
    const { user, operations, email, queryClient } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'departing-secret-1');
    await user.type(form.getByLabelText('New password'), 'departing-secret-2');
    await user.type(form.getByLabelText('Confirm new password'), 'departing-secret-2');
    await user.click(form.getByRole('button', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();

    // Core no longer knows this sign-in.
    const signedOut = new ApiCallError(401, 'Authentication required', {
      code: 'core.auth.unauthenticated',
    });
    operations['caller.read'].mockRejectedValue(signedOut);
    operations['workspace.list'].mockRejectedValue(signedOut);
    void queryClient.invalidateQueries({ queryKey: ['account', 'session-user'] });
    const signIn = within(await screen.findByRole('form', { name: 'Account access' }));
    expect(screen.queryByRole('form', { name: 'Change password' })).not.toBeInTheDocument();

    // The next person signs in and opens the same form.
    const next = { id: 'usr_00000000-0000-7108-840f-833c46c69733', name: 'Kim' };
    email.signIn.mockImplementation(async () => {
      operations['caller.read'].mockResolvedValue({ ...SESSION_CALLER, userId: next.id });
      operations['workspace.list'].mockResolvedValue({ items: [] });
      email.getSession.mockResolvedValue({ user: next });
      return { user: next };
    });
    await user.type(signIn.getByLabelText('Email'), 'next@example.invalid');
    await user.type(signIn.getByLabelText('Password'), 'next-secret-1');
    await user.click(signIn.getByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const expectUntouchedForm = () => {
      const nextForm = within(screen.getByRole('form', { name: 'Change password' }));
      expect(nextForm.getByLabelText('Current password')).toBeEnabled();
      expect(nextForm.getByLabelText('Current password')).toHaveValue('');
      expect(screen.queryByText('Changing password…')).not.toBeInTheDocument();
      expect(screen.queryByText(/Password changed/i)).not.toBeInTheDocument();
    };
    expectUntouchedForm();

    // The answer to the person before comes only now.
    await act(async () => {
      resolveChange({ token: 'stale-departed-token', user: { id: USER_ID, name: 'Robin' } });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expectUntouchedForm();
    expect(changePassword).toHaveBeenCalledTimes(1);
  });

  it('clears pending state and drops late settlement when sign-out succeeds', async () => {
    let resolveChange!: (value: unknown) => void;
    const changePassword = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveChange = resolve;
        })
    );
    const { user } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    await user.type(form.getByLabelText('Current password'), 'signout-secret-1');
    await user.type(form.getByLabelText('New password'), 'signout-secret-2');
    await user.type(form.getByLabelText('Confirm new password'), 'signout-secret-2');
    await user.click(form.getByRole('button', { name: 'Change password' }));
    expect(screen.getByText('Changing password…')).toBeVisible();

    // Sign out succeeds: controller resets and generation advances, discarding any late settlement.
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(screen.queryByText('Changing password…')).not.toBeInTheDocument());
    resolveChange({
      token: 'stale-signed-out-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const reenteredForm = within(await screen.findByRole('form', { name: 'Change password' }));
    expect(screen.queryByText('Changing password…')).not.toBeInTheDocument();
    expect(screen.queryByText(/Password changed/i)).not.toBeInTheDocument();
    expect(reenteredForm.getByLabelText('Current password')).toBeEnabled();
  });

  it('settles the submission guard independently of a held or failing credential.list refresh and keeps confirmed success', async () => {
    const changePassword = vi.fn().mockResolvedValue({
      token: 'rotated-session-token',
      user: {
        id: USER_ID,
        email: 'person@example.invalid',
        name: 'Robin',
        emailVerified: true,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    });
    const { user, operations } = renderAccount({ changePassword });
    await user.click(await screen.findByRole('button', { name: 'Password' }));
    const form = within(screen.getByRole('form', { name: 'Change password' }));

    // Hold the credential.list refresh that triggers after the first password change succeeds.
    let resolveListRefresh!: (value: unknown) => void;
    operations['credential.list'].mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListRefresh = resolve;
        })
    );

    await user.type(form.getByLabelText('Current password'), 'first-secret-101');
    await user.type(form.getByLabelText('New password'), 'second-secret-202');
    await user.type(form.getByLabelText('Confirm new password'), 'second-secret-202');
    await user.click(form.getByRole('button', { name: 'Change password' }));

    expect(
      await screen.findByText(
        'Password changed. All other browser sign-ins have ended. This browser stays signed in.'
      )
    ).toBeVisible();
    expect(changePassword).toHaveBeenCalledTimes(1);

    // While credential.list is STILL held, submitting again through the enabled form actually sends call #2 (never silently dropped).
    operations['credential.list'].mockRejectedValueOnce(new TypeError('Inventory refresh failed'));
    await user.type(form.getByLabelText('Current password'), 'second-secret-202');
    await user.type(form.getByLabelText('New password'), 'third-secret-303');
    await user.type(form.getByLabelText('Confirm new password'), 'third-secret-303');
    await user.click(form.getByRole('button', { name: 'Change password' }));

    await waitFor(() => expect(changePassword).toHaveBeenCalledTimes(2));
    // Even when the second credential.list refresh fails, the confirmed password-change success stays visible.
    expect(
      await screen.findByText(
        'Password changed. All other browser sign-ins have ended. This browser stays signed in.'
      )
    ).toBeVisible();
    expect(screen.queryByText(/Couldn't confirm the password change/i)).not.toBeInTheDocument();

    resolveListRefresh({ items: [], canManageServerCredentials: false });
  });
});
