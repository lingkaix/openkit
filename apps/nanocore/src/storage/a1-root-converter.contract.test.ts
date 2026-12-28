// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { openAppDbReadOnly } from '../generative-kernel/app-db.js';
import {
  type AppMetadataRow,
  METADATA_SQL,
  verifyMetadata,
} from '../generative-kernel/app-model.js';
import { collectionTableName } from '../generative-kernel/native.js';
import {
  assertSnapshotRelations,
  readLightAppSnapshots,
  StoredLightAppSnapshotV1Schema,
  snapshotFile,
} from '../generative-kernel/snapshots.js';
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

/**
 * Isolated test harness converter conforming verbatim to S3's frozen `convertLightAppSqliteForA1`
 * contract (`generative-kernel/app-database.ts` frozen at `0d12a07f2ddd`, integrated at
 * `c647db4baf`, blob `f93b9819f680`).
 */
const makeHarnessAppConverter = (options?: {
  readonly failOnCall?: number | undefined;
  readonly corruptMetadata?: boolean | undefined;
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
    if (input.targetKernelFormatVersion !== LIGHT_APP_KERNEL_FORMAT_VERSION) {
      throw new Error(`Unsupported targetKernelFormatVersion ${input.targetKernelFormatVersion}`);
    }
    if (input.role === 'snapshot' && (!input.snapshotId || input.snapshotId.length === 0)) {
      throw new Error('Snapshot conversion requires non-empty snapshotId');
    }
    if (input.role === 'live' && input.snapshotId !== null) {
      throw new Error('Live conversion requires snapshotId === null');
    }
    const actualDigest = `sha256:${sha256Hex(input.definitionJson)}`;
    if (actualDigest !== input.expectedDefinitionVersion) {
      throw new Error('Definition JSON digest does not match expectedDefinitionVersion');
    }
    const defHex = input.expectedDefinitionVersion.slice('sha256:'.length);
    if (!existsSync(join(input.appRoot, 'definitions', `${defHex}.json`))) {
      throw new Error(`Missing definitions/${defHex}.json under appRoot ${input.appRoot}`);
    }
    const db = new Database(input.sqlitePath);
    try {
      const row = db.prepare<[], AppMetadataRow>(METADATA_SQL).get();
      if (!row) throw new Error('Missing app_metadata row in staged Light App DB');
      if (
        row.workspaceId !== input.workspaceId ||
        row.appId !== input.appId ||
        row.schemaDigest !== input.expectedDefinitionVersion
      ) {
        throw new Error('Identity or definition digest mismatch inside staged Light App DB');
      }
      if (options?.corruptMetadata) {
        db.prepare(`UPDATE app_metadata SET schema_digest = ?`).run(`sha256:${'0'.repeat(64)}`);
      } else {
        db.prepare(`UPDATE app_metadata SET kernel_format_version = ?`).run(
          input.targetKernelFormatVersion
        );
      }
      return {
        appRevision: row.appRevision,
        schemaRevision: row.schemaRevision,
        definitionVersion: row.schemaDigest,
        kernelFormatVersion: input.targetKernelFormatVersion,
      };
    } finally {
      db.close();
    }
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
    const db = new Database(sqlitePath);
    try {
      applyNativeScopeMigrations(db, 'app');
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
        '2026-12-27T00:00:00.000Z',
        '2026-12-27T01:00:00.000Z',
        JSON.stringify({ kind: 'user', id: USR_ALICE_ID }),
        JSON.stringify({ kind: 'user', id: USR_ALICE_ID }),
        randomUUID(),
        randomUUID(),
        LIGHT_APP_KERNEL_FORMAT_VERSION
      );
      db.exec(
        `CREATE TABLE "${tableName}" (id TEXT PRIMARY KEY NOT NULL, "${fldId}" TEXT NOT NULL);`
      );
      db.prepare(`INSERT INTO "${tableName}" (id, "${fldId}") VALUES (?, ?)`).run(
        'rec_1',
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

    // Non-App root succeeds cleanly without convertLightAppSqlite.
    const nonAppResult = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_nonapp',
      convertedAt: '2026-12-28T07:55:00.000Z',
    });
    expect(nonAppResult.convertedLightApps).toEqual([]);
    expect(nonAppResult.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);

    // Adding a populated Light App without supplying convertLightAppSqlite MUST fail closed with zero source mutation!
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
    const badHarness = makeHarnessAppConverter();
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: badHarness.fn,
        conversionAuditEventId: 'aud_conv_1',
        convertedAt: '2026-12-28T07:55:00.000Z',
      })
    ).toThrow(/runtime\.command is rejected/i);
    rmSync(join(sourceRoot, 'config', 'agents', 'bad.agent.jsonc'));

    const sourceDigestsBefore = snapshotTreeDigests(sourceRoot);

    // Simulate interruption mid-conversion (fail on 2nd snapshot after 1st historic snapshot finishes!).
    const candRoot2 = makeDir('s2-a1-cand2-');
    const interruptedHarness = makeHarnessAppConverter({ failOnCall: 2 });
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot2,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: interruptedHarness.fn,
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

    // Resume on the SAME candidate directory: reuses already-verified historic snapshot AND same automatic pre-change snapshot!
    const resumeHarness = makeHarnessAppConverter();
    const result = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot2,
      sqlRunner: testSqlRunner,
      convertLightAppSqlite: resumeHarness.fn,
      conversionAuditEventId: 'aud_conv_2',
      convertedAt: '2026-12-28T07:55:00.000Z',
    });

    // Source remains 100% byte-for-byte immutable!
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceDigestsBefore);
    // Resume skipped re-converting the already-verified historic snapshot (only converted pre-change snap + live DB!).
    expect(resumeHarness.calls).toHaveLength(2);
    expect(resumeHarness.calls.map((c) => c.role)).toEqual(['snapshot', 'live']);
    expect(resumeHarness.calls[0]?.snapshotId).toBe(autoRecoverySnap?.snapshotId);
    expect(resumeHarness.calls[1]?.snapshotId).toBeNull();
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

    // Verify EVERY resealed candidate snapshot + live app.sqlite opens cleanly via REAL App owner rollback reader!
    const candAppDir = join(candRoot2, 'workspaces', WS_TEAM_ID, 'light-apps', appId);
    const listedCandidateSnaps = readLightAppSnapshots(join(candAppDir, 'snapshots'));
    expect(listedCandidateSnaps).toHaveLength(2);
    for (const snap of listedCandidateSnaps) {
      const db = openAppDbReadOnly(join(candAppDir, 'snapshots', snapshotFile(snap.snapshotId)));
      try {
        assertSnapshotRelations(db);
        const verified = verifyMetadata(
          db.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
          candAppDir,
          WS_TEAM_ID,
          appId
        );
        expect(verified.schemaDigest).toBe(snap.definitionVersion);
        expect(verified.appRevision).toBe(snap.appRevision);
        expect(verified.schemaRevision).toBe(snap.schemaRevision);
      } finally {
        db.close();
      }
    }
    const liveDb = openAppDbReadOnly(join(candAppDir, LIGHT_APP_DB_BASENAME));
    try {
      assertSnapshotRelations(liveDb);
      const liveVerified = verifyMetadata(
        liveDb.prepare<[], AppMetadataRow>(METADATA_SQL).all(),
        candAppDir,
        WS_TEAM_ID,
        appId
      );
      expect(liveVerified.schemaDigest).toBe(seeded.rev2Digest);
      const businessRow = liveDb
        .prepare(`SELECT * FROM "${collectionTableName(seeded.colId)}" WHERE id = 'rec_1'`)
        .get() as Record<string, unknown>;
      expect(Object.values(businessRow)).toContain('Live v2 task');
    } finally {
      liveDb.close();
    }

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

    // Case 1: Converter produces corrupted metadata -> real rollback verifier refuses closed and cleans partial output!
    const sourceBefore = snapshotTreeDigests(sourceRoot);
    const badOutputHarness = makeHarnessAppConverter({ corruptMetadata: true });
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: badOutputHarness.fn,
        conversionAuditEventId: 'aud_bad_out',
        convertedAt: '2026-12-28T07:57:00.000Z',
      })
    ).toThrow(/Invalid Light App metadata|digest/i);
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
    const goodHarness = makeHarnessAppConverter();
    const candRoot2 = makeDir('s2-baddef-cand2-');

    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot2,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: goodHarness.fn,
        conversionAuditEventId: 'aud_tampered_def',
        convertedAt: '2026-12-28T07:58:00.000Z',
      })
    ).toThrow(/App definition digest does not match/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(tamperedSourceBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
    expect(goodHarness.calls).toEqual([]);
  });
});
