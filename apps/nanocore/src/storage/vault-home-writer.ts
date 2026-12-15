import type Database from 'better-sqlite3';
import { ControlProductPreconditionError } from './control-product-writer.js';
import { writeVaultHome } from './vault-home-transaction.js';
import type { CoreDb, VaultOwner } from './vault-homes.js';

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

export function changeVaultRow(
  core: CoreDb,
  owner: VaultOwner,
  statementOrBatch: string | ReadonlyArray<readonly [string, ...unknown[]]>,
  ...params: unknown[]
): Database.RunResult {
  const statements: ReadonlyArray<readonly [string, ...unknown[]]> = Array.isArray(statementOrBatch)
    ? statementOrBatch
    : [[statementOrBatch, ...params]];
  return writeVaultHome(core, owner, (sqlite) => {
    let last!: Database.RunResult;
    for (const [sql, ...args] of statements) {
      last = sqlite.prepare(sql).run(...args);
    }
    return last;
  });
}
