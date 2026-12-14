import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import {
  readDurableOriginalCommitByKey,
  recordDurableOriginalCommitInTransaction,
} from './lifecycle-commit-p03.js';

import {
  type SandboxTurnAdmission,
  SandboxTurnAdmissionSchema,
} from './sandbox-turn-admission-codecs.js';

const originalReservation = SandboxTurnAdmissionSchema.extend({ participantId: z.string().min(1) });

/** A BIND retains the process's original launch ref, not this run's operation ID. */
export function readParticipantRunReservation(sqlite: Database.Database, runId: string) {
  const rows = drizzle(sqlite).all<{ originalKey: string; intentJson: string }>(sql`
    SELECT original_key AS originalKey, intent_json AS intentJson FROM lifecycle_original_commits
    WHERE request_id=${runId} AND owner_module='Execution'
      AND object_name='SandboxParticipant' AND committed_state='Claimed'
      AND original_key GLOB ${`participant-run:${runId}:*`} LIMIT 2`);
  const [row] = rows;
  if (!row) return null;
  const original = originalReservation.parse(JSON.parse(row.intentJson));
  if (
    rows.length !== 1 ||
    original.attemptId !== runId ||
    row.originalKey !== `participant-run:${runId}:${original.operationId}`
  )
    throw new Error('Participant run has no unique original reservation.');
  return original;
}

/** Only a run end covered by its own BIND reservation proves a pre-T1 release. */
export function releasedPreT1Bind(runId: string | SQL) {
  return sql`SELECT 1 AS released FROM lifecycle_original_commits e
    JOIN lifecycle_original_commits r ON r.original_key=json_extract(e.intent_json,'$.cover')
    WHERE e.request_id=${runId} AND e.owner_module='Execution'
      AND e.object_name='SandboxParticipant' AND e.committed_state='Released'
      AND e.original_key='participant-run-end:' || e.request_id || ':' || json_extract(r.intent_json,'$.participantId')
      AND r.request_id=e.request_id AND r.owner_module='Execution'
      AND r.object_name='SandboxParticipant' AND r.committed_state='Claimed'
      AND r.original_key='participant-run:' || e.request_id || ':' || json_extract(r.intent_json,'$.operationId')
      AND json_extract(r.intent_json,'$.kind')='bind'`;
}

export function readOriginalSandboxTurnAdmission(
  sqlite: Database.Database,
  input: SandboxTurnAdmission
) {
  const key = `participant-run:${input.attemptId}:${input.operationId}`;
  const original = readDurableOriginalCommitByKey(sqlite, key);
  if (
    original?.ownerModule !== 'Execution' ||
    original.objectName !== 'SandboxParticipant' ||
    original.committedState !== 'Claimed' ||
    original.requestId !== input.attemptId
  )
    return null;
  const fact = originalReservation.parse(JSON.parse(original.intentJson));
  const { participantId, ...admission } = fact;
  if (!isDeepStrictEqual(input, admission))
    throw new Error('The original participant run has a different admission.');
  return { originalKey: key, participantId };
}

export function readSandboxTurnAdmission(sqlite: Database.Database, input: SandboxTurnAdmission) {
  const original = readOriginalSandboxTurnAdmission(sqlite, input);
  if (!original) return null;
  const member = drizzle(sqlite).get<{
    storageRef: string | null;
    attachmentGeneration: number | null;
    workSlotRef: string | null;
  }>(sql`SELECT p.storage_ref AS storageRef, p.attachment_generation AS attachmentGeneration, p.work_slot_ref AS workSlotRef
    FROM sandbox_participants p
    JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
    JOIN nanohost_runtime_targets h ON h.target_id = s.runtime_target_id
    JOIN harness_instance_records a ON a.harness_instance_id = p.harness_instance_id
    WHERE p.workspace_id=${input.workspaceId} AND p.db_generation=${input.dbGeneration}
      AND p.thread_id=${input.threadId} AND p.turn_id=${input.turnId}
      AND p.attempt_id=${input.attemptId} AND p.run_occurrence_id=${input.attemptId}
      AND p.participant_id=${original.participantId} AND p.sandbox_incarnation=${input.incarnationId}
      AND p.harness_instance_id=${input.harnessInstanceId} AND p.harness_sequence=${input.sequence}
      AND p.harness_handle_id=${input.bindingId} AND p.state='claimed'
      AND a.sandbox_runtime_id=p.sandbox_incarnation
      AND NOT EXISTS (
        SELECT 1 FROM sandbox_participants peer
        WHERE peer.workspace_id=p.workspace_id AND peer.db_generation=p.db_generation
          AND peer.run_occurrence_id=p.run_occurrence_id AND peer.participant_id<>p.participant_id
          AND peer.state IN ('claimed', 'closing')
      )
      AND s.lifecycle_state='open' AND s.drain_state='accepting' AND s.cleanup_state='clean'
      AND s.whole_retirement_pinned=0 AND h.ready=1 AND h.predecessor_fenced=1
      AND h.physical_epoch=s.origin_physical_epoch AND a.adapter_id=${input.harnessKind}
      AND NOT EXISTS (
        SELECT 1 FROM sandbox_participants peer
        JOIN harness_instance_records other ON other.harness_instance_id=peer.harness_instance_id
        WHERE peer.workspace_id=p.workspace_id AND peer.db_generation=p.db_generation
          AND peer.thread_id=p.thread_id AND other.adapter_id=a.adapter_id
          AND peer.participant_id<>p.participant_id AND peer.state IN ('claimed', 'closing')
      )`);
  return member
    ? {
        ...original,
        retainedStorage:
          member.storageRef && member.attachmentGeneration && member.workSlotRef
            ? {
                storageRef: member.storageRef,
                attachmentGeneration: member.attachmentGeneration,
                workSlotRef: member.workSlotRef,
              }
            : null,
      }
    : null;
}

export function readIdleParticipantForRun(sqlite: Database.Database, input: SandboxTurnAdmission) {
  return drizzle(sqlite).get<{
    participantId: string;
    attemptId: string;
    launchId: string;
  }>(sql`
    SELECT p.participant_id AS participantId, p.attempt_id AS attemptId, b.launch_id AS launchId
    FROM sandbox_participants p
    JOIN harness_handles b ON b.harness_handle_id=p.harness_handle_id
    WHERE p.workspace_id=${input.workspaceId} AND p.db_generation=${input.dbGeneration}
      AND p.thread_id=${input.threadId} AND p.sandbox_incarnation=${input.incarnationId}
      AND p.harness_instance_id=${input.harnessInstanceId} AND p.harness_handle_id=${input.bindingId}
      AND p.state='claimed' AND b.cleanup_state='clean' AND p.turn_occupied=0
      AND b.harness_instance_id=p.harness_instance_id AND b.workspace_id=p.workspace_id AND b.thread_id=p.thread_id
      AND ${input.requestedSession} IS NOT NULL
      AND b.native_handle_state='ready'
      AND ${input.requestedSession} = 'sha256:' || b.native_handle_digest`);
}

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

export function readSandboxTurnSession(
  sqlite: Database.Database,
  admission: SandboxTurnAdmission,
  digest: string
) {
  const claim = readOriginalSandboxTurnAdmission(sqlite, admission);
  const report = readDurableOriginalCommitByKey(
    sqlite,
    `participant-run-session:${admission.attemptId}`
  );
  if (!claim || report?.ownerModule !== 'Execution' || report.committedState !== 'SessionReported')
    return null;
  const retained = JSON.parse(report.intentJson);
  if (
    retained.participantId !== claim.participantId ||
    retained.claimRef !== claim.originalKey ||
    retained.digest !== digest
  )
    return null;
  return { ...claim, receiptDigest: report.receiptDigest };
}
