import type { TimelineItem, TimelineRunEntry } from '@openkit/app-api-schemas';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Focusable } from 'react-aria-components';
import { createPortal } from 'react-dom';
import { usePersistentNavigation } from '../../app/AppShell';
import { useConnection, useCoreClient } from '../../app/core-client';
import { useGenerativeSourceGroups } from '../../generative/source-groups';
import {
  ActionButton,
  ActionGroup,
  EmptyState,
  Icon,
  InlineAlert,
  ItemCard,
  Skeleton,
  TurnSeparator,
  toastQueue,
  withTitle,
} from '../../primitives';
import { useRunStarts } from '../run/data';
import { openHrefForRow } from '../workspace/data';
import { approvalEndings, approvedCallEnd, availableApprovalEffect } from './approval-effect';
import {
  decisionRequestId,
  type ThreadItem,
  useDecisionItem,
  useLiveThreadItems,
  useLoadEarlierItems,
  usePendingRequestDecision,
  useThreadItemCursor,
  useThreadItems,
} from './data';
import { GenerativePresentationView } from './GenerativePresentationView';
import { type GoalMentionDelivery, ItemView } from './ItemView';
import { ThreadReadReceipts, useThreadUnreadIds } from './ThreadReadReceipts';
import { AlignmentHeader } from './timeline/AlignmentHeader';
import { CatchUpDivider, EarlierMessages } from './timeline/CatchUpDivider';
import {
  catchUpItemRefs,
  EARLIER_UNREAD_LOCATE_LIMIT,
  itemRefFromTimeline,
  type LocatedUnreadRef,
  unplacedUnreadIds,
} from './timeline/catch-up';
import { selectedRunLabel, timelineCopy } from './timeline/copy';
import { DecisionSheet } from './timeline/decision-sheet';
import {
  freshnessCopy,
  isBusyStatus,
  isDeniedRead,
  retainsAdmittedHistory,
} from './timeline/degraded';
import { clearDisplayedTimeline, publishDisplayedTimeline } from './timeline/displayed-timeline';
import { openDecisionIds, planEmphasis } from './timeline/emphasis';
import { buildAlignment } from './timeline/header';
import { Inspector } from './timeline/Inspector';
import { readStoredLens, writeStoredLens } from './timeline/lens-store';
import { NeedsYouBar, useTimelineAttention } from './timeline/NeedsYouBar';
import { NowLine } from './timeline/NowLine';
import { readTimelineHistory, writeTimelineHistory } from './timeline/navigation-state';
import {
  activateNeedsYouRow,
  attentionWalk,
  barDecisionTarget,
  focusTimelineItem,
  openDecisionsAfter,
  orderNeedsYou,
  scopeNeedsYou,
  timelineItemElement,
  toNeedsYouRow,
} from './timeline/needs-you';
import { nowFromThread, nowStepFromDashboard } from './timeline/now';
import { OwnerRunError } from './timeline/owner-error';
import { PhoneBar, PhoneSheetFrame, type TimelineSheets } from './timeline/PhoneChrome';
import { shortenProgress } from './timeline/phone';
import { isStepItem, plainActorName, runDurationMs, taskSpecObjective } from './timeline/present';
import { selectAgentProfile } from './timeline/profiles';
import { PreviewText, RunEntry } from './timeline/RunEntry';
import { ShortcutActionButton, ShortcutToggleButton } from './timeline/shortcut-controls';
import { type TimelineShortcutId, timelineShortcutForEvent } from './timeline/shortcuts';
import { projectTimeline, runSeparatorCopy } from './timeline/source';
import {
  bindScrollPadding,
  captureVisibleTextAnchor,
  measureVisibleTextAnchor,
  scrollParent,
  TimelineScroll,
  type VisibleTextAnchor,
} from './timeline/TimelineScroll';
import { TimelineShortcutHelp } from './timeline/TimelineShortcutHelp';
import { PolicyBadge } from './timeline/tb7';
import {
  durationDateTime,
  TimelineNowProvider,
  useCorrectedTimelineNow,
  useReducedMotion,
} from './timeline/time';
import type { LensName } from './timeline/types';
import {
  timelineReadAvailable,
  useCoalescedItems,
  useCoalescedQueryItems,
  useRunItemWindow,
  useTimelineWindow,
} from './timeline/use-timeline-window';
import {
  completeDetails,
  contentAfterDividerPx,
  dividerPlacement,
  entryFromRun,
  holdItems,
  itemAnchorHasLevel2,
  mergeDisplayedItems,
  mergeRuns,
  type NarrativePreview,
  narrativePreviews,
  newContentExceedsScreen,
  openingInput,
  runHasDecision,
  runStaysNew,
  scrollCorrection,
  showCatchUpDivider,
  showJumpToLatest,
  type TimelineAnchorRequest,
  timelineJump,
} from './timeline/window';

/** The recorded body that replaces a truncated preview. */
function itemBodyText(item: ThreadItem, field: NarrativePreview['field']): string | null {
  switch (field) {
    case 'text':
      return 'text' in item ? item.text : null;
    case 'output':
      return item.type === 'command-execution' ? item.output : null;
    case 'result':
      return item.type === 'tool-call' ? item.result : null;
    case 'content':
      return item.type === 'reasoning' ? item.content.join('\n') : null;
    case 'json':
      return JSON.stringify(item);
  }
}

/**
 * Narrative previews plus Level-2 and plan previews the run read kept beside them.
 * The first read wins when an anchored Level-2 window overlaps the narrative.
 */
function displayedPreviews(
  narrative: readonly TimelineItem[],
  plan: TimelineItem | null,
  level2Items: readonly TimelineItem[]
) {
  const planPreview = plan?.detail.kind === 'preview' ? [plan] : [];
  const seen = new Set<string>();
  return narrativePreviews([...narrative, ...level2Items, ...planPreview]).filter((preview) => {
    if (seen.has(preview.id)) return false;
    seen.add(preview.id);
    return true;
  });
}

function policyRows(items: readonly TimelineItem[] | undefined) {
  return (items ?? []).map((item) => ({ id: item.id, policy: item.policy ?? null }));
}

/**
 * Full loads one bounded step page per run. The parent window covers the open run.
 * Each other run uses the same Level-2 read.
 */
function FullRunLevel2({
  workspaceId,
  threadId,
  turnId,
  enabled,
  onItems,
}: {
  workspaceId: string | null;
  threadId: string;
  turnId: string;
  enabled: boolean;
  onItems: (turnId: string, items: readonly TimelineItem[]) => void;
}) {
  const level2 = useRunItemWindow({
    workspaceId,
    threadId,
    turnId,
    enabled,
    placement: 'all',
  });
  const items = level2.data?.items;
  useEffect(() => {
    if (items) onItems(turnId, items);
  }, [items, onItems, turnId]);
  return null;
}

/**
 * The opening shell keeps the thread mounted under the hidden attribute.
 * That entry's box is 0x0 until reveal, so scroll and focus must wait for layout.
 * A test renderer never produces a box; a revealed entry is still addressable there.
 */
function entryIsRevealed(element: HTMLElement): boolean {
  if (!element.isConnected || element.closest('[hidden]')) return false;
  const box = element.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) return true;
  return element.offsetParent === null;
}

/**
 * Placement cannot land while the run is inert, including inertness inherited from
 * an ancestor, or while a dialog or menu holds focus.
 * Those interactions end by removing inert or moving focus; they are not a frame retry.
 */
function placementHeld(target: HTMLElement): boolean {
  if (target.closest('[inert]')) return true;
  const active = document.activeElement;
  if (!(active instanceof Element) || active === document.body) return false;
  if (active === target || target.contains(active)) return false;
  const owner = active.closest('[role="dialog"], [role="menu"]');
  return owner !== null && !owner.contains(target);
}

/** Focus the run that contains an addressed note when that note has no item target. */
function focusEntry(turnId: string): boolean {
  const element = document.querySelector<HTMLElement>(
    `[data-timeline-entry="${CSS.escape(turnId)}"]`
  );
  if (!element) return false;
  return focusTimelineElement(element, 'center');
}

/** Move keyboard focus to a timeline target and expose it as a temporary stop. */
function focusTimelineElement(element: HTMLElement, block: ScrollLogicalPosition): boolean {
  element.tabIndex = -1;
  element.scrollIntoView?.({ block });
  element.focus();
  return document.activeElement === element || element.contains(document.activeElement);
}

/**
 * Focus the step row inside the open Steps sheet.
 * The sheet chrome focuses its first button; that button does not contain the step.
 */
function focusDialogItem(itemId: string): boolean {
  const element = document.querySelector<HTMLElement>(
    `[role="dialog"] #${CSS.escape(`timeline-item-${itemId}`)}`
  );
  const dialog = element?.closest<HTMLElement>('[role="dialog"]');
  if (!element || !dialog) return false;
  element.tabIndex = -1;
  element.focus();
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    active !== document.body &&
    dialog.contains(active) &&
    (active === element || active.contains(element) || element.contains(active))
  );
}

function mergeUnique(current: readonly ThreadItem[], extra: readonly ThreadItem[]): ThreadItem[] {
  const seen = new Set(current.map((item) => item.id));
  const merged = [...current];
  for (const item of extra) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

function elapsedSeconds(startedAt: string, now: number): number {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now - started) / 1000));
}

/** The latest tool call that is still running, if this Turn has one. */
function latestRunningStep(
  items: readonly ThreadItem[]
): Extract<ThreadItem, { type: 'tool-call' }> | undefined {
  return items.findLast(
    (item): item is Extract<ThreadItem, { type: 'tool-call' }> =>
      item.type === 'tool-call' && item.status !== 'completed' && item.status !== 'failed'
  );
}

/**
 * Question text from the request item this attention row already names.
 * Secret questions stay off the bar. A generic row title is left unchanged when nothing is loaded.
 */
function carriedQuestion(
  items: readonly ThreadItem[] | undefined,
  itemId: string | undefined
): string | undefined {
  if (!itemId || !items) return undefined;
  const item = items.find((entry) => entry.id === itemId);
  if (item?.type !== 'user-input-request') return undefined;
  const question = item.questions.find((entry) => !entry.isSecret);
  return question?.question || item.prompt;
}

/**
 * Repaint when this thread's history read changes.
 * React Query delivers that change on a later timer tick. A denied read must
 * drop the admitted view in the same turn, while it is still the current result.
 */
function useThreadHistoryPaint(
  queryClient: QueryClient,
  workspaceId: string | null,
  threadId: string
): void {
  const owner = workspaceId ?? '';
  const versionRef = useRef(0);
  const revisions = useRef(new Map<string, number>());
  const subscribe = useCallback(
    (onChange: () => void) =>
      queryClient.getQueryCache().subscribe((event) => {
        const query = event.query;
        const key = query.queryKey;
        if (key[0] !== 'thread-timeline' && key[0] !== 'thread-timeline-items') return;
        if (key[1] !== owner || key[2] !== threadId) return;
        if (event.type === 'removed') {
          revisions.current.delete(query.queryHash);
        } else {
          const revision = query.state.dataUpdateCount + query.state.errorUpdateCount;
          if (revisions.current.get(query.queryHash) === revision) return;
          revisions.current.set(query.queryHash, revision);
        }
        versionRef.current += 1;
        // A cache write can happen while another stream is rendering. Deliver
        // the repaint after that render, still before the next timer tick.
        queueMicrotask(onChange);
      }),
    [owner, queryClient, threadId]
  );
  const getSnapshot = useCallback(() => versionRef.current, []);
  useSyncExternalStore(subscribe, getSnapshot);
}

export interface ThreadStreamProps {
  workspaceId: string | null;
  threadId: string;
  /** When true (runtime disconnected), inline approval and input actions are read-only. */
  readOnly?: boolean;
  /** Focus the owning screen's existing Composer for a text follow-up. */
  onFollowUp?: () => void;
  /** Current reason the owning screen's Composer cannot accept input. */
  followUpUnavailableReason?: string;
  /** Empty-state title when the thread has no items yet. */
  emptyTitle?: string;
  /** Exact retained Turn selected by a link; lookup never starts or repairs work. */
  focusTurnId?: string | null;
  /** Side slot owned by the thread screen. The Inspector portals here on desktop. */
  panelHost?: RefObject<HTMLDivElement | null>;
  /** Header-owned lens. When omitted, the stream shows the switch and remembers it. */
  lens?: LensName;
  /** Controlled lens change. The parent applies the same behavior as its visible switch. */
  onLensChange?: (lens: LensName) => void;
  /** Chat, task, or goal framing. Task adds the alignment header. */
  mode?: 'chat' | 'task' | 'goal';
  /** Stop was pressed and the run has not reached a final state. */
  stopPending?: boolean;
  /** Item anchor from a Needs you jump. */
  focusItemId?: string | null;
  /** Window anchor. Defaults to latest. Item and run links set this from the URL. */
  anchor?: TimelineAnchorRequest;
  /** A run is in progress. The window refreshes every 5 seconds. */
  running?: boolean;
  /** A run is waiting to start. The window refreshes every 5 seconds. */
  pending?: boolean;
  /** Clears an Item, run, or catch-up anchor after Jump to latest. */
  onJumpToLatest?: () => void;
  /** Replace-history jump to one loaded item. Parents own the router. */
  onJumpToItem?: (itemId: string) => void;
  /** Router-owned catch-up navigation, matching the other visible jump controls. */
  onJumpToCatchUp?: () => void;
  /** Profile opening is still measuring the tail. The parent owns the anchor. */
  measureOpening?: boolean;
  /** Settles the opening read on catch-up or latest. */
  onOpeningSettle?: (anchor: TimelineAnchorRequest) => void;
  /** Open a row's owning surface. Same-thread anchors scroll instead. */
  onOpen?: (href: string) => void;
  /**
   * Coordinator narrative only. The Goal screen owns the board and the merged Needs you bar.
   * This stream does not add a second one, and it has no Steer control.
   */
  narrativeOnly?: boolean;
  /** A decision made on the board takes precedence over the old history offset. */
  restoreScroll?: boolean;
  /** URL-backed sheets. Desktop ignores the inspector here. Steps open on both. */
  sheets?: TimelineSheets;
  /** Host for the new-updates control, outside the scrolling entries. */
  updatesHost?: HTMLElement | null;
  /**
   * Chrome host above the timeline scroller.
   * A sticky bar inside that scroller covers the steps control once the bar grows.
   */
  chromeHost?: HTMLElement | null;
  renderMenu?: (
    inspect: (turnId: string, opener: HTMLButtonElement | null) => void,
    help: () => void
  ) => ReactNode;
  /**
   * A stale dashboard is already cached. Hide runs until this mount's read succeeds.
   * A pending read with no cache still shows its own checking state.
   */
  holdContent?: boolean;
  /** Sender-only role-mention delivery outcomes from GoalView when already loaded. */
  mentionDeliveries?: readonly GoalMentionDelivery[];
}

/**
 * Thread item stream (WP-4) — the conversation column (DESIGN.md §3.2).
 *
 * Renders every applicable §9.13 state: a skeleton while the read model is in
 * flight, an inline error with retry, a calm empty block, or the populated stream
 * grouped by Turn (Thread → Turn → Item). Each durable failed Turn keeps its recorded dashboard error beside that Turn, including Turns with no
 * Items. A failed dashboard refresh is said on the page, with retry owned by the existing dashboard query. Unresolved approvals and non-secret input requests are
 * actionable inline unless read-only. Baseline readiness stays sticky only for the current
 * Workspace and Thread so later command refetches cannot tear down its live subscription.
 */
export function ThreadStream({
  workspaceId,
  threadId,
  readOnly,
  onFollowUp,
  followUpUnavailableReason,
  emptyTitle,
  focusTurnId,
  panelHost,
  lens: lensProp,
  onLensChange,
  mode,
  stopPending,
  focusItemId,
  anchor: anchorProp,
  running,
  pending,
  onJumpToLatest,
  onJumpToCatchUp,
  onJumpToItem,
  measureOpening,
  onOpeningSettle,
  onOpen,
  narrativeOnly,
  restoreScroll = true,
  sheets,
  updatesHost,
  chromeHost,
  renderMenu,
  holdContent = false,
  mentionDeliveries,
}: ThreadStreamProps) {
  const phone = !usePersistentNavigation();
  const [internalLens, setInternalLens] = useState<LensName>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(max-width: 799px)')?.matches
      ? 'work'
      : readStoredLens()
  );
  const client = useCoreClient();
  const timelineOn = timelineReadAvailable(client);
  const anchor = anchorProp ?? { kind: 'latest' as const };
  const [anchorOverride, setAnchorOverride] = useState<TimelineAnchorRequest | null>(null);
  const [anchorKey, setAnchorKey] = useState(() => JSON.stringify(anchor));
  const nextAnchorKey = JSON.stringify(anchor);
  if (nextAnchorKey !== anchorKey) {
    setAnchorKey(nextAnchorKey);
    setAnchorOverride(null);
  }
  const parentOpening = onOpeningSettle !== undefined;
  const [localSettled, setLocalSettled] = useState<TimelineAnchorRequest | null>(null);
  const localJumped = useRef(false);
  const openingMeasured = useRef(false);
  const uncontrolledCatchUp =
    !parentOpening &&
    Boolean(narrativeOnly) &&
    anchor.kind === 'latest' &&
    !localJumped.current &&
    localSettled === null;
  const baseAnchor: TimelineAnchorRequest = parentOpening
    ? anchor
    : anchor.kind !== 'latest'
      ? anchor
      : localJumped.current
        ? { kind: 'latest' }
        : (localSettled ?? (uncontrolledCatchUp ? { kind: 'catch-up' } : anchor));
  const windowAnchor = anchorOverride ?? baseAnchor;
  // The inline narrative shares the board's scroll container. Follow only after a deliberate jump.
  const openingBoard = mode === 'goal' && anchor.kind === 'latest' && !localJumped.current;
  const followLatest = !openingBoard && windowAnchor.kind === 'latest';
  const measureOpeningActive = parentOpening ? Boolean(measureOpening) : uncontrolledCatchUp;
  const settleOpening = onOpeningSettle ?? setLocalSettled;
  const [followNew, setFollowNew] = useState({ count: 0, decision: false });
  const following = useRef(followLatest);
  const paintedRuns = useRef<TimelineRunEntry[] | null>(null);
  const retainedView = useRef<VisibleTextAnchor | null>(null);
  const retainArmed = useRef(false);
  const retainScope = useRef<string | null>(null);
  const knownRunIds = useRef<Set<string>>(new Set());
  const [localDecision, setLocalDecision] = useState<string | null>(null);
  const [localSteps, setLocalSteps] = useState<string | null>(null);
  const [localInspect, setLocalInspect] = useState<string | null>(null);
  const [sheetExpanded, setSheetExpanded] = useState(false);
  const phoneInspectId = phone ? (sheets?.inspectTurnId ?? localInspect) : null;
  // On a phone only the sheet shows steps. Its URL, not a stored desktop lens, owns that state.
  const lens = phone ? 'work' : (lensProp ?? internalLens);
  const historyScope = `${workspaceId ?? ''}:${threadId}`;
  const restoredScope = useRef<string | null>(null);
  const restoredNavigation = useRef<ReturnType<typeof readTimelineHistory>>(null);
  if (restoredScope.current !== historyScope) {
    restoredScope.current = historyScope;
    restoredNavigation.current =
      typeof window === 'undefined' ? null : readTimelineHistory(window.history.state);
  }
  const [expandedScope, setExpandedScope] = useState(historyScope);
  const [expandedTurnId, setExpandedTurnId] = useState<string | null>(
    () => restoredNavigation.current?.expandedRunIds[0] ?? null
  );
  if (expandedScope !== historyScope) {
    setExpandedScope(historyScope);
    setExpandedTurnId(restoredNavigation.current?.expandedRunIds[0] ?? null);
  }
  function rememberExpanded(turnId: string | null) {
    setExpandedTurnId(turnId);
    if (typeof window === 'undefined') return;
    writeTimelineHistory(window.history, { expandedRunIds: turnId ? [turnId] : [] });
  }
  const [followRequest, setFollowRequest] = useState(0);
  const timelineRoot = useRef<HTMLDivElement>(null);
  const shortcutActions = useRef<Partial<Record<TimelineShortcutId, () => boolean>>>({});
  const pendingTimelineFocus = useRef<{
    kind: 'latest' | 'divider';
    origin: HTMLElement | null;
  } | null>(null);
  const pendingLensFocus = useRef(false);
  const shortcutReturnFocus = useRef<{ element: HTMLElement; selector: string | null } | null>(
    null
  );
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [inspectedTurnId, setInspectedTurnId] = useState<string | null>(null);
  const activeInspectId = phone ? phoneInspectId : inspectedTurnId;
  const inspectedStarts = useRunStarts(workspaceId, activeInspectId);
  const inspectedSkillSupply =
    inspectedStarts.kind === 'observed' ? inspectedStarts.data.at(-1)?.skills : undefined;
  const inspectButtonRef = useRef<HTMLButtonElement>(null);
  const inspectMenuRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);
  const connection = useConnection();
  const queryClient = useQueryClient();
  useThreadHistoryPaint(queryClient, workspaceId, threadId);
  const items = useThreadItems(
    workspaceId,
    threadId,
    Boolean(pending) && !timelineOn,
    !timelineOn,
    timelineOn
  );
  const coalescedOffline = useCoalescedItems(timelineOn ? undefined : items.data);
  const streamedItems = useCoalescedQueryItems<ThreadItem>(
    ['items', workspaceId ?? '', threadId],
    timelineOn
  );
  const liveSnapshot = timelineOn ? streamedItems : coalescedOffline;
  const timelineWindow = useTimelineWindow({
    workspaceId,
    threadId,
    anchor: windowAnchor,
    enabled: timelineOn,
    running: Boolean(running),
    pending: Boolean(pending),
  });
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const shortcut = timelineShortcutForEvent(event);
      if (!shortcut) return;
      const action = shortcutActions.current[shortcut];
      if (!action) return;
      if (action() !== false) event.preventDefault();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    function cancelPendingFocus() {
      pendingTimelineFocus.current = null;
    }
    function onFocusIn(event: FocusEvent) {
      const pending = pendingTimelineFocus.current;
      if (pending && event.target !== pending.origin) pendingTimelineFocus.current = null;
    }
    document.addEventListener('pointerdown', cancelPendingFocus, true);
    document.addEventListener('keydown', cancelPendingFocus, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('pointerdown', cancelPendingFocus, true);
      document.removeEventListener('keydown', cancelPendingFocus, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, []);

  useLayoutEffect(() => {
    if (!pendingLensFocus.current) return;
    const control = document.querySelector<HTMLElement>(
      `[data-timeline-lens-choice="${CSS.escape(lens)}"]`
    );
    if (!control) return;
    pendingLensFocus.current = false;
    control.focus();
  });

  useLayoutEffect(() => {
    const pending = pendingTimelineFocus.current;
    if (!pending) return;
    if (pending.kind === 'latest' && windowAnchor.kind !== 'latest') return;
    if (pending.kind === 'divider' && windowAnchor.kind !== 'catch-up') return;
    const root = timelineRoot.current;
    if (!root) return;
    if (pending.kind === 'latest') {
      if (
        timelineOn &&
        (timelineWindow.isPlaceholderData || timelineWindow.data?.afterCursor != null)
      ) {
        return;
      }
      const entries = root.querySelectorAll<HTMLElement>('[data-timeline-entry]');
      const target = entries.item(entries.length - 1);
      if (!target) return;
      pendingTimelineFocus.current = null;
      focusTimelineElement(target, 'end');
      return;
    }
    const divider = root.querySelector<HTMLElement>('[data-catch-up-divider]');
    if (!divider) return;
    pendingTimelineFocus.current = null;
    focusTimelineElement(divider, 'start');
  });

  useLayoutEffect(() => {
    const ticket = publishDisplayedTimeline({
      workspaceId: workspaceId ?? '',
      threadId,
      data: timelineWindow.data ?? null,
    });
    return () => clearDisplayedTimeline(ticket);
  }, [threadId, timelineWindow.data, workspaceId]);
  const stepsTurnId = sheets?.stepsTurnId ?? localSteps;
  const underSheet = sheets?.under ?? null;
  const stepsSheetId = stepsTurnId ?? (underSheet?.kind === 'steps' ? underSheet.id : null);
  const stepsCovered = Boolean(stepsSheetId && !stepsTurnId);
  const anchoredWindow =
    timelineWindow.data && itemAnchorHasLevel2(timelineWindow.data)
      ? timelineWindow.data.itemWindow
      : null;
  const fullTurnId =
    lens === 'full'
      ? (timelineWindow.data?.anchor?.turnId ?? timelineWindow.data?.runs.at(-1)?.id ?? null)
      : null;
  const level2TurnId = timelineOn
    ? (stepsSheetId ?? expandedTurnId ?? fullTurnId ?? anchoredWindow?.turnId ?? null)
    : null;
  const level2Seed = useMemo(
    () =>
      anchoredWindow && anchoredWindow.turnId === level2TurnId
        ? holdItems(anchoredWindow.items, anchoredWindow.beforeCursor, anchoredWindow.afterCursor)
        : null,
    [anchoredWindow, level2TurnId]
  );
  const level2SeedId =
    level2Seed && timelineWindow.data?.anchor?.itemId ? timelineWindow.data.anchor.itemId : null;
  const level2Run = timelineWindow.data?.runs.find((run) => run.id === level2TurnId);
  const level2Placement = stepsSheetId || expandedTurnId ? 'step' : 'all';
  const level2 = useRunItemWindow({
    workspaceId,
    threadId,
    turnId: level2TurnId,
    enabled: timelineOn && timelineWindow.isFetched && Boolean(level2TurnId),
    placement: level2Placement,
    cursor: level2Seed || level2Placement === 'step' ? null : (level2Run?.narrativeCursor ?? null),
    seed: level2Seed,
    seedKey: level2SeedId,
  });
  const [fullRunItems, setFullRunItems] = useState<Record<string, readonly TimelineItem[]>>({});
  const acceptFullRunItems = useCallback((turnId: string, next: readonly TimelineItem[]) => {
    setFullRunItems((current) =>
      current[turnId] === next ? current : { ...current, [turnId]: next }
    );
  }, []);
  useLayoutEffect(() => {
    if (!measureOpeningActive || openingMeasured.current) return;
    if (!timelineWindow.isSuccess || !timelineWindow.data) return;
    const catchUp = timelineWindow.data.catchUpAnchor;
    if (!catchUp || catchUpAtEnd) {
      openingMeasured.current = true;
      settleOpening({ kind: 'latest' });
      return;
    }
    const continues = Boolean(
      timelineWindow.data.afterCursor || timelineWindow.data.itemWindow?.afterCursor
    );
    if (continues) {
      openingMeasured.current = true;
      settleOpening({ kind: 'catch-up' });
      return;
    }
    const divider = document.querySelector<HTMLElement>('[data-catch-up-divider]');
    if (!divider) return;
    const scroller = scrollParent(divider);
    if (scroller.clientHeight <= 0) return;
    const frame = divider.closest<HTMLElement>('[data-timeline-frame]');
    const entries = frame?.querySelectorAll<HTMLElement>('[data-timeline-entry]');
    const tail = entries?.item(entries.length - 1) ?? null;
    if (!tail) return;
    const contentAfterPx = contentAfterDividerPx({
      dividerBottom: divider.getBoundingClientRect().bottom,
      tailBottom: tail.getBoundingClientRect().bottom,
    });
    // A zero box makes the whole thread look like content after the divider.
    if (contentAfterPx == null) return;
    const longer = newContentExceedsScreen({
      continues: false,
      contentAfterPx,
      viewportPx: scroller.clientHeight,
    });
    openingMeasured.current = true;
    settleOpening(longer ? { kind: 'catch-up' } : { kind: 'latest' });
  });
  const [fullText, setFullText] = useState<Record<string, string | null>>({});
  function withFullText(preview: NarrativePreview): NarrativePreview {
    const text = fullText[preview.id];
    if (text === null) return { ...preview, loadFailed: true };
    return text === undefined ? preview : { ...preview, text, truncated: false };
  }
  function showFullText(turnId: string, preview: NarrativePreview) {
    if (!workspaceId || fullText[preview.id] != null) return;
    void client.operations['thread.item-body']({
      workspaceId,
      threadId,
      turnId,
      itemId: preview.id,
    })
      .then(({ item }) =>
        item.id === preview.id && item.type === preview.type
          ? itemBodyText(item, preview.field)
          : null
      )
      .catch(() => null)
      .then((text) => setFullText((current) => ({ ...current, [preview.id]: text })));
  }
  const scopeKey = `${workspaceId ?? ''}:${threadId}`;
  const [seenScope, setSeenScope] = useState(scopeKey);
  if (seenScope !== scopeKey) {
    setSeenScope(scopeKey);
    knownRunIds.current = new Set();
    paintedRuns.current = null;
    retainedView.current = null;
    retainArmed.current = false;
    following.current = followLatest;
    setFollowNew({ count: 0, decision: false });
    setFullRunItems({});
    setFullText({});
    setLocalSettled(null);
    localJumped.current = false;
    openingMeasured.current = false;
    pendingTimelineFocus.current = null;
    pendingLensFocus.current = false;
  }
  useEffect(() => {
    if (!timelineOn) return;
    const next = timelineWindow.data?.runs ?? [];
    const known = knownRunIds.current;
    if (known.size === 0) {
      for (const run of next) known.add(run.id);
      return;
    }
    const oldestKnown = next.find((run) => known.has(run.id))?.admissionOrder;
    let added = 0;
    let decision = false;
    for (const run of next) {
      if (known.has(run.id)) continue;
      known.add(run.id);
      const prepended = oldestKnown !== undefined && run.admissionOrder < oldestKnown;
      if (prepended || following.current) continue;
      added += 1;
      if (runHasDecision(run)) decision = true;
    }
    if (added > 0) {
      setFollowNew((current) => ({
        count: current.count + added,
        decision: current.decision || decision,
      }));
    }
  }, [timelineOn, timelineWindow.data]);
  const seenLiveIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!timelineOn) return;
    const ids = liveSnapshot.map((item) => item.id);
    if (following.current) {
      seenLiveIds.current = new Set(ids);
      return;
    }
    const known = seenLiveIds.current;
    seenLiveIds.current = new Set(ids);
    if (known === null) return;
    let added = 0;
    for (const id of ids) if (!known.has(id)) added += 1;
    if (added === 0) return;
    setFollowNew((current) => ({ count: current.count + added, decision: current.decision }));
  }, [liveSnapshot, timelineOn]);
  const cursor = useThreadItemCursor(workspaceId, threadId);
  const loadEarlier = useLoadEarlierItems(workspaceId, threadId);
  const earlierCursor =
    typeof cursor.data === 'string' && cursor.data.length > 0 ? cursor.data : null;
  const decisionScope = useRef<string | null>(null);
  const knownDecisionIds = useRef<Set<string>>(new Set());
  const decisionIds = (
    timelineOn
      ? (timelineWindow.data?.runs ?? []).flatMap((run) =>
          run.narrative
            .filter(
              (item) => item.type === 'approval-request' || item.type === 'user-input-request'
            )
            .map((item) => item.id)
        )
      : (items.data ?? [])
          .filter((item) => item.type === 'approval-request' || item.type === 'user-input-request')
          .map((item) => item.id)
  ).join('\n');
  useEffect(() => {
    const ready = timelineOn ? timelineWindow.isSuccess : items.isSuccess;
    if (!workspaceId || !ready) return;
    const ids = decisionIds.length === 0 ? [] : decisionIds.split('\n');
    const scope = `${workspaceId}:${threadId}`;
    if (decisionScope.current !== scope) {
      decisionScope.current = scope;
      knownDecisionIds.current = new Set(ids);
      return;
    }
    const arrived = ids.some((id) => !knownDecisionIds.current.has(id));
    knownDecisionIds.current = new Set(ids);
    if (!arrived) return;
    if (timelineOn && !following.current) {
      setFollowNew((current) => ({ ...current, decision: true }));
    }
    void queryClient.invalidateQueries({ queryKey: ['attention', workspaceId] });
  }, [
    decisionIds,
    items.isSuccess,
    queryClient,
    threadId,
    timelineOn,
    timelineWindow.isSuccess,
    workspaceId,
  ]);
  const historySuccess = timelineOn ? timelineWindow.isSuccess : items.isSuccess;
  const historyLoading = timelineOn ? timelineWindow.isLoading : items.isLoading;
  const historyError = timelineOn ? timelineWindow.isError : items.isError;
  const historyDenied = isDeniedRead(timelineOn ? timelineWindow.error : items.error);
  const baselineCandidate =
    historySuccess &&
    (timelineOn
      ? timelineWindow.fetchStatus === 'idle' || timelineWindow.isFetchedAfterMount
      : items.fetchStatus === 'idle' || items.isFetchedAfterMount);
  const [baseline, setBaseline] = useState(() => ({
    workspaceId,
    threadId,
    ready: baselineCandidate,
  }));

  useEffect(() => {
    setBaseline((current) => {
      if (current.workspaceId !== workspaceId || current.threadId !== threadId) {
        return { workspaceId, threadId, ready: baselineCandidate };
      }
      if (baselineCandidate && !current.ready) return { ...current, ready: true };
      return current;
    });
  }, [baselineCandidate, threadId, workspaceId]);

  const baselineReady =
    baseline.workspaceId === workspaceId && baseline.threadId === threadId && baseline.ready;
  const windowRuns = timelineOn && timelineWindow.data ? timelineWindow.data.runs : null;
  const retainKey = `${scopeKey}:${JSON.stringify(windowAnchor)}`;
  if (retainScope.current !== retainKey) {
    retainScope.current = retainKey;
    paintedRuns.current = null;
    retainedView.current = null;
    retainArmed.current = false;
    following.current = followLatest;
  }
  // A reader who left the tail keeps runs a latest poll would otherwise slide off screen.
  if (!windowRuns || following.current) paintedRuns.current = windowRuns;
  const shownRuns =
    windowRuns && paintedRuns.current && !following.current
      ? mergeRuns(paintedRuns.current, windowRuns)
      : windowRuns;
  if (shownRuns && !following.current) paintedRuns.current = shownRuns;
  const retainedOlder = Boolean(
    shownRuns?.length && windowRuns?.length && shownRuns[0]?.id !== windowRuns[0]?.id
  );
  const retainedHeadId = retainedOlder ? (shownRuns?.[0]?.id ?? null) : null;
  if (!retainedOlder) {
    retainArmed.current = false;
    retainedView.current = null;
  } else if (!retainArmed.current && retainedHeadId && typeof document !== 'undefined') {
    retainArmed.current = true;
    const head = document.querySelector<HTMLElement>(
      `[data-timeline-entry="${CSS.escape(retainedHeadId)}"]`
    );
    const port = head ? scrollParent(head) : null;
    const point = port ? captureVisibleTextAnchor(port) : null;
    if (point) retainedView.current = point;
  }
  useLayoutEffect(() => {
    const saved = retainedView.current;
    if (!saved || following.current) return;
    const entry = document.querySelector<HTMLElement>(
      `[data-timeline-entry="${CSS.escape(saved.entryId)}"]`
    );
    if (!entry) return;
    const scroller = scrollParent(entry);
    // Back-navigation owns scrollTop until the reader moves. This delta runs
    // after that restore and would add the height of rows that arrived late.
    if (scroller.hasAttribute('data-restore-lock')) {
      retainedView.current = null;
      return;
    }
    retainedView.current = null;
    const top = measureVisibleTextAnchor(scroller, saved);
    if (top == null) return;
    const delta = scrollCorrection(saved.top, top);
    if (delta !== 0) scroller.scrollTop += delta;
  });
  const anchoredItems = timelineWindow.data?.itemWindow
    ? completeDetails(timelineWindow.data.itemWindow.items)
    : [];
  const historicalFullItems =
    lens === 'full' && shownRuns
      ? shownRuns.flatMap((run) =>
          run.id === level2TurnId ? [] : completeDetails(fullRunItems[run.id] ?? [])
        )
      : [];
  const feedItems = shownRuns
    ? mergeUnique(mergeDisplayedItems(shownRuns, liveSnapshot), [
        ...anchoredItems,
        ...level2.completeItems,
        ...historicalFullItems,
      ])
    : (items.data ?? []);
  const sourceGroups = useGenerativeSourceGroups(feedItems);
  const groupedSourceIds = new Set([...sourceGroups.values()].map((item) => item.id));
  const live = useLiveThreadItems(workspaceId, threadId, historySuccess, baselineReady);
  const dashboard = live.data;
  const attention = useTimelineAttention(workspaceId);
  const reducedMotion = useReducedMotion();
  const liveElapsed = Boolean(
    dashboard?.turns.some((turn) => turn.status === 'running' || turn.status === 'pending')
  );
  const clock = useCorrectedTimelineNow(workspaceId, threadId, liveElapsed);
  const itemLocated = useRef<string | null>(null);
  const anchoredElement = useRef<HTMLElement | null>(null);
  const openedAnchor = useRef<string | null>(null);
  // A read boundary sets the scroll position, not keyboard focus.
  const requestLink =
    windowAnchor.kind === 'approval-request' ||
    windowAnchor.kind === 'user-input-request' ||
    windowAnchor.kind === 'attention';
  const anchoredItemId = requestLink
    ? timelineWindow.isSuccess &&
      !timelineWindow.isPlaceholderData &&
      !timelineWindow.data.requestUnavailable &&
      (!timelineWindow.isFetching || timelineWindow.isFetchedAfterMount)
      ? (timelineWindow.data.anchor?.itemId ?? null)
      : null
    : (focusItemId ?? (windowAnchor.kind === 'item' ? windowAnchor.itemId : null));
  // biome-ignore lint/correctness/useExhaustiveDependencies: rememberExpanded is recreated each render; openedAnchor records the one expand.
  useEffect(() => {
    if (!anchoredItemId || historyLoading) return;
    const item =
      feedItems.find((candidate) => candidate.id === anchoredItemId) ??
      anchoredWindow?.items.find((candidate) => candidate.id === anchoredItemId);
    const sheetStep = Boolean(item && isStepItem(item) && phone);
    if (itemLocated.current === anchoredItemId) {
      const sheetNode = document.querySelector<HTMLElement>(
        `[role="dialog"] #${CSS.escape(`timeline-item-${anchoredItemId}`)}`
      );
      const active = document.activeElement;
      const sheetOwns =
        sheetNode instanceof HTMLElement &&
        active instanceof HTMLElement &&
        active !== document.body &&
        (active === sheetNode || active.contains(sheetNode) || sheetNode.contains(active));
      if (sheetOwns) return;
      if (!sheetStep) {
        if (anchoredElement.current?.isConnected) return;
        if (active && active !== document.body) return;
      }
    }
    if (item && isStepItem(item) && lens !== 'full') {
      if (phone) {
        if (stepsSheetId !== item.turnId) {
          if (openedAnchor.current !== anchoredItemId) {
            openedAnchor.current = anchoredItemId;
            openSheet('steps', item.turnId);
          }
          return;
        }
        const place = () => {
          if (!focusDialogItem(anchoredItemId)) return false;
          itemLocated.current = anchoredItemId;
          anchoredElement.current = document.querySelector<HTMLElement>(
            `[role="dialog"] #${CSS.escape(`timeline-item-${anchoredItemId}`)}`
          );
          return true;
        };
        place();
        const handle = requestAnimationFrame(() => {
          place();
        });
        return () => cancelAnimationFrame(handle);
      }
      if (expandedTurnId !== item.turnId) {
        if (openedAnchor.current !== anchoredItemId) {
          openedAnchor.current = anchoredItemId;
          rememberExpanded(item.turnId);
        }
        return;
      }
    }
    const focused = focusTimelineItem(anchoredItemId) || (item ? focusEntry(item.turnId) : false);
    if (focused) {
      itemLocated.current = anchoredItemId;
      anchoredElement.current =
        timelineItemElement(anchoredItemId) ??
        (item
          ? document.querySelector<HTMLElement>(
              `[data-timeline-entry="${CSS.escape(item.turnId)}"]`
            )
          : null);
    }
  }, [
    anchoredItemId,
    anchoredWindow,
    expandedTurnId,
    feedItems,
    historyLoading,
    lens,
    phone,
    stepsSheetId,
  ]);
  const controlsReadOnly = Boolean(readOnly || !workspaceId || !connection.connected);
  const { unreadIds, readSuccess, readFailed } = useThreadUnreadIds(
    workspaceId,
    threadId,
    dashboard?.viewerUserId,
    feedItems,
    controlsReadOnly || live.isError
  );
  const visitKey = `${workspaceId ?? ''}:${threadId}`;
  const frozenDivider = useRef<{
    key: string;
    placement: { turnId: string; afterItemId: string | null } | null;
  } | null>(null);
  const visitMarks = useRef<{ key: string; ids: Set<string>; hidden: Set<string> } | null>(null);
  const settledUnread = useRef<ReadonlySet<string>>(new Set());
  const [, setMarkHideVersion] = useState(0);
  const marks =
    visitMarks.current?.key === visitKey
      ? visitMarks.current
      : { key: visitKey, ids: new Set<string>(), hidden: new Set<string>() };
  if (visitMarks.current !== marks) {
    visitMarks.current = marks;
    frozenDivider.current = null;
    settledUnread.current = new Set();
  }
  if (readSuccess) {
    settledUnread.current = unreadIds;
    for (const id of unreadIds) marks.ids.add(id);
  }
  const stableUnread = readSuccess ? unreadIds : settledUnread.current;
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest('button');
      if (!button || button.textContent?.trim() !== 'Mark read') return;
      const current = visitMarks.current;
      if (!current) return;
      for (const id of current.ids) current.hidden.add(id);
      setMarkHideVersion((version) => version + 1);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);
  const catchUpRefs = catchUpItemRefs(windowRuns ?? [], timelineWindow.data?.itemWindow ?? null);
  const catchUp = timelineOn ? (timelineWindow.data?.catchUpAnchor ?? null) : null;
  const catchUpAtEnd = Boolean(
    parentOpening &&
      catchUp?.itemId &&
      catchUp.turnId === windowRuns?.at(-1)?.id &&
      catchUp.itemId === catchUpRefs.at(-1)?.id &&
      !timelineWindow.data?.afterCursor &&
      !timelineWindow.data?.itemWindow?.afterCursor
  );
  const hasUnreadAnswer = catchUpRefs.some(
    (item) => item.type === 'assistant-message' && stableUnread.has(item.id)
  );
  const [locatedUnread, setLocatedUnread] = useState<LocatedUnreadRef[]>([]);
  const missingUnread = unplacedUnreadIds(catchUpRefs, stableUnread);
  const locateKey =
    missingUnread.length === 0 || missingUnread.length > EARLIER_UNREAD_LOCATE_LIMIT
      ? ''
      : missingUnread.toSorted().join('\n');
  useEffect(() => {
    if (!timelineOn || !workspaceId || locateKey.length === 0) {
      setLocatedUnread((current) => (current.length === 0 ? current : []));
      return;
    }
    const itemIds = locateKey.split('\n');
    let cancelled = false;
    void (async () => {
      const found: LocatedUnreadRef[] = [];
      for (const itemId of itemIds) {
        try {
          const page = await client.operations['thread.timeline'](
            openingInput(workspaceId, threadId, { kind: 'item', itemId })
          );
          const ref = itemRefFromTimeline(page, itemId);
          if (ref) found.push(ref);
        } catch {
          // This anchor read did not place the item.
        }
      }
      if (!cancelled) setLocatedUnread(found);
    })();
    return () => {
      cancelled = true;
    };
  }, [client, locateKey, threadId, timelineOn, workspaceId]);
  const itemsDenied = historyDenied;
  const [missedRefreshes, setMissedRefreshes] = useState(0);
  const seenRefreshError = useRef(0);
  useEffect(() => {
    if (itemsDenied || isDeniedRead(live.error)) toastQueue.clear();
  }, [itemsDenied, live.error]);
  useEffect(() => {
    const stamp = Math.max(
      items.errorUpdatedAt,
      live.errorUpdatedAt,
      timelineOn ? timelineWindow.errorUpdatedAt : 0
    );
    if (!items.isError && !live.isError && !historyError) {
      seenRefreshError.current = 0;
      setMissedRefreshes(0);
      return;
    }
    if (stamp > seenRefreshError.current) {
      seenRefreshError.current = stamp;
      setMissedRefreshes((count) => count + 1);
    }
  }, [
    historyError,
    items.errorUpdatedAt,
    items.isError,
    live.errorUpdatedAt,
    live.isError,
    timelineOn,
    timelineWindow.errorUpdatedAt,
  ]);
  const fresh = freshnessCopy(
    missedRefreshes,
    Math.max(
      items.dataUpdatedAt,
      live.dataUpdatedAt,
      timelineOn ? timelineWindow.dataUpdatedAt : 0
    ),
    Date.now()
  );
  const admissionHold = controlsReadOnly
    ? 'Reconnect to respond to this request.'
    : live.isError
      ? 'Request status could not be loaded. Refresh to try again.'
      : undefined;
  const holdReason = admissionHold ?? fresh ?? undefined;
  const { controls: decisionControls, statusFor } = usePendingRequestDecision(
    workspaceId ?? '',
    threadId,
    {
      dashboard,
      statusFailed: live.isError || attention.isError,
      holdReason: holdReason ?? (attention.isPending ? 'Checking request status…' : undefined),
    }
  );
  const admittedHistory = Boolean(timelineOn ? timelineWindow.data : items.data);
  const historyFault = timelineOn ? timelineWindow.error : items.error;
  const historyBusy = isBusyStatus(historyFault);
  // Administration items reads stay strict. Only the ordinary timeline window
  // keeps a recoverable non-denial failure, and that does not widen the busy label.
  const retainHistory =
    historyError &&
    admittedHistory &&
    !historyDenied &&
    (historyBusy || (timelineOn && retainsAdmittedHistory(historyFault)));
  const retainedStale = retainHistory
    ? freshnessCopy(3, timelineOn ? timelineWindow.dataUpdatedAt : items.dataUpdatedAt, Date.now())
    : null;
  const focusedElement = useRef<HTMLDivElement>(null);
  const located = useRef<string | null>(null);
  const focusedDashboard =
    focusTurnId &&
    !live.isError &&
    dashboard?.thread.id === threadId &&
    dashboard.thread.owner.kind === 'workspace' &&
    dashboard.thread.owner.workspaceId === workspaceId
      ? dashboard
      : undefined;
  const selectedTurn = focusedDashboard?.turns.find((turn) => turn.id === focusTurnId);
  const windowRun = windowRuns?.find((run) => run.id === focusTurnId) ?? null;
  const addressedRunId = selectedTurn?.id ?? windowRun?.id ?? null;
  const focusKey = JSON.stringify([workspaceId, threadId, focusTurnId]);
  const addressedListed = Boolean(
    addressedRunId &&
      (shownRuns?.some((run) => run.id === addressedRunId) || (!timelineOn && windowRuns === null))
  );
  useEffect(() => {
    if (!addressedRunId || historyLoading || historyError || holdContent || !addressedListed) {
      if (located.current !== focusKey) located.current = null;
      return;
    }
    if (located.current === focusKey) return;
    let frame = 0;
    let stopped = false;
    let skipped = false;
    let waiting = false;
    let gestured = false;
    let observer: MutationObserver | null = null;
    const scrollers: HTMLElement[] = [];
    const scrollBaseline = new Map<HTMLElement, { left: number; top: number }>();

    const scrollMoved = () => {
      for (const scroller of scrollers) {
        const baseline = scrollBaseline.get(scroller);
        if (!baseline) continue;
        if (scroller.scrollTop !== baseline.top || scroller.scrollLeft !== baseline.left) {
          return true;
        }
      }
      return false;
    };
    const onTimeline = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return false;
      return scrollers.some((scroller) => scroller === target || scroller.contains(target));
    };
    const noteGesture = (event: Event) => {
      if (!onTimeline(event)) return;
      if (event.type === 'keydown') {
        const key = (event as KeyboardEvent).key;
        if (![' ', 'ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp'].includes(key)) {
          return;
        }
      }
      gestured = true;
    };
    const stopWaiting = () => {
      if (!waiting) return;
      waiting = false;
      document.removeEventListener('focusin', resume);
      document.removeEventListener('wheel', noteGesture, true);
      document.removeEventListener('touchmove', noteGesture, true);
      document.removeEventListener('keydown', noteGesture, true);
      observer?.disconnect();
      observer = null;
      for (const scroller of scrollers) scroller.removeEventListener('scroll', markScroll);
      scrollers.length = 0;
      scrollBaseline.clear();
    };
    const markScroll = () => {
      if (gestured && scrollMoved()) skipped = true;
    };
    const watchScroll = (node: HTMLElement) => {
      let parent = node.parentElement;
      while (parent) {
        const style = getComputedStyle(parent);
        const overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`;
        if (/(auto|scroll|overlay)/.test(overflow)) {
          scrollBaseline.set(parent, { left: parent.scrollLeft, top: parent.scrollTop });
          parent.addEventListener('scroll', markScroll, { passive: true });
          scrollers.push(parent);
        }
        parent = parent.parentElement;
      }
    };
    const placeOnce = (node: HTMLElement) => {
      if (skipped) return;
      node.focus();
      node.scrollIntoView({ block: 'center' });
      const active = document.activeElement;
      if (active === node || (active instanceof Node && node.contains(active))) {
        located.current = focusKey;
        let framesRemaining = 8;
        const settlePlacement = () => {
          if (stopped || skipped || !node.isConnected) return;
          const box = node.getBoundingClientRect();
          if (box.top >= 0 && box.bottom <= window.innerHeight) return;
          node.scrollIntoView({ block: 'center' });
          framesRemaining -= 1;
          if (framesRemaining > 0) requestAnimationFrame(settlePlacement);
        };
        requestAnimationFrame(settlePlacement);
        return;
      }
      if (placementHeld(node)) hold(node);
    };
    function hold(node: HTMLElement) {
      if (waiting || stopped || skipped) return;
      cancelAnimationFrame(frame);
      frame = 0;
      waiting = true;
      watchScroll(node);
      document.addEventListener('focusin', resume);
      document.addEventListener('wheel', noteGesture, true);
      document.addEventListener('touchmove', noteGesture, true);
      document.addEventListener('keydown', noteGesture, true);
      observer = new MutationObserver(resume);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['inert'],
        subtree: true,
      });
    }
    function resume() {
      if (stopped || located.current === focusKey) return;
      const node = focusedElement.current;
      if (!node?.isConnected) {
        skipped = true;
        stopWaiting();
        return;
      }
      if (skipped) {
        stopWaiting();
        return;
      }
      if (!entryIsRevealed(node)) {
        stopWaiting();
        frame = requestAnimationFrame(place);
        return;
      }
      if (placementHeld(node)) return;
      stopWaiting();
      placeOnce(node);
    }
    const place = () => {
      if (stopped || skipped || waiting || located.current === focusKey) return;
      const node = focusedElement.current;
      if (!node || !entryIsRevealed(node)) {
        frame = requestAnimationFrame(place);
        return;
      }
      if (placementHeld(node)) {
        hold(node);
        return;
      }
      placeOnce(node);
    };
    place();
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      stopWaiting();
    };
  }, [addressedListed, addressedRunId, focusKey, historyError, historyLoading, holdContent]);
  const unavailableTurn = Boolean(focusTurnId && focusedDashboard && !addressedRunId);
  useEffect(() => {
    setPortalNode(!phone && inspectedTurnId ? (panelHost?.current ?? null) : null);
  }, [inspectedTurnId, panelHost, phone]);
  useEffect(() => {
    const openId = phone ? phoneInspectId : inspectedTurnId;
    if (!openId) return;
    if (!phone && panelHost && !portalNode) return;
    panelRef.current?.focus();
  }, [inspectedTurnId, panelHost, phone, phoneInspectId, portalNode]);
  const chromeRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (chromeHost || holdContent || narrativeOnly) return;
    const node = chromeRef.current;
    if (!node) return;
    return bindScrollPadding(node, 'top');
  }, [chromeHost, holdContent, narrativeOnly]);

  shortcutActions.current = {};
  const endings = approvalEndings(feedItems);
  const scoped = orderNeedsYou(scopeNeedsYou(attention.data ?? [], [threadId]))
    .filter((row) => !row.itemId || !endings.has(row.itemId))
    .map((row) =>
      toNeedsYouRow(row, openHrefForRow(row), undefined, carriedQuestion(feedItems, row.itemId))
    );
  const decisionId = sheets?.decisionId ?? localDecision;
  const decisionItems = feedItems.filter(
    (item): item is Extract<ThreadItem, { type: 'approval-request' | 'user-input-request' }> =>
      item.type === 'approval-request' || item.type === 'user-input-request'
  );
  const decisionWalk = attentionWalk(scoped, decisionItems);
  const openDecisionItemIds = openDecisionIds(feedItems).filter((id) => !endings.has(id));
  const openEntry =
    decisionId == null
      ? null
      : (decisionWalk.find(
          (entry) =>
            entry.key === decisionId || entry.itemId === decisionId || entry.rowId === decisionId
        ) ?? null);
  const openRow = openEntry ? scoped.find((row) => row.id === openEntry.rowId) : undefined;
  const openItem =
    openEntry?.item ??
    (decisionId == null
      ? null
      : (decisionItems.find(
          (item) => item.id === decisionId && openDecisionItemIds.includes(item.id)
        ) ?? null));
  const selectedRow = openRow ? attention.data?.find((row) => row.id === openRow.id) : undefined;
  const selected = useDecisionItem(
    workspaceId,
    threadId,
    selectedRow,
    openItem,
    !!decisionId &&
      !holdContent &&
      !historyLoading &&
      !historyError &&
      !attention.isError &&
      !live.isError &&
      connection.connected
  );
  // A new attention row can arrive before the dashboard poll. Check once on opening
  // the exact Item. An omitted request still has no response controls after this read.
  const requestId =
    selected.item && openRow && decisionId ? decisionRequestId(selected.item) : null;
  const missingRequest =
    requestId &&
    dashboard &&
    !live.isError &&
    !attention.isError &&
    connection.connected &&
    !dashboard.pendingRequests?.some((request) => request.requestId === requestId)
      ? requestId
      : null;
  const refreshDashboard = live.refetch;
  useEffect(() => {
    if (missingRequest) void refreshDashboard({ cancelRefetch: false });
  }, [missingRequest, refreshDashboard]);
  const timelineLoaded = Boolean(timelineOn && timelineWindow.data);
  const dashboardLoaded = Boolean(dashboard);
  const windowHasRuns = Boolean(windowRuns?.length);
  const dashboardHasTurns = (dashboard?.turns.length ?? 0) > 0;
  const behindRead: 'dashboard' | 'timeline' | null =
    timelineLoaded && dashboardLoaded
      ? windowHasRuns && !dashboardHasTurns
        ? 'dashboard'
        : !windowHasRuns && dashboardHasTurns
          ? 'timeline'
          : null
      : null;
  const [settledCatchUp, setSettledCatchUp] = useState<{
    scope: string;
    dashboard: boolean;
    timeline: boolean;
  }>(() => ({ scope: scopeKey, dashboard: false, timeline: false }));
  const catchUpDone =
    settledCatchUp.scope === scopeKey
      ? settledCatchUp
      : { scope: scopeKey, dashboard: false, timeline: false };
  const behindReadError =
    behindRead === 'dashboard'
      ? live.isError
      : behindRead === 'timeline'
        ? timelineWindow.isError
        : false;
  const catchUpNeeded: 'dashboard' | 'timeline' | null =
    behindRead && connection.connected && !behindReadError && !catchUpDone[behindRead]
      ? behindRead
      : null;
  const refreshTimeline = timelineWindow.refetch;
  // The timeline window and the dashboard read on separate cadences. The page
  // says "empty" only when both say so. When they disagree, read the side that
  // is behind once for this Thread and show loading until that read ends.
  useEffect(() => {
    if (!catchUpNeeded) return;
    let cancelled = false;
    const refetch = catchUpNeeded === 'dashboard' ? refreshDashboard : refreshTimeline;
    void refetch().finally(() => {
      if (cancelled) return;
      setSettledCatchUp((current) => {
        const base =
          current.scope === scopeKey
            ? current
            : { scope: scopeKey, dashboard: false, timeline: false };
        return base[catchUpNeeded] ? base : { ...base, [catchUpNeeded]: true };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [catchUpNeeded, refreshDashboard, refreshTimeline, scopeKey]);
  if (holdContent) {
    return (
      <div className="flex min-h-dvh flex-col gap-5" aria-busy="true">
        <div className="ok-run-skeleton" aria-hidden="true">
          <Skeleton lines={3} />
        </div>
      </div>
    );
  }

  if (historyLoading) {
    return (
      <div className="flex min-h-dvh flex-col gap-5" aria-busy="true">
        <div className="ok-bar-slot" aria-hidden="true" />
        <div className="ok-run-skeleton" aria-hidden="true">
          <Skeleton lines={3} />
        </div>
      </div>
    );
  }

  if (historyDenied || (historyError && !retainHistory)) {
    return (
      <InlineAlert
        message={historyDenied ? timelineCopy.deniedRead : "Couldn't load this thread."}
        onRetry={() => void (timelineOn ? timelineWindow.refetch() : items.refetch())}
      />
    );
  }

  const latestTurnId = dashboard?.turns.at(-1)?.id;
  const timeline = shownRuns
    ? {
        groups: shownRuns.map((run) => ({
          turnId: run.id,
          items: feedItems.filter((item) => item.turnId === run.id),
        })),
        entries: shownRuns.map((run) => entryFromRun(run)),
      }
    : projectTimeline({
        items: feedItems,
        turns: dashboard?.turns,
        latestTurnId,
        focusTurnId: selectedTurn ? focusTurnId : null,
      });
  const groups = timeline.groups;
  const entryByTurn = new Map(timeline.entries.map((entry) => [entry.turnId, entry]));
  const participantNames = new Map(
    dashboard?.participants?.map((participant) => [
      `${participant.kind}:${participant.id}`,
      participant.displayName,
    ])
  );
  const turnAuthors = new Map<string, string>();
  for (const turn of [...(shownRuns ?? []), ...(dashboard?.turns ?? [])]) {
    const name = turn.agentId && participantNames.get(`agent:${turn.agentId}`);
    if (name) turnAuthors.set(turn.id, name);
  }
  const profile = selectAgentProfile({
    entryPath: dashboard?.thread?.entryPath,
    mode,
  });
  const profileId = profile.state === 'ready' ? profile.profile.id : 'default';
  const latestTurn = dashboard?.turns.at(-1);
  const latestIsMessage =
    latestTurn && entryByTurn.get(latestTurn.id)?.header?.copyKey === 'message-recorded';
  const dashboardNow = dashboard?.now;
  const lastKnownAt = latestTurn?.completedAt ?? latestTurn?.startedAt;
  const nowModel = nowFromThread({
    now: clock,
    readFailed: live.isError,
    stopPending: Boolean(stopPending),
    turns: (dashboard?.turns ?? []).map((turn) => ({
      id: turn.id,
      status: turn.status,
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      // The run already shows its recorded error.
      errorMessage: turn.status === 'failed' ? undefined : turn.error?.message,
      reasoningEffort: turn.reasoningEffort,
    })),
    items: feedItems,
    blockingCount: scoped.filter((row) => row.blocking).length,
    lastKnown: latestTurn && lastKnownAt ? { status: latestTurn.status, at: lastKnownAt } : null,
    liveEventAt: dashboardNow?.lastEventAt,
    stepsReportedWhenFinished: dashboardNow?.stepsReportedLive === false,
    liveStep: nowStepFromDashboard(
      dashboardNow?.status === 'running' || dashboardNow?.status === 'pending'
        ? dashboardNow.step
        : null
    ),
    startWait: dashboardNow?.status === 'pending' ? (dashboardNow.startWait ?? null) : null,
    sandboxDrain: dashboardNow?.sandboxDrain ?? null,
  });
  const emphasis = planEmphasis({
    needsYou: scoped.length > 0,
    nowWaiting: nowModel.kind === 'waiting-for-you',
    decisionIds: openDecisionItemIds,
  });
  const emphasized = new Set(emphasis.decisions);
  const alignment = buildAlignment({
    profileId,
    now: clock,
    taskInputs: dashboard?.taskInputs,
    items: feedItems.map((item) => ({
      id: item.id,
      type: item.type,
      createdAt: item.createdAt,
      turnId: item.turnId,
      text: item.type === 'user-message' ? item.text : undefined,
      steps: item.type === 'plan' ? item.steps : undefined,
    })),
    turn: latestIsMessage ? null : (latestTurn ?? null),
    awaitingDecision: scoped.length > 0,
  });
  function openSheet(
    kind: 'decision' | 'steps' | 'inspect',
    id: string,
    mode?: 'push' | 'replace',
    opener?: HTMLButtonElement | null
  ) {
    if (sheets) {
      sheets.open(kind, id, mode, opener);
      return;
    }
    setLocalDecision(kind === 'decision' ? id : null);
    setLocalSteps(kind === 'steps' ? id : null);
    setLocalInspect(kind === 'inspect' ? id : null);
  }
  function inspectRun(turnId: string, opener: HTMLButtonElement | null = null) {
    if (phone) {
      openSheet('inspect', turnId, 'push', opener);
    } else {
      inspectMenuRef.current = opener;
      setInspectedTurnId((current) => (current === turnId ? null : turnId));
    }
  }
  function closeSheet() {
    setSheetExpanded(false);
    if (sheets) {
      sheets.close();
      return;
    }
    setLocalDecision(null);
    setLocalSteps(null);
    setLocalInspect(null);
  }
  const remainingDecisions = openDecisionsAfter(
    decisionWalk,
    openEntry?.key ?? decisionId,
    openDecisionItemIds
  );
  const decisionsAfter = remainingDecisions.count;
  const nextWalk = remainingDecisions.nextKey
    ? decisionWalk.find((entry) => entry.key === remainingDecisions.nextKey)
    : undefined;
  const barTarget = barDecisionTarget(decisionWalk, openDecisionItemIds);

  function openShortcutHelp() {
    if (!shortcutHelpOpen && document.activeElement instanceof HTMLElement) {
      const element = document.activeElement;
      const item = element.closest<HTMLElement>('[id^="timeline-item-"]');
      const entry = element.closest<HTMLElement>('[data-timeline-entry]');
      const selector = item?.id
        ? `#${CSS.escape(item.id)}`
        : entry?.dataset.timelineEntry
          ? `[data-timeline-entry="${CSS.escape(entry.dataset.timelineEntry)}"]`
          : null;
      shortcutReturnFocus.current = { element, selector };
    }
    setShortcutHelpOpen(true);
    return true;
  }

  function changeShortcutHelp(open: boolean) {
    setShortcutHelpOpen(open);
    if (open) return;
    const restore = shortcutReturnFocus.current;
    shortcutReturnFocus.current = null;
    if (!restore) return;
    requestAnimationFrame(() => {
      const target = restore.element.isConnected
        ? restore.element
        : restore.selector
          ? document.querySelector<HTMLElement>(restore.selector)
          : null;
      target?.focus();
    });
  }

  function applyLens(choice: LensName) {
    if (lensProp === undefined) {
      if (phone) {
        if (choice === 'full' && latestTurnId) openSheet('steps', latestTurnId);
        else if (stepsTurnId) closeSheet();
      } else {
        setInternalLens(choice);
        writeStoredLens(choice);
      }
    }
    onLensChange?.(choice);
  }

  function activateDecision(entry: (typeof decisionWalk)[number]): boolean {
    const row = scoped.find((candidate) => candidate.id === entry.rowId);
    if (row) return activateNeedsYouRow(row, { threadId, onOpen });
    return entry.itemId ? focusTimelineItem(entry.itemId) : false;
  }

  function focusNextDecision() {
    if (decisionWalk.length === 0) return false;
    const active = document.activeElement;
    const itemElement = active instanceof Element ? active.closest('[id^="timeline-item-"]') : null;
    const itemId = itemElement?.id.startsWith('timeline-item-')
      ? itemElement.id.slice('timeline-item-'.length)
      : null;
    const open = new Set(openDecisionItemIds);
    const openWalk = decisionWalk.filter((entry) => entry.item == null || open.has(entry.item.id));
    const current = itemId
      ? openWalk.findIndex((entry) => entry.itemId === itemId || entry.key === itemId)
      : -1;
    const next = openWalk[(current + 1) % openWalk.length];
    return next ? activateDecision(next) : false;
  }

  function latestEntryAvailable() {
    return groups.length > 0;
  }

  function jumpToLatestEntry() {
    if (!latestEntryAvailable()) return false;
    localJumped.current = true;
    setLocalSettled({ kind: 'latest' });
    setAnchorOverride({ kind: 'latest' });
    setFollowNew({ count: 0, decision: false });
    following.current = true;
    pendingTimelineFocus.current = {
      kind: 'latest',
      origin: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    setFollowRequest((current) => current + 1);
    onJumpToLatest?.();
    return true;
  }

  function catchUpDividerAvailable() {
    return !catchUpAtEnd && showCatchUpDivider({ profile: profileId, catchUp, hasUnreadAnswer });
  }

  function jumpToCatchUpDivider() {
    const existing = timelineRoot.current?.querySelector<HTMLElement>('[data-catch-up-divider]');
    if (existing) {
      pendingTimelineFocus.current = null;
      return focusTimelineElement(existing, 'start');
    }
    if (!catchUpDividerAvailable()) return false;
    pendingTimelineFocus.current = {
      kind: 'divider',
      origin: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    frozenDivider.current = null;
    setAnchorOverride({ kind: 'catch-up' });
    if (onJumpToCatchUp) {
      onJumpToCatchUp();
    } else {
      const target = timelineJump({
        pathname: window.location.pathname,
        search: window.location.search,
        jump: { kind: 'catch-up' },
      });
      onOpen?.(`${target.pathname}${target.search}`);
    }
    return true;
  }

  function toggleLensFromShortcut() {
    pendingLensFocus.current = true;
    applyLens((phone ? stepsSheetId : lens === 'full') ? 'work' : 'full');
    return true;
  }

  shortcutActions.current = {
    'next-decision': focusNextDecision,
    'latest-entry': jumpToLatestEntry,
    'catch-up-divider': jumpToCatchUpDivider,
    'toggle-lens': toggleLensFromShortcut,
    help: openShortcutHelp,
  };

  const liveStatus =
    nowModel.kind !== 'hidden' && nowModel.kind !== 'ended' && !(phone && decisionWalk.length);
  const shortcutHelp = renderMenu ? (
    <>
      {liveStatus ? (
        <div className="max-w-[30%] [&_span:last-child]:truncate" title={nowModel.text}>
          <NowLine model={nowModel} emphasize={emphasis.now} reducedMotion={reducedMotion} />
        </div>
      ) : null}
      {renderMenu(inspectRun, openShortcutHelp)}
      <TimelineShortcutHelp isOpen={shortcutHelpOpen} onOpenChange={changeShortcutHelp} />
    </>
  ) : (
    <>
      {latestEntryAvailable() ? (
        <ShortcutActionButton
          isQuiet
          size="sm"
          aria-keyshortcuts="Control+Shift+2"
          aria-label={timelineCopy.shortcutLatestEntry}
          title={phone ? timelineCopy.shortcutLatestEntry : undefined}
          onPress={jumpToLatestEntry}
        >
          {phone ? <Icon name="latest" /> : timelineCopy.shortcutLatestEntry}
        </ShortcutActionButton>
      ) : null}
      {catchUpDividerAvailable() ? (
        <ShortcutActionButton
          isQuiet
          size="sm"
          aria-keyshortcuts="Control+Shift+3"
          onPress={jumpToCatchUpDivider}
        >
          {timelineCopy.newSinceHere}
        </ShortcutActionButton>
      ) : null}
      <ShortcutActionButton
        isQuiet
        size="sm"
        className="ml-auto"
        aria-keyshortcuts="Control+Shift+5"
        aria-label={timelineCopy.shortcutHelpTitle}
        title={phone ? timelineCopy.shortcutHelpTitle : undefined}
        onPress={openShortcutHelp}
      >
        {phone ? <Icon name="keyboard" /> : timelineCopy.shortcutHelpTitle}
      </ShortcutActionButton>
      <TimelineShortcutHelp isOpen={shortcutHelpOpen} onOpenChange={changeShortcutHelp} />
    </>
  );
  const chromeOutside = Boolean(chromeHost);
  function runPageFor(turnId: string) {
    if (turnId === level2TurnId) return level2.data?.items;
    return lens === 'full' ? fullRunItems[turnId] : undefined;
  }
  const earlier = timelineWindow.data?.earlierUnread;
  const oldest = earlier?.oldest?.itemId;
  const earlierOutside =
    oldest &&
    !groups.some((group) => group.items.some((item) => item.id === oldest)) &&
    !timelineWindow.data?.itemWindow?.items.some((item) => item.id === oldest) &&
    !shownRuns?.some(
      (run) =>
        run.narrative.some((item) => item.id === oldest) ||
        runPageFor(run.id)?.some((item) => item.id === oldest)
    );
  const earlierLink = earlierOutside ? <EarlierMessages recorded={earlier} /> : null;
  const chrome = narrativeOnly ? (
    earlierLink
  ) : (
    <div
      ref={chromeRef}
      className={`ok-timeline-chrome flex min-w-0 flex-col gap-2 empty:hidden ${chromeOutside ? 'order-last w-full' : 'sticky top-0 z-10 bg-layer-1'}`}
    >
      {phone ? (
        <>
          {alignment?.objective ? <p className="ok-prose truncate">{alignment.objective}</p> : null}
          {alignment?.progress ? (
            <p className="ok-meta truncate">{shortenProgress(alignment.progress)}</p>
          ) : null}
          {!chromeOutside || decisionWalk.length || timelineWindow.data?.requestUnavailable ? (
            <PhoneBar
              now={latestIsMessage && nowModel.kind === 'hidden' ? { kind: 'hidden' } : nowModel}
              needsCount={decisionWalk.length}
              reducedMotion={reducedMotion}
              unavailable={timelineWindow.data?.requestUnavailable === true}
              onOpen={
                barTarget
                  ? () => {
                      openSheet('decision', barTarget);
                    }
                  : undefined
              }
            />
          ) : null}
        </>
      ) : (
        <>
          <AlignmentHeader
            model={alignment}
            showStatus={!chromeOutside && nowModel.kind === 'hidden'}
          />
          {!chromeOutside && (nowModel.kind !== 'ended' || latestTurn?.status !== 'failed') ? (
            <NowLine model={nowModel} emphasize={emphasis.now} reducedMotion={reducedMotion} />
          ) : null}
          <NeedsYouBar
            rows={scoped}
            threadId={threadId}
            emphasize={emphasis.bar}
            reducedMotion={reducedMotion}
            now={clock}
            onOpen={onOpen}
            unavailable={timelineWindow.data?.requestUnavailable === true}
          />
        </>
      )}
      {earlierLink}
    </div>
  );
  const placedChrome =
    chromeOutside && chromeHost && chrome ? createPortal(chrome, chromeHost) : chrome;

  const lensToolbar = chromeHost ? (
    createPortal(shortcutHelp, chromeHost)
  ) : (
    <div className="flex flex-wrap items-center gap-2">
      {lensProp === undefined ? (
        <ActionGroup aria-label={timelineCopy.lensName} size="sm">
          <ShortcutToggleButton
            size="sm"
            aria-label={timelineCopy.lensWorkName}
            aria-keyshortcuts="Control+Shift+4"
            data-timeline-lens-choice="work"
            isSelected={lens === 'work'}
            onPress={() => applyLens('work')}
          >
            {timelineCopy.lensWork}
          </ShortcutToggleButton>
          <ShortcutToggleButton
            size="sm"
            aria-label={timelineCopy.lensFullName}
            aria-keyshortcuts="Control+Shift+4"
            data-timeline-lens-choice="full"
            isSelected={lens === 'full'}
            onPress={() => applyLens('full')}
          >
            {timelineCopy.lensFull}
          </ShortcutToggleButton>
        </ActionGroup>
      ) : null}
      {shortcutHelp}
    </div>
  );

  if (catchUpNeeded) {
    return (
      <TimelineNowProvider now={clock}>
        {placedChrome}
        {renderDecisionSheet()}
        <div
          ref={timelineRoot}
          className="ok-timeline flex flex-col gap-5"
          data-timeline-lens={lens}
          aria-busy="true"
        >
          {lensToolbar}
          <div className="ok-run-skeleton" aria-hidden="true">
            <Skeleton lines={3} />
          </div>
        </div>
      </TimelineNowProvider>
    );
  }

  if (groups.length === 0 && !live.isError) {
    if (unavailableTurn)
      return <p className="text-sm text-fg-muted">{timelineCopy.runUnavailable}</p>;
    return (
      <TimelineNowProvider now={clock}>
        {placedChrome}
        {renderDecisionSheet()}
        <div
          ref={timelineRoot}
          className="ok-timeline flex flex-col gap-5"
          data-timeline-lens={lens}
        >
          {lensToolbar}
          {chromeOutside && latestTurn?.status === 'failed' ? (
            latestTurn.error?.presentation ? (
              <OwnerRunError presentation={latestTurn.error.presentation} />
            ) : (
              <InlineAlert message={latestTurn.error?.message ?? timelineCopy.runFailed} />
            )
          ) : null}
          {behindRead === 'timeline' ? (
            <InlineAlert
              message="Couldn't load this thread."
              onRetry={
                connection.connected
                  ? () => void (timelineOn ? timelineWindow.refetch() : items.refetch())
                  : undefined
              }
            />
          ) : !narrativeOnly && emptyTitle ? (
            <EmptyState title={emptyTitle} />
          ) : (
            <EmptyState
              icon="chat"
              title={
                narrativeOnly
                  ? (emptyTitle ?? timelineCopy.emptyGoalTitle)
                  : mode === 'task'
                    ? timelineCopy.emptyTaskTitle
                    : timelineCopy.emptyChatTitle
              }
              hint={
                narrativeOnly
                  ? timelineCopy.emptyGoalHint
                  : mode === 'task'
                    ? timelineCopy.emptyTaskHint
                    : timelineCopy.emptyChatHint
              }
            />
          )}
        </div>
      </TimelineNowProvider>
    );
  }

  function renderDecisionSheet() {
    if (!decisionId || (!openRow && (attention.isPending || live.isPending))) return null;
    const refresh = () => {
      void live.refetch();
      void attention.refetch();
      if (selected.retry) void selected.retry();
    };
    const navigation = {
      more: decisionsAfter,
      onNext:
        decisionsAfter > 0 && nextWalk
          ? () => openSheet('decision', nextWalk.key, 'replace')
          : undefined,
      onClose: closeSheet,
      onRefresh: refresh,
    };
    const item = selected.item;
    const ending = endings.get(item?.id ?? decisionId);
    if (!item || ending) {
      return (
        <DecisionSheet
          key={decisionId}
          item={null}
          actor=""
          effect={null}
          {...navigation}
          blocking={openRow?.blocking ?? false}
          placeholder={{
            title: openRow?.title ?? 'Decision',
            outcome:
              ending ??
              (!openRow
                ? (approvedCallEnd(feedItems, decisionId) ?? statusFor(decisionId))
                : undefined),
            createdAt: openRow?.createdAt,
            loading: selected.loading,
            failed: selected.failed || attention.isError,
            onOpen:
              openRow?.surfaceHref && onOpen
                ? () => {
                    closeSheet();
                    activateNeedsYouRow(openRow, { threadId, onOpen });
                  }
                : undefined,
          }}
        />
      );
    }
    const control = decisionControls(item, selectedRow);
    return (
      <DecisionSheet
        key={decisionId}
        {...navigation}
        item={item}
        actor={plainActorName(authorFor(item), 'worker')}
        blocking={openRow?.blocking ?? false}
        effectSummary={control.effect?.status === 'available' ? control.effect.summary : undefined}
        effect={
          item.type === 'approval-request' ? availableApprovalEffect(control.effect).effect : null
        }
        pending={control.pending}
        pendingDecision={control.action}
        failed={control.failed}
        unavailable={control.unavailable}
        holdReason={control.hold}
        onRetry={control.retry}
        onSubmitAnswers={control.onAnswer}
        onApprove={control.approve}
        onDeny={control.deny}
        onWithdraw={control.onWithdraw}
      />
    );
  }

  function authorFor(item: ThreadItem): string | undefined {
    const recorded =
      'actor' in item
        ? participantNames.get(`${item.actor.kind}:${item.actor.id}`)
        : turnAuthors.get(item.turnId);
    if (item.type === 'agent-handoff') {
      return participantNames.get(`agent:${item.toAgentId}`);
    }
    if (item.type === 'user-message') {
      const self = item.actor.kind === 'user' && item.actor.id === dashboard?.viewerUserId;
      const kind = self
        ? 'self'
        : item.actor.kind === 'automation'
          ? 'automation'
          : item.actor.kind === 'user'
            ? 'person'
            : 'agent';
      return plainActorName(recorded, kind);
    }
    if (item.type === 'assistant-message') return plainActorName(recorded, 'agent');
    return recorded ? plainActorName(recorded, 'worker') : undefined;
  }

  function renderTimelineItem(item: ThreadItem): ReactNode {
    if (groupedSourceIds.has(item.id)) return null;
    if (item.type === 'generative-ui-reference') {
      return (
        <GenerativePresentationView key={item.id} item={item} source={sourceGroups.get(item.id)} />
      );
    }
    if (
      item.type === 'user-input-request' &&
      feedItems.some(
        (candidate) =>
          candidate.type === 'user-input-response' &&
          candidate.userInputRequestId === item.userInputRequestId
      )
    ) {
      return null;
    }
    const control =
      item.type === 'approval-request' || item.type === 'user-input-request'
        ? decisionControls(
            item,
            attention.data?.find(
              (row) =>
                row.threadId === threadId &&
                (row.itemId === item.id ||
                  ((row.source.type === 'protocol_item' || row.source.type === 'approval') &&
                    row.source.itemId === item.id) ||
                  (item.type === 'approval-request' &&
                    row.source.type === 'approval' &&
                    row.source.approvalRequestId === item.approvalRequestId))
            )
          )
        : undefined;
    if (phone && (item.type === 'approval-request' || item.type === 'user-input-request')) {
      const request = decisionWalk.find(
        (entry) => entry.item?.id === item.id || entry.itemId === item.id
      );
      if (request && openDecisionItemIds.includes(item.id)) {
        const title = item.type === 'approval-request' ? item.title : item.prompt;
        return (
          <div aria-live="polite" className="flex flex-col gap-1">
            <span className="text-xs font-bold text-notice-fg">Needs you</span>
            <ItemCard
              decision
              kind="notice"
              title={title}
              actions={
                <ActionButton
                  aria-label={`Review: ${title}`}
                  onPress={() => openSheet('decision', request.key)}
                >
                  Review
                </ActionButton>
              }
            />
          </div>
        );
      }
    }
    const matchedObjective =
      item.type === 'user-message'
        ? dashboard?.taskInputs?.find((entry) => entry.itemId === item.id)?.objective
        : undefined;
    const parsedObjective =
      item.type === 'user-message' &&
      !matchedObjective &&
      (dashboard?.taskInputs?.length ?? 0) === 0
        ? taskSpecObjective(item.text)
        : null;
    return (
      <ItemView
        item={item}
        viewerUserId={dashboard?.viewerUserId}
        participantNames={participantNames}
        mentionDeliveries={mentionDeliveries}
        authorName={authorFor(item)}
        requestObjective={matchedObjective ?? parsedObjective ?? undefined}
        readOnly={
          controlsReadOnly || (item.type === 'user-input-request' && !!control?.unavailable)
        }
        resolvedApproval={
          item.type === 'approval-request'
            ? feedItems.find(
                (
                  candidate
                ): candidate is Extract<typeof candidate, { type: 'approval-decision' }> =>
                  candidate.type === 'approval-decision' &&
                  candidate.approvalRequestId === item.approvalRequestId
              )
            : undefined
        }
        endedApproval={item.type === 'approval-request' ? endings.get(item.id) : undefined}
        approvedCallEnd={
          item.type === 'approval-request'
            ? approvedCallEnd(feedItems, item.id)
            : item.type === 'approval-decision' && item.causationId
              ? approvedCallEnd(feedItems, item.causationId)
              : undefined
        }
        approvalRequestTitle={
          item.type === 'approval-decision'
            ? feedItems.find(
                (candidate): candidate is Extract<ThreadItem, { type: 'approval-request' }> =>
                  candidate.type === 'approval-request' &&
                  candidate.approvalRequestId === item.approvalRequestId
              )?.title
            : undefined
        }
        approvalEffect={control?.effect}
        onWithdrawApproval={control?.onWithdraw}
        approvalUnavailableReason={control?.unavailable}
        pendingDecision={control?.action}
        holdReason={control?.hold ?? holdReason}
        approvalPending={control?.pending}
        approvalError={control?.failed}
        onRetryApproval={control?.retry}
        canApprove={!!control?.approve}
        canDeny={!!control?.deny}
        onApprovalDecision={
          control
            ? (_, __, decision) => (decision === 'granted' ? control.approve?.() : control.deny?.())
            : undefined
        }
        onSubmitAnswers={control?.onAnswer}
        answerPending={control?.pending}
        answerError={control?.failed}
        answerMessage={control?.unavailable}
        onWithdrawQuestion={control?.onWithdraw}
        onRetryAnswers={control?.retry}
        onRefreshRequest={control?.refresh}
        emphasizePrimary={emphasized.has(item.id)}
        onFollowUp={onFollowUp}
        followUpUnavailableReason={followUpUnavailableReason}
      />
    );
  }

  function closeInspector() {
    if (phone) {
      closeSheet();
      if (!sheets) inspectButtonRef.current?.focus();
      return;
    }
    setInspectedTurnId(null);
    (inspectMenuRef.current ?? inspectButtonRef.current)?.focus();
  }

  const inspectedItems = feedItems.filter((item) => item.turnId === activeInspectId);
  const inspectedTurn = dashboard?.turns.find((turn) => turn.id === activeInspectId);
  const inspectedRun = windowRuns?.find((run) => run.id === activeInspectId);
  const inspectorHost = phone ? document.body : portalNode;
  const inspector = activeInspectId ? (
    <Inspector
      turnId={activeInspectId}
      items={inspectedItems}
      workspaceId={workspaceId}
      threadId={threadId}
      interrupted={inspectedTurn?.status === 'interrupted'}
      onClose={closeInspector}
      panelRef={panelRef}
      sheet={phone}
      expanded={sheetExpanded}
      onExpand={() => setSheetExpanded((open) => !open)}
      usage={inspectedRun?.usage}
      fallback={inspectedRun?.fallback}
      presentation={inspectedTurn?.error?.presentation ?? inspectedRun?.error?.presentation ?? null}
      skillSupply={inspectedSkillSupply}
    />
  ) : null;
  const stepSource =
    timelineOn && stepsSheetId && level2TurnId === stepsSheetId && level2.completeItems.length > 0
      ? level2.completeItems
      : feedItems;
  const stepItems = stepSource.filter((item) => item.turnId === stepsSheetId && isStepItem(item));
  // The phone sheet owns the full view while the underlying Timeline stays in Summary.
  const sheetPolicies = new Map(
    stepsSheetId
      ? [
          ...(entryByTurn.get(stepsSheetId)?.policies ?? []),
          ...(level2TurnId === stepsSheetId ? policyRows(level2.data?.items) : []),
        ].map((row) => [row.id, row.policy] as const)
      : []
  );
  const sheetPreviews = stepsSheetId
    ? narrativePreviews(level2.data?.items ?? []).filter((preview) => preview.placement === 'step')
    : [];
  function sheetPreviewRows(turnId: string, afterItemId: string | null) {
    return sheetPreviews
      .filter((preview) => preview.afterItemId === afterItemId)
      .map((preview) => (
        <li key={preview.id}>
          <PreviewText
            preview={withFullText(preview)}
            onShowFullText={(selected) => showFullText(turnId, selected)}
          />
        </li>
      ));
  }
  const runOrder = new Map((windowRuns ?? []).map((run) => [run.id, run.admissionOrder]));
  for (const item of locatedUnread) {
    if (!runOrder.has(item.turnId)) runOrder.set(item.turnId, item.admissionOrder);
  }
  // A connected read that cannot run (read-only or a failed live stream) has
  // nothing further to wait for. A connection check is not that case: it must
  // not freeze the divider off before the read exists.
  const readBlocked = (controlsReadOnly || live.isError) && connection.connected;
  const readSettled =
    profileId !== 'assistant' ||
    readSuccess ||
    readFailed ||
    readBlocked ||
    Boolean(dashboard && dashboard.viewerUserId == null) ||
    connection.failed;
  const historyReady = timelineOn
    ? timelineWindow.isSuccess || retainHistory
    : items.isSuccess || retainHistory;
  const dividerReady = historyReady && readSettled;
  const catchUpOrder = catchUp ? (runOrder.get(catchUp.turnId) ?? null) : null;
  const digest = timelineWindow.data?.digest;
  if (dividerReady && frozenDivider.current?.key !== visitKey) {
    frozenDivider.current = {
      key: visitKey,
      placement: catchUpDividerAvailable()
        ? dividerPlacement({ runs: windowRuns ?? [], items: catchUpRefs, catchUp })
        : null,
    };
  }
  const placement =
    frozenDivider.current?.key === visitKey ? frozenDivider.current.placement : null;
  const assistant = profileId === 'assistant';
  const divider = placement ? (
    <CatchUpDivider compact={assistant} digest={digest} onActivate={jumpToCatchUpDivider} />
  ) : null;

  return (
    <TimelineNowProvider now={clock}>
      {placedChrome}
      <ThreadReadReceipts
        key={`${workspaceId}:${threadId}:${dashboard?.viewerUserId ?? ''}`}
        workspaceId={workspaceId}
        threadId={threadId}
        viewerUserId={dashboard?.viewerUserId}
        items={feedItems}
        disabled={controlsReadOnly || live.isError}
        jump={chromeHost && catchUpDividerAvailable() ? jumpToCatchUpDivider : undefined}
        jumpEarlier={
          earlierOutside && earlier.count > 0 && oldest && onJumpToItem
            ? () => onJumpToItem(oldest)
            : undefined
        }
      >
        <div
          ref={timelineRoot}
          className="ok-timeline flex flex-col gap-5"
          data-timeline-lens={lens}
        >
          {lens === 'full'
            ? (windowRuns ?? [])
                .filter((run) => run.id !== level2TurnId)
                .map((run) => (
                  <FullRunLevel2
                    key={run.id}
                    workspaceId={workspaceId}
                    threadId={threadId}
                    turnId={run.id}
                    enabled={timelineWindow.isFetched}
                    onItems={acceptFullRunItems}
                  />
                ))
            : null}
          {fresh || retainedStale ? (
            <p role="status" className="ok-meta">
              {fresh ?? retainedStale}
            </p>
          ) : null}
          {lensToolbar}
          {!windowRuns && earlierCursor ? (
            <ActionButton
              isQuiet
              size="sm"
              isDisabled={loadEarlier.isPending}
              onPress={() => loadEarlier.mutate(earlierCursor)}
            >
              Load earlier
            </ActionButton>
          ) : null}
          {unavailableTurn ? (
            <p className="text-sm text-fg-muted">{timelineCopy.runUnavailable}</p>
          ) : null}
          {live.isError ? (
            <InlineAlert
              message="The state of this thread cannot be read now. Retry to refresh."
              onRetry={() => void live.refetch()}
            />
          ) : null}
          <TimelineFrame
            windowed={Boolean(windowRuns)}
            topEntryId={shownRuns?.[0]?.id ?? null}
            initiallyFollowing={followLatest && restoredNavigation.current == null}
            pinDivider={
              !openingBoard &&
              windowAnchor.kind === 'catch-up' &&
              restoredNavigation.current == null
            }
            restoreTop={restoreScroll ? (restoredNavigation.current?.scrollTop ?? null) : null}
            canEarlier={!retainedOlder && Boolean(timelineWindow.data?.beforeCursor)}
            canLater={Boolean(timelineWindow.data?.afterCursor)}
            paging={timelineWindow.paging}
            onEarlier={timelineWindow.pageEarlier}
            onLater={timelineWindow.pageLater}
            showJump={showJumpToLatest(windowAnchor, timelineWindow.data?.afterCursor ?? null)}
            onJump={jumpToLatestEntry}
            newCount={followNew.count}
            decisionNew={followNew.decision}
            updatesHost={updatesHost ?? null}
            onFollowChange={(next) => {
              following.current = next;
              if (next) setFollowNew({ count: 0, decision: false });
            }}
            onCatchUp={jumpToLatestEntry}
            followRequest={followRequest}
            reserveStickyScroll={phone}
            pinKey={scopeKey}
          >
            {groups.map((group, index) => {
              const groupTurn = dashboard?.turns.find((turn) => turn.id === group.turnId);
              const isLastGroup =
                groups.findLastIndex((candidate) => candidate.turnId === group.turnId) === index;
              const projected = entryByTurn.get(group.turnId);
              // Embedded streams leave the latest error to their host screen.
              const failedRun =
                groupTurn?.status === 'failed' &&
                isLastGroup &&
                (chromeOutside || groupTurn.id !== latestTurnId)
                  ? groupTurn
                  : null;
              const runningStep =
                groupTurn?.status === 'running' ? latestRunningStep(group.items) : undefined;
              const timelineRun = shownRuns?.find((run) => run.id === group.turnId);
              const agentId = groupTurn?.agentId ?? timelineRun?.agentId;
              const actorName = plainActorName(
                turnAuthors.get(group.turnId),
                agentId ? 'worker' : 'agent'
              );
              const trigger = groupTurn?.triggerActor ?? timelineRun?.triggerActor;
              const triggerName = trigger
                ? plainActorName(
                    participantNames.get(`${trigger.kind}:${trigger.id}`),
                    trigger.kind === 'user'
                      ? trigger.id === dashboard?.viewerUserId
                        ? 'self'
                        : 'person'
                      : trigger.kind === 'automation'
                        ? 'automation'
                        : 'agent'
                  )
                : undefined;
              const firstViewerMessage = group.items.find(
                (item) =>
                  item.type === 'user-message' &&
                  item.actor.kind === 'user' &&
                  item.actor.id === dashboard?.viewerUserId
              );
              const projectedEntry = projected ?? {
                turnId: group.turnId,
                header: null,
                narrative: [],
                notes: [],
                plan: null,
                stats: {
                  stepCount: 0,
                  fileCount: 0,
                  failedCommandCount: 0,
                  failedStepCount: 0,
                },
                long: false,
                stepWindow: [],
                outcome: null,
              };
              const runPage = runPageFor(group.turnId);
              const stepPolicies = policyRows(runPage);
              const policies = new Map(
                (projectedEntry.policies ?? []).map((row) => [row.id, row] as const)
              );
              for (const row of stepPolicies) policies.set(row.id, row);
              const entry = { ...projectedEntry, policies: [...policies.values()] };
              const addressedHere =
                addressedRunId === group.turnId &&
                groups.findIndex((candidate) => candidate.turnId === group.turnId) === index;
              const staysNew = runStaysNew({
                status: timelineRun?.status ?? groupTurn?.status ?? '',
                messages:
                  timelineRun?.statistics.messages ??
                  group.items.filter(
                    (item) => item.type === 'user-message' || item.type === 'assistant-message'
                  ).length,
                admissionOrder: timelineRun?.admissionOrder ?? -1,
                catchUpOrder,
              });

              return (
                <article
                  key={group.turnId}
                  data-timeline-entry={group.turnId}
                  data-run-status={timelineRun?.status ?? groupTurn?.status}
                  className="flex min-w-0 flex-col gap-2"
                  ref={addressedHere ? focusedElement : undefined}
                  tabIndex={addressedHere ? -1 : undefined}
                >
                  {addressedHere ? (
                    <p className="text-sm text-fg-muted">
                      {entry.header?.copyKey === 'message-recorded'
                        ? timelineCopy['message-recorded']
                        : selectedRunLabel(selectedTurn?.status ?? timelineRun?.status)}
                    </p>
                  ) : null}
                  <div className={assistant ? 'relative mb-5 pointer-coarse:mb-11' : undefined}>
                    <TurnSeparator
                      label={runSeparatorCopy(timelineRun?.admissionOrder ?? index + 1)}
                    />
                    {staysNew ? (
                      <p data-still-new="true" data-voice="fact" className="ok-voice-fact ok-meta">
                        {timelineCopy.stillNew}
                      </p>
                    ) : null}
                    {placement?.turnId === group.turnId && placement.afterItemId === null
                      ? divider
                      : null}
                  </div>
                  <RunEntry
                    entry={entry}
                    items={group.items}
                    workspaceId={workspaceId}
                    threadId={threadId}
                    turn={groupTurn}
                    lens={lens}
                    expanded={phone ? false : expandedTurnId === group.turnId}
                    anchoredItemId={anchoredItemId}
                    stepsInSheet={phone}
                    stepsSheetOpen={stepsSheetId === group.turnId}
                    onStepsToggle={(open) => rememberExpanded(open ? group.turnId : null)}
                    onOpenSteps={() => openSheet('steps', group.turnId)}
                    onOpenAllSteps={() => openSheet('steps', group.turnId)}
                    actorName={actorName}
                    waiting={scoped.some((row) => row.turnId === group.turnId && row.blocking)}
                    triggerName={triggerName}
                    omitTrigger={Boolean(firstViewerMessage)}
                    durationMs={runDurationMs(groupTurn ?? timelineRun, clock)}
                    hiddenIds={groupedSourceIds}
                    renderItem={(item) => {
                      const node = renderTimelineItem(item);
                      if (node == null) return node;
                      const message =
                        item.type === 'assistant-message' || item.type === 'user-message';
                      const showMark = message && marks.ids.has(item.id);
                      const hidden = showMark && marks.hidden.has(item.id);
                      return (
                        <div
                          className={
                            assistant && message ? 'relative mb-5 pointer-coarse:mb-11' : 'relative'
                          }
                        >
                          {showMark
                            ? withTitle(
                                <Focusable isDisabled={hidden}>
                                  <span
                                    role="img"
                                    aria-label={timelineCopy.unreadMark}
                                    data-unread="true"
                                    className="absolute -left-4 top-1 size-2.5 overflow-hidden rounded-full bg-accent indent-8 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    aria-hidden={hidden || undefined}
                                    style={hidden ? { visibility: 'hidden' } : undefined}
                                  >
                                    {timelineCopy.unreadMark}
                                  </span>
                                </Focusable>,
                                timelineCopy.unreadMark
                              )
                            : null}
                          {node}
                          {placement?.afterItemId === item.id ? divider : null}
                        </div>
                      );
                    }}
                    inspectRef={activeInspectId === group.turnId ? inspectButtonRef : undefined}
                    inspected={activeInspectId === group.turnId}
                    onInspect={() => inspectRun(group.turnId)}
                    runningStatus={
                      runningStep && groupTurn ? (
                        <div role="status" className="ok-meta text-fg">
                          <ActionButton
                            isQuiet
                            size="sm"
                            onPress={() => {
                              if (phone) openSheet('steps', group.turnId);
                              else rememberExpanded(group.turnId);
                            }}
                          >
                            <span>{actorName}</span>
                            <span aria-hidden="true"> · </span>
                            <span>running</span>
                            <span aria-hidden="true"> · </span>
                            <time
                              dateTime={durationDateTime(
                                elapsedSeconds(groupTurn.startedAt ?? '', clock) * 1000
                              )}
                            >
                              {elapsedSeconds(groupTurn.startedAt ?? '', clock)} seconds
                            </time>
                            <span aria-hidden="true"> · </span>
                            <span>{runningStep.tool}</span>
                          </ActionButton>
                        </div>
                      ) : null
                    }
                    previews={displayedPreviews(
                      timelineRun?.narrative ?? [],
                      timelineRun?.plan ?? null,
                      runPage ?? []
                    ).map(withFullText)}
                    onShowFullText={(preview) => showFullText(group.turnId, preview)}
                  />
                  {failedRun?.error?.presentation ? (
                    <OwnerRunError presentation={failedRun.error.presentation} />
                  ) : failedRun ? (
                    <InlineAlert
                      message={
                        failedRun.error?.message ??
                        projected?.outcome?.text ??
                        timelineCopy.runFailed
                      }
                    />
                  ) : null}
                  {windowRuns?.find((run) => run.id === group.turnId)?.restrictedReferences ||
                  windowRuns?.find((run) => run.id === group.turnId)?.interruptedBy.visibility ===
                    'restricted' ? (
                    <p className="ok-meta">{timelineCopy.restricted}</p>
                  ) : null}
                  {!stepsSheetId &&
                  level2TurnId === group.turnId &&
                  (expandedTurnId === group.turnId || lens === 'full') ? (
                    <div className="flex gap-2">
                      {level2.data?.beforeCursor ? (
                        <ActionButton
                          isQuiet
                          size="sm"
                          onPress={level2.pageEarlier}
                          isDisabled={level2.paging}
                        >
                          {timelineCopy.loadEarlier}
                        </ActionButton>
                      ) : null}
                      {level2.data?.afterCursor ? (
                        <ActionButton
                          isQuiet
                          size="sm"
                          onPress={level2.pageLater}
                          isDisabled={level2.paging}
                        >
                          {timelineCopy.loadLater}
                        </ActionButton>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </TimelineFrame>
        </div>
      </ThreadReadReceipts>
      {renderDecisionSheet()}
      {stepsSheetId ? (
        <PhoneSheetFrame
          label={timelineCopy.stepsSheet}
          mode="partial"
          expanded={sheetExpanded}
          covered={stepsCovered}
          onExpand={() => setSheetExpanded((open) => !open)}
          onClose={closeSheet}
        >
          <ul className="flex flex-col gap-2">
            {phone ? (
              <li>
                <ActionButton isQuiet size="sm" onPress={() => openSheet('inspect', stepsSheetId)}>
                  {timelineCopy.inspectRun}
                </ActionButton>
              </li>
            ) : null}
            {level2.data?.beforeCursor ? (
              <li>
                <ActionButton
                  isQuiet
                  size="sm"
                  onPress={level2.pageEarlier}
                  isDisabled={level2.paging}
                >
                  {timelineCopy.loadEarlier}
                </ActionButton>
              </li>
            ) : null}
            {timelineOn && level2.isError ? (
              <li>
                <InlineAlert message="Couldn't load steps." onRetry={() => void level2.refetch()} />
              </li>
            ) : timelineOn && level2.isPending ? (
              <li role="status">Loading steps…</li>
            ) : stepItems.length === 0 &&
              sheetPreviews.length === 0 &&
              !level2.data?.beforeCursor &&
              !level2.data?.afterCursor ? (
              <li role="status">No steps to show for this run.</li>
            ) : null}
            {sheetPreviewRows(stepsSheetId, null)}
            {stepItems.flatMap((item) => [
              <li key={item.id} id={`timeline-item-${item.id}`} tabIndex={-1} className="ok-step">
                {renderTimelineItem(item)}
                <PolicyBadge
                  policy={sheetPolicies.get(item.id) ?? null}
                  workspaceId={workspaceId}
                />
              </li>,
              ...sheetPreviewRows(stepsSheetId, item.id),
            ])}
            {level2.data?.afterCursor ? (
              <li>
                <ActionButton
                  isQuiet
                  size="sm"
                  onPress={level2.pageLater}
                  isDisabled={level2.paging}
                >
                  {timelineCopy.loadLater}
                </ActionButton>
              </li>
            ) : null}
          </ul>
        </PhoneSheetFrame>
      ) : null}
      {inspector && inspectorHost ? createPortal(inspector, inspectorHost) : inspector}
    </TimelineNowProvider>
  );
}

function TimelineFrame({
  windowed,
  children,
  ...props
}: { windowed: boolean; children: ReactNode } & ComponentProps<typeof TimelineScroll>) {
  const feed = (
    <div role="feed" aria-busy={props.paging ? 'true' : 'false'}>
      {children}
    </div>
  );
  if (!windowed) return feed;
  return <TimelineScroll {...props}>{feed}</TimelineScroll>;
}
