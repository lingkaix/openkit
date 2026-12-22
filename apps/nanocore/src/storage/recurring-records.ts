import { isDeepStrictEqual } from 'node:util';
import {
  type ActorRef,
  deriveEntityId,
  readRetainedV1,
  type TurnOwner,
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

export function matchesOccurrence(r: RecurringOccurrence, e: CoreSchedulerQueueEntry) {
  return (
    r.queueEntryId === e.queueEntryId &&
    r.requestId === e.requestId &&
    r.turnId === e.turnId &&
    r.workspaceId === e.workspaceId &&
    r.snapshot.threadId === e.threadId &&
    (r.snapshot.agentId === undefined || r.snapshot.agentId === e.requestedAgentId) &&
    (r.snapshot.modelId ?? null) === e.modelId &&
    (r.snapshot.profileId ?? null) === e.profileRef &&
    r.inputDigest === e.inputRef.digest &&
    e.inputRef.inputId === deriveEntityId('it', ['task-user', r.turnId]) &&
    e.triggerActor.kind === 'automation' &&
    e.triggerActor.id === r.scheduleId &&
    e.triggerActor.responsibleUserId === r.snapshot.actor.responsibleUserId &&
    schedulerAdmissionInputHash(e) === e.inputHash
  );
}

/** Minimal canonical Turn facts needed to check scheduled publication and settlement. */
export interface ScheduledTurnMetadataLike {
  readonly id: string;
  readonly owner: TurnOwner;
  readonly threadId: string;
  readonly agentId: string;
  readonly agentProfileId?: string | null | undefined;
  readonly triggerActor: ActorRef;
  readonly reasoningEffort?: string | null | undefined;
  readonly status: string;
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
    (entry.reasoningEffort ?? null) !== (turn.reasoningEffort ?? null) ||
    (entry.status === 'queued' && turn.status !== 'pending')
  ) {
    return 'turn_contradictory';
  }
  return null;
}

/** Proved settlement outcome derived strictly from the stored reservation and canonical Turn. */
export type ProvedOccurrenceSettlement =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'contradiction'; readonly reason: string };

/**
 * Single authoritative decision returning the settlement outcome proved by the stored Core
 * reservation and canonical Workspace Turn, or the contradiction between them.
 */
export function decideProvedOccurrenceSettlement(
  occurrence: RecurringOccurrence,
  reservation: CoreSchedulerQueueEntry | null,
  turn: ScheduledTurnMetadataLike | null
): ProvedOccurrenceSettlement {
  if (!turn && (!reservation || reservation.status === 'cancelled')) {
    return { kind: 'refused' };
  }
  if (!reservation) {
    return { kind: 'contradiction', reason: 'turn_without_reservation' };
  }
  if (reservation.status !== 'queued' && reservation.status !== 'admitted') {
    return { kind: 'contradiction', reason: `reservation_status_${reservation.status}` };
  }
  if (
    occurrence.initiatedBy !== occurrence.snapshot.actor.responsibleUserId ||
    !matchesOccurrence(occurrence, reservation)
  ) {
    return { kind: 'contradiction', reason: 'reservation_occurrence_mismatch' };
  }
  const issue = canonicalScheduledTurnPublicationIssue(reservation, turn);
  if (issue !== null) {
    return { kind: 'contradiction', reason: issue };
  }
  return { kind: 'accepted' };
}

/** Unified settlement decision covering first acceptance, refusal, replay, and contradiction. */
export function decideOccurrenceSettlement(input: {
  readonly occurrence: RecurringOccurrence;
  readonly requested: NonNullable<RecurringOccurrence['outcome']>;
  readonly reservation: CoreSchedulerQueueEntry | null;
  readonly turn: ScheduledTurnMetadataLike | null;
}):
  | { readonly action: 'replay'; readonly occurrence: RecurringOccurrence }
  | { readonly action: 'commit'; readonly outcome: NonNullable<RecurringOccurrence['outcome']> }
  | { readonly action: 'conflict'; readonly reason: string } {
  if (input.occurrence.outcome !== null) {
    return isDeepStrictEqual(input.occurrence.outcome, input.requested)
      ? { action: 'replay', occurrence: input.occurrence }
      : { action: 'conflict', reason: 'outcome_contradiction' };
  }
  const proved = decideProvedOccurrenceSettlement(input.occurrence, input.reservation, input.turn);
  if (proved.kind !== input.requested.kind) {
    return {
      action: 'conflict',
      reason: proved.kind === 'contradiction' ? proved.reason : `proved_${proved.kind}`,
    };
  }
  return { action: 'commit', outcome: input.requested };
}

type Owner = Pick<WorkspaceDb, 'sqlite' | 'workspaceId'>;
type Row = { schemaVersion: number; record_json: string };
export function findRecurringAutomationFromDb(db: Owner, id: string) {
  const row = drizzle(db.sqlite).get<Row>(
    sql`SELECT schema_version AS schemaVersion,record_json FROM recurring_schedules WHERE id=${id} AND workspace_id=${db.workspaceId}`
  );
  return row ? readRetainedV1(row, () => readRecurringSchedule(row.record_json)) : null;
}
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
