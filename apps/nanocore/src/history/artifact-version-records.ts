import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  ActorRefSchema,
  ArtifactInlineContentSchema,
  type ArtifactVersionRecord,
  ArtifactVersionRecordSchema,
  type AuditEvent,
  deriveEntityId,
  readRetainedV1,
  writeRetainedV1,
} from '@openkit/protocol';
import {
  assertCanonicalDirectory,
  createPrivateTreeSync,
  ensureCanonicalDirectory,
  publishCanonicalPath,
  readCanonicalFile,
  readCanonicalTextFile,
  removePrivateTreeSync,
} from '@openkit/storage';
import { z } from 'zod';
import { appendAuditEvent, auditEventFromRow, prepareAuditEvent } from '../audit-events.js';
import { artifactFilePayloadPath, verifyArtifactFileDigest } from '../files/file-records.js';
import { writeFileAtomic } from '../storage/atomic-file-write.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
  type StorageWriteTx,
} from '../storage/core-write-operation-table.js';
import { artifactReferenceItemId } from './artifact-reference-id.js';
import { StoredArtifactSnapshotV1Schema } from './retained-work-events-v1.js';

/**
 * Accepted versions of Artifacts.
 *
 * A row in `artifact_version_heads` accepts one version. The directory of that version holds its
 * content and its complete record. The directory is durable before the row commits, so a version
 * that a reader can name can always be read. A missing row can mean rollback or damage. Only
 * a directory left by a failed write can be removed or replaced.
 */
export interface ArtifactStore<T extends StorageReadTx = StorageReadTx> {
  readonly tx: T;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
}

/** One version to accept, together with the command that asks for it. */
export interface NewArtifactVersion {
  readonly record: ArtifactVersionRecord;
  readonly commandKey: string;
  readonly inputHash: string;
  /** The Item that presents this version in its Turn. An import has none. */
  readonly referenceId: string | null;
  /** The uploaded original of a file, already verified against the digest of the record. */
  readonly payloadPath?: string | undefined;
  /** Non-secret credential attribution of the caller that published this version. */
  readonly authentication?: AuditEvent['authentication'];
  /** Producing Agent or Assistant id when an Agent published this version. */
  readonly agentId?: string | null | undefined;
  /** Producing Worker launch id when a running Worker published this version. */
  readonly launchId?: string | null | undefined;
  /** Capability call id when a Worker tool call published this version. */
  readonly capabilityCallId?: string | null | undefined;
}

interface VersionRow {
  readonly artifactId: string;
  readonly version: number;
  readonly contentDigest: string;
}

const VERSION_COLUMNS = `artifact_id AS artifactId, accepted_version_id AS version,
  content_digest AS contentDigest`;

// Readers take additive fields of an actor; the writer stores the current shape.
const StoredProducerSchema = z.object({
  actor: z.union(ActorRefSchema.options.map((schema) => schema.strip())),
  threadId: z.string().min(1).nullable(),
  turnId: z.string().min(1).nullable(),
});

/** The file that holds the record of one version, beside its content. */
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

/** The current version of an Artifact, or null when it does not exist. */
export function currentArtifactVersion(tx: StorageReadTx, artifactId: string): number | null {
  return (
    tx.get<{ readonly version: number | null }>(
      'SELECT MAX(accepted_version_id) AS version FROM artifact_version_heads WHERE artifact_id = ?',
      artifactId
    )?.version ?? null
  );
}

/**
 * The Thread that produced an Artifact and therefore decides who may see it. An imported Artifact
 * has none. The answer is undefined when the Artifact does not exist.
 */
export function artifactOriginThread(
  tx: StorageReadTx,
  artifactId: string
): string | null | undefined {
  return tx.get<{ readonly threadId: string | null }>(
    `SELECT thread_id AS threadId FROM artifact_version_heads
     WHERE artifact_id = ? AND accepted_version_id = 1`,
    artifactId
  )?.threadId;
}

/**
 * What is recorded about one accepted version, or null when it has no record.
 *
 * A Turn also shows the files that a person attached to its message and the version that a person sent
 * back; these are its input, so only `turnId` tells what a Turn produced. An Item that names a version
 * without a record is damage, and a reader must not take it for a version of another Turn.
 */
export function artifactVersionInfo(
  tx: StorageReadTx,
  artifactId: string,
  version: number
): {
  readonly version: number;
  readonly contentDigest: string;
  readonly threadId: string | null;
  /** The Turn that produced this version. An import has none, and an edit has a Turn of its own. */
  readonly turnId: string | null;
} | null {
  return (
    tx.get<{
      readonly version: number;
      readonly contentDigest: string;
      readonly threadId: string | null;
      readonly turnId: string | null;
    }>(
      `SELECT accepted_version_id AS version, content_digest AS contentDigest,
              thread_id AS threadId, turn_id AS turnId
       FROM artifact_version_heads
       WHERE artifact_id = ? AND accepted_version_id = ?`,
      artifactId,
      version
    ) ?? null
  );
}

/** The current version of every Artifact in this Workspace, oldest Artifact first. */
export function listCurrentArtifacts(
  tx: StorageReadTx
): readonly { readonly artifactId: string; readonly version: number }[] {
  return tx.all(
    `SELECT artifact_id AS artifactId, MAX(accepted_version_id) AS version
     FROM artifact_version_heads GROUP BY artifact_id ORDER BY MIN(rowid)`
  );
}

/** Lists every Artifact at its current version, most recently updated first. */
export function listCurrentArtifactsNewestFirst(
  tx: StorageReadTx
): readonly { readonly artifactId: string; readonly version: number }[] {
  return tx.all(
    `SELECT artifact_id AS artifactId, MAX(accepted_version_id) AS version
     FROM artifact_version_heads GROUP BY artifact_id ORDER BY MAX(rowid) DESC`
  );
}

/** Reads one accepted version, or the current one. The answer is null when there is none. */
export function readArtifactVersion(
  store: ArtifactStore,
  artifactId: string,
  version: number | null = null
): ArtifactVersionRecord | null {
  const row = store.tx.get<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM artifact_version_heads
     WHERE artifact_id = ? AND (? IS NULL OR accepted_version_id = ?)
     ORDER BY accepted_version_id DESC LIMIT 1`,
    artifactId,
    version,
    version
  );
  return row ? readAccepted(store, row) : null;
}

/** Reads the accepting command and its immutable first version without following later edits. */
export function readInitialArtifactAcceptance(store: ArtifactStore, artifactId: string) {
  const row = store.tx.get<
    VersionRow & {
      readonly commandKey: string;
      readonly inputHash: string;
      readonly threadId: string | null;
      readonly turnId: string | null;
      readonly referenceId: string | null;
    }
  >(
    `SELECT ${VERSION_COLUMNS}, command_key AS commandKey, input_hash AS inputHash,
            thread_id AS threadId, turn_id AS turnId, reference_id AS referenceId
     FROM artifact_version_heads
     WHERE artifact_id = ? AND accepted_version_id = 1 AND previous_version_id = 0`,
    artifactId
  );
  return row ? { ...row, record: readAccepted(store, row) } : null;
}

/** Reads all accepted versions of one Artifact in order. */
export function listArtifactVersions(
  store: ArtifactStore,
  artifactId: string
): ArtifactVersionRecord[] {
  return store.tx
    .all<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM artifact_version_heads
       WHERE artifact_id = ? ORDER BY accepted_version_id`,
      artifactId
    )
    .map((row) => readAccepted(store, row));
}

function readAccepted(store: ArtifactStore, row: VersionRow): ArtifactVersionRecord {
  try {
    const record = readArtifactVersionRecord(store.workspaceRoot, row.artifactId, row.version);
    if (
      record.artifact.workspaceId !== store.workspaceId ||
      record.artifact.contentDigest !== row.contentDigest
    )
      throw new Error('The stored version is not the accepted one.');
    return record;
  } catch (cause) {
    throw new StorageOperationRefusalError(
      'recovery_required',
      { owner: 'History', check: 'artifact-version-content', stage: 'load' },
      { cause }
    );
  }
}

/**
 * Reads the record of one version from its directory, and checks inline content against its digest.
 *
 * The content of a file is only checked for its size here. Whoever delivers the bytes verifies them.
 */
export function readArtifactVersionRecord(
  workspaceRoot: string,
  artifactId: string,
  version: number
): ArtifactVersionRecord {
  return readVersionDirectory(workspaceRoot, artifactId, version).record;
}

function readVersionDirectory(workspaceRoot: string, artifactId: string, version: number) {
  const path = artifactVersionRecordPath(workspaceRoot, artifactId, version);
  for (let parent = dirname(path), level = 0; level < 5; parent = dirname(parent), level += 1)
    assertCanonicalDirectory(parent);
  const {
    artifact: stored,
    version: producer,
    reference,
  } = readRetainedV1(
    JSON.parse(readCanonicalTextFile(path)),
    (value) => value as { artifact: Record<string, unknown>; version: unknown; reference: unknown }
  );
  const payload = join(dirname(path), 'payload');
  const content = { ...(stored.content as { format?: unknown; byteLength?: unknown }) };
  if (content.format === 'file') {
    const file = lstatSync(payload);
    if (!file.isFile() || file.nlink !== 1 || file.size !== content.byteLength)
      throw new Error('The stored file is not the accepted one.');
  } else {
    const bytes = readCanonicalFile(payload);
    if (contentDigestOf(bytes) !== stored.contentDigest)
      throw new Error('The stored content does not match its digest.');
    Object.assign(content, {
      body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    });
  }
  const record = ArtifactVersionRecordSchema.parse({
    artifact: StoredArtifactSnapshotV1Schema.parse({ ...stored, content }),
    version: StoredProducerSchema.parse(producer),
  });
  if (record.artifact.id !== artifactId || record.artifact.version !== version)
    throw new Error('The stored version has another identity.');
  return { record, reference };
}

/** The digest that identifies exact content. */
export function contentDigestOf(content: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function publicationAuditId(workspaceId: string, artifactId: string, version: number) {
  return deriveEntityId('aud', ['artifact.publish', workspaceId, artifactId, String(version)]);
}

/**
 * Accepts the next version of an Artifact in the caller's transaction.
 *
 * The caller checks the authority and the expected version, and then puts the presenting Item in the
 * same transaction. A version that lost its row still has its place, so the new one does not take it.
 */
export function acceptArtifactVersion(
  store: ArtifactStore<StorageWriteTx>,
  input: NewArtifactVersion
): void {
  const record = ArtifactVersionRecordSchema.parse(input.record);
  const { artifact, version: producer } = record;
  if ((currentArtifactVersion(store.tx, artifact.id) ?? 0) !== artifact.version - 1)
    throw new StorageOperationRefusalError('conflict', {
      owner: 'History',
      check: 'artifact-version',
      stage: 'apply',
    });
  const destination = dirname(
    artifactVersionRecordPath(store.workspaceRoot, artifact.id, artifact.version)
  );
  // This runs before the first write of the transaction about this version, so what names the version
  // here was there before.
  if (
    existsSync(destination) &&
    originOf(store.tx, store.workspaceRoot, artifact.id, artifact.version) !== 'unaccepted'
  )
    throw lostVersionRow();
  store.tx.run(
    `INSERT INTO artifact_version_heads (
       artifact_id, accepted_version_id, previous_version_id, content_digest,
       command_key, input_hash, thread_id, turn_id, reference_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    artifact.id,
    artifact.version,
    artifact.version - 1,
    artifact.contentDigest,
    input.commandKey,
    input.inputHash,
    producer.threadId,
    producer.turnId,
    input.referenceId
  );
  appendAuditEvent(
    store.tx,
    prepareAuditEvent({
      auditEventId: publicationAuditId(store.workspaceId, artifact.id, artifact.version),
      workspaceId: store.workspaceId,
      threadId: producer.threadId,
      turnId: producer.turnId,
      itemId: input.referenceId,
      capabilityCallId: input.capabilityCallId ?? null,
      requestId: artifact.lastMutationRequestId,
      actor: producer.actor,
      ...(input.authentication ? { authentication: input.authentication } : {}),
      agentId: input.agentId ?? null,
      launchId: input.launchId ?? null,
      category: 'artifact',
      action: 'artifact.publish',
      resource: `artifact:${artifact.id}`,
      resourceRevision: artifact.version,
      outcome: 'succeeded',
      severity: 'info',
      summary: `Published ${artifact.kind} artifact.`,
      now: new Date(artifact.updatedAt),
    })
  );
  publishVersionDirectory(store.workspaceRoot, destination, record, input);
}

function publishVersionDirectory(
  workspaceRoot: string,
  destination: string,
  record: ArtifactVersionRecord,
  { referenceId, payloadPath }: NewArtifactVersion
): void {
  const { artifact } = record;
  const { content } = artifact;
  const staging = join(dirname(workspaceRoot), '.staging');
  ensureCanonicalDirectory(staging);
  const stage = createPrivateTreeSync(staging, 'artifact-version-');
  try {
    const payload = join(stage, 'payload');
    if (content.format === 'file') {
      if (!payloadPath || !isInside(staging, payloadPath))
        throw new Error('A file version needs its uploaded original.');
      publishCanonicalPath(payloadPath, payload);
    } else writeFileAtomic(payload, content.body);
    writeFileAtomic(
      join(stage, 'version-record.json'),
      `${JSON.stringify(
        writeRetainedV1({
          ...record,
          artifact: {
            ...artifact,
            content: content.format === 'file' ? content : { format: content.format },
          },
          reference: {
            artifactId: artifact.id,
            version: artifact.version,
            ...(referenceId ? { id: referenceId, turnId: record.version.turnId } : {}),
          },
        })
      )}\n`
    );
    ensureCanonicalDirectory(dirname(destination));
    // Only a version whose write failed can still be here.
    removePrivateTreeSync(destination);
    publishCanonicalPath(stage, destination);
  } finally {
    removePrivateTreeSync(stage);
  }
}

/**
 * Removes the versions whose write did not commit. Nobody writes to the Workspace meanwhile.
 *
 * Such a version is complete, it comes after every accepted one of its Artifact, and nothing else in
 * the Workspace knows that it was accepted. Any other version without a row is what a damaged record
 * left. It stays, because it can be the only original.
 */
export function removeUnacceptedVersions(tx: StorageReadTx, workspaceRoot: string): void {
  for (const { directory, origin } of versionsWithoutRow(tx, workspaceRoot))
    if (origin === 'unaccepted') removePrivateTreeSync(directory);
}

/** Refuses a copy when a directory can be the only original of a lost version. */
export function requireAcceptedVersions(tx: StorageReadTx, workspaceRoot: string): void {
  if (versionsWithoutRow(tx, workspaceRoot).some(({ origin }) => origin !== 'unaccepted'))
    throw lostVersionRow();
}

const lostVersionRow = () =>
  new StorageOperationRefusalError('recovery_required', {
    owner: 'History',
    check: 'artifact-version-row',
    stage: 'load',
  });

/** The versions of each Artifact without a row, and how each one came to have none. */
function versionsWithoutRow(tx: StorageReadTx, workspaceRoot: string) {
  // It follows no link.
  const directoriesIn = (path: string) =>
    existsSync(path)
      ? readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? [entry.name] : []
        )
      : [];
  const artifacts = join(workspaceRoot, 'artifacts');
  return directoriesIn(artifacts).flatMap((artifactId) => {
    const versions = join(artifacts, artifactId, 'versions');
    const current = currentArtifactVersion(tx, artifactId) ?? 0;
    const accepted = new Set(
      tx
        .all<{ readonly version: number }>(
          'SELECT accepted_version_id AS version FROM artifact_version_heads WHERE artifact_id = ?',
          artifactId
        )
        .map(({ version }) => String(version))
    );
    return directoriesIn(versions)
      .filter((name) => !accepted.has(name))
      .map((name) => {
        const directory = join(versions, name);
        const version = Number(name);
        if (String(version) !== name || !Number.isSafeInteger(version) || version < 1)
          return { directory, origin: 'unknown' };
        // Versions are accepted in order. Only the next one could have rolled back.
        if (version < current) return { directory, origin: 'accepted' };
        if (version !== current + 1) return { directory, origin: 'unknown' };
        return { directory, origin: originOf(tx, workspaceRoot, artifactId, version) };
      });
  });
}

const DirectoryReferenceSchema = z.object({
  artifactId: z.string(),
  version: z.number(),
  id: z.string().optional(),
  turnId: z.string().optional(),
});

/** Decides whether the next directory belongs to a write that rolled back. */
function originOf(
  tx: StorageReadTx,
  workspaceRoot: string,
  artifactId: string,
  version: number
): 'accepted' | 'unaccepted' | 'unknown' {
  let directory: ReturnType<typeof readVersionDirectory>;
  try {
    directory = readVersionDirectory(workspaceRoot, artifactId, version);
  } catch {
    return 'unknown';
  }
  const { artifact, version: producer } = directory.record;
  const { workspaceId, lastMutationRequestId, content } = artifact;
  const reference = DirectoryReferenceSchema.safeParse(directory.reference);
  const itemId = producer.turnId ? artifactReferenceItemId(artifactId, producer.turnId) : null;
  if (
    !reference.success ||
    reference.data.artifactId !== artifactId ||
    reference.data.version !== version ||
    (reference.data.id ?? null) !== itemId ||
    (reference.data.turnId ?? null) !== producer.turnId ||
    !tx.get('SELECT 1 FROM control_workspaces WHERE id = ?', workspaceId)
  )
    return 'unknown';

  // The same transaction commits the row and its publication. Workspace Audit outlives receipts.
  const auditId = publicationAuditId(workspaceId, artifactId, version);
  // A publication under another identity also rules out a clean rollback.
  const resource = `artifact:${artifactId}`;
  const row = tx.get(
    `SELECT * FROM audit_events WHERE audit_event_id = ?
       OR (workspace_id = ? AND category = 'artifact' AND action = 'artifact.publish'
           AND resource = ? AND resource_revision = ?)`,
    auditId,
    workspaceId,
    resource,
    version
  );
  if (row) {
    try {
      const event = auditEventFromRow(row);
      return event.id === auditId &&
        event.workspaceId === workspaceId &&
        event.action === 'artifact.publish' &&
        event.category === 'artifact' &&
        event.resource === resource &&
        event.resourceRevision === version &&
        event.requestId === lastMutationRequestId &&
        event.itemId === itemId &&
        event.turnId === producer.turnId &&
        event.threadId === producer.threadId &&
        event.outcome === 'succeeded'
        ? 'accepted'
        : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  if (itemId) {
    if (tx.get('SELECT 1 FROM control_product_entries WHERE id = ?', itemId)) return 'accepted';
  } else {
    // A request id can be reused for a different result.
    const receipt = tx.get<{ response_kind: string; request_id: string }>(
      'SELECT response_kind, request_id FROM idempotency_requests WHERE response_id = ?',
      artifactId
    );
    if (receipt)
      return receipt.response_kind === 'artifact' && receipt.request_id === lastMutationRequestId
        ? 'accepted'
        : 'unknown';
  }
  if (
    tx.get(
      'SELECT 1 FROM artifact_reviews WHERE artifact_id = ? AND artifact_version = ? LIMIT 1',
      artifactId,
      version
    )
  )
    return 'accepted';

  if (content.format === 'file') {
    try {
      verifyArtifactFileDigest({
        workspaceRoot,
        artifactId,
        version,
        byteLength: content.byteLength,
        contentDigest: artifact.contentDigest,
      });
    } catch {
      return 'unknown';
    }
  }
  // A row that names no directory can be the row of this one.
  return tx
    .all<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM artifact_version_heads WHERE content_digest = ?`,
      artifact.contentDigest
    )
    .some(
      (row) =>
        !existsSync(dirname(artifactFilePayloadPath(workspaceRoot, row.artifactId, row.version)))
    )
    ? 'unknown'
    : 'unaccepted';
}

function isInside(directory: string, path: string): boolean {
  const inner = relative(directory, path);
  return isAbsolute(path) && inner !== '' && inner.split(sep)[0] !== '..' && !isAbsolute(inner);
}

/** Content of a new version as a command gives it. */
export const NewArtifactContentSchema = z.union([
  ArtifactInlineContentSchema.strict(),
  z
    .object({
      format: z.literal('file'),
      mediaType: z.string().min(1),
      byteLength: z.number().int().nonnegative(),
    })
    .strict(),
]);
