import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import {
  createPrivateTree,
  ensureTreeDirectory,
  makePrivateTreeDirectory,
  measureCanonicalFileHandleAsync,
  removePrivateTree,
  writePrivateTreeFile,
} from '@openkit/storage';
import { fromRandomAccessReaderPromise, RandomAccessReader, type ZipFile } from 'yauzl';

import type { FileStorageReservation } from './file-admission.js';
import { ArtifactPayloadCleanupError } from './file-payload.js';

/** Current accepted cumulative limits, including explicitly requested nested extraction. */
export const MAX_ZIP_EXPANDED_BYTES = 4_000_000_000;
const MAX_ZIP_ENTRIES = 100_000;

/** Actual expansion accounting shared by all explicitly selected archive depths. */
export class ZipExtractionBudget {
  private bytes = 0;
  private entries = 0;
  private metadataBytes = 0;
  /** A single wall-time budget includes every explicitly admitted nested extraction. */
  readonly signal: AbortSignal;

  /** Begins one resource budget; nested extraction must receive this same object. */
  constructor(signal?: AbortSignal) {
    this.signal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
  }

  /** Counts actual entries and bounds retained inventory independently of file bodies. */
  admitEntry(name: string): void {
    this.signal.throwIfAborted();
    this.entries += 1;
    this.admitPath(name);
    if (this.entries > MAX_ZIP_ENTRIES) {
      throw new Error('The ZIP entry or inventory resource limit was exceeded.');
    }
  }

  /** Includes retained implicit parent paths in the independent inventory bound. */
  admitPath(name: string): void {
    this.metadataBytes += Buffer.byteLength(name, 'utf8') + 256;
    if (this.metadataBytes > 32 * 1024 * 1024) {
      throw new Error('The ZIP inventory resource limit was exceeded.');
    }
  }

  /** Refuses actual expanded chunks before a write can exceed the shared limit. */
  consume(byteLength: number): void {
    this.signal.throwIfAborted();
    if (
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength > MAX_ZIP_EXPANDED_BYTES - this.bytes
    ) {
      throw new Error('The ZIP expansion byte limit was exceeded.');
    }
    this.bytes += byteLength;
  }
}

/** One exact extracted regular file, without an independent product identity. */
export interface ZipSnapshotFile {
  readonly relativePath: string;
  readonly byteLength: number;
  readonly contentDigest: string;
}

/** Complete private extraction; no file or directory is visible as a product until publication. */
interface StagedZipSnapshot {
  readonly root: string;
  readonly files: readonly ZipSnapshotFile[];
  readonly directories: readonly string[];
  remove(): Promise<void>;
}

/** Extracts one explicitly selected ZIP using lazy entries, exact counts and private staging. Original archives are read only. Nested archives remain ordinary files; an explicit further extraction must reuse the same budget and capacity reservation. */
export async function stageZipSnapshot(input: {
  readonly workspaceRoot: string;
  readonly archivePath: string;
  readonly budget: ZipExtractionBudget;
  readonly reservation: FileStorageReservation;
  /** Binds source-owned extraction to the same verified original descriptor. */
  readonly expectedArchive?: { readonly byteLength: number; readonly contentDigest: string };
}): Promise<StagedZipSnapshot> {
  input.budget.signal.throwIfAborted();
  await input.reservation.assertAvailableAsync();
  const stagingParent = join(dirname(input.workspaceRoot), '.staging');
  await ensureTreeDirectory(stagingParent);
  const root = await createPrivateTree(stagingParent, 'zip-');
  const files: ZipSnapshotFile[] = [];
  const paths = new Map<string, { kind: 'file' | 'directory'; explicit: boolean }>();
  let archive: ZipFile | undefined;
  let handle: FileHandle | undefined;
  let pendingCloseErrors: unknown[] = [];
  const closeSources = async (): Promise<unknown[]> => {
    const errors: unknown[] = [];
    if (archive) {
      const currentArchive = archive;
      archive = undefined;
      try {
        currentArchive.close();
      } catch (closeError) {
        errors.push(closeError);
      }
    }
    if (handle !== undefined) {
      const currentHandle = handle;
      handle = undefined;
      try {
        await currentHandle.close();
      } catch (closeError) {
        errors.push(closeError);
      }
    }
    return errors;
  };
  try {
    handle = await open(
      input.archivePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const archiveMetadata = await handle.stat({ bigint: true });
    if (
      !archiveMetadata.isFile() ||
      archiveMetadata.nlink !== 1n ||
      archiveMetadata.size > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new Error('The ZIP source is not one regular file.');
    if (input.expectedArchive) {
      const measured = await measureCanonicalFileHandleAsync(handle, input.budget.signal);
      if (
        measured.byteLength !== input.expectedArchive.byteLength ||
        measured.contentDigest !== input.expectedArchive.contentDigest
      )
        throw new Error('The ZIP source integrity is inconsistent.');
    }
    const sourceHandle = handle;
    const totalSize = Number(archiveMetadata.size);
    input.budget.signal.throwIfAborted();
    archive = await fromRandomAccessReaderPromise(
      new FileHandleRandomAccessReader(sourceHandle),
      totalSize,
      {
        autoClose: false,
        lazyEntries: true,
        strictFileNames: true,
        validateEntrySizes: true,
      }
    );
    const directoryStart = zipDirectoryCursor(archive);
    // Cancellation can leave a pending central-directory read after iterator cleanup.
    archive.on('error', () => {});
    const entries = archive.eachEntry();
    try {
      for (;;) {
        const next = await untilAborted(entries.next(), input.budget.signal);
        if (next.done) break;
        const entry = next.value;
        if (entry.generalPurposeBitFlag & 0x800)
          new TextDecoder('utf-8', { fatal: true }).decode(entry.fileNameRaw);
        for (const extra of entry.extraFields) {
          if (extra.id === 0x7075) {
            if (extra.data.length < 5) throw new Error('The ZIP Unicode path field is malformed.');
            new TextDecoder('utf-8', { fatal: true }).decode(extra.data.subarray(5));
          }
        }
        const directory = entry.fileName.endsWith('/');
        const name = safeZipPath(entry.fileName, directory);
        input.budget.admitEntry(name);
        const type = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (
          entry.isEncrypted() ||
          (entry.generalPurposeBitFlag & 0x2041) !== 0 ||
          (entry.externalFileAttributes & 0x0448) !== 0 ||
          ((entry.externalFileAttributes & 0x10) !== 0 && !directory) ||
          !entry.canDecodeFileData() ||
          (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
          (directory && entry.uncompressedSize !== 0)
        ) {
          throw new Error('The ZIP entry type is unsupported.');
        }
        claimZipPath(paths, name, directory, input.budget);
        const destination = join(root, ...name.split('/'));
        if (directory) {
          await makePrivateTreeDirectory(destination);
          continue;
        }
        await makePrivateTreeDirectory(dirname(destination));
        // Own errors immediately, including cancellation while the destination open is pending.
        const sourcePromise = archive.openReadStreamPromise(entry).then((stream) => {
          stream.on('error', () => {});
          if (input.budget.signal.aborted) stream.destroy();
          return stream;
        });
        const source = await untilAborted(sourcePromise, input.budget.signal);
        let byteLength = 0;
        let checksum = 0;
        const hash = createHash('sha256');
        await writePrivateTreeFile({
          path: destination,
          source,
          signal: input.budget.signal,
          cancellationMessage: 'The ZIP extraction was cancelled.',
          onChunk: (bytes) => {
            input.budget.consume(bytes.byteLength);
            byteLength += bytes.byteLength;
            checksum = crc32(bytes, checksum);
            hash.update(bytes);
          },
          onWritten: (count) => input.reservation.recordWritten(count),
          validate: () => {
            if (byteLength !== entry.uncompressedSize || checksum !== entry.crc32)
              throw new Error('The ZIP entry size or checksum is inconsistent.');
          },
        });
        files.push({
          relativePath: name,
          byteLength,
          contentDigest: `sha256:${hash.digest('hex')}`,
        });
      }
    } finally {
      await entries.return?.();
    }
    input.budget.signal.throwIfAborted();
    await input.reservation.assertAvailableAsync();
    await assertZipDirectoryCompleteAsync(sourceHandle, archive, directoryStart, totalSize);
    const after = await sourceHandle.stat({ bigint: true });
    const selected = await lstat(input.archivePath, { bigint: true });
    if (
      after.dev !== archiveMetadata.dev ||
      after.ino !== archiveMetadata.ino ||
      after.size !== archiveMetadata.size ||
      after.nlink !== 1n ||
      after.mtimeNs !== archiveMetadata.mtimeNs ||
      after.ctimeNs !== archiveMetadata.ctimeNs ||
      !selected.isFile() ||
      selected.isSymbolicLink() ||
      selected.dev !== archiveMetadata.dev ||
      selected.ino !== archiveMetadata.ino
    )
      throw new Error('The ZIP source changed during extraction.');
    const closeErrors = await closeSources();
    if (closeErrors.length > 0) {
      pendingCloseErrors = closeErrors.slice(1);
      throw closeErrors[0];
    }
    return {
      root,
      files,
      directories: [...paths]
        .filter(([, value]) => value.kind === 'directory')
        .map(([name]) => name),
      remove: () => removeZipStage(root),
    };
  } catch (error) {
    const closeErrors = [...pendingCloseErrors, ...(await closeSources())];
    try {
      await removeZipStage(root);
    } catch (cleanupError) {
      const cleanupCauses =
        cleanupError instanceof ArtifactPayloadCleanupError &&
        cleanupError.cause instanceof AggregateError
          ? cleanupError.cause.errors
          : [cleanupError];
      throw new ArtifactPayloadCleanupError([error, ...closeErrors, ...cleanupCauses], {
        cause: cleanupError,
      });
    }
    if (closeErrors.length > 0) {
      throw new AggregateError(
        [error, ...closeErrors],
        error instanceof Error ? error.message : 'ZIP staging failed.',
        { cause: error }
      );
    }
    throw error;
  }
}

/** Rejects unsafe path syntax before any destination directory or file is made. */
function safeZipPath(raw: string, directory: boolean): string {
  const name = (directory ? raw.slice(0, -1) : raw).normalize('NFC');
  if (
    !name ||
    name.startsWith('/') ||
    Buffer.byteLength(name, 'utf8') > 4096 ||
    name.split('/').length > 64 ||
    name.split('/').some((part) => Buffer.byteLength(part, 'utf8') > 255) ||
    /^[A-Za-z]:/.test(name) ||
    /[\\\0]/.test(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('The ZIP entry path is unsafe.');
  }
  return name;
}

/** Rejects collisions with explicit paths and implicit parent directories. */
function claimZipPath(
  paths: Map<string, { kind: 'file' | 'directory'; explicit: boolean }>,
  name: string,
  directory: boolean,
  budget: ZipExtractionBudget
) {
  const previous = paths.get(name);
  if (previous && (!directory || previous.kind !== 'directory' || previous.explicit)) {
    throw new Error('The ZIP contains a normalized path collision.');
  }
  const parts = name.split('/');
  for (let depth = 1; depth < parts.length; depth += 1) {
    const parent = parts.slice(0, depth).join('/');
    if (paths.get(parent)?.kind === 'file') throw new Error('The ZIP contains a path collision.');
    if (!paths.has(parent)) {
      budget.admitPath(parent);
      paths.set(parent, { kind: 'directory', explicit: false });
    }
  }
  paths.set(name, { kind: directory ? 'directory' : 'file', explicit: true });
}

/** Bounds a parser wait without converting cancellation into a partial successful snapshot. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The work has already started. Own a late rejection even when cancellation won before entry.
  void work.catch(() => {});
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

/** Keeps the caller's capacity reservation held when private extraction cleanup is unproved. */
async function removeZipStage(root: string): Promise<void> {
  try {
    await removePrivateTree(root);
  } catch (error) {
    throw new ArtifactPayloadCleanupError([error]);
  }
}

/** Bounded asynchronous reader backed by one held FileHandle; caller owns handle close. */
class FileHandleRandomAccessReader extends RandomAccessReader {
  constructor(private readonly handle: FileHandle) {
    super();
  }

  override _readStreamForRange(start: number, end: number): Readable {
    if (start >= end) return Readable.from([]);
    let position = start;
    const handle = this.handle;
    return new Readable({
      highWaterMark: 65_536,
      read(size) {
        const remaining = end - position;
        if (remaining <= 0) {
          this.push(null);
          return;
        }
        const chunkLength = Math.min(size > 0 ? size : 65_536, remaining, 65_536);
        const buf = Buffer.allocUnsafe(chunkLength);
        const readAt = position;
        position += chunkLength;
        handle
          .read(buf, 0, chunkLength, readAt)
          .then(({ bytesRead }) => {
            if (bytesRead === 0) {
              this.destroy(new Error('The ZIP source ended unexpectedly.'));
              return;
            }
            if (bytesRead < chunkLength) {
              position = readAt + bytesRead;
            }
            this.push(buf.subarray(0, bytesRead));
          })
          .catch((error: unknown) => {
            this.destroy(error instanceof Error ? error : new Error(String(error)));
          });
      },
    });
  }

  override close(callback: (err: Error | null) => void): void {
    callback(null);
  }
}

/** Checks the consumed directory boundary because yauzl stops at the advertised count and ignores the directory size. This guard is specific to pinned yauzl 3.4.0; remove its cursor access only when the parser exposes an equivalent complete-directory proof. */
async function assertZipDirectoryCompleteAsync(
  handle: FileHandle,
  archive: ZipFile,
  start: number,
  fileSize: number
): Promise<void> {
  const end = zipDirectoryCursor(archive);
  const entries = archive.entriesRead;
  let trailer = end;
  const signature = (await readZipHeaderAsync(handle, trailer, 4, fileSize)).readUInt32LE();
  const zip64 = signature === 0x06064b50;
  if (zip64) {
    const record = await readZipHeaderAsync(handle, trailer, 56, fileSize);
    const recordSize = record.readBigUInt64LE(4);
    if (
      recordSize < 44n ||
      BigInt(end) + 12n + recordSize + 42n > BigInt(fileSize) ||
      record.readUInt32LE(16) !== 0 ||
      record.readUInt32LE(20) !== 0 ||
      record.readBigUInt64LE(24) !== BigInt(entries) ||
      record.readBigUInt64LE(32) !== BigInt(entries) ||
      record.readBigUInt64LE(40) !== BigInt(end - start) ||
      record.readBigUInt64LE(48) !== BigInt(start)
    )
      throw new Error('The ZIP64 directory is inconsistent.');
    trailer = end + 12 + Number(recordSize);
    const locator = await readZipHeaderAsync(handle, trailer, 20, fileSize);
    if (
      locator.readUInt32LE(0) !== 0x07064b50 ||
      locator.readUInt32LE(4) !== 0 ||
      locator.readBigUInt64LE(8) !== BigInt(end) ||
      locator.readUInt32LE(16) !== 1
    )
      throw new Error('The ZIP64 directory locator is inconsistent.');
    trailer += 20;
  }
  const record = await readZipHeaderAsync(handle, trailer, 22, fileSize);
  if (
    record.readUInt32LE(0) !== 0x06054b50 ||
    record.readUInt16LE(4) !== 0 ||
    record.readUInt16LE(6) !== 0 ||
    trailer + 22 + record.readUInt16LE(20) !== fileSize
  )
    throw new Error('The ZIP directory boundary is inconsistent.');
  for (const offset of [8, 10]) {
    const count = record.readUInt16LE(offset);
    if (count !== entries && !(zip64 && count === 0xffff))
      throw new Error('The ZIP directory entry count is inconsistent.');
  }
  const size = record.readUInt32LE(12);
  const origin = record.readUInt32LE(16);
  if (
    (size !== end - start && !(zip64 && size === 0xffffffff)) ||
    (origin !== start && !(zip64 && origin === 0xffffffff))
  )
    throw new Error('The ZIP directory size or offset is inconsistent.');
}

/** Requires the pinned reader's numeric consumed offset; its published declaration incorrectly calls this field boolean. Unknown parser shapes fail closed. */
function zipDirectoryCursor(archive: ZipFile): number {
  const cursor: unknown = Reflect.get(archive, 'readEntryCursor');
  if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)
    throw new Error('The ZIP directory cursor is unavailable.');
  return cursor;
}

/** Reads at most one fixed trailer header asynchronously; malformed offsets cannot allocate or read the archive body. */
async function readZipHeaderAsync(
  handle: FileHandle,
  position: number,
  length: number,
  fileSize: number
): Promise<Buffer> {
  if (
    !Number.isSafeInteger(fileSize) ||
    !Number.isSafeInteger(position) ||
    position < 0 ||
    position + length > fileSize
  )
    throw new Error('The ZIP directory is truncated.');
  const header = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(header, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error('The ZIP directory is truncated.');
    offset += bytesRead;
  }
  return header;
}
