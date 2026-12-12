import { lstatSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import type { openSupportedScopeReadOnlySqlite } from './db.js';

// Retain an admitted query-only connection, not rows or a read transaction. The
// same path eviction as Workspace readers covers generation and root retirement.
const readers = new Map<string, Database.Database>();
export function closeVaultReaders(selected?: string): void {
  for (const [path, sqlite] of readers) {
    if (selected && path !== selected && !path.startsWith(selected + sep)) continue;
    if (sqlite.open) sqlite.close();
    readers.delete(path);
  }
}

export function vaultHomeReader(
  path: string,
  scope: 'workspace' | 'user',
  open: typeof openSupportedScopeReadOnlySqlite
): Database.Database | undefined {
  const key = resolve(path);
  const existing = readers.get(key);
  if (existing?.open) return existing;
  const stat = lstatSync(key, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || realpathSync(key) !== key) throw new ControlProductPreconditionError();
  if (readers.size >= 32) closeVaultReaders(readers.keys().next().value);
  const sqlite = open(key, scope);
  // An empty file can precede first User publication. Do not cache absence
  // or mistake an existing partial schema for a new authority home.
  if (scope === 'user') {
    try {
      if (!sqlite.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        sqlite.close();
        return undefined;
      }
    } catch (error) {
      sqlite.close();
      throw error;
    }
  }
  readers.set(key, sqlite);
  return sqlite;
}
