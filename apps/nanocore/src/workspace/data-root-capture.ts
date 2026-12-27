import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { measureCanonicalFileAsync } from '@openkit/storage';
import Database from 'better-sqlite3';
import { WorkerTaskError } from '../storage/file-worker-error.js';
import { scrubTransientChannelMessageSources } from '../storage/migrate.js';
import { CHANNEL_STATE_DIRECTORY, DATA_ROOT_BACKUP_MANIFEST_FILE } from './data-root-backup.js';

/*
 * Copies a whole Data Root as it is at one moment.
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

/** What a copy holds: its files, and the mode of each directory. */
export interface CapturedDataRoot {
  readonly directories: ReadonlyMap<string, number>;
  readonly files: ReadonlyMap<string, CapturedFile>;
}

export interface CaptureDataRootInput {
  readonly dataRoot: string;
  readonly backupRoot: string;
  /** What the earlier passes copied. Null starts a new copy. */
  readonly earlier: CapturedDataRoot | null;
  /** Whether every database is closed. Only then the copy can come to an end. */
  readonly isHeld: boolean;
}

/** Skip whole directories before descent, including the Channel extension's state (A-STO-123). */
const LEFT_OUT: ReadonlySet<string> = new Set([
  CHANNEL_STATE_DIRECTORY,
  'server/runtime/nanocore.lock',
  DATA_ROOT_BACKUP_MANIFEST_FILE,
]);
/** Core goes on writing its own diagnostics, and no record names them. */
const DIAGNOSTICS = 'server/logs/';
/** Two changes of a file within one tick of the file system clock can look the same. */
const CLOCK_TICK_NS = 20_000_000n;
const SETTLE_MS = 20_000;
const WORKSPACE_DB_PATH = /^workspaces\/[^/]+\/db\/[^/]+\.sqlite$/u;

/** Scrubs temporary desktop Channel text from one settled Workspace SQLite backup copy (A-STO-123). */
async function scrubCapturedWorkspaceCopy(copyPath: string): Promise<boolean> {
  const db = new Database(copyPath, { fileMustExist: true });
  let scrubbed = false;
  try {
    scrubbed = scrubTransientChannelMessageSources(db);
    if (scrubbed) {
      db.exec('VACUUM');
      if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
        throw new Error('Backup SQLite copy requires DELETE journal mode.');
      }
      if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
        throw new Error('Backup SQLite copy failed integrity check.');
      }
    }
  } finally {
    db.close();
  }
  if (scrubbed) {
    await rm(`${copyPath}-wal`, { force: true });
    await rm(`${copyPath}-shm`, { force: true });
  }
  return scrubbed;
}

/** Answers undefined for a file that is gone. Nothing names such a file, or its record went first. */
async function unlessGone<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Lists the deployment. A file that changed just now gets no mark, so the next pass copies it again. */
async function list(dataRoot: string) {
  const settledBefore = BigInt(Date.now()) * 1_000_000n - CLOCK_TICK_NS;
  const files = new Map<string, string | null>();
  const directories = new Map([['', (await lstat(dataRoot)).mode & 0o7777]]);
  const visit = async (directory: string): Promise<void> => {
    const names = (await unlessGone(readdir(join(dataRoot, directory)))) ?? [];
    await Promise.all(
      names.map(async (name) => {
        const path = directory ? `${directory}/${name}` : name;
        if (LEFT_OUT.has(path)) return;
        const stat = await unlessGone(lstat(join(dataRoot, path), { bigint: true }));
        if (!stat) return;
        if (stat.isDirectory()) {
          directories.set(path, Number(stat.mode & 0o7777n));
          await visit(path);
        } else if (stat.isFile()) {
          const { ctimeNs, ino, mode, size } = stat;
          files.set(path, ctimeNs < settledBefore ? `${ino}:${mode}:${size}:${ctimeNs}` : null);
        } else
          throw new WorkerTaskError(
            'recovery_required',
            `The deployment holds a link or a special file: ${path}`
          );
      })
    );
  };
  await visit('');
  return { directories, files };
}

/** Makes the copy like the deployment, and tells whether it had to change anything. */
async function follow(
  { backupRoot, dataRoot }: CaptureDataRootInput,
  earlier: CapturedDataRoot
): Promise<{ readonly captured: CapturedDataRoot; readonly isUnchanged: boolean }> {
  const { directories, files } = await list(dataRoot);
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
    if (!path.startsWith(DIAGNOSTICS)) isUnchanged = false;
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
  return { captured: { directories, files: captured }, isUnchanged };
}

/**
 * Copies the Data Root to a place outside of it, or brings an earlier copy up to date.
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
  let captured = earlier ?? { directories: new Map(), files: new Map() };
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
  const scrubbedFiles = new Map(captured.files);
  for (const path of [...scrubbedFiles.keys()]) {
    if (!WORKSPACE_DB_PATH.test(path)) continue;
    const copy = join(backupRoot, path);
    if (await scrubCapturedWorkspaceCopy(copy)) {
      const { byteLength: bytes, contentDigest: digest } = await measureCanonicalFileAsync(copy);
      scrubbedFiles.set(path, { mark: null, bytes, digest });
      scrubbedFiles.delete(`${path}-wal`);
      scrubbedFiles.delete(`${path}-shm`);
    }
  }
  for (const [path, mode] of [...captured.directories].sort(([a], [b]) => b.length - a.length))
    await chmod(join(backupRoot, path), mode);
  return { directories: captured.directories, files: scrubbedFiles };
}
