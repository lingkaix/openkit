import { constants, createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MAX_ARTIFACT_FILE_BYTES } from '@openkit/protocol';
import {
  createPrivateTree,
  makePrivateTreeDirectory,
  removePrivateFileAsync,
  removePrivateTree,
} from '@openkit/storage';
import { extract, pack } from 'tar-stream';
import { FileAdmissionError, type FileStorageAdmission } from '../artifacts/file-admission.js';
import {
  isKnowledgePackagePath,
  type KnowledgePackageLimits,
  type KnowledgePackageManifest,
} from './format.js';

/** One bounded uncompressed carrier; the directory manifest remains its sole retained format. */
export const KNOWLEDGE_PACKAGE_MEDIA_TYPE = 'application/x-tar';
/** Includes authored content, originals, manifest and physical directory entries. */
export const KNOWLEDGE_PACKAGE_LIMITS: KnowledgePackageLimits = {
  maxEntries: 10_000,
  maxBytes: 8_589_934_592,
};

/** Uses the existing boot-cleaned archive request namespace; staging is never content authority. */
export async function createKnowledgePackageStaging(dataRoot: string) {
  const parent = join(dataRoot, 'server', 'files', 'workspace-archive-requests');
  await makePrivateTreeDirectory(parent);
  const root = await createPrivateTree(parent, 'knowledge-');
  return { root, remove: () => removePrivateTree(root) };
}

/** Typed client format/media-type/archive error for invalid Knowledge package uploads (400). */
export class KnowledgePackageClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'KnowledgePackageClientError';
  }
}

const STORAGE_ERRNO_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EPERM',
  'EROFS',
]);

function isLocalStorageFailure(error: unknown): boolean {
  if (error instanceof FileAdmissionError) return true;
  if (error instanceof AggregateError) return true;
  if (!error || typeof error !== 'object') return false;
  const errno = (error as NodeJS.ErrnoException).errno;
  if (typeof errno === 'number') return true;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string' && STORAGE_ERRNO_CODES.has(code)) return true;
  if ((error as Error).name === 'StorageCapacityError') return true;
  return false;
}

/** Extracts regular files into request-private staging before any native destination is touched. */
export async function stageKnowledgePackage(
  request: Request,
  directory: string,
  admission: FileStorageAdmission
): Promise<void> {
  if (
    request.headers.get('content-type')?.split(';')[0] !== KNOWLEDGE_PACKAGE_MEDIA_TYPE ||
    !request.body
  )
    throw new KnowledgePackageClientError('A streamed Knowledge package is required.');
  const archive = extract();
  const paths = new Set<string>();
  let bytes = 0;
  let framing = 0;
  const bounded = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      framing += chunk.byteLength;
      callback(
        framing > KNOWLEDGE_PACKAGE_LIMITS.maxBytes + 16_777_216
          ? new KnowledgePackageClientError('Knowledge package stream exceeds its limit.')
          : null,
        chunk
      );
    },
  });
  const feeding = pipeline(
    Readable.fromWeb(request.body as import('node:stream/web').ReadableStream<Uint8Array>),
    bounded,
    archive
  );
  void feeding.catch(() => {});
  try {
    for await (const stream of archive) {
      const { header } = stream;
      const directoryEntry = header.type === 'directory';
      const path =
        directoryEntry && header.name.endsWith('/') ? header.name.slice(0, -1) : header.name;
      const size = header.size ?? 0;
      const key = path.toLowerCase();
      bytes += size;
      if (
        (header.type !== 'file' && !directoryEntry) ||
        header.linkname ||
        (header.pax &&
          Object.keys(header.pax).some(
            (name) => name.startsWith('GNU.sparse.') || name === 'SCHILY.realsize'
          )) ||
        !(directoryEntry
          ? isKnowledgePackagePath(`${path}/member.md`)
          : path === 'manifest.json' || isKnowledgePackagePath(path)) ||
        paths.has(key) ||
        paths.size >= KNOWLEDGE_PACKAGE_LIMITS.maxEntries ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > MAX_ARTIFACT_FILE_BYTES ||
        (directoryEntry && size !== 0) ||
        bytes > KNOWLEDGE_PACKAGE_LIMITS.maxBytes
      )
        throw new KnowledgePackageClientError('Invalid Knowledge package archive member.');
      paths.add(key);
      const reservation = await admission.reserveAsync({
        stagingBytes: BigInt(size),
        extractionBytes: 0n,
        derivativeBytes: 0n,
        publicationBytes: 65_536n,
      });
      let target: string | undefined;
      let file: Awaited<ReturnType<typeof open>> | undefined;
      let opened = false;
      let settled = false;
      let cleanupUnproved = false;
      try {
        target = join(directory, path);
        await makePrivateTreeDirectory(directoryEntry ? target : dirname(target));
        if (directoryEntry) {
          for await (const _chunk of stream)
            throw new KnowledgePackageClientError('Package directory has bytes.');
          settled = true;
        } else {
          file = await open(
            target,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            0o600
          );
          opened = true;
          let written = 0;
          for await (const chunk of stream) {
            if (!(chunk instanceof Uint8Array))
              throw new KnowledgePackageClientError('Invalid package byte chunk.');
            written += chunk.byteLength;
            if (written > size)
              throw new KnowledgePackageClientError('Package member exceeds its declared size.');
            await reservation.assertAvailableAsync();
            await file.writeFile(chunk);
            reservation.recordWritten(chunk.byteLength);
          }
          if (written !== size)
            throw new KnowledgePackageClientError('Package member is truncated.');
          const closing = file;
          file = undefined;
          await closing.close();
          settled = true;
        }
      } catch (error) {
        const failureCauses: unknown[] = [error];
        if (file !== undefined) {
          const closing = file;
          file = undefined;
          try {
            await closing.close();
          } catch (closeError) {
            failureCauses.push(closeError);
          }
        }
        if (opened && !settled && target !== undefined) {
          try {
            await removePrivateFileAsync(target);
          } catch (cleanupError) {
            cleanupUnproved = true;
            failureCauses.push(cleanupError);
            throw new AggregateError(failureCauses, 'Knowledge package staging requires cleanup.', {
              cause: cleanupError,
            });
          }
        }
        if (failureCauses.length > 1) {
          throw new AggregateError(
            failureCauses,
            error instanceof Error ? error.message : 'Knowledge package staging failed.',
            { cause: error }
          );
        }
        throw error;
      } finally {
        if (!cleanupUnproved) reservation.release();
      }
    }
    await feeding;
  } catch (error) {
    archive.destroy(error as Error);
    await feeding.catch(() => {});
    if (error instanceof KnowledgePackageClientError || isLocalStorageFailure(error)) {
      throw error;
    }
    throw new KnowledgePackageClientError(
      error instanceof Error ? error.message : 'Invalid Knowledge package archive.',
      { cause: error }
    );
  }
}

/** Packs the verified private tree with bounded reads; response cancellation closes the producer. */
export function knowledgePackageArchive(
  directory: string,
  manifest: KnowledgePackageManifest
): Readable {
  const archive = pack();
  const produce = async () => {
    for (const path of ['manifest.json', ...manifest.contentInventory.map((entry) => entry.path)]) {
      const { size } = await stat(join(directory, path));
      if (archive.destroyed) return;
      const file = createReadStream(join(directory, path), { highWaterMark: 65_536 });
      try {
        await pipeline(file, archive.entry({ name: path, size, mode: 0o600, mtime: new Date(0) }));
      } finally {
        file.destroy();
      }
    }
    archive.finalize();
  };
  void produce().catch((error) => archive.destroy(error));
  const chunks = async function* () {
    // Tar headers and padding are small fragments. Bound disclosure checks to byte chunks,
    // not framing fragments, without increasing the existing 64 KiB disclosure window.
    let buffer = Buffer.allocUnsafe(65_536);
    let length = 0;
    try {
      for await (const chunk of archive) {
        if (!(chunk instanceof Uint8Array)) throw new Error('Invalid package byte chunk.');
        let offset = 0;
        while (offset < chunk.byteLength) {
          const copied = Math.min(buffer.byteLength - length, chunk.byteLength - offset);
          buffer.set(chunk.subarray(offset, offset + copied), length);
          length += copied;
          offset += copied;
          if (length === buffer.byteLength) {
            yield buffer;
            buffer = Buffer.allocUnsafe(65_536);
            length = 0;
          }
        }
      }
      if (length > 0) yield buffer.subarray(0, length);
    } finally {
      archive.destroy();
    }
  };
  const result = Readable.from(chunks(), { objectMode: false, highWaterMark: 65_536 });
  // Cancellation can precede the generator's first read, before its finally block exists.
  result.once('close', () => archive.destroy());
  return result;
}
