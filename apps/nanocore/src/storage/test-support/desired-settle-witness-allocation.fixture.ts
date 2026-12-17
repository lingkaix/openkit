import { readTestEvidence } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

/** Reads Sandbox runtime records for one Create request from the admitted NanoHost file. */
export function readSandboxRuntimeRecordsByCreateRequestId(
  coreDb: CoreDb,
  createRequestId: string
) {
  return readTestEvidence(coreDb, (sqlite) =>
    sqlite
      .prepare('SELECT * FROM sandbox_runtime_records WHERE create_request_id=?')
      .all(createRequestId)
  );
}
