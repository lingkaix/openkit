import { isDeepStrictEqual } from 'node:util';
import { canonicalJsonText } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerCanonicalTerminalEventDataInput,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import type {
  WorkerControlSequenceRecorder,
  WorkerControlSequenceRecorderInput,
  WorkerControlSequenceRecorderResult,
} from './worker-control-gateway.js';

/** Admitted SQLite connection for retained Worker sequence fingerprints. */
type WorkerControlSequenceDb = { readonly sqlite: Database.Database };

/**
 * Creates a SQLite recorder for retained Worker control sequence fingerprints.
 *
 * @param owner Admitted SQLite handle for the fingerprint table.
 * @returns Durable sequence recorder.
 */
export function createWorkerControlSequenceRecorder(
  owner: WorkerControlSequenceDb
): WorkerControlSequenceRecorder {
  return {
    accept(input) {
      return acceptWorkerControlSequence(owner, input);
    },
  };
}

/**
 * Accepts or rejects one Worker control sequence fingerprint against durable state.
 *
 * The caller supplies the writer transaction when this observation is part of a Worker record.
 *
 * @param owner Admitted SQLite handle for the fingerprint table.
 * @param input Sequence fingerprint input.
 * @returns Durable accept or reject outcome.
 */
export function acceptWorkerControlSequence(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): WorkerControlSequenceRecorderResult {
  const observed = inspectWorkerControlSequence(owner, input);
  if (observed.status !== 'accepted' || observed.duplicate) return observed;

  owner.sqlite
    .prepare(
      `
      INSERT INTO worker_control_sequence_fingerprints (
        workspace_id,
        thread_id,
        turn_id,
        agent_session_id,
        package_snapshot_id,
        request_id,
        operation,
        sequence,
        fingerprint,
        accepted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
    )
    .run(
      input.lineage.workspaceId,
      input.lineage.threadId,
      input.lineage.turnId,
      input.lineage.agentSessionId,
      input.lineage.packageSnapshotId,
      input.lineage.requestId ?? null,
      input.operation,
      input.sequence,
      input.fingerprint,
      new Date().toISOString()
    );

  return { ...observed, nextExpectedSequence: nextExpectedSequence(owner, input) };
}

/** Builds the exact two fingerprints used by both the admitted inspector and the final writer. */
export function workerFinalSequenceInputs(
  lineage: WorkerControlSequenceRecorderInput['lineage'],
  payload: {
    readonly sequence: number;
    readonly terminalData: WorkerCanonicalTerminalEventDataInput;
    readonly requireContinuous?: true | undefined;
  }
) {
  const { sequence, terminalData } = payload;
  const event = buildWorkerCanonicalTerminalEventRecord({ data: terminalData, lineage, sequence });
  return {
    event,
    final: {
      lineage,
      operation: 'final_status' as const,
      sequence,
      fingerprint: canonicalJsonText({ ...terminalData, lineage, sequence }),
    },
    append: {
      lineage,
      operation: 'event_append' as const,
      sequence,
      fingerprint: canonicalJsonText(event),
      ...(payload.requireContinuous ? { requireContinuous: true as const } : {}),
    },
  };
}

/** Checks the original two Native streams under the pinned reader before Core consumes intake. */
export function inspectNanoHostWorkerFinalSequences(
  owner: WorkerControlSequenceDb,
  lineage: WorkerControlSequenceRecorderInput['lineage'],
  payload: Parameters<typeof workerFinalSequenceInputs>[1]
) {
  if (!owner.sqlite.readonly || !owner.sqlite.inTransaction)
    throw new Error('Worker final preflight requires the pinned NanoHost read transaction.');
  const { final, append } = workerFinalSequenceInputs(lineage, payload);
  const finalSequence = inspectWorkerControlSequence(owner, final);
  if (finalSequence.status !== 'accepted') return finalSequence;
  const eventSequence = inspectWorkerControlSequence(owner, append);
  if (eventSequence.status !== 'accepted') return eventSequence;
  return {
    status: 'accepted' as const,
    finalStatusDuplicate: finalSequence.duplicate,
    eventDuplicate: eventSequence.duplicate,
    nextFinalStatusSequence: finalSequence.nextExpectedSequence,
    nextEventSequence: eventSequence.nextExpectedSequence,
  };
}

function inspectWorkerControlSequence(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): WorkerControlSequenceRecorderResult {
  const duplicate = matchesAcceptedWorkerControlSequence(owner, input);
  if (duplicate !== null) {
    if (!duplicate) {
      return {
        code: 'worker_control_sequence_conflict',
        message: `Worker control ${input.operation} sequence already accepted with different content: ${input.sequence}`,
        status: 'conflict',
      };
    }

    return {
      duplicate: true,
      nextExpectedSequence: nextExpectedSequence(owner, input),
      status: 'accepted',
    };
  }

  if (
    input.operation === 'event_append' &&
    input.requireContinuous &&
    hasObservationAtAnotherPosition(owner, input)
  )
    return {
      code: 'worker_control_sequence_conflict',
      status: 'conflict',
      message: 'Worker observation already owns another event position.',
    };

  const highest = highestAcceptedSequence(owner, input);
  if (
    input.operation === 'event_append' &&
    (input.requireContinuous === true ||
      (input.sequence > (highest ?? -1) + 1 &&
        owner.sqlite
          .prepare(`
        SELECT 1 FROM worker_control_sequence_fingerprints
        WHERE agent_session_id=? AND package_snapshot_id=? AND operation='event_append'
        AND CASE WHEN json_valid(fingerprint) THEN json_extract(fingerprint,'$.observationOmitted') END = 1
        LIMIT 1
      `)
          .get(input.lineage.agentSessionId, input.lineage.packageSnapshotId))) &&
    (
      owner.sqlite
        .prepare(`
      SELECT COUNT(*) AS count FROM worker_control_sequence_fingerprints
      WHERE agent_session_id=? AND package_snapshot_id=? AND operation='event_append'
        AND sequence >= 0 AND sequence < ?
    `)
        .get(input.lineage.agentSessionId, input.lineage.packageSnapshotId, input.sequence) as {
        count: number;
      }
    ).count !== input.sequence
  )
    return {
      code: 'worker_control_sequence_conflict',
      status: 'conflict',
      message: 'Uninspected Worker event positions prevent observation omission or final status.',
    };

  if (highest !== null && input.sequence < highest) {
    return {
      code: 'worker_control_sequence_stale',
      message: `Worker control ${input.operation} sequence is older than the latest accepted sequence: ${input.sequence}`,
      status: 'stale',
    };
  }
  return {
    duplicate: false,
    nextExpectedSequence: input.sequence + 1,
    status: 'accepted',
  };
}

/** Compares a retained observation without accepting a new sequence or changing liveness. */
export function matchesAcceptedWorkerControlSequence(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): boolean | null {
  const existing = owner.sqlite
    .prepare(
      `
      SELECT fingerprint
      FROM worker_control_sequence_fingerprints
      WHERE agent_session_id = ?
        AND package_snapshot_id = ?
        AND operation = ?
        AND sequence = ?
      `
    )
    .get(
      input.lineage.agentSessionId,
      input.lineage.packageSnapshotId,
      input.operation,
      input.sequence
    ) as { fingerprint: string } | undefined;
  if (!existing) return null;
  // Stored JSON is original evidence. Malformed data cannot prove an exact replay.
  try {
    return isDeepStrictEqual(JSON.parse(existing.fingerprint), JSON.parse(input.fingerprint));
  } catch {
    return false;
  }
}

/**
 * The sealed stream can finish original body handoffs. An earlier accepted metadata or chunk
 * fingerprint keeps its position, including when its descriptive receipt never committed.
 */
function hasObservationAtAnotherPosition(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): boolean {
  const fingerprint = JSON.parse(input.fingerprint) as {
    event?: { type?: string; data?: { observationId?: string; chunkIndex?: number } };
  } | null;
  const event = fingerprint?.event;
  if (
    !event?.data?.observationId ||
    (event.type !== 'observation.recorded' && event.type !== 'observation.content.chunk')
  )
    return false;
  return Boolean(
    owner.sqlite
      .prepare(`
    SELECT 1 FROM worker_control_sequence_fingerprints
    WHERE agent_session_id=? AND package_snapshot_id=? AND operation='event_append' AND sequence<>?
      AND CASE WHEN json_valid(fingerprint) THEN json_extract(fingerprint,'$.event.type') END = ?
      AND CASE WHEN json_valid(fingerprint) THEN json_extract(fingerprint,'$.event.data.observationId') END = ?
      AND CASE WHEN json_valid(fingerprint) THEN json_extract(fingerprint,'$.event.data.chunkIndex') END IS ?
    LIMIT 1
  `)
      .get(
        input.lineage.agentSessionId,
        input.lineage.packageSnapshotId,
        input.sequence,
        event.type,
        event.data.observationId,
        event.data.chunkIndex ?? null
      )
  );
}

/**
 * Reads the highest accepted sequence for one worker-control operation stream.
 *
 * @param owner Admitted SQLite handle for the fingerprint table.
 * @param input Sequence stream selector.
 * @returns Highest sequence, or null when none exists.
 */
function highestAcceptedSequence(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): number | null {
  const row = owner.sqlite
    .prepare(
      `
      SELECT MAX(sequence) AS highest
      FROM worker_control_sequence_fingerprints
      WHERE agent_session_id = ?
        AND package_snapshot_id = ?
        AND operation = ?
      `
    )
    .get(input.lineage.agentSessionId, input.lineage.packageSnapshotId, input.operation) as
    | { highest: number | null }
    | undefined;

  return row?.highest ?? null;
}

/**
 * Computes the durable next expected sequence for one operation stream.
 *
 * @param owner Admitted SQLite handle for the fingerprint table.
 * @param input Sequence stream selector.
 * @returns Next sequence after the durable high-watermark, or zero before any sequence.
 */
function nextExpectedSequence(
  owner: WorkerControlSequenceDb,
  input: WorkerControlSequenceRecorderInput
): number {
  const highest = highestAcceptedSequence(owner, input);

  return highest === null ? 0 : highest + 1;
}
