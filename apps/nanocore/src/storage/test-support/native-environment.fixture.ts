import Database from 'better-sqlite3';
import { readAdmittedWorkerImageEnvironment } from '../../runtime/worker-image-settlements-records.js';
import { serverStoragePath } from '../fs-layout.js';

/** Runs the real retained image-environment decoder against a read-only NanoHost handle. */
export function readNativeImageEnvironmentForFixture(dataRoot: string, imageDigest: string) {
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return readAdmittedWorkerImageEnvironment({ sqlite }, imageDigest);
  } finally {
    sqlite.close();
  }
}
