import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import { applyCoreNanoHostAttemptAbandonmentInDb } from '../core-journal-native.js';
import { type CoreDb, openAdmittedWorkspaceReadDb } from '../db.js';
import { readNanoHostRecoveryLease } from '../nanohost-recovery-native.js';

/** Reads one NanoHost recovery lease observation as plain data without passing a SQLite handle. */
export function readAttemptRecoveryLeaseEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  lease: Parameters<typeof readNanoHostRecoveryLease>[1]
) {
  return readTestEvidence(coreDb, (sqlite) => readNanoHostRecoveryLease(sqlite, lease));
}

/** Exercises the Core attempt-abandonment decision with admitted Native and Workspace read handles. */
export function decideAttemptAbandonmentWithReadEvidence(
  coreDb: CoreDb,
  workspaceId: string,
  command: Parameters<typeof applyCoreNanoHostAttemptAbandonmentInDb>[1]
) {
  const reader = openAdmittedWorkspaceReadDb(coreDb.dataRoot, workspaceId);
  try {
    return readTestEvidence(coreDb, (sqlite) =>
      coreDb.sqlite
        .transaction(() =>
          applyCoreNanoHostAttemptAbandonmentInDb(coreDb, command, {
            native: sqlite,
            workspace: reader,
          })
        )
        .immediate()
    );
  } finally {
    reader.sqlite.close();
  }
}
