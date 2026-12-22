import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { withAppPublication } from './app-database.js';
import { ControlStoreBusyError, configureOwnedSqlite, controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  type PreparedStorageReadRequest,
  type PreparedStorageWriteRequest,
  prepareRegisteredStorageRequest,
  type SerializedStorageError,
  type StorageOperationRegistry,
  type StorageReadContext,
  type StorageScope,
  type StorageWriteIdempotency,
  serializeStorageError,
} from './core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  type MonotonicMs,
} from './core-write-time.js';
import {
  coreDbPath,
  lightAppDbPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import { assertCurrentServerOwnerSchema, assertSupportedNativeLedger } from './migrate.js';
import {
  createUserDatabase,
  nanoHostDatabaseState,
  recordUserDatabase,
  userDatabaseState,
} from './user-database.js';

/**
 * The single generic off-Main storage wire envelope (CLEAN-BASE-1222 one shape).
 *
 * Only 4 structural kinds exist (`open`, `close`, `write`, `read`) — zero per-domain message kinds
 * and zero domain imports in Database. Every serving `open`, `write`, and `read` binds the
 * owner-derived canonical file under `dataRoot` and (for versioned `workspace` stores) its active
 * monotonic generation (CR-STORAGE-INV-1222 #1).
 */
export type StorageWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'open';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'close';
      readonly dbKey: string;
      readonly checkpoint?: boolean | undefined;
      /** Optional authoritative next generation announced atomically in worker queue order on cutover. */
      readonly nextGeneration?: number | null | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'write';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation?: number | undefined;
      readonly op: string;
      readonly payload: unknown;
      readonly idempotency?: StorageWriteIdempotency | undefined;
      readonly deadlineAtMs?: number | undefined;
      readonly originBudgetMs?: number | undefined;
    }
  | {
      readonly id: number;
      readonly kind: 'read';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation?: number | undefined;
      readonly op: string;
      readonly payload: unknown;
      readonly deadlineAtMs?: number | undefined;
      readonly originBudgetMs?: number | undefined;
    };

export type StorageWorkerReply =
  | {
      readonly id: number;
      readonly ok: true;
      readonly value: unknown;
      readonly replayed?: boolean | undefined;
      /** Turns whose event stream grew in the committed write. */
      readonly grownTurnStreams?: readonly string[] | undefined;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: SerializedStorageError;
    };

export interface WireStorageWorkerOptions {
  /** Canonical installation DATA_ROOT this worker is bound to (CR-STORAGE-INV-1222 #1). */
  readonly dataRoot?: string | undefined;
}

interface OpenDbEntry {
  readonly dbKey: string;
  readonly resolvedPath: string;
  readonly canonicalPath: string;
  readonly scope: StorageScope;
  readonly subjectId: string;
  readonly generation: number | undefined;
  readonly fileIdentity: string;
  readonly sqlite: Database.Database;
}

interface CoreSelectionReader {
  readonly canonicalPath: string;
  readonly fileIdentity: string;
  readonly sqlite: Database.Database;
}

const SAFE_SCOPE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function readPhysicalIdentity(canonicalPath: string): string {
  const stats = statSync(canonicalPath);
  return `${stats.dev}:${stats.ino}`;
}

function canonicalizeExistingPath(resolvedPath: string): {
  readonly canonicalPath: string;
  readonly fileIdentity: string;
} {
  const canonicalPath = realpathSync(resolvedPath);
  return { canonicalPath, fileIdentity: readPhysicalIdentity(canonicalPath) };
}

function isPathInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const rel = relative(canonicalRoot, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

function parseWorkerDeadline(
  deadlineAtMs: number | undefined,
  originBudgetMs: number | undefined
): AbsoluteMonotonicDeadline | undefined {
  if (deadlineAtMs === undefined) return undefined;
  if (!Number.isFinite(deadlineAtMs)) {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }
  return Object.freeze({
    deadlineMs: deadlineAtMs as MonotonicMs,
    originBudgetMs:
      typeof originBudgetMs === 'number' && Number.isFinite(originBudgetMs) && originBudgetMs >= 0
        ? originBudgetMs
        : 0,
  });
}

/**
 * Derives the sole permitted on-disk file path and subject identity from `(dataRoot, scope, dbKey, generation)`.
 * Never trusts an arbitrary caller path or generation counter on unversioned stores (CR-STORAGE-INV-1222 #1).
 */
function resolveOwnedTargetPath(
  dataRoot: string,
  dbKey: string,
  dbPath: string,
  scope: StorageScope,
  generation: number | undefined
): {
  readonly subjectId: string;
  readonly expectedPath: string;
  readonly normalizedGeneration: number | undefined;
} {
  if (!dbKey || !dbPath || dbPath === ':memory:') {
    throw new ControlStoreWorkerError('invalid-request', 'not-committed');
  }

  let subjectId: string;
  let expectedPath: string;
  let normalizedGeneration: number | undefined;

  switch (scope) {
    case 'workspace': {
      if (!dbKey.startsWith('workspace:')) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = dbKey.slice('workspace:'.length);
      if (!SAFE_SCOPE_ID.test(subjectId)) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      if (generation === undefined || !Number.isSafeInteger(generation) || generation < 1) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      normalizedGeneration = generation;
      expectedPath = resolve(
        workspaceGenerationPath(join(dataRoot, 'workspaces', subjectId), subjectId, generation)
      );
      break;
    }
    case 'core': {
      if (dbKey !== 'core' || generation !== undefined) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = 'core';
      expectedPath = resolve(coreDbPath(dataRoot));
      break;
    }
    case 'user': {
      if (!dbKey.startsWith('user:') || generation !== undefined) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = dbKey.slice('user:'.length);
      if (!SAFE_SCOPE_ID.test(subjectId)) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      expectedPath = resolve(userDbPath(dataRoot, subjectId));
      break;
    }
    case 'nanohost': {
      if (dbKey !== 'nanohost' || generation !== undefined) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = 'nanohost';
      expectedPath = resolve(serverStoragePath(dataRoot, 'nanohost'));
      break;
    }
    case 'app': {
      const match = /^app:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128})$/.exec(dbKey);
      if (!match || generation !== undefined) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = `${match[1]}:${match[2]}`;
      expectedPath = resolve(lightAppDbPath(dataRoot, match[1]!, match[2]!));
      break;
    }
  }

  if (resolve(dbPath) !== expectedPath) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  return { subjectId, expectedPath, normalizedGeneration };
}

function migrationScopeFor(scope: StorageScope) {
  return scope === 'nanohost' ? ('extensions/nanohost' as const) : scope;
}

/**
 * Non-mutating read-only disk admission run BEFORE opening any writable SQLite connection
 * (A-STO-19, A-STO-20, A-STO-24, CR-STORAGE-INV-1222 #1).
 *
 * Refuses corrupt files, predecessor `schema_migrations` ledgers, unsupported Drizzle journal
 * identities, mismatched baseline hashes, or wrong Workspace file identity without modifying
 * the file or creating WAL/SHM sidecars.
 */
function admitExistingFileReadOnly(
  canonicalPath: string,
  scope: StorageScope,
  subjectId: string
): void {
  if (statSync(canonicalPath).size === 0) {
    throw new ControlStoreWorkerError('not-open', 'not-committed');
  }
  const inspect = new Database(canonicalPath, {
    fileMustExist: true,
    readonly: true,
    timeout: 5,
  });
  try {
    inspect.pragma('query_only = ON');
    // Force SQLite header + schema page verification before touching journal metadata.
    inspect.prepare(`SELECT name FROM sqlite_master LIMIT 1`).get();
    if (scope === 'nanohost') {
      const integrity = inspect.pragma('integrity_check', { simple: true });
      if (String(integrity).toLowerCase() !== 'ok') {
        throw new ControlStoreWorkerError('integrity', 'not-committed');
      }
      try {
        assertCurrentServerOwnerSchema(inspect, 'nanohost', () => new Database(':memory:'));
      } catch (error) {
        throw new ControlStoreWorkerError(
          'owner-unsupported',
          'not-committed',
          undefined,
          undefined,
          null,
          { cause: error }
        );
      }
    } else {
      assertSupportedNativeLedger(inspect, migrationScopeFor(scope));
    }

    if (scope === 'workspace') {
      const hasWorkspacesTable =
        inspect
          .prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'control_workspaces'`
          )
          .get() !== undefined;
      if (hasWorkspacesTable) {
        const anyRow = inspect.prepare(`SELECT id FROM control_workspaces LIMIT 1`).get() as
          | { readonly id: string }
          | undefined;
        if (anyRow) {
          const matchingRow = inspect
            .prepare(`SELECT 1 FROM control_workspaces WHERE id = ? LIMIT 1`)
            .get(subjectId);
          if (!matchingRow) {
            throw new ControlStoreWorkerError('owner-unsupported', 'not-committed');
          }
        }
      }
    }
  } finally {
    if (inspect.open) inspect.close();
  }
}

/**
 * Wires the single generic off-Main SQLite worker loop onto `port` using the sealed operation
 * `registry` assembled by the Entry worker composition module and bound to `options.dataRoot`.
 */
export function wireStorageWorker(
  port: MessagePort,
  registry: StorageOperationRegistry,
  options: WireStorageWorkerOptions = {}
): void {
  const configuredRoot = options.dataRoot ? resolve(options.dataRoot) : null;
  const openDbs = new Map<string, OpenDbEntry>();
  /**
   * Persistent per-`dbKey` generation tracking that survives handle close:
   * - `explicitSelectionByKey`: exact generation announced atomically via `close(..., { nextGeneration })`.
   * - `highestGenerationByKey`: monotonic floor preventing reopening a retired lower generation even
   *   when no `core.sqlite` exists on disk.
   */
  const explicitSelectionByKey = new Map<string, number | null>();
  const highestGenerationByKey = new Map<string, number>();
  let coreReader: CoreSelectionReader | undefined;

  const closeCoreSelectionReader = (): void => {
    if (!coreReader) return;
    const reader = coreReader;
    coreReader = undefined;
    if (reader.sqlite.open) {
      try {
        reader.sqlite.close();
      } catch {
        // Ignore already-closed reader.
      }
    }
  };

  const getCanonicalRoot = (): string => {
    if (!configuredRoot) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    try {
      return realpathSync(configuredRoot);
    } catch (error) {
      throw new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
        cause: error,
      });
    }
  };

  /**
   * Queries authoritative active Workspace selection off-Main from `<dataRoot>/server/db/core.sqlite`
   * when `core.sqlite` and its `workspace_registry` table exist.
   */
  const readAuthoritativeWorkspaceSelection = (
    workspaceId: string
  ): { readonly state: string; readonly generation: number | null } | undefined => {
    if (!configuredRoot) return undefined;
    const coreOpen = openDbs.get('core');
    if (coreOpen?.sqlite.open) {
      const hasTable =
        coreOpen.sqlite
          .prepare(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_registry'`
          )
          .get() !== undefined;
      if (!hasTable) return undefined;
      const row = coreOpen.sqlite
        .prepare(
          `SELECT lifecycle_state AS state, active_db_generation AS generation
           FROM workspace_registry
           WHERE workspace_id = ?`
        )
        .get(workspaceId) as { state: string; generation: number | null } | undefined;
      return row ?? { state: 'missing', generation: null };
    }

    const corePath = resolve(coreDbPath(configuredRoot));
    if (!existsSync(corePath)) {
      closeCoreSelectionReader();
      return undefined;
    }
    const { canonicalPath, fileIdentity } = canonicalizeExistingPath(corePath);
    if (
      !coreReader ||
      !coreReader.sqlite.open ||
      coreReader.canonicalPath !== canonicalPath ||
      coreReader.fileIdentity !== fileIdentity
    ) {
      closeCoreSelectionReader();
      const sqlite = new Database(canonicalPath, {
        fileMustExist: true,
        readonly: true,
        timeout: 5,
      });
      try {
        sqlite.pragma('query_only = ON');
      } catch (error) {
        sqlite.close();
        throw error;
      }
      coreReader = { canonicalPath, fileIdentity, sqlite };
    }

    const hasTable =
      coreReader.sqlite
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_registry'`)
        .get() !== undefined;
    if (!hasTable) return undefined;
    const row = coreReader.sqlite
      .prepare(
        `SELECT lifecycle_state AS state, active_db_generation AS generation
         FROM workspace_registry
         WHERE workspace_id = ?`
      )
      .get(workspaceId) as { state: string; generation: number | null } | undefined;
    return row ?? { state: 'missing', generation: null };
  };

  const closeEntry = (dbKey: string, checkpoint = true, nextGeneration?: number | null): void => {
    if (nextGeneration !== undefined) {
      if (
        nextGeneration !== null &&
        (!Number.isSafeInteger(nextGeneration) || nextGeneration < 1)
      ) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      explicitSelectionByKey.set(dbKey, nextGeneration);
      if (nextGeneration !== null) {
        const prev = highestGenerationByKey.get(dbKey) ?? 0;
        if (nextGeneration > prev) highestGenerationByKey.set(dbKey, nextGeneration);
      }
    }

    if (dbKey === '*') {
      closeCoreSelectionReader();
      let firstError: unknown;
      for (const key of [...openDbs.keys()]) {
        try {
          closeEntry(key, checkpoint);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
      return;
    }

    if (dbKey === 'core') {
      closeCoreSelectionReader();
    }

    const existing = openDbs.get(dbKey);
    if (!existing) return;
    openDbs.delete(dbKey);
    if (!existing.sqlite.open) return;
    controlStoreFor(existing.sqlite).closeClean({ requireCleanAtRest: checkpoint });
  };

  const assertNoPhysicalAlias = (dbKey: string, canonicalPath: string): void => {
    for (const other of openDbs.values()) {
      if (other.dbKey !== dbKey && other.sqlite.open && other.canonicalPath === canonicalPath) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
    }
  };

  /** An archiving or archived Workspace stays readable on its selected generation; only an active one accepts writes. */
  const admittedStates = {
    read: new Set(['active', 'archiving', 'archived']),
    write: new Set(['active']),
  } as const satisfies Record<'read' | 'write', ReadonlySet<string>>;

  /**
   * Enforces authoritative selection for BOTH cold and cached handles before use
   * (CR-STORAGE-INV-1222 #1, A1). Missing Core DB, missing `workspace_registry`, deleted/inactive
   * Workspace, or mismatched generation all fail closed — never silently retargeting or treating
   * absence of selection as permission.
   */
  const assertWorkspaceSelectionCurrent = (
    dbKey: string,
    workspaceId: string,
    requestedGeneration: number,
    access: 'read' | 'write'
  ): void => {
    const authoritative = readAuthoritativeWorkspaceSelection(workspaceId);
    if (
      authoritative === undefined ||
      !admittedStates[access].has(authoritative.state) ||
      authoritative.generation === null ||
      authoritative.generation !== requestedGeneration
    ) {
      const cached = openDbs.get(dbKey);
      if (cached && cached.generation !== authoritative?.generation) {
        try {
          closeEntry(dbKey, false);
        } catch {
          openDbs.delete(dbKey);
        }
      }
      if (authoritative !== undefined) {
        explicitSelectionByKey.set(dbKey, authoritative.generation);
        if (authoritative.generation !== null) {
          const prev = highestGenerationByKey.get(dbKey) ?? 0;
          if (authoritative.generation > prev) {
            highestGenerationByKey.set(dbKey, authoritative.generation);
          }
        }
      }
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    if (explicitSelectionByKey.has(dbKey)) {
      const explicit = explicitSelectionByKey.get(dbKey);
      if (explicit !== null && explicit !== undefined && explicit > authoritative.generation) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
    }
    const floor = highestGenerationByKey.get(dbKey);
    if (floor !== undefined && requestedGeneration < floor) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    explicitSelectionByKey.set(dbKey, authoritative.generation);
    if (floor === undefined || authoritative.generation > floor) {
      highestGenerationByKey.set(dbKey, authoritative.generation);
    }
  };

  /** Creates a person's database on first use, and refuses one that Core knows and that is gone. */
  const admitUserDatabase = (userId: string): void => {
    const corePath = coreDbPath(configuredRoot!);
    if (!existsSync(corePath)) return;
    const core = ensureOpen('core', corePath, 'core', undefined, 'write').sqlite;
    const state = userDatabaseState(core, configuredRoot!, userId);
    if (state === 'present') recordUserDatabase(core, userId);
    else if (state === 'lost' || !createUserDatabase(core, configuredRoot!, userId))
      throw new ControlStoreWorkerError('not-open', 'not-committed');
  };

  /** Refuses a cold NanoHost extension open when the extension store is absent, emptied, or lost. */
  const admitNanoHostDatabase = (): void => {
    const corePath = coreDbPath(configuredRoot!);
    if (!existsSync(corePath)) return;
    const core = ensureOpen('core', corePath, 'core', undefined, 'read').sqlite;
    if (nanoHostDatabaseState(core, configuredRoot!) !== 'present') {
      throw new ControlStoreWorkerError('not-open', 'not-committed');
    }
  };

  const ensureOpen = (
    dbKey: string,
    dbPath: string,
    scope: StorageScope,
    generation: number | undefined,
    access: 'read' | 'write'
  ): OpenDbEntry => {
    const canonicalRoot = getCanonicalRoot();
    const { subjectId, expectedPath, normalizedGeneration } = resolveOwnedTargetPath(
      configuredRoot!,
      dbKey,
      dbPath,
      scope,
      generation
    );

    if (scope === 'workspace') {
      assertWorkspaceSelectionCurrent(dbKey, subjectId, normalizedGeneration!, access);
    }

    const existing = openDbs.get(dbKey);
    if (existing && existing.sqlite.open) {
      if (
        existing.scope !== scope ||
        existing.generation !== normalizedGeneration ||
        existing.resolvedPath !== expectedPath
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      let current: { readonly canonicalPath: string; readonly fileIdentity: string };
      try {
        current = canonicalizeExistingPath(expectedPath);
      } catch (error) {
        throw new ControlStoreWorkerError(
          'precondition',
          'not-committed',
          undefined,
          undefined,
          null,
          {
            cause: error,
          }
        );
      }
      if (
        !isPathInsideRoot(canonicalRoot, current.canonicalPath) ||
        current.canonicalPath !== existing.canonicalPath ||
        current.fileIdentity !== existing.fileIdentity
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      // An emptied file is a lost database. Its open connection would still accept writes, and
      // nothing could read them after it closes.
      if (statSync(current.canonicalPath).size === 0) {
        throw new ControlStoreWorkerError('not-open', 'not-committed');
      }
      return existing;
    }

    if (existing && !existing.sqlite.open) {
      openDbs.delete(dbKey);
    }

    if (scope === 'user') admitUserDatabase(subjectId);
    if (scope === 'nanohost') admitNanoHostDatabase();

    let existingPhysical: { readonly canonicalPath: string; readonly fileIdentity: string };
    try {
      existingPhysical = canonicalizeExistingPath(expectedPath);
    } catch (error) {
      throw new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
        cause: error,
      });
    }
    if (!isPathInsideRoot(canonicalRoot, existingPhysical.canonicalPath)) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    assertNoPhysicalAlias(dbKey, existingPhysical.canonicalPath);

    // Non-mutating read-only disk admission BEFORE any writable open or WAL configuration.
    admitExistingFileReadOnly(existingPhysical.canonicalPath, scope, subjectId);

    if (scope === 'core') {
      closeCoreSelectionReader();
    }

    const sqlite = new Database(existingPhysical.canonicalPath, { fileMustExist: true });
    try {
      // Re-verify physical file identity after writable open to close symlink/rename TOCTOU.
      const reopenedPhysical = canonicalizeExistingPath(expectedPath);
      if (
        reopenedPhysical.canonicalPath !== existingPhysical.canonicalPath ||
        reopenedPhysical.fileIdentity !== existingPhysical.fileIdentity
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      assertNoPhysicalAlias(dbKey, reopenedPhysical.canonicalPath);

      configureOwnedSqlite(sqlite);
      const journalMode = String(sqlite.pragma('journal_mode', { simple: true })).toLowerCase();
      const synchronous = Number(sqlite.pragma('synchronous', { simple: true }));
      if (journalMode !== 'wal' || synchronous !== 2) {
        throw new ControlStoreWorkerError('integrity', 'not-committed');
      }
      controlStoreFor(sqlite);

      const entry: OpenDbEntry = {
        dbKey,
        resolvedPath: expectedPath,
        canonicalPath: reopenedPhysical.canonicalPath,
        scope,
        subjectId,
        generation: normalizedGeneration,
        fileIdentity: reopenedPhysical.fileIdentity,
        sqlite,
      };
      openDbs.set(dbKey, entry);
      if (scope === 'workspace') {
        const prev = highestGenerationByKey.get(dbKey) ?? 0;
        if (normalizedGeneration! > prev) {
          highestGenerationByKey.set(dbKey, normalizedGeneration!);
        }
      }
      return entry;
    } catch (error) {
      if (sqlite.open) sqlite.close();
      throw error;
    }
  };

  /** Opens the active database of one Workspace, or returns null when it has none. */
  const openActiveWorkspace = (
    workspaceId: string,
    access: 'read' | 'write'
  ): OpenDbEntry | null => {
    const generation = readAuthoritativeWorkspaceSelection(workspaceId)?.generation;
    if (generation === undefined || generation === null) return null;
    const root = join(configuredRoot!, 'workspaces', workspaceId);
    const path = workspaceGenerationPath(root, workspaceId, generation);
    return ensureOpen(`workspace:${workspaceId}`, path, 'workspace', generation, access);
  };

  type OtherView = Pick<StorageReadContext, 'workspaceTx' | 'coreTx' | 'ownerTx'>;

  /**
   * Runs an operation inside one view of the other database that it reads, if it reads one.
   *
   * An app operation sees the Workspace that owns the app. That Workspace must admit the same kind of
   * access, so nothing reaches the app of a deleted one, and nothing writes to the app of an archived
   * one. A Workspace operation that declares `readsCore` sees the Core database, and a Core operation
   * that declares `readsOwnerOf` sees the database of the Workspace or person that its input names.
   */
  const withOtherView = <T>(
    target: { readonly scope: StorageScope; readonly dbKey: string },
    { entry, payload }: PreparedStorageWriteRequest | PreparedStorageReadRequest,
    run: (view: OtherView) => T
  ): T => {
    const owner = entry.readsOwnerOf?.(payload) ?? null;
    if (target.scope !== 'app' && !entry.readsCore && !owner) return run({});
    if (!configuredRoot) throw new ControlStoreWorkerError('not-open', 'not-committed');
    let other: OpenDbEntry | null;
    let field: keyof OtherView;
    if (target.scope === 'app') {
      field = 'workspaceTx';
      other = openActiveWorkspace(target.dbKey.split(':')[1] ?? '', entry.kind);
      if (!other) throw new ControlStoreWorkerError('not-open', 'not-committed');
    } else if (owner) {
      field = 'ownerTx';
      other =
        owner.scope === 'workspace'
          ? openActiveWorkspace(owner.workspaceId, 'read')
          : ensureOpen(
              `user:${owner.userId}`,
              userDbPath(configuredRoot, owner.userId),
              'user',
              undefined,
              'read'
            );
      if (!other) return run({});
    } else {
      field = 'coreTx';
      other = ensureOpen('core', coreDbPath(configuredRoot), 'core', undefined, 'read');
    }
    let done: { readonly value: T } | undefined;
    try {
      controlStoreFor(other.sqlite).read((tx) => {
        done = { value: run({ [field]: tx }) };
        return null;
      });
    } catch (error) {
      // After the operation finished, a failure to end the view changes nothing about it.
      if (!done) throw error;
    }
    return done!.value;
  };

  /**
   * Delivers a post-commit reply separately from execution so any reply serialization or port
   * failure AFTER durable commit reports typed `commit: 'unknown'` and NEVER remaps to a
   * pre-commit refusal (CR-STORAGE-INV-1222 #6).
   */
  const postCommittedReply = (reply: Extract<StorageWorkerReply, { ok: true }>): void => {
    try {
      port.postMessage(reply);
    } catch {
      try {
        port.postMessage({
          id: reply.id,
          ok: false,
          error: {
            kind: 'ControlStoreWorkerError',
            code: 'commit-unknown',
            commit: 'unknown',
            message: 'Control database writer operation failed.',
            diagnostic: { check: 'reply-delivery', stage: 'post-commit' },
          },
        } satisfies StorageWorkerReply);
      } catch {
        port.close();
      }
    }
  };

  const postReadReply = (reply: Extract<StorageWorkerReply, { ok: true }>): void => {
    try {
      port.postMessage(reply);
    } catch {
      try {
        port.postMessage({
          id: reply.id,
          ok: false,
          error: {
            kind: 'ControlStoreWorkerError',
            code: 'unavailable',
            commit: 'not-committed',
            message: 'Control database writer operation failed.',
            diagnostic: { check: 'reply-delivery', stage: 'read-reply' },
          },
        } satisfies StorageWorkerReply);
      } catch {
        port.close();
      }
    }
  };

  port.on('message', (message: StorageWorkerRequest) => {
    const { id } = message;
    const operation =
      message.kind === 'write' || message.kind === 'read' ? message.op : message.kind;
    let stage = 'validate';
    try {
      switch (message.kind) {
        case 'open': {
          stage = 'open';
          ensureOpen(message.dbKey, message.dbPath, message.scope, message.generation, 'read');
          postReadReply({ id, ok: true, value: undefined });
          return;
        }
        case 'close': {
          stage = 'close';
          closeEntry(message.dbKey, message.checkpoint !== false, message.nextGeneration);
          postReadReply({ id, ok: true, value: undefined });
          return;
        }
        case 'write': {
          const deadline = parseWorkerDeadline(message.deadlineAtMs, message.originBudgetMs);
          if (deadline && !hasRemainingTime(deadline)) {
            throw new ControlStoreBusyError();
          }
          // Invariant 2: validate registry entry, mode, family, payload, subject, and receipt BEFORE open.
          const prepared = prepareRegisteredStorageRequest(
            registry,
            'write',
            message.op,
            message.scope,
            message.dbKey,
            message.payload,
            message.idempotency
          );
          stage = 'open';
          const result = withOtherView(message, prepared, (view) => {
            const execute = (sqlite: Database.Database, appStage?: string) => {
              stage = 'execute';
              return executeRegisteredStorageWrite(
                registry,
                sqlite,
                message.dbKey,
                message.scope,
                message.generation,
                message.op,
                message.payload,
                message.idempotency,
                {
                  ...(deadline ? { deadline } : {}),
                  ...(configuredRoot ? { dataRoot: configuredRoot } : {}),
                  ...view,
                  appStage,
                },
                prepared
              );
            };
            const existing = () => {
              const entry = ensureOpen(
                message.dbKey,
                message.dbPath,
                message.scope,
                message.generation,
                'write'
              );
              try {
                return execute(entry.sqlite);
              } finally {
                if (!entry.sqlite.open && openDbs.get(entry.dbKey) === entry)
                  openDbs.delete(entry.dbKey);
              }
            };
            if (!prepared.entry.createsApp) return existing();
            const { expectedPath, subjectId } = resolveOwnedTargetPath(
              configuredRoot!,
              message.dbKey,
              message.dbPath,
              message.scope,
              message.generation
            );
            if (openDbs.has(message.dbKey)) return existing();
            return withAppPublication(expectedPath, subjectId.split(':')[1]!, existing, execute);
          });
          // Execution has durably committed: separate post-commit reply delivery from execution catch.
          postCommittedReply({
            id,
            ok: true,
            value: result.value,
            replayed: result.replayed,
            grownTurnStreams: result.grownTurnStreams,
          });
          return;
        }
        case 'read': {
          const deadline = parseWorkerDeadline(message.deadlineAtMs, message.originBudgetMs);
          if (deadline && !hasRemainingTime(deadline)) {
            throw new ControlStoreBusyError();
          }
          // Invariant 2: validate registry entry, mode, family, payload, and subject BEFORE open.
          const prepared = prepareRegisteredStorageRequest(
            registry,
            'read',
            message.op,
            message.scope,
            message.dbKey,
            message.payload
          );
          stage = 'open';
          const entry = ensureOpen(
            message.dbKey,
            message.dbPath,
            message.scope,
            message.generation,
            'read'
          );
          stage = 'execute';
          let value: unknown;
          try {
            value = withOtherView(entry, prepared, (view) =>
              executeRegisteredStorageRead(
                registry,
                entry.sqlite,
                entry.dbKey,
                entry.scope,
                entry.generation,
                message.op,
                message.payload,
                {
                  ...(deadline ? { deadline } : {}),
                  ...(configuredRoot ? { dataRoot: configuredRoot } : {}),
                  ...view,
                },
                prepared
              )
            );
          } finally {
            if (!entry.sqlite.open && openDbs.get(entry.dbKey) === entry) {
              openDbs.delete(entry.dbKey);
            }
          }
          postReadReply({ id, ok: true, value });
          return;
        }
      }
    } catch (error) {
      port.postMessage({
        id,
        ok: false,
        error: serializeStorageError(error, operation, { stage }),
      } satisfies StorageWorkerReply);
    }
  });

  port.on('close', () => {
    closeCoreSelectionReader();
    for (const key of [...openDbs.keys()]) {
      try {
        closeEntry(key, false);
      } catch {
        openDbs.delete(key);
      }
    }
  });
}
