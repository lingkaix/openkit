/** A statement the storage owner prepared. */
interface RecordedStatement {
  get(...values: readonly unknown[]): unknown;
}

/** The Workspace handle the storage owner opened. */
export interface RecordedTurnStore {
  prepare(sql: string): RecordedStatement;
}

/** The revision the owner recorded for one Turn. Public Turn reads do not return it. */
export function recordedTurnRevision(workspace: RecordedTurnStore, turnId: string): number {
  const row = workspace.prepare('SELECT revision FROM control_turns WHERE id = ?').get(turnId);
  if (
    row === undefined ||
    row === null ||
    typeof row !== 'object' ||
    !('revision' in row) ||
    typeof row.revision !== 'number'
  ) {
    throw new Error(`Turn ${turnId} has no recorded revision.`);
  }
  return row.revision;
}
