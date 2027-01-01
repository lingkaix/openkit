import { ApiCallError } from '@openkit/core-client';
import { type QueryClient, useQuery } from '@tanstack/react-query';
import { defineForm, readProjection } from '../../app/change-form';
import { useCoreClient } from '../../app/core-client';
import { changeKey } from '../../app/sent-change';
import { useObservedQuery } from '../../primitives';
import { automationKeys } from '../automations/data';
import { threadPath, useCurrentWorkspaceId, useWorkspaces } from '../chat/data';
import { threadItemHref } from '../chat/timeline/resolve';
import { projectSafeValue } from '../settings/secret-safe';

/** Stable TanStack Query keys for recovery reads and shell search. */
export const operationsKeys = {
  workers: (workspaceId: string) => ['operations', 'interrupted-workers', workspaceId] as const,
  admissions: (workspaceId: string) => ['operations', 'scheduler-admissions', workspaceId] as const,
  search: (query: string) => ['operations', 'search', query] as const,
};

/** Product-safe recovery choice label projected from the server action set. */
export type RecoveryWorkerChoice = {
  kind: 'inspect' | 'retry' | 'request_human';
  label: string;
};

/** Product-safe interrupted-worker row for the Recovery surface. */
export type RecoveryWorkerRow = {
  checkpointId: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  diagnosticsSummary: string;
  stage: string;
  contextDigest: string;
  stopReason: string;
  choices: RecoveryWorkerChoice[];
  canInspect: boolean;
  canRetry: boolean;
};

/** Product-safe scheduler admission row for the Recovery surface. */
export type RecoveryAdmissionRow = {
  queueEntryId: string;
  workspaceId: string;
  requestedAgentId: string;
  status: 'queued' | 'denied';
  denialReason: string | null;
};

/** Product-safe app search hit projected for shell navigation. */
export type AppSearchHit = {
  kind: 'workspace' | 'thread' | 'knowledge' | 'artifact' | 'item';
  id: string;
  title: string;
  workspaceId?: string;
  threadId?: string;
};

/** Product-safe app search page with Core's truncation marker. */
export type AppSearchPage = {
  items: AppSearchHit[];
  truncated: boolean;
};

/** Exact scheduler admission mutation target. */
export type SchedulerAdmissionTarget = {
  workspaceId: string;
  queueEntryId: string;
};

/** Re-export selected-Workspace discovery for Recovery. */
export { useCurrentWorkspaceId, useWorkspaces };

/**
 * Projects a value to a DOM-safe string, dropping secrets, paths, and non-text.
 *
 * @param value Arbitrary API field.
 * @returns Safe display string, or empty when nothing public remains.
 */
export function safeText(value: unknown): string {
  const projected = projectSafeValue(value);
  return typeof projected === 'string' ? projected : '';
}

/**
 * Builds an Artifacts inventory deep link that retains Workspace and Artifact identity.
 *
 * @param workspaceId Workspace that owns the Artifact.
 * @param artifactId Artifact to open in the existing inventory preview.
 * @returns Artifacts route carrying the complete owner tuple.
 */
export function artifactInventoryPath(workspaceId: string, artifactId: string): string {
  return `/artifacts?${new URLSearchParams({ workspaceId, artifact: artifactId }).toString()}`;
}

/**
 * Resolves one search hit to an in-app route.
 *
 * @param hit Product-safe search hit.
 * @returns Live route for that kind.
 */
export function pathForSearchHit(hit: AppSearchHit): string {
  switch (hit.kind) {
    case 'thread':
      return hit.workspaceId ? threadPath(hit.workspaceId, hit.id) : '/';
    case 'workspace':
      return '/';
    case 'knowledge':
      return '/knowledge';
    case 'artifact':
      return hit.workspaceId && hit.id
        ? artifactInventoryPath(hit.workspaceId, hit.id)
        : '/artifacts';
    case 'item':
      return hit.threadId && hit.workspaceId
        ? threadItemHref(hit.workspaceId, hit.threadId, hit.id)
        : '/new';
  }
}

/**
 * Reads selected-Workspace worker observations through `client.operations['recovery.worker-list']` and discards denied observations.
 *
 * @param workspaceId Validated selected Workspace, or null before discovery settles.
 * @returns TanStack query of product-safe worker rows.
 */
export function useInterruptedWorkers(workspaceId: string | null) {
  const client = useCoreClient();
  const queryKey = operationsKeys.workers(workspaceId ?? '');
  return useObservedQuery(
    {
      queryKey,
      queryFn: async ({ signal }): Promise<RecoveryWorkerRow[]> => {
        try {
          const payload = await client.operations['recovery.worker-list']({});
          signal.throwIfAborted();
          return payload.items.flatMap((item) => {
            const checkpointId = safeText(item.checkpointId);
            const rowWorkspaceId = safeText(item.workspaceId);
            const threadId = safeText(item.threadId);
            const turnId = safeText(item.turnId);
            if (!checkpointId || rowWorkspaceId !== workspaceId || !threadId || !turnId) return [];
            const choices = (item.choices ?? []).flatMap((choice) => {
              const label = safeText(choice.label);
              if (!label) return [];
              return [{ kind: choice.kind, label }];
            });
            return [
              {
                checkpointId,
                workspaceId: rowWorkspaceId,
                threadId,
                turnId,
                diagnosticsSummary: safeText(item.diagnosticsSummary),
                stage: safeText(item.stage),
                contextDigest: safeText(item.contextDigest),
                stopReason: safeText(item.stopReason),
                choices,
                canInspect: choices.some((choice) => choice.kind === 'inspect'),
                canRetry: choices.some((choice) => choice.kind === 'retry'),
              },
            ];
          });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ApiCallError) {
            throw new ApiCallError(error.status, "Couldn't load interrupted workers.", {
              code: error.code ?? undefined,
            });
          }
          throw new Error("Couldn't load interrupted workers.");
        }
      },
      enabled: Boolean(workspaceId),
      retry: false,
      staleTime: 0,
    },
    {
      scope: { kind: 'workspace', workspaceId: workspaceId ?? undefined },
      staleAfterMs: 60_000,
    }
  );
}

/**
 * Reads current selected-Workspace admissions through `client.operations['scheduler.list']` and discards denied observations.
 *
 * @param workspaceId Validated selected Workspace, or null before discovery settles.
 * @returns TanStack query of product-safe admission rows.
 */
export function useSchedulerAdmissions(workspaceId: string | null, { enabled = true } = {}) {
  const client = useCoreClient();
  const queryKey = operationsKeys.admissions(workspaceId ?? '');
  return useObservedQuery(
    {
      queryKey,
      queryFn: async ({ signal }): Promise<RecoveryAdmissionRow[]> => {
        try {
          const payload = await client.operations['scheduler.list']({
            workspaceId: workspaceId as string,
          });
          signal.throwIfAborted();
          return payload.items.flatMap((item) => {
            if (item.status !== 'queued' && item.status !== 'denied') return [];
            return [
              {
                queueEntryId: safeText(item.queueEntryId),
                workspaceId: safeText(item.workspaceId),
                requestedAgentId: safeText(item.requestedAgentId),
                status: item.status,
                denialReason: item.denialReason ?? null,
              },
            ];
          });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ApiCallError) {
            throw new ApiCallError(error.status, "Couldn't load scheduler admissions.", {
              code: error.code ?? undefined,
            });
          }
          throw new Error("Couldn't load scheduler admissions.");
        }
      },
      enabled: enabled && Boolean(workspaceId),
      retry: false,
      staleTime: 0,
    },
    {
      scope: { kind: 'workspace', workspaceId: workspaceId ?? undefined },
      staleAfterMs: 60_000,
    }
  );
}

/**
 * Rechecks selected App search reads through `client.operations['app.search']` without admitting departed responses.
 *
 * @param query Submitted search string; the query stays idle until non-empty.
 * @returns TanStack query of product-safe hits.
 */
export function useAppSearch(query: string) {
  const client = useCoreClient();
  return useQuery({
    queryKey: operationsKeys.search(query),
    queryFn: async ({ signal }): Promise<AppSearchPage> => {
      try {
        const payload = await client.operations['app.search']({ query });
        signal.throwIfAborted();
        return {
          items: payload.items.map((item) => ({
            kind: item.kind,
            id: safeText(item.id),
            title: safeText(item.title),
            ...(item.workspaceId ? { workspaceId: safeText(item.workspaceId) } : {}),
            ...(item.threadId ? { threadId: safeText(item.threadId) } : {}),
          })),
          truncated: payload.truncated === true,
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ApiCallError) {
          throw new ApiCallError(error.status, "Couldn't search.", {
            code: error.code ?? undefined,
          });
        }
        throw new Error("Couldn't search.");
      }
    },
    enabled: query.length > 0,
    retry: false,
    staleTime: 0,
  });
}

/** A queue entry is the same cancellation target in Recovery, history and Workspace blockers. */
const queueEntry = (t: SchedulerAdmissionTarget) => ['scheduler', t.workspaceId, t.queueEntryId];
export const cancelScheduledWork = defineForm<
  SchedulerAdmissionTarget & { scheduleId?: string },
  Record<string, never>,
  null
>()({
  id: 'cancel-admission',
  labels: {},
  operation: 'scheduler.cancel',
  identity: queueEntry,
  things: (t) => [queueEntry(t)],
  home: (t) => changeKey('scheduler', t.workspaceId),
  reference: (t) => t.queueEntryId,
  words: 'the scheduled work was cancelled',
  refusal: "Couldn't cancel the scheduled work.",
  input: ({ workspaceId, queueEntryId }) => ({ workspaceId, queueEntryId }),
  refresh: async (cache, { workspaceId, scheduleId }) => {
    const admissions = operationsKeys.admissions(workspaceId);
    // Only the view that supplied the entry can establish the result. The other
    // view may never have been visited and must not stand in for that read.
    if (scheduleId) {
      void cache.invalidateQueries({ queryKey: admissions, exact: true });
      return readProjection(cache, automationKeys.history(workspaceId, scheduleId));
    }
    void cache.invalidateQueries({ queryKey: [...automationKeys.list(workspaceId), 'history'] });
    return readProjection(cache, admissions, 'manual');
  },
});
export const cancelledWithoutListAccess =
  'The scheduled work was cancelled. Check your access to the scheduler list.';

export function scheduledState(status: string) {
  return 'The scheduled work is ' + status + ' now.';
}

type Release = Pick<RecoveryWorkerRow, 'workspaceId' | 'checkpointId' | 'threadId' | 'turnId'>;
const checkpoint = (r: Release) => [
  'checkpoint',
  r.workspaceId,
  r.threadId,
  r.turnId,
  r.checkpointId,
];
export const releaseCheckpoint = defineForm<Release, Record<string, never>, null>()({
  id: 'release-checkpoint',
  operation: 'recovery.checkpoint-retry',
  labels: {},
  identity: checkpoint,
  things: (r) => [checkpoint(r)],
  home: (r) => changeKey('checkpoint', r.workspaceId),
  reference: (r) => r.checkpointId,
  words: (r) => `checkpoint ${r.checkpointId} was released`,
  refusal: "Couldn't release the checkpoint.",
  input: ({ workspaceId, threadId, turnId }) => ({ workspaceId, threadId, turnId }),
  refresh: (cache, t) => readProjection(cache, operationsKeys.workers(t.workspaceId), 'manual'),
});

export async function refetchExact(queryClient: QueryClient, queryKey: readonly unknown[]) {
  return readProjection(queryClient, queryKey, 'manual').then(
    () => true,
    () => false
  );
}
