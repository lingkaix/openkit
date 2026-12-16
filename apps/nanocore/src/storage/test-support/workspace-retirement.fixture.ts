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

/** Reads ordered `worker_storage_bindings` state strings as plain data. */
export function readRetirementWorkerStorageStates(dataRoot: string): string[] {
  return withReadOnlyNanoHost(
    dataRoot,
    (sqlite) =>
      sqlite
        .prepare('SELECT state FROM worker_storage_bindings ORDER BY rowid')
        .pluck()
        .all() as string[]
  );
}

/** Reads retained NanoHost runtime tables involved in quarantine retirement as plain records. */
export function readRetirementNanoHostTables(dataRoot: string): Record<string, unknown[]> {
  const tables = [
    'worker_storage_bindings',
    'worker_storage_contributors',
    'nanohost_runtime_targets',
  ] as const;
  return withReadOnlyNanoHost(dataRoot, (sqlite) =>
    Object.fromEntries(
      tables.map((table) => [table, sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
    )
  );
}
