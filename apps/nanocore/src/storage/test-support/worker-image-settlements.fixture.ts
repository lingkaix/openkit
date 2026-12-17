import {
  readAdmittedWorkerImageEnvironment,
  readWorkerImageSettlement,
} from '../../runtime/worker-image-settlements-records.js';
import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads every retained image settlement row as plain evidence, in durable request order. */
export function readWorkerImageSettlementRowsEvidence(coreDb: Pick<CoreDb, 'dataRoot'>) {
  return readTestEvidence(coreDb, (sqlite) =>
    sqlite.prepare('SELECT * FROM worker_image_settlements ORDER BY request_id').all()
  );
}

/** Reads one validated image settlement through its record owner as plain evidence. */
export function readWorkerImageSettlementEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  requestId: string
) {
  return readTestEvidence(coreDb, (sqlite) => readWorkerImageSettlement({ sqlite }, requestId));
}

/** Reads one validated admitted image environment through its record owner as plain evidence. */
export function readWorkerImageEnvironmentEvidence(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  imageDigest: string
) {
  return readTestEvidence(coreDb, (sqlite) =>
    readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest)
  );
}
