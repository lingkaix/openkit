import type {
  ConversationNavigationResponse,
  HumanAttentionRow,
  OperationOutput,
  WorkerEnvironmentSummary,
} from '@openkit/app-api-schemas';
import {
  ApiCallError,
  type CoreClient,
  type SseEventEnvelope,
  type Thread,
} from '@openkit/core-client';
import {
  ItemSchema,
  isSealedTurnTerminal,
  type ReasoningEffort,
  UserInputQuestionsSchema,
} from '@openkit/protocol';
import {
  hashKey,
  type QueryClient,
  type QueryKey,
  skipToken,
  type UseQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  useConnectionFailure,
  useCoreClient,
  useOptionalCoreClient,
  useWorkspaceCheck,
} from '../../app/core-client';
import {
  type ChangeSnapshot,
  changeKey,
  threadActionKey,
  threadHome,
  useChangeResult,
  useSentChanges,
} from '../../app/sent-change';
import {
  type ComposerWorkerEnvironmentOption,
  type ComposerWorkerEnvironments,
  toastQueue,
  useObservedQueries,
} from '../../primitives';
import { useAccountChanging } from '../account/AccountScope';
import { accountGeneration } from '../account/generation';
import { workspaceListKeys } from '../account/leave-scope';
import { reuseAdmissionList } from '../account/session';
import { useWorkspaceStore } from '../workspace-store';
import { availableApprovalEffect, settledRequestText } from './approval-effect';
import { watchPageVisibility } from './stream-visibility';
import { publishDashboardClockSample } from './timeline/clock-offset';
import {
  backoffDelayMs,
  isBusyStatus,
  isCursorExpired,
  lostUpdateSameCount,
  readRetryAfterSeconds,
  retryAfterDelayMs,
} from './timeline/degraded';
import { composerDraftKey } from './timeline/draft-undo';
import {
  cursorInput,
  type HeldTimeline,
  holdFromResponse,
  holdItems,
  IDLE_POLL_MS,
  level2Input,
  openingInput,
  type TimelineAnchorRequest,
  timelineAnchorFromKey,
  timelineKey,
  windowPollMs,
} from './timeline/window';

/** One item in a thread's stream (the protocol Item union, via the response type). */
export type ThreadItem = ListThreadItemsResponse['items'][number];

/**
 * Chat/task data hooks (WP-4). All thread, item, and turn access flows through
 * `@openkit/core-client` under TanStack Query — server state is never copied into
 * Zustand (rebuild-stack data boundary). Query and lifecycle-mutation keys are
 * centralized so each command retains its exact owner and invalidates precisely.
 */
export const chatKeys = {
  ...workspaceListKeys,
  threads: (workspaceId: string) => ['threads', workspaceId] as const,
  navigation: (workspaceId: string) => ['threads', workspaceId, 'navigation'] as const,
  thread: (workspaceId: string, threadId: string) => ['thread', workspaceId, threadId] as const,
  items: (workspaceId: string, threadId: string) => ['items', workspaceId, threadId] as const,
  itemCursor: (workspaceId: string, threadId: string) =>
    ['items', workspaceId, threadId, 'cursor'] as const,
  loadedEarlier: (workspaceId: string, threadId: string) =>
    ['items', workspaceId, threadId, 'earlier'] as const,
  dashboard: (workspaceId: string, threadId: string) =>
    ['thread-dashboard', workspaceId, threadId] as const,
  conversationTargets: (workspaceId: string, threadId?: string) =>
    ['conversation-targets', workspaceId, threadId ?? 'starter'] as const,
  workerEnvironments: (workspaceId: string) => ['worker-environments', workspaceId] as const,
  turnChanges: (workspaceId: string, threadId: string, turnId: string) =>
    ['turn-changes', workspaceId, threadId, turnId] as const,
};

export interface ConversationDraft {
  files?: File[];
  /** Payload-bound consent from the existing Worker handoff confirmation. */
  fileHandoffConfirmed?: true;
  input: string;
  targetRef: string;
  logicalModelId?: string;
  /** Optional explicit effort retained with the command's exact retry identity. */
  reasoningEffort?: ReasoningEffort;
  artifactRefs: Array<{ artifactId: string; artifactVersion: number }>;
  workerStorageChoice?: {
    expectedRevision: number;
    kind: 'selected';
    purpose: 'work';
    storageRef: string;
  };
}

/** Maps one retained-environment list page onto Composer Advanced options. */
export function projectWorkerEnvironmentOptions(
  environments: readonly WorkerEnvironmentSummary[],
  threads: readonly Pick<Thread, 'id' | 'name' | 'preview'>[]
): ComposerWorkerEnvironmentOption[] {
  return environments.map((environment) => {
    const labels = contributorLabels(environment.contributors, threads);
    return {
      createdAt: environment.createdAt,
      expectedRevision: environment.revision,
      layoutDigest: environment.layoutDigest,
      lineage: contributorLineage(environment.contributors, labels),
      occupancy: environmentOccupancy(environment.state),
      purpose: 'work',
      sourceLabel: labels.join(', ') || 'Authorized conversation',
      storageRef: environment.storageRef,
    };
  });
}

/** The Workspace Sandbox page shared by Administration and the composer. */
export function useWorkerEnvironments(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: chatKeys.workerEnvironments(workspaceId ?? ''),
    enabled: Boolean(workspaceId),
    retry: false,
    queryFn: () =>
      client.operations['worker-environment.list']({
        workspaceId: workspaceId as string,
        ...{ limit: 100 },
      }),
  });
}

/** Discard the old page and its pending read. Only an open list fetches again immediately. */
export function resetWorkerEnvironments(queryClient: QueryClient, workspaceId: string | null) {
  if (!workspaceId) return;
  void queryClient.resetQueries({
    queryKey: chatKeys.workerEnvironments(workspaceId),
    exact: true,
  });
}

/** Loads retained environments for Composer Advanced settings after the operator opens them. */
export function useComposerWorkerEnvironments(
  workspaceId: string | null,
  threadId: string | null
): ComposerWorkerEnvironments {
  const client = useCoreClient();
  const [browse, setBrowse] = useState(false);
  const selectedWorkspace = browse ? workspaceId : null;
  const query = useWorkerEnvironments(selectedWorkspace);
  const threads = useThreads(selectedWorkspace);
  const check = useMutation({
    mutationFn: async (environment: ComposerWorkerEnvironmentOption) =>
      client.operations['worker-environment.select']({
        workspaceId: workspaceId as string,
        ...workerEnvironmentSelectRequest(threadId as string, environment),
      }),
  });
  return {
    items:
      query.isSuccess && threads.isSuccess
        ? projectWorkerEnvironmentOptions(query.data.items, threads.data)
        : [],
    onBrowse: () => {
      if (browse) {
        void query.refetch();
        void threads.refetch();
        return;
      }
      setBrowse(true);
    },
    onCheck: threadId
      ? (environment) => {
          check.mutate(environment);
        }
      : undefined,
    selectionCheck:
      threadId && check.variables
        ? {
            message: check.isPending
              ? 'Checking permission…'
              : check.isError
                ? workerEnvironmentCheckMessage(check.error)
                : 'Preview passed. Task permissions are checked again when you send.',
            status: check.isPending ? 'pending' : check.isError ? 'denied' : 'admitted',
            storageRef: check.variables.storageRef,
          }
        : null,
    status: !browse
      ? 'idle'
      : query.isError || threads.isError
        ? isWorkerEnvironmentAccessDenied(query.error) ||
          isWorkerEnvironmentAccessDenied(threads.error)
          ? 'denied'
          : 'error'
        : query.isPending || threads.isPending
          ? 'loading'
          : 'ready',
    threadId,
  };
}

/** Resolves visible contributor Threads to readable source labels. */
function contributorLabels(
  contributors: readonly WorkerEnvironmentSummary['contributors'][number][],
  threads: readonly Pick<Thread, 'id' | 'name' | 'preview'>[]
): string[] {
  return [
    ...new Set(
      contributors.flatMap((contributor) => {
        const thread = threads.find((candidate) => candidate.id === contributor.threadId);
        const label = thread?.name?.trim() || thread?.preview?.trim();
        return label ? [label] : [];
      })
    ),
  ];
}

/** Summarizes recorded contributor purposes without inferring the new Task purpose. */
function contributorLineage(
  contributors: readonly WorkerEnvironmentSummary['contributors'][number][],
  labels: readonly string[]
): string {
  const purposes = [
    ...new Set(
      contributors.map((contributor) =>
        contributor.purpose === 'independent-review' ? 'Independent review' : 'Work'
      )
    ),
  ];
  const purposeText = purposes.join(', ') || 'Work';
  return labels.length > 0 ? `${purposeText} from ${labels.join(', ')}` : purposeText;
}

/** Labels recorded occupancy without claiming that reuse is authorized. */
function environmentOccupancy(state: WorkerEnvironmentSummary['state']): string {
  switch (state) {
    case 'idle':
      return 'Idle';
    case 'reserved':
      return 'Busy';
    case 'attached':
      return 'Attached';
    case 'purge-pending':
      return 'Unavailable';
    default:
      return 'Unknown';
  }
}

/** Builds a read-only selection preview for an independent Task. */
function workerEnvironmentSelectRequest(
  threadId: string,
  environment: Pick<
    ComposerWorkerEnvironmentOption,
    'expectedRevision' | 'layoutDigest' | 'purpose' | 'storageRef'
  >
) {
  return {
    adjudicatedThreadIds: [] as string[],
    expectedRevision: environment.expectedRevision,
    goalId: null,
    layoutDigest: environment.layoutDigest,
    purpose: environment.purpose,
    storageRef: environment.storageRef,
    taskId: null,
    threadId,
  };
}

/** Preserves the public selection refusal without discarding the draft. */
function workerEnvironmentCheckMessage(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message
    : "Couldn't use this Sandbox.";
}

/** Distinguishes an access refusal from an unavailable inventory. */
function isWorkerEnvironmentAccessDenied(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 401 || error.status === 403);
}

/** Lists the current Workspace Composer targets for a starter or active Thread. */
export function useConversationTargets(workspaceId: string | null, threadId?: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: chatKeys.conversationTargets(workspaceId ?? '', threadId),
    queryFn: () =>
      client.operations['conversation.targets']({
        workspaceId: workspaceId as string,
        threadId: threadId,
      }),
    enabled: Boolean(workspaceId),
  });
}

/** Server-projected conversation activity of one Thread. */
export type ThreadActivity = ConversationNavigationResponse['items'][number]['activity'];

/**
 * Builds the one Thread route (DESIGN.md §3.1) that retains the Thread's owning Workspace.
 * Chat, Task and Goal share it; the page adapts to the Thread's activity.
 *
 * @param workspaceId Workspace that owns the Thread.
 * @param threadId Thread to open, encoded as one route segment.
 * @returns `/w/:workspaceId/t/:threadId`.
 */
export function threadPath(workspaceId: string, threadId: string): string {
  return `/w/${encodeURIComponent(workspaceId)}/t/${encodeURIComponent(threadId)}`;
}

/** History state that tells the Thread route which activity the opener already knows. */
export interface ThreadRouteState {
  readonly threadActivity: Exclude<ThreadActivity, 'unknown'>;
}

/**
 * The activity hint for `navigate(threadPath(...), { state })` or `<Link state>`.
 * Unknown activity carries no hint, so the route opens Chat without reclassifying it.
 */
export function threadRouteState(activity: ThreadActivity): ThreadRouteState | undefined {
  return activity === 'unknown' ? undefined : { threadActivity: activity };
}

/** Reads a Thread route activity hint from history state, ignoring anything else. */
export function threadActivityHint(state: unknown): ThreadRouteState['threadActivity'] | null {
  if (!state || typeof state !== 'object' || !('threadActivity' in state)) return null;
  const value = (state as { threadActivity: unknown }).threadActivity;
  return value === 'chat' || value === 'task' || value === 'goal' ? value : null;
}

/**
 * Routes Use only when navigation classifies that same Workspace Thread.
 * A missing row or another owner does not fall through to Chat.
 */
export function classifiedThreadPath(
  workspaceId: string,
  threadId: string,
  items: ConversationNavigationResponse['items'] | undefined
): string | null {
  const item = items?.find((row) => row.thread.id === threadId);
  if (
    !item ||
    item.thread.owner.kind !== 'workspace' ||
    item.thread.owner.workspaceId !== workspaceId
  ) {
    return null;
  }
  return threadPath(workspaceId, threadId);
}

/** One authorized Workspace row with the caller's explicit relationship and access cause. */
export type WorkspaceAdmission = Awaited<
  ReturnType<CoreClient['operations']['workspace.list']>
>['items'][number];

/**
 * Generation of the latest Workspace discovery started on one QueryClient.
 *
 * The switcher reads a summary projection written from inside discovery. TanStack
 * does not revert that write when a slower response finishes after a newer read,
 * so publication is tied to this generation instead.
 */
const workspaceDiscoveryEpoch = new WeakMap<QueryClient, number>();

/** Starts one Workspace discovery. A later start supersedes this one's publication. */
export function beginWorkspaceDiscovery(queryClient: QueryClient): number {
  const next = (workspaceDiscoveryEpoch.get(queryClient) ?? 0) + 1;
  workspaceDiscoveryEpoch.set(queryClient, next);
  return next;
}

/**
 * Publishes Workspace rows for the switcher when this discovery is still current.
 *
 * @returns The Workspace records for the discovery query, without the caller's relationship fields.
 * @throws DOMException when the signal is aborted or a newer discovery has started.
 */
export function commitDiscoveredWorkspaces(
  queryClient: QueryClient,
  signal: AbortSignal,
  epoch: number,
  items: readonly WorkspaceAdmission[]
) {
  signal.throwIfAborted();
  if (workspaceDiscoveryEpoch.get(queryClient) !== epoch) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  queryClient.setQueryData(chatKeys.workspaceSummaries, items);
  return items.map((entry) => entry.workspace);
}

/** List the workspaces the user can act in. */
export function useWorkspaces() {
  const check = useWorkspaceCheck();
  const changing = useAccountChanging();
  const list = useQuery({
    queryKey: chatKeys.workspaces,
    enabled: !changing,
    // A late personal-only list must not stay fresh and suppress the next account's read.
    staleTime: 0,
    queryFn: async ({ signal, client: discoveryClient }) => {
      const epoch = beginWorkspaceDiscovery(discoveryClient);
      const admitted = await reuseAdmissionList(discoveryClient);
      const rows = admitted ?? (await check(signal));
      return commitDiscoveredWorkspaces(discoveryClient, signal, epoch, rows.items);
    },
  });
  // Keep mounted work visible offline. The cache must still record a failed discovery,
  // otherwise a previous list could release a creation before its new row was read.
  return list.data && list.error instanceof TypeError
    ? {
        ...list,
        isError: false as const,
        isSuccess: true as const,
        status: 'success' as const,
        error: null,
      }
    : list;
}

/**
 * Reads the authorized Workspace rows without dropping ownership, membership, or access cause.
 *
 * `useWorkspaces` owns discovery and updates this projection from the same response as its Workspace record cache, so membership filtering adds no independent request or retry lifecycle.
 */
export function useWorkspaceSummaries() {
  return useQuery<WorkspaceAdmission[]>({
    queryKey: chatKeys.workspaceSummaries,
    queryFn: skipToken,
  });
}

export type WorkspaceChangeStateProjection = {
  readonly status?: string | null;
  readonly deletionPending?: boolean;
  readonly updatedAt?: string | null;
};

export type WorkspaceKnownLifecycleCommandState = 'archiving' | 'archived';

/** Single owner decision for whether a Workspace currently accepts new work or content changes. */
export function workspaceAcceptsChanges(
  workspace: WorkspaceChangeStateProjection | null | undefined
): boolean {
  if (!workspace) return true;
  return workspace.status !== 'archived' && workspace.deletionPending !== true;
}

/**
 * Reconciles a direct `workspace.read` projection against the discovered `workspace.list`
 * projection and any settled archive/draining command outcome before invalidation refreshes finish.
 */
export function resolveWorkspaceAcceptsChanges(
  directWorkspace: WorkspaceChangeStateProjection | null | undefined,
  discoveredWorkspace: WorkspaceChangeStateProjection | null | undefined,
  knownCommandState?: WorkspaceKnownLifecycleCommandState | null
): boolean {
  if (
    knownCommandState === 'archiving' ||
    knownCommandState === 'archived' ||
    directWorkspace?.deletionPending === true ||
    discoveredWorkspace?.deletionPending === true
  ) {
    return false;
  }
  if (directWorkspace && discoveredWorkspace) {
    const directUpdatedAt = directWorkspace.updatedAt
      ? Date.parse(directWorkspace.updatedAt)
      : Number.NaN;
    const discoveredUpdatedAt = discoveredWorkspace.updatedAt
      ? Date.parse(discoveredWorkspace.updatedAt)
      : Number.NaN;
    if (
      Number.isFinite(directUpdatedAt) &&
      Number.isFinite(discoveredUpdatedAt) &&
      directUpdatedAt !== discoveredUpdatedAt
    ) {
      return workspaceAcceptsChanges(
        directUpdatedAt > discoveredUpdatedAt ? directWorkspace : discoveredWorkspace
      );
    }
    return workspaceAcceptsChanges(directWorkspace) && workspaceAcceptsChanges(discoveredWorkspace);
  }
  return workspaceAcceptsChanges(directWorkspace ?? discoveredWorkspace);
}

/**
 * Reads whether the Workspace currently accepts changes from the shared discovery projections
 * (plus an optional direct Workspace read and known archive command state) without extra requests.
 */
export function useWorkspaceAcceptsChanges(
  workspaceId: string | null,
  directWorkspace?: WorkspaceChangeStateProjection | null,
  knownCommandState?: WorkspaceKnownLifecycleCommandState | null
): boolean {
  const queryClient = useQueryClient();
  const summaries = useWorkspaceSummaries();
  if (!workspaceId) return resolveWorkspaceAcceptsChanges(directWorkspace, null, knownCommandState);
  const summary = summaries.data?.find((entry) => entry.workspace.id === workspaceId);
  const listed =
    summary?.workspace ??
    queryClient
      .getQueryData<WorkspaceAdmission['workspace'][]>(chatKeys.workspaces)
      ?.find((entry) => entry.id === workspaceId);
  return resolveWorkspaceAcceptsChanges(directWorkspace, listed, knownCommandState);
}

/** True only for an active caller membership, regardless of administrator eligibility. */
export function workspaceBelongsToCaller(item: WorkspaceAdmission): boolean {
  return (
    item.membershipStatus === 'active' &&
    (item.accessCause === 'membership' || item.accessCause === 'administrator')
  );
}

/**
 * Lists the Workspaces the signed-in user belongs to (the sidebar's Workspace groups) by name.
 * Workspaces visible only through administrator eligibility stay out, as in the switcher.
 *
 * @returns The member Workspace records, or null until Workspace discovery resolves.
 */
export function useMemberWorkspaces() {
  const workspaces = useWorkspaces();
  const summaries = useWorkspaceSummaries();
  if (!workspaces.isSuccess || !summaries.isSuccess) return null;
  return summaries.data
    .filter(workspaceBelongsToCaller)
    .map((item) => item.workspace)
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/** Resolves the caller's personal Workspace from actual ownership and active membership. */
export function callerQuickChatWorkspace(summaries: readonly WorkspaceAdmission[] | undefined) {
  return (
    summaries?.find(
      (item) => item.workspace.kind === 'personal' && item.isOwner && workspaceBelongsToCaller(item)
    )?.workspace ?? null
  );
}

/**
 * Returns the exact route Workspace when one is supplied and authorized. Without
 * route lineage, returns the current selection, caller Quick Chat, the first member
 * Workspace, or null when discovery is unresolved or empty. Persisted selection
 * restores only when it remains authorized for the signed-in identity.
 *
 * @param preferredWorkspaceId Workspace identity carried by the current route, when present.
 * @returns Authorized Workspace identity, or null before discovery resolves or when none exists.
 */
export function useCurrentWorkspaceId(preferredWorkspaceId?: string | null): string | null {
  const selected = useWorkspaceStore((s) => s.currentWorkspaceId);
  const selectionUserKey = useWorkspaceStore((s) => s.selectionUserKey);
  const setSelected = useWorkspaceStore((s) => s.setCurrentWorkspaceId);
  const bindSelectionUserKey = useWorkspaceStore((s) => s.bindSelectionUserKey);
  const workspaces = useWorkspaces();
  const summaries = useWorkspaceSummaries();
  const preferred = preferredWorkspaceId
    ? (workspaces.data?.find((workspace) => workspace.id === preferredWorkspaceId)?.id ?? null)
    : null;
  const actorKey = callerQuickChatWorkspace(summaries.data)?.id ?? null;

  useEffect(() => {
    if (!workspaces.isSuccess || !workspaces.data || !summaries.isSuccess) return;
    const state = useWorkspaceStore.getState();
    const nextActorKey = callerQuickChatWorkspace(summaries.data)?.id ?? null;
    if (state.selectionUserKey && state.selectionUserKey !== nextActorKey) {
      setSelected(null);
      bindSelectionUserKey(nextActorKey);
      return;
    }
    if (state.selectionUserKey !== nextActorKey) {
      bindSelectionUserKey(nextActorKey);
    }
    const selectedId = useWorkspaceStore.getState().currentWorkspaceId;
    if (selectedId && !workspaces.data.some((workspace) => workspace.id === selectedId)) {
      setSelected(null);
      if (nextActorKey) bindSelectionUserKey(nextActorKey);
    }
  }, [
    bindSelectionUserKey,
    setSelected,
    summaries.data,
    summaries.isSuccess,
    workspaces.data,
    workspaces.isSuccess,
  ]);

  // Push route Workspace into the switcher when lineage appears. Re-run when
  // the signed-in identity changes so a still-authorized route Workspace is
  // restored after identity cleanup. Do not re-run when `selected` changes, or
  // a switcher change from a Thread page would snap back to the old route
  // before navigation unmounts that Thread.
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity change must re-sync the unchanged route after selection cleanup
  useEffect(() => {
    if (preferred && useWorkspaceStore.getState().currentWorkspaceId !== preferred) {
      setSelected(preferred);
    }
  }, [actorKey, preferred, setSelected]);

  if (!workspaces.isSuccess || !summaries.isSuccess) return null;
  if (preferredWorkspaceId) {
    return preferred;
  }
  const scopedSelected =
    selected &&
    (!selectionUserKey || selectionUserKey === actorKey) &&
    workspaces.data.some((workspace) => workspace.id === selected)
      ? selected
      : null;
  return (
    scopedSelected ??
    actorKey ??
    summaries.data.find(workspaceBelongsToCaller)?.workspace.id ??
    null
  );
}

/** List a workspace's threads (most recent first, as returned by Core). */
export function useThreads(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: chatKeys.threads(workspaceId ?? ''),
    queryFn: async () =>
      (await client.operations['thread.list']({ workspaceId: workspaceId as string })).items,
    enabled: Boolean(workspaceId),
  });
}

/** One bounded conversation.navigation page. Omitted limit returns the whole remainder. */
export const CONVERSATION_NAVIGATION_PAGE_LIMIT = 50;

/**
 * One navigation page's continuation.
 *
 * A missing, empty, or repeated cursor stops the read. The cursor stays opaque.
 */
function nextNavigationCursor(
  nextCursor: string | null | undefined,
  pageParam: string | undefined,
  previousCursors: readonly (string | null | undefined)[]
): string | undefined {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) return undefined;
  if (pageParam !== undefined && nextCursor === pageParam) return undefined;
  if (previousCursors.includes(nextCursor)) return undefined;
  return nextCursor;
}

export function navigationPages(workspaceId: string) {
  return [...chatKeys.navigation(workspaceId), 'pages'] as const;
}

/** Options for one Workspace's conversation.navigation read. Shared by the hook and Needs you. */
export function conversationNavigationQuery(client: CoreClient, workspaceId: string | null) {
  return {
    queryKey: navigationPages(workspaceId ?? ''),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }: { pageParam: unknown; signal: AbortSignal }) => {
      signal.throwIfAborted();
      const cursor = typeof pageParam === 'string' ? pageParam : undefined;
      const page = await client.operations['conversation.navigation']({
        workspaceId: workspaceId as string,
        limit: CONVERSATION_NAVIGATION_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      signal.throwIfAborted();
      return page;
    },
    getNextPageParam: (
      last: ConversationNavigationResponse,
      pages: ConversationNavigationResponse[],
      pageParam: unknown
    ) =>
      nextNavigationCursor(
        last.nextCursor,
        typeof pageParam === 'string' ? pageParam : undefined,
        pages.slice(0, -1).map((page) => page.nextCursor)
      ),
    enabled: Boolean(workspaceId),
    refetchInterval: 5_000,
    refetchIntervalInBackground: false,
  };
}

/** Flattens infinite navigation pages into the item list the screens render. */
export function presentConversationNavigation<
  T extends { data?: { pages: readonly ConversationNavigationResponse[] } },
>(query: T) {
  return {
    ...query,
    data: query.data?.pages.flatMap((page) => page.items),
  };
}

/** Refresh visible conversation activity while the Web app is in the foreground. */
export function useConversationNavigation(workspaceId: string | null) {
  const client = useCoreClient();
  return presentConversationNavigation(
    useInfiniteQuery(conversationNavigationQuery(client, workspaceId))
  );
}

/** Load one thread record. */
export function useThread(workspaceId: string | null, threadId: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: chatKeys.thread(workspaceId ?? '', threadId),
    queryFn: () =>
      client.operations['thread.read']({ workspaceId: workspaceId as string, threadId: threadId }),
    enabled: Boolean(workspaceId),
  });
}

/** One admitted dashboard read. The round-trip midpoint is the only clock sample. */
async function readThreadDashboard(client: CoreClient, workspaceId: string, threadId: string) {
  const generation = accountGeneration();
  const sentAtMs = Date.now();
  // Wall time orders nothing. This stamp is the request's send order.
  const order = performance.now();
  const dashboard = await client.operations['thread.dashboard']({
    workspaceId,
    threadId,
  });
  const receivedAtMs = Date.now();
  if (generation !== accountGeneration()) {
    throw new Error('Discarded an earlier account response.');
  }
  publishDashboardClockSample({
    workspaceId,
    threadId,
    serverTime: dashboard.serverTime,
    sentAtMs,
    receivedAtMs,
    order,
  });
  return dashboard;
}

type ThreadDashboardData = Awaited<ReturnType<typeof readThreadDashboard>>;
type ThreadDashboardPoll = boolean | 'while-active';

/** Shared query configuration for one authoritative Thread dashboard observer. */
function threadDashboardQueryOptions(
  client: CoreClient | null,
  workspaceId: string | null,
  threadId: string,
  enabled: boolean,
  poll: ThreadDashboardPoll
): UseQueryOptions<ThreadDashboardData, Error, ThreadDashboardData, QueryKey> {
  return {
    queryKey: chatKeys.dashboard(workspaceId ?? '', threadId),
    queryFn: () => {
      if (!client || !workspaceId) throw new Error('Dashboard read is not admitted.');
      return readThreadDashboard(client, workspaceId, threadId);
    },
    enabled: Boolean(client && workspaceId) && enabled,
    // Shared stream and workbench observers reuse a fresh dashboard until the next poll.
    staleTime: (query) => (poll ? dashboardPollMs(query.state.data) : 0),
    refetchInterval: (query) => dashboardRefetchInterval(poll, query.state.data),
    refetchIntervalInBackground: false,
  };
}

/**
 * Load the authoritative dashboard projection for one thread.
 *
 * @param workspaceId Current Workspace identity, or null before selection resolves.
 * @param threadId Current Thread identity.
 * @param enabled Whether this observer may fetch instead of only following cached state.
 * @param poll When true, refresh in the foreground from the latest dashboard:
 *        5s while a Turn is running or pending, otherwise 15s. Hidden pages do not poll.
 */
export function useThreadDashboard(
  workspaceId: string | null,
  threadId: string,
  enabled = true,
  poll: ThreadDashboardPoll = false
) {
  const client = useOptionalCoreClient();
  return useQuery(threadDashboardQueryOptions(client, workspaceId, threadId, enabled, poll));
}

/**
 * Load a changing inventory of Thread dashboards inside one hook call.
 * Inputs use the same per-row semantics as `useThreadDashboard`. Each result is the
 * shared observed closed state, so a denied read clears its cached content in place
 * instead of letting it pass as current permission.
 */
export function useThreadDashboards(
  rows: readonly {
    workspaceId: string | null;
    threadId: string;
    enabled?: boolean;
    poll?: ThreadDashboardPoll;
  }[]
) {
  const client = useOptionalCoreClient();
  return useObservedQueries(
    rows.map((row) =>
      threadDashboardQueryOptions(
        client,
        row.workspaceId,
        row.threadId,
        row.enabled ?? true,
        row.poll ?? false
      )
    ),
    {
      staleAfterMs: 0,
      scope: rows.flatMap((row) =>
        row.workspaceId ? [{ kind: 'workspace' as const, workspaceId: row.workspaceId }] : []
      ),
    }
  );
}

/** True while the dashboard carries a pending or running Turn. */
function dashboardHasActiveTurn(
  dashboard: { turns?: readonly { status: string }[] } | undefined
): boolean {
  const turns = dashboard?.turns ?? [];
  return turns.some((turn) => turn.status === 'running' || turn.status === 'pending');
}

/** Foreground dashboard cadence. A running or pending Turn is the fast poll. */
function dashboardPollMs(dashboard: { turns?: readonly { status: string }[] } | undefined): number {
  const turns = dashboard?.turns ?? [];
  const interval = windowPollMs({
    hidden: false,
    running: turns.some((turn) => turn.status === 'running'),
    pending: turns.some((turn) => turn.status === 'pending'),
  });
  return interval === false ? IDLE_POLL_MS : interval;
}

/** Poll cadence for one dashboard observer; `while-active` stops after an observed terminal or absent Turn. */
function dashboardRefetchInterval(
  poll: ThreadDashboardPoll,
  dashboard: { turns?: readonly { status: string }[] } | undefined
): number | false {
  if (!poll) return false;
  if (poll === 'while-active' && dashboard && !dashboardHasActiveTurn(dashboard)) return false;
  return dashboardPollMs(dashboard);
}

/**
 * Replay a thread's item stream.
 *
 * @param workspaceId Current Workspace identity, or null before selection resolves.
 * @param threadId Current Thread identity.
 * @param poll When true, refresh this observer every 5s in the foreground.
 *        Chat passes this only for a pending Turn. A running Turn follows its
 *        event stream, and a terminal Thread refetches from the dashboard signature.
 */
type ThreadItemsInput = Parameters<CoreClient['operations']['thread.items']>[0];

/** One earlier page. `cursor` is the continuation the previous read returned. */
function earlierItemsInput(
  workspaceId: string,
  threadId: string,
  cursor: string
): ThreadItemsInput {
  return { workspaceId, threadId, limit: 50, cursor };
}

/** Keeps loaded earlier rows in front of a newer page, dropping duplicate ids. */
function withEarlierItems(
  earlier: readonly ThreadItem[],
  page: readonly ThreadItem[]
): ThreadItem[] {
  const seen = new Set(page.map((item) => item.id));
  return [...earlier.filter((item) => !seen.has(item.id)), ...page];
}

export function useThreadItems(
  workspaceId: string | null,
  threadId: string,
  poll = false,
  enabled = true,
  /** Timeline keeps its own 10/s snapshot. This observer must not commit per delta. */
  quiet = false
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: chatKeys.items(workspaceId ?? '', threadId),
    queryFn: async () => {
      const generation = accountGeneration();
      const page = await client.operations['thread.items']({
        workspaceId: workspaceId as string,
        threadId,
      });
      if (generation !== accountGeneration()) {
        throw new Error('Discarded an earlier account response.');
      }
      const keyWorkspace = workspaceId ?? '';
      queryClient.setQueryData(chatKeys.itemCursor(keyWorkspace, threadId), page.nextCursor);
      const earlier =
        queryClient.getQueryData<ThreadItem[]>(chatKeys.loadedEarlier(keyWorkspace, threadId)) ??
        [];
      return withEarlierItems(earlier, page.items);
    },
    enabled: Boolean(workspaceId) && enabled,
    refetchInterval: poll ? 5_000 : false,
    refetchIntervalInBackground: false,
    ...(quiet ? { notifyOnChangeProps: [] as Array<'data'> } : {}),
  });
}

/** Cursor from the latest unpaged items read. Null means the server has no earlier page. */
export function useThreadItemCursor(workspaceId: string | null, threadId: string) {
  return useQuery<string | null>({
    queryKey: chatKeys.itemCursor(workspaceId ?? '', threadId),
    queryFn: skipToken,
  });
}

/** Prepends one earlier page. The unpaged cache stays the newest page until this runs. */
export function useLoadEarlierItems(workspaceId: string | null, threadId: string) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (cursor: string) =>
      client.operations['thread.items'](earlierItemsInput(workspaceId as string, threadId, cursor)),
    onSuccess: (page) => {
      if (!workspaceId) return;
      queryClient.setQueryData<ThreadItem[]>(
        chatKeys.loadedEarlier(workspaceId, threadId),
        (current) => {
          const seen = new Set((current ?? []).map((item) => item.id));
          return [...(current ?? []), ...page.items.filter((item) => !seen.has(item.id))];
        }
      );
      queryClient.setQueryData<ThreadItem[]>(chatKeys.items(workspaceId, threadId), (current) =>
        withEarlierItems(page.items, current ?? [])
      );
      queryClient.setQueryData(chatKeys.itemCursor(workspaceId, threadId), page.nextCursor);
    },
  });
}

/**
 * Folds the item-bearing subset of one validated turn event into cached items.
 *
 * @param items Current authoritative and transient thread items.
 * @param event One sequence-filtered Core Client event.
 * @returns The unchanged or updated item list with at most one instance per event item.
 */
function foldTurnEvent(items: ThreadItem[], event: SseEventEnvelope): ThreadItem[] {
  const data = event.data;

  if (data.type === 'item-created') {
    const item = ItemSchema.safeParse(data.item);
    if (!item.success) return items;
    const existing = items.findIndex((candidate) => candidate.id === item.data.id);
    if (existing === -1) return [...items, item.data];
    if (items[existing]?.status === 'completed') return items;
    return items.map((candidate, index) => (index === existing ? item.data : candidate));
  }

  if (data.type === 'item-delta' && data.deltaKind === 'text-delta') {
    return items.map((item) => {
      if (
        item.id !== data.itemId ||
        item.type !== 'assistant-message' ||
        item.status === 'completed'
      )
        return item;
      return { ...item, text: item.text + data.delta };
    });
  }

  if (data.type === 'item-completed') {
    const item = ItemSchema.safeParse(data.item);
    if (!item.success) return items;
    const existing = items.findIndex((candidate) => candidate.id === item.data.id);
    if (existing === -1) return [...items, item.data];
    return items.map((candidate, index) => (index === existing ? item.data : candidate));
  }

  return items;
}

/**
 * Replaces active timeline and open Item-window snapshots from `thread.timeline`.
 * Resync does not consult dashboard-embedded Items: that list is empty under TB4,
 * so a same-count edit would otherwise stay on the transient snapshot.
 */
async function replaceTimelineSnapshots(
  queryClient: QueryClient,
  client: CoreClient,
  workspaceId: string,
  threadId: string
): Promise<void> {
  const generation = accountGeneration();
  const timelines = queryClient.getQueryCache().findAll({
    queryKey: timelineKey(workspaceId, threadId),
  });
  const windows = queryClient.getQueryCache().findAll({
    queryKey: ['thread-timeline-items', workspaceId, threadId],
  });
  await Promise.all([
    ...timelines.map(async (query) => {
      const anchor = timelineAnchorFromKey(query.queryKey);
      if (!anchor) return;
      try {
        const fresh = await client.operations['thread.timeline'](
          openingInput(workspaceId, threadId, anchor)
        );
        if (generation !== accountGeneration()) return;
        queryClient.setQueryData(query.queryKey, {
          ...holdFromResponse(fresh),
          digest: fresh.digest,
        });
      } catch {
        // A failed reread leaves the last admitted snapshot in place.
      }
    }),
    ...windows.map(async (query) => {
      const turnId = query.queryKey[3];
      const placement = query.queryKey[4];
      const cursor = query.queryKey[5];
      if (typeof turnId !== 'string' || turnId.length === 0) return;
      const view =
        placement === 'all' || placement === 'narrative' || placement === 'step'
          ? placement
          : 'step';
      try {
        const page =
          typeof cursor === 'string' && cursor.length > 0
            ? await client.operations['thread.timeline'](cursorInput(workspaceId, threadId, cursor))
            : await client.operations['thread.timeline'](
                level2Input(workspaceId, threadId, turnId, view)
              );
        if (generation !== accountGeneration()) return;
        queryClient.setQueryData(
          query.queryKey,
          holdItems(page.items, page.beforeCursor, page.afterCursor)
        );
      } catch {
        // A failed reread leaves the last admitted snapshot in place.
      }
    }),
  ]);
}

/**
 * Subscribes once to the authoritative running Turn, folds item events into the
 * item cache, and projects its matching updated or terminal Turn into the dashboard cache.
 * The open history follows the dashboard, whether a Turn ends through the stream or between polls.
 * Latest dashboard Turn id/status changes invalidate this Thread's conversation-target catalog.
 * Returns the dashboard query for message attribution and authoritative action readiness.
 *
 * @param workspaceId Current Workspace identity, or null before selection resolves.
 * @param threadId Current Thread identity.
 * @param enabled Whether an item cache value is available for dashboard discovery.
 * @param baselineReady Whether this mount has completed its first authoritative item fetch.
 * @param windowAnchor The visible timeline anchor, omitted when the stream reads Items directly.
 */
export function useLiveThreadItems(
  workspaceId: string | null,
  threadId: string,
  enabled: boolean,
  baselineReady: boolean,
  windowAnchor?: TimelineAnchorRequest
) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const { clear, report } = useConnectionFailure();
  const [attempt, setAttempt] = useState(0);
  const dashboard = useThreadDashboard(workspaceId, threadId, enabled, true);
  const turnId = dashboard.data?.turns.findLast((turn) => turn.status === 'running')?.id;
  const latestTurn = dashboard.data?.turns.at(-1);
  const latestTurnId = latestTurn?.id;
  const latestTurnStatus = latestTurn?.status;
  const history = useRef<{
    scope: string;
    signature: string;
    idle: boolean;
    waiting: string[];
  } | null>(null);
  const targetScope = useRef<{ workspaceId: string; threadId: string } | null>(null);
  const owner = useMemo(() => ({ threadId, turnId, workspaceId }), [threadId, turnId, workspaceId]);
  const lastSequence = useRef(0);
  const hiddenStream = useRef(
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  );
  const [streamGeneration, setStreamGeneration] = useState(0);
  useEffect(() => {
    return watchPageVisibility({
      onHide: () => {
        hiddenStream.current = true;
        setStreamGeneration((current) => current + 1);
      },
      onShow: () => {
        hiddenStream.current = false;
        if (workspaceId) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.items(workspaceId, threadId),
            exact: true,
          });
          void replaceTimelineSnapshots(queryClient, client, workspaceId, threadId);
        }
        setStreamGeneration((current) => current + 1);
      },
    });
  }, [client, queryClient, threadId, workspaceId]);
  const sequenceTurn = useRef(turnId);
  const reconnectPending = useRef(false);
  const [reconnectTick, setReconnectTick] = useState(0);
  const turnsAtDrop = useRef<Set<string>>(new Set());
  const turnsNow = useRef(dashboard.data?.turns);
  turnsNow.current = dashboard.data?.turns;
  if (sequenceTurn.current !== turnId) {
    sequenceTurn.current = turnId;
    lastSequence.current = 0;
  }

  useEffect(() => () => clear(owner), [clear, owner]);

  useEffect(() => {
    if (!workspaceId || !dashboard.isSuccess) return;
    const previous = targetScope.current;
    targetScope.current = { workspaceId, threadId };
    if (
      previous?.workspaceId !== workspaceId ||
      previous.threadId !== threadId ||
      !latestTurnId ||
      !latestTurnStatus
    )
      return;
    void queryClient.invalidateQueries({
      queryKey: chatKeys.conversationTargets(workspaceId, threadId),
    });
  }, [dashboard.isSuccess, latestTurnId, latestTurnStatus, queryClient, threadId, workspaceId]);

  useEffect(() => {
    if (!workspaceId || !dashboard.isSuccess) return;
    const key = windowAnchor
      ? timelineKey(workspaceId, threadId, windowAnchor)
      : chatKeys.items(workspaceId, threadId);
    // Catch-up and latest can both be mounted. Each newly displayed window needs its own first comparison.
    const scope = hashKey(key);
    const previous = history.current?.scope === scope ? history.current : null;
    const terminal = latestTurnStatus && isSealedTurnTerminal(latestTurnStatus);
    // A parent may already have the final dashboard while the first real window is loading.
    if (!previous && !enabled && terminal) return;
    const embedded = windowAnchor ? undefined : latestTurn?.items;
    const signature = JSON.stringify([latestTurnId, latestTurnStatus, embedded?.length]);
    const waiting = (dashboard.data.pendingRequests ?? [])
      .filter((request) => request.state === 'pending')
      .map((request) => request.requestId);
    history.current = { scope, signature, idle: !latestTurnStatus || terminal === true, waiting };

    if (!windowAnchor) {
      // The Items stream already folds completed Items. Only read a changed idle
      // history or a final Item the stream missed.
      if (!terminal || previous?.signature === signature) return;
      if (!previous?.idle) {
        const items = queryClient.getQueryData<ThreadItem[]>(key);
        if (!items || !embedded?.some((item) => !items.some(({ id }) => id === item.id))) return;
      }
    } else if (previous) {
      const changed = terminal
        ? previous.signature !== signature
        : waiting.some((id) => !previous.waiting.includes(id));
      if (!changed) return;
    } else {
      if (!terminal) return;
      const held = queryClient.getQueryData<HeldTimeline>(key);
      const tail = held?.runs.at(-1);
      if (
        !held ||
        held.afterCursor ||
        held.requestUnavailable ||
        (tail?.id === latestTurnId && tail?.status === latestTurnStatus)
      )
        return;
    }

    // Without cached data a refetch would join the read that began before the Turn ended.
    const open = { queryKey: key, exact: true, type: 'active' as const };
    void queryClient.cancelQueries(open);
    void queryClient.refetchQueries(open);
  }, [
    dashboard.data,
    dashboard.isSuccess,
    enabled,
    latestTurn,
    latestTurnId,
    latestTurnStatus,
    queryClient,
    threadId,
    windowAnchor,
    workspaceId,
  ]);

  useEffect(() => {
    // reconnectTick bumps when the stream drops, even if the dashboard object is unchanged.
    // The dashboard's embedded Items are not the recovery source: TB4 returns items: [].
    if (!workspaceId || !dashboard.isSuccess || !reconnectPending.current || reconnectTick < 0)
      return;
    const cached =
      queryClient.getQueryData<ThreadItem[]>(chatKeys.items(workspaceId, threadId)) ?? [];
    const embedded = (dashboard.data?.turns ?? []).flatMap((turn) =>
      (turn.items ?? []).map((item) => ({
        id: item.id,
        status: item.status,
        text: 'text' in item && typeof item.text === 'string' ? item.text : undefined,
      }))
    );
    const cachedSnapshot = cached.map((item) => ({
      id: item.id,
      status: item.status,
      text: 'text' in item && typeof item.text === 'string' ? item.text : undefined,
    }));
    const startedWhileDown = (dashboard.data?.turns ?? []).some(
      (turn) => !turnsAtDrop.current.has(turn.id)
    );
    if (!startedWhileDown && !lostUpdateSameCount(cachedSnapshot, embedded)) return;
    reconnectPending.current = false;
    void queryClient.invalidateQueries({
      queryKey: chatKeys.items(workspaceId, threadId),
      exact: true,
    });
    void replaceTimelineSnapshots(queryClient, client, workspaceId, threadId);
  }, [
    client,
    dashboard.data,
    dashboard.isSuccess,
    queryClient,
    reconnectTick,
    threadId,
    workspaceId,
  ]);

  useEffect(() => {
    // streamGeneration is the restart signal after the page hides or returns.
    if (streamGeneration < 0) return;
    if (!workspaceId || !turnId || !baselineReady || hiddenStream.current) return;

    let cancelled = false;
    let iterator: AsyncIterator<SseEventEnvelope> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    void (async () => {
      try {
        const itemsKey = chatKeys.items(workspaceId, threadId);
        const dashboardKey = chatKeys.dashboard(workspaceId, threadId);
        const since = lastSequence.current;
        iterator = client.core
          .subscribeTurnEvents({
            workspaceId,
            threadId,
            turnId,
            ...(since > 0 ? { since } : {}),
          })
          [Symbol.asyncIterator]();

        while (!cancelled) {
          const next = await iterator.next();
          if (next.done) {
            if (!cancelled) clear(owner);
            break;
          }
          if (cancelled) break;
          clear(owner);
          reconnectPending.current = false;
          const event = next.value;
          if (typeof event.sequence === 'number') {
            lastSequence.current = Math.max(lastSequence.current, event.sequence);
          }
          if (event.event === 'turn.completed' || event.event === 'turn.updated') {
            const updatedTurn = (
              event.data as {
                turn: Awaited<
                  ReturnType<CoreClient['operations']['thread.dashboard']>
                >['turns'][number];
              }
            ).turn;
            await queryClient.cancelQueries({ queryKey: dashboardKey, exact: true });
            if (cancelled) break;
            queryClient.setQueryData<
              Awaited<ReturnType<CoreClient['operations']['thread.dashboard']>>
            >(dashboardKey, (dashboard) =>
              dashboard
                ? {
                    ...dashboard,
                    turns: dashboard.turns.map((candidate) =>
                      candidate.id === turnId ? updatedTurn : candidate
                    ),
                  }
                : dashboard
            );
            continue;
          }
          if (event.data.type === 'item-created') {
            const created = ItemSchema.safeParse(event.data.item);
            const identity = created.success && 'actor' in created.data ? created.data.actor : null;
            const current =
              queryClient.getQueryData<
                Awaited<ReturnType<CoreClient['operations']['thread.dashboard']>>
              >(dashboardKey);
            if (
              identity &&
              !current?.participants?.some(
                (participant) =>
                  participant.kind === identity.kind && participant.id === identity.id
              )
            ) {
              void queryClient
                .fetchQuery({
                  queryKey: dashboardKey,
                  queryFn: () => readThreadDashboard(client, workspaceId, threadId),
                  staleTime: 0,
                })
                .catch(() => undefined);
            }
          }
          // A new tool call replaces the progress line. Yield once so the current step can be seen.
          if (event.data.type === 'item-created') {
            const step = ItemSchema.safeParse(event.data.item);
            if (step.success && step.data.type === 'tool-call') {
              await new Promise((resolve) => {
                setTimeout(resolve, 0);
              });
              if (cancelled) break;
            }
          }
          await queryClient.cancelQueries({
            queryKey: itemsKey,
            exact: true,
          });
          if (cancelled) break;
          queryClient.setQueryData<ThreadItem[]>(itemsKey, (items) =>
            foldTurnEvent(items ?? [], next.value)
          );
        }
      } catch (error) {
        if (!cancelled) {
          reconnectPending.current = true;
          turnsAtDrop.current = new Set((turnsNow.current ?? []).map((turn) => turn.id));
          setReconnectTick((current) => current + 1);
          const retry = () => setAttempt((current) => current + 1);
          if (isCursorExpired(error)) {
            lastSequence.current = 0;
            report(owner, retry, 'out-of-date');
            void queryClient.invalidateQueries({
              queryKey: chatKeys.items(workspaceId, threadId),
              exact: true,
            });
            void replaceTimelineSnapshots(queryClient, client, workspaceId, threadId);
          } else if (isBusyStatus(error)) {
            const seconds = readRetryAfterSeconds(error);
            report(owner, retry, 'busy', seconds);
            retryTimer = setTimeout(retry, Math.max(1_000, retryAfterDelayMs(seconds)));
          } else {
            report(owner, retry, 'reconnecting');
            retryTimer = setTimeout(retry, backoffDelayMs(attempt));
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      void iterator?.return?.();
    };
  }, [
    attempt,
    baselineReady,
    clear,
    client,
    owner,
    queryClient,
    report,
    streamGeneration,
    threadId,
    turnId,
    workspaceId,
  ]);
  return dashboard;
}

/**
 * Returns a toast only when a handoff opens a different thread.
 *
 * A same-thread send stays on the open composer and queues nothing.
 */
function handoffToast(
  input: ConversationSubmission,
  response: {
    outcome: string;
    receivingWorkspaceId: string;
    receivingThreadId: string;
  }
): { message: string; path: string; activity: 'task' | 'goal' } | null {
  if (response.outcome !== 'task-handoff' && response.outcome !== 'goal-handoff') return null;
  if (
    response.receivingWorkspaceId === input.workspaceId &&
    response.receivingThreadId === input.threadId
  ) {
    return null;
  }
  if (response.outcome === 'goal-handoff') {
    return {
      message: 'Sent to a goal',
      path: threadPath(response.receivingWorkspaceId, response.receivingThreadId),
      activity: 'goal',
    };
  }
  return {
    message: 'Sent to a task',
    path: threadPath(response.receivingWorkspaceId, response.receivingThreadId),
    activity: 'task',
  };
}
interface Address {
  workspaceId: string;
  threadId: string;
}
interface ConversationSubmission extends Address {
  draft: ConversationDraft;
}
type Destination = Pick<
  OperationOutput<'conversation.submit'>,
  'receivingWorkspaceId' | 'receivingThreadId'
>;

export function conversationDraft(state?: ChangeSnapshot) {
  return (state?.context as { draft?: ConversationDraft } | undefined)?.draft;
}

export function threadListResult(workspaceId: string) {
  return {
    queryKey: chatKeys.threads(workspaceId),
    queryFn: async (signal: AbortSignal, client: CoreClient) =>
      (await client.operations['thread.list']({ workspaceId }, { signal })).items,
  };
}
export function dashboardResult(workspaceId: string, threadId: string) {
  return {
    queryKey: chatKeys.dashboard(workspaceId, threadId),
    queryFn: (_signal: AbortSignal, client: CoreClient) =>
      readThreadDashboard(client, workspaceId, threadId),
  };
}
/** Refresh the windows visible now, even when the person moved since the original press. */
export function conversationViews(workspaceId: string, threadId: string) {
  return [
    timelineKey(workspaceId, threadId),
    ['thread-timeline-items', workspaceId, threadId],
    chatKeys.items(workspaceId, threadId),
    chatKeys.dashboard(workspaceId, threadId),
  ] as const;
}
export function timelineResult(workspaceId: string, threadId: string) {
  return { current: (cache: QueryClient) => conversationRead(cache, workspaceId, threadId) };
}
function conversationRead(cache: QueryClient, workspaceId: string, threadId: string) {
  const [first, ...rest] = cache
    .getQueryCache()
    .findAll({ queryKey: timelineKey(workspaceId, threadId), type: 'active' })
    .map((q) => q.queryKey);
  if (first) return { all: [first, ...rest] as const };
  const items = chatKeys.items(workspaceId, threadId);
  return cache.getQueryState(items)?.data !== undefined
    ? items
    : dashboardResult(workspaceId, threadId);
}

export function useSendTurn() {
  const changes = useSentChanges(useCoreClient());
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  async function mutateAsync(
    input: ConversationSubmission,
    options?: {
      source?: string;
      open?: (destination: Destination) => Promise<Destination & { activity: ThreadActivity }>;
    }
  ) {
    const { workspaceId, threadId, draft } = input;
    const key = composerDraftKey(workspaceId, threadId);
    const open = options?.open;
    const result = timelineResult(workspaceId, threadId);
    const state = await changes.send({
      operation: 'conversation.submit',
      result,
      related: conversationViews(workspaceId, threadId),
      home: threadHome(workspaceId, threadId),
      key: options?.source ?? key,
      targets: options?.source ? [key] : [],
      words: 'your message arrived',
      input: { workspaceId, threadId, ...draft },
      context: input,
      followUp: open
        ? ({ receivingWorkspaceId, receivingThreadId }) =>
            () =>
              open({ receivingWorkspaceId, receivingThreadId })
        : undefined,
      confirmed: (response) => {
        const toast = handoffToast(input, response);
        if (toast) {
          const { path, activity } = toast;
          toastQueue.add(
            {
              message: toast.message,
              onAction: () => navigate(path, { state: threadRouteState(activity) }),
            },
            { timeout: 15_000 }
          );
        }
        if (
          workspaceId !== response.receivingWorkspaceId ||
          threadId !== response.receivingThreadId
        ) {
          void queryClient.invalidateQueries({
            queryKey: chatKeys.items(response.receivingWorkspaceId, response.receivingThreadId),
          });
          void queryClient.invalidateQueries({
            queryKey: chatKeys.dashboard(response.receivingWorkspaceId, response.receivingThreadId),
          });
        }
        resetWorkerEnvironments(queryClient, response.receivingWorkspaceId);
        void queryClient.invalidateQueries({
          queryKey: chatKeys.threads(response.receivingWorkspaceId),
        });
      },
    });
    if (state?.phase !== 'confirmed') throw new Error('Message not confirmed.');
  }
  return {
    changes,
    mutateAsync,
    mutate: (input: ConversationSubmission) => void mutateAsync(input).catch(() => {}),
  };
}

export function useCreateThread() {
  const changes = useSentChanges(useCoreClient());
  const [data, setData] = useState<Thread>();
  const [status, setStatus] = useState('idle');
  function mutate(
    input: { workspaceId: string; draft: ConversationDraft; visibility?: 'workspace' },
    creation?: string
  ) {
    const { workspaceId, draft, visibility } = input;
    const name = draft.input.trim().split('\n', 1)[0]?.trim().slice(0, 60) || 'Task';
    setStatus('pending');
    void changes.send({
      key: creation ?? composerDraftKey(workspaceId, 'starter'),
      words: visibility ? 'the Task was created' : 'the chat was created',
      refusal: visibility ? "Couldn't create this Task." : "Couldn't start this conversation.",
      operation: 'thread.create',
      risk: 'duplicate',
      result: threadListResult(workspaceId),
      input: { workspaceId, name, ...(visibility ? { visibility } : {}) },
      context: input,
      confirmed: setData,
      settled: (answer) => setStatus(answer.phase),
      continuation: creation
        ? { skipped: 'The conversation was created. Your message was not sent.' }
        : undefined,
    });
  }
  return { data, status, mutate };
}

export function firstMessageSources(workspaceId: string, task: boolean) {
  const source = composerDraftKey(workspaceId, task ? 'new-task' : 'starter');
  return [changeKey('create-thread', source), source] as const;
}

/** Creation and the first message are independent. A known origin survives a refused message. */
export function useFirstMessage(
  workspaceId: string,
  surface:
    | { task: true; open: boolean; close: () => void }
    | { task: false; listed?: readonly { thread: { id: string } }[] }
) {
  const { task } = surface;
  const create = useCreateThread();
  const client = useCoreClient();
  const navigate = useNavigate();
  const sources = firstMessageSources(workspaceId, task);
  const [creation, source] = sources;
  const send = useSendTurn();
  const { changes } = send;
  const state = changes.read().findLast((s) => sources.includes(s.key));
  const active = !surface.task || surface.open;
  const origin = useRef<{ source: string; threadId: string } | null>(null);
  useLayoutEffect(() => {
    if (state?.operation !== 'conversation.submit') return;
    const submission = state.context as ConversationSubmission | undefined;
    origin.current = submission ? { source, threadId: submission.threadId } : null;
  }, [source, state]);
  useChangeResult(
    changes,
    active ? source : undefined,
    'conversation.submit',
    ({ destination }) => {
      if (!destination?.activity) return;
      if (surface.task) surface.close();
      navigate(threadPath(destination.receivingWorkspaceId, destination.receivingThreadId), {
        state: threadRouteState(destination.activity),
      });
    }
  );
  function first(threadId: string, draft: ConversationDraft) {
    const immediate = !surface.task && !surface.listed?.some((row) => row.thread.id === threadId);
    const pending = send.mutateAsync(
      { workspaceId, threadId, draft },
      {
        source,
        open: immediate
          ? undefined
          : async ({ receivingWorkspaceId, receivingThreadId }) => {
              const response = await client.operations['conversation.navigation']({
                workspaceId: receivingWorkspaceId,
              });
              const row = response.items.find((item) => item.thread.id === receivingThreadId);
              if (!row) throw new Error('Conversation not listed.');
              return { receivingWorkspaceId, receivingThreadId, activity: row.activity };
            },
      }
    );
    if (immediate)
      navigate(threadPath(workspaceId, threadId), {
        state: {
          submissionRequestId: changes.get(composerDraftKey(workspaceId, threadId))?.requestId,
          threadActivity: 'chat',
        },
      });
    void pending.catch(() => {});
  }
  useChangeResult(changes, active ? creation : undefined, 'thread.create', (answer) => {
    const draft = conversationDraft(answer);
    if (answer.destination && draft) first(answer.destination.receivingThreadId, draft);
  });
  function start(draft: ConversationDraft) {
    if (!task) changes.identifyDraft(source, draft);
    const id = origin.current?.source === source ? origin.current.threadId : undefined;
    if (id) return first(id, draft);
    create.mutate(
      { workspaceId, draft, ...(task ? { visibility: 'workspace' as const } : {}) },
      creation
    );
  }
  return { state, changes, start, source, sources };
}

function useThreadAction(action: 'rename' | 'restore' | 'archive') {
  const changes = useSentChanges(useCoreClient());
  const key = (workspaceId: string, threadId: string) =>
    threadActionKey(action, workspaceId, threadId);
  function mutate(input: Address & { name?: string }) {
    const { workspaceId, threadId } = input;
    void changes.send({
      key: key(workspaceId, threadId),
      home: threadHome(workspaceId, threadId),
      reference: workspaceId,
      words:
        action === 'archive'
          ? 'the thread was archived'
          : action === 'restore'
            ? 'the thread was restored'
            : 'the thread was renamed',
      refusal: `Couldn't ${action} this thread.`,
      operation: action === 'archive' ? 'thread.archive' : 'thread.update',
      input: action === 'restore' ? { ...input, status: 'active' as const } : input,
      result: {
        queryKey: chatKeys.thread(workspaceId, threadId),
        queryFn: (signal, client) =>
          client.operations['thread.read']({ workspaceId, threadId }, { signal }),
      },
      related: [chatKeys.threads(workspaceId)],
    });
  }
  return {
    mutate,
    changes,
    state: (workspaceId: string, threadId: string) => changes.get(key(workspaceId, threadId)),
  };
}
export function useRenameThread() {
  return useThreadAction('rename');
}
export function useRestoreThread() {
  return useThreadAction('restore');
}
export function useArchiveThread() {
  return useThreadAction('archive');
}

export function useInterruptTurn() {
  const changes = useSentChanges(useCoreClient());
  const key = (workspaceId: string, threadId: string, turnId: string) =>
    changeKey('stop', workspaceId, threadId, turnId);
  function mutate(input: Address & { turnId: string }) {
    void changes.send({
      key: key(input.workspaceId, input.threadId, input.turnId),
      home: threadHome(input.workspaceId, input.threadId),
      words: 'the run was stopped',
      operation: 'turn.interrupt',
      input,
      result: dashboardResult(input.workspaceId, input.threadId),
      related: conversationViews(input.workspaceId, input.threadId),
    });
  }
  return {
    mutate,
    changes,
    state: (workspaceId: string, threadId: string, turnId: string) =>
      changes.get(key(workspaceId, threadId, turnId)),
  };
}

export type DecisionItem = Extract<ThreadItem, { type: 'approval-request' | 'user-input-request' }>;

export function decisionRequestId(item: DecisionItem) {
  return item.type === 'approval-request' ? item.approvalRequestId : item.userInputRequestId;
}

function matchesDecision(item: ThreadItem, row: HumanAttentionRow): item is DecisionItem {
  const source = row.source;
  if (source.type !== 'protocol_item' && source.type !== 'approval') return false;
  if (
    item.owner.kind !== 'workspace' ||
    item.owner.workspaceId !== source.workspaceId ||
    item.threadId !== source.threadId ||
    item.turnId !== source.turnId ||
    (source.itemId !== undefined && item.id !== source.itemId) ||
    (row.itemId !== undefined && row.itemId !== item.id) ||
    (row.turnId !== undefined && row.turnId !== item.turnId)
  )
    return false;
  return source.type === 'approval'
    ? row.kind === 'approval' &&
        item.type === 'approval-request' &&
        item.approvalRequestId === source.approvalRequestId
    : row.kind === 'question' &&
        source.itemType === 'user-input-request' &&
        item.type === 'user-input-request';
}

/** An attention summary never supplies question fields. Resolve only the selected original. */
export function useDecisionItem(
  workspaceId: string | null,
  threadId: string,
  row: HumanAttentionRow | undefined,
  loaded: DecisionItem | null,
  enabled: boolean
) {
  const client = useCoreClient();
  const generation = accountGeneration();
  const source = row?.source;
  const request =
    source?.type === 'approval' ||
    (source?.type === 'protocol_item' && source.itemType === 'user-input-request');
  const valid = !!(
    workspaceId &&
    request &&
    row?.workspaceId === workspaceId &&
    row.threadId === threadId &&
    source.workspaceId === workspaceId &&
    source.threadId === threadId &&
    (row.turnId === undefined || row.turnId === source.turnId) &&
    (!row.itemId || !source.itemId || source.itemId === row.itemId)
  );
  const read = useQuery({
    queryKey: ['items', workspaceId, threadId, 'decision', generation, source, row?.itemId],
    enabled: enabled && valid && !loaded,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!valid || !workspaceId || !row || !request) throw new Error('Request unavailable.');
      const scope = { workspaceId, threadId, turnId: source.turnId };
      let itemId = source.itemId;
      if (!itemId && source.type === 'approval') {
        const page = await client.operations['thread.timeline'](
          {
            workspaceId,
            threadId,
            anchor: { kind: 'approval-request', approvalRequestId: source.approvalRequestId },
          },
          { signal }
        );
        if (
          page.workspaceId !== workspaceId ||
          page.threadId !== threadId ||
          page.anchor?.turnId !== source.turnId ||
          (page.itemWindow && page.itemWindow.turnId !== source.turnId)
        )
          throw new Error('Request anchor unavailable.');
        itemId = page.anchor.itemId ?? undefined;
      }
      if (!itemId || (row.itemId && itemId !== row.itemId) || generation !== accountGeneration())
        throw new Error('Request unavailable.');
      const body = await client.operations['thread.item-body']({ ...scope, itemId }, { signal });
      if (
        generation !== accountGeneration() ||
        body.workspaceId !== workspaceId ||
        body.threadId !== threadId ||
        body.turnId !== scope.turnId ||
        body.item.id !== itemId ||
        !matchesDecision(body.item, row)
      )
        throw new Error('Request Item unavailable.');
      return body.item;
    },
  });
  const item = loaded ?? (read.isSuccess && valid ? read.data : null);
  return {
    item: item && (!row || (valid && matchesDecision(item, row))) ? item : null,
    loading: !loaded && read.isLoading,
    failed: !loaded && read.isError,
    retry: enabled && valid && !loaded ? read.refetch : undefined,
  };
}

export function decisionKey(workspaceId: string, threadId: string, id: string) {
  return changeKey('decision', workspaceId, threadId, id);
}
type DecisionCommand = { id: string; itemId: string; rowId?: string } & (
  | {
      operation: 'approval.respond';
      turnId: string;
      decision: 'granted' | 'denied';
      detail?: string;
    }
  | { operation: 'question.answer'; answers: Record<string, [string]> }
  | { operation: 'pending-request.withdraw' }
);

function recordedDecision(operation: ChangeSnapshot['operation']) {
  switch (operation) {
    case 'question.answer':
      return 'Answers submitted.';
    case 'approval.respond':
      return 'Decision recorded.';
    case 'pending-request.withdraw':
      return 'Request withdrawn.';
  }
}

export type DecisionResult = { message: string; kind: 'recorded' | 'stale' | 'denied' | 'unknown' };

/** The same command and its outcome follow a request across the card and sheet. */
export function usePendingRequestDecision(
  workspaceId: string,
  threadId: string,
  {
    dashboard,
    statusFailed,
    holdReason,
    onResult,
  }: {
    dashboard: ThreadDashboardData | undefined;
    statusFailed: boolean;
    holdReason?: string;
    onResult?: (result: DecisionResult) => void;
  }
) {
  const client = useCoreClient();
  const cache = useQueryClient();
  const scope = { workspaceId, threadId };
  const changes = useSentChanges(client);
  async function refresh() {
    await Promise.all(
      [
        chatKeys.dashboard(workspaceId, threadId),
        ['attention', workspaceId],
        ['settings', 'vault-grant-requests', workspaceId, threadId],
      ].map((queryKey) => cache.invalidateQueries({ queryKey }, { throwOnError: true }))
    );
  }
  function statusFor(selection: string) {
    const last = changes
      .read()
      .findLast(
        (entry) =>
          entry.reference === changeKey(workspaceId, threadId, selection) ||
          (entry.context as DecisionCommand | undefined)?.itemId === selection
      );
    if (last?.phase === 'confirmed') return recordedDecision(last.operation);
    if (last?.phase === 'sending' || last?.phase === 'checking') return 'Checking request status…';
    return undefined;
  }
  function controls(item: DecisionItem, row?: HumanAttentionRow) {
    const id = decisionRequestId(item);
    const key = decisionKey(workspaceId, threadId, id);
    const latest = changes.get(key);
    const pending = latest?.phase === 'sending' || latest?.phase === 'checking';
    const failed = latest?.phase === 'unknown' || latest?.phase === 'checking';
    const refused = latest?.phase === 'refused' && !latest.notSent;
    const approval = item.type === 'approval-request';
    const state = dashboard?.pendingRequests?.find((entry) => entry.requestId === id);
    const effect = state?.approvalEffect;
    const command = latest?.context as DecisionCommand | undefined;
    const action =
      command?.operation === 'approval.respond'
        ? command.decision
        : command?.operation === 'pending-request.withdraw'
          ? ('withdraw' as const)
          : undefined;
    // Only approval.respond has a dashboard authority flag. Answers and withdrawals
    // need their own enabled action, even for a fully loaded historical Item.
    const offered = (kind: HumanAttentionRow['actions'][number]['kind']) =>
      row
        ? row.actions.some((entry) => entry.kind === kind && !entry.disabled)
        : approval && (kind === 'grant_approval' || kind === 'deny_approval');
    const secret = !approval && item.questions.some((entry) => entry.isSecret);
    function unavailableReason() {
      if (
        !approval &&
        (item.status !== 'completed' || !UserInputQuestionsSchema.safeParse(item.questions).success)
      )
        return 'This request requires inspection.';
      if (statusFailed) return 'Request status could not be loaded. Refresh to try again.';
      if (!dashboard) return approval ? 'Checking approval status…' : 'Checking request status…';
      if (!state) return 'Request status is unavailable. Refresh to check again.';
      if (
        item.threadId !== threadId ||
        item.owner.kind !== 'workspace' ||
        item.owner.workspaceId !== workspaceId ||
        (row && !matchesDecision(item, row)) ||
        (command && command.itemId !== item.id)
      )
        return 'Request details have changed. Refresh to check again.';
      if (state.state !== 'pending')
        return state.state === 'inspect-only'
          ? 'This request requires inspection.'
          : (settledRequestText(
              state.resolution,
              state.disposition,
              state.ending,
              state.invalidatingEvent
            ) ?? `This request is ${state.state}.`);
      if (refused)
        return action === 'withdraw'
          ? 'Withdrawal was refused.'
          : approval
            ? 'This decision was refused.'
            : 'Your answer was refused.';
      if (latest?.phase === 'confirmed') return recordedDecision(latest.operation);
      if (
        approval &&
        (state.canRespond !== true || (!offered('grant_approval') && !offered('deny_approval')))
      )
        return 'Approval actions are unavailable for this viewer.';
      if (!approval && !secret && !offered('answer_question'))
        return 'Answers are unavailable for this request.';
      return undefined;
    }
    const unavailable = unavailableReason();
    const hold =
      holdReason ??
      (failed && !refused
        ? 'Check the previous submission before making another decision.'
        : undefined);
    const mayRetry =
      failed &&
      !unavailable &&
      !holdReason &&
      (action === 'withdraw'
        ? offered('withdraw_request')
        : action === 'granted'
          ? offered('grant_approval') &&
            command?.operation === 'approval.respond' &&
            effect?.status === 'available' &&
            command.detail === effect.detail &&
            !!availableApprovalEffect(effect).effect
          : action === 'denied'
            ? offered('deny_approval')
            : !secret && offered('answer_question'));
    const identity = () => ({ id, itemId: item.id, rowId: row?.id });
    function send(next: DecisionCommand) {
      if (
        unavailable ||
        holdReason ||
        pending ||
        failed ||
        (secret && next.operation === 'question.answer')
      )
        return;
      const settled = (result: ChangeSnapshot) => {
        if (result.notSent) return;
        if (result.phase === 'confirmed')
          onResult?.({
            kind: 'recorded',
            message: recordedDecision(next.operation) ?? 'Decision recorded.',
          });
        else if (result.phase === 'refused' && (result.status === 401 || result.status === 403))
          onResult?.({ kind: 'denied', message: 'Access denied.' });
        else if (result.phase === 'refused' && result.status === 409)
          onResult?.({
            kind: 'stale',
            message: 'This request is no longer current. Refresh to check its status.',
          });

        for (const queryKey of [['attention', workspaceId], chatKeys.navigation(workspaceId)])
          void cache.invalidateQueries({ queryKey });
      };
      const spec = {
        key,
        related: conversationViews(workspaceId, threadId),
        result: {
          current: (cache: QueryClient) => ({
            all: [
              dashboardResult(workspaceId, threadId),
              ...cache
                .getQueryCache()
                .findAll({
                  queryKey: ['settings', 'vault-grant-requests', workspaceId, threadId],
                  type: 'active',
                })
                .map((q) => q.queryKey),
            ] as const,
          }),
        },
        home: threadHome(workspaceId, threadId),
        settled,
        context:
          next.operation === 'question.answer'
            ? { ...identity(), operation: next.operation }
            : next,
        reference: changeKey(workspaceId, threadId, row?.id ?? item.id),
      };
      switch (next.operation) {
        case 'approval.respond':
          void changes.send({
            ...spec,
            words: 'your decision was recorded',
            operation: next.operation,
            input: {
              ...scope,
              turnId: next.turnId,
              approvalRequestId: id,
              decision: next.decision,
            },
          });
          break;
        case 'question.answer':
          void changes.send({
            ...spec,
            words: 'your answers arrived',
            operation: next.operation,
            input: { ...scope, userInputRequestId: id, answers: next.answers },
          });
          break;
        case 'pending-request.withdraw':
          void changes.send({
            ...spec,
            words: 'the request was withdrawn',
            operation: next.operation,
            input: { ...scope, pendingRequestId: id },
          });
          break;
      }
    }
    const respond = (decision: 'granted' | 'denied') => {
      if (decision === 'granted' && !availableApprovalEffect(effect).effect) return;
      send({
        ...identity(),
        operation: 'approval.respond',
        turnId: item.turnId,
        decision,
        detail: effect?.status === 'available' ? effect.detail : undefined,
      });
    };
    return {
      pending,
      failed,
      action,
      effect,
      unavailable,
      hold,
      refresh: unavailable ? refresh : undefined,
      outcome:
        failed || (latest?.phase === 'refused' && latest.notSent)
          ? { changes, state: latest, refresh, allowRepeat: mayRetry }
          : undefined,
      approve: approval && offered('grant_approval') ? () => respond('granted') : undefined,
      deny: approval && offered('deny_approval') ? () => respond('denied') : undefined,
      onWithdraw:
        !unavailable && offered('withdraw_request')
          ? () => send({ ...identity(), operation: 'pending-request.withdraw' })
          : undefined,
      onAnswer:
        !approval && !secret && !unavailable
          ? (request: string, answers: Record<string, [string]>) => {
              if (request === id) send({ ...identity(), operation: 'question.answer', answers });
            }
          : undefined,
    };
  }
  return { controls, statusFor };
}

/** Group a flat item stream by turn, preserving order (Thread → Turn → Item). */
export function groupItemsByTurn(items: ThreadItem[]): { turnId: string; items: ThreadItem[] }[] {
  const groups: { turnId: string; items: ThreadItem[] }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && last.turnId === item.turnId) last.items.push(item);
    else groups.push({ turnId: item.turnId, items: [item] });
  }
  return groups;
}

/** Thread Item view inferred from the definition-owned result. */
type ListThreadItemsResponse = OperationOutput<'thread.items'>;

/** Collected Worker file changes and optional non-Git review for one Turn. */
export type TurnWorkspaceChanges = OperationOutput<'sync.turn-changes'>;

/** Reads the collected file changes and optional non-Git review for one Turn. */
export function useTurnWorkspaceChanges(
  workspaceId: string | null,
  threadId: string | null,
  turnId: string | null,
  enabled = true
) {
  const client = useOptionalCoreClient();
  const canCall = typeof client?.operations?.['sync.turn-changes'] === 'function';
  return useQuery({
    queryKey: chatKeys.turnChanges(workspaceId ?? '', threadId ?? '', turnId ?? ''),
    enabled: Boolean(enabled && canCall && workspaceId && threadId && turnId),
    retry: false,
    queryFn:
      canCall && workspaceId && threadId && turnId
        ? () =>
            client.operations['sync.turn-changes']({
              workspaceId,
              threadId,
              turnId,
            })
        : skipToken,
  });
}
