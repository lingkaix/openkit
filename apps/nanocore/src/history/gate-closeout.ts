import type { ActorRef } from '@openkit/protocol';
import { deriveEntityId } from '@openkit/protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import type { GateFactPatch, StoredGateRow } from '../storage/lifecycle-bindings-history.js';
import { type LifecycleEffect, runObjectFactWrite } from '../storage/lifecycle-commit-p03.js';
import { CONFIRMED_HANDOFF } from './assistant-handoff.js';
import {
  hasUnshownInvalidation,
  type ShownOutcome,
  showOutcomes,
  showOutcomesEffects,
  unshownParts,
} from './gate-outcomes.js';
import { endPendingGate, SELECT_GATE_COLUMNS } from './gate-records.js';
import type { HistoryReader, HistoryWriter } from './history-events.js';
import type { ThreadRow } from './history-records.js';

/*
 * What archiving a Thread does to its requests (`A-PRT-61`, `A-PRT-70`).
 *
 * Nobody receives an outcome in an archived Thread. So the archive ends what is open, takes back what
 * was granted and not used, and records each outcome that no Turn shows yet on one completed Turn that
 * runs no agent. An outcome that its waiting Turn already shows gets no second Item.
 */

/** One request that the archive changes, and why. */
interface ClosedRequest extends ShownOutcome {
  /** Nobody decided it yet. */
  readonly ends: boolean;
  /** It was granted, and its call never started. */
  readonly revokes: boolean;
  /** Nobody received its outcome. Now nobody will. */
  readonly undelivered: boolean;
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

/** Whether an approved call of this Thread runs and has no result yet, or confirmed work has to start. */
export function hasExecutingRequest(tx: StorageReadTx, threadId: string): boolean {
  return (
    tx.get(
      `SELECT 1 FROM pending_requests
       WHERE thread_id = ?
         AND ((claim = 'claimed' AND disposition IS NULL) OR ${CONFIRMED_HANDOFF}) LIMIT 1`,
      threadId
    ) !== undefined
  );
}

/** Requests of a Thread that its archive has to close out, in the order in which they were raised. */
export function requestsToCloseOut(
  tx: StorageReadTx,
  threadId: string,
  reason: NonNullable<ShownOutcome['endsBy']> = 'thread-archived'
): ClosedRequest[] {
  return tx
    .all<StoredGateRow>(
      `SELECT ${SELECT_GATE_COLUMNS} FROM pending_requests
       WHERE thread_id = ? AND (
         delivery = 'undelivered' OR
         (claim = 'unclaimed' AND disposition IS NULL) OR
         (disposition = 'denied-not-executed' AND invalidation_turn_id IS NULL)
       )
       ORDER BY created_at, request_id`,
      threadId
    )
    .map((gate) => {
      const ends = gate.state === 'pending';
      const undelivered = gate.delivery === 'undelivered';
      const revokes =
        gate.kind === 'approval' &&
        gate.resolution === 'granted' &&
        gate.claim === 'unclaimed' &&
        gate.disposition === null;
      return {
        gate,
        ends,
        revokes,
        undelivered,
        ...(undelivered ? unshownParts(tx, gate) : { outcome: false, result: false }),
        endsBy: ends ? reason : undefined,
        unusedBecause: revokes
          ? reason
          : hasUnshownInvalidation(gate)
            ? (gate.disposition_reason ?? '')
            : null,
      };
    })
    .filter(
      ({ ends, undelivered, unusedBecause }) => ends || undelivered || unusedBecause !== null
    );
}

/** Lifecycle subjects that closing out these requests changes. */
export function closeoutEffects(
  reader: Pick<HistoryReader, 'tx' | 'owner'>,
  closed: readonly ClosedRequest[],
  turnId: string
): LifecycleEffect[] {
  return [
    ...showOutcomesEffects(reader, turnId, closed),
    ...closed.map(
      ({ gate }): LifecycleEffect => ({
        object: 'Gate',
        subjectKey: { requestId: gate.request_id },
        endsIn: [
          gate.resolution === 'granted' || gate.resolution === 'answered' ? 'Approved' : 'Denied',
        ],
      })
    ),
  ];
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
  const { tx, now } = writer;
  const { turnId, actor } = input;
  const endingActor =
    actor.kind === 'user'
      ? actor
      : actor.kind === 'system'
        ? { kind: 'system' as const, id: actor.id }
        : { kind: 'system' as const, id: 'archive' };
  const liveUpdatedAt = new Map<string, string>();
  for (const { gate, ends, endsBy } of closed) {
    if (!ends) continue;
    const live = tx.get<{ state: string; updated_at: string }>(
      'SELECT state, updated_at FROM pending_requests WHERE request_id = ?',
      gate.request_id
    );
    if (!live || live.state !== 'pending') {
      if (live) liveUpdatedAt.set(gate.request_id, live.updated_at);
      continue;
    }
    endPendingGate(tx, gate, {
      reason: endsBy ?? 'thread-archived',
      endingActor,
      now,
    });
    liveUpdatedAt.set(gate.request_id, now);
  }
  showOutcomes(
    writer,
    thread,
    {
      id: turnId,
      actor,
      source: { kind: 'system-input', summary: 'Open requests closed.' },
    },
    closed
  );
  for (const { gate, revokes, undelivered, outcome, unusedBecause } of closed) {
    const requestId = gate.request_id;
    const patch: GateFactPatch = {
      ...(undelivered ? { delivery: 'closed-out' } : {}),
      ...(outcome ? { publicationTurnId: turnId } : {}),
      ...(unusedBecause === null ? {} : { invalidationTurnId: turnId }),
      ...(revokes
        ? {
            claim: 'finished',
            disposition: 'denied-not-executed',
            dispositionReason: unusedBecause,
          }
        : {}),
      updatedAt: now,
    };
    runObjectFactWrite(tx, {
      kind: 'fact',
      object: 'Gate',
      ownerModule: 'History',
      subjectKey: { requestId },
      expectedVersion: liveUpdatedAt.get(requestId) ?? gate.updated_at,
      originalKey: `gate-closeout:${requestId}`,
      requestId,
      committedAt: now,
      decide: () => ({ authorized: true, patch }),
    });
  }
}
