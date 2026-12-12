import type Database from 'better-sqlite3';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import {
  type CoreDb,
  isScopeAdmitted,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
} from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { releaseVaultReader, vaultHomeReader } from './vault-home-readers.js';
import { tenantPath, type VaultOwner, vaultOrigin } from './vault-homes.js';

/** Synchronous Worker-only operation. A tenant commits before the caller continues its Core cascade. */
export function writeVaultHome<T>(
  core: CoreDb,
  owner: VaultOwner,
  write: (sqlite: Database.Database) => T
): T {
  assertControlProductWriter(core.sqlite);
  const origin = vaultOrigin(core, owner);
  if (origin.scope === 'server') return write(core.sqlite);
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id))
    throw new ControlProductPreconditionError();
  const path = tenantPath(core, origin);
  const present = vaultHomeReader(path, origin.scope, openSupportedScopeReadOnlySqlite);
  if (present) releaseVaultReader(path, present);
  const user = origin.scope === 'user' ? openUserDb(core.dataRoot, origin.id) : undefined;
  const sqlite = user?.sqlite ?? openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
  try {
    if (user && !present) applyScopedMigrations(user);
    return sqlite.transaction(() => write(sqlite)).immediate();
  } finally {
    sqlite.close();
  }
}
