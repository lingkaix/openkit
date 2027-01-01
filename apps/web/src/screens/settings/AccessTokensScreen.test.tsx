import { ApiCallError } from '@openkit/core-client';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, repeatLabel, unknownOutcome } from '../../test/sent-change';

import {
  makeClient,
  NANOHOST_TOKEN,
  RAW_TOKEN,
  RECORD,
  renderScreen,
  TIMESTAMP,
} from './access-tokens-test-support';

describe('Access tokens administration', () => {
  it.each([0, 1])(
    'identifies and revokes only integration %i when both were issued in the same second',
    async (index) => {
      const user = userEvent.setup();
      const items = [100, 240].map((offset) => {
        const id = `tok_${crypto.randomUUID()}`;
        return {
          kind: 'access-token',
          id,
          integrationId: id,
          record: {
            ...RECORD,
            tokenId: id,
            scope: 'workspace-readonly',
            workspaceIds: ['project'],
            issuedAt: new Date(Date.parse(TIMESTAMP) + offset).toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      });
      const client = makeClient({
        'credential.list': vi.fn().mockResolvedValue({ canManageServerCredentials: false, items }),
      });
      renderScreen(client);
      const id = items[index]!.id;
      const row = await screen.findByRole('heading', { name: new RegExp(id) });
      expect(screen.getByRole('heading', { name: new RegExp(items[1 - index]!.id) })).toBeVisible();
      await user.click(within(row.parentElement!).getByRole('button', { name: 'Revoke' }));
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent(id);
      expect(dialog).not.toHaveTextContent(items[1 - index]!.id);
      expect(client.operations['credential.revoke']).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole('button', { name: 'Confirm revocation' }));
      await screen.findByText('Token revoked.');
      expect(client.operations['credential.revoke']).toHaveBeenCalledExactlyOnceWith(
        {
          kind: 'access-token',
          id,
        },
        { requestId: expect.any(String) }
      );
    }
  );

  it('counts the token lifetime from the new press after leaving an unanswered creation', async () => {
    const day = 86400000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const user = userEvent.setup();
      const create = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      renderScreen(makeClient({ 'token.create': create }));
      await user.click(await screen.findByRole('button', { name: 'Create token' }));
      await user.click(screen.getByRole('radio', { name: 'Server administrator' }));
      async function confirm() {
        await user.click(await screen.findByRole('button', { name: 'Review access' }));
        await user.click(await screen.findByRole('button', { name: 'Confirm creation' }));
      }
      const start = Date.now();
      await confirm();
      expect(create.mock.calls[0][1].requestId).toEqual(expect.any(String));
      await screen.findByText("We don't know if the token was created.");
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0].expiresAt).toBe(new Date(start + 30 * day).toISOString());
      await leaveChange(user);
      vi.setSystemTime(start + day);
      expect(create).toHaveBeenCalledTimes(1);
      await confirm();
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(create.mock.calls[1][1].requestId).toEqual(expect.any(String));
      expect(create.mock.calls[1][1].requestId).not.toBe(create.mock.calls[0][1].requestId);
      expect(create.mock.calls[1][0].expiresAt).toBe(new Date(start + 31 * day).toISOString());
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists redacted tokens and issues one to an exact owner without caching the secret', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const { queryClient } = renderScreen(client);

    expect(
      await screen.findByRole('heading', { name: /Client .*Server administration/ })
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create token' }));
    await user.click(screen.getByRole('switch', { name: 'Choose another owner' }));
    await user.type(screen.getByLabelText('Exact display name'), 'Robin');
    await user.click(screen.getByRole('button', { name: 'Find account' }));
    await screen.findByText(/Verified account/);
    await user.click(screen.getByRole('radio', { name: 'Server administrator' }));
    await user.click(screen.getByRole('button', { name: 'Review access' }));
    await user.click(screen.getByRole('button', { name: 'Confirm creation' }));
    await waitFor(() =>
      expect(client.operations['token.create']).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
          scope: 'server-admin',
        }),
        { requestId: expect.any(String) }
      )
    );
    await user.click(await screen.findByRole('switch', { name: 'Reveal token' }));
    expect(await screen.findByLabelText('Issued token')).toHaveValue(RAW_TOKEN);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .findAll()
          .map((query) => query.queryKey)
      )
    ).not.toContain(RAW_TOKEN);

    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByLabelText('Issued token')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((mutation) => mutation.state.data)
        )
      ).not.toContain(RAW_TOKEN)
    );
  });

  it('revokes and rotates listed tokens', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const original = renderScreen(client);
    expect(
      await screen.findByRole('heading', { name: /Client .*Server administration/ })
    ).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await user.click(screen.getByRole('button', { name: 'Confirm revocation' }));
    await waitFor(() =>
      expect(client.operations['credential.revoke']).toHaveBeenCalledWith(
        {
          kind: 'access-token',
          id: 'tok_00000000-0000-71d2-a336-a862021357ff',
        },
        { requestId: expect.any(String) }
      )
    );

    await screen.findByText('Token revoked.');
    original.unmount();
    const current = makeClient();
    const { queryClient } = renderScreen(current);
    await user.click(await screen.findByRole('button', { name: 'Rotate' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rotation' }));
    await waitFor(() =>
      expect(current.operations['token.rotate']).toHaveBeenCalledWith(
        {
          graceSeconds: 0,
          tokenId: 'tok_00000000-0000-71d2-a336-a862021357ff',
        },
        { requestId: expect.any(String) }
      )
    );
    await user.click(await screen.findByRole('switch', { name: 'Reveal token' }));
    expect(await screen.findByLabelText('Issued token')).toHaveValue(RAW_TOKEN);

    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByLabelText('Issued token')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.stringify(
          queryClient
            .getMutationCache()
            .getAll()
            .map((mutation) => mutation.state.data)
        )
      ).not.toContain(RAW_TOKEN)
    );
  });

  it('shows access denied with retry and never asks for a credential', async () => {
    const user = userEvent.setup();
    const listOpenKitAccessTokens = vi
      .fn()
      .mockRejectedValue(new ApiCallError(403, 'deployment admin required', { code: 'forbidden' }));
    renderScreen(makeClient({ 'credential.list': listOpenKitAccessTokens }));

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create token' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listOpenKitAccessTokens).toHaveBeenCalledTimes(2));
  });

  it('shows ordinary users their own sessions and runs without administrator issuance', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: false,
        items: [
          {
            kind: 'auth-session',
            id: 'auth_owned',
            current: true,
            status: 'active',
            issuedAt: TIMESTAMP,
            expiresAt: TIMESTAMP,
          },
          { kind: 'worker-run', id: 'run_owned', status: 'open', issuedAt: TIMESTAMP },
        ],
      }),
    });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: 'Records' }));
    expect(screen.getByText('Worker run')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create token' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'End run' }));
    await waitFor(() =>
      expect(client.operations['credential.revoke']).toHaveBeenCalledWith(
        {
          kind: 'worker-run',
          id: 'run_owned',
        },
        { requestId: expect.any(String) }
      )
    );
  });

  it('lists a NanoHost transport token and revokes it only after review', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: true,
        items: [{ kind: 'nanohost-transport', id: NANOHOST_TOKEN.tokenId, record: NANOHOST_TOKEN }],
      }),
    });
    renderScreen(client);

    const section = document.body;
    await user.click(await within(section).findByRole('button', { name: 'Records' }));
    expect(
      within(section).getByText('nhtok_00000000-0000-7000-8000-000000000001')
    ).toBeInTheDocument();
    await user.click(within(section).getByRole('button', { name: 'Review revoke' }));
    expect(client.operations['credential.revoke']).not.toHaveBeenCalled();
    await user.click(within(section).getByRole('button', { name: 'Revoke transport token' }));
    await waitFor(() =>
      expect(client.operations['credential.revoke']).toHaveBeenCalledWith(
        {
          kind: 'nanohost-transport',
          id: 'nhtok_00000000-0000-7000-8000-000000000001',
        },
        { requestId: expect.any(String) }
      )
    );
  });

  describe('the keys of programs', () => {
    const key = (id: string, name = 'Bridge') => ({
      id: `${id.repeat(8)}-0000-4000-8000-000000000000.${id.repeat(32)}`,
      ...{ kind: 'extension-key', name, lastUsedAt: null },
    });
    const list = (items: object[], more: object = {}) => ({
      ...{ canManageServerCredentials: false, items, ...more },
    });
    const run = {
      ...{ kind: 'worker-run', id: 'trn_1', workspaceId: 'ws', threadId: 'thr', turnId: 'trn_1' },
      ...{ launchId: 'launch', status: 'open', issuedAt: TIMESTAMP, expiresAt: null },
    };

    it('tells the keys of two connections with the same name apart, and ends the one that was reviewed', async () => {
      const user = userEvent.setup();
      const client = makeClient({
        'credential.list': vi
          .fn()
          .mockResolvedValue(list([key('a'), key('b'), key('c', 'Printer')])),
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Records' }));
      expect(screen.getByText('Program key · Bridge, ID aaaaaaaa')).toBeVisible();
      expect(screen.getByText('Program key · Printer')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Review ending: Bridge, ID bbbbbbbb' }));
      expect(screen.getByText(/End this key: Bridge, ID bbbbbbbb\?/u)).toBeVisible();
      expect(client.operations['credential.revoke']).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'End key: Bridge, ID bbbbbbbb' }));
      await waitFor(() =>
        expect(client.operations['credential.revoke']).toHaveBeenCalledExactlyOnceWith(
          {
            kind: 'extension-key',
            id: key('b').id,
          },
          { requestId: expect.any(String) }
        )
      );
    });

    it('offers the end of a key only after the person is verified', async () => {
      const user = userEvent.setup();
      let verify!: () => void;
      const verified = new Promise<void>((resolve) => {
        verify = resolve;
      });
      const client = makeClient({
        'caller.read': (async () => {
          await verified;
          return { userId: RECORD.ownerUserId, credential: { kind: 'local' } };
        }) as never,
        'credential.list': vi.fn().mockResolvedValue(list([key('a')])),
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Records' }));
      expect(screen.getByRole('button', { name: /^Review ending/u })).toBeDisabled();
      verify();
      // The page starts again for the verified person.
      await waitFor(() => expect(screen.queryByRole('button', { name: /^Review/u })).toBeNull());
      await user.click(screen.getByRole('button', { name: 'Records' }));
      expect(screen.getByRole('button', { name: /^Review ending/u })).toBeEnabled();
    });

    async function endOnly(after: () => Promise<unknown>, revoke: () => Promise<unknown>) {
      const user = userEvent.setup();
      const client = makeClient({
        'credential.list': vi
          .fn()
          .mockResolvedValueOnce(list([key('a'), run]))
          .mockImplementation(after),
        'credential.revoke': vi.fn(revoke) as never,
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Records' }));
      await user.click(screen.getByRole('button', { name: /^Review ending/u }));
      await user.click(screen.getByRole('button', { name: /^End key/u }));
      expect(client.operations['credential.revoke']).toHaveBeenCalledExactlyOnceWith(
        { kind: 'extension-key', id: key('a').id },
        { requestId: expect.any(String) }
      );
      return { user, client };
    }
    const unanswered = () => Promise.reject(new TypeError('unconfirmed'));
    async function leaveUnknownKey({ user, client }: Awaited<ReturnType<typeof endOnly>>) {
      expect(screen.getByText(unknownOutcome.endKey)).toBeVisible();
      expect(screen.getByText('Its program may still use it.')).toBeVisible();
      expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
      await leaveChange(user);
      expect(screen.queryByText(unknownOutcome.endKey)).toBeNull();
      expect(screen.queryByText('Its program may still use it.')).toBeNull();
      expect(client.operations['credential.revoke']).toHaveBeenCalledTimes(1);
    }

    it('keeps the warning about an uncertain end when the keys are missing afterwards', async () => {
      const ended = await endOnly(
        async () => list([run], { extensionKeysUnavailable: true }),
        unanswered
      );
      expect(await screen.findByText(/keys of external programs can't be read/u)).toBeVisible();
      await leaveUnknownKey(ended);
      expect(screen.getByText('Worker run')).toBeVisible();
    });

    it('keeps the warning when the whole list cannot be read afterwards', async () => {
      const ended = await endOnly(() => Promise.reject(new Error('offline')), unanswered);
      expect(await screen.findByText("Couldn't load access tokens.")).toBeVisible();
      await leaveUnknownKey(ended);
    });

    it('says that the key was ended also when nothing else is left', async () => {
      await endOnly(
        async () => list([]),
        async () => ({ status: 'revoked' })
      );
      await waitFor(() => expect(screen.queryByText('Other connections')).toBeNull());
      expect(screen.getByRole('status')).toHaveTextContent('Key ended: Bridge.');
    });
  });

  it('says that program keys are missing when they could not be read', async () => {
    const client = makeClient({
      'credential.list': vi.fn().mockResolvedValue({
        ...{ canManageServerCredentials: false, items: [], extensionKeysUnavailable: true },
      }),
    });
    renderScreen(client);
    expect(await screen.findByText(/keys of external programs can't be read/u)).toBeVisible();
  });

  it('keeps a NanoHost transport token when review is cancelled', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: true,
        items: [{ kind: 'nanohost-transport', id: NANOHOST_TOKEN.tokenId, record: NANOHOST_TOKEN }],
      }),
    });
    renderScreen(client);

    const section = document.body;
    await user.click(await within(section).findByRole('button', { name: 'Records' }));
    await user.click(within(section).getByRole('button', { name: 'Review revoke' }));
    await user.click(within(section).getByRole('button', { name: 'Keep transport token' }));
    expect(
      within(section).queryByRole('button', { name: 'Revoke transport token' })
    ).not.toBeInTheDocument();
    expect(client.operations['credential.revoke']).not.toHaveBeenCalled();
  });

  it('does not offer revoke for an already revoked NanoHost transport token', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: true,
        items: [
          {
            kind: 'nanohost-transport',
            id: NANOHOST_TOKEN.tokenId,
            record: { ...NANOHOST_TOKEN, status: 'revoked' },
          },
        ],
      }),
    });
    renderScreen(client);

    const section = document.body;
    await user.click(await within(section).findByRole('button', { name: 'Records' }));
    expect(within(section).getByRole('button', { name: 'Review revoke' })).toBeDisabled();
  });

  it('shows a denied phone revoke inside the Records dialog and keeps access tokens', async () => {
    const user = userEvent.setup();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 799px'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const client = makeClient({
        'credential.list': vi.fn().mockResolvedValue({
          canManageServerCredentials: true,
          items: [
            { kind: 'nanohost-transport', id: NANOHOST_TOKEN.tokenId, record: NANOHOST_TOKEN },
          ],
        }),
        'credential.revoke': vi
          .fn()
          .mockRejectedValue(await coreFailure(403, 'forbidden', 'deployment admin required')),
      });
      renderScreen(client);
      const section = document.body;
      await waitFor(() =>
        expect(within(section).queryByLabelText('Search')).not.toBeInTheDocument()
      );
      await user.click(await within(section).findByRole('button', { name: 'Records' }));
      const dialog = await screen.findByRole('dialog', { name: 'Records' });
      await user.click(within(dialog).getByRole('button', { name: 'Review revoke' }));
      await user.click(within(dialog).getByRole('button', { name: 'Revoke transport token' }));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent("Couldn't revoke the NanoHost transport token.");
      expect(dialog.contains(alert)).toBe(true);
      expect(screen.getAllByRole('alert')).toHaveLength(1);
      expect(within(dialog).getByText(NANOHOST_TOKEN.tokenId)).toBeInTheDocument();
      expect(within(dialog).queryByText(RECORD.tokenId)).not.toBeInTheDocument();
      expect(
        screen.getByRole('heading', { name: 'Credentials', hidden: true })
      ).toBeInTheDocument();

      expect(
        screen
          .getAllByRole('button', { name: 'Records', hidden: true })
          .some((button) => !dialog.contains(button))
      ).toBe(true);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

it.each([
  'This token was already rotated. Use its successor.',
  'This token ended. Create a new token.',
  'Manage this token on the Channel page.',
])('explains why rotation was refused and offers no token: %s', async (reason) => {
  const user = userEvent.setup();
  const error = await coreFailure(409, 'access_token_not_rotatable', reason);
  renderScreen(makeClient({ 'token.rotate': vi.fn().mockRejectedValue(error) }));
  await user.click(await screen.findByRole('button', { name: 'Rotate' }));
  await user.click(screen.getByRole('button', { name: 'Confirm rotation' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(reason);
  expect(screen.queryByLabelText('Issued token')).toBeNull();
});
