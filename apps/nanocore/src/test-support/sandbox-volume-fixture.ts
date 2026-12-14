import { sandboxFixture } from './sandbox-fixture.js';
import type { TestVolume } from './sandbox-volume-records.js';

export {
  prepareTestReadySandbox,
  stopTestReadySandbox,
  testVolumeAllocation,
} from './sandbox-volume-records.js';

import type Database from 'better-sqlite3';
import { createNanoHostHarnessRuntime } from '../runtime/nanohost-harness.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';

export { setTestNanoHostSandboxSlots } from './sandbox-volume-records.js';
/** Reads the original Epoch through the admitted NanoHost fixture owner. */
export function readTestNanoHostSandboxOriginEpoch(
  storage: AdmittedNanoHostTransportStorage,
  sandboxRuntimeId: string
): unknown {
  const result = storage.owner.read((sqlite) =>
    sqlite
      .prepare(
        'SELECT origin_physical_epoch FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?'
      )
      .pluck()
      .get(sandboxRuntimeId)
  );
  if (result.state !== 'ready') throw new Error('Test NanoHost reader unavailable.');
  return result.value;
}

/** Stages the Online Host projection of an admitted nonempty same-Epoch census. */
export function setTestNanoHostCensusNonempty(
  sqlite: Database.Database,
  targetId: string,
  physicalEpoch: string
): void {
  const { changes } = sqlite
    .prepare(`UPDATE nanohost_runtime_targets SET fresh_empty = 0
      WHERE target_id = ? AND physical_epoch = ? AND lifecycle_state = 'Online'
        AND ready = 1 AND predecessor_fenced = 1`)
    .run(targetId, physicalEpoch);
  if (changes !== 1) throw new Error('Fixture requires the exact Online Host Epoch.');
}

type HarnessInput = Parameters<typeof createNanoHostHarnessRuntime>[1];

/** Test setup only: stage the real V1+Allocating and S1 owner writes before registering a Harness. */
export async function createTestHarnessOnReadySandbox(
  coreDb: CoreDb,
  writer: Parameters<typeof createNanoHostHarnessRuntime>[0],
  runtime: HarnessInput,
  volume?: TestVolume
): Promise<void> {
  sandboxFixture(coreDb)('harness', { runtime, volume });
  await createNanoHostHarnessRuntime(writer, runtime);
}
