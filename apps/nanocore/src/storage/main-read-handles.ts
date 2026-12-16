import { isAbsolute, resolve, sep } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { ControlProductPreconditionError } from './control-product-writer.js';

import type { CoreDb, UserDb, WorkspaceDb } from './db.js';

type BoundScope = CoreDb | WorkspaceDb | UserDb;
type ScopeLifetime = Readonly<{ path: string; generation: number }>;
let nextLifetimeGeneration = 0;
const scopeLifetimes = new WeakMap<
  object,
  {
    connection: BoundScope['sqlite'];
    scope: BoundScope['scope'];
    root: string;
    id: string | null;
    descriptor: ScopeLifetime;
  }
>();

/** Only storage/db may register a new handle, at construction. */
export function registerScopeLifetime<T extends BoundScope>(db: T): T {
  if (scopeLifetimes.has(db)) throw new Error('Duplicate scope lifetime.');
  scopeLifetimes.set(db, {
    connection: db.sqlite,
    scope: db.scope,
    root: db.dataRoot,
    id: db.scope === 'workspace' ? db.workspaceId : db.scope === 'user' ? db.userId : null,
    descriptor: Object.freeze({ path: db.sqlite.name, generation: ++nextLifetimeGeneration }),
  });
  return db;
}

/** A process-local handle lifetime is not a writer opening. Never grant a path from a structural copy. */
export function currentScopeLifetime(db: object, requireIdle = false): ScopeLifetime | undefined {
  const binding = scopeLifetimes.get(db);
  if (!binding) return undefined;
  // The Workspace ORM is lazy. Inspect only the issued identity fields, without running getters.
  if (
    binding.scope !== Object.getOwnPropertyDescriptor(db, 'scope')?.value ||
    binding.root !== Object.getOwnPropertyDescriptor(db, 'dataRoot')?.value ||
    (binding.scope === 'workspace' &&
      binding.id !== Object.getOwnPropertyDescriptor(db, 'workspaceId')?.value) ||
    (binding.scope === 'user' &&
      binding.id !== Object.getOwnPropertyDescriptor(db, 'userId')?.value) ||
    binding.connection !== Object.getOwnPropertyDescriptor(db, 'sqlite')?.value ||
    !binding.connection.open ||
    (requireIdle && binding.connection.inTransaction)
  )
    return undefined;
  return binding.descriptor;
}

/** Only finishCoreBoot in storage/db calls this to preserve the Core object while retiring its migration authority. */
export function adoptServingCoreReader(boot: CoreDb, serving: CoreDb): void {
  const writer = currentScopeLifetime(boot, true);
  const reader = currentScopeLifetime(serving, true);
  const binding = scopeLifetimes.get(serving);
  if (
    !writer ||
    !reader ||
    !binding ||
    boot.scope !== 'core' ||
    serving.scope !== 'core' ||
    boot.dataRoot !== serving.dataRoot ||
    writer.path !== reader.path ||
    boot.sqlite.readonly ||
    !serving.sqlite.readonly
  )
    throw new ControlProductPreconditionError();
  boot.sqlite.close();
  Object.assign(boot, serving);
  scopeLifetimes.delete(serving);
  scopeLifetimes.set(boot, binding);
}

/** Main-owned physical readers must release before the matching native writer's final close. */
const ownedMainReadHandles = new Map<
  Database.Database,
  { path: string; cached: boolean; failure?: { error: unknown } }
>();
const pendingMainReadAcquisitions = new Set<{ path: string }>();
const mainReadHandleWaiters = new Set<() => void>();

/** Wakes existing close owners after a real acquisition, release or close failure. */
function wakeMainReadHandleWaiters(): void {
  const waiters = [...mainReadHandleWaiters];
  mainReadHandleWaiters.clear();
  for (const wake of waiters) wake();
}

/** Accounts for an accepted native initialization before its future Main reader exists. */
export function reserveMainScopeReadAcquisition(path: string): () => void {
  if (!isMainThread) return () => {};
  const acquisition = { path: resolve(path) };
  pendingMainReadAcquisitions.add(acquisition);
  return () => {
    if (pendingMainReadAcquisitions.delete(acquisition)) wakeMainReadHandleWaiters();
  };
}

/** Preserves the owned raw connection while joining its actual close, including raw SQLite callers. */
export function ownMainScopeReadHandle(sqlite: Database.Database): Database.Database {
  if (!isMainThread || ownedMainReadHandles.has(sqlite)) return sqlite;
  if (!sqlite.readonly) throw new ControlProductPreconditionError();
  const main = (sqlite.pragma('database_list') as { name: string; file: unknown }[]).find(
    (database) => database.name === 'main'
  );
  if (typeof main?.file !== 'string' || !isAbsolute(main.file))
    throw new ControlProductPreconditionError();
  const entry = { path: resolve(main.file), cached: false } as {
    path: string;
    cached: boolean;
    failure?: { error: unknown };
  };
  const close = sqlite.close.bind(sqlite);
  ownedMainReadHandles.set(sqlite, entry);
  sqlite.close = () => {
    try {
      return close();
    } catch (error) {
      entry.failure = { error };
      throw error;
    } finally {
      if (!sqlite.open) ownedMainReadHandles.delete(sqlite);
      wakeMainReadHandleWaiters();
    }
  };
  return sqlite;
}

/** Joins caller-owned reader releases; lifecycle owners separately release their existing idle cache. */
export async function drainMainScopeReadHandles(
  paths: readonly string[],
  wait = true
): Promise<void> {
  const selected = new Set(paths.map((path) => resolve(path)));
  for (;;) {
    const pending = [...ownedMainReadHandles.values()].filter((entry) => selected.has(entry.path));
    const failed = pending.find((entry) => entry.failure !== undefined);
    if (failed) throw failed.failure!.error;
    const acquiring = [...pendingMainReadAcquisitions].some((entry) => selected.has(entry.path));
    if (!acquiring && pending.every((entry) => entry.cached)) return;
    if (!wait) throw new ControlProductPreconditionError();
    await new Promise<void>((resolve) => mainReadHandleWaiters.add(resolve));
  }
}

interface RegisteredWorkspaceProductReader {
  readonly owner: unknown;
  readonly identity: string;
  readonly reader: { readonly sqlite: Database.Database; close(): void };
}

const workspaceProductReaders = new Map<string, RegisteredWorkspaceProductReader>();
let productReaderResetHook: ((selected?: string) => void) | undefined;

/** Returns the cached Workspace product reader entry for `resolvedPath`, if any. */
export function getRegisteredWorkspaceProductReader(
  resolvedPath: string
): RegisteredWorkspaceProductReader | undefined {
  return workspaceProductReaders.get(resolvedPath);
}

/** Registers a cached Workspace product reader and marks its Main handle cached. */
export function registerWorkspaceProductReader(
  resolvedPath: string,
  entry: RegisteredWorkspaceProductReader
): void {
  workspaceProductReaders.set(resolvedPath, entry);
  const owned = ownedMainReadHandles.get(entry.reader.sqlite);
  if (owned) owned.cached = true;
}

/** Binds the single lifecycle-projection reset hook to existing product-reader eviction boundaries. */
export function bindWorkspaceProductReaderResetHook(hook: (selected?: string) => void): void {
  if (productReaderResetHook && productReaderResetHook !== hook)
    throw new Error('Control-store product reader reset hook already has an owner.');
  productReaderResetHook = hook;
}

/** True when Main already holds a retained Workspace product reader or caller-owned scope reader on `path`. */
export function hasActiveWorkspaceMainReadHandle(path: string): boolean {
  if (!isMainThread) return false;
  const resolved = resolve(path);
  if (workspaceProductReaders.has(resolved)) return true;
  for (const [sqlite, entry] of ownedMainReadHandles) {
    if (sqlite.open && entry.path === resolved) return true;
  }
  return false;
}

/** Releases retained readers before their database or containing root is closed or replaced. */
export function closeWorkspaceProductReadHandles(root?: string): void {
  const selected = root === undefined ? undefined : resolve(root);
  productReaderResetHook?.(selected);
  for (const [path, { reader }] of workspaceProductReaders) {
    if (selected !== undefined && path !== selected && !path.startsWith(`${selected}${sep}`))
      continue;
    if (reader.sqlite.open) reader.close();
    workspaceProductReaders.delete(path);
  }
}
