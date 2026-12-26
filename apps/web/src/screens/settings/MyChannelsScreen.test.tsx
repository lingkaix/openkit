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
import type {
  ChannelConnectionRecord,
  ChannelInventory,
  ChannelProgramRecord,
  ChannelRecord,
} from './my-channels-model';

const USER_ID = allocateEntityId('usr');
const OTHER_USER_ID = allocateEntityId('usr');
const WS_ALPHA = allocateEntityId('ws');
const WS_BETA = allocateEntityId('ws');
const THREAD_ONE = allocateEntityId('th');
const THREAD_TWO = allocateEntityId('th');
const THREAD_GONE = allocateEntityId('th');
const NOW_ISO = '2026-12-26T08:00:00.000Z';
const LATER_ISO = '2026-12-26T09:30:00.000Z';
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

function makeThread(
  id: string,
  workspaceId: string,
  overrides: {
    readonly name?: string | null;
    readonly preview?: string;
    readonly updatedAt?: string;
    readonly status?: 'active' | 'archived';
    readonly visibility?: 'private' | 'workspace' | 'server';
  } = {}
) {
  return {
    id,
    owner: { kind: 'workspace' as const, workspaceId },
    name: overrides.name === undefined ? 'Release planning' : overrides.name,
    preview: overrides.preview ?? 'Release planning preview',
    status: overrides.status ?? 'active',
    entryPath: 'conversation' as const,
    visibility: overrides.visibility ?? 'workspace',
    createdAt: NOW_ISO,
    updatedAt: overrides.updatedAt ?? NOW_ISO,
  };
}

function makeTarget(targetRef: string, label: string, kind = 'assistant') {
  return {
    targetRef,
    kind,
    label,
    description: null,
    availability: 'available',
    unavailableReason: null,
    threadId: kind === 'new-task-worker' ? null : THREAD_ONE,
    profileId: null,
    logicalModels: [],
    defaultLogicalModelId: null,
  };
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
      'thread.list': vi.fn().mockResolvedValue({
        items: [makeThread(THREAD_ONE, WS_ALPHA)],
      }),
      'conversation.targets': vi.fn().mockResolvedValue({
        workspaceId: WS_ALPHA,
        threadId: THREAD_ONE,
        defaultTargetRef: 'assistant',
        targets: [
          makeTarget('assistant', 'Workspace Assistant'),
          makeTarget('new-task:pi', 'New Task', 'new-task-worker'),
        ],
      }),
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

describe('My channels screen', () => {
  it('registers My channels as a Tier A user settings surface and renders empty states cleanly with zero axe violations', async () => {
    expect(surfaceById('channels')).toMatchObject({
      id: 'channels',
      title: 'My channels',
      path: '/settings/channels',
      tier: 'A',
      nav: 'settings-user',
    });

    const client = makeClient();
    const view = renderScreen(client);

    expect(await screen.findByRole('heading', { level: 1, name: 'My channels' })).toBeVisible();
    expect(await screen.findByText('No channels yet')).toBeVisible();
    expect(screen.getByText('No connections yet')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeDisabled();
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
    expect(screen.queryByText('No channels yet')).not.toBeInTheDocument();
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
    expect(screen.queryByText('No channels yet')).not.toBeInTheDocument();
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

    expect(await screen.findByText('alex (dm:42)')).toBeVisible();

    // Switch resolved caller from A to B while B's channel.list stays held.
    activeUser = OTHER_USER_ID;
    await act(async () => {
      queryClient.setQueryData(accountAdmissionKey, {
        items: [{ workspace: { id: WS_BETA, name: 'Design', kind: 'general', status: 'active' } }],
      });
    });

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    // Prior caller A's outside end and connection must NOT stay visible while B loads.
    expect(screen.queryByText('alex (dm:42)')).not.toBeInTheDocument();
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

    // Trigger list refresh -> returns 403 -> screen enters Access denied.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(await screen.findByText('Access denied')).toBeVisible();

    // Now resolve the held add with a secret key; the key modal must NEVER open.
    await act(async () => {
      heldAdd.resolve({ connection: OWN_CONNECTION, key: ONE_TIME_KEY });
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ONE_TIME_KEY);
    unmount();

    // Same invariant for a late channel.open one-time confirmation code after 403 denial.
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

    // Honest wording: does not claim the code was already sent/delivered.
    expect(await screen.findByText(/Confirmation started for the destination below/)).toBeVisible();
    expect(screen.queryByText(/OpenKit sent a confirmation code/i)).not.toBeInTheDocument();
    // Send-only outside end shows destination once (not duplicated as sender).
    expect(screen.getByText('alex@example.invalid')).toBeVisible();

    const input = screen.getByLabelText('Confirmation code');
    await user.type(input, 'stale-draft-1');
    expect(input).toHaveValue('stale-draft-1');

    // Refresh to no live challenge (outside: null) -> draft disappears and Start confirmation is offered.
    currentInventory = {
      ...currentInventory,
      channels: [{ ...baseWaiting, outside: null }],
    };
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('button', { name: 'Start confirmation' })).toBeVisible();
    expect(screen.queryByLabelText('Confirmation code')).not.toBeInTheDocument();

    // Refresh to another destination on the same Channel ID -> input returns empty, never old draft.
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

    // Type a draft, then locally restart confirmation to the SAME destination -> draft is cleared.
    await user.type(nextInput, 'stale-draft-2');
    expect(nextInput).toHaveValue('stale-draft-2');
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

    // Entering the new code submits cleanly without retaining it anywhere.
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
    expect(JSON.stringify(queryClient.getMutationCache().getAll())).not.toContain(OUTGOING_CODE);
  });

  it('uses authoritative canManage and connectionOwners, withholds management on retained refreshes, and restricts Replace key to own programs', async () => {
    const user = userEvent.setup();
    const useOnlyWorkspaceConn: ChannelConnectionRecord = {
      id: 'conn_ws_use_only',
      name: 'Shared Workspace Bot',
      program: 'own',
      owner: { kind: 'workspace', id: WS_ALPHA },
      enabled: true,
      canManage: false,
      ready: true,
      input: true,
      account: null,
      problem: null,
      lastRequestAt: null,
    };
    const adminDiscordConn: ChannelConnectionRecord = {
      ...SERVER_DISCORD_CONNECTION,
      canManage: true,
      account: 'bot-app-42',
    };
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION, useOnlyWorkspaceConn, adminDiscordConn],
        connectionOwners: [
          { kind: 'user', id: USER_ID },
          { kind: 'workspace', id: WS_ALPHA },
        ],
        programs: PROGRAMS,
      })
      .mockRejectedValueOnce(new ApiCallError(503, 'Temporary outage'));

    const client = makeClient({ overrides: { 'channel.list': listMock } });
    const { queryClient } = renderScreen(client);

    // Workspace member with canManage: false gets NO management menu even though WS_ALPHA is in admission.
    expect(await screen.findByText('Shared Workspace Bot')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: 'Connection actions for Shared Workspace Bot' })
    ).not.toBeInTheDocument();

    // Bundled Discord connection with canManage: true shows Edit/Account/Remove, NEVER Replace key.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Team Discord' }));
    expect(await screen.findByRole('menuitem', { name: 'Edit settings' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Replace key' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    // Add connection offers only connectionOwners (Personal + Engineering; NO Design, NO Server)
    // and only programs without required Vault fields (Own program only; Discord explained).
    await user.click(screen.getByRole('button', { name: 'Add connection' }));
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    expect(
      within(addDialog).getByText(/Whoever runs this program can write messages/)
    ).toBeVisible();
    expect(
      within(addDialog).getByText(/Discord require credentials stored in the Vault/)
    ).toBeVisible();
    expect(within(addDialog).queryByRole('radio', { name: 'Server' })).not.toBeInTheDocument();
    await user.click(within(addDialog).getByRole('radio', { name: 'Workspace' }));
    expect(within(addDialog).getByRole('button', { name: /Engineering/ })).toBeVisible();
    await user.click(within(addDialog).getByRole('button', { name: 'Cancel' }));

    // Open Edit dialog on Team Discord, then let a background refresh fail -> retained observation
    // immediately closes the open management dialog and hides management menus while Close channel stays usable.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Team Discord' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit settings' }));
    expect(await screen.findByRole('dialog', { name: 'Edit connection' })).toBeVisible();

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: accountChannelsKey });
    });
    expect(
      await screen.findByText(/connection management is disabled until the list refreshes/)
    ).toBeVisible();
    expect(screen.queryByRole('dialog', { name: 'Edit connection' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Connection actions for Team Discord' })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();

    // Closing one's own Channel stays available even while connection management is withheld.
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    expect(await screen.findByRole('menuitem', { name: 'Close channel' })).toBeEnabled();
  });

  it('never silently substitutes connection, Inbox all-Workspaces, or first Thread when editing destination', async () => {
    const user = userEvent.setup();
    const disabledTwoWay: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_disabled_2way',
      name: 'Disabled two-way',
      enabled: false,
      ready: false,
      input: true,
    };
    const agentChannelOnDisabled: ChannelRecord = {
      id: 'ch_agent_disabled',
      connection: disabledTwoWay.id,
      inside: {
        kind: 'agent',
        workspace: WS_ALPHA,
        thread: THREAD_ONE,
        target: 'assistant',
      },
      outside: { place: 'dm:1', sender: 'alex' },
      state: 'open',
      since: NOW_ISO,
      expiresAt: EXPIRES_FAR,
      problem: null,
    };
    const agentChannelMissingThread: ChannelRecord = {
      id: 'ch_agent_gone',
      connection: OWN_CONNECTION.id,
      inside: {
        kind: 'agent',
        workspace: WS_ALPHA,
        thread: THREAD_GONE,
        target: 'assistant',
      },
      outside: { place: 'dm:2', sender: 'alex' },
      state: 'open',
      since: NOW_ISO,
      expiresAt: EXPIRES_FAR,
      problem: null,
    };

    const updateMock = vi.fn().mockResolvedValue({ channel: agentChannelOnDisabled, code: null });
    const threadListMock = vi.fn().mockResolvedValue({
      items: [
        makeThread(THREAD_ONE, WS_ALPHA, { name: 'Alpha Thread' }),
        makeThread(THREAD_TWO, WS_ALPHA, { name: 'Beta Thread' }),
      ],
    });
    const client = makeClient({
      inventory: {
        channels: [agentChannelOnDisabled, agentChannelMissingThread],
        connections: [OWN_SEND_ONLY_CONNECTION, disabledTwoWay, OWN_CONNECTION],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
      overrides: {
        'thread.list': threadListMock,
        'channel.update': updateMock,
      },
    });
    renderScreen(client);

    // Case 1: Agent Channel on disabled two-way connection alongside enabled send-only connection.
    // Saving destination without changing anything must keep the exact Agent destination, NEVER Inbox all-Workspaces.
    const moreDisabled = await screen.findByRole('button', {
      name: 'More actions for Disabled two-way',
    });
    await user.click(moreDisabled);
    await user.click(await screen.findByRole('menuitem', { name: 'Change destination' }));
    const dialog1 = await screen.findByRole('dialog', { name: 'Change destination' });
    const save1 = within(dialog1).getByRole('button', { name: 'Save destination' });
    await waitFor(() => expect(save1).toBeEnabled());
    await user.click(save1);
    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledWith({
        id: agentChannelOnDisabled.id,
        change: {
          kind: 'inside',
          inside: {
            kind: 'agent',
            workspace: WS_ALPHA,
            thread: THREAD_ONE,
            target: 'assistant',
          },
        },
      })
    );

    // Case 2: Original Thread is missing from thread.list -> Save is disabled (never silently submits THREAD_ONE).
    updateMock.mockClear();
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change destination' }));
    const dialog2 = await screen.findByRole('dialog', { name: 'Change destination' });
    expect(
      await within(dialog2).findByText(/The current Thread is no longer available here/)
    ).toBeVisible();
    expect(within(dialog2).getByRole('button', { name: 'Save destination' })).toBeDisabled();
    expect(updateMock).not.toHaveBeenCalled();

    // Choosing Beta Thread explicitly + choosing Agent enables Save and sends THREAD_TWO.
    await selectPickerOption(user, dialog2, 'Thread', 'Beta Thread');
    await selectPickerOption(user, dialog2, 'Agent', 'Workspace Assistant');
    const save2 = within(dialog2).getByRole('button', { name: 'Save destination' });
    await waitFor(() => expect(save2).toBeEnabled());
    await user.click(save2);
    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledWith({
        id: agentChannelMissingThread.id,
        change: {
          kind: 'inside',
          inside: {
            kind: 'agent',
            workspace: WS_ALPHA,
            thread: THREAD_TWO,
            target: 'assistant',
          },
        },
      })
    );

    // Case 3: thread.list fails -> Save destination stays disabled (never submits hidden stale selection).
    updateMock.mockClear();
    threadListMock.mockRejectedValue(new ApiCallError(500, 'Thread service unavailable'));
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change destination' }));
    const dialog3 = await screen.findByRole('dialog', { name: 'Change destination' });
    expect(
      await within(dialog3).findByText("Couldn't load Threads for this Workspace.")
    ).toBeVisible();
    expect(within(dialog3).getByRole('button', { name: 'Save destination' })).toBeDisabled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('disambiguates identical Workspace, Connection, and Thread names and shows both ends before Close', async () => {
    const user = userEvent.setup();
    const connA: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_dup_111111',
      name: 'Bridge',
    };
    const connB: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_dup_222222',
      name: 'Bridge',
    };
    const channelInThreadOne: ChannelRecord = {
      id: 'ch_dup_1',
      connection: connA.id,
      inside: { kind: 'agent', workspace: WS_ALPHA, thread: THREAD_ONE, target: 'assistant' },
      outside: { place: 'dm:one', sender: 'alex' },
      state: 'open',
      since: NOW_ISO,
      expiresAt: EXPIRES_FAR,
      problem: null,
    };
    const channelInThreadTwo: ChannelRecord = {
      id: 'ch_dup_2',
      connection: connA.id,
      inside: { kind: 'agent', workspace: WS_ALPHA, thread: THREAD_TWO, target: 'assistant' },
      outside: { place: 'dm:two', sender: 'sam' },
      state: 'open',
      since: NOW_ISO,
      expiresAt: EXPIRES_FAR,
      problem: null,
    };

    const client = makeClient({
      inventory: {
        channels: [channelInThreadOne, channelInThreadTwo],
        connections: [connA, connB],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
      overrides: {
        'thread.list': vi.fn(async ({ workspaceId }) => ({
          items:
            workspaceId === WS_BETA
              ? [
                  makeThread(THREAD_ONE, WS_BETA, {
                    name: null,
                    preview: 'Daily notes',
                    updatedAt: NOW_ISO,
                  }),
                  makeThread(THREAD_TWO, WS_BETA, {
                    name: null,
                    preview: 'Daily notes',
                    updatedAt: LATER_ISO,
                  }),
                ]
              : [
                  makeThread(THREAD_ONE, WS_ALPHA, { name: 'Standup', updatedAt: NOW_ISO }),
                  makeThread(THREAD_TWO, WS_ALPHA, { name: 'Standup', updatedAt: LATER_ISO }),
                ],
        })),
      },
    });
    renderScreen(client, {
      workspaces: [
        { id: WS_ALPHA, name: 'Team' },
        { id: WS_BETA, name: 'Team' },
      ],
    });

    const thOneSuffix = THREAD_ONE.slice(-6);
    const thTwoSuffix = THREAD_TWO.slice(-6);
    const wsAlphaSuffix = WS_ALPHA.slice(-6);
    const wsBetaSuffix = WS_BETA.slice(-6);

    // Both Agent Channels show their distinct Thread discriminators on the page.
    expect(await screen.findByText(new RegExp(`Standup.*${thOneSuffix}`))).toBeVisible();
    expect(screen.getByText(new RegExp(`Standup.*${thTwoSuffix}`))).toBeVisible();

    // Close dialog names Connection, Inside (including Thread), and Outside end clearly.
    const moreButtons = screen.getAllByRole('button', { name: /More actions for Bridge.*111111/ });
    await user.click(moreButtons[1]!);
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    expect(within(closeDialog).getByText(new RegExp(`Standup.*${thTwoSuffix}`))).toBeVisible();
    expect(within(closeDialog).getByText('sam (dm:two)')).toBeVisible();
    await user.click(within(closeDialog).getByRole('button', { name: 'Cancel' }));

    // Open channel with duplicate Connection/Workspace/Thread names -> select the SECOND of each and verify exact IDs.
    await user.click(screen.getByRole('button', { name: 'Open channel' }));
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await selectPickerOption(user, openDialog, 'Connection', /222222/);
    await user.click(within(openDialog).getByRole('radio', { name: 'Agent in a Thread' }));
    await selectPickerOption(user, openDialog, 'Workspace', new RegExp(wsBetaSuffix));
    // Verify two untitled Threads in WS_BETA have distinct accessible names before switching to WS_ALPHA.
    const threadTrigger = await within(openDialog).findByRole('button', { name: /Thread/ });
    await user.click(threadTrigger);
    const betaListbox = await screen.findByRole('listbox');
    expect(
      within(betaListbox).getByRole('option', { name: new RegExp(`Untitled.*${thOneSuffix}`) })
    ).toBeVisible();
    expect(
      within(betaListbox).getByRole('option', { name: new RegExp(`Untitled.*${thTwoSuffix}`) })
    ).toBeVisible();
    await user.keyboard('{Escape}');
    // Switch Workspace to WS_ALPHA where the two "Standup" Threads live and pick the second Standup.
    await selectPickerOption(user, openDialog, 'Workspace', new RegExp(wsAlphaSuffix));
    await selectPickerOption(user, openDialog, 'Thread', new RegExp(`Standup.*${thTwoSuffix}`));
    await selectPickerOption(user, openDialog, 'Agent', 'Workspace Assistant');
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));

    await waitFor(() =>
      expect(client.operations['channel.open']).toHaveBeenCalledWith({
        connection: connB.id,
        inside: {
          kind: 'agent',
          workspace: WS_ALPHA,
          thread: THREAD_TWO,
          target: 'assistant',
        },
      })
    );
  });

  it('reports connection readiness and direction strictly from Core ready/input facts', async () => {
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
    const openOnDisabled: ChannelRecord = {
      ...OPEN_CHANNEL,
      id: 'ch_on_disabled',
      connection: disabledConn.id,
    };
    const openOnUnstarted: ChannelRecord = {
      ...OPEN_CHANNEL,
      id: 'ch_on_unstarted',
      connection: unstartedConn.id,
    };

    const client = makeClient({
      inventory: {
        channels: [openOnDisabled, openOnUnstarted],
        connections: [unstartedConn, disabledConn],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
    });
    const first = renderScreen(client);

    // Enabled + ready:false is Stopped (not Ready), Open channel is disabled, and open channels never claim delivering.
    expect(await screen.findByText('Direction not known yet')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeDisabled();
    expect(
      screen.queryByText('Open and delivering messages between both ends.')
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/This channel is open, but its connection is turned off/)
    ).toBeVisible();
    expect(
      screen.getByText(/This channel is open, but its connection program is not ready yet/)
    ).toBeVisible();
    first.unmount();

    // Independent own connection with ready: true and account: null shows Ready and drives confirmation form from connection.input.
    const accountlessTwoWay: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      id: 'conn_own_2way',
      name: 'Two-way own',
      ready: true,
      input: true,
      account: null,
    };
    const accountlessSendOnly: ChannelConnectionRecord = {
      ...OWN_SEND_ONLY_CONNECTION,
      id: 'conn_own_send',
      name: 'Send-only own',
      ready: true,
      input: false,
      account: null,
    };
    const client2 = makeClient({
      inventory: {
        channels: [],
        connections: [accountlessTwoWay, accountlessSendOnly],
        connectionOwners: [{ kind: 'user', id: USER_ID }],
        programs: PROGRAMS,
      },
    });
    renderScreen(client2);

    expect(await screen.findAllByText('Connected and ready to exchange messages.')).toHaveLength(2);
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Open channel' });

    await selectPickerOption(user, dialog, 'Connection', /Send-only own/);
    expect(within(dialog).getByLabelText('Destination address')).toBeVisible();
    expect(
      within(dialog).queryByRole('radio', { name: 'Agent in a Thread' })
    ).not.toBeInTheDocument();

    await selectPickerOption(user, dialog, 'Connection', /Two-way own/);
    expect(within(dialog).queryByLabelText('Destination address')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: 'Agent in a Thread' })).toBeVisible();
  });

  it('prevents duplicate non-idempotent add after 500 until list is checked, retains input on 400, and disables dialog submit when disconnected', async () => {
    const user = userEvent.setup();
    const addMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(400, 'Name already exists.'))
      .mockRejectedValueOnce(new ApiCallError(500, 'Gateway timeout'));
    const listMock = vi.fn().mockResolvedValue({
      channels: [],
      connections: [],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    });
    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.connection-add': addMock,
      },
    });
    const first = renderScreen(client);

    await screen.findByText('No connections yet');
    await user.click(screen.getAllByRole('button', { name: 'Add connection' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(dialog).getByLabelText('Name'), 'My bridge');

    // Definite 400 refusal retains typed non-secret name and leaves submit actionable.
    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));
    expect(await within(dialog).findByText('Name already exists.')).toBeVisible();
    expect(within(dialog).getByLabelText('Name')).toHaveValue('My bridge');
    expect(within(dialog).getByRole('button', { name: 'Add connection' })).toBeEnabled();

    // Unclear 500 disables submit until Check current list runs; zero duplicate add is possible.
    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));
    expect(
      await within(dialog).findByText(/Check the current list before trying again/)
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    expect(addMock).toHaveBeenCalledTimes(2);

    await user.click(within(dialog).getByRole('button', { name: 'Check current list' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      await screen.findByText(
        /List refreshed\. Check whether your previous change is already shown/
      )
    ).toBeVisible();
    first.unmount();

    // Disconnecting while a dialog is open shows notice inside the dialog and disables submit.
    const client2 = makeClient();
    const second = renderScreen(client2);
    await screen.findByText('No connections yet');
    await user.click(screen.getAllByRole('button', { name: 'Add connection' })[0]!);
    const dialog2 = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(dialog2).getByLabelText('Name'), 'Offline bridge');
    expect(within(dialog2).getByRole('button', { name: 'Add connection' })).toBeEnabled();

    const onlineSpy = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      expect(
        await within(dialog2).findByText('Disconnected. Changes are disabled until you reconnect.')
      ).toBeVisible();
      expect(within(dialog2).getByRole('button', { name: 'Add connection' })).toBeDisabled();
    } finally {
      onlineSpy.mockRestore();
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
    }
    second.unmount();
  });

  it('completes normal add, open/confirm incoming candidate, lifecycle actions, key rotation, and account signOut cleanup with zero secret retention', async () => {
    const user = userEvent.setup();
    const ROTATED_KEY = 'okch_FAKE_rotated_key_334455';
    const waitingWithCandidate: ChannelRecord = {
      id: 'ch_wait_in',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: { place: 'dm:99', sender: 'casey' },
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    let currentInventory: ChannelInventory = {
      channels: [],
      connections: [],
      connectionOwners: [{ kind: 'user', id: USER_ID }],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.connection-add': vi.fn(async (input) => {
          const created = { ...OWN_CONNECTION, name: input.name, owner: input.owner };
          currentInventory = { ...currentInventory, connections: [created] };
          return { connection: created, key: ONE_TIME_KEY };
        }),
        'channel.open': vi.fn(async () => {
          currentInventory = { ...currentInventory, channels: [waitingWithCandidate] };
          return { channel: { ...waitingWithCandidate, outside: null }, code: ONE_TIME_CODE };
        }),
        'channel.confirm': vi.fn(async () => {
          const opened: ChannelRecord = {
            ...waitingWithCandidate,
            state: 'open',
            expiresAt: EXPIRES_SOON,
          };
          currentInventory = { ...currentInventory, channels: [opened] };
          return opened;
        }),
        'channel.update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.channels.find((c) => c.id === id)!;
          const next: ChannelRecord =
            change.kind === 'pause'
              ? { ...prev, state: 'paused' }
              : change.kind === 'resume'
                ? { ...prev, state: 'open' }
                : change.kind === 'renew'
                  ? { ...prev, expiresAt: EXPIRES_FAR }
                  : prev;
          currentInventory = {
            ...currentInventory,
            channels: currentInventory.channels.map((c) => (c.id === id ? next : c)),
          };
          return { channel: next, code: null };
        }),
        'channel.close': vi.fn(async ({ id }) => {
          currentInventory = {
            ...currentInventory,
            channels: currentInventory.channels.filter((c) => c.id !== id),
          };
          return { id };
        }),
        'channel.connection-update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.connections.find((c) => c.id === id)!;
          if (change.kind === 'key') return { connection: prev, key: ROTATED_KEY };
          return { connection: prev, key: null };
        }),
        'channel.connection-remove': vi.fn(async ({ id }) => {
          currentInventory = {
            ...currentInventory,
            connections: currentInventory.connections.filter((c) => c.id !== id),
          };
          return { id };
        }),
      },
    });
    const view = renderScreen(client);

    // 1. Add connection -> show one-time key behind Reveal -> wipe on Done.
    await screen.findByText('No connections yet');
    await user.click(screen.getAllByRole('button', { name: 'Add connection' })[0]!);
    const addDialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(addDialog).getByLabelText('Name'), 'Signal bridge');
    await user.click(within(addDialog).getByRole('button', { name: 'Add connection' }));

    const keyDialog = await screen.findByRole('dialog', { name: 'Copy this connection key now' });
    expect(within(keyDialog).queryByLabelText('Connection key')).not.toBeInTheDocument();
    await user.click(within(keyDialog).getByRole('switch', { name: 'Reveal key' }));
    expect(within(keyDialog).getByLabelText('Connection key')).toHaveValue(ONE_TIME_KEY);
    await user.click(within(keyDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ONE_TIME_KEY);
    expect(JSON.stringify(view.queryClient.getQueryCache().findAll())).not.toContain(ONE_TIME_KEY);

    // 2. Open channel -> show one-time code -> wipe on Done -> confirm exact candidate with warning copy.
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const openDialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(openDialog).getByRole('button', { name: 'Start confirmation' }));
    const codeDialog = await screen.findByRole('dialog', {
      name: 'Send this confirmation code now',
    });
    await user.click(within(codeDialog).getByRole('switch', { name: 'Reveal confirmation code' }));
    expect(within(codeDialog).getByLabelText('Confirmation code')).toHaveValue(ONE_TIME_CODE);
    await user.click(within(codeDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ONE_TIME_CODE);

    expect(await screen.findByText('Accept only if this is you.')).toBeVisible();
    expect(screen.getByText('casey (dm:99)')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Confirm account' }));
    await waitFor(() =>
      expect(client.operations['channel.confirm']).toHaveBeenCalledWith({
        id: 'ch_wait_in',
        answer: { place: 'dm:99', sender: 'casey' },
      })
    );

    // 3. Pause, resume, renew, close channel.
    await user.click(await screen.findByRole('button', { name: 'Pause' }));
    await user.click(await screen.findByRole('button', { name: 'Resume' }));
    await user.click(await screen.findByRole('button', { name: 'Renew' }));
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    await user.click(within(closeDialog).getByRole('button', { name: 'Close channel' }));
    expect(await screen.findByText('Channel closed and access revoked.')).toBeVisible();

    // 4. Replace key on own connection shows rotated key once and clears on Done.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateConfirm = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    expect(
      within(rotateConfirm).getByText(/Existing channel confirmations stay in place/)
    ).toBeVisible();
    await user.click(within(rotateConfirm).getByRole('button', { name: 'Replace key' }));
    const rotatedDialog = await screen.findByRole('dialog', {
      name: 'Copy this connection key now',
    });
    await user.click(within(rotatedDialog).getByRole('switch', { name: 'Reveal key' }));
    expect(within(rotatedDialog).getByLabelText('Connection key')).toHaveValue(ROTATED_KEY);
    await user.click(within(rotatedDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ROTATED_KEY);

    // 5. Declare account change and remove connection.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Declare account change' }));
    const accountConfirm = await screen.findByRole('dialog', { name: 'Confirm account change?' });
    await user.click(
      within(accountConfirm).getByRole('button', { name: 'Confirm account change' })
    );
    expect(await screen.findByText(/Channels on it now stop until confirmed again/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove connection' }));
    const removeDialog = await screen.findByRole('dialog', { name: 'Remove connection?' });
    await user.click(within(removeDialog).getByRole('button', { name: 'Remove connection' }));
    expect(await screen.findByText('Connection "Signal bridge" removed.')).toBeVisible();
    expect(await axe(view.container)).toHaveNoViolations();
    view.unmount();

    // 6. Account signOut via useAccountMutation wipes all accountChannelsKey cache entries.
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
});
