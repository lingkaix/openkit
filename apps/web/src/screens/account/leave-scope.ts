import { OPERATION_DEFINITIONS, type OperationDefinition } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { useWorkspaceStore } from '../workspace-store';
import { defineAccountState } from './generation';

export const accountAdmissionKey = ['account', 'authorized-workspaces'] as const;
export const workspaceListKeys = {
  workspaces: ['workspaces'] as const,
  workspaceSummaries: ['workspaces', 'summaries'] as const,
};
type Admission = Awaited<ReturnType<CoreClient['operations']['workspace.list']>>;

/** Drop inaccessible data immediately. A removal supplies no new list or admission. */
export function forgetWorkspace(cache: QueryClient, id: string) {
  void cache.cancelQueries({ queryKey: accountAdmissionKey, exact: true });
  void cache.cancelQueries({ queryKey: workspaceListKeys.workspaces, exact: true });
  cache.removeQueries(workspaceQueryFilter(id));
  const selection = useWorkspaceStore.getState();
  if (selection.currentWorkspaceId === id) selection.setCurrentWorkspaceId(null);
  cache.setQueryData<Admission>(
    accountAdmissionKey,
    (old) => old && { ...old, items: old.items.filter((row) => row.workspace.id !== id) }
  );
  cache.setQueryData<Admission['items']>(workspaceListKeys.workspaceSummaries, (old) =>
    old?.filter((row) => row.workspace.id !== id)
  );
  cache.setQueryData<Admission['items'][number]['workspace'][]>(
    workspaceListKeys.workspaces,
    (old) => old?.filter((row) => row.id !== id)
  );
}

const OPERATION_PATH_PREFIX = '/api/app/operations/';
const ARCHIVE_DOWNLOAD_PATTERN = /^\/api\/app\/workspaces\/([^/]+)\/exports\/[^/]+\/archive$/;
const TURN_EVENTS_PATTERN = /^\/api\/workspaces\/([^/]+)\/threads\//;

const leave = defineAccountState(() => ({
  controllers: new Map<string, AbortController>(),
  halted: new Set<string>(),
  // An outstanding transport and a confirmed departure are independent facts.
  live: new Set<string>(),
  closedSince: new Map<string, number>(),
  order: 0,
  accepted: 0,
  watched: new WeakSet<QueryClient>(),
  watchedRefs: new Set<WeakRef<QueryClient>>(),
}));

function leaveAbortError(): DOMException {
  return new DOMException('Workspace leave cancelled this read.', 'AbortError');
}

/** True when a query key is scoped to one exact Workspace. */
export function queryKeyIncludesWorkspace(queryKey: QueryKey, workspaceId: string): boolean {
  return queryKey.some((part: unknown) => part === workspaceId);
}

/** True after leave starts and until that Workspace is readable again. */
export function workspaceReadsHalted(workspaceId: string): boolean {
  return leave().halted.has(workspaceId);
}

function scopeController(workspaceId: string): AbortController {
  const current = leave().controllers.get(workspaceId);
  if (current && !current.signal.aborted) return current;
  const next = new AbortController();
  leave().controllers.set(workspaceId, next);
  return next;
}

/**
 * Combines a query's AbortSignal with its Workspace leave controller, or throws immediately
 * when reads for that Workspace are leave().halted.
 */
export function workspaceReadSignal(workspaceId: string, signal?: AbortSignal): AbortSignal {
  signal?.throwIfAborted();
  if (leave().halted.has(workspaceId)) throw leaveAbortError();
  const scope = scopeController(workspaceId);
  return signal ? AbortSignal.any([signal, scope.signal]) : scope.signal;
}

/** Abort in-flight reads for one Workspace and refuse new ones. */
export function haltWorkspaceReads(workspaceId: string): void {
  leave().halted.add(workspaceId);
  leave().controllers.get(workspaceId)?.abort(leaveAbortError());
  const filter = workspaceQueryFilter(workspaceId);
  for (const ref of leave().watchedRefs) {
    const queryClient = ref.deref();
    if (!queryClient) {
      leave().watchedRefs.delete(ref);
      continue;
    }
    void queryClient.cancelQueries(filter, { revert: true });
  }
}

/** Stop scoped reads for the bounded send. Only this send's lifetime ends here. */
export function beginWorkspaceLeave(workspaceId: string) {
  leave().live.add(workspaceId);
  haltWorkspaceReads(workspaceId);
}

export function completeWorkspaceLeave(workspaceId: string) {
  const gate = leave();
  gate.closedSince.set(workspaceId, ++gate.order);
  haltWorkspaceReads(workspaceId);
}

export function resumeWorkspaceReads(workspaceId: string) {
  const gate = leave();
  gate.live.delete(workspaceId);
  if (gate.closedSince.has(workspaceId)) return;
  gate.halted.delete(workspaceId);
  gate.controllers.delete(workspaceId);
}

/** Only the actual workspace.list request can supply a fresh admission. */
export function startMembershipRead() {
  const gate = leave();
  const start = ++gate.order;
  return (rows: readonly { workspace: { id: string }; membershipStatus: string | null }[]) => {
    if (gate !== leave() || start <= gate.accepted) throw leaveAbortError();
    gate.accepted = start;
    for (const {
      workspace: { id },
      membershipStatus,
    } of rows) {
      const closed = gate.closedSince.get(id);
      if (membershipStatus !== 'active' || closed === undefined || start <= closed) continue;
      gate.closedSince.delete(id);
      if (!gate.live.has(id)) resumeWorkspaceReads(id);
    }
  };
}

/** Cancel a refetch that starts while this Workspace's reads are leave().halted. */
export function watchWorkspaceLeave(queryClient: QueryClient): void {
  const { halted } = leave();
  if (leave().watched.has(queryClient)) return;
  leave().watched.add(queryClient);
  leave().watchedRefs.add(new WeakRef(queryClient));
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.state.fetchStatus !== 'fetching') return;
    const workspaceId = event.query.queryKey.find(
      (part: unknown): part is string => typeof part === 'string' && halted.has(part)
    );
    if (!workspaceId) return;
    const query = event.query;
    queueMicrotask(() => {
      if (halted.has(workspaceId) && query.state.fetchStatus === 'fetching') {
        void query.cancel({ revert: true });
      }
    });
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function workspaceFieldFromJson(body: BodyInit | null | undefined, field: string): string | null {
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const value = parsed[field];
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function readOperationWorkspaceId(url: URL, init: RequestInit | undefined): string | null {
  if (url.pathname.startsWith(OPERATION_PATH_PREFIX)) {
    const id = url.pathname.slice(OPERATION_PATH_PREFIX.length);
    const definition = (OPERATION_DEFINITIONS as Record<string, OperationDefinition | undefined>)[
      id
    ];
    if (!definition || definition.mutating) return null;
    if (definition.scope.kind !== 'body-workspace') return null;
    const field = definition.scope.field;
    if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
      const value = url.searchParams.get(field);
      return value && value.length > 0 ? value : null;
    }
    return workspaceFieldFromJson(init?.body, field);
  }
  if ((init?.method ?? 'GET').toUpperCase() !== 'GET') return null;
  const archiveMatch = ARCHIVE_DOWNLOAD_PATTERN.exec(url.pathname);
  if (archiveMatch?.[1]) return decodeURIComponent(archiveMatch[1]);
  const eventsMatch = TURN_EVENTS_PATTERN.exec(url.pathname);
  if (eventsMatch?.[1]) return decodeURIComponent(eventsMatch[1]);
  return null;
}

/**
 * Links each declared Workspace-addressed read to that Workspace's leave controller.
 * Mutations (`definition.mutating === true`) are never aborted or refused.
 */
export function bindWorkspaceFetch(base: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(requestUrl(input), 'http://openkit.local');
    const workspaceId = readOperationWorkspaceId(url, init);
    if (!workspaceId) return base(input, init);
    if (init?.signal?.aborted) return Promise.reject(init.signal.reason ?? leaveAbortError());
    if (leave().halted.has(workspaceId)) return Promise.reject(leaveAbortError());
    const scope = scopeController(workspaceId);
    const signal = init?.signal ? AbortSignal.any([init.signal, scope.signal]) : scope.signal;
    return base(input, { ...init, signal });
  };
}

/** Query filter for every cache entry scoped to the Workspace being left. */
export function workspaceQueryFilter(workspaceId: string): {
  predicate: (query: Query) => boolean;
} {
  return {
    predicate: (query) => queryKeyIncludesWorkspace(query.queryKey, workspaceId),
  };
}
