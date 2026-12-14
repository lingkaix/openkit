import { isEntityId, verifyLifecycleGate, verifyObjectFactGate } from '@openkit/protocol';
import { sha256CanonicalJson, sha256Hex } from '@openkit/protocol/digest';
import {
  HarnessResultEnvelopeReaderSchema,
  parseHarnessResultBody,
} from '@openkit/worker-protocol';
import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { SchedulerExecutionAttemptRecord } from '../runtime/execution-attempt-records.js';
import {
  commitInSingleFileTransaction,
  recordDurableOriginalCommitInTransaction,
} from './legacy-receipt-writes.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import { retireUnusedNanoHostBindSession } from './nanohost-recovery-native.js';
import {
  readIdleParticipantForRun,
  readParticipantRunReservation,
} from './sandbox-turn-admission.js';
import {
  type SandboxTurnAdmission,
  SandboxTurnAdmissionSchema,
} from './sandbox-turn-admission-codecs.js';

const DEFAULT_IDLE_TTL_MS = 300_000;

/** Reads the members affected by Stop or Host loss, including old rows with a physical sandbox_id. */
export function readSandboxStopMembers(
  db: Database.Database,
  incarnationId: string,
  includeClosing: boolean
) {
  return drizzle(db).all<{
    participantId: string;
    state: 'claimed' | 'closing';
  }>(sql`SELECT participant_id AS participantId, state
    FROM sandbox_participants WHERE sandbox_incarnation = ${incarnationId}
      AND (state='claimed' OR (${Number(includeClosing)} AND state='closing'))`);
}

function countActiveParticipants(db: Database.Database, incarnationId: string, except?: string) {
  const result = drizzle(db).get<{
    activeCount: number;
  }>(sql`SELECT COUNT(*) AS activeCount FROM sandbox_participants
   WHERE sandbox_incarnation = ${incarnationId} AND state IN ('claimed','closing')
     AND participant_id IS NOT ${except ?? null}`);
  if (!result) throw new Error('Sandbox participant count is unavailable.');
  return result;
}

function readParticipantByIncarnation(
  db: Database.Database,
  input: {
    readonly workspaceId?: string | undefined;
    readonly dbGeneration?: number | undefined;
    readonly sandboxRuntimeId: string;
    readonly participantId: string;
  }
) {
  const rows = drizzle(db).all<{
    state: string;
    workspaceId: string;
    dbGeneration: number;
    turnId: string;
    taskId: string | null;
    runOccurrenceId: string;
  }>(sql`
   SELECT state, workspace_id AS workspaceId, db_generation AS dbGeneration,
          task_id AS taskId, turn_id AS turnId, run_occurrence_id AS runOccurrenceId
     FROM sandbox_participants WHERE sandbox_incarnation=${input.sandboxRuntimeId} AND participant_id=${input.participantId}
       AND (${input.workspaceId ?? null} IS NULL OR workspace_id=${input.workspaceId ?? null})
       AND (${input.dbGeneration ?? null} IS NULL OR db_generation=${input.dbGeneration ?? null}) LIMIT 2`);
  if (rows.length > 1) throw new Error('SandboxParticipant identity is ambiguous.');
  return rows[0];
}

function taskIngressKey(workspaceId: string, dbGeneration: number, taskId: string) {
  return `task-ingress-scope:${JSON.stringify([workspaceId, dbGeneration, taskId])}`;
}

/** Closes the addressed Task ingress against JOIN/BIND, retaining its original full Native member census. */
export function sealTaskParticipantIngress(
  sqlite: Database.Database,
  input: {
    workspaceId: string;
    dbGeneration: number;
    taskId: string;
    threadId: string;
    stopOriginalKey: string;
    timestamp: string;
  },
  originalTurnNeverStarted?: (turnId: string, reservedRevision?: number) => boolean
): void {
  const scopeKey = taskIngressKey(input.workspaceId, input.dbGeneration, input.taskId);
  const originalKey = `task-ingress-close:${input.stopOriginalKey}`;
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const fence = readDurableOriginalCommitByKey(db, scopeKey);
      if (fence) {
        const existing = readDurableOriginalCommitByKey(db, originalKey);
        if (
          JSON.parse(fence.intentJson).originalKey !== originalKey ||
          existing?.committedState !== 'Closed'
        )
          throw new Error('Task ingress cannot replace its original seal.');
        return { kind: 'idempotent', value: undefined };
      }
      const members = drizzle(db).all<{
        participantId: string;
        launchRef: string;
        incarnationId: string;
        runOccurrenceId: string;
        turnId: string;
        harnessId: string;
        bindingId: string;
        harnessSequence: number;
        state: string;
        epoch: string | null;
        hostId: string | null;
        hostTargetId: string | null;
        revision: number | null;
      }>(sql`SELECT p.participant_id AS participantId, p.original_launch_ref AS launchRef,
      p.sandbox_incarnation AS incarnationId, p.run_occurrence_id AS runOccurrenceId,
      p.turn_id AS turnId, p.harness_instance_id AS harnessId,
      p.harness_handle_id AS bindingId, p.harness_sequence AS harnessSequence, p.state,
      s.origin_physical_epoch AS epoch, s.membership_revision AS revision, h.identity_id AS hostId,
      s.runtime_target_id AS hostTargetId
      FROM sandbox_participants p LEFT JOIN sandbox_runtime_records s ON s.sandbox_runtime_id = p.sandbox_incarnation
      LEFT JOIN nanohost_runtime_targets h ON h.target_id = s.runtime_target_id
      WHERE p.workspace_id = ${input.workspaceId} AND p.db_generation = ${input.dbGeneration}
        AND p.task_id = ${input.taskId} ORDER BY p.participant_id`);
      return { kind: 'proceed', evidence: members };
    },
    (members) => {
      if (
        members.some(
          (member) =>
            !member.epoch || !member.hostId || !member.hostTargetId || member.revision === null
        )
      )
        throw new Error('Task ingress member has missing original placement evidence.');
    },
    (db, members) => {
      for (const member of members) {
        const joinKey = `participant-join:${member.launchRef}`;
        const join = readDurableOriginalCommitByKey(db, joinKey);
        const joinIntent = join && JSON.parse(join.intentJson);
        if (
          join?.ownerModule !== 'Execution' ||
          join.committedState !== 'Claimed' ||
          joinIntent.participantId !== member.participantId
        )
          throw new Error('Task ingress member is missing its original JOIN.');
        if (member.state === 'claimed')
          closeSandboxParticipantInTransaction(db, {
            workspaceId: input.workspaceId,
            dbGeneration: input.dbGeneration,
            sandboxRuntimeId: member.incarnationId,
            participantId: member.participantId,
            phase: 'begin',
            timestamp: input.timestamp,
          });
        if (member.state === 'disposed') continue;
        const claim = readDurableOriginalCommitByKey(
          db,
          `participant-run:${member.runOccurrenceId}:${member.launchRef}`
        );
        const retained =
          claim?.ownerModule === 'Execution' && claim.committedState === 'Claimed'
            ? JSON.parse(claim.intentJson)
            : null;
        const reservation =
          retained &&
          SandboxTurnAdmissionSchema.safeParse(
            Object.fromEntries(
              Object.entries(retained).filter(([field]) => field !== 'participantId')
            )
          );
        const original =
          reservation?.success &&
          retained.participantId === member.participantId &&
          reservation.data.kind === 'join' &&
          reservation.data.incarnationId === member.incarnationId &&
          reservation.data.operationId === member.launchRef &&
          reservation.data.turnId === member.turnId &&
          reservation.data.attemptId === member.runOccurrenceId
            ? reservation.data
            : null;
        if (!originalTurnNeverStarted?.(member.turnId, original?.expectedTurnRevision)) continue;
        retireNeverSentSandboxParticipant(db, {
          ...member,
          workspaceId: input.workspaceId,
          dbGeneration: input.dbGeneration,
          reservedSequence:
            original?.sequence ??
            (joinIntent.turnId === member.turnId ? member.harnessSequence : undefined),
          timestamp: input.timestamp,
        });
      }
      recordDurableOriginalCommitInTransaction(db, {
        originalKey: scopeKey,
        ownerModule: 'Execution',
        objectName: 'SandboxParticipant',
        committedState: 'Closed',
        intent: { originalKey },
        committedAt: input.timestamp,
      });
    },
    (members) => ({
      originalKey,
      ownerModule: 'Execution',
      objectName: 'SandboxParticipant',
      committedState: 'Closed',
      committedAt: input.timestamp,
      intent: {
        workspaceId: input.workspaceId,
        dbGeneration: input.dbGeneration,
        taskId: input.taskId,
        threadId: input.threadId,
        stopOriginalKey: input.stopOriginalKey,
        revision: Math.max(0, ...members.map((member) => member.revision ?? 0)),
        members: members.map(
          ({
            participantId,
            launchRef,
            incarnationId,
            runOccurrenceId,
            epoch,
            hostId,
            hostTargetId,
          }) => ({
            participantId,
            originalKey: `participant-join:${launchRef}`,
            incarnationId,
            runOccurrenceId,
            epoch,
            hostId,
            hostTargetId,
          })
        ),
      },
    })
  );
}

/** Disposes an unused claim only after its deciding caller has excluded publication. */
function retireNeverSentSandboxParticipant(
  db: Database.Database,
  member: {
    readonly workspaceId: string;
    readonly dbGeneration: number;
    readonly participantId: string;
    readonly incarnationId: string;
    readonly runOccurrenceId: string;
    readonly launchRef: string;
    readonly harnessId: string;
    readonly bindingId: string;
    readonly reservedSequence: number | undefined;
    readonly timestamp: string;
  }
): boolean {
  if (!db.inTransaction) throw new Error('Never-sent proof requires its Native transaction.');
  const existing = readDurableOriginalCommitByKey(
    db,
    `participant-close:${member.participantId}:J2`
  );
  const key = `participant-never-sent:${member.launchRef}`;
  if (existing) {
    const intent = JSON.parse(existing.intentJson);
    const proof = readDurableOriginalCommitByKey(db, key);
    const retained = proof && JSON.parse(proof.intentJson);
    return (
      existing.ownerModule === 'Execution' &&
      existing.objectName === 'SandboxParticipant' &&
      existing.committedState === 'Disposed' &&
      (existing.edgeId === 'J2' || existing.edgeId === 'S5') &&
      intent.participantId === member.participantId &&
      intent.sandboxRuntimeId === member.incarnationId &&
      intent.workspaceId === member.workspaceId &&
      intent.dbGeneration === member.dbGeneration &&
      intent.runOccurrenceId === member.runOccurrenceId &&
      intent.coverRef?.kind === 'never-sent' &&
      intent.coverRef.originalKey === key &&
      intent.coverRef.digest === proof?.receiptDigest &&
      proof?.ownerModule === 'Execution' &&
      proof.objectName === 'SandboxParticipant' &&
      proof.committedState === 'NeverSent' &&
      retained.participantId === member.participantId &&
      retained.incarnationId === member.incarnationId &&
      retained.runOccurrenceId === member.runOccurrenceId &&
      retained.launchRef === member.launchRef &&
      retained.sequence === intent.coverRef.sequence &&
      (member.reservedSequence === undefined || retained.sequence === member.reservedSequence)
    );
  }
  const withdrawn = drizzle(db).get<{ sequence: number }>(sql`
    UPDATE harness_instance_records SET operation_state = 'idle', operation = NULL,
      operation_id = NULL, operation_sequence = NULL, command_body_json = NULL,
      command_fingerprint = NULL, drain_state = 'draining', updated_at = ${member.timestamp}
    WHERE harness_instance_id = ${member.harnessId} AND sandbox_runtime_id = ${member.incarnationId}
      AND active_turn_count = 0
      AND (${member.reservedSequence ?? null} IS NULL OR next_sequence = ${member.reservedSequence ?? null})
      AND (
        (operation = 'session.open' AND operation_id = ${member.launchRef}
          AND operation_state = 'queued' AND operation_sequence = next_sequence) OR
        (${member.reservedSequence ?? -1} = next_sequence AND operation_state IN ('idle', 'settled')
          AND (operation_id IS NULL OR operation_id <> ${member.launchRef}))
      )
      AND EXISTS (SELECT 1 FROM harness_handles b
        WHERE b.harness_handle_id = ${member.bindingId}
          AND b.harness_instance_id = ${member.harnessId} AND b.next_turn_sequence = 0 AND b.native_environment_applied=0
          AND b.native_handle_state IN ('none', 'pending') AND b.native_handle_digest IS NULL
          AND b.inference_loopback_credential_digest IS NULL AND b.capability_loopback_credential_digest IS NULL)
    RETURNING next_sequence AS sequence`);
  if (!withdrawn) return false;
  closeSandboxParticipantInTransaction(db, {
    workspaceId: member.workspaceId,
    dbGeneration: member.dbGeneration,
    sandboxRuntimeId: member.incarnationId,
    participantId: member.participantId,
    phase: 'begin',
    timestamp: member.timestamp,
  });
  recordDurableOriginalCommitInTransaction(db, {
    originalKey: key,
    ownerModule: 'Execution',
    objectName: 'SandboxParticipant',
    committedState: 'NeverSent',
    committedAt: member.timestamp,
    intent: {
      participantId: member.participantId,
      incarnationId: member.incarnationId,
      runOccurrenceId: member.runOccurrenceId,
      launchRef: member.launchRef,
      sequence: withdrawn.sequence,
    },
  });
  const proof = readDurableOriginalCommitByKey(db, key)!;
  closeSandboxParticipantInTransaction(db, {
    workspaceId: member.workspaceId,
    dbGeneration: member.dbGeneration,
    sandboxRuntimeId: member.incarnationId,
    participantId: member.participantId,
    phase: 'dispose',
    timestamp: member.timestamp,
    cover: {
      kind: 'never-sent',
      originalKey: key,
      sequence: withdrawn.sequence,
      digest: proof.receiptDigest,
      outputDispositionRefs: [],
    },
  });
  return true;
}

/** The boot owner supplies a fenced Core attempt and reads T1 on the original Workspace file. */
export function retireUnusedSandboxTurnReservation(
  db: Database.Database,
  address: SchedulerExecutionAttemptRecord & {
    readonly dbGeneration: number;
    readonly timestamp: string;
  },
  neverAdmitted: (reservation: SandboxTurnAdmission) => boolean
): boolean {
  if (!db.inTransaction)
    throw new Error('Boot reservation cleanup requires its Native transaction.');
  const members = drizzle(db).all<{
    participantId: string;
    incarnationId: string;
    launchRef: string;
    harnessId: string;
    bindingId: string;
    sequence: number;
  }>(sql`SELECT participant_id AS participantId, sandbox_incarnation AS incarnationId,
      original_launch_ref AS launchRef, harness_instance_id AS harnessId,
      harness_handle_id AS bindingId, harness_sequence AS sequence
    FROM sandbox_participants
    WHERE workspace_id=${address.workspaceId} AND db_generation=${address.dbGeneration}
      AND thread_id=${address.threadId} AND turn_id=${address.turnId}
      AND attempt_id=${address.attemptId} AND run_occurrence_id=${address.attemptId}
    LIMIT 2`);
  const [member] = members;
  if (!member || members.length !== 1) return false;
  const original = readParticipantRunReservation(db, address.attemptId);
  if (
    !original ||
    original.participantId !== member.participantId ||
    original.workspaceId !== address.workspaceId ||
    original.dbGeneration !== address.dbGeneration ||
    original.turnId !== address.turnId ||
    original.threadId !== address.threadId ||
    original.incarnationId !== member.incarnationId ||
    original.harnessInstanceId !== member.harnessId ||
    original.bindingId !== member.bindingId ||
    !neverAdmitted(original)
  )
    return false;
  if (original.kind === 'bind') {
    // Reservation does not enqueue the inspect. Its sequence must still be unused.
    const idle = readIdleParticipantForRun(db, original);
    if (
      idle?.participantId !== member.participantId ||
      idle.launchId !== address.launchId ||
      member.sequence !== original.sequence ||
      !drizzle(db).get(sql`SELECT 1 FROM harness_instance_records
        WHERE harness_instance_id=${member.harnessId} AND sandbox_runtime_id=${member.incarnationId}
          AND next_sequence=${original.sequence} AND active_turn_count=0
          AND operation_state IN ('idle','settled') AND operation_id IS NOT ${original.operationId}`)
    )
      return false;
    if (!retireUnusedNanoHostBindSession(db, address, member.incarnationId, address.timestamp))
      return false;
    // There was no turn.start charge to undo. End the binding, not the participant.
    recordParticipantRunEnd(
      db,
      {
        workspaceId: address.workspaceId,
        dbGeneration: address.dbGeneration,
        incarnationId: member.incarnationId,
        participantId: member.participantId,
        runOccurrenceId: address.attemptId,
        turnId: address.turnId,
        threadId: address.threadId,
        cover: `participant-run:${address.attemptId}:${original.operationId}`,
      },
      address.timestamp
    );
    return true;
  }
  if (original.operationId !== member.launchRef) return false;
  return retireNeverSentSandboxParticipant(db, {
    ...member,
    ...address,
    runOccurrenceId: address.attemptId,
    reservedSequence: original.sequence,
  });
}

function addIsoOffset(timestamp: string, offsetMs: number): string {
  const parsed = Date.parse(timestamp);
  const base = Number.isFinite(parsed) ? parsed : Date.now();
  return new Date(base + offsetMs).toISOString();
}

/**
 * Single conditional P3 inspection slot writer (r09, D17).
 * - First-carriage roster mismatch withdraws queued|dispatched -> idle atomically.
 * - Repeat contradiction marks the slot unknown and drains the Harness without freeing capacity.
 */
export function withdrawOrContradictP3InspectionInTransaction(
  sqlite: Database.Database,
  input: {
    readonly harnessInstanceId: string;
    readonly operationId: string;
    readonly sequence: number;
    readonly firstCarriage: boolean;
    readonly reason: string;
    readonly timestamp: string;
  }
): 'withdrawn' | 'contradicted' {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const harness = db
        .prepare(
          `SELECT harness_instance_id AS harnessInstanceId, sandbox_runtime_id AS sandboxRuntimeId,
                  operation_state AS operationState, operation, operation_id AS operationId,
                  operation_sequence AS operationSequence, next_sequence AS nextSequence
           FROM harness_instance_records WHERE harness_instance_id = ?`
        )
        .get(input.harnessInstanceId) as
        | {
            readonly harnessInstanceId: string;
            readonly sandboxRuntimeId: string;
            readonly operationState: string;
            readonly operation: string | null;
            readonly operationId: string | null;
            readonly operationSequence: number | null;
            readonly nextSequence: number;
          }
        | undefined;
      if (
        !harness ||
        harness.operationId !== input.operationId ||
        harness.operationSequence !== input.sequence ||
        !['queued', 'dispatched'].includes(harness.operationState)
      ) {
        throw new Error('P3 inspection slot does not match the exact original operation.');
      }
      if (input.firstCarriage && harness.operation !== 'session.inspect') {
        throw new Error('Only pre-bind session.inspect may withdraw on first-carriage mismatch.');
      }
      return { kind: 'proceed', evidence: harness };
    },
    (harness) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'SandboxParticipant',
        originalKey: `${harness.harnessInstanceId}:${input.operationId}`,
        versionEvidence: {
          kind: 'revision',
          expected: input.sequence,
          actual: harness.operationSequence ?? -1,
        },
        liveAuthority: true,
      });
    },
    (db, harness) => {
      if (input.firstCarriage) {
        const changed = db
          .prepare(
            `UPDATE harness_instance_records
             SET operation_state = 'idle', operation = NULL, operation_id = NULL,
                 operation_sequence = NULL, command_body_json = NULL,
                 command_fingerprint = NULL, updated_at = ?
             WHERE harness_instance_id = ? AND operation_state IN ('queued', 'dispatched')
               AND operation_id = ? AND operation_sequence = ?`
          )
          .run(input.timestamp, harness.harnessInstanceId, input.operationId, input.sequence);
        if (changed.changes !== 1) {
          throw new Error('P3 inspection slot changed before first-carriage withdrawal.');
        }
        return 'withdrawn' as const;
      }
      // D17: repeat contradiction marks slot unknown + drains Harness; never frees capacity early.
      const changed = db
        .prepare(
          `UPDATE harness_instance_records
           SET operation_state = 'unknown', drain_state = 'draining', updated_at = ?
           WHERE harness_instance_id = ? AND operation_state IN ('queued', 'dispatched')
             AND operation_id = ? AND operation_sequence = ?`
        )
        .run(input.timestamp, harness.harnessInstanceId, input.operationId, input.sequence);
      if (changed.changes !== 1) {
        throw new Error('P3 inspection slot changed before contradiction mark.');
      }
      return 'contradicted' as const;
    },
    (harness, outcome) => ({
      originalKey: `p3-slot:${harness.harnessInstanceId}:${input.operationId}:${outcome}`,
      ownerModule: 'Execution' as const,
      objectName: 'SandboxParticipant',
      requestId: input.operationId,
      committedState: outcome === 'withdrawn' ? 'idle' : 'unknown',
      intent: {
        harnessInstanceId: harness.harnessInstanceId,
        sandboxRuntimeId: harness.sandboxRuntimeId,
        operationId: input.operationId,
        sequence: input.sequence,
        firstCarriage: input.firstCarriage,
        reason: input.reason,
      },
      committedAt: input.timestamp,
    })
  );
}

/** Settles an unknown P3 slot conditionally on exact (harnessInstanceId, operationId, sequence) (r09). */
export function settleP3UnknownOperationInTransaction(
  sqlite: Database.Database,
  input: {
    readonly harnessInstanceId: string;
    readonly operationId: string;
    readonly sequence: number;
    readonly resultJson: string;
    readonly resultFingerprint: string;
    readonly timestamp: string;
  }
): 'settled' | 'replayed' {
  let provisional = false;
  try {
    provisional =
      (JSON.parse(input.resultJson) as { disposition?: unknown }).disposition === 'unknown';
  } catch {
    provisional = false;
  }
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const harness = db
        .prepare(
          `SELECT harness_instance_id AS harnessInstanceId, operation_state AS operationState,
                  operation_id AS operationId, operation_sequence AS operationSequence,
                  result_fingerprint AS resultFingerprint
           FROM harness_instance_records WHERE harness_instance_id = ?`
        )
        .get(input.harnessInstanceId) as
        | {
            readonly harnessInstanceId: string;
            readonly operationState: string;
            readonly operationId: string | null;
            readonly operationSequence: number | null;
            readonly resultFingerprint: string | null;
          }
        | undefined;
      if (
        !harness ||
        harness.operationId !== input.operationId ||
        harness.operationSequence !== input.sequence
      ) {
        throw new Error('P3 late settlement does not match the exact original operation.');
      }
      if (
        harness.resultFingerprint === input.resultFingerprint &&
        (harness.operationState === 'settled' ||
          (provisional && harness.operationState === 'unknown'))
      ) {
        return { kind: 'idempotent', value: 'replayed' as const };
      }
      if (harness.operationState !== 'unknown' && harness.operationState !== 'dispatched') {
        throw new Error('P3 late settlement requires unknown or dispatched slot state.');
      }
      return { kind: 'proceed', evidence: harness };
    },
    (harness) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'SandboxParticipant',
        originalKey: `${harness.harnessInstanceId}:${input.operationId}`,
        versionEvidence: {
          kind: 'revision',
          expected: input.sequence,
          actual: harness.operationSequence ?? -1,
        },
        liveAuthority: true,
      });
    },
    (db, harness) => {
      const changed = provisional
        ? db
            .prepare(
              `UPDATE harness_instance_records
           SET result_json = ?, result_fingerprint = ?, updated_at = ?
           WHERE harness_instance_id = ? AND operation_state IN ('unknown', 'dispatched')
             AND operation_id = ? AND operation_sequence = ?`
            )
            .run(
              input.resultJson,
              input.resultFingerprint,
              input.timestamp,
              harness.harnessInstanceId,
              input.operationId,
              input.sequence
            )
        : db
            .prepare(
              `UPDATE harness_instance_records
           SET operation_state = 'settled', result_json = ?, result_fingerprint = ?,
               next_sequence = MAX(next_sequence, ?), updated_at = ?
           WHERE harness_instance_id = ? AND operation_state IN ('unknown', 'dispatched')
             AND operation_id = ? AND operation_sequence = ?`
            )
            .run(
              input.resultJson,
              input.resultFingerprint,
              input.sequence + 1,
              input.timestamp,
              harness.harnessInstanceId,
              input.operationId,
              input.sequence
            );
      if (changed.changes !== 1) {
        throw new Error('P3 slot changed concurrently during late settlement.');
      }
      return 'settled' as const;
    },
    (harness) => ({
      originalKey: provisional
        ? `p3-unknown:${harness.harnessInstanceId}:${input.operationId}`
        : `p3-settle:${harness.harnessInstanceId}:${input.operationId}`,
      ownerModule: 'Execution' as const,
      objectName: 'SandboxParticipant',
      requestId: input.operationId,
      committedState: provisional ? 'unknown' : 'settled',
      intent: {
        harnessInstanceId: harness.harnessInstanceId,
        operationId: input.operationId,
        sequence: input.sequence,
      },
      receiptDigest: `sha256:${input.resultFingerprint}`,
      committedAt: input.timestamp,
    })
  );
}

export interface JoinSandboxParticipantInput {
  readonly participantId: string;
  readonly workspaceId: string;
  readonly dbGeneration: number;
  readonly sandboxRuntimeId: string;
  readonly launchId: string;
  readonly agentId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly runOccurrenceId: string;
  readonly taskId?: string | null;
  readonly goalId?: string | null;
  readonly principalId: string;
  readonly role: string;
  readonly sharingGroup: string;
  readonly exposureDigest: string;
  readonly exposureVersion: string;
  readonly physicalGroupId: string;
  readonly originalLaunchRef: string;
  readonly launchSpecDigest: string;
  readonly originalPlacementRef: string;
  readonly attemptId: string;
  readonly volumeId?: string | null;
  readonly volumeGeneration?: number | null;
  readonly storageRef?: string | null;
  readonly attachmentGeneration?: number | null;
  readonly workSlotRef?: string | null;
  readonly harnessHandleId: string;
  readonly harnessInstanceId: string;
  readonly harnessSequence: number;
  readonly timestamp: string;
}

/** Canonical original key pinning every admitted JOIN launch identity in lifecycle_original_commits. */
export function participantLaunchOriginalKey(launchId: string): string {
  if (typeof launchId !== 'string' || !launchId.trim()) {
    throw new Error('Participant run reservation requires a valid launch identity.');
  }
  return `participant-launch:${launchId}`;
}

/** O(1) primary-key check for whether a launch identity has ever been claimed by a JOIN. */
export function hasParticipantLaunchOriginalCommit(
  sqlite: Database.Database,
  launchId: string
): boolean {
  return readDurableOriginalCommitByKey(sqlite, participantLaunchOriginalKey(launchId)) !== null;
}

/** Returns whether this attempt currently holds a live pre-T1 SandboxTurn reservation. */
export function hasLiveSandboxTurnReservation(
  sqlite: Database.Database,
  attemptId: string
): boolean {
  if (!readParticipantRunReservation(sqlite, attemptId)) return false;
  return Boolean(
    drizzle(sqlite).get(sql`SELECT 1 FROM sandbox_participants
      WHERE attempt_id=${attemptId} AND run_occurrence_id=${attemptId}
        AND state IN ('claimed','closing') LIMIT 1`)
  );
}

/**
 * Atomic SandboxParticipant JOIN (r10, S4, PM5-PM7):
 * - Charges configured place capacity N ONLY on JOIN (claimed + closing < max_active_turns).
 * - Refuses JOIN when whole_retirement_pinned = 1 or Sandbox is not accepting on an Online Host.
 * - Inserts Claimed participant, increments membership_revision, and commits S4 (Ready -> InUse)
 *   when transitioning from 0 active members.
 */
export function joinSandboxParticipantInTransaction(
  sqlite: Database.Database,
  input: JoinSandboxParticipantInput
): { readonly membershipRevision: number; readonly transitionedToInUse: boolean } {
  if (!isEntityId('sp', input.participantId)) {
    throw new Error('SandboxParticipant JOIN requires a valid participantId.');
  }
  const launchOriginalKey = participantLaunchOriginalKey(input.launchId);
  const { timestamp, ...spec } = input;
  const keys = {
    ...spec,
    taskId: input.taskId ?? null,
    goalId: input.goalId ?? null,
    volumeId: input.volumeId ?? null,
    volumeGeneration: input.volumeGeneration ?? null,
    storageRef: input.storageRef ?? null,
    attachmentGeneration: input.attachmentGeneration ?? null,
    workSlotRef: input.workSlotRef ?? null,
  };
  const specDigest = sha256CanonicalJson(keys);
  const originalKey = `participant-join:${input.originalLaunchRef}`;
  try {
    return commitInSingleFileTransaction(
      sqlite,
      (db) => {
        const original = readDurableOriginalCommitByKey(db, originalKey);
        if (original) {
          const intent = JSON.parse(original.intentJson);
          const retainedDigest = intent.specDigest;
          if (
            original.ownerModule !== 'Execution' ||
            original.objectName !== 'SandboxParticipant' ||
            original.requestId !== input.originalLaunchRef ||
            original.committedState !== 'Claimed' ||
            intent.participantId !== input.participantId ||
            typeof intent.membershipRevision !== 'number' ||
            retainedDigest !== specDigest
          )
            throw new Error(
              'SandboxParticipant JOIN conflicts with its original claim specification.'
            );
          return {
            kind: 'idempotent',
            value: {
              membershipRevision: intent.membershipRevision,
              transitionedToInUse: original.edgeId === 'S4',
            },
          };
        }
        if (readDurableOriginalCommitByKey(db, launchOriginalKey)) {
          throw new Error(
            'Participant run reservation conflicts with an existing or closed launch identity.'
          );
        }
        if (
          input.taskId &&
          readDurableOriginalCommitByKey(
            db,
            taskIngressKey(input.workspaceId, input.dbGeneration, input.taskId)
          )
        )
          throw new Error('Task ingress is closed to new JOIN.');
        const sandbox = db
          .prepare(
            `SELECT sandbox_runtime_id AS sandboxRuntimeId, runtime_target_id AS runtimeTargetId,
                  origin_physical_epoch AS originPhysicalEpoch, lifecycle_state AS lifecycleState,
                  drain_state AS drainState, max_active_turns AS maxActiveTurns,
                  membership_revision AS membershipRevision,
                  whole_retirement_pinned AS wholeRetirementPinned
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
          )
          .get(input.sandboxRuntimeId) as
          | {
              readonly sandboxRuntimeId: string;
              readonly runtimeTargetId: string;
              readonly originPhysicalEpoch: string;
              readonly lifecycleState: string;
              readonly drainState: string;
              readonly maxActiveTurns: number;
              readonly membershipRevision: number;
              readonly wholeRetirementPinned: number;
            }
          | undefined;
        if (
          !sandbox ||
          sandbox.lifecycleState !== 'open' ||
          sandbox.drainState !== 'accepting' ||
          sandbox.wholeRetirementPinned !== 0
        ) {
          throw new Error('Sandbox is not open and accepting a new participant JOIN.');
        }
        // A new launch, handle or incarnation cannot replace an unreleased resident.
        const competing = drizzle(db).get(sql`SELECT 1 FROM sandbox_participants p
        WHERE p.workspace_id=${input.workspaceId} AND p.db_generation=${input.dbGeneration}
          AND p.thread_id=${input.threadId} AND p.state IN ('claimed','closing') AND (
            p.harness_instance_id=${input.harnessInstanceId} OR p.harness_handle_id=${input.harnessHandleId}
            OR (p.role IN ('worker','harness') AND ${input.role} IN ('worker','harness'))
          ) LIMIT 1`);
        if (competing) throw new Error('SandboxParticipant JOIN conflicts with a resident claim.');
        const target = db
          .prepare(
            `SELECT ready, predecessor_fenced AS predecessorFenced, physical_epoch AS physicalEpoch
           FROM nanohost_runtime_targets WHERE target_id = ?`
          )
          .get(sandbox.runtimeTargetId) as
          | {
              readonly ready: 0 | 1;
              readonly predecessorFenced: 0 | 1;
              readonly physicalEpoch: string | null;
            }
          | undefined;
        if (
          !target ||
          target.ready !== 1 ||
          target.predecessorFenced !== 1 ||
          target.physicalEpoch !== sandbox.originPhysicalEpoch
        ) {
          throw new Error(
            'SandboxParticipant JOIN requires an Online Host on origin_physical_epoch.'
          );
        }
        const counts = countActiveParticipants(db, input.sandboxRuntimeId);
        if (counts.activeCount >= Math.max(1, sandbox.maxActiveTurns)) {
          throw new Error('Sandbox participant place capacity N is exhausted.');
        }
        return {
          kind: 'proceed',
          evidence: { sandbox, transitionedToInUse: counts.activeCount === 0 },
        };
      },
      ({ sandbox, transitionedToInUse }) => {
        const versionEvidence = {
          kind: 'revision' as const,
          expected: sandbox.membershipRevision,
          actual: sandbox.membershipRevision,
        };
        if (transitionedToInUse) {
          verifyLifecycleGate({
            ownerModule: 'Execution',
            object: 'Sandbox',
            edgeId: 'S4',
            originalKey: sandbox.sandboxRuntimeId,
            currentState: 'Ready',
            nextState: 'InUse',
            versionEvidence,
            liveAuthority: true,
          });
        }
        verifyObjectFactGate({
          ownerModule: 'Execution',
          object: 'SandboxParticipant',
          originalKey: `${sandbox.sandboxRuntimeId}:${input.participantId}`,
          versionEvidence: { kind: 'initial', existingRowPresent: false },
          liveAuthority: true,
        });
      },
      (db, { sandbox, transitionedToInUse }) => {
        drizzle(db).run(sql`INSERT INTO sandbox_participants (
           workspace_id, db_generation, sandbox_id, sandbox_incarnation, participant_id,
           agent_id, thread_id, turn_id, run_occurrence_id,
           task_id, goal_id, principal_id, role, sharing_group, exposure_digest, exposure_version,
           physical_group_id, original_launch_ref, launch_spec_digest, original_placement_ref,
           attempt_id, volume_id, volume_generation, storage_ref, attachment_generation,
           work_slot_ref, harness_handle_id, harness_instance_id, harness_sequence,
           state, schema_version
         ) VALUES (${input.workspaceId}, ${input.dbGeneration}, ${input.sandboxRuntimeId}, ${input.sandboxRuntimeId}, ${input.participantId}, ${input.agentId}, ${input.threadId}, ${input.turnId}, ${input.runOccurrenceId}, ${input.taskId ?? null}, ${input.goalId ?? null}, ${input.principalId}, ${input.role}, ${input.sharingGroup}, ${input.exposureDigest}, ${input.exposureVersion}, ${input.physicalGroupId}, ${input.originalLaunchRef}, ${input.launchSpecDigest}, ${input.originalPlacementRef}, ${input.attemptId}, ${input.volumeId ?? null}, ${input.volumeGeneration ?? null}, ${input.storageRef ?? null}, ${input.attachmentGeneration ?? null}, ${input.workSlotRef ?? null}, ${input.harnessHandleId}, ${input.harnessInstanceId}, ${input.harnessSequence}, 'claimed', 1)`);
        const nextRevision = sandbox.membershipRevision + 1;
        const updated = db
          .prepare(
            `UPDATE sandbox_runtime_records
           SET membership_revision = ?, idle_expires_at = NULL, updated_at = ?
           WHERE sandbox_runtime_id = ? AND membership_revision = ? AND whole_retirement_pinned = 0`
          )
          .run(nextRevision, input.timestamp, sandbox.sandboxRuntimeId, sandbox.membershipRevision);
        if (updated.changes !== 1) {
          throw new Error('Sandbox membership revision changed concurrently during JOIN.');
        }
        recordDurableOriginalCommitInTransaction(db, {
          originalKey: launchOriginalKey,
          ownerModule: 'Execution',
          objectName: 'SandboxParticipant',
          requestId: input.launchId,
          committedState: 'Claimed',
          committedAt: timestamp,
          intent: {
            sandboxRuntimeId: sandbox.sandboxRuntimeId,
            participantId: input.participantId,
            originalLaunchRef: input.originalLaunchRef,
            launchId: input.launchId,
            specDigest,
          },
        });
        return { membershipRevision: nextRevision, transitionedToInUse };
      },
      ({ sandbox }, result) => ({
        originalKey,
        ownerModule: 'Execution' as const,
        objectName: 'SandboxParticipant',
        edgeId: result.transitionedToInUse ? 'S4' : null,
        requestId: input.originalLaunchRef,
        committedState: 'Claimed',
        intent: {
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          participantId: input.participantId,
          turnId: input.turnId,
          membershipRevision: result.membershipRevision,
          launchId: input.launchId,
          specDigest,
        },
        committedAt: timestamp,
      })
    );
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (
      (code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE') &&
      error instanceof Error &&
      error.message.includes('lifecycle_original_commits')
    ) {
      throw new Error(
        'Participant run reservation conflicts with an existing or closed launch identity.'
      );
    }
    throw error;
  }
}

/** Charge one successful start or release that exact run under its P3 or physical proof. */
export function settleParticipantRun(
  sqlite: Database.Database,
  proof: { incarnationId: string; timestamp: string; originalKey: string } & (
    | { participantId: string }
    | {
        harnessId: string;
        handleId: string;
        sequence: number;
        result:
          | { operation: 'turn.start'; turnId: string; attemptId: string }
          | {
              operation: 'session.close' | 'turn.interrupt' | 'session.inspect';
              state?: unknown;
              cleanupState?: unknown;
            };
      }
  )
) {
  if (!sqlite.inTransaction)
    throw new Error('Run settlement requires the Native owner transaction.');
  const result = 'result' in proof ? proof.result : null;
  if (
    result?.operation === 'turn.interrupt' ||
    (result?.operation === 'session.inspect' &&
      (result.cleanupState !== 'clean' || (result.state !== 'open' && result.state !== 'failed')))
  )
    return;
  const db = drizzle(sqlite);
  const selector =
    'participantId' in proof
      ? sql`participant_id=${proof.participantId}`
      : sql`harness_instance_id=${proof.harnessId} AND harness_handle_id=${proof.handleId} AND harness_sequence<=${proof.sequence}`;
  const rows = db.all<{
    workspaceId: string;
    generation: number;
    member: string;
    run: string;
    thread: string;
    turn: string;
    harness: string;
    occupied: number;
    state: string;
  }>(sql`
    SELECT workspace_id AS workspaceId,db_generation AS generation,participant_id AS member,
      run_occurrence_id AS run,thread_id AS thread,turn_id AS turn,harness_instance_id AS harness,turn_occupied AS occupied,state
    FROM sandbox_participants WHERE sandbox_incarnation=${proof.incarnationId}
      AND ${selector}
      AND state IN ('claimed','closing') AND attempt_id=run_occurrence_id LIMIT 2`);
  const member = rows[0];
  const start = result?.operation === 'turn.start' ? result : undefined;
  if (!member && !start) return;
  if (
    !member ||
    rows.length !== 1 ||
    (start &&
      (member.state !== 'claimed' ||
        member.run !== start.attemptId ||
        member.turn !== start.turnId))
  )
    throw new Error('Harness result has no sole original participant run.');
  const originalKey = `participant-run-end:${member.run}:${member.member}`;
  if (start && (member.occupied || readDurableOriginalCommitByKey(sqlite, originalKey)))
    throw new Error('This participant run already started or ended.');
  if (!start && !member.occupied) return;
  const changed = db.run(sql`UPDATE sandbox_participants SET turn_occupied=${start ? 1 : 0}
    WHERE workspace_id=${member.workspaceId} AND db_generation=${member.generation}
      AND sandbox_incarnation=${proof.incarnationId}
      AND participant_id=${member.member} AND run_occurrence_id=${member.run} AND attempt_id=${member.run}
      AND turn_id=${member.turn} AND state=${member.state} AND turn_occupied=${member.occupied}`);
  const counted =
    db.run(sql`UPDATE harness_instance_records SET active_turn_count=active_turn_count+${start ? 1 : -1}
     WHERE harness_instance_id=${member.harness} AND sandbox_runtime_id=${proof.incarnationId}
       AND ${start ? sql`active_turn_count<max_active_turns` : sql`active_turn_count>0`}`);
  if (changed.changes !== 1 || counted.changes !== 1)
    throw new Error('Harness run capacity changed before settlement.');
  if (!start)
    recordParticipantRunEnd(
      sqlite,
      {
        workspaceId: member.workspaceId,
        dbGeneration: member.generation,
        incarnationId: proof.incarnationId,
        participantId: member.member,
        runOccurrenceId: member.run,
        turnId: member.turn,
        threadId: member.thread,
        cover: proof.originalKey,
      },
      proof.timestamp
    );
}

function recordParticipantRunEnd(
  sqlite: Database.Database,
  intent: {
    workspaceId: string;
    dbGeneration: number;
    incarnationId: string;
    participantId: string;
    runOccurrenceId: string;
    turnId: string;
    threadId: string;
    cover: string;
  },
  timestamp: string
) {
  recordDurableOriginalCommitInTransaction(sqlite, {
    originalKey: `participant-run-end:${intent.runOccurrenceId}:${intent.participantId}`,
    ownerModule: 'Execution',
    objectName: 'SandboxParticipant',
    requestId: intent.runOccurrenceId,
    committedState: 'Released',
    committedAt: timestamp,
    intent,
  });
}

/**
 * Atomic SandboxParticipant BIND onto an idle Claimed member without charging a new place N (r10).
 * Refuses BIND if whole_retirement_pinned = 1 or Sandbox is no longer open/accepting.
 */
export function bindIdleParticipantInTransaction(
  sqlite: Database.Database,
  input: {
    readonly workspaceId: string;
    readonly dbGeneration: number;
    readonly sandboxRuntimeId: string;
    readonly participantId: string;
    readonly turnId: string;
    readonly runOccurrenceId: string;
    readonly attemptId: string;
    readonly harnessSequence: number;
    readonly task?: { readonly taskId: string; readonly goalId: string | null } | undefined;
    readonly timestamp: string;
  }
): void {
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      if (
        input.task &&
        readDurableOriginalCommitByKey(
          db,
          taskIngressKey(input.workspaceId, input.dbGeneration, input.task.taskId)
        )
      )
        throw new Error('Task ingress is closed to a new run binding.');
      const sandbox = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, lifecycle_state AS lifecycleState,
                  drain_state AS drainState, whole_retirement_pinned AS wholeRetirementPinned,
                  membership_revision AS membershipRevision
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly lifecycleState: string;
            readonly drainState: string;
            readonly wholeRetirementPinned: number;
            readonly membershipRevision: number;
          }
        | undefined;
      if (
        !sandbox ||
        sandbox.lifecycleState !== 'open' ||
        sandbox.drainState !== 'accepting' ||
        sandbox.wholeRetirementPinned !== 0
      ) {
        throw new Error('Sandbox is not open and accepting participant BIND.');
      }
      const member = readParticipantByIncarnation(db, input);
      if (!member || member.state !== 'claimed') {
        throw new Error('Participant BIND requires a Claimed participant row.');
      }
      if (member.turnId === input.turnId && member.runOccurrenceId === input.runOccurrenceId) {
        return { kind: 'idempotent', value: undefined };
      }
      return { kind: 'proceed', evidence: { sandbox } };
    },
    ({ sandbox }) => {
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'SandboxParticipant',
        originalKey: `${sandbox.sandboxRuntimeId}:${input.participantId}`,
        versionEvidence: {
          kind: 'revision',
          expected: sandbox.membershipRevision,
          actual: sandbox.membershipRevision,
        },
        liveAuthority: true,
      });
    },
    (db) => {
      const updated = drizzle(db).run(sql`UPDATE sandbox_participants
           SET turn_id = ${input.turnId}, run_occurrence_id = ${input.runOccurrenceId}, attempt_id = ${input.attemptId}, harness_sequence = ${input.harnessSequence}
           WHERE workspace_id = ${input.workspaceId} AND db_generation = ${input.dbGeneration}
             AND sandbox_incarnation = ${input.sandboxRuntimeId} AND participant_id = ${input.participantId} AND state = 'claimed' AND turn_occupied=0 AND harness_sequence < ${input.harnessSequence}`);
      if (updated.changes !== 1) {
        throw new Error('Participant BIND failed because participant row changed concurrently.');
      }
      if (input.task)
        drizzle(
          db
        ).run(sql`UPDATE sandbox_participants SET task_id=${input.task.taskId}, goal_id=${input.task.goalId}
          WHERE workspace_id=${input.workspaceId} AND db_generation=${input.dbGeneration}
            AND sandbox_incarnation=${input.sandboxRuntimeId} AND participant_id=${input.participantId}`);
    },
    ({ sandbox }) => ({
      originalKey: `participant-bind:${input.participantId}:${input.runOccurrenceId}`,
      ownerModule: 'Execution' as const,
      objectName: 'SandboxParticipant',
      requestId: input.runOccurrenceId,
      committedState: 'Claimed',
      intent: {
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
        participantId: input.participantId,
        turnId: input.turnId,
        runOccurrenceId: input.runOccurrenceId,
      },
      committedAt: input.timestamp,
    })
  );
}

/**
 * Atomic SandboxParticipant J1 (Claimed -> Closing) and J2 (Closing -> Disposed) with S5 (InUse -> Ready).
 * Enforces: S5 occurs ONLY when claimed + closing == 0 AND whole_retirement_pinned == 0 (r10, S5/S7).
 */
export function closeSandboxParticipantInTransaction(
  sqlite: Database.Database,
  input: {
    readonly workspaceId?: string;
    readonly dbGeneration?: number;
    readonly sandboxRuntimeId: string;
    readonly participantId: string;
    readonly phase: 'begin' | 'dispose';
    /** Original S12/S13 cover committed by the enclosing whole-Stop transaction. */
    readonly wholeStopOriginalKey?: string;
    readonly cover?: {
      readonly kind: 'exact-member' | 'never-sent';
      readonly originalKey: string;
      readonly sequence?: number;
      readonly digest: string;
      readonly outputDispositionRefs: readonly string[];
    };
    readonly idleExpiresAt?: string;
    readonly timestamp: string;
  }
): { readonly membershipRevision: number; readonly returnedToReady: boolean } {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const sandbox = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, lifecycle_state AS lifecycleState,
                  membership_revision AS membershipRevision,
                  whole_retirement_pinned AS wholeRetirementPinned
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly lifecycleState: string;
            readonly membershipRevision: number;
            readonly wholeRetirementPinned: number;
          }
        | undefined;
      if (!sandbox) {
        throw new Error('SandboxParticipant close requires an existing Sandbox row.');
      }
      const member = readParticipantByIncarnation(db, input);
      if (!member) {
        throw new Error('SandboxParticipant row was not found.');
      }
      if (input.phase === 'begin') {
        if (member.state === 'closing' || member.state === 'disposed') {
          return {
            kind: 'idempotent',
            value: { membershipRevision: sandbox.membershipRevision, returnedToReady: false },
          };
        }
        return {
          kind: 'proceed',
          evidence: {
            sandbox,
            workspaceId: member.workspaceId,
            dbGeneration: member.dbGeneration,
            edgeId: 'J1' as 'J1' | 'J2',
            taskId: member.taskId,
            runOccurrenceId: member.runOccurrenceId,
            willReturnToReady: false,
          },
        };
      }
      if (member.state === 'disposed') {
        return {
          kind: 'idempotent',
          value: { membershipRevision: sandbox.membershipRevision, returnedToReady: false },
        };
      }
      if (member.state !== 'closing') {
        throw new Error('SandboxParticipant J2 requires Closing state.');
      }
      if (member.taskId && !input.cover && !input.wholeStopOriginalKey) {
        throw new Error('Task member J2 requires its original member or whole Stop cover.');
      }
      if (member.taskId && input.cover?.kind === 'exact-member') {
        const outputKey = `participant-output:${input.participantId}`;
        const capture = readDurableOriginalCommitByKey(db, outputKey);
        if (
          capture?.ownerModule !== 'Execution' ||
          capture.committedState !== 'Captured' ||
          input.cover.outputDispositionRefs.length !== 1 ||
          input.cover.outputDispositionRefs[0] !== outputKey ||
          JSON.parse(capture.intentJson).incarnationId !== input.sandboxRuntimeId
        )
          throw new Error('Task member close requires its original output disposition.');
      }
      const remaining = countActiveParticipants(db, input.sandboxRuntimeId, input.participantId);
      const willReturnToReady =
        remaining.activeCount === 0 &&
        sandbox.wholeRetirementPinned === 0 &&
        sandbox.lifecycleState === 'open';
      return {
        kind: 'proceed',
        evidence: {
          sandbox,
          workspaceId: member.workspaceId,
          dbGeneration: member.dbGeneration,
          edgeId: 'J2' as const,
          taskId: member.taskId,
          runOccurrenceId: member.runOccurrenceId,
          willReturnToReady,
        },
      };
    },
    ({ sandbox, edgeId, willReturnToReady }) => {
      const versionEvidence = {
        kind: 'revision' as const,
        expected: sandbox.membershipRevision,
        actual: sandbox.membershipRevision,
      };
      verifyLifecycleGate({
        ownerModule: 'Execution',
        object: 'SandboxParticipant',
        edgeId,
        originalKey: `${sandbox.sandboxRuntimeId}:${input.participantId}`,
        currentState: edgeId === 'J1' ? 'Claimed' : 'Closing',
        nextState: edgeId === 'J1' ? 'Closing' : 'Disposed',
        versionEvidence,
        liveAuthority: true,
      });
      if (willReturnToReady) {
        verifyLifecycleGate({
          ownerModule: 'Execution',
          object: 'Sandbox',
          edgeId: 'S5',
          originalKey: sandbox.sandboxRuntimeId,
          currentState: 'InUse',
          nextState: 'Ready',
          versionEvidence,
          liveAuthority: true,
        });
      }
    },
    (db, { sandbox, workspaceId, dbGeneration, edgeId, willReturnToReady }) => {
      if (edgeId === 'J2') {
        const originalKey = input.wholeStopOriginalKey ?? input.cover?.originalKey;
        if (originalKey)
          settleParticipantRun(db, {
            participantId: input.participantId,
            incarnationId: input.sandboxRuntimeId,
            timestamp: input.timestamp,
            originalKey,
          });
      }
      const fromState = edgeId === 'J1' ? 'claimed' : 'closing';
      const toState = edgeId === 'J1' ? 'closing' : 'disposed';
      const changed = drizzle(db).run(sql`UPDATE sandbox_participants
           SET state = ${toState}
           WHERE workspace_id = ${workspaceId} AND db_generation = ${dbGeneration}
             AND sandbox_incarnation = ${input.sandboxRuntimeId} AND participant_id = ${input.participantId} AND state = ${fromState} AND (${toState}='closing' OR turn_occupied=0)`);
      if (changed.changes !== 1) {
        throw new Error('SandboxParticipant row changed concurrently during close.');
      }
      const nextRevision = sandbox.membershipRevision + 1;
      const idleExpiresAt = willReturnToReady
        ? (input.idleExpiresAt ?? addIsoOffset(input.timestamp, DEFAULT_IDLE_TTL_MS))
        : null;
      db.prepare(
        `UPDATE sandbox_runtime_records
         SET membership_revision = ?,
             idle_expires_at = COALESCE(?, idle_expires_at),
             updated_at = ?
         WHERE sandbox_runtime_id = ? AND membership_revision = ?`
      ).run(
        nextRevision,
        idleExpiresAt,
        input.timestamp,
        sandbox.sandboxRuntimeId,
        sandbox.membershipRevision
      );
      return { membershipRevision: nextRevision, returnedToReady: willReturnToReady };
    },
    ({ sandbox, workspaceId, dbGeneration, taskId, runOccurrenceId, edgeId }, result) => ({
      originalKey: `participant-close:${input.participantId}:${edgeId}`,
      ownerModule: 'Execution' as const,
      objectName: 'SandboxParticipant',
      edgeId: result.returnedToReady ? 'S5' : edgeId,
      committedState: edgeId === 'J1' ? 'Closing' : 'Disposed',
      intent: {
        sandboxRuntimeId: sandbox.sandboxRuntimeId,
        participantId: input.participantId,
        membershipRevision: result.membershipRevision,
        returnedToReady: result.returnedToReady,
        ...(edgeId === 'J2' ? { workspaceId, dbGeneration, taskId, runOccurrenceId } : {}),
        ...(edgeId === 'J2' && input.wholeStopOriginalKey
          ? {
              wholeStopOriginalKey: input.wholeStopOriginalKey,
              coverRef: { kind: 'whole-stop', originalKey: input.wholeStopOriginalKey },
            }
          : {}),
        ...(edgeId === 'J2' && input.cover
          ? { coverRef: input.cover, outputDispositionRefs: input.cover.outputDispositionRefs }
          : {}),
      },
      committedAt: input.timestamp,
    })
  );
}

/**
 * Atomic idle Sandbox adoption on admission.bind (r14):
 * 1. Checks Volume/storage revision & attachment validity FIRST (refuses T2 revision_conflict before witness).
 * 2. Requires pre-boot original-census witness before first JOIN/BIND.
 * 3. Re-reads Host Online & physical_epoch === origin_physical_epoch at publication.
 * 4. Persists single adoption_boot_id + adoption_membership_revision on sandbox_runtime_records.
 */
export function adoptIdleSandboxInTransaction(
  sqlite: Database.Database,
  input: {
    readonly sandboxRuntimeId: string;
    readonly storageRef?: string;
    readonly expectedStorageRevision?: number;
    readonly expectedAttachmentGeneration?: number;
    readonly bootId: string;
    readonly preBootOriginalCensusWitnessVerified?: boolean;
    readonly witness?: {
      readonly membershipRevision: number;
      readonly originPhysicalEpoch: string;
      readonly connectionGeneration: number;
      readonly unproved?: true | undefined;
      readonly receipts: readonly {
        readonly participantId: string;
        readonly operationId: string;
        readonly sequence: number;
      }[];
    };
    readonly timestamp: string;
  },
  pinUnproved?: () => void
): { readonly adoptionBootId: string; readonly adoptionMembershipRevision: number } | null {
  return commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const sandbox = db
        .prepare(
          `SELECT sandbox_runtime_id AS sandboxRuntimeId, runtime_target_id AS runtimeTargetId,
                  origin_physical_epoch AS originPhysicalEpoch, sandbox_binding_ref AS sandboxBindingRef,
                  lifecycle_state AS lifecycleState, drain_state AS drainState,
                  membership_revision AS membershipRevision,
                  whole_retirement_pinned AS wholeRetirementPinned,
                  adoption_boot_id AS adoptionBootId,
                  adoption_membership_revision AS adoptionMembershipRevision
           FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
        )
        .get(input.sandboxRuntimeId) as
        | {
            readonly sandboxRuntimeId: string;
            readonly runtimeTargetId: string;
            readonly originPhysicalEpoch: string;
            readonly sandboxBindingRef: string;
            readonly lifecycleState: string;
            readonly drainState: string;
            readonly membershipRevision: number;
            readonly wholeRetirementPinned: number;
            readonly adoptionBootId: string | null;
            readonly adoptionMembershipRevision: number | null;
          }
        | undefined;
      if (
        !sandbox ||
        sandbox.lifecycleState !== 'open' ||
        sandbox.drainState !== 'accepting' ||
        sandbox.wholeRetirementPinned !== 0
      ) {
        throw new Error('Idle Sandbox adoption requires an unpinned open Ready Sandbox.');
      }
      // Step 1: check Volume/storage validity BEFORE taking witness (T2 revision_conflict on refusal).
      if (input.storageRef !== undefined) {
        const vol = db
          .prepare(
            `SELECT state, revision, attachment_generation AS attachmentGeneration,
                    current_sandbox_binding_ref AS currentSandboxBindingRef, writer_hold AS writerHold
             FROM worker_storage_bindings WHERE storage_ref = ?`
          )
          .get(input.storageRef) as
          | {
              readonly state: string;
              readonly revision: number;
              readonly attachmentGeneration: number;
              readonly currentSandboxBindingRef: string | null;
              readonly writerHold: number;
            }
          | undefined;
        if (
          !vol ||
          vol.state !== 'attached' ||
          vol.writerHold !== 0 ||
          vol.currentSandboxBindingRef !== sandbox.sandboxBindingRef ||
          (input.expectedStorageRevision !== undefined &&
            vol.revision !== input.expectedStorageRevision) ||
          (input.expectedAttachmentGeneration !== undefined &&
            vol.attachmentGeneration !== input.expectedAttachmentGeneration)
        ) {
          throw new Error('revision_conflict: attached Volume failed pre-witness adoption check.');
        }
      }
      // Recheck the exact H2 observation after verifying the Volume revision.
      const target = db
        .prepare(
          `SELECT ready, predecessor_fenced AS predecessorFenced, physical_epoch AS physicalEpoch,
                  connection_generation AS connectionGeneration
           FROM nanohost_runtime_targets WHERE target_id = ?`
        )
        .get(sandbox.runtimeTargetId) as
        | {
            readonly ready: 0 | 1;
            readonly predecessorFenced: 0 | 1;
            readonly physicalEpoch: string | null;
            readonly connectionGeneration: number;
          }
        | undefined;
      if (
        !target ||
        target.ready !== 1 ||
        target.predecessorFenced !== 1 ||
        target.physicalEpoch !== sandbox.originPhysicalEpoch
      ) {
        throw new Error('Idle Sandbox adoption requires an Online Host on origin_physical_epoch.');
      }
      if (sandbox.adoptionBootId === input.bootId && sandbox.adoptionMembershipRevision !== null) {
        if (input.witness?.unproved) return { kind: 'idempotent', value: null };
        return {
          kind: 'idempotent',
          value: {
            adoptionBootId: input.bootId,
            adoptionMembershipRevision: sandbox.adoptionMembershipRevision,
          },
        };
      }
      const roster = drizzle(db).all(sql`SELECT p.participant_id AS participantId, p.state,
        b.launch_id AS launchId, p.harness_handle_id AS bindingId,
        p.harness_instance_id AS harnessId, h.operation, h.operation_state AS operationState,
        h.operation_id AS operationId, h.operation_sequence AS sequence,
        h.command_body_json AS command, h.result_json AS result, h.result_fingerprint AS fingerprint,
        p.turn_occupied AS occupied,
        b.native_handle_digest AS nativeHandleDigest
        FROM sandbox_participants p
        LEFT JOIN harness_instance_records h ON h.harness_instance_id=p.harness_instance_id
          AND h.sandbox_runtime_id=p.sandbox_incarnation
        LEFT JOIN harness_handles b ON b.harness_instance_id=p.harness_instance_id
          AND b.harness_handle_id=p.harness_handle_id

        WHERE p.sandbox_incarnation=${input.sandboxRuntimeId} AND p.state IN ('claimed','closing')`) as {
        participantId: string;
        state: string;
        launchId: string;
        bindingId: string;
        harnessId: string;
        operation: string | null;
        operationState: string | null;
        operationId: string | null;
        sequence: number | null;
        command: string | null;
        result: string | null;
        fingerprint: string | null;
        occupied: number;
        nativeHandleDigest: string | null;
      }[];
      const invalid = 'Idle Sandbox adoption requires verified pre-boot original-census witness.';
      const witness = input.witness;
      if (!witness) {
        if (!input.preBootOriginalCensusWitnessVerified || roster.length) throw new Error(invalid);
      } else {
        const receipts = new Map(
          witness.receipts.map((receipt) => [receipt.participantId, receipt])
        );
        if (
          witness.membershipRevision !== sandbox.membershipRevision ||
          witness.originPhysicalEpoch !== sandbox.originPhysicalEpoch ||
          witness.connectionGeneration !== target.connectionGeneration
        )
          throw new Error(invalid);
        if (witness.unproved) {
          if (!pinUnproved || witness.receipts.length > 0) throw new Error(invalid);
          return { kind: 'proceed', evidence: { sandbox, pin: true } };
        }
        if (receipts.size !== witness.receipts.length || receipts.size !== roster.length)
          throw new Error(invalid);
        for (const member of roster) {
          const receipt = receipts.get(member.participantId);
          if (
            !receipt ||
            member.state !== 'claimed' ||
            member.occupied !== 0 ||
            member.operation !== 'session.inspect' ||
            member.operationState !== 'settled' ||
            receipt.operationId !== member.operationId ||
            receipt.sequence !== member.sequence ||
            !member.command ||
            !member.result ||
            sha256Hex(member.result) !== member.fingerprint
          )
            throw new Error(invalid);
          const command = JSON.parse(member.command);
          const result = HarnessResultEnvelopeReaderSchema.parse(JSON.parse(member.result));
          if (
            command.adoption?.bootId !== input.bootId ||
            command.adoption?.participantId !== member.participantId ||
            command.adoption?.membershipRevision !== witness.membershipRevision ||
            command.adoption?.connectionGeneration !== witness.connectionGeneration ||
            command.adoption?.physicalEpoch !== witness.originPhysicalEpoch ||
            command.launchId !== member.launchId ||
            command.harnessHandleId !== member.bindingId ||
            result.disposition !== 'succeeded' ||
            result.operationId !== receipt.operationId ||
            result.sequence !== receipt.sequence ||
            result.harnessInstanceId !== member.harnessId
          )
            throw new Error(invalid);
          const body = parseHarnessResultBody('session.inspect', result);
          if (
            body.state !== 'open' ||
            body.cleanupState !== 'clean' ||
            body.childState !== 'running' ||
            body.nativeHandleState !== 'ready' ||
            !member.nativeHandleDigest ||
            body.nativeHandleDigest !== member.nativeHandleDigest
          )
            throw new Error(invalid);
        }
      }
      return { kind: 'proceed', evidence: { sandbox, pin: false } };
    },
    ({ sandbox, pin }) => {
      if (pin) return;
      verifyObjectFactGate({
        ownerModule: 'Execution',
        object: 'Sandbox',
        originalKey: sandbox.sandboxRuntimeId,
        versionEvidence: {
          kind: 'revision',
          expected: sandbox.membershipRevision,
          actual: sandbox.membershipRevision,
        },
        liveAuthority: true,
      });
    },
    (db, { sandbox, pin }) => {
      if (pin) {
        pinUnproved!();
        return null;
      }
      const updated = db
        .prepare(
          `UPDATE sandbox_runtime_records
           SET adoption_boot_id = ?, adoption_membership_revision = ?, updated_at = ?
           WHERE sandbox_runtime_id = ? AND membership_revision = ? AND whole_retirement_pinned = 0`
        )
        .run(
          input.bootId,
          sandbox.membershipRevision,
          input.timestamp,
          sandbox.sandboxRuntimeId,
          sandbox.membershipRevision
        );
      if (updated.changes !== 1) {
        throw new Error('Idle Sandbox adoption conflicted concurrently.');
      }
      return {
        adoptionBootId: input.bootId,
        adoptionMembershipRevision: sandbox.membershipRevision,
      };
    },
    ({ sandbox }, result) =>
      result && {
        originalKey: `sandbox-adopt:${sandbox.sandboxRuntimeId}:${input.bootId}`,
        ownerModule: 'Execution' as const,
        objectName: 'Sandbox',
        committedState: 'Ready',
        intent: {
          sandboxRuntimeId: sandbox.sandboxRuntimeId,
          bootId: result.adoptionBootId,
          adoptionMembershipRevision: result.adoptionMembershipRevision,
          ...(input.witness ? { receipts: input.witness.receipts } : {}),
        },
        committedAt: input.timestamp,
      }
  );
}
