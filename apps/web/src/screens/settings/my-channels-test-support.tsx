import type { CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, type ReactNode } from 'react';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { AccountScope } from '../account/AccountScope';
import { AccountBoundary } from '../account/SignInScreen';
import { accountAdmissionKey, useAccountMutation } from '../account/session';
import { MyChannelsScreen } from './MyChannelsScreen';
import type {
  Channel,
  ChannelList,
  Connection,
  CredentialList,
  DesktopOffer,
  DesktopPair,
  PairList,
  WorkspaceMemberList,
} from './my-channels-model';

export const ME = allocateEntityId('usr');
export const SOMEBODY = allocateEntityId('usr');
export const THIRD_MEMBER = allocateEntityId('usr');
export const MY_GRANT = allocateEntityId('tok');
export const MY_OTHER_GRANT = allocateEntityId('tok');
export const PEER_GRANT = allocateEntityId('tok');
export const [ALPHA, BETA, LOST_1, LOST_2] = [1, 2, 3, 4].map(() => allocateEntityId('ws'));
export const T1 = '2026-12-26T08:00:00.000Z';
export const T2 = '2026-12-26T08:01:00.000Z';
export const SOON = '2026-12-26T08:10:00.000Z';
export const FUTURE = '2030-12-26T08:00:00.000Z';
export const KEY = 'fixture-key-1111';
export const CODE = 'fixture-code-2222';
export const TYPED = 'fixture-typed-3333';

export const accessTokenItem = (
  tokenId: string,
  ownerUserId: string,
  scope: 'user' | 'workspace' | 'workspace-readonly' | 'server-admin' = 'workspace',
  workspaceIds: string[] = [ALPHA!]
): CredentialList['items'][number] => ({
  kind: 'access-token',
  id: tokenId,
  integrationId: null,
  record: {
    tokenId,
    ownerUserId,
    scope,
    workspaceIds,
    status: 'active',
    issuedAt: T1,
    expiresAt: FUTURE,
    revokedAt: null,
    predecessorTokenId: null,
    rotatedGraceExpiresAt: null,
    lastUsedAt: null,
    lastUsedEntry: null,
    lastUsedSource: null,
  },
});

export const pendingOffer: DesktopOffer = {
  id: 'pair-1',
  binding: 'bind-1',
  owner: ME,
  workspaceId: ALPHA!,
  first: { user: ME, grant: MY_GRANT },
  peerUser: SOMEBODY,
  second: null,
  sendLimit: 2,
  replacesId: null,
  expiresAt: FUTURE,
};

export const acceptedOffer: DesktopOffer = {
  ...pendingOffer,
  second: { user: SOMEBODY, grant: PEER_GRANT },
};

export const openPair: DesktopPair = {
  id: 'pair-1',
  binding: 'bind-1',
  owner: ME,
  workspaceId: ALPHA!,
  ends: [
    { user: ME, grant: MY_GRANT },
    { user: SOMEBODY, grant: PEER_GRANT },
  ],
  state: 'open',
  pausedBy: 'neither',
  sendLimit: 2,
  used: 0,
  remaining: 2,
  uncertain: 0,
  since: T1,
  expiresAt: FUTURE,
  problem: null,
};

export const bridge: Connection = {
  id: 'conn-1',
  name: 'Bridge',
  program: 'own',
  owner: { kind: 'user', id: ME },
  enabled: true,
  canManage: true,
  ready: true,
  input: true,
  account: null,
  problem: null,
  lastRequestAt: null,
};
export const mailer: Connection = { ...bridge, id: 'conn-2', name: 'Mailer', input: false };
export const open: Channel = {
  id: 'channel-1',
  connection: bridge.id,
  inside: { kind: 'inbox', workspaces: null },
  outside: { place: 'dm:42', sender: 'alex' },
  state: 'open',
  since: T1,
  expiresAt: '2027-12-26T08:00:00.000Z',
  problem: null,
};
export const AGENT: Channel['inside'] = {
  kind: 'agent',
  workspace: ALPHA!,
  thread: allocateEntityId('th'),
  target: 'worker',
};
export const waiting: Channel = { ...open, outside: null, state: 'waiting', expiresAt: SOON };

export const listOf = (part: Partial<ChannelList> = {}): ChannelList => ({
  channels: [],
  connections: [bridge],
  connectionOwners: [{ kind: 'user', id: ME }],
  programs: [
    { id: 'own', name: 'Own program', fields: [] },
    {
      id: 'chat',
      name: 'Chat service',
      fields: [{ name: 'token', label: 'Token', secret: true, required: true }],
    },
  ],
  ...part,
});

/** Does something and lets everything arrive on the page that follows from it at once. */
export const settle = (does: () => void) =>
  act(async () => {
    does();
    await new Promise((done) => setTimeout(done, 5));
  });

/** A page on an imitated Core whose list a test can change at any time. */
export function setup(
  list: ChannelList,
  workspaces: [string, string][] = [[ALPHA!, 'Alpha']],
  initial?: {
    readonly pairs?: PairList;
    readonly credentials?: CredentialList;
    readonly members?: Readonly<Record<string, WorkspaceMemberList['items']>>;
    readonly userId?: string;
  }
) {
  const userId = initial?.userId ?? ME;
  const core = {
    list: vi.fn(async (): Promise<ChannelList> => core.now),
    now: list,
    pairList: vi.fn(async (): Promise<PairList> => core.nowPairs),
    nowPairs: initial?.pairs ?? { pairs: [], offers: [] },
    credentials: vi.fn(
      async (): Promise<CredentialList> =>
        initial?.credentials ?? { items: [], canManageServerCredentials: false }
    ),
    memberList: vi.fn(
      async ({ workspaceId }: { workspaceId: string }): Promise<WorkspaceMemberList> => ({
        items: initial?.members?.[workspaceId] ?? [],
      })
    ),
    caller: vi.fn(async () => ({ userId, credential: { kind: 'local', scope: null } })),
    open: vi.fn(async (): Promise<unknown> => ({ channel: waiting, code: CODE })),
    confirm: vi.fn(async (): Promise<unknown> => open),
    update: vi.fn(async (): Promise<unknown> => ({ channel: open, code: null })),
    close: vi.fn(async (): Promise<unknown> => ({ id: open.id })),
    add: vi.fn(async (): Promise<unknown> => ({ connection: bridge, key: KEY })),
    change: vi.fn(async (): Promise<unknown> => ({ connection: bridge, key: null })),
    retry: vi.fn(async (): Promise<unknown> => bridge),
    remove: vi.fn(async (): Promise<unknown> => ({ id: bridge.id })),
    pairPropose: vi.fn(async (): Promise<unknown> => ({ offer: pendingOffer })),
    pairAccept: vi.fn(async (): Promise<unknown> => ({ offer: acceptedOffer })),
    pairConfirm: vi.fn(async (): Promise<unknown> => ({ pair: openPair })),
    pairUpdate: vi.fn(
      async (): Promise<unknown> => ({ pair: { ...openPair, state: 'paused', pausedBy: 'you' } })
    ),
    pairClose: vi.fn(async (): Promise<unknown> => ({ id: openPair.id })),
  };
  const client = {
    auth: { email: { signIn: vi.fn(async () => ({})), signOut: vi.fn(async () => ({})) } },
    core: { meta: vi.fn(async () => ({})) },
    operations: {
      'workspace.list': vi.fn(async () => admission),
      'workspace.member-list': core.memberList,
      'credential.list': core.credentials,
      'caller.read': core.caller,
      'channel.list': core.list,
      'channel.pair-list': core.pairList,
      'channel.open': core.open,
      'channel.confirm': core.confirm,
      'channel.update': core.update,
      'channel.close': core.close,
      'channel.connection-add': core.add,
      'channel.connection-update': core.change,
      'channel.connection-retry': core.retry,
      'channel.connection-remove': core.remove,
      'channel.pair-propose': core.pairPropose,
      'channel.pair-accept': core.pairAccept,
      'channel.pair-confirm': core.pairConfirm,
      'channel.pair-update': core.pairUpdate,
      'channel.pair-close': core.pairClose,
    },
  } as unknown as CoreClient;
  const admission = { items: workspaces.map(([id, name]) => ({ workspace: { id, name } })) };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(accountAdmissionKey, admission);
  /** What React committed to the page, one entry for each commit. */
  const commits: string[] = [];
  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>{children}</CoreClientProvider>
    </QueryClientProvider>
  );
  const show = () =>
    render(
      <Profiler id="page" onRender={() => commits.push(document.body.textContent ?? '')}>
        <MyChannelsScreen />
      </Profiler>,
      { wrapper }
    );
  const read = () =>
    act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['settings', 'my-channels'] });
    });
  return {
    core,
    queryClient,
    showAccount: () =>
      renderHook(() => useAccountMutation(), {
        wrapper: ({ children }) =>
          wrapper({
            children: (
              <AccountScope>
                {children}
                <AccountBoundary>
                  <MyChannelsScreen />
                </AccountBoundary>
              </AccountScope>
            ),
          }),
      }).result,
    commits,
    user: userEvent.setup(),
    show,
    /** The list changes in Core and the page reads it. */
    async become(next: Partial<ChannelList & PairList>) {
      const { pairs, offers, ...channelsPart } = next;
      core.now = { ...core.now, ...channelsPart };
      core.nowPairs = {
        pairs: pairs ?? core.nowPairs.pairs,
        offers: offers ?? core.nowPairs.offers,
      };
      await read();
    },
    checkIdentity: () =>
      settle(() => void queryClient.invalidateQueries({ queryKey: ['account', 'session-user'] })),
  };
}
export type Page = ReturnType<typeof setup>;

export const button = (name: string | RegExp) => screen.getByRole('button', { name });
export const dialog = () => within(screen.getByRole('dialog'));
export const press = (page: Page, name: string | RegExp) => page.user.click(button(name));
export const send = (page: Page, name: string) =>
  page.user.click(dialog().getByRole('button', { name }));
export async function choose(page: Page, row: string, action: string) {
  await page.user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await page.user.click(await screen.findByRole('menuitem', { name: action }));
}
export const ON_BRIDGE = 'channel on connection named Bridge';
export const BRIDGE = 'connection named Bridge';
