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
  isScopeAdmitted,
  openSupportedScopeReadOnlySqlite,
  openUserDb,
  openWorkspaceGenerationSqliteForWorker,
} from './db.js';
import { applyScopedMigrations } from './migrate.js';
import { releaseVaultReader, vaultHomeReader } from './vault-home-readers.js';
import { tenantPath, type VaultOwner, vaultOrigin } from './vault-homes.js';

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

/** Synchronous worker-scoped multi-stage context bound to `core.sqlite` while a Vault command executes (D1-W4, A6). */
export interface ActiveVaultTenantStageContext {
  readonly cell: DecisionCellRef;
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

// CORE-WRITE-DELETE-AT-MERGE: kept for pre-merge callers; C2a worker now tracks `vault-tenant-sql` via `StageCommitOutcome`.
const commits = new WeakMap<Database.Database, object>();
export function lastVaultHomeCommit(core: Database.Database) {
  return commits.get(core);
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
  if (!isScopeAdmitted(core.dataRoot, origin.scope, origin.id))
    throw new ControlProductPreconditionError();
  const stageContext = activeTenantStageContexts.get(core.sqlite);
  const alreadyCommittedEarlierTenantStage =
    stageContext !== undefined && readDecisionWord(stageContext.cell).state === 'COMMITTED';
  if (stageContext && !alreadyCommittedEarlierTenantStage) {
    const preWord = readDecisionWord(stageContext.cell);
    if (preWord.generation !== stageContext.cell.generation || preWord.state === 'REVOKED') {
      if (preWord.generation === stageContext.cell.generation && preWord.state === 'REVOKED') {
        sealDecisionFinal(stageContext.cell, 'REVOKED', 'NOT_COMMITTED');
      }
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
      finalizeTenantCellNotCommitted(stageContext.cell);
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
  }
  const path = tenantPath(core, origin);
  const present = vaultHomeReader(path, origin.scope, openSupportedScopeReadOnlySqlite);
  if (present) releaseVaultReader(path, present);
  const user = origin.scope === 'user' ? openUserDb(core.dataRoot, origin.id) : undefined;
  const sqlite = user?.sqlite ?? openWorkspaceGenerationSqliteForWorker(path, { readonly: false });
  try {
    if (user && !present) applyScopedMigrations(user);
    if (!stageContext) {
      const result = sqlite.transaction(() => write(sqlite)).immediate();
      commits.set(core.sqlite, {});
      return result;
    }
    const { cell, deadline, originalKey } = stageContext;
    const remainingMs = clampRemainingMs(deadline, 1_000);
    if (!alreadyCommittedEarlierTenantStage && !hasRemainingTime(deadline)) {
      finalizeTenantCellNotCommitted(cell);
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
    let decided = alreadyCommittedEarlierTenantStage;
    let committing = false;
    try {
      sqlite.pragma(`busy_timeout = ${Math.floor(remainingMs)}`);
      sqlite.exec('BEGIN IMMEDIATE');
      if (!alreadyCommittedEarlierTenantStage) {
        const afterLockWord = readDecisionWord(cell);
        if (afterLockWord.generation !== cell.generation || afterLockWord.state === 'REVOKED') {
          sqlite.exec('ROLLBACK');
          if (afterLockWord.generation === cell.generation && afterLockWord.state === 'REVOKED') {
            sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
          }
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
          finalizeTenantCellNotCommitted(cell);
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
      }
      const result = write(sqlite);
      if (!alreadyCommittedEarlierTenantStage) {
        // Close the revoke window BEFORE the first irrevocable tenant COMMIT (D1-W4, A6).
        const decision = tryWorkerDecide(cell);
        if (!decision.won) {
          sqlite.exec('ROLLBACK');
          if (
            decision.observed.generation === cell.generation &&
            decision.observed.state === 'REVOKED'
          ) {
            sealDecisionFinal(cell, 'REVOKED', 'NOT_COMMITTED');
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
          sealDecisionFinal(cell, 'DECIDING', 'NOT_COMMITTED');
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
      }
      committing = true;
      sqlite.exec('COMMIT');
      if (!alreadyCommittedEarlierTenantStage) {
        sealDecisionFinal(cell, 'DECIDING', 'COMMITTED');
      }
      stageContext.stages.push({
        stage: 'vault-tenant-sql',
        disposition: 'committed',
        originalKey,
      });
      commits.set(core.sqlite, {});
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
      if (decided && !alreadyCommittedEarlierTenantStage) {
        sealDecisionFinal(cell, 'DECIDING', rolledBack ? 'NOT_COMMITTED' : 'UNKNOWN');
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: rolledBack ? 'proved-not-committed' : 'unknown',
          originalKey,
        });
      } else if (alreadyCommittedEarlierTenantStage) {
        stageContext.stages.push({
          stage: 'vault-tenant-sql',
          disposition: 'unknown',
          originalKey,
        });
      } else {
        if (rolledBack) {
          finalizeTenantCellNotCommitted(cell);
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
