import type { ThreadDashboardResponse } from '@openkit/app-api-schemas';
import { Fragment, type ReactNode, type Ref, useState } from 'react';
import { useOptionalCoreClient } from '../../../app/core-client';
import { ActionButton, Icon } from '../../../primitives';
import { capInlineOutput, utf8ByteLength } from '../../../primitives/inline-output';
import { type ThreadItem, useThreadDashboard } from '../data';
import { ItemView } from '../ItemView';
import { digestsCarriedWith } from './argument-digest';
import { fillCopy, timelineCopy } from './copy';
import { RunEnvironment } from './environment';
import { resolveRender } from './lens';
import { OwnerRunError } from './owner-error';
import {
  type ClosedFold,
  closedDecisionFold,
  closedDecisionLine,
  formatRunDuration,
  groupSteps,
  isStepItem,
  noteWindow,
  plainActorName,
  type RequestLifecycle,
  runFilesLabel,
  stepsFoldLabel,
  summaryLine,
  voiceClass,
} from './present';
import type { TimelineEntry, TimelineTurn } from './source';
import { TurnChangesPanel } from './TurnChangesPanel';
import { PlanSegments, PolicyBadge } from './tb7';

function recordedPolicy(entry: TimelineEntry, itemId: string) {
  return entry.policies?.find((row) => row.id === itemId)?.policy ?? null;
}

import { durationDateTime } from './time';
import type { LensName } from './types';
import { type NarrativePreview, offersOpenAllSteps } from './window';

/** A retained preview stays at its reading position when the full body arrives. */
export function PreviewText({
  preview,
  onShowFullText,
}: {
  preview: NarrativePreview;
  onShowFullText?: (preview: NarrativePreview) => void;
}) {
  return (
    <div
      id={`timeline-item-${preview.id}`}
      className="ok-prose"
      data-preview={preview.id}
      tabIndex={-1}
    >
      {capInlineOutput(
        utf8ByteLength(preview.text),
        <p className="whitespace-pre-wrap">{preview.text}</p>
      )}
      {preview.loadFailed ? <p role="alert">Couldn’t load the full text.</p> : null}
      {preview.truncated && onShowFullText ? (
        <ActionButton isQuiet size="sm" onPress={() => onShowFullText(preview)}>
          {timelineCopy.showFullText}
        </ActionButton>
      ) : null}
    </div>
  );
}

function SummaryText({ summary, durationMs }: { summary: string; durationMs: number | null }) {
  if (durationMs == null || durationMs < 1000) return summary;
  const label = formatRunDuration(durationMs);
  const index = summary.indexOf(label);
  if (index < 0) return summary;
  return (
    <>
      {summary.slice(0, index)}
      <time dateTime={durationDateTime(durationMs)}>{label}</time>
      {summary.slice(index + label.length)}
    </>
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

/**
 * Dashboard failures are presented by the surrounding Thread, including when it has no items.
 */
function dashboardPresents(turn: TimelineTurn | undefined): boolean {
  const error = turn?.error as { presentation?: unknown } | null | undefined;
  return error?.presentation != null;
}

function RunEntryBody({
  entry,
  items,
  turn,
  lens,
  expanded,
  actorName,
  waiting,
  triggerName,
  omitTrigger,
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
  anchoredItemId,
  runningStatus,
  previews,
  onShowFullText,
  requests,
  viewerUserId,
  names,
  digests,
  workspaceId = null,
  threadId = null,
}: {
  entry: TimelineEntry;
  items: readonly ThreadItem[];
  /** Admitted Workspace and Thread. Item owners are only a fallback. */
  workspaceId?: string | null;
  threadId?: string | null;
  turn?: TimelineTurn;
  lens: LensName;
  expanded: boolean;
  actorName: string;
  waiting?: boolean;
  triggerName?: string;
  omitTrigger: boolean;
  durationMs: number | null;
  hiddenIds: ReadonlySet<string>;
  renderItem: (item: ThreadItem, voiceClassName: string) => ReactNode;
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
  anchoredItemId?: string | null;
  runningStatus?: ReactNode;
  /** Previews in read order. They stay at the Item they follow, including when not truncated. */
  previews?: readonly NarrativePreview[];
  onShowFullText?: (preview: NarrativePreview) => void;
  requests: readonly AdmittedRequest[] | undefined;
  viewerUserId: string | null;
  names: ReadonlyMap<string, string>;
  /** Recorded argument digests from the timeline read. Missing ids stay ungrouped. */
  digests?: ReadonlyMap<string, string | null>;
}) {
  const runLens: LensName = lens === 'full' || expanded ? 'full' : 'work';
  const notes = noteWindow(
    entry.notes.map((note) => note.itemId),
    runLens,
    entry.long
  );
  const foldedNotes = new Set(entry.notes.slice(0, notes.earlierCount).map((note) => note.itemId));
  const firstFoldedNote = items.find((item) => foldedNotes.has(item.id));
  const steps = items.filter((item) => isStepItem(item));
  const groups = groupSteps(steps, digests);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const [showEarlierNotes, setShowEarlierNotes] = useState(false);
  const [localOpen, setLocalOpen] = useState(false);
  const [fullCollapsed, setFullCollapsed] = useState(false);
  const addressedPreview = previews?.find(
    (preview) => preview.placement === 'step' && preview.id === anchoredItemId
  );
  const stepAnchor = addressedPreview?.id ?? steps.find((step) => step.id === anchoredItemId)?.id;
  const [revealedAnchor, setRevealedAnchor] = useState<string>();
  if (stepAnchor !== revealedAnchor) {
    setRevealedAnchor(stepAnchor);
    if (stepAnchor) {
      setFullCollapsed(false);
      const target = addressedPreview?.afterItemId ?? stepAnchor;
      const group = groups.find(
        (group) => group.items.length > 1 && group.items.some((step) => step.id === target)
      );
      if (group) setOpenGroups(new Set(openGroups).add(group.key));
    }
  }
  const stepsOpen = stepsInSheet
    ? Boolean(stepsSheetOpen)
    : lens === 'full'
      ? !fullCollapsed
      : expanded || localOpen;
  const [changesOpen, setChangesOpen] = useState(false);
  const [showEarlierPlans, setShowEarlierPlans] = useState(false);
  const plans = items.filter((item) => item.type === 'plan');
  const latestPlan = plans.at(-1);
  const earlierPlans = plans.slice(0, -1);
  const showChecklist = Boolean(latestPlan) && (runLens === 'full' || entry.long);
  const knowledge = items.filter((item) => item.type === 'knowledge-injection');
  const showKnowledgeRows = runLens === 'full';
  let knowledgeLineShown = false;
  const recordedMessage = entry.header?.copyKey === 'message-recorded';
  const summary = recordedMessage
    ? [!omitTrigger && triggerName, timelineCopy['message-recorded']].filter(Boolean).join(' · ')
    : summaryLine({
        actor: actorName,
        running: (turn?.status ?? entry.status) === 'running',
        status: waiting ? undefined : (turn?.status ?? entry.status),
        durationMs,
        stats: entry.stats,
      });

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
    const decision = resolveRender(
      item.type === 'assistant-message' ? 'assistant-message' : item.type,
      runLens
    );
    const rendered = renderItem(item, voiceClass(decision.voice));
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
    if (foldedNotes.has(item.id) && !showEarlierNotes) return null;
    if (item.type === 'knowledge-injection' && !showKnowledgeRows) {
      if (knowledgeLineShown) return null;
      knowledgeLineShown = true;
      return (
        <p key="sources" data-voice="fact" className="ok-voice-fact ok-meta">
          {fillCopy(timelineCopy.usedSources, { count: knowledge.length })}
        </p>
      );
    }
    const decision = resolveRender(
      item.type === 'assistant-message' ? 'assistant-message' : item.type,
      runLens
    );
    const className = voiceClass(decision.voice);
    return (
      <div
        key={item.id}
        id={`timeline-item-${item.id}`}
        tabIndex={-1}
        data-voice={decision.voice}
        data-disclosure={decision.disclosure}
        data-invariant={
          decision.voice === 'human' ||
          decision.voice === 'decision' ||
          decision.voice === 'output' ||
          item.type === 'status'
            ? 'true'
            : undefined
        }
        className={decision.voice === 'decision' ? 'min-w-0' : className}
      >
        {(decision.voice === 'output' || decision.voice === 'derived') && (
          <span className="ok-generated-chip">{timelineCopy.generatedChip}</span>
        )}
        {renderItem(item, className)}
      </div>
    );
  }

  function stepPreviews(afterItemId: string | null) {
    return (previews ?? [])
      .filter((preview) => preview.placement === 'step' && preview.afterItemId === afterItemId)
      .map((preview) => (
        <PreviewText key={preview.id} preview={preview} onShowFullText={onShowFullText} />
      ));
  }

  const factsScope = workspaceId && threadId ? { workspaceId, threadId } : workspaceOf(items);
  const plan = (
    <>
      {turn?.status === 'pending' && runLens !== 'full' ? (
        <RunEnvironment
          turnId={entry.turnId}
          workspaceId={factsScope?.workspaceId ?? null}
          threadId={factsScope?.threadId ?? null}
          facts="wait"
        />
      ) : null}
      {runningStatus}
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
  const leadingSteps = stepPreviews(null);
  const hasSteps = steps.length > 0 || entry.stats.stepCount > 0 || leadingSteps.length > 0;
  const work = (
    <>
      <div data-fold-depth="1" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {hasSteps ? (
          <>
            <ActionButton
              isQuiet
              size="sm"
              data-fold-control="true"
              aria-expanded={stepsOpen}
              onPress={() => {
                if (stepsInSheet) {
                  onOpenSteps?.();
                  return;
                }
                if (lens === 'full') setFullCollapsed(stepsOpen);
                else if (onStepsToggle) onStepsToggle(!stepsOpen);
                else setLocalOpen(!stepsOpen);
              }}
            >
              <Icon name={stepsOpen ? 'chevron-down' : 'chevron-right'} size="sm" />
              {stepsFoldLabel(entry.stats.stepCount, entry.stats.failedStepCount)}
            </ActionButton>
            {offersOpenAllSteps(entry.stats.stepCount) ? (
              <ActionButton isQuiet size="sm" onPress={onOpenAllSteps}>
                {timelineCopy.openAllSteps}
              </ActionButton>
            ) : null}
          </>
        ) : null}
        {turn || entry.status ? (
          <p data-voice="fact" className="ok-voice-fact ok-meta min-w-0">
            <SummaryText summary={summary} durationMs={recordedMessage ? null : durationMs} />
            <span className="sr-only"> {timelineCopy.countedFromRecords}</span>
          </p>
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
        <ActionButton
          ref={inspectRef}
          className="ml-auto"
          isQuiet
          size="sm"
          aria-expanded={inspected}
          onPress={onInspect}
        >
          {timelineCopy.inspectRun}
        </ActionButton>
      </div>
      {factsScope && changesOpen ? (
        <TurnChangesPanel
          workspaceId={factsScope.workspaceId}
          threadId={factsScope.threadId}
          turnId={entry.turnId}
          hideWhenEmpty={false}
        />
      ) : null}
      {hasSteps && !stepsInSheet && stepsOpen ? (
        <ul data-fold-depth="2" className="mt-2 flex flex-col gap-2">
          {leadingSteps.length ? <li>{leadingSteps}</li> : null}
          {groups.map((group) =>
            group.items.length > 1 ? (
              <li key={group.key} data-step-members={group.digest ?? group.key}>
                <ActionButton
                  isQuiet
                  size="sm"
                  aria-expanded={openGroups.has(group.key)}
                  onPress={() =>
                    setOpenGroups((current) => {
                      const next = new Set(current);
                      if (next.has(group.key)) next.delete(group.key);
                      else next.add(group.key);
                      return next;
                    })
                  }
                >
                  {group.label}
                </ActionButton>
                {openGroups.has(group.key)
                  ? group.items.map((item) => (
                      <div
                        key={item.id}
                        id={`timeline-item-${item.id}`}
                        tabIndex={-1}
                        data-voice="process"
                        data-step-member={item.id}
                        className="ok-step"
                      >
                        {renderItem(item, 'ok-step')}
                        {runLens === 'full' && item.type === 'tool-call' ? (
                          <PolicyBadge
                            policy={recordedPolicy(entry, item.id)}
                            workspaceId={factsScope?.workspaceId ?? null}
                          />
                        ) : null}
                        {stepPreviews(item.id)}
                      </div>
                    ))
                  : null}
              </li>
            ) : (
              <li
                key={group.key}
                id={`timeline-item-${group.items[0]!.id}`}
                tabIndex={-1}
                data-voice="process"
                className="ok-step"
              >
                {renderItem(group.items[0]!, 'ok-step')}
                {runLens === 'full' && group.items[0]!.type === 'tool-call' ? (
                  <PolicyBadge
                    policy={recordedPolicy(entry, group.items[0]!.id)}
                    workspaceId={factsScope?.workspaceId ?? null}
                  />
                ) : null}
                {stepPreviews(group.items[0]!.id)}
              </li>
            )
          )}
        </ul>
      ) : null}
      {runLens === 'full' ? (
        <RunEnvironment
          usage={entry.usage}
          fallback={entry.fallback}
          turnId={entry.turnId}
          workspaceId={factsScope?.workspaceId ?? null}
          threadId={factsScope?.threadId ?? null}
          facts="standing"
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
      {!recordedMessage && !omitTrigger && triggerName ? (
        <details data-voice="fact" className="ok-voice-fact ok-meta">
          <summary className="cursor-pointer">
            {timelineCopy['run-trigger']} · {actorName}
          </summary>
          <p>Started by {triggerName}</p>
        </details>
      ) : null}
      {!request ? work : null}
      {narrative.map((item) => (
        <Fragment key={item.id}>
          {item === firstFoldedNote ? (
            <div data-fold-depth="1">
              <ActionButton
                isQuiet
                size="sm"
                aria-expanded={showEarlierNotes}
                onPress={() => setShowEarlierNotes((open) => !open)}
              >
                <Icon name={showEarlierNotes ? 'chevron-down' : 'chevron-right'} size="sm" />
                {fillCopy(timelineCopy.earlierNotes, { count: notes.earlierCount })}
              </ActionButton>
            </div>
          ) : null}
          {'afterItemId' in item ? (
            <PreviewText preview={item} onShowFullText={onShowFullText} />
          ) : (
            row(item)
          )}
          {item === request ? work : null}
        </Fragment>
      ))}
      {entry.errorPresentation && !dashboardPresents(turn) ? (
        <OwnerRunError presentation={entry.errorPresentation} />
      ) : entry.outcome && !entry.errorPresentation && turn?.status !== 'failed' ? (
        <p data-voice="fact" data-invariant="true" className="ok-voice-fact ok-outcome">
          {capInlineOutput(utf8ByteLength(entry.outcome.text), entry.outcome.text)}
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
  const digests = props.digests ?? digestsCarriedWith(props.items);
  if (!client || !scope) {
    return (
      <RunEntryBody
        {...props}
        requests={undefined}
        viewerUserId={null}
        names={new Map()}
        digests={digests}
      />
    );
  }
  return (
    <AdmittedRequests workspaceId={scope.workspaceId} threadId={scope.threadId}>
      {(lifecycle) => <RunEntryBody {...props} {...lifecycle} digests={digests} />}
    </AdmittedRequests>
  );
}
