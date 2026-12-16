import {
  mutateAdmittedTestNanoHost,
  readTestEvidence,
} from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Arms reconnect on one Native backend session recovery record, bounded by the attempt deadline. */
export async function armWorkerBackendSessionAwaitingReconnect(
  coreDb: CoreDb,
  attemptId: string,
  recoveryDeadline: string
): Promise<void> {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        `UPDATE worker_backend_sessions SET worker_recovery_json = json_set(worker_recovery_json,
           '$.recoveryState', 'awaiting-reconnect', '$.recoveryDeadline', ?)
         WHERE attempt_id = ?`
      )
      .run(recoveryDeadline, attemptId)
  );
}

/** Reads ordered accepted heartbeat sequences from the NanoHost worker-control fingerprint journal. */
export function readWorkerControlHeartbeatSequences(coreDb: CoreDb): { sequence: number }[] {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          "SELECT sequence FROM worker_control_sequence_fingerprints WHERE operation='heartbeat' ORDER BY sequence"
        )
        .all() as { sequence: number }[]
  );
}

/** Reads retained worker-control record and fingerprint payloads for secret-leak assertions. */
export function readWorkerControlRetainedJournalJson(coreDb: CoreDb): { record_json: string }[] {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          `SELECT record_json FROM worker_control_records
           UNION ALL
           SELECT fingerprint AS record_json FROM worker_control_sequence_fingerprints`
        )
        .all() as { record_json: string }[]
  );
}
