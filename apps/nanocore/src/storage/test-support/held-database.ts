import Database from 'better-sqlite3';

/**
 * Keeps one SQLite file locked for every other process, as a tool that a person left open does. It
 * writes nothing. While the lock is held, the case must not open or read the file itself: closing
 * any handle of the file in this process would drop the lock.
 *
 * @returns Gives the file back.
 */
export function holdDatabase(path: string): () => void {
  const holder = new Database(path, { fileMustExist: true });
  holder.pragma('locking_mode = EXCLUSIVE');
  holder.exec('BEGIN EXCLUSIVE');
  return () => void holder.close();
}
