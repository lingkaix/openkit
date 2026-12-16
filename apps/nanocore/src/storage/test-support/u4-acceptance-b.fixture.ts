import { vi } from 'vitest';
import { mutateAdmittedTestNanoHost } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Image acquisition steps with their Turn, in the u4-acceptance-b witness shape. */
export function readImageAcquisitionSteps(core: CoreDb) {
  return core.sqlite
    .prepare(
      "SELECT state, work_id AS work FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE json_extract(invocation_json, '$.carriage.operation') = 'image.acquire'"
    )
    .all();
}

/** Native fault: refuse the image settlement insert, through the admitted Native mutation. */
export async function installNativeImageSettlementFault(core: CoreDb): Promise<void> {
  await mutateAdmittedTestNanoHost(core, (sqlite) =>
    sqlite.exec(
      "CREATE TRIGGER stop_image BEFORE INSERT ON worker_image_settlements BEGIN SELECT RAISE(ABORT,'U4 handoff fault'); END"
    )
  );
}

export async function dropNativeImageSettlementFault(core: CoreDb): Promise<void> {
  await mutateAdmittedTestNanoHost(core, (sqlite) => sqlite.exec('DROP TRIGGER stop_image'));
}

/** Core fault: roll back any change of a desired object's want. */
export function installStopAbsentTrigger(core: CoreDb): void {
  core.sqlite.exec(
    "CREATE TRIGGER stop_absent BEFORE UPDATE OF want ON host_desired_objects BEGIN SELECT RAISE(ABORT,'U4 rollback before Absent'); END"
  );
}

export function dropStopAbsentTrigger(core: CoreDb): void {
  core.sqlite.exec('DROP TRIGGER stop_absent');
}

export function readLastSyncDigest(core: CoreDb) {
  return core.sqlite.prepare('SELECT last_sync_digest FROM host_desired_revisions').pluck().get();
}

export function readLastSyncCoordinates(core: CoreDb) {
  return core.sqlite
    .prepare(
      'SELECT last_sync_epoch, last_sync_generation, last_sync_seq FROM host_desired_revisions'
    )
    .get();
}

/**
 * Records the SQL text of every statement prepared on the file-backed Core driver,
 * not on an exchange or storage mock. `statements()` returns the texts seen so far.
 */
export function observeCorePreparedStatements(core: CoreDb) {
  const spy = vi.spyOn(core.sqlite, 'prepare');
  return {
    statements: (): string[] => spy.mock.calls.map(([statement]) => statement),
    restore: (): void => spy.mockRestore(),
  };
}

/** Legal SQL values but corrupted correspondence between retained fields, after valid admission. */
export function corruptRetainedImageReference(
  core: CoreDb,
  imageReference: string,
  objectId: string
) {
  const { changes } = core.sqlite
    .prepare(
      "UPDATE host_desired_objects SET spec_json = json_set(spec_json, '$.imageReference', ?) WHERE object_id=?"
    )
    .run(imageReference, objectId);
  return { changes };
}

export function readEverContacted(core: CoreDb) {
  return core.sqlite.prepare('SELECT ever_contacted FROM host_desired_objects').pluck().get();
}

export function readSandboxAllocationStep(core: CoreDb, executionId: string) {
  return core.sqlite
    .prepare(
      'SELECT phase,state FROM control_execution_steps JOIN control_executions ON id=execution_id WHERE execution_id=?'
    )
    .get(executionId);
}
