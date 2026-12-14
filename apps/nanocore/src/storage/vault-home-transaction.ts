import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { isEntityId } from '@openkit/protocol';
import type Database from 'better-sqlite3';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import {
  type DecisionCellRef,
  readDecisionWord,
  type StageCommitOutcome,
  sealDecisionFinal,
  tryWorkerDecide,
} from './core-write-decision-word.js';
import type { CoreWriteOriginalKey } from './core-write-original-key.js';
import {
  type AbsoluteMonotonicDeadline,
  clampRemainingMs,
  hasRemainingTime,
} from './core-write-time.js';
import {
  type CoreDb,
  closeAdmittedUserSqliteForWorker,
  isScopeAdmitted,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
} from './db.js';
import { coreDbPath, userDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { releaseVaultReader, vaultHomeReader } from './vault-home-readers.js';
import { isVaultHomeExcluded, tenantPath, type VaultOwner, vaultOrigin } from './vault-homes.js';

/** Typed pre-commit non-commit refusal thrown when a Vault tenant stage is revoked or expired before COMMIT (D1-W4). */
export class VaultTenantStagePreCommitAbortError extends Error {
  constructor(
    readonly reason: 'revoked' | 'expired' | 'busy-before-start',
    message: string
  ) {
    super(message);
    this.name = 'VaultTenantStagePreCommitAbortError';
  }
}

/** Synchronous worker-scoped multi-stage context bound to `core.sqlite` while a Vault command executes (D1-W4, A6, A19). */
export interface ActiveVaultTenantStageContext {
  readonly cell: DecisionCellRef;
  readonly tenantCells?: readonly DecisionCellRef[] | undefined;
  readonly outerCell?: DecisionCellRef | undefined;
  readonly deadline: AbsoluteMonotonicDeadline;
  readonly originalKey: CoreWriteOriginalKey;
  readonly stages: StageCommitOutcome[];
  readonly onAfterTenantCommit?: (() => void) | undefined;
}

const activeTenantStageContexts = new WeakMap<Database.Database, ActiveVaultTenantStageContext>();

/** Binds a Vault tenant decision cell + stage accumulator to `coreSqlite` for one synchronous Core transaction. */
export function runWithActiveVaultStageContext<T>(
  coreSqlite: Database.Database,
  context: ActiveVaultTenantStageContext,
  run: () => T
): T {
  const previous = activeTenantStageContexts.get(coreSqlite);
  activeTenantStageContexts.set(coreSqlite, context);
  try {
    return run();
  } finally {
    if (previous === undefined) {
      activeTenantStageContexts.delete(coreSqlite);
    } else {
      activeTenantStageContexts.set(coreSqlite, previous);
    }
  }
}

function finalizeTenantCellNotCommitted(cell: DecisionCellRef): void {
  if (!sealDecisionFinal(cell, 'OPEN', 'NOT_COMMITTED')) {
    sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
  }
}

/** Synchronous Worker-only operation. Closes the tenant revoke window BEFORE tenant COMMIT and records StageCommitOutcome (D1-W4, A6). */
export function writeVaultHome<T>(
  core: CoreDb,
  owner: VaultOwner,
  write: (sqlite: Database.Database) => T
): T {
  assertControlProductWriter(core.sqlite);
  const origin = vaultOrigin(core, owner);
  if (origin.scope === 'server') return write(core.sqlite);
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id) || isVaultHomeExcluded(core, origin))
    throw new ControlProductPreconditionError();
  const stageContext = activeTenantStageContexts.get(core.sqlite);
  if (!stageContext) {
    throw new VaultTenantStagePreCommitAbortError(
      'revoked',
      'Vault tenant write requires an active v101 stage permit.'
    );
  }
  // Class 3 / A19 / A-P3: Every tenant commit point uses a Main-shared decision cell (never a local unshared cell).
  const priorTenantCommitCount = stageContext.stages.filter(
    (stage) => stage.stage === 'vault-tenant-sql' && stage.disposition === 'committed'
  ).length;
  const sharedCells =
    stageContext.tenantCells && stageContext.tenantCells.length > 0
      ? stageContext.tenantCells
      : [stageContext.cell];
  const txCell = sharedCells[priorTenantCommitCount];
  const isCommandRevoked = (): boolean => {
    if (txCell) {
      const txWord = readDecisionWord(txCell);
      if (txWord.generation !== txCell.generation || txWord.state === 'REVOKED') return true;
    }
    if (stageContext.outerCell) {
      const outerWord = readDecisionWord(stageContext.outerCell);
      if (
        outerWord.generation !== stageContext.outerCell.generation ||
        outerWord.state === 'REVOKED'
      )
        return true;
    }
    return false;
  };
  if (isCommandRevoked()) {
    if (txCell) finalizeTenantCellNotCommitted(txCell);
    stageContext.stages.push({
      stage: 'vault-tenant-sql',
      disposition: 'proved-not-committed',
      originalKey: stageContext.originalKey,
    });
    throw new VaultTenantStagePreCommitAbortError(
      'revoked',
      'Vault tenant stage was revoked before opening tenant transaction.'
    );
  }
  if (!hasRemainingTime(stageContext.deadline)) {
    if (txCell) finalizeTenantCellNotCommitted(txCell);
    stageContext.stages.push({
      stage: 'vault-tenant-sql',
      disposition: 'proved-not-committed',
      originalKey: stageContext.originalKey,
    });
    throw new VaultTenantStagePreCommitAbortError(
      'expired',
      'Vault tenant stage deadline expired before opening tenant transaction.'
    );
  }
  if (!txCell) {
    stageContext.stages.push({
      stage: 'vault-tenant-sql',
      disposition: 'proved-not-committed',
      originalKey: stageContext.originalKey,
    });
    throw new VaultTenantStagePreCommitAbortError(
      'revoked',
      'Vault tenant stage exhausted its shared stage permits.'
    );
  }
  const path = tenantPath(core, origin);
  const present = vaultHomeReader(path, origin.scope, openSupportedScopeReadOnlySqlite);
  if (present) releaseVaultReader(path, present);
  const user = origin.scope === 'user' ? openUserDb(core.dataRoot, origin.id) : undefined;
  const sqlite = user?.sqlite ?? openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
  try {
    if (user && !present) {
      if (isCommandRevoked()) {
        finalizeTenantCellNotCommitted(txCell);
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey: stageContext.originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'revoked',
          'Vault tenant migration stage was revoked before DDL.'
        );
      }
      if (!hasRemainingTime(stageContext.deadline)) {
        finalizeTenantCellNotCommitted(txCell);
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey: stageContext.originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'expired',
          'Vault tenant migration stage deadline expired before DDL.'
        );
      }
      applyScopedMigrations(user);
    }
    const { deadline, originalKey } = stageContext;
    const remainingMs = clampRemainingMs(deadline, 1_000);
    if (!hasRemainingTime(deadline)) {
      finalizeTenantCellNotCommitted(txCell);
      stageContext.stages.push({
        stage: 'vault-tenant-sql',
        disposition: 'proved-not-committed',
        originalKey,
      });
      throw new VaultTenantStagePreCommitAbortError(
        'expired',
        'Vault tenant stage deadline expired before tenant lock acquisition.'
      );
    }
    const previousBusy = sqlite.pragma('busy_timeout', { simple: true });
    let decided = false;
    let committing = false;
    try {
      sqlite.pragma(`busy_timeout = ${Math.floor(remainingMs)}`);
      sqlite.exec('BEGIN IMMEDIATE');
      if (isCommandRevoked()) {
        sqlite.exec('ROLLBACK');
        finalizeTenantCellNotCommitted(txCell);
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'revoked',
          'Vault tenant stage was revoked before tenant handler ran.'
        );
      }
      if (!hasRemainingTime(deadline)) {
        sqlite.exec('ROLLBACK');
        finalizeTenantCellNotCommitted(txCell);
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'expired',
          'Vault tenant stage deadline expired after tenant lock acquisition.'
        );
      }
      const result = write(sqlite);
      // Close the revoke window BEFORE EVERY irrevocable tenant COMMIT (D1-W4, A6, A19).
      if (isCommandRevoked()) {
        sqlite.exec('ROLLBACK');
        finalizeTenantCellNotCommitted(txCell);
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'revoked',
          'Vault tenant stage was revoked immediately before tenant COMMIT.'
        );
      }
      const decision = tryWorkerDecide(txCell);
      if (!decision.won) {
        sqlite.exec('ROLLBACK');
        if (
          decision.observed.generation === txCell.generation &&
          decision.observed.state === 'REVOKED'
        ) {
          sealDecisionFinal(txCell, 'REVOKED', 'NOT_COMMITTED');
        }
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'revoked',
          'Vault tenant stage was revoked immediately before tenant COMMIT.'
        );
      }
      decided = true;
      if (!hasRemainingTime(deadline)) {
        sqlite.exec('ROLLBACK');
        sealDecisionFinal(txCell, 'DECIDING', 'NOT_COMMITTED');
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'proved-not-committed',
          originalKey,
        });
        throw new VaultTenantStagePreCommitAbortError(
          'expired',
          'Vault tenant stage deadline expired immediately before tenant COMMIT.'
        );
      }
      committing = true;
      sqlite.exec('COMMIT');
      sealDecisionFinal(txCell, 'DECIDING', 'COMMITTED');
      stageContext.stages.push({
        stage: 'vault-tenant-sql',
        disposition: 'committed',
        originalKey,
      });
      stageContext.onAfterTenantCommit?.();
      return result;
    } catch (error) {
      if (error instanceof VaultTenantStagePreCommitAbortError) {
        throw error;
      }
      let rolledBack = !committing && !sqlite.inTransaction;
      if (sqlite.inTransaction) {
        try {
          sqlite.exec('ROLLBACK');
          rolledBack = !sqlite.inTransaction;
        } catch {
          rolledBack = false;
        }
      }
      if (decided) {
        sealDecisionFinal(txCell, 'DECIDING', rolledBack ? 'NOT_COMMITTED' : 'UNKNOWN');
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: rolledBack ? 'proved-not-committed' : 'unknown',
          originalKey,
        });
      } else {
        if (rolledBack) {
          finalizeTenantCellNotCommitted(txCell);
        }
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: rolledBack ? 'proved-not-committed' : 'unknown',
          originalKey,
        });
      }
      throw error;
    } finally {
      if (sqlite.open) {
        try {
          sqlite.pragma(`busy_timeout = ${previousBusy}`);
        } catch {
          // Best-effort restore before immediate close.
        }
      }
    }
  } finally {
    sqlite.close();
  }
}

/** Supplies SQLite's writable last close for a User read only through Vault. */
export function closeColdVaultUser(
  path: string,
  identity: string,
  ownedPaths: ReadonlySet<string>
): void {
  if (isMainThread) throw new Error('Cold Vault User close requires the database Worker.');
  const home = dirname(dirname(path));
  const root = dirname(dirname(home));
  if (!ownedPaths.has(coreDbPath(root)) || ownedPaths.has(path)) return;
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current || `${current.dev}:${current.ino}` !== identity) return;
  const id = basename(home);
  if (
    !isEntityId('usr', id) ||
    path !== userDbPath(root, id) ||
    !current.isFile() ||
    current.nlink !== 1 ||
    realpathSync(path) !== path
  )
    throw new Error('Cold Vault User database path is not canonical.');
  // Another admitted close may have discharged this reader since it was evicted.
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) return;
  closeAdmittedUserSqliteForWorker(root, id, path);
}
