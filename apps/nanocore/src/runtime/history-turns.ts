import { isDeepStrictEqual } from 'node:util';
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
import {
  GIVEN_TURN_FILES_FEATURE,
  type StoredKnowledgeMaintenance,
  type StoredKnowledgeTrace,
  TURN_KNOWLEDGE_FEATURE,
  type TurnState,
} from '../storage/retained-work-metadata-v1.js';
import {
  type ObservationCutoff,
  WORK_OBSERVATION_TRUNCATION_FEATURE,
} from '../storage/work-observation-collection.js';
import { claimAgent, releaseAgent, releaseEffects } from './agent-turns.js';
import { endPendingGatesOfTurn, pendingGateEffects } from './gate-records.js';
import {
  type HistoryReader,
  type HistoryWriter,
  publishTurnEnd,
  publishTurnStart,
  refuseHistoryConflict,
} from './history-events.js';
import {
  isOpenEffect,
  putItems,
  readOpenItems,
  sealInterruptedItem,
  unrecordedItems,
} from './history-items.js';
import {
  readActiveTurnRow,
  readThreadRow,
  readTurnRow,
  type ThreadRow,
  type TurnMetadata,
  type TurnRow,
} from './history-records.js';
import { closeTurnObservations } from './turn-observation-writes.js';
import {
  recordTranscriptCheck,
  recordWorkerRunEvidence,
  type WorkerTranscriptCheck,
} from './worker-transcript-evidence.js';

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

/**
 * Thread facts that change on their own. Whether a Thread takes work is not one of them: closing it
 * also closes its requests, which only its command does.
 */
export type PlainThreadFacts = Pick<ThreadFacts, 'name' | 'updatedAt'>;

/** How a Turn ends. */
export interface TurnEnding {
  readonly outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  readonly error?: Turn['error'] | undefined;
  /** The limit that stopped the work of a completed Turn. */
  readonly limit?: 'length' | 'budget_exhausted' | undefined;
  readonly completedAt?: string | undefined;
  /** Final Items, each one sealed, recorded before the Turn ends. */
  readonly items?: readonly Item[] | undefined;
  /** What Core got of the transcript of the Worker, and what it found. */
  readonly transcript?: WorkerTranscriptCheck | undefined;
  /** Present only when the Host proved that the Sandbox of this Turn is gone. */
  readonly sandboxReleased?: boolean | undefined;
  /** The package placed for this Worker, when one was placed. */
  readonly packageSnapshotId?: string | undefined;
  /** The launch of that package. */
  readonly launchId?: string | undefined;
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
    /** The Turn that keeps the files of this one. By default they lie beside this Turn. */
    readonly fileInputsTurn?: TurnRow['stored']['fileInputsTurn'];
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
          knowledgeTraces: [],
          ...(input.captureCoverage ? { captureCoverage: input.captureCoverage } : {}),
          ...(input.fileInputsTurn ? { fileInputsTurn: input.fileInputsTurn } : {}),
          // An older reader may guess neither where the files are nor that nothing was given.
          requiredFeatures: [
            TURN_KNOWLEDGE_FEATURE,
            ...(input.fileInputsTurn ? [GIVEN_TURN_FILES_FEATURE] : []),
          ],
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
  const agentScope = claimAgent(writer, row);
  moveTurn(writer, row, 'T1', {
    startedAt: row.turn.startedAt ?? writer.now,
    ...(agentScope ? { agentScope } : {}),
  });
  publishTurnStart(writer, turnId);
}

/** Whether a Turn does not have all of these facts yet. */
export function changesTurnFacts(row: TurnRow, facts: TurnFacts): boolean {
  return Object.entries(facts).some(([key, value]) => !isDeepStrictEqual(row.record[key], value));
}

/** Changes facts of a live Turn. */
export function updateTurnFacts(writer: HistoryWriter, turnId: string, facts: TurnFacts): void {
  const row = requireTurn(writer, turnId);
  if (!changesTurnFacts(row, facts)) return;
  if (
    (row.state !== 'Queued' || row.stored.agentScope || row.turn.startedAt) &&
    Object.hasOwn(facts, 'agentId') &&
    facts.agentId !== row.turn.agentId
  )
    refuseHistoryConflict('started-turn-agent');
  if (contextInfluenceWasCleared(row.turn, { ...row.turn, ...facts })) {
    refuseHistoryConflict('influence-cleared');
  }
  writeTurnFacts(writer, row, facts);
}

/** Whether a Turn already names this trace with these bytes. */
export function namesKnowledgeTrace({ stored }: TurnRow, trace: StoredKnowledgeTrace): boolean {
  return (stored.knowledgeTraces ?? []).some((known) => isDeepStrictEqual(known, trace));
}

/** Names a trace on a live Turn, which is given what the trace holds from now on. */
export function addKnowledgeTrace(
  writer: HistoryWriter,
  turnId: string,
  trace: StoredKnowledgeTrace
): void {
  const row = requireTurn(writer, turnId);
  const { knowledgeTraces } = row.stored;
  // What an unknown list leaves out would look complete with this one in it.
  if (!knowledgeTraces) refuseHistoryConflict('knowledge-traces-unknown');
  if (namesKnowledgeTrace(row, trace)) return;
  if (knowledgeTraces.some(({ id }) => id === trace.id)) refuseHistoryConflict('knowledge-trace');
  writeTurnFacts(writer, row, { knowledgeTraces: [...knowledgeTraces, trace] });
}

/** Whether a Turn already holds this exact Core-internal Knowledge maintenance state. */
export function hasKnowledgeMaintenance(
  { stored }: TurnRow,
  knowledgeMaintenance: StoredKnowledgeMaintenance
): boolean {
  return isDeepStrictEqual(stored.knowledgeMaintenance, knowledgeMaintenance);
}

/** Records Core-internal Knowledge maintenance frontier and waiting-tell state on a live Turn. */
export function setKnowledgeMaintenance(
  writer: HistoryWriter,
  turnId: string,
  knowledgeMaintenance: StoredKnowledgeMaintenance
): void {
  const row = requireTurn(writer, turnId);
  if (
    knowledgeMaintenance.learnedThroughAdmissionOrder !== undefined &&
    knowledgeMaintenance.learnedThroughAdmissionOrder >= row.admissionOrder
  ) {
    refuseHistoryConflict('knowledge-maintenance-frontier');
  }
  if (hasKnowledgeMaintenance(row, knowledgeMaintenance)) return;
  writeTurnFacts(writer, row, { knowledgeMaintenance });
}

/** Says for good which observation of a live Turn was the first that its record had no room for. */
export function closeTurnIntake(
  writer: Pick<HistoryWriter, 'tx' | 'now'>,
  row: TurnRow,
  observationCutoff: ObservationCutoff
): void {
  if (row.record.observationCutoff !== undefined) refuseHistoryConflict('intake-closed');
  const requiredFeatures = [
    ...new Set([
      ...(row.stored.requiredFeatures ?? []),
      'openkit.work-observations.v1',
      WORK_OBSERVATION_TRUNCATION_FEATURE,
    ]),
  ];
  writeTurnFacts(writer, row, { observationCutoff, requiredFeatures });
}

function writeTurnFacts(
  writer: Pick<HistoryWriter, 'tx' | 'now'>,
  row: TurnRow,
  facts: Readonly<Record<string, unknown>>
): void {
  const { id } = row.turn;
  runObjectFactWrite(writer.tx, {
    kind: 'fact',
    object: 'Turn',
    ownerModule: 'History',
    subjectKey: { id },
    expectedVersion: row.revision,
    originalKey: `turn-facts:${id}:${row.revision}`,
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
  }
): void {
  const row = requireTurn(writer, turnId);
  // The Turn had its own outcome before the stop arrived, so nothing was stopped.
  if (isEndedTurn(row.state)) refuseHistoryConflict('turn-ended');
  if (row.state === 'Cancelling') return;
  if (row.state === 'Running') {
    const effect = readOpenItems(writer, turnId).find(isOpenEffect);
    if (effect) {
      moveTurn(writer, row, 'T12', {
        cancel_reason: input.outcome,
        abort_deadline_at: input.abortDeadlineAt,
      });
      return;
    }
  }
  endTurn(writer, turnId, { outcome: input.outcome });
}

/**
 * Whether a stop changes a Turn at once. A Worker that works between two effects has to stop first,
 * and its executor then ends the Turn with what it knows.
 */
export function stopsAtOnce(reader: HistoryReader, { state, turn }: TurnRow): boolean {
  return (
    state === 'Queued' ||
    state === 'Waiting' ||
    // The Turn then waits in Cancelling, so that a late result cannot turn it into a success.
    (state === 'Running' && readOpenItems(reader, turn.id).some(isOpenEffect))
  );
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
    ...releaseEffects(reader, row),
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
    // A request that can outlive a completed Turn stays open (`A-PRT-65`); Turn-bound approvals end (`A-POL-106`).
    ...(reader.owner.kind === 'workspace'
      ? pendingGateEffects(reader.tx, turnId, { completed: end === 'Completed' })
      : []),
  ];
}

const ENDING_EDGES = {
  Queued: { failed: 'T2', cancelled: 'T3' },
  Running: { completed: 'T9', failed: 'T10', cancelled: 'T11' },
  Waiting: { failed: 'T6', cancelled: 'T7' },
  Cancelling: { cancelled: 'T13' },
} as const;

const isStop = ({ outcome }: TurnEnding) => outcome === 'cancelled' || outcome === 'interrupted';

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
 * Ends a Turn with its final Items and publishes the end.
 *
 * Every ending of a Turn goes through here, so each one leaves the same complete history. `facts`
 * are stored fields that only the caller's kind of ending has.
 */
export function endTurn(
  writer: HistoryWriter,
  turnId: string,
  ending: TurnEnding,
  facts: Readonly<Record<string, unknown>> = {}
): void {
  if (ending.limit && ending.outcome !== 'completed') refuseHistoryConflict('ending-limit');
  const before = requireTurn(writer, turnId);
  if (isEndedTurn(before.state)) {
    // The first ending stands. Its exact repeat publishes nothing again; anything else is refused,
    // because the ended Turn can no longer record it.
    if (!isRepeatedEnding(writer.tx, turnId, ending)) refuseHistoryConflict('turn-ended');
    return;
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
      completed: edgeId === 'T9',
      reason: 'cancelled',
      endingActor: { kind: 'system', id: 'system:turn-ending' },
      now: writer.now,
    });
  }

  closeTurnObservations(writer.tx, writer.owner, turnId, writer.now);

  const row = requireTurn(writer, turnId);
  const completedAt = ending.completedAt ?? writer.now;
  moveTurn(
    writer,
    row,
    edgeId,
    {
      // A late success or failure is no longer the reason; a stop that says why is.
      error: edgeId === 'T13' && !isStop(ending) ? null : (ending.error ?? null),
      completedAt,
      durationMs: row.turn.startedAt
        ? Math.max(0, Date.parse(completedAt) - Date.parse(row.turn.startedAt))
        : null,
      terminalReason: outcome === 'completed' ? (ending.limit ?? outcome) : outcome,
      ...facts,
    },
    { key: turnEndKey(turnId), digest: digestEnding(ending) }
  );
  if (ending.transcript) recordTranscriptCheck(writer, turnId, ending.transcript);
  recordWorkerRunEvidence(writer, turnId, {
    packageSnapshotId: ending.packageSnapshotId ?? ending.transcript?.packageSnapshotId ?? null,
    launchId: ending.launchId ?? ending.transcript?.launchId ?? null,
    sandboxReleased: ending.sandboxReleased === true,
    outcome,
  });
  releaseAgent(writer, before);
  publishTurnEnd(writer, turnId);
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
    evidence: { generation: writer.generation },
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
