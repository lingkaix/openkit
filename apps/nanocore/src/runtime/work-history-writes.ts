import type { Item, Thread, Turn } from '@openkit/protocol';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { RetainedTurnEvent, TurnMetadata, TurnRow } from './history-records.js';
import type { ThreadFacts, TurnEnding, TurnEventInput, TurnFacts } from './history-turns.js';
import { historyWriteOperations, type TurnWritten } from './history-write-operations.js';
import { type HistoryScope, historyTarget, joinTurnItems } from './work-history.js';

const operations = historyWriteOperations.ops;

/** How long a stopped Turn waits for the result of a running effect before it ends without one. */
const DEFAULT_ABORT_WAIT_MS = 30_000;

async function writer(scope: HistoryScope) {
  const target = await historyTarget(scope, 'write');
  const client = getCoreStorageClient(scope.dataRoot);
  const request = {
    owner: scope.owner,
    caller: scope.caller,
    contentRoot: contentMount(scope.dataRoot, scope.owner).root,
  };
  return { target, client, request, options: { signal: scope.signal } };
}

/** Creates one Thread. A person may create a private Thread only for themselves. */
export async function createThread(scope: HistoryScope, thread: Thread): Promise<Thread> {
  const { client, target, request, options } = await writer(scope);
  return (await client.write(target, operations.threadCreate, { ...request, thread }, options))
    .value;
}

/** Changes facts of one visible Thread. */
export async function updateThread(
  scope: HistoryScope,
  threadId: string,
  facts: ThreadFacts
): Promise<Thread> {
  const { client, target, request, options } = await writer(scope);
  const input = { ...request, threadId, facts };
  return (await client.write(target, operations.threadUpdate, input, options)).value;
}

/** A Turn to admit. Its identity makes a repeat of the same admission return the first Turn. */
export interface NewTurn {
  readonly turn: Omit<Turn, 'items' | 'status'>;
  /** Text that the Thread shows as its latest input. */
  readonly preview: string;
  /** Run at once. Leave it out when a scheduler hands the Turn to a worker. */
  readonly start?: boolean | undefined;
  readonly captureCoverage?: TurnRow['stored']['captureCoverage'];
}

/** Admits one Turn. Refuses with `thread_busy` while another Turn of the Thread is not finished. */
export async function createTurn(scope: HistoryScope, input: NewTurn): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope);
  const { value } = await client.write(
    target,
    operations.turnCreate,
    {
      ...request,
      turn: input.turn,
      preview: input.preview,
      start: input.start ?? false,
      captureCoverage: input.captureCoverage ?? null,
    },
    options
  );
  return value.turn;
}

/** What one step of a live Turn adds. Everything in it commits together or not at all. */
export interface TurnStep {
  /** Move a queued Turn to running first. */
  readonly start?: boolean | undefined;
  readonly facts?: TurnFacts | undefined;
  readonly items?: readonly Item[] | undefined;
  readonly events?: readonly TurnEventInput[] | undefined;
}

/** Records one step of a live Turn, then publishes its events to live listeners. */
export async function recordTurn(
  scope: HistoryScope,
  turnId: string,
  step: TurnStep
): Promise<TurnWritten> {
  const { client, target, request, options } = await writer(scope);
  const { value } = await client.write(
    target,
    operations.turnRecord,
    {
      ...request,
      turnId,
      start: step.start ?? false,
      facts: step.facts ?? {},
      items: step.items ?? [],
      events: step.events ?? [],
    },
    options
  );
  return publish(scope, turnId, value);
}

/**
 * Stops a Turn on request.
 *
 * The returned Turn is still running when an effect outside Core has no result yet: its executor
 * must stop the effect and then call `endTurn` with what it knows.
 */
export async function cancelTurn(
  scope: HistoryScope,
  turnId: string,
  input: {
    readonly outcome: 'cancelled' | 'interrupted';
    readonly requestId?: string | null | undefined;
    readonly abortDeadlineAt?: string | undefined;
  }
): Promise<TurnWritten> {
  const { client, target, request, options } = await writer(scope);
  const abortDeadlineAt =
    input.abortDeadlineAt ?? new Date(Date.now() + DEFAULT_ABORT_WAIT_MS).toISOString();
  const { value } = await client.write(
    target,
    operations.turnCancel,
    {
      ...request,
      turnId,
      outcome: input.outcome,
      requestId: input.requestId ?? null,
      abortDeadlineAt,
    },
    options
  );
  return publish(scope, turnId, value);
}

/**
 * Ends a Turn with its final Items and closing event.
 *
 * Success needs every Item sealed. Any other ending seals open Items as failed with an unknown
 * outcome. A Turn whose stop was requested earlier ends as stopped, whatever `ending` says.
 */
export async function endTurn(
  scope: HistoryScope,
  turnId: string,
  ending: TurnEnding
): Promise<TurnWritten> {
  const { client, target, request, options } = await writer(scope);
  const input = { ...request, turnId, ending: { ...ending, items: [...(ending.items ?? [])] } };
  const { value } = await client.write(target, operations.turnEnd, input, options);
  return publish(scope, turnId, value);
}

/** Receives a Turn's events after they are durable, in stream order. */
export type TurnListener = (event: RetainedTurnEvent) => void;

const listeners = new Map<string, Set<TurnListener>>();

function listenerKey(scope: HistoryScope, turnId: string): string {
  return `${scope.dataRoot}\n${turnId}`;
}

/**
 * Subscribes to a Turn's new events. Read the Turn first: subscribing checks no authority.
 *
 * Subscribe before you read the past events, and drop repeats by `sequence`, so none is missed.
 */
export function addTurnListener(
  scope: HistoryScope,
  turnId: string,
  listener: TurnListener
): () => void {
  const key = listenerKey(scope, turnId);
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
  };
}

async function publish(
  scope: HistoryScope,
  turnId: string,
  written: TurnWritten
): Promise<TurnWritten> {
  const key = listenerKey(scope, turnId);
  for (const event of written.events) {
    if (!listeners.has(key)) break;
    // The write is committed: a failed Item read or listener must not report it as failed.
    const joined = await joinTurnItems(scope, event).catch(() => event);
    for (const listener of [...(listeners.get(key) ?? [])]) {
      try {
        listener(joined);
      } catch (error) {
        console.error(`A listener of Turn ${turnId} failed.`, error);
      }
    }
  }
  return written;
}
