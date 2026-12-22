import type { ActorRef, Item } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import {
  endPendingGatesOfTurn,
  type GateItemStep,
  gateItemId,
  SELECT_GATE_COLUMNS,
} from './gate-records.js';
import type { HistoryWriter } from './history-events.js';
import type { ThreadRow } from './history-records.js';
import { createTurn, endTurn } from './history-turns.js';

/*
 * What archiving a Thread does to its requests (`A-PRT-61`, `A-PRT-70`).
 *
 * Nobody receives an outcome in an archived Thread. So the archive ends what is open, takes back what
 * was granted and not used, and records each outcome that no Turn shows yet on one completed Turn that
 * runs no agent. An outcome that its waiting Turn already shows gets no second Item.
 */

/** One request that the archive changes, and why. */
interface ClosedRequest {
  readonly gate: StoredGateRow;
  /** Nobody decided it yet. */
  readonly ends: boolean;
  /** It was granted, and its call never started. */
  readonly revokes: boolean;
  /** Nobody received its outcome. Now nobody will. */
  readonly undelivered: boolean;
  /** No Turn shows its outcome either. */
  readonly publishes: boolean;
}

/** Identity of the Turn that shows what one archive closed. */
export function closeoutTurnId(input: {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly requestId: string;
}): string {
  return deriveEntityId('tu', [
    'thread-closeout',
    input.workspaceId,
    input.threadId,
    input.requestId,
  ]);
}

/** Whether an approved call of this Thread runs and has no result yet. */
export function hasExecutingRequest(tx: StorageReadTx, threadId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pending_requests
       WHERE thread_id = ? AND claim = 'claimed' AND disposition IS NULL LIMIT 1`,
      threadId
    ) !== undefined
  );
}

/** Requests of a Thread that its archive has to close out, in the order in which they were raised. */
export function requestsToCloseOut(tx: StorageReadTx, threadId: string): ClosedRequest[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND (delivery = 'undelivered' OR (claim = 'unclaimed' AND disposition IS NULL))
       ORDER BY created_at, request_id`,
      threadId
    )
    .map((gate) => {
      const ends = gate.state === 'pending';
      const undelivered = gate.delivery === 'undelivered';
      return {
        gate,
        ends,
        revokes:
          gate.kind === 'approval' &&
          gate.resolution === 'granted' &&
          gate.claim === 'unclaimed' &&
          gate.disposition === null,
        undelivered,
        publishes: undelivered && gate.publication_turn_id === null,
      };
    })
    .filter(({ ends, revokes, undelivered }) => ends || revokes || undelivered);
}

/** Whether a granted approval already has a result that history has to show. */
function showsResult({ gate, publishes }: ClosedRequest): boolean {
  return publishes && gate.resolution === 'granted' && gate.disposition !== null;
}

function closeoutItemIds(request: ClosedRequest): string[] {
  const { gate, ends, revokes, publishes } = request;
  return [
    ...(publishes
      ? [
          gateItemId(
            gate.request_id,
            ends || gate.state === 'ended'
              ? 'ending'
              : gate.kind === 'approval'
                ? 'decision'
                : 'answer'
          ),
        ]
      : []),
    ...(revokes ? [gateItemId(gate.request_id, 'invalidation')] : []),
    ...(showsResult(request) ? [gateItemId(gate.request_id, 'disposition')] : []),
  ];
}

/** Whether something about this request is not in history yet. */
function needsTurn(request: ClosedRequest): boolean {
  return closeoutItemIds(request).length > 0;
}

/** Lifecycle subjects that closing out these requests changes. */
export function closeoutEffects(
  closed: readonly ClosedRequest[],
  turnId: string
): LifecycleEffect[] {
  if (closed.length === 0) return [];
  return [
    ...(closed.some(needsTurn)
      ? [{ object: 'Turn', subjectKey: { id: turnId }, endsIn: ['Completed'] } as const]
      : []),
    ...closed.flatMap((request): LifecycleEffect[] => [
      {
        object: 'Gate',
        subjectKey: { requestId: request.gate.request_id },
        endsIn: [
          request.gate.resolution === 'granted' || request.gate.resolution === 'answered'
            ? 'Approved'
            : 'Denied',
        ],
      },
      ...closeoutItemIds(request).map(
        (id): LifecycleEffect => ({
          object: 'Item',
          subjectKey: { id },
          endsIn: ['Complete'],
        })
      ),
    ]),
  ];
}

const ENDING_TEXT: Readonly<Record<string, string>> = {
  withdrawn: 'It was withdrawn.',
  expired: 'Nobody answered in time.',
  turn_ended: 'Its Turn ended before it was answered.',
  'thread-archived': 'Its Thread was archived.',
  'member-removed': 'The person responsible for it left the Workspace.',
};

const DISPOSITION_TEXT: Readonly<Record<NonNullable<StoredGateRow['disposition']>, string>> = {
  'approved-executed': 'The approved call ran.',
  'denied-not-executed': 'The call did not run.',
  'execution-error': 'The approved call failed.',
  'outcome-unknown': 'It is not known whether the approved call took effect.',
};

/** The Items that show one closed request, in the order of `closeoutItemIds`. */
function closeoutItems(writer: HistoryWriter, turnId: string, request: ClosedRequest): Item[] {
  const { gate, ends, revokes, publishes } = request;
  const base = {
    ingress: 'core',
    owner: writer.owner,
    threadId: gate.thread_id,
    turnId,
    status: 'completed',
    causationId: gate.request_item_id,
    createdAt: writer.now,
    completedAt: writer.now,
  };
  const status = (step: GateItemStep, title: string, summary: string) =>
    ({
      ...base,
      id: gateItemId(gate.request_id, step),
      type: 'status',
      level: 'info',
      title,
      summary: gate.title ? `${gate.title}: ${summary}` : summary,
    }) as unknown as Item;
  const items: Item[] = [];
  if (publishes && (ends || gate.state === 'ended')) {
    const reason = ends ? 'thread-archived' : (gate.invalidating_event ?? gate.ending ?? '');
    items.push(status('ending', 'Request ended', ENDING_TEXT[reason] ?? 'It is no longer valid.'));
  } else if (publishes) {
    const actor = {
      kind: gate.deciding_actor_kind,
      id: gate.deciding_actor_id,
      ...(gate.deciding_actor_kind === 'system' ? { responsibleUserId: null } : {}),
    };
    items.push({
      ...base,
      actor,
      ...(gate.kind === 'approval'
        ? {
            id: gateItemId(gate.request_id, 'decision'),
            type: 'approval-decision',
            approvalRequestId: gate.request_id,
            decision: gate.resolution,
            decidedAt: gate.decided_at,
          }
        : {
            id: gateItemId(gate.request_id, 'answer'),
            type: 'user-input-response',
            userInputRequestId: gate.request_id,
            answers: JSON.parse(gate.answer_map_json ?? '{}'),
            answeredAt: gate.decided_at,
          }),
    } as unknown as Item);
  }
  if (revokes) {
    items.push(status('invalidation', 'Approval ended unused', ENDING_TEXT['thread-archived']!));
  }
  if (gate.disposition && showsResult(request)) {
    items.push(status('disposition', 'Result of the approval', DISPOSITION_TEXT[gate.disposition]));
  }
  return items;
}

/**
 * Closes out these requests in the archive's own transaction, while the Thread is still active.
 *
 * The caller has refused the archive before this when a Turn of the Thread is not finished.
 */
export function closeOutRequests(
  writer: HistoryWriter,
  thread: ThreadRow,
  closed: readonly ClosedRequest[],
  input: { readonly turnId: string; readonly actor: ActorRef }
): void {
  if (closed.length === 0) return;
  const { tx, now } = writer;
  const { turnId, actor } = input;
  const raisingTurns = new Set(
    closed.filter(({ ends }) => ends).map(({ gate }) => gate.raising_turn_id)
  );
  for (const raisingTurn of raisingTurns) {
    endPendingGatesOfTurn(tx, {
      turnId: raisingTurn,
      reason: 'thread-archived',
      endingActor: actor.kind === 'user' ? actor : { kind: 'system', id: 'archive' },
      now,
    });
  }
  if (closed.some(needsTurn)) {
    createTurn(writer, thread, {
      turn: {
        id: turnId,
        owner: writer.owner,
        threadId: thread.thread.id,
        triggerActor: actor,
        triggerSource: { kind: 'system-input', summary: 'Open requests closed with the Thread.' },
        error: null,
        agentId: null,
        agentProfileId: null,
        configVersion: null,
        startedAt: now,
        completedAt: null,
        durationMs: null,
      },
      preview: thread.thread.preview ?? '',
      start: true,
      captureCoverage: null,
    });
    endTurn(writer, turnId, {
      outcome: 'completed',
      completedAt: now,
      items: closed.flatMap((request) => closeoutItems(writer, turnId, request)),
    });
  }
  for (const { gate, ends, revokes, undelivered, publishes } of closed) {
    const requestId = gate.request_id;
    const patch: GateFactPatch = {
      ...(undelivered ? { delivery: 'closed-out' } : {}),
      ...(publishes ? { publicationTurnId: turnId } : {}),
      ...(revokes
        ? {
            claim: 'finished',
            disposition: 'denied-not-executed',
            dispositionReason: 'thread-archived',
            invalidationTurnId: turnId,
          }
        : {}),
      updatedAt: now,
    };
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Gate',
      ownerModule: 'History',
      subjectKey: { requestId },
      expectedVersion: ends ? now : gate.updated_at,
      originalKey: `gate-closeout:${requestId}`,
      requestId,
      committedAt: now,
      decide: () => ({ authorized: true, patch }),
    });
  }
}
