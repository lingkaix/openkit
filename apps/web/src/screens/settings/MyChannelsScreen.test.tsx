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
const NOW_ISO = '2026-12-26T08:00:00.000Z';
const EXPIRES_FAR = '2027-12-26T08:00:00.000Z';
const EXPIRES_SOON = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();

const ONE_TIME_KEY = 'okch_FAKE_one_time_program_key_9012';
const ONE_TIME_CODE = 'okc_FAKE_one_time_code_789012';
const OUTGOING_CODE = 'okc_FAKE_outgoing_code_543210';

const PROGRAMS: ChannelProgramRecord[] = [
  { id: 'own', name: 'Own program', input: true, fields: [] },
  { id: 'discord', name: 'Discord', input: true, fields: [] },
  { id: 'email', name: 'Email', input: false, fields: [] },
];

const OWN_CONNECTION: ChannelConnectionRecord = {
  id: 'conn_own_1',
  name: 'Signal bridge',
  program: 'own',
  owner: { kind: 'user', id: USER_ID },
  enabled: true,
  account: 'bridge-acct-1',
  problem: null,
  lastRequestAt: NOW_ISO,
};

const SERVER_CONNECTION: ChannelConnectionRecord = {
  id: 'conn_srv_1',
  name: 'Team Discord',
  program: 'discord',
  owner: { kind: 'server' },
  enabled: true,
  account: 'bot-app-42',
  problem: null,
  lastRequestAt: NOW_ISO,
};

const EMAIL_CONNECTION: ChannelConnectionRecord = {
  id: 'conn_mail_1',
  name: 'Personal mail',
  program: 'email',
  owner: { kind: 'user', id: USER_ID },
  enabled: true,
  account: 'mailer@example.invalid',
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

function makeClient(
  options: {
    readonly inventory?: ChannelInventory;
    readonly canManageServerCredentials?: boolean;
    readonly meta?: () => Promise<unknown>;
    readonly overrides?: Partial<CoreClient['operations']>;
  } = {}
): CoreClient {
  const defaultInventory: ChannelInventory = options.inventory ?? {
    channels: [],
    connections: [],
    programs: PROGRAMS,
  };
  return {
    auth: { email: { signOut: vi.fn().mockResolvedValue({}) } },
    core: { meta: options.meta ?? vi.fn().mockResolvedValue({}) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
      'caller.read': vi.fn().mockResolvedValue({
        userId: USER_ID,
        credential: { kind: 'local', scope: null },
      }),
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: options.canManageServerCredentials ?? false,
        items: [],
      }),
      'thread.list': vi.fn().mockResolvedValue({
        items: [
          {
            id: THREAD_ONE,
            owner: { kind: 'workspace', workspaceId: WS_ALPHA },
            name: 'Release planning',
            preview: 'Release planning',
            status: 'active',
            entryPath: 'conversation',
            visibility: 'workspace',
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      }),
      'conversation.targets': vi.fn().mockResolvedValue({
        workspaceId: WS_ALPHA,
        threadId: THREAD_ONE,
        defaultTargetRef: 'assistant',
        targets: [
          {
            targetRef: 'assistant',
            kind: 'assistant',
            label: 'Workspace Assistant',
            description: null,
            availability: 'available',
            unavailableReason: null,
            threadId: THREAD_ONE,
            profileId: null,
            logicalModels: [],
            defaultLogicalModelId: null,
          },
          {
            targetRef: 'new-task:pi',
            kind: 'new-task-worker',
            label: 'New Task',
            description: null,
            availability: 'available',
            unavailableReason: null,
            threadId: null,
            profileId: null,
            logicalModels: [],
            defaultLogicalModelId: null,
          },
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
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  queryClient.setQueryData(accountAdmissionKey, {
    items: [
      {
        workspace: { id: WS_ALPHA, name: 'Engineering', kind: 'general', status: 'active' },
      },
      {
        workspace: { id: WS_BETA, name: 'Design', kind: 'general', status: 'active' },
      },
    ],
  });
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

  it('shows Access denied on 403 and an InlineAlert with Try again on load failure, never looking empty', async () => {
    const deniedClient = makeClient({
      overrides: {
        'channel.list': vi
          .fn()
          .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' })),
      },
    });
    const first = renderScreen(deniedClient);
    expect(await screen.findByText('Access denied')).toBeVisible();
    expect(screen.queryByText('No channels yet')).not.toBeInTheDocument();
    first.unmount();

    const listFailed = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(503, 'Unavailable', { code: 'unavailable' }))
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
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

  it('keeps loaded channels readable when disconnected and disables mutating actions', async () => {
    const client = makeClient({
      inventory: {
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
        programs: PROGRAMS,
      },
      meta: vi.fn().mockRejectedValue(new Error('offline')),
    });
    renderScreen(client);
    expect(await screen.findByText('Disconnected. Changes are disabled.')).toBeVisible();
    expect(screen.getByText('Inbox · All your Workspaces')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open channel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled();
  });

  it('adds a connection, shows its key once behind Reveal, and leaves zero secret in DOM or query/mutation caches after Done', async () => {
    const user = userEvent.setup();
    let currentInventory: ChannelInventory = {
      channels: [],
      connections: [],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.connection-add': vi.fn(async (input) => {
          currentInventory = {
            ...currentInventory,
            connections: [
              {
                ...OWN_CONNECTION,
                name: input.name,
                owner: input.owner,
                program: input.program,
              },
            ],
          };
          return { connection: currentInventory.connections[0]!, key: ONE_TIME_KEY };
        }),
      },
    });
    const { queryClient } = renderScreen(client);

    await screen.findByText('No connections yet');
    await user.click(screen.getAllByRole('button', { name: 'Add connection' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Add connection' });
    await user.type(within(dialog).getByLabelText('Name'), 'Signal bridge');
    await user.click(within(dialog).getByRole('button', { name: 'Add connection' }));

    await waitFor(() =>
      expect(client.operations['channel.connection-add']).toHaveBeenCalledWith({
        name: 'Signal bridge',
        owner: { kind: 'user', id: USER_ID },
        program: 'own',
        settings: {},
      })
    );

    const keyDialog = await screen.findByRole('dialog', { name: 'Copy this connection key now' });
    expect(within(keyDialog).queryByLabelText('Connection key')).not.toBeInTheDocument();
    await user.click(within(keyDialog).getByRole('switch', { name: 'Reveal key' }));
    expect(within(keyDialog).getByLabelText('Connection key')).toHaveValue(ONE_TIME_KEY);

    await user.click(within(keyDialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ONE_TIME_KEY);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(ONE_TIME_KEY);
    expect(JSON.stringify(queryClient.getMutationCache().getAll())).not.toContain(ONE_TIME_KEY);
  });

  it('opens an incoming channel, shows its one-time code once, confirms an arrived candidate, and clears the code after Done', async () => {
    const user = userEvent.setup();
    let currentInventory: ChannelInventory = {
      channels: [],
      connections: [OWN_CONNECTION],
      programs: PROGRAMS,
    };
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
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.open': vi.fn(async () => {
          currentInventory = {
            ...currentInventory,
            channels: [waitingWithCandidate],
          };
          return {
            channel: { ...waitingWithCandidate, outside: null },
            code: ONE_TIME_CODE,
          };
        }),
        'channel.confirm': vi.fn(async () => {
          const opened: ChannelRecord = {
            ...waitingWithCandidate,
            state: 'open',
            expiresAt: EXPIRES_FAR,
          };
          currentInventory = { ...currentInventory, channels: [opened] };
          return opened;
        }),
      },
    });
    const { queryClient } = renderScreen(client);

    await screen.findByText('No channels yet');
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(dialog).getByRole('button', { name: 'Start confirmation' }));

    await waitFor(() =>
      expect(client.operations['channel.open']).toHaveBeenCalledWith({
        connection: OWN_CONNECTION.id,
        inside: { kind: 'inbox', workspaces: null },
      })
    );

    const codeDialog = await screen.findByRole('dialog', {
      name: 'Send this confirmation code now',
    });
    await user.click(within(codeDialog).getByRole('switch', { name: 'Reveal confirmation code' }));
    expect(within(codeDialog).getByLabelText('Confirmation code')).toHaveValue(ONE_TIME_CODE);
    await user.click(within(codeDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ONE_TIME_CODE);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(ONE_TIME_CODE);
    expect(JSON.stringify(queryClient.getMutationCache().getAll())).not.toContain(ONE_TIME_CODE);

    // Arrived candidate is shown with place and sender and confirmed in one click.
    expect(await screen.findByText('casey (dm:99)')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Confirm account' }));
    await waitFor(() =>
      expect(client.operations['channel.confirm']).toHaveBeenCalledWith({
        id: 'ch_wait_in',
        answer: { place: 'dm:99', sender: 'casey' },
      })
    );
    expect(await screen.findByText('Channel confirmed and open.')).toBeVisible();
  });

  it('submits an outgoing confirmation code without keeping it in input state or caches', async () => {
    const user = userEvent.setup();
    let currentInventory: ChannelInventory = {
      channels: [
        {
          id: 'ch_mail_wait',
          connection: EMAIL_CONNECTION.id,
          inside: { kind: 'inbox', workspaces: null },
          outside: { place: 'alex@example.invalid', sender: 'alex@example.invalid' },
          state: 'waiting',
          since: NOW_ISO,
          expiresAt: null,
          problem: null,
        },
      ],
      connections: [EMAIL_CONNECTION],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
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

    const input = await screen.findByLabelText('Confirmation code');
    await user.type(input, OUTGOING_CODE);
    await user.click(screen.getByRole('button', { name: 'Confirm code' }));

    await waitFor(() =>
      expect(client.operations['channel.confirm']).toHaveBeenCalledWith({
        id: 'ch_mail_wait',
        answer: OUTGOING_CODE,
      })
    );
    expect(await screen.findByText('Channel confirmed and open.')).toBeVisible();
    expect(document.body.textContent).not.toContain(OUTGOING_CODE);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(OUTGOING_CODE);
    expect(JSON.stringify(queryClient.getMutationCache().getAll())).not.toContain(OUTGOING_CODE);
  });

  it('pauses, resumes, renews, closes a channel, and retries/removes a connection with visible confirmation', async () => {
    const user = userEvent.setup();
    const brokenConn: ChannelConnectionRecord = {
      ...OWN_CONNECTION,
      problem: 'Connection lost. Try again or replace the key.',
    };
    const brokenServerConn: ChannelConnectionRecord = {
      ...SERVER_CONNECTION,
      problem: 'Bot disconnected by server operator.',
    };
    const expiringChannel: ChannelRecord = {
      ...OPEN_CHANNEL,
      expiresAt: EXPIRES_SOON,
    };
    let currentInventory: ChannelInventory = {
      channels: [expiringChannel],
      connections: [brokenConn, brokenServerConn],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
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
        'channel.connection-retry': vi.fn(async ({ id }) => {
          const fixed = { ...OWN_CONNECTION, problem: null };
          currentInventory = {
            ...currentInventory,
            connections: currentInventory.connections.map((c) => (c.id === id ? fixed : c)),
          };
          return fixed;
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

    // Non-admin sees only one Try again button (for own broken connection, not server connection)
    // and no management menu on server connection, but can remove own connection.
    await screen.findByText('Connection lost. Try again or replace the key.');
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-retry']).toHaveBeenCalledWith({
        id: OWN_CONNECTION.id,
      })
    );

    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: OPEN_CHANNEL.id,
        change: { kind: 'pause' },
      })
    );
    expect(await screen.findByRole('button', { name: 'Resume' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: OPEN_CHANNEL.id,
        change: { kind: 'resume' },
      })
    );

    await user.click(await screen.findByRole('button', { name: 'Renew' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: OPEN_CHANNEL.id,
        change: { kind: 'renew' },
      })
    );

    // Close channel via overflow menu + confirmation dialog and confirm it disappears.
    await user.click(screen.getByRole('button', { name: 'More actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Close channel' }));
    const closeDialog = await screen.findByRole('dialog', { name: 'Close channel?' });
    await user.click(within(closeDialog).getByRole('button', { name: 'Close channel' }));
    await waitFor(() =>
      expect(client.operations['channel.close']).toHaveBeenCalledWith({ id: OPEN_CHANNEL.id })
    );
    expect(await screen.findByText('Channel closed and access revoked.')).toBeVisible();
    expect(await screen.findByText('No channels yet')).toBeVisible();

    // Non-admin does not see management menu on server connection, but can remove own connection.
    expect(
      screen.queryByRole('button', { name: 'Connection actions for Team Discord' })
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove connection' }));
    const removeDialog = await screen.findByRole('dialog', { name: 'Remove connection?' });
    await user.click(within(removeDialog).getByRole('button', { name: 'Remove connection' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-remove']).toHaveBeenCalledWith({
        id: OWN_CONNECTION.id,
      })
    );
    expect(await screen.findByText('Connection "Signal bridge" removed.')).toBeVisible();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it('clears channel inventory on account transition so another user never sees prior connections', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    const listKey = [...accountChannelsKey, 'list'];
    queryClient.setQueryData(listKey, {
      channels: [OPEN_CHANNEL],
      connections: [OWN_CONNECTION],
      programs: PROGRAMS,
    });
    const firstClient = makeClient();
    const transition = renderHook(() => useAccountMutation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={firstClient}>{children}</CoreClientProvider>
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
    expect(queryClient.getQueryData(listKey)).toBeUndefined();
    transition.unmount();

    const nextClient = makeClient({
      inventory: { channels: [], connections: [], programs: PROGRAMS },
      overrides: {
        'caller.read': vi.fn().mockResolvedValue({
          userId: OTHER_USER_ID,
          credential: { kind: 'local', scope: null },
        }),
      },
    });
    renderScreen(nextClient, queryClient);
    expect(await screen.findByText('No channels yet')).toBeVisible();
    expect(screen.queryByText('Signal bridge')).not.toBeInTheDocument();
  });

  it('supports opening an Agent channel by selecting Workspace, Thread, and an in-Thread agent (excluding new-task-worker)', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      inventory: {
        channels: [],
        connections: [OWN_CONNECTION],
        programs: PROGRAMS,
      },
    });
    renderScreen(client);

    await screen.findByText('No channels yet');
    await user.click(screen.getAllByRole('button', { name: 'Open channel' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Open channel' });
    await user.click(within(dialog).getByRole('radio', { name: 'Agent in a Thread' }));

    await waitFor(() =>
      expect(client.operations['thread.list']).toHaveBeenCalledWith(
        { workspaceId: WS_ALPHA },
        expect.anything()
      )
    );
    await waitFor(() =>
      expect(client.operations['conversation.targets']).toHaveBeenCalledWith(
        { workspaceId: WS_ALPHA, threadId: THREAD_ONE },
        expect.anything()
      )
    );

    const submit = within(dialog).getByRole('button', { name: 'Start confirmation' });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);

    await waitFor(() =>
      expect(client.operations['channel.open']).toHaveBeenCalledWith({
        connection: OWN_CONNECTION.id,
        inside: {
          kind: 'agent',
          workspace: WS_ALPHA,
          thread: THREAD_ONE,
          target: 'assistant',
        },
      })
    );
  });

  it('supports changing both ends of a channel, editing connection settings, replacing a key once, and declaring an account change', async () => {
    const user = userEvent.setup();
    const ROTATED_KEY = 'okch_FAKE_rotated_key_334455';
    const NEW_OUTSIDE_CODE = 'okc_FAKE_outside_code_112233';
    const waitingNoCandidate: ChannelRecord = {
      id: 'ch_wait_fresh',
      connection: OWN_CONNECTION.id,
      inside: { kind: 'inbox', workspaces: null },
      outside: null,
      state: 'waiting',
      since: NOW_ISO,
      expiresAt: null,
      problem: null,
    };
    let currentInventory: ChannelInventory = {
      channels: [waitingNoCandidate],
      connections: [OWN_CONNECTION],
      programs: PROGRAMS,
    };
    const client = makeClient({
      overrides: {
        'channel.list': vi.fn(async () => currentInventory),
        'channel.update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.channels.find((c) => c.id === id)!;
          if (change.kind === 'outside') {
            return { channel: prev, code: NEW_OUTSIDE_CODE };
          }
          if (change.kind === 'inside') {
            const next = { ...prev, inside: change.inside };
            currentInventory = { ...currentInventory, channels: [next] };
            return { channel: next, code: null };
          }
          throw new ApiCallError(500, 'Unexpected upstream timeout');
        }),
        'channel.connection-update': vi.fn(async ({ id, change }) => {
          const prev = currentInventory.connections.find((c) => c.id === id)!;
          if (change.kind === 'settings') {
            const next = { ...prev, name: change.name, enabled: change.enabled };
            currentInventory = { ...currentInventory, connections: [next] };
            return { connection: next, key: null };
          }
          if (change.kind === 'key') {
            return { connection: prev, key: ROTATED_KEY };
          }
          return { connection: prev, key: null };
        }),
      },
    });
    const { queryClient } = renderScreen(client);

    // Request new code on waiting channel without candidate -> shows one-time code, wipes on Done.
    await user.click(await screen.findByRole('button', { name: 'Request new code' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: waitingNoCandidate.id,
        change: { kind: 'outside', connection: OWN_CONNECTION.id },
      })
    );
    const codeDialog = await screen.findByRole('dialog', {
      name: 'Send this confirmation code now',
    });
    await user.click(within(codeDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(NEW_OUTSIDE_CODE);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(NEW_OUTSIDE_CODE);

    // Edit connection settings (rename + keep settings empty).
    await user.click(screen.getByRole('button', { name: 'Connection actions for Signal bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit settings' }));
    const editDialog = await screen.findByRole('dialog', { name: 'Edit connection' });
    const nameField = within(editDialog).getByLabelText('Name');
    await user.clear(nameField);
    await user.type(nameField, 'Home bridge');
    await user.click(within(editDialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-update']).toHaveBeenCalledWith({
        id: OWN_CONNECTION.id,
        change: { kind: 'settings', name: 'Home bridge', settings: {}, enabled: true },
      })
    );

    // Replace connection key -> shows rotated key once behind Reveal, clears on Done.
    await user.click(
      await screen.findByRole('button', { name: 'Connection actions for Home bridge' })
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Replace key' }));
    const rotateConfirm = await screen.findByRole('dialog', { name: 'Replace connection key?' });
    await user.click(within(rotateConfirm).getByRole('button', { name: 'Replace key' }));
    await waitFor(() =>
      expect(client.operations['channel.connection-update']).toHaveBeenCalledWith({
        id: OWN_CONNECTION.id,
        change: { kind: 'key' },
      })
    );
    const rotatedDialog = await screen.findByRole('dialog', {
      name: 'Copy this connection key now',
    });
    await user.click(within(rotatedDialog).getByRole('switch', { name: 'Reveal key' }));
    expect(within(rotatedDialog).getByLabelText('Connection key')).toHaveValue(ROTATED_KEY);
    await user.click(within(rotatedDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(ROTATED_KEY);
    expect(JSON.stringify(queryClient.getQueryCache().findAll())).not.toContain(ROTATED_KEY);

    // Declare account change -> calls kind: 'account'.
    await user.click(screen.getByRole('button', { name: 'Connection actions for Home bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Declare account change' }));
    const accountConfirm = await screen.findByRole('dialog', {
      name: 'Confirm account change?',
    });
    await user.click(
      within(accountConfirm).getByRole('button', { name: 'Confirm account change' })
    );
    await waitFor(() =>
      expect(client.operations['channel.connection-update']).toHaveBeenCalledWith({
        id: OWN_CONNECTION.id,
        change: { kind: 'account' },
      })
    );
    expect(await screen.findByText(/Channels on it now require confirmation again/)).toBeVisible();

    // Change channel destination (inside) via More actions -> saves selected Workspaces.
    await user.click(screen.getByRole('button', { name: 'More actions for Home bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change destination' }));
    const insideDialog = await screen.findByRole('dialog', { name: 'Change destination' });
    await user.click(within(insideDialog).getByRole('radio', { name: 'Selected Workspaces only' }));
    await user.click(within(insideDialog).getByRole('button', { name: 'Save destination' }));
    await waitFor(() =>
      expect(client.operations['channel.update']).toHaveBeenCalledWith({
        id: waitingNoCandidate.id,
        change: { kind: 'inside', inside: { kind: 'inbox', workspaces: [WS_ALPHA] } },
      })
    );

    // Change outside end via More actions -> shows fresh one-time confirmation code and clears it.
    await user.click(screen.getByRole('button', { name: 'More actions for Home bridge' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Change outside end' }));
    const outsideDialog = await screen.findByRole('dialog', { name: 'Change outside end' });
    await user.click(within(outsideDialog).getByRole('button', { name: 'Start confirmation' }));
    const freshCodeDialog = await screen.findByRole('dialog', {
      name: 'Send this confirmation code now',
    });
    await user.click(within(freshCodeDialog).getByRole('button', { name: 'Done' }));
    expect(document.body.textContent).not.toContain(NEW_OUTSIDE_CODE);
  });

  it('shows honest unknown-outcome guidance on 500 and clears observed state when a mutation returns 403', async () => {
    const user = userEvent.setup();
    const listMock = vi
      .fn()
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
        programs: PROGRAMS,
      })
      .mockResolvedValueOnce({
        channels: [OPEN_CHANNEL],
        connections: [OWN_CONNECTION],
        programs: PROGRAMS,
      })
      .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' }));
    const updateMock = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Upstream crashed'))
      .mockRejectedValue(new ApiCallError(403, 'Forbidden', { code: 'forbidden' }));

    const client = makeClient({
      overrides: {
        'channel.list': listMock,
        'channel.update': updateMock,
      },
    });
    renderScreen(client);

    await user.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(
      await screen.findByText(
        "We couldn't confirm whether that change finished. Refresh and check the list before trying again."
      )
    ).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Pause' }));
    expect(await screen.findByText('Access denied')).toBeVisible();
    expect(screen.queryByText('Inbox · All your Workspaces')).not.toBeInTheDocument();
  });
});
