import type { ThreadTimelineResponse } from '@openkit/app-api-schemas';
import type { Item, ItemType } from '@openkit/protocol';
import { isReviewBackingArtifact } from '../artifact-storage-operations.js';
import {
  artifactOriginThread,
  currentArtifactVersion,
} from '../storage/artifacts/artifact-version-records.js';
import { retainedItemState } from '../storage/retained-work-items-v1.js';
import { isThreadItemSourceType } from '../thread-item-body.js';
import { listTurnRows } from './history-records.js';
import { isReadableMessage } from './thread-read-receipts.js';
import {
  END,
  type ItemPlace,
  isAfter,
  readItemPlace,
  readPlacedItem,
  readPlanRevisions,
  type TimelineReader,
} from './thread-timeline-windows.js';

/** Something in the Thread that waits for a decision of this reader. */
export interface WaitingDecision {
  readonly rowId: string;
  readonly turnId: string;
  readonly itemId: string | null;
  /** The Artifact version that a Review asks about. */
  readonly artifact: { readonly artifactId: string; readonly version: number } | null;
  /** Whether the reader can take the decision now. */
  readonly open: boolean;
}

type Digest = ThreadTimelineResponse['digest'];
type Line = Digest['lines'][number];

/** Order in which a reader needs the news. */
const LINE_ORDER: readonly Line['kind'][] = [
  'needs-you',
  'runs-finished',
  'outputs',
  'plan-steps-finished',
  'problems',
  'decisions-by-others',
  'new-messages',
];

/** Counts one piece of news. The same key counts once in each line. */
type AddNews = (kind: Line['kind'], key: string, anchor: Line['anchor'], count?: number) => void;

interface ChangedItem {
  readonly id: string;
  readonly type: ItemType;
  readonly sequence: number;
  readonly status: Item['status'];
  readonly failed: number;
  readonly actorKind: string | null;
  readonly actorId: string | null;
}

/**
 * Counts what happened in the Thread after a reader looked last.
 *
 * A closed Item never changes, so its newest revision is the moment when it closed. The answer
 * therefore needs the current revisions only. It is a lower bound when a limit cuts it.
 */
export function readDigest(
  reader: TimelineReader,
  readerId: string | null,
  catchUp: ItemPlace | undefined,
  decisions: readonly WaitingDecision[]
): Digest {
  const lines = new Map<Line['kind'], Line>();
  const counted = new Set<string>();
  const add: AddNews = (kind, key, anchor, count = 1) => {
    if (count === 0 || counted.has(`${kind}:${key}`)) return;
    counted.add(`${kind}:${key}`);
    const line = lines.get(kind);
    if (line) line.count += count;
    else lines.set(kind, { kind, count, anchor });
  };

  for (const { rowId, itemId, open } of decisions) {
    const place = open && itemId ? readItemPlace(reader, itemId) : undefined;
    if (place && (!catchUp || isAfter(place, catchUp))) {
      add('needs-you', rowId, { kind: 'attention', rowId });
    }
  }

  const { digestRuns, digestRevisions } = reader.shape.limits;
  const { tx, owner, threadId } = reader;
  const from = catchUp ? catchUp.admissionOrder - 1 : 0;
  const rows = listTurnRows(tx, owner, threadId, from, digestRuns + 1);
  let partial = rows.length > digestRuns;
  let left: number = digestRevisions;
  for (const { turn, admissionOrder } of rows.slice(0, digestRuns)) {
    const isNewRun = !catchUp || admissionOrder > catchUp.admissionOrder;
    const after = isNewRun ? 0 : catchUp.sequence;
    const changed = readChangedItems(reader, turn.id, after, left + 1);
    if (changed.length > left) partial = true;
    // Whoever saw the last answer of a run also saw that it ended. A question was asked before.
    const isNews = isNewRun || changed.length > 0 || catchUp.type !== 'assistant-message';
    if (isNews && !['pending', 'running'].includes(turn.status)) {
      const run = { kind: 'turn' as const, turnId: turn.id };
      add('runs-finished', turn.id, run);
      if (turn.status === 'failed') add('problems', turn.id, run);
    }
    for (const item of changed.slice(0, left)) {
      countChange(reader, turn.id, item, after, { readerId, decisions, add });
    }
    left = Math.max(0, left - changed.length);
  }
  return {
    lines: LINE_ORDER.flatMap((kind) => lines.get(kind) ?? []),
    coverage: partial ? 'partial' : 'complete',
  };
}

function countChange(
  reader: TimelineReader,
  turnId: string,
  item: ChangedItem,
  after: number,
  to: {
    readonly readerId: string | null;
    readonly decisions: readonly WaitingDecision[];
    readonly add: AddNews;
  }
): void {
  const anchor = { kind: 'item' as const, itemId: item.id };
  if (item.type === 'plan') {
    to.add('plan-steps-finished', item.id, anchor, finishedSteps(reader, turnId, item.id, after));
  }
  if (retainedItemState[item.status] === 'Open') return;

  const content = isThreadItemSourceType(item.type) ? readPlacedItem(reader, item.id) : null;
  if (content && !reader.mayRead(content)) return;
  if (item.failed === 1) to.add('problems', item.id, anchor);
  if (item.type === 'status') {
    const status = readPlacedItem(reader, item.id);
    if (item.failed !== 1 && status.type === 'status' && status.level === 'error') {
      to.add('problems', item.id, anchor);
    }
  }
  if (
    (item.type === 'user-message' || item.type === 'assistant-message') &&
    item.status === 'completed'
  ) {
    to.add('new-messages', item.id, anchor);
  }
  if (
    item.type === 'approval-decision' &&
    reader.mayReadAudit &&
    item.actorKind === 'user' &&
    item.actorId !== to.readerId
  ) {
    to.add('decisions-by-others', item.id, anchor);
  }
  if (content?.type === 'artifact-reference') {
    const { artifactId, artifactVersion } = content;
    const review = to.decisions.find(
      ({ artifact }) => artifact?.artifactId === artifactId && artifact.version === artifactVersion
    );
    if (review) to.add('needs-you', review.rowId, { kind: 'attention', rowId: review.rowId });
    const isOutput =
      currentArtifactVersion(reader.tx, artifactId) === artifactVersion &&
      artifactOriginThread(reader.tx, artifactId) === reader.threadId &&
      !isReviewBackingArtifact(reader.tx, artifactId);
    if (isOutput) to.add('outputs', `${artifactId}:${artifactVersion}`, anchor);
  }
}

/** Items of one Turn whose newest revision was stored after a position, in that order. */
function readChangedItems(
  { tx }: TimelineReader,
  turnId: string,
  after: number,
  limit: number
): ChangedItem[] {
  return tx.all<ChangedItem>(
    `SELECT id, sequence, json_extract(identity_json, '$.type') AS type,
            json_extract(identity_json, '$.actor.kind') AS actorKind,
            json_extract(identity_json, '$.actor.id') AS actorId,
            json_extract(read_metadata_json, '$.status') AS status,
            json_extract(read_metadata_json, '$.failed') AS failed
     FROM control_product_entries
     WHERE kind = 'item' AND turn_id = ? AND sequence > ? AND is_current = 1
     ORDER BY sequence LIMIT ?`,
    turnId,
    after,
    limit
  );
}

/** Steps of a plan that are complete now and were not when the reader looked last. */
function finishedSteps(
  reader: TimelineReader,
  turnId: string,
  itemId: string,
  after: number
): number {
  const read = (before: number) =>
    readPlanRevisions(reader, turnId, { itemId, before, limit: 1 })[0]?.plan.steps ?? [];
  const completed = (steps: ReturnType<typeof read>) =>
    steps.filter(({ status }) => status === 'completed').map(({ id }) => id);
  const old = new Set(after > 0 ? completed(read(after + 1)) : []);
  return completed(read(END)).filter((id) => !old.has(id)).length;
}

/** Messages that one answer about earlier unread ones examines, and the highest number it gives. */
const UNREAD = { examined: 1024, counted: 100 } as const;

/**
 * Counts the messages before the catch-up place that the reader has not seen. The answer is null
 * when the Thread is too long to know it.
 */
export function readEarlierUnread(
  reader: TimelineReader,
  readerId: string,
  catchUp: ItemPlace,
  seenItemIds: readonly string[]
): NonNullable<ThreadTimelineResponse['earlierUnread']> | null {
  // One ordered seek for each type stops at the limit, however long the Thread is.
  const others = (['user-message', 'assistant-message'] as const)
    .flatMap((type) =>
      reader.tx.all<Omit<ItemPlace, 'type'>>(
        `SELECT id AS itemId, turn_id AS turnId, turn_admission_order AS admissionOrder,
                item_order AS sequence
         FROM control_product_entries
         WHERE kind = 'item' AND is_current = 1 AND json_extract(identity_json, '$.threadId') = ?
           AND json_extract(identity_json, '$.type') = ?
           AND (turn_admission_order, item_order) < (?, ?)
           AND json_extract(read_metadata_json, '$.status') = 'completed'
           AND json_extract(identity_json, '$.actor.id') IS NOT ?
         ORDER BY turn_admission_order, item_order LIMIT ?`,
        reader.threadId,
        type,
        catchUp.admissionOrder,
        catchUp.sequence,
        readerId,
        UNREAD.examined + 1
      )
    )
    .sort((left, right) => (isAfter(left, right) ? 1 : -1));
  const seen = new Set(seenItemIds);
  let count = 0;
  let oldest: { turnId: string; itemId: string } | null = null;
  for (const { itemId, turnId } of others.slice(0, UNREAD.examined)) {
    if (seen.has(itemId) || !isReadableMessage(readPlacedItem(reader, itemId), readerId)) continue;
    oldest ??= { turnId, itemId };
    if (count === UNREAD.counted) return { count, capped: true, oldest };
    count += 1;
  }
  return others.length > UNREAD.examined ? null : { count, capped: false, oldest };
}
