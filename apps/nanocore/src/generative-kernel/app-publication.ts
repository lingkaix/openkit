import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StorageOperationRefusalError } from '../storage/core-write-operation-table.js';
import { type CreateApp, publishNewApp } from './app-database.js';

/** The single worker runs this synchronously under the owning Workspace view. Only a complete app is visible. */
export function withAppPublication<T>(
  path: string,
  appId: string,
  existing: () => T,
  create: CreateApp<T>,
  onPublished?: (fileIdentity: string) => void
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
  return publishNewApp(
    { workspace, inventory, root, stage, createInventory: !directory },
    create,
    onPublished
  );
}
