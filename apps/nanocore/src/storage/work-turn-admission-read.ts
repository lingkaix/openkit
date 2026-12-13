import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readGoalState } from '../runtime/goal-native.js';
import { getWorkspaceProductReadHandle } from './control-store-product-records.js';
import type { WorkspaceDb } from './lifecycle-commit-p03.js';
import { readDurableOriginalCommitByKey, readSingleFileSnapshot } from './lifecycle-commit-p03.js';
import type { SandboxTurnAdmission } from './sandbox-turn-admission-codecs.js';
import { controlThreads, controlTurns } from './schema/work-product.js';
import { readOriginalTurnRun, readTurnSandboxRun } from './turn-launch-records.js';
import type { ThreadBindingFact } from './work-lifecycle-native.js';
import { parseRecordObject } from './work-turn-transition-native.js';
import { retainedTurnAgent } from './workspace-agent-native.js';
import { readAdmittedTaskForTurn } from './workspace-task-native.js';

/** Uses the admitted Workspace owner when the caller has one, and the raw connection otherwise. */
function resumeProofSqlite(
  source: Database.Database | WorkspaceDb,
  workspaceId: string
): Database.Database {
  if ('scope' in source) {
    if (source.scope !== 'workspace' || source.workspaceId !== workspaceId) {
      throw new Error('Resume proof requires the admitted Workspace.');
    }
    return source.sqlite;
  }
  return source;
}

/** Reads the reference selection and revisions to reserve for the existing Queued Turn. */
export function readQueuedSandboxTurn<T = undefined>(
  sqlite: Database.Database,
  address: { readonly workspaceId: string; readonly threadId: string; readonly turnId: string },
  observe?: () => T
) {
  const read = () => {
    const observed = observe?.();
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
    if (binding && binding.sessionRef === null && binding.priorRunReport != null) {
      throw new Error('The Thread binding has a priorRunReport without a sessionRef.');
    }
    return {
      requestedSession: binding?.sessionRef ?? null,
      sourceReportRunId: binding?.priorRunReport?.runId ?? null,
      expectedThreadRevision: thread.revision,
      expectedTurnRevision: turn.revision,
      ...(observe ? { observed: observed as T } : {}),
    };
  };
  return observe ? readSingleFileSnapshot(sqlite, read) : read();
}

/** Uses the Turn reader already admitted before dispatch. */
export function readPublishedTurnRun(
  path: string | Database.Database,
  address: { workspaceId: string; threadId: string; turnId: string }
) {
  if (typeof path !== 'string') return readTurnSandboxRun(path, address);
  const handle = getWorkspaceProductReadHandle(path, {
    kind: 'workspace',
    workspaceId: address.workspaceId,
  });
  return readTurnSandboxRun(handle.sqlite, address);
}

/** Reads one exact immutable session report by run ID without reading the mutable Thread binding. */
export function readThreadResumeProofByRunId(
  source: Database.Database | WorkspaceDb,
  workspaceId: string,
  threadId: string,
  runId: string
) {
  const sqlite = resumeProofSqlite(source, workspaceId);
  if (!runId) throw new Error('The Thread has no matching session report.');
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
    typeof report.sessionRef !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(report.sessionRef) ||
    report.harnessKind !== reservation.harnessKind ||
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
    harnessKind: reservation.harnessKind,
    turnId,
    ...launch,
    runId,
    sessionRef: report.sessionRef,
    nativeHandleDigest: report.sessionRef.slice(7),
    participantId,
    incarnationId: reservation.incarnationId,
    harnessInstanceId: reservation.harnessInstanceId,
    bindingId: reservation.bindingId,
  };
}

/** Read the immutable report even when a later T1 is still waiting for its first digest. */
export function readThreadResumeProof(
  source: Database.Database | WorkspaceDb,
  workspaceId: string,
  threadId: string
) {
  const sqlite = resumeProofSqlite(source, workspaceId);
  const thread = drizzle(sqlite)
    .select({ recordJson: controlThreads.recordJson })
    .from(controlThreads)
    .where(and(eq(controlThreads.id, threadId), eq(controlThreads.workspaceId, workspaceId)))
    .get();
  if (!thread) throw new Error('Resume requires the admitted Thread.');
  const binding = parseRecordObject(thread.recordJson).threadBinding as
    | ThreadBindingFact
    | undefined;
  if (!binding) return null;
  if (typeof binding.harnessKind !== 'string' || !binding.harnessKind) {
    throw new Error('The Thread binding has an invalid harnessKind.');
  }
  if (binding.sessionRef === null) {
    if (binding.priorRunReport != null) {
      throw new Error('The Thread binding has a priorRunReport without a sessionRef.');
    }
    return null;
  }
  const runId = binding.priorRunReport?.runId;
  if (!binding.currentRun || !runId || !/^sha256:[0-9a-f]{64}$/.test(binding.sessionRef))
    throw new Error('The Thread has no matching session report.');
  const proof = readThreadResumeProofByRunId(sqlite, workspaceId, threadId, runId);
  if (proof.harnessKind !== binding.harnessKind || proof.sessionRef !== binding.sessionRef) {
    throw new Error('The Thread session disagrees with the reporting launch.');
  }
  return proof;
}

/** Reads the current Thread binding and verified resume proof in one SQLite snapshot. */
export function readThreadContinuitySnapshot(
  source: Database.Database | WorkspaceDb,
  workspaceId: string,
  threadId: string
) {
  const sqlite = resumeProofSqlite(source, workspaceId);
  return readSingleFileSnapshot(sqlite, () => {
    const thread = drizzle(sqlite)
      .select({ revision: controlThreads.revision, recordJson: controlThreads.recordJson })
      .from(controlThreads)
      .where(and(eq(controlThreads.id, threadId), eq(controlThreads.workspaceId, workspaceId)))
      .get();
    if (!thread) throw new Error('Resume requires the admitted Thread.');
    const binding = parseRecordObject(thread.recordJson).threadBinding as
      | ThreadBindingFact
      | undefined;
    const proof = readThreadResumeProof(sqlite, workspaceId, threadId);
    return {
      threadRevision: thread.revision,
      binding: binding ?? null,
      proof,
    };
  });
}

/** Rebuilds the exact session.open/session.inspect selection strictly from durable facts, never mutable Thread pointers. */
export function reconstructDurableHarnessSessionSelection(
  source: Database.Database | WorkspaceDb,
  reservation: SandboxTurnAdmission
):
  | {
      readonly kind: 'join';
      readonly operation: 'session.open';
      readonly resume: null;
      readonly source: null;
    }
  | {
      readonly kind: 'join';
      readonly operation: 'session.open';
      readonly resume: { readonly locator: string; readonly digest: string };
      readonly source: ReturnType<typeof readThreadResumeProofByRunId>;
    }
  | {
      readonly kind: 'bind';
      readonly operation: 'session.inspect';
      readonly resume: null;
      readonly source: ReturnType<typeof readThreadResumeProofByRunId>;
    } {
  const sqlite = resumeProofSqlite(source, reservation.workspaceId);
  if (reservation.kind === 'bind') {
    if (reservation.requestedSession === null || reservation.sourceReportRunId === null) {
      throw new Error('Participant BIND reservation lacks durable source report evidence.');
    }
    const proof = readThreadResumeProofByRunId(
      sqlite,
      reservation.workspaceId,
      reservation.threadId,
      reservation.sourceReportRunId
    );
    if (
      proof.sessionRef !== reservation.requestedSession ||
      proof.harnessKind !== reservation.harnessKind ||
      proof.incarnationId !== reservation.incarnationId ||
      proof.harnessInstanceId !== reservation.harnessInstanceId ||
      proof.bindingId !== reservation.bindingId
    ) {
      throw new Error('Participant BIND reservation disagrees with its durable source report.');
    }
    return {
      kind: 'bind',
      operation: 'session.inspect',
      resume: null,
      source: proof,
    };
  }
  if (reservation.requestedSession === null) {
    if (reservation.sourceReportRunId !== null) {
      readThreadResumeProofByRunId(
        sqlite,
        reservation.workspaceId,
        reservation.threadId,
        reservation.sourceReportRunId
      );
    }
    return {
      kind: 'join',
      operation: 'session.open',
      resume: null,
      source: null,
    };
  }
  if (reservation.sourceReportRunId === null) {
    throw new Error('Participant resume reservation lacks its durable source report run.');
  }
  const proof = readThreadResumeProofByRunId(
    sqlite,
    reservation.workspaceId,
    reservation.threadId,
    reservation.sourceReportRunId
  );
  if (
    proof.sessionRef !== reservation.requestedSession ||
    proof.harnessKind !== reservation.harnessKind
  ) {
    throw new Error('Participant resume reservation disagrees with its durable source report.');
  }
  return {
    kind: 'join',
    operation: 'session.open',
    resume: { locator: proof.launchId, digest: proof.nativeHandleDigest },
    source: proof,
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
