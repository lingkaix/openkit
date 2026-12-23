import { lstatSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { openSupportedScopeReadOnlySqlite } from './db.js';

const capacity = 32;

// Retain query-only connections, never rows or read transactions. A replaced
// file at the same path must not keep serving reads from the previous inode.
const readers = new Map<string, { sqlite: Database.Database; dev: number; ino: number }>();
// Eviction closes a query handle, but a cold User still needs a writable last close.
// Keep only the admitted file identity, including for overflow and evicted readers.
const userHomes = new Map<string, string>();

export function closeVaultReaders(selected?: string): void {
  for (const [path, { sqlite }] of readers) {
    if (selected && path !== selected && !path.startsWith(selected + sep)) continue;
    if (sqlite.open) sqlite.close();
    readers.delete(path);
  }
}

export function vaultHomeReader(
  path: string,
  scope: 'workspace' | 'user',
  open: typeof openSupportedScopeReadOnlySqlite
): Database.Database | null | undefined {
  const key = resolve(path);
  const stat = lstatSync(key, { throwIfNoEntry: false });
  const existing = readers.get(key);
  if (existing) {
    if (existing.sqlite.open && stat?.ino === existing.ino && stat.dev === existing.dev)
      return existing.sqlite;
    closeVaultReaders(key);
  }
  if (!stat) return undefined;
  if (!stat.isFile() || realpathSync(key) !== key)
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  // The Core and Workspace writers may live on different Workers. A Workspace
  // checkpoint cannot evict a Core Worker's reader before leaving WAL mode.
  const retain = isMainThread || scope === 'user';
  if (retain && !isMainThread && readers.size >= capacity)
    closeVaultReaders(readers.keys().next().value);
  const sqlite = open(key, scope, isMainThread ? 0 : undefined);
  // A pristine User file is different from an unavailable or partial home.
  if (scope === 'user') {
    try {
      if (!sqlite.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        sqlite.close();
        return null;
      }
    } catch (error) {
      sqlite.close();
      throw error;
    }
    userHomes.set(`${stat.dev}:${stat.ino}`, key);
  }
  if (retain && readers.size < capacity) readers.set(key, { sqlite, dev: stat.dev, ino: stat.ino });
  return sqlite;
}

/** Above capacity keep the admitted set warm; close the overflow reader after this probe. */
export function releaseVaultReader(path: string, sqlite: Database.Database): void {
  if (readers.get(resolve(path))?.sqlite !== sqlite && sqlite.open) sqlite.close();
}
