import type { ActorRef, Item, ReasoningEffort, Thread, Turn } from '@openkit/protocol';
import type { CommittedConfigRevisionRef } from '../config/config-spine-contract.js';
import { contentMount } from '../storage/content-body.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { deliverOutcomes } from './gate-delivery.js';
import type { TurnMetadata, TurnRow } from './history-records.js';
import type { PlainThreadFacts, TurnEnding, TurnFacts } from './history-turns.js';
import {
  historyWriteOperations,
  type StartedWorkerTurn,
  type WithheldWorkerOutcomes,
} from './history-write-operations.js';
import type {
  StoredKnowledgeMaintenance,
  StoredKnowledgeTrace,
} from './retained-work-metadata-v1.js';
import { type HistoryScope, historyTarget } from './work-history.js';

/*
 * A Turn's events are not an input. History composes them from what these writes store, and live
 * readers wake after the commit (`watchTurnEvents`).
 */

const operations = historyWriteOperations.ops;

/** How long a stopped Turn waits for the result of a running effect before it ends without one. */
const DEFAULT_ABORT_WAIT_MS = 30_000;

async function writer(scope: HistoryScope, requestId: string | null = null) {
  const target = await historyTarget(scope, 'write');
  const client = getCoreStorageClient(scope.dataRoot);
  const request = {
    owner: scope.owner,
    caller: scope.caller,
    contentRoot: contentMount(scope.dataRoot, scope.owner).root,
    requestId,
  };
  return { target, client, request, options: { signal: scope.signal } };
}

/** Creates one Thread. A person may create a private Thread only for themselves. */
export async function createThread(scope: HistoryScope, thread: Thread): Promise<Thread> {
  const { client, target, request, options } = await writer(scope);
  return (await client.write(target, operations.threadCreate, { ...request, thread }, options))
    .value;
}

/**
 * Changes facts of one visible Thread.
 *
 * @param replaces The name that the caller has read. When the Thread is closed or has another name by
 *   now, nothing changes and the answer is the Thread as it is.
 */
export async function updateThread(
  scope: HistoryScope,
  threadId: string,
  facts: PlainThreadFacts,
  replaces: string | null = null
): Promise<Thread> {
  const { client, target, request, options } = await writer(scope);
  const input = { ...request, threadId, facts, replaces };
  return (await client.write(target, operations.threadUpdate, input, options)).value;
}

/** A Turn to admit. Its identity makes a repeat of the same admission return the first Turn. */
export interface NewTurn {
  readonly turn: Omit<Turn, 'items' | 'status'>;
  /** Text that the Thread shows as its latest input. */
  readonly preview: string;
  /** Run at once. Leave it out when a scheduler hands the Turn to a worker. */
  readonly start?: boolean | undefined;
  /** The capture setting at admission. A Turn without it says that the setting is not known. */
  readonly captureCoverage?: TurnRow['stored']['captureCoverage'];
  /** Request that caused the write; the Turn's events carry it. */
  readonly requestId?: string | null | undefined;
}

/** Admits one Turn. Refuses with `thread_busy` while another Turn of the Thread is not finished. */
export async function createTurn(scope: HistoryScope, input: NewTurn): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope, input.requestId);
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
  return value;
}

/** Core-only Automation Turn admission bound to one committed Workspace occurrence. */
export interface NewAutomationTurn {
  readonly queueEntryId: string;
  readonly generation: number;
  readonly turnId: string;
  readonly threadId: string;
  readonly triggerActor: Extract<ActorRef, { readonly kind: 'automation' }>;
  readonly agentId: string;
  readonly agentProfileId: string | null;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  /** The capture setting that applies to the Workspace at admission. */
  readonly captureCoverage: NonNullable<TurnRow['stored']['captureCoverage']>;
  /** Exact selective S2 standing configuration revisions admitted for this Automation Turn. */
  readonly configRefs?: readonly CommittedConfigRevisionRef[] | undefined;
  readonly requestId?: string | null | undefined;
}

/** Admits one Automation Turn strictly from its committed Core queue reservation and Workspace occurrence after live User and membership verification. */
export async function createAutomationTurn(
  scope: HistoryScope,
  input: NewAutomationTurn
): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope, input.requestId);
  if (target.scope !== 'workspace' || scope.owner.kind !== 'workspace') {
    throw new Error('Automation Turns require a Workspace History scope.');
  }
  const { value } = await client.write(
    target,
    operations.turnCreateForAutomation,
    {
      ...request,
      owner: scope.owner,
      queueEntryId: input.queueEntryId,
      generation: input.generation,
      turnId: input.turnId,
      threadId: input.threadId,
      triggerActor: input.triggerActor,
      agentId: input.agentId,
      agentProfileId: input.agentProfileId,
      captureCoverage: input.captureCoverage,
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.configRefs !== undefined ? { configRefs: input.configRefs } : {}),
    },
    options
  );
  return value;
}

/**
 * What one step of a live Turn adds. Everything in it commits together or not at all.
 *
 * Each step stores its open Items in full, so record growing text at intervals, not per fragment.
 */
export interface TurnStep {
  /** Move a queued Turn to running first. */
  readonly start?: boolean | undefined;
  readonly facts?: TurnFacts | undefined;
  readonly items?: readonly Item[] | undefined;
  /** The stored trace of Knowledge that the Turn is given next. */
  readonly knowledgeTrace?: StoredKnowledgeTrace | undefined;
  /** Core-internal Knowledge maintenance frontier and waiting-tell state recorded on the Turn. */
  readonly knowledgeMaintenance?: StoredKnowledgeMaintenance | undefined;
  /** Request that caused the write; the Turn's events carry it. */
  readonly requestId?: string | null | undefined;
}

/** Records one step of a live Turn. */
export async function recordTurn(
  scope: HistoryScope,
  turnId: string,
  step: TurnStep
): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope, step.requestId);
  // The whole step goes to History, which refuses a field that it does not know.
  const input = {
    ...step,
    ...request,
    turnId,
    start: step.start ?? false,
    facts: step.facts ?? {},
    items: step.items ?? [],
  };
  return (await client.write(target, operations.turnRecord, input, options)).value;
}

/** Starts the queued Turn of a Worker, and fixes what it may use of these tool servers. */
export async function startWorkerTurn(
  scope: HistoryScope,
  turnId: string,
  servers: readonly { readonly id: string; readonly allowedTools: readonly string[] }[],
  requestId: string,
  withheld?: WithheldWorkerOutcomes
): Promise<StartedWorkerTurn> {
  const { client, target, request, options } = await writer(scope, requestId);
  const input = {
    ...request,
    turnId,
    ...(withheld ? { withheld } : {}),
    servers: servers.map(({ id, allowedTools }) => ({ id, allowedTools: [...allowedTools] })),
  };
  return (await client.write(target, operations.turnStartWorker, input, options)).value;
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
): Promise<TurnMetadata> {
  const { client, target, request, options } = await writer(scope, input.requestId);
  const abortDeadlineAt =
    input.abortDeadlineAt ?? new Date(Date.now() + DEFAULT_ABORT_WAIT_MS).toISOString();
  const { value } = await client.write(
    target,
    operations.turnCancel,
    {
      ...request,
      turnId,
      outcome: input.outcome,
      abortDeadlineAt,
    },
    options
  );
  await afterTurn(scope, value);
  return value;
}

/** An idle Thread shows what became of its requests. A Turn that still stops is not over yet. */
async function afterTurn({ dataRoot, owner }: HistoryScope, turn: TurnMetadata): Promise<void> {
  if (owner.kind === 'workspace' && turn.completedAt !== null)
    await deliverOutcomes(dataRoot, owner.workspaceId, turn.threadId);
}

/**
 * Ends a Turn with its final Items.
 *
 * Success needs every Item sealed. Any other ending seals open Items as failed with an unknown
 * outcome. A Turn whose stop was requested earlier ends as stopped, whatever `ending` says.
 */
export async function endTurn(
  scope: HistoryScope,
  turnId: string,
  ending: TurnEnding & { readonly requestId?: string | null | undefined }
): Promise<TurnMetadata> {
  const { requestId, ...rest } = ending;
  // Resolve the selected generation even during a drain. The worker admits only the registered ending.
  const target = await historyTarget(scope, 'read');
  const { owner, caller, dataRoot, signal } = scope;
  const input = {
    owner,
    caller,
    contentRoot: contentMount(dataRoot, owner).root,
    requestId: requestId ?? null,
    turnId,
    ending: { ...rest, items: [...(rest.items ?? [])] },
  };
  const { value } = await getCoreStorageClient(dataRoot).write(target, operations.turnEnd, input, {
    signal,
  });
  await afterTurn(scope, value);
  return value;
}
