import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { useWorkspaceStore } from '../workspace-store';

const controllers = new Map<string, AbortController>();
const halted = new Set<string>();
const watched = new WeakSet<QueryClient>();

/** True when a query key is scoped to one exact Workspace. */
export function queryKeyIncludesWorkspace(queryKey: QueryKey, workspaceId: string): boolean {
  return queryKey.some((part) => part === workspaceId);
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

/** Abort in-flight reads for one Workspace and refuse new ones. */
export function haltWorkspaceReads(workspaceId: string): void {
  halted.add(workspaceId);
  controllers
    .get(workspaceId)
    ?.abort(new DOMException('Workspace leave cancelled this read.', 'AbortError'));
}

/** Allow reads for one Workspace after leave fails or the user selects it again. */
export function resumeWorkspaceReads(workspaceId: string): void {
  halted.delete(workspaceId);
  if (controllers.get(workspaceId)?.signal.aborted) controllers.delete(workspaceId);
}

/** Cancel a refetch that starts while this Workspace's reads are halted. */
export function watchWorkspaceLeave(queryClient: QueryClient): void {
  if (watched.has(queryClient)) return;
  watched.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.state.fetchStatus !== 'fetching') return;
    const workspaceId = event.query.queryKey.find(
      (part): part is string => typeof part === 'string' && halted.has(part)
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

function workspaceIdFromBody(body: BodyInit | null | undefined): string | null {
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body) as { workspaceId?: unknown };
    return typeof parsed.workspaceId === 'string' ? parsed.workspaceId : null;
  } catch {
    return null;
  }
}

/**
 * Links each Workspace-scoped read to that Workspace's leave controller.
 * `workspace.leave` itself is never cancelled.
 */
export function bindWorkspaceFetch(base: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = requestUrl(input);
    const workspaceId = workspaceIdFromBody(init?.body);
    if (!workspaceId || url.includes('/operations/workspace.leave')) return base(input, init);
    if (halted.has(workspaceId)) {
      return Promise.reject(new DOMException('Workspace leave cancelled this read.', 'AbortError'));
    }
    const scope = scopeController(workspaceId);
    const signal = init?.signal ? AbortSignal.any([init.signal, scope.signal]) : scope.signal;
    return base(input, { ...init, signal });
  };
}

let selectedWorkspaceId: string | null = null;
useWorkspaceStore.subscribe((state) => {
  const next = state.currentWorkspaceId;
  if (next && next !== selectedWorkspaceId) resumeWorkspaceReads(next);
  selectedWorkspaceId = next;
});

/** Query filter for every cache entry scoped to the Workspace being left. */
export function workspaceQueryFilter(workspaceId: string): {
  predicate: (query: Query) => boolean;
} {
  return {
    predicate: (query) => queryKeyIncludesWorkspace(query.queryKey, workspaceId),
  };
}
