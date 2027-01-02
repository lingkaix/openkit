import type { ArtifactFolderSnapshotResponse, OperationInput } from '@openkit/app-api-schemas';
import { verifyCanonicalFileAsync } from '@openkit/storage';
import {
  ensureArtifactFolderSnapshot,
  readArtifactFolderSnapshot,
  ZIP_FOLDER_PROCESSOR,
} from '../files/artifact-folder-cache.js';
import { FileAdmissionError, type FileStorageAdmission } from '../files/file-admission.js';
import { ArtifactPayloadCleanupError } from '../files/file-payload.js';
import { artifactFilePayloadPath } from '../files/file-records.js';
import { OperationError } from '../operation-error.js';
import { workspaceLiveDir } from '../storage/fs-layout.js';
import type { WorkspaceHistoryScope } from './work-history.js';
import { readArtifact } from './workspace-artifacts.js';

const PAGE_ENTRIES = 100;

/**
 * Lists the files inside one archive version. With `extract` it unpacks the archive first; the
 * original never changes, and the unpacked copy can be deleted and built again.
 */
export async function readArtifactFolder(
  scope: WorkspaceHistoryScope,
  input: OperationInput<'artifact.folder-read'>,
  extract?: { readonly admission: FileStorageAdmission }
): Promise<ArtifactFolderSnapshotResponse> {
  const { artifact } = await readArtifact(scope, input.artifactId, input.artifactVersion);
  if (artifact.content.format !== 'file')
    throw new OperationError('not_found', 'The Artifact file version is unavailable.', 404);
  const source = {
    workspaceRoot: workspaceLiveDir(scope.dataRoot, scope.owner.workspaceId),
    artifactId: artifact.id,
    artifactVersion: artifact.version,
    byteLength: artifact.content.byteLength,
    contentDigest: artifact.contentDigest,
  };
  const original = {
    artifactId: artifact.id,
    artifactVersion: artifact.version,
    originalDigest: artifact.contentDigest,
    originalRetained: true as const,
  };
  const request = {
    source,
    // An archive takes time to unpack; the caller must still be allowed to see it at the end.
    assertAuthorized: async () => {
      await readArtifact(scope, artifact.id, artifact.version);
    },
    ...(scope.signal ? { signal: scope.signal } : {}),
  };
  let snapshot: Awaited<ReturnType<typeof readArtifactFolderSnapshot>>;
  try {
    snapshot = extract
      ? await ensureArtifactFolderSnapshot({ ...request, admission: extract.admission })
      : await readArtifactFolderSnapshot(request);
  } catch (error) {
    scope.signal?.throwIfAborted();
    await request.assertAuthorized();
    await assertOriginalIntact(scope, source);
    if (error instanceof ArtifactPayloadCleanupError)
      throw new OperationError(
        'recovery_required',
        'Folder extraction cleanup is unproved; the original is retained.',
        503,
        { cause: error }
      );
    if (error instanceof FileAdmissionError)
      throw new OperationError(error.code, error.message, 507, { cause: error });
    return { status: 'unavailable', ...original, reason: 'extraction_failed' };
  }
  if (!snapshot) return { status: 'unavailable', ...original, reason: 'not_extracted' };
  const next = input.offset + PAGE_ENTRIES;
  return {
    status: 'ready',
    ...original,
    processor: ZIP_FOLDER_PROCESSOR,
    representationDigest: snapshot.representationDigest,
    expandedBytes: snapshot.expandedBytes,
    fileCount: snapshot.files.length,
    directoryCount: snapshot.directories.length,
    entries: snapshot.files.slice(input.offset, next),
    nextOffset: next < snapshot.files.length ? next : null,
  };
}

/** Tells a damaged original, which needs recovery, from an archive that only cannot be unpacked. */
async function assertOriginalIntact(
  scope: WorkspaceHistoryScope,
  source: Parameters<typeof readArtifactFolderSnapshot>[0]['source']
): Promise<void> {
  const { workspaceRoot, artifactId, artifactVersion } = source;
  const path = artifactFilePayloadPath(workspaceRoot, artifactId, artifactVersion);
  try {
    await verifyCanonicalFileAsync(path, source, 5, scope.signal);
  } catch (error) {
    throw new OperationError('recovery_required', 'The Artifact original is unavailable.', 503, {
      cause: error,
    });
  }
}
