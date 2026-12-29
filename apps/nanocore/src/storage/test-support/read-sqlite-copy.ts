import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Opens a private temporary copy of a SQLite database read-only so tests inspecting raw rows or
 * schema never plant `-shm`/`-wal` sidecars next to a closed live WAL database.
 */
export function withReadOnlySqliteCopy<T>(
  dbPath: string,
  inspect: (db: Database.Database) => T
): T {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-sqlite-copy-'));
  const copyPath = join(dir, basename(dbPath));
  try {
    copyFileSync(dbPath, copyPath);
    let hasSidecar = false;
    for (const suffix of ['-wal', '-journal']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        copyFileSync(`${dbPath}${suffix}`, `${copyPath}${suffix}`);
        hasSidecar = true;
      }
    }
    const db = new Database(copyPath, { readonly: !hasSidecar, fileMustExist: true });
    try {
      db.pragma('query_only = ON');
      return inspect(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
