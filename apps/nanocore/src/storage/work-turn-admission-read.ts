import { isDeepStrictEqual } from 'node:util';
import { AgentSessionIdSchema, WorkerStorageTargetIdSchema } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { readGoalState } from '../runtime/goal-native.js';
import { getWorkspaceProductReadHandle } from './control-store-product-records.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import {
  type SandboxTurnAdmission,
  SandboxTurnAdmissionSchema,
} from './sandbox-turn-admission-codecs.js';
import { controlThreads, controlTurns } from './schema/work-product.js';
import type { ThreadBindingFact } from './work-lifecycle-native.js';
import { parseRecordObject } from './work-turn-transition-native.js';
import { retainedTurnAgent } from './workspace-agent-native.js';
import { readAdmittedTaskForTurn } from './workspace-task-native.js';

/** Reads the reference selection and revisions to reserve for the existing Queued Turn. */
export function readQueuedSandboxTurn(
  sqlite: Database.Database,
  address: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string }
) {
  const db = drizzle(sqlite);
  const turn = db
    .select({ revision: controlTurns.revision })
    .from(controlTurns)
    .where(
      and(
        eq(controlTurns.id, address.turnId),
        eq(controlTurns.threadId, address.threadId),
        eq(controlTurns.status, 'Queued')
      )
    )
    .get();
  const thread = db
    .select()
    .from(controlThreads)
    .where(
      and(
        eq(controlThreads.id, address.threadId),
        eq(controlThreads.workspaceId, address.workspaceId)
      )
    )
    .get();
  if (!turn || !thread) return null;
  const binding = parseRecordObject(thread.recordJson).threadBinding as
    | ThreadBindingFact
    | undefined;
  return {
    requestedSession: binding?.sessionRef ?? null,
    expectedThreadRevision: thread.revision,
    expectedTurnRevision: turn.revision,
  };
}

export const LaunchEvidenceSchema = z.strictObject({
  launchId: AgentSessionIdSchema,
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
  const fact = parseRecordObject(rows[0]!.intent);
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
  const row = drizzle(sqlite)
    .select({ recordJson: controlTurns.recordJson })
    .from(controlTurns)
    .where(and(eq(controlTurns.id, address.turnId), eq(controlTurns.threadId, address.threadId)))
    .get();
  if (!row) throw new Error('Missing Turn for sandbox admission.');
  const runId = parseRecordObject(row.recordJson).runOccurrenceId;
  if (runId === undefined) return null;
  if (typeof runId !== 'string' || !runId) throw new Error('Invalid Turn run.');
  return readOriginalTurnRun(sqlite, address.workspaceId, address.threadId, address.turnId, runId);
}

/** Read the immutable report even when a later T1 is still waiting for its first digest. */
export function readThreadResumeProof(
  sqlite: Database.Database,
  workspaceId: string,
  threadId: string
) {
  const thread = drizzle(sqlite)
    .select({ recordJson: controlThreads.recordJson })
    .from(controlThreads)
    .where(and(eq(controlThreads.id, threadId), eq(controlThreads.workspaceId, workspaceId)))
    .get();
  if (!thread) throw new Error('Resume requires the admitted Thread.');
  const binding = parseRecordObject(thread.recordJson).threadBinding as
    | ThreadBindingFact
    | undefined;
  if (!binding || binding.sessionRef === null) return null;
  const runId = binding.priorRunReport?.runId;
  if (!binding.currentRun || !runId || !/^sha256:[0-9a-f]{64}$/.test(binding.sessionRef))
    throw new Error('The Thread has no matching session report.');
  const original = readDurableOriginalCommitByKey(sqlite, `turn-session-report:${runId}`);
  if (
    original?.ownerModule !== 'History' ||
    original.objectName !== 'Turn' ||
    original.committedState !== 'SessionReported' ||
    !original.requestId
  )
    throw new Error('Missing original session report.');
  const report = parseRecordObject(original.intentJson);
  const turnId = original.requestId;
  const { reservation, participantId, launch } = readOriginalTurnRun(
    sqlite,
    workspaceId,
    threadId,
    turnId,
    runId
  );
  if (
    report.turnId !== turnId ||
    report.runId !== runId ||
    report.harnessKind !== binding.harnessKind ||
    reservation.harnessKind !== binding.harnessKind ||
    report.sessionRef !== binding.sessionRef ||
    report.participantId !== participantId ||
    report.dbGeneration !== reservation.dbGeneration ||
    report.incarnationId !== reservation.incarnationId ||
    !report.nativeReceipt ||
    report.launchId !== launch.launchId ||
    report.packageSnapshotId !== launch.packageSnapshotId ||
    !isDeepStrictEqual(report.retainedStorage, launch.retainedStorage)
  )
    throw new Error('The Thread session disagrees with the reporting launch.');
  return {
    harnessKind: binding.harnessKind,
    turnId,
    ...launch,
    runId,
    nativeHandleDigest: binding.sessionRef.slice(7),
  };
}

/** The deciding Native cleanup reads absence of this exact T1 on the admitted Workspace. */
export function wasSandboxTurnNeverAdmitted(
  sqlite: Database.Database,
  turnId: string,
  threadId: string,
  revision: number
): boolean {
  if (readDurableOriginalCommitByKey(sqlite, `turn-admit:${turnId}:${revision}`)) return false;
  const db = drizzle(sqlite);
  const turn = db
    .select({ status: controlTurns.status, revision: controlTurns.revision })
    .from(controlTurns)
    .where(and(eq(controlTurns.id, turnId), eq(controlTurns.threadId, threadId)))
    .get();
  if (!turn || turn.revision < revision) return false;
  if (turn.status === 'Queued') return true;
  const edge = turn.status === 'Failed' ? 'T2' : turn.status === 'Cancelled' ? 'T3' : undefined;
  if (!edge) return false;
  const original = readDurableOriginalCommitByKey(
    sqlite,
    `turn-edge:${turnId}:${edge}:${revision}`
  );
  return (
    original?.ownerModule === 'History' &&
    original.objectName === 'Turn' &&
    original.edgeId === edge &&
    parseRecordObject(original.intentJson).threadId === threadId
  );
}

/** Captures a cached Workspace reader before launch, outside the Native poll/result path. */
export function captureSandboxTurnRunningRead(
  path: string,
  admission: SandboxTurnAdmission
): (participantId?: string) => void {
  const handle = getWorkspaceProductReadHandle(path, {
    kind: 'workspace',
    workspaceId: admission.workspaceId,
  });
  return (participantId) => assertSandboxTurnRunning(handle.sqlite, admission, participantId);
}

/** Reads the original T1 and live logical ingress on an already admitted Workspace handle. */
export function assertSandboxTurnRunning(
  sqlite: Database.Database,
  admission: SandboxTurnAdmission,
  participantId?: string
) {
  const db = drizzle(sqlite);
  const turn = db.select().from(controlTurns).where(eq(controlTurns.id, admission.turnId)).get();
  const thread = db
    .select()
    .from(controlThreads)
    .where(eq(controlThreads.id, admission.threadId))
    .get();
  const turnRecord = turn && parseRecordObject(turn.recordJson);
  const threadRecord = thread && parseRecordObject(thread.recordJson);
  const original = readDurableOriginalCommitByKey(
    sqlite,
    `turn-admit:${admission.turnId}:${admission.expectedTurnRevision}`
  );
  const intent = original && parseRecordObject(original.intentJson);
  const binding = threadRecord?.threadBinding as ThreadBindingFact | undefined;
  const agent = turnRecord && retainedTurnAgent(sqlite, turnRecord);
  if (
    original?.edgeId !== 'T1' ||
    !isDeepStrictEqual(intent?.sandboxAdmission, admission) ||
    typeof intent?.threadRevision !== 'number' ||
    typeof intent.turnRevision !== 'number' ||
    typeof intent?.sandboxParticipantId !== 'string' ||
    (participantId !== undefined && intent.sandboxParticipantId !== participantId) ||
    intent.participantClaimRef !==
      `participant-run:${admission.attemptId}:${admission.operationId}` ||
    turn?.status !== 'Running' ||
    turn.threadId !== admission.threadId ||
    thread?.workspaceId !== admission.workspaceId ||
    turnRecord?.runOccurrenceId !== admission.attemptId ||
    binding?.currentRun !== admission.attemptId ||
    binding.harnessKind !== admission.harnessKind ||
    !agent ||
    agent.workspaceId !== admission.workspaceId ||
    agent.fact.dbGeneration !== admission.dbGeneration ||
    agent.fact.state !== 'Active' ||
    agent.fact.active_turn_id !== admission.turnId
  )
    throw new Error('Harness carriage requires its exact Running Turn and live Agent slot.');
  const task =
    agent.fact.scope_kind === 'task'
      ? readAdmittedTaskForTurn(sqlite, admission.workspaceId, admission.turnId)
      : null;
  if (agent.fact.scope_kind === 'task' && task?.state !== 'Active')
    throw new Error('Harness carriage requires its original Task to be Active.');
  const goalId =
    task?.parent.kind === 'goal'
      ? task.parent.goalId
      : agent.fact.scope_kind === 'goal'
        ? agent.fact.scope_ref
        : null;
  if (goalId) {
    if (readGoalState(sqlite, admission.workspaceId, goalId) !== 'Active')
      throw new Error('Harness carriage requires its original Goal to be Active.');
  }
  return { threadRevision: intent.threadRevision, turnRevision: intent.turnRevision };
}
