import type { HumanAttentionRow } from '@openkit/app-api-schemas';
import { fillCopy, timelineCopy } from './copy';
import { timelineNotices } from './notices';
import { looksLikeIdentifier } from './present';
import { formatClockTime } from './time';

const GENERIC_ATTENTION_TITLE = new Set(['Answer required', 'Approval required']);
const GENERIC_ATTENTION_SUMMARY = new Set([
  'Answer the question on its pending request.',
  'Review and respond to the approval request.',
]);

const ATTENTION_TITLE_MAX = 80;

/** One line, shortened, for a Needs you row. */
export function shortenAttentionText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= ATTENTION_TITLE_MAX) return flat;
  return `${flat.slice(0, ATTENTION_TITLE_MAX - 1).trimEnd()}…`;
}

/**
 * Prefer the request's own question or title.
 * A generic title stays until the row, or the loaded request it already names, carries the words.
 */
export function attentionDisplayTitle(
  title: string,
  summary?: string | null,
  question?: string | null
): string {
  const asked = question?.replace(/\s+/g, ' ').trim();
  if (asked && !looksLikeIdentifier(asked)) return shortenAttentionText(asked);
  if (!GENERIC_ATTENTION_TITLE.has(title)) return shortenAttentionText(title);
  const detail = summary?.replace(/\s+/g, ' ').trim();
  if (detail && !GENERIC_ATTENTION_SUMMARY.has(detail) && !looksLikeIdentifier(detail))
    return shortenAttentionText(detail);
  return title;
}

/**
 * One attention row, already projected. `blocking` and `ageSeconds` are reused.
 * The timeline does not compute them.
 */
export interface NeedsYouRow {
  id: string;
  title: string;
  blocking: boolean;
  ageSeconds?: number;
  createdAt?: string | undefined;
  /** Recorded run start from origin.startedAt. Null or absent means no run clock. */
  startedAt?: string | null;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  taskLabel?: string;
  surfaceHref?: string | null;
}

/** "run at hh:mm" for a recorded run start. Any other instant stays unlabeled. */
export function attentionRunClock(startedAt: string | null | undefined): string | null {
  if (!startedAt || !Number.isFinite(Date.parse(startedAt))) return null;
  return fillCopy(timelineNotices.runAt, { time: formatClockTime(startedAt) });
}

/**
 * Question text for a row whose request Item is not loaded.
 * A truncation flag stays visible. Null keeps the generic title.
 */
function unloadedQuestionTitle(
  summary: { text: string; truncated: boolean } | null | undefined
): string | null {
  const text = summary?.text;
  if (!text) return null;
  const marked = summary.truncated && !text.endsWith('…') ? `${text}…` : text;
  const line = shortenAttentionText(marked);
  return line.length > 0 ? line : null;
}

/** Blocking rows first, then oldest. Both facts are already on the row. */
export function orderNeedsYou<T extends { blocking?: boolean; createdAt?: string | undefined }>(
  rows: readonly T[]
): T[] {
  return rows.toSorted((left, right) => {
    const leftRank = left.blocking === true ? 0 : 1;
    const rightRank = right.blocking === true ? 0 : 1;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return (
      (left.createdAt ? Date.parse(left.createdAt) : 0) -
      (right.createdAt ? Date.parse(right.createdAt) : 0)
    );
  });
}

/** Rows for this Thread, or for a Goal and its linked Tasks. Other rows stay out. */
export function scopeNeedsYou<T extends { threadId?: string }>(
  rows: readonly T[],
  threadIds: readonly string[]
): T[] {
  const allowed = new Set(threadIds);
  return rows.filter((row) => row.threadId != null && allowed.has(row.threadId));
}

/** Several rows collapse to one line. One row keeps its title. */
export function needsYouSummary(rows: readonly { title: string }[]): string {
  if (rows.length === 0) return '';
  if (rows.length === 1) return rows[0]!.title;
  return `${fillCopy(timelineCopy.needsYouCount, { count: rows.length })} · ${fillCopy(timelineCopy.needsYouNext, { title: rows[0]!.title })}`;
}

export type NeedsYouActivation =
  | { type: 'anchor'; threadId: string; itemId: string }
  | { type: 'surface'; href: string }
  | { type: 'none' };

/**
 * A timeline anchor is the row's own Thread, Turn, and Item.
 * Anything else opens the owning surface. No identifier is invented.
 */
export function needsYouActivation(row: NeedsYouRow): NeedsYouActivation {
  if (row.threadId && row.turnId && row.itemId) {
    return { type: 'anchor', threadId: row.threadId, itemId: row.itemId };
  }
  if (row.surfaceHref) return { type: 'surface', href: row.surfaceHref };
  return { type: 'none' };
}

/** The loaded complete row or bounded preview row for one exact Item. */
export function timelineItemElement(itemId: string): HTMLElement | null {
  const complete = document.getElementById(`timeline-item-${itemId}`);
  if (complete instanceof HTMLElement) return complete;
  return document.querySelector<HTMLElement>(`[data-preview="${CSS.escape(itemId)}"]`);
}

/** Activate one row exactly as its visible control does. True means a target accepted the jump. */
export function activateNeedsYouRow(
  row: NeedsYouRow,
  {
    threadId,
    onOpen,
  }: {
    threadId?: string;
    onOpen?: (href: string) => void;
  }
): boolean {
  const action = needsYouActivation(row);
  if (
    action.type === 'anchor' &&
    action.threadId === threadId &&
    focusTimelineItem(action.itemId)
  ) {
    return true;
  }
  if (action.type === 'anchor' && row.surfaceHref) {
    const href = `${row.surfaceHref}${row.surfaceHref.includes('?') ? '&' : '?'}item=${encodeURIComponent(action.itemId)}`;
    onOpen?.(href);
    return onOpen !== undefined;
  }
  if (action.type === 'surface') {
    onOpen?.(action.href);
    return onOpen !== undefined;
  }
  return false;
}

/** Scroll to the card and move focus to it. False when that card is not loaded. */
export function focusTimelineItem(itemId: string): boolean {
  return focusElement(timelineItemElement(itemId));
}

/** Scroll to a Goal card. False when that card is not on the board. */
export function focusGoalCard(cardId: string): boolean {
  return focusElement(document.getElementById(`goal-card-${cardId}`));
}

function focusElement(element: HTMLElement | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  element.scrollIntoView?.({ block: 'center' });
  element.focus();
  return document.activeElement === element;
}

export interface AttentionWalkEntry<TItem> {
  /** Loaded item id when the row names one, otherwise the row's own id. */
  key: string;
  rowId: string;
  itemId?: string;
  item: TItem | null;
}

/**
 * The bar count and the decision walk are this list.
 * A row stays when its item is outside the loaded window. No id is invented.
 */
export function attentionWalk<TItem extends { id: string }>(
  rows: readonly { id: string; itemId?: string }[],
  items: readonly TItem[]
): AttentionWalkEntry<TItem>[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return rows.map((row) => ({
    key: row.itemId ?? row.id,
    rowId: row.id,
    itemId: row.itemId,
    item: row.itemId ? (byId.get(row.itemId) ?? null) : null,
  }));
}

/**
 * The phone bar opens a loaded open decision.
 * A review row whose request is not loaded is not that decision.
 * When the request is on screen before its row arrives, the item id is the target.
 */
export function barDecisionTarget<T extends { id: string }>(
  walk: readonly AttentionWalkEntry<T>[],
  openItemIds: readonly string[]
): string | null {
  const open = new Set(openItemIds);
  const loaded = walk.find((entry) => entry.item != null && open.has(entry.item.id));
  if (loaded) return loaded.key;
  if (openItemIds.length > 0) return openItemIds[0] ?? null;
  return walk[0]?.key ?? null;
}

/**
 * Later attention rows after the one on screen.
 * A loaded request counts only while it is still open.
 * A row whose request is outside the window still counts; the sheet shows that row's title.
 */
export function openDecisionsAfter<T extends { id: string }>(
  walk: readonly AttentionWalkEntry<T>[],
  openId: string | null,
  openItemIds: readonly string[]
): { count: number; nextKey: string | null } {
  if (!openId) return { count: 0, nextKey: null };
  const open = new Set(openItemIds);
  const index = walk.findIndex(
    (entry) => entry.key === openId || entry.itemId === openId || entry.rowId === openId
  );
  const rest = (index >= 0 ? walk.slice(index + 1) : []).filter(
    (entry) => entry.item == null || open.has(entry.item.id)
  );
  return { count: rest.length, nextKey: rest[0]?.key ?? null };
}

/** Map one Needs you row. Age and blocking are copied, not derived. */
export function toNeedsYouRow(
  row: Pick<
    HumanAttentionRow,
    | 'id'
    | 'title'
    | 'blocking'
    | 'ageSeconds'
    | 'createdAt'
    | 'threadId'
    | 'turnId'
    | 'itemId'
    | 'origin'
    | 'questionSummary'
  > & { summary?: string | null },
  surfaceHref: string | null,
  taskLabel?: string,
  question?: string | null
): NeedsYouRow {
  const loaded = question?.replace(/\s+/g, ' ').trim();
  const summaryTitle = loaded ? null : unloadedQuestionTitle(row.questionSummary);
  const title = summaryTitle ?? attentionDisplayTitle(row.title, row.summary, question);
  const runAt = attentionRunClock(row.origin?.startedAt);
  return {
    id: row.id,
    title: runAt ? `${title} · ${runAt}` : title,
    blocking: row.blocking === true,
    ageSeconds: row.ageSeconds,
    createdAt: row.createdAt,
    startedAt: row.origin?.startedAt ?? null,
    threadId: row.threadId,
    turnId: row.turnId,
    itemId: row.itemId,
    taskLabel,
    surfaceHref,
  };
}
