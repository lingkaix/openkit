import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { isEntityId } from '@openkit/protocol';
import { assertScopeAdmitted } from '../bootstrap/readiness.js';
import { openAdmittedUserWritableSqliteForWorker } from './db.js';
import { coreDbPath, userDbPath } from './fs-layout.js';

/** Supplies SQLite's writable last close for a User read only through Vault (Worker-only). */
export function closeColdVaultUser(
  path: string,
  identity: string,
  ownedPaths: ReadonlySet<string>
): void {
  if (isMainThread) throw new Error('Cold Vault User close requires the database Worker.');
  const home = dirname(dirname(path));
  const root = dirname(dirname(home));
  if (!ownedPaths.has(coreDbPath(root)) || ownedPaths.has(path)) return;
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current || `${current.dev}:${current.ino}` !== identity) return;
  const id = basename(home);
  if (
    !isEntityId('usr', id) ||
    path !== userDbPath(root, id) ||
    !current.isFile() ||
    current.nlink !== 1 ||
    realpathSync(path) !== path
  )
    throw new Error('Cold Vault User database path is not canonical.');
  // Another admitted close may have discharged this reader since it was evicted.
  if (!existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) return;
  assertScopeAdmitted(root, 'user', id);
  openAdmittedUserWritableSqliteForWorker(path).close();
}
