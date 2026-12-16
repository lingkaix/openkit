import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads whether a Harness handle row exists for one launch as plain data. */
export function hasHarnessHandleForLaunchEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  launchId: string
): boolean {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite.prepare('SELECT 1 FROM harness_handles WHERE launch_id=?').get(launchId) !== undefined
  );
}

/** Reads the Sandbox drain state and Harness operation state for one launch as plain data. */
export function readSandboxHarnessDrainEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  launchId: string
): { drain: string; operation: string } | undefined {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          `SELECT s.drain_state AS drain, h.operation_state AS operation
          FROM sandbox_runtime_records s JOIN harness_instance_records h
            ON h.sandbox_runtime_id=s.sandbox_runtime_id
          JOIN harness_handles b ON b.harness_instance_id=h.harness_instance_id
          WHERE b.launch_id=?`
        )
        .get(launchId) as { drain: string; operation: string } | undefined
  );
}
