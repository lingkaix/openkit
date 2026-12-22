import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isMainThread } from 'node:worker_threads';
import { compareCodeUnits, isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  type CoreDb,
  isScopeAdmitted,
  listChildDirectories,
  listWorkspaceDirectories,
  openSupportedScopeReadOnlySqlite,
  readWorkspaceLifecycle,
  readWorkspaceRegistryStatus,
} from './db.js';
import { userDbPath, workspaceGenerationPath } from './fs-layout.js';
import {
  closeVaultReaders,
  releaseVaultReader,
  sizeVaultReaderPool,
  vaultHomeReader,
} from './vault-home-readers.js';

export type { CoreDb };
export type VaultOwner = {
  readonly ownerScope: 'workspace' | 'user' | 'server';
  readonly workspaceId?: string | null | undefined;
  readonly userId?: string | null | undefined;
};
export type VaultOrigin = { scope: VaultOwner['ownerScope']; id: string; generation: number };
const server: VaultOrigin = { scope: 'server', id: 'server', generation: 1 };

/** Workspace publication selects a generation. Server and User storage have no generation switch. */
export function vaultOrigin(core: CoreDb, owner: VaultOwner): VaultOrigin {
  const scope = owner.ownerScope;
  if (scope === 'server') return { scope, id: 'server', generation: 1 };
  if (scope === 'user' && isEntityId('usr', owner.userId))
    return { scope, id: owner.userId, generation: 1 };
  if (scope === 'workspace' && isEntityId('ws', owner.workspaceId)) {
    const selected = readWorkspaceLifecycle(core.sqlite, owner.workspaceId);
    const registryStatus = selected
      ? readWorkspaceRegistryStatus(core, owner.workspaceId)
      : undefined;
    if (
      selected &&
      (registryStatus !== 'active' || selected.state !== 'active' || !selected.generation)
    )
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    return { scope, id: owner.workspaceId, generation: selected?.generation ?? 1 };
  }
  throw new ControlStoreWorkerError('precondition', 'not-committed');
}

export function tenantPath(core: CoreDb, origin: VaultOrigin) {
  const { scope, id, generation } = origin;
  return scope === 'user'
    ? userDbPath(core.dataRoot, id)
    : workspaceGenerationPath(join(core.dataRoot, 'workspaces', id), id, generation);
}

type Routing = {
  closed: (workspaceId: string) => boolean;
  unavailable: () => Error;
  inventory: (homes: number) => void;
};
const serving = new WeakMap<CoreDb, Routing>();
const repairExclusions = new WeakMap<CoreDb, ReadonlySet<string>>();

/** Reports whether a Workspace home is excluded from the active supply-repair pass. */
export function isVaultHomeExcluded(core: CoreDb, origin: VaultOrigin): boolean {
  return origin.scope === 'workspace' && Boolean(repairExclusions.get(core)?.has(origin.id));
}

/** Applies Boot's authority exclusions to every Vault read and write during one synchronous repair pass. */
function withVaultHomeExclusions<T>(
  core: CoreDb,
  excludedWorkspaceIds: readonly string[] | undefined,
  run: () => T
): T {
  if (!excludedWorkspaceIds?.length) return run();
  const previous = repairExclusions.get(core);
  const next = new Set(previous);
  for (const id of excludedWorkspaceIds) next.add(id);
  repairExclusions.set(core, next);
  try {
    return run();
  } finally {
    if (previous) repairExclusions.set(core, previous);
    else repairExclusions.delete(core);
  }
}

/** Database-internal boot seam. Yield between batches; never hold a read transaction. */
export async function warmVaultHomes(core: CoreDb, routing: Routing) {
  serving.set(core, routing);
  let start = performance.now();
  try {
    for (const home of vaultHomes(core)) {
      if (home.scope === 'server') continue;
      probe(core, home, () => true);
      if (performance.now() - start >= 4) {
        await setImmediate();
        start = performance.now();
      }
    }
  } catch (error) {
    serving.delete(core);
    throw error;
  }
  return () => serving.delete(core);
}

function unavailable(core: CoreDb) {
  return (
    serving.get(core)?.unavailable() ?? new ControlStoreWorkerError('precondition', 'not-committed')
  );
}

// Remember directories, not row existence. A vanished admitted file cannot turn
// an incomplete search into proof of absence. Registry retirement ends membership.
// Boot replaces core.sqlite on this CoreDb when switching to the serving handle.
const directories = new WeakMap<CoreDb, Set<string>>();
const admittedUsers = new WeakMap<CoreDb, Set<string>>();
function* vaultHomes(core: CoreDb): Generator<VaultOrigin> {
  yield server;
  let known = directories.get(core);
  if (!known) {
    known = new Set();
    directories.set(core, known);
  }
  for (const id of listChildDirectories(join(core.dataRoot, 'users')))
    if (isEntityId('usr', id)) known.add(id);
  for (const id of listWorkspaceDirectories(core.dataRoot)) if (isEntityId('ws', id)) known.add(id);
  let count = 0;
  for (const id of known) {
    if (id.startsWith('usr_')) {
      count++;
      yield { scope: 'user', id, generation: 1 };
      continue;
    }
    const selected = readWorkspaceLifecycle(core.sqlite, id);
    const registryStatus = selected ? readWorkspaceRegistryStatus(core, id) : undefined;
    if (selected?.state === 'deleted' || registryStatus === 'retired') known.delete(id);
    if (!selected || (registryStatus === 'active' && selected.state === 'active')) {
      if (selected && !selected.generation)
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      count++;
      yield { scope: 'workspace', id, generation: selected?.generation ?? 1 };
    }
  }
  serving.get(core)?.inventory(count);
}

type QueryRow = Record<string, unknown> & {
  owner_scope: VaultOwner['ownerScope'];
  workspace_id: string | null;
  user_id: string | null;
};
type Visit = (origin: VaultOrigin, read: (sql: string, id: string) => QueryRow | undefined) => void;
const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>();
function statement(sqlite: Database.Database, sql: string) {
  let prepared = statements.get(sqlite);
  if (!prepared) {
    prepared = new Map();
    statements.set(sqlite, prepared);
  }
  let query = prepared.get(sql);
  if (!query) {
    query = sqlite.prepare(sql);
    if (prepared.size >= 8) prepared.clear();
    prepared.set(sql, query);
  }
  return query;
}

function located(origin: VaultOrigin, row: Record<string, unknown>): QueryRow {
  return {
    ...row,
    owner_scope: origin.scope,
    workspace_id: origin.scope === 'workspace' ? origin.id : null,
    user_id: origin.scope === 'user' ? origin.id : null,
  };
}

function probe<T>(
  core: CoreDb,
  origin: VaultOrigin,
  read: (sqlite: Database.Database) => T
): T | null | undefined {
  if (origin.scope === 'server') return read(core.sqlite);
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id)) return undefined;
  if (isVaultHomeExcluded(core, origin)) return undefined;
  if (origin.scope === 'workspace' && serving.get(core)?.closed(origin.id)) return undefined;
  const path = tenantPath(core, origin);
  let sqlite: Database.Database | null | undefined;
  try {
    sqlite = vaultHomeReader(path, origin.scope, openSupportedScopeReadOnlySqlite);
  } catch {
    return undefined;
  }
  if (origin.scope === 'user') {
    // Identity creates the directory before first User publication. A missing
    // database there is empty only until this reader has seen a real home.
    let users = admittedUsers.get(core);
    if (!sqlite) return users?.has(origin.id) ? undefined : null;
    if (!users) {
      users = new Set();
      admittedUsers.set(core, users);
    }
    users.add(origin.id);
  }
  if (!sqlite) return undefined;
  try {
    return read(sqlite);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      /^SQLITE_(BUSY|LOCKED|IOERR|CANTOPEN)/.test(String(error.code))
    )
      return undefined;
    throw error;
  } finally {
    releaseVaultReader(path, sqlite);
  }
}

export function vaultRows(
  core: CoreDb,
  query:
    | string
    | {
        kind: 'repair-writers';
        unavailableWorkspaceIds: string[];
        excludedWorkspaceIds?: readonly string[];
        withinExclusions?: (rows: QueryRow[]) => void;
      },
  params: readonly string[] = [],
  only?: VaultOwner,
  visit?: Visit
): QueryRow[] {
  const run = () => {
    // Only Boot's writer discovery may report gaps. This query identifies work,
    // never authority: repair still requires unique grant and reference reads.
    const sql =
      typeof query === 'string'
        ? query
        : 'SELECT credential_writer_json AS writer FROM vault_references WHERE credential_writer_json IS NOT NULL';
    const excluded =
      typeof query !== 'string' && query.excludedWorkspaceIds?.length
        ? new Set(query.excludedWorkspaceIds)
        : undefined;
    const rows: QueryRow[] = [];
    for (const origin of only ? [vaultOrigin(core, only)] : vaultHomes(core)) {
      if (
        typeof query !== 'string' &&
        (isVaultHomeExcluded(core, origin) ||
          (excluded && origin.scope === 'workspace' && excluded.has(origin.id)))
      )
        continue;
      const found = probe(core, origin, (sqlite) => {
        visit?.(origin, (query, id) => {
          if (!sqlite.open) return undefined;
          const row = statement(sqlite, query).get(id) as Record<string, unknown> | undefined;
          return row && located(origin, row);
        });
        return statement(sqlite, sql).all(...params) as Record<string, unknown>[];
      });
      if (found === undefined) {
        if (typeof query === 'string' || origin.scope !== 'workspace') throw unavailable(core);
        query.unavailableWorkspaceIds.push(origin.id);
        continue;
      }
      if (found) for (const row of found) rows.push(located(origin, row));
    }
    if (typeof query !== 'string' && query.withinExclusions) query.withinExclusions(rows);
    return rows;
  };
  return typeof query !== 'string'
    ? withVaultHomeExclusions(core, query.excludedWorkspaceIds, run)
    : run();
}

type Route = {
  home: VaultOrigin;
  versions: WeakMap<Database.Database, number>;
};
const routes = new WeakMap<Database.Database, Map<string, Route>>();

/** An incomplete move can leave the hinted row intact. Recheck membership
 * and reader revisions even on a hit. Only the same query-only connection
 * can reuse its revision; the Core writer can also see its own mutations. */
function resolveHomeById(core: CoreDb, sql: string, id: string) {
  const key = `${sql}:${id}`;
  let hints = routes.get(core.sqlite);
  if (!hints) {
    hints = new Map();
    routes.set(core.sqlite, hints);
  }
  const prior = hints.get(key);
  const versions = prior?.versions ?? new WeakMap<Database.Database, number>();
  let skipped = false;
  let match: { home: VaultOrigin; value: QueryRow } | undefined;
  for (const home of vaultHomes(core)) {
    const value = probe(core, home, (sqlite) => {
      let version: number | undefined;
      if (isMainThread && home.scope !== 'server' && home.id !== prior?.home.id) {
        // Sample before the ID read so a concurrent commit cannot make an
        // earlier observation look current. Never remember a skipped probe.
        version = (statement(sqlite, 'PRAGMA data_version').get() as { data_version: number })
          .data_version;
        if (version !== undefined && versions.get(sqlite) === version) return null;
      }
      const row = statement(sqlite, sql).get(id) as Record<string, unknown> | undefined;
      if (!row && version !== undefined) versions.set(sqlite, version);
      return row ? located(home, row) : null;
    });
    if (value === undefined) skipped = true;
    if (value == null) continue;
    if (match || (prior && prior.home.scope !== 'server' && home.scope === 'server'))
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    match = { home, value };
  }
  // An unrelated unavailable home need not block a Main read. The Worker
  // must establish uniqueness before mutating a live copy, even on a hit.
  if (skipped && (!isMainThread || !match)) throw unavailable(core);
  if (match) {
    if (!prior && hints.size >= 4096) hints.delete(hints.keys().next().value!);
    hints.set(key, { home: match.home, versions });
    return match.value;
  }
  hints.delete(key);
  return undefined;
}

export function vaultRow(core: CoreDb, sql: string, id: string) {
  return resolveHomeById(core, sql, id);
}

export function orderVaultRows(rows: QueryRow[], key: string) {
  // An incomplete move can leave two owners for one ID in the selected homes.
  const seen = new Set<string>();
  for (const row of rows) {
    const id = String(row[key]);
    if (seen.has(id)) throw new ControlStoreWorkerError('precondition', 'not-committed');
    seen.add(id);
  }
  return rows.sort((a, b) => {
    const x = String(a.created_at),
      y = String(b.created_at);
    return x === y ? compareCodeUnits(String(a[key]), String(b[key])) : x < y ? -1 : 1;
  });
}

/** Warm the serving root before readiness. Report pressure without exposing tenant identities. */
export async function prepareVaultHomes(
  core: CoreDb,
  admission: { closed: (workspaceId: string) => boolean; unavailable: () => Error }
) {
  const poolSize = await sizeVaultReaderPool();
  let reason: string | undefined;
  try {
    const detach = await warmVaultHomes(core, {
      ...admission,
      inventory(homes) {
        if (homes <= poolSize) {
          reason = undefined;
          return;
        }
        if (!reason)
          console.warn(JSON.stringify({ event: 'openkit.vault.reader_overflow', homes, poolSize }));
        reason = `Vault inventory uses on-demand readers: homes=${homes}, poolSize=${poolSize}.`;
      },
    });
    return {
      get reason() {
        return reason;
      },
      close() {
        detach();
        closeVaultReaders(core.dataRoot);
      },
    };
  } catch (error) {
    closeVaultReaders(core.dataRoot);
    throw error;
  }
}
