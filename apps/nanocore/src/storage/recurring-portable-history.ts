import { readRetainedV1 } from '@openkit/protocol';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import type { WorkspaceDb } from './lifecycle-commit-p03.js';
import {
  type ExpiredOccurrenceRange,
  ExpiredOccurrenceRangeSchema,
  type RecurringOccurrence,
  readRecurringOccurrence,
  readRecurringSchedule,
} from './recurring-records.js';
import {
  StoredRecurringOccurrenceV1Schema,
  StoredRecurringScheduleV1Schema,
} from './recurring-retained-v1.js';
/** Required marker for the three inert recurring portable record families. */
export const RECURRING_PORTABLE_FEATURE = 'workspace.recurring-triggers.v1';
export const RECURRING_PORTABLE_PATHS = {
  schedules: 'records/recurring-schedules.jsonl',
  occurrences: 'records/recurring-occurrences.jsonl',
  expiredRanges: 'records/recurring-expired-ranges.jsonl',
} as const;
const historySchema = z.object({
  schedules: z.array(StoredRecurringScheduleV1Schema),
  occurrences: z.array(StoredRecurringOccurrenceV1Schema),
  expiredRanges: z.array(ExpiredOccurrenceRangeSchema),
  requiredFeatures: z.array(z.never()).optional(),
});
/** Inert history only; no value of this type is a live Core automation or scheduler input. */
export type RecurringPortableHistory = z.infer<typeof historySchema>;
/** Exact exported canonical graph used to verify Thread and retained Turn references. */
export interface RecurringPortableReferences {
  workspaceId: string;
  threadIds: ReadonlySet<string>;
  turns: ReadonlyMap<string, string>;
}

/** Reads the whitelist projection and rejects contradictory identities, coverage, attempts and references. */
export function readRecurringPortableHistory(
  value: unknown,
  references?: RecurringPortableReferences
): RecurringPortableHistory {
  const graph = historySchema.parse(value);
  const schedules = new Map(
    graph.schedules.map((s) => [s.id, readRecurringSchedule(JSON.stringify(s))])
  );
  const ids = new Set(schedules.keys());
  if (ids.size !== graph.schedules.length) throw new Error('Duplicate schedule.');
  const keys = new Set<string>();
  const intervals = new Map<string, [number, number][]>();
  const slots = new Map(
    graph.occurrences
      .filter((r) => r.source.kind === 'slot' && r.outcome?.kind === 'accepted')
      .map((r) => [r.turnId, r])
  );
  for (const s of schedules.values()) {
    if (
      (references &&
        (s.workspaceId !== references.workspaceId || !references.threadIds.has(s.threadId))) ||
      (s.status !== 'active' && s.nextScheduledAt !== null) ||
      (s.nextScheduledAt &&
        s.greatestAccountedScheduledAt &&
        Date.parse(s.nextScheduledAt) <= Date.parse(s.greatestAccountedScheduledAt))
    )
      throw new Error('Contradictory schedule cursor or target.');
  }
  for (const r of [...graph.occurrences, ...graph.expiredRanges]) {
    const s = schedules.get(r.scheduleId);
    if (
      !s ||
      ids.has(r.id) ||
      r.workspaceId !== s.workspaceId ||
      r.snapshot.actor.id !== s.id ||
      r.snapshot.actor.responsibleUserId !== s.responsibleUserId ||
      r.definitionRevision > s.revision ||
      // A refused event reserves a child id, but a lost poll cannot create the Thread.
      (references &&
        !references.threadIds.has(r.snapshot.threadId) &&
        !(
          'source' in r &&
          r.source.kind === 'event' &&
          r.outcome?.kind === 'refused' &&
          !references.turns.has(r.turnId)
        ))
    )
      throw new Error('Contradictory occurrence lineage.');
    ids.add(r.id);
    if ('source' in r) {
      readRecurringOccurrence(JSON.stringify(r));
      if (
        references &&
        (!r.outcome ||
          (r.outcome.kind === 'accepted' && references.turns.get(r.turnId) !== r.snapshot.threadId))
      )
        throw new Error('Missing scheduled Turn or outcome.');
      if (r.source.kind === 'event') {
        const key = JSON.stringify([s.id, r.source.eventKey]);
        const poll = slots.get(r.source.sourceTurnId);
        if (
          keys.has(key) ||
          !poll ||
          poll.scheduleId !== s.id ||
          poll.definitionRevision !== r.definitionRevision ||
          poll.generation !== r.generation ||
          poll.initiatedBy !== r.initiatedBy
        )
          throw new Error('Contradictory external event.');
        keys.add(key);
        continue;
      }
    }
    const first = Date.parse('source' in r ? r.scheduledAt : r.firstScheduledAt);
    const last = 'source' in r ? first : Date.parse(r.lastScheduledAt);
    if (
      !s.greatestAccountedScheduledAt ||
      last > Date.parse(s.greatestAccountedScheduledAt) ||
      (!('source' in r) && Date.parse(r.terminalAt) < last)
    )
      throw new Error('Contradictory recurring history coverage.');
    const spans = intervals.get(s.id) ?? [];
    spans.push([first, last]);
    intervals.set(s.id, spans);
  }
  for (const spans of intervals.values()) {
    spans.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++)
      if (spans[i]![0] <= spans[i - 1]![1]) throw new Error('Overlapping recurring history.');
  }
  return graph;
}

/** Read only the selected Workspace cut, including the original event and range keys. */
export function exportRecurringPortableHistory(
  sqlite: WorkspaceDb['sqlite'],
  workspaceId: string,
  references?: RecurringPortableReferences
) {
  const db = drizzle(sqlite);
  type Row = { schemaVersion: number; record_json: string; id: string };
  const schedules = db
    .all<Row>(
      sql`SELECT schema_version AS schemaVersion,record_json,id FROM recurring_schedules ORDER BY id`
    )
    .map((row) => {
      const s = readRetainedV1(row, () => readRecurringSchedule(row.record_json));
      if (s.workspaceId !== workspaceId || s.id !== row.id)
        throw new Error('Schedule scope mismatch.');
      return s;
    });
  const occurrences: RecurringOccurrence[] = [];
  const expiredRanges: ExpiredOccurrenceRange[] = [];
  for (const row of db.all<
    Row & { kind: string; schedule_id: string; occurrence_key: string; scheduled_at: number }
  >(
    sql`SELECT schema_version AS schemaVersion,record_json,id,kind,schedule_id,occurrence_key,scheduled_at FROM recurring_occurrences ORDER BY id`
  )) {
    const record = readRetainedV1(row, () =>
      row.kind === 'range'
        ? ExpiredOccurrenceRangeSchema.parse(JSON.parse(row.record_json))
        : readRecurringOccurrence(row.record_json)
    );
    const at = 'source' in record ? record.scheduledAt : record.firstScheduledAt;
    const key = JSON.stringify([
      row.kind,
      'source' in record && record.source.kind === 'event' ? record.source.eventKey : at,
    ]);
    if (
      row.id !== record.id ||
      row.schedule_id !== record.scheduleId ||
      key !== row.occurrence_key ||
      Date.parse(at) !== row.scheduled_at ||
      ('source' in record && row.kind !== record.source.kind)
    )
      throw new Error('Contradictory occurrence key.');
    if ('source' in record) occurrences.push(record);
    else expiredRanges.push(record);
  }
  return readRecurringPortableHistory({ schedules, occurrences, expiredRanges }, references);
}

/** W1 cannot carry the source deployment's enable authorization into the new generation. */
export function pauseRestoredSchedules(db: WorkspaceDb) {
  if (!db.sqlite.inTransaction)
    throw new Error('W1 schedule reset requires the candidate transaction.');
  db.db.run(sql`UPDATE recurring_schedules SET status='paused',revision=revision+1,next_scheduled_at=NULL,
 record_json=json_set(record_json,'$.authorization',NULL,'$.status','paused','$.revision',revision+1,'$.nextScheduledAt',NULL) WHERE status='active'`);
}

export function readRecurringPortableFiles(
  files: ReadonlyMap<string, string>,
  references: RecurringPortableReferences
): RecurringPortableHistory {
  const values = Object.entries(RECURRING_PORTABLE_PATHS).map(([family, path]) => {
    const text = files.get(path);
    if (text === undefined) throw new Error(`Missing recurring portable file: ${path}`);
    if (text !== '' && !text.endsWith('\n'))
      throw new Error(`Uncommitted recurring portable file: ${path}`);
    return [
      family,
      text === ''
        ? []
        : text
            .slice(0, -1)
            .split('\n')
            .map((line) => JSON.parse(line)),
    ];
  });
  return readRecurringPortableHistory(Object.fromEntries(values), references);
}
