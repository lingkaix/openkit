import {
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

function clearDeniedData(queryClient: ReturnType<typeof useQueryClient>, queryKey: QueryKey) {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query || (query.state.data === undefined && query.state.dataUpdatedAt === 0)) return;
  query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 });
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
 * Owns denial, failure retention, and observation time for one TanStack Query read.
 * Authority denial clears the server value in place without resetting the error state or refetching.
 */
export function useObservedQuery<TData, TError = Error>(
  options: UseQueryOptions<TData, TError, TData, QueryKey>,
  {
    staleAfterMs: _staleAfterMs,
    observedAt,
    externalError = null,
  }: {
    staleAfterMs: number;
    observedAt?: (data: TData) => string | null;
    externalError?: TError | null;
  }
): ObservedQuery<TData, TError> {
  const queryClient = useQueryClient();
  const query = useQuery(options);
  const denialError = [externalError, query.error].find(isObservedAccessDenied) ?? null;
  const effectiveError = (denialError ?? externalError ?? query.error) as TError | null;
  const denied = denialError !== null;
  useEffect(() => {
    if (denied) clearDeniedData(queryClient, options.queryKey);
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
  }: {
    staleAfterMs: number;
    observedAt?: (data: TData) => string | null;
  }
): ObservedQuery<TData, TError>[] {
  const queryClient = useQueryClient();
  const results = useQueries({ queries: options }) as UseQueryResult<TData, TError>[];
  useEffect(() => {
    results.forEach((query, index) => {
      if (isObservedAccessDenied(query.error))
        clearDeniedData(queryClient, options[index]!.queryKey);
    });
  }, [results, queryClient, options]);
  return results.map((query) => observedResult(query, query.error, observedAt));
}
