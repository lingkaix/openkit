import { KernelAuditEventSchema } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { requireSchedulerExecutionAttempt } from '../../runtime/execution-attempt-records.js';
import type { StorageResult } from '../core-write-ports.js';
import type { CoreDb } from '../db.js';
import { serverStoragePath } from '../fs-layout.js';
import { ServerOwnerAdmissionError } from '../migrate.js';
import { readAdmittedNanoHostAttempt } from '../nanohost-recovery-native.js';

function withReadOnlySqlite<Value>(
  dbPath: string,
  read: (sqlite: Database.Database) => Value
): Value {
  const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Reads retained Communication pairing-audit relay intents as parsed plain audit events. */
export function readCommunicationPairingAuditEvents(dataRoot: string) {
  return withReadOnlySqlite(serverStoragePath(dataRoot, 'communication'), (sqlite) =>
    sqlite
      .prepare(
        "SELECT event_json FROM communication_intents WHERE kind = 'relay-pairing-audit' ORDER BY sequence"
      )
      .pluck()
      .all()
      .map((json) => KernelAuditEventSchema.parse(JSON.parse(json as string)))
  );
}

/** Reads attempt IDs stored in `worker_backend_sessions` as plain objects. */
export function readNanoHostBackendSessionAttemptIds(nanoHostPath: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite.prepare('SELECT attempt_id FROM worker_backend_sessions').all() as Array<{
        attempt_id: string;
      }>
  );
}

/** Reads raw `worker_backend_sessions` row for one attempt (including deliberately corrupted rows). */
export function readNanoHostRawBackendSession(nanoHostPath: string, attemptId: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id = ?').get(attemptId) as
        | Record<string, unknown>
        | undefined
  );
}

/** Reads `worker_control_records` operation and key pairs as plain objects. */
export function readNanoHostWorkerControlRecords(nanoHostPath: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite.prepare('SELECT operation, record_key FROM worker_control_records').all() as Array<{
        operation: string;
        record_key: string;
      }>
  );
}

/** Reads every retained rejection ID from `worker_control_rejected_evidence` across all Workspaces. */
export function readNanoHostRejectedEvidenceIds(nanoHostPath: string): string[] {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite
        .prepare('SELECT rejection_id FROM worker_control_rejected_evidence ORDER BY rowid')
        .pluck()
        .all() as string[]
  );
}

/** Reads all `worker_image_settlements` rows as plain objects. */
export function readNanoHostImageSettlements(nanoHostPath: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_image_settlements').all() as Array<
        Record<string, unknown>
      >
  );
}

/** Reads digest and native environment JSON for one image settlement request. */
export function readNanoHostImageSettlementDigestRow(nanoHostPath: string, requestId: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT image_digest, native_environment_json FROM worker_image_settlements WHERE request_id = ?'
        )
        .get(requestId) as
        | { image_digest: string; native_environment_json: string | null }
        | undefined
  );
}

/** Reads `worker_storage_bindings` and `sandbox_runtime_records` rows as plain arrays. */
export function readNanoHostStorageAndSandboxRows(nanoHostPath: string) {
  return withReadOnlySqlite(nanoHostPath, (sqlite) => ({
    storage: sqlite.prepare('SELECT * FROM worker_storage_bindings').all() as Array<
      Record<string, unknown>
    >,
    sandbox: sqlite.prepare('SELECT * FROM sandbox_runtime_records').all() as Array<
      Record<string, unknown>
    >,
  }));
}

/** Reads `harness_instance_id` values from `harness_instance_records` as plain strings. */
export function readNanoHostHarnessInstanceIds(nanoHostPath: string) {
  return withReadOnlySqlite(
    nanoHostPath,
    (sqlite) =>
      sqlite
        .prepare('SELECT harness_instance_id FROM harness_instance_records')
        .pluck()
        .all() as string[]
  );
}

/** Reads the admitted NanoHost attempt recovery evidence against Core as plain data. */
export function readNanoHostAdmittedAttemptEvidence(
  coreDb: CoreDb,
  nanoHostPath: string,
  attemptId: string
): StorageResult<'nanohost', ReturnType<typeof readAdmittedNanoHostAttempt>> {
  try {
    return {
      state: 'ready',
      value: withReadOnlySqlite(nanoHostPath, (sqlite) =>
        readAdmittedNanoHostAttempt(
          coreDb,
          sqlite,
          requireSchedulerExecutionAttempt(coreDb, attemptId)
        )
      ),
    };
  } catch (error) {
    if (error instanceof ServerOwnerAdmissionError) {
      return { state: 'unavailable', owner: 'nanohost', reason: error.reason };
    }
    throw error;
  }
}
