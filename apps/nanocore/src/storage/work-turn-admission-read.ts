import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getWorkspaceProductReadHandle, readProduct } from './control-store-product-records.js';
import { readDurableOriginalCommitByKey } from './lifecycle-commit-p03.js';
import type { SandboxTurnAdmission } from './sandbox-turn-admission-codecs.js';
import { goals } from './schema/goals.js';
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
        eq(controlTurns.status, 'pending')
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

/**
 * Resolve the last conditional session report, even if a later T1 has not reported yet.
 * The locator travels with the accepted session across a later admission of the same Turn.
 */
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
  const report = binding.priorRunReport;
  if (
    !binding.currentRun ||
    !report?.runId ||
    !report.storageLocator ||
    report.harnessKind !== binding.harnessKind ||
    report.sessionRef !== binding.sessionRef
  )
    throw new Error('The Thread has no matching session report.');
  const session = readProduct(
    sqlite,
    { kind: 'workspace', workspaceId },
    'agent-session',
    report.storageLocator
  );
  if (
    session?.record.threadId !== threadId ||
    binding.sessionRef !== `sha256:${session.record.nativeHandleDigest}`
  )
    throw new Error('The Thread session disagrees with the reporting launch.');
  return {
    harnessKind: binding.harnessKind,
    session: session.record,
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
  if (turn.status === 'pending') return true;
  const edge = turn.status === 'failed' ? 'T2' : turn.status === 'cancelled' ? 'T3' : undefined;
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
    binding?.participantClaimRef !== intent.participantClaimRef ||
    turn?.status !== 'running' ||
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
    const row = drizzle(sqlite).select().from(goals).where(eq(goals.goalId, goalId)).get();
    const goal = row && parseRecordObject(row.payloadJson);
    if (
      !goal ||
      goal.workspaceId !== admission.workspaceId ||
      !goal.activePlanVersionId ||
      goal.stopping ||
      goal.disposition
    )
      throw new Error('Harness carriage requires its original Goal to be Active.');
  }
  return { threadRevision: intent.threadRevision, turnRevision: intent.turnRevision };
}
