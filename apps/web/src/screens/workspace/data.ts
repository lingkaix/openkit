import type { ConfigReadSet } from '@openkit/app-api-schemas';
import {
  type SuppressionConfirmationDetails,
  SuppressionConfirmationDetailsSchema,
} from '@openkit/app-api-schemas';
import {
  ApiCallError,
  type CoreClient,
  createRequestId,
  type WorkspaceRecord,
} from '@openkit/core-client';
import { parseReferenceScope } from '@openkit/protocol';
import { InfiniteQueryObserver, QueryObserver } from '@tanstack/query-core';
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  defineForm,
  type FormDefinition,
  type ReadSource,
  readProjection,
} from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { sentChanges, useSentChanges } from '../../app/sent-change';
import { isObservedAccessDenied, useObservedQuery } from '../../primitives';
import { workspaceReadSignal } from '../account/leave-scope';
import {
  chatKeys,
  conversationNavigationQuery,
  threadPath,
  useCurrentWorkspaceId,
  useMemberWorkspaces,
  useWorkspaces,
} from '../chat/data';
import { isDeniedRead } from '../chat/timeline/degraded';
import { attentionRefFromRow, resolve } from '../chat/timeline/resolve';
import {
  composeUserAuthoredKnowledgePage,
  type KnowledgePageState,
  patchKnowledgePageTitleBody,
  readKnowledgePageDisplay,
} from './knowledge-okf';

/**
 * Workspace / Overview data hooks (WP-6). Needs you, Agents, Knowledge, and
 * first-run readiness all flow through `@openkit/core-client` under TanStack
 * Query — server state is never copied into Zustand.
 */
/** Exact Workspace notebook page collection path for one retained Knowledge Base. */
export function workspaceKnowledgePageScopeId(
  workspaceId: string,
  knowledgeBaseId: string
): string {
  return `page/workspace/${workspaceId}/${knowledgeBaseId}`;
}

/** Whether one page reference targets the selected Workspace Knowledge Base. */
export function matchesWorkspaceKnowledgePageReference(
  scopeId: string,
  workspaceId: string,
  knowledgeBaseId: string
): boolean {
  const scope = parseReferenceScope(scopeId);
  return (
    scope?.family === 'page' &&
    scope.kind === 'workspace' &&
    scope.workspaceId === workspaceId &&
    scope.knowledgeBaseId === knowledgeBaseId
  );
}

/** Product label for one Knowledge page reference scope. */
export function knowledgePageScopeLabel(scopeId: string): string {
  const scope = parseReferenceScope(scopeId);
  if (!scope || scope.family !== 'page') return scopeId;
  if (scope.kind === 'workspace') return 'Workspace Knowledge';
  if (scope.kind === 'server') return 'Server Knowledge';
  if (scope.kind === 'user') return 'User Memory';
  return scopeId;
}

/** Optional citation evidence carried beside structured page references. */
export type KnowledgeCitationEvidence = {
  revision?: string;
  contentDigest?: string;
  referenceUri?: string;
};

/** Reads optional citation evidence without inferring values from scope or excerpt. */
export function readKnowledgeCitationEvidence(citation: unknown): KnowledgeCitationEvidence {
  if (!citation || typeof citation !== 'object') return {};
  const record = citation as Record<string, unknown>;
  return {
    revision: typeof record.revision === 'string' ? record.revision : undefined,
    contentDigest: typeof record.contentDigest === 'string' ? record.contentDigest : undefined,
    referenceUri: typeof record.referenceUri === 'string' ? record.referenceUri : undefined,
  };
}

/** Server and canonical URI citations expose revision and digest separately from the URI pin. */
export function shouldShowKnowledgeCitationEvidence(
  scopeId: string,
  evidence: KnowledgeCitationEvidence
): boolean {
  const scope = parseReferenceScope(scopeId);
  return scope?.kind === 'server' || evidence.referenceUri !== undefined;
}

export const workspaceKeys = {
  attention: (workspaceId: string) => ['attention', workspaceId] as const,
  dashboard: (workspaceId: string) => ['workspace-dashboard', workspaceId] as const,
  agents: (workspaceId: string) => ['agents', workspaceId] as const,
  workers: (workspaceId: string) => ['workspace-workers', workspaceId] as const,
  knowledge: (workspaceId: string) => ['knowledge', workspaceId] as const,
  knowledgeMasks: (workspaceId: string) => ['knowledge-masks', workspaceId] as const,
  knowledgeSources: (workspaceId: string) => ['knowledge-sources', workspaceId] as const,
  knowledgeIndexes: (workspaceId: string) => ['knowledge-indexes', workspaceId] as const,
  catalog: (workspaceId: string) => ['catalog', workspaceId] as const,
};

/** Re-export workspace selection and Worker conversation paths for Overview / Agents / Knowledge / First-run. */
export { threadPath, useCurrentWorkspaceId, useMemberWorkspaces, useWorkspaces };

/** Human attention row from `operations['attention.list']`. */
export type AttentionRow = Awaited<
  ReturnType<CoreClient['operations']['attention.list']>
>['items'][number];
/** Agent catalog entry from selected-Workspace resources. */
export type AgentEntry = Awaited<
  ReturnType<CoreClient['operations']['workspace.resources']>
>['agents'][number];
/** Current Worker row from `client.operations['worker.list']`. */
export type WorkspaceWorkerRow = Awaited<
  ReturnType<CoreClient['operations']['worker.list']>
>['items'][number];
/** One authorized Notebook page from `operations['knowledge.notebook.list']`. */
export type KnowledgeNotebookPage = Awaited<
  ReturnType<CoreClient['operations']['knowledge.notebook.list']>
>['pages'][number];
/** Bounded Knowledge Store projection returned by the live Source list read. */
export type KnowledgeStoreProjection = {
  sources: Awaited<ReturnType<CoreClient['operations']['knowledge.source.list']>>['items'];
};
/** Decision accepted by the existing Knowledge Proposal owner. */
export type KnowledgeProposalDecision = Omit<
  Parameters<CoreClient['operations']['knowledge.proposal.decide']>[0],
  'workspaceId' | 'proposalId'
>['decision'];
/** Exact Knowledge attention owner and decision submitted by the Web projection. */
export type KnowledgeProposalDecisionInput = {
  source: Extract<AttentionRow['source'], { type: 'knowledge' }>;
  decision: KnowledgeProposalDecision;
};
/** Unified Proposal preview payload returned by Workspace, Memory, and Server proposal readers. */
export type KnowledgeProposalPreview = Awaited<
  ReturnType<CoreClient['operations']['knowledge.proposal.read']>
>;

type KnowledgeProposalSource = KnowledgeProposalDecisionInput['source'];

/** Whether a Knowledge attention source belongs to the given Workspace notebook. */
export function isWorkspaceKnowledgeProposalSource(
  source: KnowledgeProposalSource,
  workspaceId: string
): boolean {
  const scope = source.ownerScope as
    | { readonly kind?: unknown; readonly workspaceId?: unknown }
    | undefined;
  return scope?.kind === 'workspace' && scope.workspaceId === workspaceId;
}

/** Whether the Web knows how to read and decide a Knowledge attention source's owning notebook. */
export function isSupportedKnowledgeProposalOwnerScope(source: KnowledgeProposalSource): boolean {
  const scope = source.ownerScope as
    | { readonly kind?: unknown; readonly workspaceId?: unknown; readonly userId?: unknown }
    | undefined;
  if (!scope) return false;
  if (scope.kind === 'workspace') return scope.workspaceId === source.workspaceId;
  if (scope.kind === 'user') return typeof scope.userId === 'string' && scope.userId.length > 0;
  return scope.kind === 'server';
}

/** Stable cache key segment distinguishing Workspace, User Memory, and Server Knowledge owners. */
export function knowledgeProposalOwnerScopeKey(
  ownerScope: KnowledgeProposalSource['ownerScope']
): string {
  const scope = ownerScope as
    | { readonly kind?: unknown; readonly workspaceId?: unknown; readonly userId?: unknown }
    | undefined;
  if (scope?.kind === 'workspace' && typeof scope.workspaceId === 'string') {
    return `workspace:${scope.workspaceId}`;
  }
  if (scope?.kind === 'user' && typeof scope.userId === 'string') {
    return `user:${scope.userId}`;
  }
  if (scope?.kind === 'server') return 'server';
  return 'unknown';
}

/** Plain label identifying non-Workspace Knowledge Proposals in Needs you and review rows. */
export function knowledgeProposalOwnerLabel(
  ownerScope: KnowledgeProposalSource['ownerScope']
): string | null {
  const scope = ownerScope as { readonly kind?: unknown } | undefined;
  if (scope?.kind === 'workspace') return null;
  if (scope?.kind === 'user') return 'Personal Memory';
  if (scope?.kind === 'server') return 'Server Knowledge';
  return 'Unsupported notebook';
}

/** Reads one Knowledge Proposal preview from its exact owning notebook operation. */
export function readKnowledgeProposal(
  client: CoreClient,
  source: KnowledgeProposalSource,
  options?: { readonly path?: string; readonly offset?: number }
): Promise<KnowledgeProposalPreview> {
  const scope = source.ownerScope as
    | { readonly kind?: unknown; readonly workspaceId?: unknown; readonly userId?: unknown }
    | undefined;
  if (scope?.kind === 'workspace' && scope.workspaceId === source.workspaceId) {
    return client.operations['knowledge.proposal.read']({
      workspaceId: source.workspaceId,
      proposalId: source.knowledgeProposalId,
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    });
  }
  if (scope?.kind === 'user' && typeof scope.userId === 'string' && scope.userId.length > 0) {
    return client.operations['memory.proposal.read']({
      proposalId: source.knowledgeProposalId,
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    });
  }
  if (scope?.kind === 'server') {
    return client.operations['knowledge.server.proposal.read']({
      proposalId: source.knowledgeProposalId,
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    });
  }
  throw new Error('This Knowledge Proposal belongs to an unsupported notebook.');
}
/** Active or lifted Notebook mask metadata returned by `knowledge.notebook.masks`. */
export type WorkspaceNotebookMask = Awaited<
  ReturnType<CoreClient['operations']['knowledge.notebook.masks']>
>['masks'][number];
/** Exact Knowledge Source read bound to one Workspace identity. */
export type ReadKnowledgeSourceCommand = {
  workspaceId: string;
  sourceId: string;
};
/** Workspace-bound Knowledge retrieval request. */
export type RetrieveKnowledgeCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['knowledge.retrieval']>[0], 'workspaceId'>;
};
/** Workspace-bound Knowledge context preparation request. */
export type PrepareKnowledgeContextCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['knowledge.context.prepare']>[0], 'workspaceId'>;
};
/** Workspace-bound Knowledge Manager answer request. */
export type AnswerKnowledgeManagerCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['knowledge.answer']>[0], 'workspaceId'>;
};
/** Workspace-bound Knowledge repair suggestion request. */
export type SuggestKnowledgeRepairsCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['knowledge.repair.suggest']>[0], 'workspaceId'>;
};
/** Workspace-bound Knowledge health-check request. */
export type CheckKnowledgeHealthCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['knowledge.health.check']>[0], 'workspaceId'>;
};

/** Sort Needs-you rows longest-waiting first (oldest `createdAt` first). */
export function sortByWaitingTime(rows: AttentionRow[]): AttentionRow[] {
  return rows.toSorted(
    (a, b) =>
      (a.createdAt ? new Date(a.createdAt).getTime() : 0) -
      (b.createdAt ? new Date(b.createdAt).getTime() : 0)
  );
}

/** The one Needs-you attention read of a Workspace, shared by every observer of that Workspace. */
export function humanAttentionQuery(client: CoreClient, workspaceId: string | null) {
  return {
    queryKey: workspaceKeys.attention(workspaceId ?? ''),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const readSignal = workspaceReadSignal(workspaceId as string, signal);
      const result = await client.operations['attention.list'](
        { workspaceId: workspaceId as string },
        { signal: readSignal }
      );
      readSignal.throwIfAborted();
      return sortByWaitingTime(result.items);
    },
    enabled: Boolean(workspaceId),
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  };
}

/** Removes retained data after authority denial while preserving the read's error and retry state. */
export function withoutDeniedReadData<
  T extends { data?: unknown; isError: boolean; error: unknown },
>(query: T): T {
  return query.isError && isDeniedRead(query.error) ? { ...query, data: undefined } : query;
}

/** List unified Needs you attention rows for one Workspace. */
export function useHumanAttention(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery(humanAttentionQuery(client, workspaceId));
}

/**
 * Counts the Needs-you attention rows of several Workspaces. `attention.list` reads one
 * Workspace, so this observes that same per-Workspace read once for each Workspace.
 *
 * @param workspaceIds Workspaces whose loaded attention rows are counted.
 * @returns The loaded row count and whether any Workspace failed to report.
 */
export function useHumanAttentionCount(workspaceIds: readonly string[]) {
  const client = useCoreClient();
  return useQueries({
    queries: workspaceIds.map((workspaceId) => humanAttentionQuery(client, workspaceId)),
    combine: (results) => ({
      incomplete: results.some((result) => result.isError),
      count: results.reduce(
        (count, result) =>
          count + (result.isError && isDeniedRead(result.error) ? 0 : (result.data?.length ?? 0)),
        0
      ),
    }),
  });
}

/** Bounded Workspace work-state projection returned by `operations['workspace.dashboard']`. */
export type WorkspaceDashboard = Awaited<
  ReturnType<CoreClient['operations']['workspace.dashboard']>
>;

/** Options for one Workspace dashboard read. Shared by the hook and Needs you. */
export function workspaceDashboardQuery(client: CoreClient, workspaceId: string | null) {
  return {
    queryKey: workspaceKeys.dashboard(workspaceId ?? ''),
    queryFn: () => client.operations['workspace.dashboard']({ workspaceId: workspaceId as string }),
    enabled: Boolean(workspaceId),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  };
}

/** One attention, navigation, and dashboard observer, built from the shared option factories. */
function createOverviewObservers(queryClient: QueryClient, core: CoreClient, workspaceId: string) {
  return {
    attention: new QueryObserver(queryClient, humanAttentionQuery(core, workspaceId)),
    navigation: new InfiniteQueryObserver(
      queryClient,
      conversationNavigationQuery(core, workspaceId)
    ),
    dashboard: new QueryObserver(queryClient, workspaceDashboardQuery(core, workspaceId)),
  };
}

type OverviewObservers = ReturnType<typeof createOverviewObservers>;

/** Current results of the three Needs you observers for one Workspace. Not a copy of their fields. */
export type WorkspaceOverviewObservation = {
  workspaceId: string;
  attention: ReturnType<OverviewObservers['attention']['getCurrentResult']>;
  navigation: ReturnType<OverviewObservers['navigation']['getCurrentResult']>;
  dashboard: ReturnType<OverviewObservers['dashboard']['getCurrentResult']>;
};

/**
 * Subscribes Needs you to one attention, navigation, and dashboard observer per Workspace.
 * The map holds observers. The snapshot holds their current result objects.
 */
function createOverviewReadStore() {
  const observers = new Map<string, OverviewObservers>();
  let snapshot: readonly WorkspaceOverviewObservation[] = [];
  let order: string[] = [];
  let syncing = false;
  const listeners = new Set<() => void>();

  const publish = () => {
    const next: WorkspaceOverviewObservation[] = [];
    let unchanged = snapshot.length === order.length;
    for (let index = 0; index < order.length; index += 1) {
      const workspaceId = order[index]!;
      const held = observers.get(workspaceId);
      if (!held) {
        unchanged = false;
        continue;
      }
      const attention = held.attention.getCurrentResult();
      const navigation = held.navigation.getCurrentResult();
      const dashboard = held.dashboard.getCurrentResult();
      const previous = snapshot[index];
      if (
        previous &&
        previous.workspaceId === workspaceId &&
        previous.attention === attention &&
        previous.navigation === navigation &&
        previous.dashboard === dashboard
      ) {
        next.push(previous);
      } else {
        unchanged = false;
        next.push({ workspaceId, attention, navigation, dashboard });
      }
    }
    if (unchanged) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const onResult = () => {
    if (!syncing) publish();
  };

  return {
    sync(workspaces: readonly WorkspaceRecord[], queryClient: QueryClient, core: CoreClient) {
      const live = new Set(workspaces.map((workspace) => workspace.id));
      for (const [id, held] of observers) {
        if (live.has(id)) continue;
        held.attention.destroy();
        held.navigation.destroy();
        held.dashboard.destroy();
        observers.delete(id);
      }
      order = workspaces.map((workspace) => workspace.id);
      syncing = true;
      try {
        for (const workspace of workspaces) {
          const existing = observers.get(workspace.id);
          if (!existing) {
            const held = createOverviewObservers(queryClient, core, workspace.id);
            observers.set(workspace.id, held);
            held.attention.subscribe(onResult);
            held.navigation.subscribe(onResult);
            held.dashboard.subscribe(onResult);
          } else {
            existing.attention.setOptions(humanAttentionQuery(core, workspace.id));
            existing.navigation.setOptions(conversationNavigationQuery(core, workspace.id));
            existing.dashboard.setOptions(workspaceDashboardQuery(core, workspace.id));
          }
        }
      } finally {
        syncing = false;
      }
      publish();
    },
    destroyAll() {
      for (const held of observers.values()) {
        held.attention.destroy();
        held.navigation.destroy();
        held.dashboard.destroy();
      }
      observers.clear();
      order = [];
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
  };
}

type OverviewReadStore = ReturnType<typeof createOverviewReadStore>;

/** Observes the existing per-Workspace reads for every member Workspace. */
export function useWorkspaceOverviewReads(workspaces: readonly WorkspaceRecord[]) {
  const queryClient = useQueryClient();
  const core = useCoreClient();
  const storeRef = useRef<OverviewReadStore | null>(null);
  if (storeRef.current === null) storeRef.current = createOverviewReadStore();
  const store = storeRef.current;

  useEffect(() => {
    store.sync(workspaces, queryClient, core);
  }, [core, queryClient, store, workspaces]);

  useEffect(() => {
    return () => store.destroyAll();
  }, [store]);

  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** List product-visible agents for one selected Workspace. */
export function useAgents(workspaceId: string | null, refreshError: Error | null = null) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: workspaceKeys.agents(workspaceId ?? ''),
      queryFn: async () =>
        (await client.operations['workspace.resources']({ workspaceId: workspaceId as string }))
          .agents,
      enabled: Boolean(workspaceId),
    },
    {
      scope: { kind: 'workspace', workspaceId: workspaceId ?? undefined },
      staleAfterMs: 5 * 60_000,
      externalError: isObservedAccessDenied(refreshError) ? null : refreshError,
    }
  );
}

/**
 * Read current Workers for one selected Workspace.
 *
 * @param workspaceId Selected Workspace identity, or null before selection settles.
 * @returns TanStack query for `client.operations['worker.list']`.
 */
export function useWorkspaceWorkers(workspaceId: string | null) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: workspaceKeys.workers(workspaceId ?? ''),
      queryFn: () => client.operations['worker.list']({ workspaceId: workspaceId as string }),
      enabled: Boolean(workspaceId),
      retry: false,
    },
    {
      scope: { kind: 'workspace', workspaceId: workspaceId ?? undefined },
      staleAfterMs: 60_000,
    }
  );
}

/**
 * Read one agent catalog entry once View details is open.
 *
 * @param workspaceId Selected Workspace that owns the agent row.
 * @param agentId Exact catalog id from the current list row.
 * @param enabled Whether the details disclosure is open.
 * @returns Lazy TanStack query for `client.operations['agent.read']`.
 */
export function useAgent(workspaceId: string | null, agentId: string, enabled: boolean) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: [...workspaceKeys.agents(workspaceId ?? ''), agentId],
      queryFn: () => client.operations['agent.read']({ agentId }),
      enabled: Boolean(workspaceId) && enabled,
      retry: false,
    },
    {
      scope: { kind: 'workspace', workspaceId: workspaceId ?? undefined },
      staleAfterMs: 60_000,
      observedAt: (agent) => agent.health.checkedAt ?? null,
    }
  );
}

/** @returns Mutation that refreshes agent health for one selected Workspace. */
export function useRefreshAgentHealth() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (workspaceId: string) => client.operations['agent.health-refresh']({ workspaceId }),
    retry: false,
    onSuccess: async (response, workspaceId) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.agents(workspaceId),
        exact: true,
      });
      await Promise.all(
        response.items.map((item) =>
          queryClient.invalidateQueries({
            queryKey: [...workspaceKeys.agents(workspaceId), item.agentId],
            exact: true,
          })
        )
      );
    },
  });
}

/** One bounded notebook page. Omitted limit returns the whole remainder. */
export const KNOWLEDGE_NOTEBOOK_PAGE_LIMIT = 50;

/** List workspace Notebook pages. The first read is one bounded page. */
export function useKnowledge(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: workspaceKeys.knowledge(workspaceId ?? ''),
    queryFn: () =>
      client.operations['knowledge.notebook.list']({
        workspaceId: workspaceId as string,
        limit: KNOWLEDGE_NOTEBOOK_PAGE_LIMIT,
      }),
    enabled: Boolean(workspaceId),
  });
}

/**
 * Maps a Knowledge API failure to public copy with no private server text.
 *
 * @param error Unknown query or mutation failure.
 * @param fallback Product copy for ordinary failures.
 * @returns Access-denied or the supplied fallback copy.
 */
export function knowledgeActionErrorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiCallError && error.code === 'workspace_access_denied'
    ? 'Access denied.'
    : fallback;
}

/**
 * Extracts Core's structured `cascade_confirmation_required` details for a forget or mask preview.
 * Returns null for any other error or malformed details.
 */
export function parseSuppressionConfirmation(
  error: unknown
): SuppressionConfirmationDetails | null {
  if (
    !(error instanceof ApiCallError) ||
    error.status !== 409 ||
    error.code !== 'cascade_confirmation_required'
  ) {
    return null;
  }
  const parsed = SuppressionConfirmationDetailsSchema.safeParse(error.details);
  return parsed.success ? parsed.data : null;
}

/**
 * Maps a Knowledge Proposal decision failure to plain copy and whether Core's write outcome is
 * uncertain (network, 5xx, or 409 recovery_required on acceptance) versus a definitive pre-commit
 * refusal (4xx conflict or validation/auth refusal).
 */
export function knowledgeProposalDecisionErrorMessage(
  error: unknown,
  decision: KnowledgeProposalDecision
): { readonly message: string; readonly uncertain: boolean } {
  if (decision === 'accepted') {
    if (error instanceof ApiCallError && error.status === 409) {
      if (error.code === 'conflict') {
        const reason =
          error.details && typeof error.details === 'object' && 'reason' in error.details
            ? (error.details as { readonly reason?: unknown }).reason
            : undefined;
        if (reason === 'changed_page_conflict') {
          return {
            message:
              'Another change updated this page before your decision. Refresh to inspect the latest version.',
            uncertain: false,
          };
        }
        if (reason === 'suppressed_page_conflict') {
          return {
            message: 'A page in this proposal is masked and cannot be accepted.',
            uncertain: false,
          };
        }
        if (reason === 'head_check_failed') {
          return {
            message: 'This proposal could not be published on the current notebook revision.',
            uncertain: false,
          };
        }
        return {
          message: 'This proposal could not be accepted on the current notebook revision.',
          uncertain: false,
        };
      }
      return {
        message: "We couldn't confirm the change. Check the proposal before deciding again.",
        uncertain: true,
      };
    }
    if (error instanceof ApiCallError && error.status < 500 && error.code !== 'recovery_required') {
      return {
        message: knowledgeActionErrorMessage(error, "Couldn't submit that proposal decision."),
        uncertain: false,
      };
    }
    return {
      message: "We couldn't confirm the change. Check the proposal before deciding again.",
      uncertain: true,
    };
  }
  return { message: "Couldn't submit that proposal decision.", uncertain: false };
}

/** List Workspace Knowledge masks (active and lifted) across all pages when the caller holds mask access. */
export function useWorkspaceNotebookMasks(workspaceId: string | null) {
  const client = useCoreClient();
  const operation = client.operations['knowledge.notebook.masks'];
  return useQuery({
    queryKey: workspaceKeys.knowledgeMasks(workspaceId ?? ''),
    queryFn: async ({ signal }) => {
      const masks: WorkspaceNotebookMask[] = [];
      let cursor: string | undefined;
      let resolvedWorkspaceId = workspaceId as string;
      const seenCursors = new Set<string>();
      for (;;) {
        signal.throwIfAborted();
        const page = await operation({
          workspaceId: workspaceId as string,
          includeLifted: true,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        resolvedWorkspaceId = page.workspaceId;
        masks.push(...page.masks);
        if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
      return { workspaceId: resolvedWorkspaceId, masks, nextCursor: null };
    },
    enabled: Boolean(workspaceId && typeof operation === 'function'),
    ...knowledgeListQuery,
  });
}

const knowledgeListQuery = {
  retry: false,
  refetchOnMount: 'always' as const,
} as const;

/** List workspace Knowledge Source identities. */
export function useKnowledgeSources(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: workspaceKeys.knowledgeSources(workspaceId ?? ''),
    queryFn: async () =>
      (await client.operations['knowledge.source.list']({ workspaceId: workspaceId as string }))
        .items,
    enabled: Boolean(workspaceId),
    ...knowledgeListQuery,
  });
}

/** Read fresh derived Knowledge Store indexes. */
export function useKnowledgeIndexes(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: workspaceKeys.knowledgeIndexes(workspaceId ?? ''),
    queryFn: () => client.operations['knowledge.indexes']({ workspaceId: workspaceId as string }),
    enabled: Boolean(workspaceId),
    ...knowledgeListQuery,
  });
}

/** @returns Mutation that reads one Knowledge Source identity. */
export function useReadKnowledgeSource() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: ReadKnowledgeSourceCommand) =>
      client.operations['knowledge.source.read']({
        workspaceId: command.workspaceId,
        sourceId: command.sourceId,
      }),
    retry: false,
  });
}

/** @returns Mutation that retrieves ranked Knowledge Store candidates. */
export function useRetrieveKnowledge() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: RetrieveKnowledgeCommand) =>
      sentChanges(client).retrieveKnowledge({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
  });
}

/** @returns Mutation that prepares source-traceable context material. */
export function usePrepareKnowledgeContext() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: PrepareKnowledgeContextCommand) =>
      sentChanges(client).prepareKnowledge({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
  });
}

/** @returns Mutation that answers one Knowledge Manager question. */
export function useAnswerKnowledgeManager() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: AnswerKnowledgeManagerCommand) =>
      client.operations['knowledge.answer']({ workspaceId: command.workspaceId, ...command.input }),
    retry: false,
  });
}

/** @returns Mutation that suggests review-required knowledge repairs. */
export function useSuggestKnowledgeRepairs() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: SuggestKnowledgeRepairsCommand) =>
      client.operations['knowledge.repair.suggest']({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
  });
}

/** @returns Mutation that inspects Knowledge Store health. */
export function useCheckKnowledgeHealth() {
  const client = useCoreClient();
  return useMutation({
    mutationFn: (command: CheckKnowledgeHealthCommand) =>
      client.operations['knowledge.health.check']({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
  });
}

const proposalPath = ({ source }: KnowledgeProposalDecisionInput) => [
  'knowledge-proposal',
  knowledgeProposalOwnerScopeKey(source.ownerScope),
  source.knowledgeProposalId,
];

export const proposalHome = (workspaceId: string) =>
  JSON.stringify(['knowledge-proposals', workspaceId]);

const proposalChange = {
  id: 'proposal',
  operation: 'knowledge.proposal.decide',
  identity: (t) => [...proposalPath(t), t.source.candidateRevision ?? '', t.decision],
  things: (t) => [proposalPath(t)],
  home: ({ source }) => proposalHome(source.workspaceId),
  verb: ({ decision }) => decision,
  words: 'your proposal decision was recorded',
  refusal: "Couldn't submit that proposal decision.",
  labels: {},
  input: ({ source, decision }, _, { revision }) => ({
    workspaceId: source.workspaceId,
    proposalId: source.knowledgeProposalId,
    candidateRevision: revision,
    decision,
  }),
  refresh: async (cache, { source, decision }) => {
    if (decision === 'accepted' && isWorkspaceKnowledgeProposalSource(source, source.workspaceId)) {
      void cache.invalidateQueries({ queryKey: workspaceKeys.knowledge(source.workspaceId) });
      void cache.invalidateQueries({
        queryKey: workspaceKeys.knowledgeIndexes(source.workspaceId),
      });
    }
    await readProjection(cache, workspaceKeys.attention(source.workspaceId));
  },
} satisfies FormDefinition<
  KnowledgeProposalDecisionInput,
  Record<never, never>,
  string,
  'knowledge.proposal.decide'
>;

function personalProposal({ source, decision }: KnowledgeProposalDecisionInput) {
  if (!source.candidateRevision) throw new Error('A current proposal is required.');
  return {
    proposalId: source.knowledgeProposalId,
    candidateRevision: source.candidateRevision,
    decision,
  };
}

const personalDecision = defineForm<KnowledgeProposalDecisionInput, Record<never, never>, string>()(
  {
    ...proposalChange,
    operation: 'memory.proposal.decide',
    input: personalProposal,
  }
);
const serverDecision = defineForm<KnowledgeProposalDecisionInput, Record<never, never>, string>()({
  ...proposalChange,
  operation: 'knowledge.server.proposal.decide',
  input: personalProposal,
});

export function useSubmitKnowledgeProposalDecision() {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  return {
    changes,
    hasReadRetry(workspaceId: string) {
      return changes
        .read()
        .some(
          (state) => state.home === proposalHome(workspaceId) && changes.forms.retryRead(state)
        );
    },
    bind(source: KnowledgeProposalSource, decision: KnowledgeProposalDecision = 'accepted') {
      const current =
        source.candidateRevision && isSupportedKnowledgeProposalOwnerScope(source)
          ? { revision: source.candidateRevision, values: {} }
          : undefined;
      const def =
        source.ownerScope?.kind === 'user'
          ? personalDecision
          : source.ownerScope?.kind === 'server'
            ? serverDecision
            : proposalChange;
      return changes.forms.bind(def, { source, decision }, current, cache);
    },
  };
}

export const pageHome = (id: string) => JSON.stringify(['notebook', id]);
export const notebookPage = (workspaceId: string, path: string) => [
  'notebook-page',
  workspaceId,
  path,
];
type Notebook = Awaited<ReturnType<CoreClient['operations']['knowledge.notebook.list']>>;
const readNotebook: ReadSource = (cache, key) => {
  if (key.length !== 2 || key[0] !== 'knowledge' || typeof key[1] !== 'string') return [];
  const book = cache.getQueryData<Notebook>(key);
  return book?.notebookRevision
    ? [{ thing: workspaceKeys.knowledge(key[1]), revision: book.notebookRevision }]
    : [];
};
export function refreshNotebook(cache: QueryClient, workspaceId: string) {
  return cache.invalidateQueries(
    { queryKey: workspaceKeys.knowledge(workspaceId), exact: true, refetchType: 'all' },
    { throwOnError: true }
  );
}

export async function refreshPublishedNotebook(cache: QueryClient, workspaceId: string) {
  void cache.invalidateQueries({ queryKey: workspaceKeys.knowledgeMasks(workspaceId) });
  void cache.invalidateQueries({ queryKey: workspaceKeys.knowledgeIndexes(workspaceId) });
  void cache.invalidateQueries({ queryKey: workspaceKeys.attention(workspaceId) });
  await readProjection(cache, workspaceKeys.knowledge(workspaceId));
}

export const blankPage = {
  path: '',
  title: '',
  content: '',
  sourceReference: null as string | null,
  state: 'stable' as KnowledgePageState,
};
export const createPage = defineForm<string, typeof blankPage, string>()({
  id: 'new-notebook-page',
  creates: true,
  operation: 'knowledge.notebook.create',
  words: 'the notebook page was created',
  refusal: "Couldn't save that entry.",
  identity: (id) => [id],
  home: pageHome,
  things: (id, v) => [notebookPage(id, v.path)],
  reference: (_, v) => v.path,
  labels: {
    path: 'Page',
    title: 'Title',
    content: 'Content',
    sourceReference: 'Registered source',
    state: 'Page state',
  },
  duringSave: 'separate',
  context: (_, v) => v,
  input: (workspaceId, v, base) => ({
    workspaceId,
    baseRevision: base.revision,
    path: v.path,
    content: composeUserAuthoredKnowledgePage({
      workspaceId,
      path: v.path,
      title: v.title.trim(),
      body: v.content,
      state: v.state,
      ...(v.sourceReference ? { sourceRefs: [v.sourceReference] } : {}),
    }),
    summary: `Create ${v.path}`,
  }),
  refresh: refreshNotebook,
});

type PageTarget = { workspaceId: string; path: string };
const pageEdit = {
  operation: 'knowledge.notebook.update' as const,
  overwrites: true,
  identity: (t: PageTarget) => [t.workspaceId, t.path],
  things: (t: PageTarget) => [notebookPage(t.workspaceId, t.path)],
  home: (t: PageTarget) => pageHome(t.workspaceId),
  reference: (t: PageTarget) => t.path,
  words: (t: PageTarget) => 'the changes to ' + t.path + ' were saved',
  refusal: "Couldn't save those changes.",
  resultRevision: (result: { notebookRevision: string }) => result.notebookRevision,
  reads: readNotebook,
  readFrom: (t: PageTarget) => workspaceKeys.knowledge(t.workspaceId),
  refresh: (cache: QueryClient, t: PageTarget) => refreshNotebook(cache, t.workspaceId),
};

export type DocumentEdit = { content: string; summary: string };
export const saveDocument = defineForm<PageTarget, DocumentEdit, string>()({
  ...pageEdit,
  id: 'edit-notebook-document',
  labels: { content: 'Page text', summary: 'Edit summary' },
  context: (_, values) => values,
  input: (t, { content, summary }, base) => ({
    workspaceId: t.workspaceId,
    baseRevision: base.revision,
    changes: [{ path: t.path, content }],
    summary,
  }),
  refresh(cache, t) {
    void cache.invalidateQueries({ queryKey: workspaceKeys.knowledgeIndexes(t.workspaceId) });
    void cache.invalidateQueries({ queryKey: workspaceKeys.attention(t.workspaceId) });
    return refreshNotebook(cache, t.workspaceId);
  },
});

// The original bytes belong to the read, never to the set of editable fields.
type PartsTarget = PageTarget & { original: string };
export function pageFields(path: string, original: string) {
  const { title, body, state } = readKnowledgePageDisplay(path, original);
  return { title, content: body, state };
}
export type PageFields = ReturnType<typeof pageFields>;
function publication(t: PartsTarget, v: PageFields, base: PageFields) {
  return {
    content: patchKnowledgePageTitleBody({
      path: t.path,
      content: t.original,
      ...(v.title !== base.title ? { title: v.title.trim() } : {}),
      ...(v.content !== base.content ? { body: v.content } : {}),
      ...(v.state !== null && v.state !== base.state ? { state: v.state } : {}),
    }),
    summary: 'Edit ' + t.path,
  };
}
export const savePageParts = defineForm<PartsTarget, PageFields, string>()({
  ...pageEdit,
  id: 'edit-notebook-parts',
  labels: { title: 'Title', content: 'Content', state: 'Page state' },
  context: (t, v, base) => publication(t, v, base.values),
  input(t, v, base) {
    const { content, summary } = publication(t, v, base.values);
    return {
      workspaceId: t.workspaceId,
      baseRevision: base.revision,
      changes: [{ path: t.path, content }],
      summary,
    };
  },
});
export const saveBrowserPage = defineForm<PartsTarget, PageFields, string>()({
  ...savePageParts,
  id: 'edit-browser-page',
  duringSave: 'separate',
});

export const removePage = defineForm<
  { workspaceId: string; path: string; digest: string },
  Record<never, never>,
  string
>()({
  id: 'remove-notebook-page',
  operation: 'knowledge.notebook.delete',
  identity: (t) => [t.workspaceId, t.path],
  things: (t) => [['remove-page', t.workspaceId, t.path]],
  alsoBlocks: (t) => [notebookPage(t.workspaceId, t.path)],
  home: (t) => pageHome(t.workspaceId),
  reference: (t) => t.path,
  words: (t) => 'the page ' + t.path + ' was removed',
  refusal: "Couldn't remove that entry.",
  labels: {},
  input: (t, _, base) => ({
    workspaceId: t.workspaceId,
    baseRevision: base.revision,
    path: t.path,
    expectedContentDigest: t.digest,
    confirmRemoval: true,
    summary: 'Remove ' + t.path,
  }),
  refresh: (cache, t) => readProjection(cache, workspaceKeys.knowledge(t.workspaceId)),
});

export type RestoreGroup = { fromRevision: string; pageIds: readonly string[] };
export type LiftedPages = {
  remaining: readonly RestoreGroup[];
  restored: number;
  present: readonly string[];
  combined: boolean;
};
type RestoreSelection = { paths: string[]; summary: string; confirmRemoval: boolean };
type RestoreTarget = {
  workspaceId: string;
  fromRevision: string;
  batch?: LiftedPages & { first: string };
};
export const restoreNotebook = defineForm<RestoreTarget, RestoreSelection, string>()({
  id: 'restore-notebook',
  operation: 'knowledge.notebook.restore',
  identity: (t) => [
    t.workspaceId,
    t.batch ? 'lifted' : 'history',
    t.batch?.first ?? t.fromRevision,
  ],
  editableTarget: true,
  things: (t, v) => v.paths.map((path) => notebookPage(t.workspaceId, path)),
  labels: { paths: 'Pages to restore', summary: 'Restore summary', confirmRemoval: 'Remove pages' },
  words: 'the selected pages were restored',
  refusal: "Couldn't restore those pages.",
  home: (t) => pageHome(t.workspaceId),
  verb: (t) => (t.batch ? 'Restore lifted pages' : 'Restore from history'),
  context: (t, v, base) => ({
    ...v,
    fromRevision: t.fromRevision,
    baseRevision: base.revision,
    batch: t.batch,
  }),
  input: (t, v, base) => ({
    workspaceId: t.workspaceId,
    baseRevision: base.revision,
    fromRevision: t.fromRevision,
    pageIds: v.paths.map((path) => path.slice(0, -3)),
    summary: v.summary,
    ...(v.confirmRemoval ? { confirmRemoval: true as const } : {}),
  }),
  refresh: async (cache, { workspaceId }) => {
    await refreshPublishedNotebook(cache, workspaceId);
  },
});

const workspaceCreation = defineForm<null, { name: string }, null>()({
  id: 'new-workspace',
  creates: true,
  operation: 'workspace.create',
  identity: () => ['new-workspace'],
  things: () => [['new-workspace']],
  words: 'the Workspace was created',
  refusal: "Couldn't create that workspace.",
  labels: { name: 'Name' },
  input: (_, v) => ({ name: v.name.trim() }),
  install(cache, _, workspace) {
    cache.setQueryData<WorkspaceRecord[]>(chatKeys.workspaces, (current = []) =>
      current.some((item) => item.id === workspace.id) ? current : [...current, workspace]
    );
  },
  refresh: (cache) =>
    cache.invalidateQueries({ queryKey: chatKeys.workspaces }, { throwOnError: true }),
});
export function useCreateWorkspace() {
  const changes = useSentChanges(useCoreClient());
  const form = changes.forms.bind(
    workspaceCreation,
    null,
    { revision: null, values: { name: '' } },
    useQueryClient()
  );
  return { changes, form };
}

/** A conversation route can open on an attention anchor. Artifact and material routes cannot. */
function acceptsAttentionAnchor(path: string): boolean {
  return /^\/w\/[^/]+\/t\/[^/]+$/.test(path);
}

/** Open the owning workspace-change, thread, goal, or artifact surface for a Needs-you row. */
export function openHrefForRow(row: AttentionRow): string | null {
  // Knowledge rows open inline or via Open in Knowledge (Workspace-owned only), never via Open.
  if (row.source.type === 'knowledge') return null;
  const resolved = resolve(attentionRefFromRow(row));
  if (!('path' in resolved)) return null;
  // Knowledge and agent readiness had no Open link.
  if (resolved.path === '/knowledge' || resolved.path === '/agents') return null;
  const params = new URLSearchParams(resolved.search);
  if (acceptsAttentionAnchor(resolved.path)) params.set('attention', row.id);
  const search = params.toString();
  return search ? `${resolved.path}?${search}` : resolved.path;
}

/** Map agent health into the plain-language readiness vocabulary (DESIGN.md §13). */
export function readinessLabel(agent: AgentEntry): {
  label: string;
  tone: 'positive' | 'informative' | 'notice' | 'negative' | 'neutral';
} {
  if (agent.status === 'disabled') {
    return { label: 'Resting', tone: 'neutral' };
  }
  switch (agent.health.status) {
    case 'ready':
      return { label: 'Ready', tone: 'positive' };
    case 'running':
    case 'starting':
      return { label: 'Working', tone: 'informative' };
    case 'offline':
    case 'failed':
      return { label: 'Needs attention', tone: 'notice' };
    default:
      return { label: 'Unknown', tone: 'neutral' };
  }
}

/** Short lane copy from the agent role kind. Absent kind is generic Worker, never inferred. */
export function agentLane(kind: AgentEntry['kind']): string {
  switch (kind) {
    case 'researcher':
      return 'Research — finds and checks information';
    case 'coder':
      return 'Coding — implements and verifies changes';
    case 'planner':
      return 'Planning — structures multi-step work';
    case 'reviewer':
      return 'Review — checks work before it lands';
    case 'internal':
      return 'Internal worker';
    case null:
      return 'Worker';
  }
}

/** Initials for the agent avatar. */
export function agentInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
}

/** Cycle worker hues so roster cards stay visually distinct. */
export function agentHue(index: number): 'scout' | 'quill' | 'ledger' | 'pixel' {
  const hues = ['scout', 'quill', 'ledger', 'pixel'] as const;
  return hues[index % hues.length]!;
}

/** Workspace catalog summary from `operations['catalog.read']`. */
export type WorkspaceCatalogSummary = Awaited<ReturnType<CoreClient['operations']['catalog.read']>>;

/**
 * Reads the selected-Workspace Skill, MCP, and plugin catalog.
 *
 * @param workspaceId Validated selected Workspace, or null before discovery settles.
 * @returns One TanStack query over the catalog summary.
 */
export function useWorkspaceCatalog(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: workspaceKeys.catalog(workspaceId ?? ''),
    queryFn: () => client.operations['catalog.read']({ workspaceId: workspaceId as string }),
    enabled: Boolean(workspaceId),
    retry: false,
  });
}

/** Exact Skill import bound to one Workspace revision. */
export type ImportSkillCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['catalog.skill-import']>[0], 'workspaceId'>;
};

/** @returns Mutation that imports one Skill and refreshes the catalog. */
export function useImportSkill() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: ImportSkillCommand) =>
      client.operations['catalog.skill-import']({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact Skill pin change bound to one Workspace revision. */
export type SetSkillPinCommand = {
  digest: string | null;
  expectedPinDigest: string | null;
  expectedReadSet: ConfigReadSet;
  skillId: string;
  workspaceId: string;
};

/** @returns Mutation that pins or unpins one Skill. */
export function useSetSkillPin() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: SetSkillPinCommand) =>
      client.operations['catalog.skill-pin']({
        workspaceId: command.workspaceId,
        skillId: command.skillId,
        digest: command.digest,
        expectedPinDigest: command.expectedPinDigest,
        expectedReadSet: command.expectedReadSet,
        requestId: createRequestId(),
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact Skill candidate submission bound to one Workspace revision. */
export type SubmitSkillCandidateCommand = {
  workspaceId: string;
  skillId: string;
  input: Omit<
    Parameters<CoreClient['operations']['catalog.skill-candidate-submit']>[0],
    'workspaceId' | 'skillId'
  >;
};

/** @returns Mutation that submits one Skill candidate. */
export function useSubmitSkillCandidate() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: SubmitSkillCandidateCommand) =>
      client.operations['catalog.skill-candidate-submit']({
        workspaceId: command.workspaceId,
        skillId: command.skillId,
        ...command.input,
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Withdraws a proposed candidate through Core's current actor authority checks. */
export function useWithdrawSkillCandidate() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      workspaceId: string;
      candidateId: string;
      expectedReadSet: ConfigReadSet;
    }) =>
      client.operations['catalog.skill-candidate-withdraw']({
        ...input,
        requestId: createRequestId(),
      }),
    retry: false,
    onSuccess: (_result, input) =>
      queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(input.workspaceId),
        exact: true,
      }),
  });
}

/** Exact Skill candidate decision bound to one Workspace revision. */
export type DecideSkillCandidateCommand = {
  candidateId: string;
  decision: 'promoted' | 'rejected' | 'withdrawn';
  expectedCurrentDigest: string | null;
  expectedReadSet: ConfigReadSet;
  workspaceId: string;
};

/** @returns Mutation that decides one Skill candidate. */
export function useDecideSkillCandidate() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: DecideSkillCandidateCommand) =>
      client.operations['catalog.skill-candidate-decide']({
        workspaceId: command.workspaceId,
        candidateId: command.candidateId,
        decision: command.decision,
        expectedCurrentDigest: command.expectedCurrentDigest,
        expectedReadSet: command.expectedReadSet,
        requestId: createRequestId(),
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact Skill default selection bound to one Workspace revision. */
export type SelectSkillDefaultCommand = {
  digest: string;
  expectedCurrentDigest: string | null;
  expectedReadSet: ConfigReadSet;
  skillId: string;
  workspaceId: string;
};

/** @returns Mutation that selects one Skill default digest. */
export function useSelectSkillDefault() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: SelectSkillDefaultCommand) =>
      client.operations['catalog.skill-select']({
        workspaceId: command.workspaceId,
        skillId: command.skillId,
        digest: command.digest,
        expectedCurrentDigest: command.expectedCurrentDigest,
        expectedReadSet: command.expectedReadSet,
        requestId: createRequestId(),
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact MCP version selection bound to one Workspace revision. */
export type SelectMcpVersionCommand = {
  digest: string;
  expectedCurrentDigest: string | null;
  expectedReadSet: ConfigReadSet;
  mcpId: string;
  workspaceId: string;
};

/** @returns Mutation that selects one MCP configuration version. */
export function useSelectMcpVersion() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: SelectMcpVersionCommand) =>
      client.operations['catalog.mcp-select']({
        workspaceId: command.workspaceId,
        mcpId: command.mcpId,
        digest: command.digest,
        expectedCurrentDigest: command.expectedCurrentDigest,
        expectedReadSet: command.expectedReadSet,
        requestId: createRequestId(),
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact MCP binding change bound to one Workspace revision. */
export type UpdateMcpBindingCommand = {
  allowedTools: string[];
  bindingRevision: number;
  enabled: boolean;
  expectedReadSet: ConfigReadSet;
  mcpId: string;
  schemaPolicy: 'pinned' | 'tracking';
  timeoutMs: number;
  workspaceId: string;
};

/** @returns Mutation that updates one MCP binding. */
export function useUpdateMcpBinding() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: UpdateMcpBindingCommand) =>
      client.operations['catalog.mcp-binding']({
        workspaceId: command.workspaceId,
        mcpId: command.mcpId,
        allowedTools: command.allowedTools,
        bindingRevision: command.bindingRevision,
        enabled: command.enabled,
        expectedReadSet: command.expectedReadSet,
        requestId: createRequestId(),
        schemaPolicy: command.schemaPolicy,
        timeoutMs: command.timeoutMs,
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact MCP configuration create bound to one Workspace revision. */
export type CreateMcpConfigCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['catalog.mcp-create']>[0], 'workspaceId'>;
};

/** @returns Mutation that creates one inactive MCP configuration. */
export function useCreateMcpConfig() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: CreateMcpConfigCommand) =>
      client.operations['catalog.mcp-create']({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Exact plugin import bound to one Workspace revision. */
export type ImportPluginCommand = {
  workspaceId: string;
  input: Omit<Parameters<CoreClient['operations']['catalog.plugin-import']>[0], 'workspaceId'>;
};

/** @returns Mutation that imports one Agent Plugin package. */
export function useImportPlugin() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: ImportPluginCommand) =>
      client.operations['catalog.plugin-import']({
        workspaceId: command.workspaceId,
        ...command.input,
      }),
    retry: false,
    onSuccess: async (_response, command) => {
      await queryClient.invalidateQueries({
        queryKey: workspaceKeys.catalog(command.workspaceId),
        exact: true,
      });
    },
  });
}

/** Human-readable completion label from an ISO timestamp. */
export function completionLabel(completedAt: string, now = Date.now()): string {
  const ms = Math.max(0, now - new Date(completedAt).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'Finished just now';
  if (minutes < 60) return `Finished ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `Finished ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Finished ${days}d`;
}

/** Human-readable waiting label from an ISO timestamp. */
export function waitingLabel(createdAt: string | undefined, now = Date.now()): string | null {
  if (!createdAt) return null;
  const ms = Math.max(0, now - new Date(createdAt).getTime());
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'Waiting just now';
  if (minutes < 60) return `Waiting ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `Waiting ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Waiting ${days}d`;
}
