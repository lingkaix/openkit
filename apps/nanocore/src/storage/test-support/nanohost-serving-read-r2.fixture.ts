import { nonClosedSandboxAttempts } from '../../runtime/idle-cleanup-records.js';
import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

export function readNonClosedSandboxAttemptsEvidence(
  coreDb: CoreDb,
  input: Parameters<typeof nonClosedSandboxAttempts>[2],
  runtimeTargetId: string,
  imageDigest: string,
  sandboxId: string
) {
  return readTestEvidence(coreDb, (sqlite) =>
    nonClosedSandboxAttempts(coreDb, 'nanohost', input, runtimeTargetId, imageDigest, sandboxId, {
      sqlite,
    })
  );
}

export function readHarnessOperationStateEvidence(coreDb: CoreDb): string | undefined {
  return readTestEvidence(
    coreDb,
    (sqlite) =>
      sqlite.prepare('SELECT operation_state FROM harness_instance_records').pluck().get() as
        | string
        | undefined
  );
}
