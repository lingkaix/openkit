import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import { recordDurableOriginalCommitInTransaction } from './receipt-table-writes.js';
import type { SandboxTurnAdmission } from './sandbox-turn-admission-codecs.js';
import { readParticipantRunReservation } from './sandbox-turn-admission-reads.js';

export function recordSandboxTurnAdmission(
  sqlite: Database.Database,
  input: SandboxTurnAdmission,
  participantId: string,
  timestamp: string
): void {
  recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey: `participant-run:${input.attemptId}:${input.operationId}`,
    ownerModule: 'Execution',
    objectName: 'SandboxParticipant',
    requestId: input.attemptId,
    committedState: 'Claimed',
    committedAt: timestamp,
    intent: { ...input, participantId },
  });
}

/** Pins the digest of the exact adapter handle on the original run, on the Native file. */
export function recordSandboxTurnSession(
  sqlite: Database.Database,
  input: {
    readonly harnessInstanceId: string;
    readonly bindingId: string;
    readonly digest: string;
    readonly resultFingerprint: string;
    readonly timestamp: string;
  }
): void {
  const member = drizzle(sqlite).get<{ runId: string; participantId: string }>(sql`
    SELECT run_occurrence_id AS runId, participant_id AS participantId FROM sandbox_participants
    WHERE harness_instance_id=${input.harnessInstanceId}
      AND harness_handle_id=${input.bindingId} AND state IN ('claimed', 'closing')`);
  if (!member) return;
  const original = readParticipantRunReservation(sqlite, member.runId);
  if (!original) return;
  if (
    original.participantId !== member.participantId ||
    original.harnessInstanceId !== input.harnessInstanceId ||
    original.bindingId !== input.bindingId
  )
    throw new Error('Native session report conflicts with its original run.');
  const originalKey = `participant-run-session:${member.runId}`;
  const existing = readDurableOriginalCommitByKey(sqlite, originalKey);
  if (existing) {
    const retained = JSON.parse(existing.intentJson);
    if (retained.digest !== input.digest || retained.participantId !== member.participantId)
      throw new Error('The original run reported a different native session.');
    return;
  }
  recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey,
    ownerModule: 'Execution',
    objectName: 'SandboxParticipant',
    requestId: member.runId,
    committedState: 'SessionReported',
    committedAt: input.timestamp,
    intent: {
      participantId: member.participantId,
      claimRef: `participant-run:${member.runId}:${original.operationId}`,
      digest: input.digest,
      resultFingerprint: input.resultFingerprint,
    },
  });
}
