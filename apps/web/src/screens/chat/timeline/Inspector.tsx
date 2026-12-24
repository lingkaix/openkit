import type { TimelineRunEntry } from '@openkit/app-api-schemas';
import type { TurnErrorPresentation } from '@openkit/protocol';
import { Fragment, type ReactNode, type Ref } from 'react';
import { Link } from 'react-router-dom';
import { ActionButton, Icon } from '../../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../../primitives/inline-output';
import type { ThreadItem } from '../data';
import { ItemView } from '../ItemView';
import { timelineCopy } from './copy';
import { RunEnvironment } from './environment';
import { OwnerRunError } from './owner-error';
import { isStepItem } from './present';
import { ReportedActivityView } from './reported-activity';
import { auditUsageHref } from './resolve';
import { captureCopy, coverageCopy, omittedActivityCopy } from './source';
import { TurnChangesPanel } from './TurnChangesPanel';

function scopeOf(items: readonly ThreadItem[]): { workspaceId: string; threadId: string } | null {
  for (const item of items) {
    const owner = item.owner;
    if (owner?.kind === 'workspace' && item.threadId) {
      return { workspaceId: owner.workspaceId, threadId: item.threadId };
    }
  }
  return null;
}

/** Worker-reported activity as today's dashboard returns it. */
export interface ReportedActivity {
  contentCapture: string;
  coverage: string;
  omittedEntryCount: number;
  entries: {
    sequence: number;
    observedAt: string;
    kind: 'child-started' | 'progress' | 'result' | 'failure';
    label?: string;
    text?: string;
    textTruncated: boolean;
  }[];
}

/**
 * One run's identifiers, raw outputs, audit link, and worker-reported markers.
 * Desktop uses the side slot. Phone uses the same panel as a sheet.
 */
export function Inspector({
  turnId,
  items,
  activity,
  interrupted,
  onClose,
  panelRef,
  sheet,
  expanded,
  onExpand,
  usage = null,
  fallback = null,
  presentation = null,
  skillSupply = undefined,
  runActivity,
  workspaceId = null,
  threadId = null,
}: {
  turnId: string;
  usage?: TimelineRunEntry['usage'];
  fallback?: TimelineRunEntry['fallback'];
  /** Server owner error for this run. Absent reads render nothing here. */
  presentation?: TurnErrorPresentation | null;
  /**
   * Exact Skill supply read from this run's admitted AEP snapshot. Undefined means no exact
   * snapshot detail is available; null means the read did not carry a valid supply shape.
   */
  skillSupply?: readonly { id: string; digest: string; selectionSource: string | null }[] | null;
  items: readonly ThreadItem[];
  activity?: ReportedActivity | null;
  /**
   * Reported activity from the exact displayed timeline run.
   * Omitted when this inspector has no admitted run, so the dashboard activity remains.
   * Null means that run omitted the field or returned null.
   */
  runActivity?: TimelineRunEntry['reportedActivity'] | null;
  /** Today's read has no interrupt actor, so an interrupted run says so here. */
  interrupted?: boolean;
  onClose: () => void;
  panelRef?: Ref<HTMLElement>;
  /** Phone sheet at 60% of the viewport, expandable. Desktop keeps the side slot. */
  sheet?: boolean;
  expanded?: boolean;
  onExpand?: () => void;
  /** Admitted Workspace and Thread. Item owners are only a fallback. */
  workspaceId?: string | null;
  threadId?: string | null;
}) {
  const scope = workspaceId && threadId ? { workspaceId, threadId } : scopeOf(items);
  return (
    <aside
      ref={panelRef}
      aria-label={timelineCopy.inspectorLabel}
      data-surface="inspector"
      data-sheet={sheet ? 'partial' : undefined}
      data-expanded={sheet ? (expanded ? 'true' : 'false') : undefined}
      tabIndex={-1}
      role={sheet ? 'dialog' : undefined}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        if (!sheet && event.target instanceof Element && event.target.closest('[role="dialog"]'))
          return;
        event.preventDefault();
        onClose();
      }}
      className={
        sheet
          ? `fixed inset-x-0 bottom-0 z-40 flex flex-col overflow-y-auto rounded-t-ok-xl border border-separator bg-layer-1 p-3 shadow-ok-modal outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus ${expanded ? 'top-0 h-full' : 'h-[60vh]'}`
          : 'absolute inset-y-0 right-0 z-10 flex w-full shrink-0 flex-col overflow-y-auto border-l border-separator bg-layer-1 p-3 shadow-ok-menu outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus @min-[47rem]/thread:static @min-[47rem]/thread:w-60 @min-[47rem]/thread:shadow-none'
      }
    >
      {sheet ? (
        <button
          type="button"
          className="flex h-control-md w-full items-center justify-center"
          aria-label={expanded ? timelineCopy.collapseSheet : timelineCopy.expandSheet}
          onClick={onExpand}
        >
          <span className="h-1 w-10 rounded-full bg-border" aria-hidden="true" />
        </button>
      ) : (
        <div
          className="mx-auto mt-1 h-1 w-10 shrink-0 rounded-full bg-border @min-[47rem]/thread:hidden"
          aria-hidden="true"
        />
      )}
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-fg">{timelineCopy.inspectorLabel}</h2>
        <ActionButton
          size="sm"
          isQuiet
          aria-label={timelineCopy.closeInspector}
          className="shrink-0"
          onPress={onClose}
        >
          <Icon name="close" />
        </ActionButton>
      </div>
      {sheet ? (
        <RunEnvironment
          usage={usage}
          fallback={fallback}
          turnId={turnId}
          workspaceId={scope?.workspaceId ?? null}
          threadId={scope?.threadId ?? null}
        />
      ) : null}
      {presentation ? <OwnerRunError presentation={presentation} /> : null}
      {scope ? (
        <TurnChangesPanel
          workspaceId={scope.workspaceId}
          threadId={scope.threadId}
          turnId={turnId}
          hideWhenEmpty
        />
      ) : null}
      {skillSupply !== undefined ? (
        <section className="mt-3" aria-label={timelineCopy.skillsSupplied}>
          <h3 className="text-xs font-bold text-fg">{timelineCopy.skillsSupplied}</h3>
          <p className="mt-1 text-xs text-fg-muted">{timelineCopy.skillsSupplyExact}</p>
          {skillSupply === null ? (
            <p className="mt-2 text-xs text-fg-muted">{timelineCopy.skillLineageUnavailable}</p>
          ) : skillSupply.length === 0 ? (
            <p className="mt-2 text-xs text-fg-muted">{timelineCopy.noSkillsSupplied}</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2">
              {skillSupply.map((skill) => (
                <li key={`${skill.id}:${skill.digest}`}>
                  <p className="break-all text-sm text-fg">{skill.id}</p>
                  <p className="break-all text-xs text-fg-muted">{skill.digest}</p>
                  <p className="text-xs text-fg-muted">
                    {skill.selectionSource
                      ? `${timelineCopy.selectionSourcePrefix}${skill.selectionSource}`
                      : timelineCopy.selectionSourceNotRecorded}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
      <section className="mt-3" aria-label={timelineCopy.identifiersHeading}>
        <h3 className="text-xs font-bold text-fg">{timelineCopy.identifiersHeading}</h3>
        <p className="mt-1 break-all text-xs text-fg-muted">{turnId}</p>
        <ul className="mt-2 flex flex-col gap-1">
          {items.map((item) => (
            <li key={item.id} className="break-all text-xs text-fg-muted">
              {item.id}
              {recordedActorId(item) ? (
                <span className="mt-0.5 block">{recordedActorId(item)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <section className="mt-4" aria-label={timelineCopy.rawOutputs}>
        <h3 className="text-xs font-bold text-fg">{timelineCopy.rawOutputs}</h3>
        <div className="mt-2 flex flex-col gap-3">
          {items
            .filter((item) => isStepItem(item))
            .map((item) => (
              <ItemView key={item.id} item={item} />
            ))}
          {artifactCards(items).map((item) => (
            <ItemView key={item.id} item={item} />
          ))}
          {items.map((item) => (
            <Fragment key={item.id}>{rawOutput(item)}</Fragment>
          ))}
        </div>
      </section>
      <p className="mt-4 text-sm">
        <Link to={auditUsageHref({ turnId })} className="text-accent-content underline">
          {timelineCopy.auditRecords}
        </Link>
      </p>
      {runActivity !== undefined ? (
        <ReportedActivityView activity={runActivity} />
      ) : activity ? (
        <section aria-label="Runtime activity" aria-live="polite" className="mt-4 text-sm">
          <h3 className="font-bold text-fg">Runtime activity</h3>
          {activity.entries.length > 0 ? (
            <p className="mt-1 text-fg-muted">{timelineCopy.reportedByWorker}</p>
          ) : null}
          <p className="mt-1 text-fg-muted">{coverageCopy(activity.coverage)}</p>
          <p className="mt-1 text-fg-muted">{captureCopy(activity.contentCapture)}</p>
          {activity.omittedEntryCount > 0 ? (
            <p className="mt-1 text-fg-muted">{omittedActivityCopy(activity.omittedEntryCount)}</p>
          ) : null}
          {activity.entries.length > 0 ? (
            <ol className="mt-3 flex flex-col gap-3">
              {activity.entries.map((entry) => (
                <li key={entry.sequence}>
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className="font-medium text-fg">
                      {entry.label ??
                        {
                          'child-started': timelineCopy.childStarted,
                          progress: timelineCopy.reportedProgress,
                          result: timelineCopy.reportedResult,
                          failure: timelineCopy.reportedFailure,
                        }[entry.kind]}
                    </span>
                    <time dateTime={entry.observedAt} className="text-xs text-fg-muted">
                      {new Date(entry.observedAt).toLocaleTimeString()}
                    </time>
                  </div>
                  {entry.text !== undefined ? (
                    <p className="mt-1 whitespace-pre-wrap break-words text-fg">{entry.text}</p>
                  ) : null}
                  {entry.textTruncated ? (
                    <p className="mt-1 text-xs text-fg-muted">{timelineCopy.textShortened}</p>
                  ) : null}
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      ) : null}
      {interrupted ? (
        <p className="mt-4 text-xs text-fg-muted">{timelineCopy.actorNotRecorded}</p>
      ) : null}
    </aside>
  );
}

function recordedActorId(item: ThreadItem): string | null {
  if (!('actor' in item) || item.actor == null || typeof item.actor !== 'object') return null;
  return 'id' in item.actor && typeof item.actor.id === 'string' ? item.actor.id : null;
}

function artifactCards(items: readonly ThreadItem[]): ThreadItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (item.type !== 'artifact-reference') return false;
    const identity = `${item.artifactId}:${item.artifactVersion}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function rawPre(key: string, text: string): ReactNode {
  return capInlineOutput(
    utf8ByteLength(text),
    <pre key={key} className="whitespace-pre-wrap break-words text-xs text-fg">
      {text}
    </pre>
  );
}

function rawOutput(item: ThreadItem): ReactNode {
  if (item.type === 'user-message') return rawPre(item.id, item.text);
  if (item.type === 'tool-call' && (item.result || item.error)) {
    return rawPre(item.id, item.error ?? item.result ?? '');
  }
  if (item.type === 'command-execution' && item.output) return rawPre(item.id, item.output);
  if (item.type === 'status') {
    return (
      <p key={item.id} className="text-xs text-fg">
        {capInlineOutput(utf8ByteLength(item.title), item.title)}
        {item.summary ? (
          <>
            {' — '}
            {capInlineOutput(utf8ByteLength(item.summary), item.summary)}
          </>
        ) : null}
      </p>
    );
  }
  return null;
}
