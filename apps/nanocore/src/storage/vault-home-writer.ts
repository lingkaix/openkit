import type Database from 'better-sqlite3';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-store-product-records.js';
import {
  type CoreDb,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
} from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { vaultHomeReader } from './vault-home-readers.js';
import { tenantPath, type VaultOwner, vaultOrigin } from './vault-homes.js';

/** Synchronous Worker-only operation. A tenant commits before the caller continues its Core cascade. */
function writeVaultHome<T>(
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
  const user = origin.scope === 'user' ? openUserDb(core.dataRoot, origin.id) : undefined;
  const sqlite = user?.sqlite ?? openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
  try {
    if (user && !present) applyScopedMigrations(user);
    return sqlite.transaction(() => write(sqlite)).immediate();
  } finally {
    sqlite.close();
  }
}

/** Narrowing creates the replacement and retires its predecessor in the same authority commit. */
export function insertVaultGrant(
  core: CoreDb,
  owner: VaultOwner,
  replace: string | undefined,
  sql: string,
  ...params: unknown[]
) {
  writeVaultHome(core, owner, (sqlite) => {
    const inserted = sqlite.prepare(sql).run(...params);
    if (
      replace &&
      (inserted.changes !== 1 ||
        sqlite
          .prepare(
            "UPDATE vault_grants SET status='revoked' WHERE grant_id=? AND status='active' AND issuance='target'"
          )
          .run(replace).changes !== 1)
    )
      throw new ControlProductPreconditionError();
  });
}

export function changeVaultRow(core: CoreDb, owner: VaultOwner, sql: string, ...params: unknown[]) {
  return writeVaultHome(core, owner, (sqlite) => sqlite.prepare(sql).run(...params));
}
