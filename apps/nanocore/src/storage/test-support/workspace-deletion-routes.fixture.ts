import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { readWorkspaceStorageCleanupCensus } from '../../runtime/worker-storage-binding-records.js';
import { serverStoragePath } from '../fs-layout.js';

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

/** Reads `harness_residency` occupancy fields for one launch/run pair as plain data. */
export function readDeletionHarnessResidencyByRun(
  dataRoot: string,
  launchId: string,
  attemptId: string
) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        'SELECT participant_state, occupied_turn_id, occupied_attempt_id FROM harness_residency WHERE launch_id=? AND run_occurrence_id=?'
      )
      .get(launchId, attemptId)
  );
}

/** Reads the single `harness_residency` row's readiness fields as plain data. */
export function readDeletionFirstHarnessResidency(dataRoot: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        'SELECT participant_state, occupied_turn_id, native_handle_state FROM harness_residency'
      )
      .get()
  );
}

/** Reads the retained `recoveryState` string from `worker_backend_sessions` for one attempt. */
export function readDeletionBackendRecoveryState(dataRoot: string, attemptId: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        "SELECT json_extract(worker_recovery_json, '$.recoveryState') FROM worker_backend_sessions WHERE attempt_id = ?"
      )
      .pluck()
      .get(attemptId)
  );
}

/** Reads `state` and `physical_cleaned_at` for an ordered list of backend session attempts. */
export function readDeletionBackendCleanupStates(dataRoot: string, attemptIds: readonly string[]) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        `SELECT state, physical_cleaned_at AS physicalCleanedAt
         FROM worker_backend_sessions
         WHERE attempt_id IN (${attemptIds.map(() => '?').join(', ')})
         ORDER BY rowid`
      )
      .all(...attemptIds)
  );
}

/** Runs the real deletion cleanup census against a read-only NanoHost connection with one table faulted. */
export function readDeletionStorageCensusWithTableFault(
  dataRoot: string,
  workspaceId: string,
  table: 'bindings' | 'contributors'
) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) => {
    const prepare = sqlite.prepare.bind(sqlite);
    sqlite.prepare = ((sql: string) => {
      if (sql.includes(`worker_storage_${table}`)) {
        throw new Error('Injected Worker storage ledger read failure.');
      }
      return prepare(sql);
    }) as typeof sqlite.prepare;
    try {
      return readWorkspaceStorageCleanupCensus({ sqlite }, workspaceId);
    } finally {
      sqlite.prepare = prepare;
    }
  });
}

/** Exact regular-file bytes after native close and rename; no live WAL/SHM exclusions. */
export function stagedDeletionBytes(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(root, path), readFileSync(path).toString('base64')] as const;
    })
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}
