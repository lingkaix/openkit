import { LaunchIdSchema, WorkerStorageTargetIdSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { SandboxTurnAdmissionSchema } from './sandbox-turn-admission-codecs.js';

export const LaunchEvidenceSchema = z.strictObject({
  launchId: LaunchIdSchema,
  packageSnapshotId: z.string().min(1),
  retainedStorage: z.strictObject({
    storageRef: WorkerStorageTargetIdSchema,
    workSlotRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    attachmentGeneration: z.number().int().positive(),
  }),
});

/** The original T1 survives T5 and later BINDs of the same physical participant. */
export function readOriginalTurnRun(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string,
  turnId: string,
  runId: string
) {
  const rows = drizzle(sqlite).all<{
    key: string;
    intent: string;
  }>(sql`SELECT original_key AS key, intent_json AS intent
    FROM lifecycle_original_commits WHERE request_id=${turnId} AND edge_id='T1'
    AND owner_module='History' AND object_name='Turn' AND committed_state='Running'
    AND json_extract(intent_json,'$.runOccurrenceId')=${runId} LIMIT 2`);
  if (rows.length !== 1) throw new Error('Missing or ambiguous original Turn admission.');
  const fact = z.record(z.string(), z.unknown()).parse(JSON.parse(rows[0]!.intent));
  const reservation = SandboxTurnAdmissionSchema.parse(fact.sandboxAdmission);
  const participantId = fact.sandboxParticipantId;
  if (
    rows[0]!.key !== `turn-admit:${turnId}:${reservation.expectedTurnRevision}` ||
    fact.threadId !== threadId ||
    fact.turnId !== turnId ||
    fact.harnessKind !== reservation.harnessKind ||
    reservation.workspaceId !== workspaceId ||
    reservation.threadId !== threadId ||
    reservation.turnId !== turnId ||
    reservation.attemptId !== runId ||
    typeof participantId !== 'string' ||
    !participantId ||
    fact.participantClaimRef !== `participant-run:${runId}:${reservation.operationId}`
  )
    throw new Error('Contradictory original Turn admission.');
  return { reservation, participantId, launch: LaunchEvidenceSchema.parse(fact.launch) };
}

/** A pre-launch refusal has no sandbox run. Never substitute another admission of this Turn. */
export function readTurnSandboxRun(
  sqlite: Database.Database,
  address: { workspaceId: string; threadId: string; turnId: string }
) {
  const row = drizzle(sqlite).get<{ recordJson: string }>(
    sql`SELECT record_json AS recordJson FROM control_turns WHERE id=${address.turnId} AND thread_id=${address.threadId}`
  );
  if (!row) throw new Error('Missing Turn for sandbox admission.');
  const runId = z.record(z.string(), z.unknown()).parse(JSON.parse(row.recordJson)).runOccurrenceId;
  if (
    runId === undefined ||
    (typeof runId === 'string' && runId.startsWith(`turn-admit:${address.turnId}:`))
  )
    return null;
  if (typeof runId !== 'string' || !runId) throw new Error('Invalid Turn run.');
  return readOriginalTurnRun(sqlite, address.workspaceId, address.threadId, address.turnId, runId);
}

type PublishedTurnAddress = {
  owner: { kind: string; workspaceId?: string | undefined };
  id: string;
  threadId: string;
};
/** Physical launch identity from the original admission. Internal Turns have no Worker materialization or reservation. */
export function launchForTurn(sqlite: Database.Database, turn: PublishedTurnAddress) {
  if (turn.owner.kind !== 'workspace' || !turn.owner.workspaceId) return null;

  const workspaceId = turn.owner.workspaceId;
  const run = readTurnSandboxRun(sqlite, { workspaceId, threadId: turn.threadId, turnId: turn.id });
  return run?.launch.launchId ?? readMaterializationLaunch(sqlite, turn.id);
}

/** Before sandbox T1, and for self-checks, use the launch accepted with the original materialization intent. */
export function readMaterializationLaunch(sqlite: Database.Database, turnId: string) {
  const rows = drizzle(sqlite).all<{
    executionId: string;
    launchId: string;
    attemptId: string;
  }>(sql`SELECT e.id AS executionId,
    json_extract(s.control_json,'$.authorityRefs[1]') AS launchId,
    json_extract(s.control_json,'$.attemptId') AS attemptId
 FROM control_executions e JOIN control_execution_steps s ON s.execution_id=e.id
 WHERE e.work_id=${turnId} AND json_extract(s.invocation_json,'$.carriage.operation')='worker.materialize'
 AND json_extract(s.control_json,'$.authorityRefs[0]')=e.work_id
 AND json_extract(s.control_json,'$.authorityRefs[2]')=json_extract(s.control_json,'$.attemptId')
 ORDER BY s.ordinal ASC`);
  if (rows.length === 0) return null;
  const distinctLaunches = new Set(rows.map((row) => row.launchId));
  if (distinctLaunches.size === 1) return LaunchIdSchema.parse(rows[0]!.launchId);
  // A release-refusal successor lawfully carries a distinct new launch ID only after its predecessor's release fenced with sandbox-release-refusal.
  if (rows.length === 2 && rows[0]!.executionId === rows[1]!.executionId) {
    const fenced = drizzle(sqlite).get<{ fenced: number }>(sql`SELECT 1 AS fenced
      FROM control_execution_steps
      WHERE execution_id=${rows[0]!.executionId}
        AND state='completed'
        AND json_extract(control_json,'$.attemptId')=${rows[0]!.attemptId}
        AND json_extract(invocation_json,'$.carriage.operation')='worker.release'
        AND json_extract(control_json,'$.outputRefs[0]') LIKE 'sandbox-release-refusal:%'
      LIMIT 1`);
    if (fenced?.fenced === 1) return LaunchIdSchema.parse(rows[1]!.launchId);
  }
  throw new Error('Conflicting materialization launch identities.');
}
