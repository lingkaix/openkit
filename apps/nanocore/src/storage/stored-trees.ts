import {
  type BigIntStats,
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
import { join, relative, sep } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  syncCanonicalDirectory,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { WorkerTaskError } from './file-worker-error.js';
import { workspaceGenerationPath } from './fs-layout.js';

export const SQLITE_DIRTY_SIDECAR_SUFFIXES = [
  '-wal',
  '-shm',
  '-journal',
  '.creating',
  '.creating-wal',
  '.creating-shm',
  '.creating-journal',
] as const;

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
  readonly totalBytes: number;
}

/** What tells that nobody touched a file since Core measured it. */
export const fileState = ({ ino, size, mtimeNs, ctimeNs }: BigIntStats) =>
  `${ino}:${size}:${mtimeNs}:${ctimeNs}`;

/** Measures every file and directory of a tree that nobody writes to. */
function _measureTree(
  root: string,
  /** The digest of a file that is still as it was measured before. */
  unchanged: (path: string, state: string) => string | undefined = () => undefined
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
        const sha256 =
          unchanged(path, fileState(stat)) ?? measureCanonicalFile(absolute).contentDigest;
        files.push({ path, mode, bytes: Number(stat.size), sha256 });
      } else {
        throw new WorkerTaskError('recovery_required', `${path} is no file and no directory.`);
      }
    }
  };
  walk('');
  return {
    digest: `sha256:${sha256CanonicalJson({ files, directories })}`,
    files,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  };
}

/** Measures every file and directory of a tree that nobody writes to. */
export function measureTree(
  root: string,
  /** The digest of a file that is still as it was measured before. */
  unchanged: (path: string, state: string) => string | undefined = () => undefined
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
        const sha256 =
          unchanged(path, fileState(stat)) ?? measureCanonicalFile(absolute).contentDigest;
        files.push({ path, mode, bytes: Number(stat.size), sha256 });
      } else {
        throw new WorkerTaskError('recovery_required', `${path} is no file and no directory.`);
      }
    }
  };
  walk('');
  return {
    digest: `sha256:${sha256CanonicalJson({ files, directories })}`,
    files,
    totalBytes: files.reduce((total, file) => total + file.bytes, 0),
  };
}

/** Read-only safety audit of a victim directory BEFORE any entry is unlinked (no partial damage on hold). */
export function auditVerifiedVictimTreeSync(
  victimDir: string,
  expectedParentDev: number,
  workspaceId: string,
  expectedGeneration: number
): void {
  const rootStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (!rootStat) return;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== expectedParentDev) {
    throw new WorkerTaskError('recovery_required', `Victim directory is unsafe: ${victimDir}`);
  }
  assertCanonicalDirectory(victimDir);

  const victimDbDir = join(victimDir, 'db');
  const victimDbDirStat = lstatSync(victimDbDir, { throwIfNoEntry: false });
  if (victimDbDirStat) {
    if (
      !victimDbDirStat.isDirectory() ||
      victimDbDirStat.isSymbolicLink() ||
      victimDbDirStat.dev !== expectedParentDev
    ) {
      throw new WorkerTaskError(
        'recovery_required',
        `Victim db directory is unsafe: ${victimDbDir}`
      );
    }
    const expectedBase = relative(
      victimDbDir,
      workspaceGenerationPath(victimDir, workspaceId, expectedGeneration)
    );
    for (const entry of readdirSync(victimDbDir, { withFileTypes: true })) {
      const child = join(victimDbDir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev || meta.isSymbolicLink() || !meta.isFile()) {
        throw new WorkerTaskError(
          'recovery_required',
          `Victim db directory contains unsafe entry: ${entry.name}`
        );
      }
      const matchesExpected =
        entry.name === expectedBase ||
        SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name === `${expectedBase}${suffix}`);
      if (!matchesExpected) {
        throw new WorkerTaskError(
          'recovery_required',
          `Victim db directory contains unexpected generation file: ${entry.name}`
        );
      }
    }
  }

  const auditDir = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev) {
        throw new WorkerTaskError('recovery_required', `Victim tree mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim tree symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        auditDir(child);
      } else if (!meta.isFile()) {
        throw new WorkerTaskError('recovery_required', `Victim tree special file at ${child}`);
      }
    }
  };
  auditDir(victimDir);
}

/** Safe bottom-up victim removal (never follows symlinks, never crosses mounts, removes `db/` sidecars, DB, and root last). */
export function removeVerifiedVictimTreeSync(victimDir: string, expectedParentDev: number): void {
  const rootStat = lstatSync(victimDir, { throwIfNoEntry: false });
  if (!rootStat) return;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== expectedParentDev) {
    throw new WorkerTaskError('recovery_required', `Victim directory is unsafe: ${victimDir}`);
  }
  assertCanonicalDirectory(victimDir);

  const removeDirContents = (dir: string, isRoot: boolean, isDbDir: boolean): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    const deferred: typeof entries = [];
    for (const entry of entries) {
      if (isRoot && entry.name === 'db') {
        deferred.push(entry);
        continue;
      }
      if (isDbDir && !SQLITE_DIRTY_SIDECAR_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        deferred.push(entry);
        continue;
      }
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev) {
        throw new WorkerTaskError('recovery_required', `Victim tree mount crossing at ${child}`);
      }
      if (meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim tree symlink at ${child}`);
      }
      if (meta.isDirectory()) {
        removeDirContents(child, false, false);
        rmdirSync(child);
      } else if (meta.isFile()) {
        unlinkSync(child);
      } else {
        throw new WorkerTaskError('recovery_required', `Victim tree special file at ${child}`);
      }
    }
    for (const entry of deferred) {
      const child = join(dir, entry.name);
      const meta = lstatSync(child);
      if (meta.dev !== expectedParentDev || meta.isSymbolicLink()) {
        throw new WorkerTaskError('recovery_required', `Victim db entry is unsafe: ${child}`);
      }
      if (meta.isDirectory()) {
        removeDirContents(child, false, true);
        rmdirSync(child);
      } else if (meta.isFile()) {
        unlinkSync(child);
      } else {
        throw new WorkerTaskError('recovery_required', `Victim db entry is unsafe: ${child}`);
      }
    }
  };

  removeDirContents(victimDir, true, false);
  rmdirSync(victimDir);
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
