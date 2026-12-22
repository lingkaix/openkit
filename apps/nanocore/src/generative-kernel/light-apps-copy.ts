import { join } from 'node:path';
import { readKeptPresentation } from '../generative-ui/presentations.js';
import { openAppDbReadOnly } from '../storage/app-db.js';
import { LIGHT_APP_DB_BASENAME } from '../storage/migrate.js';
import type { WorkspaceCopy, WorkspaceRecords } from '../storage/workspace-copy.js';
import { type AppMetadataRow, METADATA_SQL, verifyMetadata } from './app-model.js';
import { assertSnapshotRelations, readLightAppSnapshots, snapshotFile } from './snapshots.js';

const APPS = 'light-apps';

function verifyApp(copy: WorkspaceCopy, appId: string): void {
  const directory = `${APPS}/${appId}`;
  const appRoot = join(copy.root, APPS, appId);
  const app = openAppDbReadOnly(copy.requireFile(`${directory}/${LIGHT_APP_DB_BASENAME}`));
  try {
    assertSnapshotRelations(app);
    verifyMetadata(
      app.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
      appRoot,
      copy.workspaceId,
      appId
    );
  } finally {
    app.close();
  }
  for (const { snapshotId, digest } of readLightAppSnapshots(join(appRoot, 'snapshots')))
    copy.requireBytes(`${directory}/snapshots/${snapshotFile(snapshotId)}`, {
      contentDigest: digest,
    });
}

const lightApps: WorkspaceRecords = {
  name: 'Light Apps',
  tables: ['generative_presentations'],
  paths: [APPS],
  verify: (copy) => {
    const apps = new Set(copy.filesBelow(APPS).map((path) => path.split('/')[1]!));
    for (const row of copy.rows<Record<string, unknown>>('generative_presentations')) {
      const { source } = readKeptPresentation(row);
      if (source.kind === 'kernel-records') apps.add(source.appId);
    }
    for (const appId of apps) verifyApp(copy, appId);
  },
};

export const lightAppsCopy: readonly WorkspaceRecords[] = [lightApps];
