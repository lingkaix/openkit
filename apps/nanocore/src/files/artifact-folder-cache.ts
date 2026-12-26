import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  createPrivateTree,
  ensureTreeDirectory,
  movePrivateTree,
  removePrivateTree,
  syncTreeDirectory,
  verifyCanonicalFileAsync,
  writePrivateTreeMetadata,
} from '@openkit/storage';
import { z } from 'zod';
import type { FileStorageAdmission } from './file-admission.js';
import { ArtifactPayloadCleanupError } from './file-payload.js';
import { artifactFilePayloadPath } from './file-records.js';
import {
  MAX_ZIP_EXPANDED_BYTES,
  stageZipSnapshot,
  ZipExtractionBudget,
  type ZipSnapshotFile,
} from './zip-snapshot.js';

/** Versioned output-changing processor identity; nested archives remain ordinary files. */
export const ZIP_FOLDER_PROCESSOR = 'openkit.zip.v1';
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const manifestSchema = z
  .object({
    processor: z.literal(ZIP_FOLDER_PROCESSOR),
    artifactId: z.string(),
    artifactVersion: z.number().int().positive(),
    contentDigest: digestSchema,
    files: z
      .array(
        z
          .object({
            relativePath: z.string().max(4096),
            byteLength: z.number().int().nonnegative(),
            contentDigest: digestSchema,
          })
          .strict()
      )
      .max(100_000),
    directories: z.array(z.string().max(4096)).max(131_072),
  })
  .strict();
const inflight = new Map<string, Promise<ArtifactFolderSnapshot>>();

/** The existing immutable Artifact version is the only durable source authority. */
interface ArtifactFolderSource {
  readonly workspaceRoot: string;
  readonly artifactId: string;
  readonly artifactVersion: number;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Verified disposable tree for existing Worker slot materialization, never an editable mount. */
interface ArtifactFolderSnapshot {
  readonly root: string;
  readonly files: readonly ZipSnapshotFile[];
  readonly directories: readonly string[];
  readonly expandedBytes: number;
  readonly representationDigest: string;
}

/** Internal signal routing corrupt/mismatched cache refusals through descriptor cleanup and final authorization checks. */
class CorruptFolderCacheError extends Error {
  constructor(message = 'The folder cache is inconsistent.') {
    super(message);
    this.name = 'CorruptFolderCacheError';
  }
}

/** Reuses a complete exact-source cache, or explicitly extracts and atomically publishes one. No original, Artifact record, Review, Item or command receipt changes. */
export async function ensureArtifactFolderSnapshot(input: {
  readonly source: ArtifactFolderSource;
  readonly admission: FileStorageAdmission;
  readonly assertAuthorized: () => void | Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<ArtifactFolderSnapshot> {
  const ready = await readArtifactFolderSnapshot(input);
  if (ready) {
    input.signal?.throwIfAborted();
    await input.assertAuthorized();
    return ready;
  }
  await input.assertAuthorized();
  const cacheRoot = resolve(folderCacheRoot(input.source));
  let pending = inflight.get(cacheRoot);
  if (!pending) {
    // Re-check inside the exclusive per-cacheRoot slot before reservation or destructive replacement
    // so a delayed miss from outside cannot remove a winner published while it waited.
    pending = Promise.resolve().then(
      async () => (await readArtifactFolderSnapshot(input)) ?? buildSnapshot(input)
    );
    inflight.set(cacheRoot, pending);
    void pending
      .finally(() => {
        if (inflight.get(cacheRoot) === pending) inflight.delete(cacheRoot);
      })
      .catch(() => {});
  }
  const result = await pending;
  input.signal?.throwIfAborted();
  await input.assertAuthorized();
  return result;
}

/** Returns null for missing, stale or corrupt derived bytes. Missing or changed original authority fails closed; no cache can substitute for it. The caller rechecks current source audience on every use. */
export async function readArtifactFolderSnapshot(input: {
  readonly source: ArtifactFolderSource;
  readonly assertAuthorized: () => void | Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<ArtifactFolderSnapshot | null> {
  input.signal?.throwIfAborted();
  await input.assertAuthorized();
  const payloadPath = artifactFilePayloadPath(
    input.source.workspaceRoot,
    input.source.artifactId,
    input.source.artifactVersion
  );
  await verifyCanonicalFileAsync(
    payloadPath,
    { byteLength: input.source.byteLength, contentDigest: input.source.contentDigest },
    5,
    input.signal
  );
  const cacheRoot = folderCacheRoot(input.source);
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  let snapshot: ArtifactFolderSnapshot;
  try {
    await assertDirectory(dirname(cacheRoot));
    await assertDirectory(cacheRoot);
    const manifestPath = join(cacheRoot, 'inventory.json');
    const file = await open(
      manifestPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    let bytes: Buffer;
    try {
      const metadata = await file.stat({ bigint: true });
      if (
        !metadata.isFile() ||
        metadata.nlink !== 1n ||
        metadata.size < 0n ||
        metadata.size > BigInt(MAX_MANIFEST_BYTES)
      )
        throw new CorruptFolderCacheError();
      const expectedLength = Number(metadata.size);
      bytes = Buffer.allocUnsafe(expectedLength);
      let offset = 0;
      while (offset < expectedLength) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(
          bytes,
          offset,
          Math.min(65_536, expectedLength - offset),
          offset
        );
        if (!bytesRead) throw new CorruptFolderCacheError();
        offset += bytesRead;
      }
      const trailing = Buffer.allocUnsafe(1);
      const eof = await file.read(trailing, 0, 1, expectedLength);
      const after = await file.stat({ bigint: true });
      const selected = await lstat(manifestPath, { bigint: true });
      if (
        eof.bytesRead !== 0 ||
        offset !== expectedLength ||
        after.size !== metadata.size ||
        after.mtimeNs !== metadata.mtimeNs ||
        after.ctimeNs !== metadata.ctimeNs ||
        after.nlink !== 1n ||
        !selected.isFile() ||
        selected.isSymbolicLink() ||
        selected.dev !== metadata.dev ||
        selected.ino !== metadata.ino
      )
        throw new CorruptFolderCacheError();
    } finally {
      await file.close();
    }
    const manifest = manifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    );
    if (
      manifest.artifactId !== input.source.artifactId ||
      manifest.artifactVersion !== input.source.artifactVersion ||
      manifest.contentDigest !== input.source.contentDigest
    )
      throw new CorruptFolderCacheError();
    const root = join(cacheRoot, 'tree');
    await assertDirectory(root);
    const expected = new Map<string, 'file' | 'directory'>();
    for (const directory of manifest.directories) {
      assertRelativePath(directory);
      if (expected.has(directory)) throw new CorruptFolderCacheError();
      expected.set(directory, 'directory');
    }
    let expandedBytes = 0;
    for (const entry of manifest.files) {
      signal.throwIfAborted();
      assertRelativePath(entry.relativePath);
      if (expected.has(entry.relativePath)) throw new CorruptFolderCacheError();
      expected.set(entry.relativePath, 'file');
      expandedBytes += entry.byteLength;
      if (expandedBytes > MAX_ZIP_EXPANDED_BYTES) throw new CorruptFolderCacheError();
    }
    await verifyTree(root, '', expected, signal);
    if (expected.size) throw new CorruptFolderCacheError();
    for (const entry of manifest.files) {
      signal.throwIfAborted();
      const entryPath = join(root, entry.relativePath);
      const handle = await open(
        entryPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const metadata = await handle.stat({ bigint: true });
        if (
          !metadata.isFile() ||
          metadata.nlink !== 1n ||
          metadata.size !== BigInt(entry.byteLength)
        )
          throw new CorruptFolderCacheError();
        const hash = createHash('sha256');
        let actual = 0;
        const stream = createReadStream('', {
          fd: handle.fd,
          autoClose: false,
          highWaterMark: 65_536,
          signal,
        });
        for await (const chunk of stream) {
          actual += (chunk as Buffer).length;
          if (actual > entry.byteLength) throw new CorruptFolderCacheError();
          hash.update(chunk as Buffer);
        }
        const after = await handle.stat({ bigint: true });
        const selected = await lstat(entryPath, { bigint: true });
        if (
          actual !== entry.byteLength ||
          after.size !== metadata.size ||
          after.mtimeNs !== metadata.mtimeNs ||
          after.ctimeNs !== metadata.ctimeNs ||
          after.nlink !== 1n ||
          !selected.isFile() ||
          selected.isSymbolicLink() ||
          selected.dev !== metadata.dev ||
          selected.ino !== metadata.ino ||
          `sha256:${hash.digest('hex')}` !== entry.contentDigest
        )
          throw new CorruptFolderCacheError();
      } finally {
        await handle.close();
      }
    }
    snapshot = {
      root,
      files: manifest.files,
      directories: manifest.directories,
      expandedBytes,
      representationDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    };
  } catch {
    signal.throwIfAborted();
    // A corrupt derivative is rebuildable; current source access remains mandatory.
    await input.assertAuthorized();
    return null;
  }
  signal.throwIfAborted();
  await input.assertAuthorized();
  return snapshot;
}

/** Reserves the complete extraction forecast before reading a parser entry. */
async function buildSnapshot(
  input: Parameters<typeof ensureArtifactFolderSnapshot>[0]
): Promise<ArtifactFolderSnapshot> {
  const budget = new ZipExtractionBudget(input.signal);
  const reservation = await input.admission.reserveAsync(
    {
      stagingBytes: 0n,
      extractionBytes: BigInt(MAX_ZIP_EXPANDED_BYTES),
      derivativeBytes: BigInt(MAX_MANIFEST_BYTES) + 1_073_741_824n,
      publicationBytes: 0n,
    },
    { signal: budget.signal }
  );
  let staged: Awaited<ReturnType<typeof stageZipSnapshot>> | undefined;
  let stageRoot: string | undefined;
  let envelope: string | undefined;
  let cleanupUnproved = false;
  let result: ArtifactFolderSnapshot | undefined;
  const failures: unknown[] = [];
  try {
    staged = await stageZipSnapshot({
      workspaceRoot: input.source.workspaceRoot,
      archivePath: artifactFilePayloadPath(
        input.source.workspaceRoot,
        input.source.artifactId,
        input.source.artifactVersion
      ),
      budget,
      reservation,
      expectedArchive: {
        byteLength: input.source.byteLength,
        contentDigest: input.source.contentDigest,
      },
    });
    stageRoot = staged.root;
    const files = [...staged.files].sort((left, right) =>
      left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0
    );
    const directories = [...staged.directories].sort();
    const manifest = Buffer.from(
      JSON.stringify({
        processor: ZIP_FOLDER_PROCESSOR,
        artifactId: input.source.artifactId,
        artifactVersion: input.source.artifactVersion,
        contentDigest: input.source.contentDigest,
        files,
        directories,
      })
    );
    if (manifest.length > MAX_MANIFEST_BYTES)
      throw new Error('The ZIP inventory resource limit was exceeded.');
    // Move the completed private tree under a private envelope before one directory publication.
    envelope = await createPrivateTree(dirname(staged.root), 'zip-complete-');
    await movePrivateTree(staged.root, join(envelope, 'tree'));
    stageRoot = envelope;
    await writePrivateTreeMetadata(join(envelope, 'inventory.json'), manifest, (count) =>
      reservation.recordWritten(count)
    );
    for (const directory of [...directories].sort((left, right) => right.length - left.length)) {
      budget.signal.throwIfAborted();
      await syncTreeDirectory(join(envelope, 'tree', directory));
    }
    await syncTreeDirectory(join(envelope, 'tree'));
    await syncTreeDirectory(envelope);
    const destination = folderCacheRoot(input.source);
    const payloadPath = artifactFilePayloadPath(
      input.source.workspaceRoot,
      input.source.artifactId,
      input.source.artifactVersion
    );
    await ensureTreeDirectory(dirname(destination));
    budget.signal.throwIfAborted();
    await input.assertAuthorized();
    await verifyCanonicalFileAsync(
      payloadPath,
      { byteLength: input.source.byteLength, contentDigest: input.source.contentDigest },
      5,
      budget.signal
    );
    budget.signal.throwIfAborted();
    await reservation.assertAvailableAsync();
    budget.signal.throwIfAborted();
    await input.assertAuthorized();
    await removePrivateTree(destination);
    await reservation.assertAvailableAsync();
    budget.signal.throwIfAborted();
    await input.assertAuthorized();
    await movePrivateTree(envelope, destination);
    stageRoot = undefined;
    envelope = undefined;
    await syncTreeDirectory(dirname(destination));
    result = {
      root: join(destination, 'tree'),
      files,
      directories,
      expandedBytes: files.reduce((sum, entry) => sum + entry.byteLength, 0),
      representationDigest: `sha256:${createHash('sha256').update(manifest).digest('hex')}`,
    };
  } catch (error) {
    cleanupUnproved = error instanceof ArtifactPayloadCleanupError;
    failures.push(error);
  }
  try {
    if (stageRoot) await removePrivateTree(stageRoot);
    if (envelope && envelope !== stageRoot) await removePrivateTree(envelope);
  } catch (error) {
    cleanupUnproved = true;
    failures.push(error);
  }
  if (!cleanupUnproved) reservation.release();
  if (cleanupUnproved) throw new ArtifactPayloadCleanupError(failures);
  if (failures.length) throw failures[0];
  if (!result) throw new Error('The folder snapshot is unavailable.');
  return result;
}

/** Source-derived path; no caller path or separate folder identity is admitted. */
function folderCacheRoot(source: ArtifactFolderSource): string {
  return join(
    dirname(
      artifactFilePayloadPath(source.workspaceRoot, source.artifactId, source.artifactVersion)
    ),
    'derived',
    'zip-v1'
  );
}

/** Refuses cache redirection through links or non-directory nodes. */
async function assertDirectory(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink())
    throw new Error('The folder cache is unavailable.');
}

/** Applies the processor's containment syntax again before trusting a retained inventory. */
function assertRelativePath(path: string): void {
  if (
    !path ||
    path !== path.normalize('NFC') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    /[\\\0]/.test(path) ||
    path.split('/').length > 64 ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error('The folder inventory is invalid.');
}

/** Verifies the entire disposable tree, including unexpected files and links, before returning its root. */
async function verifyTree(
  root: string,
  prefix: string,
  expected: Map<string, 'file' | 'directory'>,
  signal: AbortSignal
): Promise<void> {
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    signal.throwIfAborted();
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const kind = expected.get(relative);
    if (
      !kind ||
      entry.isSymbolicLink() ||
      (kind === 'file' ? !entry.isFile() : !entry.isDirectory())
    )
      throw new Error('The folder cache is inconsistent.');
    expected.delete(relative);
    if (kind === 'directory') await verifyTree(root, relative, expected, signal);
  }
}
