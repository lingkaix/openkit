// openkit-test-platform: posix
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  digestMcpConfig,
  digestOpenKitTree,
  formatSubscriptionInstanceId,
  OPENKIT_TREE_DIGEST_FORMAT,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import {
  LIGHT_APP_KERNEL_FORMAT_VERSION,
  LightAppAdmittedSchemaSchema,
} from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { verifySkillSnapshotAt } from '../catalog/resource-catalog.js';
import {
  readSupplyCatalogDocumentInTx,
  withdrawSkillCandidateInTx,
} from '../catalog/supply-catalog-sql.js';
import { supplyCopy } from '../catalog/supply-copy.js';
import {
  type ConvertLightAppSqliteForA1Fn,
  convertA1DataRootInStaging,
  type StoppedRootSqlRunner,
} from '../config/a1-root-converter.js';
import {
  agentKindDescriptor,
  providerKindDescriptor,
  subscriptionKindDescriptor,
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import {
  type ConfigSqlHandle,
  deriveConfigInitialRevisionId,
} from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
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
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { readSubscriptionAccountObservationInTx } from '../llm/provider-subscription-sql.js';
import { setControlWorkspaceNameForConversionInTx } from '../storage-operations/workspace.js';
import { sealKeyCheck, sealMaterial } from '../vault/vault-material.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  getChannelRefusalShutdownFence,
  isChannelReleaseBlockedInSql,
  keepChannelRefusalInSql,
  WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
} from '../workspace/channel-refusal.js';
import type { StorageStatementRunResult, StorageWriteTx } from './control-store.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { applyNativeScopeMigrations, LIGHT_APP_DB_BASENAME } from './migrate.js';
import { WorkspaceCopy } from './workspace-copy.js';
import { readWorkspaceIdentityInTx } from './workspace-identity-read.js';

const tempDirs: string[] = [];
const liveDataRoots: string[] = [];
function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (liveDataRoots.length > 0) {
    await shutdownCoreStorageClient(liveDataRoots.pop()!, { drain: true }).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function wrapDb(db: Database.Database): ConfigSqlHandle & Pick<StorageWriteTx, 'run'> {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]): StorageStatementRunResult => {
      const result = db.prepare(sql).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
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
const CORE_DRIZZLE_DIR = resolve(process.cwd(), 'drizzle/core');

/**
 * Applies ONLY the real pre-0015 (0000..0014) native Core SQLite migrations from `drizzle/core/`
 * immediately before `0015_s2_runtime_config_spine.sql`, so subscription conversion runs against
 * the real shipped Vault schema (`vault_references.current_version` + `vault_material.material_version`).
 */
function createPre0015CoreDb(sqlitePath: string): Database.Database {
  const pre0015Dir = makeDir('s2-pre0015-core-journal-');
  mkdirSync(join(pre0015Dir, 'meta'), { recursive: true });
  const fullJournal = JSON.parse(
    readFileSync(join(CORE_DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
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
  const preEntries = fullJournal.entries.filter((entry) => entry.tag < '0015_');
  writeFileSync(
    join(pre0015Dir, 'meta', '_journal.json'),
    JSON.stringify({ ...fullJournal, entries: preEntries }, null, 2)
  );
  for (const entry of preEntries) {
    copyFileSync(join(CORE_DRIZZLE_DIR, `${entry.tag}.sql`), join(pre0015Dir, `${entry.tag}.sql`));
  }
  const db = new Database(sqlitePath);
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, 'core', pre0015Dir);
  return db;
}

function seedSubscriptionVaultRow(
  db: Database.Database,
  input: {
    readonly referenceId: string;
    readonly providerId: 'openai-codex' | 'xai';
    readonly slotId: string;
    readonly currentVersion: number;
    readonly materialVersion: number | null;
    readonly masterKey?: Uint8Array;
    readonly status?: string;
  }
): void {
  const ts = '2026-01-15T10:00:00.000Z';
  db.prepare(
    `INSERT INTO vault_references (
      reference_id, owner_scope, display_name, secret_kind,
      status, current_version, created_at, updated_at,
      subscription_provider_id, subscription_account_slot_id
    ) VALUES (?, 'server', 'Provider subscription credential', 'provider-subscription-oauth', ?, ?, ?, ?, ?, ?)`
  ).run(
    input.referenceId,
    input.status ?? 'active',
    input.currentVersion,
    ts,
    ts,
    input.providerId,
    input.slotId
  );
  if (input.materialVersion !== null) {
    const sealed = input.masterKey
      ? sealMaterial(
          input.masterKey,
          {
            ownerScope: 'server',
            referenceId: input.referenceId,
            version: input.materialVersion,
            providerSubscriptionAccount: {
              subscriptionProviderId: input.providerId,
              accountSlotId: input.slotId,
            },
          },
          JSON.stringify({
            type: 'oauth',
            access: 'synthetic-converted-access',
            refresh: 'synthetic-converted-refresh',
            expires: Date.now() + 3_600_000,
            accountId: input.slotId,
          })
        )
      : { formatVersion: 1, nonce: Buffer.alloc(12, 1), ciphertext: Buffer.alloc(32, 2) };
    db.prepare(
      `INSERT INTO vault_material (
        reference_id, material_version, format_version, nonce, ciphertext, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      input.referenceId,
      input.materialVersion,
      sealed.formatVersion,
      sealed.nonce,
      sealed.ciphertext,
      ts
    );
  }
}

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

function seedControlWorkspaceRow(
  dbPath: string,
  input: {
    readonly workspaceId: string;
    readonly kind: 'general' | 'personal' | 'administration';
    readonly name?: string | undefined;
    readonly importedFrom?:
      | {
          readonly sourceDeploymentId: string;
          readonly sourceWorkspaceId: string;
          readonly exportCreatedAt: string;
          readonly manifestDigest: string;
        }
      | undefined;
    readonly createdAt?: string | undefined;
    readonly updatedAt?: string | undefined;
  }
): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS control_workspaces (
        id TEXT PRIMARY KEY NOT NULL,
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        revision INTEGER NOT NULL CHECK (revision > 0),
        record_json TEXT NOT NULL CHECK (json_valid(record_json) AND json_type(record_json, '$.status') IS NULL)
      );
    `);
    const createdAt = input.createdAt ?? '2026-12-01T00:00:00.000Z';
    const updatedAt = input.updatedAt ?? '2026-12-10T00:00:00.000Z';
    const retained = StoredWorkspaceV1Schema.parse(
      writeRetainedV1({
        id: input.workspaceId,
        kind: input.kind,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.importedFrom !== undefined ? { importedFrom: input.importedFrom } : {}),
        createdAt,
        updatedAt,
      })
    );
    db.prepare(
      `INSERT OR REPLACE INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, ?, 1, ?)`
    ).run(input.workspaceId, retained.schemaVersion, JSON.stringify(retained));
  } finally {
    db.close();
  }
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

  seedControlWorkspaceRow(testSqlRunner.resolveWorkspaceDbPath(sourceRoot, WS_TEAM_ID), {
    workspaceId: WS_TEAM_ID,
    kind: 'general',
  });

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
    applyNativeScopeMigrations(stagedDb, 'workspace');
    const stagedWsRow = StoredWorkspaceV1Schema.parse(
      writeRetainedV1({
        id: WS_FENCE_ID,
        kind: 'general',
        name: 'Fenced WS',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      })
    );
    stagedDb
      .prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, ?, 1, ?)`
      )
      .run(WS_FENCE_ID, stagedWsRow.schemaVersion, JSON.stringify(stagedWsRow));
    const stagedTx = wrapDb(stagedDb);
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
      targetGeneration: '1',
    });

    const restoreRequestId = randomUUID();
    const keepRefusalAudit = prepareAuditEvent({
      workspaceId: WS_FENCE_ID,
      action: 'workspace.channels.keep-refusal',
      category: 'command',
      actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
      requestId: restoreRequestId,
      outcome: 'succeeded',
      resource: `workspace:${WS_FENCE_ID}`,
      severity: 'info',
      now: new Date('2026-12-28T05:00:00.000Z'),
      summary: 'Preserved Channel refusal during single-Workspace restore.',
    });
    const keepRes = keepChannelRefusalInSql({
      stagedTx,
      workspaceId: WS_FENCE_ID,
      targetGeneration: '2',
      actor: { kind: 'user', id: 'usr_admin' },
      requestId: restoreRequestId,
      decisionId: null,
      auditEventId: keepRefusalAudit.id,
      publishedAt: '2026-12-28T05:00:00.000Z',
      replacedState: { channels: 'on', hasOpenRefusal: true, liveBlocked: false },
      onRecordKeepRefusalAudit: () => {
        appendAuditEvent(stagedTx, keepRefusalAudit);
      },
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

  it('strictly validates legacy subscription account.json against real pre-0015 Core Vault schema, verifies current_version === material_version, proves live manager read, and refuses damaged roots unchanged', async () => {
    const sourceRoot = makeDir('s2-sub-src-');
    const recoveryRoot = makeDir('s2-sub-rec-');
    const candRoot = makeDir('s2-sub-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000019');

    const vaultRef1 = allocateEntityId('vault');
    const vaultRef2 = allocateEntityId('vault');
    const wrongVaultRef = allocateEntityId('vault');
    const corePath = join(sourceRoot, 'server', 'db', 'core.sqlite');
    mkdirSync(join(sourceRoot, 'server', 'db'), { recursive: true });
    const masterKey = randomBytes(32);
    const keyCheck = sealKeyCheck(masterKey);
    const seedCoreDb = createPre0015CoreDb(corePath);
    seedCoreDb
      .prepare(
        `INSERT INTO vault_key_check (id, format_version, nonce, ciphertext, created_at)
         VALUES (1, ?, ?, ?, '2026-01-15T10:00:00.000Z')`
      )
      .run(keyCheck.formatVersion, keyCheck.nonce, keyCheck.ciphertext);
    seedSubscriptionVaultRow(seedCoreDb, {
      referenceId: vaultRef1,
      providerId: 'openai-codex',
      slotId: 'work-slot',
      currentVersion: 2,
      materialVersion: 2,
      masterKey,
    });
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
      vaultReferenceId: vaultRef1,
      accountLabel: 'team@example.invalid',
      planLabel: 'Pro',
      status: 'logged_in',
      codexAutoUseWeeklyReset: true,
      codexAutoUseExpiringReset: false,
      codexUseCredits: true,
    };
    writeFileSync(accountFile, `${JSON.stringify(validAccount, null, 2)}\n`);

    const sourceBeforeValid = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeValid = snapshotTreeDigests(recoveryRoot);
    const converted = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_sub_conv',
      convertedAt: '2026-12-28T09:50:00.000Z',
    });

    const expectedSubInstanceId = formatSubscriptionInstanceId('openai-codex', 'work-slot');
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBeforeValid);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeValid);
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

    const candCorePath = join(candRoot, 'server', 'db', 'core.sqlite');
    const candCoreDb = new Database(candCorePath, { readonly: true });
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

    // Apply shipped Core 0015 migration ledger entry on candidate root and prove live manager read
    // against the converted SQLite root without account.json or reading ciphertext bytes.
    const candMigrateDb = new Database(candCorePath);
    try {
      applyNativeScopeMigrations(candMigrateDb, 'core');
    } finally {
      candMigrateDb.close();
    }
    liveDataRoots.push(candRoot);
    const unlockState = createVaultUnlockState({ dataRoot: candRoot });
    await unlockState.unlock({ masterKey });
    try {
      const liveManager = new ProviderSubscriptionAccountManager({
        coreDb: { dataRoot: candRoot },
        vaultBackend: () => unlockState.backend(),
        onReferenceRevoked: async () => {},
      });
      await liveManager.load();
      const listed = await liveManager.listAccounts('openai-codex');
      expect(listed).toEqual([
        expect.objectContaining({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'work-slot',
          displayName: 'Work Codex',
          accountLabel: 'team@example.invalid',
          planLabel: 'Pro',
          status: 'logged_in',
          createdAt: '2026-01-15T10:00:00.000Z',
          updatedAt: '2026-12-20T09:00:00.000Z',
          codexAutoUseWeeklyReset: true,
          codexAutoUseExpiringReset: false,
          codexUseCredits: true,
        }),
      ]);
      expect(
        liveManager.gatewayUnavailableReason({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'work-slot',
        })
      ).toBeNull();
      expect(existsSync(join(candRoot, 'server', 'files', 'provider-subscriptions'))).toBe(false);
    } finally {
      unlockState.lock();
    }

    // 1. Mismatched vaultReferenceId -> refused with source & recovery unchanged.
    writeFileSync(
      accountFile,
      `${JSON.stringify({ ...validAccount, vaultReferenceId: wrongVaultRef }, null, 2)}\n`
    );
    const mismatchBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeMismatch = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-mismatch-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_mismatch',
        convertedAt: '2026-12-28T09:51:00.000Z',
      })
    ).toThrow(/does not match active Vault binding|does not match an active Vault reference/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(mismatchBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeMismatch);

    // 2. Malformed legacy account.json (unknown field) -> refused with source & recovery unchanged.
    writeFileSync(
      accountFile,
      `${JSON.stringify({ ...validAccount, unexpectedField: 'boom' }, null, 2)}\n`
    );
    const malformedBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeMalformed = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-malformed-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_malformed',
        convertedAt: '2026-12-28T09:52:00.000Z',
      })
    ).toThrow(/Invalid or unreadable legacy subscription account\.json/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(malformedBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeMalformed);

    // 3. Missing vault_material metadata row -> refused with source & recovery unchanged.
    writeFileSync(accountFile, `${JSON.stringify(validAccount, null, 2)}\n`);
    const missingMatDb = new Database(corePath);
    missingMatDb.prepare('DELETE FROM vault_material WHERE reference_id = ?').run(vaultRef1);
    missingMatDb.close();
    const missingMatBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeMissingMat = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-missing-mat-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_missing_mat',
        convertedAt: '2026-12-28T09:52:30.000Z',
      })
    ).toThrow(/vault_material|material_version/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(missingMatBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeMissingMat);

    // 4. Unequal current_version vs vault_material.material_version -> refused with source & recovery unchanged.
    const unequalDb = new Database(corePath);
    unequalDb
      .prepare(
        `INSERT INTO vault_material (reference_id, material_version, format_version, nonce, ciphertext, created_at)
         VALUES (?, 1, 1, ?, ?, '2026-01-15T10:00:00.000Z')`
      )
      .run(vaultRef1, Buffer.alloc(12, 1), Buffer.alloc(32, 2));
    unequalDb.close();
    const unequalBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeUnequal = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-unequal-ver-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_unequal_ver',
        convertedAt: '2026-12-28T09:52:45.000Z',
      })
    ).toThrow(/current_version.*material_version|does not match/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(unequalBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeUnequal);

    // 5. Wrong pair (account.json names an active reference bound to a different slot) -> refused unchanged.
    const wrongPairDb = new Database(corePath);
    wrongPairDb.prepare('DELETE FROM vault_material WHERE reference_id = ?').run(vaultRef1);
    wrongPairDb.prepare('DELETE FROM vault_references WHERE reference_id = ?').run(vaultRef1);
    seedSubscriptionVaultRow(wrongPairDb, {
      referenceId: vaultRef1,
      providerId: 'openai-codex',
      slotId: 'other-slot',
      currentVersion: 2,
      materialVersion: 2,
    });
    wrongPairDb.close();
    const wrongPairBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeWrongPair = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-wrong-pair-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_wrong_pair',
        convertedAt: '2026-12-28T09:52:55.000Z',
      })
    ).toThrow(/different subscription pair|does not match active Vault binding/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(wrongPairBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeWrongPair);

    // 6. Duplicate active Vault references for the same pair -> refused with source & recovery unchanged.
    const conflictCoreDb = new Database(corePath);
    conflictCoreDb.prepare('DELETE FROM vault_material WHERE reference_id = ?').run(vaultRef1);
    conflictCoreDb.prepare('DELETE FROM vault_references WHERE reference_id = ?').run(vaultRef1);
    seedSubscriptionVaultRow(conflictCoreDb, {
      referenceId: vaultRef1,
      providerId: 'openai-codex',
      slotId: 'work-slot',
      currentVersion: 2,
      materialVersion: 2,
    });
    seedSubscriptionVaultRow(conflictCoreDb, {
      referenceId: vaultRef2,
      providerId: 'openai-codex',
      slotId: 'work-slot',
      currentVersion: 1,
      materialVersion: 1,
    });
    conflictCoreDb.close();
    const conflictBefore = snapshotTreeDigests(sourceRoot);
    const recoveryBeforeConflict = snapshotTreeDigests(recoveryRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-sub-conflict-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_sub_conflict',
        convertedAt: '2026-12-28T09:53:00.000Z',
      })
    ).toThrow(/Multiple active Vault references/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(conflictBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBeforeConflict);
  });

  it('converts Server and Workspace Supply catalogs with retained/purged payload states, terminal Skill candidates, nullable submitter, and masks while refusing uncertain markers and damaged Skill trees unchanged', () => {
    const sourceRoot = makeDir('s2-supply-src-');
    const recoveryRoot = makeDir('s2-supply-rec-');
    const candRoot = makeDir('s2-supply-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000020');

    const materializeSkill = (catalogRoot: string, entryId: string, body: string) => {
      const stagingDir = makeDir('s2-skill-stage-');
      writeFileSync(join(stagingDir, 'SKILL.md'), body);
      const tree = digestOpenKitTree(stagingDir);
      const hex = tree.digest.slice('sha256:'.length);
      const targetDir = join(catalogRoot, 'skill-snapshots', entryId, hex);
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, 'SKILL.md'), body);
      const inventory = tree.entries.map((entry) => ({
        executable: entry.kind === 2,
        kind: entry.kind === 0 ? ('directory' as const) : ('file' as const),
        path: entry.path,
        sha256:
          entry.kind === 0
            ? null
            : `sha256:${createHash('sha256')
                .update(entry.content ?? Buffer.alloc(0))
                .digest('hex')}`,
        size: entry.kind === 0 ? 0 : (entry.content?.length ?? 0),
      }));
      return { digest: tree.digest, inventory, targetDir };
    };

    // 1. Seed Server catalog (shared MCP + retained Skill + purged Skill).
    const srcServerCatalogRoot = join(sourceRoot, 'server', 'catalog');
    mkdirSync(srcServerCatalogRoot, { recursive: true });
    const srvRetainedSkill = materializeSkill(
      srcServerCatalogRoot,
      'shared-skill',
      '# Shared Skill v2\n'
    );
    const srvPurgedDigest = `sha256:${'a'.repeat(64)}`;
    const srvMcpDeclaration = {
      kind: 'http' as const,
      endpoint: 'https://mcp.example.invalid/shared',
      headers: { 'X-Client': 'openkit' },
    };
    const srvMcpDigest = digestMcpConfig(srvMcpDeclaration, null);
    const srvCatalogDoc = {
      schemaVersion: 1,
      scope: 'server',
      revision: 3,
      skills: {
        entries: [
          {
            id: 'shared-skill',
            displayName: 'Shared Skill',
            description: 'Server-owned skill',
            availability: 'available',
            currentDigest: srvRetainedSkill.digest,
          },
        ],
        versions: [
          {
            entryId: 'shared-skill',
            digest: srvPurgedDigest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'purged',
            createdAt: '2026-12-01T00:00:00.000Z',
            producer: { kind: 'user', id: USR_ALICE_ID },
            inventory: [],
            provenance: {
              baseDigest: null,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: '1.0.0',
          },
          {
            entryId: 'shared-skill',
            digest: srvRetainedSkill.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'retained',
            createdAt: '2026-12-10T00:00:00.000Z',
            producer: { kind: 'user', id: USR_ALICE_ID },
            inventory: srvRetainedSkill.inventory,
            provenance: {
              baseDigest: srvPurgedDigest,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: '2.0.0',
          },
        ],
        pins: [],
        candidates: [],
      },
      mcp: {
        entries: [
          {
            id: 'shared-docs',
            displayName: 'Shared Docs MCP',
            availability: 'available',
            currentVersionDigest: srvMcpDigest,
          },
        ],
        versions: [
          {
            entryId: 'shared-docs',
            digest: srvMcpDigest,
            digestFormat: 'openkit-mcp-config-v1',
            createdAt: '2026-12-05T00:00:00.000Z',
            declaration: srvMcpDeclaration,
            packageRootDigest: null,
            pluginVersionDigest: null,
            provenance: {
              pluginMemberKey: null,
              sourceCommit: null,
              uploadedSourceId: null,
            },
            publisherLabel: null,
          },
        ],
        bindings: [],
        disabledServerIds: [],
      },
      plugins: { entries: [], versions: [], installations: [] },
      lightApps: { entries: [], versions: [], pins: [] },
    };
    writeFileSync(
      join(srcServerCatalogRoot, 'catalog.json'),
      `${JSON.stringify(srvCatalogDoc, null, 2)}\n`
    );

    // 2. Seed Workspace catalog (retained + purged Skill versions, disabled shared MCP mask,
    //    legacy null-submitter proposed candidate, terminal promoted + rejected candidates).
    const srcWsCatalogRoot = join(sourceRoot, 'workspaces', WS_TEAM_ID, 'catalog');
    mkdirSync(srcWsCatalogRoot, { recursive: true });
    const wsRetainedSkill = materializeSkill(
      srcWsCatalogRoot,
      'ws-skill',
      '# Workspace Skill v2\n'
    );
    const wsCandSkill = materializeSkill(srcWsCatalogRoot, 'ws-skill', '# Workspace Skill v3\n');
    const wsPurgedDigest = `sha256:${'c'.repeat(64)}`;
    const candNullSubId = allocateEntityId('cand');
    const candPromotedId = allocateEntityId('cand');
    const candRejectedId = allocateEntityId('cand');
    const wsCatalogDoc = {
      schemaVersion: 1,
      scope: 'workspace',
      revision: 5,
      skills: {
        entries: [
          {
            id: 'ws-skill',
            displayName: 'Workspace Skill',
            description: 'Team skill',
            availability: 'available',
            currentDigest: wsRetainedSkill.digest,
          },
        ],
        versions: [
          {
            entryId: 'ws-skill',
            digest: wsPurgedDigest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'purged',
            createdAt: '2026-12-01T00:00:00.000Z',
            producer: { kind: 'user', id: USR_ALICE_ID },
            inventory: [],
            provenance: {
              baseDigest: null,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: null,
          },
          {
            entryId: 'ws-skill',
            digest: wsRetainedSkill.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'retained',
            createdAt: '2026-12-12T00:00:00.000Z',
            producer: { kind: 'user', id: USR_ALICE_ID },
            inventory: wsRetainedSkill.inventory,
            provenance: {
              baseDigest: wsPurgedDigest,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: null,
          },
          {
            entryId: 'ws-skill',
            digest: wsCandSkill.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'retained',
            createdAt: '2026-12-15T00:00:00.000Z',
            producer: { kind: 'agent', id: 'worker-codex' },
            inventory: wsCandSkill.inventory,
            provenance: {
              baseDigest: wsRetainedSkill.digest,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: null,
          },
        ],
        pins: [{ entryId: 'ws-skill', digest: wsRetainedSkill.digest }],
        candidates: [
          {
            id: candNullSubId,
            entryId: 'ws-skill',
            producer: { kind: 'agent', id: 'worker-codex' },
            submitter: null,
            summary: 'Legacy proposed candidate without submitter',
            createdAt: '2026-12-15T01:00:00.000Z',
            baseDigest: wsRetainedSkill.digest,
            candidateDigest: wsCandSkill.digest,
            disposition: 'proposed',
            decision: null,
            evidenceRefs: ['turn_1', 'item_2'],
          },
          {
            id: candPromotedId,
            entryId: 'ws-skill',
            producer: { kind: 'agent', id: 'worker-codex' },
            submitter: { kind: 'user', id: USR_ALICE_ID },
            summary: 'Already promoted candidate',
            createdAt: '2026-12-11T00:00:00.000Z',
            baseDigest: wsPurgedDigest,
            candidateDigest: wsRetainedSkill.digest,
            disposition: 'promoted',
            decision: {
              actor: { kind: 'user', id: USR_ALICE_ID },
              auditRef: 'aud_promo_1',
              decidedAt: '2026-12-12T00:00:00.000Z',
            },
            evidenceRefs: ['ev_promo_1'],
          },
          {
            id: candRejectedId,
            entryId: 'ws-skill',
            producer: { kind: 'user', id: USR_ALICE_ID },
            submitter: { kind: 'user', id: USR_ALICE_ID },
            summary: 'Already rejected candidate',
            createdAt: '2026-12-09T00:00:00.000Z',
            baseDigest: wsPurgedDigest,
            candidateDigest: wsCandSkill.digest,
            disposition: 'rejected',
            decision: {
              actor: { kind: 'user', id: USR_ALICE_ID },
              auditRef: 'aud_rej_1',
              decidedAt: '2026-12-10T00:00:00.000Z',
            },
            evidenceRefs: [],
          },
        ],
      },
      mcp: {
        entries: [],
        versions: [],
        bindings: [],
        disabledServerIds: ['shared-docs'],
      },
      plugins: { entries: [], versions: [], installations: [] },
      lightApps: { entries: [], versions: [], pins: [] },
    };
    writeFileSync(
      join(srcWsCatalogRoot, 'catalog.json'),
      `${JSON.stringify(wsCatalogDoc, null, 2)}\n`
    );

    const sourceBefore = snapshotTreeDigests(sourceRoot);
    const converted = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_supply_conv',
      convertedAt: '2026-12-28T10:30:00.000Z',
    });

    // Source is byte-identical; both server and workspace catalog.json are retired in candidate.
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBefore);
    expect(converted.convertedServerKinds).toContain('supply.catalog/default');
    expect(converted.retiredObsoleteFiles).toContain('server/catalog/catalog.json');
    expect(converted.retiredObsoleteFiles).toContain(
      `workspaces/${WS_TEAM_ID}/catalog/catalog.json`
    );
    expect(existsSync(join(candRoot, 'server', 'catalog', 'catalog.json'))).toBe(false);
    expect(existsSync(join(candRoot, 'workspaces', WS_TEAM_ID, 'catalog', 'catalog.json'))).toBe(
      false
    );

    // Server SQLite Supply reads back cleanly via S1 readSupplyCatalogDocumentInTx + copied Skill tree passes verification.
    const candCoreDb = new Database(join(candRoot, 'server', 'db', 'core.sqlite'), {
      readonly: true,
    });
    try {
      const serverSupply = readSupplyCatalogDocumentInTx(wrapDb(candCoreDb), { kind: 'server' });
      expect(serverSupply.mcp.entries.map((e) => e.id)).toEqual(['shared-docs']);
      expect(serverSupply.skills.versions.map((v) => [v.digest, v.contentState])).toEqual([
        [srvPurgedDigest, 'purged'],
        [srvRetainedSkill.digest, 'retained'],
      ]);
      const retainedSrvVer = serverSupply.skills.versions.find(
        (v) => v.digest === srvRetainedSkill.digest
      )!;
      expect(
        verifySkillSnapshotAt(join(candRoot, 'server', 'catalog'), retainedSrvVer, true).length
      ).toBeGreaterThan(0);
    } finally {
      candCoreDb.close();
    }

    // Workspace SQLite Supply preserves masks, retained/purged states, terminal candidate decisions,
    // and null submitter (cannot acquire withdrawal rights by inference!).
    const candWsDb = new Database(testSqlRunner.resolveWorkspaceDbPath(candRoot, WS_TEAM_ID));
    try {
      const wsTx = wrapDb(candWsDb);
      const wsSupply = readSupplyCatalogDocumentInTx(wsTx, {
        kind: 'workspace',
        workspaceId: WS_TEAM_ID,
      });
      expect(wsSupply.mcp.disabledServerIds).toEqual(['shared-docs']);
      expect(wsSupply.skills.pins).toEqual([
        { entryId: 'ws-skill', digest: wsRetainedSkill.digest },
      ]);
      expect(wsSupply.skills.versions.map((v) => [v.digest, v.contentState])).toEqual([
        [wsPurgedDigest, 'purged'],
        [wsRetainedSkill.digest, 'retained'],
        [wsCandSkill.digest, 'retained'],
      ]);
      for (const ver of wsSupply.skills.versions) {
        if (ver.contentState === 'retained') {
          expect(
            verifySkillSnapshotAt(join(candRoot, 'workspaces', WS_TEAM_ID, 'catalog'), ver, true)
              .length
          ).toBeGreaterThan(0);
        }
      }
      const byId = new Map(wsSupply.skills.candidates.map((c) => [c.id, c]));
      expect(byId.get(candNullSubId)?.disposition).toBe('proposed');
      expect(byId.get(candNullSubId)?.submitter).toBeNull();
      expect(byId.get(candNullSubId)?.evidenceRefs).toEqual(['turn_1', 'item_2']);
      expect(byId.get(candPromotedId)?.disposition).toBe('promoted');
      expect(byId.get(candPromotedId)?.decision).toEqual({
        actor: { kind: 'user', id: USR_ALICE_ID },
        auditRef: 'aud_promo_1',
        decidedAt: '2026-12-12T00:00:00.000Z',
      });
      expect(byId.get(candRejectedId)?.disposition).toBe('rejected');
      expect(byId.get(candRejectedId)?.decision?.auditRef).toBe('aud_rej_1');

      // Producer cannot withdraw a legacy null-submitter candidate by inference!
      expect(() =>
        withdrawSkillCandidateInTx(wsTx, {
          candidateId: candNullSubId,
          actor: { kind: 'agent', id: 'worker-codex' },
          hasWriteAuthority: true,
          isConfigurationOwner: false,
          decisionAuditRef: 'aud_try_withdraw',
          decidedAt: '2026-12-28T10:31:00.000Z',
        })
      ).toThrow(/submitter|forbidden|withdraw/i);
    } finally {
      candWsDb.close();
    }

    // Negative 1: Uncertain unconfirmed publicationAuditRefs marker refuses conversion unchanged!
    writeFileSync(
      join(srcServerCatalogRoot, 'catalog.json'),
      `${JSON.stringify({ ...srvCatalogDoc, publicationAuditRefs: { 'mcp:shared-docs': allocateEntityId('aud') } }, null, 2)}\n`
    );
    const uncertainBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-supply-uncertain-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_supply_uncertain',
        convertedAt: '2026-12-28T10:32:00.000Z',
      })
    ).toThrow(/publicationAuditRefs|Uncertain or unconfirmed/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(uncertainBefore);

    // Restore valid server catalog, then Negative 2: Damaged retained Skill bytes refuses unchanged!
    writeFileSync(
      join(srcServerCatalogRoot, 'catalog.json'),
      `${JSON.stringify(srvCatalogDoc, null, 2)}\n`
    );
    writeFileSync(join(wsRetainedSkill.targetDir, 'SKILL.md'), '# TAMPERED BYTES\n');
    const damagedBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-supply-damaged-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_supply_damaged',
        convertedAt: '2026-12-28T10:33:00.000Z',
      })
    ).toThrow(/Retained Skill payload tree verification failed/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(damagedBefore);
  });

  it('verifies every active and inactive retained plugin digest before and after copy, preserves valid .tmp payload files, passes supplyCopy.verify, and refuses missing/altered/symlinked trees unchanged', () => {
    const sourceRoot = makeDir('s2-plugin-bytes-src-');
    const recoveryRoot = makeDir('s2-plugin-bytes-rec-');
    const candRoot = makeDir('s2-plugin-bytes-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000021');

    const writePluginTree = (
      catalogRoot: string,
      entryId: string,
      files: Readonly<Record<string, string>>
    ): { readonly digest: string; readonly targetDir: string } => {
      const staging = makeDir(`s2-plugin-tree-${entryId}-`);
      for (const [relPath, body] of Object.entries(files)) {
        const full = join(staging, relPath);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, body, 'utf8');
      }
      const { digest } = digestOpenKitTree(staging);
      const targetDir = join(
        catalogRoot,
        'plugin-snapshots',
        entryId,
        digest.slice('sha256:'.length)
      );
      mkdirSync(targetDir, { recursive: true });
      for (const [relPath, body] of Object.entries(files)) {
        const full = join(targetDir, relPath);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, body, 'utf8');
      }
      return { digest, targetDir };
    };

    const writeSkillWithTmp = (catalogRoot: string, entryId: string) => {
      const staging = makeDir(`s2-skill-tmp-${entryId}-`);
      writeFileSync(
        join(staging, 'SKILL.md'),
        `---\nname: ${entryId}\ndescription: Skill with .tmp asset\n---\n# ${entryId}\n`
      );
      writeFileSync(join(staging, 'notes.tmp'), 'retained skill note with .tmp suffix\n');
      writeFileSync(join(staging, '.tmp-header'), 'retained dot-tmp prefix asset\n');
      const tree = digestOpenKitTree(staging);
      const targetDir = join(
        catalogRoot,
        'skill-snapshots',
        entryId,
        tree.digest.slice('sha256:'.length)
      );
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(join(staging, 'SKILL.md'), join(targetDir, 'SKILL.md'));
      copyFileSync(join(staging, 'notes.tmp'), join(targetDir, 'notes.tmp'));
      copyFileSync(join(staging, '.tmp-header'), join(targetDir, '.tmp-header'));
      const inventory = tree.entries.map((entry) => ({
        executable: entry.kind === 2,
        kind: entry.kind === 0 ? ('directory' as const) : ('file' as const),
        path: entry.path,
        sha256:
          entry.kind === 0
            ? null
            : `sha256:${createHash('sha256')
                .update(entry.content ?? Buffer.alloc(0))
                .digest('hex')}`,
        size: entry.kind === 0 ? 0 : (entry.content?.length ?? 0),
      }));
      return { digest: tree.digest, inventory, targetDir };
    };

    const srcWsCatalogRoot = join(sourceRoot, 'workspaces', WS_TEAM_ID, 'catalog');
    mkdirSync(srcWsCatalogRoot, { recursive: true });
    const skillWithTmp = writeSkillWithTmp(srcWsCatalogRoot, 'tmp-skill');
    const pluginInactiveV1 = writePluginTree(srcWsCatalogRoot, 'pack-alpha', {
      'plugin.json': JSON.stringify({ name: 'pack-alpha', version: '1' }),
      'templates/example.tmp': 'inactive plugin template with .tmp suffix\n',
      '.tmp-manifest': 'dot-tmp prefix payload\n',
    });
    const pluginActiveV2 = writePluginTree(srcWsCatalogRoot, 'pack-alpha', {
      'plugin.json': JSON.stringify({ name: 'pack-alpha', version: '2' }),
      'assets/data.tmp': 'active plugin payload with .tmp suffix\n',
    });

    const wsCatalogDoc = {
      schemaVersion: 1,
      scope: 'workspace',
      revision: 3,
      skills: {
        entries: [
          {
            id: 'tmp-skill',
            displayName: 'Tmp Skill',
            description: 'Skill retaining .tmp payload files',
            availability: 'available',
            currentDigest: skillWithTmp.digest,
          },
        ],
        versions: [
          {
            entryId: 'tmp-skill',
            digest: skillWithTmp.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            contentState: 'retained',
            createdAt: '2026-12-28T10:00:00.000Z',
            producer: { kind: 'user', id: USR_ALICE_ID },
            inventory: skillWithTmp.inventory,
            provenance: {
              baseDigest: null,
              pluginMemberKey: null,
              pluginVersionDigest: null,
              sourceCommit: null,
              sourceSubpath: null,
              uploadedSourceId: null,
            },
            publisherVersion: null,
          },
        ],
        pins: [{ entryId: 'tmp-skill', digest: skillWithTmp.digest }],
        candidates: [],
      },
      mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
      plugins: {
        entries: [
          {
            id: 'pack-alpha',
            displayName: 'Pack Alpha',
            description: 'Plugin with active and inactive retained versions',
            availability: 'available',
          },
        ],
        versions: [
          {
            entryId: 'pack-alpha',
            digest: pluginInactiveV1.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            createdAt: '2026-12-27T10:00:00.000Z',
            members: [],
            provenance: { sourceCommit: null, uploadedSourceId: pluginInactiveV1.digest },
            publisherLabel: 'local',
          },
          {
            entryId: 'pack-alpha',
            digest: pluginActiveV2.digest,
            digestFormat: OPENKIT_TREE_DIGEST_FORMAT,
            createdAt: '2026-12-28T10:00:00.000Z',
            members: [],
            provenance: { sourceCommit: null, uploadedSourceId: pluginActiveV2.digest },
            publisherLabel: 'local',
          },
        ],
        installations: [
          {
            pluginId: 'pack-alpha',
            versionDigest: pluginActiveV2.digest,
            selectedPackageKeys: [],
            memberOverrides: [],
          },
        ],
      },
      lightApps: { entries: [], versions: [], pins: [] },
    };
    writeFileSync(
      join(srcWsCatalogRoot, 'catalog.json'),
      `${JSON.stringify(wsCatalogDoc, null, 2)}\n`
    );

    const sourceBefore = snapshotTreeDigests(sourceRoot);
    convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_plugin_bytes_ok',
      convertedAt: '2026-12-28T12:15:00.000Z',
    });
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceBefore);

    // Exact .tmp payloads survive in both Skill and Plugin trees, and catalog/supply-copy.ts verify passes!
    const candWsRoot = join(candRoot, 'workspaces', WS_TEAM_ID);
    expect(
      readFileSync(
        join(
          candWsRoot,
          'catalog',
          'skill-snapshots',
          'tmp-skill',
          skillWithTmp.digest.slice('sha256:'.length),
          'notes.tmp'
        ),
        'utf8'
      )
    ).toBe('retained skill note with .tmp suffix\n');
    expect(
      readFileSync(
        join(
          candWsRoot,
          'catalog',
          'plugin-snapshots',
          'pack-alpha',
          pluginInactiveV1.digest.slice('sha256:'.length),
          'templates',
          'example.tmp'
        ),
        'utf8'
      )
    ).toBe('inactive plugin template with .tmp suffix\n');
    expect(
      readFileSync(
        join(
          candWsRoot,
          'catalog',
          'plugin-snapshots',
          'pack-alpha',
          pluginInactiveV1.digest.slice('sha256:'.length),
          '.tmp-manifest'
        ),
        'utf8'
      )
    ).toBe('dot-tmp prefix payload\n');

    const candWsDb = new Database(testSqlRunner.resolveWorkspaceDbPath(candRoot, WS_TEAM_ID), {
      readonly: true,
    });
    try {
      const wsTx = wrapDb(candWsDb);
      supplyCopy[0]!.verify(
        new WorkspaceCopy(WS_TEAM_ID, candWsRoot, new Set(), wsTx as never, false)
      );
    } finally {
      candWsDb.close();
    }

    // Negative 1: Altered inactive retained plugin bytes refuse with source & recovery unchanged.
    const recoveryBefore = snapshotTreeDigests(recoveryRoot);
    writeFileSync(
      join(pluginInactiveV1.targetDir, 'templates', 'example.tmp'),
      'TAMPERED INACTIVE PLUGIN BYTES\n'
    );
    const alteredBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-plugin-altered-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_plugin_altered',
        convertedAt: '2026-12-28T12:16:00.000Z',
      })
    ).toThrow(/Retained Plugin payload tree verification failed/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(alteredBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);

    // Negative 2: Missing active plugin tree refuses with source & recovery unchanged.
    writeFileSync(
      join(pluginInactiveV1.targetDir, 'templates', 'example.tmp'),
      'inactive plugin template with .tmp suffix\n'
    );
    rmSync(pluginActiveV2.targetDir, { recursive: true, force: true });
    const missingBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-plugin-missing-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_plugin_missing',
        convertedAt: '2026-12-28T12:17:00.000Z',
      })
    ).toThrow(/Retained Plugin payload tree verification failed/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(missingBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);

    // Negative 3: Symlink inside retained catalog directory refuses with source & recovery unchanged.
    mkdirSync(join(pluginActiveV2.targetDir, 'assets'), { recursive: true });
    writeFileSync(
      join(pluginActiveV2.targetDir, 'plugin.json'),
      JSON.stringify({ name: 'pack-alpha', version: '2' })
    );
    writeFileSync(
      join(pluginActiveV2.targetDir, 'assets', 'data.tmp'),
      'active plugin payload with .tmp suffix\n'
    );
    symlinkSync('/etc/hosts', join(srcWsCatalogRoot, 'escape-link'));
    const symlinkBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-plugin-symlink-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_plugin_symlink',
        convertedAt: '2026-12-28T12:18:00.000Z',
      })
    ).toThrow(/Unsupported retained catalog filesystem entry|symbolic link/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(symlinkBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
  });

  it('converts Workspace names into control_workspaces atomically across active, archived, personal, and pending-deletion Workspaces and refuses missing or blank sources', () => {
    const sourceRoot = makeDir('s2-ws-name-src-');
    const recoveryRoot = makeDir('s2-ws-name-rec-');
    const candRoot = makeDir('s2-ws-name-cand-');
    const deploymentId = 'dep_0195f000-0000-7000-8000-000000000022';
    seedBaselineRoots(sourceRoot, recoveryRoot, deploymentId);

    const wsArchivedId = allocateEntityId('ws');
    const wsPersonalId = allocateEntityId('ws');
    const wsPendingDeleteId = allocateEntityId('ws');
    const wsDeletedId = allocateEntityId('ws');
    const importedFrom = {
      sourceDeploymentId: allocateEntityId('dep'),
      sourceWorkspaceId: allocateEntityId('ws'),
      exportCreatedAt: '2026-11-01T00:00:00.000Z',
      manifestDigest: `sha256:${'d'.repeat(64)}`,
    };

    const extraWorkspaces: Array<{
      readonly id: string;
      readonly kind: 'general' | 'personal';
      readonly name: string;
      readonly staleRowName?: string;
      readonly importedFrom?: typeof importedFrom;
      readonly status: 'active' | 'deleting';
      readonly lifecycleState: 'active' | 'archived';
      readonly deleteAfter: number;
      readonly channels?: 'off';
    }> = [
      {
        id: wsArchivedId,
        kind: 'general',
        name: 'Archived Operations',
        staleRowName: 'Stale Pre-Conversion Name',
        importedFrom,
        status: 'active',
        lifecycleState: 'archived',
        deleteAfter: 0,
        channels: 'off',
      },
      {
        id: wsPersonalId,
        kind: 'personal',
        name: 'Alice Personal Space',
        status: 'active',
        lifecycleState: 'active',
        deleteAfter: 0,
      },
      {
        id: wsPendingDeleteId,
        kind: 'general',
        name: 'Pending Archive Deletion',
        status: 'deleting',
        lifecycleState: 'archived',
        deleteAfter: 1,
      },
    ];

    // Seed core.sqlite workspace_registry including an already-deleted tombstone (no files on disk).
    const coreDb = new Database(join(sourceRoot, 'server', 'db', 'core.sqlite'));
    try {
      coreDb.exec(`
        CREATE TABLE workspace_registry (
          workspace_id TEXT PRIMARY KEY NOT NULL,
          owner_user_id TEXT NOT NULL,
          status TEXT NOT NULL,
          lifecycle_state TEXT NOT NULL,
          active_db_generation INTEGER DEFAULT 1,
          delete_after INTEGER DEFAULT 0 NOT NULL,
          revision INTEGER DEFAULT 1 NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const insertReg = coreDb.prepare(
        `INSERT INTO workspace_registry (
          workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
          delete_after, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, ?, 1, '2026-12-01T00:00:00.000Z', '2026-12-10T00:00:00.000Z')`
      );
      insertReg.run(WS_TEAM_ID, USR_ALICE_ID, 'active', 'active', 0);
      for (const ws of extraWorkspaces) {
        insertReg.run(ws.id, USR_ALICE_ID, ws.status, ws.lifecycleState, ws.deleteAfter);
      }
      insertReg.run(wsDeletedId, USR_ALICE_ID, 'deleted', 'deleted', 1);
    } finally {
      coreDb.close();
    }

    for (const ws of extraWorkspaces) {
      mkdirSync(join(sourceRoot, 'workspaces', ws.id, 'config'), { recursive: true });
      mkdirSync(join(sourceRoot, 'workspaces', ws.id, 'db'), { recursive: true });
      writeFileSync(
        join(sourceRoot, 'workspaces', ws.id, 'config', 'workspace.jsonc'),
        JSON.stringify({
          schemaVersion: 1,
          workspace: {
            name: ws.name,
            ...(ws.channels === 'off' ? { channels: 'off' } : {}),
            agents: [],
            internalRoles: [],
            roots: [],
          },
        })
      );
      seedControlWorkspaceRow(testSqlRunner.resolveWorkspaceDbPath(sourceRoot, ws.id), {
        workspaceId: ws.id,
        kind: ws.kind,
        ...(ws.staleRowName !== undefined ? { name: ws.staleRowName } : {}),
        ...(ws.importedFrom !== undefined ? { importedFrom: ws.importedFrom } : {}),
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      });
    }

    const result = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_ws_names_1',
      convertedAt: '2026-12-28T12:50:00.000Z',
    });

    expect(result.convertedWorkspaceIds).toEqual(
      [WS_TEAM_ID, wsArchivedId, wsPersonalId, wsPendingDeleteId].sort()
    );
    expect(result.convertedWorkspaceIds).not.toContain(wsDeletedId);

    // Every retained Workspace resolves via M1's single-owner reader with zero workspace.jsonc.
    for (const check of [
      {
        id: WS_TEAM_ID,
        name: 'Team WS',
        kind: 'general',
        channels: 'off' as const,
        importedFrom: undefined,
      },
      {
        id: wsArchivedId,
        name: 'Archived Operations',
        kind: 'general',
        channels: 'off' as const,
        importedFrom,
      },
      {
        id: wsPersonalId,
        name: 'Alice Personal Space',
        kind: 'personal',
        channels: undefined,
        importedFrom: undefined,
      },
      {
        id: wsPendingDeleteId,
        name: 'Pending Archive Deletion',
        kind: 'general',
        channels: undefined,
        importedFrom: undefined,
      },
    ]) {
      expect(result.retiredObsoleteFiles).toContain(
        `workspaces/${check.id}/config/workspace.jsonc`
      );
      expect(existsSync(join(candRoot, 'workspaces', check.id, 'config', 'workspace.jsonc'))).toBe(
        false
      );
      const candDb = new Database(testSqlRunner.resolveWorkspaceDbPath(candRoot, check.id), {
        readonly: true,
      });
      try {
        const identity = readWorkspaceIdentityInTx(wrapDb(candDb), check.id);
        expect(identity).not.toBeNull();
        expect(identity?.storageOwner).toBe('s2-sqlite');
        expect(identity?.name).toBe(check.name);
        expect(identity?.channels).toBe(check.channels);
        expect(identity?.record.id).toBe(check.id);
        expect(identity?.record.kind).toBe(check.kind);
        expect(identity?.record.importedFrom).toEqual(check.importedFrom);
      } finally {
        candDb.close();
      }
    }

    const recoveryBefore = snapshotTreeDigests(recoveryRoot);

    // Negative 1: Blank Workspace name in workspace.jsonc refuses with source & recovery unchanged.
    const blankSrc = join(sourceRoot, 'workspaces', wsPersonalId, 'config', 'workspace.jsonc');
    const origPersonalConfig = readFileSync(blankSrc, 'utf8');
    writeFileSync(
      blankSrc,
      JSON.stringify({
        schemaVersion: 1,
        workspace: { name: '   ', agents: [], internalRoles: [], roots: [] },
      })
    );
    const blankBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-ws-name-blank-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_ws_names_blank',
        convertedAt: '2026-12-28T12:51:00.000Z',
      })
    ).toThrow(/invalid config\/workspace\.jsonc|empty workspace name/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(blankBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
    writeFileSync(blankSrc, origPersonalConfig);

    // Negative 2: Missing workspace.jsonc for a retained Workspace refuses with source & recovery unchanged.
    rmSync(blankSrc);
    const missingConfigBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-ws-name-missing-cfg-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_ws_names_missing_cfg',
        convertedAt: '2026-12-28T12:52:00.000Z',
      })
    ).toThrow(/missing config\/workspace\.jsonc/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(missingConfigBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
    writeFileSync(blankSrc, origPersonalConfig);

    // Negative 3: Missing control_workspaces row refuses with source & recovery unchanged.
    const personalDb = new Database(testSqlRunner.resolveWorkspaceDbPath(sourceRoot, wsPersonalId));
    try {
      personalDb.prepare(`DELETE FROM control_workspaces WHERE id = ?`).run(wsPersonalId);
    } finally {
      personalDb.close();
    }
    const missingRowBefore = snapshotTreeDigests(sourceRoot);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot,
        recoveryCopyRoot: recoveryRoot,
        candidateRoot: makeDir('s2-ws-name-missing-row-'),
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_ws_names_missing_row',
        convertedAt: '2026-12-28T12:53:00.000Z',
      })
    ).toThrow(/control_workspaces row is missing or mismatched/i);
    expect(snapshotTreeDigests(sourceRoot)).toEqual(missingRowBefore);
    expect(snapshotTreeDigests(recoveryRoot)).toEqual(recoveryBefore);
  });

  it('validates registry and directory Workspace IDs before path resolution, refuses pre-existing conflicting settings/name without overwriting, and retains matching interrupted candidates (47813dcf)', () => {
    const deploymentId = 'dep_0195f000-0000-7000-8000-000000000023';

    // 1. Invalid Workspace ID in workspace_registry refuses before any candidate Workspace dir is created.
    const regBadSrc = makeDir('s2-4781-regbad-src-');
    const regBadRec = makeDir('s2-4781-regbad-rec-');
    const regBadCand = makeDir('s2-4781-regbad-cand-');
    seedBaselineRoots(regBadSrc, regBadRec, deploymentId);
    const badRegCore = new Database(join(regBadSrc, 'server', 'db', 'core.sqlite'));
    try {
      badRegCore.exec(`
        CREATE TABLE workspace_registry (
          workspace_id TEXT PRIMARY KEY NOT NULL,
          owner_user_id TEXT NOT NULL,
          status TEXT NOT NULL,
          lifecycle_state TEXT NOT NULL,
          active_db_generation INTEGER DEFAULT 1,
          delete_after INTEGER DEFAULT 0 NOT NULL,
          revision INTEGER DEFAULT 1 NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      badRegCore
        .prepare(
          `INSERT INTO workspace_registry (
            workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
            delete_after, revision, created_at, updated_at
          ) VALUES ('ws_../escape', ?, 'active', 'active', 1, 0, 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`
        )
        .run(USR_ALICE_ID);
    } finally {
      badRegCore.close();
    }
    const regSrcBefore = snapshotTreeDigests(regBadSrc);
    const regRecBefore = snapshotTreeDigests(regBadRec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: regBadSrc,
        recoveryCopyRoot: regBadRec,
        candidateRoot: regBadCand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_4781_regbad',
        convertedAt: '2026-12-28T14:10:00.000Z',
      })
    ).toThrow(/invalid Workspace ID/i);
    expect(snapshotTreeDigests(regBadSrc)).toEqual(regSrcBefore);
    expect(snapshotTreeDigests(regBadRec)).toEqual(regRecBefore);
    expect(existsSync(join(regBadCand, 'workspaces'))).toBe(false);

    // 2. Invalid ws_* directory name under workspaces/ refuses before path resolution or candidate writes.
    const dirBadSrc = makeDir('s2-4781-dirbad-src-');
    const dirBadRec = makeDir('s2-4781-dirbad-rec-');
    const dirBadCand = makeDir('s2-4781-dirbad-cand-');
    seedBaselineRoots(dirBadSrc, dirBadRec, deploymentId);
    mkdirSync(join(dirBadSrc, 'workspaces', 'ws_not-a-uuid'), { recursive: true });
    const dirSrcBefore = snapshotTreeDigests(dirBadSrc);
    const dirRecBefore = snapshotTreeDigests(dirBadRec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: dirBadSrc,
        recoveryCopyRoot: dirBadRec,
        candidateRoot: dirBadCand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_4781_dirbad',
        convertedAt: '2026-12-28T14:11:00.000Z',
      })
    ).toThrow(/invalid Workspace ID entry/i);
    expect(snapshotTreeDigests(dirBadSrc)).toEqual(dirSrcBefore);
    expect(snapshotTreeDigests(dirBadRec)).toEqual(dirRecBefore);
    expect(existsSync(join(dirBadCand, 'workspaces'))).toBe(false);

    // 3. Pre-existing conflicting workspace.settings/default head refuses WITHOUT overwriting it.
    const conflictSrc = makeDir('s2-4781-conflict-src-');
    const conflictRec = makeDir('s2-4781-conflict-rec-');
    const conflictCand = makeDir('s2-4781-conflict-cand-');
    seedBaselineRoots(conflictSrc, conflictRec, deploymentId);
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: WS_TEAM_ID,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const candWsConflictDbPath = testSqlRunner.resolveWorkspaceDbPath(conflictCand, WS_TEAM_ID);
    mkdirSync(join(conflictCand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    copyFileSync(
      testSqlRunner.resolveWorkspaceDbPath(conflictSrc, WS_TEAM_ID),
      candWsConflictDbPath
    );
    const conflictingDoc = workspaceSettingsKindDescriptor.parseDocument(
      {
        schemaVersion: 2,
        defaultAgentId: 'different-agent',
        agents: [],
        internalRoles: [],
        roots: [],
      },
      wsKey
    ).document;
    let preExistingRevId = '';
    const prepConflictDb = new Database(candWsConflictDbPath);
    try {
      ensureConfigSpineSchema(wrapDb(prepConflictDb), 'workspace');
      preExistingRevId = initializeConfigRevisionInTx(
        wrapDb(prepConflictDb),
        workspaceSettingsKindDescriptor,
        {
          key: wsKey,
          origin: 'admitted-import',
          document: conflictingDoc,
          auditEventId: 'aud_preexisting',
          publishedAt: '2026-12-27T00:00:00.000Z',
          targetGeneration: deploymentId,
          reason: 'Pre-existing conflicting head',
        }
      ).revisionId;
    } finally {
      prepConflictDb.close();
    }
    const conflictSrcBefore = snapshotTreeDigests(conflictSrc);
    const conflictRecBefore = snapshotTreeDigests(conflictRec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: conflictSrc,
        recoveryCopyRoot: conflictRec,
        candidateRoot: conflictCand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_4781_conflict',
        convertedAt: '2026-12-28T14:12:00.000Z',
      })
    ).toThrow(/pre-existing conflicting workspace\.settings\/default/i);
    expect(snapshotTreeDigests(conflictSrc)).toEqual(conflictSrcBefore);
    expect(snapshotTreeDigests(conflictRec)).toEqual(conflictRecBefore);
    // Pre-existing conflicting head & control_workspaces row remain untouched!
    const verifyConflictDb = new Database(candWsConflictDbPath, { readonly: true });
    try {
      const stillHead = readConfigHeadInTx(
        wrapDb(verifyConflictDb),
        workspaceSettingsKindDescriptor,
        wsKey
      );
      expect(stillHead?.revisionId).toBe(preExistingRevId);
      const rawControl = verifyConflictDb
        .prepare(`SELECT record_json FROM control_workspaces WHERE id = ?`)
        .get(WS_TEAM_ID) as { record_json: string };
      expect(JSON.parse(rawControl.record_json).name).toBeUndefined();
    } finally {
      verifyConflictDb.close();
    }

    // 4. Pre-existing matching settings head with conflicting control_workspaces name refuses WITHOUT overwriting!
    const nameConflictCand = makeDir('s2-4781-nameconflict-cand-');
    const candWsNameConflictDbPath = testSqlRunner.resolveWorkspaceDbPath(
      nameConflictCand,
      WS_TEAM_ID
    );
    mkdirSync(join(nameConflictCand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    copyFileSync(
      testSqlRunner.resolveWorkspaceDbPath(conflictSrc, WS_TEAM_ID),
      candWsNameConflictDbPath
    );
    const matchingSettingsDoc = workspaceSettingsKindDescriptor.parseDocument(
      { schemaVersion: 2, channels: 'off', agents: [], internalRoles: [], roots: [] },
      wsKey
    ).document;
    const prepNameConflictDb = new Database(candWsNameConflictDbPath);
    try {
      ensureConfigSpineSchema(wrapDb(prepNameConflictDb), 'workspace');
      initializeConfigRevisionInTx(wrapDb(prepNameConflictDb), workspaceSettingsKindDescriptor, {
        key: wsKey,
        origin: 'admitted-import',
        document: matchingSettingsDoc,
        auditEventId: 'aud_matching_settings',
        publishedAt: '2026-12-27T00:00:00.000Z',
        targetGeneration: deploymentId,
        reason: 'Interrupted candidate',
      });
      setControlWorkspaceNameForConversionInTx(
        wrapDb(prepNameConflictDb),
        WS_TEAM_ID,
        'Conflicting Existing Name'
      );
    } finally {
      prepNameConflictDb.close();
    }
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: conflictSrc,
        recoveryCopyRoot: conflictRec,
        candidateRoot: nameConflictCand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_4781_nameconflict',
        convertedAt: '2026-12-28T14:13:00.000Z',
      })
    ).toThrow(/conflicting pre-existing control_workspaces name/i);
    const verifyNameConflictDb = new Database(candWsNameConflictDbPath, { readonly: true });
    try {
      const identity = readWorkspaceIdentityInTx(wrapDb(verifyNameConflictDb), WS_TEAM_ID);
      expect(identity?.name).toBe('Conflicting Existing Name');
    } finally {
      verifyNameConflictDb.close();
    }

    // 5. Exact matching interrupted candidate (matching settings digest + admitted-import origin + absent/matching name)
    // resumes cleanly without rewriting the revision!
    const resumeCand = makeDir('s2-4781-resume-cand-');
    const candWsResumeDbPath = testSqlRunner.resolveWorkspaceDbPath(resumeCand, WS_TEAM_ID);
    mkdirSync(join(resumeCand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    copyFileSync(testSqlRunner.resolveWorkspaceDbPath(conflictSrc, WS_TEAM_ID), candWsResumeDbPath);
    let interruptedRevId = '';
    const prepResumeDb = new Database(candWsResumeDbPath);
    try {
      ensureConfigSpineSchema(wrapDb(prepResumeDb), 'workspace');
      interruptedRevId = initializeConfigRevisionInTx(
        wrapDb(prepResumeDb),
        workspaceSettingsKindDescriptor,
        {
          key: wsKey,
          origin: 'admitted-import',
          document: matchingSettingsDoc,
          auditEventId: 'aud_interrupted_prior',
          publishedAt: '2026-12-27T00:00:00.000Z',
          targetGeneration: deploymentId,
          reason: 'Interrupted prior candidate',
        }
      ).revisionId;
    } finally {
      prepResumeDb.close();
    }
    const resumed = convertA1DataRootInStaging({
      sourceRoot: conflictSrc,
      recoveryCopyRoot: conflictRec,
      candidateRoot: resumeCand,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_4781_resume',
      convertedAt: '2026-12-28T14:14:00.000Z',
    });
    expect(resumed.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);
    const verifyResumeDb = new Database(candWsResumeDbPath, { readonly: true });
    try {
      const identity = readWorkspaceIdentityInTx(wrapDb(verifyResumeDb), WS_TEAM_ID);
      expect(identity?.storageOwner).toBe('s2-sqlite');
      expect(identity?.name).toBe('Team WS');
      expect(identity?.settingsHead?.revisionId).toBe(interruptedRevId);
    } finally {
      verifyResumeDb.close();
    }
  });

  it('refuses a pre-existing conflicting control_workspaces name without a workspace.settings/default head or revision while admitting a genuinely unnamed row (98734db0)', () => {
    const deploymentId = 'dep_0195f000-0000-7000-8000-000000000024';
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: WS_TEAM_ID,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };

    // Comparison control: genuinely unnamed candidate row with no settings head or revision succeeds.
    const unnamedSrc = makeDir('s1-98734db0-unnamed-src-');
    const unnamedRec = makeDir('s1-98734db0-unnamed-rec-');
    const unnamedCand = makeDir('s1-98734db0-unnamed-cand-');
    seedBaselineRoots(unnamedSrc, unnamedRec, deploymentId);
    const unnamedCandWsDb = testSqlRunner.resolveWorkspaceDbPath(unnamedCand, WS_TEAM_ID);
    mkdirSync(join(unnamedCand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    copyFileSync(testSqlRunner.resolveWorkspaceDbPath(unnamedSrc, WS_TEAM_ID), unnamedCandWsDb);

    const checkUnnamedBefore = new Database(unnamedCandWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(checkUnnamedBefore), 'workspace');
      expect(
        readConfigHeadInTx(wrapDb(checkUnnamedBefore), workspaceSettingsKindDescriptor, wsKey)
      ).toBeNull();
      const revCount = (
        checkUnnamedBefore
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
          )
          .get(WS_TEAM_ID) as { readonly count: number }
      ).count;
      expect(revCount).toBe(0);
      const rawBefore = checkUnnamedBefore
        .prepare(`SELECT record_json FROM control_workspaces WHERE id = ?`)
        .get(WS_TEAM_ID) as { readonly record_json: string };
      expect(JSON.parse(rawBefore.record_json).name).toBeUndefined();
    } finally {
      checkUnnamedBefore.close();
    }

    const unnamedSrcBefore = snapshotTreeDigests(unnamedSrc);
    const unnamedRecBefore = snapshotTreeDigests(unnamedRec);
    const unnamedResult = convertA1DataRootInStaging({
      sourceRoot: unnamedSrc,
      recoveryCopyRoot: unnamedRec,
      candidateRoot: unnamedCand,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_98734db0_unnamed',
      convertedAt: '2026-12-28T14:18:00.000Z',
    });
    expect(unnamedResult.convertedWorkspaceIds).toEqual([WS_TEAM_ID]);
    expect(snapshotTreeDigests(unnamedSrc)).toEqual(unnamedSrcBefore);
    expect(snapshotTreeDigests(unnamedRec)).toEqual(unnamedRecBefore);
    const checkUnnamedAfter = new Database(unnamedCandWsDb, { readonly: true });
    try {
      const identity = readWorkspaceIdentityInTx(wrapDb(checkUnnamedAfter), WS_TEAM_ID);
      expect(identity?.storageOwner).toBe('s2-sqlite');
      expect(identity?.name).toBe('Team WS');
      const unnamedHead = readConfigHeadInTx(
        wrapDb(checkUnnamedAfter),
        workspaceSettingsKindDescriptor,
        wsKey
      );
      expect(unnamedHead?.origin).toBe('admitted-import');
      const revCount = (
        checkUnnamedAfter
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
          )
          .get(WS_TEAM_ID) as { readonly count: number }
      ).count;
      expect(revCount).toBe(1);
    } finally {
      checkUnnamedAfter.close();
    }

    // Premise probe: valid stopped candidate with a conflicting pre-existing control_workspaces
    // name and NO workspace.settings/default head or revision row.
    const conflictSrc = makeDir('s1-98734db0-conflict-src-');
    const conflictRec = makeDir('s1-98734db0-conflict-rec-');
    const conflictCand = makeDir('s1-98734db0-conflict-cand-');
    seedBaselineRoots(conflictSrc, conflictRec, deploymentId);
    const conflictCandWsDb = testSqlRunner.resolveWorkspaceDbPath(conflictCand, WS_TEAM_ID);
    mkdirSync(join(conflictCand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
    copyFileSync(testSqlRunner.resolveWorkspaceDbPath(conflictSrc, WS_TEAM_ID), conflictCandWsDb);

    const prepDb = new Database(conflictCandWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(prepDb), 'workspace');
      setControlWorkspaceNameForConversionInTx(
        wrapDb(prepDb),
        WS_TEAM_ID,
        'Conflicting Existing Name'
      );
      // Prove starting state: conflicting name present, zero workspace.settings head or revisions.
      expect(readConfigHeadInTx(wrapDb(prepDb), workspaceSettingsKindDescriptor, wsKey)).toBeNull();
      const startingRevCount = (
        prepDb
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
          )
          .get(WS_TEAM_ID) as { readonly count: number }
      ).count;
      expect(startingRevCount).toBe(0);
      const startingControl = prepDb
        .prepare(`SELECT record_json FROM control_workspaces WHERE id = ?`)
        .get(WS_TEAM_ID) as { readonly record_json: string };
      expect(JSON.parse(startingControl.record_json).name).toBe('Conflicting Existing Name');
    } finally {
      prepDb.close();
    }

    const srcBefore = snapshotTreeDigests(conflictSrc);
    const recBefore = snapshotTreeDigests(conflictRec);

    let thrownError: unknown = null;
    let returnedWorkspaceIds: readonly string[] | null = null;
    try {
      const outcome = convertA1DataRootInStaging({
        sourceRoot: conflictSrc,
        recoveryCopyRoot: conflictRec,
        candidateRoot: conflictCand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_98734db0_conflict',
        convertedAt: '2026-12-28T14:19:00.000Z',
      });
      returnedWorkspaceIds = outcome.convertedWorkspaceIds;
    } catch (error) {
      thrownError = error;
    }

    let settingsHeadAfter: ReturnType<typeof readConfigHeadInTx> = null;
    let settingsRevCountAfter = -1;
    let controlNameAfter: unknown;
    const inspectAfter = new Database(conflictCandWsDb, { readonly: true });
    try {
      settingsHeadAfter = readConfigHeadInTx(
        wrapDb(inspectAfter),
        workspaceSettingsKindDescriptor,
        wsKey
      );
      settingsRevCountAfter = (
        inspectAfter
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
          )
          .get(WS_TEAM_ID) as { readonly count: number }
      ).count;
      const rawAfter = inspectAfter
        .prepare(`SELECT record_json FROM control_workspaces WHERE id = ?`)
        .get(WS_TEAM_ID) as { readonly record_json: string };
      controlNameAfter = JSON.parse(rawAfter.record_json).name;
    } finally {
      inspectAfter.close();
    }

    const srcAfter = snapshotTreeDigests(conflictSrc);
    const recAfter = snapshotTreeDigests(conflictRec);
    const errRecord = thrownError as {
      readonly name?: string;
      readonly code?: string;
      readonly status?: number;
    } | null;

    // Record all resulting facts before any failing assertion (P-15 / 98734db0).
    console.info(
      'PREMISE_98734DB0_OBSERVATION',
      JSON.stringify({
        thrown: thrownError !== null,
        errorName: errRecord?.name ?? null,
        errorCode: errRecord?.code ?? null,
        errorStatus: errRecord?.status ?? null,
        returnedWorkspaceCount: returnedWorkspaceIds?.length ?? null,
        settingsHeadCreated: settingsHeadAfter !== null,
        settingsHeadOrigin: settingsHeadAfter?.origin ?? null,
        settingsRevCountAfter,
        controlNameBefore: 'Conflicting Existing Name',
        controlNameAfter,
        sourceUnchanged: JSON.stringify(srcAfter) === JSON.stringify(srcBefore),
        recoveryUnchanged: JSON.stringify(recAfter) === JSON.stringify(recBefore),
      })
    );

    expect(thrownError).toMatchObject({ code: 'recovery_required', status: 409 });
    expect(settingsHeadAfter).toBeNull();
    expect(settingsRevCountAfter).toBe(0);
    expect(controlNameAfter).toBe('Conflicting Existing Name');
    expect(srcAfter).toEqual(srcBefore);
    expect(recAfter).toEqual(recBefore);
  });

  it('refuses surviving conflicting workspace.settings history and mismatched initializer generation while keeping matched sole initial import resumable (e44f618c)', () => {
    const deploymentId = 'dep_0195f000-0000-7000-8000-000000000025';
    const otherDeploymentId = 'dep_0195f000-0000-7000-8000-000000000026';
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: WS_TEAM_ID,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const matchingSettingsDoc = workspaceSettingsKindDescriptor.parseDocument(
      { schemaVersion: 2, channels: 'off', agents: [], internalRoles: [], roots: [] },
      wsKey
    ).document;
    const conflictingSettingsDoc = workspaceSettingsKindDescriptor.parseDocument(
      {
        schemaVersion: 2,
        defaultAgentId: 'other-agent',
        agents: [],
        internalRoles: [],
        roots: [],
      },
      wsKey
    ).document;
    const matchingDigest =
      workspaceSettingsKindDescriptor.computeDocumentDigest(matchingSettingsDoc);
    const conflictingDigest =
      workspaceSettingsKindDescriptor.computeDocumentDigest(conflictingSettingsDoc);

    const prepareCandidate = (label: string) => {
      const src = makeDir(`s1-e44f-${label}-src-`);
      const rec = makeDir(`s1-e44f-${label}-rec-`);
      const cand = makeDir(`s1-e44f-${label}-cand-`);
      seedBaselineRoots(src, rec, deploymentId);
      const candWsDb = testSqlRunner.resolveWorkspaceDbPath(cand, WS_TEAM_ID);
      mkdirSync(join(cand, 'workspaces', WS_TEAM_ID, 'db'), { recursive: true });
      copyFileSync(testSqlRunner.resolveWorkspaceDbPath(src, WS_TEAM_ID), candWsDb);
      return { src, rec, cand, candWsDb };
    };

    const countSettingsRevisions = (db: Database.Database): number =>
      (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM config_revisions
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
          )
          .get(WS_TEAM_ID) as { readonly count: number }
      ).count;

    // 1. Owner multi-revision publication history (initialize -> conflicting publish -> publish back to matching digest)
    //    must be refused because history has >1 revision and non-initial head.
    const pubCase = prepareCandidate('pub-history');
    let pubHeadId = '';
    const pubPrep = new Database(pubCase.candWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(pubPrep), 'workspace');
      const rev1 = initializeConfigRevisionInTx(wrapDb(pubPrep), workspaceSettingsKindDescriptor, {
        key: wsKey,
        origin: 'admitted-import',
        document: matchingSettingsDoc,
        auditEventId: 'aud_e44f_pub_init',
        publishedAt: '2026-12-27T00:00:00.000Z',
        targetGeneration: deploymentId,
        reason: 'Initial import',
      });
      const rev2 = publishConfigRevisionInTx(wrapDb(pubPrep), workspaceSettingsKindDescriptor, {
        key: wsKey,
        expectedRevisionId: rev1.revisionId,
        document: conflictingSettingsDoc,
        proposer: { kind: 'user', id: USR_ALICE_ID },
        reason: 'Conflicting live publication',
        decisionId: 'pd_e44f_1',
        auditEventId: 'aud_e44f_pub_2',
        publishedAt: '2026-12-27T01:00:00.000Z',
        targetGeneration: deploymentId,
        requestKey: 'req-e44f-1',
        inputHash: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      }).revision;
      pubHeadId = publishConfigRevisionInTx(wrapDb(pubPrep), workspaceSettingsKindDescriptor, {
        key: wsKey,
        expectedRevisionId: rev2.revisionId,
        document: matchingSettingsDoc,
        proposer: { kind: 'user', id: USR_ALICE_ID },
        reason: 'Revert back to matching body',
        decisionId: 'pd_e44f_2',
        auditEventId: 'aud_e44f_pub_3',
        publishedAt: '2026-12-27T02:00:00.000Z',
        targetGeneration: deploymentId,
        requestKey: 'req-e44f-2',
        inputHash: 'sha256:2222222222222222222222222222222222222222222222222222222222222222',
      }).revision.revisionId;
    } finally {
      pubPrep.close();
    }
    const pubSrcBefore = snapshotTreeDigests(pubCase.src);
    const pubRecBefore = snapshotTreeDigests(pubCase.rec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: pubCase.src,
        recoveryCopyRoot: pubCase.rec,
        candidateRoot: pubCase.cand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_e44f_pub_conv',
        convertedAt: '2026-12-28T14:27:00.000Z',
      })
    ).toThrow(/pre-existing conflicting workspace\.settings\/default/i);
    expect(snapshotTreeDigests(pubCase.src)).toEqual(pubSrcBefore);
    expect(snapshotTreeDigests(pubCase.rec)).toEqual(pubRecBefore);
    const pubVerify = new Database(pubCase.candWsDb, { readonly: true });
    try {
      expect(
        readConfigHeadInTx(wrapDb(pubVerify), workspaceSettingsKindDescriptor, wsKey)?.revisionId
      ).toBe(pubHeadId);
      expect(countSettingsRevisions(pubVerify)).toBe(3);
      const rawControl = pubVerify
        .prepare(`SELECT record_json FROM control_workspaces WHERE id = ?`)
        .get(WS_TEAM_ID) as { readonly record_json: string };
      expect(JSON.parse(rawControl.record_json).name).toBeUndefined();
    } finally {
      pubVerify.close();
    }

    // 2. Matching selected initial admitted-import head PLUS an extra unselected conflicting child
    //    revision (valid under Workspace 0014 DDL) must be refused because revCount !== 1.
    const orphanChildCase = prepareCandidate('unselected-child');
    let orphanHeadId = '';
    const orphanPrep = new Database(orphanChildCase.candWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(orphanPrep), 'workspace');
      const rev1 = initializeConfigRevisionInTx(
        wrapDb(orphanPrep),
        workspaceSettingsKindDescriptor,
        {
          key: wsKey,
          origin: 'admitted-import',
          document: matchingSettingsDoc,
          auditEventId: 'aud_e44f_orphan_1',
          publishedAt: '2026-12-27T00:00:00.000Z',
          targetGeneration: deploymentId,
          reason: 'Initial import',
        }
      );
      orphanHeadId = rev1.revisionId;
      const childRevId = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      orphanPrep
        .prepare(
          `INSERT INTO config_revisions (
             scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
             document_digest, document_version, schema_version, origin,
             proposer_kind, proposer_id, proposer_responsible_user_id, reason,
             decision_id, audit_event_id, published_at, target_generation,
             request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
             removed, extensions_json
           ) VALUES ('workspace', ?, 'workspace.settings', 'default', ?, ?, ?, ?, 1, 'publication',
             NULL, NULL, NULL, 'Unselected conflicting child', NULL, 'aud_e44f_orphan_2',
             '2026-12-27T01:00:00.000Z', ?, NULL, NULL, NULL, NULL, 0, NULL)`
        )
        .run(
          WS_TEAM_ID,
          childRevId,
          rev1.revisionId,
          conflictingDigest,
          workspaceSettingsKindDescriptor.documentVersion,
          deploymentId
        );
    } finally {
      orphanPrep.close();
    }
    const orphanSrcBefore = snapshotTreeDigests(orphanChildCase.src);
    const orphanRecBefore = snapshotTreeDigests(orphanChildCase.rec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: orphanChildCase.src,
        recoveryCopyRoot: orphanChildCase.rec,
        candidateRoot: orphanChildCase.cand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_e44f_orphan_conv',
        convertedAt: '2026-12-28T14:28:00.000Z',
      })
    ).toThrow(/pre-existing conflicting workspace\.settings\/default/i);
    expect(snapshotTreeDigests(orphanChildCase.src)).toEqual(orphanSrcBefore);
    expect(snapshotTreeDigests(orphanChildCase.rec)).toEqual(orphanRecBefore);
    const orphanVerify = new Database(orphanChildCase.candWsDb, { readonly: true });
    try {
      expect(
        readConfigHeadInTx(wrapDb(orphanVerify), workspaceSettingsKindDescriptor, wsKey)?.revisionId
      ).toBe(orphanHeadId);
      expect(countSettingsRevisions(orphanVerify)).toBe(2);
    } finally {
      orphanVerify.close();
    }

    // 3. Multi-revision chain ending in origin='admitted-import' with matching digest and non-null
    //    predecessor (valid under Workspace 0014 DDL) must be refused.
    const chainCase = prepareCandidate('non-null-pred');
    let chainHeadId = '';
    const chainPrep = new Database(chainCase.candWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(chainPrep), 'workspace');
      const rev1 = initializeConfigRevisionInTx(
        wrapDb(chainPrep),
        workspaceSettingsKindDescriptor,
        {
          key: wsKey,
          origin: 'admitted-import',
          document: conflictingSettingsDoc,
          auditEventId: 'aud_e44f_chain_1',
          publishedAt: '2026-12-27T00:00:00.000Z',
          targetGeneration: deploymentId,
          reason: 'Conflicting initial import',
        }
      );
      chainHeadId = deriveConfigInitialRevisionId({
        key: wsKey,
        origin: 'admitted-import',
        targetGeneration: deploymentId,
        documentVersion: workspaceSettingsKindDescriptor.documentVersion,
        documentDigest: matchingDigest,
        auditEventId: 'aud_e44f_chain_2',
      });
      chainPrep
        .prepare(
          `INSERT INTO config_revisions (
             scope_kind, owner_id, kind, instance_id, revision_id, predecessor_id,
             document_digest, document_version, schema_version, origin,
             proposer_kind, proposer_id, proposer_responsible_user_id, reason,
             decision_id, audit_event_id, published_at, target_generation,
             request_key, input_hash, approved_candidate_id, rollback_source_revision_id,
             removed, extensions_json
           ) VALUES ('workspace', ?, 'workspace.settings', 'default', ?, ?, ?, ?, 1, 'admitted-import',
             NULL, NULL, NULL, 'Non-initial admitted-import', NULL, 'aud_e44f_chain_2',
             '2026-12-27T01:00:00.000Z', ?, NULL, NULL, NULL, NULL, 0, NULL)`
        )
        .run(
          WS_TEAM_ID,
          chainHeadId,
          rev1.revisionId,
          matchingDigest,
          workspaceSettingsKindDescriptor.documentVersion,
          deploymentId
        );
      workspaceSettingsKindDescriptor.writeBodyInTx(
        wrapDb(chainPrep),
        wsKey,
        chainHeadId,
        matchingSettingsDoc
      );
      chainPrep
        .prepare(
          `UPDATE config_heads SET revision_id = ?
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
        )
        .run(chainHeadId, WS_TEAM_ID);
    } finally {
      chainPrep.close();
    }
    const chainSrcBefore = snapshotTreeDigests(chainCase.src);
    const chainRecBefore = snapshotTreeDigests(chainCase.rec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: chainCase.src,
        recoveryCopyRoot: chainCase.rec,
        candidateRoot: chainCase.cand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_e44f_chain_conv',
        convertedAt: '2026-12-28T14:29:00.000Z',
      })
    ).toThrow(/pre-existing conflicting workspace\.settings\/default/i);
    expect(snapshotTreeDigests(chainCase.src)).toEqual(chainSrcBefore);
    expect(snapshotTreeDigests(chainCase.rec)).toEqual(chainRecBefore);
    const chainVerify = new Database(chainCase.candWsDb, { readonly: true });
    try {
      expect(
        readConfigHeadInTx(wrapDb(chainVerify), workspaceSettingsKindDescriptor, wsKey)?.revisionId
      ).toBe(chainHeadId);
      expect(countSettingsRevisions(chainVerify)).toBe(2);
    } finally {
      chainVerify.close();
    }

    // 4. Sole initial admitted-import head initialized with a different targetGeneration must be refused.
    const wrongGenCase = prepareCandidate('wrong-gen');
    let wrongGenHeadId = '';
    const wrongGenPrep = new Database(wrongGenCase.candWsDb);
    try {
      ensureConfigSpineSchema(wrapDb(wrongGenPrep), 'workspace');
      wrongGenHeadId = initializeConfigRevisionInTx(
        wrapDb(wrongGenPrep),
        workspaceSettingsKindDescriptor,
        {
          key: wsKey,
          origin: 'admitted-import',
          document: matchingSettingsDoc,
          auditEventId: 'aud_e44f_wronggen',
          publishedAt: '2026-12-27T00:00:00.000Z',
          targetGeneration: otherDeploymentId,
          reason: 'Wrong generation import',
        }
      ).revisionId;
    } finally {
      wrongGenPrep.close();
    }
    const wrongGenSrcBefore = snapshotTreeDigests(wrongGenCase.src);
    const wrongGenRecBefore = snapshotTreeDigests(wrongGenCase.rec);
    expect(() =>
      convertA1DataRootInStaging({
        sourceRoot: wrongGenCase.src,
        recoveryCopyRoot: wrongGenCase.rec,
        candidateRoot: wrongGenCase.cand,
        sqlRunner: testSqlRunner,
        conversionAuditEventId: 'aud_e44f_wronggen_conv',
        convertedAt: '2026-12-28T14:30:00.000Z',
      })
    ).toThrow(/pre-existing conflicting workspace\.settings\/default/i);
    expect(snapshotTreeDigests(wrongGenCase.src)).toEqual(wrongGenSrcBefore);
    expect(snapshotTreeDigests(wrongGenCase.rec)).toEqual(wrongGenRecBefore);
    const wrongGenVerify = new Database(wrongGenCase.candWsDb, { readonly: true });
    try {
      expect(
        readConfigHeadInTx(wrapDb(wrongGenVerify), workspaceSettingsKindDescriptor, wsKey)
          ?.revisionId
      ).toBe(wrongGenHeadId);
      expect(countSettingsRevisions(wrongGenVerify)).toBe(1);
    } finally {
      wrongGenVerify.close();
    }
  });

  it('converts marked legacy Agent connector selections faithfully, ignores unmarked legacy connectors, and refuses malformed marked input or profile overrides without touching source', () => {
    const marker = 'openkit.agent-connectors.v1';
    const baseLegacyAgent = (id: string, extra: Record<string, unknown> = {}) => ({
      schemaVersion: 1,
      id,
      displayName: `Agent ${id}`,
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
      runtime: {
        adapter: 'codex',
        kind: 'container',
        binaries: [{ id: 'codex', path: '/usr/local/bin/codex' }],
        image: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'img:1' },
      },
      ...extra,
    });

    const sourceRoot = makeDir('s2-conn-src-');
    const recoveryRoot = makeDir('s2-conn-rec-');
    const candRoot = makeDir('s2-conn-cand-');
    seedBaselineRoots(sourceRoot, recoveryRoot, 'dep_0195f000-0000-7000-8000-000000000071');

    // 1. Marked ordered selection, marked empty selection, and unmarked legacy ignored connectors.
    writeFileSync(
      join(sourceRoot, 'config', 'agents', 'marked-ordered.agent.jsonc'),
      JSON.stringify(
        baseLegacyAgent('marked-ordered', {
          requiredFeatures: [marker],
          connectors: ['issues', 'orders'],
          mcp: [{ id: 'orders' }],
        })
      )
    );
    writeFileSync(
      join(sourceRoot, 'config', 'agents', 'marked-empty.agent.jsonc'),
      JSON.stringify(
        baseLegacyAgent('marked-empty', {
          requiredFeatures: [marker],
          connectors: [],
        })
      )
    );
    writeFileSync(
      join(sourceRoot, 'config', 'agents', 'unmarked-ignored.agent.jsonc'),
      JSON.stringify(
        baseLegacyAgent('unmarked-ignored', {
          connectors: ['orders'],
        })
      )
    );

    const sourceDigestsBefore = snapshotTreeDigests(sourceRoot);
    const converted = convertA1DataRootInStaging({
      sourceRoot,
      recoveryCopyRoot: recoveryRoot,
      candidateRoot: candRoot,
      sqlRunner: testSqlRunner,
      conversionAuditEventId: 'aud_conn_conv',
      convertedAt: '2026-12-28T18:45:00.000Z',
    });
    expect(converted.convertedServerKinds).toEqual(
      expect.arrayContaining([
        'agent/marked-ordered',
        'agent/marked-empty',
        'agent/unmarked-ignored',
      ])
    );
    expect(snapshotTreeDigests(sourceRoot)).toEqual(sourceDigestsBefore);

    const coreDb = new Database(join(candRoot, 'server', 'db', 'core.sqlite'), { readonly: true });
    try {
      const readAgent = (id: string) =>
        readConfigHeadInTx(wrapDb(coreDb), agentKindDescriptor, {
          scopeKind: 'server',
          ownerId: 'server',
          kind: 'agent',
          instanceId: id,
        })?.document;

      const ordered = readAgent('marked-ordered');
      expect(ordered?.requiredFeatures).toEqual([marker]);
      expect(ordered?.connectors).toEqual(['issues', 'orders']);
      expect(ordered?.mcp).toEqual([{ id: 'orders' }]);

      const empty = readAgent('marked-empty');
      expect(empty?.requiredFeatures).toEqual([marker]);
      expect(empty?.connectors).toEqual([]);

      const unmarked = readAgent('unmarked-ignored');
      expect(unmarked?.requiredFeatures).toBeUndefined();
      expect(unmarked?.connectors).toBeUndefined();
    } finally {
      coreDb.close();
    }

    // 2. Malformed marked input (missing connectors, duplicates) and profile override refuse unchanged.
    for (const [label, extra] of [
      ['missing', { requiredFeatures: [marker] }],
      ['duplicate', { requiredFeatures: [marker], connectors: ['orders', 'orders'] }],
      [
        'profile-override',
        {
          requiredFeatures: [marker],
          connectors: ['orders'],
          profiles: [{ id: 'p1', connectors: ['issues'] }],
        },
      ],
    ] as const) {
      const badSrc = makeDir(`s2-conn-bad-${label}-src-`);
      const badRec = makeDir(`s2-conn-bad-${label}-rec-`);
      const badCand = makeDir(`s2-conn-bad-${label}-cand-`);
      seedBaselineRoots(badSrc, badRec, 'dep_0195f000-0000-7000-8000-000000000072');
      writeFileSync(
        join(badSrc, 'config', 'agents', `bad-${label}.agent.jsonc`),
        JSON.stringify(baseLegacyAgent(`bad-${label}`, extra))
      );
      const badBefore = snapshotTreeDigests(badSrc);
      expect(() =>
        convertA1DataRootInStaging({
          sourceRoot: badSrc,
          recoveryCopyRoot: badRec,
          candidateRoot: badCand,
          sqlRunner: testSqlRunner,
          conversionAuditEventId: `aud_conn_bad_${label}`,
          convertedAt: '2026-12-28T18:46:00.000Z',
        })
      ).toThrow();
      expect(snapshotTreeDigests(badSrc)).toEqual(badBefore);
    }
  });
});
