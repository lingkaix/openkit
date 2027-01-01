import { ApiCallError } from '@openkit/core-client';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { deferred } from '../../test/deferred';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, lookAgain, unknownOutcome } from '../../test/sent-change';
import { accountGeneration, advanceAccountGeneration } from '../account/generation';
import {
  type Channel,
  type ChannelList,
  type Connection,
  type CredentialList,
  type DesktopOffer,
  type DesktopPair,
  eligibleDesktopGrants,
  initialEntered,
  type PairList,
  requestOf,
  valuesOf,
  viewOf,
  type WorkspaceMember,
  type WorkspaceMemberList,
} from './my-channels-model';

import {
  AGENT,
  ALPHA,
  acceptedOffer,
  accessTokenItem,
  BETA,
  BRIDGE,
  bridge,
  button,
  CODE,
  choose,
  dialog,
  KEY,
  LOST_1,
  LOST_2,
  listOf,
  ME,
  MY_GRANT,
  MY_OTHER_GRANT,
  mailer,
  ON_BRIDGE,
  open,
  openPair,
  type Page,
  PEER_GRANT,
  pendingOffer,
  press,
  SOMEBODY,
  send,
  settle,
  setup,
  T1,
  T2,
  THIRD_MEMBER,
  TYPED,
  waiting,
} from './my-channels-test-support';

const unlocked = () => waitFor(() => expect(button('Add connection')).toBeEnabled());

afterEach(() => vi.restoreAllMocks());

describe('My channels', () => {
  it('shows the channels and connections of the person, with Close only where nothing else is theirs to do', async () => {
    const agent: Channel = {
      ...open,
      id: 'channel-agent',
      inside: AGENT,
    };
    const unseen = [
      { ...open, id: 'channel-3', connection: 'hidden-1' },
      { ...waiting, id: 'channel-4', connection: 'hidden-2' },
    ];
    const page = setup(listOf({ channels: [agent, ...unseen] }));
    const { container } = page.show();
    expect(
      await screen.findByRole('button', { name: `Close channel: ${ON_BRIDGE}` })
    ).toBeEnabled();
    // Access lasts a year. Without the year a new channel looks as if its access ended today.
    expect(screen.getAllByText(/^Access valid until .*2027/)).toHaveLength(2);
    // Channels on connections that the person cannot see read alike and are numbered as one group.
    for (const number of ['1 of 2', '2 of 2'])
      expect(
        button(`Close channel: channel ${number} on a connection that is not available to you`)
      ).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^(Actions for channel|Start again)/ })).toBeNull();
    expect(container.textContent).not.toMatch(/channel-|conn-|hidden-/);
    expect(await axe(container)).toHaveNoViolations();
  });

  describe('after an action', () => {
    const actions = {
      add: async (page: Page) => {
        await press(page, 'Add connection');
        await page.user.type(dialog().getByLabelText('Name'), 'Second');
        await send(page, 'Add connection');
      },
      open: async (page: Page) => {
        await press(page, 'Open channel');
        await send(page, 'Start confirmation');
      },
      key: async (page: Page) => {
        await choose(page, BRIDGE, 'Replace key');
        await send(page, 'Replace key');
      },
      move: async (page: Page) => {
        await choose(page, ON_BRIDGE, 'Move or start again');
        await send(page, 'Start confirmation');
      },
    };

    it.each([
      ['add', 'add', 408],
      ['open', 'open', 500],
      ['key', 'change', 500],
      ['move', 'update', 408],
    ] as const)(
      'with an unknown outcome (%s) returns to the list and accepts only Close until the person checks and leaves it',
      async (name, call, status) => {
        const page = setup(listOf({ channels: [open] }));
        const first = page.show();
        await screen.findByText('dm:42');
        page.core[call].mockRejectedValueOnce(new ApiCallError(status, 'No answer'));
        page.core.list.mockRejectedValue(new ApiCallError(503, 'Down'));
        await actions[name](page);
        expect(await screen.findByText(unknownOutcome[name])).toBeVisible();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(await screen.findByText(/Couldn't load the current list/)).toBeVisible();

        // Leaving the page and coming back opens nothing.
        first.unmount();
        page.show();
        await screen.findByText(/Couldn't load the current list/);
        expect(screen.getByText(unknownOutcome[name])).toBeVisible();
        expect(button('Add connection')).toBeDisabled();
        expect(button('Open channel')).toBeDisabled();
        await page.user.click(button(`Actions for ${ON_BRIDGE}`));
        expect(await screen.findByRole('menuitem', { name: 'Pause' })).toHaveAttribute(
          'aria-disabled',
          'true'
        );
        await page.user.click(screen.getByRole('menuitem', { name: 'Close channel' }));
        await send(page, 'Close channel');
        expect(page.core.close).toHaveBeenCalledOnce();

        page.core.list.mockImplementation(async () => page.core.now);
        await page.user.click(await screen.findByRole('button', { name: 'Try again' }));
        expect(screen.getByText(unknownOutcome[name])).toBeVisible();
        expect(button('Add connection')).toBeDisabled();
        await leaveChange(page.user);
        await unlocked();
        expect(page.core[call]).toHaveBeenCalledOnce();
      }
    );

    const ON_MAILER = 'channel on connection named Mailer';
    const mailChannel: Channel = { ...open, id: 'channel-2', connection: mailer.id };
    const bridgeNotice = "We don't know if the channel on connection named Bridge was closed.";
    const mailNotice = "We don't know if the channel on connection named Mailer was closed.";

    async function closeChannel(page: Page, row: string) {
      await choose(page, row, 'Close channel');
      await send(page, 'Close channel');
    }

    async function loseFirstClose() {
      const page = setup(listOf({ connections: [bridge, mailer], channels: [open, mailChannel] }));
      page.core.close.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      page.show();
      await closeChannel(page, ON_BRIDGE);
      await screen.findByText(/^We don't know if the channel .*was closed\.$/);
      expect(page.core.close).toHaveBeenCalledExactlyOnceWith(
        { id: open.id },
        { requestId: expect.any(String) }
      );
      return page;
    }

    async function checkCloseHeld(page: Page, row: string) {
      await press(page, `Actions for ${row}`);
      const close = await screen.findByRole('menuitem', { name: 'Close channel' });
      expect(close).toHaveAttribute('aria-disabled', 'true');
      await page.user.click(close);
      await page.user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
    }

    async function leaveClose(page: Page, message: string) {
      const alert = screen.getByText(message).closest('[role="alert"]');
      expect(alert).not.toBeNull();
      await leaveChange(page.user, within(alert as HTMLElement));
      await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    }

    it('a channel can be closed while the outcome of closing another one is unknown', async () => {
      const page = await loseFirstClose();
      const { close, list } = page.core;
      const first = structuredClone(close.mock.calls[0]);
      const before = list.mock.calls.length;
      close.mockImplementationOnce(async () => {
        page.core.now = { ...page.core.now, channels: [open] };
        return { id: mailChannel.id };
      });
      await closeChannel(page, ON_MAILER);
      expect(close).toHaveBeenNthCalledWith(
        2,
        { id: mailChannel.id },
        { requestId: expect.any(String) }
      );
      await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Actions for ${ON_MAILER}` })).toBeNull()
      );
      expect(screen.getByText(bridgeNotice)).toBeVisible();
      await checkCloseHeld(page, ON_BRIDGE);
      expect(close).toHaveBeenCalledTimes(2);
      await leaveClose(page, bridgeNotice);
      expect(close).toHaveBeenCalledTimes(2);
      await closeChannel(page, ON_BRIDGE);
      expect(close).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenNthCalledWith(3, { id: open.id }, { requestId: expect.any(String) });
      expect(close.mock.calls[2]).not.toEqual(first);
    });

    it('each of two closes with an unknown outcome can be left on its own', async () => {
      const page = await loseFirstClose();
      const { close } = page.core;
      close.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await closeChannel(page, ON_MAILER);
      expect(close).toHaveBeenNthCalledWith(
        2,
        { id: mailChannel.id },
        { requestId: expect.any(String) }
      );
      expect(await screen.findByText(mailNotice)).toBeVisible();
      expect(screen.getByText(bridgeNotice)).toBeVisible();
      await leaveClose(page, bridgeNotice);
      expect(screen.getByText(mailNotice)).toBeVisible();
      await checkCloseHeld(page, ON_MAILER);
      await choose(page, ON_BRIDGE, 'Close channel');
      expect(dialog().getByRole('button', { name: 'Close channel' })).toBeEnabled();
      await send(page, 'Cancel');
      await leaveClose(page, mailNotice);
      expect(screen.queryByText(bridgeNotice)).toBeNull();
      expect(close).toHaveBeenCalledTimes(2);
      close.mockResolvedValueOnce({ id: open.id }).mockResolvedValueOnce({ id: mailChannel.id });
      await closeChannel(page, ON_BRIDGE);
      await closeChannel(page, ON_MAILER);
      expect(close).toHaveBeenCalledTimes(4);
      expect(close).toHaveBeenNthCalledWith(3, { id: open.id }, { requestId: expect.any(String) });
      expect(close).toHaveBeenNthCalledWith(
        4,
        { id: mailChannel.id },
        { requestId: expect.any(String) }
      );
    });

    it('shows what an unknown addition made before a second one can be sent', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.add.mockImplementationOnce(async () => {
        page.core.now = listOf({
          connections: [bridge, { ...bridge, id: 'conn-9', name: 'Second' }],
        });
        throw new ApiCallError(408, 'Too late');
      });
      await actions.add(page);
      expect(
        await screen.findByRole('button', { name: 'Actions for connection named Second' })
      ).toBeVisible();
      await leaveChange(page.user);
      await unlocked();
      await press(page, 'Add connection');
      expect(dialog().getByLabelText('Name')).toHaveValue('Second');
      expect(page.core.add).toHaveBeenCalledOnce();
    });

    it('does not take a read that began earlier, failed or was cancelled for the newer list', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      const early = deferred<ChannelList>();
      page.core.list.mockImplementationOnce(() => early.promise);
      await press(page, 'Refresh');
      page.core.list.mockRejectedValueOnce(new ApiCallError(503, 'Down'));
      await actions.open(page);
      await screen.findByText(/Couldn't load the current list.*new key or code/);
      await settle(() => early.resolve(listOf()));
      expect(button('Add connection')).toBeDisabled();
      expect(document.body.textContent).not.toContain('(shown once)');

      page.core.now = listOf({ channels: [waiting] });
      await press(page, 'Try again');
      expect(await screen.findByText('Confirmation code (shown once)')).toBeVisible();
      await unlocked();
    });

    it('does not take an earlier read for the newer list while the person is being checked', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      const early = deferred<ChannelList>();
      page.core.list.mockImplementationOnce(() => early.promise);
      await press(page, 'Refresh');
      const answer = deferred<unknown>();
      page.core.open.mockImplementationOnce(() => answer.promise);
      await actions.open(page);
      const check = deferred<Awaited<ReturnType<typeof page.core.caller>>>();
      page.core.caller.mockImplementationOnce(() => check.promise);
      await page.checkIdentity();
      await waitFor(() => expect(screen.queryByText('Channels')).toBeNull());
      await settle(() => answer.resolve({ channel: waiting, code: CODE }));
      await settle(() => early.resolve(listOf()));
      const newer = deferred<ChannelList>();
      page.core.list.mockImplementationOnce(() => newer.promise);
      await settle(() => check.resolve({ userId: ME, credential: { kind: 'local', scope: null } }));
      expect(await screen.findByText(/Checking the current list/)).toBeVisible();
      expect(button('Add connection')).toBeDisabled();
      await settle(() => newer.resolve(listOf({ channels: [waiting] })));
      expect(await screen.findByText('Confirmation code (shown once)')).toBeVisible();
    });

    it.each(['the page was left', 'the list was refused'])(
      'blocks a repeat until a list after its end, also when %s meanwhile',
      async (reason) => {
        const page = setup(listOf());
        const first = page.show();
        await unlocked();
        const answer = deferred<unknown>();
        page.core.add.mockImplementationOnce(() => answer.promise);
        await actions.add(page);
        if (reason === 'the page was left') {
          first.unmount();
          page.show();
        } else {
          page.core.list.mockRejectedValueOnce(new ApiCallError(403, 'No'));
          await page.become({});
          expect(await screen.findByText('Access denied')).toBeVisible();
          await page.become({});
        }
        // This list succeeded, but it began before the addition has ended.
        await waitFor(() => expect(button('Refresh')).toBeEnabled());
        expect(button(`Actions for ${BRIDGE}`)).toBeVisible();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(button('Add connection')).toBeDisabled();
        const newer = deferred<ChannelList>();
        page.core.list.mockImplementationOnce(() => newer.promise);
        await settle(() => answer.resolve({ connection: bridge, key: KEY }));
        expect(button('Add connection')).toBeDisabled();
        await settle(() => newer.resolve(listOf()));
        await unlocked();
        // The answer belonged to what has ended: neither its key nor its message appears.
        expect(document.body.textContent).not.toMatch(/shown once|Connection added/);
        expect(page.core.add).toHaveBeenCalledOnce();
      }
    );

    it('shows and announces that it is running, apart from the reading of the list', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      await screen.findByText('dm:42');
      const answer = deferred<unknown>();
      page.core.update.mockImplementationOnce(() => answer.promise);
      await choose(page, ON_BRIDGE, 'Pause');
      const status = () => screen.getAllByRole('status').map((item) => item.textContent);
      expect(status()).toContain('Sending your change. Waiting for the answer.');
      const list = deferred<ChannelList>();
      page.core.list.mockImplementationOnce(() => list.promise);
      await settle(() => answer.resolve({ channel: open, code: null }));
      await waitFor(() => expect(status()).toContain('Checking the current list…'));
      expect(status()).not.toContain('Sending your change. Waiting for the answer.');
      await settle(() => list.resolve(listOf({ channels: [{ ...open, state: 'paused' }] })));
      await unlocked();
      expect(status()).not.toContain('Checking the current list…');
    });
  });

  describe('a code or key', () => {
    it('offers manual selection of a confirmation code when the clipboard is unavailable', async () => {
      const page = setup(listOf());
      const browser: Partial<Navigator> = navigator;
      const clipboard = vi.spyOn(browser, 'clipboard', 'get').mockReturnValue(undefined);
      try {
        page.show();
        await unlocked();
        page.core.now = listOf({ channels: [waiting] });
        await press(page, 'Open channel');
        await send(page, 'Start confirmation');
        await screen.findByText('Confirmation code (shown once)');
        expect(screen.queryByLabelText('Confirmation code')).toBeNull();
        expect(screen.getByText(/reveal.*select.*copy/i)).toBeVisible();
        await page.user.click(screen.getByRole('switch', { name: 'Reveal code' }));
        const field = screen.getByLabelText<HTMLInputElement>('Confirmation code');
        expect(field).toHaveAttribute('readonly');
        field.select();
        expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe(CODE);
      } finally {
        clipboard.mockRestore();
      }
    });

    it('is shown in its row until the row changes, and is kept nowhere else', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.now = listOf({ channels: [waiting] });
      await press(page, 'Open channel');
      await send(page, 'Start confirmation');
      await screen.findByText('Confirmation code (shown once)');
      await page.user.click(screen.getByRole('switch', { name: 'Reveal code' }));
      expect(screen.getByLabelText('Confirmation code')).toHaveValue(CODE);
      expect(screen.getByText(/Confirmation valid until/)).toBeVisible();
      const kept = [page.queryClient.getQueryCache(), page.queryClient.getMutationCache()];
      expect(
        JSON.stringify(kept.flatMap((cache) => cache.getAll().map(({ state }) => state)))
      ).not.toContain(CODE);

      // A change of the inside alone keeps it.
      await page.become({
        channels: [{ ...waiting, inside: { kind: 'inbox', workspaces: [ALPHA!] } }],
      });
      expect(screen.getByLabelText('Confirmation code')).toBeVisible();

      page.commits.length = 0;
      await page.become({ channels: [{ ...waiting, outside: open.outside }] });
      expect(button(`Confirm account: ${ON_BRIDGE}`)).toBeEnabled();
      expect(screen.queryByText('Confirmation code (shown once)')).toBeNull();
      expect(
        page.commits.filter((text) => text.includes('dm:42') && text.includes('(shown once)'))
      ).toEqual([]);
      await page.become({ channels: [waiting] });
      expect(screen.queryByText('Confirmation code (shown once)')).toBeNull();
    });

    it('appears only together with the row that it belongs to', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      await screen.findByText('dm:42');
      page.core.update.mockResolvedValueOnce({ channel: { ...waiting, since: T2 }, code: CODE });
      page.core.now = listOf({ channels: [{ ...waiting, since: T2 }] });
      await choose(page, ON_BRIDGE, 'Move or start again');
      await send(page, 'Start confirmation');
      await screen.findByText('Confirmation code (shown once)');
      const shown = page.commits.filter((text) => text.includes('(shown once)'));
      expect(shown.filter((text) => text.includes('dm:42'))).toEqual([]);
    });

    it.each([
      ['another start', { ...waiting, since: T2 }],
      ['an outside end', { ...waiting, outside: open.outside }],
      ['an ended proof', { ...waiting, expiresAt: null }],
      ['an open channel', open],
      ['a closed channel', null],
    ])('is dropped unseen when the newer list has %s', async (_, channel) => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.now = listOf({ channels: channel ? [channel] : [] });
      await press(page, 'Open channel');
      await send(page, 'Start confirmation');
      await screen.findByText('Confirmation started.');
      await unlocked();
      expect(page.commits.filter((text) => text.includes('(shown once)'))).toEqual([]);
    });

    it('never comes back after one accepted list contradicted it', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.change.mockResolvedValueOnce({ connection: bridge, key: KEY });
      await choose(page, BRIDGE, 'Replace key');
      await send(page, 'Replace key');
      await screen.findByText('Connection key (shown once)');
      // The person may no longer manage it, and may again, before React renders once.
      const answers = [listOf({ connections: [{ ...bridge, canManage: false }] }), listOf()];
      const [query] = page.queryClient.getQueryCache().findAll({
        queryKey: ['settings', 'my-channels'],
      });
      await act(async () => {
        for (const answer of answers) {
          page.core.list.mockResolvedValueOnce(answer);
          await query!.fetch(undefined, { cancelRefetch: true });
        }
      });
      expect(button(`Actions for ${BRIDGE}`)).toBeVisible();
      expect(screen.queryByText('Connection key (shown once)')).toBeNull();
    });

    it('ends with Done, also when a list confirms it together with the press', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.change.mockResolvedValueOnce({ connection: bridge, key: KEY });
      await choose(page, BRIDGE, 'Replace key');
      await send(page, 'Replace key');
      await screen.findByText('Connection key (shown once)');
      const done = button('Done');
      const isThere = vi.fn();
      const unsubscribe = page.queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        isThere(done.isConnected);
        done.click();
      });
      await page.become({});
      unsubscribe();
      expect(isThere).toHaveBeenCalledExactlyOnceWith(true);
      expect(screen.queryByText('Connection key (shown once)')).toBeNull();
    });

    it('ends with the sight of its connection, and the row offers Close only', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.now = listOf({ channels: [waiting] });
      await press(page, 'Open channel');
      await send(page, 'Start confirmation');
      await screen.findByText('Confirmation code (shown once)');
      await page.become({ connections: [] });
      const close = 'Close channel: channel on a connection that is not available to you';
      expect(button(close)).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
      expect(document.body.textContent).not.toMatch(/shown once|this code|the code|valid until/);
      await press(page, close);
      expect(dialog().getByText('Connection not available to you')).toBeVisible();
      expect(document.body.textContent).not.toMatch(/valid until/);
      await send(page, 'Cancel');
      await page.become({ connections: [bridge] });
      expect(button(`Actions for ${ON_BRIDGE}`)).toBeVisible();
      expect(screen.queryByText('Confirmation code (shown once)')).toBeNull();
    });

    it('ends for the previous key as soon as a replacement is sent', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      await press(page, 'Add connection');
      await page.user.type(dialog().getByLabelText('Name'), 'Bridge');
      await send(page, 'Add connection');
      await screen.findByText('Connection key (shown once)');
      await unlocked();
      page.core.change.mockRejectedValueOnce(new ApiCallError(500, 'No answer'));
      await choose(page, BRIDGE, 'Replace key');
      await send(page, 'Replace key');
      await screen.findByText(unknownOutcome.key);
      expect(screen.queryByText('Connection key (shown once)')).toBeNull();
      await leaveChange(page.user);
      await unlocked();
      expect(screen.queryByText('Connection key (shown once)')).toBeNull();
    });
  });

  describe('the sign-in', () => {
    it('keeps dialog and code through a check of the same person, hidden while it runs or fails', async () => {
      const page = setup(listOf({ channels: [waiting], connections: [bridge, mailer] }));
      page.show();
      await unlocked();
      const answer = deferred<unknown>();
      page.core.open.mockImplementationOnce(() => answer.promise);
      await press(page, 'Open channel');
      await page.user.click(dialog().getByRole('radio', { name: BRIDGE }));
      await send(page, 'Start confirmation');

      const check = deferred<Awaited<ReturnType<typeof page.core.caller>>>();
      page.core.caller.mockImplementationOnce(() => check.promise);
      await page.checkIdentity();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByText('Channels')).toBeNull();
      await settle(() => answer.resolve({ channel: waiting, code: CODE }));
      await settle(() => check.reject(new ApiCallError(503, 'Down')));
      expect(await screen.findByText("Couldn't verify your account.")).toBeVisible();
      expect(screen.queryByText('Channels')).toBeNull();
      await press(page, 'Try again');
      expect(await screen.findByText('Confirmation code (shown once)')).toBeVisible();

      await unlocked();
      await press(page, 'Add connection');
      await page.user.type(dialog().getByLabelText('Name'), 'Typed before');
      await page.checkIdentity();
      expect(await screen.findByLabelText('Name')).toHaveValue('Typed before');
    });

    it.each([
      ['Open channel', 'Start confirmation', 'open'],
      [`Close channel: ${ON_BRIDGE}`, 'Close channel', 'close'],
    ] as const)(
      'sends nothing when its check starts together with the press (%s)',
      async (opener, submit, call) => {
        const page = setup(listOf({ channels: [{ ...open, inside: AGENT }] }));
        page.show();
        await unlocked();
        await press(page, opener);
        const pressed = dialog().getByRole('button', { name: submit });
        const check = deferred<Awaited<ReturnType<typeof page.core.caller>>>();
        page.core.caller.mockImplementationOnce(() => check.promise);
        await settle(() => {
          void page.queryClient.invalidateQueries({ queryKey: ['account', 'session-user'] });
          pressed.click();
        });
        await settle(() =>
          check.resolve({ userId: ME, credential: { kind: 'local', scope: null } })
        );
        // The same person finds the dialog again, and nothing was sent by itself.
        expect(await screen.findByRole('dialog')).toBeVisible();
        expect(page.core[call]).not.toHaveBeenCalled();
        await waitFor(() => expect(dialog().getByRole('button', { name: submit })).toBeEnabled());
        await send(page, submit);
        expect(page.core[call]).toHaveBeenCalledOnce();
      }
    );

    it.each([
      [
        'another person',
        async () => ({ userId: SOMEBODY, credential: { kind: 'local', scope: null } }),
      ],
      ['a refusal', async () => Promise.reject(new ApiCallError(403, 'No'))],
    ])('ends dialog and code with %s', async (_, caller) => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      const answer = deferred<unknown>();
      page.core.open.mockImplementationOnce(() => answer.promise);
      await press(page, 'Open channel');
      await send(page, 'Start confirmation');
      page.core.now = listOf({
        connections: [],
        connectionOwners: [{ kind: 'user', id: SOMEBODY }],
      });
      page.core.caller.mockImplementation(caller);
      await page.checkIdentity();
      await screen.findByText(/Access denied|No connections yet/);
      await settle(() => answer.resolve({ channel: waiting, code: CODE }));
      // The first person comes back: nothing of before is there.
      page.core.now = listOf({ channels: [waiting] });
      page.core.caller.mockImplementation(async () => ({
        userId: ME,
        credential: { kind: 'local', scope: null },
      }));
      await page.checkIdentity();
      await unlocked();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.body.textContent).not.toContain('(shown once)');
    });

    it('drops an answer that belongs to an earlier sign-in of the same person', async () => {
      const page = setup(listOf());
      const account = page.showAccount();
      await unlocked();
      const answer = deferred<unknown>();
      page.core.open.mockImplementationOnce(() => answer.promise);
      await press(page, 'Open channel');
      await send(page, 'Start confirmation');
      for (const operation of ['signOut', 'signIn'] as const)
        await act(() =>
          account.current.mutateAsync({ operation, email: '', password: '', name: '' })
        );
      page.core.now = listOf({ channels: [waiting] });
      await settle(() => answer.resolve({ channel: waiting, code: CODE }));
      await unlocked();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.body.textContent).not.toContain('(shown once)');
    });

    it('says nothing about an answer once the account has changed', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      const answer = deferred<unknown>();
      page.core.update.mockImplementationOnce(() => answer.promise);
      await choose(page, ON_BRIDGE, 'Pause');
      advanceAccountGeneration();
      await settle(() => answer.resolve({ channel: open, code: null }));
      expect(screen.queryByText('Channel paused.')).toBeNull();
    });

    it('ends dialog and code once when the list is refused, and then rests', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      await press(page, 'Add connection');
      page.core.list.mockRejectedValue(new ApiCallError(403, 'No'));
      await page.become({});
      expect(await screen.findByText('Access denied')).toBeVisible();
      const settled = page.commits.length;
      await act(() => new Promise((done) => setTimeout(done, 150)));
      expect(page.commits.length).toBe(settled);
      page.core.list.mockImplementation(async () => page.core.now);
      await page.become({});
      await unlocked();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('ends dialog and code with another person who is confirmed only between two renders', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      page.core.change.mockResolvedValueOnce({ connection: bridge, key: KEY });
      await choose(page, BRIDGE, 'Replace key');
      await send(page, 'Replace key');
      await screen.findByText('Connection key (shown once)');
      await unlocked();
      await press(page, 'Add connection');
      const [identity] = page.queryClient
        .getQueryCache()
        .findAll({ queryKey: ['account', 'session-user'] });
      const confirm = (...people: string[]) =>
        settle(() => {
          for (const userId of people)
            page.queryClient.setQueryData(identity!.queryKey, {
              userId,
              kind: 'local',
              name: null,
            });
        });
      await confirm(ME, ME);
      expect(screen.getByRole('dialog')).toBeVisible();
      await confirm(SOMEBODY, ME);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(button(`Actions for ${BRIDGE}`)).toBeVisible();
      expect(document.body.textContent).not.toContain('(shown once)');
    });

    it('sends nothing when another person is confirmed together with the press', async () => {
      const page = setup(listOf({ channels: [{ ...waiting, outside: open.outside }] }));
      page.show();
      await unlocked();
      const [identity] = page.queryClient
        .getQueryCache()
        .findAll({ queryKey: ['account', 'session-user'] });
      act(() => {
        page.queryClient.setQueryData(identity!.queryKey, {
          userId: SOMEBODY,
          kind: 'local',
          name: null,
        });
      });
      // The page has heard of it, but still shows the rows of the person before.
      const pressed = button(`Confirm account: ${ON_BRIDGE}`);
      await settle(() => pressed.click());
      expect(page.core.confirm).not.toHaveBeenCalled();
    });

    it('closes nothing when the list is refused together with the press', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      await choose(page, ON_BRIDGE, 'Close channel');
      const pressed = dialog().getByRole('button', { name: 'Close channel' });
      page.core.list.mockRejectedValueOnce(new ApiCallError(403, 'No'));
      // The press comes with the refusal, before React has rendered it.
      const isThere = vi.fn();
      page.queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'error') return;
        isThere(pressed.isConnected);
        pressed.click();
      });
      await page.become({});
      expect(isThere).toHaveBeenCalledExactlyOnceWith(true);
      expect(await screen.findByText('Access denied')).toBeVisible();
      expect(page.core.close).not.toHaveBeenCalled();
    });

    it('refuses a list that holds a personal connection of another person', async () => {
      const foreign: Connection = { ...bridge, owner: { kind: 'user', id: SOMEBODY } };
      setup(listOf({ connections: [foreign] })).show();
      expect(await screen.findByText('Access denied')).toBeVisible();
    });
  });

  describe('a dialog', () => {
    it('holds only what the person entered and sends the current rest', async () => {
      const page = setup(listOf());
      page.show();
      await choose(page, BRIDGE, 'Edit settings');
      const name = dialog().getByLabelText('Name');
      await page.user.clear(name);
      await page.user.type(name, 'Mine');
      await page.become({ connections: [{ ...bridge, lastRequestAt: T2, problem: 'Note' }] });
      expect(dialog().queryByText(/This changed/)).toBeNull();

      await page.become({ connections: [{ ...bridge, name: 'Theirs', enabled: false }] });
      expect(dialog().getByText(/This changed while you were looking/)).toBeVisible();
      const now = within(dialog().getByRole('region', { name: 'This connection now' }));
      expect(now.getByText('Theirs')).toBeVisible();
      expect(now.getByText('Disabled')).toBeVisible();
      expect(name).toHaveValue('Mine');
      expect(dialog().getByRole('button', { name: 'Save changes' })).toBeDisabled();
      await send(page, 'Keep my draft on newer version');
      await send(page, 'Save changes');
      expect(page.core.change).toHaveBeenCalledWith(
        { id: bridge.id, change: { kind: 'settings', name: 'Mine', settings: {}, enabled: false } },
        expect.anything()
      );
    });

    it('marks selected Workspaces that are no longer visible without showing their IDs', async () => {
      const inside: Channel['inside'] = { kind: 'inbox', workspaces: [LOST_1!, LOST_2!] };
      const page = setup(listOf({ channels: [{ ...open, inside }] }));
      page.show();
      await choose(page, ON_BRIDGE, 'Choose Workspaces');

      const first = dialog().getByRole('switch', {
        name: 'Workspace 1 of 2 that you can no longer see',
      });
      expect(first).toBeChecked();
      expect(
        dialog().getByRole('switch', { name: 'Workspace 2 of 2 that you can no longer see' })
      ).toBeChecked();
      expect(screen.getByRole('dialog')).not.toHaveTextContent(LOST_1!);
      expect(screen.getByRole('dialog')).not.toHaveTextContent(LOST_2!);
      await page.user.click(first);
      expect(
        dialog().getByRole('switch', { name: 'Workspace that you can no longer see' })
      ).toBeChecked();
      await send(page, 'Save Workspaces');
      expect(page.core.update).toHaveBeenCalledWith(
        {
          id: open.id,
          change: { kind: 'inside', inside: { kind: 'inbox', workspaces: [LOST_2] } },
        },
        expect.anything()
      );
    });

    it('shows the current Workspaces beside a changed choice', async () => {
      const inside = (id: string): Channel['inside'] => ({ kind: 'inbox', workspaces: [id] });
      const page = setup(listOf({ channels: [{ ...open, inside: inside(ALPHA!) }] }), [
        [ALPHA!, 'Alpha'],
        [BETA!, 'Beta'],
      ]);
      page.show();
      await choose(page, ON_BRIDGE, 'Choose Workspaces');
      await page.user.click(dialog().getByRole('switch', { name: `Beta (${BETA})` }));
      await page.become({ channels: [{ ...open, inside: { kind: 'inbox', workspaces: null } }] });
      expect(dialog().getByText('Inbox · All your Workspaces')).toBeVisible();
      await send(page, 'Keep my draft on newer version');
      await send(page, 'Save Workspaces');
      expect(page.core.update).toHaveBeenCalledWith(
        {
          id: open.id,
          change: { kind: 'inside', inside: { kind: 'inbox', workspaces: [ALPHA, BETA] } },
        },
        expect.anything()
      );
    });

    it('sends nothing on facts that are gone, and gives the focus back', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      await choose(page, ON_BRIDGE, 'Close channel');
      await send(page, 'Cancel');
      await waitFor(() => expect(button(`Actions for ${ON_BRIDGE}`)).toHaveFocus());

      await choose(page, ON_BRIDGE, 'Close channel');
      // Closing rests on neither the readiness nor the account of the connection.
      await page.become({ connections: [{ ...bridge, ready: false, account: 'other' }] });
      expect(dialog().getByRole('button', { name: 'Close channel' })).toBeEnabled();
      await page.become({ channels: [] });
      expect(dialog().getByText(/no longer available/)).toBeVisible();
      expect(dialog().queryByRole('button', { name: 'Close channel' })).toBeNull();
      await send(page, 'Cancel');
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
      expect(page.core.close).not.toHaveBeenCalled();
    });

    it('sends nothing when a contradicting list arrives together with the press', async () => {
      const page = setup(listOf({ channels: [open] }));
      page.show();
      await choose(page, ON_BRIDGE, 'Close channel');
      const submit = dialog().getByRole('button', { name: 'Close channel' });
      const [query] = page.queryClient
        .getQueryCache()
        .findAll({ queryKey: ['settings', 'my-channels'] });
      act(() => {
        page.queryClient.setQueryData(
          query!.queryKey,
          listOf({ channels: [{ ...open, since: T2 }] })
        );
        submit.click();
      });
      expect(await dialog().findByText(/This changed while you were looking/)).toBeVisible();
      expect(page.core.close).not.toHaveBeenCalled();
      await send(page, 'Review again');
      await send(page, 'Close channel');
      expect(page.core.close).toHaveBeenCalledOnce();
    });

    it('is not sent when it was cancelled just before the press', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      await press(page, 'Open channel');
      const [cancel, submit] = ['Cancel', 'Start confirmation'].map((name) =>
        dialog().getByRole('button', { name })
      );
      await settle(() => {
        cancel!.click();
        submit!.click();
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(page.core.open).not.toHaveBeenCalled();
    });

    it('is sent once when it is pressed twice, and not when the list ends with the press', async () => {
      const page = setup(listOf());
      page.show();
      await unlocked();
      await press(page, 'Open channel');
      const submit = () => dialog().getByRole('button', { name: 'Start confirmation' });
      const pressed = submit();
      const newer = deferred<ChannelList>();
      page.core.list.mockImplementationOnce(() => newer.promise);
      await settle(() => {
        void page.queryClient.invalidateQueries({ queryKey: ['settings', 'my-channels'] });
        pressed.click();
      });
      expect(page.core.open).not.toHaveBeenCalled();
      await settle(() => newer.resolve(listOf()));
      await waitFor(() => expect(submit()).toBeEnabled());
      const again = submit();
      await settle(() => {
        again.click();
        again.click();
      });
      expect(page.core.open).toHaveBeenCalledOnce();
    });

    it('stays after a refusal, without the code that was typed', async () => {
      const row: Channel = { ...waiting, connection: mailer.id, outside: open.outside };
      const page = setup(listOf({ connections: [mailer], channels: [row] }));
      page.show();
      const answer = deferred<unknown>();
      page.core.confirm.mockImplementationOnce(() => answer.promise);
      await page.user.click(
        await screen.findByRole('button', { name: /^Enter confirmation code/ })
      );
      await page.user.type(dialog().getByLabelText('Confirmation code'), TYPED);
      await send(page, 'Confirm code');
      expect(page.core.confirm).toHaveBeenCalledWith(
        { id: row.id, answer: TYPED },
        expect.anything()
      );
      expect(dialog().getByLabelText('Confirmation code')).toHaveValue('');
      expect(dialog().getByText(/Sending your change/)).toBeVisible();
      const refusal = await coreFailure(
        400,
        'invalid_request',
        'This confirmation is not right, or its time is over.'
      );
      await settle(() => answer.reject(refusal));
      expect(
        await dialog().findByText(
          "This code wasn't accepted. Check the latest code you received and enter it again."
        )
      ).toBeVisible();
      expect(document.body).not.toHaveTextContent(TYPED);
      expect(dialog().getByLabelText('Confirmation code')).toHaveValue('');
      expect(page.queryClient.getMutationCache().getAll()).toEqual([]);

      // A code that was typed for an earlier start does not go into the next one.
      await waitFor(() => expect(dialog().getByLabelText('Confirmation code')).toBeEnabled());
      await page.user.type(dialog().getByLabelText('Confirmation code'), TYPED);
      await page.become({ channels: [{ ...row, since: T2 }] });
      await page.become({ channels: [row] });
      expect(dialog().getByLabelText('Confirmation code')).toHaveValue('');
      await page.become({ channels: [{ ...row, expiresAt: null }] });
      expect(dialog().getByText(/no longer available/)).toBeVisible();
      await page.become({ channels: [row] });
      await page.user.type(dialog().getByLabelText('Confirmation code'), TYPED);
      await send(page, 'Confirm code');
      expect(await screen.findByText('Confirmed. The channel is open.')).toBeVisible();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(page.queryClient.getMutationCache().getAll()).toEqual([]);
    });

    it('says whom the end of a shared connection affects', async () => {
      const shared: Connection = { ...bridge, owner: { kind: 'server' } };
      const page = setup(listOf({ connections: [shared] }));
      page.show();
      for (const action of ['Remove connection', 'Declare account change']) {
        await choose(page, BRIDGE, action);
        expect(dialog().getByText(/channels of other people.*not listed here/)).toBeVisible();
        expect(dialog().getByText('You have no channel on it yourself.')).toBeVisible();
        await send(page, 'Cancel');
      }
      await page.become({ connections: [bridge], channels: [open] });
      await choose(page, BRIDGE, 'Remove connection');
      expect(dialog().queryByText(/other people/)).toBeNull();
      expect(
        dialog().getByRole('list', { name: 'Your channels on this connection' })
      ).toHaveTextContent('dm:42');
    });
  });

  describe('what looks alike', () => {
    it('is numbered outside the free name, in every control and decision', async () => {
      const connections = [
        bridge,
        { ...bridge, id: 'conn-2', name: ' bri\u200Bdge ' },
        { ...bridge, id: 'conn-3', name: '1 of 2 with this name Bridge' },
        { ...bridge, id: 'conn-4', name: 'Bridge (1 of 2 with this name)' },
      ];
      const covered: Channel['inside'] = {
        kind: 'inbox',
        workspaces: [ALPHA!, BETA!, LOST_1!, LOST_2!],
      };
      const page = setup(
        listOf({
          connections,
          channels: [
            { ...open, inside: covered },
            { ...open, id: 'channel-2', inside: covered },
          ],
        }),
        [
          [ALPHA!, 'Team'],
          [BETA!, 'team'],
        ]
      );
      page.show();
      await screen.findAllByText('dm:42');
      const names = screen.getAllByRole('button').map((item) => item.getAttribute('aria-label'));
      const rows = names.filter((name) => name?.startsWith('Actions for'));
      expect(new Set(rows).size).toBe(6);
      const row = 'channel 2 of 2 on connection 1 of 2 named Bridge';
      await choose(page, row, 'Close channel');
      const now = within(dialog().getByRole('region', { name: 'This channel now' }));
      expect(now.getByText('Channel 2 of 2')).toBeVisible();
      expect(now.getByText('connection 1 of 2 named Bridge')).toBeInTheDocument();
      const covers = now
        .getAllByRole('listitem')
        .map((item) => (item.querySelector('.sr-only') ?? item).textContent);
      expect(covers).toEqual([
        'Workspace 1 of 2 named Team',
        'Workspace 2 of 2 named team',
        'Workspace 1 of 2 that you can no longer see',
        'Workspace 2 of 2 that you can no longer see',
      ]);
      await send(page, 'Cancel');

      await press(page, 'Open channel');
      const radios = dialog().getAllByRole('radio', { name: /^connection/ });
      expect(radios.map((radio) => radio.getAttribute('aria-label'))).toEqual([
        'connection 1 of 2 named Bridge',
        'connection 2 of 2 named  bri\u200Bdge ',
        'connection named 1 of 2 with this name Bridge',
        'connection named Bridge (1 of 2 with this name)',
      ]);
      await page.user.click(dialog().getByRole('radio', { name: 'Selected Workspaces only' }));
      expect(dialog().getByRole('switch', { name: `Team (${ALPHA})` })).toBeVisible();
      expect(dialog().getByRole('switch', { name: `team (${BETA})` })).toBeVisible();
    });

    it('is not offered as the owner of a connection before its name is known', async () => {
      const owners = [ALPHA!, BETA!, LOST_1!, LOST_2!].map((id) => ({
        kind: 'workspace' as const,
        id,
      }));
      const page = setup(listOf({ connectionOwners: owners }), [
        [ALPHA!, 'Team'],
        [BETA!, 'team'],
      ]);
      page.show();
      await unlocked();
      await press(page, 'Add connection');
      const offered = within(
        dialog().getByRole('radiogroup', { name: 'Who manages this connection' })
      );
      expect(offered.getByRole('radio', { name: `Team (${ALPHA})` })).toBeVisible();
      expect(offered.getByRole('radio', { name: `team (${BETA})` })).toBeVisible();
      // The two owners without a known name are not there, and the dialog does not tell their ids.
      expect(offered.getAllByRole('radio')).toHaveLength(2);
      for (const id of [LOST_1!, LOST_2!])
        expect(screen.getByRole('dialog')).not.toHaveTextContent(id);
      expect(dialog().getByText(/A new Workspace is not shown yet/)).toBeVisible();
      await send(page, 'Cancel');
      await page.become({ connectionOwners: owners.slice(2) });
      expect(button('Add connection')).toBeDisabled();
    });

    it('is spelled out character by character, and the exact pair is confirmed', async () => {
      const pairs = [
        { sender: '\u00e9e\u0301\u00e9', place: ' room  1' },
        { sender: '\u00e9\u00e9e\u0301', place: 'room 1' },
      ];
      const page = setup(
        listOf({
          channels: pairs.map((outside, at) => ({ ...waiting, id: `channel-${at}`, outside })),
        })
      );
      page.show();
      expect(await screen.findByText('U+00E9 e U+0301 U+00E9')).toBeVisible();
      expect(screen.getByText('U+00E9 U+00E9 e U+0301')).toBeVisible();
      expect(screen.getByText('space r o o m space space 1')).toBeVisible();
      expect(screen.queryByText('r o o m space 1')).toBeNull();
      await press(page, /^Confirm account: channel 1 of 2/);
      expect(page.core.confirm).toHaveBeenCalledWith(
        { id: 'channel-0', answer: pairs[0] },
        expect.anything()
      );
    });

    it('sends a destination exactly as it stands in the field, or not at all', async () => {
      const page = setup(listOf({ connections: [mailer] }));
      page.show();
      await unlocked();
      await press(page, 'Open channel');
      const field = dialog().getByLabelText('Destination address');
      await page.user.type(field, ' a@b.c');
      expect(dialog().getByText(/Remove the space at the start or the end/)).toBeVisible();
      expect(field).toHaveValue(' a@b.c');
      expect(dialog().getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
      await page.user.clear(field);
      await page.user.type(field, 'a@b.c');
      await send(page, 'Start confirmation');
      expect(page.core.open).toHaveBeenCalledWith(
        {
          connection: mailer.id,
          inside: { kind: 'inbox', workspaces: null },
          place: 'a@b.c',
        },
        expect.anything()
      );
    });
  });

  it('offers the answer that the connection takes, and none that Core would refuse', async () => {
    const candidate = { ...waiting, outside: open.outside };
    const page = setup(listOf({ channels: [candidate] }));
    page.show();
    expect(await screen.findByRole('button', { name: /^Confirm account/ })).toBeEnabled();
    const answers = () =>
      screen
        .queryAllByRole('button', { name: /^(Confirm account|Enter confirmation|Start again)/ })
        .map((item) => item.textContent);
    await page.become({ connections: [{ ...bridge, input: false }] });
    expect(answers()).toEqual(['Enter confirmation code']);
    // Nobody knows yet whether the program has taken the message.
    expect(screen.getByText(/Enter it here once it arrives/)).toBeVisible();
    expect(document.body.textContent).not.toMatch(/\bsent\b/);
    await page.become({ connections: [{ ...bridge, input: null }] });
    expect(answers()).toEqual([]);
    await page.become({ connections: [bridge], channels: [{ ...candidate, expiresAt: null }] });
    expect(answers()).toEqual(['Start again']);
  });

  it('sends nothing offline, closing included, and nothing later by itself', async () => {
    const page = setup(listOf({ channels: [open] }));
    page.show();
    await choose(page, ON_BRIDGE, 'Close channel');
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    // The press comes before the page has heard of it.
    await send(page, 'Close channel');
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(dialog().getByText(/You are offline/)).toBeVisible();
    expect(dialog().getByRole('button', { name: 'Close channel' })).toBeDisabled();
    online.mockReturnValue(true);
    await act(async () => void window.dispatchEvent(new Event('online')));
    await waitFor(() =>
      expect(dialog().getByRole('button', { name: 'Close channel' })).toBeEnabled()
    );
    expect(page.core.close).not.toHaveBeenCalled();
    await send(page, 'Close channel');
    expect(page.core.close).toHaveBeenCalledOnce();
  });

  describe('desktop agent pairs', () => {
    const activeMembers = (workspaceId: string): WorkspaceMemberList['items'] => [
      {
        workspaceId,
        userId: ME,
        status: 'active',
        isOwner: true,
        invitationId: null,
        joinedAt: T1,
        removedAt: null,
        revision: 1,
        createdAt: T1,
        updatedAt: T1,
      },
      {
        workspaceId,
        userId: SOMEBODY,
        status: 'active',
        isOwner: false,
        invitationId: null,
        joinedAt: T1,
        removedAt: null,
        revision: 1,
        createdAt: T1,
        updatedAt: T1,
      },
    ];

    it('proposes a pair with a typed send limit (no preset), shows no second Channels list, and rejects invalid limits', async () => {
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
        members: { [ALPHA!]: activeMembers(ALPHA!) },
      });
      page.show();
      await unlocked();

      expect(screen.getAllByRole('heading', { name: 'Channels' })).toHaveLength(1);
      await press(page, 'Connect two desktop agents');

      // Limit starts empty (no preset) and submit stays disabled until valid choices are entered.
      const limitField = dialog().getByLabelText('Total sends before renewal');
      expect(limitField).toHaveValue('');
      expect(dialog().getByRole('button', { name: 'Propose pair' })).toBeDisabled();

      await page.user.click(await dialog().findByRole('radio', { name: SOMEBODY }));
      await page.user.type(limitField, '0');
      expect(dialog().getByText(/Enter a whole number of at least 1/)).toBeVisible();
      expect(dialog().getByRole('button', { name: 'Propose pair' })).toBeDisabled();

      expect(
        dialog().getByText(/OpenKit keeps a record that a message was sent, without its text\./)
      ).toBeVisible();
      await page.user.clear(limitField);
      await page.user.type(limitField, '2');
      await send(page, 'Propose pair');

      expect(page.core.pairPropose).toHaveBeenCalledWith(
        {
          workspaceId: ALPHA,
          grantId: MY_GRANT,
          peerUserId: SOMEBODY,
          sendLimit: 2,
        },
        expect.anything()
      );
    });

    it('leads a member with no connected desktop agent to Credentials and keeps propose/accept disabled', async () => {
      const incoming: DesktopOffer = {
        ...pendingOffer,
        owner: SOMEBODY,
        first: { user: SOMEBODY, grant: PEER_GRANT },
        peerUser: ME,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
        credentials: { items: [], canManageServerCredentials: false },
        members: { [ALPHA!]: activeMembers(ALPHA!) },
      });
      page.show();

      expect(
        await screen.findByText(/You do not have a desktop agent connected yet/)
      ).toBeVisible();
      const rowLink = screen.getByRole('link', { name: 'Open Credentials' });
      expect(rowLink).toHaveAttribute('href', '/settings/access-tokens');

      await press(page, /^Accept pair:/);
      expect(dialog().getByText(/You do not have a desktop agent connected yet/)).toBeVisible();
      expect(dialog().getByRole('link', { name: 'Open Credentials' })).toHaveAttribute(
        'href',
        '/settings/access-tokens'
      );
      expect(dialog().getByRole('button', { name: 'Accept pair' })).toBeDisabled();
      await send(page, 'Cancel');

      // A grant that covers only Beta still explains the Workspace mismatch and points to Credentials.
      page.core.credentials.mockResolvedValue({
        items: [accessTokenItem(MY_OTHER_GRANT, ME, 'workspace', [BETA!])],
        canManageServerCredentials: false,
      });
      await press(page, 'Refresh');
      expect(
        await screen.findByText(/None of your connected desktop agents covers this Workspace/)
      ).toBeVisible();
    });

    it('accepts an incoming offer with exact terms, and never sends when the offer changes while open', async () => {
      const incoming: DesktopOffer = {
        ...pendingOffer,
        owner: SOMEBODY,
        first: { user: SOMEBODY, grant: PEER_GRANT },
        peerUser: ME,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'user', [])],
          canManageServerCredentials: false,
        },
      });
      page.show();
      await unlocked();
      await press(page, /^Accept pair:/);
      expect(dialog().getByText(new RegExp(SOMEBODY))).toBeVisible();
      expect(dialog().getByText(new RegExp(PEER_GRANT))).toBeVisible();
      expect(dialog().getByText(/Total sends before renewal: 2\./)).toBeVisible();

      // If Core changes the offer limit while the dialog is open, submission freezes until reviewed again.
      await page.become({ offers: [{ ...incoming, sendLimit: 9, binding: 'bind-2' }] });
      expect(dialog().getByText(/This changed while you were looking/)).toBeVisible();
      expect(dialog().getByRole('button', { name: 'Accept pair' })).toBeDisabled();
      expect(page.core.pairAccept).not.toHaveBeenCalled();

      await send(page, 'Review again');
      await send(page, 'Accept pair');
      expect(page.core.pairAccept).toHaveBeenCalledWith(
        {
          id: incoming.id,
          binding: 'bind-2',
          workspaceId: ALPHA,
          ownerUserId: SOMEBODY,
          ownerGrantId: PEER_GRANT,
          grantId: MY_GRANT,
          sendLimit: 9,
        },
        expect.anything()
      );
    });

    it('handles a lost reply at confirm as outcome not known without creating a second confirmation', async () => {
      const confirmAnswer = deferred<unknown>();
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [acceptedOffer] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      page.core.pairConfirm.mockImplementationOnce(() => confirmAnswer.promise);
      page.show();
      await unlocked();

      await press(page, /^Confirm this pair:/);
      expect(dialog().getByText(new RegExp(MY_GRANT))).toBeVisible();
      expect(dialog().getByText(new RegExp(PEER_GRANT))).toBeVisible();
      await send(page, 'Confirm this pair');
      expect(page.core.pairConfirm).toHaveBeenCalledTimes(1);

      // Simulate Core having committed the pair while the HTTP reply is dropped on the network.
      page.core.nowPairs = { pairs: [openPair], offers: [] };
      const freshRead = deferred<PairList>();
      page.core.pairList.mockImplementationOnce(() => freshRead.promise);

      await act(async () => {
        confirmAnswer.reject(new TypeError('Failed to fetch'));
      });

      expect(await screen.findByText(unknownOutcome.confirmPair)).toBeVisible();
      await act(async () => {
        freshRead.resolve({ pairs: [openPair], offers: [] });
      });

      expect(await screen.findByText('Sends remaining: 2 of 2.')).toBeVisible();
      expect(button('Connect two desktop agents')).toBeEnabled();
      const before = page.core.pairList.mock.calls.length;
      await lookAgain(page.user);
      expect(await screen.findByText('Pair status: Open.')).toBeVisible();
      expect(page.core.pairList.mock.calls.length).toBeGreaterThan(before);
      expect(screen.getByText(unknownOutcome.confirmPair)).toBeVisible();
      expect(screen.queryByRole('button', { name: /^Confirm this pair:/ })).toBeNull();
      expect(page.core.pairConfirm).toHaveBeenCalledTimes(1);
    });

    it('shows Core usage, uncertain delivery as not known, owner-only renewal/resume, and close', async () => {
      const exhaustedUncertain: DesktopPair = {
        ...openPair,
        used: 2,
        remaining: 0,
        uncertain: 1,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [exhaustedUncertain], offers: [] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      const { container } = page.show();

      expect(await screen.findByText('Sends remaining: 0 of 2.')).toBeVisible();
      expect(
        screen.getByText(
          /The agents have used all the sends\. Both members must confirm a new limit to continue\. Collecting pending messages is still allowed\./
        )
      ).toBeVisible();
      expect(
        screen.getByText(
          /Delivery outcome is not known for 1 message\. OpenKit will not show the text again\./
        )
      ).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();

      // Owner can propose renewal with a newly typed limit (no preset).
      await press(page, /^Renew limit:/);
      const limitField = dialog().getByLabelText('Total sends before renewal');
      expect(limitField).toHaveValue('');
      await page.user.type(limitField, '5');
      await send(page, 'Propose new limit');
      expect(page.core.pairPropose).toHaveBeenCalledWith(
        {
          workspaceId: ALPHA,
          grantId: MY_GRANT,
          peerUserId: SOMEBODY,
          sendLimit: 5,
          replacesId: exhaustedUncertain.id,
          replacesBinding: exhaustedUncertain.binding,
        },
        expect.anything()
      );

      // Pause and close the pair.
      await unlocked();
      const rowLabel = `desktop pair with ${SOMEBODY} in Workspace named Alpha`;
      await choose(page, rowLabel, 'Pause');
      expect(page.core.pairUpdate).toHaveBeenCalledWith(
        {
          id: exhaustedUncertain.id,
          binding: exhaustedUncertain.binding,
          change: { kind: 'pause' },
        },
        expect.anything()
      );

      await page.become({
        pairs: [{ ...exhaustedUncertain, state: 'paused', pausedBy: 'you' }],
      });
      expect(screen.queryByText(/Collecting pending messages is still allowed\./)).toBeNull();
      await choose(page, rowLabel, 'Close this pair');
      expect(
        dialog().getByText(
          'Closing removes all remaining text, including messages whose delivery is unknown.'
        )
      ).toBeVisible();
      await send(page, 'Close this pair');
      expect(page.core.pairClose).toHaveBeenCalledWith(
        { id: exhaustedUncertain.id, binding: exhaustedUncertain.binding },
        expect.anything()
      );
    });

    it('cancels a replacement offer by exact offerBinding without closing the active pair', async () => {
      const replacementOffer: DesktopOffer = {
        ...pendingOffer,
        id: openPair.id,
        binding: 'bind-renewal',
        sendLimit: 4,
        replacesId: openPair.id,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [openPair], offers: [replacementOffer] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      page.show();
      await unlocked();

      await press(page, /^Cancel proposal:/);
      expect(
        dialog().getByText(
          'Cancelling this renewal proposal ends the proposal only. The existing pair is unchanged.'
        )
      ).toBeVisible();
      await send(page, 'Cancel proposal');
      expect(page.core.pairClose).toHaveBeenCalledWith(
        { id: openPair.id, offerBinding: 'bind-renewal' },
        expect.anything()
      );
    });

    it('enforces dual-hold pausedBy rules, blocks renewal while paused, and separates Restore access from Resume', async () => {
      const rowLabel = `desktop pair with ${SOMEBODY} in Workspace named Alpha`;
      const peerPaused: DesktopPair = {
        ...openPair,
        state: 'paused',
        pausedBy: 'peer',
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [peerPaused], offers: [] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      page.show();
      await unlocked();

      // Paused by peer: can add own Pause or Close, cannot Resume, Restore access, or Renew.
      expect(
        screen.getByText(/Paused by the other member\. Only they can lift their pause\./)
      ).toBeVisible();
      expect(
        screen.getByText(
          /Sending, collecting messages, and changes are stopped while paused\. Each member who paused it must resume it before either end or the send limit can change\./
        )
      ).toBeVisible();
      await page.user.click(button(`Actions for ${rowLabel}`));
      expect(screen.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
      expect(screen.queryByRole('menuitem', { name: 'Resume' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Restore access' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Renew limit' })).toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Close this pair' })).toBeVisible();
      await page.user.keyboard('{Escape}');

      // Paused by both: can Resume own hold or Close, cannot Pause again or Renew.
      await page.become({
        pairs: [{ ...openPair, state: 'paused', pausedBy: 'both' }],
      });
      expect(
        screen.getByText(
          /Paused by both you and the other member\. Each member can lift only their own pause\./
        )
      ).toBeVisible();
      await page.user.click(button(`Actions for ${rowLabel}`));
      expect(screen.queryByRole('menuitem', { name: 'Pause' })).toBeNull();
      expect(screen.getByRole('menuitem', { name: 'Resume' })).toBeVisible();
      expect(screen.queryByRole('menuitem', { name: 'Renew limit' })).toBeNull();
      await page.user.keyboard('{Escape}');

      // Owner with no member holds (`neither`) and a revoked-Token problem gets explicit Restore access (not Resume).
      await page.become({
        pairs: [
          {
            ...openPair,
            state: 'paused',
            pausedBy: 'neither',
            problem:
              'Access for this pair was ended. Use Restore access to restore it without changing active pauses or the remaining send limit.',
          },
        ],
      });
      expect(
        screen.queryByText(/Sending, collecting messages, and changes are stopped while paused/)
      ).toBeNull();
      await page.user.click(button(`Actions for ${rowLabel}`));
      expect(screen.queryByRole('menuitem', { name: 'Resume' })).toBeNull();
      await page.user.click(screen.getByRole('menuitem', { name: 'Restore access' }));
      expect(
        dialog().getByText(
          'Restores access for this pair without changing active pauses or the remaining send limit.'
        )
      ).toBeVisible();
      await send(page, 'Restore access');
      expect(page.core.pairUpdate).toHaveBeenCalledWith(
        {
          id: openPair.id,
          binding: openPair.binding,
          change: { kind: 'restore-authority' },
        },
        expect.anything()
      );
    });

    it('surfaces 409 channel_messages_pending counts on renewal confirm and guides Close and set up again with explicit text-loss confirmation', async () => {
      const renewalAccepted: DesktopOffer = {
        ...acceptedOffer,
        id: openPair.id,
        binding: 'bind-renewal',
        sendLimit: 4,
        replacesId: openPair.id,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [openPair], offers: [renewalAccepted] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
        members: { [ALPHA!]: activeMembers(ALPHA!) },
      });
      page.core.pairConfirm.mockRejectedValueOnce(
        await coreFailure(409, 'channel_messages_pending', 'Pending messages block renewal.', {
          uncollected: 2,
          unknown: 1,
        })
      );
      page.show();
      await unlocked();

      await press(page, /^Confirm this pair:/);
      await send(page, 'Confirm this pair');

      expect(
        await dialog().findByText(
          'Messages not collected: 2. Deliveries with unknown outcomes: 1. Collect and acknowledge the messages, or close this pair and set it up again.'
        )
      ).toBeVisible();

      await send(page, 'Close and set up again');
      expect(
        dialog().getByText(
          'Closing removes all remaining text, including messages whose delivery is unknown.'
        )
      ).toBeVisible();
      expect(page.core.pairClose).not.toHaveBeenCalled();

      // Confirm deliberate closure -> advances to prefilled Propose dialog (both people must confirm again).
      page.core.nowPairs = { pairs: [], offers: [] };
      await send(page, 'Close this pair');
      expect(page.core.pairClose).toHaveBeenCalledWith(
        { id: openPair.id, binding: openPair.binding },
        expect.anything()
      );

      expect(await dialog().findByText('Set up again from previous pair')).toBeVisible();
      expect(dialog().getByText(new RegExp(PEER_GRANT))).toBeVisible();
      expect(dialog().getByLabelText('Total sends before renewal')).toHaveValue('4');
      await waitFor(() =>
        expect(dialog().getByRole('button', { name: 'Propose pair' })).toBeEnabled()
      );
      await send(page, 'Propose pair');
      expect(page.core.pairPropose).toHaveBeenCalledWith(
        {
          workspaceId: ALPHA,
          grantId: MY_GRANT,
          peerUserId: SOMEBODY,
          sendLimit: 4,
        },
        expect.anything()
      );
    });

    it('keeps archived Workspace close refusal in the dialog and surfaces 503 channel_text_removal_unknown wording', async () => {
      const rowLabel = `desktop pair with ${SOMEBODY} in Workspace named Alpha`;
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [openPair], offers: [] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      page.core.pairClose
        .mockRejectedValueOnce(
          await coreFailure(
            409,
            'channel_text_archived',
            'This Workspace is archived and still holds message text. Open the Workspace again, then close the pair.'
          )
        )
        .mockRejectedValueOnce(
          await coreFailure(
            503,
            'channel_text_removal_unknown',
            'It is not known whether all remaining message text was removed.'
          )
        );
      page.show();
      await unlocked();

      await choose(page, rowLabel, 'Close this pair');
      await send(page, 'Close this pair');
      expect(
        await dialog().findByText(
          'This Workspace is archived and still holds message text. Open the Workspace again, then close the pair.'
        )
      ).toBeVisible();

      await send(page, 'Close this pair');
      await screen.findByText(unknownOutcome.closePair);
      expect(
        screen.getByText('The pair is closed. Some of its message text may still be stored.')
      ).toBeVisible();
      await press(page, `Actions for ${rowLabel}`);
      expect(await screen.findByRole('menuitem', { name: 'Close this pair' })).toHaveAttribute(
        'aria-disabled',
        'true'
      );
      await page.user.keyboard('{Escape}');
      expect(page.core.pairClose).toHaveBeenCalledTimes(2);
      await leaveChange(page.user);
      expect(page.core.pairClose).toHaveBeenCalledTimes(2);
    });

    it('preselects the first eligible desktop agent that arrives while accepting a pair', async () => {
      const incoming: DesktopOffer = {
        ...pendingOffer,
        owner: SOMEBODY,
        first: { user: SOMEBODY, grant: PEER_GRANT },
        peerUser: ME,
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
      });
      page.show();
      await screen.findByText(/You do not have a desktop agent connected yet/);

      const refresh = deferred<CredentialList>();
      page.core.credentials.mockImplementationOnce(() => refresh.promise);
      await press(page, 'Refresh');
      await press(page, /^Accept pair:/);
      const accept = dialog().getByRole('button', { name: 'Accept pair' });
      expect(accept).toBeDisabled();

      await act(async () => {
        refresh.resolve({
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        });
      });
      const agent = await dialog().findByRole('radio', { name: new RegExp(MY_GRANT) });
      await waitFor(() => expect(agent).toBeChecked());
      expect(accept).toBeEnabled();
      await page.user.click(accept);
      expect(page.core.pairAccept).toHaveBeenCalledWith(
        expect.objectContaining({ id: incoming.id, grantId: MY_GRANT }),
        expect.anything()
      );
    });

    it('pins the reviewed desktop grant across credential refreshes on accept, propose, and renew (A-COM-39, A-COM-17)', async () => {
      const incoming: DesktopOffer = {
        ...pendingOffer,
        owner: SOMEBODY,
        first: { user: SOMEBODY, grant: PEER_GRANT },
        peerUser: ME,
      };
      const grantAItem = accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!]);
      const grantBItem = accessTokenItem(MY_OTHER_GRANT, ME, 'workspace', [ALPHA!]);
      const viewA = viewOf(
        { ...listOf({ channels: [] }), pairs: [openPair], offers: [incoming] },
        [{ id: ALPHA!, name: 'Alpha' }],
        ME,
        eligibleDesktopGrants([grantAItem], ME)
      );
      const viewB = viewOf(
        { ...listOf({ channels: [] }), pairs: [openPair], offers: [incoming] },
        [{ id: ALPHA!, name: 'Alpha' }],
        ME,
        eligibleDesktopGrants([grantBItem], ME)
      );
      const viewAB = viewOf(
        { ...listOf({ channels: [] }), pairs: [openPair], offers: [incoming] },
        [{ id: ALPHA!, name: 'Alpha' }],
        ME,
        eligibleDesktopGrants([grantAItem, grantBItem], ME)
      );

      // Direct model guard: empty entries never silently submit a refreshed grant; pinned A fails closed on B and keeps A on [A, B].
      const acceptTarget = { kind: 'pair-accept' as const, offer: incoming.id };
      expect(valuesOf(acceptTarget, {}, viewA).grantId).toBe('');
      expect(requestOf(acceptTarget, {}, viewB)).toBeNull();
      const pinnedAccept = initialEntered(acceptTarget, viewA, true);
      expect(pinnedAccept).toEqual({ grantId: MY_GRANT });
      expect(requestOf(acceptTarget, pinnedAccept, viewB)).toBeNull();
      expect(valuesOf(acceptTarget, pinnedAccept, viewB).grantUnavailable).toBe(true);
      expect(requestOf(acceptTarget, pinnedAccept, viewAB)).not.toBeNull();
      expect(requestOf(acceptTarget, { grantId: MY_OTHER_GRANT }, viewB)).not.toBeNull();

      // Mounted pair-accept: swap credentials A -> B right with pressing Accept; nothing sent until B is reviewed and chosen.
      const acceptPage = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
        credentials: { items: [grantAItem], canManageServerCredentials: false },
      });
      const renderedAccept = acceptPage.show();
      await unlocked();
      await press(acceptPage, /^Accept pair:/);
      expect(dialog().getByRole('radio', { name: new RegExp(MY_GRANT) })).toBeChecked();
      const acceptCredKey = ['settings', 'my-channels-credentials', accountGeneration(), ME];
      acceptPage.core.credentials.mockResolvedValue({
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      acceptPage.queryClient.setQueryData(acceptCredKey, {
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      await acceptPage.user.click(dialog().getByRole('button', { name: 'Accept pair' }));
      expect(acceptPage.core.pairAccept).not.toHaveBeenCalled();
      expect(
        await dialog().findByText(
          'Your selected desktop agent is no longer available. Choose an available desktop agent.'
        )
      ).toBeVisible();
      expect(dialog().getByRole('radio', { name: new RegExp(MY_OTHER_GRANT) })).not.toBeChecked();
      await acceptPage.user.click(
        dialog().getByRole('radio', { name: new RegExp(MY_OTHER_GRANT) })
      );
      await send(acceptPage, 'Accept pair');
      expect(acceptPage.core.pairAccept).toHaveBeenCalledWith(
        expect.objectContaining({ grantId: MY_OTHER_GRANT }),
        expect.anything()
      );
      renderedAccept.unmount();

      // Mounted pair-propose: swap credentials A -> B right with pressing Propose pair.
      const proposePage = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        credentials: { items: [grantAItem], canManageServerCredentials: false },
        members: { [ALPHA!]: activeMembers(ALPHA!) },
      });
      const renderedPropose = proposePage.show();
      await unlocked();
      await press(proposePage, 'Connect two desktop agents');
      await proposePage.user.click(await dialog().findByRole('radio', { name: SOMEBODY }));
      await proposePage.user.type(dialog().getByLabelText('Total sends before renewal'), '3');
      const proposeCredKey = ['settings', 'my-channels-credentials', accountGeneration(), ME];
      proposePage.core.credentials.mockResolvedValue({
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      proposePage.queryClient.setQueryData(proposeCredKey, {
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      await proposePage.user.click(dialog().getByRole('button', { name: 'Propose pair' }));
      expect(proposePage.core.pairPropose).not.toHaveBeenCalled();
      await proposePage.user.click(
        await dialog().findByRole('radio', { name: new RegExp(MY_OTHER_GRANT) })
      );
      await send(proposePage, 'Propose pair');
      expect(proposePage.core.pairPropose).toHaveBeenCalledWith(
        expect.objectContaining({ grantId: MY_OTHER_GRANT, sendLimit: 3 }),
        expect.anything()
      );
      renderedPropose.unmount();

      // Mounted pair-renew: swap credentials A -> B right with pressing Propose new limit.
      const renewPage = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [{ ...openPair, remaining: 0, used: 2 }], offers: [] },
        credentials: { items: [grantAItem], canManageServerCredentials: false },
      });
      const renderedRenew = renewPage.show();
      await unlocked();
      await press(renewPage, /^Renew limit:/);
      await renewPage.user.type(dialog().getByLabelText('Total sends before renewal'), '6');
      const renewCredKey = ['settings', 'my-channels-credentials', accountGeneration(), ME];
      renewPage.core.credentials.mockResolvedValue({
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      renewPage.queryClient.setQueryData(renewCredKey, {
        items: [grantBItem],
        canManageServerCredentials: false,
      });
      await renewPage.user.click(dialog().getByRole('button', { name: 'Propose new limit' }));
      expect(renewPage.core.pairPropose).not.toHaveBeenCalled();
      await renewPage.user.click(
        await dialog().findByRole('radio', { name: new RegExp(MY_OTHER_GRANT) })
      );
      await send(renewPage, 'Propose new limit');
      expect(renewPage.core.pairPropose).toHaveBeenCalledWith(
        expect.objectContaining({
          grantId: MY_OTHER_GRANT,
          replacesId: openPair.id,
          replacesBinding: openPair.binding,
          sendLimit: 6,
        }),
        expect.anything()
      );
      renderedRenew.unmount();

      // Explicit selection stays intact when another unrelated grant disappears.
      const keepPage = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [], offers: [incoming] },
        credentials: { items: [grantAItem, grantBItem], canManageServerCredentials: false },
      });
      keepPage.show();
      await unlocked();
      await press(keepPage, /^Accept pair:/);
      await keepPage.user.click(dialog().getByRole('radio', { name: new RegExp(MY_GRANT) }));
      const keepCredKey = ['settings', 'my-channels-credentials', accountGeneration(), ME];
      keepPage.core.credentials.mockResolvedValue({
        items: [grantAItem],
        canManageServerCredentials: false,
      });
      await act(async () => {
        keepPage.queryClient.setQueryData(keepCredKey, {
          items: [grantAItem],
          canManageServerCredentials: false,
        });
      });
      await send(keepPage, 'Accept pair');
      expect(keepPage.core.pairAccept).toHaveBeenCalledWith(
        expect.objectContaining({ grantId: MY_GRANT }),
        expect.anything()
      );
    });

    it('reports truthful pause-lift outcomes and withholds collection notice when access is unavailable (A-COM-18, A-COM-20)', async () => {
      const rowLabel = `desktop pair with ${SOMEBODY} in Workspace named Alpha`;
      const pausedByBoth: DesktopPair = {
        ...openPair,
        state: 'paused',
        pausedBy: 'both',
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [pausedByBoth], offers: [] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
      });
      page.core.pairUpdate
        .mockResolvedValueOnce({ pair: { ...openPair, state: 'paused', pausedBy: 'peer' } })
        .mockResolvedValueOnce({
          pair: {
            ...openPair,
            state: 'paused',
            pausedBy: 'neither',
            remaining: 0,
            used: 2,
            problem:
              'Access for this pair was ended. Use Restore access to restore it without changing active pauses or the remaining send limit.',
          },
        })
        .mockResolvedValueOnce({
          pair: { ...openPair, state: 'open', pausedBy: 'neither', problem: null },
        });
      page.show();
      await unlocked();

      // Lifting own pause from 'both' leaves the peer hold active -> never says 'Pair resumed.'.
      await choose(page, rowLabel, 'Resume');
      expect(
        await screen.findByText(
          'Your pause was lifted. The other member still has this pair paused.'
        )
      ).toBeVisible();
      expect(screen.queryByText('Pair resumed.')).toBeNull();

      // Lifting own pause while access is ended reports that access still needs to be restored.
      await page.become({
        pairs: [
          {
            ...openPair,
            state: 'paused',
            pausedBy: 'you',
            remaining: 0,
            used: 2,
            problem:
              'Access for this pair was ended. Use Restore access to restore it without changing active pauses or the remaining send limit.',
          },
        ],
      });
      expect(screen.queryByText(/Collecting pending messages is still allowed\./)).toBeNull();
      await choose(page, rowLabel, 'Resume');
      expect(
        await screen.findByText(
          'Your pause was lifted. Access still needs to be restored before the pair can be used.'
        )
      ).toBeVisible();
      expect(screen.queryByText('Pair resumed.')).toBeNull();

      // Clearing the last hold on a usable pair still reports 'Pair resumed.'.
      await page.become({
        pairs: [{ ...openPair, state: 'paused', pausedBy: 'you', problem: null }],
      });
      await choose(page, rowLabel, 'Resume');
      expect(await screen.findByText('Pair resumed.')).toBeVisible();
    });

    it('fails closed if Core returns a pair that does not belong to the signed-in person', async () => {
      const otherPeoplesPair: DesktopPair = {
        ...openPair,
        owner: SOMEBODY,
        ends: [
          { user: SOMEBODY, grant: PEER_GRANT },
          { user: THIRD_MEMBER, grant: MY_OTHER_GRANT },
        ],
      };
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [otherPeoplesPair], offers: [] },
      });
      page.show();
      expect(await screen.findByText('Access denied')).toBeVisible();
      expect(screen.queryByText(new RegExp(THIRD_MEMBER))).toBeNull();
    });

    it('displays member names on desktop agent pairs, proposals, and the Other member picker while disambiguating duplicate names', async () => {
      const namedPair: DesktopPair = {
        ...openPair,
        ends: [
          { user: ME, displayName: 'Ada Lovelace', grant: MY_GRANT },
          { user: SOMEBODY, displayName: 'Grace Hopper', grant: PEER_GRANT },
        ],
      };
      const namedOffer: DesktopOffer = {
        ...pendingOffer,
        first: { user: ME, displayName: 'Ada Lovelace', grant: MY_GRANT },
        peerUser: THIRD_MEMBER,
        peerDisplayName: 'Alan Turing',
      };
      const duplicateMembers: WorkspaceMember[] = [
        {
          workspaceId: ALPHA!,
          userId: ME,
          invitationId: null,
          displayName: 'Ada Lovelace',
          status: 'active',
          isOwner: true,
          revision: 1,
          joinedAt: T1,
          createdAt: T1,
          updatedAt: T1,
          removedAt: null,
        },
        {
          workspaceId: ALPHA!,
          userId: SOMEBODY,
          invitationId: null,
          displayName: 'Alex',
          status: 'active',
          isOwner: false,
          revision: 1,
          joinedAt: T1,
          createdAt: T1,
          updatedAt: T1,
          removedAt: null,
        },
        {
          workspaceId: ALPHA!,
          userId: THIRD_MEMBER,
          invitationId: null,
          displayName: 'Alex',
          status: 'active',
          isOwner: false,
          revision: 1,
          joinedAt: T1,
          createdAt: T1,
          updatedAt: T1,
          removedAt: null,
        },
      ];
      const page = setup(listOf({ channels: [] }), [[ALPHA!, 'Alpha']], {
        pairs: { pairs: [namedPair], offers: [namedOffer] },
        credentials: {
          items: [accessTokenItem(MY_GRANT, ME, 'workspace', [ALPHA!])],
          canManageServerCredentials: false,
        },
        members: { [ALPHA!]: duplicateMembers },
      });
      page.show();
      await unlocked();

      expect(await screen.findByText('Grace Hopper')).toBeVisible();
      expect(screen.getByText('Alan Turing')).toBeVisible();
      expect(
        screen.getByRole('button', {
          name: `Actions for desktop pair with Grace Hopper (${SOMEBODY}) in Workspace named Alpha`,
        })
      ).toBeVisible();

      await press(page, 'Connect two desktop agents');
      const otherMemberGroup = await dialog().findByRole('radiogroup', { name: 'Other member' });
      expect(within(otherMemberGroup).getByText('1 of 2 with this name')).toBeVisible();
      expect(within(otherMemberGroup).getByText('2 of 2 with this name')).toBeVisible();
      expect(within(otherMemberGroup).getByText(`(${SOMEBODY})`)).toBeVisible();
      expect(within(otherMemberGroup).getByText(`(${THIRD_MEMBER})`)).toBeVisible();
    });
  });
});
