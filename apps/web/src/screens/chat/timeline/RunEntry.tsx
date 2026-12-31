import type { ThreadDashboardResponse } from '@openkit/app-api-schemas';
import { Fragment, type ReactNode, type Ref, useState } from 'react';
import { useOptionalCoreClient } from '../../../app/core-client';
import { ActionButton, Icon } from '../../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../../primitives/inline-output';
import { type ThreadItem, useThreadDashboard } from '../data';
import { ItemView, MessageText } from '../ItemView';
import { fillCopy, timelineCopy } from './copy';
import {
  type ClosedFold,
  closedDecisionFold,
  closedDecisionLine,
  isStepItem,
  plainActorName,
  type RequestLifecycle,
  runFilesLabel,
  stepsFoldLabel,
  voiceClass,
} from './present';
import { itemVoice } from './registry';
import type { TimelineEntry, TimelineTurn } from './source';
import { TurnChangesPanel } from './TurnChangesPanel';
import { PlanSegments } from './tb7';
import { durationDateTime, formatDuration } from './time';
import { type NarrativePreview, offersOpenAllSteps } from './window';

/** A retained preview stays at its reading position when the full body arrives. */
export function PreviewText({
  preview,
  inInspector,
  onShowFullText,
}: {
  preview: NarrativePreview;
  inInspector?: boolean;
  onShowFullText?: (preview: NarrativePreview) => void;
}) {
  return (
    <div
      id={inInspector ? undefined : `timeline-item-${preview.id}`}
      className="ok-prose"
      data-preview={preview.id}
      tabIndex={-1}
    >
      {preview.field === 'json' && !inInspector ? (
        <p>{timelineCopy[preview.type]}</p>
      ) : (
        capInlineOutput(
          utf8ByteLength(preview.text),
          preview.type === 'user-message' ? (
            <MessageText text={preview.text} />
          ) : (
            <p className="whitespace-pre-wrap">{preview.text}</p>
          )
        )
      )}
      {preview.loadFailed ? <p role="alert">Couldn’t load the full text.</p> : null}
      {onShowFullText && !preview.loading ? (
        <ActionButton isQuiet size="sm" onPress={() => onShowFullText(preview)}>
          {timelineCopy.showFullText}
        </ActionButton>
      ) : null}
    </div>
  );
}

function planMark(status: string): string {
  if (status === 'completed') return '✓';
  if (status === 'in_progress') return '●';
  if (status === 'blocked') return '?';
  return '○';
}

type AdmittedRequest = NonNullable<ThreadDashboardResponse['pendingRequests']>[number];

function workspaceOf(
  items: readonly ThreadItem[]
): { workspaceId: string; threadId: string } | null {
  for (const item of items) {
    const owner = item.owner;
    if (owner?.kind === 'workspace' && item.threadId) {
      return { workspaceId: owner.workspaceId, threadId: item.threadId };
    }
  }
  return null;
}

function lifecycleOf(row: AdmittedRequest | undefined): RequestLifecycle | null {
  if (!row) return null;
  return {
    state: row.state,
    resolution: row.resolution,
    ending: row.ending,
    disposition: row.disposition,
  };
}

function deciderName(
  actor: { kind: string; id: string } | undefined,
  viewerUserId: string | null,
  names: ReadonlyMap<string, string>
): string {
  if (!actor) return timelineCopy.someone;
  if (actor.kind === 'system') return timelineCopy.policyActor;
  if (actor.kind === 'user' && viewerUserId && actor.id === viewerUserId) return 'You';
  const recorded = names.get(`${actor.kind}:${actor.id}`);
  return plainActorName(recorded, actor.kind === 'user' ? 'person' : 'worker');
}

function actorOf(item: ThreadItem | undefined): { kind: string; id: string } | undefined {
  if (!item) return undefined;
  if (
    item.type === 'approval-decision' ||
    item.type === 'user-input-response' ||
    item.type === 'user-message'
  ) {
    return item.actor;
  }
  return undefined;
}

function requestItemId(item: ThreadItem): string | null {
  if (item.type === 'approval-request' || item.type === 'approval-decision') {
    return item.approvalRequestId;
  }
  if (item.type === 'user-input-request' || item.type === 'user-input-response') {
    return item.userInputRequestId;
  }
  return null;
}

function ClosedDecisionFold({
  line,
  members,
  renderMember,
}: {
  line: string;
  members: readonly ThreadItem[];
  renderMember: (item: ThreadItem) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-fold-depth="1" data-decision-fold="closed">
      <ActionButton
        isQuiet
        size="sm"
        aria-expanded={open}
        onPress={() => setOpen((value) => !value)}
      >
        {line}
      </ActionButton>
      {open
        ? members.map((item) => (
            <div key={item.id} data-fold-depth="2" data-decision-member={item.id}>
              {renderMember(item)}
            </div>
          ))
        : null}
    </div>
  );
}

function RunEntryBody({
  entry,
  items,
  turn,
  expanded,
  triggerName,
  liveActivity,
  steps,
  problem,
  durationMs,
  hiddenIds,
  renderItem,
  inspectRef,
  inspected,
  onInspect,
  stepsInSheet,
  onOpenSteps,
  onStepsToggle,
  onOpenAllSteps,
  stepsSheetOpen,
  previews,
  onShowFullText,
  requests,
  viewerUserId,
  names,
  workspaceId = null,
  threadId = null,
}: {
  entry: TimelineEntry;
  items: readonly ThreadItem[];
  /** Admitted Workspace and Thread. Item owners are only a fallback. */
  workspaceId?: string | null;
  threadId?: string | null;
  turn?: TimelineTurn;
  expanded: boolean;
  triggerName?: string;
  liveActivity?: string;
  steps?: ReactNode;
  problem?: string | null;
  durationMs: number | null;
  hiddenIds: ReadonlySet<string>;
  renderItem: (item: ThreadItem, voiceClassName: string, details?: ReactNode) => ReactNode;
  inspectRef?: Ref<HTMLButtonElement>;
  inspected: boolean;
  onInspect: () => void;
  /** Phone opens steps in a sheet instead of in the run. */
  stepsInSheet?: boolean;
  onOpenSteps?: () => void;
  /** Records the run fold in history. The parent keeps one expanded run. */
  onStepsToggle?: (open: boolean) => void;
  onOpenAllSteps?: () => void;
  stepsSheetOpen?: boolean;
  /** Previews in read order. They stay at the Item they follow, including when not truncated. */
  previews?: readonly NarrativePreview[];
  onShowFullText?: (preview: NarrativePreview) => void;
  requests: readonly AdmittedRequest[] | undefined;
  viewerUserId: string | null;
  names: ReadonlyMap<string, string>;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [showEarlierPlans, setShowEarlierPlans] = useState(false);
  const plans = items.filter((item) => item.type === 'plan');
  const latestPlan = plans.at(-1);
  const earlierPlans = plans.slice(0, -1);
  const stepsOpen = stepsInSheet ? Boolean(stepsSheetOpen) : expanded || localOpen;
  const showChecklist = stepsOpen || entry.long;
  const partial = entry.stats.partial;
  const count = entry.stats.stepCount;
  const hasSteps = partial || count > 0;
  const duration = durationMs == null ? null : formatDuration(durationMs);
  const activity =
    liveActivity ??
    (partial ? (
      timelineCopy.partialWork
    ) : duration && durationMs != null ? (
      <>
        Worked for <time dateTime={durationDateTime(durationMs)}>{duration}</time>
      </>
    ) : null);
  function requestFor(item: ThreadItem): RequestLifecycle | null {
    const id = requestItemId(item);
    if (!id) return null;
    return lifecycleOf(requests?.find((row) => row.requestId === id));
  }

  function decisionFor(item: ThreadItem): ThreadItem | undefined {
    if (item.type === 'approval-request') {
      return items.find(
        (candidate) =>
          candidate.type === 'approval-decision' &&
          candidate.approvalRequestId === item.approvalRequestId
      );
    }
    if (item.type === 'user-input-request') {
      return items.find(
        (candidate) =>
          candidate.type === 'user-input-response' &&
          candidate.userInputRequestId === item.userInputRequestId
      );
    }
    return undefined;
  }

  function foldFor(item: ThreadItem): ClosedFold {
    if (item.type === 'approval-request') {
      const decision = decisionFor(item);
      return closedDecisionFold({
        decision: decision?.type === 'approval-decision' ? decision.decision : null,
        request: requestFor(item),
      });
    }
    if (item.type === 'user-input-request') {
      return closedDecisionFold({
        decision: decisionFor(item) ? 'answered' : null,
        request: requestFor(item),
      });
    }
    return { fold: false };
  }

  function foldedIntoRequest(item: ThreadItem): boolean {
    const request = items.find((candidate) => {
      if (item.type === 'approval-decision' && candidate.type === 'approval-request') {
        return candidate.approvalRequestId === item.approvalRequestId;
      }
      if (item.type === 'user-input-response' && candidate.type === 'user-input-request') {
        return candidate.userInputRequestId === item.userInputRequestId;
      }
      return false;
    });
    return request ? foldFor(request).fold : false;
  }

  function renderMember(item: ThreadItem): ReactNode {
    const rendered = renderItem(item, voiceClass(itemVoice[item.type]));
    if (rendered) return rendered;
    return (
      <ItemView
        item={item}
        readOnly
        viewerUserId={viewerUserId ?? undefined}
        participantNames={names}
        authorName={deciderName(actorOf(item), viewerUserId, names)}
      />
    );
  }

  function row(item: ThreadItem): ReactNode {
    if (hiddenIds.has(item.id) || isStepItem(item)) return null;
    if (item.type === 'plan') return null;
    if (
      item.type === 'status' &&
      !item.knowledgeMaintenanceResult &&
      !item.goalEntry &&
      (item.title === 'Worker Turn accepted' ||
        item.title === 'Worker Turn failed' ||
        item.title === 'Worker Turn interrupted')
    )
      return null;
    if (foldedIntoRequest(item)) return null;
    const fold = foldFor(item);
    if (fold.fold) {
      const partner = decisionFor(item);
      const members = partner ? [item, partner] : [item];
      const line =
        fold.kind === 'closed'
          ? timelineCopy.closedWithoutDecision
          : closedDecisionLine(
              deciderName(actorOf(partner), viewerUserId, names),
              fold.kind,
              fold.result
            );
      return (
        <ClosedDecisionFold
          key={item.id}
          line={line}
          members={members}
          renderMember={renderMember}
        />
      );
    }
    const voice = itemVoice[item.type];
    const className = voiceClass(voice);
    return (
      <div
        key={item.id}
        id={`timeline-item-${item.id}`}
        tabIndex={-1}
        data-voice={voice}
        data-invariant={
          voice === 'human' || voice === 'decision' || voice === 'output' || item.type === 'status'
            ? 'true'
            : undefined
        }
        className={voice === 'decision' ? 'min-w-0' : className}
      >
        {voice === 'output' && (
          <span className="ok-generated-chip">{timelineCopy.generatedChip}</span>
        )}
        {renderItem(item, className, item === answer ? details : undefined)}
      </div>
    );
  }

  const factsScope = workspaceId && threadId ? { workspaceId, threadId } : workspaceOf(items);
  const plan = (
    <>
      {showChecklist && latestPlan?.type === 'plan' ? (
        <ul data-voice="claim" className="ok-voice-claim ok-prose" aria-label={timelineCopy.plan}>
          {latestPlan.steps.map((step) => (
            <li key={step.id}>
              {planMark(step.status)} {step.title}
            </li>
          ))}
        </ul>
      ) : latestPlan ? (
        <p data-voice="claim" className="ok-voice-claim ok-meta">
          {timelineCopy.plan}
        </p>
      ) : null}
      <PlanSegments
        recorded={entry.planSegments}
        admittedRun={entry.admittedRun ?? null}
        workspaceId={factsScope?.workspaceId ?? null}
        threadId={factsScope?.threadId ?? null}
      />
      {earlierPlans.length > 0 ? (
        <div data-fold-depth="1">
          <ActionButton
            isQuiet
            size="sm"
            aria-expanded={showEarlierPlans}
            onPress={() => setShowEarlierPlans((open) => !open)}
          >
            {fillCopy(timelineCopy.earlierPlans, { count: earlierPlans.length })}
          </ActionButton>
          {showEarlierPlans ? (
            <ul data-fold-depth="2">
              {earlierPlans.map((plan) => (
                <li key={plan.id} className="ok-meta">
                  {plan.title}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );
  const details = (
    <ActionButton ref={inspectRef} isQuiet size="sm" aria-expanded={inspected} onPress={onInspect}>
      {problem ? timelineCopy.seeDetails : timelineCopy.inspectRun}
    </ActionButton>
  );
  const answer =
    !hasSteps && !liveActivity && !problem
      ? items.find((item) => item.type === 'assistant-message' && !hiddenIds.has(item.id))
      : undefined;
  const work = (
    <>
      <div
        data-fold-depth="1"
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden"
      >
        {hasSteps ? (
          <>
            <ActionButton
              isQuiet
              size="sm"
              className="ps-0 max-w-full"
              data-fold-control="true"
              aria-expanded={stepsOpen}
              onPress={() => {
                if (stepsInSheet) {
                  onOpenSteps?.();
                  return;
                }
                if (onStepsToggle) onStepsToggle(!stepsOpen);
                else setLocalOpen(!stepsOpen);
              }}
            >
              <Icon name={stepsOpen ? 'chevron-down' : 'chevron-right'} size="sm" />
              <span className="min-w-0 truncate">
                {activity}
                {activity && !partial ? ' · ' : null}
                {partial ? null : stepsFoldLabel(count, entry.stats.failedStepCount)}
              </span>
            </ActionButton>
            {!stepsInSheet && !partial && offersOpenAllSteps(count) ? (
              <ActionButton isQuiet size="sm" onPress={onOpenAllSteps}>
                {timelineCopy.openAllSteps}
              </ActionButton>
            ) : null}
          </>
        ) : liveActivity ? (
          <span className="ok-meta" role="status">
            {liveActivity}
          </span>
        ) : null}
        {factsScope && (entry.stats.fileCount > 0 || (entry.stats.collectedFileCount ?? 0) > 0) ? (
          <ActionButton
            isQuiet
            size="sm"
            aria-expanded={changesOpen}
            onPress={() => setChangesOpen((open) => !open)}
          >
            {runFilesLabel(entry.stats)}
          </ActionButton>
        ) : null}
        {!problem && !answer ? details : null}
      </div>
      {stepsOpen && !stepsInSheet ? steps : null}
      {factsScope && changesOpen ? (
        <TurnChangesPanel
          workspaceId={factsScope.workspaceId}
          threadId={factsScope.threadId}
          turnId={entry.turnId}
          hideWhenEmpty={false}
        />
      ) : null}
      {plan}
    </>
  );
  const narrativePreviews = previews?.filter((preview) => preview.placement === 'narrative') ?? [];
  const narrative = [
    ...narrativePreviews.filter((preview) => !preview.afterItemId),
    ...items.flatMap((item) => [
      item,
      ...narrativePreviews.filter((preview) => preview.afterItemId === item.id),
    ]),
  ];
  const request = narrative.find((item) => item.type === 'user-message');
  return (
    <article data-voice="fact" data-entry="run" className="ok-run flex min-w-0 flex-col gap-2">
      {!request && triggerName ? <p className="ok-meta">{triggerName}</p> : null}
      {!request ? work : null}
      {narrative.map((item) => (
        <Fragment key={item.id}>
          {'afterItemId' in item ? (
            <PreviewText preview={item} onShowFullText={onShowFullText} />
          ) : (
            row(item)
          )}
          {item === request ? work : null}
        </Fragment>
      ))}
      {problem ? (
        <div className="flex flex-wrap items-center gap-1 text-sm">
          <span role="alert" data-voice="fact" data-invariant="true">
            {problem}
          </span>
          {details}
        </div>
      ) : entry.outcome && entry.status !== 'failed' && turn?.status !== 'failed' ? (
        <p data-voice="fact" data-invariant="true" className="ok-voice-fact ok-outcome">
          {entry.outcome.text}
        </p>
      ) : null}
    </article>
  );
}

function AdmittedRequests({
  workspaceId,
  threadId,
  children,
}: {
  workspaceId: string;
  threadId: string;
  children: (lifecycle: {
    requests: readonly AdmittedRequest[] | undefined;
    viewerUserId: string | null;
    names: ReadonlyMap<string, string>;
  }) => ReactNode;
}) {
  const dashboard = useThreadDashboard(workspaceId, threadId, false);
  const names = new Map(
    (dashboard.data?.participants ?? []).map((participant) => [
      `${participant.kind}:${participant.id}`,
      participant.displayName,
    ])
  );
  return children({
    requests: dashboard.data?.pendingRequests,
    viewerUserId: dashboard.data?.viewerUserId ?? null,
    names,
  });
}

export function RunEntry(
  props: Omit<Parameters<typeof RunEntryBody>[0], 'requests' | 'viewerUserId' | 'names'>
) {
  const client = useOptionalCoreClient();
  const scope = workspaceOf(props.items);
  if (!client || !scope) {
    return <RunEntryBody {...props} requests={undefined} viewerUserId={null} names={new Map()} />;
  }
  return (
    <AdmittedRequests workspaceId={scope.workspaceId} threadId={scope.threadId}>
      {(lifecycle) => <RunEntryBody {...props} {...lifecycle} />}
    </AdmittedRequests>
  );
}
