import { lstat } from 'node:fs/promises';
import {
  readCanonicalPathIdentity,
  removeDurableFile,
  removeIdentifiedCanonicalEntry,
  syncCanonicalDirectoryAsync,
} from '@openkit/storage';
import { KernelCommandError } from './errors.js';

/** Pinned SQLite maps one 32 KiB WAL-index region for a fresh, empty-WAL read-only copy. */
export const APP_ROLLBACK_SIDECAR_BYTES = 32_768;

/** Sentinel error message signaling that candidate cleanup was not proved absent and charge must stay held. */
export const ROLLBACK_CLEANUP_INCOMPLETE_MESSAGE = 'App rollback candidate cleanup is incomplete.';

/** Returns true only when lstat proves the path does not exist (ENOENT). */
export async function isPathAbsentAsync(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Proves that every listed path is absent under the caller's bound parent directory
 * and syncs that parent directory so any preceding unlink is durable before charge release.
 * Never unlinks any file; returns false on identity mismatch, remaining entry, or sync failure.
 */
export async function proveAbsentUnderSyncedParentAsync(
  root: string,
  parentIdentity: string,
  paths: readonly string[]
): Promise<boolean> {
  try {
    if ((await readCanonicalPathIdentity(root)) !== parentIdentity) return false;
    for (const path of paths) {
      if (!(await isPathAbsentAsync(path))) return false;
    }
    await syncCanonicalDirectoryAsync(root);
    if ((await readCanonicalPathIdentity(root)) !== parentIdentity) return false;
    for (const path of paths) {
      if (!(await isPathAbsentAsync(path))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Removes only the closed auxiliary files of the uniquely owned, empty-WAL candidate. */
export async function clearRollbackCandidateSidecarsAsync(candidatePath: string): Promise<void> {
  for (const suffix of ['-wal', '-shm']) {
    const path = `${candidatePath}${suffix}`;
    let sidecar: Awaited<ReturnType<typeof lstat>>;
    try {
      sidecar = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (
      !sidecar.isFile() ||
      sidecar.isSymbolicLink() ||
      sidecar.nlink !== 1 ||
      (suffix === '-wal' ? sidecar.size !== 0 : sidecar.size > APP_ROLLBACK_SIDECAR_BYTES)
    ) {
      throw new KernelCommandError('unavailable', 'App rollback candidate sidecar changed.');
    }
    await removeDurableFile({ destinationPath: path });
    if (!(await isPathAbsentAsync(path))) {
      throw new KernelCommandError(
        'unavailable',
        'App rollback candidate sidecar cleanup is incomplete.'
      );
    }
  }
}

/**
 * Removes only the caller's verified candidate inode and its owned auxiliary files.
 * Returns true only when absence of the owned candidate and auxiliary files is proved under the synced parent.
 */
export async function discardOwnedRollbackCandidateAsync(input: {
  readonly root: string;
  readonly parentIdentity: string;
  readonly candidatePath: string;
  readonly candidateIdentity: string;
  readonly ownsSidecars: boolean;
}): Promise<boolean> {
  try {
    if (input.ownsSidecars) {
      await clearRollbackCandidateSidecarsAsync(input.candidatePath);
    }
    await removeIdentifiedCanonicalEntry(
      { path: input.candidatePath, directory: false, identity: input.candidateIdentity },
      input.parentIdentity
    );
    await removeDurableFile({ destinationPath: `${input.candidatePath}-journal` });
    const requiredAbsent = input.ownsSidecars
      ? [
          input.candidatePath,
          `${input.candidatePath}-journal`,
          `${input.candidatePath}-wal`,
          `${input.candidatePath}-shm`,
        ]
      : [input.candidatePath, `${input.candidatePath}-journal`];
    return await proveAbsentUnderSyncedParentAsync(
      input.root,
      input.parentIdentity,
      requiredAbsent
    );
  } catch {
    return false;
  }
}
