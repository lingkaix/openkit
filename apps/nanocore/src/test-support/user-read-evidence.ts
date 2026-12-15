import Database from 'better-sqlite3';
import { userDbPath } from '../storage/fs-layout.js';

type SqlValue = string | number | bigint | Uint8Array | null;

/**
 * Opens one test-owned read-only User handle, runs the read, and closes that handle before returning.
 * The handle is not a product User reader.
 */
export function withUserEvidence<Value>(
  dataRoot: string,
  userId: string,
  read: (sqlite: Database.Database) => Value
): Value {
  const sqlite = new Database(userDbPath(dataRoot, userId), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

export function readUserEvidence<Row>(
  dataRoot: string,
  userId: string,
  sql: string,
  ...params: SqlValue[]
): Row[] {
  return withUserEvidence(
    dataRoot,
    userId,
    (sqlite) => sqlite.prepare(sql).all(...params) as Row[]
  );
}
