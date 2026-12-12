import type { FsStore } from '../lib/store.js';
import { openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import {
  admitTurnWithThreadBindingInTransaction,
  recordSandboxTurnSessionReport,
  transitionTurnLifecycleInTransaction,
} from '../storage/work-lifecycle-native.js';
import { readQueuedSandboxTurn } from '../storage/work-turn-admission-read.js';
import { testEntityId } from './entity-ids.js';

/** Exercises the real T1 and conditional report owners after a synthetic Native reservation. */
export function admitTestThreadRun(
  db: WorkspaceDb,
  threadId: string,
  turnId: string,
  agentSessionId: string,
  launch: {
    attemptId?: string;
    harnessKind?: string;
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
    attemptId: launch.attemptId ?? `run-${turnId}`,
    incarnationId: 'sandbox',
    harnessInstanceId: 'harness',
    bindingId: 'binding',
    harnessKind: launch.harnessKind ?? 'opencode',
    operationId: '1'.repeat(64),
    sequence: 1,
    claimDigest: `sha256:${'a'.repeat(64)}`,
    deadlineAt: '2099-01-01T00:00:00.000Z',
    kind: 'join' as const,
  };
  const session = launch;
  const admitted = admitTurnWithThreadBindingInTransaction(db.sqlite, {
    ...reservation,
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

/** Admit a queued Workspace Turn through T1 for tests that need launch history without a live host. */
export function admitTestWorkerTurn(
  store: FsStore,
  turn: Pick<ReturnType<FsStore['getTurnById']>, 'owner' | 'id' | 'threadId'>,
  launchId: string,
  options: Partial<Parameters<typeof admitTestThreadRun>[4]> = {}
) {
  const root = store.getDataRoot();
  if (!root || turn.owner.kind !== 'workspace')
    throw new Error('Worker launch requires a persisted Workspace Turn.');
  const db = openWorkspaceDb(root, turn.owner.workspaceId);
  try {
    db.sqlite.transaction(() =>
      admitTestThreadRun(db, turn.threadId, turn.id, launchId, {
        harnessKind: options.harnessKind ?? 'opencode',
        attemptId: options.attemptId ?? testEntityId('attempt', turn.id),
        environmentPackageSnapshotId: options.environmentPackageSnapshotId ?? `aepsnap_${turn.id}`,
        retainedStorage: options.retainedStorage ?? {
          storageRef: testEntityId('wst', turn.id),
          workSlotRef: 'fixture',
          attachmentGeneration: 1,
        },
      })
    )();
  } finally {
    db.sqlite.close();
  }
  return store.getTurnById(turn.id);
}
