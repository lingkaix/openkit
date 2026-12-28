import { join } from 'node:path';
import { compareCodeUnits } from '@openkit/protocol';
import { readKeptPresentation } from '../generative-ui/presentations.js';
import { LIGHT_APP_DB_BASENAME } from '../storage/migrate.js';
import { projected, type WorkspaceCopy, type WorkspaceRecords } from '../storage/workspace-copy.js';
import { openAppDbReadOnly } from './app-db.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  parseSchema,
  projectApp,
  projectRecord,
  type RawAppMetadataRow,
  verifyMetadata,
} from './app-model.js';
import { collectionTableName, quoteIdent } from './native.js';
import { assertSnapshotRelations, readLightAppSnapshots, snapshotFile } from './snapshots.js';

const APPS = 'light-apps';
type AppDatabase = ReturnType<typeof openAppDbReadOnly>;

function verifyApp(copy: WorkspaceCopy, appId: string): void {
  const directory = `${APPS}/${appId}`;
  const appRoot = join(copy.root, APPS, appId);
  const app = openAppDbReadOnly(copy.requireFile(`${directory}/${LIGHT_APP_DB_BASENAME}`));
  try {
    assertSnapshotRelations(app);
    verifyMetadata(
      app.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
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

/** The records of an App, each with the name of its collection. */
function* recordsOf(copy: WorkspaceCopy, app: AppDatabase, appId: string): Generator<unknown> {
  const metadata = metadataOf(copy, app, appId);
  for (const collection of [...parseSchema(metadata).collections].sort((left, right) =>
    compareCodeUnits(left.name, right.name)
  ))
    for (const row of app
      .prepare<[], Record<string, unknown>>(
        `SELECT * FROM ${quoteIdent(collectionTableName(collection.id))} ORDER BY id`
      )
      .iterate())
      yield {
        appId,
        collection: collection.name,
        ...projectRecord(collection, metadata.schemaRevision, row),
      };
}

const metadataOf = (copy: WorkspaceCopy, app: AppDatabase, appId: string): AppMetadataRow =>
  verifyMetadata(
    app.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
    join(copy.root, APPS, appId),
    copy.workspaceId,
    appId
  );

/** Reads the databases of the Apps one after the other. */
function* eachApp(
  copy: WorkspaceCopy,
  appIds: readonly string[],
  read: (app: AppDatabase, appId: string) => Iterable<unknown>
): Generator<unknown> {
  for (const appId of appIds) {
    const app = openAppDbReadOnly(copy.requireFile(`${APPS}/${appId}/${LIGHT_APP_DB_BASENAME}`));
    try {
      yield* read(app, appId);
    } finally {
      app.close();
    }
  }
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
  exports: {
    rows: ['generative_presentations'],
    written: [APPS],
    write: async (copy, out) => {
      if (copy.tx.get('SELECT 1 FROM generative_presentations LIMIT 1'))
        out.requires('workspace.generative-ui.native-v1');
      const appIds = [...new Set(copy.filesBelow(APPS).map((path) => path.split('/')[1]!))].sort(
        compareCodeUnits
      );
      if (appIds.length === 0) return;
      const each = (read: (app: AppDatabase, appId: string) => Iterable<unknown>) =>
        eachApp(copy, appIds, read);
      await out.lines(
        'records/light-apps.jsonl',
        each((app, appId) => [projectApp(metadataOf(copy, app, appId))])
      );
      await out.lines(
        'records/light-app-snapshots.jsonl',
        each((_app, appId) =>
          readLightAppSnapshots(join(copy.root, APPS, appId, 'snapshots')).map((snapshot) => ({
            appId,
            ...snapshot,
          }))
        )
      );
      await out.lines(
        'records/light-app-records.jsonl',
        each((app, appId) => recordsOf(copy, app, appId))
      );
      await out.lines(
        'records/light-app-audit-events.jsonl',
        each((app, appId) =>
          projected(
            app
              .prepare<[], Record<string, unknown>>('SELECT * FROM audit_events ORDER BY rowid')
              .iterate(),
            (event) => ({ appId, ...event })
          )
        )
      );
      out.requires('workspace.generative-kernel.v1');
    },
  },
};

export const lightAppsCopy: readonly WorkspaceRecords[] = [lightApps];
