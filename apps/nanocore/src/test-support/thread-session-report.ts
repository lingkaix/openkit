import type { WorkspaceDb } from '../storage/db.js';
import {
  admitTurnWithThreadBindingInTransaction,
  recordSandboxTurnSessionReport,
  transitionTurnLifecycleInTransaction,
} from '../storage/work-lifecycle-native.js';
import { readQueuedSandboxTurn } from '../storage/work-turn-admission-read.js';

/** Exercises the real T1 and conditional report owners after a synthetic Native reservation. */
export function admitTestThreadRun(
  db: WorkspaceDb,
  threadId: string,
  turnId: string,
  agentSessionId: string,
  launch?: {
    environmentPackageSnapshotId: string;
    retainedStorage: { storageRef: string; workSlotRef: string; attachmentGeneration: number };
  }
) {
  const workspaceId = db.workspaceId;
  const selection = readQueuedSandboxTurn(db.sqlite, { workspaceId, threadId, turnId })!;
  const timestamp = new Date().toISOString();
  const reservation = {
    ...selection,
    workspaceId,
    threadId,
    turnId,
    dbGeneration: 1,
    attemptId: `run-${turnId}`,
    incarnationId: 'sandbox',
    harnessInstanceId: 'harness',
    bindingId: 'binding',
    harnessKind: 'opencode',
    operationId: '1'.repeat(64),
    sequence: 1,
    claimDigest: `sha256:${'a'.repeat(64)}`,
    deadlineAt: '2099-01-01T00:00:00.000Z',
    kind: 'join' as const,
  };
  const session =
    launch ??
    JSON.parse(
      db.sqlite
        .prepare('SELECT record_json FROM control_agent_sessions WHERE id=?')
        .pluck()
        .get(agentSessionId) as string
    );
  const admitted = admitTurnWithThreadBindingInTransaction(db.sqlite, {
    ...reservation,
    agentSessionId,
    launch: {
      launchId: agentSessionId,
      packageSnapshotId: session.environmentPackageSnapshotId,
      retainedStorage: session.retainedStorage,
    },
    participantClaimRef: `participant-run:${reservation.attemptId}:${reservation.operationId}`,
    sessionRef: selection.requestedSession,
    sandboxAdmission: reservation,
    sandboxParticipantId: 'member',
    liveAuthority: true,
    timestamp,
  });
  return {
    report(digest: string) {
      recordSandboxTurnSessionReport(db.sqlite, {
        reservation,
        participantId: 'member',
        sessionRef: `sha256:${digest}`,
        nativeReceipt: 'receipt',
        timestamp,
      });
    },
    finish() {
      transitionTurnLifecycleInTransaction(db.sqlite, {
        threadId,
        turnId,
        edgeId: 'T9',
        expectedTurnRevision: admitted.turnRevision,
        liveAuthority: true,
        timestamp,
      });
    },
  };
}
