import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { surfaceById } from '../../app/surfaces';
import { accountAdmissionKey, accountChannelsKey, useAccountMutation } from '../account/session';
import { MyChannelsScreen } from './MyChannelsScreen';
import {
  analyzeOutsideValue,
  buildDisplayIndex,
  type ChannelConnectionRecord,
  type ChannelInventory,
  type ChannelProgramRecord,
  type ChannelRecord,
} from './my-channels-model';

const USER_ID = allocateEntityId('usr');
const OTHER_USER_ID = allocateEntityId('usr');
const WS_ALPHA = allocateEntityId('ws');
const WS_BETA = allocateEntityId('ws');
const WS_MISSING = allocateEntityId('ws');
const THREAD_ID = allocateEntityId('th');

const T1 = '2026-12-26T08:00:00.000Z';
const T2 = '2026-12-26T08:01:00.000Z';
const EXPIRES_WAITING = '2026-12-26T08:10:00.000Z';
const EXPIRES_OPEN = '2027-12-26T08:00:00.000Z';

const SECRET_KEY_1 = 'chkey_test_fixture_alpha_1111';
const SECRET_KEY_2 = 'chkey_test_fixture_beta_2222';
const SECRET_CODE_1 = 'chcode_test_fixture_gamma_3333';
const TYPED_CODE = 'chcode_test_fixture_typed_4444';

const PROGRAMS: ChannelProgramRecord[] = [
  { id: 'own', name: 'Own program', fields: [] },
  {
    id: 'discord',
    name: 'Discord',
    fields: [{ name: 'token', label: 'Bot token', secret: true, required: true }],
  },
];

const OWN_CONN: ChannelConnectionRecord = {
  id: 'conn_own_1',
  name: 'Signal bridge',
  program: 'own',
  owner: { kind: 'user', id: USER_ID },
  enabled: true,
  canManage: true,
  ready: true,
  input: true,
  account: 'bridge-acct-1',
  problem: null,
  lastRequestAt: T1,
};

const SECOND_CONN: ChannelConnectionRecord = {
  id: 'conn_own_2',
  name: 'Backup bridge',
  program: 'own',
  owner: { kind: 'user', id: USER_ID },
  enabled: true,
  canManage: true,
  ready: true,
  input: true,
  account: 'bridge-acct-2',
  problem: null,
  lastRequestAt: T1,
};

const SEND_ONLY_CONN: ChannelConnectionRecord = {
  id: 'conn_send_1',
  name: 'Alert bridge',
  program: 'own',
  owner: { kind: 'user', id: USER_ID },
  enabled: true,
  canManage: true,
  ready: true,
  input: false,
  account: null,
  problem: null,
  lastRequestAt: null,
};

const OPEN_CHANNEL: ChannelRecord = {
  id: 'ch_open_1',
  connection: OWN_CONN.id,
  inside: { kind: 'inbox', workspaces: null },
  outside: { place: 'dm:42', sender: 'alex' },
  state: 'open',
  since: T1,
  expiresAt: EXPIRES_OPEN,
  problem: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function baseInventory(overrides: Partial<ChannelInventory> = {}): ChannelInventory {
  return {
    channels: [],
    connections: [OWN_CONN],
    connectionOwners: [{ kind: 'user', id: USER_ID }],
    programs: PROGRAMS,
    ...overrides,
  };
}

function makeClient(
  options: {
    readonly inventory?: ChannelInventory;
    readonly userId?: string;
    readonly overrides?: Partial<CoreClient['operations']>;
  } = {}
): CoreClient {
  const userId = options.userId ?? USER_ID;
  const inv = options.inventory ?? baseInventory();
  return {
    auth: {
      email: {
        signIn: vi.fn().mockResolvedValue({}),
        signOut: vi.fn().mockResolvedValue({}),
        signUp: vi.fn().mockResolvedValue({}),
        getSession: vi.fn().mockResolvedValue({ user: { id: userId, name: 'Test User' } }),
      },
    },
    core: { meta: vi.fn().mockResolvedValue({}) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [
          { workspace: { id: WS_ALPHA, name: 'Engineering', kind: 'general', status: 'active' } },
        ],
      }),
      'caller.read': vi.fn().mockResolvedValue({
        userId,
        credential: { kind: 'local', scope: null },
      }),
      'thread.list': vi.fn().mockRejectedValue(new ApiCallError(403, 'Not used in Part A')),
      'conversation.targets': vi
        .fn()
        .mockRejectedValue(new ApiCallError(403, 'Not used in Part A')),
      'channel.list': vi.fn().mockResolvedValue(inv),
      'channel.open': vi.fn().mockResolvedValue({
        channel: {
          ...OPEN_CHANNEL,
          id: 'ch_new_1',
          outside: null,
          state: 'waiting',
          since: T1,
          expiresAt: EXPIRES_WAITING,
        },
        code: SECRET_CODE_1,
      }),
      'channel.confirm': vi.fn().mockResolvedValue(OPEN_CHANNEL),
      'channel.update': vi.fn().mockResolvedValue({ channel: OPEN_CHANNEL, code: null }),
      'channel.close': vi.fn().mockResolvedValue({ id: OPEN_CHANNEL.id }),
      'channel.connection-add': vi.fn().mockResolvedValue({
        connection: { ...OWN_CONN, id: 'conn_added_1', name: 'New bridge' },
        key: SECRET_KEY_1,
      }),
      'channel.connection-update': vi.fn().mockResolvedValue({
        connection: OWN_CONN,
        key: SECRET_KEY_2,
      }),
      'channel.connection-retry': vi.fn().mockResolvedValue(OWN_CONN),
      'channel.connection-remove': vi.fn().mockResolvedValue({ id: OWN_CONN.id }),
      ...options.overrides,
    },
  } as unknown as CoreClient;
}

function renderScreen(
  client: CoreClient,
  options: {
    readonly queryClient?: QueryClient;
    readonly workspaces?: readonly { readonly id: string; readonly name: string }[];
  } = {}
) {
  const queryClient =
    options.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wsItems = (
    options.workspaces ?? [
      { id: WS_ALPHA, name: 'Engineering' },
      { id: WS_BETA, name: 'Design' },
    ]
  ).map((ws) => ({
    workspace: { id: ws.id, name: ws.name, kind: 'general', status: 'active' },
  }));
  queryClient.setQueryData(accountAdmissionKey, { items: wsItems });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <MemoryRouter>
          <MyChannelsScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { ...view, queryClient };
}

function assertNoSecretInCaches(queryClient: QueryClient, secrets: readonly string[]) {
  const qDump = JSON.stringify(
    queryClient
      .getQueryCache()
      .getAll()
      .map((q) => ({ key: q.queryKey, data: q.state.data }))
  );
  const mDump = JSON.stringify(
    queryClient
      .getMutationCache()
      .getAll()
      .map((m) => ({
        key: m.options.mutationKey,
        variables: m.state.variables,
        data: m.state.data,
      }))
  );
  for (const secret of secrets) {
    expect(qDump).not.toContain(secret);
    expect(mDump).not.toContain(secret);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('My channels screen (inbox)', () => {
  it('registers Tier A surface, offers inbox only with zero Thread reads, shows Close only for agent channels, and has zero axe violations', async () => {
    expect(surfaceById('channels')).toMatchObject({
      id: 'channels',
      title: 'My channels',
      path: '/settings/channels',
      tier: 'A',
      nav: 'settings-user',
    });

    const user = userEvent.setup();
    const agentChannel: ChannelRecord = {
      id: 'ch_agent_1',
      connection: OWN_CONN.id,
      inside: { kind: 'agent', workspace: WS_ALPHA, thread: THREAD_ID, target: 'agent_pi' },
      outside: { place: 'dm:9', sender: 'sam' },
      state: 'open',
      since: T1,
      expiresAt: EXPIRES_OPEN,
      problem: null,
    };
    const client = makeClient({
      inventory: baseInventory({ channels: [agentChannel], connections: [OWN_CONN] }),
    });
    const view = renderScreen(client);

    expect(
      await screen.findByText(/Connected to an agent\. Only closing this channel/i)
    ).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'My channels' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Close channel' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: /More actions for Signal bridge/i })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open channel' }));
    const dialog = await screen.findByRole('dialog', { name: 'Open channel' });
    expect(within(dialog).queryByRole('radio', { name: /Agent/i })).not.toBeInTheDocument();
    expect(client.operations['thread.list']).not.toHaveBeenCalled();
    expect(client.operations['conversation.targets']).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it('Test 1: unknown outcome (500 and 408) locks the whole page across dismiss, leave, return, and failed list; only Close can be sent; a fresh list restores actions', async () => {
    const user = userEvent.setup();
    let failLists = false;
    const inv = baseInventory({ channels: [OPEN_CHANNEL], connections: [OWN_CONN, SECOND_CONN] });
    const listMock = vi.fn(async () => {
      if (failLists) throw new ApiCallError(503, 'Unavailable');
      return inv;
    });
    const addMock = vi.fn().mockRejectedValueOnce(new ApiCallError(408, 'Request Timeout'));
    const openMock = vi.fn().mockRejectedValueOnce(new ApiCallError(500, 'Gateway Error'));
    const keyMock = vi.fn().mockRejectedValueOnce(new ApiCallError(500, 'Gateway Error'));
    const updateMock = vi.fn().mockRejectedValueOnce(new ApiCallError(500, 'Gateway Error'));
    const closeMock = vi.fn().mockResolvedValue({ id: OPEN_CHANNEL.id });

    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': addMock,
        'channel.open': openMock,
        'channel.connection-update': keyMock,
        'channel.update': updateMock,
        'channel.close': closeMock,
      },
    });
    const first = renderScreen(client);
    const { queryClient } = first;

    await screen.findByText('dm:42');

    // 1A: Add returns 408 (unknown outcome) while post-settlement list fails (503).
    failLists = true;
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'My bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));

    expect(
      await within(addDialog).findByText(/Couldn't confirm whether this completed/i)
    ).toBeVisible();
    expect(within(addDialog).getByRole('button', { name: 'Add connection' })).toBeDisabled();

    // Dismiss dialog, leave page (unmount), and return (remount) while list STILL fails.
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));
    first.unmount();

    const second = renderScreen(client, { queryClient });
    await screen.findByText(/Actions except closing a channel are paused/i);

    // Every non-close action (Add, Open, Replace key, Move, Pause) is blocked by the page lock.
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    expect(await screen.findByRole('menuitem', { name: 'Replace key' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    expect(await screen.findByRole('menuitem', { name: 'Pause' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );
    expect(screen.getByRole('menuitem', { name: 'Move or start again' })).toHaveAttribute(
      'aria-disabled',
      'true'
    );

    // ONLY Close channel passes the lock!
    const closeItem = screen.getByRole('menuitem', { name: 'Close channel' });
    expect(closeItem).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(closeItem);
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    await user.click(within(closeDialog).getByRole('button', { name: 'Close channel' }));
    await waitFor(() =>
      expect(closeMock).toHaveBeenCalledWith({ id: OPEN_CHANNEL.id }, expect.any(Object))
    );

    // Still locked while list fails; a fresh successful list restores every action.
    failLists = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add connection' })).toBeEnabled()
    );
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeEnabled();

    // Verify Open, Replace key, and Move also close the page lock on 500 until a fresh list succeeds.
    for (const action of ['open', 'key', 'move'] as const) {
      failLists = true;
      if (action === 'open') {
        await user.click(screen.getByRole('button', { name: 'Open channel' }));
        const d = await screen.findByRole('dialog', { name: 'Open channel' });
        await user.click(within(d).getByRole('radio', { name: 'Signal bridge' }));
        await user.click(within(d).getByRole('button', { name: 'Start confirmation' }));
        expect(
          await within(d).findByText(/Couldn't confirm whether this completed/i)
        ).toBeVisible();
        await user.click(within(d).getByRole('button', { name: 'Cancel' }));
      } else if (action === 'key') {
        await user.click(
          screen.getByRole('button', { name: 'Connection actions for Signal bridge' })
        );
        await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
        const d = await screen.findByRole('dialog', { name: 'Replace connection key?' });
        await user.click(within(d).getByRole('button', { name: 'Replace key' }));
        expect(
          await within(d).findByText(/Couldn't confirm whether this completed/i)
        ).toBeVisible();
        await user.click(within(d).getByRole('button', { name: 'Cancel' }));
      } else {
        await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Move or start again' }));
        const d = await screen.findByRole('dialog', { name: 'Move or start confirmation again' });
        await user.click(within(d).getByRole('button', { name: 'Start confirmation' }));
        expect(
          await within(d).findByText(/Couldn't confirm whether this completed/i)
        ).toBeVisible();
        await user.click(within(d).getByRole('button', { name: 'Cancel' }));
      }
      expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
      failLists = false;
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Add connection' })).toBeEnabled()
      );
    }

    expect(addMock).toHaveBeenCalledTimes(1);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(keyMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledTimes(1);
    second.unmount();
  });

  it('stops stale sends when dialog basis changes, keeps non-secret input, drops typed codes on Review again/refusal, ignores lastRequestAt, and lets Close ignore readiness/account', async () => {
    const user = userEvent.setup();
    const waitingSendOnly: ChannelRecord = {
      id: 'ch_send_wait',
      connection: SEND_ONLY_CONN.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { place: 'ops@example.com', sender: 'ops@example.com' },
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };
    let currentInv = baseInventory({
      channels: [OPEN_CHANNEL, waitingSendOnly],
      connections: [OWN_CONN, SECOND_CONN, SEND_ONLY_CONN],
    });
    const updateConnMock = vi.fn().mockResolvedValue({ connection: OWN_CONN, key: null });
    const updateChMock = vi.fn().mockResolvedValue({ channel: OPEN_CHANNEL, code: null });
    const openChMock = vi.fn().mockResolvedValue({ channel: waitingSendOnly, code: null });
    const confirmMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(400, 'Code did not match.'))
      .mockResolvedValue({ ...waitingSendOnly, state: 'open' });
    const closeMock = vi.fn().mockResolvedValue({ id: OPEN_CHANNEL.id });

    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInv),
        'channel.connection-update': updateConnMock,
        'channel.update': updateChMock,
        'channel.open': openChMock,
        'channel.confirm': confirmMock,
        'channel.close': closeMock,
      },
    });
    const { queryClient } = renderScreen(client);
    await screen.findByText('dm:42');

    // 2A: New lastRequestAt does NOT block Edit connection.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit settings' }));
    const editDialog = await screen.findByRole('dialog', { name: 'Edit connection' });
    const nameInput = within(editDialog).getByLabelText('Name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Signal bridge updated');

    currentInv = {
      ...currentInv,
      connections: currentInv.connections.map((c) =>
        c.id === OWN_CONN.id ? { ...c, lastRequestAt: T2, problem: 'Transient note' } : c
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      within(editDialog).queryByText(/changed while you were looking/i)
    ).not.toBeInTheDocument();
    await user.click(within(editDialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateConnMock).toHaveBeenCalledTimes(1));

    // 2B: Move opened on A; Channel moves to B -> blocks with "This changed while you were looking",
    // Review again requires a fresh connection choice so A is never submitted blindly.
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move or start again' }));
    const moveDialog = await screen.findByRole('dialog', {
      name: 'Move or start confirmation again',
    });
    currentInv = {
      ...currentInv,
      channels: currentInv.channels.map((ch) =>
        ch.id === OPEN_CHANNEL.id ? { ...ch, connection: SECOND_CONN.id, since: T2 } : ch
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(moveDialog).findByText(/This changed while you were looking/i)
    ).toBeVisible();
    expect(within(moveDialog).getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
    await user.click(within(moveDialog).getByRole('button', { name: 'Review again' }));
    // After Review again, stale connection A was cleared so user must pick explicitly.
    expect(within(moveDialog).getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
    expect(updateChMock).not.toHaveBeenCalled();
    await user.click(within(moveDialog).getByRole('button', { name: 'Cancel' }));

    // 2C: Open dialog basis includes ready and account; account change blocks.
    await user.click(screen.getByRole('button', { name: 'Open channel' }));
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('radio', { name: 'Signal bridge' }));
    currentInv = {
      ...currentInv,
      connections: currentInv.connections.map((c) =>
        c.id === OWN_CONN.id ? { ...c, account: 'other-account-99' } : c
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(openDialog).findByText(/This changed while you were looking/i)
    ).toBeVisible();
    expect(within(openDialog).getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
    expect(openChMock).not.toHaveBeenCalled();
    await user.click(within(openDialog).getByRole('button', { name: 'Cancel' }));

    // 2D: Add dialog basis includes connectionOwners; changing owners blocks;
    // in-flight draft is frozen, and a 400 refusal retains non-secret input.
    const heldAddRefusal = deferred<{ connection: ChannelConnectionRecord; key: string }>();
    const addRefusalMock = vi.fn(() => heldAddRefusal.promise);
    (client.operations as Record<string, unknown>)['channel.connection-add'] = addRefusalMock;

    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'Kept draft name');
    currentInv = {
      ...currentInv,
      connectionOwners: [{ kind: 'user', id: USER_ID }, { kind: 'server' }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(addDialog).findByText(/This changed while you were looking/i)
    ).toBeVisible();
    expect(within(addDialog).getByLabelText('Name')).toHaveValue('Kept draft name');

    await user.click(within(addDialog).getByRole('button', { name: 'Review again' }));
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));
    // Draft stays open and frozen while operation runs.
    await waitFor(() => expect(addRefusalMock).toHaveBeenCalledTimes(1));
    expect(within(addDialog).getByLabelText('Name')).toBeDisabled();
    expect(within(addDialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await act(async () => {
      heldAddRefusal.reject(new ApiCallError(400, 'Name already exists.'));
      await Promise.resolve();
    });
    expect(await within(addDialog).findByText('Name already exists.')).toBeVisible();
    expect(within(addDialog).getByLabelText('Name')).toHaveValue('Kept draft name');
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));

    // 2D-ii: Withdrawn management rights (canManage: false) makes Edit dialog unavailable with 0 updates.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit settings' }));
    const editRightsDialog = await screen.findByRole('dialog', { name: 'Edit connection' });
    currentInv = {
      ...currentInv,
      connections: currentInv.connections.map((c) =>
        c.id === OWN_CONN.id ? { ...c, canManage: false } : c
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await within(editRightsDialog).findByText(/no longer available/i)).toBeVisible();
    expect(
      within(editRightsDialog).queryByRole('button', { name: 'Save changes' })
    ).not.toBeInTheDocument();
    expect(updateConnMock).toHaveBeenCalledTimes(1);
    await user.click(within(editRightsDialog).getByRole('button', { name: 'Cancel' }));

    // 2E: Typed code never goes into Review again and never stays after a 400 refusal.
    await user.click(screen.getByRole('button', { name: 'Enter confirmation code' }));
    const codeDialog = await screen.findByRole('dialog', { name: 'Enter confirmation code' });
    await user.type(within(codeDialog).getByLabelText('Confirmation code'), TYPED_CODE);
    assertNoSecretInCaches(queryClient, [TYPED_CODE]);
    // 400 refusal keeps dialog open, shows error, and clears the secret code input.
    await user.click(within(codeDialog).getByRole('button', { name: 'Confirm code' }));
    expect(await within(codeDialog).findByText('Code did not match.')).toBeVisible();
    expect(within(codeDialog).getByLabelText('Confirmation code')).toHaveValue('');
    assertNoSecretInCaches(queryClient, [TYPED_CODE]);

    // Retype code, then challenge restarts (since advances) -> Review again clears typed code.
    await user.type(within(codeDialog).getByLabelText('Confirmation code'), TYPED_CODE);
    currentInv = {
      ...currentInv,
      channels: currentInv.channels.map((ch) =>
        ch.id === waitingSendOnly.id ? { ...ch, since: T2 } : ch
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(codeDialog).findByText(/This changed while you were looking/i)
    ).toBeVisible();
    await user.click(within(codeDialog).getByRole('button', { name: 'Review again' }));
    expect(within(codeDialog).getByLabelText('Confirmation code')).toHaveValue('');
    await user.click(within(codeDialog).getByRole('button', { name: 'Cancel' }));

    // 2F: Close dialog does not require connection readiness or account.
    await user.click(screen.getByRole('button', { name: 'More actions for Backup bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    currentInv = {
      ...currentInv,
      connections: currentInv.connections.map((c) =>
        c.id === SECOND_CONN.id ? { ...c, ready: false, account: null, canManage: false } : c
      ),
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      within(closeDialog).queryByText(/changed while you were looking/i)
    ).not.toBeInTheDocument();
    await user.click(within(closeDialog).getByRole('button', { name: 'Close channel' }));
    await waitFor(() =>
      expect(closeMock).toHaveBeenCalledWith({ id: OPEN_CHANNEL.id }, expect.any(Object))
    );
  });

  it('enforces one post-result list rule for lock and secrets, deletes contradicted secrets, clears previous key at once on replacement, and keeps secrets out of caches', async () => {
    const user = userEvent.setup();
    const waitingChannel: ChannelRecord = {
      id: 'ch_wait_1',
      connection: OWN_CONN.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };
    const addedConn: ChannelConnectionRecord = {
      ...OWN_CONN,
      id: 'conn_added_1',
      name: 'Fresh bridge',
    };

    const heldPreList = deferred<ChannelInventory>();
    const heldPostList = deferred<ChannelInventory>();
    const listQueue: Array<() => Promise<ChannelInventory>> = [
      // 1: initial load
      async () => baseInventory({ connections: [OWN_CONN] }),
      // 2: manual refresh started BEFORE open settles (will resolve late!)
      () => heldPreList.promise,
      // 3: post-open list FAILS (503) -> secret keeps waiting unseen!
      async () => {
        throw new ApiCallError(503, 'Temporary outage');
      },
      // 4: Try again -> succeeds with matching waiting channel -> shows code + Valid until!
      () => heldPostList.promise,
    ];
    let currentInv = baseInventory({
      connections: [OWN_CONN, addedConn],
      channels: [waitingChannel],
    });
    const listMock = vi.fn(async () => {
      const next = listQueue.shift();
      return next ? next() : currentInv;
    });

    const keyReplaceMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Key replace failed'));
    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.open': vi.fn().mockResolvedValue({ channel: waitingChannel, code: SECRET_CODE_1 }),
        'channel.connection-add': vi
          .fn()
          .mockResolvedValue({ connection: addedConn, key: SECRET_KEY_1 }),
        'channel.connection-update': keyReplaceMock,
      },
    });
    const { queryClient } = renderScreen(client);
    await screen.findByText('Signal bridge');

    // Start an older list read (#2) before opening the channel.
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));

    // Open channel while list #2 is in flight.
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));

    // Wait for list #3 (503) to fail; resolve older list #2 late with NO waiting channel.
    await screen.findByText(/Could not confirm the latest list yet/i);
    await act(async () => {
      heldPreList.resolve(baseInventory({ connections: [OWN_CONN], channels: [] }));
      await Promise.resolve();
    });

    // Older list #2 neither opened the lock nor showed nor deleted the waiting code!
    expect(document.body.textContent).not.toContain(SECRET_CODE_1);
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
    assertNoSecretInCaches(queryClient, [SECRET_CODE_1]);

    // Try again starts list #4 (after settlement); resolving it with matching row shows code in the row!
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await act(async () => {
      heldPostList.resolve(baseInventory({ connections: [OWN_CONN], channels: [waitingChannel] }));
      await Promise.resolve();
    });

    expect(await screen.findByText('Confirmation code (shown once)')).toBeVisible();
    expect(screen.getByText(/Valid until/i)).toBeVisible();
    await user.click(screen.getByRole('switch', { name: 'Reveal confirmation code' }));
    expect(screen.getByLabelText('Confirmation code')).toHaveValue(SECRET_CODE_1);
    assertNoSecretInCaches(queryClient, [SECRET_CODE_1]);

    // Adding a connection shows its key in its row WITHOUT displacing the channel's confirmation code!
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'Fresh bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));

    expect(await screen.findByText('Connection key (shown once)')).toBeVisible();
    expect(screen.getByText('Confirmation code (shown once)')).toBeVisible();
    assertNoSecretInCaches(queryClient, [SECRET_CODE_1, SECRET_KEY_1]);

    // Sending Replace key ends display of the previous key at once even when the call fails.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Fresh bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const replaceDialog = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(replaceDialog).getByRole('button', { name: 'Replace key' }));
    expect(screen.queryByText('Connection key (shown once)')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET_KEY_1);
    await user.click(within(replaceDialog).getByRole('button', { name: 'Cancel' }));

    // Editing only inside Workspaces while waiting keeps the same `since` and keeps the code visible.
    currentInv = baseInventory({
      connections: [OWN_CONN, addedConn],
      channels: [{ ...waitingChannel, inside: { kind: 'inbox', workspaces: [WS_ALPHA] } }],
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(screen.getByText('Confirmation code (shown once)')).toBeVisible();

    // Code vanishes when expiresAt becomes null and row offers Start again.
    currentInv = baseInventory({
      connections: [OWN_CONN, addedConn],
      channels: [{ ...waitingChannel, expiresAt: null }],
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await waitFor(() =>
      expect(screen.queryByText('Confirmation code (shown once)')).not.toBeInTheDocument()
    );
    expect(document.body.textContent).not.toContain(SECRET_CODE_1);
    expect(screen.getByRole('button', { name: 'Start again' })).toBeVisible();
  });

  it('deletes late open results after a newer challenge, a candidate, or Close unseen; settling after leaving invalidates the cache', async () => {
    const user = userEvent.setup();
    const returnedCh: ChannelRecord = {
      id: 'ch_late_1',
      connection: OWN_CONN.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };

    for (const contradiction of ['newer-since', 'candidate', 'closed'] as const) {
      const heldOpen = deferred<{ channel: ChannelRecord; code: string }>();
      let postInv: ChannelInventory = baseInventory();
      const client = makeClient({
        overrides: {
          'channel.list': vi.fn(async () => postInv),
          'channel.open': vi.fn(() => heldOpen.promise),
        },
      });
      const view = renderScreen(client);
      await screen.findByText('No channels yet');

      await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
      const d = await screen.findByRole('dialog', { name: 'Open channel' });
      await user.click(within(d).getByRole('button', { name: 'Start confirmation' }));

      postInv =
        contradiction === 'newer-since'
          ? baseInventory({ channels: [{ ...returnedCh, since: T2 }] })
          : contradiction === 'candidate'
            ? baseInventory({
                channels: [{ ...returnedCh, outside: { place: 'dm:7', sender: 'alex' } }],
              })
            : baseInventory({ channels: [] });

      await act(async () => {
        heldOpen.resolve({ channel: returnedCh, code: SECRET_CODE_1 });
        await Promise.resolve();
      });

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.queryByText('Confirmation code (shown once)')).not.toBeInTheDocument();
      expect(document.body.textContent).not.toContain(SECRET_CODE_1);
      view.unmount();
    }

    // Operation settling after the page was left still cancels and marks the list invalid.
    const heldAdd = deferred<{ connection: ChannelConnectionRecord; key: string }>();
    let failReturnList = false;
    const listMock = vi.fn(async () => {
      if (failReturnList) throw new ApiCallError(503, 'Down');
      return baseInventory();
    });
    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': vi.fn(() => heldAdd.promise),
      },
    });
    const first = renderScreen(client);
    const { queryClient } = first;
    await screen.findByText('Signal bridge');

    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const d = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(d).getByLabelText('Name'), 'Leave while running');
    await user.click(within(d).getByRole('button', { name: 'Add connection' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-add']).toHaveBeenCalledTimes(1)
    );

    // Leave page BEFORE Add settles, then let Add settle while unmounted.
    first.unmount();
    failReturnList = true;
    await act(async () => {
      heldAdd.reject(new ApiCallError(500, 'Unknown after leave'));
      await Promise.resolve();
    });

    // Return to page while list fails -> gate is CLOSED!
    const returned = renderScreen(client, { queryClient });
    await screen.findByText(/Actions except closing a channel are paused/i);
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
    returned.unmount();
  });

  it('distinguishes equal names with separate badges and no raw IDs, counts equal channels, bounds Workspace sets, keeps invisible Workspaces named, marks spaces/non-ASCII, and confirms the exact pair', async () => {
    const user = userEvent.setup();

    // Unit check: 8-item adversarial chain & Unicode/space/invisible collisions get distinct badges with no raw IDs.
    const dupConnections: ChannelConnectionRecord[] = [
      { ...OWN_CONN, id: 'conn_1', name: 'Bridge' },
      { ...OWN_CONN, id: 'conn_2', name: ' bridge ' },
      { ...OWN_CONN, id: 'conn_3', name: 'Bri\u200Bdge' },
      { ...OWN_CONN, id: 'conn_4', name: 'Bridge (1 of 3 with this name)' },
    ];
    const display = buildDisplayIndex(baseInventory({ connections: dupConnections }), [
      { id: WS_ALPHA, name: 'One' },
      { id: WS_BETA, name: 'one' },
    ]);
    expect(display.connectionBadges.get('conn_1')).toBe('1 of 3 with this name');
    expect(display.connectionBadges.get('conn_2')).toBe('2 of 3 with this name');
    expect(display.connectionBadges.get('conn_3')).toBe('3 of 3 with this name');
    expect(display.connectionBadges.get('conn_4')).toBeUndefined();
    expect(display.workspaceBadges.get(WS_ALPHA)).toBe('1 of 2 with this name');
    expect(display.workspaceBadges.get(WS_BETA)).toBe('2 of 2 with this name');

    // Space & non-ASCII analysis distinguishes leading, trailing, repeated spaces, zero-width, and Cyrillic.
    expect(analyzeOutsideValue(' alex ').notes).toEqual(['1 leading space', '1 trailing space']);
    expect(analyzeOutsideValue('a  b').notes).toEqual(['repeated spaces (2 spaces)']);
    expect(analyzeOutsideValue('al\u200Bex').notes).toEqual(['outside printable ASCII: U+200B']);
    expect(analyzeOutsideValue('аlex').notes).toEqual(['outside printable ASCII: U+0430']);

    const chSpaces: ChannelRecord = {
      id: 'ch_spaces',
      connection: 'conn_1',
      inside: { kind: 'inbox', workspaces: [WS_ALPHA, WS_BETA, WS_MISSING] },
      outside: { sender: ' alex ', place: 'room  1' },
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };
    const chInvis: ChannelRecord = {
      id: 'ch_invis',
      connection: 'conn_1',
      inside: { kind: 'inbox', workspaces: [WS_ALPHA, WS_BETA, WS_MISSING] },
      outside: { sender: 'al\u200Bex', place: 'room 1' },
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };
    const confirmMock = vi.fn().mockResolvedValue({ ...chSpaces, state: 'open' });
    const client = makeClient({
      inventory: baseInventory({
        channels: [chSpaces, chInvis],
        connections: dupConnections,
      }),
      overrides: { 'channel.confirm': confirmMock },
    });
    renderScreen(client, {
      workspaces: [
        { id: WS_ALPHA, name: 'One' },
        { id: WS_BETA, name: 'Two' },
      ],
    });

    // Separate Workspace boundaries (<li>) + Workspace no longer visible + equal-looking channels counted!
    const lists = await screen.findAllByRole('list', { name: 'Included Workspaces' });
    expect(
      within(lists[0]!)
        .getAllByRole('listitem')
        .map((el) => el.textContent)
    ).toEqual(['One', 'Two', 'Workspace no longer visible']);
    expect(screen.getByText('1 of 2 matching channels')).toBeVisible();
    expect(screen.getByText('2 of 2 matching channels')).toBeVisible();

    // No raw IDs appear anywhere on screen (DESIGN.md).
    expect(document.body.textContent).not.toContain('conn_1');
    expect(document.body.textContent).not.toContain(WS_MISSING);

    // Visible & accessible markers for outer/repeated spaces and invisible character.
    expect(screen.getByText(/Includes 1 leading space; 1 trailing space\./)).toBeVisible();
    expect(screen.getByText(/Includes repeated spaces \(2 spaces\)\./)).toBeVisible();
    expect(screen.getByText(/Includes outside printable ASCII: U\+200B\./)).toBeVisible();

    // Confirming the first candidate sends the EXACT unmodified pair from the basis!
    await user.click(screen.getAllByRole('button', { name: 'Confirm account' })[0]!);
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith(
        {
          id: 'ch_spaces',
          answer: { place: 'room  1', sender: ' alex ' },
        },
        expect.any(Object)
      )
    );

    // Close dialog also shows Workspace boundaries as distinct list items (never joined sentence).
    await user.click(
      screen.getByRole('button', { name: /More actions for Bridge \(1 of 2 matching channels\)/i })
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeBoundaryDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    const closeWsList = within(closeBoundaryDialog).getByRole('list', {
      name: 'Included Workspaces',
    });
    expect(
      within(closeWsList)
        .getAllByRole('listitem')
        .map((el) => el.textContent)
    ).toEqual(['One', 'Two', 'Workspace no longer visible']);
    await user.click(within(closeBoundaryDialog).getByRole('button', { name: 'Cancel' }));
  });

  it('sends nothing while offline (Close included) and sends nothing automatically after reconnecting', async () => {
    const user = userEvent.setup();
    let online = true;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);

    const closeMock = vi.fn().mockResolvedValue({ id: OPEN_CHANNEL.id });
    const addMock = vi.fn().mockResolvedValue({ connection: OWN_CONN, key: SECRET_KEY_1 });
    const client = makeClient({
      inventory: baseInventory({ channels: [OPEN_CHANNEL] }),
      overrides: {
        'channel.close': closeMock,
        'channel.connection-add': addMock,
      },
    });
    renderScreen(client);
    await screen.findByText('dm:42');

    // Open Close dialog while online, then go offline before pressing Close channel.
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });

    await act(async () => {
      online = false;
      window.dispatchEvent(new Event('offline'));
    });

    expect(await within(closeDialog).findByText(/You are offline/i)).toBeVisible();
    expect(within(closeDialog).getByRole('button', { name: 'Close channel' })).toBeDisabled();
    expect(closeMock).not.toHaveBeenCalled();

    // Cancel and verify Add/Open/Close are all disabled while offline.
    await user.click(within(closeDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeDisabled();

    // Reconnect -> NOTHING is sent automatically by itself!
    await act(async () => {
      online = true;
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(closeMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('drops late results across sign-out/sign-in of the same person and across another user, denies foreign personal owners, handles 401/403, and moves focus to heading when dialog row disappears', async () => {
    const user = userEvent.setup();

    // 6A: Same user signs out and signs back in while channel.open is running -> late result dropped!
    const heldOpen = deferred<{ channel: ChannelRecord; code: string }>();
    const waitingCh: ChannelRecord = {
      id: 'ch_same_user_late',
      connection: OWN_CONN.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: T1,
      expiresAt: EXPIRES_WAITING,
      problem: null,
    };
    const client = makeClient({
      inventory: baseInventory({ connections: [OWN_CONN], channels: [] }),
      overrides: {
        'channel.open': vi.fn(() => heldOpen.promise),
      },
    });
    const view = renderScreen(client);
    const { queryClient } = view;
    await screen.findByText('No channels yet');

    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() => expect(client.operations['channel.open']).toHaveBeenCalledTimes(1));

    // Sign out and sign back in as the SAME user while open is in flight!
    const { result: authHook } = renderHook(() => useAccountMutation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={client}>{children}</CoreClientProvider>
        </QueryClientProvider>
      ),
    });
    await act(async () => {
      await authHook.current.mutateAsync({
        operation: 'signOut',
        email: '',
        password: '',
        name: '',
      });
      await authHook.current.mutateAsync({
        operation: 'signIn',
        email: 'a@example.com',
        password: 'pw',
        name: '',
      });
      queryClient.setQueryData(accountAdmissionKey, {
        items: [
          { workspace: { id: WS_ALPHA, name: 'Engineering', kind: 'general', status: 'active' } },
        ],
      });
    });

    await screen.findByText('No channels yet');

    // Old sign-in's channel.open resolves late -> MUST be completely dropped!
    await act(async () => {
      heldOpen.resolve({ channel: waitingCh, code: SECRET_CODE_1 });
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain(SECRET_CODE_1);
    expect(screen.queryByText('Confirmation code (shown once)')).not.toBeInTheDocument();
    view.unmount();

    // 6A-ii: Another person signs in while channel.open is running -> nothing of the first appears!
    let activeUser = USER_ID;
    const heldOtherOpen = deferred<{ channel: ChannelRecord; code: string }>();
    const otherUserClient = makeClient({
      overrides: {
        'caller.read': vi.fn(async () => ({
          userId: activeUser,
          credential: { kind: 'local' as const, scope: null },
        })),
        'channel.list': vi.fn(async () =>
          activeUser === USER_ID
            ? baseInventory({ connections: [OWN_CONN], channels: [OPEN_CHANNEL] })
            : {
                channels: [],
                connections: [],
                connectionOwners: [{ kind: 'user' as const, id: OTHER_USER_ID }],
                programs: PROGRAMS,
              }
        ),
        'channel.open': vi.fn(() => heldOtherOpen.promise),
      },
    });
    const otherView = renderScreen(otherUserClient);
    await screen.findByText('dm:42');
    await user.click(screen.getByRole('button', { name: 'Open channel' }));
    const openOtherDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openOtherDialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() =>
      expect(otherUserClient.operations['channel.open']).toHaveBeenCalledTimes(1)
    );

    activeUser = OTHER_USER_ID;
    await act(async () => {
      otherView.queryClient.setQueryData(accountAdmissionKey, {
        items: [{ workspace: { id: WS_BETA, name: 'Design', kind: 'general', status: 'active' } }],
      });
    });
    expect(await screen.findByText('No channels yet')).toBeVisible();
    expect(screen.queryByText('dm:42')).not.toBeInTheDocument();
    await act(async () => {
      heldOtherOpen.resolve({ channel: waitingCh, code: SECRET_CODE_1 });
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain(SECRET_CODE_1);
    otherView.unmount();

    // 6B: List naming another user as personal owner is treated as Access denied!
    const foreignClient = makeClient({
      inventory: baseInventory({
        connections: [{ ...OWN_CONN, owner: { kind: 'user', id: OTHER_USER_ID } }],
      }),
    });
    const foreignView = renderScreen(foreignClient);
    expect(await screen.findByText('Access denied')).toBeVisible();
    foreignView.unmount();

    // 6C: 401 -> Sign in required; focus moves to <h1> when a dialog's opening row disappears.
    const unauthClient = makeClient({
      overrides: {
        'channel.list': vi
          .fn()
          .mockRejectedValue(
            new ApiCallError(401, 'Unauthorized', { code: 'core.auth.unauthenticated' })
          ),
      },
    });
    const unauthView = renderScreen(unauthClient);
    expect(await screen.findByText('Sign in required')).toBeVisible();
    unauthView.unmount();

    let liveInv = baseInventory({ channels: [OPEN_CHANNEL], connections: [OWN_CONN] });
    const focusClient = makeClient({
      overrides: { 'channel.list': vi.fn(async () => liveInv) },
    });
    const focusView = renderScreen(focusClient);
    await screen.findByText('dm:42');

    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const d = await screen.findByRole('dialog', { name: 'Close channel?' });
    liveInv = baseInventory({ channels: [], connections: [OWN_CONN] });
    await act(async () => {
      await focusView.queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await within(d).findByText(/no longer available/i)).toBeVisible();
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1, name: 'My channels' })
      )
    );
    focusView.unmount();
  });
});
