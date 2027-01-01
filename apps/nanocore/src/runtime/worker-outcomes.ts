import { sha256Hex } from '@openkit/protocol/digest';
import {
  decidedGateEffect,
  type OutcomeForAgent,
  outcomeForAgent,
  outcomeItems,
  type ShownOutcome,
  unshownParts,
} from '../history/gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from '../history/gate-records.js';
import type { HistoryReader, HistoryWriter } from '../history/history-events.js';
import { putItems } from '../history/history-items.js';
import {
  historyIntegrityError,
  readItemEntry,
  readTurnRow,
  type TurnRow,
} from '../history/history-records.js';
import { isEndedTurn, itemEffects } from '../history/history-turns.js';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';

/*
 * How a Worker gets the outcome of what it asked (`A-PRT-65`, `A-PRT-67`).
 *
 * The admission of a Turn of the same Agent freezes the ready outcomes of its Thread: they are input of
 * that Turn and of no other one. They count as delivered when the Worker reports the digest of the
 * exact input that it processes. A Turn that never started did not send its input, and the outcomes
 * are free again. After anything else nobody knows, also when the Turn completed, and Core does not
 * send them a second time.
 */

/** How many outcomes one Turn carries. The rest wait for the next one. */
export const OUTCOMES_PER_TURN = 16;

/**
 * Outcomes that a Worker has not received.
 *
 * A decision that a waiting Turn received itself is not one of them, and an approved call has no
 * outcome before it ran.
 */
export const READY_FOR_WORKER = `(
  requester_kind = 'worker' AND state <> 'pending' AND delivery = 'undelivered'
  AND NOT (server_id IS NOT NULL AND resolution = 'granted' AND disposition IS NULL)
  AND (publication_turn_id IS NULL OR publication_turn_id <> raising_turn_id
       OR (server_id IS NOT NULL AND resolution = 'granted'))
)`;

/**
 * Outcomes that start a new Worker Turn on their own.
 *
 * A request that ended only because its own Turn ended (`turn_ended`) never starts another Turn by
 * itself, so finishing, stopping or restarting a Turn never relaunches the Worker. A later Turn
 * admitted for another cause still carries the ended outcome.
 */
export const WAKES_WORKER = `(${READY_FOR_WORKER} AND coalesce(invalidating_event, '') <> 'turn_ended')`;

/** Why a Turn exists that nobody asked for. */
export const outcomeTrigger = (approvals: number, questions: number) => ({
  kind: approvals > 0 ? ('approval-resolution' as const) : ('user-input' as const),
  summary: `Outcomes of requests: ${approvals} approvals, ${questions} questions.`,
});

/**
 * The outcomes that a Turn of this Agent takes as input now, the oldest first.
 *
 * @param userId A Turn that Core starts by itself works for one person, and takes only what the Agent
 * asked on behalf of that person. A Turn that somebody asked for takes them all.
 */
export function readyForWorker(
  tx: StorageReadTx,
  threadId: string,
  agentId: string,
  userId: string | null
): ShownOutcome[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND agent_id = ? AND responsible_user_id = coalesce(?, responsible_user_id)
         AND ${READY_FOR_WORKER}
       ORDER BY coalesce(decided_at, ended_at), request_id LIMIT ${OUTCOMES_PER_TURN}`,
      threadId,
      agentId,
      userId
    )
    .map((gate) => ({ gate, ...unshownParts(tx, gate), unusedBecause: null }));
}

/**
 * A capacity check can start work that never got a Turn. A refused Turn already showed its
 * outcomes and results, so they wait for another event. Check the same batch again at admission.
 */
export function wakesWorker(ready: readonly ShownOutcome[], capacityCheck = false): boolean {
  return ready.some(
    ({ gate, outcome, result }) =>
      gate.invalidating_event !== 'turn_ended' && (!capacityCheck || outcome || result)
  );
}

/** The first request that can wake a Worker in this Thread. */
export function waitingGate(
  tx: StorageReadTx,
  threadId: string,
  capacityCheck = false
): StoredGateRow | undefined {
  const gate = tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE thread_id = ? AND agent_id IS NOT NULL AND ${WAKES_WORKER}
     ORDER BY coalesce(decided_at, ended_at), request_id LIMIT 1`,
    threadId
  );
  if (!capacityCheck || !gate?.agent_id) return gate;
  const ready = readyForWorker(tx, threadId, gate.agent_id, gate.responsible_user_id);
  return wakesWorker(ready, capacityCheck) ? gate : undefined;
}

/** Lifecycle subjects of `freezeOutcomes`. */
export function freezeOutcomesEffects(
  { tx, owner }: HistoryReader,
  turnId: string,
  ready: readonly ShownOutcome[]
): LifecycleEffect[] {
  // The effects name the Items and their states. Who acts, and when, does not matter here.
  const actor = { kind: 'system', id: 'core', responsibleUserId: null } as const;
  const items = ready.flatMap((one) =>
    outcomeItems({ owner, now: '' }, { id: turnId, actor }, one)
  );
  return [...itemEffects(tx, items), ...ready.map(({ gate }) => decidedGateEffect(gate))];
}

/** Makes these outcomes input of a Turn that the same write admits, and shows them on it. */
export function freezeOutcomes(
  writer: HistoryWriter,
  { turn }: TurnRow,
  ready: readonly ShownOutcome[],
  cause: 'outcome' | 'carried'
): void {
  const shownBy = { id: turn.id, actor: turn.triggerActor };
  putItems(
    writer,
    turn.id,
    ready.flatMap((one) => outcomeItems(writer, shownBy, one))
  );
  for (const { gate, outcome } of ready)
    recordDelivery(writer, gate, {
      ...(outcome ? { publicationTurnId: turn.id } : {}),
      delivery: 'frozen',
      deliveryTurnId: turn.id,
      deliveryCause: cause,
    });
}

/** Outcomes of a Thread whose Turn has ended, while nobody recorded what that means for them. */
export function endedDeliveries(
  tx: HistoryReader['tx'],
  owner: HistoryReader['owner'],
  threadId: string
): { readonly gate: StoredGateRow; readonly turn: TurnRow }[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND delivery = 'frozen'`,
      threadId
    )
    .flatMap((gate) => {
      const turn = readTurnRow(tx, owner, gate.delivery_turn_id ?? '');
      return turn && isEndedTurn(turn.state) ? [{ gate, turn }] : [];
    });
}

/**
 * Records what the end of its Turn means for one outcome.
 *
 * @returns Whether the Turn existed only for its outcomes and never started. Starting another one at
 * once would repeat the same failure.
 */
export function settleDelivery(
  writer: Pick<HistoryWriter, 'tx' | 'now'>,
  { gate, turn }: { readonly gate: StoredGateRow; readonly turn: TurnRow },
  threadIsActive: boolean
): boolean {
  // Execution records the start of a Turn before it sends anything to the Worker.
  if (turn.turn.startedAt !== null) {
    recordDelivery(writer, gate, { delivery: 'delivery-unknown' });
    return false;
  }
  recordDelivery(
    writer,
    gate,
    threadIsActive
      ? { delivery: 'undelivered', deliveryTurnId: null, deliveryCause: null }
      : { delivery: 'closed-out' }
  );
  return gate.delivery_cause === 'outcome';
}

/** Records one fact about the delivery of a decided request. */
export function recordDelivery(
  { tx, now }: Pick<HistoryWriter, 'tx' | 'now'>,
  gate: StoredGateRow,
  facts: Omit<GateFactPatch, 'updatedAt'>
): void {
  runObjectFactWrite(tx, {
    kind: 'fact',
    object: 'Gate',
    ownerModule: 'History',
    subjectKey: { requestId: gate.request_id },
    expectedVersion: gate.updated_at,
    originalKey: `gate-delivery:${gate.request_id}:${gate.updated_at}`,
    requestId: gate.request_id,
    committedAt: now,
    decide: () => ({ authorized: true, patch: { ...facts, updatedAt: now } }),
  });
}

/** The outcomes that are input of one Turn. */
export interface DeliveredOutcomes {
  /** The Item of the first request. */
  readonly requestItemId: string;
  readonly outcomes: readonly OutcomeForAgent[];
}

export function outcomesInTurn(
  { tx, owner }: Pick<HistoryReader, 'tx' | 'owner'>,
  turnId: string
): DeliveredOutcomes | null {
  const gates = deliveredBy(tx, turnId);
  const [first] = gates;
  const promptOf = ({ kind, request_item_id }: StoredGateRow): string | null => {
    if (kind !== 'user-input') return null;
    const entry = readItemEntry(tx, owner, request_item_id)?.entry;
    if (!entry || !('value' in entry) || entry.value.type !== 'user-input-request')
      throw historyIntegrityError('request-item');
    return entry.value.prompt;
  };
  return first
    ? {
        requestItemId: first.request_item_id,
        outcomes: gates.map((gate) => outcomeForAgent(gate, promptOf(gate))),
      }
    : null;
}

const deliveredBy = (tx: StorageReadTx, turnId: string) =>
  tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE delivery_turn_id = ?
     ORDER BY coalesce(decided_at, ended_at), request_id`,
    turnId
  );

/** Whether outcomes of earlier requests are input of a Turn. */
export const carriesOutcomes = (tx: StorageReadTx, turnId: string): boolean =>
  deliveredBy(tx, turnId).length > 0;

/** The outcomes of a Turn that its Worker has not confirmed yet. */
export const unconfirmed = (tx: StorageReadTx, turnId: string): StoredGateRow[] =>
  deliveredBy(tx, turnId).filter(({ delivery }) => delivery !== 'delivered');

/** Names the exact outcomes of a Turn, in their order. */
export const outcomesDigest = (outcomes: readonly OutcomeForAgent[]): string =>
  sha256Hex(JSON.stringify(outcomes));
