import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { ApiErrorSchema } from '@openkit/protocol';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useState,
  useSyncExternalStore,
} from 'react';
import { BrowserAccount, RequestNotSentError } from './account-visit';
import { accountGeneration, advanceAccountGeneration, clearAccountStorage } from './generation';

import { startMembershipRead } from './leave-scope';

export { accountAdmissionKey } from './leave-scope';

/** Only this refusal opens the sign-in form. */
export function isUnauthenticated(error: unknown): boolean {
  return (
    error instanceof ApiCallError &&
    error.status === 401 &&
    error.code === 'core.auth.unauthenticated'
  );
}

export class AccountVisit {
  readonly generation = accountGeneration();
  private retired = false;
  readonly queries: QueryClient;
  private readonly replace: (next: AccountVisit) => void;

  constructor(queries: QueryClient, replace: (next: AccountVisit) => void) {
    this.queries = queries;
    this.replace = replace;
  }

  private readonly lifetime = new AbortController();
  private admitted = false;
  private userId: string | undefined;
  private initialCaller: ReturnType<CoreClient['operations']['caller.read']> | undefined;
  private pending = false;
  private readonly listeners = new Set<() => void>();
  private browser?: BrowserAccount;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  changing = () => this.pending;

  connect(identify: (signal: AbortSignal) => Promise<string | null>) {
    if (this.browser) return;
    this.browser = new BrowserAccount(
      this.lifetime.signal,
      (pending, changed) => {
        if (this.retired) return;
        if (changed) {
          this.retire();
          return;
        }
        if (this.pending === pending) return;
        this.pending = pending;
        if (pending) void this.queries.cancelQueries();
        else void this.queries.invalidateQueries();
        for (const notify of this.listeners) notify();
      },
      identify
    );
    this.pending = this.browser.initialPending;
  }

  watch(client: CoreClient) {
    const stop = this.browser?.watch();
    const wake = () => {
      if (this.retired || this.browser?.check() === false || !this.admitted) return;
      void this.readCaller(client, AbortSignal.timeout(10_000)).catch(() => {});
    };
    const visible = () => {
      if (!document.hidden) wake();
    };
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);
    document.addEventListener('visibilitychange', visible);
    return () => {
      stop?.();
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      document.removeEventListener('visibilitychange', visible);
    };
  }

  retryAccountCheck() {
    this.browser?.retry();
  }

  get sending() {
    return this.browser?.sending;
  }

  async change(signOut: boolean, send: () => Promise<string | null>) {
    if (this.retired) throw new RequestNotSentError();
    if (this.browser) await this.browser.change(signOut, send);
    else await send();
  }

  private async identify(userId: string, initial: boolean) {
    if (this.retired) throw new TypeError('Account changed.');
    if (!initial && this.admitted && this.userId !== userId) {
      this.retire();
      throw new TypeError('Account changed.');
    }
    this.userId = userId;
    await this.browser?.confirm(userId);
  }

  private async refused() {
    if (this.retired) return;
    try {
      await this.browser?.confirm(null);
    } finally {
      if (this.admitted) this.retire();
    }
  }

  async readCaller(client: CoreClient, signal: AbortSignal, initial = false) {
    try {
      const caller = await client.operations['caller.read']({}, { signal });
      signal.throwIfAborted();
      await this.identify(caller.userId, initial);
      return caller;
    } catch (error) {
      if (!signal.aborted && isUnauthenticated(error)) await this.refused();
      throw error;
    }
  }

  caller(client: CoreClient, signal: AbortSignal) {
    return this.initialCaller ?? this.readCaller(client, signal);
  }

  async workspaces(client: CoreClient, signal: AbortSignal) {
    try {
      const accept = startMembershipRead();
      const result = await client.operations['workspace.list']({}, { signal });
      signal.throwIfAborted();
      const owner = result.items.find((row) => row.isOwner)?.ownerUserId;
      const initial = !this.admitted;
      if (owner) await this.identify(owner, initial);
      else if (initial) {
        this.initialCaller = this.readCaller(client, AbortSignal.timeout(10_000), true);
        void this.initialCaller
          .catch(() => {})
          .finally(() => {
            this.initialCaller = undefined;
          });
      }
      signal.throwIfAborted();
      accept(result.items);
      this.admitted = true;
      return result;
    } catch (error) {
      if (!signal.aborted && isUnauthenticated(error)) await this.refused();
      // Keep the last successful discovery on an unreadable background reply.
      if (this.admitted && error instanceof ApiCallError && error.status === 401 && !error.code)
        throw new TypeError('Could not check account access.');
      throw error;
    }
  }

  bindFetch(base: typeof fetch): typeof fetch {
    return async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      const cookie = [
        '/api/auth/sign-in/email',
        '/api/auth/sign-up/email',
        '/api/auth/sign-out',
      ].includes(path);
      if (this.retired) throw new RequestNotSentError();
      const meta = path === '/api/meta';
      const deadline = this.browser?.beforeSend(cookie, meta);
      const signal = AbortSignal.any([
        this.lifetime.signal,
        ...(init?.signal ? [init.signal] : []),
        ...(deadline ? [deadline] : []),
      ]);
      const response = await base(input, { ...init, signal });
      const refusal =
        !cookie && response.status === 401
          ? await response
              .clone()
              .json()
              .catch(() => null)
          : null;
      if (this.retired || (!cookie && !meta && this.browser?.check() === false))
        throw new TypeError('Account changed during request.');
      if (refusal && ApiErrorSchema.safeParse(refusal).data?.code === 'core.auth.unauthenticated')
        await this.refused();
      return response;
    };
  }

  retire() {
    if (this.retired) return;
    this.retired = true;
    this.lifetime.abort();
    // An injected client has no shared browser marker. Its transition is local.
    if (!this.browser) clearAccountStorage();
    advanceAccountGeneration();
    this.queries.clear();
    this.replace(
      new AccountVisit(
        new QueryClient({ defaultOptions: this.queries.getDefaultOptions() }),
        this.replace
      )
    );
  }

  get ended() {
    return this.retired;
  }
}

const Visit = createContext<AccountVisit | null>(null);

export function useAccountVisit() {
  const visit = useContext(Visit);
  if (!visit) throw new Error('Account data needs the Core client provider.');
  return visit;
}

/** The router and public link intake survive while the private subtree is replaced. */
export function AccountProvider({
  children,
  queryClient,
}: {
  children: ReactNode;
  queryClient?: QueryClient | undefined;
}) {
  const initial = useQueryClient(queryClient);
  const [visit, setVisit] = useState<AccountVisit>(
    () => new AccountVisit(initial, (next) => setVisit(next))
  );
  return (
    <Visit.Provider value={visit}>
      <QueryClientProvider client={visit.queries}>{children}</QueryClientProvider>
    </Visit.Provider>
  );
}

export function AccountScope({ children }: { children: ReactNode }) {
  const visit = useAccountVisit();
  return <Fragment key={visit.generation}>{children}</Fragment>;
}

export function useAccountChanging() {
  const visit = useAccountVisit();
  return useSyncExternalStore(visit.subscribe, visit.changing);
}
