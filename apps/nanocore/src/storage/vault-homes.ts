import { join } from 'node:path';
import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { ControlProductPreconditionError } from './control-store-product-records.js';
import {
  type CoreDb,
  listChildDirectories,
  listWorkspaceDirectories,
  openSupportedScopeReadOnlySqlite,
  readWorkspaceLifecycle,
} from './db.js';
import { userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { vaultHomeReader } from './vault-home-readers.js';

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

export function tenantPath(core: CoreDb, origin: VaultOrigin) {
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
    if (origin.scope !== 'server' && !isScopeAdmitted(core.dataRoot, origin.scope, origin.id))
      continue;
    const sqlite =
      origin.scope === 'server'
        ? core.sqlite
        : vaultHomeReader(tenantPath(core, origin), origin.scope, openSupportedScopeReadOnlySqlite);
    if (!sqlite) continue;
    for (const row of sqlite.prepare(sql).all(...params) as Record<string, unknown>[])
      rows.push({
        ...row,
        owner_scope: origin.scope,
        workspace_id: home.workspaceId ?? null,
        user_id: home.userId ?? null,
      });
  }
  return rows;
}

/** Identity ambiguity is never resolved by enumeration order. */
function oneVaultRow(rows: QueryRow[]) {
  if (rows.length > 1) throw new ControlProductPreconditionError();
  return rows[0];
}

// A location hint cannot authorize. No existence, status or credential value is cached.
const routes = new WeakMap<Database.Database, Map<string, VaultOwner>>();
export function vaultRow(core: CoreDb, sql: string, id: string) {
  let hints = routes.get(core.sqlite);
  if (!hints) {
    hints = new Map();
    routes.set(core.sqlite, hints);
  }
  const prior = hints.get(id);
  if (prior) {
    const current = oneVaultRow(vaultRows(core, sql, [id], prior));
    if (current) return current;
    hints.delete(id);
  }
  // One lazy census on a cold lookup or after an owner move. A missing
  // tenant row cannot be replaced by a server row of the same id.
  const row = oneVaultRow(vaultRows(core, sql, [id]));
  if (!row) return undefined;
  if (prior && prior.ownerScope !== 'server' && row.owner_scope === 'server')
    throw new ControlProductPreconditionError();
  if (hints.size >= 4096) hints.clear();
  hints.set(id, {
    ownerScope: row.owner_scope,
    userId: row.user_id,
    workspaceId: row.workspace_id,
  });
  return row;
}

export function orderVaultRows(rows: QueryRow[], key: string) {
  return rows.sort((a, b) => {
    const x = String(a.created_at),
      y = String(b.created_at);
    return x === y ? String(a[key]).localeCompare(String(b[key])) : x < y ? -1 : 1;
  });
}
