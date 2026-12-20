import {
  type ActorRef,
  type AuditEvent,
  allocateEntityId,
  deriveEntityId,
  responsibleUserIdForActor,
  writeRetainedV1,
} from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  type CreateAutomationRequest,
  CreateAutomationRequestSchema,
  type UpdateAutomationRequest,
  UpdateAutomationRequestSchema,
} from '@openkit/protocol/retained';
import { sql } from 'drizzle-orm';
import { recordWorkspaceAuditEvent } from '../audit-events.js';
import {
  type advanceRecurringNominal,
  nextRecurringNominal,
  recurringNominalMatches,
  recurringPrefixThrough,
} from '../lib/recurring-cadence.js';
import {
  type AutomationDefinitionMutation,
  AutomationMutationError,
  AutomationRecordNotFoundError,
} from './control-store-admission-codecs.js';
import type { WorkspaceDb } from './lifecycle-commit-p03.js';
import {
  type ExpiredOccurrenceRange,
  findRecurringAutomationFromDb,
  occurrenceIdentity,
  type RecurringOccurrence,
  readRecurringSchedule,
  type Schedule,
} from './recurring-records.js';
import { StoredAutomationCadenceV1Schema } from './recurring-retained-v1.js';
import {
  commitWorkspaceQueueInputBatch,
  prepareWorkspaceQueueInput,
} from './workspace-queue-inputs.js';

type DefinitionCaller = {
  readonly actor: ActorRef;
  readonly authentication?: AuditEvent['authentication'];
  readonly userId: string;
};

/** Decides exactly one definition tuple within the caller's existing transaction or native savepoint. */
export function applyAutomationDefinitionInDb(
  db: WorkspaceDb,
  actor: ActorRef,
  mutation: AutomationDefinitionMutation,
  timestamp: string,
  authentication?: AuditEvent['authentication']
): Schedule | null {
  const userId = responsibleUserIdForActor(actor);
  if (!userId) throw new AutomationMutationError('Schedule changes require a responsible User.');
  const caller = { userId, actor, authentication };
  if (mutation.action === 'create')
    return createAutomationDefinition(db, caller, mutation.id, mutation.input, timestamp);
  if (mutation.action === 'update')
    return updateAutomationDefinition(db, caller, mutation.id, mutation.input, timestamp);
  deleteAutomationDefinition(db, caller, mutation.id, timestamp);
  return null;
}
/** Reads the existing immutable definition identity before its current lifecycle decision. */
function requireAutomationDefinition(db: WorkspaceDb, id: string): Schedule {
  const record = findRecurringAutomationFromDb(db, id);
  if (!record) throw new AutomationRecordNotFoundError(`Automation not found: ${id}`);
  return record;
}

/** Creates the original paused definition and caller Audit atomically. */
function createAutomationDefinition(
  db: WorkspaceDb,
  caller: DefinitionCaller,
  id: string,
  value: CreateAutomationRequest,
  timestamp: string
): Schedule {
  const input = CreateAutomationRequestSchema.strict().parse(value);
  if (input.intervalSeconds !== undefined) requireRecurringSuccessor(input, Date.parse(timestamp));
  const record: Schedule = {
    ...input,
    id,
    responsibleUserId: caller.userId,
    actor: { kind: 'automation', id, responsibleUserId: caller.userId },
    status: 'paused',
    revision: 1,
    authorization: null,
    nextScheduledAt: null,
    greatestAccountedScheduledAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    deletedAt: null,
  };
  writeRecurringScheduleInDb(db, record, true);
  auditAutomationDefinition(db, record, caller, 'create');
  return record;
}

/** Revalidates revision and seals only the original cadence inside the deciding section. */
function updateAutomationDefinition(
  db: WorkspaceDb,
  caller: DefinitionCaller,
  automationId: string,
  value: UpdateAutomationRequest,
  timestamp: string
): Schedule {
  const input = UpdateAutomationRequestSchema.strict().parse(value);
  let schedule = requireAutomationDefinition(db, automationId);
  if (schedule.status === 'deleted' || schedule.revision !== input.expectedRevision)
    throw new AutomationMutationError('Recurring schedule revision or lifecycle conflicts.');
  const { expectedRevision: _revision, status, scheduledAt, ...edits } = input;
  const editing = Object.keys(edits).length > 0;
  if (!editing && status === undefined)
    throw new AutomationMutationError('A recurring schedule mutation is required.');
  if (editing && (schedule.status !== 'paused' || status === 'active'))
    throw new AutomationMutationError('Edit requires a paused recurring schedule.');
  if (status === 'active') {
    // Date.parse truncates finer precision, so authored monthly fractions need an exact zero check.
    if (
      schedule.status !== 'paused' ||
      !scheduledAt ||
      !recurringNominalMatches(schedule, Date.parse(scheduledAt)) ||
      (schedule.monthlyUtc !== undefined && /\.[0-9]*[1-9][0-9]*Z$/.test(scheduledAt)) ||
      Date.parse(scheduledAt) < Date.parse(timestamp) ||
      (schedule.greatestAccountedScheduledAt !== null &&
        Date.parse(scheduledAt) <= Date.parse(schedule.greatestAccountedScheduledAt))
    )
      throw new AutomationMutationError('Resume requires a new current-or-future nominal instant.');
    schedule = {
      ...schedule,
      status,
      authorization: { userId: caller.userId, revision: schedule.revision + 1 },
      nextScheduledAt: new Date(scheduledAt).toISOString(),
    };
    requireRecurringSuccessor(schedule, Date.parse(scheduledAt));
  } else {
    if (scheduledAt !== undefined)
      throw new AutomationMutationError('A nominal instant is accepted only on resume.');
    if (status === 'paused') schedule = sealRecurringSchedule(db, schedule, timestamp);
    const candidate = { ...schedule, ...edits };
    if (edits.monthlyUtc !== undefined) delete candidate.intervalSeconds;
    if (edits.intervalSeconds !== undefined) delete candidate.monthlyUtc;
    for (const field of ['agentId', 'profileId', 'modelId'] as const)
      if (candidate[field] === null) delete candidate[field];
    schedule = readRecurringSchedule(JSON.stringify(candidate));
    if (edits.intervalSeconds !== undefined)
      requireRecurringSuccessor(schedule, Date.parse(timestamp));
  }
  const updated = { ...schedule, revision: schedule.revision + 1, updatedAt: timestamp };
  writeRecurringScheduleInDb(db, updated);
  auditAutomationDefinition(
    db,
    updated,
    caller,
    status === 'active' ? 'resume' : status === 'paused' ? 'pause' : 'edit'
  );
  return updated;
}

/** Retains the exact terminal tombstone without cancelling accepted work. */
function deleteAutomationDefinition(
  db: WorkspaceDb,
  caller: DefinitionCaller,
  automationId: string,
  timestamp: string
): void {
  let schedule = requireAutomationDefinition(db, automationId);
  if (schedule.status === 'deleted') return;
  schedule = sealRecurringSchedule(db, schedule, timestamp);
  const deleted: Schedule = {
    ...schedule,
    status: 'deleted',
    revision: schedule.revision + 1,
    updatedAt: timestamp,
    deletedAt: timestamp,
  };
  writeRecurringScheduleInDb(db, deleted);
  auditAutomationDefinition(db, deleted, caller, 'delete');
}

/** Seals all old-cadence instants through the mutation time before pause, edit or delete. */
function sealRecurringSchedule(db: WorkspaceDb, schedule: Schedule, timestamp: string): Schedule {
  if (schedule.status === 'active')
    schedule = accountRecurringExpiredPrefix(db, schedule, Date.parse(timestamp), timestamp);
  return { ...schedule, status: 'paused', authorization: null, nextScheduledAt: null };
}

export function insertOccurrence(
  db: WorkspaceDb,
  record: RecurringOccurrence | ExpiredOccurrenceRange
) {
  const kind = 'source' in record ? record.source.kind : 'range';
  const at = 'scheduledAt' in record ? record.scheduledAt : record.firstScheduledAt;
  const key = JSON.stringify([
    kind,
    'source' in record && record.source.kind === 'event' ? record.source.eventKey : at,
  ]);
  db.db.run(sql`INSERT INTO recurring_occurrences (id,schedule_id,kind,scheduled_at,occurrence_key,record_json)
 VALUES (${record.id},${record.scheduleId},${kind},${Date.parse(at)},${key},${JSON.stringify(record)})`);
}

/** Records one exact old prefix and moves the same definition cursor atomically. */
export function accountRecurringExpiredPrefix(
  db: WorkspaceDb,
  schedule: Schedule,
  now: number,
  timestamp: string,
  onError?: (error: unknown) => void
): Schedule {
  if (!schedule.nextScheduledAt) return schedule;
  const first = Date.parse(schedule.nextScheduledAt);
  if (first > now) return schedule;
  const coverage = recurringPrefixThrough(schedule, first, now);
  if (!coverage) return schedule;
  const { count, last } = coverage;
  const record: ExpiredOccurrenceRange = {
    id: allocateEntityId('range'),
    scheduleId: schedule.id,
    workspaceId: schedule.workspaceId,
    definitionRevision: schedule.revision,
    ...StoredAutomationCadenceV1Schema.parse(schedule),
    firstScheduledAt: new Date(first).toISOString(),
    lastScheduledAt: new Date(last).toISOString(),
    count,
    snapshot: snapshot(schedule),
    reason: 'deadline_elapsed',
    createdAt: timestamp,
    terminalAt: timestamp,
  };
  insertOccurrence(db, record);
  recordWorkspaceAuditEvent({
    workspaceDb: db,
    workspaceId: schedule.workspaceId,
    actor: schedule.actor,
    threadId: schedule.threadId,
    action: 'recurring.expired-range.record',
    resource: record.id,
    resourceRevision: schedule.revision,
    outcome: 'failed',
    summary: `Expired nominal range ${record.firstScheduledAt} through ${record.lastScheduledAt}; count ${count}.`,
    now: new Date(timestamp),
  });
  return advanceRecurringSchedule(db, schedule, last, onError);
}

/** Refuses new cadence authority when its actual admission anchor has no valid successor. */
function requireRecurringSuccessor(
  cadence: Parameters<typeof advanceRecurringNominal>[0],
  at: number
): void {
  if (nextRecurringNominal(cadence, at) === null)
    throw new AutomationMutationError('Recurring cadence has no representable UTC successor.');
}

/** Advances the exact nominal cadence, retaining its final instant when the calendar ends. */
export function advanceRecurringSchedule(
  db: WorkspaceDb,
  schedule: Schedule,
  at: number,
  onError?: (error: unknown) => void
): Schedule {
  const next = nextRecurringNominal(schedule, at, onError);
  const updated = {
    ...schedule,
    greatestAccountedScheduledAt: new Date(at).toISOString(),
    nextScheduledAt: next === null ? null : new Date(next).toISOString(),
  };
  writeRecurringScheduleInDb(db, updated);
  return updated;
}

export function newRecurringOccurrence(
  schedule: Schedule,
  generation: number,
  timestamp: string,
  event?: { eventKey: string; sourceTurnId: string; threadId: string; prompt: string }
): RecurringOccurrence {
  if (
    !schedule.authorization ||
    schedule.status !== 'active' ||
    (!event && !schedule.nextScheduledAt)
  )
    throw new AutomationMutationError('No current schedule authorization.');
  const scheduledAt = event ? timestamp : schedule.nextScheduledAt!;
  const source = event
    ? { kind: 'event' as const, eventKey: event.eventKey, sourceTurnId: event.sourceTurnId }
    : { kind: 'slot' as const };
  const body = snapshot(schedule);
  if (event) {
    body.threadId = event.threadId;
    body.prompt = event.prompt;
  }
  return {
    ...occurrenceIdentity(
      schedule.id,
      scheduledAt,
      source,
      generation,
      schedule.workspaceId,
      body.threadId,
      body.actor
    ),
    scheduleId: schedule.id,
    workspaceId: schedule.workspaceId,
    generation,
    source,
    scheduledAt,
    definitionRevision: schedule.revision,
    initiatedBy: schedule.authorization.userId,
    snapshot: body,
    inputDigest: sha256Hex(body.prompt),
    createdAt: timestamp,
    outcome: null,
  };
}

/** Attributes a definition mutation to its actual caller in the same Workspace transaction. */
function auditAutomationDefinition(
  db: WorkspaceDb,
  schedule: Schedule,
  caller: DefinitionCaller,
  action: 'create' | 'edit' | 'pause' | 'resume' | 'delete'
): void {
  recordWorkspaceAuditEvent({
    workspaceDb: db,
    workspaceId: schedule.workspaceId,
    actor: caller.actor,
    ...(caller.authentication ? { authentication: caller.authentication } : {}),
    threadId: schedule.threadId,
    category: 'command',
    action: `recurring.schedule.${action}`,
    resource: schedule.id,
    resourceRevision: schedule.revision,
    outcome: 'succeeded',
    summary: `Recurring schedule ${action}.`,
    now: new Date(schedule.updatedAt),
  });
}

/** Writes one definition and the indexed cursor under the caller's transaction when present. */
function writeRecurringScheduleInDb(db: WorkspaceDb, record: Schedule, insert = false): void {
  readRecurringSchedule(JSON.stringify(record));
  if (!insert) requireAutomationDefinition(db, record.id);
  const values = [
    record.workspaceId,
    record.responsibleUserId,
    record.status,
    record.revision,
    record.nextScheduledAt === null ? null : Date.parse(record.nextScheduledAt),
    JSON.stringify(record),
  ];
  if (insert)
    db.sqlite
      .prepare(`INSERT INTO recurring_schedules
    (workspace_id, responsible_user_id, status, revision, next_scheduled_at, record_json, id, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(...values, record.id, writeRetainedV1({}).schemaVersion);
  else
    db.sqlite
      .prepare(`UPDATE recurring_schedules SET workspace_id = ?, responsible_user_id = ?,
    status = ?, revision = ?, next_scheduled_at = ?, record_json = ? WHERE id = ?`)
      .run(...values, record.id);
}

/** Preserves the exact old authored request in each occurrence and missed-history range. */
function snapshot(schedule: Schedule): RecurringOccurrence['snapshot'] {
  return {
    threadId: schedule.threadId,
    actor: schedule.actor,
    prompt: schedule.prompt,
    ...(schedule.monthlyUtc === undefined ? {} : { monthlyUtc: { ...schedule.monthlyUtc } }),
    ...(schedule.agentId === undefined ? {} : { agentId: schedule.agentId }),
    ...(schedule.profileId === undefined ? {} : { profileId: schedule.profileId }),
    ...(schedule.modelId === undefined ? {} : { modelId: schedule.modelId }),
  };
}

/** Publish the occurrence, original prompt and Audit together in the Workspace. */
export function fire(db: WorkspaceDb, r: RecurringOccurrence) {
  const scope = {
    workspaceId: db.workspaceId,
    threadId: r.snapshot.threadId,
    turnId: r.turnId,
    originalInvocationId: r.requestId,
  };
  const prepared = prepareWorkspaceQueueInput(db, scope, {
    input: {
      owner: { kind: 'workspace', workspaceId: db.workspaceId },
      inputId: deriveEntityId('it', ['task-user', r.turnId]),
      digest: r.inputDigest,
    },
    text: r.snapshot.prompt,
  });
  insertOccurrence(db, r);
  commitWorkspaceQueueInputBatch(db, prepared);
  recordWorkspaceAuditEvent({
    workspaceDb: db,
    workspaceId: db.workspaceId,
    threadId: scope.threadId,
    actor: r.snapshot.actor,
    action: 'recurring.occurrence.record',
    resource: r.id,
    resourceRevision: r.definitionRevision,
    outcome: 'succeeded',
    summary: 'Recorded scheduled input.',
    now: new Date(r.createdAt),
  });
  return r;
}
