import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { LightAppAdmittedSchemaSchema } from '@openkit/protocol/retained';
import { copyVerifiedFile, syncVerifiedFile } from '@openkit/storage';
import {
  type AppMetadataRow,
  METADATA_SQL,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import {
  assertSnapshotRelations,
  MAX_RESTORE_BYTES,
  readLightAppSnapshots,
  type SnapshotRequest,
  snapshotRoot,
  snapshotStage,
} from '../generative-kernel/snapshots.js';
import {
  lightAppRoot,
  openAppDbReadOnly,
  openExistingAppDb,
  readVerifiedAppDefinition,
} from './app-db.js';

class TooLarge extends Error {}

/** Only the current marker and snapshots taken while a definition was current prove admission.
 * An unreferenced file left by a failed migration must not consume a revision. */
function highestRevision(request: SnapshotRequest, app: AppMetadataRow, activations: number) {
  const { dataRoot, workspaceId, appId } = request;
  const versions = new Map([[app.schemaRevision, app.schemaDigest]]);
  let highest = app.schemaRevision;
  for (const { schemaRevision, definitionVersion } of readLightAppSnapshots(
    snapshotRoot(dataRoot, workspaceId, appId)
  )) {
    const known = versions.get(schemaRevision);
    if (known === definitionVersion) continue;
    if (known) throw new Error('Conflicting retained Light App definitions.');
    const bytes = readVerifiedAppDefinition(
      lightAppRoot(dataRoot, workspaceId, appId),
      definitionVersion
    );
    const retained = LightAppAdmittedSchemaSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (retained.appId !== appId || retained.schemaRevision !== schemaRevision)
      throw new Error('Wrong retained Light App definition.');
    versions.set(schemaRevision, definitionVersion);
    highest = Math.max(highest, schemaRevision);
  }
  if (versions.size < activations + 1) throw new Error('Incomplete Light App definition history.');
  return highest;
}

/** Verify an independent copy. No SQL from a selected snapshot is run on the live database. */
async function verifySelected(request: SnapshotRequest, snapshotId: string) {
  const { dataRoot, workspaceId, appId } = request;
  const root = snapshotRoot(dataRoot, workspaceId, appId);
  if (realpathSync(root) !== root) throw new Error('Invalid snapshot root.');
  const metadata = readLightAppSnapshots(root).find((m) => m.snapshotId === snapshotId);
  if (!metadata) throw new Error('Missing snapshot.');
  const sourcePath = join(root, `${snapshotId}.sqlite`);
  if (statSync(sourcePath).size > MAX_RESTORE_BYTES) throw new TooLarge();
  const destinationPath = join(dirname(snapshotStage(request)), 'restore');
  await copyVerifiedFile({
    sourcePath,
    destinationPath,
    maxBytes: MAX_RESTORE_BYTES,
    expectedSha256: metadata.digest,
    mode: 0o600,
  });
  const candidate = openAppDbReadOnly(destinationPath);
  try {
    assertSnapshotRelations(candidate);
    const app = verifyMetadata(
      candidate.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
      lightAppRoot(dataRoot, workspaceId, appId),
      workspaceId,
      appId
    );
    if (
      app.appRevision !== metadata.appRevision ||
      app.schemaRevision !== metadata.schemaRevision ||
      app.schemaDigest !== metadata.definitionVersion ||
      app.kernelFormatVersion !== metadata.kernelFormatVersion
    )
      throw new Error('Mismatched snapshot.');
  } finally {
    candidate.close();
  }
  const file = statSync(destinationPath);
  return { identity: `${file.dev}:${file.ino}`, bytes: file.size, ctimeMs: file.ctimeMs, metadata };
}

/** The backup observes committed WAL pages, never the uncommitted writer. Verify the copy, not a prior read. */
async function copy(request: SnapshotRequest) {
  const { dataRoot, workspaceId, appId, snapshotId } = request;
  const root = lightAppRoot(dataRoot, workspaceId, appId);
  if (realpathSync(root) !== root) throw new Error('Light App path changed.');
  const restore = request.restoreId ? await verifySelected(request, request.restoreId) : undefined;
  const path = snapshotStage(request);
  const source = openExistingAppDb(dataRoot, workspaceId, appId);
  try {
    if (restore) {
      const pages = Number(source.sqlite.pragma('page_count', { simple: true }));
      const pageSize = Number(source.sqlite.pragma('page_size', { simple: true }));
      if (pages * pageSize > MAX_RESTORE_BYTES) throw new TooLarge();
    }
    await source.sqlite.backup(path, {
      progress: () => {
        if (Date.now() > request.deadline) throw new Error('Light App snapshot timed out.');
        return 256;
      },
    });
  } finally {
    source.sqlite.close();
  }
  const copy = openAppDbReadOnly(path);
  let app: AppMetadataRow;
  let lastEvent: unknown;
  let highestSchemaRevision: number;
  try {
    assertSnapshotRelations(copy);
    app = verifyMetadata(
      copy.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
      lightAppRoot(dataRoot, workspaceId, appId),
      workspaceId,
      appId
    );
    const { count } = copy
      .prepare<[], { count: number }>(
        "SELECT count(*) AS count FROM audit_events WHERE action IN ('kernel.schema.update','kernel.schema.activate') AND outcome='succeeded'"
      )
      .get()!;
    highestSchemaRevision = highestRevision(request, app, count);
    lastEvent = copy
      .prepare('SELECT audit_event_id FROM audit_events ORDER BY rowid DESC LIMIT 1')
      .pluck()
      .get();
  } finally {
    copy.close();
  }
  const file = statSync(path);
  if (restore && file.size > MAX_RESTORE_BYTES) throw new TooLarge();
  const identity = `${file.dev}:${file.ino}`;
  await syncVerifiedFile({
    path,
    expectedIdentity: identity,
    expectedBytes: file.size,
    expectedMtimeMs: file.mtimeMs,
    expectedCtimeMs: file.ctimeMs,
    expectedMode: file.mode & 0o777,
  });
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return {
    identity,
    bytes: file.size,
    mtimeMs: file.mtimeMs,
    lastEvent,
    highestSchemaRevision,
    restore,
    metadata: {
      snapshotId,
      createdAt: new Date().toISOString(),
      reason: 'definition-migration',
      appRevision: app.appRevision,
      schemaRevision: app.schemaRevision,
      definitionVersion: app.schemaDigest,
      kernelFormatVersion: app.kernelFormatVersion,
      digest: `sha256:${hash.digest('hex')}`,
    },
  };
}
try {
  parentPort!.postMessage(await copy(workerData));
} catch (error) {
  parentPort!.postMessage(error instanceof TooLarge ? 'limit_exceeded' : null);
}
