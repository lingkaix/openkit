import type { CoreDb, UserDb, WorkspaceDb } from './db.js';

type BoundScope = CoreDb | WorkspaceDb | UserDb;
type ScopeLifetime = Readonly<{ path: string; generation: number }>;
let nextLifetimeGeneration = 0;
const scopeLifetimes = new WeakMap<
  BoundScope,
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
export function currentScopeLifetime(
  db: BoundScope,
  requireIdle = false
): ScopeLifetime | undefined {
  const binding = scopeLifetimes.get(db);
  if (
    !binding ||
    binding.scope !== db.scope ||
    binding.root !== db.dataRoot ||
    (db.scope === 'workspace' && binding.id !== db.workspaceId) ||
    (db.scope === 'user' && binding.id !== db.userId) ||
    binding.connection !== db.sqlite ||
    !binding.connection.open ||
    (requireIdle && binding.connection.inTransaction)
  )
    return undefined;
  return binding.descriptor;
}
