import { inspectNanoHostHarnessContinuity } from '../../runtime/nanohost-harness-records.js';
import { getWorkerBackendSession } from '../../runtime/worker-backend-sessions.js';
import { getWorkerStorageBinding } from '../../runtime/worker-storage-bindings.js';
import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads one Native backend-session snapshot as plain data without passing a SQLite handle to tests. */
export function readBackendSessionSnapshot(coreDb: CoreDb, attemptId: string) {
  return readTestEvidence(coreDb, (sqlite) => getWorkerBackendSession({ sqlite }, attemptId));
}

/** Reads one Native storage-binding snapshot as plain data without passing a SQLite handle to tests. */
export function readStorageBindingSnapshot(
  coreDb: CoreDb,
  key: Parameters<typeof getWorkerStorageBinding>[1]
) {
  return readTestEvidence(coreDb, (sqlite) => getWorkerStorageBinding({ sqlite }, key));
}

/** Reads one Native harness continuity snapshot as plain data without passing a SQLite handle to tests. */
export function readHarnessContinuitySnapshot(
  coreDb: CoreDb,
  scope: { readonly launchId: string; readonly threadId: string; readonly workspaceId: string }
) {
  return readTestEvidence(coreDb, (sqlite) =>
    inspectNanoHostHarnessContinuity(coreDb, scope, { sqlite })
  );
}

/** Reads the committed sandbox drain_state row as plain data without passing a SQLite handle to tests. */
export function readSandboxDrainState(coreDb: CoreDb, sandboxBindingRef: string) {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare('SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?')
        .get(sandboxBindingRef) as { drain_state: string } | undefined
  );
}
