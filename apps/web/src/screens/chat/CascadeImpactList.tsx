import type {
  CascadeAction,
  CascadeAffectedSummary,
  CascadePreviewRequest,
  CascadePreviewResponse,
} from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useOptionalCoreClient } from '../../app/core-client';
import { Badge, InlineAlert } from '../../primitives';

/** Returns whether this client instance exposes the live cascade preview operation. */
export function hasCascadePreviewSupport(client: CoreClient | null): boolean {
  return typeof client?.operations?.['work.cascade-preview'] === 'function';
}

/** Loads the caller-visible blast radius for a cascading stop, cancel, archive, or delete. */
export function useCascadePreview(request: CascadePreviewRequest | null, enabled: boolean) {
  const client = useOptionalCoreClient();
  const canCall = hasCascadePreviewSupport(client);
  return useQuery({
    queryKey: [
      'cascade-preview',
      request?.workspaceId ?? '',
      request?.action ?? '',
      request?.threadId ?? '',
      request?.goalId ?? '',
      request?.cardId ?? '',
      request?.turnId ?? '',
    ] as const,
    enabled: Boolean(enabled && canCall && request?.workspaceId),
    retry: false,
    queryFn:
      canCall && request && client
        ? () => client.operations['work.cascade-preview'](request)
        : skipToken,
  });
}

function SectionList({
  heading,
  items,
}: {
  heading: string;
  items: readonly { key: string; label: string; badge?: string; running?: boolean }[];
}) {
  if (items.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-xs font-bold text-fg-muted">{heading}</p>
      <ul className="flex min-w-0 flex-col gap-1">
        {items.map((item) => (
          <li
            key={item.key}
            className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 text-xs text-fg"
          >
            <span className="min-w-0 break-words">{item.label}</span>
            <span className="flex shrink-0 items-center gap-1">
              {item.badge ? <Badge tone="neutral">{item.badge}</Badge> : null}
              {item.running ? <Badge tone="negative">Running</Badge> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Displays every caller-visible object that will be affected before confirming a cascading action. */
export function CascadeImpactList({
  preview,
  isLoading,
  isError,
  onRetry,
  action,
}: {
  preview?: CascadePreviewResponse;
  isLoading: boolean;
  isError: boolean;
  onRetry?: () => void;
  action: CascadeAction;
}) {
  if (isLoading) {
    return (
      <p className="text-xs text-fg-muted" role="status">
        Checking affected work…
      </p>
    );
  }
  if (isError) {
    return <InlineAlert message="Couldn't load the list of affected work." onRetry={onRetry} />;
  }
  if (!preview) return null;

  const affected: CascadeAffectedSummary = preview.affected;
  const hasHiddenWork = Boolean(affected.hiddenWorkNotice);

  if (affected.totalAffectedCount === 0 && !hasHiddenWork) {
    return (
      <p className="text-xs text-fg-muted" data-testid="cascade-impact-empty">
        No active work or waiting requests will be affected.
      </p>
    );
  }

  return (
    <section
      aria-label="Affected work"
      data-testid="cascade-impact-list"
      data-cascade-action={action}
      className="flex min-w-0 flex-col gap-2.5 rounded-ok-md border border-border bg-layer-2 p-3"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-bold text-fg">What this will affect</p>
        {affected.runningCount > 0 ? (
          <Badge tone="negative">
            {affected.runningCount} running {affected.runningCount === 1 ? 'item' : 'items'}
          </Badge>
        ) : affected.hasRunningDescendants ? (
          <Badge tone="negative">Running work</Badge>
        ) : (
          <Badge tone="neutral">{affected.totalAffectedCount} affected</Badge>
        )}
      </div>

      {affected.hasRunningDescendants ? (
        <p className="text-xs text-fg">
          Active work is still running. Confirming stops the running work listed below.
        </p>
      ) : null}

      {affected.hiddenWorkNotice ? (
        <p className="text-xs text-fg-muted" data-testid="cascade-hidden-work-notice">
          {affected.hiddenWorkNotice}
        </p>
      ) : null}

      <SectionList
        heading="Goals"
        items={affected.goals.map((goal) => ({
          key: goal.goalId,
          label: goal.intent,
          running: goal.running,
        }))}
      />
      <SectionList
        heading="Cards"
        items={affected.cards.map((card) => ({
          key: card.cardId,
          label: card.description,
          running: card.running,
        }))}
      />
      <SectionList
        heading="Tasks"
        items={affected.tasks.map((task) => ({
          key: task.taskId,
          label: task.name,
          running: task.running,
        }))}
      />
      <SectionList
        heading="Threads"
        items={affected.threads.map((thread) => ({
          key: thread.threadId,
          label: thread.name,
          badge: thread.status,
          running: thread.running,
        }))}
      />
      <SectionList
        heading="Active workers"
        items={affected.workers.map((worker) => ({
          key: `${worker.role}:${worker.workerId}:${worker.turnId ?? ''}`,
          label: worker.role === 'coordinator' ? 'Coordinator' : worker.workerId,
          badge: worker.role,
          running: worker.running,
        }))}
      />
      <SectionList
        heading="Running turns"
        items={affected.turns.map((turn) => ({
          key: turn.turnId,
          label: turn.agentId ? `Run (${turn.agentId})` : 'Active run',
          badge: turn.status,
          running: turn.running,
        }))}
      />
      <SectionList
        heading="Waiting requests"
        items={affected.pendingRequests.map((req) => ({
          key: req.requestId,
          label: req.label,
          badge: req.kind,
        }))}
      />
    </section>
  );
}
