import { fileURLToPath } from 'node:url';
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
export function cloneWorkerStartRuntimeTarget(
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

/** Seeds only the resident Harness projection after the genuine placement owner has run; this is not provider readiness proof. */
export function writeWorkerStartHarnessFixture(
  owner: SqliteOwner,
  input: { readonly sandboxRuntimeId: string; readonly timestamp: string }
): void {
  const changed = owner.sqlite
    .prepare(
      `INSERT INTO harness_instance_records
      (harness_instance_id, sandbox_runtime_id, harness_binding_ref, harness_compatibility_key,
       runtime_family, adapter_id, adapter_version, protocol_version, capabilities_json,
       max_open_sessions, max_active_turns, open_session_count, active_turn_count,
       lifecycle_state, drain_state, next_sequence, operation_state, created_at, updated_at)
      VALUES ('harness', ?, 'harness-binding', ?, 'pi', 'pi', '1', 1, '{}',
        2, 1, 0, 0, 'open', 'accepting', 0, 'idle', ?, ?)`
    )
    .run(input.sandboxRuntimeId, 'd'.repeat(64), input.timestamp, input.timestamp);
  if (changed.changes !== 1)
    throw new Error(`Expected one Harness fixture write; changed ${changed.changes}.`);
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

/** Seeds the exact owner-local projection of one entered Turn; no scheduler submission or external effect is claimed. */
export function writeWorkerStartActiveTurnFixture(
  owner: SqliteOwner,
  input: {
    readonly agentSessionId: string;
    readonly harnessInstanceId: string;
    readonly turnId: string;
  }
): void {
  const binding = owner.sqlite
    .prepare(
      "UPDATE agent_session_runtime_bindings SET lifecycle_state = 'active', current_turn_id = ? WHERE agent_session_id = ?"
    )
    .run(input.turnId, input.agentSessionId);
  const harness = owner.sqlite
    .prepare(
      'UPDATE harness_instance_records SET active_turn_count = 1 WHERE harness_instance_id = ?'
    )
    .run(input.harnessInstanceId);
  if (binding.changes !== 1 || harness.changes !== 1)
    throw new Error('Expected one binding and one Harness active-Turn fixture write.');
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

/** Seeds exactly the admitted Native writer dispatch boundary for one queued command. */
export function writeWorkerStartHarnessDispatchedFixture(
  owner: SqliteOwner,
  operationId: string
): void {
  const changed = owner.sqlite
    .prepare(
      `UPDATE harness_instance_records SET operation_state = 'dispatched'
       WHERE operation_id = ? AND operation_state = 'queued'`
    )
    .run(operationId);
  if (changed.changes !== 1)
    throw new Error(`Expected one dispatched Harness fixture write; changed ${changed.changes}.`);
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
export function writeWorkerStartReleasedPlacementHistory(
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
export function holdWorkerStartQueuePublication(owner: SqliteOwner): void {
  owner.sqlite.exec(`CREATE TRIGGER hold_order BEFORE UPDATE OF operation_state ON harness_instance_records
    WHEN NEW.operation_state = 'queued' BEGIN SELECT RAISE(ABORT, 'held queue publication'); END`);
}

/** Removes the exact publication barrier installed by the fixture. */
export function releaseWorkerStartQueuePublicationHold(owner: SqliteOwner): void {
  owner.sqlite.exec('DROP TRIGGER hold_order');
}

/** Models deliberate loss of current Native projections while retaining the original Worker start pin. */
export function writeWorkerStartProjectionLossFixture(owner: SqliteOwner): void {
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
