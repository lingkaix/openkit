import { deriveEntityId, readRetainedV1 } from '@openkit/protocol';
import { sql } from 'drizzle-orm';
import {
  currentAccessTokenActor,
  isWorkspaceOperationAuthorized,
} from '../auth/operation-authorizer.js';
import {
  accountRecurringExpiredPrefix,
  advanceRecurringSchedule,
  applyAutomationDefinitionInDb,
  fire,
  newRecurringOccurrence,
} from './automation-definition-native.js';
import {
  type ControlAutomationScanner,
  type ControlAutomationScannerResult,
  ControlAutomationScannerSchema,
} from './automation-scanner-codecs.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import { presentControlFacts } from './control-store-input.js';
import { readWorkspaceLifecycleAtRoot } from './db.js';
import { isActiveWorkspaceGeneration } from './fs-layout.js';
import type { WorkspaceDb } from './lifecycle-commit-p03.js';
import {
  ExpiredOccurrenceRangeSchema,
  findOccurrence,
  findRecurringAutomationFromDb,
  RECURRING_DEADLINE_MS,
  readRecurringOccurrence,
  readRecurringSchedule,
} from './recurring-records.js';
import { readWorkspaceQueueInput } from './workspace-queue-inputs.js';

type Row = { schemaVersion: number; record_json: string };
const schedule = (row: Row) => readRetainedV1(row, () => readRecurringSchedule(row.record_json));
const occurrence = (row: Row & { kind: string }) => {
  const record = readRetainedV1(row, () => readRecurringOccurrence(row.record_json));
  if (row.kind !== record.source.kind) throw new ControlProductPreconditionError();
  return record;
};

/** All decisions use the selected Workspace writer's own transaction. */
export function applyAutomationScannerInDb(
  db: WorkspaceDb,
  raw: ControlAutomationScanner,
  core?: Parameters<typeof isWorkspaceOperationAuthorized>[0]
): ControlAutomationScannerResult {
  const input = ControlAutomationScannerSchema.parse(raw);
  const { generation } = readWorkspaceLifecycleAtRoot(db.dataRoot, db.workspaceId) ?? {};
  if (
    !db.sqlite.inTransaction ||
    !generation ||
    !isActiveWorkspaceGeneration(db.dataRoot, db.workspaceId, db.sqlite.name)
  )
    throw new ControlProductPreconditionError();
  const pending = sql`outcome IS NULL AND kind <> 'range' AND json_extract(record_json,'$.generation')=${generation}`;
  switch (input.action) {
    case 'lineage':
      return {
        kind: 'lineage',
        ownerUserId:
          db.db.get<{ owner: string }>(
            sql`SELECT responsible_user_id AS owner FROM recurring_schedules WHERE id=${input.id} AND workspace_id=${db.workspaceId}`
          )?.owner ?? null,
      };
    case 'get':
      return { kind: 'schedule', record: findRecurringAutomationFromDb(db, input.id) };
    case 'list':
      return {
        kind: 'list',
        items: db.db
          .all<Row>(
            sql`SELECT schema_version AS schemaVersion,record_json FROM recurring_schedules WHERE workspace_id=${db.workspaceId} ORDER BY id`
          )
          .map(schedule),
      };
    case 'history': {
      // The API cursor is a nominal instant. Events can share that instant and are
      // retained in the portable history, outside the cadence projection.
      const rows = db.db.all<Row & { kind: string; scheduled_at: number; published: number }>(
        sql`SELECT schema_version AS schemaVersion,record_json,kind,scheduled_at,
          EXISTS(SELECT 1 FROM control_turns t WHERE t.id=json_extract(recurring_occurrences.record_json,'$.turnId')
          AND t.thread_id=json_extract(recurring_occurrences.record_json,'$.snapshot.threadId')) AS published
          FROM recurring_occurrences WHERE schedule_id=${input.id} AND kind <> 'event' AND scheduled_at<${input.before ? Date.parse(input.before) : Number.MAX_SAFE_INTEGER} ORDER BY scheduled_at DESC LIMIT ${input.limit + 1}`
      );
      return {
        kind: 'history',
        items: rows.slice(0, input.limit).map((row) =>
          row.kind === 'range'
            ? {
                kind: 'expired-range',
                record: readRetainedV1(row, () =>
                  ExpiredOccurrenceRangeSchema.parse(JSON.parse(row.record_json))
                ),
              }
            : { kind: 'occurrence', record: occurrence(row), turnPublished: row.published === 1 }
        ),
        nextBefore:
          rows.length > input.limit
            ? new Date(rows[input.limit - 1]!.scheduled_at).toISOString()
            : null,
      };
    }
    case 'definition': {
      const { mutation, userId, timestamp } = input;
      const actor = input.actor && presentControlFacts(input.actor);
      if (
        actor &&
        (!core ||
          actor.userId !== userId ||
          input.authentication?.credentialKind !== actor.kind ||
          !isWorkspaceOperationAuthorized(core, actor, db.workspaceId, {
            mutating: true,
            policyOperation: 'workspace.configure',
          }))
      )
        return { kind: 'denied', message: 'Workspace admission denied.' };
      if (mutation.action === 'create' && mutation.input.workspaceId !== db.workspaceId)
        throw new ControlProductPreconditionError();
      return {
        kind: 'schedule',
        record: applyAutomationDefinitionInDb(
          db,
          actor?.kind === 'token' && core
            ? currentAccessTokenActor(core, actor)
            : { kind: 'user', id: userId },
          mutation,
          timestamp,
          input.authentication
        ),
      };
    }
    case 'wake':
      return {
        kind: 'wake',
        at: db.db.get<{ at: number | null }>(
          sql`SELECT CASE WHEN EXISTS(SELECT 1 FROM recurring_occurrences WHERE ${pending}) THEN 0 ELSE (SELECT min(next_scheduled_at) FROM recurring_schedules WHERE status='active') END AS at`
        )!.at,
      };
    case 'scan': {
      const now = Date.parse(input.timestamp);
      // Visit each outstanding key once before wrapping, even when an older page stays blocked.
      const page = (after?: typeof input.after) =>
        db.db.all<Row & { kind: string; scheduled_at: number; id: string }>(
          sql`SELECT schema_version AS schemaVersion,record_json,kind,scheduled_at,id FROM recurring_occurrences WHERE ${pending}
          ${after ? sql`AND (scheduled_at,id)>(${after.at},${after.id})` : sql.empty()} ORDER BY scheduled_at,id LIMIT 64`
        );
      let rows = page(input.after);
      if (!rows.length && input.after) rows = page();
      const last = rows.at(-1);
      const next = last ? { at: last.scheduled_at, id: last.id } : null;
      const occurrences = rows.map(occurrence);
      for (const r of occurrences) {
        const staged = readWorkspaceQueueInput(
          db.dataRoot,
          { workspaceId: r.workspaceId, threadId: r.snapshot.threadId, turnId: r.turnId },
          {
            inputId: deriveEntityId('it', ['task-user', r.turnId]),
            owner: { kind: 'workspace', workspaceId: r.workspaceId },
            digest: r.inputDigest,
          },
          db
        );
        if (staged?.originalInvocationId !== r.requestId || staged.text !== r.snapshot.prompt)
          throw new ControlProductPreconditionError();
      }
      const due = db.db.all<Row>(
        sql`SELECT schema_version AS schemaVersion,record_json FROM recurring_schedules WHERE status='active' AND next_scheduled_at<=${now} ORDER BY next_scheduled_at,id LIMIT 64`
      );
      for (const row of due) {
        const current = schedule(row);
        if (current.workspaceId !== db.workspaceId || current.status !== 'active')
          throw new ControlProductPreconditionError();
        const next = accountRecurringExpiredPrefix(
          db,
          current,
          now - RECURRING_DEADLINE_MS,
          input.timestamp
        );
        if (!next.nextScheduledAt || Date.parse(next.nextScheduledAt) > now) continue;
        occurrences.push(fire(db, newRecurringOccurrence(next, generation, input.timestamp)));
        advanceRecurringSchedule(db, next, Date.parse(next.nextScheduledAt));
      }
      return { kind: 'scan', occurrences, next };
    }
    case 'duplicate':
    case 'find':
      return { kind: 'occurrence', record: findOccurrence(db, input) };
    case 'event': {
      const duplicate = findOccurrence(db, {
        scheduleId: input.scheduleId,
        eventKey: input.eventKey,
      });
      if (duplicate) return { kind: 'occurrence', record: duplicate };
      const poll = findOccurrence(db, { queueEntryId: input.queueEntryId });
      const current = findRecurringAutomationFromDb(db, input.scheduleId);
      if (
        !poll ||
        poll.source.kind !== 'slot' ||
        poll.outcome?.kind !== 'accepted' ||
        poll.generation !== generation ||
        poll.turnId !== input.sourceTurnId ||
        poll.scheduleId !== input.scheduleId ||
        current?.status !== 'active' ||
        poll.definitionRevision !== current.revision ||
        poll.initiatedBy !== current.authorization?.userId
      )
        return { kind: 'denied', message: 'Poll authority changed.' };
      return {
        kind: 'occurrence',
        record: fire(db, newRecurringOccurrence(current, generation, input.timestamp, input)),
      };
    }
    case 'outcome': {
      const r = findOccurrence(db, input);
      if (!r || r.generation !== generation) throw new ControlProductPreconditionError();
      if (!r.outcome) {
        r.outcome = input.outcome;
        if (
          db.db.run(
            sql`UPDATE recurring_occurrences SET record_json=${JSON.stringify(r)} WHERE queue_entry_id=${input.queueEntryId} AND outcome IS NULL`
          ).changes !== 1
        )
          throw new ControlProductPreconditionError();
      }
      return { kind: 'occurrence', record: r };
    }
  }
}
