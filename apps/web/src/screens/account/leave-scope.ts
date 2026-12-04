import { OPERATION_DEFINITIONS, type OperationDefinition } from '@openkit/app-api-schemas';
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

const OPERATION_PATH_PREFIX = '/api/app/operations/';
const ARCHIVE_DOWNLOAD_PATTERN = /^\/api\/app\/workspaces\/([^/]+)\/exports\/[^/]+\/archive$/;
const TURN_EVENTS_PATTERN = /^\/api\/workspaces\/([^/]+)\/threads\//;

const controllers = new Map<string, AbortController>();
const halted = new Set<string>();
const pendingLeaves = new Set<string>();
const watched = new WeakSet<QueryClient>();
const watchedRefs = new Set<WeakRef<QueryClient>>();

function leaveAbortError(): DOMException {
  return new DOMException('Workspace leave cancelled this read.', 'AbortError');
}

/** True when a query key is scoped to one exact Workspace. */
export function queryKeyIncludesWorkspace(queryKey: QueryKey, workspaceId: string): boolean {
  return queryKey.some((part: unknown) => part === workspaceId);
}

/** True after leave starts and until that Workspace is readable again. */
export function workspaceReadsHalted(workspaceId: string): boolean {
  return halted.has(workspaceId);
}

function scopeController(workspaceId: string): AbortController {
  const current = controllers.get(workspaceId);
  if (current && !current.signal.aborted) return current;
  const next = new AbortController();
  controllers.set(workspaceId, next);
  return next;
}

/**
 * Combines a query's AbortSignal with its Workspace leave controller, or throws immediately
 * when reads for that Workspace are halted.
 */
export function workspaceReadSignal(workspaceId: string, signal?: AbortSignal): AbortSignal {
  signal?.throwIfAborted();
  if (halted.has(workspaceId)) throw leaveAbortError();
  const scope = scopeController(workspaceId);
  return signal ? AbortSignal.any([signal, scope.signal]) : scope.signal;
}

/** Abort in-flight reads for one Workspace and refuse new ones. */
export function haltWorkspaceReads(workspaceId: string): void {
  halted.add(workspaceId);
  controllers.get(workspaceId)?.abort(leaveAbortError());
  const filter = workspaceQueryFilter(workspaceId);
  for (const ref of watchedRefs) {
    const queryClient = ref.deref();
    if (!queryClient) {
      watchedRefs.delete(ref);
      continue;
    }
    void queryClient.cancelQueries(filter, { revert: true });
  }
}

/** Starts a pending Workspace leave so selection or stale discovery cannot reopen reads. */
export function beginWorkspaceLeave(workspaceId: string): void {
  pendingLeaves.add(workspaceId);
  haltWorkspaceReads(workspaceId);
}

/** Settles a confirmed departure while keeping reads halted until fresh admission. */
export function completeWorkspaceLeave(workspaceId: string): void {
  pendingLeaves.delete(workspaceId);
}

/** Allow reads for one Workspace after a non-departing leave failure or fresh admission. */
export function resumeWorkspaceReads(workspaceId: string): void {
  pendingLeaves.delete(workspaceId);
  halted.delete(workspaceId);
  if (controllers.get(workspaceId)?.signal.aborted) controllers.delete(workspaceId);
}

/**
 * Re-enables reads for a departed Workspace only after fresh admission confirms active
 * membership and no leave is currently pending for that Workspace.
 */
export function admitWorkspaceReads(
  items: ReadonlyArray<{
    readonly workspace: { readonly id: string };
    readonly membershipStatus: string | null;
  }>
): void {
  for (const item of items) {
    const id = item.workspace.id;
    if (item.membershipStatus === 'active' && halted.has(id) && !pendingLeaves.has(id)) {
      resumeWorkspaceReads(id);
    }
  }
}

/** Clears settled departed-Workspace holds when the authenticated account session changes. */
export function resetDepartedWorkspaces(): void {
  for (const workspaceId of [...halted]) {
    if (!pendingLeaves.has(workspaceId)) resumeWorkspaceReads(workspaceId);
  }
}

/** Cancel a refetch that starts while this Workspace's reads are halted. */
export function watchWorkspaceLeave(queryClient: QueryClient): void {
  if (watched.has(queryClient)) return;
  watched.add(queryClient);
  watchedRefs.add(new WeakRef(queryClient));
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.state.fetchStatus !== 'fetching') return;
    const workspaceId = event.query.queryKey.find(
      (part: unknown): part is string => typeof part === 'string' && halted.has(part)
    );
    if (!workspaceId) return;
    const query = event.query;
    queueMicrotask(() => {
      if (workspaceReadsHalted(workspaceId) && query.state.fetchStatus === 'fetching') {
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
    if (halted.has(workspaceId)) return Promise.reject(leaveAbortError());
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
