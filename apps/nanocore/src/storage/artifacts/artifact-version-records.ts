import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Item, Turn } from '@openkit/protocol';
import {
  ActorRefSchema,
  type ArtifactVersionRecord,
  ArtifactVersionRecordSchema,
  readRetainedV1,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  assertCanonicalDirectory,
  assertCanonicalDirectoryAsync,
  copyVerifiedFile,
  createPrivateTree,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  ensureTreeDirectory,
  measureCanonicalFile,
  movePrivateTree,
  publishCanonicalPath,
  publishCanonicalPathAsync,
  publishDurableFile,
  readCanonicalFile,
  readCanonicalFileAsync,
  readCanonicalPathIdentity,
  readCanonicalTextFile,
  readCanonicalTextFileAsync,
  removePrivateTree,
  removePrivateTreeSync,
  syncCanonicalTreeAsync,
  syncTreeDirectory,
} from '@openkit/storage';
import { z } from 'zod';
import { ArtifactAuthorityError } from '../../artifact-authority.js';
import { writeFileAtomic } from '../canonical-write-capacity.js';
import { StoredArtifactSnapshotV1Schema as ArtifactReaderSchema } from '../retained-work-events-v1.js';
import type { FileStorageAdmission } from './file-admission.js';
import { ArtifactPayloadCleanupError } from './file-payload.js';
import { artifactFilePayloadPath, verifyArtifactFilePayload } from './file-records.js';

const ArtifactIdentitySchema = z.string().min(1);
const ArtifactContentDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const ActorRefReaderSchema = z.union(ActorRefSchema.options.map((schema) => schema.strip()));

/** Committed Artifact version proof persisted in `artifact_version_heads` and request staging. */
export const ArtifactVersionCommitSchema = z.strictObject({
  artifactId: ArtifactIdentitySchema,
  version: z.number().int().positive(),
  previousVersion: z.number().int().nonnegative(),
  contentDigest: ArtifactContentDigestSchema,
  commandKey: ArtifactIdentitySchema,
  inputHash: z.string().regex(/^(sha256:)?[a-f0-9]{64}$/),
  threadId: ArtifactIdentitySchema.nullable(),
  turnId: ArtifactIdentitySchema.nullable(),
  referenceId: ArtifactIdentitySchema.nullable(),
});
export type ArtifactVersionCommit = z.infer<typeof ArtifactVersionCommitSchema>;

type Artifact = ArtifactVersionRecord['artifact'];

/** Resolves the canonical immutable record beside its exact original payload. */
export function artifactVersionRecordPath(
  workspaceRoot: string,
  artifactId: string,
  version: number
): string {
  return join(
    dirname(artifactFilePayloadPath(workspaceRoot, artifactId, version)),
    'version-record.json'
  );
}

/** Published bytes first, then the command-key stage while publication follows commit. */
export function readArtifactVersionRecord(
  workspaceRoot: string,
  artifactId: string,
  version: number,
  stagedRequestId?: string
): ArtifactVersionRecord {
  if (!stagedRequestId)
    return readPublishedArtifactVersionRecord(workspaceRoot, artifactId, version);
  try {
    return readPublishedArtifactVersionRecord(workspaceRoot, artifactId, version);
  } catch (cause) {
    try {
      logRedactedErrorCause('replaced_error', cause);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    try {
      const record = readStagedArtifactVersionRecord(
        workspaceRoot,
        artifactId,
        version,
        stagedRequestId
      );
      if (record.artifact.id !== artifactId || record.artifact.version !== version)
        throw new Error('Staged Artifact does not match the requested version.', { cause: cause });
      return record;
    } catch {
      return readPublishedArtifactVersionRecord(workspaceRoot, artifactId, version);
    }
  }
}

/** Reads only the selected retained record; no current-head or synthetic-history fallback exists. */
function readPublishedArtifactVersionRecord(
  workspaceRoot: string,
  artifactId: string,
  version: number
): ArtifactVersionRecord {
  const path = artifactVersionRecordPath(workspaceRoot, artifactId, version);
  let parent = dirname(path);
  for (let level = 0; level < 5; level += 1) {
    assertCanonicalDirectory(parent);
    parent = dirname(parent);
  }
  const raw = readRetainedV1(JSON.parse(readCanonicalTextFile(path)), (record) => record) as {
    artifact?: { content?: { format?: unknown } };
  };
  const payload =
    raw?.artifact?.content?.format === 'file'
      ? null
      : readCanonicalFile(join(dirname(path), 'payload'));
  const record = parseArtifactVersionDescriptor(raw, payload);
  if (record.artifact.id !== artifactId || record.artifact.version !== version)
    throw new Error('The retained Artifact version identity is contradictory.');
  if (record.artifact.content.format === 'file') {
    verifyArtifactFilePayload({
      workspaceRoot,
      artifactId,
      version,
      byteLength: record.artifact.content.byteLength,
      contentDigest: record.artifact.contentDigest,
    });
  }
  return record;
}

/** Parses the shared physical descriptor against its exact inline bytes; file callers verify original bytes separately. */
function parseArtifactVersionDescriptor(
  value: unknown,
  payload: Uint8Array | null
): ArtifactVersionRecord {
  const raw = readRetainedV1(value, (record) => record) as {
    artifact?: Record<string, unknown> & {
      content?: Record<string, unknown>;
    };
    version?: Record<string, unknown>;
  };
  const content = raw.artifact?.content;
  if (!content || typeof content !== 'object' || Object.hasOwn(content, 'body'))
    throw new Error('The Artifact version descriptor must not embed original bytes.');
  if (content.format !== 'file' && payload === null)
    throw new Error('The retained Artifact original is unavailable.');
  const record = ArtifactVersionRecordSchema.parse({
    ...raw,
    version: { ...raw.version, actor: ActorRefReaderSchema.parse(raw.version?.actor) },
    artifact: ArtifactReaderSchema.parse({
      ...raw.artifact,
      content:
        content.format === 'file'
          ? content
          : {
              ...content,
              body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload!),
            },
    }),
  });
  if (
    record.artifact.content.format !== 'file' &&
    `sha256:${createHash('sha256').update(payload!).digest('hex')}` !==
      record.artifact.contentDigest
  )
    throw new Error('The retained Artifact original failed integrity verification.');
  return record;
}

/** Writes exact content and its real descriptor inside an already private version directory. */
export function stageArtifactVersionRecord(
  versionRoot: string,
  input: ArtifactVersionRecord,
  payloadPath?: string,
  reference?: { readonly id: string; readonly turnId: string | null },
  copyPayload = false
): void {
  const record = ArtifactVersionRecordSchema.parse(input);
  const { artifact } = record;
  if (artifact.content.format === 'file' && !payloadPath)
    throw new Error('Artifact file publication requires its admitted original.');
  if (artifact.content.format !== 'file' && payloadPath && !copyPayload)
    throw new Error('Inline Artifact publication cannot replace its admitted content.');
  ensureCanonicalDirectory(versionRoot);
  const payload = join(versionRoot, 'payload');
  if (payloadPath) {
    if (copyPayload) writeFileAtomic(payload, readCanonicalFile(payloadPath));
    else publishCanonicalPath(payloadPath, payload);
  } else if (artifact.content.format !== 'file') writeFileAtomic(payload, artifact.content.body);
  const measured = measureCanonicalFile(payload);
  if (
    measured.contentDigest !== artifact.contentDigest ||
    (artifact.content.format === 'file' && measured.byteLength !== artifact.content.byteLength)
  )
    throw new Error('The retained Artifact original failed integrity verification.');
  const descriptor = writeRetainedV1({
    ...record,
    reference: {
      artifactId: artifact.id,
      version: artifact.version,
      ...(reference ? { id: reference.id, turnId: reference.turnId } : {}),
    },
    artifact: {
      ...artifact,
      content:
        artifact.content.format === 'file' ? artifact.content : { format: artifact.content.format },
    },
  });
  writeFileAtomic(join(versionRoot, 'version-record.json'), `${JSON.stringify(descriptor)}\n`);
}

/** Request-keyed private directory. It is not a published Artifact version. */
function artifactRequestStageRoot(
  workspaceRoot: string,
  commit: Pick<ArtifactVersionCommit, 'artifactId' | 'version' | 'commandKey'>
): string {
  return dirname(
    dirname(
      artifactFilePayloadPath(workspaceRoot, commit.artifactId, commit.version, commit.commandKey)
    )
  );
}

/** Reads one retained command-key stage before its version directory is published. */
function readStagedArtifactVersionRecord(
  workspaceRoot: string,
  artifactId: string,
  version: number,
  commandKey: string
): ArtifactVersionRecord {
  const requestRoot = artifactRequestStageRoot(workspaceRoot, { artifactId, version, commandKey });
  const payloadPath = join(requestRoot, 'version', 'payload');
  const raw = JSON.parse(
    readCanonicalTextFile(join(requestRoot, 'version', 'version-record.json'))
  ) as {
    artifact?: { content?: { format?: unknown } };
  };
  const payload = raw?.artifact?.content?.format === 'file' ? null : readCanonicalFile(payloadPath);
  const record = parseArtifactVersionDescriptor(raw, payload);
  if (record.artifact.content.format === 'file') {
    const measured = measureCanonicalFile(payloadPath);
    if (
      measured.contentDigest !== record.artifact.contentDigest ||
      measured.byteLength !== record.artifact.content.byteLength
    )
      throw new Error('The retained Artifact original failed integrity verification.');
  }
  return record;
}

/** Installs a version from an already admitted retained snapshot. */
export function publishArtifactVersionRecord(input: {
  readonly workspaceRoot: string;
  readonly record: ArtifactVersionRecord;
  readonly payloadPath?: string;
}): void {
  const record = ArtifactVersionRecordSchema.parse(input.record);
  const path = artifactVersionRecordPath(
    input.workspaceRoot,
    record.artifact.id,
    record.artifact.version
  );
  if (existsSync(dirname(path))) throw new Error('The immutable Artifact version already exists.');
  const stagingRoot = join(dirname(input.workspaceRoot), '.staging');
  ensureCanonicalDirectory(stagingRoot);
  const stage = createPrivateTreeSync(stagingRoot, 'artifact-version-');
  try {
    stageArtifactVersionRecord(stage, record, input.payloadPath);
    ensureCanonicalDirectory(dirname(dirname(path)));
    publishCanonicalPath(stage, dirname(path));
  } finally {
    removePrivateTreeSync(stage);
  }
}

/** Loads exact retained history with the same lineage and Item proof before restart or import admission. */
export function readArtifactVersionHistory(
  workspaceRoot: string,
  artifact: Artifact,
  turns: ReadonlyMap<string, Turn>,
  itemRevisions: readonly Item[]
): ArtifactVersionRecord[] {
  try {
    const versionRoot = dirname(dirname(artifactVersionRecordPath(workspaceRoot, artifact.id, 1)));
    if (
      readdirSync(versionRoot).some(
        (name) =>
          /^\d+$/.test(name) && (String(Number(name)) !== name || Number(name) > artifact.version)
      )
    )
      throw new Error('The Artifact has an unacknowledged or contradictory version.');
    const versions = Array.from({ length: artifact.version }, (_, index) =>
      readArtifactVersionRecord(workspaceRoot, artifact.id, index + 1)
    );
    for (const record of versions) {
      if (
        record.artifact.workspaceId !== artifact.workspaceId ||
        !isDeepStrictEqual(record.artifact.origin, artifact.origin)
      )
        throw new Error('Artifact version origin is contradictory.');
      const lineage = record.version;
      if (lineage.turnId !== null) {
        const producingTurn = turns.get(lineage.turnId);
        if (
          !producingTurn ||
          workspaceIdForOwner(producingTurn.owner) !== artifact.workspaceId ||
          producingTurn.threadId !== lineage.threadId ||
          !isDeepStrictEqual(producingTurn.triggerActor, lineage.actor) ||
          !itemRevisions.some(
            (item) =>
              item.type === 'artifact-reference' &&
              workspaceIdForOwner(item.owner) === artifact.workspaceId &&
              item.threadId === lineage.threadId &&
              item.turnId === lineage.turnId &&
              item.artifactId === artifact.id &&
              item.artifactVersion === record.artifact.version &&
              item.lastMutationRequestId === record.artifact.lastMutationRequestId &&
              item.title === record.artifact.title &&
              item.summary === record.artifact.summary
          )
        )
          throw new Error('The retained Artifact version lacks its exact producing Item.');
      }
    }
    const retained = versions.at(-1)!.artifact;
    if (
      !isDeepStrictEqual(
        { ...retained, status: artifact.status, updatedAt: artifact.updatedAt },
        artifact
      )
    )
      throw new Error('The Artifact current-head projection is contradictory.');
    return versions;
  } catch (cause) {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The retained Artifact version history is unavailable.',
      { cause }
    );
  }
}

const requestPublications = new Map<
  string,
  {
    inputHash: string;
    result: Promise<ArtifactVersionRecord>;
  }
>();
const heldPublicationReservations = new Map<string, ReturnType<FileStorageAdmission['reserve']>>();
const publications = new Map<string, Promise<ArtifactVersionRecord>>();

async function readStageAsync(path: string, commit: ArtifactVersionCommit): Promise<void> {
  await assertCanonicalDirectoryAsync(path);
  const stored = ArtifactVersionCommitSchema.parse(
    JSON.parse(await readCanonicalTextFileAsync(join(path, 'commit.json')))
  );
  if (stored.inputHash !== commit.inputHash)
    throw new ArtifactAuthorityError(
      'conflict',
      'The requestId was already used for different command input.'
    );
  if (!isDeepStrictEqual(stored, commit))
    throw new Error('Artifact request staging disagrees with History.');
}

function descriptor(record: ArtifactVersionRecord, commit: ArtifactVersionCommit) {
  const artifact = record.artifact;
  return writeRetainedV1({
    ...record,
    artifact: {
      ...artifact,
      content:
        artifact.content.format === 'file' ? artifact.content : { format: artifact.content.format },
    },
    reference: {
      artifactId: commit.artifactId,
      version: commit.version,
      ...(commit.referenceId && { id: commit.referenceId, turnId: commit.turnId }),
    },
  });
}

/** Holds the original prepared bytes through the deciding Workspace transaction and Files acknowledgment. */
type VersionPublication = {
  workspaceRoot: string;
  record: ArtifactVersionRecord;
  commit: ArtifactVersionCommit;
  payloadPath?: string;
  fileAdmission?: FileStorageAdmission;
  preparedReservation?: ReturnType<FileStorageAdmission['reserve']>;
  beforeCommit?: () => void;
  accept: () => Promise<void>;
  readAccepted: () => ArtifactVersionCommit | undefined;
};

async function commitAndPublishArtifactVersion(
  input: VersionPublication
): Promise<ArtifactVersionRecord> {
  const key = artifactRequestStageRoot(input.workspaceRoot, input.commit);
  const prior = requestPublications.get(key);
  if (prior) {
    input.preparedReservation?.release();
    if (prior.inputHash !== input.commit.inputHash)
      throw new ArtifactAuthorityError(
        'conflict',
        'The requestId was already used for different command input.'
      );
    return prior.result;
  }
  const result = stageAndAccept(input);
  requestPublications.set(key, { inputHash: input.commit.inputHash, result });
  try {
    return await result;
  } finally {
    requestPublications.delete(key);
  }
}

async function stageAndAccept(input: VersionPublication): Promise<ArtifactVersionRecord> {
  const { workspaceRoot, record, commit, payloadPath, fileAdmission } = input;
  const stage = artifactRequestStageRoot(workspaceRoot, commit);
  const stageParent = dirname(stage);
  const artifactsDir = join(workspaceRoot, 'artifacts');
  const artifactDir = join(artifactsDir, commit.artifactId);
  const versionsDir = join(artifactDir, 'versions');
  const content = record.artifact.content;
  const filesDir = content.format === 'file' ? undefined : join(artifactDir, 'files');
  const receivingDirs = filesDir
    ? [artifactDir, versionsDir, filesDir]
    : [artifactDir, versionsDir];
  const payloadBytes =
    content.format === 'file' ? content.byteLength : Buffer.byteLength(content.body, 'utf8');
  const headBodyBytes = content.format === 'file' ? 0 : payloadBytes;
  const versionDescriptor = descriptor(record, commit);
  const metadata = JSON.stringify(versionDescriptor);
  const metadataBytes = Buffer.byteLength(metadata, 'utf8');
  const headMetadataBytes = Buffer.byteLength(
    JSON.stringify(writeRetainedV1(versionDescriptor.artifact)),
    'utf8'
  );
  const marker = JSON.stringify(commit);
  const markerBytes = Buffer.byteLength(marker, 'utf8');
  const reservation =
    input.preparedReservation ??
    (fileAdmission
      ? await fileAdmission.reserveTargetsAsync(
          [
            {
              path: stageParent,
              writes: {
                stagingBytes: BigInt(payloadBytes),
                extractionBytes: 0n,
                derivativeBytes: 0n,
                publicationBytes: BigInt(
                  headBodyBytes + metadataBytes + headMetadataBytes + markerBytes + 65_536
                ),
              },
            },
            ...receivingDirs.map((path) => ({
              path,
              writes: {
                stagingBytes: 0n,
                extractionBytes: 0n,
                derivativeBytes: 0n,
                publicationBytes: 0n,
              },
            })),
          ],
          { sameDevice: true }
        )
      : undefined);
  let candidate: string | undefined;
  let installed = false;
  let installedIdentity: Awaited<ReturnType<typeof readCanonicalPathIdentity>> | undefined;
  let submitting = false;
  let retain = false;
  let failureError: unknown;
  let hasFailure = false;
  const cleanup = async () => {
    try {
      if (retain && reservation) heldPublicationReservations.set(stage, reservation);
      if (candidate) await removePrivateTree(candidate);
      // Another process's same-key candidate is never removed on this request's refusal.
      if (installed && !retain && !input.readAccepted()) {
        const currentIdentity = await readCanonicalPathIdentity(stage);
        if (!currentIdentity || !installedIdentity || currentIdentity !== installedIdentity) {
          throw new Error(
            `Artifact stage identity could not be verified before cleanup: ${stage}.`
          );
        }
        await removePrivateTree(stage);
        await syncTreeDirectory(stageParent);
      }
      if (!retain) reservation?.release();
    } catch (error) {
      throw new ArtifactPayloadCleanupError(hasFailure ? [failureError, error] : [error], {
        cause: error,
      });
    }
  };
  try {
    const existing = input.readAccepted();
    if (existing) {
      if (existing.inputHash !== commit.inputHash)
        throw new ArtifactAuthorityError(
          'conflict',
          'The requestId was already used for different command input.'
        );
      return await publishCommittedArtifactVersion(workspaceRoot, existing);
    }
    for (const path of [workspaceRoot, artifactsDir, artifactDir]) {
      const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!entry) break;
      if (entry.isSymbolicLink())
        throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
      if (!entry.isDirectory()) throw new Error(`Canonical path must be a directory: ${path}.`);
    }
    for (const path of [versionsDir, ...(filesDir ? [filesDir] : [])]) {
      const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!entry) continue;
      if (entry.isSymbolicLink())
        throw new Error(`Canonical path must not be a symbolic link: ${path}.`);
      if (!entry.isDirectory()) throw new Error(`Canonical path must be a directory: ${path}.`);
    }
    await reservation?.assertReceivingDevice?.(stageParent);
    for (const dir of receivingDirs) {
      await reservation?.assertReceivingDevice?.(dir);
    }
    await ensureTreeDirectory(stageParent);
    await reservation?.assertReceivingDevice?.(stageParent);
    if (!(await readCanonicalPathIdentity(stage))) {
      candidate = await createPrivateTree(stageParent, 'stage-');
      const version = join(candidate, 'version');
      await ensureTreeDirectory(version);
      const payload = join(version, 'payload');
      if (content.format === 'file') {
        if (!payloadPath) throw new Error('Artifact version requires its admitted original.');
        await copyVerifiedFile({
          sourcePath: payloadPath,
          destinationPath: payload,
          expectedBytes: content.byteLength,
          expectedSha256: commit.contentDigest,
        });
      } else {
        await publishDurableFile({ destinationPath: payload, bytes: content.body });
      }
      reservation?.recordWritten(payloadBytes);
      await publishDurableFile({
        destinationPath: join(version, 'version-record.json'),
        bytes: metadata,
      });
      reservation?.recordWritten(metadataBytes);
      await publishDurableFile({ destinationPath: join(candidate, 'commit.json'), bytes: marker });
      reservation?.recordWritten(markerBytes);
      await syncCanonicalTreeAsync(candidate);
      const candidateIdentity = await readCanonicalPathIdentity(candidate);
      try {
        await movePrivateTree(candidate, stage);
        installed = true;
        installedIdentity = candidateIdentity;
        candidate = undefined;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
      }
      if (installed) {
        await syncTreeDirectory(stageParent);
      }
    }
    await readStageAsync(stage, commit);
    if (!installed) {
      const prior = input.readAccepted();
      if (prior) return await publishCommittedArtifactVersion(workspaceRoot, prior);
      throw new ArtifactAuthorityError(
        'recovery_required',
        'Artifact staging has an unresolved command outcome.'
      );
    }
    await reservation?.assertAvailableAsync();
    await reservation?.assertReceivingDevice?.(stageParent);
    for (const dir of receivingDirs) {
      await reservation?.assertReceivingDevice?.(dir);
    }
    input.beforeCommit?.();
    submitting = true;
    await input.accept();
    retain = true;
    const accepted = input.readAccepted();
    if (!accepted || !isDeepStrictEqual(accepted, commit))
      throw new Error('Artifact acknowledgement disagrees with History.');
    const result = await publishCommittedArtifactVersion(workspaceRoot, accepted);
    retain = false;
    return result;
  } catch (error) {
    failureError = error;
    hasFailure = true;
    if (
      submitting &&
      !(error instanceof Error && 'commit' in error && error.commit === 'not-committed')
    )
      retain = true;
    throw error;
  } finally {
    await cleanup();
  }
}

async function verifyVersion(
  path: string,
  commit: ArtifactVersionCommit
): Promise<ArtifactVersionRecord> {
  await assertCanonicalDirectoryAsync(dirname(path));
  const raw = JSON.parse(await readCanonicalTextFileAsync(path)) as {
    artifact?: { content?: { format?: unknown } };
    reference?: { artifactId?: string; version?: number; id?: string; turnId?: string };
  };
  const payloadPath = join(dirname(path), 'payload');
  const payload =
    raw.artifact?.content?.format === 'file' ? null : await readCanonicalFileAsync(payloadPath);
  const record = parseArtifactVersionDescriptor(raw, payload);
  if (
    record.artifact.id !== commit.artifactId ||
    record.artifact.version !== commit.version ||
    record.artifact.contentDigest !== commit.contentDigest ||
    record.version.threadId !== commit.threadId ||
    record.version.turnId !== commit.turnId ||
    raw.reference?.artifactId !== commit.artifactId ||
    raw.reference?.version !== commit.version ||
    (raw.reference?.id ?? null) !== commit.referenceId ||
    (raw.reference?.turnId ?? null) !== commit.turnId
  )
    throw new Error('Artifact version publication disagrees with History.');
  if (record.artifact.content.format === 'file')
    await copyVerifiedFile({
      sourcePath: payloadPath,
      expectedBytes: record.artifact.content.byteLength,
      expectedSha256: commit.contentDigest,
    });
  return record;
}

/** Completes the accepted projection by exact identity, including a directory published before its head. */
async function publishCommittedArtifactVersion(
  workspaceRoot: string,
  commit: ArtifactVersionCommit
): Promise<ArtifactVersionRecord> {
  const path = artifactVersionRecordPath(workspaceRoot, commit.artifactId, commit.version);
  const artifactRoot = resolve(dirname(dirname(dirname(path))));
  const stage = artifactRequestStageRoot(workspaceRoot, commit);
  const pending = publications.get(artifactRoot);
  const publish = async () => {
    const headPath = join(artifactRoot, 'artifact.json');
    const hasStage = Boolean(await readCanonicalPathIdentity(stage));
    if (hasStage) await readStageAsync(stage, commit);
    const head = (await readCanonicalPathIdentity(headPath))
      ? readRetainedV1(
          JSON.parse(await readCanonicalTextFileAsync(headPath)),
          (value) => value as { id: string; version: number; contentDigest: string }
        )
      : undefined;
    if (
      (head &&
        (head.id !== commit.artifactId ||
          !Number.isSafeInteger(head.version) ||
          head.version < 1)) ||
      (!head && (commit.previousVersion !== 0 || !hasStage)) ||
      (head && head.version < commit.previousVersion)
    )
      throw new ArtifactAuthorityError(
        'recovery_required',
        'Artifact publication has no verified predecessor.'
      );
    if (!(await readCanonicalPathIdentity(dirname(path)))) {
      if (!hasStage || (head && head.version >= commit.version))
        throw new ArtifactAuthorityError(
          'recovery_required',
          'The accepted Artifact version is missing.'
        );
      const retained = join(stage, 'version');
      await verifyVersion(join(retained, 'version-record.json'), commit);
      await ensureTreeDirectory(dirname(dirname(path)));
      await publishCanonicalPathAsync(retained, dirname(path));
    }
    const version = await verifyVersion(path, commit);
    if (head?.version === commit.version && head.contentDigest !== commit.contentDigest)
      throw new Error('Artifact head digest disagrees with History.');
    if (!head || head.version < commit.version) {
      if (head) {
        const previous = readRetainedV1(
          JSON.parse(
            await readCanonicalTextFileAsync(
              artifactVersionRecordPath(workspaceRoot, commit.artifactId, commit.previousVersion)
            )
          ),
          (value) =>
            value as { artifact?: { id?: string; version?: number; contentDigest?: string } }
        );
        if (
          previous.artifact?.id !== commit.artifactId ||
          previous.artifact?.version !== head.version ||
          previous.artifact?.contentDigest !== head.contentDigest
        )
          throw new Error('Artifact predecessor head disagrees with its retained version.');
      }
      const temporary = await createPrivateTree(dirname(stage), 'head-');
      try {
        const next = join(temporary, 'artifact.json');
        const content = version.artifact.content;
        if (content.format !== 'file') {
          const name = { markdown: 'content.md', text: 'content.txt', json: 'content.json' }[
            content.format
          ];
          const files = join(artifactRoot, 'files');
          await ensureTreeDirectory(files);
          const body = join(temporary, name);
          await publishDurableFile({ destinationPath: body, bytes: content.body });
          await publishCanonicalPathAsync(body, join(files, name));
        }
        const { artifact } = descriptor(version, commit);
        await publishDurableFile({
          destinationPath: next,
          bytes: JSON.stringify(writeRetainedV1(artifact)),
        });
        await publishCanonicalPathAsync(next, headPath);
      } finally {
        await removePrivateTree(temporary);
      }
    }
    if (hasStage) await removePrivateTree(stage);
    heldPublicationReservations.get(stage)?.release();
    heldPublicationReservations.delete(stage);
    return version;
  };
  const promise = pending ? pending.catch(() => undefined).then(publish) : publish();
  publications.set(artifactRoot, promise);
  try {
    return await promise;
  } finally {
    if (publications.get(artifactRoot) === promise) publications.delete(artifactRoot);
  }
}

/** Publishes an accepted version, optionally staging and accepting a fresh command first. */
export function publishWorkspaceArtifactVersion(
  input: VersionPublication | { workspaceRoot: string; commit: ArtifactVersionCommit }
): Promise<ArtifactVersionRecord> {
  return 'accept' in input
    ? commitAndPublishArtifactVersion(input)
    : publishCommittedArtifactVersion(input.workspaceRoot, input.commit);
}
