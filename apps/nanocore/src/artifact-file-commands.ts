import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  type CommitArtifactFileVersionRequest,
  type CommitArtifactVersionRequest,
  type CommitArtifactVersionResponse,
  CommitArtifactVersionResponseSchema,
  type ImportWorkspaceArtifactRequest,
  ImportWorkspaceArtifactResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type ArtifactVersionRecord,
  canonicalJsonText,
  deriveEntityId,
  responsibleUserIdForActor,
  writeRetainedV1,
} from '@openkit/protocol';
import { ensureCanonicalDirectory, readCanonicalTextFile } from '@openkit/storage';
import { ArtifactAuthorityError } from './artifact-authority.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from './operation-error.js';
import {
  artifactVersionRecordPath,
  publishArtifactVersionRecord,
  readArtifactVersionRecord,
} from './storage/artifacts/artifact-version-records.js';
import type {
  FileStorageAdmission,
  FileStorageReservation,
} from './storage/artifacts/file-admission.js';
import {
  ArtifactPayloadCleanupError,
  stageArtifactPayload,
} from './storage/artifacts/file-payload.js';
import {
  withCanonicalFileWriteAdmission,
  writeFileAtomic,
} from './storage/canonical-write-capacity.js';
import { contentMount } from './storage/content-body.js';
import { commandInputHash } from './storage/control-store-input.js';
import { getCoreStorageClient } from './storage/core-write-entry.js';
import type { WorkspaceDb } from './storage/db.js';
import { resolveDataRootPath } from './storage/fs-layout.js';
import { StoredArtifactV1Schema } from './storage/retained-work-metadata-v1.js';
import type { StorageCaller } from './storage/storage-caller.js';
import { workspaceTarget } from './storage/workspace-target.js';
import {
  artifactLineageStorageOperations,
  filesSyncStorageOperations,
} from './storage-operations/files.js';

function artifactCaller(actorId: string, isDeploymentAdministrator = false): StorageCaller {
  return { kind: 'user', userId: actorId, isDeploymentAdministrator };
}

function stableCommandKey(
  command: string,
  requestId: string,
  scope: Record<string, string>
): string {
  return canonicalJsonText([command, requestId, scope]);
}

function contentDigestForInline(content: CommitArtifactVersionRequest['content']): string {
  return `sha256:${createHash('sha256').update(content.body, 'utf8').digest('hex')}`;
}

function writeArtifactHead(
  workspaceRoot: string,
  artifact: ArtifactVersionRecord['artifact']
): void {
  const existing = readArtifactHead(workspaceRoot, artifact.id);
  if (existing && existing.version > artifact.version) {
    return;
  }
  const artifactDir = resolveDataRootPath(workspaceRoot, 'artifacts', artifact.id);
  ensureCanonicalDirectory(artifactDir);
  const head = StoredArtifactV1Schema.parse(
    writeRetainedV1({
      ...artifact,
      content:
        artifact.content.format === 'file' ? artifact.content : { format: artifact.content.format },
    })
  );
  writeFileAtomic(join(artifactDir, 'artifact.json'), `${JSON.stringify(head)}\n`);
}

function readArtifactHead(
  workspaceRoot: string,
  artifactId: string
): ArtifactVersionRecord['artifact'] | null {
  const headPath = join(
    resolveDataRootPath(workspaceRoot, 'artifacts', artifactId),
    'artifact.json'
  );
  if (!existsSync(headPath)) return null;
  const parsed = StoredArtifactV1Schema.parse(JSON.parse(readCanonicalTextFile(headPath)));
  const { schemaVersion: _schemaVersion, ...artifact } = parsed;
  return artifact as ArtifactVersionRecord['artifact'];
}

function assertArtifactVersionPublished(
  workspaceRoot: string,
  artifactId: string,
  version: number,
  expectedDigest: string
): ArtifactVersionRecord {
  let published: ArtifactVersionRecord;
  try {
    published = readArtifactVersionRecord(workspaceRoot, artifactId, version);
  } catch (error) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact version publication is incomplete.',
      { cause: error }
    );
  }
  if (
    published.artifact.id !== artifactId ||
    published.artifact.version !== version ||
    published.artifact.contentDigest !== expectedDigest
  ) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact version proof is inconsistent.'
    );
  }
  let head: ArtifactVersionRecord['artifact'] | null;
  try {
    head = readArtifactHead(workspaceRoot, artifactId);
  } catch (error) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact head publication is unreadable.',
      { cause: error }
    );
  }
  if (!head || head.id !== artifactId || head.version < version) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact head publication is incomplete.'
    );
  }
  if (head.version === version && head.contentDigest !== expectedDigest) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact head proof is inconsistent.'
    );
  }
  return published;
}

/** Imports one streamed original through the shared off-Main Files storage worker and immutable Artifact files. */
export async function importArtifactFile(input: {
  readonly store?: unknown;
  readonly workspaceDb?: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'> | undefined;
  readonly dataRoot?: string | undefined;
  readonly isDeploymentAdministrator?: boolean | undefined;
  readonly inflightCommands?: unknown;
  readonly admission: FileStorageAdmission;
  readonly metadata: ImportWorkspaceArtifactRequest & { readonly workspaceId: string };
  readonly context: AdmittedOperationContext;
  readonly source: Readable;
  /** Rechecks live authority after capture, without trusting the original admission forever. */
  readonly assertAuthorized: () => void;
}) {
  const { metadata, context } = input;
  const dataRoot = input.dataRoot ?? input.workspaceDb?.dataRoot;
  const actorId = responsibleUserIdForActor(context.actorRef);
  if (
    !actorId ||
    !dataRoot ||
    (input.workspaceDb && input.workspaceDb.workspaceId !== metadata.workspaceId)
  ) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }
  input.assertAuthorized();
  const artifactId = deriveEntityId('ar', [
    context.actorRef,
    metadata.workspaceId,
    'artifact.import',
    metadata.requestId,
  ]);
  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', metadata.workspaceId);
  const stagingParent = resolveDataRootPath(dataRoot, 'workspaces', '.staging');
  const publicationRoot = resolveDataRootPath(workspaceRoot, 'artifacts');
  const scope = { actorId, workspaceId: metadata.workspaceId };
  const semanticInput = {
    title: metadata.title,
    mediaType: metadata.mediaType,
    contentDigest: metadata.contentDigest,
    byteLength: metadata.byteLength,
  };
  const commandKey = stableCommandKey('artifact.import', metadata.requestId, scope);
  const inputHash = commandInputHash(semanticInput);

  let reservation: FileStorageReservation | undefined;
  let staged: Awaited<ReturnType<typeof stageArtifactPayload>> | undefined;
  let cleanupUnproved = false;
  const failures: unknown[] = [];
  let response: ReturnType<typeof ImportWorkspaceArtifactResponseSchema.parse> | undefined;

  try {
    const metadataJsonBytes = Buffer.byteLength(JSON.stringify(metadata));
    const requestIdJsonBytes = Buffer.byteLength(JSON.stringify(metadata.requestId));
    const publicationBytes = BigInt(metadataJsonBytes * 2 + requestIdJsonBytes * 6 + 65_536);
    input.assertAuthorized();
    context.signal?.throwIfAborted();
    reservation = await input.admission.reserveTargetsAsync(
      [
        {
          path: stagingParent,
          writes: {
            stagingBytes: BigInt(metadata.byteLength),
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes: 0n,
          },
        },
        {
          path: publicationRoot,
          writes: {
            stagingBytes: 0n,
            extractionBytes: 0n,
            derivativeBytes: 0n,
            publicationBytes,
          },
        },
      ],
      { sameDevice: true, ...(context.signal ? { signal: context.signal } : {}) }
    );
    input.assertAuthorized();
    context.signal?.throwIfAborted();
    staged = await stageArtifactPayload({
      workspaceRoot,
      stagingParent,
      source: input.source,
      expectedByteLength: metadata.byteLength,
      expectedDigest: metadata.contentDigest,
      reservation,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    input.assertAuthorized();
    context.signal?.throwIfAborted();
    await reservation.assertAvailableAsync();
    await reservation.assertReceivingDevice?.(publicationRoot);
    input.assertAuthorized();
    context.signal?.throwIfAborted();

    const target = await workspaceTarget(dataRoot, metadata.workspaceId, { access: 'write' });
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      filesSyncStorageOperations.ops.artifactImport,
      {
        caller: artifactCaller(actorId, input.isDeploymentAdministrator),
        import: {
          workspaceId: metadata.workspaceId,
          actorId,
          requestId: metadata.requestId,
          artifactId,
          title: metadata.title,
          mediaType: metadata.mediaType,
          contentDigest: staged.contentDigest,
          byteLength: staged.byteLength,
          commandKey,
          inputHash,
        },
      }
    );

    const versionDir = dirname(artifactVersionRecordPath(workspaceRoot, artifactId, 1));
    if (!committed.replayed) {
      if (existsSync(versionDir)) {
        throw new ArtifactAuthorityError(
          'recovery_required',
          'The Artifact version directory already exists without a receipt.'
        );
      }
      const acceptedAt = new Date().toISOString();
      const artifact: ArtifactVersionRecord['artifact'] = {
        id: artifactId,
        workspaceId: metadata.workspaceId,
        threadId: null,
        turnId: null,
        kind: 'file',
        title: metadata.title,
        status: 'ready',
        summary: null,
        version: 1,
        content: {
          format: 'file',
          mediaType: metadata.mediaType,
          byteLength: staged.byteLength,
        },
        contentDigest: staged.contentDigest,
        lastMutationRequestId: metadata.requestId,
        origin: {
          kind: 'imported',
          sourceKind: 'direct-import',
          sourceId: metadata.requestId,
          sourceDigest: staged.contentDigest,
          actor: { kind: 'user', id: actorId },
          requestId: metadata.requestId,
          recordedAt: acceptedAt,
        },
        createdAt: acceptedAt,
        updatedAt: acceptedAt,
      };
      withCanonicalFileWriteAdmission(reservation, () => {
        publishArtifactVersionRecord({
          workspaceRoot,
          record: {
            artifact,
            version: {
              actor: { kind: 'user', id: actorId },
              threadId: null,
              turnId: null,
            },
          },
          payloadPath: staged!.path,
        });
        writeArtifactHead(workspaceRoot, artifact);
      });
    }
    assertArtifactVersionPublished(workspaceRoot, artifactId, 1, staged.contentDigest);

    response = ImportWorkspaceArtifactResponseSchema.parse({
      artifactId: committed.value.artifactId,
      artifactVersion: committed.value.artifactVersion,
    });
  } catch (error) {
    cleanupUnproved = error instanceof ArtifactPayloadCleanupError;
    failures.push(error);
  }
  input.source.destroy();
  try {
    await staged?.remove();
  } catch (error) {
    cleanupUnproved = true;
    failures.push(error);
  }
  if (!cleanupUnproved) reservation?.release();
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new ArtifactPayloadCleanupError(failures);
  if (!response) {
    throw new OperationError('recovery_required', 'Artifact acknowledgement is unavailable.', 503);
  }
  input.assertAuthorized();
  return response;
}

type Selectors = {
  readonly workspaceId: string;
  readonly artifactId: string;
  readonly threadId: string;
};

/** Shared exact-version command owner for inline and streamed immutable Artifact versions off-Main. */
export async function commitArtifactVersionCommand(
  input: {
    readonly store?: unknown;
    readonly workspaceDb?: Pick<WorkspaceDb, 'dataRoot' | 'workspaceId'> | undefined;
    readonly dataRoot?: string | undefined;
    readonly isDeploymentAdministrator?: boolean | undefined;
    readonly inflightCommands?: unknown;
    readonly context: AdmittedOperationContext;
    readonly assertAuthorized: () => void;
  } & (
    | {
        readonly command: 'artifact.version-commit';
        readonly metadata: CommitArtifactVersionRequest & Selectors;
        readonly file?: never;
        readonly admission?: FileStorageAdmission;
      }
    | {
        readonly command: 'artifact.version-file-commit';
        readonly metadata: CommitArtifactFileVersionRequest & Selectors;
        readonly file: { readonly source: Readable; readonly admission: FileStorageAdmission };
        readonly admission?: never;
      }
  )
): Promise<CommitArtifactVersionResponse> {
  const { metadata, context } = input;
  const dataRoot = input.dataRoot ?? input.workspaceDb?.dataRoot;
  const actorId = responsibleUserIdForActor(context.actorRef);
  if (
    !actorId ||
    !dataRoot ||
    (input.workspaceDb && metadata.workspaceId !== input.workspaceDb.workspaceId)
  ) {
    throw new OperationError(
      WORKSPACE_ACCESS_DENIED.code,
      WORKSPACE_ACCESS_DENIED.message,
      WORKSPACE_ACCESS_DENIED.status
    );
  }

  const workspaceRoot = resolveDataRootPath(dataRoot, 'workspaces', metadata.workspaceId);
  const expectedVersion = metadata.expectedArtifactVersion + 1;
  const scope = {
    actorId,
    workspaceId: metadata.workspaceId,
    threadId: metadata.threadId,
    artifactId: metadata.artifactId,
  };
  const commandInput = {
    ...metadata,
    requestId: undefined,
    workspaceId: undefined,
    threadId: undefined,
    artifactId: undefined,
  };
  const commandKey = stableCommandKey(input.command, metadata.requestId, scope);
  const inputHash = commandInputHash(commandInput);
  const turnId = deriveEntityId('tu', [
    context.actorRef,
    metadata.workspaceId,
    metadata.threadId,
    input.command,
    metadata.requestId,
  ]);
  const referenceId = deriveEntityId('it', [
    metadata.workspaceId,
    metadata.threadId,
    turnId,
    metadata.artifactId,
    expectedVersion,
  ]);
  const contentDigest =
    input.command === 'artifact.version-commit'
      ? contentDigestForInline(input.metadata.content)
      : input.metadata.contentDigest;

  let reservation: FileStorageReservation | undefined;
  let staged: Awaited<ReturnType<typeof stageArtifactPayload>> | undefined;
  let cleanupUnproved = false;
  const failures: unknown[] = [];
  let response: CommitArtifactVersionResponse | undefined;

  try {
    input.assertAuthorized();
    const current = readArtifactHead(workspaceRoot, metadata.artifactId);
    if (!current) {
      throw new OperationError('not_found', `Artifact not found: ${metadata.artifactId}`, 404);
    }

    if (input.command === 'artifact.version-file-commit') {
      const stagingParent = resolveDataRootPath(dataRoot, 'workspaces', '.staging');
      const artifactDir = resolveDataRootPath(workspaceRoot, 'artifacts', metadata.artifactId);
      const versionsDir = resolveDataRootPath(artifactDir, 'versions');
      input.assertAuthorized();
      context.signal?.throwIfAborted();
      reservation = await input.file.admission.reserveTargetsAsync(
        [
          {
            path: stagingParent,
            writes: {
              stagingBytes: BigInt(input.metadata.byteLength),
              extractionBytes: 0n,
              derivativeBytes: 0n,
              publicationBytes: 0n,
            },
          },
          {
            path: versionsDir,
            writes: {
              stagingBytes: 0n,
              extractionBytes: 0n,
              derivativeBytes: 0n,
              publicationBytes: BigInt(input.metadata.byteLength + 65_536),
            },
          },
        ],
        { sameDevice: true, ...(context.signal ? { signal: context.signal } : {}) }
      );
      input.assertAuthorized();
      context.signal?.throwIfAborted();
      staged = await stageArtifactPayload({
        workspaceRoot,
        stagingParent,
        source: input.file.source,
        expectedByteLength: input.metadata.byteLength,
        expectedDigest: input.metadata.contentDigest,
        reservation,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      await reservation.assertAvailableAsync();
      await reservation.assertReceivingDevice?.(versionsDir);
    }

    input.assertAuthorized();
    context.signal?.throwIfAborted();
    const target = await workspaceTarget(dataRoot, metadata.workspaceId, { access: 'write' });
    const contentRoot = contentMount(dataRoot, {
      kind: 'workspace',
      workspaceId: metadata.workspaceId,
    }).root;
    const committed = await getCoreStorageClient(dataRoot).write(
      target,
      artifactLineageStorageOperations.ops.artifactVersionCommit,
      {
        caller: artifactCaller(actorId, input.isDeploymentAdministrator),
        commit: {
          workspaceId: metadata.workspaceId,
          actorId,
          actor: context.actorRef,
          requestId: metadata.requestId,
          command: input.command,
          artifactId: metadata.artifactId,
          expectedArtifactVersion: metadata.expectedArtifactVersion,
          title: metadata.title,
          summary: metadata.summary,
          contentDigest,
          contentRoot,
          commandKey,
          inputHash,
          threadId: metadata.threadId,
          turnId,
          referenceId,
        },
      }
    );

    const versionDir = dirname(
      artifactVersionRecordPath(workspaceRoot, metadata.artifactId, committed.value.version)
    );
    if (!committed.replayed) {
      if (existsSync(versionDir)) {
        throw new ArtifactAuthorityError(
          'recovery_required',
          'The Artifact version directory already exists without a receipt.'
        );
      }
      const recordedAt = new Date().toISOString();
      const nextArtifact: ArtifactVersionRecord['artifact'] = {
        ...current,
        version: committed.value.version,
        title: metadata.title,
        summary: metadata.summary,
        content:
          input.command === 'artifact.version-commit'
            ? input.metadata.content
            : {
                format: 'file',
                mediaType: input.metadata.mediaType,
                byteLength: input.metadata.byteLength,
              },
        contentDigest,
        lastMutationRequestId: metadata.requestId,
        updatedAt: recordedAt,
      };
      const publish = () => {
        publishArtifactVersionRecord({
          workspaceRoot,
          record: {
            artifact: nextArtifact,
            version: {
              actor: context.actorRef,
              threadId: metadata.threadId,
              turnId,
            },
          },
          ...(staged ? { payloadPath: staged.path } : {}),
        });
        writeArtifactHead(workspaceRoot, nextArtifact);
      };
      const admission =
        reservation ??
        (input.command === 'artifact.version-file-commit' ? input.file.admission : input.admission);
      if (admission) {
        withCanonicalFileWriteAdmission(admission, publish);
      } else {
        publish();
      }
    }

    const published = assertArtifactVersionPublished(
      workspaceRoot,
      metadata.artifactId,
      committed.value.version,
      contentDigest
    );
    response = CommitArtifactVersionResponseSchema.parse({
      artifact: published.artifact,
      version: {
        artifactId: published.artifact.id,
        workspaceId: published.artifact.workspaceId,
        artifactVersion: published.artifact.version,
        parentVersion: published.artifact.version === 1 ? null : published.artifact.version - 1,
        title: published.artifact.title,
        summary: published.artifact.summary,
        contentDigest: published.artifact.contentDigest,
        actor: published.version.actor,
        threadId: published.version.threadId,
        turnId: published.version.turnId,
        requestId: published.artifact.lastMutationRequestId,
        recordedAt: published.artifact.updatedAt,
      },
    });
  } catch (error) {
    cleanupUnproved = error instanceof ArtifactPayloadCleanupError;
    failures.push(error);
  }
  input.file?.source.destroy();
  try {
    await staged?.remove();
  } catch (error) {
    cleanupUnproved = true;
    failures.push(error);
  }
  if (!cleanupUnproved) reservation?.release();
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new ArtifactPayloadCleanupError(failures);
  if (!response) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The Artifact version acknowledgement is unavailable.'
    );
  }
  input.assertAuthorized();
  return response;
}
