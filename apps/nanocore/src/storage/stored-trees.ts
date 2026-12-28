import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  syncCanonicalDirectory,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { WorkerTaskError } from './file-worker-error.js';

export function ensureDirectoriesTrackingCreated(
  baseExisting: string,
  segments: readonly string[]
): readonly string[] {
  const created: string[] = [];
  let cursor = baseExisting;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      mkdirSync(cursor, { mode: 0o700 });
      created.push(cursor);
    } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorkerTaskError(
        'recovery_required',
        `Path is not a canonical directory: ${cursor}`
      );
    }
  }
  return created;
}

export function syncTreeBottomUpSync(rootDir: string): void {
  const dirs: string[] = [];
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new WorkerTaskError('recovery_required', `Not a canonical directory: ${rootDir}`);
  }
  const rootDev = rootStat.dev;
  const walk = (dir: string): void => {
    dirs.push(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    )) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== rootDev) {
        throw new WorkerTaskError('recovery_required', `Filesystem mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Unexpected symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        walk(child);
      }
    }
  };
  walk(rootDir);
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    syncCanonicalDirectory(dirs[i]!);
  }
}

export interface MeasuredTree {
  /** Two trees with the same digest hold the same files, bytes, directories and modes. */
  readonly digest: string;
  readonly files: readonly {
    readonly path: string;
    readonly mode: number;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly directories: readonly { readonly path: string; readonly mode: number }[];
  readonly totalBytes: number;
}

/** What tells that nobody touched a file since Core measured it. */
export const fileState = ({ ino, size, mtimeNs, ctimeNs }: BigIntStats) =>
  `${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** Measures every file and directory of a tree that nobody writes to. */
export function measureTree(
  root: string,
  {
    unchanged = () => undefined,
    unreadable,
    other = (path) => {
      throw new WorkerTaskError('recovery_required', `${path} is no file and no directory.`);
    },
  }: {
    /** The digest of a file that is still as it was measured before. */
    readonly unchanged?: (path: string, state: string) => string | undefined;
    /** Takes responsibility for a failed read. Only measured files enter the inventory. */
    readonly unreadable?: (path: string, state: string, cause: unknown) => void;
    /** Takes a link or a special file. Without it, the tree must have none. */
    readonly other?: (path: string) => void;
  } = {}
): MeasuredTree {
  const device = lstatSync(root).dev;
  const files: MeasuredTree['files'][number][] = [];
  const directories: { readonly path: string; readonly mode: number }[] = [];
  const walk = (parent: string) => {
    for (const name of readdirSync(join(root, parent)).sort(compareCodeUnits)) {
      const path = parent ? `${parent}/${name}` : name;
      const absolute = join(root, path);
      const stat = lstatSync(absolute, { bigint: true });
      const mode = Number(stat.mode & 0o777n);
      if (Number(stat.dev) !== device)
        throw new WorkerTaskError('recovery_required', `Another filesystem is mounted at ${path}.`);
      if (stat.isDirectory()) {
        directories.push({ path, mode });
        walk(path);
      } else if (stat.isFile()) {
        const state = fileState(stat);
        let sha256 = unchanged(path, state);
        if (sha256 === undefined) {
          try {
            sha256 = measureCanonicalFile(absolute).contentDigest;
          } catch (cause) {
            if (!unreadable) throw cause;
            const after = lstatSync(absolute, { bigint: true });
            if (!after.isFile() || after.dev !== stat.dev || fileState(after) !== state)
              throw cause;
            unreadable(path, state, cause);
            continue;
          }
        }
        files.push({ path, mode, bytes: Number(stat.size), sha256 });
      } else {
        other(path);
      }
    }
  };
  walk('');
  return {
    digest: `sha256:${sha256CanonicalJson({ files, directories })}`,
    files,
    directories,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  };
}

/**
 * Removes a whole tree and follows no link. A file named as `last` stays until everything else is
 * gone, so a tree that still has it tells that somebody has to finish the removal.
 */
export function removeTree(root: string, last?: string): void {
  const { dev } = lstatSync(root);
  const remove = (path: string, except?: string) => {
    if (path === except) return;
    const stat = lstatSync(path);
    if (stat.dev !== dev)
      throw new WorkerTaskError('recovery_required', `Another filesystem is mounted at ${path}.`);
    if (!stat.isDirectory()) return unlinkSync(path);
    // A person can make a directory read-only.
    if ((stat.mode & 0o700) !== 0o700) chmodSync(path, stat.mode | 0o700);
    for (const name of readdirSync(path)) remove(join(path, name), except);
    if (!except?.startsWith(`${path}${sep}`)) rmdirSync(path);
  };
  // Without it an earlier removal came as far as the empty directories.
  if (last && lstatSync(last, { throwIfNoEntry: false })) {
    remove(root, last);
    for (let path = dirname(last); path.startsWith(root); path = dirname(path))
      syncCanonicalDirectory(path);
  }
  remove(root);
}

export function syncInstalledFile(filePath: string): void {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Installed Knowledge package original is not a regular file.');
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function atomicWrite(path: string, content: string | Uint8Array): void {
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
  writeCanonicalFileAtomic(path, content, byteLength, undefined, undefined, 'replace');
}

export function listRegularExportFilesSync(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dirPath: string): void => {
    assertCanonicalDirectory(dirPath);
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', 'Export tree contains a symbolic link.');
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        if (stat.nlink !== 1) {
          throw new WorkerTaskError(
            'recovery_required',
            'Export tree contains a hard-linked file.'
          );
        }
        const rel = relative(rootDir, fullPath).split(sep).join('/');
        files.push(rel);
      } else {
        throw new WorkerTaskError('recovery_required', 'Export tree contains a special file.');
      }
    }
  };
  walk(rootDir);
  files.sort(compareCodeUnits);
  return files;
}
