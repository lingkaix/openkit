import Database from 'better-sqlite3';
import { getWorkerStorageBindingForSandbox } from '../../runtime/worker-storage-bindings.js';
import { serverStoragePath } from '../fs-layout.js';

/** Runs the real sandbox storage-binding lookup against a read-only NanoHost handle. */
export function readCredentialCarrierStorageBindingForSandbox(
  dataRoot: string,
  sandboxBindingRef: string
) {
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return getWorkerStorageBindingForSandbox({ sqlite }, { sandboxBindingRef });
  } finally {
    sqlite.close();
  }
}
