import {
  readOperatorCauseField,
  registerOperatorCauseProjector,
} from '@openkit/protocol/operator-cause-log';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { BootConfigError } from '../config/mode.js';
import { ControlStoreBusyError, ControlStoreNoSpaceError } from './control-store-errors.js';

export {
  type ControlStoreBusyCheckpointProgress,
  type ControlStoreBusyDiagnostic,
  ControlStoreBusyError,
  type ControlStoreBusyLimitingCondition,
  ControlStoreNoSpaceError,
  controlStoreBusyMessage,
  isControlStoreUnavailableError,
} from './control-store-errors.js';

/** Measured admission and checkpoint budgets for one owning control database. */
export interface ControlStoreBudget {
  readonly checkpointBytes: number;
  readonly checkpointAgeMs: number;
  readonly maxWalBytes: number;
  readonly maxWalAgeMs: number;
  readonly maxReadMs: number;
}

/** Initial qualification profile; final limits require the concurrent-load evidence. */
export const CONTROL_STORE_BUDGET: ControlStoreBudget = {
  checkpointBytes: 8 * 1024 * 1024,
  checkpointAgeMs: 1000,
  maxWalBytes: 32 * 1024 * 1024,
  maxWalAgeMs: 5000,
  maxReadMs: 250,
};

registerOperatorCauseProjector(Database.SqliteError, (error) => {
  const code = readOperatorCauseField(error, 'code');
  return {
    class: 'SqliteError',
    code: typeof code === 'string' && /^SQLITE_[A-Z0-9_]+$/.test(code) ? code : 'unknown',
    message: '[redacted]',
  };
});

/** Keep driver failures out of domain refusals. A wrapper's own application code
 * cannot hide the first SQLite code, including an unrecognized extended code. A failed migration
 * already has its outcome: the code under it can come from the rollback, and decides nothing. */
export function controlStoreDriverFailure(
  error: unknown
): ControlStoreBusyError | ControlStoreNoSpaceError | string | undefined {
  const seen = new Set<object>();
  let cause = error;
  while (cause !== null && typeof cause === 'object' && seen.size < 8 && !seen.has(cause)) {
    seen.add(cause);
    if (cause instanceof BootConfigError) return undefined;
    if (cause instanceof ControlStoreBusyError || cause instanceof ControlStoreNoSpaceError)
      return cause;
    const code = 'code' in cause ? cause.code : undefined;
    if (typeof code === 'string' && (code.startsWith('SQLITE_') || code === 'ENOSPC')) return code;
    cause = 'cause' in cause ? cause.cause : undefined;
  }
  return undefined;
}

/** Current physical WAL size and conservative age since its last complete checkpoint. */
export interface ControlStorePressure {
  readonly walBytes: number;
  readonly walAgeMs: number;
}

/** SQLite's observed checkpoint progress, not proof that an external effect completed. */
export interface ControlCheckpoint extends ControlStorePressure {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

/**
 * Applies owned-connection durability without converting an existing database.
 *
 * Incremental auto-vacuum must precede the first schema page. Existing authority
 * keeps its format; the authorized reset supplies fresh databases at cutover.
 *
 * @param sqlite Owned writable connection outside a transaction.
 */
export function configureOwnedSqlite(sqlite: Database.Database): void {
  if (sqlite.inTransaction) throw new Error('Database configuration requires no transaction.');
  const orm = drizzle(sqlite);
  const pageCountRow = orm.get<{ readonly page_count: number }>(sql`PRAGMA page_count`);
  if ((pageCountRow?.page_count ?? 0) === 0) {
    orm.run(sql`PRAGMA auto_vacuum = INCREMENTAL`);
  }
  orm.run(sql`PRAGMA secure_delete = ON`);
  orm.run(sql`PRAGMA journal_mode = WAL`);
  orm.run(sql`PRAGMA synchronous = FULL`);
  orm.run(sql`PRAGMA foreign_keys = ON`);
}
