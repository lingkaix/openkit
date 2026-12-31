import Database from 'better-sqlite3';
import { onTestFinished } from 'vitest';

/**
 * Keeps one SQLite file locked for every other process, as a tool that a person left open does. It
 * writes nothing. While the lock is held, the case must not open or read the file itself: closing
 * any handle of the file in this process would drop the lock.
 *
 * @param against What others cannot do: use the file at all, or only write to it.
 * @returns Gives the file back. The end of the case does it too, also when the case or a start failed.
 */
export function holdDatabase(
  path: string,
  against: 'every use' | 'writes' = 'every use'
): () => void {
  const holder = new Database(path, { fileMustExist: true });
  const release = () => void holder.close();
  onTestFinished(release);
  if (against === 'writes') {
    holder.pragma('journal_mode = WAL');
    holder.exec('BEGIN IMMEDIATE');
  } else {
    holder.pragma('locking_mode = EXCLUSIVE');
    holder.exec('BEGIN EXCLUSIVE');
  }
  return release;
}
