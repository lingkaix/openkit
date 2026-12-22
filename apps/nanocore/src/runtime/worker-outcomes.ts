import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import {
  decidedGateEffect,
  outcomeItems,
  outcomeText,
  type ShownOutcome,
  unshownParts,
} from './gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import type { HistoryReader, HistoryWriter } from './history-events.js';
import { putItems } from './history-items.js';
import { readTurnRow, type TurnRow } from './history-records.js';
import { isEndedTurn, itemEffects } from './history-turns.js';

/*
 * How a Worker gets the outcome of what it asked (`A-PRT-65`, `A-PRT-67`).
 *
 * The admission of a Turn of the same Agent freezes the ready outcomes of its Thread: they are input of
 * that Turn and of no other one. What the Turn did decides what became of them, so nothing else has
 * to report it. Only a Turn that completed has processed its input. A Turn that never started did not
 * send it, and the outcomes are free again. After anything else nobody knows, and Core does not send
 * them a second time.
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

/** Why a Turn exists that nobody asked for. */
export const outcomeTrigger = (approvals: number, questions: number) => ({
  kind: approvals > 0 ? ('approval-resolution' as const) : ('user-input' as const),
  summary: `Outcomes of requests: ${approvals} approvals, ${questions} questions.`,
});

/** The outcomes that a Turn of this Agent takes as input now, the oldest first. */
export function readyForWorker(
  tx: StorageReadTx,
  threadId: string,
  agentId: string
): ShownOutcome[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND agent_id = ? AND ${READY_FOR_WORKER}
       ORDER BY coalesce(decided_at, ended_at), request_id LIMIT ${OUTCOMES_PER_TURN}`,
      threadId,
      agentId
    )
    .map((gate) => ({ gate, ...unshownParts(tx, gate), unusedBecause: null }));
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
  if (turn.state === 'Completed') {
    recordDelivery(writer, gate, { delivery: 'delivered' });
    return false;
  }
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
  /** What the Worker is told. It is the same at every read. */
  readonly text: string;
}

export function outcomesInTurn(tx: StorageReadTx, turnId: string): DeliveredOutcomes | null {
  const gates = tx.all<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE delivery_turn_id = ?
     ORDER BY coalesce(decided_at, ended_at), request_id`,
    turnId
  );
  const [first] = gates;
  return first
    ? {
        requestItemId: first.request_item_id,
        text: ['Results of your earlier requests in this Thread:', ...gates.map(outcomeText)].join(
          '\n\n'
        ),
      }
    : null;
}
