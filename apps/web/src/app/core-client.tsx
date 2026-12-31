import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { type CoreClient, createCoreClient } from '@openkit/core-client';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  isObservedAccessDenied,
  markObservedOwnersUnverified,
  type ObservedCommandScope,
} from '../primitives';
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

/** Routes one canonical command's transport denial through the observed-state owner. */
function wrapCommandMethod<Input, Options extends unknown[], Result>(
  operation: string,
  method: (input: Input, ...options: Options) => Promise<Result>,
  queryClient: QueryClient
): (input: Input, ...options: Options) => Promise<Result> {
  return async (input, ...options) => {
    try {
      return await method(input, ...options);
    } catch (error) {
      if (isObservedAccessDenied(error)) {
        markObservedOwnersUnverified(
          queryClient,
          commandScopes(operation, input, (error as { status: number }).status)
        );
      }
      throw error;
    }
  };
}

/** Lazily wraps command methods so transport denial reaches the observed-state owner. */
function wrapCommandOperations(
  operations: CoreClient['operations'],
  queryClient: QueryClient
): CoreClient['operations'] {
  const wrapped = new Map<unknown, unknown>();
  return new Proxy(operations, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver) as unknown;
      const definition =
        typeof property === 'string' ? operationDenialMetadata[property] : undefined;
      if (typeof method !== 'function' || definition?.mutating !== true) return method;
      if (!wrapped.has(property)) {
        wrapped.set(
          property,
          wrapCommandMethod(
            String(property),
            method as (input: unknown, ...options: unknown[]) => Promise<unknown>,
            queryClient
          )
        );
      }
      return wrapped.get(property);
    },
  }) as CoreClient['operations'];
}

/** Lazily wraps binary write methods that use the same canonical operations. */
function wrapFileCommandClient<Client extends object>(
  fileClient: Client,
  commandOperations: Readonly<Record<string, string>>,
  queryClient: QueryClient
): Client {
  const wrapped = new Map<unknown, unknown>();
  return new Proxy(fileClient, {
    get(target, property, receiver) {
      const operation = typeof property === 'string' ? commandOperations[property] : undefined;
      const method = Reflect.get(target, property, receiver) as unknown;
      if (!operation || typeof method !== 'function') return method;
      if (!wrapped.has(property)) {
        wrapped.set(
          property,
          wrapCommandMethod(
            operation,
            method as (input: unknown, ...options: unknown[]) => Promise<unknown>,
            queryClient
          )
        );
      }
      return wrapped.get(property);
    },
  });
}

const artifactFileCommands = {
  commitVersion: 'artifact.version-file-commit',
  import: 'artifact.import',
} as const;

const conversationFileCommands = { submit: 'conversation.submit' } as const;

/** Lazily scopes only command surfaces; unrelated client members remain untouched. */
function withObservedCommandDenials(client: CoreClient, queryClient: QueryClient): CoreClient {
  let operations: CoreClient['operations'] | null = null;
  let artifactFiles: CoreClient['artifactFiles'] | null = null;
  let conversationFiles: CoreClient['conversationFiles'] | null = null;
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'operations') {
        if (!operations) {
          operations = wrapCommandOperations(
            Reflect.get(target, property, receiver) as CoreClient['operations'],
            queryClient
          );
        }
        return operations;
      }
      if (property === 'artifactFiles') {
        if (!artifactFiles) {
          artifactFiles = wrapFileCommandClient(
            Reflect.get(target, property, receiver) as CoreClient['artifactFiles'],
            artifactFileCommands,
            queryClient
          );
        }
        return artifactFiles;
      }
      if (property === 'conversationFiles') {
        if (!conversationFiles) {
          conversationFiles = wrapFileCommandClient(
            Reflect.get(target, property, receiver) as CoreClient['conversationFiles'],
            conversationFileCommands,
            queryClient
          );
        }
        return conversationFiles;
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

let defaultClient: CoreClient | null = null;

/** The process-wide client, created against the dev-proxied `/api` origin. */
export function getDefaultCoreClient(): CoreClient {
  if (!defaultClient) {
    defaultClient = createCoreClient({
      baseUrl: import.meta.env.VITE_CORE_BASE_URL ?? '',
      fetch: bindWorkspaceFetch(globalThis.fetch.bind(globalThis)),
    });
  }
  return defaultClient;
}

/**
 * Provides the composed Core client and app-wide transport failure posture.
 * This provider must stay inside `QueryClientProvider` because command denial
 * verification is owned by that query cache.
 *
 * @param client Composed client used by all descendant data hooks.
 * @param children React descendants that consume the client.
 * @returns The client and connection-failure providers.
 */
export function CoreClientProvider({
  client,
  children,
}: {
  client: CoreClient;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  watchWorkspaceLeave(queryClient);
  const [failure, setFailure] = useState<ConnectionFailure | null>(null);
  const report = useCallback(
    (
      owner: object,
      retry: () => void,
      kind: ConnectionFailureKind = 'reconnecting',
      retryAfterSeconds: number | null = null
    ) => {
      setFailure({ owner, retry, kind, retryAfterSeconds });
    },
    []
  );
  const clear = useCallback((owner: object) => {
    setFailure((current) => (current?.owner === owner ? null : current));
  }, []);
  const scopedClient = useMemo(
    () => withObservedCommandDenials(client, queryClient),
    [client, queryClient]
  );
  const connectionFailure = useMemo(() => ({ failure, report, clear }), [clear, failure, report]);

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
  else if (query.isError) posture = 'unreachable';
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
      void query.refetch();
      stream.failure?.retry();
    },
  };
}
