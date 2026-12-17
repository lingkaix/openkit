import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads retained worker-control records and sequence fingerprints from the Native journal. */
export function readWorkerControlRebuildEvidence(coreDb: CoreDb): {
  readonly records: unknown[];
  readonly sequences: unknown[];
} {
  return readTestEvidence(coreDb, (sqlite) => ({
    records: sqlite.prepare('SELECT * FROM worker_control_records ORDER BY rowid').all(),
    sequences: sqlite
      .prepare('SELECT * FROM worker_control_sequence_fingerprints ORDER BY rowid')
      .all(),
  }));
}
