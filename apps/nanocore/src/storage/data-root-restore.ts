import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import {
  copyBackupTree,
  ensureCanonicalDirectory,
  readLayoutDirectory,
  syncCanonicalDirectory,
  syncCanonicalTree,
} from '@openkit/storage';
import {
  acquireDataRootLock,
  type DataRootLock,
  dataRootLockPath,
  rebindDataRootLock,
  releaseReplacedDataRootLock,
  retainDataRootLock,
} from '../bootstrap/lock.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import {
  assertDatabasesAdmitted,
  assertTargetOwnersCovered,
  type VerifiedDataRootBackup,
  verifyDataRootInventory,
} from './data-root-backup.js';
import { invalidateWorkspaceLifecycleProjection } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';

/** Input for restoring one verified data-root backup. */
export interface RestoreDataRootBackupInput {
  /** Backup root to verify and restore from. */
  backupRoot: string;
  /** Target data root to replace. */
  dataRoot: string;
  /** Optional same-filesystem staging root. Defaults beside `dataRoot`. */
  stagingRoot?: string;
  /** Exclusive target lock whose ownership restore extends to the staged publication inode. */
  targetLock?: DataRootLock;
}

/**
 * Fails closed when an unfinished restored predecessor requires operator recovery.
 *
 * @param dataRoot Target data root whose predecessor entry must be absent.
 * @throws Error when the predecessor entry exists.
 */
export function assertDataRootRestoreRecoveryClear(dataRoot: string): void {
  assertNoRestorePredecessor(dirname(resolve(dataRoot)), `${dataRoot}.restore-previous`);
}

/** Fails closed when the target parent already contains the restore predecessor leaf. */
function assertNoRestorePredecessor(targetParent: string, previousRoot: string): void {
  if (readLayoutDirectory(targetParent).some((entry) => entry.name === basename(previousRoot))) {
    throw new Error(
      `Restore predecessor already exists at ${previousRoot}. Recovery is required. See Recover A Stopped Restore Hold in the NanoCore operations guide.`
    );
  }
}

/**
 * Restores one verified backup by replacing the target data root.
 *
 * @param input Backup root, target data root, optional staging root, and optional exclusive target lock.
 * @returns Parsed backup manifest plus checked inventory paths.
 * @throws Error when backup verification or staged replacement fails.
 */
export async function restoreDataRootBackup(
  input: RestoreDataRootBackupInput
): Promise<VerifiedDataRootBackup> {
  const backupRoot = await realpath(input.backupRoot);
  const verified = await verifyDataRootInventory(backupRoot);
  const stagingInput = input.stagingRoot ?? `${input.dataRoot}.restore-staging`;
  // Resolve the parent while keeping the leaf entry that removal will act on.
  const stagingRoot = join(await resolveRestorePath(dirname(stagingInput)), basename(stagingInput));
  const previousRoot = `${input.dataRoot}.restore-previous`;
  const targetParent = dirname(resolve(input.dataRoot));
  const stagingParent = dirname(stagingRoot);

  await assertRestorePathsSeparate(
    input.backupRoot,
    backupRoot,
    stagingRoot,
    input.dataRoot,
    previousRoot
  );
  assertNoRestorePredecessor(targetParent, previousRoot);

  let predecessor: 'original' | 'unacknowledged' | 'moved' = 'original';
  let publicationLock: DataRootLock | undefined;
  let releaseTargetLockRetention: (() => void) | undefined;
  try {
    if (input.targetLock) {
      const retention = retainDataRootLock(input.targetLock, input.dataRoot);
      if (!retention) throw new Error('Restore target lock does not match the target data root.');
      releaseTargetLockRetention = retention;
    }

    ensureCanonicalDirectory(targetParent, 0o777, 'retry-creation');
    if (stagingParent !== targetParent)
      ensureCanonicalDirectory(stagingParent, 0o777, 'retry-creation');
    rmSync(stagingRoot, { recursive: true, force: true });
    copyBackupTree(backupRoot, stagingRoot);

    try {
      if (
        readDataRootLayoutMarker(stagingRoot).deploymentId !== verified.manifest.sourceDeploymentId
      )
        throw new Error('Backup manifest deployment does not match the staged Data Root.');
      await assertTargetOwnersCovered(verified.manifest.contentInventory, input.dataRoot);
      await assertDatabasesAdmitted(stagingRoot, verified.manifest.contentInventory);
      if (input.targetLock) {
        const publicationLockPath = dataRootLockPath(stagingRoot);
        ensureCanonicalDirectory(dirname(publicationLockPath), 0o777, 'retry-creation');
        publicationLock = acquireDataRootLock(stagingRoot, { bootId: randomUUID() });
      }
      await shutdownCoreStorageClient(input.dataRoot, { drain: true });
      invalidateWorkspaceLifecycleProjection(input.dataRoot);
      syncCanonicalTree(stagingRoot);
      syncCanonicalDirectory(stagingParent);
      if (existsSync(input.dataRoot)) {
        renameSync(input.dataRoot, previousRoot);
        predecessor = 'unacknowledged';
        syncCanonicalDirectory(targetParent);
        predecessor = 'moved';
      }
      renameSync(stagingRoot, input.dataRoot);
      if (publicationLock) rebindDataRootLock(publicationLock, input.dataRoot);
    } catch (error) {
      // A failed rename sync leaves both trees for stopped recovery.
      if (predecessor === 'unacknowledged') throw error;
      if (predecessor === 'moved') {
        renameSync(previousRoot, input.dataRoot);
        syncCanonicalDirectory(targetParent);
      }
      rmSync(stagingRoot, { recursive: true, force: true });
      throw error;
    }

    // Either parent sync can fail after publication. Keep the predecessor until both succeed.
    syncCanonicalDirectory(targetParent);
    if (stagingParent !== targetParent) syncCanonicalDirectory(stagingParent);
    if (predecessor === 'moved') {
      rmSync(previousRoot, { recursive: true, force: true });
      syncCanonicalDirectory(targetParent);
    }
    return verified;
  } finally {
    try {
      if (publicationLock) releaseReplacedDataRootLock(publicationLock);
    } finally {
      releaseTargetLockRetention?.();
    }
  }
}

/**
 * Rejects paths that are equal to or nested under a root.
 *
 * @param path Candidate path.
 * @param root Root path that must not contain the candidate.
 * @param message Error message.
 * @throws Error when the candidate is equal to or inside the root.
 */
function assertPathOutsideRoot(path: string, root: string, message: string): void {
  const candidate = resolve(path);
  const parent = resolve(root);
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;

  if (candidate === parent || candidate.startsWith(prefix)) {
    throw new Error(message);
  }
}

/**
 * Refuses overlapping restore paths before restore creates, clears or moves any of them.
 *
 * Invariant: after resolving aliases, the backup and every entry its supplied path traverses lie
 * outside each restore root, and the restore roots lie outside the backup and each other. A parent
 * component applies to the directory reached after the preceding alias, as the operating system does.
 * Publication renames staging and the target away, so no entry the supplied target traverses is
 * staging or lies inside it, and no entry its parent traverses is the target or lies inside it.
 * Every entry the derived predecessor traverses before its leaf is also a target entry, and the
 * root comparisons cover that leaf.
 *
 * @param backupInput Backup root as supplied.
 * @param backupRoot Resolved backup root.
 * @param stagingRoot Staging entry with a resolved parent.
 * @param targetRoot Target data root as supplied.
 * @param previousRoot Predecessor root derived from the supplied target.
 * @throws Error naming the first overlapping pair.
 */
async function assertRestorePathsSeparate(
  backupInput: string,
  backupRoot: string,
  stagingRoot: string,
  targetRoot: string,
  previousRoot: string
): Promise<void> {
  const backupEntries = [...(await traversedPathEntries(backupInput)), backupRoot];
  const restoreRoots = [
    ['Restore staging root', stagingRoot],
    ['Target data root', targetRoot],
    ['Predecessor root', previousRoot],
  ] as const;
  const roots: [string, string][] = [];
  for (const [name, path] of restoreRoots) {
    // Compare both the entry restore acts on and, for an alias, its destination.
    const entry = join(await resolveRestorePath(dirname(path)), basename(path));
    roots.push([name, entry], [name, await resolveRestorePath(entry)]);
  }

  for (const [name, root] of roots) {
    for (const entry of backupEntries) {
      assertPathOutsideRoot(entry, root, `Backup root must be outside the ${name.toLowerCase()}.`);
    }
    assertPathOutsideRoot(root, backupRoot, `${name} must be outside the backup root.`);
    for (const [otherName, other] of roots) {
      const message = `${name} must be separate from the ${otherName.toLowerCase()}.`;
      if (otherName !== name) assertPathOutsideRoot(root, other, message);
    }
  }
  const message = 'Target data root lookup must not pass through the restore staging root.';
  for (const entry of await traversedPathEntries(targetRoot)) {
    assertPathOutsideRoot(entry, stagingRoot, message);
  }
  const targetEntry = join(await resolveRestorePath(dirname(targetRoot)), basename(targetRoot));
  const targetMessage = 'Target data root lookup must not pass through the target data root.';
  for (const entry of await traversedPathEntries(dirname(targetRoot))) {
    assertPathOutsideRoot(entry, targetEntry, targetMessage);
  }
}

/**
 * Lists the start directory and each entry the operating system visits to resolve a path.
 *
 * A missing entry can appear later only as a directory that restore creates, so the walk continues
 * through it as an ordinary directory.
 *
 * @param path Path as supplied.
 * @returns Entries in visit order, including the entries inside each followed alias.
 */
async function traversedPathEntries(path: string): Promise<string[]> {
  const separator = sep === '\\' ? /[\\/]/ : sep;
  const pathRoot = parse(path).root;
  let directory = pathRoot ? resolve(pathRoot) : process.cwd();
  const entries = [directory];
  const pending = path.slice(pathRoot.length).split(separator);
  let links = 0;

  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    const entry = join(directory, name);
    entries.push(entry);
    const stat = await lstat(entry).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat?.isSymbolicLink()) {
      directory = entry;
      continue;
    }
    // Linux follows at most 40 links in one resolution.
    if (++links > 40) throw new Error(`Restore path follows too many aliases: ${path}`);
    const target = await readlink(entry);
    const targetRoot = parse(target).root;
    if (targetRoot) directory = resolve(directory, targetRoot);
    pending.unshift(...target.slice(targetRoot.length).split(separator));
  }
  return entries;
}

/** Resolves the existing portion of a restore path before appending any missing leaf entries. */
async function resolveRestorePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    return join(await resolveRestorePath(parent), basename(path));
  }
}
