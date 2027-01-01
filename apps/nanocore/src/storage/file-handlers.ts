import { constants, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  assertCanonicalDirectory,
  measureCanonicalFile,
  readCanonicalTextFile,
  STORAGE_LIMITS,
  syncCanonicalDirectory,
  syncCanonicalTreeAsync,
  writeCanonicalFileAtomic,
} from '@openkit/storage';
import { WorkerTaskError } from './file-worker-error.js';
import { atomicWrite } from './stored-trees.js';

function digestOf(bytes: Uint8Array): string {
  return `sha256:${sha256Hex(bytes)}`;
}

/** Makes a directory, and makes each new entry on the way to it durable. */
function makeDirectory(directory: string): void {
  const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (created === undefined) return;
  const last = dirname(created);
  for (let current = directory; current !== last; ) {
    current = dirname(current);
    syncCanonicalDirectory(current);
  }
}

/** Stores a file that must not exist yet. */
function createFile(path: string, content: Uint8Array): void {
  try {
    writeCanonicalFileAtomic(path, content, content.byteLength, undefined, undefined, 'create');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new WorkerTaskError('conflict', 'A file with this name is stored already.', {
      cause: error,
    });
  }
}

async function readRegularFileNoFollow(filePath: string, maxBytes?: number): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new WorkerTaskError('not_found', 'File not found.', { cause: error });
    }
    logRedactedErrorCause('file_open_failed', error);
    throw new WorkerTaskError('recovery_required', 'File could not be opened safely.', {
      cause: error,
    });
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new WorkerTaskError('recovery_required', 'Target is not a regular file.');
    }
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw new WorkerTaskError('recovery_required', 'File exceeds maximum allowed size.');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export const storageFileHandlers = {
  exists(request: { readonly path: string }) {
    return { exists: existsSync(request.path) };
  },

  async 'sync-tree'(request: { readonly path: string }) {
    await syncCanonicalTreeAsync(request.path);
    return { ok: true };
  },

  async 'read-text'(request: { readonly path: string; readonly optional?: boolean | undefined }) {
    if (request.optional && !existsSync(request.path)) {
      return { exists: false, text: null };
    }
    const bytes = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { exists: true, text };
    } catch (error) {
      throw new WorkerTaskError('recovery_required', 'File is not valid UTF-8.', {
        cause: error,
      });
    }
  },

  async 'read-verified'(request: {
    readonly root: string;
    readonly relativePath: string;
    readonly expectedByteLength?: number | undefined;
    readonly expectedDigest?: string | undefined;
    readonly maxBytes?: number | undefined;
  }) {
    const contentRoot = resolve(request.root);
    if (isAbsolute(request.relativePath)) {
      throw new WorkerTaskError('recovery_required', 'Relative content path must not be absolute.');
    }
    const filePath = resolve(contentRoot, request.relativePath);
    const rel = relative(contentRoot, filePath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new WorkerTaskError('recovery_required', 'Content path escapes root.');
    }
    const parentDir = dirname(filePath);
    let resolvedRoot: string;
    let resolvedParent: string;
    try {
      [resolvedRoot, resolvedParent] = await Promise.all([
        realpath(contentRoot),
        realpath(parentDir),
      ]);
    } catch (error) {
      logRedactedErrorCause('content_directory_unverified', error);
      throw new WorkerTaskError('recovery_required', 'Content directory cannot be verified.', {
        cause: error,
      });
    }
    if (resolvedRoot !== contentRoot || resolvedParent !== parentDir) {
      throw new WorkerTaskError('recovery_required', 'Content directory symlink mismatch.');
    }
    const bytes = await readRegularFileNoFollow(
      filePath,
      request.maxBytes ?? STORAGE_LIMITS.contentBytes
    );
    if (
      request.expectedByteLength !== undefined &&
      bytes.byteLength !== request.expectedByteLength
    ) {
      throw new WorkerTaskError('recovery_required', 'Content byte length mismatch.');
    }
    if (request.expectedDigest !== undefined && digestOf(bytes) !== request.expectedDigest) {
      throw new WorkerTaskError('recovery_required', 'Content digest mismatch.');
    }
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  },

  'write-atomic'(request: {
    readonly path: string;
    readonly bytes: Uint8Array;
    /** Refuses with `conflict` when the file exists already, and leaves it as it is. */
    readonly createOnly?: boolean | undefined;
    readonly createDirs?: boolean | undefined;
    readonly dirSync?: boolean | undefined;
  }) {
    const targetDir = dirname(request.path);
    if (request.createDirs !== false) {
      makeDirectory(targetDir);
    }
    if (request.createOnly) createFile(request.path, request.bytes);
    else atomicWrite(request.path, request.bytes);
    if (request.dirSync !== false) {
      syncCanonicalDirectory(targetDir);
    }
    return { byteLength: request.bytes.byteLength, digest: digestOf(request.bytes) };
  },

  async 'write-content-verified'(request: {
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly expectedDigest: string;
    readonly createDirs?: boolean | undefined;
  }) {
    const targetDir = dirname(request.path);
    if (request.createDirs !== false) {
      makeDirectory(targetDir);
    }
    if (existsSync(request.path)) {
      const existing = await readRegularFileNoFollow(request.path, STORAGE_LIMITS.contentBytes);
      if (digestOf(existing) !== request.expectedDigest) {
        throw new WorkerTaskError(
          'recovery_required',
          'Existing immutable content digest mismatch.'
        );
      }
      return { existed: true, byteLength: existing.byteLength, digest: request.expectedDigest };
    }
    atomicWrite(request.path, request.bytes);
    syncCanonicalDirectory(targetDir);
    return {
      existed: false,
      byteLength: request.bytes.byteLength,
      digest: request.expectedDigest,
    };
  },

  'read-jsonl-dir'(request: {
    readonly parentDir: string;
    readonly dir: string;
    readonly filePattern: string;
  }) {
    if (!lstatSync(request.parentDir, { throwIfNoEntry: false })) {
      return { files: [] };
    }
    assertCanonicalDirectory(request.parentDir);
    if (!lstatSync(request.dir, { throwIfNoEntry: false })) {
      return { files: [] };
    }
    assertCanonicalDirectory(request.dir);
    const pattern = new RegExp(request.filePattern);
    const entries = readdirSync(request.dir, { withFileTypes: true }).sort((a, b) =>
      compareCodeUnits(a.name, b.name)
    );
    const files: Array<{ readonly name: string; readonly text: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !pattern.test(entry.name)) {
        throw new WorkerTaskError('recovery_required', 'Unexpected file in durable ledger dir.');
      }
      files.push({
        name: entry.name,
        text: readCanonicalTextFile(join(request.dir, entry.name)),
      });
    }
    return { files };
  },

  'dir-is-empty'(request: { readonly path: string }) {
    const stat = lstatSync(request.path, { throwIfNoEntry: false });
    if (!stat) return { empty: true };
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorkerTaskError('recovery_required', 'Target path is not a canonical directory.');
    }
    return { empty: readdirSync(request.path).length === 0 };
  },

  'assert-canonical-dirs'(request: { readonly paths: readonly string[] }) {
    for (const dirPath of request.paths) {
      try {
        assertCanonicalDirectory(dirPath);
      } catch (error) {
        logRedactedErrorCause('directory_canonical_check_failed', error);
        throw new WorkerTaskError('recovery_required', 'Directory failed canonical check.', {
          cause: error,
        });
      }
    }
    return { ok: true };
  },

  'measure-files'(request: { readonly paths: readonly string[] }) {
    const measurements: Array<{ readonly byteLength: number; readonly contentDigest: string }> = [];
    for (const filePath of request.paths) {
      try {
        const measured = measureCanonicalFile(filePath);
        measurements.push({
          byteLength: measured.byteLength,
          contentDigest: measured.contentDigest,
        });
      } catch (error) {
        logRedactedErrorCause('file_measurement_failed', error);
        throw new WorkerTaskError('recovery_required', 'File could not be measured safely.', {
          cause: error,
        });
      }
    }
    return { measurements };
  },
};
