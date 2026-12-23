import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { ArtifactVersion, ArtifactVersionRecord } from '@openkit/protocol';
import { verifyCanonicalFileAsync } from '@openkit/storage';
import {
  artifactStorageOperations,
  type CommitArtifactVersionInput,
  type ImportArtifactInput,
  type IntroduceArtifactInput,
  type OutputArtifactInput,
} from './artifact-storage-operations.js';
import { OperationError } from './operation-error.js';
import type { WorkspaceHistoryScope } from './runtime/work-history.js';
import {
  FileAdmissionError,
  type FileStorageAdmission,
} from './storage/artifacts/file-admission.js';
import {
  ArtifactPayloadCleanupError,
  ArtifactPayloadIntegrityError,
  type StagedArtifactPayload,
  stageArtifactPayload,
} from './storage/artifacts/file-payload.js';
import { artifactFilePayloadPath } from './storage/artifacts/file-records.js';
import { contentMount } from './storage/content-body.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import { resolveDataRootPath } from './storage/fs-layout.js';
import { workspaceTarget } from './storage/workspace-target.js';

/** Metadata and the accepting transaction of one version, beside the uploaded bytes. */
const VERSION_RECORD_BYTES = 65_536n;

const { ops } = artifactStorageOperations;

type Scoped = 'workspaceId' | 'caller' | 'workspaceRoot' | 'contentRoot';

/** Directory that holds the files of one Workspace. */
export function workspaceFilesRoot({ dataRoot, owner }: WorkspaceHistoryScope): string {
  return resolveDataRootPath(dataRoot, 'workspaces', owner.workspaceId);
}

/** Opens the Workspace of a request and names what every Artifact operation needs. */
export async function connectArtifacts(scope: WorkspaceHistoryScope, access: 'read' | 'write') {
  const { workspaceId } = scope.owner;
  return {
    client: getCoreStorageClient(scope.dataRoot),
    target: await workspaceTarget(scope.dataRoot, workspaceId, { access, signal: scope.signal }),
    request: { workspaceId, caller: scope.caller, workspaceRoot: workspaceFilesRoot(scope) },
    options: { signal: scope.signal },
  };
}

/** Lists the outputs and imported files that the caller may see, at their current versions. */
export async function listArtifacts(
  scope: WorkspaceHistoryScope
): Promise<ArtifactVersionRecord['artifact'][]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.list, request, options);
}

/** Reads one version, or the current one. An Artifact that the caller may not see is not found. */
export async function readArtifact(
  scope: WorkspaceHistoryScope,
  artifactId: string,
  artifactVersion: number | null = null
): Promise<ArtifactVersionRecord> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(target, ops.read, { ...request, artifactId, artifactVersion }, options);
}

/** Lists every version of one Artifact in order. */
export async function listArtifactVersions(
  scope: WorkspaceHistoryScope,
  artifactId: string
): Promise<ArtifactVersion[]> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(
    target,
    ops.versions,
    { ...request, artifactId, artifactVersion: null },
    options
  );
}

/** Tells whether the caller may see an Artifact. */
export async function mayReadArtifact(
  scope: WorkspaceHistoryScope,
  artifactId: string
): Promise<boolean> {
  const { client, target, request, options } = await connectArtifacts(scope, 'read');
  return client.read(
    target,
    ops.mayRead,
    { ...request, artifactId, artifactVersion: null },
    options
  );
}

/** Accepts an uploaded file as a new Artifact. */
export async function importArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<ImportArtifactInput, Scoped>
): Promise<{ artifactId: string; artifactVersion: 1 }> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  return (await client.write(target, ops.import, { ...request, ...input }, options)).value;
}

/** Accepts the next version of an Artifact and presents it in an idle Thread. */
export async function commitArtifactVersion(
  scope: WorkspaceHistoryScope,
  input: Omit<CommitArtifactVersionInput, Scoped>
): Promise<ArtifactVersionRecord> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.commit, { ...request, contentRoot, ...input }, options))
    .value;
}

/** Stores what a running Assistant Turn produced and shows it in that Turn. Core only. */
export async function outputArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<OutputArtifactInput, Scoped>
): Promise<ArtifactVersionRecord['artifact']> {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.output, { ...request, contentRoot, ...input }, options))
    .value;
}

/** Presents an imported Artifact in an idle Thread. */
export async function introduceArtifact(
  scope: WorkspaceHistoryScope,
  input: Omit<IntroduceArtifactInput, Scoped>
) {
  const { client, target, request, options } = await connectArtifacts(scope, 'write');
  const contentRoot = contentMount(scope.dataRoot, scope.owner).root;
  return (await client.write(target, ops.introduce, { ...request, contentRoot, ...input }, options))
    .value;
}

/**
 * Receives one upload, verifies it, and hands its private path to `accept`.
 *
 * Space for the upload and its record stays reserved until the private copy is gone. When that
 * removal fails, the reservation stays too, because the space is still in use.
 */
export async function withUploadedFile<T>(
  input: {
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
  const workspaceRoot = resolveDataRootPath(input.dataRoot, 'workspaces', input.workspaceId);
  const stagingParent = resolveDataRootPath(input.dataRoot, 'workspaces', '.staging');
  const destination = resolveDataRootPath(workspaceRoot, 'artifacts');
  const signal = input.signal ? { signal: input.signal } : {};
  const none = { stagingBytes: 0n, extractionBytes: 0n, derivativeBytes: 0n, publicationBytes: 0n };
  let staged: StagedArtifactPayload | undefined;
  try {
    const reservation = await input.admission.reserveTargetsAsync(
      [
        { path: stagingParent, writes: { ...none, stagingBytes: BigInt(input.byteLength) } },
        { path: destination, writes: { ...none, publicationBytes: VERSION_RECORD_BYTES } },
      ],
      { sameDevice: true, ...signal }
    );
    const settle = async () => {
      await staged?.remove();
      reservation.release();
    };
    let result: T;
    try {
      staged = await stageArtifactPayload({
        workspaceRoot,
        stagingParent,
        source: input.source,
        expectedByteLength: input.byteLength,
        expectedDigest: input.contentDigest,
        reservation,
        ...signal,
      });
      await reservation.assertAvailableAsync();
      result = await accept(staged.path);
    } catch (error) {
      if (error instanceof ArtifactPayloadCleanupError) throw error;
      await settle().catch((cleanup) => {
        throw new ArtifactPayloadCleanupError([error, cleanup], { cause: error });
      });
      throw error;
    }
    await settle();
    return result;
  } finally {
    input.source.destroy();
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
  const path = artifactFilePayloadPath(workspaceFilesRoot(scope), artifact.id, artifact.version);
  try {
    await verifyCanonicalFileAsync(
      path,
      { byteLength: content.byteLength, contentDigest: artifact.contentDigest },
      5,
      scope.signal
    );
  } catch (cause) {
    scope.signal?.throwIfAborted();
    throw new OperationError('recovery_required', 'The Artifact original is unavailable.', 503, {
      cause,
    });
  }
  return createReadStream(path, {
    highWaterMark: 65_536,
    ...(scope.signal ? { signal: scope.signal } : {}),
  });
}
