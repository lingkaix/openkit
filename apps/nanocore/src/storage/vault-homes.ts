import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-store-product-records.js';
import {
  type CoreDb,
  listChildDirectories,
  listWorkspaceDirectories,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
  readWorkspaceLifecycle,
} from './db.js';
import { userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';

export type VaultOwner = {
  readonly ownerScope: 'workspace' | 'user' | 'server';
  readonly workspaceId?: string | null | undefined;
  readonly userId?: string | null | undefined;
};
export type VaultOrigin = { scope: VaultOwner['ownerScope']; id: string; generation: number };
const server = { ownerScope: 'server' } as const;

/** Workspace publication selects a generation. Server and User storage have no generation switch. */
export function vaultOrigin(core: CoreDb, owner: VaultOwner): VaultOrigin {
  const scope = owner.ownerScope;
  if (scope === 'server') return { scope, id: 'server', generation: 1 };
  if (scope === 'user' && isEntityId('usr', owner.userId))
    return { scope, id: owner.userId, generation: 1 };
  if (scope === 'workspace' && isEntityId('ws', owner.workspaceId)) {
    const selected = readWorkspaceLifecycle(core.sqlite, owner.workspaceId);
    if (selected && (selected.state !== 'active' || !selected.generation))
      throw new ControlProductPreconditionError();
    return { scope, id: owner.workspaceId, generation: selected?.generation ?? 1 };
  }
  throw new ControlProductPreconditionError();
}

function tenantPath(core: CoreDb, origin: VaultOrigin) {
  const { scope, id, generation } = origin;
  return scope === 'user'
    ? userDbPath(core.dataRoot, id)
    : workspaceGenerationPath(join(core.dataRoot, 'workspaces', id), id, generation);
}

/** ID-only legacy calls search actual owner files. Never infer a grant's owner from its reference. */
function* vaultHomes(core: CoreDb): Generator<VaultOwner> {
  yield server;
  for (const userId of listChildDirectories(join(core.dataRoot, 'users')))
    if (isEntityId('usr', userId)) yield { ownerScope: 'user', userId };
  for (const workspaceId of listWorkspaceDirectories(core.dataRoot)) {
    if (!isEntityId('ws', workspaceId)) continue;
    const lifecycle = readWorkspaceLifecycle(core.sqlite, workspaceId);
    if (!lifecycle || lifecycle.state === 'active') yield { ownerScope: 'workspace', workspaceId };
  }
}

type LocatedRow = {
  owner_scope: VaultOwner['ownerScope'];
  workspace_id: string | null;
  user_id: string | null;
};
type QueryRow = Record<string, unknown> & LocatedRow;
export function vaultRows(
  core: CoreDb,
  sql: string,
  params: readonly string[] = [],
  only?: VaultOwner
): QueryRow[] {
  const rows: QueryRow[] = [];
  for (const home of only ? [only] : vaultHomes(core)) {
    const origin = vaultOrigin(core, home);
    let sqlite = core.sqlite;
    if (origin.scope !== 'server') {
      const path = tenantPath(core, origin);
      if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id) || !existsSync(path)) continue;
      if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path))
        throw new ControlProductPreconditionError();
      sqlite = openSupportedScopeReadOnlySqlite(path, origin.scope);
    }
    try {
      for (const row of sqlite.prepare(sql).all(...params) as Record<string, unknown>[])
        rows.push({
          ...row,
          owner_scope: origin.scope,
          workspace_id: home.workspaceId ?? null,
          user_id: home.userId ?? null,
        });
    } finally {
      if (sqlite !== core.sqlite) sqlite.close();
    }
  }
  return rows;
}

/** Identity ambiguity is never resolved by enumeration order. */
export function oneVaultRow(rows: QueryRow[]) {
  if (rows.length > 1) throw new ControlProductPreconditionError();
  return rows[0];
}

export function orderVaultRows(rows: QueryRow[], key: string) {
  return rows.sort((a, b) => {
    const x = String(a.created_at),
      y = String(b.created_at);
    return x === y ? String(a[key]).localeCompare(String(b[key])) : x < y ? -1 : 1;
  });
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
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id))
    throw new ControlProductPreconditionError();
  const path = tenantPath(core, origin);
  const present = existsSync(path);
  if (present && (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)))
    throw new ControlProductPreconditionError();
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
