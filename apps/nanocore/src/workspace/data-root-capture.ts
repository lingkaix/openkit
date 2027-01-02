import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { measureCanonicalFileAsync } from '@openkit/storage';
import {
  classifyDataRootBackupPath,
  collectExcludedWorkspaceBackupSummary,
  type ExcludedWorkspaceBackupSummary,
} from '../storage/backup-set.js';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { isAdmittedDataRootDatabasePath } from './data-root-backup.js';
import { verifyServerWorkspaceBackupSealSync } from './workspace-backup-bundle.js';

/*
 * Copies the non-rebuildable backup set of a Data Root as it is at one moment.
 *
 * The first pass copies while people work. The caller then closes every database, and further passes
 * copy only what is different, until one pass finds every file as the pass before it did. At the time
 * between those two passes, the copy and the deployment were the same, whoever writes files.
 */

/** One file of the copy. The mark tells whether the file of the deployment is still the copied one. */
interface CapturedFile {
  readonly mark: string | null;
  readonly bytes: number;
  readonly digest: string;
}

/** What a copy holds: its files, directory modes, and excluded earlier Workspace backups. */
export interface CapturedDataRoot {
  readonly directories: ReadonlyMap<string, number>;
  readonly files: ReadonlyMap<string, CapturedFile>;
  readonly excludedWorkspaceBackups: ExcludedWorkspaceBackupSummary;
}

export interface CaptureDataRootInput {
  readonly dataRoot: string;
  readonly backupRoot: string;
  /** What the earlier passes copied. Null starts a new copy. */
  readonly earlier: CapturedDataRoot | null;
  /** Whether every database is closed. Only then the copy can come to an end. */
  readonly isHeld: boolean;
}

/** Two changes of a file within one tick of the file system clock can look the same. */
const CLOCK_TICK_NS = 20_000_000n;
const SETTLE_MS = 20_000;

/** Answers undefined for a file that is gone. Nothing names such a file, or its record went first. */
async function unlessGone<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Lists the deployment backup set through storage/backup-set.ts, excluding rebuildable and operational paths. */
async function list(dataRoot: string) {
  const settledBefore = BigInt(Date.now()) * 1_000_000n - CLOCK_TICK_NS;
  const rawFiles = new Map<string, string | null>();
  const directories = new Map([['', (await lstat(dataRoot)).mode & 0o7777]]);
  const visit = async (directory: string): Promise<void> => {
    const names = (await unlessGone(readdir(join(dataRoot, directory)))) ?? [];
    await Promise.all(
      names.map(async (name) => {
        const path = directory ? `${directory}/${name}` : name;
        const stat = await unlessGone(lstat(join(dataRoot, path), { bigint: true }));
        if (!stat) return;
        if (stat.isDirectory()) {
          const decision = classifyDataRootBackupPath(path, { kind: 'directory' });
          if (decision.action === 'refuse') {
            throw new WorkerTaskError(
              'recovery_required',
              `The deployment contains an unresolved restore state: ${path}`
            );
          }
          if (decision.action === 'exclude') return;
          if (path === 'workspaces/.restore') {
            // Empty restore namespace is normal after completed Workspace restores; visit inside so any leftover slot refuses.
            await visit(path);
            return;
          }
          directories.set(path, Number(stat.mode & 0o7777n));
          await visit(path);
        } else if (stat.isFile()) {
          const decision = classifyDataRootBackupPath(path, { kind: 'file' });
          if (decision.action === 'refuse') {
            throw new WorkerTaskError(
              'recovery_required',
              `The deployment contains an unresolved restore state: ${path}`
            );
          }
          if (decision.action === 'exclude') return;
          const { ctimeNs, ino, mode, size } = stat;
          rawFiles.set(path, ctimeNs < settledBefore ? `${ino}:${mode}:${size}:${ctimeNs}` : null);
        } else {
          throw new WorkerTaskError(
            'recovery_required',
            `The deployment holds a link or a special file: ${path}`
          );
        }
      })
    );
  };
  await visit('');

  const admittedDatabases = new Set<string>(
    [...rawFiles.keys()].filter(isAdmittedDataRootDatabasePath)
  );
  const files = new Map<string, string | null>();
  for (const [path, mark] of rawFiles) {
    const decision = classifyDataRootBackupPath(path, { kind: 'file', admittedDatabases });
    if (decision.action !== 'include') continue;
    files.set(path, mark);
  }
  let deploymentId: string | null = null;
  try {
    deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  } catch {
    deploymentId = null;
  }
  const excludedWorkspaceBackups = collectExcludedWorkspaceBackupSummary(
    dataRoot,
    ({ workspaceId, backupId, bundleDir }) => {
      if (!deploymentId) return null;
      const { manifest } = verifyServerWorkspaceBackupSealSync({
        bundleDir,
        expectedWorkspaceId: workspaceId,
        expectedBackupId: backupId,
        expectedDeploymentId: deploymentId,
        mayBeAsFound: true,
      });
      return {
        purpose: manifest.purpose,
        asFound: manifest.asFound,
        request: manifest.request,
      };
    }
  );
  return { directories, files, excludedWorkspaceBackups };
}

/** Makes the copy like the deployment, and tells whether it had to change anything. */
async function follow(
  { backupRoot, dataRoot }: CaptureDataRootInput,
  earlier: CapturedDataRoot
): Promise<{ readonly captured: CapturedDataRoot; readonly isUnchanged: boolean }> {
  const { directories, files, excludedWorkspaceBackups } = await list(dataRoot);
  const captured = new Map<string, CapturedFile>();
  let isUnchanged = true;
  for (const path of [...earlier.files.keys(), ...earlier.directories.keys()])
    if (!files.has(path) && !directories.has(path)) {
      await rm(join(backupRoot, path), { force: true, recursive: true });
      isUnchanged = false;
    }
  for (const path of [...directories.keys()].sort())
    await mkdir(join(backupRoot, path), { recursive: true, mode: 0o700 });
  for (const [path, mark] of files) {
    const known = earlier.files.get(path);
    if (known && mark !== null && known.mark === mark) {
      captured.set(path, known);
      continue;
    }
    isUnchanged = false;
    const copy = join(backupRoot, path);
    await rm(copy, { force: true });
    const source = join(dataRoot, path);
    const copied = await unlessGone(
      copyFile(source, copy, constants.COPYFILE_FICLONE).then(() => true)
    );
    if (!copied) continue;
    const { byteLength: bytes, contentDigest: digest } = await measureCanonicalFileAsync(copy);
    captured.set(path, { mark, bytes, digest });
  }
  return {
    captured: { directories, files: captured, excludedWorkspaceBackups },
    isUnchanged,
  };
}

/**
 * Copies the Data Root backup set to a place outside of it, or brings an earlier copy up to date.
 *
 * With every database closed it ends when the copy is the deployment at one moment. It fails when
 * files go on changing.
 */
export async function captureDataRoot(input: CaptureDataRootInput): Promise<CapturedDataRoot> {
  const { backupRoot, earlier, isHeld } = input;
  if (!earlier) {
    await rm(backupRoot, { force: true, recursive: true });
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  }
  let captured: CapturedDataRoot = earlier ?? {
    directories: new Map(),
    files: new Map(),
    excludedWorkspaceBackups: { total: 0, manual: 0, asFound: 0, unreadable: 0, byWorkspace: {} },
  };
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const pass = await follow(input, captured);
    captured = pass.captured;
    if (!isHeld) return captured;
    if (pass.isUnchanged) break;
    if (Date.now() > deadline)
      throw new WorkerTaskError(
        'recovery_required',
        'Files of the deployment went on changing while its databases were closed. Try again later.'
      );
    await delay(25);
  }
  for (const [path, mode] of [...captured.directories].sort(([a], [b]) => b.length - a.length))
    await chmod(join(backupRoot, path), mode);
  return captured;
}
