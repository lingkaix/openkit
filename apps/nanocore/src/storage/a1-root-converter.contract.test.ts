// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  LightAppAdmittedSchemaSchema,
} from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ConvertLightAppSqliteForA1Fn,
  convertA1DataRootInStaging,
  type StoppedRootSqlRunner,
} from '../config/a1-root-converter.js';
import {
  providerKindDescriptor,
  subscriptionKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { convertLightAppSqliteForA1 } from '../generative-kernel/app-database.js';
import { openAppDbReadOnly } from '../generative-kernel/app-db.js';
import {
  METADATA_SQL,
  projectRecord,
  type RawAppMetadataRow,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import { collectionTableName, fieldColumnName, quoteIdent } from '../generative-kernel/native.js';
import {
  assertSnapshotRelations,
  readLightAppSnapshots,
  StoredLightAppSnapshotV1Schema,
  snapshotFile,
} from '../generative-kernel/snapshots.js';
import { readSubscriptionAccountObservationInTx } from '../llm/provider-subscription-sql.js';
import {
  getChannelRefusalShutdownFence,
  isChannelReleaseBlockedInSql,
  keepChannelRefusalInSql,
} from '../workspace/channel-refusal.js';
import { applyNativeScopeMigrations, LIGHT_APP_DB_BASENAME } from './migrate.js';

const tempDirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function wrapDb(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

function snapshotTreeDigests(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) result[rel] = sha256Hex(readFileSync(full));
    }
  };
  if (existsSync(root)) walk(root, '');
  return result;
}

const WS_FENCE_ID = 'ws_0195f000-0000-7000-8000-000000000001';
const WS_TEAM_ID = 'ws_0195f000-0000-7000-8000-000000000002';
const USR_ALICE_ID = 'usr_0195f000-0000-7000-8000-000000000001';

const testSqlRunner: StoppedRootSqlRunner = {
  runInTransaction<T>(dbPath: string, fn: (tx: ConfigSqlHandle) => T): T {
    const db = new Database(dbPath);
    try {
      const tx = wrapDb(db);
      return db.transaction(() => fn(tx))();
    } finally {
      db.close();
    }
  },
  resolveWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
    return join(dataRoot, 'workspaces', workspaceId, 'db', `ws_${workspaceId}.gen_1.sqlite`);
  },
};

const APP_DRIZZLE_DIR = resolve(process.cwd(), 'drizzle/app');

/**
 * Applies ONLY the real pre-0004 (0000..0003) native App SQLite migrations from `drizzle/app/`
 * so positive tests exercise S3's actual `0004_s3_light_app_metadata.sql` conversion end to end.
 */
function createPre0004AppDb(sqlitePath: string): Database.Database {
  const pre0004Dir = makeDir('s2-pre0004-app-journal-');
  mkdirSync(join(pre0004Dir, 'meta'), { recursive: true });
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
    join(pre0004Dir, 'meta', '_journal.json'),
    JSON.stringify({ ...fullJournal, entries: preEntries }, null, 2)
  );
  for (const entry of preEntries) {
    copyFileSync(join(APP_DRIZZLE_DIR, `${entry.tag}.sql`), join(pre0004Dir, `${entry.tag}.sql`));
  }
  const db = new Database(sqlitePath);
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, 'app', pre0004Dir);
  return db;
}

/**
 * Wraps S3's real production `convertLightAppSqliteForA1` (`0004_s3_light_app_metadata.sql`) to
 * observe call roles/IDs and optionally inject faults ONLY for negative / interruption test cases.
 */
const makeRealAppConverterObserver = (options?: {
  readonly failOnCall?: number | undefined;
  readonly corruptMetadataAfterConvert?: boolean | undefined;
}): {
  readonly fn: ConvertLightAppSqliteForA1Fn;
  readonly calls: Array<{
    readonly role: 'live' | 'snapshot';
    readonly snapshotId: string | null;
    readonly sqlitePath: string;
    readonly appRoot: string;
  }>;
} => {
  const calls: Array<{
    readonly role: 'live' | 'snapshot';
    readonly snapshotId: string | null;
    readonly sqlitePath: string;
    readonly appRoot: string;
  }> = [];
  let count = 0;
  const fn: ConvertLightAppSqliteForA1Fn = (input) => {
    count += 1;
    calls.push({
      role: input.role,
      snapshotId: input.snapshotId,
      sqlitePath: input.sqlitePath,
      appRoot: input.appRoot,
    });
    if (options?.failOnCall === count) {
      throw new Error(`Simulated conversion interruption on call ${count}`);
    }
    const result = convertLightAppSqliteForA1(input);
    if (options?.corruptMetadataAfterConvert) {
      const db = new Database(input.sqlitePath);
      try {
        db.prepare(`UPDATE app_metadata SET schema_digest = ?`).run(`sha256:${'0'.repeat(64)}`);
      } finally {
        db.close();
      }
    }
    return result;
  };
  return { fn, calls };
};

/**
 * Seeds a real pre-0004 populated Light App directory using real `applyNativeScopeMigrations(db, 'app')`,
 * real `app_metadata`, real typed collection table rows, real `definitions/<sha256>.json` for TWO
 * schema revisions (historic v1 snapshot + live v2 DB), and a real `StoredLightAppSnapshotV1Schema`
 * sealed historic snapshot pair.
 */
function seedPopulatedPre0004LightApp(args: {
  readonly appDir: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly historicSnapshotId: string;
}): {
  readonly colId: string;
  readonly rev1Digest: string;
  readonly rev2Digest: string;
  readonly historicOldDigest: string;
} {
  const snapDir = join(args.appDir, 'snapshots');
  const defDir = join(args.appDir, 'definitions');
  mkdirSync(snapDir, { recursive: true });
  mkdirSync(defDir, { recursive: true });

  const colId = allocateEntityId('col');
  const fldId = allocateEntityId('fld');

  const schemaV1 = LightAppAdmittedSchemaSchema.parse({
    format: 'openkit.light-app',
    schemaVersion: 1,
    appId: args.appId,
    schemaRevision: 1,
    title: 'Tasks',
    purpose: 'Track workspace tasks',
    references: [],
    exports: [],
    collections: [
      {
        id: colId,
        name: 'tasks',
        type: 'base',
        description: 'Tasks',
        fields: [
          {
            id: fldId,
            name: 'title',
            type: 'text',
            required: true,
            description: 'Task title',
          },
        ],
        indexes: [],
      },
    ],
  });
  const schemaV2 = LightAppAdmittedSchemaSchema.parse({
    ...schemaV1,
    schemaRevision: 2,
    purpose: 'Track workspace tasks (v2)',
  });

  const rev1Json = JSON.stringify(schemaV1);
  const rev1Hex = sha256Hex(rev1Json);
  const rev1Digest = `sha256:${rev1Hex}`;
  writeFileSync(join(defDir, `${rev1Hex}.json`), rev1Json);

  const rev2Json = JSON.stringify(schemaV2);
  const rev2Hex = sha256Hex(rev2Json);
  const rev2Digest = `sha256:${rev2Hex}`;
  writeFileSync(join(defDir, `${rev2Hex}.json`), rev2Json);

  const tableName = collectionTableName(colId);
  const titleCol = fieldColumnName(fldId);
  const quotedTable = quoteIdent(tableName);
  const quotedTitleCol = quoteIdent(titleCol);
  const writeAppDb = (
    sqlitePath: string,
    opts: {
      readonly appRevision: number;
      readonly schemaRevision: number;
      readonly schemaDigest: string;
      readonly schemaJson: string;
      readonly purpose: string;
      readonly taskTitle: string;
    }
  ) => {
    const db = createPre0004AppDb(sqlitePath);
    try {
      const creatorJson = JSON.stringify({ kind: 'user', id: USR_ALICE_ID });
      const createReqId = randomUUID();
      const lastReqId = randomUUID();
      const createdAt = '2026-12-27T00:00:00.000Z';
      const updatedAt = '2026-12-27T01:00:00.000Z';
      db.prepare(
        `INSERT INTO app_metadata (
           app_id, workspace_id, title, purpose, app_revision, schema_revision,
           schema_digest, schema_json, lifecycle, created_at, updated_at,
           creator_json, last_mutator_json, create_request_id, last_request_id,
           kernel_format_version, definition_source_json
         ) VALUES (?, ?, 'Tasks', ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL)`
      ).run(
        args.appId,
        args.workspaceId,
        opts.purpose,
        opts.appRevision,
        opts.schemaRevision,
        opts.schemaDigest,
        opts.schemaJson,
        createdAt,
        updatedAt,
        creatorJson,
        creatorJson,
        createReqId,
        lastReqId,
        LIGHT_APP_KERNEL_FORMAT_VERSION
      );
      db.exec(`
        CREATE TABLE ${quotedTable} (
          id TEXT PRIMARY KEY NOT NULL,
          revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
          created TEXT NOT NULL,
          updated TEXT NOT NULL,
          creator_json TEXT NOT NULL,
          last_mutator_json TEXT NOT NULL,
          create_request_id TEXT NOT NULL,
          last_request_id TEXT NOT NULL,
          write_schema_revision INTEGER NOT NULL CHECK (typeof(write_schema_revision) = 'integer' AND write_schema_revision > 0),
          ${quotedTitleCol} TEXT NOT NULL
        );
      `);
      db.prepare(
        `INSERT INTO ${quotedTable} (
           id, revision, created, updated, creator_json, last_mutator_json,
           create_request_id, last_request_id, write_schema_revision, ${quotedTitleCol}
         ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'rec_1',
        createdAt,
        updatedAt,
        creatorJson,
        creatorJson,
        createReqId,
        lastReqId,
        opts.schemaRevision,
        opts.taskTitle
      );
    } finally {
      db.close();
    }
  };

  // Seed historic v1 snapshot pair using real StoredLightAppSnapshotV1Schema + writeRetainedV1.
  const historicSqlitePath = join(snapDir, snapshotFile(args.historicSnapshotId));
  writeAppDb(historicSqlitePath, {
    appRevision: 2,
    schemaRevision: 1,
    schemaDigest: rev1Digest,
    schemaJson: rev1Json,
    purpose: 'Track workspace tasks',
    taskTitle: 'Historic v1 task',
  });
  const historicOldDigest = `sha256:${sha256Hex(readFileSync(historicSqlitePath))}`;
  const historicMeta = StoredLightAppSnapshotV1Schema.parse({
    snapshotId: args.historicSnapshotId,
    createdAt: '2026-12-27T00:30:00.000Z',
    reason: 'definition-migration',
    appRevision: 2,
    schemaRevision: 1,
    definitionVersion: rev1Digest,
    kernelFormatVersion: LIGHT_APP_KERNEL_FORMAT_VERSION,
    digest: historicOldDigest,
  });
  writeFileSync(
    join(snapDir, `${args.historicSnapshotId}.json`),
    `${JSON.stringify(writeRetainedV1(historicMeta))}\n`
  );

  // Seed live v2 app.sqlite.
  writeAppDb(join(args.appDir, LIGHT_APP_DB_BASENAME), {
    appRevision: 5,
    schemaRevision: 2,
    schemaDigest: rev2Digest,
    schemaJson: rev2Json,
    purpose: 'Track workspace tasks (v2)',
    taskTitle: 'Live v2 task',
  });

  return { colId, rev1Digest, rev2Digest, historicOldDigest };
}

function seedBaselineRoots(sourceRoot: string, recoveryRoot: string, deploymentId: string): void {
  mkdirSync(join(sourceRoot, 'server', 'db'), { recursive: true });
  mkdirSync(join(sourceRoot, 'config', 'providers'), { recursive: true });
  mkdirSync(join(sourceRoot, 'config', 'agents'), { recursive: true });
  mkdirSync(join(sourceRoot, 'workspaces', WS_TEAM_ID, 'config'), { recursive: true });
  mkdirSync(join(sourceRoot, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
  mkdirSync(join(sourceRoot, 'users', USR_ALICE_ID, 'config'), { recursive: true });
  mkdirSync(join(sourceRoot, 'users', USR_ALICE_ID, 'db'), { recursive: true });
  mkdirSync(join(recoveryRoot, 'server'), { recursive: true });

  const layout = JSON.stringify({ layoutVersion: 1, deploymentId });
  writeFileSync(join(sourceRoot, 'server', 'layout.json'), layout);
  writeFileSync(join(recoveryRoot, 'server', 'layout.json'), layout);

  writeFileSync(
    join(sourceRoot, 'config', 'server.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      mode: 'local',
      channels: { discord: { tokenRef: 'retired_secret_never_logged' } },
      nanohost: { maxSandboxes: 6 },
    })
  );
  writeFileSync(
    join(sourceRoot, 'config', 'providers', 'openai.provider.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'openai',
      kind: 'direct',
      vendor: 'openai',
      displayName: 'OpenAI',
      models: ['gpt-5'],
      secretRef: 'sec_openai',
    })
  );
  writeFileSync(
    join(sourceRoot, 'workspaces', WS_TEAM_ID, 'config', 'workspace.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: { name: 'Team WS', channels: 'off', agents: [], internalRoles: [], roots: [] },
    })
  );
  writeFileSync(
    join(sourceRoot, 'workspaces', WS_TEAM_ID, 'config', 'data-sources.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      sources: [
        {
          id: 'repo-main',
          kind: 'git',
          displayName: 'OpenKit Core Repo',
          locator: { url: 'https://github.com/openkit/core.git', commit: 'a'.repeat(40) },
          access: 'read-only',
          sensitivity: 'internal',
          allowedSlotKinds: ['worktree'],
          status: 'active',
          extensions: { repository: { role: 'primary' } },
        },
      ],
    })
  );
  writeFileSync(
    join(sourceRoot, 'users', USR_ALICE_ID, 'config', 'user.jsonc'),
    JSON.stringify({ schemaVersion: 1, defaultKnowledgeBaseId: 'kb_legacy', workspaces: [] })
  );
}

describe('S2 stopped a1 conversion, Channel refusal shutdown fence (R1 #1), and Populated Light Apps (S2 §§5.4–5.5, R1 #4, A-GEN-20/21)', () => {
  it('fences new updates on shutdown, drains admitted updates, holds cutover on live-only Channel refusal, and keeps refusal across single-W restore', async () => {
    const sourceRoot = makeDir('s2-src-fence-');
    const recoveryRoot = makeDir('s2-rec-fence-');
    const candRoot = makeDir('s2-cand-fence-');
    mkdirSync(join(sourceRoot, 'server'), { recursive: true });
    mkdirSync(join(recoveryRoot, 'server'), { recursive: true });
    const layout = JSON.stringify({ layoutVersion: 1, deploymentId: 'dep_fence' });
    writeFileSync(join(sourceRoot, 'server', 'layout.json'), layout);
    writeFileSync(join(recoveryRoot, 'server', 'layout.json'), layout);

    const fence = getChannelRefusalShutdownFence(sourceRoot);
    fence.resetForTest();

    const leave = fence.enterAdmittedUpdate(WS_FENCE_ID);
    fence.recordLiveOnlyRefusal(WS_FENCE_ID);
    const drainPromise = fence.fenceAndDrainForShutdown();
    expect(() => fence.enterAdmittedUpdate(WS_FENCE_ID)).toThrow(/fencing updates for shutdown/i);
    leave();
    const drained = await drainPromise;
    expect(drained.liveOnlyRefusals).toEqual([WS_FENCE_ID]);

    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/live-only Channel refusal/i);
    fence.resetForTest();

    const stagedDb = new Database(':memory:');
    stagedDb.exec(
      `CREATE TABLE audit_events (workspace_id TEXT, action TEXT, summary TEXT, resource_revision INTEGER);`
    );
    const stagedTx = wrapDb(stagedDb);
    ensureConfigSpineSchema(stagedTx, 'workspace');
    const { initializeConfigRevisionInTx } = await import('../config/config-spine-sql.js');
    initializeConfigRevisionInTx(stagedTx, workspaceSettingsKindDescriptor, {
      key: {
        scopeKind: 'workspace',
        ownerId: WS_FENCE_ID,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      origin: 'shipped-defaults',
      document: {
        schemaVersion: 2,
        agents: [],
        internalRoles: [],
        assistant: { repositoryInspection: { enabled: true, excludedPaths: [] } },
        roots: [],
      },
      auditEventId: 'aud_b',
      publishedAt: '2026-12-27T00:00:00.000Z',
      targetGeneration: 'gen_1',
    });

    const keepRes = keepChannelRefusalInSql({
      stagedTx,
      workspaceId: WS_FENCE_ID,
      targetGeneration: 'gen_2',
      actor: { kind: 'user', id: 'usr_admin' },
      requestId: 'req_restore_1',
      decisionId: 'dec_restore_1',
      auditEventId: 'aud_restore_1',
      publishedAt: '2026-12-28T05:00:00.000Z',
      replacedState: { channels: 'on', hasOpenRefusal: true, liveBlocked: false },
    });
    expect(keepRes.addedRefusal).toBe(true);
    expect(
      isChannelReleaseBlockedInSql({
        tx: stagedTx,
        workspaceId: WS_FENCE_ID,
        liveBlocked: false,
      })
    ).toEqual({ blocked: true, reason: 'workspace_settings_channels_off' });
    stagedDb.close();
  });

  it('refuses unmigrated/pre-baseline roots and live-locked roots unchanged', () => {
    const sourceRoot = makeDir('s2-prebase-');
    const recoveryRoot = makeDir('s2-prebase-rec-');
    const candRoot = makeDir('s2-prebase-cand-');
    // Unmigrated root with legacy config/server.jsonc but missing admitted v0.2.0 baseline marker.
    mkdirSync(join(sourceRoot, 'config'), { recursive: true });
    writeFileSync(
      join(sourceRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local' })
    );
    const beforeMissingLayout = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/not an admitted v0\.2\.0 baseline/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(beforeMissingLayout);
    expect(readdirSync(candRoot)).toEqual([]);

    // Unsupported pre-baseline layoutVersion is also refused unchanged.
    mkdirSync(join(sourceRoot, 'server'), { recursive: true });
    writeFileSync(
      join(sourceRoot, 'server', 'layout.json'),
      JSON.stringify({
        schemaVersion: 1,
        layoutVersion: 0,
        deploymentId: 'dep_0195f000-0000-7000-8000-000000000090',
      })
    );
    const beforeWrongVersion = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/does not prove an admitted v0\.2\.0 baseline/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(beforeWrongVersion);
    expect(readdirSync(candRoot)).toEqual([]);

    mkdirSync(join(sourceRoot, 'server', 'runtime'), { recursive: true });
    writeFileSync(join(sourceRoot, 'server', 'runtime', 'nanocore.lock'), '{"pid":1234}\n');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/nanocore\.lock/i);
  });

  it('keeps non-App roots usable without an App converter, and refuses populated Light App roots when convertLightAppSqlite is absent', () => {
    const sourceRoot = makeDir('s2-nonapp-src-');
    const recoveryRoot = makeDir('s2-nonapp-rec-');
    const candRoot = makeDir('s2-nonapp-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000010');

    // Non-App root succeeds cleanly even with convertLightAppSqlite explicitly disabled (`null`).
    const nonAppResult = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      convertLightAppSqlite: null,
      conversionAuditEventId: 'aud_nonapp',
      convertedAt: '2026-12-28T07:55:00.000Z',
    });
    expect(nonAppResult.convertedLightApps).toEqual([]);
    expect(nonAppResult.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);

    // Adding a populated Light App with convertLightAppSqlite explicitly `null` MUST fail closed with zero source mutation!
    const appId = randomUUID();
    seedPopulatedPre0004LightApp({
      appDir: join(sourceRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId),
      workspaceId: WS_TEAM_ID,
      appId,
      historicSnapshotId: randomUUID(),
    });
    const sourceBefore = snapshotTreeDigests(sourceRoot);
    const candRoot2 = makeDir('s2-missing-conv-cand-');

    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot2,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: null,
        conversionAuditEventId: 'aud_missing_conv',
        convertedAt: '2026-12-28T07:56:00.000Z',
      })
    ).toThrow(/convertLightAppSqlite is not configured/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBefore);
    expect(readdirSync(candRoot2)).toEqual([]);
  });

  it('protects automatic pre-change snapshot, converts live + historic Light App snapshots via real rollback reader, handles interruption/resume, and keeps source immutable', () => {
    const sourceRoot = makeDir('s2-a1-src-');
    const recoveryRoot = makeDir('s2-a1-rec-');
    const candRoot = makeDir('s2-a1-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000003');

    const appId = randomUUID();
    const historicSnapshotId = randomUUID();
    const appDir = join(sourceRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId);
    const seeded = seedPopulatedPre0004LightApp({
      appDir,
      workspaceId: WS_TEAM_ID,
      appId,
      historicSnapshotId,
    });

    // Reject authored Agent runtime.command during conversion (R1 #6)!
    writeFileSync(
      join(sourceRoot, 'config', 'agents', 'bad.agent.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'bad',
        displayName: 'Bad',
        models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: 'all' },
        runtime: {
          adapter: 'codex',
          kind: 'container',
          command: ['/bin/sh'],
          binaries: [{ id: 'codex', path: '/usr/local/bin/codex' }],
          image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'img:1' },
        },
      })
    );
    // Reject authored Agent runtime.command during conversion (R1 #6)!
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_conv_1',
        convertedAt: '2026-12-28T07:55:00.000Z',
      })
    ).toThrow(/runtime\.command is rejected/i);
    rmSync(join(sourceRoot, 'config', 'agents', 'bad.agent.jsonc'));

    const sourceDigestsBefore = snapshotTreeDigests(sourceRoot);

    // Simulate interruption mid-conversion (real S3 0004 converter succeeds on call 1 for historic
    // snapshot, then fault injection fails call 2!).
    const candRoot2 = makeDir('s2-a1-cand2-');
    const interruptedObserver = makeRealAppConverterObserver({ failOnCall: 2 });
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot2,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: interruptedObserver.fn,
        conversionAuditEventId: 'aud_conv_2',
        convertedAt: '2026-12-28T07:55:00.000Z',
      })
    ).toThrow(/Simulated conversion interruption/i);

    // Even after interruption, frozen source is 100% untouched AND pre-change automatic snapshot is already protected in recoveryCopyRoot!
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceDigestsBefore);
    const recoveryAppDir = join(recoveryRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId);
    const recoverySnaps = readLightAppSnapshots(join(recoveryAppDir, 'snapshots'));
    const autoRecoverySnap = recoverySnaps.find((s) => s.reason === 'kernel-format-migration');
    expect(autoRecoverySnap).toBeDefined();
    expect(autoRecoverySnap?.definitionVersion).toBe(seeded.rev2Digest);

    // Resume on the SAME candidate directory using S3's REAL 0004 converter: reuses already-verified
    // historic snapshot AND converts the automatic pre-change snapshot + live DB!
    const resumeObserver = makeRealAppConverterObserver();
    const result = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot2,
      sqlRunner: testSqlRunner,
      convertLightAppSqlite: resumeObserver.fn,
      conversionAuditEventId: 'aud_conv_2',
      convertedAt: '2026-12-28T07:55:00.000Z',
    });

    // Source remains 100% byte-for-byte immutable!
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceDigestsBefore);
    // Resume skipped re-converting the already-verified historic snapshot (only converted pre-change snap + live DB!).
    expect(resumeObserver.calls).toHaveLength(2);
    expect(resumeObserver.calls.map((c) => c.role)).toEqual(['snapshot', 'live']);
    expect(resumeObserver.calls[0]?.snapshotId).toBe(autoRecoverySnap?.snapshotId);
    expect(resumeObserver.calls[1]?.snapshotId).toBeNull();
    expect(result.extractedBoot.retiredDiscordPresent).toBe(true);
    expect(result.warnings.join(' ')).not.toContain('retired_secret_never_logged');
    expect(result.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);
    expect(result.convertedUserIds).toEqual([USR_ALICE_ID]);
    expect(result.convertedLightApps).toHaveLength(1);
    expect(result.convertedLightApps[0]?.automaticPreChangeSnapshotId).toBe(
      autoRecoverySnap?.snapshotId
    );
    expect(result.resealedAppSnapshots).toHaveLength(2);
    expect(result.resealedAppSnapshots.map((s) => s.snapshotId).sort()).toEqual(
      [historicSnapshotId, autoRecoverySnap!.snapshotId].sort()
    );

    // Verify EVERY resealed candidate snapshot + live app.sqlite was losslessly upgraded by S3 0004
    // (typed principal columns, no creator_json/schema_json, 0002 audit triggers intact, projected
    // c_* business rows) and opens cleanly via REAL App owner rollback reader!
    const candAppDir = join(candRoot2, 'workspaces', WS_TEAM_ID, 'light-apps', appId);
    const listedCandidateSnaps = readLightAppSnapshots(join(candAppDir, 'snapshots'));
    expect(listedCandidateSnaps).toHaveLength(2);
    for (const snap of listedCandidateSnaps) {
      const db = openAppDbReadOnly(join(candAppDir, 'snapshots', snapshotFile(snap.snapshotId)));
      try {
        assertSnapshotRelations(db);
        const verified = verifyMetadata(
          db.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
          candAppDir,
          WS_TEAM_ID,
          appId
        );
        expect(verified.schemaVersion).toBe(1);
        expect(verified.creatorKind).toBe('user');
        expect(verified.creatorId).toBe(USR_ALICE_ID);
        expect(verified.schemaDigest).toBe(snap.definitionVersion);
        expect(verified.appRevision).toBe(snap.appRevision);
        expect(verified.schemaRevision).toBe(snap.schemaRevision);
        const metaCols = (db.pragma('table_info(app_metadata)') as Array<{ name: string }>).map(
          (c) => c.name
        );
        expect(metaCols).not.toContain('creator_json');
        expect(metaCols).not.toContain('schema_json');
        const triggers = db
          .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
          .all()
          .map((t) => t.name);
        expect(triggers).toContain('audit_events_app_owner_insert');
        expect(triggers).toContain('audit_events_app_owner_update');
        const collection = verified.schema.collections[0]!;
        const rawRow = db
          .prepare<[], Record<string, unknown>>(
            `SELECT * FROM ${quoteIdent(collectionTableName(seeded.colId))} WHERE id = 'rec_1'`
          )
          .get();
        expect(rawRow).toBeDefined();
        const projected = projectRecord(collection, verified.schemaRevision, rawRow!);
        expect(projected.data.title).toBe(
          snap.snapshotId === historicSnapshotId ? 'Historic v1 task' : 'Live v2 task'
        );
      } finally {
        db.close();
      }
    }
    const liveDb = openAppDbReadOnly(join(candAppDir, LIGHT_APP_DB_BASENAME));
    try {
      assertSnapshotRelations(liveDb);
      const liveVerified = verifyMetadata(
        liveDb.prepare<[], RawAppMetadataRow>(METADATA_SQL).all(),
        candAppDir,
        WS_TEAM_ID,
        appId
      );
      expect(liveVerified.schemaVersion).toBe(1);
      expect(liveVerified.schemaDigest).toBe(seeded.rev2Digest);
      const liveRaw = liveDb
        .prepare<[], Record<string, unknown>>(
          `SELECT * FROM ${quoteIdent(collectionTableName(seeded.colId))} WHERE id = 'rec_1'`
        )
        .get();
      expect(liveRaw).toBeDefined();
      const liveProjected = projectRecord(
        liveVerified.schema.collections[0]!,
        liveVerified.schemaRevision,
        liveRaw!
      );
      expect(liveProjected.data.title).toBe('Live v2 task');
    } finally {
      liveDb.close();
    }

    // Also verify default production wiring (omitting convertLightAppSqlite invokes S3's concrete
    // convertLightAppSqliteForA1 directly on a fresh candidate directory!).
    const defaultCandRoot = makeDir('s2-a1-default-s3-');
    const defaultResult = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: defaultCandRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_conv_default',
      convertedAt: '2026-12-28T07:55:00.000Z',
    });
    expect(defaultResult.convertedLightApps).toHaveLength(1);
    expect(defaultResult.resealedAppSnapshots).toHaveLength(2);

    // Verify converted Server Provider + Workspace Data Source + Channels refusal survived intact in candidate SQLite!
    const coreDb = new Database(join(candRoot2, 'server', 'db', 'core.sqlite'), { readonly: true });
    const provHead = readConfigHeadInTx(wrapDb(coreDb), providerKindDescriptor, {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'openai',
    });
    expect(provHead?.document?.credentialSource).toEqual({
      kind: 'vault-key',
      secretRef: 'sec_openai',
    });
    coreDb.close();

    const wsDb = new Database(testSqlRunner.resolveWorkspaceDbPath(candRoot2, WS_TEAM_ID), {
      readonly: true,
    });
    const dsHead = readConfigHeadInTx(wrapDb(wsDb), workspaceDataSourcesKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: WS_TEAM_ID,
      kind: 'workspace.data-sources',
      instanceId: 'default',
    });
    expect(dsHead?.document?.sources[0]?.displayName).toBe('OpenKit Core Repo');
    expect(dsHead?.document?.sources[0]?.repository?.role).toBe('primary');
    const wsSettingsHead = readConfigHeadInTx(wrapDb(wsDb), workspaceSettingsKindDescriptor, {
      scopeKind: 'workspace',
      ownerId: WS_TEAM_ID,
      kind: 'workspace.settings',
      instanceId: 'default',
    });
    expect(wsSettingsHead?.document?.channels).toBe('off');
    wsDb.close();

    // Idempotent second full resume duplicates zero automatic snapshots!
    const recoverySnapsAfter = readLightAppSnapshots(join(recoveryAppDir, 'snapshots'));
    expect(recoverySnapsAfter.filter((s) => s.reason === 'kernel-format-migration')).toHaveLength(
      1
    );
  });

  it('refuses mismatched historical definitions and corrupted converter output without damaging source or recovery originals', () => {
    const sourceRoot = makeDir('s2-baddef-src-');
    const recoveryRoot = makeDir('s2-baddef-rec-');
    const candRoot = makeDir('s2-baddef-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000011');

    const appId = randomUUID();
    const historicSnapshotId = randomUUID();
    const appDir = join(sourceRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId);
    const seeded = seedPopulatedPre0004LightApp({
      appDir,
      workspaceId: WS_TEAM_ID,
      appId,
      historicSnapshotId,
    });

    // Case 1: Fault-injected corrupted metadata after real S3 conversion -> real rollback verifier refuses closed and cleans partial output!
    const sourceBefore = snapshotTreeDigests(sourceRoot);
    const badOutputObserver = makeRealAppConverterObserver({ corruptMetadataAfterConvert: true });
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: badOutputObserver.fn,
        conversionAuditEventId: 'aud_bad_out',
        convertedAt: '2026-12-28T07:57:00.000Z',
      })
    ).toThrow(/Invalid Light App metadata|digest|authority is incomplete|definition/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBefore);
    // No broken partial snapshot left in candidate snapshots dir!
    const candSnapFiles = existsSync(
      join(candRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId, 'snapshots')
    )
      ? readdirSync(join(candRoot, 'workspaces', WS_TEAM_ID, 'light-apps', appId, 'snapshots'))
      : [];
    expect(candSnapFiles).toEqual([]);

    // Case 2: Tampered historical definition bytes -> refuses closed before conversion with source & recovery originals intact!
    const rev1Hex = seeded.rev1Digest.slice('sha256:'.length);
    writeFileSync(join(appDir, 'definitions', `${rev1Hex}.json`), '{"tampered":true}\n');
    const tamperedSourceBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBefore = snapshotTreeDigests(recoveryRoot);
    const goodObserver = makeRealAppConverterObserver();
    const candRoot2 = makeDir('s2-baddef-cand2-');

    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot2,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: goodObserver.fn,
        conversionAuditEventId: 'aud_tampered_def',
        convertedAt: '2026-12-28T07:58:00.000Z',
      })
    ).toThrow(/App definition digest does not match/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(tamperedSourceBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
    expect(goodObserver.calls).toEqual([]);
  });

  it('strictly validates legacy subscription account.json, preserves createdAt, cross-checks active Vault reference and material_version, and refuses malformed or mismatched roots unchanged', () => {
    const sourceRoot = makeDir('s2-sub-src-');
    const recoveryRoot = makeDir('s2-sub-rec-');
    const candRoot = makeDir('s2-sub-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000019');

    // Seed core.sqlite with a real vault_references table holding an active subscription pair binding.
    const corePath = join(sourceRoot, 'server', 'db', 'core.sqlite');
    mkdirSync(join(sourceRoot, 'server', 'db'), { recursive: true });
    const seedCoreDb = new Database(corePath);
    seedCoreDb.exec(`
      CREATE TABLE vault_references (
        reference_id TEXT PRIMARY KEY,
        secret_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        material_version INTEGER NOT NULL,
        subscription_provider_id TEXT,
        subscription_account_slot_id TEXT
      );
      INSERT INTO vault_references (
        reference_id, secret_kind, status, material_version,
        subscription_provider_id, subscription_account_slot_id
      ) VALUES (
        'vref_codex_work_1', 'provider-subscription-oauth', 'active', 2,
        'openai-codex', 'work-slot'
      );
    `);
    seedCoreDb.close();

    const accountDir = join(
      sourceRoot,
      'server',
      'files',
      'provider-subscriptions',
      'openai-codex',
      'accounts',
      'work-slot'
    );
    mkdirSync(accountDir, { recursive: true });
    const accountFile = join(accountDir, 'account.json');
    const validAccount = {
      schemaVersion: 1,
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'work-slot',
      createdAt: '2026-01-15T10:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
      displayName: 'Work Codex',
      vaultReferenceId: 'vref_codex_work_1',
      accountLabel: 'team@example.invalid',
      planLabel: 'Pro',
      status: 'logged_in',
      codexAutoUseWeeklyReset: true,
      codexAutoUseExpiringReset: false,
      codexUseCredits: true,
    };
    writeFileSync(accountFile, `${JSON.stringify(validAccount, null, 2)}\n`);

    const sourceBeforeValid = snapshotTreeDigests(sourceRoot);
    const converted = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_sub_conv',
      convertedAt: '2026-12-28T09:50:00.000Z',
    });

    // Source remains immutable; account.json is retired in candidate.
    const expectedSubInstanceId = formatSubscriptionInstanceId('openai-codex', 'work-slot');
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBeforeValid);
    expect(converted.convertedServerKinds).toContain(`subscription/${expectedSubInstanceId}`);
    expect(converted.retiredObsoleteFiles).toContain(
      'server/files/provider-subscriptions/openai-codex/accounts/work-slot/account.json'
    );
    expect(
      existsSync(
        join(
          candRoot,
          'server',
          'files',
          'provider-subscriptions',
          'openai-codex',
          'accounts',
          'work-slot',
          'account.json'
        )
      )
    ).toBe(false);

    // Candidate core.sqlite preserves original createdAt + updatedAt + status in provider_subscription_accounts
    // AND standing preferences in subscription/openai-codex:work-slot config head.
    const candCoreDb = new Database(join(candRoot, 'server', 'db', 'core.sqlite'), {
      readonly: true,
    });
    try {
      const obs = readSubscriptionAccountObservationInTx(wrapDb(candCoreDb), {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'work-slot',
      });
      expect(obs).toEqual({
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'work-slot',
        createdAt: '2026-01-15T10:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
        status: 'logged_in',
        accountLabel: 'team@example.invalid',
        planLabel: 'Pro',
        message: null,
      });
      const subHead = readConfigHeadInTx(wrapDb(candCoreDb), subscriptionKindDescriptor, {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'subscription',
        instanceId: expectedSubInstanceId,
      });
      expect(subHead?.document).toMatchObject({
        schemaVersion: 1,
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'work-slot',
        displayName: 'Work Codex',
        codexAutoUseWeeklyReset: true,
        codexAutoUseExpiringReset: false,
        codexUseCredits: true,
      });
    } finally {
      candCoreDb.close();
    }

    // Negative 1: Mismatched vaultReferenceId MUST fail closed with source untouched.
    writeFileSync(
      accountFile,
      `${JSON.stringify({ ...validAccount, vaultReferenceId: 'vref_wrong_id' }, null, 2)}\n`
    );
    const mismatchBefore = snapshotTreeDigests(sourceRoot);
    const candMismatch = makeDir('s2-sub-mismatch-');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candMismatch,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_mismatch',
        convertedAt: '2026-12-28T09:51:00.000Z',
      })
    ).toThrow(/does not match active Vault binding/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(mismatchBefore);

    // Negative 2: Malformed / unknown-field legacy account.json MUST fail closed via strict reader.
    writeFileSync(
      accountFile,
      `${JSON.stringify({ ...validAccount, unexpectedField: 'boom' }, null, 2)}\n`
    );
    const malformedBefore = snapshotTreeDigests(sourceRoot);
    const candMalformed = makeDir('s2-sub-malformed-');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candMalformed,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_malformed',
        convertedAt: '2026-12-28T09:52:00.000Z',
      })
    ).toThrow(/Invalid or unreadable legacy subscription account\.json/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(malformedBefore);

    // Negative 3: Conflicting duplicate active Vault references for one pair MUST fail closed.
    writeFileSync(accountFile, `${JSON.stringify(validAccount, null, 2)}\n`);
    const conflictCoreDb = new Database(corePath);
    conflictCoreDb.exec(`
      INSERT INTO vault_references (
        reference_id, secret_kind, status, material_version,
        subscription_provider_id, subscription_account_slot_id
      ) VALUES (
        'vref_codex_work_2', 'provider-subscription-oauth', 'active', 1,
        'openai-codex', 'work-slot'
      );
    `);
    conflictCoreDb.close();
    const conflictBefore = snapshotTreeDigests(sourceRoot);
    const candConflict = makeDir('s2-sub-conflict-');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candConflict,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_conflict',
        convertedAt: '2026-12-28T09:53:00.000Z',
      })
    ).toThrow(/Multiple active Vault references/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(conflictBefore);
  });
});
