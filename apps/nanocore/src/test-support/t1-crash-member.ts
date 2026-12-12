import type Database from 'better-sqlite3';
import { requireSchedulerExecutionAttempt } from '../runtime/execution-attempt-records.js';
import { openCoreReadDb, openWorkspaceReadDb } from '../storage/db.js';
import {
  readDurableOriginalCommitByKey,
  readDurableOriginalCommitByRequestId,
} from '../storage/lifecycle-commit-p03.js';

/** Reads the original attempt only after the boot process controlling the root has stopped. */
export function readT1CrashAttempt(root: string, attemptId: string, purpose?: 'runtime.launch') {
  const core = openCoreReadDb(root);
  try {
    return requireSchedulerExecutionAttempt(core, attemptId, purpose);
  } finally {
    core.sqlite.close();
  }
}

/** Reads the original Turn before its first History receipt; the receipt table is created lazily. */
export function readT1CrashWorkspaceCut(
  root: string,
  ids: { workspaceId: string; turnId: string }
) {
  const workspace = openWorkspaceReadDb(root, ids.workspaceId);
  try {
    return {
      status: workspace.sqlite
        .prepare('SELECT status FROM control_turns WHERE id=?')
        .pluck()
        .get(ids.turnId),
      receipt: readDurableOriginalCommitByRequestId(workspace.sqlite, ids.turnId),
    };
  } finally {
    workspace.sqlite.close();
  }
}

/** Reads original History facts from the exact stopped Workspace, without opening a writer. */
export function readT1CrashHistory(
  root: string,
  ids: { workspaceId: string; turnId: string },
  t1Key?: string
) {
  const workspace = openWorkspaceReadDb(root, ids.workspaceId);
  try {
    const { sqlite } = workspace;
    return {
      terminal: sqlite
        .prepare(`SELECT edge_id AS edge, committed_state AS state,
        json_extract(intent_json, '$.status') AS status FROM lifecycle_original_commits
        WHERE object_name='Turn' AND request_id=? AND edge_id IN ('T2','T3')`)
        .all(ids.turnId) as { edge: string; state: string; status: string }[],
      t1ForTurn: sqlite
        .prepare(`SELECT 1 FROM lifecycle_original_commits WHERE edge_id='T1' AND request_id=?`)
        .get(ids.turnId),
      t1: t1Key && readDurableOriginalCommitByKey(sqlite, t1Key),
    };
  } finally {
    workspace.sqlite.close();
  }
}

/** Reads the exact participant and command cursor across the kill/reopen boundary. */
export function readT1CrashMember(sqlite: Database.Database, attemptId: string) {
  return sqlite
    .prepare(`SELECT
    p.participant_id AS participantId, p.original_launch_ref AS launchRef,
    p.sandbox_incarnation AS incarnationId, p.storage_ref AS storageRef, p.task_id AS taskId,
    p.state, h.operation_state AS slot, h.operation_id AS operationId,
    h.next_sequence AS sequence, p.sandbox_id AS sandboxId,
    r.sandbox_binding_ref AS binding, r.sandbox_integration_binding_ref AS integration
    FROM sandbox_participants p
    JOIN harness_instance_records h ON h.harness_instance_id=p.harness_instance_id
    JOIN sandbox_runtime_records r ON r.sandbox_runtime_id=p.sandbox_incarnation
    WHERE p.attempt_id=?`)
    .get(attemptId) as {
    participantId: string;
    launchRef: string;
    incarnationId: string;
    storageRef: string;
    taskId: string;
    state: string;
    slot: string;
    operationId: string | null;
    sequence: number;
    sandboxId: string;
    binding: string;
    integration: string;
  };
}
