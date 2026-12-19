import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText, readRetainedV1 } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import { WorkerCanonicalEventRecordReaderSchema } from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { commitWorkerInputFinding } from '../runtime/execution-journal.js';
import { writeWorkerControlAcceptedRecord } from '../runtime/worker-control-records.js';
import { acceptWorkerControlSequence } from '../runtime/worker-control-sequences.js';
import { assertControlProductWriter } from './control-product-writer.js';
import { nanoHostQueries } from './core-write-reads.js';
import type { CoreDb } from './db.js';
import { WorkerHeartbeatRefusal } from './worker-control-heartbeat-codecs.js';
import { requireWorkerControlBinding } from './worker-control-heartbeat-native.js';
import {
  type ControlWorkerRecordCommand,
  type ControlWorkerRecordInput,
  ControlWorkerRecordPayloadSchema,
  type ControlWorkerRecordResult,
} from './worker-control-record-codecs.js';

/** Applies exactly one original nonterminal sequence, receipt or input proof stage, never a combined replacement tuple. */
export function applyControlWorkerRecord(native: {
  readonly sqlite: Database.Database;
  readonly coreDb: CoreDb;
  readonly input: ControlWorkerRecordCommand;
  readonly stage?: 'input-proof';
  readonly observedAt?: string;
}): ControlWorkerRecordResult {
  const { sqlite, coreDb, input, observedAt } = native;
  if (native.stage === 'input-proof') {
    assertControlProductWriter(coreDb.sqlite);
    return observeWorkerInputConsumption(coreDb, sqlite, input);
  }
  assertControlProductWriter(sqlite);
  const payload = ControlWorkerRecordPayloadSchema.parse(input.payload);
  const recordLineage =
    payload.kind === 'record' &&
    (payload.operation === 'event_append' || payload.operation === 'capability_summary')
      ? payload.record.lineage
      : undefined;
  requireWorkerControlBinding(coreDb, input, observedAt ?? new Date().toISOString(), {
    sqlite,
    ...(recordLineage ? { recordLineage } : {}),
  });
  return applyNanoHostWorkerRecord(sqlite, input.lineage, payload);
}

/** Commits a local sequence or receipt after the exact live Core decision. */
function applyNanoHostWorkerRecord(
  sqlite: Database.Database,
  lineage: ControlWorkerRecordInput['lineage'],
  payload: ControlWorkerRecordCommand['payload']
): ControlWorkerRecordResult {
  const owner = { sqlite };
  if (payload.kind === 'sequence') {
    const result = acceptWorkerControlSequence(owner, { ...payload, lineage });
    if (result.status !== 'accepted')
      throw new WorkerHeartbeatRefusal(result.code, result.message, 409);
    return {
      kind: 'sequence',
      duplicate: result.duplicate,
      nextExpectedSequence: result.nextExpectedSequence,
    };
  }
  writeWorkerControlAcceptedRecord(owner, { ...payload, lineage });
  return { kind: 'record' };
}

function conflict(): never {
  throw new WorkerHeartbeatRefusal(
    'worker_control_sequence_conflict',
    'Worker input evidence conflicts with its original submission.',
    409
  );
}

/** Read both durable Native publications under the authenticated original placement. */
function observeWorkerInputConsumption(
  db: CoreDb,
  sqlite: Database.Database,
  input: ControlWorkerRecordCommand
) {
  const { payload, lineage } = input;
  if (
    payload.kind !== 'record' ||
    payload.operation !== 'event_append' ||
    payload.record.event.type !== 'input.consumed'
  )
    conflict();
  const { record, sequence } = payload;
  const { submissionId, inputDigest } = payload.record.event.data;
  const {
    original: { lease },
    deploymentId,
  } = requireWorkerControlBinding(db, input, new Date().toISOString(), {
    sqlite,
    recordLineage: record.lineage,
  });
  if (
    sequence !== record.sequence ||
    payload.recordKey !== String(sequence) ||
    sha256Hex(lease.grant.attemptId) !== submissionId
  )
    conflict();
  const { existing, fingerprintMatches } = nanoHostQueries['nanohost.observation-evidence'](
    sqlite,
    lineage,
    sequence,
    canonicalJsonText(record)
  );
  if (
    !existing ||
    fingerprintMatches !== true ||
    !readRetainedV1(existing, () =>
      isDeepStrictEqual(
        WorkerCanonicalEventRecordReaderSchema.parse(JSON.parse(existing.recordJson)),
        record
      )
    )
  )
    conflict();
  if (
    !commitWorkerInputFinding(db, lease, {
      deploymentId,
      kind: 'consumed',
      inputDigest,
      digest: sha256CanonicalJson(record),
    })
  )
    conflict();
  return { kind: 'record' as const };
}
