import { ApiCallError, type CoreClient } from '@openkit/core-client';
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { DisconnectedBanner } from '../../app/DisconnectedBanner';
import { readSentChanges, sentChanges } from '../../app/sent-change';
import { deferred } from '../../test/deferred';
import { unknownOutcome } from '../../test/sent-change';
import { AccountScope } from '../account/AccountScope';
import { AccountBoundary } from '../account/SignInScreen';
import {
  accountAdmissionKey,
  useAccountAdmission,
  useAccountIdentity,
  useAccountMutation,
} from '../account/session';
import { useComposerWorkerEnvironments } from '../chat/data';
import { claimCrossTabToast } from '../chat/timeline/toast-broadcast';
import { useAppSearch } from '../operations/data';
import { MyAdminAccessScreen } from './MyAdminAccessScreen';

const OPERATIONS = ['signIn', 'signUp', 'signOut'] as const;
const WORKSPACE = 'ws_00000000-0000-7000-8000-000000000001';
const THREAD = 'th_00000000-0000-7000-8000-000000000001';

/** The account actions that the page always has. */
function AccountActions() {
  useAccountAdmission();
  const mutation = useAccountMutation();
  return (
    <>
      {OPERATIONS.map((operation) => (
        <button
          key={operation}
          type="button"
          onClick={() => mutation.mutate({ operation, email: '', password: '', name: '' })}
        >
          {operation}
        </button>
      ))}
      {mutation.isError ? <p role="alert">{mutation.error.message}</p> : null}
    </>
  );
}

/** One page with a view beside the real account actions. Only the transports are stand-ins. */
function accountPage(view: ReactElement, operations: Partial<CoreClient['operations']>) {
  // What was read stays fresh, so only a change of the account can bring a new read.
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: Infinity } },
  });
  const auth = {
    signIn: vi.fn().mockResolvedValue(undefined),
    signUp: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
  };
  const admission = vi.fn(async () => ({ items: [] }));
  const client = {
    auth: { email: auth },
    core: { meta: async () => ({}) },
    operations: { 'workspace.list': admission, ...operations },
  } as unknown as CoreClient;
  const tree = (isShown: boolean) => (
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <AccountScope>
          <AccountActions />
          {isShown ? view : null}
        </AccountScope>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  const page = render(tree(true));
  return {
    client,
    auth,
    /** Opens the view again. */
    reopen: () => {
      page.rerender(tree(false));
      page.rerender(tree(true));
    },
    change: async (operation: (typeof OPERATIONS)[number]) => {
      await waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole('button', { name: operation }));
      await waitFor(() => expect(admission).toHaveBeenCalledTimes(2));
      expect(auth[operation]).toHaveBeenCalledTimes(1);
    },
  };
}

/** What the composer of a conversation offers under Sandbox. */
function SandboxesOfTheComposer() {
  const { items, onBrowse, status } = useComposerWorkerEnvironments(WORKSPACE, null);
  return (
    <>
      <button type="button" onClick={onBrowse}>
        Sandboxes
      </button>
      {status === 'ready' ? (
        <p>Offered: {items.map(({ sourceLabel }) => sourceLabel).join(', ')}</p>
      ) : null}
    </>
  );
}

const openSandboxes = () => userEvent.click(screen.getByRole('button', { name: 'Sandboxes' }));

/** A Sandbox that everybody in the Workspace may use, from a Thread that not everybody may see. */
const sandboxes = {
  items: [
    {
      contributors: [{ purpose: 'work', threadId: THREAD }],
      createdAt: '2026-12-01T00:00:00.000Z',
      layoutDigest: 'layout',
      revision: 1,
      state: 'idle',
      storageRef: 'storage-one',
    },
  ],
  nextCursor: null,
};
const privateThread = { items: [{ id: THREAD, name: 'Private plans', preview: '' }] };

/** Builds redacted owned-token metadata without token credentials. */
function adminRows(ownerUserId: string, tokenIds: string[]) {
  return {
    defaultTokenId: tokenIds[0],
    items: tokenIds.map((tokenId, index) => ({
      tokenId,
      ownerUserId,
      scope: 'server-admin' as const,
      workspaceIds: [],
      status: 'active' as const,
      issuedAt: new Date(
        Date.UTC(2026, 7, ownerUserId === 'current-user' ? 31 : 28 + index)
      ).toISOString(),
      expiresAt: '2099-08-30T00:00:00.000Z',
      revokedAt: null,
      predecessorTokenId: null,
      rotatedGraceExpiresAt: null,
      lastUsedAt: null,
      lastUsedEntry: null,
      lastUsedSource: null,
    })),
  };
}

describe('a change of the account', () => {
  it('does not show the late answer to a choice of the person before', async () => {
    const oldRows = adminRows('previous-user', ['previous-default', 'previous-selection']);
    const currentRows = adminRows('current-user', ['current-default']);
    const selection = deferred<ReturnType<typeof adminRows>>();
    const select = vi.fn(() => selection.promise);
    const page = accountPage(<MyAdminAccessScreen />, {
      'token.my-admin-list': vi.fn().mockResolvedValueOnce(oldRows).mockResolvedValue(currentRows),
      'token.my-admin-default': select,
    });
    const issued = ({ issuedAt }: { issuedAt: string }) =>
      `Issued ${new Date(issuedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' })}`;
    await screen.findByText(issued(oldRows.items[1]!));
    await userEvent.click(screen.getByRole('button', { name: 'Use as default' }));
    await waitFor(() => expect(select).toHaveBeenCalledTimes(1));

    await page.change('signIn');
    page.reopen();
    await screen.findByText(issued(currentRows.items[0]!));
    await act(async () => {
      selection.resolve({ ...oldRows, defaultTokenId: 'previous-selection' });
      await selection.promise;
    });
    expect(await screen.findByText(issued(currentRows.items[0]!))).toBeVisible();
    for (const row of oldRows.items) expect(screen.queryByText(issued(row))).toBeNull();
  });

  it.each(
    OPERATIONS.flatMap((operation) =>
      (['was read', 'is still on its way'] as const).map((state) => [operation, state] as const)
    )
  )(
    'offers no Sandbox and no Thread name of the person before in the same Workspace: %s while the list %s',
    async (operation, state) => {
      const late = deferred<typeof sandboxes>();
      const nextSandboxes = deferred<typeof sandboxes>();
      const nextThreads = deferred<{ items: never[] }>();
      let isNext = false;
      const list = vi.fn(() => {
        if (isNext) return nextSandboxes.promise;
        return state === 'was read' ? Promise.resolve(sandboxes) : late.promise;
      });
      const threads = vi.fn(() => (isNext ? nextThreads.promise : Promise.resolve(privateThread)));
      const page = accountPage(<SandboxesOfTheComposer />, {
        'worker-environment.list': list,
        'thread.list': threads,
      } as unknown as Partial<CoreClient['operations']>);
      await openSandboxes();
      if (state === 'was read') await screen.findByText('Offered: Private plans');
      else await waitFor(() => expect(list).toHaveBeenCalledTimes(1));

      isNext = true;
      await page.change(operation);
      page.reopen();
      await openSandboxes();
      await act(async () => late.resolve(sandboxes));
      expect(screen.queryByText(/Offered/)).toBeNull();
      await act(async () => nextSandboxes.resolve(sandboxes));
      expect(screen.queryByText(/Private plans/)).toBeNull();
      await act(async () => nextThreads.resolve({ items: [] }));
      expect(await screen.findByText('Offered: Authorized conversation')).toBeVisible();
    }
  );

  it.each(
    OPERATIONS.flatMap((operation) =>
      (['was read', 'is still on its way'] as const).map((state) => [operation, state] as const)
    )
  )(
    'that fails leaves the person what they had: %s while the list %s',
    async (operation, state) => {
      const answer = deferred<typeof sandboxes>();
      const list = vi.fn(() => answer.promise);
      const page = accountPage(<SandboxesOfTheComposer />, {
        'worker-environment.list': list,
        'thread.list': async () => privateThread,
      } as unknown as Partial<CoreClient['operations']>);
      page.auth[operation].mockRejectedValue(new Error('No connection.'));
      await openSandboxes();
      if (state === 'was read') {
        answer.resolve(sandboxes);
        await screen.findByText('Offered: Private plans');
      }
      await userEvent.click(screen.getByRole('button', { name: operation }));
      expect(await screen.findByRole('alert')).toHaveTextContent(unknownOutcome.accountResult);

      page.reopen();
      await openSandboxes();
      answer.resolve(sandboxes);
      expect(await screen.findByText('Offered: Private plans')).toBeVisible();
      expect(list).toHaveBeenCalledTimes(1);
    }
  );
});

/** What Core lists for one person: the personal Workspace, and the one that both people share. */
const workspacesOf = (userId: string) => ({
  items: [
    { kind: 'personal', id: `ws_of_${userId}`, isOwner: true, ownerUserId: userId },
    { kind: 'general', id: WORKSPACE, isOwner: false, ownerUserId: 'somebody-else' },
  ].map(({ id, kind, isOwner, ownerUserId }) => ({
    accessCause: 'membership',
    isOwner,
    membershipRevision: 1,
    membershipStatus: 'active',
    ownerUserId,
    registryRevision: 1,
    workspace: {
      counts: { artifactCount: 0, knowledgeEntryCount: 0, threadCount: 0 },
      createdAt: '2026-12-01T00:00:00.000Z',
      id,
      kind,
      name: id,
      status: 'active',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  })),
});

function CurrentPerson() {
  const identity = useAccountIdentity();
  return <p>{identity.data?.userId}</p>;
}

/** The composer behind the account gate. Core answers for whoever is signed in when it is asked. */
function guardedPage(extra?: ReactElement) {
  const core = {
    person: 'first' as 'first' | 'second' | null,
    isLost: false,
    /** Holds the next checks of the account until it settles. */
    check: Promise.resolve(),
    sandboxes: vi.fn(async (): Promise<unknown> => sandboxes),
    threads: vi.fn(async (): Promise<unknown> => privateThread),
  };
  const ask = async <Answer,>(answer: (userId: string) => Answer) => {
    if (core.isLost) throw new TypeError('Failed to fetch');
    if (!core.person) throw new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });
    return answer(core.person);
  };
  const admission = vi.fn(async () => {
    await core.check;
    return ask(workspacesOf);
  });
  const client = {
    auth: {
      email: {
        registrationOpen: async () => ({ open: false }),
        getSession: () => ask((id) => ({ user: { id } })),
      },
    },
    core: {
      meta: async () => {
        if (core.isLost) throw new TypeError('Failed to fetch');
        return {};
      },
    },
    operations: {
      'workspace.list': admission,
      'caller.read': () => ask((userId) => ({ userId, credential: { kind: 'session' } })),
      'worker-environment.list': () => ask(() => core.sandboxes()),
      'thread.list': () => ask(() => core.threads()),
    },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        // What was read stays fresh. Only the account is checked again on a return to the page.
        staleTime: ({ queryKey }) => (queryKey[0] === accountAdmissionKey[0] ? 0 : Infinity),
      },
    },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={client}>
        <DisconnectedBanner />
        <AccountBoundary>
          {extra}
          <SandboxesOfTheComposer />
        </AccountBoundary>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { admission, core };
}

/** Coming back to the page makes it check the account again. */
function returnToThePage() {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
}

/** Gives the page the time to show an answer that it just got. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

/**
 * Holds what Core answers next. The returned check opens the list as the second person, who sees
 * only what Core answers to that person, although both people share the Workspace.
 */
function holdAnswersToTheSecondPerson(core: ReturnType<typeof guardedPage>['core']) {
  const nextSandboxes = deferred<typeof sandboxes>();
  const nextThreads = deferred<{ items: never[] }>();
  core.sandboxes.mockReturnValue(nextSandboxes.promise);
  core.threads.mockReturnValue(nextThreads.promise);
  return async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Sandboxes' }));
    await settle();
    expect(screen.queryByText(/Offered/)).toBeNull();
    await act(async () => nextSandboxes.resolve(sandboxes));
    await settle();
    expect(screen.queryByText(/Private plans/)).toBeNull();
    await act(async () => nextThreads.resolve({ items: [] }));
    expect(await screen.findByText('Offered: Authorized conversation')).toBeVisible();
  };
}

describe('a new check of the account', () => {
  afterEach(() => focusManager.setFocused(undefined));

  it('starts a fresh page for the person identified after admission', async () => {
    const { admission, core } = guardedPage(<CurrentPerson />);
    await screen.findByText('first');
    await openSandboxes();
    await screen.findByText('Offered: Private plans');
    admission.mockResolvedValueOnce(workspacesOf('first'));
    core.person = 'second';
    returnToThePage();
    await screen.findByText('second');
    expect(screen.queryByText(/Offered/)).toBeNull();
  });

  it.each([
    ['finds another person', false],
    ['is refused before another person is there', true],
  ] as const)('that %s starts with fresh data', async (_, isRefusedFirst) => {
    const { admission, core } = guardedPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Sandboxes' }));
    await screen.findByText('Offered: Private plans');

    const expectFreshData = holdAnswersToTheSecondPerson(core);
    if (isRefusedFirst) {
      core.person = null;
      returnToThePage();
      await screen.findByRole('form', { name: /account access/i });
      expect(screen.queryByText(/Offered/)).toBeNull();
    }
    const checks = admission.mock.calls.length;
    core.person = 'second';
    returnToThePage();
    await waitFor(() => expect(admission.mock.calls.length).toBeGreaterThan(checks));
    await settle();
    await expectFreshData();
  });
});

function ObserveClient({ onClient }: { onClient: (client: QueryClient) => void }) {
  onClient(useQueryClient());
  return null;
}

function SearchResults() {
  const search = useAppSearch('Trip');
  return <p>{search.data?.items[0]?.title}</p>;
}

it('a new sign-in starts with fresh data before the next protected answer', async () => {
  const next = deferred<ReturnType<typeof workspacesOf>>();
  const admission = vi
    .fn()
    .mockResolvedValueOnce(workspacesOf('first'))
    .mockReturnValue(next.promise);
  const client = {
    auth: { email: { signIn: async () => undefined } },
    core: { meta: async () => ({}) },
    operations: {
      'workspace.list': admission,
      'token.my-admin-list': async () => adminRows('first', ['first-token']),
      'app.search': async () => ({ items: [{ id: THREAD, kind: 'thread', title: 'Trip plans' }] }),
      'worker-environment.list': async () => sandboxes,
      'thread.list': async () => privateThread,
    },
  } as unknown as CoreClient;
  const initial = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  let current = initial;

  render(
    <QueryClientProvider client={initial}>
      <CoreClientProvider client={client}>
        <ObserveClient
          onClient={(client) => {
            current = client;
          }}
        />
        <AccountBoundary>
          <AccountActions />
          <MyAdminAccessScreen />
          <SearchResults />
          <SandboxesOfTheComposer />
        </AccountBoundary>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  await screen.findByText('Trip plans');
  await openSandboxes();
  await screen.findByText('Offered: Private plans');
  await waitFor(() => expect(current.isFetching()).toBe(0));
  const before = current;
  const observed = before
    .getQueryCache()
    .getAll()
    .filter((entry) => entry.state.data !== undefined);
  expect(observed.length).toBeGreaterThan(0);
  expect(observed.every((entry) => entry.state.status === 'success')).toBe(true);
  const reads = admission.mock.calls.length;
  await userEvent.click(screen.getByRole('button', { name: 'signIn' }));
  await waitFor(() => expect(admission.mock.calls.length).toBeGreaterThan(reads));
  expect(current).not.toBe(before);
  for (const entry of observed) {
    expect(current.getQueryData(entry.queryKey)).toBeUndefined();
  }
  expect(current.getMutationCache().getAll()).toHaveLength(0);
  expect(screen.queryByText('Trip plans')).toBeNull();
  expect(screen.queryByText(/Private plans/)).toBeNull();
});

it('signs out while a caller read is outstanding and starts with fresh notices and drafts', async () => {
  const caller = vi.fn().mockReturnValue(deferred<unknown>().promise);
  const submit = vi.fn().mockRejectedValue(new TypeError('Lost answer'));
  const { auth, client } = accountPage(<CurrentPerson />, {
    'caller.read': caller,
    'conversation.submit': submit,
  });
  await waitFor(() => expect(caller).toHaveBeenCalled());
  const draft = {
    input: 'Outline the field trip',
    targetRef: 'internal-role:assistant',
    artifactRefs: [],
  };
  const state = await sentChanges(client).send({
    operation: 'conversation.submit',
    key: 'draft',
    result: 'none',
    words: 'Send',
    input: { workspaceId: WORKSPACE, threadId: THREAD, ...draft },
    context: { draft },
  });
  expect(state?.phase).toBe('unknown');
  expect(submit).toHaveBeenCalledOnce();
  expect(JSON.stringify(readSentChanges(client))).toContain(draft.input);
  expect(claimCrossTabToast('notice-1')).toBe(true);
  expect(claimCrossTabToast('notice-1')).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'signOut' }));
  await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(readSentChanges(client)).toHaveLength(0));
  expect(JSON.stringify(localStorage)).not.toContain(draft.input);
  expect(JSON.stringify(sessionStorage)).not.toContain(draft.input);
  expect(JSON.stringify(localStorage)).not.toContain('notice-1');
  expect(claimCrossTabToast('notice-1')).toBe(true);
});
