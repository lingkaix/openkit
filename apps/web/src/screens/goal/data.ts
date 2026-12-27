import type { GOAL_OPERATION_DEFINITIONS, OperationInput } from '@openkit/app-api-schemas';
import type { CoreClient, GetArtifactResponse } from '@openkit/core-client';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import type { GoalView } from '@openkit/protocol/retained';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { useCoreClient } from '../../app/core-client';
import { accountGeneration } from '../account/generation';
import { useAccountIdentity } from '../account/session';
import { workspaceKeys } from '../workspace/data';
import type { GoalAgentChoice } from './goal-authority';
import type { LoadedGoalEntry } from './goal-board-view';

export { useCurrentWorkspaceId } from '../chat/data';
/** One server-owned, version-keyed Artifact Review projection. */
export type ArtifactReview = Awaited<
  ReturnType<CoreClient['operations']['artifact.review-list']>
>['reviews'][number];
/** Public decision input accepted by the exact Artifact Review endpoint. */
export type ArtifactReviewDecisionInput = Omit<
  Parameters<CoreClient['operations']['artifact.review.decide']>[0],
  'workspaceId' | 'artifactId' | 'artifactVersion'
>;

/** Query identity follows the ordinary Coordinator Thread and retains Artifact Review ownership. */
export const goalKeys = {
  view: (workspaceId: string, threadId: string) => ['goal', workspaceId, threadId] as const,
  artifact: (workspaceId: string, artifactId: string) =>
    ['artifact', workspaceId, artifactId] as const,
  reviews: (workspaceId: string, artifactId: string) =>
    ['artifact-reviews', workspaceId, artifactId] as const,
};
const EMPTY_AGENTS: readonly GoalAgentChoice[] = [];

/** Lists enabled Worker agents available in one Workspace for explicit Goal permission selection. */
export function useGoalWorkspaceAgents(workspaceId: string | null, enabled: boolean) {
  const client = useCoreClient();
  const hasOp = typeof client.operations?.['workspace.resources'] === 'function';
  const query = useQuery<readonly GoalAgentChoice[]>({
    queryKey: ['goal-workspace-agents', workspaceId ?? ''],
    enabled: enabled && Boolean(workspaceId) && hasOp,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await client.operations['workspace.resources'](
        { workspaceId: workspaceId as string },
        { signal }
      );
      return response.agents
        .filter((agent) => agent.status === 'enabled' && agent.id !== 'goal-coordinator')
        .map((agent) => ({ id: agent.id, name: agent.name }));
    },
  });
  return {
    agents: query.data ?? EMPTY_AGENTS,
    isLoading: hasOp && enabled && Boolean(workspaceId) && query.isPending,
    isError: query.isError,
    refetch: () => void query.refetch(),
  };
}

/**
 * Resolves the signed-in user ID for Goal authority gating. Fails closed (`null`) whenever identity
 * is pending, errored, or unverified so non-responsible readers never see permission controls.
 */
export function useGoalViewerUserId(enabled: boolean): string | null {
  const client = useCoreClient();
  const identity = useAccountIdentity();
  const hasCallerRead = typeof client.operations?.['caller.read'] === 'function';
  const fallbackCaller = useQuery<string | null>({
    queryKey: ['goal-viewer-caller', accountGeneration()],
    enabled: enabled && !identity.isSuccess && !identity.isError && hasCallerRead,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const caller = await client.operations['caller.read']({}, { signal });
      return caller.userId;
    },
  });
  if (identity.isSuccess) return identity.data.userId;
  if (identity.isError) return null;
  if (fallbackCaller.isSuccess) return fallbackCaller.data;
  return null;
}

function extractEntriesFromUnknown(raw: unknown, out: LoadedGoalEntry[], seen: Set<string>): void {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as Record<string, unknown>;
  const directEntry = record.goalEntry;
  const detailEntry =
    record.detail &&
    typeof record.detail === 'object' &&
    'item' in record.detail &&
    record.detail.item &&
    typeof record.detail.item === 'object'
      ? (record.detail.item as Record<string, unknown>).goalEntry
      : undefined;
  const entry = (directEntry ?? detailEntry) as Record<string, unknown> | undefined;
  if (entry && (entry.kind === 'summary' || entry.kind === 'decision')) {
    const body = typeof entry.body === 'string' ? entry.body.trim() : '';
    const rationale = typeof entry.rationale === 'string' ? entry.rationale.trim() : null;
    const cardId = typeof entry.cardId === 'string' ? entry.cardId : null;
    const scope =
      entry.scope === 'card' || entry.scope === 'line' || entry.scope === 'goal'
        ? entry.scope
        : undefined;
    const itemId =
      typeof record.id === 'string' ? record.id : `${entry.kind}:${cardId ?? ''}:${body}`;
    if (body && !seen.has(itemId)) {
      seen.add(itemId);
      out.push({ kind: entry.kind, cardId, scope, body, rationale });
    }
    return;
  }
  for (const key of ['items', 'runs', 'narrative', 'steps', 'pages'] as const) {
    const list = record[key];
    if (Array.isArray(list)) {
      for (const item of list) extractEntriesFromUnknown(item, out, seen);
    }
  }
  if (record.itemWindow && typeof record.itemWindow === 'object') {
    extractEntriesFromUnknown(record.itemWindow, out, seen);
  }
}

/** Reads already-loaded summary and decision Goal entries from the thread query cache (no new call). */
export function useLoadedGoalFeedEntries(
  workspaceId: string | null,
  threadId: string
): readonly LoadedGoalEntry[] {
  const cache = useQueryClient();
  const snapshotKey = useSyncExternalStore(
    (onStoreChange) => {
      let alive = true;
      let queued = false;
      const unsubscribe = cache.getQueryCache().subscribe(() => {
        if (!alive || queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (alive) onStoreChange();
        });
      });
      return () => {
        alive = false;
        unsubscribe();
      };
    },
    () => {
      if (!workspaceId || !threadId) return '';
      const queries = [
        ...cache.getQueryCache().findAll({ queryKey: ['thread-timeline', workspaceId, threadId] }),
        ...cache
          .getQueryCache()
          .findAll({ queryKey: ['thread-timeline-items', workspaceId, threadId] }),
        ...cache.getQueryCache().findAll({ queryKey: ['thread-items', workspaceId, threadId] }),
      ];
      return queries.map((q) => `${q.queryHash}:${q.state.dataUpdatedAt}`).join('|');
    }
  );
  return useMemo(() => {
    void snapshotKey;
    if (!workspaceId || !threadId) return [];
    const entries: LoadedGoalEntry[] = [];
    const seen = new Set<string>();
    const queries = [
      ...cache.getQueryCache().findAll({ queryKey: ['thread-timeline', workspaceId, threadId] }),
      ...cache
        .getQueryCache()
        .findAll({ queryKey: ['thread-timeline-items', workspaceId, threadId] }),
      ...cache.getQueryCache().findAll({ queryKey: ['thread-items', workspaceId, threadId] }),
    ];
    for (const query of queries) {
      extractEntriesFromUnknown(query.state.data, entries, seen);
    }
    return entries;
  }, [cache, snapshotKey, threadId, workspaceId]);
}

/** Reads only current owner projections; reading never proposes or admits work. */
export function useGoalView(workspaceId: string | null, threadId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.view(workspaceId ?? '', threadId),
    queryFn: async () => {
      const generation = accountGeneration();
      const view = await client.operations['goal.read']({
        workspaceId: workspaceId!,
        threadId,
      });
      if (generation !== accountGeneration()) {
        throw new Error('Discarded an earlier account response.');
      }
      return view;
    },
    enabled: Boolean(workspaceId && threadId),
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
  });
}
type Command =
  | Exclude<keyof typeof GOAL_OPERATION_DEFINITIONS, 'goal.read' | 'goal.graph'>
  | 'approval.respond';
type GoalCommandInput = {
  [K in Command]: { operation: K; input: Omit<OperationInput<K>, 'requestId'> };
}[Command];
/** Keeps one exact command identity through uncertain retries and installs the returned owner view. */
export function useGoalCommand(workspaceId: string, threadId: string) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  return useMutation({
    mutationFn: async (command: GoalCommandInput): Promise<GoalView | null> => {
      const signature = JSON.stringify(command);
      if (pending.current?.signature !== signature)
        pending.current = { signature, requestId: createRequestId() };
      const result = await client.operations[command.operation]({
        ...command.input,
        requestId: pending.current.requestId,
      } as never);
      return command.operation === 'approval.respond' ? null : (result as GoalView);
    },
    onSuccess: (view) => {
      pending.current = null;
      if (view) {
        cache.setQueryData(goalKeys.view(workspaceId, view.goal?.threadId ?? threadId), view);
      }
      void cache.invalidateQueries({ queryKey: goalKeys.view(workspaceId, threadId) });
    },
  });
}
/** Load one artifact for the review surface. */
export function useArtifact(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.artifact(workspaceId ?? '', artifactId),
    queryFn: (): Promise<GetArtifactResponse> =>
      client.operations['artifact.read']({ workspaceId: workspaceId as string, artifactId }),
    enabled: Boolean(workspaceId && artifactId),
  });
}

/** List version-keyed Artifact Reviews for one artifact. */
export function useArtifactReviews(workspaceId: string | null, artifactId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: goalKeys.reviews(workspaceId ?? '', artifactId),
    queryFn: async () =>
      (
        await client.operations['artifact.review-list']({
          workspaceId: workspaceId as string,
          artifactId,
        })
      ).reviews,
    enabled: Boolean(workspaceId && artifactId),
  });
}

/** Identifies contract-defined refusal before any Review or follow-up effect. */
function reviewCommandRefused(error: unknown) {
  return (
    error instanceof ApiCallError &&
    ['conflict', 'thread_busy', 'invalid_request', 'forbidden', 'not_found', 'stale'].includes(
      error.code ?? ''
    )
  );
}

/** Submit one exact decision, retaining its identity until an authoritative outcome or refusal. */
export function useSubmitArtifactReview(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const mutationKey = ['artifact.review.decide', workspaceId, artifactId, artifactVersion];
  const inFlight = useIsMutating({ mutationKey });
  const mutation = useMutation({
    mutationKey,
    retry: false,
    mutationFn: (input: ArtifactReviewDecisionInput) => {
      const signature = JSON.stringify({ workspaceId, artifactId, artifactVersion, input });
      if (pending.current && pending.current.signature !== signature)
        throw new Error('Inspect or retry the unconfirmed Review decision before changing it.');
      pending.current ??= { signature, requestId: input.requestId ?? createRequestId() };
      return client.operations['artifact.review.decide']({
        workspaceId,
        artifactId,
        artifactVersion,
        ...input,
        requestId: pending.current.requestId,
      });
    },
    onError: (error) => {
      if (reviewCommandRefused(error)) pending.current = null;
    },
    onSuccess: async () => {
      pending.current = null;
      await queryClient.invalidateQueries({ queryKey: goalKeys.reviews(workspaceId, artifactId) });
      await queryClient.invalidateQueries({ queryKey: workspaceKeys.attention(workspaceId) });
    },
  });
  return {
    ...mutation,
    isPending: mutation.isPending || inFlight > 0,
    isUncertain: mutation.isError && !reviewCommandRefused(mutation.error),
  };
}

/** Records an exact candidate choice with one request identity retained through uncertain retry. */
export function useSelectArtifactCandidate(
  workspaceId: string,
  artifactId: string,
  artifactVersion: number,
  contentDigest: string
) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const mutation = useMutation({
    retry: false,
    mutationFn: (reason: string | undefined) => {
      const signature = JSON.stringify({
        workspaceId,
        artifactId,
        artifactVersion,
        contentDigest,
        reason,
      });
      if (pending.current && pending.current.signature !== signature)
        throw new Error('Inspect or retry the unconfirmed candidate choice before changing it.');
      pending.current ??= { signature, requestId: createRequestId() };
      return client.operations['artifact.review.select']({
        workspaceId,
        artifactId,
        artifactVersion,
        contentDigest,
        requestId: pending.current.requestId,
        ...(reason ? { reason } : {}),
      });
    },
    onError: (error) => {
      if (reviewCommandRefused(error)) pending.current = null;
    },
    onSuccess: async () => {
      pending.current = null;
      await cache.refetchQueries({
        queryKey: goalKeys.reviews(workspaceId, artifactId),
        exact: true,
      });
    },
  });
  return { ...mutation, isUncertain: mutation.isError && !reviewCommandRefused(mutation.error) };
}
