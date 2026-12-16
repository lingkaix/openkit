import { statSync } from 'node:fs';
import type { OpeningGeneration } from '../core-write-lifecycle.js';
import type { CoreDb } from '../db.js';

export {
  dropNativeImageSettlementFault,
  dropStopAbsentTrigger,
  installNativeImageSettlementFault,
  installStopAbsentTrigger,
  observeCorePreparedStatements,
  readLastSyncCoordinates,
  readLastSyncDigest,
  readSandboxAllocationStep,
} from './u4-acceptance-b.fixture.js';

/** Core fault: roll back any advance of the Sync cursor. */
export function installRejectCursorTrigger(core: CoreDb): void {
  core.sqlite.exec(
    "CREATE TRIGGER reject_cursor BEFORE UPDATE OF last_sync_seq ON host_desired_revisions BEGIN SELECT RAISE(ABORT,'U4 Core Sync rollback'); END"
  );
}

export function dropRejectCursorTrigger(core: CoreDb): void {
  core.sqlite.exec('DROP TRIGGER reject_cursor');
}

export function readLastSyncSeq(core: CoreDb) {
  return core.sqlite.prepare('SELECT last_sync_seq FROM host_desired_revisions').pluck().get();
}

export function setRetainedOriginEpoch(core: CoreDb, originEpochId: string, objectId: string) {
  const { changes } = core.sqlite
    .prepare('UPDATE host_desired_objects SET origin_epoch_id=? WHERE object_id=?')
    .run(originEpochId, objectId);
  return { changes };
}

export function readObjectEverContacted(core: CoreDb, objectId: string) {
  return core.sqlite
    .prepare('SELECT ever_contacted FROM host_desired_objects WHERE object_id=?')
    .pluck()
    .get(objectId);
}

export function readImageAcquisitionPhases(core: CoreDb) {
  return core.sqlite
    .prepare(
      "SELECT phase, state FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'"
    )
    .all();
}

/** The exact Core opening that the product readback names for this file. */
export function coreOpening(core: CoreDb) {
  const path = core.sqlite.name;
  const stat = statSync(path);
  return {
    databaseKey: `core:${path}`,
    path,
    dataRoot: core.dataRoot,
    identity: `${stat.dev}:${stat.ino}`,
    openingGeneration: 1 as OpeningGeneration,
  };
}

export function readHandoffOutboxRow(
  core: CoreDb,
  targetId: string,
  objectId: string,
  handoffKind: string
) {
  return core.sqlite
    .prepare(
      'SELECT * FROM host_native_handoff_outbox WHERE target_id=? AND object_id=? AND handoff_kind=?'
    )
    .get(targetId, objectId, handoffKind);
}

export function clearLastSyncDigest(core: CoreDb, targetId: string) {
  const { changes } = core.sqlite
    .prepare('UPDATE host_desired_revisions SET last_sync_digest=NULL WHERE target_id=?')
    .run(targetId);
  return { changes };
}

export function deleteCoreWriteReceipt(core: CoreDb, requestId: string, inputHash: string) {
  const { changes } = core.sqlite
    .prepare(
      "DELETE FROM idempotency_requests WHERE command_name='core-write.receipt' AND request_id=? AND input_hash=?"
    )
    .run(requestId, inputHash);
  return { changes };
}
