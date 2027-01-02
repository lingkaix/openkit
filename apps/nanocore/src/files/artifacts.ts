import { rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { ArtifactVersionRecord } from '@openkit/protocol';
import {
  createPrivateTree,
  ensureTreeDirectory,
  removePrivateTree,
  syncTreeDirectory,
} from '@openkit/storage';
import type { WorkspaceHistoryScope } from '../history/work-history.js';
import { OperationError } from '../operation-error.js';
import { resolveDataRootPath, workspaceLiveDir } from '../storage/fs-layout.js';
import { FileAdmissionError, type FileStorageAdmission } from './file-admission.js';
import {
  ArtifactPayloadCleanupError,
  ArtifactPayloadIntegrityError,
  openVerifiedPayload,
  stageArtifactPayload,
  UPLOAD_PREFIX,
} from './file-payload.js';
import { artifactFilePayloadPath } from './file-records.js';

/** Metadata and the accepting transaction, beside the uploaded bytes. */
const RECORD_BYTES = 65_536n;
/** What a file system needs for one file and its directory, beside the bytes of the file. */
const FILE_BYTES = 8192n;

/** Temporary B5 re-exports strictly for the 4 neighbour-held files; delete once those callers repoint to `history/workspace-artifacts.ts`. */
export { importArtifact, readArtifact, searchArtifacts } from '../history/workspace-artifacts.js';

/** Temporary B5 delegate strictly for held `runtime/worker-context.ts`; delete once it uses `workspaceLiveDir`. */
export function workspaceFilesRoot({ dataRoot, owner }: WorkspaceHistoryScope): string {
  return workspaceLiveDir(dataRoot, owner.workspaceId);
}

/** One file of an upload, as its sender describes it. */
interface ExpectedFile {
  readonly byteLength: number;
  readonly contentDigest: string;
  /** Starts to read the bytes. The files are opened one after the other, in their order. */
  readonly open: () => Readable;
}

/** Files that are complete and exact, durable, and still private. */
export interface UploadedFiles {
  /** Holds each file as `<its place in the order>/payload`. An owner takes files by moving them. */
  readonly directory: string;
  /**
   * Gives back the space of the upload, and removes what no owner took. It is called at the end by
   * itself; call it before that when the work on the files goes on for long after they are stored.
   */
  readonly settle: () => Promise<void>;
}

/**
 * Receives an upload, verifies each file, and hands the private files to `accept`.
 *
 * Space for the upload and its records stays reserved until the private copies are gone. When that
 * removal fails, the reservation stays too, because the space is still in use.
 */
export async function withUploadedFiles<T>(
  input: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    /** The directory of the Workspace that the files go to. */
    readonly destination: 'artifacts' | 'threads';
    readonly admission: FileStorageAdmission;
    readonly files: readonly ExpectedFile[];
    readonly signal?: AbortSignal | undefined;
  },
  accept: (files: UploadedFiles) => Promise<T>
): Promise<T> {
  const { files } = input;
  const workspaceRoot = resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId);
  const stagingParent = resolveDataRootPath(input.dataRoot, 'workspaces', '.staging');
  const destination = resolveDataRootPath(workspaceRoot, input.destination);
  const signal = input.signal ? { signal: input.signal } : {};
  const none = { stagingBytes: 0n, extractionBytes: 0n, derivativeBytes: 0n, publicationBytes: 0n };
  const stagingBytes = files.reduce(
    (total, { byteLength }) => total + BigInt(byteLength) + FILE_BYTES,
    0n
  );
  const reservation = await input.admission.reserveTargetsAsync(
    [
      { path: stagingParent, writes: { ...none, stagingBytes } },
      { path: destination, writes: { ...none, publicationBytes: RECORD_BYTES } },
    ],
    { sameDevice: true, ...signal }
  );
  let directory: string | undefined;
  let settled: Promise<void> | undefined;
  const settle = () => {
    settled ??= (async () => {
      if (directory) await removePrivateTree(directory);
      reservation.release();
    })();
    return settled;
  };
  let result: T;
  try {
    await ensureTreeDirectory(stagingParent);
    directory = await createPrivateTree(stagingParent, UPLOAD_PREFIX);
    for (const [index, file] of files.entries()) {
      const source = file.open();
      try {
        const staged = await stageArtifactPayload({
          workspaceRoot,
          stagingParent: directory,
          source,
          expectedByteLength: file.byteLength,
          expectedDigest: file.contentDigest,
          reservation,
          ...signal,
        });
        await rename(dirname(staged.path), join(directory, String(index)));
      } finally {
        source.destroy();
      }
    }
    await syncTreeDirectory(directory);
    await reservation.assertAvailableAsync();
    result = await accept({ directory, settle });
  } catch (error) {
    if (error instanceof ArtifactPayloadCleanupError) throw error;
    await settle().catch((cleanup) => {
      throw new ArtifactPayloadCleanupError([error, cleanup], { cause: error });
    });
    throw error;
  }
  await settle();
  return result;
}

/** Receives one file and hands its private path to `accept`. */
export async function withUploadedFile<T>(
  {
    source,
    byteLength,
    contentDigest,
    ...input
  }: {
    readonly dataRoot: string;
    readonly workspaceId: string;
    readonly admission: FileStorageAdmission;
    readonly source: Readable;
    readonly byteLength: number;
    readonly contentDigest: string;
    readonly signal?: AbortSignal | undefined;
  },
  accept: (path: string) => Promise<T>
): Promise<T> {
  try {
    return await withUploadedFiles(
      {
        ...input,
        destination: 'artifacts',
        files: [{ byteLength, contentDigest, open: () => source }],
      },
      ({ directory }) => accept(join(directory, '0', 'payload'))
    );
  } finally {
    source.destroy();
  }
}

const CAPACITY_STATUS = {
  file_too_large: 413,
  invalid_file_size: 400,
  storage_capacity_unavailable: 507,
} as const;

/** Tells a caller why a file was not taken, when the error is about the file. */
export function fileRefusal(error: unknown): OperationError | null {
  if (error instanceof ArtifactPayloadIntegrityError)
    return new OperationError(error.code, error.message, 400, { cause: error });
  if (error instanceof FileAdmissionError)
    return new OperationError(error.code, error.message, CAPACITY_STATUS[error.code], {
      cause: error,
    });
  return null;
}

const INLINE_MEDIA_TYPES = {
  markdown: 'text/markdown',
  text: 'text/plain',
  json: 'application/json',
} as const;

/** The media type and the size of the content of one version. */
export function contentFacts({ content }: ArtifactVersionRecord['artifact']) {
  return content.format === 'file'
    ? { mediaType: content.mediaType, byteLength: content.byteLength }
    : {
        mediaType: INLINE_MEDIA_TYPES[content.format],
        byteLength: Buffer.byteLength(content.body, 'utf8'),
      };
}

/**
 * Opens the exact content of one version for delivery.
 *
 * The bytes of a file are verified before the first one leaves, so a changed file is refused.
 */
export async function openArtifactContent(
  scope: WorkspaceHistoryScope,
  { artifact }: ArtifactVersionRecord
): Promise<Readable> {
  const { content } = artifact;
  if (content.format !== 'file') return Readable.from([Buffer.from(content.body, 'utf8')]);
  return openVerifiedPayload(
    artifactFilePayloadPath(
      workspaceLiveDir(scope.dataRoot, scope.owner.workspaceId),
      artifact.id,
      artifact.version
    ),
    { byteLength: content.byteLength, contentDigest: artifact.contentDigest },
    scope.signal
  );
}
