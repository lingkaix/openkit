import { canonicalJsonText } from '@openkit/protocol';
import type { WorkerBindingProof } from '../../runtime/worker-control-gateway.js';
import {
  mutateAdmittedTestNanoHost,
  readTestEvidence,
} from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';
import { NanoHostWorkerRecoveryState } from '../nanohost-recovery-codecs.js';
import { resolveAdmittedNanoHostFinalBinding } from '../nanohost-worker-binding.js';

/** Moves one backend session's heartbeat deadline into the past to leave live first-final intake. */
export async function expireWorkerBackendSessionHeartbeat(
  coreDb: CoreDb,
  attemptId: string
): Promise<void> {
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    const row = sqlite
      .prepare(
        'SELECT worker_recovery_json AS proof FROM worker_backend_sessions WHERE attempt_id = ?'
      )
      .get(attemptId) as { proof: string };
    const proof = NanoHostWorkerRecoveryState.parse(JSON.parse(row.proof));
    sqlite
      .prepare('UPDATE worker_backend_sessions SET worker_recovery_json = ? WHERE attempt_id = ?')
      .run(
        canonicalJsonText(
          NanoHostWorkerRecoveryState.parse({
            ...proof,
            heartbeatDeadline: new Date(Date.now() - 1_000).toISOString(),
          })
        ),
        attemptId
      );
  });
}

/** Runs the product final-status binding resolver directly against the Native file for decode-refusal tests. */
export function resolveFinalStatusBindingOnEvidence(coreDb: CoreDb, input: WorkerBindingProof) {
  return readTestEvidence(coreDb, (sqlite) =>
    resolveAdmittedNanoHostFinalBinding(coreDb, sqlite, input)
  );
}

/** Reads ordered schema_version and record_json from worker_control_records for unchanged-bytes assertions. */
export function readWorkerControlRecordsSchemaAndJson(
  coreDb: CoreDb
): Array<{ readonly schemaVersion: unknown; readonly record_json: string }> {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          `SELECT schema_version AS schemaVersion, record_json
           FROM worker_control_records ORDER BY sequence`
        )
        .all() as Array<{ readonly schemaVersion: unknown; readonly record_json: string }>
  );
}
