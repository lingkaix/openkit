import { assertAdmittedNanoHostReady } from './admitted-nanohost.js';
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
/** Reads the original Epoch through the admitted NanoHost snapshot. */
export async function readTestNanoHostSandboxOriginEpoch(
  storage: AdmittedNanoHostTransportStorage,
  sandboxRuntimeId: string
): Promise<unknown> {
  const target = await storage.owner.readSnapshot('nanohost.runtime-target', {});
  if (target.state !== 'ready') throw new Error('Test NanoHost reader unavailable.');
  if (!target.value) throw new Error('Test NanoHost runtime target is absent.');
  const rows = await storage.owner.readSnapshot('nanohost.sandbox-runtime-records', {
    targetId: target.value.targetId,
  });
  if (rows.state !== 'ready') throw new Error('Test NanoHost reader unavailable.');
  if (!rows.value) throw new Error('Test NanoHost sandbox records are absent.');
  return rows.value.find((row) => row.incarnationId === sandboxRuntimeId)?.physicalEpoch;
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
  await assertAdmittedNanoHostReady(coreDb);
  sandboxFixture(coreDb)('harness', { runtime, volume });
  await createNanoHostHarnessRuntime(writer, runtime);
}
