import {
  CONVERSATION_FILE_MEDIA_TYPE,
  MAX_CONVERSATION_FILE_METADATA_BYTES,
  OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { markObservedOwnersUnverified, type ObservedCommandScope } from '../primitives';
import {
  AccountProvider,
  type AccountVisit,
  accountAdmissionKey,
  isUnauthenticated,
  useAccountChanging,
  useAccountVisit,
} from '../screens/account/AccountScope';
import { bindWorkspaceFetch, watchWorkspaceLeave } from '../screens/account/leave-scope';
import {
  type ConnectionPosture,
  isBusyStatus,
  readRetryAfterSeconds,
  retryAfterDelayMs,
} from '../screens/chat/timeline/degraded';

/**
 * Core-client wiring (rebuild-stack data boundary). The Web UI consumes the
 * server ONLY through the composed `@openkit/core-client` sub-clients, and all
 * reads/mutations flow through TanStack Query — server state is never duplicated
 * into Zustand.
 */

const CoreClientContext = createContext<CoreClient | null>(null);

/** Why a live transport stopped, and the exact retry action that owns it. */
export type ConnectionFailureKind = 'reconnecting' | 'busy' | 'out-of-date';

/** One live transport failure and the exact retry action that owns it. */
interface ConnectionFailure {
  visit: AccountVisit;
  owner: object;
  retry: () => void;
  kind: ConnectionFailureKind;
  retryAfterSeconds: number | null;
}

/** Shared operations for reporting and clearing the current live transport failure. */
interface ConnectionFailureContextValue {
  failure: ConnectionFailure | null;
  report: (
    owner: object,
    retry: () => void,
    kind?: ConnectionFailureKind,
    retryAfterSeconds?: number | null
  ) => void;
  clear: (owner: object) => void;
}

const ConnectionFailureContext = createContext<ConnectionFailureContextValue | null>(null);

type OperationDenialMetadata = {
  readonly mutating: boolean;
  readonly scope: { readonly kind: string; readonly field?: string };
  readonly mutationTarget?: { readonly kind: string; readonly field: string };
};

const operationDenialMetadata = OPERATION_DEFINITIONS as unknown as Record<
  string,
  OperationDenialMetadata | undefined
>;

function workspaceCommandScope(input: unknown, field: string): ObservedCommandScope {
  if (typeof input === 'object' && input !== null) {
    const workspaceId = (input as Record<string, unknown>)[field];
    if (typeof workspaceId === 'string' && workspaceId.length > 0)
      return { kind: 'workspace', workspaceId };
  }
  return { kind: 'all' };
}

/** Projects a mutating operation's declared affected scope without trusting input shape. */
function commandScopes(
  operation: string,
  input: unknown,
  status: number
): readonly ObservedCommandScope[] {
  // HTTP 401 repudiates the session itself, not one operation-local authority boundary.
  if (status === 401) return [{ kind: 'all' }];
  const definition = operationDenialMetadata[operation];
  if (!definition) return [];
  const scope = definition.mutationTarget ?? definition.scope;
  if (scope.kind === 'server') return [{ kind: 'server' }];
  if (scope.kind === 'user') return [{ kind: 'user' }];
  if (scope.kind === 'body-workspace' && scope.field)
    return [workspaceCommandScope(input, scope.field)];
  if (
    scope.kind === 'opaque-child-workspace' &&
    'field' in scope &&
    typeof scope.field === 'string'
  )
    return [workspaceCommandScope(input, scope.field)];
  return [{ kind: 'all' }];
}

async function commandInput(url: URL, init?: RequestInit) {
  const body = init?.body;
  if (typeof body === 'string') return JSON.parse(body);
  if (
    body instanceof Blob &&
    new Headers(init?.headers).get('content-type') === CONVERSATION_FILE_MEDIA_TYPE
  ) {
    const prefix = await body.slice(0, 4).arrayBuffer();
    const size = new DataView(prefix).getUint32(0);
    if (size <= MAX_CONVERSATION_FILE_METADATA_BYTES)
      return JSON.parse(await body.slice(4, size + 4).text());
    return null;
  }
  return Object.fromEntries(url.searchParams);
}

/** Denied commands invalidate the same observed scopes for JSON and file submissions. */
export function bindObservedCommands(base: typeof fetch, queries: QueryClient): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (response.status === 401 || response.status === 403) {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      const operation = url.pathname.split('/api/app/operations/')[1];
      if (operation && operationDenialMetadata[operation]?.mutating) {
        const value =
          response.status === 401 ? null : await commandInput(url, init).catch(() => null);
        markObservedOwnersUnverified(queries, commandScopes(operation, value, response.status));
      }
    }
    return response;
  };
}

function browserClient(visit: AccountVisit) {
  const baseUrl = import.meta.env.VITE_CORE_BASE_URL ?? '';
  visit.connect(async (signal) => {
    try {
      const caller = await createCoreClient({ baseUrl, signal }).operations['caller.read']({});
      return caller.userId;
    } catch (error) {
      if (isUnauthenticated(error)) return null;
      throw error;
    }
  });
  const transport = bindWorkspaceFetch(globalThis.fetch.bind(globalThis));
  return createCoreClient({
    baseUrl,
    fetch: bindObservedCommands(visit.bindFetch(transport), visit.queries),
  });
}

/**
 * Provides the composed Core client and app-wide transport failure posture.
 * The first visit uses the supplied query client or one provided by the caller.
 *
 * @param client Composed client used by all descendant data hooks.
 * @param children React descendants that consume the client.
 * @returns The client and connection-failure providers.
 */
export function CoreClientProvider({
  client,
  children,
  queryClient,
}: {
  queryClient?: QueryClient;
  client?: CoreClient | undefined;
  children: ReactNode;
}) {
  return (
    <AccountProvider queryClient={queryClient}>
      <CoreBindings client={client}>{children}</CoreBindings>
    </AccountProvider>
  );
}

function CoreBindings({
  client,
  children,
}: {
  client: CoreClient | undefined;
  children: ReactNode;
}) {
  const visit = useAccountVisit();
  const scopedClient = useMemo(() => client ?? browserClient(visit), [client, visit]);
  useEffect(() => visit.watch(scopedClient), [visit, scopedClient]);
  watchWorkspaceLeave(visit.queries);
  const [failure, setFailure] = useState<ConnectionFailure | null>(null);
  const report = useCallback(
    (
      owner: object,
      retry: () => void,
      kind: ConnectionFailureKind = 'reconnecting',
      retryAfterSeconds: number | null = null
    ) => {
      setFailure({ visit, owner, retry, kind, retryAfterSeconds });
    },
    [visit]
  );
  const clear = useCallback((owner: object) => {
    setFailure((current) => (current?.owner === owner ? null : current));
  }, []);
  const connectionFailure = useMemo(
    () => ({ failure: failure?.visit === visit ? failure : null, report, clear }),
    [clear, failure, report, visit]
  );

  return (
    <CoreClientContext.Provider value={scopedClient}>
      <ConnectionFailureContext.Provider value={connectionFailure}>
        {children}
      </ConnectionFailureContext.Provider>
    </CoreClientContext.Provider>
  );
}

/** Access the CoreClient; throws if used outside the provider. */
export function useCoreClient(): CoreClient {
  const client = useContext(CoreClientContext);
  if (!client) throw new Error('useCoreClient must be used within CoreClientProvider');
  return client;
}

/** Admission and discovery share the same identity decision. */
export function useWorkspaceCheck() {
  const visit = useAccountVisit();
  const client = useCoreClient();
  return (signal: AbortSignal) => visit.workspaces(client, signal);
}

/** The mounted client, or null where a timeline fold is rendered outside the provider. */
export function useOptionalCoreClient(): CoreClient | null {
  return useContext(CoreClientContext);
}

/**
 * Accesses the shared transport-failure channel used by bounded live streams.
 *
 * @returns The current failure plus owner-scoped report and clear operations.
 * @throws Error when called outside CoreClientProvider.
 */
export function useConnectionFailure(): ConnectionFailureContextValue {
  const failure = useContext(ConnectionFailureContext);
  if (!failure) throw new Error('useConnectionFailure must be used within CoreClientProvider');
  return failure;
}

export interface Connection {
  /** The runtime is reachable enough that actions still work. Reconnecting counts. */
  connected: boolean;
  /** The first probe is still in flight. */
  checking: boolean;
  /** Sending and state-changing actions are paused. */
  failed: boolean;
  /** Which banner, if any, the shell should show. */
  posture: ConnectionPosture;
  /** Epoch milliseconds of the last successful probe, when this mount has one. */
  lastLoadedAt: number | null;
  /** Countdown for a busy runtime. Null for every other posture. */
  retryAfterSeconds: number | null;
  /** Retry the probe now. */
  retry: () => void;
}

function subscribeBrowserOnline(onChange: () => void): () => void {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** Follows the browser's online state, so going offline re-renders without another update. */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(
    subscribeBrowserOnline,
    () => navigator.onLine,
    () => true
  );
}

/**
 * Global connection state, derived from a lightweight `core.meta()` probe. The
 * whole app is a visible follower over NanoCore, so a disconnected state must be
 * globally legible (DESIGN.md §9.12); per-surface content degrades rather than
 * blanking out.
 */
export function useConnection(): Connection {
  const client = useCoreClient();
  const stream = useConnectionFailure();
  const online = useBrowserOnline();
  const visit = useAccountVisit();
  const cache = visit.queries.getQueryCache();
  const disconnected = useSyncExternalStore(
    useCallback((notify: () => void) => cache.subscribe(notify), [cache]),
    () => visit.queries.getQueryState(accountAdmissionKey)?.error instanceof TypeError
  );
  const offline = useAccountChanging() || disconnected;
  const loadedAt = useRef<number | null>(null);
  const query = useQuery({
    queryKey: ['core', 'meta'],
    queryFn: () => client.core.meta(),
    retry: (failureCount, error) => !isBusyStatus(error) && failureCount < 1,
    retryDelay: (failureCount, error) =>
      isBusyStatus(error)
        ? retryAfterDelayMs(readRetryAfterSeconds(error))
        : Math.min(1000 * 2 ** failureCount, 30_000),
    refetchInterval: (query) =>
      isBusyStatus(query.state.error)
        ? Math.max(1_000, retryAfterDelayMs(readRetryAfterSeconds(query.state.error)))
        : 15_000,
    staleTime: 10_000,
  });
  if (query.isSuccess && query.dataUpdatedAt > 0) loadedAt.current = query.dataUpdatedAt;
  const probeBusy = isBusyStatus(query.error);
  const streamKind = stream.failure?.kind;
  const checking = query.isLoading;
  let posture: ConnectionPosture = 'connected';
  if (!online) posture = 'offline';
  else if (streamKind === 'out-of-date') posture = 'out-of-date';
  else if (probeBusy || streamKind === 'busy') posture = 'busy';
  else if (query.isError || offline) posture = 'unreachable';
  else if (streamKind === 'reconnecting') posture = 'reconnecting';
  else if (checking) posture = 'checking';
  const retryAfterSeconds =
    posture === 'busy'
      ? (stream.failure?.retryAfterSeconds ??
        (isBusyStatus(query.error) ? readRetryAfterSeconds(query.error) : 20))
      : null;
  const actionsPaused =
    posture === 'offline' ||
    posture === 'busy' ||
    posture === 'out-of-date' ||
    posture === 'unreachable';
  return {
    connected: !actionsPaused && posture !== 'checking',
    checking,
    failed: actionsPaused,
    posture,
    lastLoadedAt: loadedAt.current,
    retryAfterSeconds,
    retry: () => {
      if (offline) visit.retryAccountCheck();
      if (disconnected)
        void visit.queries.refetchQueries({ queryKey: accountAdmissionKey, exact: true });
      void query.refetch();
      stream.failure?.retry();
    },
  };
}
