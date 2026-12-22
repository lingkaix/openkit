import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  deriveEntityId,
  readRetainedV1,
  type WorkOwner,
  workspaceIdForOwner,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { z } from 'zod';
import { uuidv5 } from '../generative-kernel/uuid.js';
import {
  recurringNominalMatches,
  validateRecurringRangeCoverage,
} from '../lib/recurring-cadence.js';
import {
  type CoreSchedulerQueueEntry,
  schedulerAdmissionInputHash,
  schedulerQueueKey,
} from '../scheduler-records.js';

import type { WorkspaceDb } from './lifecycle-commit-p03.js';
import {
  StoredRecurringExpiredRangeV1Schema,
  StoredRecurringOccurrenceV1Schema,
  StoredRecurringScheduleV1Schema,
} from './recurring-retained-v1.js';

/** Fixed admission deadline measured from the original nominal instant. */
export const RECURRING_DEADLINE_MS = 600_000;

/** Fixed occurrence payload before checking original keys and input bytes. */
export const RecurringOccurrenceSchema = StoredRecurringOccurrenceV1Schema;
/** Fixed native range plus its unchanged exact coverage predicates. */
export const ExpiredOccurrenceRangeSchema = StoredRecurringExpiredRangeV1Schema.superRefine(
  (record, context) => {
    try {
      validateRecurringRangeCoverage(record);
      if (record.snapshot.actor.id !== record.scheduleId)
        throw new Error('Contradictory expired range actor.');
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'Expired recurring range contradicts its exact cadence or snapshot.',
      });
    }
  }
);
export type Schedule = z.infer<typeof StoredRecurringScheduleV1Schema>;
/** Individual durable occurrence. */
export type RecurringOccurrence = z.infer<typeof RecurringOccurrenceSchema>;
/** Bounded missed-history record. */
export type ExpiredOccurrenceRange = z.infer<typeof ExpiredOccurrenceRangeSchema>;
/** Stable request UUID in the existing RFC URL namespace over the canonical schedule/instant pair. */
export function recurringRequestId(scheduleId: string, scheduledAt: string): string {
  return uuidv5(JSON.stringify([scheduleId, scheduledAt]));
}

export function occurrenceIdentity(
  scheduleId: string,
  scheduledAt: string,
  source: RecurringOccurrence['source'],
  generation: number,
  workspaceId: string,
  threadId: string,
  actor: RecurringOccurrence['snapshot']['actor']
) {
  const identity =
    source.kind === 'event' ? [scheduleId, 'event', source.eventKey] : [scheduleId, scheduledAt];
  const requestId =
    source.kind === 'slot'
      ? recurringRequestId(scheduleId, scheduledAt)
      : uuidv5(JSON.stringify(identity));
  const turnId = deriveEntityId('tu', ['recurring', generation, ...identity]);
  return {
    id: deriveEntityId('occ', identity),
    requestId,
    turnId,
    queueEntryId: schedulerQueueKey(actor, workspaceId, threadId, requestId, turnId),
  };
}

export function readRecurringOccurrence(json: string): RecurringOccurrence {
  const r = RecurringOccurrenceSchema.parse(JSON.parse(json));
  const expected = occurrenceIdentity(
    r.scheduleId,
    r.scheduledAt,
    r.source,
    r.generation,
    r.workspaceId,
    r.snapshot.threadId,
    r.snapshot.actor
  );
  if (
    r.snapshot.actor.id !== r.scheduleId ||
    r.id !== expected.id ||
    r.requestId !== expected.requestId ||
    r.turnId !== expected.turnId ||
    r.queueEntryId !== expected.queueEntryId ||
    r.inputDigest !== sha256Hex(r.snapshot.prompt)
  )
    throw new Error('Inconsistent occurrence identity.');
  return r;
}

export function matchesOccurrence(r: RecurringOccurrence, e: CoreSchedulerQueueEntry): boolean {
  return (
    r.queueEntryId === e.queueEntryId &&
    r.requestId === e.requestId &&
    r.turnId === e.turnId &&
    r.workspaceId === e.workspaceId &&
    r.snapshot.threadId === e.threadId &&
    e.inputRef.owner.kind === 'workspace' &&
    e.inputRef.owner.workspaceId === r.workspaceId &&
    (r.snapshot.agentId === undefined || r.snapshot.agentId === e.requestedAgentId) &&
    (r.snapshot.modelId ?? null) === e.modelId &&
    (r.snapshot.profileId ?? null) === e.profileRef &&
    r.inputDigest === e.inputRef.digest &&
    e.inputRef.inputId === deriveEntityId('it', ['task-user', r.turnId]) &&
    e.workerStorageChoice !== null &&
    e.workerStorageChoice.kind === 'fresh' &&
    e.workerStorageChoice.goalId === null &&
    e.workerStorageChoice.taskId === null &&
    e.triggerActor.kind === 'automation' &&
    e.triggerActor.id === r.scheduleId &&
    e.triggerActor.responsibleUserId === r.snapshot.actor.responsibleUserId &&
    schedulerAdmissionInputHash(e) === e.inputHash
  );
}

/** Minimal canonical Turn facts needed to check scheduled publication and settlement. */
export interface ScheduledTurnMetadataLike {
  readonly id: string;
  readonly owner: WorkOwner;
  readonly threadId: string;
  readonly agentId?: string | null | undefined;
  readonly agentProfileId?: string | null | undefined;
  readonly triggerActor: ActorRef;
  readonly triggerSource?: { readonly kind: string } | null | undefined;
  readonly reasoningEffort?: string | null | undefined;
  readonly status: string;
  readonly startedAt?: string | null | undefined;
}

/** Closed refusal reasons persisted on a RecurringOccurrence outcome. */
export type OccurrenceRefusalReason = Extract<
  NonNullable<RecurringOccurrence['outcome']>,
  { readonly kind: 'refused' }
>['reason'];

/**
 * Single authoritative occurrence admission decision computed strictly from stored rows:
 * occurrence identity first, then reservation identity, then Turn identity, then disposition.
 */
export type OccurrenceAdmissionDecision =
  | {
      readonly kind: 'accepted';
      /** True only when the reservation and Turn are compatible for scheduler dispatch. */
      readonly dispatchable: boolean;
      /** Non-null when an accepted occurrence has a live queue/Turn discrepancy (e.g. cancelled Turn with queued entry). */
      readonly publicationIssue: 'turn_missing' | 'turn_contradictory' | null;
      /** Final disposition when pre-start cancellation/expiry occurred after acceptance. */
      readonly disposition: 'accepted' | 'cancelled' | 'expired';
    }
  | {
      readonly kind: 'refused';
      readonly reason: OccurrenceRefusalReason;
      readonly disposition: 'admission-failed' | 'cancelled' | 'expired';
    }
  | {
      readonly kind: 'undecided';
      readonly state:
        | 'eligible'
        | 'publish_turn'
        | 'denied'
        | 'cancellation_pending'
        | 'recovery_required';
      readonly reason: string;
      readonly publicationIssue: 'turn_missing' | 'turn_contradictory' | null;
    };

function isPreStartCancelledTurn(turn: ScheduledTurnMetadataLike): boolean {
  return turn.status === 'cancelled' && (turn.startedAt ?? null) === null;
}

function isPreStartFailedTurn(turn: ScheduledTurnMetadataLike): boolean {
  return turn.status === 'failed' && (turn.startedAt ?? null) === null;
}

function occurrenceIdentityValid(r: RecurringOccurrence): boolean {
  const expected = occurrenceIdentity(
    r.scheduleId,
    r.scheduledAt,
    r.source,
    r.generation,
    r.workspaceId,
    r.snapshot.threadId,
    r.snapshot.actor
  );
  return (
    r.snapshot.actor.id === r.scheduleId &&
    r.id === expected.id &&
    r.requestId === expected.requestId &&
    r.turnId === expected.turnId &&
    r.queueEntryId === expected.queueEntryId &&
    r.inputDigest === sha256Hex(r.snapshot.prompt)
  );
}

function turnMatchesOccurrenceAndReservation(
  r: RecurringOccurrence,
  e: CoreSchedulerQueueEntry | null,
  turn: ScheduledTurnMetadataLike
): boolean {
  if (
    turn.id !== r.turnId ||
    workspaceIdForOwner(turn.owner) !== r.workspaceId ||
    turn.threadId !== r.snapshot.threadId ||
    !isDeepStrictEqual(turn.triggerActor, r.snapshot.actor) ||
    (r.snapshot.agentId !== undefined && turn.agentId !== r.snapshot.agentId) ||
    (turn.agentProfileId ?? null) !== (r.snapshot.profileId ?? null) ||
    (turn.triggerSource !== undefined &&
      turn.triggerSource !== null &&
      turn.triggerSource.kind !== 'automation')
  ) {
    return false;
  }
  if (e !== null) {
    if (
      turn.agentId !== e.requestedAgentId ||
      (turn.agentProfileId ?? null) !== e.profileRef ||
      (turn.reasoningEffort ?? null) !== (e.reasoningEffort ?? null)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Single authoritative publication check comparing a Core scheduler reservation with its canonical
 * Workspace History Turn. A queued reservation requires a pending Turn; an admitted reservation
 * preserves its matched Turn across later status transitions.
 */
export function canonicalScheduledTurnPublicationIssue(
  entry: CoreSchedulerQueueEntry,
  turn: ScheduledTurnMetadataLike | null
): 'turn_missing' | 'turn_contradictory' | null {
  if (!turn) return 'turn_missing';
  if (
    turn.id !== entry.turnId ||
    workspaceIdForOwner(turn.owner) !== entry.workspaceId ||
    turn.threadId !== entry.threadId ||
    turn.agentId !== entry.requestedAgentId ||
    (turn.agentProfileId ?? null) !== entry.profileRef ||
    !isDeepStrictEqual(turn.triggerActor, entry.triggerActor) ||
    (turn.triggerSource !== undefined &&
      turn.triggerSource !== null &&
      turn.triggerSource.kind !== 'automation') ||
    (entry.reasoningEffort ?? null) !== (turn.reasoningEffort ?? null) ||
    (entry.status === 'queued' && turn.status !== 'pending')
  ) {
    return 'turn_contradictory';
  }
  return null;
}

/**
 * Single authoritative admission decision over stored `(occurrence, reservation, turn)` rows.
 * Verifies identity before inspecting status or disposition, covering every reader, writer,
 * scanner, dispatch check, and external-poll site.
 */
export function decideOccurrenceAdmission(input: {
  readonly occurrence: RecurringOccurrence;
  readonly reservation: CoreSchedulerQueueEntry | null;
  readonly reservationAmbiguous?: boolean | undefined;
  readonly turn: ScheduledTurnMetadataLike | null;
}): OccurrenceAdmissionDecision {
  const { occurrence, reservation, reservationAmbiguous = false, turn } = input;

  // Phase 1: Identity before disposition.
  if (!occurrenceIdentityValid(occurrence)) {
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'occurrence_identity_mismatch',
      publicationIssue: 'turn_contradictory',
    };
  }
  if (occurrence.initiatedBy !== occurrence.snapshot.actor.responsibleUserId) {
    if (
      occurrence.outcome?.kind === 'refused' &&
      occurrence.outcome.reason === 'authority_denied' &&
      !reservationAmbiguous &&
      reservation === null &&
      turn === null
    ) {
      return {
        kind: 'refused',
        reason: 'authority_denied',
        disposition: 'admission-failed',
      };
    }
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'split_binding',
      publicationIssue: 'turn_contradictory',
    };
  }
  if (reservationAmbiguous) {
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'reservation_ambiguous',
      publicationIssue: 'turn_contradictory',
    };
  }
  if (reservation !== null && !matchesOccurrence(occurrence, reservation)) {
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'reservation_occurrence_mismatch',
      publicationIssue: 'turn_contradictory',
    };
  }
  if (turn !== null && !turnMatchesOccurrenceAndReservation(occurrence, reservation, turn)) {
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'turn_contradictory',
      publicationIssue: 'turn_contradictory',
    };
  }

  // Phase 2: Consistency of an already-persisted occurrence outcome.
  if (occurrence.outcome?.kind === 'refused') {
    const reason = occurrence.outcome.reason;
    if (reservation === null) {
      if (turn === null) {
        return { kind: 'refused', reason, disposition: 'admission-failed' };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'refused_with_turn',
        publicationIssue: 'turn_contradictory',
      };
    }
    if (reservation.status === 'cancelled' && (turn === null || isPreStartCancelledTurn(turn))) {
      return { kind: 'refused', reason, disposition: 'cancelled' };
    }
    if (reservation.status === 'expired' && (turn === null || isPreStartFailedTurn(turn))) {
      return { kind: 'refused', reason, disposition: 'expired' };
    }
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: `refused_contradicts_reservation_${reservation.status}`,
      publicationIssue: turn ? 'turn_contradictory' : 'turn_missing',
    };
  }

  if (occurrence.outcome?.kind === 'accepted') {
    if (!reservation) {
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'accepted_missing_reservation',
        publicationIssue: turn ? 'turn_contradictory' : 'turn_missing',
      };
    }
    if (!turn) {
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'accepted_missing_turn',
        publicationIssue: 'turn_missing',
      };
    }
    if (reservation.status === 'queued') {
      if (turn.status === 'pending') {
        return {
          kind: 'accepted',
          dispatchable: true,
          publicationIssue: null,
          disposition: 'accepted',
        };
      }
      if (turn.status === 'cancelled') {
        return {
          kind: 'accepted',
          dispatchable: false,
          publicationIssue: 'turn_contradictory',
          disposition: 'cancelled',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'queued_reservation_turn_contradictory',
        publicationIssue: 'turn_contradictory',
      };
    }
    if (reservation.status === 'admitted') {
      const preStartCancelled = isPreStartCancelledTurn(turn);
      return {
        kind: 'accepted',
        dispatchable: !preStartCancelled,
        publicationIssue: null,
        disposition: preStartCancelled ? 'cancelled' : 'accepted',
      };
    }
    if (reservation.status === 'cancelled') {
      if (turn.status === 'pending') {
        return {
          kind: 'undecided',
          state: 'cancellation_pending',
          reason: 'reservation_cancelled_turn_pending',
          publicationIssue: 'turn_contradictory',
        };
      }
      if (isPreStartCancelledTurn(turn)) {
        return {
          kind: 'accepted',
          dispatchable: false,
          publicationIssue: null,
          disposition: 'cancelled',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'cancelled_reservation_turn_contradictory',
        publicationIssue: 'turn_contradictory',
      };
    }
    if (reservation.status === 'expired') {
      if (isPreStartFailedTurn(turn)) {
        return {
          kind: 'accepted',
          dispatchable: false,
          publicationIssue: null,
          disposition: 'expired',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'expired_reservation_turn_contradictory',
        publicationIssue: 'turn_contradictory',
      };
    }
    return {
      kind: 'undecided',
      state: 'denied',
      reason: 'reservation_denied',
      publicationIssue: turn.status === 'pending' ? null : 'turn_contradictory',
    };
  }

  // Phase 3: Outstanding occurrence (outcome === null) decision table.
  if (reservation === null) {
    if (turn === null) {
      return {
        kind: 'undecided',
        state: 'eligible',
        reason: 'awaiting_admission',
        publicationIssue: null,
      };
    }
    return {
      kind: 'undecided',
      state: 'recovery_required',
      reason: 'turn_without_reservation',
      publicationIssue: 'turn_contradictory',
    };
  }

  switch (reservation.status) {
    case 'queued':
      if (!turn) {
        return {
          kind: 'undecided',
          state: 'publish_turn',
          reason: 'turn_missing',
          publicationIssue: 'turn_missing',
        };
      }
      if (turn.status === 'pending') {
        return {
          kind: 'accepted',
          dispatchable: true,
          publicationIssue: null,
          disposition: 'accepted',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'queued_reservation_turn_not_pending',
        publicationIssue: 'turn_contradictory',
      };
    case 'admitted':
      if (!turn) {
        return {
          kind: 'undecided',
          state: 'recovery_required',
          reason: 'admitted_turn_missing',
          publicationIssue: 'turn_missing',
        };
      }
      return {
        kind: 'accepted',
        dispatchable: !isPreStartCancelledTurn(turn),
        publicationIssue: null,
        disposition: isPreStartCancelledTurn(turn) ? 'cancelled' : 'accepted',
      };
    case 'denied':
      return {
        kind: 'undecided',
        state: 'denied',
        reason: 'reservation_denied',
        publicationIssue: turn ? null : 'turn_missing',
      };
    case 'cancelled':
      if (!turn || isPreStartCancelledTurn(turn)) {
        return {
          kind: 'refused',
          reason: 'admission_failed',
          disposition: 'cancelled',
        };
      }
      if (turn.status === 'pending') {
        return {
          kind: 'undecided',
          state: 'cancellation_pending',
          reason: 'reservation_cancelled_turn_pending',
          publicationIssue: 'turn_contradictory',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'cancelled_reservation_turn_progressed',
        publicationIssue: 'turn_contradictory',
      };
    case 'expired':
      if (!turn || isPreStartFailedTurn(turn)) {
        return {
          kind: 'refused',
          reason: 'admission_failed',
          disposition: 'expired',
        };
      }
      return {
        kind: 'undecided',
        state: 'recovery_required',
        reason: 'expired_reservation_turn_progressed',
        publicationIssue: 'turn_contradictory',
      };
  }
}

type Owner = Pick<WorkspaceDb, 'sqlite' | 'workspaceId'>;
type Row = { schemaVersion: number; record_json: string };
export function findOccurrence(
  db: Owner,
  key: { queueEntryId: string } | { scheduleId: string; eventKey: string }
) {
  const where =
    'queueEntryId' in key
      ? sql`queue_entry_id=${key.queueEntryId}`
      : sql`schedule_id=${key.scheduleId} AND occurrence_key=${JSON.stringify(['event', key.eventKey])}`;
  const row = drizzle(db.sqlite).get<Row>(
    sql`SELECT schema_version AS schemaVersion,record_json FROM recurring_occurrences WHERE ${where}`
  );
  if (!row) return null;
  const r = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
  if (
    r.workspaceId !== db.workspaceId ||
    ('eventKey' in key &&
      (r.source.kind !== 'event' ||
        key.eventKey !== r.source.eventKey ||
        r.scheduleId !== key.scheduleId))
  )
    throw new Error('Occurrence scope mismatch.');
  return r;
}

export function acceptedOccurrence(db: Owner, entry: CoreSchedulerQueueEntry) {
  const r = findOccurrence(db, entry);
  return r?.outcome?.kind === 'accepted' &&
    r.initiatedBy === r.snapshot.actor.responsibleUserId &&
    matchesOccurrence(r, entry)
    ? r
    : null;
}

/** Retained descriptive additions are ignored; unsupported required semantics fail closed. */
export function readRecurringSchedule(json: string): Schedule {
  const value = JSON.parse(json);
  if (
    value.requiredFeatures !== undefined &&
    (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length)
  )
    throw new Error('RecurringSchedule has unsupported required semantics.');
  const { requiredFeatures: _requiredFeatures, ...record } =
    StoredRecurringScheduleV1Schema.parse(value);
  if (
    (record.status === 'active'
      ? record.authorization?.revision !== record.revision
      : record.authorization !== null) ||
    record.actor.id !== record.id ||
    record.actor.responsibleUserId !== record.responsibleUserId ||
    (record.monthlyUtc !== undefined &&
      record.nextScheduledAt !== null &&
      !recurringNominalMatches(record, Date.parse(record.nextScheduledAt)))
  )
    throw new Error('RecurringSchedule has contradictory automation identity.');
  return record;
}
