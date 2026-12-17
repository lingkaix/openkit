import Database from 'better-sqlite3';
import { serverStoragePath } from '../fs-layout.js';
import { readDurableOriginalCommitByKey } from '../lifecycle-commit-p03.js';

function withReadOnlyNanoHost<Value>(
  dataRoot: string,
  read: (sqlite: Database.Database) => Value
): Value {
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Reads the `state` column of one `sandbox_participants` row as plain data. */
export function readGoalTaskParticipantState(dataRoot: string, participantId: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare('SELECT state FROM sandbox_participants WHERE participant_id = ?')
      .pluck()
      .get(participantId)
  );
}

/** Runs the real durable-original-commit lookup by key on a read-only NanoHost handle. */
export function readGoalTaskDurableOriginalCommitByKey(dataRoot: string, originalKey: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    readDurableOriginalCommitByKey(sqlite, originalKey)
  );
}

/** Reads `lifecycle_state` and `stop_deadline_at` of one `sandbox_runtime_records` row as plain data. */
export function readGoalTaskSandboxRuntimeState(dataRoot: string, sandboxRuntimeId: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        'SELECT lifecycle_state, stop_deadline_at FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
      )
      .get(sandboxRuntimeId)
  );
}
