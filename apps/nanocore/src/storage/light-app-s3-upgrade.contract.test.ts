import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { LightAppAdmittedSchema } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  convertLightAppSqliteForA1,
  convertPreS3LightAppInPlace,
} from '../generative-kernel/app-database.js';
import {
  METADATA_SQL,
  projectApp,
  projectRecord,
  type RawAppMetadataRow,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import { collectionTableName, fieldColumnName, quoteIdent } from '../generative-kernel/native.js';
import { admitLightAppSchema } from '../generative-kernel/schema.js';
import { applyAppMigrations, applyNativeScopeMigrations } from './migrate.js';

const APP_DRIZZLE_DIR = resolve(process.cwd(), 'drizzle/app');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-s3-app-upgrade-'));
  tempDirs.push(dir);
  return dir;
}

/** Creates a pre-0004 (0000..0003) native App SQLite database using the real shipped SQL files. */
function createPre0004AppDb(sqlitePath: string): Database.Database {
  const pre0004JournalDir = createTempDir();
  mkdirSync(join(pre0004JournalDir, 'meta'), { recursive: true });
  const fullJournal = JSON.parse(
    readFileSync(join(APP_DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
  ) as {
    version: string;
    dialect: string;
    entries: Array<{
      idx: number;
      version: string;
      when: number;
      tag: string;
      breakpoints: boolean;
    }>;
  };
  const preEntries = fullJournal.entries.filter((entry) => entry.tag < '0004_');
  writeFileSync(
    join(pre0004JournalDir, 'meta', '_journal.json'),
    JSON.stringify({ ...fullJournal, entries: preEntries }, null, 2)
  );
  for (const entry of preEntries) {
    copyFileSync(
      join(APP_DRIZZLE_DIR, `${entry.tag}.sql`),
      join(pre0004JournalDir, `${entry.tag}.sql`)
    );
  }
  const db = new Database(sqlitePath);
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, 'app', pre0004JournalDir);
  return db;
}

function buildSampleSchema(appId: string, schemaRevision = 2): LightAppAdmittedSchema {
  return admitLightAppSchema(
    {
      format: 'openkit.light-app',
      schemaVersion: 1,
      title: 'Field Tracker',
      purpose: 'Track field tasks safely across upgrades.',
      references: [],
      collections: [
        {
          name: 'projects',
          type: 'base',
          description: 'Tracked projects.',
          fields: [{ name: 'name', type: 'text', required: true, description: 'Project name.' }],
          indexes: [{ fields: ['name'], unique: true }],
        },
        {
          name: 'tasks',
          type: 'base',
          description: 'Tracked tasks.',
          fields: [
            { name: 'title', type: 'text', required: true, description: 'Task title.' },
            { name: 'done', type: 'bool', required: true, description: 'Completion flag.' },
            {
              name: 'project',
              type: 'relation',
              required: true,
              description: 'Owning project.',
              options: { collection: 'projects' },
            },
          ],
          indexes: [{ fields: ['project'], unique: false }],
        },
      ],
    },
    appId,
    schemaRevision
  );
}

function seedPopulatedPre0004App(options?: {
  readonly lifecycle?: 'active' | 'retired';
  readonly withSource?: boolean;
  readonly omitDefinitionFile?: boolean;
  readonly corruptCreatorJson?: string;
  readonly corruptRecordCreatorJson?: string;
}) {
  const root = createTempDir();
  const appId = randomUUID();
  const workspaceId = allocateEntityId('ws');
  const creatorUserId = allocateEntityId('usr');
  const responsibleUserId = allocateEntityId('usr');
  const createReqId = randomUUID();
  const lastReqId = randomUUID();
  const now = '2026-12-28T05:00:00.000Z';
  const updated = '2026-12-28T06:00:00.000Z';
  const appRoot = join(root, 'workspaces', workspaceId, 'light-apps', appId);
  mkdirSync(join(appRoot, 'definitions'), { recursive: true });
  const sqlitePath = join(appRoot, 'data.sqlite');

  const schema = buildSampleSchema(appId, 2);
  const schemaJson = JSON.stringify(schema);
  const hash = sha256Hex(schemaJson);
  const schemaDigest = `sha256:${hash}`;
  if (!options?.omitDefinitionFile) {
    writeFileSync(join(appRoot, 'definitions', `${hash}.json`), schemaJson, 'utf8');
  }

  const creatorActor = { kind: 'user' as const, id: creatorUserId };
  const mutatorActor = {
    kind: 'agent' as const,
    id: 'worker-app-bot',
    responsibleUserId,
  };
  const source =
    options?.withSource === false
      ? null
      : { entryId: 'catalog.field-tracker', digest: `sha256:${'a'.repeat(64)}` };

  const db = createPre0004AppDb(sqlitePath);
  try {
    db.prepare(
      `INSERT INTO app_metadata (
         app_id, workspace_id, title, purpose, app_revision, schema_revision,
         schema_digest, schema_json, lifecycle, created_at, updated_at,
         creator_json, last_mutator_json, create_request_id, last_request_id,
         kernel_format_version, definition_source_json
       ) VALUES (?, ?, ?, ?, 4, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(
      appId,
      workspaceId,
      schema.title,
      schema.purpose,
      schemaDigest,
      schemaJson,
      options?.lifecycle ?? 'active',
      now,
      updated,
      options?.corruptCreatorJson ?? JSON.stringify(creatorActor),
      JSON.stringify(mutatorActor),
      createReqId,
      lastReqId,
      source ? JSON.stringify(source) : null
    );

    // Seed legacy c_* tables with creator_json / last_mutator_json and a relation FK between them.
    const projCol = schema.collections[0]!;
    const taskCol = schema.collections[1]!;
    const projTable = quoteIdent(collectionTableName(projCol.id));
    const taskTable = quoteIdent(collectionTableName(taskCol.id));
    const projNameCol = quoteIdent(fieldColumnName(projCol.fields[0]!.id));
    const taskTitleCol = quoteIdent(fieldColumnName(taskCol.fields[0]!.id));
    const taskDoneCol = quoteIdent(fieldColumnName(taskCol.fields[1]!.id));
    const taskProjCol = quoteIdent(fieldColumnName(taskCol.fields[2]!.id));

    db.exec(`
      CREATE TABLE ${projTable} (
        id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
        created TEXT NOT NULL,
        updated TEXT NOT NULL,
        creator_json TEXT NOT NULL,
        last_mutator_json TEXT NOT NULL,
        create_request_id TEXT NOT NULL,
        last_request_id TEXT NOT NULL,
        write_schema_revision INTEGER NOT NULL CHECK (typeof(write_schema_revision) = 'integer' AND write_schema_revision > 0),
        ${projNameCol} TEXT NOT NULL
      );
      CREATE TABLE ${taskTable} (
        id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
        created TEXT NOT NULL,
        updated TEXT NOT NULL,
        creator_json TEXT NOT NULL,
        last_mutator_json TEXT NOT NULL,
        create_request_id TEXT NOT NULL,
        last_request_id TEXT NOT NULL,
        write_schema_revision INTEGER NOT NULL CHECK (typeof(write_schema_revision) = 'integer' AND write_schema_revision > 0),
        ${taskTitleCol} TEXT NOT NULL,
        ${taskDoneCol} INTEGER NOT NULL CHECK (${taskDoneCol} IN (0, 1)),
        ${taskProjCol} TEXT NOT NULL,
        FOREIGN KEY (${taskProjCol}) REFERENCES ${projTable}(id) ON DELETE RESTRICT
      );
    `);

    db.prepare(
      `INSERT INTO ${projTable} (
         id, revision, created, updated, creator_json, last_mutator_json,
         create_request_id, last_request_id, write_schema_revision, ${projNameCol}
       ) VALUES (?, 2, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(
      'proj-001',
      now,
      updated,
      options?.corruptRecordCreatorJson ?? JSON.stringify(creatorActor),
      JSON.stringify(mutatorActor),
      createReqId,
      lastReqId,
      'Alpha Site'
    );

    db.prepare(
      `INSERT INTO ${taskTable} (
         id, revision, created, updated, creator_json, last_mutator_json,
         create_request_id, last_request_id, write_schema_revision,
         ${taskTitleCol}, ${taskDoneCol}, ${taskProjCol}
       ) VALUES (?, 3, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?)`
    ).run(
      'task-001',
      now,
      updated,
      JSON.stringify(mutatorActor),
      JSON.stringify(creatorActor),
      createReqId,
      lastReqId,
      'Inspect sensor array',
      1,
      'proj-001'
    );
  } finally {
    db.close();
  }

  return {
    appRoot,
    sqlitePath,
    appId,
    workspaceId,
    schema,
    schemaJson,
    schemaDigest,
    creatorActor,
    mutatorActor,
    createReqId,
    lastReqId,
    source,
  };
}

describe('Light App 0004 lossless upgrade & S3 converter (S3 §4.2, DA-1)', () => {
  it('migrates a fresh empty App database cleanly through 0000..0004', () => {
    const dir = createTempDir();
    const sqlitePath = join(dir, 'fresh.sqlite');
    const db = new Database(sqlitePath);
    try {
      applyAppMigrations(db);
      const cols = (db.pragma('table_info(app_metadata)') as Array<{ name: string }>).map(
        (c) => c.name
      );
      expect(cols).toContain('schema_version');
      expect(cols).toContain('creator_kind');
      expect(cols).toContain('last_mutator_kind');
      expect(cols).toContain('definition_source_entry_id');
      expect(cols).not.toContain('schema_json');
      expect(cols).not.toContain('creator_json');
    } finally {
      db.close();
    }
  });

  it('preserves populated pre-0004 metadata, principals, definition source, typed business rows, relations, and verified definition digest across one-way conversion', () => {
    const seeded = seedPopulatedPre0004App({ lifecycle: 'retired', withSource: true });

    const result = convertPreS3LightAppInPlace({
      sqlitePath: seeded.sqlitePath,
      appRoot: seeded.appRoot,
      workspaceId: seeded.workspaceId,
      appId: seeded.appId,
    });
    expect(result).toEqual({
      converted: true,
      alreadyS3: false,
      appId: seeded.appId,
      workspaceId: seeded.workspaceId,
      appRevision: 4,
      schemaRevision: 2,
      schemaDigest: seeded.schemaDigest,
      kernelFormatVersion: 1,
      convertedCollectionTables: 2,
      convertedRecordCount: 2,
    });

    // Re-running converter on an already-converted S3 DB is an idempotent verified no-op.
    const repeat = convertPreS3LightAppInPlace({
      sqlitePath: seeded.sqlitePath,
      appRoot: seeded.appRoot,
      workspaceId: seeded.workspaceId,
      appId: seeded.appId,
    });
    expect(repeat.converted).toBe(false);
    expect(repeat.alreadyS3).toBe(true);

    const db = new Database(seeded.sqlitePath, { readonly: true });
    try {
      const meta = verifyMetadata(
        db.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
        seeded.appRoot,
        seeded.workspaceId,
        seeded.appId
      );
      expect(meta).toMatchObject({
        appId: seeded.appId,
        workspaceId: seeded.workspaceId,
        appRevision: 4,
        schemaRevision: 2,
        schemaDigest: seeded.schemaDigest,
        lifecycle: 'retired',
        creatorKind: seeded.creatorActor.kind,
        creatorId: seeded.creatorActor.id,
        creatorResponsibleUserId: null,
        lastMutatorKind: seeded.mutatorActor.kind,
        lastMutatorId: seeded.mutatorActor.id,
        lastMutatorResponsibleUserId: seeded.mutatorActor.responsibleUserId,
        definitionSourceEntryId: seeded.source!.entryId,
        definitionSourceDigest: seeded.source!.digest,
      });
      const projected = projectApp(meta);
      expect(projected).toMatchObject({
        appId: seeded.appId,
        title: 'Field Tracker',
        purpose: 'Track field tasks safely across upgrades.',
        appRevision: 4,
        schemaRevision: 2,
        schemaDigest: seeded.schemaDigest,
        lifecycle: 'retired',
        definitionSource: seeded.source,
      });
      const reqCols = db
        .prepare<[], { create_request_id: string; last_request_id: string }>(
          'SELECT create_request_id, last_request_id FROM app_metadata'
        )
        .get();
      expect(reqCols).toEqual({
        create_request_id: seeded.createReqId,
        last_request_id: seeded.lastReqId,
      });

      const projRow = db
        .prepare<[], Record<string, unknown>>(
          `SELECT * FROM ${quoteIdent(collectionTableName(seeded.schema.collections[0]!.id))}`
        )
        .get()!;
      expect(projRow).toMatchObject({
        id: 'proj-001',
        revision: 2,
        creator_kind: seeded.creatorActor.kind,
        creator_id: seeded.creatorActor.id,
        creator_responsible_user_id: null,
        last_mutator_kind: seeded.mutatorActor.kind,
        last_mutator_id: seeded.mutatorActor.id,
        last_mutator_responsible_user_id: seeded.mutatorActor.responsibleUserId,
        create_request_id: seeded.createReqId,
        last_request_id: seeded.lastReqId,
        write_schema_revision: 1,
      });
      expect(projectRecord(seeded.schema.collections[0]!, 2, projRow)).toMatchObject({
        id: 'proj-001',
        revision: 2,
        data: { name: 'Alpha Site' },
      });

      const taskRow = db
        .prepare<[], Record<string, unknown>>(
          `SELECT * FROM ${quoteIdent(collectionTableName(seeded.schema.collections[1]!.id))}`
        )
        .get()!;
      expect(taskRow).toMatchObject({
        id: 'task-001',
        revision: 3,
        creator_kind: seeded.mutatorActor.kind,
        creator_id: seeded.mutatorActor.id,
        creator_responsible_user_id: seeded.mutatorActor.responsibleUserId,
        last_mutator_kind: seeded.creatorActor.kind,
        last_mutator_id: seeded.creatorActor.id,
        last_mutator_responsible_user_id: null,
        create_request_id: seeded.createReqId,
        last_request_id: seeded.lastReqId,
        write_schema_revision: 2,
      });
      expect(projectRecord(seeded.schema.collections[1]!, 2, taskRow)).toMatchObject({
        id: 'task-001',
        revision: 3,
        data: { title: 'Inspect sensor array', done: true, project: 'proj-001' },
      });

      // Verify all 0002 audit owner triggers and app_metadata single-owner triggers survived 0004!
      const triggers = db
        .prepare<[], { name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`
        )
        .all()
        .map((t) => t.name);
      expect(triggers).toEqual([
        'app_metadata_owner_immutable',
        'app_metadata_single_owner_insert',
        'audit_events_app_owner_insert',
        'audit_events_app_owner_update',
      ]);
    } finally {
      db.close();
    }

    // Verify 0002 audit_events_app_owner_insert actively rejects a cross-Workspace audit insert after 0004.
    const rwDb = new Database(seeded.sqlitePath);
    try {
      expect(() =>
        rwDb
          .prepare(
            `INSERT INTO audit_events (
               audit_event_id, workspace_id, category, action, outcome, severity, summary,
               created_at, occurred_at, schema_version
             ) VALUES (?, ?, 'system', 'app.test', 'succeeded', 'info', 'cross-ws', ?, ?, 1)`
          )
          .run(
            allocateEntityId('aud'),
            allocateEntityId('ws'),
            '2026-12-28T07:00:00.000Z',
            '2026-12-28T07:00:00.000Z'
          )
      ).toThrow(/owning Workspace/);
    } finally {
      rwDb.close();
    }
  });

  it('preserves populated pre-0004 metadata directly when 0004 SQL runs on metadata-only populated DB and refuses unconverted c_* tables with full rollback', () => {
    // Case A: metadata-only populated pre-0004 DB (zero c_* tables) -> 0004 preserves every field.
    const dir = createTempDir();
    const metaOnlyPath = join(dir, 'meta-only.sqlite');
    const appId = randomUUID();
    const wsId = allocateEntityId('ws');
    const usrId = allocateEntityId('usr');
    const req1 = randomUUID();
    const req2 = randomUUID();
    const schema = buildSampleSchema(appId, 1);
    const schemaJson = JSON.stringify(schema);
    const schemaDigest = `sha256:${sha256Hex(schemaJson)}`;
    const preDb = createPre0004AppDb(metaOnlyPath);
    try {
      preDb
        .prepare(
          `INSERT INTO app_metadata (
             app_id, workspace_id, title, purpose, app_revision, schema_revision,
             schema_digest, schema_json, lifecycle, created_at, updated_at,
             creator_json, last_mutator_json, create_request_id, last_request_id,
             kernel_format_version, definition_source_json
           ) VALUES (?, ?, ?, ?, 2, 1, ?, ?, 'active', ?, ?, ?, ?, ?, ?, 1, NULL)`
        )
        .run(
          appId,
          wsId,
          schema.title,
          schema.purpose,
          schemaDigest,
          schemaJson,
          '2026-12-28T01:00:00.000Z',
          '2026-12-28T02:00:00.000Z',
          JSON.stringify({ kind: 'user', id: usrId }),
          JSON.stringify({ kind: 'system', id: 'openkit-core', responsibleUserId: null }),
          req1,
          req2
        );
      applyAppMigrations(preDb);
      const row = preDb.prepare<[], RawAppMetadataRow>(METADATA_SQL).get()!;
      expect(row).toMatchObject({
        appId,
        workspaceId: wsId,
        schemaVersion: 1,
        appRevision: 2,
        schemaRevision: 1,
        schemaDigest,
        lifecycle: 'active',
        creatorKind: 'user',
        creatorId: usrId,
        creatorResponsibleUserId: null,
        lastMutatorKind: 'system',
        lastMutatorId: 'openkit-core',
        lastMutatorResponsibleUserId: null,
        definitionSourceEntryId: null,
        definitionSourceDigest: null,
      });
      const reqCols = preDb
        .prepare<[], { create_request_id: string; last_request_id: string }>(
          'SELECT create_request_id, last_request_id FROM app_metadata'
        )
        .get();
      expect(reqCols).toEqual({ create_request_id: req1, last_request_id: req2 });
    } finally {
      preDb.close();
    }

    // Case B: populated pre-0004 DB with unconverted legacy c_* tables refuses raw 0004 with rollback.
    const withTables = seedPopulatedPre0004App();
    const rawDb = new Database(withTables.sqlitePath);
    try {
      expect(() => applyAppMigrations(rawDb)).toThrow();
      // Rollback preserved legacy app_metadata intact!
      const stillPre = rawDb
        .prepare<[], { app_id: string; title: string }>('SELECT app_id, title FROM app_metadata')
        .get();
      expect(stillPre).toEqual({ app_id: withTables.appId, title: 'Field Tracker' });
    } finally {
      rawDb.close();
    }
  });

  it('refuses damaged or unsupported pre-0004 roots BEFORE modifying a single byte (missing definition, corrupt principal JSON, corrupt record principal)', () => {
    const missingDef = seedPopulatedPre0004App({ omitDefinitionFile: true });
    const missingDefBefore = readFileSync(missingDef.sqlitePath);
    expect(() =>
      convertPreS3LightAppInPlace({
        sqlitePath: missingDef.sqlitePath,
        appRoot: missingDef.appRoot,
      })
    ).toThrow();
    expect(readFileSync(missingDef.sqlitePath)).toEqual(missingDefBefore);

    const badCreator = seedPopulatedPre0004App({
      corruptCreatorJson: JSON.stringify({ kind: 'user', id: 'u1', unexpectedKey: true }),
    });
    const badCreatorBefore = readFileSync(badCreator.sqlitePath);
    expect(() =>
      convertPreS3LightAppInPlace({
        sqlitePath: badCreator.sqlitePath,
        appRoot: badCreator.appRoot,
      })
    ).toThrow();
    expect(readFileSync(badCreator.sqlitePath)).toEqual(badCreatorBefore);

    const badRecord = seedPopulatedPre0004App({
      corruptRecordCreatorJson: '{"kind":"user","id":"u1","responsibleUserId":"usr_illegal"}',
    });
    const badRecordBefore = readFileSync(badRecord.sqlitePath);
    expect(() =>
      convertPreS3LightAppInPlace({
        sqlitePath: badRecord.sqlitePath,
        appRoot: badRecord.appRoot,
      })
    ).toThrow();
    expect(readFileSync(badRecord.sqlitePath)).toEqual(badRecordBefore);
  });

  it('supports shared S2 ConvertLightAppSqliteForA1Fn contract for live + snapshot and refuses mismatched definition or unsupported kernel version', () => {
    const seeded = seedPopulatedPre0004App();
    const snapDir = join(seeded.appRoot, 'snapshots');
    mkdirSync(snapDir, { recursive: true });
    const snapPath = join(snapDir, 'snap_01.sqlite');
    copyFileSync(seeded.sqlitePath, snapPath);

    // Refuses unsupported future kernel version without modifying file.
    const before = readFileSync(snapPath);
    expect(() =>
      convertLightAppSqliteForA1({
        workspaceId: seeded.workspaceId,
        appId: seeded.appId,
        sqlitePath: snapPath,
        appRoot: seeded.appRoot,
        role: 'snapshot',
        snapshotId: 'snap_01',
        definitionJson: seeded.schemaJson,
        expectedDefinitionVersion: seeded.schemaDigest,
        targetKernelFormatVersion: 99,
      })
    ).toThrow();
    expect(readFileSync(snapPath)).toEqual(before);

    // Converts staged snapshot cleanly when definition digest and kernel format match.
    const snapConverted = convertLightAppSqliteForA1({
      workspaceId: seeded.workspaceId,
      appId: seeded.appId,
      sqlitePath: snapPath,
      appRoot: seeded.appRoot,
      role: 'snapshot',
      snapshotId: 'snap_01',
      definitionJson: seeded.schemaJson,
      expectedDefinitionVersion: seeded.schemaDigest,
      targetKernelFormatVersion: 1,
    });
    expect(snapConverted).toEqual({
      appRevision: 4,
      schemaRevision: 2,
      definitionVersion: seeded.schemaDigest,
      kernelFormatVersion: 1,
    });

    // Converts live App data.sqlite through the same shared entry point.
    const liveConverted = convertLightAppSqliteForA1({
      workspaceId: seeded.workspaceId,
      appId: seeded.appId,
      sqlitePath: seeded.sqlitePath,
      appRoot: seeded.appRoot,
      role: 'live',
      snapshotId: null,
      definitionJson: seeded.schemaJson,
      expectedDefinitionVersion: seeded.schemaDigest,
      targetKernelFormatVersion: 1,
    });
    expect(liveConverted).toEqual({
      appRevision: 4,
      schemaRevision: 2,
      definitionVersion: seeded.schemaDigest,
      kernelFormatVersion: 1,
    });

    // Already-S3 branch with exact same definitionJson MUST refuse a wrong Workspace or wrong App owner!
    expect(() =>
      convertLightAppSqliteForA1({
        workspaceId: allocateEntityId('ws'),
        appId: seeded.appId,
        sqlitePath: seeded.sqlitePath,
        appRoot: seeded.appRoot,
        role: 'live',
        snapshotId: null,
        definitionJson: seeded.schemaJson,
        expectedDefinitionVersion: seeded.schemaDigest,
        targetKernelFormatVersion: 1,
      })
    ).toThrow();
    expect(() =>
      convertLightAppSqliteForA1({
        workspaceId: seeded.workspaceId,
        appId: randomUUID(),
        sqlitePath: snapPath,
        appRoot: seeded.appRoot,
        role: 'snapshot',
        snapshotId: 'snap_01',
        definitionJson: seeded.schemaJson,
        expectedDefinitionVersion: seeded.schemaDigest,
        targetKernelFormatVersion: 1,
      })
    ).toThrow();
  });
});
