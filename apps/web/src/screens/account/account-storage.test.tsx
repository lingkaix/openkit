import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { readNotifyOnCompletion, writeNotifyOnCompletion } from '../../app/notification-prefs';
import { useThemeStore } from '../../app/theme-store';
import { claimCrossTabToast, clearCrossTabToastClaims } from '../chat/timeline/toast-broadcast';
import { useWorkspaceStore } from '../workspace-store';
import { AccountBoundary, AccountScreen } from './SignInScreen';

const first = { id: 'first', name: 'First person' };
const second = { id: 'second', name: 'Second person' };
const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const notice = 'turn-completion:tu_00000000-0000-7000-8000-000000000002';

afterEach(() => {
  clearCrossTabToastClaims();
  localStorage.clear();
  sessionStorage.clear();
});

async function openAccount(signOut: 'accepted' | 'refused') {
  let person: typeof first | null = first;
  const client = {
    auth: {
      email: {
        getSession: async () => ({ user: person }),
        registrationOpen: async () => ({ open: false }),
        signOut: async () => {
          if (signOut === 'refused') throw new ApiCallError(403, 'Refused');
          person = null;
        },
        signIn: async () => {
          person = second;
          return { user: second };
        },
      },
    },
    core: { meta: async () => ({}) },
    operations: {
      'workspace.list': async () => {
        if (!person) throw new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });
        return {
          items:
            person === first
              ? [
                  {
                    isOwner: true,
                    membershipStatus: 'active',
                    ownerUserId: first.id,
                    workspace: { id: workspaceId, kind: 'personal', name: 'Quick Chat' },
                  },
                ]
              : [],
        };
      },
      'caller.read': async () => ({ userId: person?.id, credential: { kind: 'session' } }),
      'credential.list': async () => ({ items: [], canManageServerCredentials: false }),
      'workspace.my-invitation-list': async () => ({ items: [] }),
    },
  } as unknown as CoreClient;

  useThemeStore.getState().setTheme('dark');
  const theme = localStorage.getItem('openkit-theme');
  expect(theme).toContain('dark');
  useWorkspaceStore.getState().setCurrentWorkspaceId(workspaceId);
  useWorkspaceStore.getState().bindSelectionUserKey(workspaceId);
  writeNotifyOnCompletion(true);
  expect(claimCrossTabToast(notice)).toBe(true);

  render(
    <CoreClientProvider client={client} queryClient={new QueryClient()}>
      <AccountBoundary>
        <AccountScreen
          initialSection="access-tokens"
          accessTokens={null}
          adminAccess={null}
          vault={null}
          vaultAdmin={null}
        />
      </AccountBoundary>
    </CoreClientProvider>
  );
  await screen.findByText(first.name);

  // The account storage contract requires a decision for every browser key.
  const before = { ...localStorage };
  expect(before).toEqual({
    'openkit-theme': theme,
    'openkit-workspace': expect.stringContaining(workspaceId),
    'openkit-notify-completions': 'true',
    'openkit-turn-outcome-claimed-v1': JSON.stringify([notice]),
  });
  expect(sessionStorage).toHaveLength(0);
  expect(readNotifyOnCompletion()).toBe(true);
  return before;
}

it('keeps only the browser theme when another person signs in', async () => {
  const before = await openAccount('accepted');
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Sign out' }));
  const form = within(await screen.findByRole('form', { name: 'Account access' }));
  const themeOnly = { 'openkit-theme': before['openkit-theme'] };
  expect({ ...localStorage }).toEqual(themeOnly);
  expect(sessionStorage).toHaveLength(0);

  await user.type(form.getByLabelText('Email'), ['second', 'example.invalid'].join('@'));
  await user.type(form.getByLabelText('Password'), crypto.randomUUID());
  await user.click(form.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText(second.name)).toBeVisible();
  expect({ ...localStorage }).toEqual(themeOnly);
  expect(sessionStorage).toHaveLength(0);
  expect(readNotifyOnCompletion()).toBe(false);
});

it('keeps the browser storage when sign-out is refused', async () => {
  const before = await openAccount('refused');
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByText(/account operation failed/i)).toBeVisible();
  expect(screen.getByText(first.name)).toBeVisible();
  expect({ ...localStorage }).toEqual(before);
  expect(sessionStorage).toHaveLength(0);
  expect(readNotifyOnCompletion()).toBe(true);
});
