import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import {
  type CoreDb,
  closeAdmittedUserSqliteForWorker,
  isScopeAdmitted,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
} from './db.js';
import { coreDbPath, userDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { releaseVaultReader, vaultHomeReader } from './vault-home-readers.js';
import { isVaultHomeExcluded, tenantPath, type VaultOwner, vaultOrigin } from './vault-homes.js';

// A fresh token denotes a completed tenant COMMIT, not an attempted mutation.
// Compare across one synchronous Core write; a later rollback cannot undo it.
const commits = new WeakMap<Database.Database, object>();
export function lastVaultHomeCommit(core: Database.Database) {
  return commits.get(core);
}

/** Synchronous Worker-only operation. A tenant commits before the caller continues its Core cascade. */
export function writeVaultHome<T>(
  core: CoreDb,
  owner: VaultOwner,
  write: (sqlite: Database.Database) => T
): T {
  assertControlProductWriter(core.sqlite);
  const origin = vaultOrigin(core, owner);
  if (origin.scope === 'server') return write(core.sqlite);
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id) || isVaultHomeExcluded(core, origin))
    throw new ControlProductPreconditionError();
  const path = tenantPath(core, origin);
  const present = vaultHomeReader(path, origin.scope, openSupportedScopeReadOnlySqlite);
  if (present) releaseVaultReader(path, present);
  const user = origin.scope === 'user' ? openUserDb(core.dataRoot, origin.id) : undefined;
  const sqlite = user?.sqlite ?? openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
  try {
    if (user && !present) applyScopedMigrations(user);
    const result = sqlite.transaction(() => write(sqlite)).immediate();
    commits.set(core.sqlite, {});
    return result;
  } finally {
    sqlite.close();
  }
}

/** Supplies SQLite's writable last close for a User read only through Vault. */
export function closeColdVaultUser(
  path: string,
  identity: string,
  ownedPaths: ReadonlySet<string>
): void {
  if (isMainThread) throw new Error('Cold Vault User close requires the database Worker.');
  const home = dirname(dirname(path));
  const root = dirname(dirname(home));
  if (!ownedPaths.has(coreDbPath(root)) || ownedPaths.has(path)) return;
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current || `${current.dev}:${current.ino}` !== identity) return;
  const id = basename(home);
  if (
    !isEntityId('usr', id) ||
    path !== userDbPath(root, id) ||
    !current.isFile() ||
    current.nlink !== 1 ||
    realpathSync(path) !== path
  )
    throw new Error('Cold Vault User database path is not canonical.');
  // Another admitted close may have discharged this reader since it was evicted.
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) return;
  closeAdmittedUserSqliteForWorker(root, id, path);
}
