import { chmod, lstat, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Absence is the only fresh observation; dangling links still count as present. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

/**
 * Makes a staged tree removable after a read-only image copy.
 * Links are left untouched so a contained link cannot change an outside target.
 */
async function makeDiscardable(path: string): Promise<void> {
  let entry: Awaited<ReturnType<typeof lstat>>;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return;
    throw error;
  }
  if (entry.isSymbolicLink()) return;
  await chmod(path, entry.isDirectory() ? 0o700 : 0o600);
  if (!entry.isDirectory()) return;
  for (const name of await readdir(path)) await makeDiscardable(join(path, name));
}

/** Deletes a staging directory this initialization created. A pre-existing one is never passed here. */
export async function discardStagedHome(staging: string): Promise<void> {
  await makeDiscardable(staging);
  await rm(staging, { recursive: true, force: true });
}

/**
 * Projects into a private staging directory and publishes it only after that write succeeds.
 * A home that appears during projection stays unpublished and the staging directory remains,
 * matching the copy-race refusal. Any other projection or rename failure removes the staging
 * directory and leaves no home for a later open to treat as complete.
 */
export async function publishStagedHome(
  home: string,
  staging: string,
  project: () => Promise<void>,
  createdDuring: string
): Promise<void> {
  try {
    await project();
  } catch (error) {
    try {
      await discardStagedHome(staging);
    } catch {
      // The projection error is the failure the caller must observe.
    }
    throw error;
  }
  if (await pathExists(home)) throw new Error(createdDuring);
  try {
    await rename(staging, home);
  } catch (error) {
    await discardStagedHome(staging);
    throw error;
  }
}
