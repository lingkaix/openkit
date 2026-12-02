import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readProduct } from '../control-store-product-records.js';
import { openWorkspaceReadDb, type WorkspaceDb } from '../db.js';
import { clonePlacementRecordHistory } from './nanohost-placement-witness.js';

type SqliteOwner = { readonly sqlite: Database.Database };

/** Mutable fixture owner passed as an opaque storage owner to the production record functions. */
export interface WorkerStartBindingOwner {
  sqlite: Database.Database;
  readonly path: string;
}

/** Opens and migrates the private NanoHost extension owner used by Worker start binding fixtures. */
export function createWorkerStartBindingOwner(path: string): WorkerStartBindingOwner {
  const sqlite = new Database(path);
  try {
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(
        new URL('../../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return { sqlite, path };
}

/** Opens a query-only independent observer of the same extension owner. */
export function openWorkerStartBindingOwnerReader(path: string): WorkerStartBindingOwner {
  return { sqlite: new Database(path, { fileMustExist: true, readonly: true }), path };
}

/** Closes the exact fixture handle when it remains open. */
export function closeWorkerStartBindingOwner(owner: WorkerStartBindingOwner): void {
  if (owner.sqlite.open) owner.sqlite.close();
}

/** Reopens the writable fixture owner at its original path after a simulated Native restart. */
export function reopenWorkerStartBindingOwner(owner: WorkerStartBindingOwner): void {
  closeWorkerStartBindingOwner(owner);
  owner.sqlite = new Database(owner.path, { fileMustExist: true });
}

/** Runs one already composed storage-owner write in the same SQLite transaction boundary used by the caller. */
export function transactWorkerStartBindingStorage<Value>(
  owner: SqliteOwner,
  write: () => Value
): Value {
  return owner.sqlite.transaction(write)();
}

/** Exact command facts needed by the Worker start tests after the real dispatch writer returns. */
export interface WorkerStartHarnessCommand {
  readonly harnessInstanceId: string;
  readonly operationId: string;
  readonly schemaVersion: number;
  readonly sequence: number;
}

/**
 * Runs the real dispatch writer in a worker-thread owner transaction.
 * The positive Native submission writer is closed to main-thread direct writes.
 */
export async function dispatchWorkerStartHarnessOperation(input: {
  readonly dataRoot: string;
  readonly ownerPath: string;
  readonly sandboxIntegrationBindingRef: string;
  readonly observedAt: string;
}): Promise<WorkerStartHarnessCommand | null> {
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const Database = require(workerData.sqliteModule);
      const [records, db] = await Promise.all([
        import(workerData.recordsModule),
        import(workerData.dbModule),
      ]);
      const ownerSqlite = new Database(workerData.ownerPath, { fileMustExist: true });
      let coreDb;
      try {
        ownerSqlite.pragma('foreign_keys = ON');
        const owner = { sqlite: ownerSqlite };
        coreDb = db.openCoreDb(workerData.dataRoot);
        const value = ownerSqlite.transaction(() =>
          records.dispatchNanoHostHarnessOperation(
            coreDb,
            {
              sandboxIntegrationBindingRef: workerData.sandboxIntegrationBindingRef,
              now: () => workerData.observedAt,
            },
            { owner }
          )
        ).immediate();
        parentPort.postMessage({ ok: true, value });
      } catch (error) {
        parentPort.postMessage({
          ok: false,
          message: error && error.message ? error.message : String(error),
          code: error && error.code,
          reasonCode: error && error.reasonCode,
        });
      } finally {
        ownerSqlite.close();
        if (coreDb) coreDb.sqlite.close();
      }
    })().catch((error) => {
      parentPort.postMessage({ ok: false, message: error && error.message ? error.message : String(error) });
    });
    `,
    {
      eval: true,
      workerData: {
        dataRoot: input.dataRoot,
        ownerPath: input.ownerPath,
        sandboxIntegrationBindingRef: input.sandboxIntegrationBindingRef,
        observedAt: input.observedAt,
        sqliteModule: createRequire(import.meta.url).resolve('better-sqlite3'),
        recordsModule: new URL('../../../dist/runtime/nanohost-harness-records.js', import.meta.url)
          .href,
        dbModule: new URL('../../../dist/storage/db.js', import.meta.url).href,
      },
    }
  );
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: WorkerStartHarnessCommand | null) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value ?? null);
    };
    worker.once(
      'message',
      (reply: {
        readonly ok: boolean;
        readonly value?: WorkerStartHarnessCommand | null;
        readonly message?: string;
        readonly code?: string;
        readonly reasonCode?: string;
      }) => {
        if (reply.ok) finish(undefined, reply.value ?? null);
        else {
          const error = new Error(reply.message ?? 'NanoHost dispatch worker failed.');
          if (reply.code) Object.assign(error, { code: reply.code });
          if (reply.reasonCode) Object.assign(error, { reasonCode: reply.reasonCode });
          finish(error);
        }
      }
    );
    worker.once('error', (error) =>
      finish(error instanceof Error ? error : new Error(String(error)))
    );
    worker.once('exit', (code) => {
      if (code !== 0) finish(new Error(`NanoHost dispatch worker exited with code ${code}.`));
      else finish();
    });
  });
}

/** Opens the existing Workspace product reader without creating layout, schema, or authority. */
export function openWorkerStartWorkspaceReader(dataRoot: string, workspaceId: string): WorkspaceDb {
  return openWorkspaceReadDb(dataRoot, workspaceId);
}

/** Reads one AgentSession product through its owning Workspace reader. */
export function readWorkerStartAgentSessionProduct(
  reader: WorkspaceDb,
  workspaceId: string,
  agentSessionId: string
): ReturnType<typeof readProduct> {
  return readProduct(
    reader.sqlite,
    { kind: 'workspace', workspaceId },
    'agent-session',
    agentSessionId
  );
}

/** Copies the sole configured RuntimeTarget as the separate fixture target required by a foreign-placement fault. */
export function cloneWorkerStartRuntimeTargetFault(
  owner: SqliteOwner,
  sourceTargetId: string,
  targetId: string
): void {
  const changed = owner.sqlite
    .prepare(
      `INSERT INTO nanohost_runtime_targets (
        target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
        ready, fresh_empty, physical_epoch, observed_at, slot_count
      ) SELECT ?, identity_id, deployment_id, connection_generation, predecessor_fenced,
        ready, fresh_empty, physical_epoch, observed_at, slot_count
      FROM nanohost_runtime_targets WHERE target_id = ?`
    )
    .run(targetId, sourceTargetId);
  if (changed.changes !== 1)
    throw new Error(`Expected one RuntimeTarget fixture copy; changed ${changed.changes}.`);
}

/** Reads the exact Harness operation projection used to prove queue publication or rollback. */
export function readWorkerStartHarnessOperationState(
  owner: SqliteOwner,
  harnessInstanceId: string
): { operation_state: string; next_sequence: number } | undefined {
  return owner.sqlite
    .prepare(
      'SELECT operation_state, next_sequence FROM harness_instance_records WHERE harness_instance_id = ?'
    )
    .get(harnessInstanceId) as { operation_state: string; next_sequence: number } | undefined;
}

/** Counts every retained Worker start binding in the private fixture owner. */
export function countWorkerStartBindings(owner: SqliteOwner): number {
  return owner.sqlite.prepare('SELECT count(*) FROM worker_start_bindings').pluck().get() as number;
}

/** Counts every retained storage participant in the private fixture owner. */
export function countWorkerStartStorageParticipants(owner: SqliteOwner): number {
  return owner.sqlite
    .prepare('SELECT count(*) FROM worker_storage_participants')
    .pluck()
    .get() as number;
}

/** Writes a retained release flag that is deliberately not a real stop or Writer-release proof. */
export function writeWorkerStartNegativeReleaseProofFault(
  owner: SqliteOwner,
  admissionAttemptId: string
): void {
  const changed = owner.sqlite
    .prepare(
      'UPDATE worker_storage_participants SET release_proof_ref=? WHERE admission_attempt_id=?'
    )
    .run('negative-control-only', admissionAttemptId);
  if (changed.changes !== 1)
    throw new Error(`Expected one negative release-proof fault; changed ${changed.changes}.`);
}

/** Reads the raw Native handle state and digest without translating them into product state. */
export function readWorkerStartNativeHandle(
  owner: SqliteOwner,
  agentSessionId: string
): { state: string; digest: string | null } | undefined {
  return owner.sqlite
    .prepare(
      `SELECT native_handle_state AS state, native_handle_digest AS digest
       FROM agent_session_runtime_bindings WHERE agent_session_id = ?`
    )
    .get(agentSessionId) as { state: string; digest: string | null } | undefined;
}

/** Reads the Harness active-Turn count used by terminal receipt accounting assertions. */
export function readWorkerStartHarnessActiveTurnCount(
  owner: SqliteOwner,
  harnessInstanceId: string
): number {
  return owner.sqlite
    .prepare('SELECT active_turn_count FROM harness_instance_records WHERE harness_instance_id = ?')
    .pluck()
    .get(harnessInstanceId) as number;
}

/** Reads the Harness open-session count used by close consumption assertions. */
export function readWorkerStartHarnessOpenSessionCount(
  owner: SqliteOwner,
  harnessInstanceId: string
): number {
  return owner.sqlite
    .prepare(
      'SELECT open_session_count FROM harness_instance_records WHERE harness_instance_id = ?'
    )
    .pluck()
    .get(harnessInstanceId) as number;
}

/** Changes only the retained Native digest to create a post-ACK mismatch fault. */
export function writeWorkerStartNativeHandleDigestFault(
  owner: SqliteOwner,
  agentSessionId: string,
  digest: string
): void {
  const changed = owner.sqlite
    .prepare(
      'UPDATE agent_session_runtime_bindings SET native_handle_digest = ? WHERE agent_session_id = ?'
    )
    .run(digest, agentSessionId);
  if (changed.changes !== 1)
    throw new Error(`Expected one Native digest fault; changed ${changed.changes}.`);
}

/** Removes exactly one Worker start binding as a post-ACK durability fault. */
export function deleteWorkerStartBindingFault(owner: SqliteOwner, startOperationId: string): void {
  owner.sqlite
    .prepare('DELETE FROM worker_start_bindings WHERE start_operation_id = ?')
    .run(startOperationId);
}

/** Points one Worker start binding at a sibling valid work slot without changing either slot limit. */
export function writeWorkerStartBindingWorkSlotFault(
  owner: SqliteOwner,
  startOperationId: string,
  workSlotRef: string
): void {
  owner.sqlite
    .prepare('UPDATE worker_start_bindings SET work_slot_ref = ? WHERE start_operation_id = ?')
    .run(workSlotRef, startOperationId);
}

/** Points one Worker start binding at a foreign valid placement and work slot. */
export function writeWorkerStartBindingPlacementFault(
  owner: SqliteOwner,
  input: {
    readonly startOperationId: string;
    readonly sandboxRuntimeId: string;
    readonly workSlotRef: string;
  }
): void {
  owner.sqlite
    .prepare(
      'UPDATE worker_start_bindings SET sandbox_runtime_id = ?, work_slot_ref = ? WHERE start_operation_id = ?'
    )
    .run(input.sandboxRuntimeId, input.workSlotRef, input.startOperationId);
}

/** Copies one placement as released same-target history for a resident-Sandbox confusion fault. */
export function writeWorkerStartReleasedPlacementHistoryFault(
  owner: SqliteOwner,
  input: {
    readonly sourceSandboxRuntimeId: string;
    readonly historicalRuntimeId: string;
    readonly providerAddress: string;
    readonly createAttemptId: string;
  }
): void {
  clonePlacementRecordHistory(owner.sqlite, input.sourceSandboxRuntimeId, {
    sandbox_runtime_id: input.historicalRuntimeId,
    provider_address: input.providerAddress,
    create_attempt_id: input.createAttemptId,
    create_operation_id: 'historical-create',
    sandbox_binding_ref: 'historical-binding',
    sandbox_integration_binding_ref: 'historical-integration-binding',
    release_proof_ref: 'historical-release-proof',
  });
}

/** Points one Worker start binding at different retained Sandbox history. */
export function writeWorkerStartBindingSandboxFault(
  owner: SqliteOwner,
  startOperationId: string,
  sandboxRuntimeId: string
): void {
  owner.sqlite
    .prepare('UPDATE worker_start_bindings SET sandbox_runtime_id = ? WHERE start_operation_id = ?')
    .run(sandboxRuntimeId, startOperationId);
}

/** Counts unreleased placement rows for one storage ref after historical-row injection. */
export function countWorkerStartUnreleasedPlacements(
  owner: SqliteOwner,
  storageRef: string
): number {
  return owner.sqlite
    .prepare(
      'SELECT count(*) FROM sandbox_runtime_records WHERE storage_ref = ? AND release_proof_ref IS NULL'
    )
    .pluck()
    .get(storageRef) as number;
}

/** Reads whether one AgentSession runtime binding row remains present. */
export function hasWorkerStartAgentSessionBinding(
  owner: SqliteOwner,
  agentSessionId: string
): boolean {
  return (
    owner.sqlite
      .prepare('SELECT 1 FROM agent_session_runtime_bindings WHERE agent_session_id = ?')
      .get(agentSessionId) !== undefined
  );
}

/** Installs the exact publication barrier used to force a queue failure after binding insertion. */
export function writeWorkerStartQueuePublicationHoldFault(owner: SqliteOwner): void {
  owner.sqlite.exec(`CREATE TRIGGER hold_order BEFORE UPDATE OF operation_state ON harness_instance_records
    WHEN NEW.operation_state = 'queued' BEGIN SELECT RAISE(ABORT, 'held queue publication'); END`);
}

/** Removes the exact publication barrier installed by the fixture. */
export function releaseWorkerStartQueuePublicationHold(owner: SqliteOwner): void {
  owner.sqlite.exec('DROP TRIGGER hold_order');
}

/** Models deliberate loss of current Native projections while retaining the original Worker start pin. */
export function writeWorkerStartProjectionLossFault(owner: SqliteOwner): void {
  owner.sqlite.exec(`DELETE FROM agent_session_runtime_bindings;
    UPDATE harness_instance_records SET operation_state='idle', next_sequence=7,
      operation_id=NULL, command_body_json=NULL, command_fingerprint=NULL, lifecycle_state='closed'`);
}

type AgentSessionRow = { readonly thread_id: string | null; readonly record_json: string };

function withAgentSessionRecordFault(
  reader: WorkspaceDb,
  agentSessionId: string,
  fault: (
    record: Record<string, unknown>,
    threadId: string | null
  ) => {
    readonly threadId: string | null;
    readonly record: Record<string, unknown>;
  },
  verify: () => void
): void {
  const writer = new Database(reader.sqlite.name, { fileMustExist: true });
  try {
    const original = writer
      .prepare('SELECT thread_id, record_json FROM control_agent_sessions WHERE id = ?')
      .get(agentSessionId) as AgentSessionRow | undefined;
    if (!original) throw new Error('Missing AgentSession record for workspace fault.');
    const record = JSON.parse(original.record_json) as Record<string, unknown>;
    const changed = fault(record, original.thread_id);
    const write = writer.prepare(
      'UPDATE control_agent_sessions SET thread_id = ?, record_json = ? WHERE id = ?'
    );
    write.run(changed.threadId, JSON.stringify(changed.record), agentSessionId);
    try {
      verify();
    } finally {
      write.run(original.thread_id, original.record_json, agentSessionId);
    }
  } finally {
    writer.close();
  }
}

/** Temporarily writes one wrong Thread fact into a genuine AgentSession product record. */
export function withWorkerStartAgentSessionThreadFault(
  reader: WorkspaceDb,
  agentSessionId: string,
  threadId: string,
  verify: () => void
): void {
  withAgentSessionRecordFault(
    reader,
    agentSessionId,
    (record) => ({
      threadId,
      record: { ...record, threadId },
    }),
    verify
  );
}

/** Temporarily removes the environment package snapshot fact from a genuine AgentSession product record. */
export function withWorkerStartAgentSessionEnvironmentFault(
  reader: WorkspaceDb,
  agentSessionId: string,
  verify: () => void
): void {
  withAgentSessionRecordFault(
    reader,
    agentSessionId,
    (record, threadId) => ({
      threadId,
      record: { ...record, environmentPackageSnapshotId: null },
    }),
    verify
  );
}

/** Temporarily writes one wrong retained-storage fact into a genuine AgentSession product record. */
export function withWorkerStartAgentSessionStorageFault(
  reader: WorkspaceDb,
  agentSessionId: string,
  retainedStorage: Record<string, unknown>,
  verify: () => void
): void {
  withAgentSessionRecordFault(
    reader,
    agentSessionId,
    (record, threadId) => ({
      threadId,
      record: { ...record, retainedStorage },
    }),
    verify
  );
}
