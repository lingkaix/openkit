import { TurnIdSchema } from '@openkit/protocol';
import {
  ANSWERS_NO_RECORD,
  defineOwnerStorageOperations,
  type StorageAuthorityDecision,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  hasUnshownInvalidation,
  isUnfinished,
  type ShownOutcome,
  showOutcomes,
  showOutcomesEffects,
  unshownParts,
} from './gate-outcomes.js';
import { SELECT_GATE_COLUMNS } from './gate-records.js';
import { type HistoryRequest, historyDbKey, parseHistoryRequest } from './history-operations.js';
import { readActiveTurnRow, readThreadRow } from './history-records.js';

/*
 * Delivery of outcomes that no agent receives (`A-PRT-65`, `A-PRT-66`, `A-PRT-69`).
 *
 * The requester is a person or an Automation, or an approval of anybody lost its ground before it was
 * used. A Core-local Turn shows them, and its completion in the same write is the proof of delivery.
 * An outcome for an agent stays undelivered here: a Turn of that agent takes it as input.
 */

/** How many outcomes one Turn carries. The rest wait for the next one. */
const OUTCOMES_PER_TURN = 16;

/**
 * Rows that may owe their Thread an Item. A decision that a waiting Turn received itself is not one of
 * them: it is input of that Turn. `readyOutcomes` decides what is really missing.
 */
const CANDIDATE = `(
  (state <> 'pending' AND delivery = 'undelivered' AND requester_kind IN ('person', 'automation')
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
}

interface ReadyOutcome extends ShownOutcome {
  /** This Turn delivers the outcome itself, and not only a later invalidation. */
  readonly delivers: boolean;
}

function readyOutcomes(tx: StorageReadTx, input: DeliverRequest): ReadyOutcome[] {
  const thread = readThreadRow(tx, input.owner, input.threadId);
  if (thread?.thread.status !== 'active' || readActiveTurnRow(tx, input.owner, input.threadId))
    return [];
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests WHERE thread_id = ? AND ${CANDIDATE}
       ORDER BY coalesce(decided_at, ended_at), request_id LIMIT ${OUTCOMES_PER_TURN}`,
      input.threadId
    )
    .flatMap((gate) => {
      const forPerson = gate.requester_kind === 'person' || gate.requester_kind === 'automation';
      const open = forPerson && gate.delivery === 'undelivered' && !isUnfinished(gate);
      const parts = open ? unshownParts(tx, gate) : { outcome: false, result: false };
      const unusedBecause = hasUnshownInvalidation(gate) ? (gate.disposition_reason ?? '') : null;
      const delivers = parts.outcome || parts.result;
      return delivers || unusedBecause !== null
        ? [{ gate, delivers, ...parts, unusedBecause }]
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

/** The lifecycle subject of a write that changes a fact of a decided request. */
export function decidedGateEffect(gate: StoredGateRow): LifecycleEffect {
  const approved = gate.resolution === 'granted' || gate.resolution === 'answered';
  return {
    object: 'Gate',
    subjectKey: { requestId: gate.request_id },
    endsIn: [approved ? 'Approved' : 'Denied'],
  };
}

export const gateDeliveryOperations = defineOwnerStorageOperations('History', {
  /** Shows the next ready outcomes of an idle Thread, and tells whether there were any. */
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
    }),
    validateOutput: (value: unknown) => value as boolean,
    effects: (ctx: StorageReadContext, input: DeliverRequest): LifecycleEffect[] => {
      const ready = readyOutcomes(ctx.tx, input);
      return [
        ...showOutcomesEffects({ tx: ctx.tx, owner: input.owner }, input.turnId, ready),
        ...ready.map(({ gate }) => decidedGateEffect(gate)),
      ];
    },
    handler: (ctx: StorageWriteContext, input: DeliverRequest): boolean => {
      const { tx, now } = ctx;
      const { owner, contentRoot, threadId, turnId } = input;
      const ready = readyOutcomes(tx, input);
      const thread = readThreadRow(tx, owner, threadId);
      const [first] = ready;
      if (!first || !thread) return false;
      const approvals = ready.filter(({ gate }) => gate.kind === 'approval').length;
      showOutcomes(
        { tx, owner, contentRoot, requestId: null, now },
        thread,
        {
          id: turnId,
          actor: { kind: 'user', id: first.gate.responsible_user_id },
          source: {
            kind: approvals > 0 ? 'approval-resolution' : 'user-input',
            summary: `Outcomes of requests: ${approvals} approvals, ${ready.length - approvals} questions.`,
          },
        },
        ready
      );
      for (const { gate, delivers, outcome, unusedBecause } of ready) {
        const patch: GateFactPatch = {
          ...(outcome ? { publicationTurnId: turnId } : {}),
          ...(delivers
            ? { delivery: 'delivered', deliveryTurnId: turnId, deliveryCause: 'outcome' }
            : {}),
          ...(unusedBecause === null ? {} : { invalidationTurnId: turnId }),
          updatedAt: now,
        };
        runObjectFactWrite(tx, {
          kind: 'fact',
          object: 'Gate',
          ownerModule: 'History',
          subjectKey: { requestId: gate.request_id },
          expectedVersion: gate.updated_at,
          originalKey: `gate-delivery:${gate.request_id}:${turnId}`,
          requestId: gate.request_id,
          committedAt: now,
          decide: () => ({ authorized: true, patch }),
        });
      }
      return true;
    },
  },
  /** Threads with an outcome that `deliver` would show, also those whose Turn still runs. */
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
          `SELECT DISTINCT thread_id FROM pending_requests WHERE ${CANDIDATE}`
        )
        .map((row) => row.thread_id),
  },
});
