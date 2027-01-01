import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { useInfiniteQuery } from '@tanstack/react-query';

import { useCoreClient } from '../../app/core-client';
import { useObservedQuery } from '../../primitives';
import { workspaceReadSignal } from '../account/leave-scope';

/** Server-owned definition and bounded history projections. */
export type Automation = Awaited<
  ReturnType<CoreClient['operations']['automation.list']>
>['items'][number];
export type HistoryItem = Awaited<
  ReturnType<CoreClient['operations']['automation.history']>
>['items'][number];

/** Workspace-separated cache identity even though Core lists all authorized Workspaces. */
export const automationKeys = {
  list: (workspaceId: string) => ['automations', workspaceId] as const,
  history: (workspaceId: string, id: string) =>
    ['automations', workspaceId, 'history', id] as const,
};

/** Reads only the selected Workspace into its cache, with no previous-Workspace placeholder. */
export function useAutomations(workspaceId: string) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: automationKeys.list(workspaceId),
      queryFn: async ({ signal }) => {
        const readSignal = workspaceReadSignal(workspaceId, signal);
        const result = await client.operations['automation.list']({}, { signal: readSignal });
        readSignal.throwIfAborted();
        return result.items.filter((record) => record.workspaceId === workspaceId);
      },
      retry: false,
      refetchOnMount: 'always',
      refetchInterval: 5_000,
      refetchIntervalInBackground: false,
    },
    { scope: { kind: 'workspace', workspaceId }, staleAfterMs: 5_000 }
  );
}

/** Pages exact retained ranges and individual outcomes without expanding missed instants. */
export function useAutomationHistory(workspaceId: string, id: string) {
  const client = useCoreClient();
  return useInfiniteQuery({
    queryKey: automationKeys.history(workspaceId, id),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const readSignal = workspaceReadSignal(workspaceId, signal);
      const result = await client.operations['automation.history'](
        {
          automationId: id,
          limit: 32,
          ...(pageParam ? { before: pageParam } : {}),
        },
        { signal: readSignal }
      );
      readSignal.throwIfAborted();
      return result;
    },
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    retry: false,
  });
}

/** Fixed product copy; dependency messages and attempt summaries are never rendered. */
export function automationError(error: unknown): string {
  if (error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403) return 'Access denied.';
    if (error.status === 409)
      return 'The automation changed or the requested transition is unavailable. Refresh before continuing.';
    return "Couldn't load automations. Try refreshing.";
  }
  return "Couldn't reach NanoCore. Refresh when the connection returns.";
}
