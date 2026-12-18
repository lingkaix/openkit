import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Counts stopped Sandbox runtime rows for one incarnation in the admitted NanoHost file. */
export function countStoppedSandboxRuntimeRecords(
  coreDb: CoreDb,
  sandboxRuntimeId: string
): number {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          "SELECT count(*) FROM sandbox_runtime_records WHERE sandbox_runtime_id=? AND lifecycle_state='stopped'"
        )
        .pluck()
        .get(sandboxRuntimeId) as number
  );
}
