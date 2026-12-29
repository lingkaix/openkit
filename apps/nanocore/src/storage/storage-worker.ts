import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { BootConfigError } from '../config/mode.js';
import { withAppPublication } from '../generative-kernel/app-database.js';
import type { ColdDatabase } from './cold-databases.js';
import {
  ControlStoreBusyError,
  configureOwnedSqlite,
  controlStoreFor,
  type StorageReadTx,
} from './control-store.js';
import { controlStoreDriverFailure } from './control-store-config.js';
import {
  ControlStoreWorkerError,
  WORKSPACE_SELECTION_CHANGED,
} from './control-store-worker-error.js';
import {
  executeRegisteredStorageRead,
  executeRegisteredStorageWrite,
  executeRunnerIdempotencyReceiptDelete,
  type PreparedStorageReadRequest,
  type PreparedStorageWriteRequest,
  prepareRegisteredStorageRequest,
  type SerializedStorageError,
  type StorageOperationRegistry,
  type StorageReadContext,
  type StorageScope,
  serializeStorageError,
  workspaceIdOf,
} from './core-write-operation-table.js';
import {
  type AbsoluteMonotonicDeadline,
  hasRemainingTime,
  type MonotonicMs,
  remainingTimeMs,
} from './core-write-time.js';
import type { ControlWorkerFailureCode } from './core-write-types.js';
import type { WorkspaceLifecycleProjectionEntry } from './db.js';
import {
  coreDbPath,
  lightAppDbPath,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import {
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  assertSupportedNativeLedger,
  StoppedSqliteInspectionUnavailableError,
  withStoppedSqliteInspection,
} from './migrate.js';
import { pruneExpiredReceiptsInTx, pruneExpiredWorkGrantsInTx } from './receipt-pruning.js';
import {
  createServerKnowledgeDatabase,
  createUserDatabase,
  nanoHostDatabaseState,
  recordServerKnowledgeDatabase,
  recordUserDatabase,
  serverKnowledgeDatabaseState,
  userDatabaseState,
} from './user-database.js';

/** Diagnostic check token emitted when a non-Workspace database is temporarily held closed. */
export type DatabaseHeldCheck = 'database-held';

const DATABASE_HELD_CHECK: DatabaseHeldCheck = 'database-held';

/**
 * The single generic off-Main storage wire envelope (CLEAN-BASE-1222 one shape).
 *
 * Only structural kinds exist (`open`, `checkpoint`, `close`, `hold`, `release`, `freeze`, `thaw`, `write`, `read`) — zero
 * per-domain message kinds and zero domain imports in Database. Every serving `open`, `write`, and `read` binds the
 * owner-derived canonical file under `dataRoot` and (for a Workspace and its Light Apps) the active
 * generation of that Workspace (CR-STORAGE-INV-1222 #1).
 */
export type StorageWorkerRequest =
  | {
      readonly id: number;
      readonly kind: 'open' | 'checkpoint';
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
    }
  /** Closes one non-Workspace database clean and keeps every direct or indirect open refused until `release`. */
  | { readonly id: number; readonly kind: 'hold'; readonly dbKey: string }
  /** Ends one non-Workspace database hold behind every earlier call. */
  | { readonly id: number; readonly kind: 'release'; readonly dbKey: string }
  /**
   * Freezes a Workspace in steps, so that the work of others runs between them. `close` closes its open
   * databases clean, opens none of them again before `thaw`, and answers with the generation that Core
   * selects. A cold database is one that an earlier process left with a WAL; its step closes it clean.
   * `hold` ends the steps: only then may Core decide about the frozen Workspace (`whileFrozen`).
   * `restore-closing` and `restore-held` replay active freeze state onto a newly spawned worker without opening Core.
   */
  | {
      readonly id: number;
      readonly kind: 'freeze';
      readonly workspaceId: string;
      readonly step: 'close' | 'hold' | 'restore-closing' | 'restore-held' | ColdDatabase;
    }
  /** The answer proves that every earlier call has ended. */
  | { readonly id: number; readonly kind: 'thaw'; readonly workspaceId: string }
  | {
      readonly id: number;
      readonly kind: 'write';
      readonly dbKey: string;
      readonly dbPath: string;
      readonly scope: StorageScope;
      readonly generation?: number | undefined;
      readonly op: string;
      readonly payload: unknown;
      readonly replayOnly?: true | undefined;
      readonly coreMode?: 'local' | 'server' | undefined;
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
      readonly coreMode?: 'local' | 'server' | undefined;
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
      readonly pendingRequest?: boolean | undefined;
      /** Authoritative Core `workspace_registry` snapshot to feed Main's lifecycle projection (D4). */
      readonly lifecycleProjections?: readonly WorkspaceLifecycleProjectionEntry[] | undefined;
      /** Evicts Main's lifecycle projection when a committed Workspace write could not refresh it (D4). */
      readonly invalidateLifecycleProjection?: true | undefined;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: SerializedStorageError;
      /** Evicts Main's lifecycle projection when a committed Workspace reply failed delivery (D4). */
      readonly invalidateLifecycleProjection?: true | undefined;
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

const SAFE_SCOPE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isHoldableDbKey(dbKey: string): boolean {
  if (dbKey === 'core' || dbKey === 'nanohost' || dbKey === 'server-knowledge') return true;
  return dbKey.startsWith('user:') && SAFE_SCOPE_ID.test(dbKey.slice('user:'.length));
}

function databaseHeldError(dbKey: string): ControlStoreWorkerError {
  return new ControlStoreWorkerError('frozen', 'not-committed', undefined, undefined, null, {
    diagnostic: { check: DATABASE_HELD_CHECK, stage: dbKey },
  });
}

function isTemporaryHoldError(error: unknown): boolean {
  return (
    error instanceof ControlStoreWorkerError &&
    error.code === 'frozen' &&
    error.commit === 'not-committed'
  );
}

function readPhysicalIdentity(canonicalPath: string): string {
  const stats = statSync(canonicalPath);
  return `${stats.dev}:${stats.ino}`;
}

function canonicalizeExistingPath(
  resolvedPath: string,
  canonicalRoot: string,
  configuredRoot: string
): {
  readonly canonicalPath: string;
  readonly fileIdentity: string;
} {
  // D1: refuse nonregular database files, including in-root symlinks, at admission.
  const metadata = lstatSync(resolvedPath);
  if (!metadata.isFile()) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  const canonicalPath = realpathSync(resolvedPath);
  const expectedCanonical = join(
    canonicalRoot,
    relative(resolve(configuredRoot), resolve(resolvedPath))
  );
  if (canonicalPath !== expectedCanonical) {
    throw new ControlStoreWorkerError('precondition', 'not-committed');
  }
  return { canonicalPath, fileIdentity: `${metadata.dev}:${metadata.ino}` };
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
    case 'server-knowledge': {
      if (dbKey !== 'server-knowledge' || generation !== undefined) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      subjectId = 'server-knowledge';
      expectedPath = resolve(serverStoragePath(dataRoot, 'server-knowledge'));
      break;
    }
    case 'app': {
      const match = /^app:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128})$/.exec(dbKey);
      if (
        !match ||
        generation === undefined ||
        !Number.isSafeInteger(generation) ||
        generation < 1
      ) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      normalizedGeneration = generation;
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

/**
 * Closed internal `StorageErrorDiagnostic.check` tokens emitted ONLY when `storage-worker.ts`
 * proves a local database fault at a Workspace or User target file boundary (after shared Core
 * selection / registry admission has succeeded). Never stamped for Core reads/writes, shared
 * worker failures, cancellation, transient busy/no-space, or unknown/catch-all errors.
 */
export const SCOPED_TARGET_DB_FAULT_CHECK = {
  workspace: 'scoped-workspace-db-fault',
  user: 'scoped-user-db-fault',
} as const;

export type ScopedTargetDbFaultScope = keyof typeof SCOPED_TARGET_DB_FAULT_CHECK;
export type ScopedTargetDbFaultCheck =
  (typeof SCOPED_TARGET_DB_FAULT_CHECK)[ScopedTargetDbFaultScope];

const SCOPED_BOOT_CONFIG_WORKER_CODES = new Set<ControlWorkerFailureCode>([
  'migration_missing',
  'migration_failed',
  'migration_unsupported_core',
  'migration_unsupported_user',
  'migration_unsupported_workspace',
  'migration_unsupported_app',
]);

function scopedTargetDbFaultCheck(scope: StorageScope): ScopedTargetDbFaultCheck | undefined {
  if (scope === 'workspace') return SCOPED_TARGET_DB_FAULT_CHECK.workspace;
  if (scope === 'user') return SCOPED_TARGET_DB_FAULT_CHECK.user;
  return undefined;
}

/**
 * Re-throws `error`, attaching a closed target-scope `diagnostic.check` ONLY for proved local
 * Workspace/User SQLite corruption (`SQLITE_CORRUPT`/`NOTADB`/`FORMAT`) or open-stage ledger
 * `BootConfigError`. Leaves all Core, transient, capacity, unknown driver, and unexpected errors
 * unattributed so callers fail closed on shared/unknown faults (A-FLT-64/65/66/68).
 */
function rethrowWithLocalTargetDbAttribution(
  error: unknown,
  scope: StorageScope,
  stage: 'open' | 'execute'
): never {
  const scopedCheck = scopedTargetDbFaultCheck(scope);
  if (!scopedCheck || error instanceof ControlStoreWorkerError) {
    throw error;
  }
  if (stage === 'open' && error instanceof BootConfigError) {
    const code: ControlWorkerFailureCode = SCOPED_BOOT_CONFIG_WORKER_CODES.has(
      error.code as ControlWorkerFailureCode
    )
      ? (error.code as ControlWorkerFailureCode)
      : 'migration_failed';
    throw new ControlStoreWorkerError(code, 'not-committed', undefined, undefined, null, {
      cause: error,
      diagnostic: { check: scopedCheck, stage: 'open' },
    });
  }
  const driverCode = controlStoreDriverFailure(error);
  if (typeof driverCode === 'string' && /^SQLITE_(CORRUPT|NOTADB|FORMAT)(_|$)/.test(driverCode)) {
    throw new ControlStoreWorkerError('integrity', 'not-committed', undefined, undefined, null, {
      cause: error,
      diagnostic: { check: scopedCheck, stage },
    });
  }
  throw error;
}

function migrationScopeFor(scope: StorageScope) {
  if (scope === 'nanohost') return 'extensions/nanohost' as const;
  if (scope === 'server-knowledge') return 'services/server-knowledge' as const;
  return scope;
}

/**
 * Non-mutating read-only disk admission run BEFORE opening any writable SQLite connection
 * (A-STO-19, A-STO-20, A-STO-24, CR-STORAGE-INV-1222 #1).
 *
 * Refuses corrupt files, predecessor `schema_migrations` ledgers, unsupported Drizzle journal
 * identities, mismatched baseline hashes, or wrong Workspace file identity without modifying
 * the file or creating WAL/SHM sidecars.
 */
function remainingDeadlineTimeoutMs(
  deadline: AbsoluteMonotonicDeadline | undefined,
  maxWaitMs: number
): number {
  if (!deadline) return maxWaitMs;
  const remaining = Math.floor(remainingTimeMs(deadline));
  if (remaining <= 0) {
    throw new ControlStoreBusyError();
  }
  return Math.max(1, Math.min(maxWaitMs, remaining));
}

function admitExistingFileReadOnly(
  canonicalPath: string,
  scope: StorageScope,
  subjectId: string,
  deadline?: AbsoluteMonotonicDeadline,
  dataRoot?: string | null
): void {
  const scopedCheck = scopedTargetDbFaultCheck(scope);
  if (statSync(canonicalPath).size === 0) {
    throw new ControlStoreWorkerError(
      'not-open',
      'not-committed',
      undefined,
      undefined,
      null,
      scopedCheck ? { diagnostic: { check: scopedCheck, stage: 'open' } } : undefined
    );
  }
  const timeoutMs = remainingDeadlineTimeoutMs(deadline, 5);
  try {
    withStoppedSqliteInspection(
      canonicalPath,
      (inspect) => {
        // Force SQLite header + schema page verification before touching journal metadata.
        inspect.prepare(`SELECT name FROM sqlite_master LIMIT 1`).get();
        if (scope === 'core') {
          try {
            assertCurrentCoreSchema(inspect, () => new Database(':memory:'));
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
        } else if (scope === 'nanohost' || scope === 'server-knowledge') {
          const integrity = inspect.pragma('integrity_check', { simple: true });
          if (String(integrity).toLowerCase() !== 'ok') {
            throw new ControlStoreWorkerError('integrity', 'not-committed');
          }
          try {
            assertCurrentServerOwnerSchema(inspect, scope, () => new Database(':memory:'));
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
                throw new ControlStoreWorkerError(
                  'owner-unsupported',
                  'not-committed',
                  undefined,
                  undefined,
                  null,
                  scopedCheck ? { diagnostic: { check: scopedCheck, stage: 'open' } } : undefined
                );
              }
            }
          }
        }
      },
      { timeoutMs, ...(dataRoot ? { dataRoot } : {}) }
    );
  } catch (error) {
    if (error instanceof StoppedSqliteInspectionUnavailableError && error.reason === 'nonregular') {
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
    if (deadline && !hasRemainingTime(deadline)) {
      throw new ControlStoreBusyError({ cause: error });
    }
    rethrowWithLocalTargetDbAttribution(error, scope, 'open');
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
   * The physical file that this worker last opened or published for each database and generation.
   * It outlives a close (such as a backup hold or freeze) so a replaced file is never admitted later.
   */
  const knownFiles = new Map<
    string,
    {
      readonly resolvedPath: string;
      readonly generation: number | undefined;
      readonly fileIdentity: string;
    }
  >();
  /** Workspaces whose databases stay closed until `thaw`, and whether their freeze is complete. */
  const frozen = new Map<string, 'closing' | 'held'>();
  /** Non-Workspace databases held closed until `release`, blocking direct, indirect, and prune opens. */
  const heldDbs = new Set<string>();
  /** Deduplicates yielding continuation prune passes per open writable database (S3 §4.5 #3). */
  const pendingPruneDbKeys = new Set<string>();

  const hasActiveWorkspaceLegalHoldInTx = (tx: StorageReadTx, workspaceId: string): boolean => {
    const hasEvidenceTable =
      tx.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'evidence_bundles'`) !==
      undefined;
    if (
      hasEvidenceTable &&
      tx.get(
        `SELECT 1 FROM evidence_bundles WHERE workspace_id = ? AND retention_class = 'legal-hold' LIMIT 1`,
        workspaceId
      ) !== undefined
    ) {
      return true;
    }
    const hasQuarantineTable =
      tx.get(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_quarantine_records'`
      ) !== undefined;
    if (hasQuarantineTable) {
      const qRows = tx.all<{ readonly payloadJson: string }>(
        `SELECT payload_json AS payloadJson FROM workspace_quarantine_records WHERE workspace_id = ?`,
        workspaceId
      );
      for (const row of qRows) {
        try {
          const parsed = JSON.parse(row.payloadJson) as { readonly retentionClass?: unknown };
          if (parsed.retentionClass === 'legal-hold') return true;
        } catch {
          // Fail closed: damaged quarantine proof blocks physical deletion.
          return true;
        }
      }
    }
    return false;
  };

  const runBoundedPruneBatch = (entry: OpenDbEntry): void => {
    if (!entry.sqlite.open || openDbs.get(entry.dbKey) !== entry) return;
    if (heldDbs.has(entry.dbKey)) return;
    if (entry.scope === 'workspace') {
      if (frozen.has(entry.subjectId) || heldDbs.has('core')) return;
      if (readWorkspaceSelection(entry.subjectId)?.state !== 'active') return;
    }
    if (
      entry.sqlite
        .prepare(
          `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_requests'`
        )
        .get() === undefined
    ) {
      return;
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let hasMore = false;
    try {
      hasMore = controlStoreFor(entry.sqlite).write((tx) => {
        const hasActiveLegalHold =
          entry.scope === 'workspace'
            ? hasActiveWorkspaceLegalHoldInTx(tx, entry.subjectId)
            : false;
        const receiptPass = pruneExpiredReceiptsInTx(tx, {
          scope: entry.scope,
          nowIso,
          legalHold: hasActiveLegalHold,
          executePrivateDelete: (deleteNowIso, keys) =>
            executeRunnerIdempotencyReceiptDelete(tx, deleteNowIso, keys).changes,
        });
        let grantHasMore = false;
        if (
          (entry.scope === 'workspace' || entry.scope === 'user') &&
          tx.get(
            `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scoped_policy_grants'`
          ) !== undefined
        ) {
          const grantPass = pruneExpiredWorkGrantsInTx(tx, {
            nowMs,
            auditEventId: allocateEntityId('aud'),
            legalHold: hasActiveLegalHold,
          });
          grantHasMore = grantPass.hasMoreEligible;
        }
        return receiptPass.hasMoreEligible || grantHasMore;
      });
    } catch {
      // Contention or damaged proof rolls the batch back and leaves ineligible rows untouched.
      return;
    }
    if (hasMore) {
      scheduleBoundedPrunePass(entry);
    }
  };

  const scheduleBoundedPrunePass = (entry: OpenDbEntry): void => {
    if (pendingPruneDbKeys.has(entry.dbKey)) return;
    pendingPruneDbKeys.add(entry.dbKey);
    setImmediate(() => {
      pendingPruneDbKeys.delete(entry.dbKey);
      const current = openDbs.get(entry.dbKey);
      if (current === entry && current.sqlite.open) {
        runBoundedPruneBatch(current);
      }
    });
  };

  const recordKnownFile = (
    dbKey: string,
    resolvedPath: string,
    generation: number | undefined,
    fileIdentity: string
  ): void => {
    knownFiles.set(dbKey, { resolvedPath, generation, fileIdentity });
  };

  const refuseReplacedFile = (
    dbKey: string,
    generation: number | undefined,
    fileIdentity: string
  ): void => {
    const known = knownFiles.get(dbKey);
    if (known && known.generation === generation && known.fileIdentity !== fileIdentity) {
      throw new ControlStoreWorkerError('replaced', 'not-committed');
    }
  };

  const verifyKnownFile = (dbKey: string): void => {
    const known = knownFiles.get(dbKey);
    if (!known) return;
    if (!existsSync(known.resolvedPath)) {
      throw new ControlStoreWorkerError('replaced', 'not-committed');
    }
    refuseReplacedFile(dbKey, known.generation, readPhysicalIdentity(known.resolvedPath));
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

  /** Reads the selection of a Workspace from Core. Undefined means that this root has no Core database. */
  const readWorkspaceSelection = (
    workspaceId: string,
    deadline?: AbsoluteMonotonicDeadline
  ): { readonly state: string; readonly generation: number | null } | undefined => {
    if (heldDbs.has('core')) throw databaseHeldError('core');
    if (!configuredRoot || !existsSync(coreDbPath(configuredRoot))) return undefined;
    const core = ensureOpen(
      'core',
      coreDbPath(configuredRoot),
      'core',
      undefined,
      'read',
      deadline
    ).sqlite;
    const row = core
      .prepare(
        `SELECT lifecycle_state AS state, active_db_generation AS generation
         FROM workspace_registry
         WHERE workspace_id = ?`
      )
      .get(workspaceId) as { state: string; generation: number | null } | undefined;
    return row ?? { state: 'missing', generation: null };
  };

  const closeEntry = (dbKey: string, checkpoint = true): void => {
    if (dbKey === '*') {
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

  /**
   * An archiving or archived Workspace stays readable. Only an active one accepts writes, except that
   * an archiving one accepts writes ending its open work and a schema migration may finish at unlock.
   */
  const admittedStates = {
    read: new Set(['active', 'archiving', 'archived']),
    write: new Set(['active']),
    drain: new Set(['active', 'archiving']),
  } as const satisfies Record<string, ReadonlySet<string>>;
  type Access = keyof typeof admittedStates;

  const accessOf = (
    entry: PreparedStorageWriteRequest['entry'] | PreparedStorageReadRequest['entry']
  ): Access => {
    if (entry.kind === 'read') return 'read';
    return entry.whileArchiving ? 'drain' : 'write';
  };

  /**
   * Decides from Core, for each use, whether a target names the selected database of its Workspace.
   * A missing Core database, Workspace or selection refuses, and so does another generation.
   */
  const assertWorkspaceSelected = (
    dbKey: string,
    workspaceId: string,
    generation: number,
    access: Access,
    deadline?: AbsoluteMonotonicDeadline
  ): void => {
    const selection = readWorkspaceSelection(workspaceId, deadline);
    if (
      selection &&
      admittedStates[access].has(selection.state) &&
      selection.generation === generation
    )
      return;
    const cached = openDbs.get(dbKey);
    if (cached && cached.generation !== selection?.generation) {
      try {
        closeEntry(dbKey, false);
      } catch {
        openDbs.delete(dbKey);
      }
    }
    // Without the Core database or its record of the Workspace, nothing shows that the selection changed.
    const isKnown = selection !== undefined && selection.state !== 'missing';
    throw new ControlStoreWorkerError('precondition', 'not-committed', undefined, undefined, null, {
      diagnostic: isKnown ? { check: WORKSPACE_SELECTION_CHANGED } : undefined,
    });
  };

  /**
   * Closes the open databases of one Workspace clean and returns the generation that Core selects.
   * Outside an active restore (`restoring`), it verifies every known database of that generation
   * first and closes nothing if one was replaced or moved away: the open connection is the only
   * way to the original file.
   */
  const freezeWorkspace = (workspaceId: string): number | null => {
    if (!SAFE_SCOPE_ID.test(workspaceId)) {
      throw new ControlStoreWorkerError('invalid-request', 'not-committed');
    }
    const selection = readWorkspaceSelection(workspaceId);
    const generation = selection?.generation ?? null;
    if (selection?.state !== 'restoring') {
      for (const [key, known] of knownFiles) {
        if (workspaceIdOf(key) === workspaceId && known.generation === generation) {
          if (!existsSync(known.resolvedPath)) {
            throw new ControlStoreWorkerError('replaced', 'not-committed');
          }
          refuseReplacedFile(key, known.generation, readPhysicalIdentity(known.resolvedPath));
        }
      }
    }
    frozen.set(workspaceId, 'closing');
    for (const key of [...openDbs.keys()]) {
      if (workspaceIdOf(key) === workspaceId) closeEntry(key);
    }
    return generation;
  };

  /**
   * Moves what an earlier process committed from the WAL into the file. The state of the Workspace does
   * not matter here: nobody gets the content, and whoever froze the Workspace needs whole files.
   */
  const closeColdDatabase = (workspaceId: string, cold: ColdDatabase): void => {
    const root = getCanonicalRoot();
    const [dbKey, path, expectedPath, scope] =
      cold.appId === undefined
        ? ([
            `workspace:${workspaceId}`,
            workspaceGenerationPath(
              join(root, 'workspaces', workspaceId),
              workspaceId,
              cold.generation
            ),
            resolve(
              workspaceGenerationPath(
                join(configuredRoot!, 'workspaces', workspaceId),
                workspaceId,
                cold.generation
              )
            ),
            'workspace',
          ] as const)
        : ([
            `app:${workspaceId}:${cold.appId}`,
            lightAppDbPath(root, workspaceId, cold.appId),
            resolve(lightAppDbPath(configuredRoot!, workspaceId, cold.appId)),
            'app',
          ] as const);
    const { canonicalPath, fileIdentity } = canonicalizeExistingPath(path, root, root);
    if (!isPathInsideRoot(root, canonicalPath))
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    assertNoPhysicalAlias(dbKey, canonicalPath);
    const selection = readWorkspaceSelection(workspaceId);
    const coldGeneration =
      cold.appId === undefined ? cold.generation : (selection?.generation ?? undefined);
    const tracksSelected =
      selection?.state !== 'restoring' &&
      coldGeneration !== undefined &&
      coldGeneration === selection?.generation;
    if (tracksSelected) refuseReplacedFile(dbKey, coldGeneration, fileIdentity);
    admitExistingFileReadOnly(canonicalPath, scope, workspaceId);
    const sqlite = new Database(canonicalPath, { fileMustExist: true });
    try {
      configureOwnedSqlite(sqlite);
      controlStoreFor(sqlite).closeClean();
    } finally {
      if (sqlite.open) sqlite.close();
    }
    if (tracksSelected) recordKnownFile(dbKey, expectedPath, coldGeneration, fileIdentity);
  };

  /** Creates a person's database on first use, and refuses one that Core knows and that is gone. */
  const admitUserDatabase = (userId: string, deadline?: AbsoluteMonotonicDeadline): void => {
    if (heldDbs.has('core')) throw databaseHeldError('core');
    const corePath = coreDbPath(configuredRoot!);
    if (!existsSync(corePath)) return;
    const core = ensureOpen('core', corePath, 'core', undefined, 'write', deadline).sqlite;
    const state = userDatabaseState(core, configuredRoot!, userId);
    if (state === 'present') recordUserDatabase(core, userId);
    else if (state === 'lost' || !createUserDatabase(core, configuredRoot!, userId))
      throw new ControlStoreWorkerError('not-open', 'not-committed');
  };

  /** Refuses a cold NanoHost extension open when the extension store is absent, emptied, or lost. */
  const admitNanoHostDatabase = (deadline?: AbsoluteMonotonicDeadline): void => {
    if (heldDbs.has('core')) throw databaseHeldError('core');
    const corePath = coreDbPath(configuredRoot!);
    if (!existsSync(corePath)) return;
    const core = ensureOpen('core', corePath, 'core', undefined, 'read', deadline).sqlite;
    if (nanoHostDatabaseState(core, configuredRoot!) !== 'present') {
      throw new ControlStoreWorkerError('not-open', 'not-committed');
    }
  };

  /**
   * Creates the Server Knowledge store atomically on first write, leaves it absent on read when
   * never created (so audit.server-list creates nothing), and refuses with integrity when lost.
   */
  const admitServerKnowledgeDatabase = (
    access: Access,
    deadline?: AbsoluteMonotonicDeadline
  ): void => {
    if (heldDbs.has('core')) throw databaseHeldError('core');
    const corePath = coreDbPath(configuredRoot!);
    if (!existsSync(corePath)) return;
    const core = ensureOpen(
      'core',
      corePath,
      'core',
      undefined,
      access === 'read' ? 'read' : 'write',
      deadline
    ).sqlite;
    const state = serverKnowledgeDatabaseState(core, configuredRoot!);
    if (state === 'present') {
      recordServerKnowledgeDatabase(core);
      return;
    }
    if (state === 'lost') {
      throw new ControlStoreWorkerError('integrity', 'not-committed');
    }
    if (access === 'read') {
      throw new ControlStoreWorkerError('not-open', 'not-committed');
    }
    createServerKnowledgeDatabase(core, configuredRoot!);
  };

  const ensureOpen = (
    dbKey: string,
    dbPath: string,
    scope: StorageScope,
    generation: number | undefined,
    access: Access,
    deadline?: AbsoluteMonotonicDeadline
  ): OpenDbEntry => {
    const canonicalRoot = getCanonicalRoot();
    const { subjectId, expectedPath, normalizedGeneration } = resolveOwnedTargetPath(
      configuredRoot!,
      dbKey,
      dbPath,
      scope,
      generation
    );

    if (heldDbs.has(dbKey)) {
      throw databaseHeldError(dbKey);
    }

    const workspaceId = workspaceIdOf(dbKey);
    if (workspaceId !== null) {
      if (frozen.has(workspaceId)) throw new ControlStoreWorkerError('frozen', 'not-committed');
      assertWorkspaceSelected(dbKey, workspaceId, normalizedGeneration!, access, deadline);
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
        current = canonicalizeExistingPath(expectedPath, canonicalRoot, configuredRoot!);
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
        current.canonicalPath !== existing.canonicalPath
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      if (current.fileIdentity !== existing.fileIdentity) {
        throw new ControlStoreWorkerError('replaced', 'not-committed');
      }
      // An emptied file is a lost database. Its open connection would still accept writes, and
      // nothing could read them after it closes.
      const scopedCheck = scopedTargetDbFaultCheck(scope);
      if (statSync(current.canonicalPath).size === 0) {
        throw new ControlStoreWorkerError(
          scope === 'server-knowledge' ? 'integrity' : 'not-open',
          'not-committed',
          undefined,
          undefined,
          null,
          scopedCheck ? { diagnostic: { check: scopedCheck, stage: 'open' } } : undefined
        );
      }
      return existing;
    }

    if (existing && !existing.sqlite.open) {
      openDbs.delete(dbKey);
    }

    if (scope === 'user') admitUserDatabase(subjectId, deadline);
    if (scope === 'nanohost') admitNanoHostDatabase(deadline);
    if (scope === 'server-knowledge') admitServerKnowledgeDatabase(access, deadline);

    const scopedCheck = scopedTargetDbFaultCheck(scope);
    let existingPhysical: { readonly canonicalPath: string; readonly fileIdentity: string };
    try {
      existingPhysical = canonicalizeExistingPath(expectedPath, canonicalRoot, configuredRoot!);
    } catch (error) {
      if (error instanceof ControlStoreWorkerError) throw error;
      const fsCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
      const missingTarget = scopedCheck !== undefined && fsCode === 'ENOENT';
      if (missingTarget) {
        throw new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
          cause: error,
          diagnostic: { check: scopedCheck, stage: 'open' },
        });
      }
      throw new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
        cause: error,
      });
    }
    if (!isPathInsideRoot(canonicalRoot, existingPhysical.canonicalPath)) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    assertNoPhysicalAlias(dbKey, existingPhysical.canonicalPath);
    refuseReplacedFile(dbKey, normalizedGeneration, existingPhysical.fileIdentity);

    // Non-mutating read-only disk admission BEFORE any writable open or WAL configuration.
    admitExistingFileReadOnly(
      existingPhysical.canonicalPath,
      scope,
      subjectId,
      deadline,
      configuredRoot
    );

    const openTimeoutMs = remainingDeadlineTimeoutMs(deadline, 5000);
    let sqlite: Database.Database | undefined;
    try {
      sqlite = new Database(existingPhysical.canonicalPath, {
        fileMustExist: true,
        timeout: openTimeoutMs,
      });
      // Re-verify physical file identity after writable open to close symlink/rename TOCTOU.
      const reopenedPhysical = canonicalizeExistingPath(
        expectedPath,
        canonicalRoot,
        configuredRoot!
      );
      if (
        reopenedPhysical.canonicalPath !== existingPhysical.canonicalPath ||
        reopenedPhysical.fileIdentity !== existingPhysical.fileIdentity
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      assertNoPhysicalAlias(dbKey, reopenedPhysical.canonicalPath);

      configureOwnedSqlite(sqlite);
      if (deadline) {
        // Restore normal driver wait on the cached connection after bounded open succeeded.
        sqlite.pragma('busy_timeout = 5000');
      }
      const journalMode = String(sqlite.pragma('journal_mode', { simple: true })).toLowerCase();
      const synchronous = Number(sqlite.pragma('synchronous', { simple: true }));
      if (journalMode !== 'wal' || synchronous !== 2) {
        throw new ControlStoreWorkerError(
          'integrity',
          'not-committed',
          undefined,
          undefined,
          null,
          scopedCheck ? { diagnostic: { check: scopedCheck, stage: 'open' } } : undefined
        );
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
      recordKnownFile(dbKey, entry.resolvedPath, normalizedGeneration, entry.fileIdentity);
      if (access === 'write') {
        scheduleBoundedPrunePass(entry);
      }
      return entry;
    } catch (error) {
      if (sqlite?.open) sqlite.close();
      if (deadline && !hasRemainingTime(deadline)) {
        throw new ControlStoreBusyError({ cause: error });
      }
      rethrowWithLocalTargetDbAttribution(error, scope, 'open');
    }
  };

  /** Opens the active database of one Workspace, or returns null when it has none. */
  const openActiveWorkspace = (
    workspaceId: string,
    access: Access,
    deadline?: AbsoluteMonotonicDeadline
  ): OpenDbEntry | null => {
    if (frozen.has(workspaceId)) throw new ControlStoreWorkerError('frozen', 'not-committed');
    const generation = readWorkspaceSelection(workspaceId, deadline)?.generation;
    if (generation === undefined || generation === null) return null;
    const root = join(configuredRoot!, 'workspaces', workspaceId);
    const path = workspaceGenerationPath(root, workspaceId, generation);
    return ensureOpen(`workspace:${workspaceId}`, path, 'workspace', generation, access, deadline);
  };

  /**
   * Opens the active database of one held frozen Workspace temporarily for a single read view inside
   * a `whileFrozen` Core write, never caching it in `openDbs`. The caller MUST close it clean after
   * the read view ends so the held Workspace stays clean at rest.
   */
  const openHeldWorkspaceForRead = (
    workspaceId: string,
    deadline?: AbsoluteMonotonicDeadline
  ): Database.Database | null => {
    if (frozen.get(workspaceId) !== 'held') {
      throw new ControlStoreWorkerError('frozen', 'not-committed');
    }
    const selection = readWorkspaceSelection(workspaceId, deadline);
    if (!selection || selection.generation === null) return null;
    if (!admittedStates.read.has(selection.state)) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    const canonicalRoot = getCanonicalRoot();
    const dbKey = `workspace:${workspaceId}`;
    const root = join(configuredRoot!, 'workspaces', workspaceId);
    const dbPath = workspaceGenerationPath(root, workspaceId, selection.generation);
    const { subjectId, expectedPath } = resolveOwnedTargetPath(
      configuredRoot!,
      dbKey,
      dbPath,
      'workspace',
      selection.generation
    );
    let existingPhysical: { readonly canonicalPath: string; readonly fileIdentity: string };
    try {
      existingPhysical = canonicalizeExistingPath(expectedPath, canonicalRoot, configuredRoot!);
    } catch (error) {
      if (error instanceof ControlStoreWorkerError) throw error;
      throw new ControlStoreWorkerError('not-open', 'not-committed', undefined, undefined, null, {
        cause: error,
      });
    }
    if (!isPathInsideRoot(canonicalRoot, existingPhysical.canonicalPath)) {
      throw new ControlStoreWorkerError('precondition', 'not-committed');
    }
    assertNoPhysicalAlias(dbKey, existingPhysical.canonicalPath);
    refuseReplacedFile(dbKey, selection.generation, existingPhysical.fileIdentity);
    if (statSync(existingPhysical.canonicalPath).size === 0) {
      throw new ControlStoreWorkerError('not-open', 'not-committed');
    }
    admitExistingFileReadOnly(
      existingPhysical.canonicalPath,
      'workspace',
      subjectId,
      deadline,
      configuredRoot
    );

    const openTimeoutMs = remainingDeadlineTimeoutMs(deadline, 5000);
    const sqlite = new Database(existingPhysical.canonicalPath, {
      fileMustExist: true,
      timeout: openTimeoutMs,
    });
    try {
      const reopenedPhysical = canonicalizeExistingPath(
        expectedPath,
        canonicalRoot,
        configuredRoot!
      );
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
      recordKnownFile(dbKey, expectedPath, selection.generation, reopenedPhysical.fileIdentity);
      return sqlite;
    } catch (error) {
      if (sqlite.open) sqlite.close();
      if (deadline && !hasRemainingTime(deadline)) {
        throw new ControlStoreBusyError({ cause: error });
      }
      throw error;
    }
  };

  /** Opens the NanoHost store, or returns null when it was never created. A lost one is an error. */
  const openNanoHost = (deadline?: AbsoluteMonotonicDeadline): OpenDbEntry | null => {
    if (heldDbs.has('nanohost')) throw databaseHeldError('nanohost');
    if (heldDbs.has('core')) throw databaseHeldError('core');
    const core = ensureOpen(
      'core',
      coreDbPath(configuredRoot!),
      'core',
      undefined,
      'read',
      deadline
    ).sqlite;
    if (nanoHostDatabaseState(core, configuredRoot!) === 'never-created') return null;
    const path = serverStoragePath(configuredRoot!, 'nanohost');
    return ensureOpen('nanohost', path, 'nanohost', undefined, 'read', deadline);
  };

  type OtherView = Pick<
    StorageReadContext,
    'workspaceTx' | 'coreTx' | 'nanohostTx' | 'nanohostUnavailable' | 'ownerTx' | 'workspaceViews'
  > & {
    readonly includeSelfWorkspaceView?: string | undefined;
  };

  /**
   * Runs an operation inside one view of the other database that it reads, if it reads one.
   *
   * An app operation sees the Workspace that owns the app. That Workspace must admit the same kind of
   * access, so nothing reaches the app of a deleted one, and nothing writes to the app of an archived
   * one. A Workspace or NanoHost operation that declares `readsCore` sees the Core database, a
   * Core operation that declares `readsOwnerOf` sees the database that its input names, and a Core
   * or Workspace operation declaring `readsWorkspacesOf` sees every named active Workspace in
   * `workspaceViews` (deduplicated and ordered by Workspace ID, reusing the target's own read view
   * when coincident).
   */
  const withOtherView = <T>(
    target: {
      readonly scope: StorageScope;
      readonly dbKey: string;
      readonly generation?: number | undefined;
    },
    { entry, payload }: PreparedStorageWriteRequest | PreparedStorageReadRequest,
    run: (view: OtherView) => T,
    heldWorkspaceId?: string,
    deadline?: AbsoluteMonotonicDeadline
  ): T => {
    const owner = entry.readsOwnerOf?.(payload) ?? null;
    const requestedWorkspaces =
      entry.kind === 'write' ? (entry.readsWorkspacesOf?.(payload) ?? []) : [];
    const needsCoreView = Boolean(entry.readsCore && target.scope !== 'core');
    if (
      target.scope !== 'app' &&
      !needsCoreView &&
      !entry.readsNanoHost &&
      !owner &&
      requestedWorkspaces.length === 0
    )
      return run({});
    if (!configuredRoot) throw new ControlStoreWorkerError('not-open', 'not-committed');

    const requestedById = new Map<string, number | undefined>();
    for (const req of requestedWorkspaces) {
      if (!SAFE_SCOPE_ID.test(req.workspaceId)) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      if (
        req.expectedGeneration !== undefined &&
        (!Number.isSafeInteger(req.expectedGeneration) || req.expectedGeneration < 1)
      ) {
        throw new ControlStoreWorkerError('invalid-request', 'not-committed');
      }
      if (requestedById.has(req.workspaceId)) {
        const existing = requestedById.get(req.workspaceId);
        if (
          existing !== undefined &&
          req.expectedGeneration !== undefined &&
          existing !== req.expectedGeneration
        ) {
          throw new ControlStoreWorkerError('precondition', 'not-committed');
        }
        if (existing === undefined && req.expectedGeneration !== undefined) {
          requestedById.set(req.workspaceId, req.expectedGeneration);
        }
      } else {
        requestedById.set(req.workspaceId, req.expectedGeneration);
      }
    }

    const targetWorkspaceId =
      target.scope === 'workspace' ? target.dbKey.slice('workspace:'.length) : null;
    let includeSelfWorkspaceView: string | undefined;
    if (targetWorkspaceId !== null && requestedById.has(targetWorkspaceId)) {
      const expected = requestedById.get(targetWorkspaceId);
      if (expected !== undefined && expected !== target.generation) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      includeSelfWorkspaceView = targetWorkspaceId;
      requestedById.delete(targetWorkspaceId);
    }

    const distinctWorkspaceIds = [...requestedById.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    let nanohostSqlite: Database.Database | null = null;
    let nanohostUnavailable = false;
    if (entry.readsNanoHost) {
      if (entry.readsNanoHost === 'optional') {
        try {
          nanohostSqlite = openNanoHost(deadline)?.sqlite ?? null;
        } catch (error) {
          // A temporary database hold is not missing evidence; let CoreStorageClient wait for release.
          if (isTemporaryHoldError(error)) {
            throw error;
          }
          nanohostUnavailable = true;
        }
      } else {
        nanohostSqlite = openNanoHost(deadline)?.sqlite ?? null;
      }
    }
    const openedWorkspaces: { readonly workspaceId: string; readonly sqlite: Database.Database }[] =
      [];
    for (const wsId of distinctWorkspaceIds) {
      if (frozen.has(wsId)) {
        throw new ControlStoreWorkerError('frozen', 'not-committed');
      }
      const selection = readWorkspaceSelection(wsId, deadline);
      if (
        !selection ||
        selection.generation === null ||
        !admittedStates.read.has(selection.state)
      ) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const expected = requestedById.get(wsId);
      if (expected !== undefined && selection.generation !== expected) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      const wsEntry = openActiveWorkspace(wsId, 'read', deadline);
      if (!wsEntry || (expected !== undefined && wsEntry.generation !== expected)) {
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      }
      openedWorkspaces.push({ workspaceId: wsId, sqlite: wsEntry.sqlite });
    }
    const runWithWorkspaceViews = (baseView: OtherView): T => {
      if (openedWorkspaces.length === 0) {
        return run(
          includeSelfWorkspaceView !== undefined
            ? { ...baseView, includeSelfWorkspaceView }
            : baseView
        );
      }
      const views = new Map<string, StorageReadContext['tx']>();
      const nest = (index: number): T => {
        if (index >= openedWorkspaces.length) {
          return run({
            ...baseView,
            workspaceViews: views,
            ...(includeSelfWorkspaceView !== undefined ? { includeSelfWorkspaceView } : {}),
          });
        }
        const current = openedWorkspaces[index]!;
        let nested: { readonly value: T } | undefined;
        let innerError: { readonly error: unknown } | undefined;
        try {
          controlStoreFor(current.sqlite).read((wsTx) => {
            views.set(current.workspaceId, wsTx);
            try {
              nested = { value: nest(index + 1) };
            } catch (error) {
              innerError = { error };
            }
            return null;
          });
        } catch (error) {
          // After the operation finished, a failure to end the view changes nothing about it.
          if (!innerError && !nested) throw error;
        }
        if (innerError) throw innerError.error;
        return nested!.value;
      };
      return nest(0);
    };
    const runWithOptionalNanoHost = (baseView: OtherView): T => {
      if (!nanohostSqlite) {
        return runWithWorkspaceViews(
          nanohostUnavailable ? { ...baseView, nanohostUnavailable: true } : baseView
        );
      }
      let nested: { readonly value: T } | undefined;
      let innerError: { readonly error: unknown } | undefined;
      try {
        controlStoreFor(nanohostSqlite).read((nanohostTx) => {
          try {
            nested = { value: runWithWorkspaceViews({ ...baseView, nanohostTx }) };
          } catch (error) {
            innerError = { error };
          }
          return null;
        });
      } catch (error) {
        // After the operation finished, a failure to end the view changes nothing about it.
        if (!innerError && !nested) {
          if (entry.readsNanoHost === 'optional') {
            return runWithWorkspaceViews({ ...baseView, nanohostUnavailable: true });
          }
          throw error;
        }
      }
      if (innerError) throw innerError.error;
      return nested!.value;
    };
    const runWithOptionalCore = (baseView: OtherView): T => {
      if (!needsCoreView) {
        return runWithOptionalNanoHost(baseView);
      }
      const coreSqlite = ensureOpen(
        'core',
        coreDbPath(configuredRoot),
        'core',
        undefined,
        'read',
        deadline
      ).sqlite;
      let nested: { readonly value: T } | undefined;
      let innerError: { readonly error: unknown } | undefined;
      try {
        controlStoreFor(coreSqlite).read((coreTx) => {
          try {
            nested = { value: runWithOptionalNanoHost({ ...baseView, coreTx }) };
          } catch (error) {
            innerError = { error };
          }
          return null;
        });
      } catch (error) {
        // After the operation finished, a failure to end the view changes nothing about it.
        if (!innerError && !nested) throw error;
      }
      if (innerError) throw innerError.error;
      return nested!.value;
    };
    if (target.scope !== 'app' && !owner) {
      return runWithOptionalCore({});
    }
    let otherSqlite: Database.Database | null = null;
    let temporaryHeldRead = false;
    let field: keyof OtherView;
    if (target.scope === 'app') {
      field = 'workspaceTx';
      const other = openActiveWorkspace(
        target.dbKey.split(':')[1] ?? '',
        accessOf(entry),
        deadline
      );
      if (!other) throw new ControlStoreWorkerError('not-open', 'not-committed');
      if (other.generation !== target.generation)
        throw new ControlStoreWorkerError('precondition', 'not-committed');
      otherSqlite = other.sqlite;
    } else {
      field = 'ownerTx';
      if (
        owner!.scope === 'workspace' &&
        heldWorkspaceId !== undefined &&
        owner!.workspaceId === heldWorkspaceId &&
        frozen.get(heldWorkspaceId) === 'held'
      ) {
        otherSqlite = openHeldWorkspaceForRead(owner!.workspaceId, deadline);
        temporaryHeldRead = otherSqlite !== null;
      } else if (owner!.scope === 'workspace') {
        if (owner!.optional) {
          try {
            otherSqlite = openActiveWorkspace(owner!.workspaceId, 'read', deadline)?.sqlite ?? null;
          } catch (error) {
            // A temporary freeze or database hold is not missing evidence; let CoreStorageClient wait.
            if (isTemporaryHoldError(error)) {
              throw error;
            }
            otherSqlite = null;
          }
        } else {
          otherSqlite = openActiveWorkspace(owner!.workspaceId, 'read', deadline)?.sqlite ?? null;
        }
      } else if (owner!.scope === 'nanohost') {
        otherSqlite = openNanoHost(deadline)?.sqlite ?? null;
      } else {
        const path = userDbPath(configuredRoot, owner!.userId);
        otherSqlite = ensureOpen(
          `user:${owner!.userId}`,
          path,
          'user',
          undefined,
          'read',
          deadline
        ).sqlite;
      }
      if (!otherSqlite) return runWithOptionalCore({});
    }
    let done: { readonly value: T } | undefined;
    let innerError: { readonly error: unknown } | undefined;
    let postCommitCloseError: unknown;
    let hasPostCommitCloseError = false;
    try {
      controlStoreFor(otherSqlite).read((tx) => {
        try {
          done = { value: runWithOptionalCore({ [field]: tx }) };
        } catch (error) {
          innerError = { error };
        }
        return null;
      });
    } catch (error) {
      // After the operation finished, a failure to end the view changes nothing about it.
      if (!innerError && !done) throw error;
    } finally {
      if (temporaryHeldRead) {
        try {
          controlStoreFor(otherSqlite).closeClean({ requireCleanAtRest: true });
        } catch (closeError) {
          if (otherSqlite.open) {
            try {
              otherSqlite.close();
            } catch {
              // Handle already closed or unreadable.
            }
          }
          if (done) {
            postCommitCloseError = closeError;
            hasPostCommitCloseError = true;
          }
        }
      }
    }
    if (hasPostCommitCloseError) {
      // Core already committed: never report this post-commit cleanup failure as not-committed.
      throw new ControlStoreWorkerError('commit-unknown', 'unknown', undefined, undefined, null, {
        cause: postCommitCloseError,
      });
    }
    if (innerError) throw innerError.error;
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
          ...(reply.lifecycleProjections || reply.invalidateLifecycleProjection
            ? { invalidateLifecycleProjection: true as const }
            : {}),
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

  const readCoreLifecycleProjections = (): WorkspaceLifecycleProjectionEntry[] | undefined => {
    const core = openDbs.get('core');
    if (!core || !core.sqlite.open) return undefined;
    try {
      return core.sqlite
        .prepare(
          `SELECT workspace_id AS workspaceId, lifecycle_state AS state,
                  active_db_generation AS generation, delete_after AS deleteAfter,
                  revision, owner_user_id AS ownerId
           FROM workspace_registry`
        )
        .all() as WorkspaceLifecycleProjectionEntry[];
    } catch {
      return undefined;
    }
  };

  port.on('message', (message: StorageWorkerRequest) => {
    const { id } = message;
    const operation =
      message.kind === 'write' || message.kind === 'read' ? message.op : message.kind;
    let stage = 'validate';
    try {
      switch (message.kind) {
        case 'open':
        case 'checkpoint': {
          stage = 'open';
          const entry = ensureOpen(
            message.dbKey,
            message.dbPath,
            message.scope,
            message.generation,
            'read'
          );
          let complete: boolean | undefined;
          if (message.kind === 'checkpoint') {
            const result = controlStoreFor(entry.sqlite).checkpoint();
            complete =
              result.busy === 0 &&
              result.log === 0 &&
              result.checkpointed === 0 &&
              result.walBytes === 0;
          }
          const lifecycleProjections =
            entry.scope === 'core' ? readCoreLifecycleProjections() : undefined;
          postReadReply({
            id,
            ok: true,
            value: complete,
            ...(lifecycleProjections ? { lifecycleProjections } : {}),
          });
          return;
        }
        case 'close': {
          stage = 'close';
          if (message.dbKey !== '*' && message.checkpoint !== false) {
            verifyKnownFile(message.dbKey);
          }
          closeEntry(message.dbKey, message.checkpoint !== false);
          postReadReply({ id, ok: true, value: undefined });
          return;
        }
        case 'hold': {
          stage = 'close';
          if (!isHoldableDbKey(message.dbKey)) {
            throw new ControlStoreWorkerError('invalid-request', 'not-committed');
          }
          verifyKnownFile(message.dbKey);
          closeEntry(message.dbKey, true);
          heldDbs.add(message.dbKey);
          postReadReply({ id, ok: true, value: undefined });
          return;
        }
        case 'release': {
          heldDbs.delete(message.dbKey);
          postReadReply({ id, ok: true, value: undefined });
          return;
        }
        case 'freeze': {
          stage = 'close';
          const { workspaceId, step } = message;
          let value: number | null = null;
          if (step === 'close') value = freezeWorkspace(workspaceId);
          else if (step === 'restore-closing' || step === 'restore-held') {
            if (!SAFE_SCOPE_ID.test(workspaceId)) {
              throw new ControlStoreWorkerError('invalid-request', 'not-committed');
            }
            for (const key of openDbs.keys()) {
              if (workspaceIdOf(key) === workspaceId) {
                throw new ControlStoreWorkerError('precondition', 'not-committed');
              }
            }
            frozen.set(workspaceId, step === 'restore-held' ? 'held' : 'closing');
          } else if (!frozen.has(workspaceId))
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          else if (step === 'hold') frozen.set(workspaceId, 'held');
          else closeColdDatabase(workspaceId, step);
          postReadReply({ id, ok: true, value });
          return;
        }
        case 'thaw': {
          frozen.delete(message.workspaceId);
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
            message.payload
          );
          const needed = prepared.entry.whileFrozen?.(prepared.payload);
          if (needed !== undefined && frozen.get(needed) !== 'held')
            throw new ControlStoreWorkerError('precondition', 'not-committed');
          // Such a call may first publish the app, and a question publishes nothing. Without a receipt
          // rule the operation has no repeat to answer.
          if (
            message.replayOnly &&
            (prepared.entry.createsApp || prepared.entry.receipt.mode !== 'required')
          )
            throw new ControlStoreWorkerError('invalid-request', 'not-committed');
          stage = 'open';
          const executeWithView = (
            sqlite: Database.Database,
            view: OtherView,
            appStage?: string
          ) => {
            stage = 'execute';
            return executeRegisteredStorageWrite(
              registry,
              sqlite,
              message.dbKey,
              message.scope,
              message.generation,
              message.op,
              message.payload,
              {
                ...(deadline ? { deadline } : {}),
                ...(configuredRoot ? { dataRoot: configuredRoot } : {}),
                ...(message.coreMode ? { coreMode: message.coreMode } : {}),
                ...view,
                appStage,
                replayOnly: message.replayOnly,
              },
              prepared
            );
          };
          const result = !prepared.entry.createsApp
            ? (() => {
                // Open (and admit/create if needed, e.g. first User DB write recording in Core)
                // BEFORE opening read-only companion views such as `coreTx`.
                const entry = ensureOpen(
                  message.dbKey,
                  message.dbPath,
                  message.scope,
                  message.generation,
                  accessOf(prepared.entry),
                  deadline
                );
                try {
                  const writeResult = withOtherView(
                    message,
                    prepared,
                    (view) => executeWithView(entry.sqlite, view),
                    needed,
                    deadline
                  );
                  if (accessOf(prepared.entry) === 'write' && entry.sqlite.open) {
                    scheduleBoundedPrunePass(entry);
                  }
                  return writeResult;
                } finally {
                  if (!entry.sqlite.open && openDbs.get(entry.dbKey) === entry)
                    openDbs.delete(entry.dbKey);
                }
              })()
            : withOtherView(
                message,
                prepared,
                (view) => {
                  const execute = (sqlite: Database.Database, appStage?: string) =>
                    executeWithView(sqlite, view, appStage);
                  const existing = () => {
                    const entry = ensureOpen(
                      message.dbKey,
                      message.dbPath,
                      message.scope,
                      message.generation,
                      accessOf(prepared.entry),
                      deadline
                    );
                    try {
                      return execute(entry.sqlite);
                    } finally {
                      if (!entry.sqlite.open && openDbs.get(entry.dbKey) === entry)
                        openDbs.delete(entry.dbKey);
                    }
                  };
                  const { expectedPath, subjectId, normalizedGeneration } = resolveOwnedTargetPath(
                    configuredRoot!,
                    message.dbKey,
                    message.dbPath,
                    message.scope,
                    message.generation
                  );
                  if (openDbs.has(message.dbKey)) return existing();
                  const known = knownFiles.get(message.dbKey);
                  if (
                    known &&
                    known.generation === normalizedGeneration &&
                    !existsSync(expectedPath)
                  ) {
                    throw new ControlStoreWorkerError('replaced', 'not-committed');
                  }
                  return withAppPublication(
                    expectedPath,
                    subjectId.split(':')[1]!,
                    existing,
                    execute,
                    (fileIdentity) =>
                      recordKnownFile(
                        message.dbKey,
                        expectedPath,
                        normalizedGeneration,
                        fileIdentity
                      )
                  );
                },
                needed,
                deadline
              );
          // Execution has durably committed: separate post-commit reply delivery from execution catch.
          const needsLifecycleRefresh =
            message.scope === 'core' && prepared.entry.lifecycleObjects?.includes('Workspace');
          const lifecycleProjections = needsLifecycleRefresh
            ? readCoreLifecycleProjections()
            : undefined;
          postCommittedReply({
            id,
            ok: true,
            value: result.value,
            replayed: result.replayed,
            grownTurnStreams: result.grownTurnStreams,
            pendingRequest: result.pendingRequest,
            ...(lifecycleProjections
              ? { lifecycleProjections }
              : needsLifecycleRefresh
                ? { invalidateLifecycleProjection: true as const }
                : {}),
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
            'read',
            deadline
          );
          stage = 'execute';
          const isolatedTargetRead =
            (entry.scope === 'workspace' || entry.scope === 'user') &&
            !prepared.entry.readsCore &&
            !prepared.entry.readsNanoHost &&
            (prepared.entry.readsOwnerOf?.(prepared.payload) ?? null) === null;
          let value: unknown;
          try {
            value = withOtherView(
              entry,
              prepared,
              (view) =>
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
                    ...(message.coreMode ? { coreMode: message.coreMode } : {}),
                    ...view,
                  },
                  prepared
                ),
              undefined,
              deadline
            );
          } catch (error) {
            if (isolatedTargetRead) {
              rethrowWithLocalTargetDbAttribution(error, entry.scope, 'execute');
            }
            throw error;
          } finally {
            if (!entry.sqlite.open && openDbs.get(entry.dbKey) === entry) {
              openDbs.delete(entry.dbKey);
            }
          }
          const lifecycleProjections =
            entry.scope === 'core' &&
            (message.op === 'workspace.database-selection' ||
              message.op === 'workspace.active-database-selections')
              ? readCoreLifecycleProjections()
              : undefined;
          postReadReply({
            id,
            ok: true,
            value,
            ...(lifecycleProjections ? { lifecycleProjections } : {}),
          });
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
    for (const key of [...openDbs.keys()]) {
      try {
        closeEntry(key, false);
      } catch {
        openDbs.delete(key);
      }
    }
  });
}
