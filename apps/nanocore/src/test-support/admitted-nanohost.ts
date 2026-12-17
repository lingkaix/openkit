import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { prepareNanoHostOwner } from '../app.js';
import type { CreateConfiguredTurnExecutorOptions } from '../runtime/turn-executor-factory.js';
import { listWorkerBackendSessions } from '../runtime/worker-backend-session-records.js';
import {
  projectWorkerBinding,
  type WorkerControlTokenBindingInput,
} from '../runtime/worker-control-gateway.js';
import type { WorkerGovernanceTurnExecutorOptions } from '../runtime/worker-governance-turn-executor.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { inspectAcceptedNanoHostFinalInDb } from '../storage/core-journal-native.js';
import type { CoreWriteReadQueryMap, NanoHostSnapshotQuery } from '../storage/core-write-reads.js';
import { type CoreDb, serverStoragePath } from '../storage/db.js';
import { readNanoHostRecoveryLease } from '../storage/nanohost-recovery-native.js';
import { nanoHostStoreDescriptor } from '../storage/nanohost-store-descriptor.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../storage/nanohost-worker-binding.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { resumeDeletedWorkspaceReaping } from '../storage/workspace-lifecycle.js';

/** Provisions a private fixture and joins the real acknowledged Native and Core workers. */
export async function openAdmittedTestNanoHost(coreDb: CoreDb) {
  const { dataRoot } = coreDb;
  const worker = getControlStoreWorkerClient();
  const { path, contentMount } = nativeProductScope(dataRoot, { kind: 'server' });
  await worker.open({
    database: `core:${path}`,
    path,
    dataRoot,
    create: false,
    initialize: 'core',
    productOwner: { kind: 'server' },
    contentMount,
  });
  const provisioned = await worker.provisionServerOwner(dataRoot, nanoHostStoreDescriptor);
  if (provisioned.state !== 'ready') throw new Error(`NanoHost provision: ${provisioned.reason}`);
  return reopenAdmittedTestNanoHost(coreDb);
}

/** Rejoins the persisted Native owner after the fixture's previous generation exits. */
export async function reopenAdmittedTestNanoHost(coreDb: CoreDb) {
  await resumeDeletedWorkspaceReaping(coreDb);
  const storage = await prepareNanoHostOwner(coreDb, { enabled: () => true });
  if (storage.state !== 'ready') throw new Error(`NanoHost admission: ${storage.reason}`);
  latestAdmittedOwners.set(coreDb.dataRoot, storage.value.owner);
  latestAdmittedStorage.set(coreDb.dataRoot, storage.value);
  return storage;
}

type AdmittedTestNanoHostOwner = Extract<
  Awaited<ReturnType<typeof prepareNanoHostOwner>>,
  { state: 'ready' }
>['value']['owner'];
const latestAdmittedOwners = new Map<string, AdmittedTestNanoHostOwner>();
const latestAdmittedStorage = new Map<
  string,
  Extract<Awaited<ReturnType<typeof prepareNanoHostOwner>>, { state: 'ready' }>['value']
>();

/**
 * Returns the latest admitted NanoHost storage of this fixture root, if any: the App's
 * `nativeStorage` selection that production passes with each RuntimeTarget readiness.
 */
export function currentAdmittedTestNanoHostStorage(coreDb: Pick<CoreDb, 'dataRoot'>) {
  return latestAdmittedStorage.get(coreDb.dataRoot);
}

/** Returns the owner of the latest admitted NanoHost opening of this fixture root, if any. */
export function currentAdmittedTestNanoHostOwner(
  coreDb: Pick<CoreDb, 'dataRoot'>
): AdmittedTestNanoHostOwner | undefined {
  return latestAdmittedOwners.get(coreDb.dataRoot);
}

/**
 * Confirms the admitted owner can answer a snapshot.
 * Unavailable stays unavailable: only a ready row passes.
 */
export async function assertAdmittedNanoHostReady(coreDb: Pick<CoreDb, 'dataRoot'>): Promise<void> {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const ready = await owner.readSnapshot('nanohost.available', []);
  switch (ready.state) {
    case 'ready':
      return;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${ready.reason}`);
    default: {
      const unreachable: never = ready;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads one backend session through the admitted owner.
 * A missing owner or an unready snapshot throws. A ready null is a missing row.
 */
export async function readAdmittedBackendSession(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  attemptId: string
) {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot('nanohost.backend-session', { attemptId });
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads one named NanoHost snapshot through the admitted owner.
 * A missing owner or an unready snapshot throws. A ready null is a missing row.
 */
export async function readAdmittedNanoHostNamed<Name extends NanoHostSnapshotQuery>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  name: Name,
  params: Readonly<CoreWriteReadQueryMap[Name]['params']>
): Promise<CoreWriteReadQueryMap[Name]['result']> {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  const result = await owner.readSnapshot(name, params);
  switch (result.state) {
    case 'ready':
      return result.value;
    case 'unavailable':
      throw new Error(`NanoHost fixture read: ${result.reason}`);
    default: {
      const unreachable: never = result;
      throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
    }
  }
}

/**
 * Reads the sandbox runtime rows of one target through the admitted named snapshot.
 * The row is `SandboxRuntimeSnapshotRow`: targetId, sandboxBindingRef, incarnationId,
 * physicalEpoch, ingressSealed. It does not include lifecycle_state or the raw table columns.
 */
export async function readAdmittedSandboxRuntimeRecords(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  targetId: string
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-runtime-records', { targetId });
}

/**
 * Reads the resident Worker of one thread through the admitted named snapshot.
 * Replaces `readAdmittedTestNanoHost(core, (sqlite) => readResidentWorker(sqlite, scope))`.
 */
export async function readAdmittedResidentWorker(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  scope: { readonly workspaceId: string; readonly threadId: string }
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [scope]);
}

/** Reads the lifecycle and drain state columns of one Sandbox runtime row after verifying owner readiness. */
export async function readAdmittedSandboxLifecycleState(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sandboxRuntimeId: string
): Promise<{ state: string; drain: string } | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT lifecycle_state AS state, drain_state AS drain FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
        )
        .get(sandboxRuntimeId) as { state: string; drain: string } | undefined
  );
}

/** Reads the drain state and claim timestamp of one Sandbox runtime row by runtime ID and binding ref. */
export async function readAdmittedSandboxDrainState(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sandboxRuntimeId: string,
  sandboxBindingRef: string
): Promise<{ drain: string; claimedAt: string } | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT drain_state AS drain, updated_at AS claimedAt FROM sandbox_runtime_records WHERE sandbox_runtime_id = ? AND sandbox_binding_ref = ?'
        )
        .get(sandboxRuntimeId, sandboxBindingRef) as
        | { drain: string; claimedAt: string }
        | undefined
  );
}

/** Reads the current Sandbox runtime ID bound to a Sandbox binding ref. */
export async function readAdmittedSandboxRuntimeIdByBinding(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sandboxBindingRef: string
): Promise<string | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT sandbox_runtime_id FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
        )
        .pluck()
        .get(sandboxBindingRef) as string | undefined
  );
}

/**
 * The same binding read without the owner readiness probe, for a test that has paused its
 * writer mid-transaction: the probe is a worker-mediated snapshot read and cannot answer
 * while the worker is frozen, but readiness was already proven before the pause and cannot
 * degrade while the writer is frozen. The evidence read itself is a direct readonly connection.
 */
export async function readAdmittedSandboxRuntimeIdByBindingWhilePaused(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sandboxBindingRef: string
): Promise<string | undefined> {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT sandbox_runtime_id FROM sandbox_runtime_records WHERE sandbox_binding_ref = ?'
        )
        .pluck()
        .get(sandboxBindingRef) as string | undefined
  );
}

/** Reads one raw `worker_backend_sessions` row by attempt ID as plain data. */
export async function readAdmittedRawBackendSessionRow(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  attemptId: string
): Promise<Record<string, unknown> | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite.prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id = ?').get(attemptId) as
        | Record<string, unknown>
        | undefined
  );
}

/** Reads the full resident NanoHost evidence tables as plain data for no-allocation recovery assertions. */
export async function readAdmittedResidentEvidenceSnapshot(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  predecessorAttemptId: string | undefined
) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => ({
    predecessorBackend: predecessorAttemptId
      ? sqlite
          .prepare('SELECT * FROM worker_backend_sessions WHERE attempt_id = ?')
          .get(predecessorAttemptId)
      : null,
    sandboxes: sqlite.prepare('SELECT * FROM sandbox_runtime_records ORDER BY rowid').all(),
    harnesses: sqlite.prepare('SELECT * FROM harness_instance_records ORDER BY rowid').all(),
    runtimeBindings: sqlite
      .prepare('SELECT * FROM harness_residency ORDER BY harness_handle_id, participant_id')
      .all(),
    storageBindings: sqlite.prepare('SELECT * FROM worker_storage_bindings ORDER BY rowid').all(),
    storageContributors: sqlite
      .prepare('SELECT * FROM worker_storage_contributors ORDER BY rowid')
      .all(),
  }));
}

/** Lists all retained `worker_backend_sessions` rows through the admitted NanoHost evidence seam. */
export async function readAdmittedBackendSessions(coreDb: Pick<CoreDb, 'dataRoot'>) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => listWorkerBackendSessions({ sqlite }));
}

/** Inspects the accepted NanoHost final state for one attempt against Core and NanoHost evidence. */
export async function readAdmittedAcceptedFinalState(coreDb: CoreDb, attemptId: string) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) => inspectAcceptedNanoHostFinalInDb(coreDb, sqlite, attemptId).state
  );
}

/** Reads one NanoHost recovery lease projection after verifying the admitted owner is ready. */
export async function readAdmittedRecoveryLease(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  lease: Parameters<typeof readNanoHostRecoveryLease>[1]
) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => readNanoHostRecoveryLease(sqlite, lease));
}

/** Counts `worker_control_records` rows matching an optional operation, key, or Turn filter. */
export async function readAdmittedWorkerControlRecordCount(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: {
    readonly operation?: string;
    readonly recordKey?: string;
    readonly turnId?: string;
    readonly operations?: readonly string[];
  } = {}
): Promise<{ count: number }> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.operation !== undefined) {
      clauses.push('operation = ?');
      params.push(filter.operation);
    }
    if (filter.recordKey !== undefined) {
      clauses.push('record_key = ?');
      params.push(filter.recordKey);
    }
    if (filter.turnId !== undefined) {
      clauses.push('turn_id = ?');
      params.push(filter.turnId);
    }
    if (filter.operations !== undefined && filter.operations.length > 0) {
      clauses.push(`operation IN (${filter.operations.map(() => '?').join(', ')})`);
      params.push(...filter.operations);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return sqlite
      .prepare(`SELECT COUNT(*) AS count FROM worker_control_records${where}`)
      .get(...params) as { count: number };
  });
}

/** Counts `worker_control_sequence_fingerprints` rows matching an operation, sequence, or Turn filter. */
export async function readAdmittedWorkerControlFingerprintCount(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: {
    readonly operation?: string;
    readonly sequence?: number;
    readonly turnId?: string;
    readonly operations?: readonly string[];
  } = {}
): Promise<{ count: number }> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.operation !== undefined) {
      clauses.push('operation = ?');
      params.push(filter.operation);
    }
    if (filter.sequence !== undefined) {
      clauses.push('sequence = ?');
      params.push(filter.sequence);
    }
    if (filter.turnId !== undefined) {
      clauses.push('turn_id = ?');
      params.push(filter.turnId);
    }
    if (filter.operations !== undefined && filter.operations.length > 0) {
      clauses.push(`operation IN (${filter.operations.map(() => '?').join(', ')})`);
      params.push(...filter.operations);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return sqlite
      .prepare(`SELECT COUNT(*) AS count FROM worker_control_sequence_fingerprints${where}`)
      .get(...params) as { count: number };
  });
}

/** Reads all retained `worker_control_records` summaries ordered by operation. */
export async function readAdmittedWorkerControlRecordSummaries(
  coreDb: Pick<CoreDb, 'dataRoot'>
): Promise<Array<{ operation: string; recordKey: string; sequence: number; recordJson: string }>> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT operation, record_key AS recordKey, sequence, record_json AS recordJson FROM worker_control_records ORDER BY operation'
        )
        .all() as Array<{
        operation: string;
        recordKey: string;
        sequence: number;
        recordJson: string;
      }>
  );
}

/** Reads retained sequence fingerprints for one package snapshot and operation ordered by sequence. */
export async function readAdmittedWorkerControlFingerprints(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: { readonly packageSnapshotId: string; readonly operation: string }
): Promise<Array<{ sequence: number; fingerprint: string }>> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT sequence, fingerprint FROM worker_control_sequence_fingerprints WHERE package_snapshot_id = ? AND operation = ? ORDER BY sequence'
        )
        .all(filter.packageSnapshotId, filter.operation) as Array<{
        sequence: number;
        fingerprint: string;
      }>
  );
}

/** Reads retained worker-control records for one package snapshot and operation ordered by sequence. */
export async function readAdmittedWorkerControlPackageRecords(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: { readonly packageSnapshotId: string; readonly operation: string }
): Promise<Array<{ sequence: number; recordJson: string }>> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT sequence, record_json AS recordJson FROM worker_control_records WHERE package_snapshot_id = ? AND operation = ? ORDER BY sequence'
        )
        .all(filter.packageSnapshotId, filter.operation) as Array<{
        sequence: number;
        recordJson: string;
      }>
  );
}

/** Reads one retained worker-control receipt row by package snapshot, operation, and record key. */
export async function readAdmittedWorkerControlReceipt(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: {
    readonly packageSnapshotId: string;
    readonly operation: string;
    readonly recordKey: string;
  }
): Promise<{ acceptedAt: string; recordJson: string } | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT accepted_at AS acceptedAt, record_json AS recordJson FROM worker_control_records WHERE package_snapshot_id = ? AND operation = ? AND record_key = ?'
        )
        .get(filter.packageSnapshotId, filter.operation, filter.recordKey) as
        | { acceptedAt: string; recordJson: string }
        | undefined
  );
}

/** Reads grouped record and fingerprint counts by operation for one Turn's event/final operations. */
export async function readAdmittedWorkerControlTurnOperationCounts(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  turnId: string
): Promise<{
  records: Array<{ operation: string; count: number }>;
  fingerprints: Array<{ operation: string; count: number }>;
}> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => ({
    records: sqlite
      .prepare(
        `SELECT operation, COUNT(*) AS count
           FROM worker_control_records
          WHERE turn_id = ? AND operation IN ('event_append', 'final_status')
          GROUP BY operation
          ORDER BY operation`
      )
      .all(turnId) as Array<{ operation: string; count: number }>,
    fingerprints: sqlite
      .prepare(
        `SELECT operation, COUNT(*) AS count
           FROM worker_control_sequence_fingerprints
          WHERE turn_id = ? AND operation IN ('event_append', 'final_status')
          GROUP BY operation
          ORDER BY operation`
      )
      .all(turnId) as Array<{ operation: string; count: number }>,
  }));
}

/** Reads one retained worker-control record payload for a Turn and operation. */
export async function readAdmittedWorkerControlTurnRecord(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  filter: { readonly turnId: string; readonly operation: string }
): Promise<{ recordJson: string } | undefined> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'SELECT record_json AS recordJson FROM worker_control_records WHERE turn_id = ? AND operation = ?'
        )
        .get(filter.turnId, filter.operation) as { recordJson: string } | undefined
  );
}

/** Reads all retained `record_json` rows for one worker-control operation. */
export async function readAdmittedWorkerControlOperationRecordJsons(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  operation: string
): Promise<Array<{ record_json: string }>> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare('SELECT record_json FROM worker_control_records WHERE operation = ?')
        .all(operation) as Array<{ record_json: string }>
  );
}

/** Reads all sequenced worker-control fingerprints and records ordered by operation. */
export async function readAdmittedWorkerControlSequencedEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>
): Promise<{
  fingerprints: Array<{ fingerprint: string; operation: string }>;
  records: Array<{ operation: string; recordJson: string }>;
}> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => ({
    fingerprints: sqlite
      .prepare(
        'SELECT operation, fingerprint FROM worker_control_sequence_fingerprints ORDER BY operation'
      )
      .all() as Array<{ fingerprint: string; operation: string }>,
    records: sqlite
      .prepare(
        'SELECT operation, record_json AS recordJson FROM worker_control_records ORDER BY operation'
      )
      .all() as Array<{ operation: string; recordJson: string }>,
  }));
}

/** Reads one rejected worker-control evidence row by launch ID. */
export async function readAdmittedRejectedEvidenceByLaunch(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  launchId: string
): Promise<
  | {
      errorCode: string;
      httpStatus: number;
      operation: string;
      route: string;
      threadId: string;
    }
  | undefined
> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          `SELECT route, operation, error_code AS errorCode, http_status AS httpStatus, thread_id AS threadId
             FROM worker_control_rejected_evidence
            WHERE launch_id = ?`
        )
        .get(launchId) as
        | {
            errorCode: string;
            httpStatus: number;
            operation: string;
            route: string;
            threadId: string;
          }
        | undefined
  );
}

/** Counts every row in `worker_control_rejected_evidence` across all Workspaces. */
export async function readAdmittedRejectedEvidenceCount(
  coreDb: Pick<CoreDb, 'dataRoot'>
): Promise<number> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      (
        sqlite.prepare('SELECT COUNT(*) AS count FROM worker_control_rejected_evidence').get() as {
          count: number;
        }
      ).count
  );
}

/** Reads every row in `worker_control_rejected_evidence` across all Workspaces as plain data. */
export async function readAdmittedAllRejectedEvidenceRows(
  coreDb: Pick<CoreDb, 'dataRoot'>
): Promise<unknown[]> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) =>
    sqlite.prepare('SELECT * FROM worker_control_rejected_evidence').all()
  );
}

/**
 * Resolves a Worker control token binding through the real product resolver at an explicit
 * caller clock (used when tests advance fake timers on Main beyond the worker thread clock).
 */
export async function readAdmittedWorkerTokenBinding(
  coreDb: CoreDb,
  input: WorkerControlTokenBindingInput,
  now = new Date().toISOString()
) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) =>
    resolveAdmittedNanoHostWorkerBinding(coreDb, sqlite, projectWorkerBinding(input), now)
  );
}

/**
 * The callback reader is not an admitted owner read.
 * A zero-argument callback is the readiness fence; callers use `assertAdmittedNanoHostReady`.
 * A callback that needs rows needs a named snapshot.
 */
export function readAdmittedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Value {
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner) throw new Error('NanoHost fixture read: missing');
  if (query.length === 0) {
    throw new Error('NanoHost fixture read: await assertAdmittedNanoHostReady.');
  }
  throw new Error('NanoHost fixture read requires a named snapshot.');
}

/** Object-blob rows belong to Core. Count them when the test-only row-read seam is posted. */
export function countAdmittedTestNanoHostObjectBlobs(_coreDb: CoreDb): Promise<number> {
  return Promise.reject(new Error('Core object-blob rows wait for the test-only row-read seam.'));
}

/**
 * Reads fixture evidence after any production NanoHost write in flight has been acknowledged.
 * A fixture Harness polls like the real Harness; the admitted reader refuses reads during a pending write.
 */
export async function readAdmittedTestNanoHostSettled<Value>(
  coreDb: CoreDb,
  query: (sqlite: Database.Database) => Value
): Promise<Value> {
  for (let attempt = 0; ; attempt += 1) {
    const owner = currentAdmittedTestNanoHostOwner(coreDb);
    if (owner) {
      const ready = await owner.readSnapshot('nanohost.available', []);
      if (ready.state === 'ready') {
        if (query.length === 0) {
          const fence = query as (connection?: Database.Database) => Value;
          return fence();
        }
        throw new Error('NanoHost fixture read requires a named snapshot.');
      }
      if (attempt >= 1000) {
        if (ready.state === 'unavailable') {
          throw new Error(`NanoHost fixture read: ${ready.reason}`);
        }
        const unreachable: never = ready;
        throw new Error(`NanoHost fixture read: ${String(unreachable)}`);
      }
    } else if (attempt >= 1000) {
      throw new Error('NanoHost fixture read: missing');
    }
    await delay(5);
  }
}

/**
 * Assertion read of one committed NanoHost aggregate.
 * Opens a separate read-only handle on the NanoHost file, runs the query, and closes it.
 */
export function readAdmittedNanoHostAggregate<Row>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  sql: string
): Row {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return sqlite.prepare(sql).get() as Row;
  } finally {
    sqlite.close();
  }
}

/**
 * Test-only read of the NanoHost file.
 * Opens a separate read-only handle, runs the read, and closes it.
 * The value feeds expect() or a stock or modeled NanoHost peer's own state.
 * It does not replace a product answer, does not become the expected value of a product reply, and does not feed admission.
 */
export function readTestEvidence<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  read: (sqlite: Database.Database) => Value
): Value {
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return read(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes fixture bytes while the test owns an admitted NanoHost opening and has paused its writers. */
export async function mutateAdmittedTestNanoHost<Value>(
  coreDb: CoreDb,
  mutate: (sqlite: Database.Database) => Value
): Promise<Value> {
  await assertAdmittedNanoHostReady(coreDb);
  const sqlite = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
    fileMustExist: true,
  });
  try {
    return sqlite.transaction(mutate).immediate(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes only the original storage revision for the inspection use-site control. */
export async function bumpAdmittedTestStorageRevision(
  coreDb: CoreDb,
  { storageRef, revision }: { storageRef: string; revision: number }
): Promise<number> {
  return await mutateAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(
          'UPDATE worker_storage_bindings SET revision=revision+1 WHERE storage_ref=? AND revision=?'
        )
        .run(storageRef, revision).changes
  );
}

async function openStoppedTestNanoHost(coreDb: Pick<CoreDb, 'dataRoot'>) {
  // A ready snapshot is a live owner. Unavailable is not a ready opening, so the stopped file remains readable.
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (owner) {
    const opening = await owner.readSnapshot('nanohost.available', []);
    if (opening.state === 'ready') throw new Error('NanoHost fixture root is not stopped.');
  }
  return new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), { fileMustExist: true });
}

/**
 * Reads the NanoHost file of a stopped fixture root (after its owner stopped, before a restart reopens it).
 * After K8 this evidence lives only in the NanoHost file, which a stopped root has not opened.
 */
export async function readStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  query: (sqlite: Database.Database) => Value
): Promise<Value> {
  const sqlite = await openStoppedTestNanoHost(coreDb);
  try {
    return sqlite.transaction(query).deferred(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Changes the NanoHost bytes of a stopped fixture root: the deliberate at-rest fault of a stopped owner. */
export async function mutateStoppedTestNanoHost<Value>(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  mutate: (sqlite: Database.Database) => Value
): Promise<Value> {
  const sqlite = await openStoppedTestNanoHost(coreDb);
  try {
    return sqlite.transaction(mutate).immediate(sqlite);
  } finally {
    sqlite.close();
  }
}

/** Seeds an exact fixture through a short-lived connection to the admitted NanoHost file. */
export async function seedAdmittedTestNanoHost(
  coreDb: CoreDb,
  seed: (sqlite: Database.Database) => void
) {
  const storage = await openAdmittedTestNanoHost(coreDb);
  await mutateAdmittedTestNanoHost(coreDb, seed);
  return storage;
}

/**
 * The App's NanoHost recovery joins of the configured Worker lifecycle runtime (`app.ts`, keep identical):
 * fixtures that build the runtime by hand pass the same admitted owner entries production passes.
 * @param storage Ready admitted NanoHost storage of the fixture root.
 */
export function testNanoHostRecoveryJoins(storage: {
  value: { owner: AdmittedTestNanoHostOwner };
}) {
  const { owner } = storage.value;
  return {
    owner: { state: 'ready', value: owner },
    admitSubmission: owner.firstSubmission,
    harnessTurnLifecycle: owner.harnessTurnLifecycle,
    idleSandbox: {
      writeIdleHarnessDrain: owner.writeIdleHarnessDrain,
      releaseStorage: owner.releaseIdleSandboxStorage,
    },
    releaseTerminalScopes: owner.releaseTerminalScopes,
    writeStorageAttachment: owner.writeStorageAttachment,
    commitCloseout: owner.classifyRecovery,
  } satisfies NonNullable<CreateConfiguredTurnExecutorOptions['nanoHostRecovery']>;
}

/**
 * The configured factory's admitted NanoHost joins of the Worker executor (`turn-executor-factory.ts`, keep
 * identical): fixtures that construct `WorkerGovernanceTurnExecutor` by hand pass what the factory passes.
 * @param storage Ready admitted NanoHost storage of the fixture root.
 */
export function testWorkerExecutorNanoHostJoins(storage: {
  value: { owner: AdmittedTestNanoHostOwner };
}) {
  const joins = testNanoHostRecoveryJoins(storage);
  return {
    readNanoHostEnvironment: storage.value.owner.readSnapshot,
    admitNanoHostSubmission: joins.admitSubmission,
    commitNanoHostCloseout: joins.commitCloseout,
    releaseTerminalScopes: joins.releaseTerminalScopes,
  } satisfies Partial<WorkerGovernanceTurnExecutorOptions>;
}
