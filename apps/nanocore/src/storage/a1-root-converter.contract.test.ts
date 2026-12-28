import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  convertA1DataRootInStaging,
  type RetainedLightAppSnapshotMetadata,
  type StoppedRootSqlRunner,
} from '../config/a1-root-converter.js';
import {
  providerKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema, readConfigHeadInTx } from '../config/config-spine-sql.js';
import {
  getChannelRefusalShutdownFence,
  isChannelReleaseBlockedInSql,
  keepChannelRefusalInSql,
} from '../workspace/channel-refusal.js';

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

function testConvertLightAppSqlite(input: {
  readonly sqlitePath: string;
  readonly targetKernelFormatVersion: number;
}): void {
  const snapDb = new Database(input.sqlitePath);
  try {
    snapDb
      .prepare(`UPDATE app_metadata SET kernel_format_version = ?`)
      .run(input.targetKernelFormatVersion);
  } finally {
    snapDb.close();
  }
}

function seedMinimalAppSnapshot(args: {
  readonly appDir: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly snapshotId: string;
}): { readonly oldDigest: string; readonly defDigest: string } {
  const snapDir = join(args.appDir, 'snapshots');
  const defDir = join(args.appDir, 'definitions');
  mkdirSync(snapDir, { recursive: true });
  mkdirSync(defDir, { recursive: true });

  const definitionJson = JSON.stringify({
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Tasks',
  });
  const defHex = sha256Hex(definitionJson);
  const defDigest = `sha256:${defHex}`;
  writeFileSync(join(defDir, `${defHex}.json`), definitionJson);

  const sqlitePath = join(snapDir, `${args.snapshotId}.sqlite`);
  const db = new Database(sqlitePath);
  db.exec(`CREATE TABLE app_metadata (app_id TEXT PRIMARY KEY, kernel_format_version INTEGER NOT NULL);
           INSERT INTO app_metadata VALUES ('${args.appId}', 1);
           CREATE TABLE c_items (id TEXT PRIMARY KEY, title TEXT NOT NULL);
           INSERT INTO c_items VALUES ('row_1', 'Keep me');`);
  db.close();

  const bytes = readFileSync(sqlitePath);
  const oldDigest = `sha256:${sha256Hex(bytes)}`;
  const meta: RetainedLightAppSnapshotMetadata = {
    schemaVersion: 1,
    snapshotId: args.snapshotId,
    workspaceId: args.workspaceId,
    appId: args.appId,
    createdAt: '2026-12-27T00:00:00.000Z',
    reason: 'pre-migration',
    kernelFormatVersion: 1,
    appRevision: 3,
    schemaRevision: 2,
    definitionDigest: defDigest,
    sqliteSha256: oldDigest,
    sqliteByteLength: bytes.byteLength,
  };
  writeFileSync(join(snapDir, `${args.snapshotId}.json`), JSON.stringify(meta, null, 2));
  return { oldDigest, defDigest };
}

describe('S2 stopped a1 conversion, Channel refusal shutdown fence (R1 #1), and Inner App snapshot resealing (R1 #4)', () => {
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

    // Simulate an in-flight update that records a live-only refusal whose durable write fails.
    const leave = fence.enterAdmittedUpdate(WS_FENCE_ID);
    fence.recordLiveOnlyRefusal(WS_FENCE_ID);
    const drainPromise = fence.fenceAndDrainForShutdown();
    // New request after fence begins is refused immediately!
    expect(() => fence.enterAdmittedUpdate(WS_FENCE_ID)).toThrow(/fencing updates for shutdown/i);
    leave();
    const drained = await drainPromise;
    expect(drained.liveOnlyRefusals).toEqual([WS_FENCE_ID]);

    // Cutover refuses to proceed while a live-only Channel refusal exists!
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: testConvertLightAppSqlite,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/live-only Channel refusal/i);
    fence.resetForTest();

    // Single-Workspace SQLite restore preserves refusal from replaced Workspace without mutating backup.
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

  it('refuses pre-baseline roots and live-locked roots unchanged', () => {
    const sourceRoot = makeDir('s2-prebase-');
    const recoveryRoot = makeDir('s2-prebase-rec-');
    const candRoot = makeDir('s2-prebase-cand-');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: testConvertLightAppSqlite,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/not an admitted v0\.2\.0 baseline/i);

    mkdirSync(join(sourceRoot, 'server', 'runtime'), { recursive: true });
    writeFileSync(join(sourceRoot, 'server', 'runtime', 'nanocore.lock'), '{"pid":1234}\n');
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: testConvertLightAppSqlite,
        conversionAuditEventId: 'aud_conv',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/nanocore\.lock/i);
  });

  it('converts a1 root with retired Discord stripped, Provider lifted, source displayName kept, Agent command rejected, and App snapshots resealed + resumable without duplicates', () => {
    const sourceRoot = makeDir('s2-a1-src-');
    const recoveryRoot = makeDir('s2-a1-rec-');
    const candRoot = makeDir('s2-a1-cand-');

    mkdirSync(join(sourceRoot, 'server', 'db'), { recursive: true });
    mkdirSync(join(sourceRoot, 'config', 'providers'), { recursive: true });
    mkdirSync(join(sourceRoot, 'config', 'agents'), { recursive: true });
    mkdirSync(join(sourceRoot, 'workspaces', WS_TEAM_ID, 'config'), { recursive: true });
    mkdirSync(join(sourceRoot, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    mkdirSync(join(sourceRoot, 'users', USR_ALICE_ID, 'config'), { recursive: true });
    mkdirSync(join(sourceRoot, 'users', USR_ALICE_ID, 'db'), { recursive: true });
    mkdirSync(join(recoveryRoot, 'server'), { recursive: true });

    const layout = JSON.stringify({
      layoutVersion: 1,
      deploymentId: 'dep_0195f000-0000-7000-8000-000000000003',
    });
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

    // Seed a retained Light App snapshot pair + historical definition.
    const appDir = join(sourceRoot, 'workspaces', WS_TEAM_ID, 'light-apps', 'app_tasks');
    const seededSnap = seedMinimalAppSnapshot({
      appDir,
      workspaceId: WS_TEAM_ID,
      appId: 'app_tasks',
      snapshotId: 'snap_pre_cut_1',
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
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: candRoot,
        sqlRunner: testSqlRunner,
        convertLightAppSqlite: testConvertLightAppSqlite,
        conversionAuditEventId: 'aud_conv_1',
        convertedAt: '2026-12-28T05:00:00.000Z',
      })
    ).toThrow(/runtime\.command is rejected/i);

    // Fix bad agent (remove command) and run clean conversion into fresh candidate.
    rmSync(join(sourceRoot, 'config', 'agents', 'bad.agent.jsonc'));
    const candRoot2 = makeDir('s2-a1-cand2-');
    const result = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot2,
      sqlRunner: testSqlRunner,
      convertLightAppSqlite: testConvertLightAppSqlite,
      conversionAuditEventId: 'aud_conv_2',
      convertedAt: '2026-12-28T05:00:00.000Z',
      verifyConvertedSnapshotRollback: ({ sqlitePath, metadata }) => {
        const db = new Database(sqlitePath, { readonly: true });
        try {
          const row = db.prepare(`SELECT kernel_format_version FROM app_metadata`).get() as {
            kernel_format_version: number;
          };
          expect(row.kernel_format_version).toBe(2);
          const item = db.prepare(`SELECT title FROM c_items WHERE id = 'row_1'`).get() as {
            title: string;
          };
          expect(item.title).toBe('Keep me');
          expect(metadata.snapshotId).toBe('snap_pre_cut_1');
        } finally {
          db.close();
        }
      },
    });

    expect(result.extractedBoot.retiredDiscordPresent).toBe(true);
    expect(result.warnings.join(' ')).not.toContain('retired_secret_never_logged');
    expect(result.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);
    expect(result.convertedUserIds).toEqual([USR_ALICE_ID]);
    expect(result.resealedAppSnapshots).toHaveLength(1);
    expect(result.resealedAppSnapshots[0]?.snapshotId).toBe('snap_pre_cut_1');
    expect(result.resealedAppSnapshots[0]?.oldSqliteSha256).toBe(seededSnap.oldDigest);
    expect(result.resealedAppSnapshots[0]?.newSqliteSha256).not.toBe(seededSnap.oldDigest);
    expect(result.resealedAppSnapshots[0]?.newKernelFormatVersion).toBe(2);

    // Verify converted Provider & Data Source displayName survived intact in candidate SQLite!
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

    // Resuming conversion on the same candidate inspects resealed files separately and duplicates nothing!
    const resumed = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot2,
      sqlRunner: testSqlRunner,
      convertLightAppSqlite: testConvertLightAppSqlite,
      conversionAuditEventId: 'aud_conv_2',
      convertedAt: '2026-12-28T05:00:00.000Z',
    });
    expect(resumed.resealedAppSnapshots).toHaveLength(1);
    expect(resumed.resealedAppSnapshots[0]?.newSqliteSha256).toBe(
      result.resealedAppSnapshots[0]?.newSqliteSha256
    );
  });
});
