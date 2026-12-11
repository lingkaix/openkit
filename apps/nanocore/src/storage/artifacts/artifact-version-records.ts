import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Item, Turn } from '@openkit/protocol';
import {
  type ArtifactVersionRecord,
  ArtifactVersionRecordSchema,
  readRetainedV1,
  verifyObjectFactGate,
  workspaceIdForOwner,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  measureCanonicalFile,
  publishCanonicalPath,
  readCanonicalFile,
  readCanonicalTextFile,
  removePrivateTreeSync,
} from '@openkit/storage';
import { ArtifactAuthorityError } from '../../artifact-authority.js';
import { writeFileAtomic } from '../canonical-write-capacity.js';
import { ActorRefReaderSchema } from '../knowledge-proposal-codecs.js';
import { StoredArtifactSnapshotV1Schema as ArtifactReaderSchema } from '../retained-work-events-v1.js';

import { artifactFilePayloadPath, verifyArtifactFilePayload } from './file-records.js';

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
  } catch {
    try {
      return readStagedArtifactVersionRecord(workspaceRoot, stagedRequestId);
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
export function parseArtifactVersionDescriptor(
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
function artifactRequestStageRoot(workspaceRoot: string, requestId: string): string {
  if (requestId.length === 0)
    throw new Error('Artifact version staging requires the original request id.');
  // The command key includes the caller request id. That id may contain slashes and exceed one directory name.
  const safe =
    requestId.length <= 200 &&
    requestId !== '.' &&
    requestId !== '..' &&
    !requestId.includes('/') &&
    !requestId.includes('\\') &&
    !requestId.includes('\0') &&
    !requestId.includes('|') &&
    !requestId.includes('&');
  const segment = safe ? requestId : createHash('sha256').update(requestId).digest('hex');
  return join(workspaceRoot, 'runtime', 'artifact-requests', segment);
}

/** Reads one retained command-key stage before its version directory is published. */
function readStagedArtifactVersionRecord(
  workspaceRoot: string,
  requestId: string
): ArtifactVersionRecord {
  const requestRoot = artifactRequestStageRoot(workspaceRoot, requestId);
  const payloadPath = join(requestRoot, 'payload');
  const raw = JSON.parse(readCanonicalTextFile(join(requestRoot, 'version-record.json'))) as {
    artifact?: { content?: { format?: unknown } };
  };
  const payload =
    raw?.artifact?.content?.format === 'file' ? null : readCanonicalFile(payloadPath);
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

/** Publishes one immutable later version, with its original and metadata in one staged directory. */
export function publishArtifactVersionRecord(input: {
  readonly workspaceRoot: string;
  readonly record?: ArtifactVersionRecord;
  readonly payloadPath?: string;
  readonly reference?: { readonly id: string; readonly turnId: string | null };
  /** retain writes private bytes; publish copies them into the version directory; discard removes them. */
  readonly requestStage?: 'retain' | 'publish' | 'discard';
  readonly requestId?: string;
}): void {
  const requestId = input.requestId ?? input.record?.artifact.lastMutationRequestId ?? '';
  const requestRoot = requestId ? artifactRequestStageRoot(input.workspaceRoot, requestId) : '';
  if (input.requestStage === 'discard') {
    removePrivateTreeSync(requestRoot);
    return;
  }
  if (input.requestStage === 'retain') {
    const retained = ArtifactVersionRecordSchema.parse(input.record);
    ensureCanonicalDirectory(dirname(requestRoot));
    stageArtifactVersionRecord(requestRoot, retained, input.payloadPath, input.reference, true);
    return;
  }
  let payloadPath = input.payloadPath;
  let source = input.record;
  if (input.requestStage === 'publish') {
    payloadPath = join(requestRoot, 'payload');
    if (!source) {
      const descriptor = JSON.parse(
        readCanonicalTextFile(join(requestRoot, 'version-record.json'))
      ) as {
        artifact: ArtifactVersionRecord['artifact'];
        version: ArtifactVersionRecord['version'];
      };
      if (descriptor.artifact.content.format !== 'file') {
        const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          readCanonicalFile(payloadPath)
        );
        descriptor.artifact = {
          ...descriptor.artifact,
          content: { ...descriptor.artifact.content, body },
        };
      }
      source = { artifact: descriptor.artifact, version: descriptor.version };
    }
  }
  const record = ArtifactVersionRecordSchema.parse(source);
  const path = artifactVersionRecordPath(
    input.workspaceRoot,
    record.artifact.id,
    record.artifact.version
  );
  if (existsSync(dirname(path))) throw new Error('The immutable Artifact version already exists.');
  // r21 (History / Artifact): compare against durable predecessor version on disk (never self-comparing).
  const predecessorVersion = record.artifact.version - 1;
  let actualPredecessorVersion = 0;
  if (predecessorVersion > 0) {
    try {
      const predecessor = readArtifactVersionRecord(
        input.workspaceRoot,
        record.artifact.id,
        predecessorVersion
      );
      actualPredecessorVersion = predecessor.artifact.version;
    } catch {
      actualPredecessorVersion = 0;
    }
  }
  verifyObjectFactGate({
    ownerModule: 'History',
    object: 'Artifact',
    originalKey: record.artifact.id,
    versionEvidence:
      predecessorVersion > 0
        ? {
            kind: 'revision',
            expected: predecessorVersion,
            actual: actualPredecessorVersion,
          }
        : { kind: 'initial', existingRowPresent: false },
    liveAuthority: true,
  });
  const stagingRoot = join(dirname(input.workspaceRoot), '.staging');
  ensureCanonicalDirectory(stagingRoot);
  const stage = createPrivateTreeSync(stagingRoot, 'artifact-version-');
  try {
    stageArtifactVersionRecord(
      stage,
      record,
      payloadPath,
      input.reference,
      input.requestStage === 'publish'
    );
    ensureCanonicalDirectory(dirname(dirname(path)));
    publishCanonicalPath(stage, dirname(path));
    if (input.requestStage === 'publish') removePrivateTreeSync(requestRoot);
  } finally {
    removePrivateTreeSync(stage);
  }
}

/** Removes only an unacknowledged newly published version during handled local compensation. */
export function rollbackArtifactVersionRecord(
  workspaceRoot: string,
  artifactId: string,
  version: number
): void {
  removePrivateTreeSync(dirname(artifactVersionRecordPath(workspaceRoot, artifactId, version)));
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
  } catch {
    throw new ArtifactAuthorityError(
      'recovery_required',
      'The retained Artifact version history is unavailable.'
    );
  }
}
