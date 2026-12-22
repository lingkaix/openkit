import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { configureOwnedSqlite } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { StorageOperationRefusalError } from './core-write-operation-table.js';
import { applyAppMigrations } from './migrate.js';

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The single worker runs this synchronously under the owning Workspace view. Only a complete app is visible. */
export function withAppPublication<T>(
  path: string,
  appId: string,
  existing: () => T,
  create: (sqlite: Database.Database, stage: string) => T
): T {
  const root = dirname(path);
  const inventory = dirname(root);
  const workspace = dirname(inventory);
  if (realpathSync(workspace) !== workspace)
    throw new StorageOperationRefusalError('recovery_required');
  const directory = lstatSync(inventory, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory())
    throw new StorageOperationRefusalError('recovery_required');
  const present = lstatSync(root, { throwIfNoEntry: false });
  if (present) {
    if (!present.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })?.isFile())
      throw new StorageOperationRefusalError('recovery_required');
    return existing();
  }
  // The Data Root lock excludes a second Core. Only this serial worker can own this exact
  // deterministic sibling; it is outside the inventory and cannot be a published app.
  const stage = join(workspace, `.app-create-${appId}`);
  const orphan = lstatSync(stage, { throwIfNoEntry: false });
  if (orphan) {
    if (!orphan.isDirectory() || realpathSync(stage) !== stage)
      throw new StorageOperationRefusalError('recovery_required');
    rmSync(stage, { recursive: true });
  }
  mkdirSync(stage, { mode: 0o700 });
  const privatePath = join(stage, 'data.sqlite');
  let committed = false;
  try {
    const sqlite = new Database(privatePath);
    let result: T;
    try {
      configureOwnedSqlite(sqlite);
      applyAppMigrations(sqlite);
      result = create(sqlite, stage);
      committed = true;
      if (sqlite.pragma('wal_checkpoint(TRUNCATE)', { simple: true }) !== 0)
        throw new Error('App checkpoint failed.');
    } finally {
      if (sqlite.open) sqlite.close();
    }
    sync(privatePath);
    sync(stage);
    if (!directory) mkdirSync(inventory, { mode: 0o700 });
    sync(workspace);
    if (realpathSync(inventory) !== inventory || lstatSync(root, { throwIfNoEntry: false }))
      throw new Error('App publication target changed.');
    renameSync(stage, root);
    sync(inventory);
    sync(workspace);
    return result;
  } catch (error) {
    if (committed) throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    rmSync(stage, { recursive: true });
    throw error;
  }
}
