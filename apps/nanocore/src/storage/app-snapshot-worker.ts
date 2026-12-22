import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { syncVerifiedFile } from '@openkit/storage';
import {
  type AppMetadataRow,
  METADATA_SQL,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import {
  assertSnapshotRelations,
  type SnapshotRequest,
  snapshotStage,
} from '../generative-kernel/snapshots.js';
import { lightAppRoot, openAppDbReadOnly, openExistingAppDb } from './app-db.js';

/** The backup observes committed WAL pages, never the uncommitted writer. Verify the copy, not a prior read. */
async function copy(request: SnapshotRequest) {
  const { dataRoot, workspaceId, appId, snapshotId } = request;
  const root = lightAppRoot(dataRoot, workspaceId, appId);
  if (realpathSync(root) !== root) throw new Error('Light App path changed.');
  const path = snapshotStage(request);
  const source = openExistingAppDb(dataRoot, workspaceId, appId);
  try {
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
  try {
    assertSnapshotRelations(copy);
    app = verifyMetadata(
      copy.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
      dataRoot,
      workspaceId,
      appId
    );
    lastEvent = copy
      .prepare('SELECT audit_event_id FROM audit_events ORDER BY rowid DESC LIMIT 1')
      .pluck()
      .get();
  } finally {
    copy.close();
  }
  const file = statSync(path);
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
} catch {
  parentPort!.postMessage(null);
}
