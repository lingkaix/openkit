import type Database from 'better-sqlite3';
import { inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { readDurableOriginalCommitByKey, readSingleFileSnapshot } from './lifecycle-commit-p03.js';
import { controlExecutions } from './schema/execution-journal.js';

export { readSandboxTurnAdmission, readSandboxTurnSession } from './sandbox-turn-admission.js';

/** Reads exact Workspace execution owners named by already-admitted Task Turns. */
export function readTaskWorkspaceExecutions(sqlite: Database.Database, turnIds: readonly string[]) {
  if (!turnIds.length) return [];
  return drizzle(sqlite)
    .select({
      id: controlExecutions.id,
      phase: controlExecutions.phase,
      exclusionRefsJson: controlExecutions.exclusionRefsJson,
    })
    .from(controlExecutions)
    .where(inArray(controlExecutions.workId, [...turnIds]))
    .all();
}

const taskIngressSchema = z
  .object({
    workspaceId: z.string(),
    dbGeneration: z.number().int().positive(),
    taskId: z.string(),
    threadId: z.string(),
    stopOriginalKey: z.string(),
    revision: z.number().int().nonnegative(),
    members: z.array(
      z
        .object({
          originalKey: z.string(),
          participantId: z.string(),
          incarnationId: z.string(),
          runOccurrenceId: z.string(),
          epoch: z.string(),
          hostId: z.string(),
          hostTargetId: z.string(),
        })
        .strict()
    ),
  })
  .strict();

export type TaskRetirementAddress = Omit<z.infer<typeof taskIngressSchema>, 'members' | 'revision'>;

/** A J2 fact remains incomplete unless its exact original cover was committed by its Native owner. */
export function readTaskIngressProof(native: Database.Database, input: TaskRetirementAddress) {
  const originalKey = `task-ingress-close:${input.stopOriginalKey}`;
  const original = readDurableOriginalCommitByKey(native, originalKey);
  if (original?.ownerModule !== 'Execution' || original.committedState !== 'Closed') return null;
  const parsed = taskIngressSchema.parse(JSON.parse(original.intentJson));
  if (
    parsed.workspaceId !== input.workspaceId ||
    parsed.dbGeneration !== input.dbGeneration ||
    parsed.taskId !== input.taskId ||
    parsed.threadId !== input.threadId ||
    parsed.stopOriginalKey !== input.stopOriginalKey
  )
    throw new Error('Task ingress original identifies another admitted owner.');
  const members = parsed.members.map((member) => {
    const key = `participant-close:${member.participantId}:J2`;
    const command = readDurableOriginalCommitByKey(native, key);
    let j2Key: string | null = null;
    if (
      command?.ownerModule === 'Execution' &&
      command.objectName === 'SandboxParticipant' &&
      command.committedState === 'Disposed' &&
      (command.edgeId === 'J2' || command.edgeId === 'S5')
    ) {
      const intent = JSON.parse(command.intentJson);
      if (
        intent.workspaceId !== input.workspaceId ||
        intent.dbGeneration !== input.dbGeneration ||
        intent.taskId !== input.taskId ||
        intent.participantId !== member.participantId ||
        intent.runOccurrenceId !== member.runOccurrenceId ||
        intent.sandboxRuntimeId !== member.incarnationId
      )
        throw new Error('Task disposal is not the original admitted member.');
      if (typeof intent.wholeStopOriginalKey === 'string') {
        const cover = readDurableOriginalCommitByKey(native, intent.wholeStopOriginalKey);
        if (
          cover?.ownerModule === 'Execution' &&
          cover.objectName === 'Sandbox' &&
          cover.committedState === 'Stopped' &&
          (cover.edgeId === 'S12' || cover.edgeId === 'S13')
        ) {
          const proof = JSON.parse(cover.intentJson);
          if (
            proof.sandboxRuntimeId === member.incarnationId &&
            proof.originPhysicalEpoch === member.epoch
          )
            j2Key = key;
        }
      } else if (intent.coverRef?.kind === 'never-sent') {
        const cover = readDurableOriginalCommitByKey(native, intent.coverRef.originalKey);
        if (
          cover?.ownerModule === 'Execution' &&
          cover.objectName === 'SandboxParticipant' &&
          cover.committedState === 'NeverSent' &&
          cover.receiptDigest === intent.coverRef.digest &&
          intent.outputDispositionRefs?.length === 0
        ) {
          const proof = JSON.parse(cover.intentJson);
          if (
            proof.participantId === member.participantId &&
            proof.incarnationId === member.incarnationId &&
            proof.runOccurrenceId === member.runOccurrenceId &&
            member.originalKey === `participant-join:${proof.launchRef}` &&
            proof.sequence === intent.coverRef.sequence &&
            intent.coverRef.originalKey === `participant-never-sent:${proof.launchRef}`
          )
            j2Key = key;
        }
      } else if (intent.coverRef?.kind === 'exact-member') {
        const outputKey = `participant-output:${member.participantId}`;
        const output = readDurableOriginalCommitByKey(native, outputKey);
        const cover = readDurableOriginalCommitByKey(native, intent.coverRef.originalKey);
        if (
          cover?.ownerModule === 'Execution' &&
          cover.objectName === 'SandboxParticipant' &&
          cover.committedState === 'settled' &&
          cover.receiptDigest === intent.coverRef.digest &&
          output?.ownerModule === 'Execution' &&
          output.objectName === 'SandboxParticipant' &&
          output.committedState === 'Captured' &&
          intent.outputDispositionRefs?.length === 1 &&
          intent.outputDispositionRefs[0] === outputKey
        ) {
          const proof = JSON.parse(cover.intentJson);
          const capture = JSON.parse(output.intentJson);
          if (
            capture.participantId === member.participantId &&
            capture.incarnationId === member.incarnationId &&
            proof.harnessInstanceId === capture.harnessInstanceId &&
            proof.sequence === intent.coverRef.sequence &&
            proof.operationId === cover.requestId &&
            intent.coverRef.originalKey ===
              `p3-settle:${proof.harnessInstanceId}:${proof.operationId}`
          )
            j2Key = key;
        }
      }
    }
    let isolationKey: string | null = null;
    if (!j2Key) {
      const key = `sandbox-lost:${member.incarnationId}:${member.epoch}`;
      const lost = readDurableOriginalCommitByKey(native, key);
      if (
        lost?.ownerModule === 'Execution' &&
        lost.objectName === 'Sandbox' &&
        lost.committedState === 'Lost' &&
        ['S3', 'S8', 'S9', 'S10'].includes(lost.edgeId ?? '')
      ) {
        const evidence = JSON.parse(lost.intentJson);
        if (
          evidence.incarnationId === member.incarnationId &&
          evidence.epoch === member.epoch &&
          evidence.hostTargetId === member.hostTargetId &&
          drizzle(native).get(sql`
              SELECT 1 FROM sandbox_runtime_records WHERE sandbox_runtime_id = ${member.incarnationId}
                AND origin_physical_epoch = ${member.epoch} AND runtime_target_id = ${member.hostTargetId}
                AND lifecycle_state = 'lost' AND drain_state = 'draining' AND cleanup_state = 'unknown'
            `)
        )
          isolationKey = key;
      }
    }
    return { ...member, j2Key, isolationKey };
  });
  return { originalKey, revision: parsed.revision, members };
}

/** Emits routing hints after the native member-close commit. The Workspace rechecks the cover. */
export function readTaskRetirementAddressesForHarnessClose(
  native: Database.Database,
  result: { harnessInstanceId: string; operationId: string }
) {
  const key = `p3-settle:${result.harnessInstanceId}:${result.operationId}`;
  const members = drizzle(native).all<{ id: string }>(sql`
    SELECT p.participant_id AS id FROM sandbox_participants p
    JOIN lifecycle_original_commits c ON c.original_key = 'participant-close:' || p.participant_id || ':J2'
    WHERE p.harness_instance_id = ${result.harnessInstanceId} AND p.task_id IS NOT NULL
      AND json_extract(c.intent_json, '$.coverRef.originalKey') = ${key}
  `);
  return readTaskRetirementAddressesForJ2(
    native,
    members.map(({ id }) => id)
  );
}

/** Reads the exact stopped incarnation's members for post-ACK notification. */
export function readTaskRetirementAddressesForSandboxStop(
  native: Database.Database,
  incarnationId: string
) {
  const members = drizzle(native).all<{ id: string }>(sql`
    SELECT participant_id AS id FROM sandbox_participants
    WHERE sandbox_incarnation = ${incarnationId} AND task_id IS NOT NULL AND state = 'disposed'
  `);
  return readTaskRetirementAddressesForJ2(
    native,
    members.map(({ id }) => id)
  );
}

/** Selects already-sealed Task addresses named by exact Native J2 originals, never by a retained Turn. */
export function readTaskRetirementAddressesForJ2(
  native: Database.Database,
  memberIds: readonly string[]
) {
  const addresses = new Map<string, TaskRetirementAddress>();
  for (const participantId of memberIds) {
    const original = readDurableOriginalCommitByKey(
      native,
      `participant-close:${participantId}:J2`
    );
    if (original?.ownerModule !== 'Execution' || original.committedState !== 'Disposed') continue;
    const intent = JSON.parse(original.intentJson);
    if (
      typeof intent.workspaceId !== 'string' ||
      !Number.isSafeInteger(intent.dbGeneration) ||
      typeof intent.taskId !== 'string' ||
      intent.participantId !== participantId
    )
      continue;
    const tuple = JSON.stringify([intent.workspaceId, intent.dbGeneration, intent.taskId]);
    const fence = readDurableOriginalCommitByKey(native, `task-ingress-scope:${tuple}`);
    if (fence?.ownerModule !== 'Execution' || fence.committedState !== 'Closed') continue;
    const key = JSON.parse(fence.intentJson).originalKey;
    if (typeof key !== 'string') continue;
    const proof = readDurableOriginalCommitByKey(native, key);
    if (!proof || proof.ownerModule !== 'Execution' || proof.committedState !== 'Closed') continue;
    const {
      members,
      revision: _revision,
      ...address
    } = taskIngressSchema.parse(JSON.parse(proof.intentJson));
    if (
      address.workspaceId !== intent.workspaceId ||
      address.dbGeneration !== intent.dbGeneration ||
      address.taskId !== intent.taskId ||
      !members.some(
        (member) =>
          member.participantId === participantId &&
          member.runOccurrenceId === intent.runOccurrenceId &&
          member.incarnationId === intent.sandboxRuntimeId
      )
    )
      continue;
    addresses.set(key, address);
  }
  return [...addresses.values()];
}

/** Observe the attempt and all Native Turn effects in one acknowledged snapshot. */
export function readTaskNativeExecution(
  sqlite: Database.Database,
  turnId: string,
  preEffect: () => boolean
) {
  return readSingleFileSnapshot(
    sqlite,
    () =>
      !preEffect() ||
      Boolean(
        drizzle(sqlite).get(sql`SELECT 1 FROM worker_backend_sessions WHERE turn_id = ${turnId}
                UNION ALL SELECT 1 FROM worker_control_records WHERE turn_id = ${turnId}
                UNION ALL SELECT 1 FROM worker_control_rejected_evidence WHERE turn_id = ${turnId}
                UNION ALL SELECT 1 FROM worker_control_sequence_fingerprints WHERE turn_id = ${turnId}
                UNION ALL SELECT 1 FROM harness_residency WHERE occupied_turn_id = ${turnId}
                LIMIT 1`)
      )
  );
}
