import type { Item, Thread, Turn } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { contextInfluenceWasCleared } from '../security/context-influence.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import {
  type LifecycleEffect,
  runLifecycleTransition,
  runObjectFactWrite,
  writeThreadRecord,
} from '../storage/lifecycle-commit-p03.js';
import { retainedItemState } from '../storage/retained-work-items-v1.js';
import type { TurnState } from '../storage/retained-work-metadata-v1.js';
import { endPendingGatesOfTurn, pendingGateEffects } from './gate-records.js';
import {
  appendTurnEvent,
  type HistoryReader,
  type HistoryWriter,
  isOpenEffect,
  putItems,
  readOpenItems,
  refuseHistoryConflict,
  sealInterruptedItem,
  unrecordedItems,
} from './history-items.js';
import {
  type RetainedTurnEvent,
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';

/** One event of a Turn, as its producer knows it. */
export interface TurnEventInput {
  readonly data: { readonly type: string } & Readonly<Record<string, unknown>>;
  readonly requestId?: string | null | undefined;
}

/** Facts of a live Turn that its owner may still change. Lifecycle state is not one of them. */
export type TurnFacts = Partial<
  Pick<
    Turn,
    | 'agentId'
    | 'agentProfileId'
    | 'configVersion'
    | 'externallyInfluenced'
    | 'internalExecution'
    | 'triggerSource'
  >
>;

/** Thread facts that may change. Identity, owner and origin never do. */
export type ThreadFacts = Partial<Omit<Thread, 'id' | 'owner' | 'createdAt' | 'entryPath'>>;

/** How a Turn ends. */
export interface TurnEnding {
  readonly outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly error?: Turn['error'] | undefined;
  readonly completedAt?: string | undefined;
  /** Final Items, each one sealed, recorded before the Turn ends. */
  readonly items?: readonly Item[] | undefined;
  /** Events that precede the end in the stream. */
  readonly events?: readonly TurnEventInput[] | undefined;
  readonly requestId?: string | null | undefined;
  readonly stopReason?: string | undefined;
}

export function isEndedTurn(state: TurnState): boolean {
  return state === 'Completed' || state === 'Failed' || state === 'Cancelled';
}

function requireTurn(writer: HistoryWriter, turnId: string): TurnRow {
  return readTurnRow(writer.tx, writer.owner, turnId) ?? refuseHistoryConflict('turn-missing');
}

/** Creates one Thread. */
export function createThread(writer: HistoryWriter, thread: Thread): Thread {
  writeThreadRecord(writer.tx, {
    threadId: thread.id,
    expectedRevision: 0,
    record: { ...thread, schemaVersion: 1 },
  });
  return (readThreadRow(writer.tx, writer.owner, thread.id) as ThreadRow).thread;
}

/** Changes facts of one Thread and keeps every stored field that this version does not know. */
export function updateThread(writer: HistoryWriter, row: ThreadRow, facts: ThreadFacts): Thread {
  const { id, owner, createdAt, entryPath } = row.thread;
  writeThreadRecord(writer.tx, {
    threadId: id,
    expectedRevision: row.revision,
    record: { ...row.record, ...facts, id, owner, createdAt, entryPath },
  });
  return (readThreadRow(writer.tx, writer.owner, id) as ThreadRow).thread;
}

/** Admits one Turn to its Thread: queued, or running at once when no scheduler hands it over. */
export function createTurn(
  writer: HistoryWriter,
  thread: ThreadRow,
  input: {
    readonly turn: Omit<TurnMetadata, 'status'>;
    readonly preview: string;
    readonly start: boolean;
    readonly captureCoverage: TurnRow['stored']['captureCoverage'] | null;
  }
): TurnRow {
  const { tx, owner, now } = writer;
  if (thread.thread.status !== 'active') refuseHistoryConflict('thread-not-active');
  if (readActiveTurnRow(tx, owner, thread.thread.id)) {
    throw new StorageOperationRefusalError('thread_busy', { owner: 'History', stage: 'apply' });
  }
  runObjectFactWrite(tx, {
    kind: 'create',
    object: 'Turn',
    ownerModule: 'History',
    subjectKey: { id: input.turn.id },
    initialState: 'Queued',
    originalKey: `turn-create:${input.turn.id}`,
    committedAt: now,
    decide: () => ({
      authorized: true,
      data: {
        threadId: thread.thread.id,
        record: {
          ...input.turn,
          schemaVersion: 1,
          ...(input.captureCoverage ? { captureCoverage: input.captureCoverage } : {}),
        },
      },
    }),
  });
  updateThread(writer, thread, { preview: input.preview, updatedAt: input.turn.startedAt ?? now });
  if (input.start) startTurn(writer, input.turn.id);
  return requireTurn(writer, input.turn.id);
}

/** Moves a queued Turn to running. */
export function startTurn(writer: HistoryWriter, turnId: string): void {
  const row = requireTurn(writer, turnId);
  if (row.state === 'Running') return;
  if (row.state !== 'Queued') refuseHistoryConflict('turn-not-queued');
  moveTurn(writer, row, 'T1', { startedAt: row.turn.startedAt ?? writer.now });
}

/** Changes facts of a live Turn. */
export function updateTurnFacts(writer: HistoryWriter, turnId: string, facts: TurnFacts): void {
  const row = requireTurn(writer, turnId);
  if (contextInfluenceWasCleared(row.turn, { ...row.turn, ...facts })) {
    refuseHistoryConflict('influence-cleared');
  }
  runObjectFactWrite(writer.tx, {
    kind: 'fact',
    object: 'Turn',
    ownerModule: 'History',
    subjectKey: { id: turnId },
    expectedVersion: row.revision,
    originalKey: `turn-facts:${turnId}:${row.revision}`,
    recordOriginalCommit: false,
    committedAt: writer.now,
    decide: () => ({ authorized: true, patch: { record: { ...row.record, ...facts } } }),
  });
}

/**
 * Stops a Turn on request.
 *
 * It ends at once unless an effect outside Core is still running. Then it waits in Cancelling, with
 * the first saved cause and deadline, until its owner ends it with what is known of the effect.
 */
export function cancelTurn(
  writer: HistoryWriter,
  turnId: string,
  input: {
    readonly outcome: 'cancelled' | 'interrupted';
    readonly abortDeadlineAt: string;
    readonly requestId?: string | null | undefined;
  }
): RetainedTurnEvent[] {
  const row = requireTurn(writer, turnId);
  // The Turn had its own outcome before the stop arrived, so nothing was stopped.
  if (isEndedTurn(row.state)) refuseHistoryConflict('turn-ended');
  if (row.state === 'Cancelling') return [];
  if (row.state === 'Running') {
    const effect = readOpenItems(writer, turnId).find(isOpenEffect);
    if (effect) {
      moveTurn(writer, row, 'T12', {
        cancel_reason: input.outcome,
        abort_deadline_at: input.abortDeadlineAt,
      });
      return [];
    }
  }
  return endTurn(writer, turnId, { outcome: input.outcome, requestId: input.requestId });
}

/** Lifecycle subjects that recording Items changes: each one that is not stored exactly as given. */
export function itemEffects(tx: StorageReadTx, items: readonly Item[]): LifecycleEffect[] {
  const last = new Map(items.map((item) => [item.id, item]));
  const missing = new Set(unrecordedItems(tx, items).map((item) => item.id));
  return [...last.values()].map((item) => ({
    object: 'Item',
    subjectKey: { id: item.id },
    endsIn: [retainedItemState[item.status]],
    optional: !missing.has(item.id),
  }));
}

/** Lifecycle subjects that stopping a Turn changes, from its current records. */
export function cancelTurnEffects(
  reader: HistoryReader,
  turnId: string,
  outcome: 'cancelled' | 'interrupted'
): LifecycleEffect[] {
  const row = readTurnRow(reader.tx, reader.owner, turnId);
  if (
    row &&
    (row.state === 'Cancelling' ||
      (row.state === 'Running' && readOpenItems(reader, turnId).some(isOpenEffect)))
  ) {
    return [
      {
        object: 'Turn',
        subjectKey: { id: turnId },
        endsIn: ['Cancelling'],
        optional: row.state === 'Cancelling',
      },
    ];
  }
  return endTurnEffects(reader, turnId, { outcome });
}

/** Lifecycle subjects that ending a Turn changes: the Turn, its Items, and its pending Gates. */
export function endTurnEffects(
  reader: HistoryReader,
  turnId: string,
  ending: TurnEnding
): LifecycleEffect[] {
  const row = readTurnRow(reader.tx, reader.owner, turnId);
  if (!row) return [];
  if (isEndedTurn(row.state)) {
    // `endTurn` accepts nothing but an exact repeat here, and a repeat writes nothing.
    return [{ object: 'Turn', subjectKey: { id: turnId }, endsIn: [row.state], optional: true }];
  }
  const given = ending.items ?? [];
  const end =
    row.state === 'Cancelling' || ending.outcome === 'interrupted' || ending.outcome === 'cancelled'
      ? 'Cancelled'
      : ending.outcome === 'failed'
        ? 'Failed'
        : 'Completed';
  const givenIds = new Set(given.map((item) => item.id));
  return [
    { object: 'Turn', subjectKey: { id: turnId }, endsIn: [end] },
    ...itemEffects(reader.tx, given),
    ...readOpenItems(reader, turnId)
      .filter((item) => !givenIds.has(item.id))
      .map(
        (item): LifecycleEffect => ({
          object: 'Item',
          subjectKey: { id: item.id },
          endsIn: ['Incomplete'],
        })
      ),
    ...(reader.owner.kind === 'workspace' ? pendingGateEffects(reader.tx, turnId) : []),
  ];
}

const ENDING_EDGES = {
  Queued: { failed: 'T2', cancelled: 'T3' },
  Running: { completed: 'T9', failed: 'T10', cancelled: 'T11' },
  Waiting: { failed: 'T6', cancelled: 'T7' },
  Cancelling: { cancelled: 'T13' },
} as const;

/** Key of the one commit that ends a Turn. */
const turnEndKey = (turnId: string) => `turn-end:${turnId}`;

/** Identifies an ending by everything that it asks to record. */
function digestEnding(ending: TurnEnding): string {
  return sha256CanonicalJson(JSON.parse(JSON.stringify(ending)));
}

/** Whether a Turn ended with exactly this request. */
function isRepeatedEnding(tx: StorageReadTx, turnId: string, ending: TurnEnding): boolean {
  const commit = tx.get<{ intent_json: string }>(
    'SELECT intent_json FROM lifecycle_original_commits WHERE original_key = ?',
    turnEndKey(turnId)
  );
  return (
    commit !== undefined &&
    (JSON.parse(commit.intent_json) as { ending?: unknown }).ending === digestEnding(ending)
  );
}

/**
 * Ends a Turn with its final Items and closing event. Returns the events that it appended.
 *
 * Every ending of a Turn goes through here, so each one leaves the same complete history. `facts`
 * are stored fields that only the caller's kind of ending has.
 */
export function endTurn(
  writer: HistoryWriter,
  turnId: string,
  ending: TurnEnding,
  facts: Readonly<Record<string, unknown>> = {}
): RetainedTurnEvent[] {
  const before = requireTurn(writer, turnId);
  if (isEndedTurn(before.state)) {
    // The first ending stands. Its exact repeat publishes nothing again; anything else is refused,
    // because the ended Turn can no longer record it.
    if (!isRepeatedEnding(writer.tx, turnId, ending)) refuseHistoryConflict('turn-ended');
    return [];
  }
  putItems(writer, turnId, ending.items ?? []);
  // A stop that was requested first decides the outcome, whatever the executor reports afterwards.
  const savedCause = before.state === 'Cancelling' ? before.stored.cancel_reason : undefined;
  const outcome = (savedCause ?? ending.outcome) as TurnEnding['outcome'];
  const kind = outcome === 'interrupted' ? 'cancelled' : outcome;
  const state = before.state as keyof typeof ENDING_EDGES;
  const edgeId = (ENDING_EDGES[state] as Partial<Record<typeof kind, TurnEndEdge>>)[
    before.state === 'Cancelling' ? 'cancelled' : kind
  ];
  if (!edgeId) refuseHistoryConflict('turn-state');

  const open = readOpenItems(writer, turnId);
  if (edgeId === 'T9' && open.length > 0) refuseHistoryConflict('open-items');
  if (edgeId === 'T11' && open.some(isOpenEffect)) refuseHistoryConflict('effect-running');
  for (const item of open) sealInterruptedItem(writer, item);
  if (writer.owner.kind === 'workspace') {
    endPendingGatesOfTurn(writer.tx, {
      turnId,
      reason: edgeId === 'T6' ? 'expired' : 'cancelled',
      endingActorId: 'system:turn-ending',
      now: writer.now,
    });
  }

  const row = requireTurn(writer, turnId);
  const completedAt = ending.completedAt ?? writer.now;
  moveTurn(
    writer,
    row,
    edgeId,
    {
      error: edgeId === 'T13' ? null : (ending.error ?? null),
      completedAt,
      durationMs: row.turn.startedAt
        ? Math.max(0, Date.parse(completedAt) - Date.parse(row.turn.startedAt))
        : null,
      terminalReason: outcome,
      ...facts,
    },
    { key: turnEndKey(turnId), digest: digestEnding(ending) }
  );

  const { threadId } = row.turn;
  const events = appendTurnEvents(writer, turnId, threadId, ending.events ?? []);
  events.push(
    appendTurnEvent(writer, {
      turnId,
      threadId,
      requestId: ending.requestId ?? null,
      timestamp: completedAt,
      data: {
        type: 'turn-completed',
        stopReason:
          (edgeId === 'T13' ? undefined : ending.stopReason) ??
          (outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'error' : 'aborted'),
        // The Items have their own records; a reader joins them.
        turn: { ...requireTurn(writer, turnId).turn, items: [] },
      },
    })
  );
  return events;
}

/** Appends events in order to one Turn's stream. */
export function appendTurnEvents(
  writer: HistoryWriter,
  turnId: string,
  threadId: string,
  events: readonly TurnEventInput[]
): RetainedTurnEvent[] {
  return events.map((event) => {
    if (event.data.type === 'turn-completed') refuseHistoryConflict('turn-completed-event');
    return appendTurnEvent(writer, {
      turnId,
      threadId,
      requestId: event.requestId ?? null,
      data: event.data,
    });
  });
}

type TurnEndEdge = 'T2' | 'T3' | 'T6' | 'T7' | 'T9' | 'T10' | 'T11' | 'T13';

function moveTurn(
  writer: HistoryWriter,
  row: TurnRow,
  edgeId: TurnEndEdge | 'T1' | 'T12',
  facts: Readonly<Record<string, unknown>>,
  ending?: { readonly key: string; readonly digest: string }
): void {
  const { waitingGateId: _gate, ...record } = row.record;
  runLifecycleTransition(writer.tx, {
    object: 'Turn',
    ownerModule: 'History',
    edgeId,
    subjectKey: { id: row.turn.id },
    expectedVersion: row.revision,
    originalKey: ending?.key ?? `turn:${edgeId}:${row.turn.id}:${row.revision}`,
    committedAt: writer.now,
    decide: () => ({ authorized: true, patch: { record: { ...record, ...facts } } }),
    intent: (_before, after) => ({
      turnId: row.turn.id,
      edgeId,
      revision: after.revision,
      ...(ending ? { ending: ending.digest } : {}),
    }),
  });
}
