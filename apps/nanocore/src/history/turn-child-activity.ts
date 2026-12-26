import type { OperationOutput } from '@openkit/app-api-schemas';
import { WorkerObservationDataSchema } from '@openkit/worker-protocol';
import type { StorageReadTx } from '../storage/core-write-operation-table.js';
import { TURN_OBSERVATION_LIMITS } from './turn-observation-account.js';
import { StoredTurnObservationSchema } from './turn-observation-records.js';

export type ChildActivity = NonNullable<OperationOutput<'turn.read'>['childActivity']>;
type Child = Extract<ChildActivity, { children: unknown }>['children'][number];
const priority = { running: 0, failed: 1, unknown: 2, ended: 3 };

/** Only the storage worker sees origin references. No content column or Item is needed. */
export function readChildActivity(
  tx: StorageReadTx,
  turnId: string,
  ended: boolean,
  partial: boolean
): ChildActivity {
  // Filter after validation. Even a row with no readable observer or kind is a gap.
  const rows = tx.all<{ sequence: number; record_json: string }>(
    `SELECT sequence, record_json FROM control_work_observations
     WHERE turn_id = ? AND sequence <= ? ORDER BY sequence`,
    turnId,
    TURN_OBSERVATION_LIMITS.units
  );
  // Sequence starts at one. A missing row or the read bound leaves the count incomplete.
  const last = rows.at(-1)?.sequence ?? 0;
  if (last !== rows.length || last === TURN_OBSERVATION_LIMITS.units) partial = true;
  const origins = new Map<string, Child>();
  let marker: 'collecting' | 'off' | undefined;
  let unsupported = false;
  for (const row of rows) {
    let value: unknown;
    try {
      value = JSON.parse(row.record_json);
    } catch {
      partial = true;
      continue;
    }
    const record = StoredTurnObservationSchema.safeParse(value).data;
    if (!record || record.turnId !== turnId || record.seq !== row.sequence) {
      partial = true;
      continue;
    }
    if (record.obs !== 'worker-shim' || record.type !== 'runtime.observed') continue;
    const observation = WorkerObservationDataSchema.safeParse(record.payload).data;
    if (!observation) {
      partial = true;
      continue;
    }
    const { fact, observedAt } = observation;
    if (fact.kind === 'coverage' && fact.family === 'child-metadata') {
      if (fact.coverage === 'unsupported') unsupported = true;
      if (fact.coverage === 'unavailable') partial = true;
      // OpenCode finishes its baseline before this marker, even with content capture off.
      if (fact.coverage === 'collecting' || fact.coverage === 'off') marker = fact.coverage;
      continue;
    }
    const id = fact.runtimeOriginRef;
    if (!marker || fact.kind !== 'origin' || !id) continue;
    const prior = origins.get(id);
    if (!prior && !fact.parentRuntimeOriginRef) continue;
    const child: Child = prior ?? { state: 'unknown', firstObservedAt: observedAt };
    child.lastObservedAt = observedAt;
    // Later status reports need no parent link. Closing a failed helper preserves its failure.
    if (fact.phase === 'failed') child.state = 'failed';
    else if (child.state !== 'failed' && child.state !== 'ended') {
      if (fact.phase === 'closed') child.state = 'ended';
      else if (fact.phase === 'running' || fact.phase === 'started')
        child.state = ended ? 'unknown' : 'running';
      // Completion or interruption of a native Turn does not close the reusable child.
      else if (
        fact.phase === 'completed' ||
        fact.phase === 'interrupted' ||
        fact.phase === 'unknown'
      )
        child.state = 'unknown';
    }
    origins.set(id, child);
  }
  if (unsupported) return { reporting: 'unsupported' };
  if (marker !== 'collecting') {
    if (!partial && !origins.size) return { reporting: 'unknown' };
    partial = true;
  }
  const counts = { running: 0, ended: 0, failed: 0, unknown: 0 };
  const children = [...origins.values()];
  for (const child of children) counts[child.state]++;
  children.sort(
    (a, b) =>
      priority[a.state] - priority[b.state] ||
      Date.parse(b.lastObservedAt!) - Date.parse(a.lastObservedAt!)
  );
  return {
    reporting: partial ? 'partial' : 'complete',
    counts,
    children: children.slice(0, 32),
  };
}
