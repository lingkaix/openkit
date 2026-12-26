import { TurnIdSchema } from '@openkit/protocol';
import {
  endedDeliveries,
  OUTCOMES_PER_TURN,
  outcomeTrigger,
  READY_FOR_WORKER,
  recordDelivery,
  settleDelivery,
  WAKES_WORKER,
} from '../runtime/worker-outcomes.js';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import type { LifecycleEffect } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import { CONFIRMED_HANDOFF } from './assistant-handoff.js';
import {
  decidedGateEffect,
  hasUnshownInvalidation,
  isUnfinished,
  type ShownOutcome,
  showOutcomes,
  showOutcomesEffects,
  unshownParts,
} from './gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { type HistoryRequest, historyDbKey, parseHistoryRequest } from './history-operations.js';
import { readActiveTurnRow, readThreadRow, readTurnRow } from './history-records.js';

/*
 * Delivery of outcomes that no agent receives (`A-PRT-65`, `A-PRT-66`, `A-PRT-69`, `A-PRT-70`).
 *
 * The requester is a person or an Automation, or a Worker that cannot run any more, or an approval of
 * anybody lost its ground before it was used. Or the Assistant proposed work that does not start. A Core-local Turn shows them, and its completion in the
 * same write is the proof of delivery. Any other outcome for an agent stays undelivered here: a Turn
 * of that agent takes it as input.
 */

/**
 * Rows that may owe their Thread an Item. A decision that a waiting Turn received itself is not one of
 * them: it is input of that Turn. Work that a person confirmed is shown by its start, never here.
 * `readyOutcomes` decides what is really missing.
 */
const CANDIDATE = `(
  (state <> 'pending' AND delivery = 'undelivered'
    AND requester_kind IN ('person', 'automation', 'assistant') AND NOT ${CONFIRMED_HANDOFF}
    AND (publication_turn_id IS NULL OR (server_id IS NOT NULL AND resolution = 'granted'))
    AND NOT (claim = 'claimed' AND disposition IS NULL))
  OR (kind = 'approval' AND server_id IS NULL AND governed_intent_json IS NOT NULL
      AND resolution = 'granted' AND disposition = 'denied-not-executed'
      AND invalidation_turn_id IS NULL AND delivery <> 'closed-out')
)`;

interface DeliverRequest extends HistoryRequest {
  readonly contentRoot: string;
  readonly threadId: string;
  readonly turnId: string;
  /** Whose outcomes nobody can receive any more. */
  readonly lost: LostRequester | null;
  /** Shows nothing yet while an agent waits for an outcome: its Turn goes first. */
  readonly agentsFirst: boolean;
}

/** An Agent that is gone, or that may not act for this person any more. */
export interface LostRequester {
  readonly agentId: string;
  readonly userId: string;
}

/** What one step of a delivery did. */
export interface DeliveryStep {
  /** Another step can find more to do. */
  readonly more: boolean;
  /** A Turn that existed only for its outcomes never started, so none may follow it at once. */
  readonly held: boolean;
  /** An agent waits for an outcome, so nothing is shown yet. */
  readonly agentWaits: boolean;
}

/** The outcome of a Worker that Core offers to that Worker next. */
export interface WaitingWorker extends LostRequester {
  /** The setup of the Turn that asked. */
  readonly profileId: string | null;
}

interface ReadyOutcome extends ShownOutcome {
  /** What this Turn does with the outcome itself. Null when it shows only a later invalidation. */
  readonly delivery: 'delivered' | 'closed-out' | null;
}

type WaitingWorkerRequest = HistoryRequest & { readonly threadId: string };

/** The outcome that an Agent of this Thread takes first. */
const waitingGate = (tx: StorageReadTx, threadId: string): StoredGateRow | undefined =>
  tx.get<StoredGateRow>(
    `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
     WHERE thread_id = ? AND agent_id IS NOT NULL AND ${WAKES_WORKER}
     ORDER BY coalesce(decided_at, ended_at), request_id LIMIT 1`,
    threadId
  );

function readyOutcomes(tx: StorageReadTx, input: DeliverRequest): ReadyOutcome[] {
  const thread = readThreadRow(tx, input.owner, input.threadId);
  if (thread?.thread.status !== 'active' || readActiveTurnRow(tx, input.owner, input.threadId))
    return [];
  if (input.agentsFirst && waitingGate(tx, input.threadId)) return [];
  const lost = input.lost ?? { agentId: '', userId: '' };
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE thread_id = ? AND (${CANDIDATE}
         OR (${READY_FOR_WORKER} AND agent_id = ? AND responsible_user_id = ?))
       ORDER BY coalesce(decided_at, ended_at), request_id LIMIT ${OUTCOMES_PER_TURN}`,
      input.threadId,
      lost.agentId,
      lost.userId
    )
    .flatMap((gate): ReadyOutcome[] => {
      const isLost =
        gate.requester_kind === 'worker' &&
        gate.delivery === 'undelivered' &&
        gate.agent_id === lost.agentId &&
        gate.responsible_user_id === lost.userId;
      const forPerson = ['person', 'automation', 'assistant'].includes(gate.requester_kind);
      const open = isLost || (forPerson && gate.delivery === 'undelivered' && !isUnfinished(gate));
      const parts = open ? unshownParts(tx, gate) : { outcome: false, result: false };
      const unusedBecause = hasUnshownInvalidation(gate) ? (gate.disposition_reason ?? '') : null;
      const delivers = parts.outcome || parts.result;
      const delivery = isLost ? 'closed-out' : delivers ? 'delivered' : null;
      return delivery || unusedBecause !== null
        ? [{ gate, delivery, ...parts, unusedBecause }]
        : [];
    });
}

function text(payload: unknown, field: string): string {
  const value = (payload as Record<string, unknown>)[field];
  if (typeof value === 'string' && value.length > 0) return value;
  throw new StorageOperationRefusalError('invalid_request', {
    owner: 'History',
    check: field,
    stage: 'validate',
  });
}

/** Core delivers on its own account; the people who read the Thread have no part in it. */
const authorize = (
  _ctx: unknown,
  { caller }: HistoryRequest
): StorageAuthorityDecision<StorageCaller> =>
  caller.kind === 'core'
    ? { allowed: true, grant: caller }
    : { allowed: false, refusal: 'forbidden' };

export const gateDeliveryOperations = defineOwnerStorageOperations('History', {
  /** Settles what the last Turn did with its outcomes, or shows the next ready ones of an idle Thread. */
  deliver: {
    kind: 'write',
    op: 'history.outcomes.deliver',
    families: ['workspace'],
    lifecycleObjects: ['Turn', 'Item', 'Gate'],
    bindSubject: (input: DeliverRequest) => historyDbKey(input.owner),
    authorize,
    receipt: { mode: 'none' },
    answer: ANSWERS_NO_RECORD,
    validateInput: (payload: unknown): DeliverRequest => ({
      ...parseHistoryRequest(payload),
      contentRoot: text(payload, 'contentRoot'),
      threadId: text(payload, 'threadId'),
      turnId: TurnIdSchema.parse(text(payload, 'turnId')),
      lost: (payload as Partial<DeliverRequest>).lost ?? null,
      agentsFirst: (payload as Partial<DeliverRequest>).agentsFirst === true,
    }),
    validateOutput: (value: unknown) => value as DeliveryStep,
    effects: (ctx: StorageReadContext, input: DeliverRequest): LifecycleEffect[] => {
      const ended = endedDeliveries(ctx.tx, input.owner, input.threadId);
      if (ended.length > 0) return ended.map(({ gate }) => decidedGateEffect(gate));
      const ready = readyOutcomes(ctx.tx, input);
      return [
        ...showOutcomesEffects({ tx: ctx.tx, owner: input.owner }, input.turnId, ready),
        ...ready.map(({ gate }) => decidedGateEffect(gate)),
      ];
    },
    handler: (ctx: StorageWriteContext, input: DeliverRequest): DeliveryStep => {
      const { tx, now } = ctx;
      const { owner, contentRoot, threadId, turnId } = input;
      const thread = readThreadRow(tx, owner, threadId);
      // First what the last Turn did with its input: it can free outcomes that are shown next.
      const ended = endedDeliveries(tx, owner, threadId);
      if (ended.length > 0) {
        const isActive = thread?.thread.status === 'active';
        const held = ended.map((one) => settleDelivery({ tx, now }, one, isActive));
        return { more: true, held: held.includes(true), agentWaits: false };
      }
      const ready = readyOutcomes(tx, input);
      const [first] = ready;
      if (!first || !thread) {
        const agentWaits = input.agentsFirst && waitingGate(tx, threadId) !== undefined;
        return { more: false, held: false, agentWaits };
      }
      const approvals = ready.filter(({ gate }) => gate.kind === 'approval').length;
      showOutcomes(
        { tx, owner, contentRoot, requestId: null, now },
        thread,
        {
          id: turnId,
          actor: { kind: 'user', id: first.gate.responsible_user_id },
          source: outcomeTrigger(approvals, ready.length - approvals),
        },
        ready
      );
      for (const { gate, delivery, outcome, unusedBecause } of ready)
        recordDelivery({ tx, now }, gate, {
          ...(outcome ? { publicationTurnId: turnId } : {}),
          ...(delivery === 'delivered'
            ? { delivery, deliveryTurnId: turnId, deliveryCause: 'outcome' }
            : delivery
              ? { delivery }
              : {}),
          ...(unusedBecause === null ? {} : { invalidationTurnId: turnId }),
        });
      return { more: true, held: false, agentWaits: false };
    },
  },
  /** Threads with an outcome that has not arrived, also those whose Turn still runs. */
  waiting: {
    kind: 'read',
    op: 'history.outcomes.waiting',
    families: ['workspace'],
    bindSubject: (input: HistoryRequest) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown) => parseHistoryRequest(payload),
    validateOutput: (value: unknown) => value as readonly string[],
    handler: (ctx: StorageReadContext): readonly string[] =>
      ctx.tx
        .all<{ readonly thread_id: string }>(
          `SELECT DISTINCT thread_id FROM pending_requests
           WHERE ${CANDIDATE} OR ${CONFIRMED_HANDOFF} OR ${WAKES_WORKER}
             OR delivery = 'frozen'`
        )
        .map((row) => row.thread_id),
  },
  /** The Worker that a Turn has to be started for now, or null. */
  waitingWorker: {
    kind: 'read',
    op: 'history.outcomes.waiting-worker',
    families: ['workspace'],
    bindSubject: (input: WaitingWorkerRequest) => historyDbKey(input.owner),
    authorize,
    validateInput: (payload: unknown): WaitingWorkerRequest => ({
      ...parseHistoryRequest(payload),
      threadId: text(payload, 'threadId'),
    }),
    validateOutput: (value: unknown) => value as WaitingWorker | null,
    handler: ({ tx }: StorageReadContext, input: WaitingWorkerRequest): WaitingWorker | null => {
      const { owner, threadId } = input;
      if (readThreadRow(tx, owner, threadId)?.thread.status !== 'active') return null;
      if (readActiveTurnRow(tx, owner, threadId)) return null;
      const gate = waitingGate(tx, threadId);
      return gate?.agent_id
        ? {
            agentId: gate.agent_id,
            userId: gate.responsible_user_id,
            profileId: readTurnRow(tx, owner, gate.raising_turn_id)?.turn.agentProfileId ?? null,
          }
        : null;
    },
  },
});
