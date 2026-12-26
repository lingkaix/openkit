import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';
import { CoreClientProvider } from '../../app/core-client';
import { surfaceById } from '../../app/surfaces';
import { accountAdmissionKey, accountChannelsKey, useAccountMutation } from '../account/session';
import { MyChannelsScreen } from './MyChannelsScreen';
import {
  buildConnectionLabels,
  buildWorkspaceLabels,
  type ChannelConnectionRecord,
  type ChannelInventory,
  type ChannelProgramRecord,
  type ChannelRecord,
  formatInsideTarget,
} from './my-channels-model';

const USER_ID = allocateEntityId('usr');
const OTHER_USER_ID = allocateEntityId('usr');
const WS_ALPHA = allocateEntityId('ws');
const WS_BETA = allocateEntityId('ws');
const WS_GAMMA = allocateEntityId('ws');
const NOW_ISO = '2026-12-26T08:00:00.000Z';
const EXPIRES_FAR = '2027-12-26T08:00:00.000Z';
const EXPIRES_SOON = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();

const ONE_TIME_KEY = 'okch_FAKE_one_time_program_key_9012';
const ONE_TIME_CODE = 'okc_FAKE_one_time_code_789012';
const OUTGOING_CODE = 'okc_FAKE_outgoing_code_543210';

const PROGRAMS: ChannelProgramRecord[] = [
  { id: 'own', name: 'Own program', fields: [] },
  {
    id: 'discord',
    name: 'Discord',
    fields: [{ name: 'token', label: 'Bot token', secret: true, required: true }],
  },
];

const OWN_CONNECTION: ChannelConnectionRecord = {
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
  lastRequestAt: NOW_ISO,
};

const OWN_SEND_ONLY_CONNECTION: ChannelConnectionRecord = {
  id: 'conn_mail_1',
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

const SERVER_DISCORD_CONNECTION: ChannelConnectionRecord = {
  id: 'conn_srv_1',
  name: 'Team Discord',
  program: 'discord',
  owner: { kind: 'server' },
  enabled: true,
  canManage: false,
  ready: true,
  input: true,
  account: null,
  problem: null,
  lastRequestAt: null,
};

const OPEN_CHANNEL: ChannelRecord = {
  id: 'ch_open_1',
  connection: OWN_CONNECTION.id,
  inside: { kind: 'inbox', workspaces: null },
  outside: { place: 'dm:42', sender: 'alex' },
  state: 'open',
  since: NOW_ISO,
  expiresAt: EXPIRES_FAR,
  problem: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeClient(
  options: {
    readonly inventory?: ChannelInventory;
    readonly userId?: string;
    readonly meta?: () => Promise<unknown>;
    readonly overrides?: Partial<CoreClient['operations']>;
  } = {}
): CoreClient {
  const userId = options.userId ?? USER_ID;
  const defaultInventory: ChannelInventory = options.inventory ?? {
    channels: [],
    connections: [],
    connectionOwners: [{ kind: 'user', id: userId }],
    programs: PROGRAMS,
  };
  return {
    auth: { email: { signOut: vi.fn().mockResolvedValue({}) } },
    core: { meta: options.meta ?? vi.fn().mockResolvedValue({}) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
      'caller.read': vi.fn().mockResolvedValue({
        userId,
        credential: { kind: 'local', scope: null },
      }),
      'thread.list': vi.fn().mockRejectedValue(new ApiCallError(403, 'Not used in Part A')),
      'conversation.targets': vi
        .fn()
        .mockRejectedValue(new ApiCallError(403, 'Not used in Part A')),
      'channel.list': vi.fn().mockResolvedValue(defaultInventory),
      'channel.open': vi.fn().mockResolvedValue({
        channel: {
          ...OPEN_CHANNEL,
          id: 'ch_new_1',
          outside: null,
          state: 'waiting',
          expiresAt: null,
        },
        code: ONE_TIME_CODE,
      }),
      'channel.confirm': vi.fn().mockResolvedValue(OPEN_CHANNEL),
      'channel.update': vi.fn().mockResolvedValue({ channel: OPEN_CHANNEL, code: null }),
      'channel.close': vi.fn().mockResolvedValue({ id: OPEN_CHANNEL.id }),
      'channel.connection-add': vi.fn().mockResolvedValue({
        connection: OWN_CONNECTION,
        key: ONE_TIME_KEY,
      }),
      'channel.connection-update': vi.fn().mockResolvedValue({
        connection: OWN_CONNECTION,
        key: null,
      }),
      'channel.connection-retry': vi.fn().mockResolvedValue(OWN_CONNECTION),
      'channel.connection-remove': vi.fn().mockResolvedValue({ id: OWN_CONNECTION.id }),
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

async function selectPickerOption(
  user: ReturnType<typeof userEvent.setup>,
  container: HTMLElement,
  label: string,
  optionLabel: string | RegExp
) {
  const trigger = within(container).getByRole('button', { name: new RegExp(label) });
  await user.click(trigger);
  const listbox = await screen.findByRole('listbox');
  await user.click(within(listbox).getByRole('option', { name: optionLabel }));
}

describe('My channels screen (Part A inbox)', () => {
  it('registers My channels as a Tier A user settings surface, offers inbox only with zero Thread reads, and has zero axe violations', async () => {
    expect(surfaceById('channels')).toMatchObject({
      id: 'channels',
      title: 'My channels',
      path: '/settings/channels',
      tier: 'A',
      nav: 'settings-user',
    });

    const user = userEvent.setup();
    const client = makeClient({
      inventory: {
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
    });
    const view = renderScreen(client);

    expect(await screen.findByRole('heading', { level: 1, name: 'My channels' })).toBeVisible();
    expect(await screen.findByText('No channels yet')).toBeVisible();
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Open channel' });
    // Part A offers inbox only — never an agent/Thread target or thread.list read.
    expect(within(dialog).queryByRole('radio', { name: /Agent/i })).not.toBeInTheDocument();
    expect(client.operations['thread.list']).not.toHaveBeenCalled();
    expect(client.operations['conversation.targets']).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it('distinguishes 401 Sign in required from 403 Access denied and 503 load failure with Try again', async () => {
    const signedOutClient = makeClient({
      overrides: {
        'channel.list': vi
          .fn()
          .mockRejectedValue(
            new ApiCallError(401, 'Unauthorized', { code: 'core.auth.unauthenticated' })
          ),
      },
    });
    const first = renderScreen(signedOutClient);
    expect(await screen.findByText('Sign in required')).toBeVisible();
    expect(screen.queryByText('Access denied')).not.toBeInTheDocument();
    first.unmount();

    const deniedClient = makeClient({
      overrides: {
        'channel.list': vi
          .fn()
          .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' })),
      },
    });
    const second = renderScreen(deniedClient);
    expect(await screen.findByText('Access denied')).toBeVisible();
    second.unmount();

    const listFailed = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable', { code: 'unavailable' }))
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      });
    const failingClient = makeClient({ overrides: { 'channel.list': listFailed } });
    renderScreen(failingClient);
    expect(await screen.findByText('Could not load your channels.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByText('Open and delivering messages between both ends.')
    ).toBeVisible();
    expect(listFailed).toHaveBeenCalledTimes(2);
  });

  it('hides prior caller ends immediately on account change while the new caller read is pending', async () => {
    let activeUser = USER_ID;
    const heldSecondList = deferred<ChannelInventory>();
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      .mockImplementationOnce(() => heldSecondList.promise);

    const client = makeClient({
      overrides: {
        'caller.read': vi.fn(async () => ({
          userId: activeUser,
          credential: { kind: 'local' as const, scope: null },
        })),
        'channel.list': listMock,
      },
    });
    const { queryClient } = renderScreen(client);

    expect(await screen.findByText('dm:42')).toBeVisible();

    activeUser = OTHER_USER_ID;
    await act(async () => {
      queryClient.setQueryData(accountAdmissionKey, {
        items: [{ workspace: { id: WS_BETA, name: 'Design', kind: 'general', status: 'active' } }],
      });
    });

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('dm:42')).not.toBeInTheDocument();
    expect(screen.queryByText('Signal bridge')).not.toBeInTheDocument();

    heldSecondList.resolve({
      channels: [],
      connections: [],
      connectionOwners: [{ kind: 'user', id: OTHER_USER_ID }],
      programs: PROGRAMS,
    });
    expect(await screen.findByText('No channels yet')).toBeVisible();
  });

  it('discards late connection key and confirmation code replies that resolve after 403 denial', async () => {
    const user = userEvent.setup();
    const heldAdd = deferred<{ connection: ChannelConnectionRecord; key: string }>();
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [],
        connections: [],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' }));

    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': vi.fn(() => heldAdd.promise),
      },
    });
    const { queryClient, unmount } = renderScreen(client);

    await screen.findByText('No connections yet');
    await user.click(screen.getAllByRole('button', { name: 'Add connection' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(dialog).getByLabelText('Name'), 'Late key bridge');
    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-add']).toHaveBeenCalledTimes(1)
    );

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await screen.findByText('Access denied')).toBeVisible();

    await act(async () => {
      heldAdd.resolve({ connection: OWN_CONNECTION, key: ONE_TIME_KEY });
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ONE_TIME_KEY);
    unmount();

    const heldOpen = deferred<{ channel: ChannelRecord; code: string }>();
    const listMock2 = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' }));
    const client2 = makeClient({
      overrides: {
        'channel.list': listMock2,
        'channel.open': vi.fn(() => heldOpen.promise),
      },
    });
    const second = renderScreen(client2);
    await screen.findByText('No channels yet');
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() => expect(client2.operations['channel.open']).toHaveBeenCalledTimes(1));

    await act(async () => {
      await second.queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await screen.findByText('Access denied')).toBeVisible();

    await act(async () => {
      heldOpen.resolve({
        channel: { ...OPEN_CHANNEL, state: 'waiting', outside: null },
        code: ONE_TIME_CODE,
      });
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ONE_TIME_CODE);
  });

  it('reconciles open Edit, Remove, and Close dialogs against the newest list (Finding 2)', async () => {
    const user = userEvent.setup();
    const wsConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_ws_mgr',
      name: 'Workspace bridge',
      owner: { kind: 'workspace', id: WS_ALPHA },
      canManage: true,
    };
    const channelToClose: ChannelRecord = {
      ...OPEN_CHANNEL,
      id: 'ch_close_live',
      connection: wsConn.id,
      outside: { place: 'dm:before', sender: 'alex' },
    };
    let currentInventory: ChannelInventory = {
      channels: [channelToClose],
      connections: [wsConn],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const connUpdateMock = vi.fn();
    const connRemoveMock = vi.fn();
    const channelCloseMock = vi.fn().mockResolvedValue({ id: channelToClose.id });

    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.connection-update': connUpdateMock,
        'channel.connection-remove': connRemoveMock,
        'channel.close': channelCloseMock,
      },
    });
    const { queryClient } = renderScreen(client);

    // 2A: Open Edit for a Workspace connection, refresh canManage -> false, Save must be disabled & send 0 updates.
    const connActions = await screen.findByRole('button', {
      name: 'Connection actions for Workspace bridge',
    });
    await user.click(connActions);
    await user.click(await screen.findByRole('menuitem', { name: 'Edit settings' }));
    const editDialog = await screen.findByRole('dialog', { name: 'Edit connection' });
    expect(within(editDialog).getByRole('button', { name: 'Save changes' })).toBeEnabled();

    currentInventory = {
      ...currentInventory,
      connections: [{ ...wsConn, canManage: false }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(editDialog).findByText(/no longer have permission to manage this connection/i)
    ).toBeVisible();
    expect(within(editDialog).getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(connUpdateMock).not.toHaveBeenCalled();
    await user.click(within(editDialog).getByRole('button', { name: 'Cancel' }));

    // 2B: Open Remove for connection with canManage: true, refresh with connection removed -> Remove disabled & 0 calls.
    currentInventory = {
      ...currentInventory,
      connections: [{ ...wsConn, canManage: true }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await user.click(
      await screen.findByRole('button', { name: 'Connection actions for Workspace bridge' })
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Remove connection' }));
    const removeDialog = await screen.findByRole('dialog', { name: 'Remove connection?' });

    currentInventory = { ...currentInventory, connections: [] };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(removeDialog).findByText(/This connection was already removed/i)
    ).toBeVisible();
    expect(within(removeDialog).getByRole('button', { name: 'Remove connection' })).toBeDisabled();
    expect(connRemoveMock).not.toHaveBeenCalled();
    await user.click(within(removeDialog).getByRole('button', { name: 'Cancel' }));

    // 2C: Open Close channel, refresh changes outside end while dialog is open -> asks again before Close enables.
    currentInventory = {
      channels: [channelToClose],
      connections: [wsConn],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await user.click(
      await screen.findByRole('button', { name: 'More actions for Workspace bridge' })
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    expect(within(closeDialog).getByText('dm:before')).toBeVisible();
    expect(within(closeDialog).getByRole('button', { name: 'Close channel' })).toBeEnabled();

    currentInventory = {
      ...currentInventory,
      channels: [{ ...channelToClose, outside: { place: 'dm:after', sender: 'jordan' } }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await within(closeDialog).findByText('dm:after')).toBeVisible();
    expect(within(closeDialog).getByText('jordan')).toBeVisible();
    expect(within(closeDialog).getByRole('button', { name: 'Close channel' })).toBeDisabled();
    expect(channelCloseMock).not.toHaveBeenCalled();

    // Reviewing updated details explicitly re-enables Close channel and closes once.
    await user.click(within(closeDialog).getByRole('button', { name: 'Confirm updated details' }));
    expect(within(closeDialog).getByRole('button', { name: 'Close channel' })).toBeEnabled();
    await user.click(within(closeDialog).getByRole('button', { name: 'Close channel' }));
    await waitFor(() => expect(channelCloseMock).toHaveBeenCalledWith({ id: channelToClose.id }));
  });

  it('keeps unknown outcomes across Cancel and reopen for Add, Open, and Replace key until a fresh list succeeds (Finding 3)', async () => {
    const user = userEvent.setup();
    const addMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(400, 'Name already exists.'))
      .mockRejectedValueOnce(new ApiCallError(500, 'Gateway timeout'));
    const openMock = vi.fn().mockRejectedValueOnce(new ApiCallError(500, 'Timeout'));
    const rotateMock = vi.fn().mockRejectedValueOnce(new ApiCallError(500, 'Timeout'));
    const listMock = vi
      .fn()
      // Initial load
      .mockResolvedValueOnce({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      // After 400 definite refusal on Add (auto-invalidation)
      .mockResolvedValueOnce({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      // First Check current list for Add fails with 503
      .mockRejectedValueOnce(new ApiCallError(503, 'Still down'))
      // Second Check current list for Add succeeds
      .mockResolvedValueOnce({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      // Check current list for Open succeeds
      .mockResolvedValueOnce({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      })
      // Check current list for Replace key succeeds
      .mockResolvedValue({
        channels: [],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      });

    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': addMock,
        'channel.open': openMock,
        'channel.connection-update': rotateMock,
      },
    });
    renderScreen(client);

    // 3A: Add -> 400 retains input -> 500 -> Cancel -> reopen Add -> STILL disabled -> failed check stays disabled -> successful check clears.
    await screen.findByText('Signal bridge');
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'My bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));
    expect(await within(addDialog).findByText('Name already exists.')).toBeVisible();
    expect(within(addDialog).getByLabelText('Name')).toHaveValue('My bridge');

    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));
    expect(
      await within(addDialog).findByRole('button', { name: 'Check current list' })
    ).toBeVisible();
    expect(within(addDialog).getByRole('button', { name: 'Add connection' })).toBeDisabled();

    // Cancel and reopen Add -> submit MUST stay disabled with zero second add call.
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Check current list' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const reopenedAdd = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(reopenedAdd).getByLabelText('Name'), 'My bridge');
    expect(within(reopenedAdd).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    expect(addMock).toHaveBeenCalledTimes(2);

    // Failed Check current list keeps Add disabled; successful check closes and clears.
    await user.click(within(reopenedAdd).getByRole('button', { name: 'Check current list' }));
    expect(
      await within(reopenedAdd).findByText(/Could not refresh the current list yet/)
    ).toBeVisible();
    expect(within(reopenedAdd).getByRole('button', { name: 'Add connection' })).toBeDisabled();

    await user.click(within(reopenedAdd).getByRole('button', { name: 'Check current list' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // 3B: Open -> 500 -> Cancel -> reopen Open -> Start confirmation STILL disabled until Check current list succeeds.
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));
    expect(
      await within(openDialog).findByRole('button', { name: 'Check current list' })
    ).toBeVisible();
    await user.click(within(openDialog).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const reopenedOpen = await screen.findByRole('dialog', { name: 'Open channel' });
    expect(within(reopenedOpen).getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
    expect(openMock).toHaveBeenCalledTimes(1);
    await user.click(within(reopenedOpen).getByRole('button', { name: 'Check current list' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // 3C: Replace key -> 500 -> Cancel -> reopen Replace key -> STILL disabled until Check current list succeeds.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateDialog = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(rotateDialog).getByRole('button', { name: 'Replace key' }));
    expect(
      await within(rotateDialog).findByRole('button', { name: 'Check current list' })
    ).toBeVisible();
    await user.click(within(rotateDialog).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const reopenedRotate = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    expect(within(reopenedRotate).getByRole('button', { name: 'Replace key' })).toBeDisabled();
    expect(rotateMock).toHaveBeenCalledTimes(1);
    await user.click(within(reopenedRotate).getByRole('button', { name: 'Check current list' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('guarantees final-displayed label uniqueness under 3-item collisions, separates incoming sender/place, and withholds redacted confirmation (Finding 4)', async () => {
    const user = userEvent.setup();

    // 4A: 3-item crafted collision on Workspaces (ws3 named exactly what ws1 formats to) + same 6-char suffix.
    const ws1Suffix = WS_ALPHA.slice(-6);
    const wsLabels = buildWorkspaceLabels([
      { id: WS_ALPHA, name: 'Office' },
      { id: WS_BETA, name: 'Office' },
      { id: WS_GAMMA, name: `Office (${ws1Suffix})` },
    ]);
    expect(new Set(wsLabels.values()).size).toBe(3);

    const conn1: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_aaaa_111111',
      name: 'Bridge',
    };
    const conn2: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_bbbb_111111',
      name: 'Bridge',
    };
    const conn3: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_cccc_333333',
      name: 'Bridge · Own program · Personal (only you) (111111)',
    };
    const connLabels = buildConnectionLabels([conn1, conn2, conn3], PROGRAMS, wsLabels, USER_ID);
    expect(new Set(connLabels.values()).size).toBe(3);

    // 4B: Separate Sender and Place for {test, room} vs {'test (room)', 'test (room)'},
    // plus redaction withholding when sender contains a secret-shaped token.
    const waitingNormal: ChannelRecord = {
      id: 'ch_pair_a',
      connection: conn1.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { sender: 'test', place: 'room' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const waitingAmbiguousText: ChannelRecord = {
      id: 'ch_pair_b',
      connection: conn2.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { sender: 'test (room)', place: 'test (room)' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const syntheticToken = ['okt', 'redacted_test_fixture_99'].join('_');
    const waitingRedacted: ChannelRecord = {
      id: 'ch_redacted',
      connection: conn3.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { sender: `user:${syntheticToken}`, place: 'dm:55' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };

    const confirmMock = vi.fn().mockResolvedValue({ ...waitingNormal, state: 'open' });
    const openMock = vi.fn().mockResolvedValue({ channel: waitingNormal, code: ONE_TIME_CODE });
    const client = makeClient({
      inventory: {
        channels: [waitingNormal, waitingAmbiguousText, waitingRedacted],
        connections: [conn1, conn2, conn3],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
      overrides: {
        'channel.confirm': confirmMock,
        'channel.open': openMock,
      },
    });
    renderScreen(client, {
      workspaces: [
        { id: WS_ALPHA, name: 'Office' },
        { id: WS_BETA, name: 'Office' },
        { id: WS_GAMMA, name: `Office (${ws1Suffix})` },
      ],
    });

    // Separate Outside sender and Outside place rows distinguish {test, room} from {'test (room)', 'test (room)'}.
    expect(await screen.findAllByText('Outside sender')).toHaveLength(3);
    expect(screen.getAllByText('Outside place')).toHaveLength(3);
    expect(screen.getByText('test')).toBeVisible();
    expect(screen.getByText('room')).toBeVisible();
    expect(screen.getAllByText('test (room)')).toHaveLength(2);

    // Redacted incoming candidate must NOT show raw token and must NOT offer Confirm account.
    expect(document.body.textContent).not.toContain(syntheticToken);
    expect(screen.getAllByRole('button', { name: 'Confirm account' })).toHaveLength(2);
    expect(
      screen.getByText(/outside account identifier cannot be displayed safely for confirmation/i)
    ).toBeVisible();

    // Confirming the first candidate sends its exact { place, sender }.
    await user.click(screen.getAllByRole('button', { name: 'Confirm account' })[0]!);
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith({
        id: 'ch_pair_a',
        answer: { place: 'room', sender: 'test' },
      })
    );

    // Selecting the second "Bridge" connection and second "Office" workspace submits their exact IDs.
    await user.click(screen.getByRole('button', { name: 'Open channel' }));
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await selectPickerOption(
      user,
      openDialog,
      'Connection',
      new RegExp(connLabels.get(conn2.id)!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    );
    await user.click(within(openDialog).getByRole('radio', { name: 'Selected Workspaces only' }));
    await user.click(within(openDialog).getByRole('switch', { name: wsLabels.get(WS_BETA)! }));
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() =>
      expect(openMock).toHaveBeenCalledWith({
        connection: conn2.id,
        inside: { kind: 'inbox', workspaces: [WS_BETA] },
      })
    );
  });

  it('dismisses one-time code or key when a newer list shows its owner ended, ignores late replies for ended owners, and keeps normal first results (Finding 5)', async () => {
    const user = userEvent.setup();
    const createdChannel: ChannelRecord = {
      id: 'ch_fresh_5',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const otherConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_other_5',
      name: 'Backup bridge',
    };
    let currentInventory: ChannelInventory = {
      channels: [],
      connections: [OWN_CONNECTION, otherConn],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const heldRotate = deferred<{ connection: ChannelConnectionRecord; key: string }>();

    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => ({
          ...currentInventory,
          channels: [...currentInventory.channels],
          connections: [...currentInventory.connections],
        })),
        'channel.open': vi.fn(async () => {
          // Normal first result: next fresh list will include createdChannel in waiting + outside: null.
          currentInventory = { ...currentInventory, channels: [createdChannel] };
          return { channel: createdChannel, code: ONE_TIME_CODE };
        }),
        'channel.connection-add': vi.fn(async () => {
          return { connection: OWN_CONNECTION, key: ONE_TIME_KEY };
        }),
        'channel.connection-update': vi.fn(() => heldRotate.promise),
      },
    });
    const { queryClient } = renderScreen(client);

    // 5A: Normal first channel.open keeps one-time code open across initial pre-create list and waiting outside=null refresh.
    await screen.findByText('No channels yet');
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await selectPickerOption(user, openDialog, 'Connection', /Signal bridge/);
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));

    const codeDialog = await screen.findByRole('dialog', {
      name: 'Send this confirmation code now',
    });
    expect(codeDialog).toBeVisible();

    // 5B: Newer fresh list shows channel moved to another connection -> one-time code dialog dismisses & wipes secret.
    currentInventory = {
      ...currentInventory,
      channels: [{ ...createdChannel, connection: otherConn.id }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Send this confirmation code now' })
      ).not.toBeInTheDocument()
    );
    expect(document.body.textContent).not.toContain(ONE_TIME_CODE);

    // 5C: Open key via connection-add, then newer fresh list revokes canManage -> key dialog dismisses & wipes key.
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'Signal bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));
    expect(
      await screen.findByRole('dialog', { name: 'Copy this connection key now' })
    ).toBeVisible();

    currentInventory = {
      ...currentInventory,
      connections: [{ ...OWN_CONNECTION, canManage: false }, otherConn],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Copy this connection key now' })
      ).not.toBeInTheDocument()
    );
    expect(document.body.textContent).not.toContain(ONE_TIME_KEY);

    // 5D: Late rotate-key reply after newer list already removed Backup bridge -> key modal NEVER opens.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Backup bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateConfirm = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(rotateConfirm).getByRole('button', { name: 'Replace key' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-update']).toHaveBeenCalledTimes(1)
    );

    currentInventory = {
      ...currentInventory,
      connections: [{ ...OWN_CONNECTION, canManage: false }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await act(async () => {
      heldRotate.resolve({ connection: otherConn, key: 'okch_FAKE_late_removed_key_777' });
      await Promise.resolve();
    });
    expect(
      screen.queryByRole('dialog', { name: 'Copy this connection key now' })
    ).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('okch_FAKE_late_removed_key_777');
  });

  it('clears outgoing code drafts when the challenge ends, changes destination, or restarts locally to the same destination', async () => {
    const user = userEvent.setup();
    const baseWaiting: ChannelRecord = {
      id: 'ch_mail_wait',
      connection: OWN_SEND_ONLY_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { place: 'alex@example.invalid', sender: 'alex@example.invalid' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    let currentInventory: ChannelInventory = {
      channels: [baseWaiting],
      connections: [OWN_SEND_ONLY_CONNECTION],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.update': vi.fn(async ({ change }) => {
          if (change.kind === 'outside' && change.place) {
            const next: ChannelRecord = {
              ...baseWaiting,
              outside: { place: change.place, sender: change.place },
            };
            currentInventory = { ...currentInventory, channels: [next] };
            return { channel: next, code: null };
          }
          return { channel: baseWaiting, code: null };
        }),
        'channel.confirm': vi.fn(async () => {
          const opened: ChannelRecord = {
            ...currentInventory.channels[0]!,
            state: 'open',
            expiresAt: EXPIRES_FAR,
          };
          currentInventory = { ...currentInventory, channels: [opened] };
          return opened;
        }),
      },
    });
    const { queryClient } = renderScreen(client);

    expect(await screen.findByText(/Confirmation started for the destination below/)).toBeVisible();
    expect(screen.getByText('alex@example.invalid')).toBeVisible();

    const input = screen.getByLabelText('Confirmation code');
    await user.type(input, 'stale-draft-1');

    currentInventory = { ...currentInventory, channels: [{ ...baseWaiting, outside: null }] };
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('button', { name: 'Start confirmation' })).toBeVisible();

    currentInventory = {
      ...currentInventory,
      channels: [
        {
          ...baseWaiting,
          outside: { place: 'sam@example.invalid', sender: 'sam@example.invalid' },
        },
      ],
    };
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    const nextInput = await screen.findByLabelText('Confirmation code');
    expect(nextInput).toHaveValue('');

    await user.type(nextInput, 'stale-draft-2');
    await user.click(screen.getByRole('button', { name: 'More actions for Alert bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change outside end' }));
    const outsideDialog = await screen.findByRole('dialog', { name: 'Change outside end' });
    await user.type(
      within(outsideDialog).getByLabelText('Destination address'),
      'sam@example.invalid'
    );
    await user.click(within(outsideDialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByLabelText('Confirmation code')).toHaveValue('');

    await user.type(screen.getByLabelText('Confirmation code'), OUTGOING_CODE);
    await user.click(screen.getByRole('button', { name: 'Confirm code' }));
    await waitFor(() =>
      expect(client.operations['channel.confirm']).toHaveBeenCalledWith({
        id: 'ch_mail_wait',
        answer: OUTGOING_CODE,
      })
    );
    expect(document.body.textContent).not.toContain(OUTGOING_CODE);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(OUTGOING_CODE);
  });

  it('uses authoritative canManage, connectionOwners, readiness, direction, and keeps Close usable on retained refreshes', async () => {
    const user = userEvent.setup();
    const unstartedConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_unstarted',
      name: 'Unstarted bridge',
      enabled: true,
      ready: false,
      input: null,
      account: null,
    };
    const disabledConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_disabled',
      name: 'Disabled bridge',
      enabled: false,
      ready: false,
      input: true,
    };
    const adminDiscordConn: ChannelConnectionRecord = {
      ...SERVER_DISCORD_CONNECTION,
      canManage: true,
      account: 'bot-app-42',
    };
    const openOnDisabled: ChannelRecord = {
      ...OPEN_CHANNEL,
      id: 'ch_on_disabled',
      connection: disabledConn.id,
      inside: { kind: 'inbox', workspaces: [WS_ALPHA] },
    };

    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [openOnDisabled],
        connections: [unstartedConn, disabledConn, adminDiscordConn],
        connectionOwners: [
          { kind: 'user', id: USER_ID },
          { kind: 'workspace', id: WS_ALPHA },
        ],
        programs: PROGRAMS,
      })
      .mockRejectedValueOnce(new ApiCallError(503, 'Outage'));

    const client = makeClient({ overrides: { 'channel.list': listMock } });
    const { queryClient } = renderScreen(client);

    expect(await screen.findByText('Direction not known yet')).toBeVisible();
    expect(
      screen.getByText(/This channel is open, but its connection is turned off/)
    ).toBeVisible();

    // Bundled Discord never shows Replace key.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Team Discord' }));
    expect(await screen.findByRole('menuitem', { name: 'Edit settings' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Replace key' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Add connection shows trust notice, excludes Vault-required Discord, and uses connectionOwners only.
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    expect(
      within(addDialog).getByText(/Whoever runs this program can write messages/)
    ).toBeVisible();
    expect(
      within(addDialog).getByText(/Discord require credentials stored in the Vault/)
    ).toBeVisible();
    expect(within(addDialog).queryByRole('radio', { name: 'Server' })).not.toBeInTheDocument();
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));

    // Retained refresh hides management menus while preserving Close channel on one's own Channel.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await screen.findByText(/connection management is disabled until the list refreshes/)
    ).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Connection actions for Team Discord' })
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More actions for Disabled bridge' }));
    expect(await screen.findByRole('menuitem', { name: 'Close channel' })).toBeEnabled();
  });

  it('binds inbox inside edits to the channel actual connection, disables dialog submit on disconnect, and completes normal lifecycle + signOut cleanup', async () => {
    const user = userEvent.setup();
    const ROTATED_KEY = 'okch_FAKE_rotated_key_334455';
    const disabledWsConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_ws_disabled',
      name: 'Disabled WS bridge',
      owner: { kind: 'workspace', id: WS_ALPHA },
      enabled: false,
      ready: false,
      input: true,
    };
    const channelOnDisabledWs: ChannelRecord = {
      ...OPEN_CHANNEL,
      id: 'ch_ws_disabled',
      connection: disabledWsConn.id,
      inside: { kind: 'inbox', workspaces: [WS_ALPHA] },
      expiresAt: EXPIRES_SOON,
    };
    let currentInventory: ChannelInventory = {
      channels: [channelOnDisabledWs],
      connections: [OWN_CONNECTION, disabledWsConn],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => ({
          ...currentInventory,
          channels: [...currentInventory.channels],
          connections: [...currentInventory.connections],
        })),
        'channel.update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.channels.find((c) => c.id === id)!;
          const next: ChannelRecord =
            change.kind === 'pause'
              ? { ...prev, state: 'paused' }
              : change.kind === 'resume'
                ? { ...prev, state: 'open' }
                : change.kind === 'renew'
                  ? { ...prev, expiresAt: EXPIRES_FAR }
                  : change.kind === 'inside'
                    ? { ...prev, inside: change.inside }
                    : prev;
          currentInventory = {
            ...currentInventory,
            channels: currentInventory.channels.map((c) => (c.id === id ? next : c)),
          };
          return { channel: next, code: null };
        }),
        'channel.connection-update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.connections.find((c) => c.id === id)!;
          if (change.kind === 'key') return { connection: prev, key: ROTATED_KEY };
          return { connection: prev, key: null };
        }),
      },
    });
    const view = renderScreen(client);

    // Inside edit on disabled Workspace-owned connection stays scoped to WS_ALPHA (never all Workspaces).
    await user.click(
      await screen.findByRole('button', { name: 'More actions for Disabled WS bridge' })
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Change destination' }));
    const insideDialog = await screen.findByRole('dialog', { name: 'Change destination' });
    await user.click(within(insideDialog).getByRole('button', { name: 'Save destination' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: channelOnDisabledWs.id,
        change: { kind: 'inside', inside: { kind: 'inbox', workspaces: [WS_ALPHA] } },
      })
    );

    // Pause, resume, renew, rotate key on own connection, and wipe rotated key on Done.
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    await user.click(await screen.findByRole('button', { name: 'Renew' }));

    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateConfirm = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(rotateConfirm).getByRole('button', { name: 'Replace key' }));
    const keyDialog = await screen.findByRole('dialog', { name: 'Copy this connection key now' });
    await user.click(within(keyDialog).getByRole('switch', { name: 'Reveal key' }));
    expect(within(keyDialog).getByLabelText('Connection key')).toHaveValue(ROTATED_KEY);
    await user.click(within(keyDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ROTATED_KEY);

    // Mid-dialog disconnect displays notice inside open dialog and disables submit.
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'Offline bridge');
    const onlineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      expect(
        await within(addDialog).findByText(
          'Disconnected. Changes are disabled until you reconnect.'
        )
      ).toBeVisible();
      expect(within(addDialog).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    } finally {
      onlineSpy.mockRestore();
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
    }
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));
    expect(await axe(view.container)).toHaveNoViolations();
    view.unmount();

    // Account signOut clears all accountChannelsKey cache entries.
    const transition = renderHook(() => useAccountMutation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={view.queryClient}>
          <CoreClientProvider client={client}>{children}</CoreClientProvider>
        </QueryClientProvider>
      ),
    });
    await act(async () => {
      await transition.result.current.mutateAsync({
        operation: 'signOut',
        email: '',
        password: '',
        name: '',
      });
    });
    expect(view.queryClient.getQueryCache().findAll({ queryKey: accountChannelsKey })).toHaveLength(
      0
    );
  });

  it('retains earlier unknown outcomes when a second uncertain action fails and keeps Close usable (R4 Finding 1)', async () => {
    const user = userEvent.setup();
    const waitingNoCandidate: ChannelRecord = {
      id: 'ch_wait_r4_1',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const addMock = vi.fn().mockRejectedValue(new ApiCallError(500, 'Add timeout'));
    const rotateMock = vi.fn().mockRejectedValue(new ApiCallError(500, 'Rotate timeout'));
    const updateMock = vi.fn().mockRejectedValue(new ApiCallError(500, 'Code timeout'));
    const listMock = vi.fn().mockResolvedValue({
      channels: [waitingNoCandidate],
      connections: [OWN_CONNECTION],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    });
    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': addMock,
        'channel.connection-update': rotateMock,
        'channel.update': updateMock,
      },
    });
    renderScreen(client);

    // 1. Add returns 500 -> Cancel.
    await screen.findByRole('button', { name: 'Request new code' });
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'First bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));
    expect(within(addDialog).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));

    // 2. Replace key returns 500 -> Cancel.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateDialog = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(rotateDialog).getByRole('button', { name: 'Replace key' }));
    expect(within(rotateDialog).getByRole('button', { name: 'Replace key' })).toBeDisabled();
    await user.click(within(rotateDialog).getByRole('button', { name: 'Cancel' }));

    // 3. Request new code returns 500 -> Request new code becomes disabled too.
    await user.click(screen.getByRole('button', { name: 'Request new code' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Request new code' })).toBeDisabled()
    );

    // 4. Reopen Add: MUST STILL be disabled (not erased by Replace key or Request new code).
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const reopenedAdd = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(reopenedAdd).getByLabelText('Name'), 'First bridge');
    expect(within(reopenedAdd).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    expect(addMock).toHaveBeenCalledTimes(1);
    await user.click(within(reopenedAdd).getByRole('button', { name: 'Cancel' }));

    // 5. Safe Close channel stays usable even with pending uncertain checks.
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    expect(await screen.findByRole('menuitem', { name: 'Close channel' })).toBeEnabled();
    await user.keyboard('{Escape}');

    // 6. One successful Check current list clears all pending restrictions.
    await user.click(screen.getByRole('button', { name: 'Check current list' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Request new code' })).toBeEnabled()
    );
  });

  it('dismisses a one-time code when a newer list replaces the challenge since timestamp and ignores late superseded replies (R4 Finding 2)', async () => {
    const user = userEvent.setup();
    const T1 = '2026-12-26T08:00:00.000Z';
    const T2 = '2026-12-26T08:05:00.000Z';
    const T3 = '2026-12-26T08:10:00.000Z';
    const waitingChannel: ChannelRecord = {
      id: 'ch_wait_r4_2',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: T1,
      expiresAt: null,
      problem: null,
    };
    let currentInventory: ChannelInventory = {
      channels: [waitingChannel],
      connections: [OWN_CONNECTION],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const heldSecondCode = deferred<{ channel: ChannelRecord; code: string }>();
    const updateMock = vi
      .fn()
      .mockResolvedValueOnce({
        channel: { ...waitingChannel, since: T1 },
        code: ONE_TIME_CODE,
      })
      .mockImplementationOnce(() => heldSecondCode.promise);

    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => ({
          ...currentInventory,
          channels: [...currentInventory.channels],
          connections: [...currentInventory.connections],
        })),
        'channel.update': updateMock,
      },
    });
    const { queryClient } = renderScreen(client);

    // Request code -> shows code; first list with same since=T1 keeps disclosure open.
    await user.click(await screen.findByRole('button', { name: 'Request new code' }));
    expect(
      await screen.findByRole('dialog', { name: 'Send this confirmation code now' })
    ).toBeVisible();

    // Second list with same connection, waiting, outside=null, but newer since=T2 -> dismisses & wipes old code.
    currentInventory = {
      ...currentInventory,
      channels: [{ ...waitingChannel, since: T2 }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('dialog', { name: 'Send this confirmation code now' })
      ).not.toBeInTheDocument()
    );
    expect(document.body.textContent).not.toContain(ONE_TIME_CODE);

    // Late Request new code reply returning since=T2 after list already moved to since=T3 -> ignored.
    await user.click(screen.getByRole('button', { name: 'Request new code' }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));

    currentInventory = {
      ...currentInventory,
      channels: [{ ...waitingChannel, since: T3 }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    await act(async () => {
      heldSecondCode.resolve({
        channel: { ...waitingChannel, since: T2 },
        code: 'okc_FAKE_superseded_code_999',
      });
      await Promise.resolve();
    });
    expect(
      screen.queryByRole('dialog', { name: 'Send this confirmation code now' })
    ).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('okc_FAKE_superseded_code_999');
  });

  it('stops Change outside end when the Channel moves to another connection while the dialog is open until a fresh choice is made (R4 Finding 3)', async () => {
    const user = userEvent.setup();
    const connA: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_move_a',
      name: 'Conn A',
    };
    const connB: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_move_b',
      name: 'Conn B',
    };
    const waitingOnA: ChannelRecord = {
      id: 'ch_move_r4_3',
      connection: connA.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    let currentInventory: ChannelInventory = {
      channels: [waitingOnA],
      connections: [connA, connB],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const updateMock = vi
      .fn()
      .mockResolvedValue({ channel: { ...waitingOnA, connection: connB.id }, code: ONE_TIME_CODE });

    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => ({
          ...currentInventory,
          channels: [...currentInventory.channels],
          connections: [...currentInventory.connections],
        })),
        'channel.update': updateMock,
      },
    });
    const { queryClient } = renderScreen(client);

    // Open Change outside end while Channel is on Conn A (both Conn A and Conn B ready).
    await user.click(await screen.findByRole('button', { name: 'More actions for Conn A' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change outside end' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change outside end' });
    expect(within(dialog).getByRole('button', { name: 'Start confirmation' })).toBeEnabled();

    // Fresh list shows the same Channel moved to Conn B -> Start confirmation MUST disable and require a fresh choice.
    currentInventory = {
      ...currentInventory,
      channels: [{ ...waitingOnA, connection: connB.id }],
    };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await within(dialog).findByText(/moved to another connection while this window was open/i)
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Start confirmation' })).toBeDisabled();
    expect(updateMock).not.toHaveBeenCalled();

    // Making an explicit fresh choice re-enables Start confirmation and submits the chosen connection.
    await selectPickerOption(user, dialog, 'Connection', /Conn B/);
    expect(within(dialog).getByRole('button', { name: 'Start confirmation' })).toBeEnabled();
    await user.click(within(dialog).getByRole('button', { name: 'Start confirmation' }));
    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledWith({
        id: waitingOnA.id,
        change: { kind: 'outside', connection: connB.id },
      })
    );
  });

  it('produces distinct labels for an 8-item adversarial Workspace chain and preserves inbox Workspace count and boundaries (R4 Finding 4)', () => {
    // 8-Workspace chain matching REVIEW's exact construction: One, One, One (<s0>), One (<s0>) (<s2>), ...
    const ids = Array.from(
      { length: 8 },
      (_, idx) => `ws_00000000-0000-7000-8000-00000000000${idx}`
    );
    const adversarial: { id: string; name: string }[] = [
      { id: ids[0]!, name: 'One' },
      { id: ids[1]!, name: 'One' },
    ];
    let prevDisplay = `One (${ids[0]!.slice(-6)})`;
    adversarial.push({ id: ids[2]!, name: prevDisplay });
    for (let i = 3; i < 8; i += 1) {
      prevDisplay = `${prevDisplay} (${ids[i - 1]!.slice(-6)})`;
      adversarial.push({ id: ids[i]!, name: prevDisplay });
    }
    const labels = buildWorkspaceLabels(adversarial);
    expect(new Set(labels.values()).size).toBe(8);

    // Distinct inbox descriptions for unscoped vs "All your Workspaces" and "One"+"Two" vs "One, Two".
    const wsAll = 'ws_00000000-0000-7000-8000-0000000000a1';
    const wsOne = 'ws_00000000-0000-7000-8000-0000000000a2';
    const wsTwo = 'ws_00000000-0000-7000-8000-0000000000a3';
    const wsComma = 'ws_00000000-0000-7000-8000-0000000000a4';
    const boundaryLabels = buildWorkspaceLabels([
      { id: wsAll, name: 'All your Workspaces' },
      { id: wsOne, name: 'One' },
      { id: wsTwo, name: 'Two' },
      { id: wsComma, name: 'One, Two' },
    ]);
    const unscopedText = formatInsideTarget({ kind: 'inbox', workspaces: null }, boundaryLabels);
    const singleNamedAllText = formatInsideTarget(
      { kind: 'inbox', workspaces: [wsAll] },
      boundaryLabels
    );
    const pairText = formatInsideTarget(
      { kind: 'inbox', workspaces: [wsOne, wsTwo] },
      boundaryLabels
    );
    const singleCommaText = formatInsideTarget(
      { kind: 'inbox', workspaces: [wsComma] },
      boundaryLabels
    );
    expect(singleNamedAllText).not.toBe(unscopedText);
    expect(pairText).not.toBe(singleCommaText);
    expect(singleNamedAllText).toContain('1 Workspace');
    expect(pairText).toContain('2 Workspaces');
    expect(singleCommaText).toContain('1 Workspace');
  });

  it('withholds incoming confirmation when sender or place contains significant whitespace while keeping exact pair submission for identifiable senders (R4 Finding 5)', async () => {
    const user = userEvent.setup();
    const paddedSenderChannel: ChannelRecord = {
      id: 'ch_ws_padded',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { sender: ' alex ', place: 'dm:42' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const normalChannel: ChannelRecord = {
      id: 'ch_ws_clean',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { sender: 'alex', place: 'dm:42' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    const confirmMock = vi.fn().mockResolvedValue({ ...normalChannel, state: 'open' });
    const client = makeClient({
      inventory: {
        channels: [paddedSenderChannel, normalChannel],
        connections: [OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
      overrides: {
        'channel.confirm': confirmMock,
      },
    });
    renderScreen(client);

    // Only the clean identifiable pair offers Confirm account; padded ' alex ' is withheld with explicit guidance.
    expect(
      await screen.findByText(/leading, trailing, repeated, or hidden whitespace/i)
    ).toBeVisible();
    const confirmButtons = screen.getAllByRole('button', { name: 'Confirm account' });
    expect(confirmButtons).toHaveLength(1);

    await user.click(confirmButtons[0]!);
    await waitFor(() =>
      expect(confirmMock).toHaveBeenCalledWith({
        id: 'ch_ws_clean',
        answer: { place: 'dm:42', sender: 'alex' },
      })
    );
  });
});
