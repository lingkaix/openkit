import Database from 'better-sqlite3';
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

/** Reads Sandbox runtime identity rows from the admitted NanoHost store as plain objects. */
export function readCleanupSandboxRuntimes(dataRoot: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    sqlite
      .prepare(
        `SELECT sandbox_runtime_id AS runtimeId, sandbox_binding_ref AS bindingRef,
        origin_physical_epoch AS epoch FROM sandbox_runtime_records`
      )
      .all()
  );
}

/** Captures every table in the NanoHost store as plain data to verify read-only observation. */
export function readCleanupNanoHostTableCensus(dataRoot: string) {
  return withReadOnlyNanoHost(dataRoot, (sqlite) => {
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    return tables.map(({ name }) => ({
      name,
      rows: sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all(),
    }));
  });
}

/** Reads state and updatedAt for one backend session row from a short read-only WAL snapshot. */
export function readCleanupBackendSessionState(dataRoot: string, attemptId: string) {
  return withReadOnlyNanoHost(
    dataRoot,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT state, updated_at AS updatedAt FROM worker_backend_sessions WHERE attempt_id = ?'
        )
        .get(attemptId) as { state: string; updatedAt: string } | undefined
  );
}
