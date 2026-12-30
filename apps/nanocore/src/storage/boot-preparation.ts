import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  deriveScopeFailureCategory,
  isScopeAdmitted,
  refuseScope,
  type ScopeFailureCategory,
} from '../bootstrap/readiness.js';
import {
  initializeFreshCoreShippedDefaultsInTx,
  loadVerifiedShippedCoreDefaults,
} from '../config/fresh-core-defaults.js';
import { BootConfigError } from '../config/mode.js';
import type { ReleaseWorkerImageResolution } from '../diagnostics/release-identity.js';
import { UPLOAD_PREFIX } from '../files/file-payload.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readPolicyHeadIdInTx } from '../policy/policy-revision-sql.js';
import { readRestoreSlotForBoot } from '../storage-operations/workspace.js';
import { verifyKeptWorkspace } from '../workspace/workspace-damage.js';
import { preflightWorkspaceRestores } from '../workspace/workspace-provisioning.js';
import { scanWorkspaceRestoreSlotsSync } from '../workspace/workspace-restore-files.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import {
  type AbsoluteMonotonicDeadline,
  deadlineFromTimeoutMs,
  remainingTimeMs,
} from './core-write-time.js';
import {
  assertSqliteIntegrity,
  type CoreDb,
  hydrateWorkspaceLifecycleProjection,
  openBootVerifiedWorkspaceDb,
  openCoreDbWithIntegrityCheck,
  openUserDb,
  verifyExistingCoreBaseline,
} from './db.js';
import {
  ensureLayout,
  readDataRootLayoutMarker,
  serverStoragePath,
  userDbPath,
  workspaceDbPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { requireInstallationAuditIdInTx } from './installation-audit.js';
import {
  applyMigrations,
  applyNativeScopeMigrations,
  applyScopedMigrations,
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  assertNativeBaseline,
  assertSupportedNativeLedger,
  hasPendingScopedMigrations,
  inspectWorkspacePolicyHeadReadOnly,
  listAppliedMigrationIds,
  readServerOwnerJournal,
  readWorkspaceCopyDatabase,
  ServerOwnerAdmissionError,
  withStoppedSqliteInspection,
} from './migrate.js';
import { removeTree } from './stored-trees.js';
import {
  createNanoHostDatabase,
  nanoHostDatabaseState,
  recordNanoHostDatabase,
  recordServerKnowledgeDatabase,
  recordUserDatabase,
  serverKnowledgeDatabaseState,
  userDatabaseState,
} from './user-database.js';
import { removeUnacceptedFiles } from './workspace-copy.js';

/**
 * Checks and migrates every database of the data root.
 *
 * This is the only database work that the main thread does itself. It runs under the data-root lock,
 * before the storage worker and the listeners exist, and closes every handle that it opened. A
 * damaged Core stops the start; a damaged User or Workspace is held and the others start.
 */
export async function prepareDatabases(
  dataRoot: string,
  options: {
    readonly freshInitialization: boolean;
    readonly releaseWorkerImage: ReleaseWorkerImageResolution;
    /**
     * When `true`, initializes verified shipped Server S2 configuration defaults inside the fresh
     * Core initialization transaction without creating legacy `config/*.jsonc` files. When omitted,
     * initializes them on fresh roots that have no legacy `config/server.jsonc`.
     */
    readonly initializeShippedConfigDefaults?: boolean | undefined;
  }
): Promise<{ readonly migrationIds: string[] }> {
  reapInterruptedWorkspaceCopies(dataRoot);
  removeInterruptedUploads(dataRoot);
  if (!options.freshInitialization)
    await verifyExistingCoreBaseline(dataRoot, { requireS2Spine: true, kind: 'root' });
  if (options.freshInitialization && options.initializeShippedConfigDefaults === true) {
    ensureLayout(dataRoot, {
      releaseWorkerImage: options.releaseWorkerImage,
    });
  }
  const core = openCoreDbWithIntegrityCheck(dataRoot, options);
  try {
    applyMigrations(core);
    assertCurrentCoreSchema(core.sqlite, () => new Database(':memory:'));
    if (options.freshInitialization) {
      const initializeShippedDefaults = options.initializeShippedConfigDefaults ?? true;
      const shippedDefaults = initializeShippedDefaults
        ? loadVerifiedShippedCoreDefaults(options.releaseWorkerImage)
        : null;
      const deploymentId = initializeShippedDefaults
        ? readDataRootLayoutMarker(dataRoot).deploymentId
        : null;
      const initializedAt = new Date().toISOString();
      controlStoreFor(core.sqlite).write((tx) => {
        ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
        if (shippedDefaults && deploymentId) {
          initializeFreshCoreShippedDefaultsInTx(tx, {
            deploymentId,
            auditEventId: requireInstallationAuditIdInTx(tx),
            publishedAt: initializedAt,
            defaults: shippedDefaults,
          });
        }
      });
    } else if (
      !controlStoreFor(core.sqlite).read((tx) => readPolicyHeadIdInTx(tx, { kind: 'server' }))
    ) {
      throw new BootConfigError(
        'policy_upgrade_required',
        'Server Policy has no active revision. Verify the stopped Policy conversion before startup.'
      );
    }
    prepareServerOwnerDatabase(core, 'nanohost', options);
    prepareServerOwnerDatabase(core, 'server-knowledge', { freshInitialization: false });
    await preflightWorkspaceRestores(
      dataRoot,
      scanWorkspaceRestoreSlotsSync(dataRoot),
      ({ workspaceId, w7Revision }) =>
        controlStoreFor(core.sqlite).read((tx) =>
          readRestoreSlotForBoot(tx, workspaceId, w7Revision)
        ),
      verifyKeptWorkspace
    );
    hydrateWorkspaceLifecycleProjection(dataRoot, core.sqlite);
    holdUnusableWorkspaces(core);
    for (const userId of knownUsers(core)) {
      const state = userDatabaseState(core.sqlite, dataRoot, userId);
      if (state === 'lost') refuseScope(dataRoot, { scope: 'user', id: userId, check: 'database' });
      if (state !== 'present') continue;
      recordUserDatabase(core.sqlite, userId);
      prepareScope(dataRoot, 'user', userId, (timeoutMs) =>
        openUserDb(dataRoot, userId, { timeoutMs })
      );
    }
    for (const { workspaceId, lifecycleState } of registeredWorkspaces(core)) {
      prepareScope(
        dataRoot,
        'workspace',
        workspaceId,
        (timeoutMs) =>
          openBootVerifiedWorkspaceDb(dataRoot, workspaceId, {
            allowNonActiveForBootMigration: lifecycleState !== 'active',
            timeoutMs,
          }),
        { requireCleanAtRest: lifecycleState !== 'active' }
      );
      if (lifecycleState === 'active' && isScopeAdmitted(dataRoot, 'workspace', workspaceId))
        await removeUnacceptedOf(dataRoot, workspaceId);
    }
    return { migrationIds: listAppliedMigrationIds(core) };
  } finally {
    core.sqlite.close();
  }
}

function classifyExtensionFailure(error: unknown): ScopeFailureCategory {
  const derived = deriveScopeFailureCategory(error);
  if (derived) return derived;
  if (error instanceof ServerOwnerAdmissionError) {
    switch (error.reason) {
      case 'missing':
      case 'corrupt':
      case 'unsupported':
      case 'full':
      case 'migration-failed':
        return error.reason;
      default:
        return 'unsupported';
    }
  }
  if (error instanceof BootConfigError) {
    return error.code.startsWith('migration_unsupported_') ? 'unsupported' : 'migration-failed';
  }
  return 'corrupt';
}

const SERVER_OWNER_BOOT = {
  nanohost: {
    scope: 'extension' as const,
    migrationScope: 'extensions/nanohost' as const,
    stateOf: nanoHostDatabaseState,
    create: createNanoHostDatabase,
    record: recordNanoHostDatabase,
  },
  'server-knowledge': {
    scope: 'service' as const,
    migrationScope: 'services/server-knowledge' as const,
    stateOf: serverKnowledgeDatabaseState,
    create: null,
    record: recordServerKnowledgeDatabase,
  },
};

/**
 * Prepares one split server-owner database without recreating a lost one (A-STO-24), verifies its
 * journal and schema read-only before any writable open, and holds only that owner on failure so
 * independent Core services still boot (A-STO-25).
 */
function prepareServerOwnerDatabase(
  core: CoreDb,
  owner: keyof typeof SERVER_OWNER_BOOT,
  options: { readonly freshInitialization: boolean }
): void {
  const { dataRoot } = core;
  const entry = SERVER_OWNER_BOOT[owner];
  const state = entry.stateOf(core.sqlite, dataRoot);
  if (state === 'lost') {
    refuseScope(dataRoot, {
      scope: entry.scope,
      id: owner,
      check: 'database',
      reasonCategory: 'missing',
    });
    return;
  }
  if (state === 'never-created') {
    if (!options.freshInitialization || entry.create === null) return;
    try {
      entry.create(core.sqlite, dataRoot);
    } catch (error) {
      refuseScope(dataRoot, {
        scope: entry.scope,
        id: owner,
        check: 'database',
        reasonCategory: classifyExtensionFailure(error),
        cause: error,
      });
    }
    return;
  }
  const path = serverStoragePath(dataRoot, owner);
  const ownerDeadline = deadlineFromTimeoutMs(BOOT_SCOPE_DEADLINE_MS);
  try {
    assertSqliteIntegrity(path, {
      dataRoot,
      timeoutMs: remainingBootTimeoutMs(ownerDeadline),
    });
    const journalCurrent = withStoppedSqliteInspection(
      path,
      (inspect) => readServerOwnerJournal(inspect, owner, () => new Database(':memory:')).current,
      { dataRoot, timeoutMs: remainingBootTimeoutMs(ownerDeadline) }
    );
    if (!journalCurrent) {
      const sqlite = new Database(path, {
        fileMustExist: true,
        timeout: remainingBootTimeoutMs(ownerDeadline),
      });
      try {
        applyNativeScopeMigrations(sqlite, entry.migrationScope);
        assertCurrentServerOwnerSchema(sqlite, owner, () => new Database(':memory:'));
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      } finally {
        sqlite.close();
      }
    }
    entry.record(core.sqlite);
  } catch (error) {
    refuseScope(dataRoot, {
      scope: entry.scope,
      id: owner,
      check: 'database',
      reasonCategory: classifyExtensionFailure(error),
      cause: error,
    });
  }
}

function knownUsers(core: CoreDb): string[] {
  return core.sqlite.prepare('SELECT id FROM users ORDER BY id').pluck().all() as string[];
}

/** Active, archiving, and archived Workspaces with a selected database generation. */
function registeredWorkspaces(core: CoreDb): Array<{
  readonly workspaceId: string;
  readonly lifecycleState: 'active' | 'archiving' | 'archived';
}> {
  return core.sqlite
    .prepare(
      `SELECT workspace_id AS workspaceId, lifecycle_state AS lifecycleState FROM workspace_registry
       WHERE lifecycle_state IN ('active', 'archiving', 'archived') AND status <> 'retired'
         AND active_db_generation IS NOT NULL
       ORDER BY workspace_id`
    )
    .all() as Array<{
    workspaceId: string;
    lifecycleState: 'active' | 'archiving' | 'archived';
  }>;
}

/** Holds a deleted or retired Workspace, and a registered one whose database is gone. */
function holdUnusableWorkspaces(core: CoreDb): void {
  const { dataRoot } = core;
  const closed = new Set(
    core.sqlite
      .prepare(
        "SELECT workspace_id FROM workspace_registry WHERE lifecycle_state = 'deleted' OR status = 'retired'"
      )
      .pluck()
      .all() as string[]
  );
  for (const workspaceId of closed)
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
  for (const { workspaceId } of registeredWorkspaces(core))
    if (!hasContent(workspaceDbPath(dataRoot, workspaceId)))
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
}

function hasContent(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0;
}

/** Single bounded wait budget (ms) shared across integrity, inspection, and open per boot scope (Consensus Point 8). */
const BOOT_SCOPE_DEADLINE_MS = 250;

function remainingBootTimeoutMs(deadline: AbsoluteMonotonicDeadline): number {
  const remaining = Math.floor(remainingTimeMs(deadline));
  if (remaining <= 0) {
    throw new ControlStoreWorkerError('busy', 'not-committed');
  }
  return Math.max(1, remaining);
}

/** Checks and migrates one User or Workspace database, and holds that scope when it fails. */
function prepareScope(
  dataRoot: string,
  scope: 'user' | 'workspace',
  id: string,
  open: (timeoutMs: number) => Parameters<typeof applyScopedMigrations>[0],
  options: { readonly requireCleanAtRest?: boolean | undefined } = {}
): void {
  if (!isScopeAdmitted(dataRoot, scope, id)) return;
  const scopeDeadline = deadlineFromTimeoutMs(BOOT_SCOPE_DEADLINE_MS);
  try {
    const dbPath = scope === 'user' ? userDbPath(dataRoot, id) : workspaceDbPath(dataRoot, id);
    assertSqliteIntegrity(dbPath, {
      dataRoot,
      timeoutMs: remainingBootTimeoutMs(scopeDeadline),
    });
    if (scope === 'workspace' || options.requireCleanAtRest) {
      const { pending, workspacePolicyState, hasWalBytes } = withStoppedSqliteInspection(
        dbPath,
        (inspect, info) => {
          assertSupportedNativeLedger(inspect, scope);
          assertNativeBaseline(inspect, scope);
          const policyState: ReturnType<typeof inspectWorkspacePolicyHeadReadOnly> =
            scope === 'workspace' ? inspectWorkspacePolicyHeadReadOnly(inspect, id) : 'present';
          return {
            pending: hasPendingScopedMigrations(inspect, scope),
            workspacePolicyState: policyState,
            hasWalBytes: info.hasWalBytes,
          };
        },
        { dataRoot, timeoutMs: remainingBootTimeoutMs(scopeDeadline) }
      );
      // A-FLT-64 / A-FLT-65 / A-FLT-68: an isolated Workspace missing an active Policy head on a
      // converted root holds ONLY that Workspace with zero byte changes (never mutating pre-Policy
      // bytes via migrations and never bypassing the check on the clean-at-rest archived fast
      // return). Only a supported native ledger predating `0012_policy_revisions` is `unsupported`;
      // a missing table or missing head after `0012_policy_revisions` is `corrupt`.
      if (scope === 'workspace' && workspacePolicyState !== 'present') {
        const isPrePolicyLedger = workspacePolicyState === 'pre-policy-ledger';
        refuseScope(dataRoot, {
          scope: 'workspace',
          id,
          check: 'database',
          reasonCategory: isPrePolicyLedger ? 'unsupported' : 'corrupt',
          cause: new BootConfigError(
            isPrePolicyLedger ? 'policy_upgrade_required' : 'policy_head_missing',
            isPrePolicyLedger
              ? 'Workspace Policy has no active revision. Verify the stopped Policy conversion before startup.'
              : 'Workspace Policy tables or active head are missing after 0012_policy_revisions.'
          ),
        });
        return;
      }
      if (options.requireCleanAtRest && !pending && !hasWalBytes) {
        return;
      }
    }
    const database = open(remainingBootTimeoutMs(scopeDeadline));
    try {
      applyScopedMigrations(database);
      if (
        scope === 'workspace' &&
        !controlStoreFor(database.sqlite).read((tx) =>
          readPolicyHeadIdInTx(tx, { kind: 'workspace', workspaceId: id })
        )
      ) {
        refuseScope(dataRoot, {
          scope: 'workspace',
          id,
          check: 'database',
          reasonCategory: 'corrupt',
          cause: new BootConfigError(
            'policy_upgrade_required',
            'Workspace Policy has no active revision. Verify the stopped Policy conversion before startup.'
          ),
        });
        return;
      }
      if (options.requireCleanAtRest) {
        controlStoreFor(database.sqlite).closeClean({ requireCleanAtRest: true });
      }
    } finally {
      if (database.sqlite.open) database.sqlite.close();
    }
  } catch (error) {
    refuseScope(dataRoot, { scope, id, check: 'database', cause: error });
  }
}

/**
 * Removes the private copies of Workspaces that a crash left behind while Core made a backup, an
 * export, or the last copy before a deletion (RG-TA-6). It runs only while Core holds the Data Root
 * lock, and it never touches a finished backup, export, or closure. Core opens no database of these
 * copies, so they go before the layout check meets them.
 */
function reapInterruptedWorkspaceCopies(dataRoot: string): void {
  const server = join(dataRoot, 'server');
  const childrenOf = (path: string) =>
    existsSync(path)
      ? readdirSync(path, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => join(path, name))
      : [];
  for (const workspace of [
    ...childrenOf(join(server, 'backups', '.staging', 'workspaces')),
    ...childrenOf(join(server, 'exports', 'workspace-closures', '.staging')),
  ])
    for (const name of readdirSync(workspace)) removeTree(join(workspace, name));
  // The record of an export says later whether what was written from the copy stays.
  for (const workspace of childrenOf(join(server, 'exports', '.staging', 'workspaces')))
    for (const staged of childrenOf(workspace)) {
      const copy = join(staged, 'source');
      if (existsSync(copy)) removeTree(copy);
    }
  const backupsRoot = join(dataRoot, 'server', 'backups', 'workspaces');
  if (!existsSync(backupsRoot)) return;
  for (const wsEntry of readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!wsEntry.isDirectory()) continue;
    const wsBackupsDir = join(backupsRoot, wsEntry.name);
    for (const entry of readdirSync(wsBackupsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('workspace-capture-')) {
        removeTree(join(wsBackupsDir, entry.name));
      }
    }
  }
}

/** Removes the files that a crash left at the place of a Workspace. A copy of it does this again. */
async function removeUnacceptedOf(dataRoot: string, workspaceId: string): Promise<void> {
  try {
    await readWorkspaceCopyDatabase(workspaceDbPath(dataRoot, workspaceId), async (tx) =>
      removeUnacceptedFiles(WORKSPACE_RECORDS, tx, workspaceLiveDir(dataRoot, workspaceId))
    );
  } catch (error) {
    console.warn(`Workspace ${workspaceId}: files that nobody accepted are still there.`, error);
  }
}

/**
 * Removes the files of uploads that a crash cut off. No record names them: an accepted file has left
 * this directory. What a Host sends lies here too, and its owner finds it again after a start.
 */
function removeInterruptedUploads(dataRoot: string): void {
  const staging = join(dataRoot, 'workspaces', '.staging');
  if (!existsSync(staging)) return;
  for (const name of readdirSync(staging))
    if (name.startsWith(UPLOAD_PREFIX) || name.startsWith('artifact-version-'))
      removeTree(join(staging, name));
}
