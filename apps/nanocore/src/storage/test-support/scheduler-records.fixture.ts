import {
  assertAdmittedNanoHostReady,
  readTestEvidence,
} from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';
import { resolveAdmittedNanoHostWorkerBinding } from '../nanohost-worker-binding.js';

/** Evaluates the product worker-binding resolver at a deterministic fixture timestamp. */
export async function resolveSchedulerWorkerBindingAtTime(
  coreDb: CoreDb,
  input: Parameters<typeof resolveAdmittedNanoHostWorkerBinding>[2],
  now: string
) {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) =>
    resolveAdmittedNanoHostWorkerBinding(coreDb, sqlite, input, now)
  );
}
