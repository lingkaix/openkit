import {
  type QueryClient,
  type QueryKey,
  type UseQueryOptions,
  type UseQueryResult,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import { isObservedAccessDenied, observedAtFromMillis } from './ObservedState';

type ObservedQueryControls<TError> = Pick<
  UseQueryResult<unknown, TError>,
  'refetch' | 'isFetching' | 'fetchStatus' | 'isFetchedAfterMount'
>;

/** One closed state for externally observed server data. */
export type ObservedQuery<TData, TError = Error> = ObservedQueryControls<TError> &
  (
    | { kind: 'loading' }
    | { kind: 'denied'; error: TError }
    | { kind: 'failed'; error: TError }
    | {
        kind: 'observed';
        data: TData;
        observedAt: string | null;
        retained: boolean;
        refreshError: TError | null;
      }
  );

/** Authority scope whose observed values a command can make unverified. */
export type ObservedScope =
  | { readonly kind: 'server' }
  | { readonly kind: 'user' }
  | { readonly kind: 'workspace'; readonly workspaceId?: string | undefined };

/** A command scope; `all` is reserved for denials whose exact workspace cannot be known locally. */
export type ObservedCommandScope = ObservedScope | { readonly kind: 'all' };

const OBSERVED_SCOPES_META = 'openkit.observedScopes';

type ObservedScopeInput = ObservedScope | readonly ObservedScope[];

function scopeList(scope: ObservedScopeInput): readonly ObservedScope[] {
  return Array.isArray(scope) ? scope : [scope as ObservedScope];
}

function isObservedScope(value: unknown): value is ObservedScope {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === 'server' || kind === 'user' || kind === 'workspace';
}

function readQueryScopes(meta: unknown): readonly ObservedScope[] {
  if (typeof meta !== 'object' || meta === null || !(OBSERVED_SCOPES_META in meta)) return [];
  const value = (meta as Record<string, unknown>)[OBSERVED_SCOPES_META];
  return Array.isArray(value) ? value.filter(isObservedScope) : [];
}

function scopeMatches(command: ObservedCommandScope, owner: ObservedScope): boolean {
  if (command.kind === 'all') return true;
  if (command.kind !== owner.kind) return false;
  if (command.kind === 'workspace' && owner.kind === 'workspace')
    return (
      command.workspaceId === undefined ||
      owner.workspaceId === undefined ||
      command.workspaceId === owner.workspaceId
    );
  return true;
}

function clearQueryData(queryClient: QueryClient, queryKey: QueryKey) {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query || (query.state.data === undefined && query.state.dataUpdatedAt === 0)) return;
  query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 });
}

/**
 * Clears matching observed values and verifies active owners again after a command denial.
 * Inactive owners are cleared so a later mount cannot revive them; only owners that had a value,
 * a settled read, or an in-flight read are refetched. This avoids manufacturing disabled reads
 * whose selectors were never complete.
 */
export function markObservedOwnersUnverified(
  queryClient: QueryClient,
  commandScopes: readonly ObservedCommandScope[]
) {
  for (const query of queryClient.getQueryCache().findAll()) {
    const scopes = readQueryScopes(query.options.meta);
    if (!scopes.some((scope) => commandScopes.some((command) => scopeMatches(command, scope))))
      continue;
    const observed =
      query.state.data !== undefined || query.state.dataUpdatedAt !== 0 || query.isFetched();
    const verify =
      query.getObserversCount() > 0 && (observed || query.state.fetchStatus !== 'idle');
    if (query.state.fetchStatus !== 'idle') void query.cancel({ silent: true });
    query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 });
    if (verify) void query.fetch(undefined, { cancelRefetch: true }).catch(() => undefined);
  }
}

function withObservedScope<TData, TError>(
  options: UseQueryOptions<TData, TError, TData, QueryKey>,
  scope: ObservedScopeInput
): UseQueryOptions<TData, TError, TData, QueryKey> {
  return {
    ...options,
    meta: { ...options.meta, [OBSERVED_SCOPES_META]: scopeList(scope) },
  };
}

function observedResult<TData, TError>(
  query: UseQueryResult<TData, TError>,
  effectiveError: TError | null,
  observedAt?: (data: TData) => string | null
): ObservedQuery<TData, TError> {
  const controls: ObservedQueryControls<TError> = {
    refetch: query.refetch,
    isFetching: query.isFetching,
    fetchStatus: query.fetchStatus,
    isFetchedAfterMount: query.isFetchedAfterMount,
  };
  if (isObservedAccessDenied(effectiveError)) {
    return { ...controls, kind: 'denied', error: effectiveError as TError };
  }
  const ordinaryError = query.isError ? query.error : effectiveError;
  if (ordinaryError && query.data === undefined) {
    return { ...controls, kind: 'failed', error: ordinaryError };
  }
  if (query.data !== undefined) {
    return {
      ...controls,
      kind: 'observed',
      data: query.data,
      observedAt: observedAt ? observedAt(query.data) : observedAtFromMillis(query.dataUpdatedAt),
      retained: ordinaryError !== null && ordinaryError !== undefined,
      refreshError: ordinaryError ?? null,
    };
  }
  return { ...controls, kind: 'loading' };
}

/**
 * Owns denial, failure retention, observation time, and command-denial scope metadata for one
 * TanStack Query read. Authority denial clears the server value in place without resetting the
 * error state or refetching; command denials use the metadata through `markObservedOwnersUnverified`.
 */
export function useObservedQuery<TData, TError = Error>(
  options: UseQueryOptions<TData, TError, TData, QueryKey>,
  {
    staleAfterMs: _staleAfterMs,
    observedAt,
    externalError = null,
    scope,
  }: {
    staleAfterMs: number;
    observedAt?: (data: TData) => string | null;
    externalError?: TError | null;
    scope: ObservedScopeInput;
  }
): ObservedQuery<TData, TError> {
  const queryClient = useQueryClient();
  const query = useQuery(withObservedScope(options, scope));
  const denialError = [externalError, query.error].find(isObservedAccessDenied) ?? null;
  const effectiveError = (denialError ?? externalError ?? query.error) as TError | null;
  const denied = denialError !== null;
  useEffect(() => {
    if (denied) clearQueryData(queryClient, options.queryKey);
  }, [denied, queryClient, options.queryKey]);
  return observedResult(query, effectiveError, observedAt);
}

/**
 * Owns the same closed state for a homogeneous dynamic `useQueries` fan-out.
 * The array input stays inside one TanStack hook, so variable inventory lengths cannot violate hook order.
 */
export function useObservedQueries<TData, TError = Error>(
  options: UseQueryOptions<TData, TError, TData, QueryKey>[],
  {
    staleAfterMs: _staleAfterMs,
    observedAt,
    scope,
  }: {
    staleAfterMs: number;
    observedAt?: (data: TData) => string | null;
    scope: ObservedScopeInput;
  }
): ObservedQuery<TData, TError>[] {
  const queryClient = useQueryClient();
  const results = useQueries({
    queries: options.map((queryOptions) => withObservedScope(queryOptions, scope)),
  }) as UseQueryResult<TData, TError>[];
  useEffect(() => {
    results.forEach((query, index) => {
      if (isObservedAccessDenied(query.error))
        clearQueryData(queryClient, options[index]!.queryKey);
    });
  }, [results, queryClient, options]);
  return results.map((query) => observedResult(query, query.error, observedAt));
}
