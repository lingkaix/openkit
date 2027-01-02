import type { ThreadTimelineInput, ThreadTimelineResponse } from '@openkit/app-api-schemas';
import { contentMount } from '../storage/content-body.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
} from '../storage/core-write-operation-table.js';
import { mayReadThreadRecord } from '../storage/storage-caller.js';
import { type ActorNameFacts, actorsOfRun, readActorNames } from './actor-names.js';
import {
  authorizeHistoryCaller,
  type HistoryRequest,
  parseHistoryRequest,
} from './history-operations.js';
import {
  listTurnRows,
  listTurnRowsBefore,
  readThreadRow,
  readTurnRow,
  type TurnRow,
} from './history-records.js';
import { mayReadThreadItem } from './reference-audience.js';
import { decodeCursor, encodeCursor, type TimelineCursor } from './thread-timeline-cursor.js';
import { jsonBytes, presentNamedItem } from './thread-timeline-items.js';
import { readDigest, readEarlierUnread, type WaitingDecision } from './thread-timeline-news.js';
import { presentRun } from './thread-timeline-runs.js';
import {
  END,
  type ItemPlace,
  type ItemsOnTheirWay,
  itemsAround,
  readCatchUpPlace,
  readItemPlace,
  readItemPlaces,
  readPlacedItem,
  type TimelineReader,
  type TimelineShape,
  typesOf,
} from './thread-timeline-windows.js';

/** What other owners know about this reader. The timeline itself cannot read it. */
export interface TimelineFacts {
  /** Every message of the Thread that this person has seen. */
  readonly seenItemIds: readonly string[];
  readonly decisions: readonly WaitingDecision[];
  readonly mayReadArtifacts: boolean;
  readonly mayReadAudit: boolean;
  readonly itemsOnTheirWay: ItemsOnTheirWay;
  readonly actorNames: ActorNameFacts;
}

interface TimelineRequest extends HistoryRequest {
  readonly owner: { readonly kind: 'workspace'; readonly workspaceId: string };
  readonly input: ThreadTimelineInput;
  readonly facts: TimelineFacts;
  readonly shape: TimelineShape;
}

/** Runs before an anchor, with the run of the anchor, and runs after it. */
const AROUND = { before: 21, after: 10 } as const;
/** Rows of a page whose reader names no limit. */
const PAGE = { runs: 31, items: 50 } as const;
/** Bytes of the answer that stay free for cursors. */
const RESERVED_BYTES = 8192;
/** Bytes that an Item of an Item window has for the name of its writer, beside its own. */
const NAME_BYTES = 384;

function refuse(code: 'invalid_request' | 'not_found', check: string): never {
  throw new StorageOperationRefusalError(code, { owner: 'History', check, stage: 'load' });
}

/** The operation engine already checked the public input against its schema. */
function parseTimelineRequest(payload: unknown): TimelineRequest {
  const { owner, caller } = parseHistoryRequest(payload);
  const { input, facts, shape } = payload as TimelineRequest;
  if (owner.kind !== 'workspace' || typeof input?.threadId !== 'string') {
    refuse('invalid_request', 'timeline-input');
  }
  return { owner, caller, input, facts, shape };
}

export const threadTimelineOperations = defineOwnerStorageOperations('History', {
  read: {
    kind: 'read',
    op: 'history.thread.timeline',
    families: ['workspace'] as const,
    readsCore: true,
    readsNanoHost: 'optional',
    validateInput: parseTimelineRequest,
    bindSubject: ({ owner }: TimelineRequest) => `workspace:${owner.workspaceId}`,
    authorize: authorizeHistoryCaller,
    validateOutput: (value: unknown) => value as ThreadTimelineResponse,
    handler: (ctx: StorageReadContext, request: TimelineRequest) => readTimeline(ctx, request),
  },
});

function openThread(
  ctx: StorageReadContext,
  { owner, caller, input, facts, shape }: TimelineRequest
): TimelineReader {
  const row = readThreadRow(ctx.tx, owner, input.threadId);
  if (!row || !mayReadThreadRecord(row.thread, caller)) refuse('not_found', 'thread');
  const history = {
    tx: ctx.tx,
    owner,
    contentRoot: ctx.dataRoot ? contentMount(ctx.dataRoot, owner).root : null,
  };
  return {
    ...history,
    coreTx: ctx.coreTx,
    nanohostTx: ctx.nanohostTx,
    nanohostUnavailable: ctx.nanohostUnavailable,
    threadId: input.threadId,
    mayRead: (item) =>
      (item.type !== 'artifact-reference' || facts.mayReadArtifacts) &&
      mayReadThreadItem(history, caller, item),
    canReadThread:
      caller.kind === 'core'
        ? () => true
        : (otherThreadId) => {
            const other = readThreadRow(ctx.tx, owner, otherThreadId)?.thread;
            return other !== undefined && mayReadThreadRecord(other, caller);
          },
    mayReadAudit: facts.mayReadAudit,
    itemsOnTheirWay: facts.itemsOnTheirWay,
    shape,
    placedItems: new Map(),
    names: readActorNames(
      ctx,
      { workspaceId: owner.workspaceId, threadId: input.threadId },
      caller,
      facts.actorNames
    ),
  };
}

/** The run, or the Item in its run, that a request starts from. */
interface Anchor {
  readonly run: TurnRow;
  readonly place: ItemPlace | undefined;
}

function readTimeline(ctx: StorageReadContext, request: TimelineRequest): ThreadTimelineResponse {
  const { owner, caller, input, facts } = request;
  const cursor = input.cursor ? decodeCursor(input.cursor, input.threadId) : null;
  if (input.cursor && !cursor) refuse('invalid_request', 'timeline-cursor');
  const reader = openThread(ctx, request);
  const readerId = caller.kind === 'user' ? caller.userId : null;
  const catchUp = readerId ? readCatchUpPlace(reader, readerId, facts.seenItemIds) : undefined;
  const anchor = resolveAnchor(reader, input.anchor, catchUp, facts.decisions);
  const response: ThreadTimelineResponse = {
    workspaceId: owner.workspaceId,
    threadId: reader.threadId,
    view: cursor?.view ?? input.view ?? 'runs',
    runs: [],
    items: [],
    beforeCursor: null,
    afterCursor: null,
    itemWindow: null,
    anchor: anchor
      ? {
          turnId: anchor.run.turn.id,
          ...(anchor.place ? { itemId: anchor.place.itemId } : {}),
        }
      : null,
    catchUpAnchor: catchUp ? { turnId: catchUp.turnId, itemId: catchUp.itemId } : null,
    earlierUnread:
      readerId && catchUp ? readEarlierUnread(reader, readerId, catchUp, facts.seenItemIds) : null,
    digest: readDigest(reader, readerId, catchUp, facts.decisions),
    participants: reader.names.participants,
    restrictedReferences: false,
  };

  if (response.view === 'items') {
    const page: ItemPage =
      cursor?.view === 'items'
        ? cursor
        : {
            turnId: input.turnId!,
            placement: input.placement ?? 'all',
            limit: input.limit ?? PAGE.items,
            side: 'after',
            boundary: 0,
          };
    const { restricted, ...window } = readItemPage(reader, page, anchor?.place, 4608);
    return { ...response, ...window, restrictedReferences: restricted };
  }

  if (anchor?.place) {
    const { turnId } = anchor.place;
    const page = {
      turnId,
      placement: 'all',
      limit: PAGE.items,
      side: 'after',
      boundary: 0,
    } as const;
    const { restricted, ...window } = readItemPage(reader, page, anchor.place, 1800);
    response.itemWindow = { turnId, ...window };
    response.restrictedReferences = restricted;
  }
  const runs = readRunPage(reader, cursor, anchor?.run, cursor?.limit ?? input.limit ?? PAGE.runs);
  response.beforeCursor = runs.beforeCursor;
  response.afterCursor = runs.afterCursor;
  for (const { turn } of runs.rows) reader.names.add(reader.names.missing(actorsOfRun(turn)));
  const budget = Math.floor(
    (request.shape.limits.bytes - jsonBytes(response) - RESERVED_BYTES) /
      Math.max(1, runs.rows.length)
  );
  response.runs = runs.rows.map((row) => presentRun(reader, row, budget));
  response.restrictedReferences ||= response.runs.some((run) => run.restrictedReferences);
  return response;
}

function resolveAnchor(
  reader: TimelineReader,
  anchor: ThreadTimelineInput['anchor'],
  catchUp: ItemPlace | undefined,
  decisions: readonly WaitingDecision[]
): Anchor | null {
  switch (anchor?.kind) {
    case undefined:
    case 'latest':
      return null;
    case 'catch-up':
      return catchUp ? anchorAt(reader, catchUp.turnId, catchUp.itemId) : null;
    case 'turn':
      return anchorAt(reader, anchor.turnId, null);
    case 'item':
      return anchorAt(reader, null, anchor.itemId);
    case 'approval-request':
      return anchorAt(reader, null, requestItem(reader, 'approval', anchor.approvalRequestId));
    case 'user-input-request':
      return anchorAt(reader, null, requestItem(reader, 'user-input', anchor.userInputRequestId));
    case 'attention': {
      const row = decisions.find(({ rowId }) => rowId === anchor.rowId);
      return row ? anchorAt(reader, row.turnId, row.itemId) : missingAnchor();
    }
  }
}

function missingAnchor(): never {
  return refuse('not_found', 'timeline-anchor');
}

/** Resolves an anchor. One that is in another Thread or that the reader may not see is missing. */
function anchorAt(reader: TimelineReader, turnId: string | null, itemId: string | null): Anchor {
  const place = itemId ? readItemPlace(reader, itemId) : undefined;
  if (itemId && !(place && reader.mayRead(readPlacedItem(reader, itemId)))) missingAnchor();
  const run = readRun(reader, place?.turnId ?? turnId!);
  return { run, place };
}

function readRun({ tx, owner, threadId }: TimelineReader, turnId: string): TurnRow {
  const row = readTurnRow(tx, owner, turnId);
  return row?.turn.threadId === threadId ? row : missingAnchor();
}

/** Finds the Item that shows a request, also when the request has ended. */
function requestItem(
  { tx, owner, threadId }: TimelineReader,
  kind: 'approval' | 'user-input',
  requestId: string
): string {
  const row = tx.get<{ readonly itemId: string }>(
    `SELECT request_item_id AS itemId FROM pending_requests
     WHERE request_id = ? AND workspace_id = ? AND thread_id = ? AND kind = ?`,
    requestId,
    owner.workspaceId,
    threadId,
    kind
  );
  return row?.itemId ?? missingAnchor();
}

type ItemPage = Omit<Extract<TimelineCursor, { view: 'items' }>, 'view' | 'threadId'>;

function readItemPage(
  reader: TimelineReader,
  page: ItemPage,
  anchor: ItemPlace | undefined,
  itemBudget: number
) {
  const { turnId, placement, side, boundary, limit } = page;
  readRun(reader, turnId);
  const types = typesOf(reader, placement);
  const read = (from: Parameters<typeof readItemPlaces>[3]) =>
    readItemPlaces(reader, turnId, types, from);
  let window: ItemPlace[];
  if (anchor) {
    if (anchor.turnId !== turnId || !types.includes(anchor.type)) missingAnchor();
    const half = Math.ceil(limit / 2);
    const before = read({ side: 'before', boundary: anchor.sequence + 1, limit: half });
    const rest = limit - before.length;
    const after = rest > 0 ? read({ side: 'after', boundary: anchor.sequence, limit: rest }) : [];
    window = [...before, ...after];
  } else {
    window = read({ side, boundary, limit });
  }
  const stored = window.map((place) => ({ place, item: readPlacedItem(reader, place.itemId) }));
  const visible = stored.filter(({ item }) => reader.mayRead(item));
  const around = itemsAround(reader, turnId, types, window);
  const cursorAt = (toward: 'before' | 'after') =>
    around[toward] === null
      ? null
      : encodeCursor({
          view: 'items',
          threadId: reader.threadId,
          turnId,
          placement,
          limit,
          side: toward,
          boundary: around[toward],
        });
  return {
    items: visible.map(({ place, item }) => {
      const room = itemBudget + NAME_BYTES;
      const { shown, newNames } = presentNamedItem(reader, item, itemBudget, room, place);
      reader.names.add(newNames);
      return shown;
    }),
    restricted: visible.length < stored.length,
    beforeCursor: cursorAt('before'),
    afterCursor: cursorAt('after'),
  };
}

function readRunPage(
  { tx, owner, threadId }: TimelineReader,
  cursor: TimelineCursor | null,
  anchor: TurnRow | undefined,
  limit: number
) {
  const before = (boundary: number, count: number) =>
    listTurnRowsBefore(tx, owner, threadId, boundary, count);
  const after = (boundary: number, count: number) =>
    listTurnRows(tx, owner, threadId, boundary, count);
  let rows: TurnRow[];
  if (anchor) {
    const order = anchor.admissionOrder;
    rows = before(order + 1, Math.min(AROUND.before, limit));
    const rest = Math.min(AROUND.after, limit - rows.length);
    if (rest > 0) rows.push(...after(order, rest));
  } else {
    const { side, boundary } = cursor ?? { side: 'before', boundary: END };
    rows = side === 'before' ? before(boundary, limit) : after(boundary, limit);
  }
  const cursorAt = (side: 'before' | 'after', edge: TurnRow | undefined) => {
    if (!edge) return null;
    const boundary = edge.admissionOrder;
    const more = side === 'before' ? before(boundary, 1) : after(boundary, 1);
    return more.length > 0 ? encodeCursor({ view: 'runs', threadId, side, boundary, limit }) : null;
  };
  return {
    rows,
    beforeCursor: cursorAt('before', rows[0]),
    afterCursor: cursorAt('after', rows.at(-1)),
  };
}
