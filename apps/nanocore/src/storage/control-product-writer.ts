import { isAbsolute, resolve, sep } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import type Database from 'better-sqlite3';

/** Current finite metadata/page defaults; exact work bodies use inline bytes or immutable Storage objects. */
export const CONTROL_PRODUCT_LIMITS = {
  metadataBytes: 64 * 1024,
  entries: 32,
  pageRows: 128,
  payloadBytes: 1024 * 1024,
  inlineBytes: 65_536,
  // File-backed canonical bodies are separate from bounded control envelopes.
  immutableBodyBytes: 32 * 1024 * 1024,
  bodyPreparationBytes: 64 * 1024 * 1024,
} as const;

/** Refuses direct main-thread use of native product writers without disabling unrelated legacy writable handles. */
export function assertControlProductWriter(sqlite: Database.Database): void {
  if (isMainThread || !sqlite.inTransaction || sqlite.readonly)
    throw new ControlProductPreconditionError();
}

/** A rejected tuple, including stale revision or missing native dependency; no caller-supplied diagnostics escape. */
export class ControlProductPreconditionError extends Error {
  constructor() {
    super('Control product transition precondition failed.');
  }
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

/** Typed receipt write/update/delete action executed strictly inside the database worker transaction (Ruling 2 & 11). */
export type ControlWriteReceiptAction =
  | {
      readonly kind: 'workspace-command-receipt';
      readonly workspaceId: string;
      readonly record: {
        readonly key: string;
        readonly command: string;
        readonly requestId: string;
        readonly scope: Readonly<Record<string, string | undefined>>;
        readonly inputHash: string;
        readonly response: {
          readonly kind: string;
          readonly id: string;
          readonly credentialRef?: unknown;
          readonly conversationMetadata?: unknown;
        };
        readonly createdAt: string;
        readonly expiresAt: string | null;
      };
    }
  | {
      readonly kind: 'workspace-lifecycle-receipts';
      readonly insert?: {
        readonly requestKey: string;
        readonly command: string;
        readonly requestId: string;
        readonly scopeJson: string;
        readonly inputHash: string;
        readonly responseId: string;
        readonly responseJson: string;
        readonly createdAt: string;
        readonly expiresAt: string | null;
      };
      readonly settleInventory?: {
        readonly requestKey: string;
        readonly inputHash: string;
        readonly requestId: string;
        readonly keepForRetirement: boolean;
      };
      readonly updateInventory?: {
        readonly responseJson: string;
        readonly requestKey: string;
        readonly inputHash: string;
        readonly requestId: string;
      };
    };
