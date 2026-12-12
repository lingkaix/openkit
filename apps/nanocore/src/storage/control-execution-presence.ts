import type Database from 'better-sqlite3';

/** Check the persisted root on this Worker connection, without requiring a step or live lease. */
export function hasExecutionRoot(sqlite: Database.Database, executionId: string): boolean {
  return (
    sqlite.prepare('SELECT 1 FROM control_executions WHERE id=?').get(executionId) !== undefined
  );
}
