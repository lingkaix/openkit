/**
 * Storage-owner fixture for runtime/host-desired-objects-u3.test.ts (SUP-W1-A-GOV-PORTS-1216).
 * The test's direct Core reads, one setup write and the A1 fault trigger moved here unchanged.
 * Values feed only expect() or fixture setup.
 */
import { writeRetirementInspectionStep } from '../../runtime/execution-journal.js';
import type { CoreDb } from '../db.js';
import {
  readNanoHostDesiredObject,
  readNanoHostDesiredSet,
} from '../nanohost-desired-objects-native.js';

/** Reads one desired object row. */
export function readU3DesiredObject(coreDb: CoreDb, targetId: string, objectId: string) {
  return readNanoHostDesiredObject(coreDb.sqlite, targetId, objectId);
}

/** Reads the desired set and its revision. */
export function readU3DesiredSet(coreDb: CoreDb, targetId: string) {
  return readNanoHostDesiredSet(coreDb.sqlite, targetId);
}

/** Reads one execution step state. */
export function readU3ExecutionStepState(coreDb: CoreDb, executionId: string, stepId: string) {
  return coreDb.sqlite
    .prepare('SELECT state FROM control_execution_steps WHERE execution_id = ? AND step_id = ?')
    .pluck()
    .get(executionId, stepId);
}

/** Reads whether one Core execution root exists (undefined when absent). */
export function readU3ExecutionRootPresence(coreDb: CoreDb, executionId: string) {
  return coreDb.sqlite.prepare('SELECT 1 FROM control_executions WHERE id = ?').get(executionId);
}

/** Writes one Core retirement-inspection step in its own Core transaction. */
export function writeU3RetirementInspectionStep(
  coreDb: CoreDb,
  intent: Parameters<typeof writeRetirementInspectionStep>[1]
): void {
  coreDb.sqlite.transaction(() => {
    writeRetirementInspectionStep(coreDb, intent);
  })();
}

/** Installs the A1 fault: any desired-object INSERT aborts. */
export function armU3DesiredInsertFault(coreDb: CoreDb): void {
  coreDb.sqlite.exec(`
        CREATE TRIGGER u3_fail_a1_desired BEFORE INSERT ON host_desired_objects
        BEGIN
          SELECT RAISE(ABORT, 'injected_a1_desired_failure');
        END;
      `);
}

/** Removes the A1 fault. */
export function disarmU3DesiredInsertFault(coreDb: CoreDb): void {
  coreDb.sqlite.exec('DROP TRIGGER u3_fail_a1_desired;');
}
