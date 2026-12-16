import { readAdmittedWorkerImageEnvironment } from '../../runtime/worker-image-settlements-records.js';
import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads the admitted image environment record for one digest as plain data, preserving corruption throws. */
export function readAdmittedImageEnvironmentEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  digest: string
) {
  return readTestEvidence(coreDb, (sqlite) =>
    readAdmittedWorkerImageEnvironment({ sqlite }, digest)
  );
}

/** Reads raw `native_environment_json` bytes for one image settlement request as plain data. */
export function readWorkerImageEnvironmentJsonEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  requestId: string
): string | null | undefined {
  return readTestEvidence(coreDb, (sqlite) => {
    const row = sqlite
      .prepare(
        'SELECT native_environment_json AS value FROM worker_image_settlements WHERE request_id = ?'
      )
      .get(requestId) as { value: string | null } | undefined;
    return row ? row.value : undefined;
  });
}
