// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireDataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { listUsageRecordsOffMain } from '../capability/gateway-storage.js';
import { recordUsage, startCapabilityCall } from '../capability/usage-ledger.js';
import { BootConfigError } from '../config/mode.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { ensureLayout } from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  assertCurrentCoreSchema,
  assertCurrentServerOwnerSchema,
  assertNativeBaseline,
  assertSupportedNativeLedger,
  hasPendingScopedMigrations,
  readCoreJournal,
  readServerOwnerJournal,
  ServerOwnerAdmissionError,
} from './migrate.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DRIZZLE_ROOT = resolve(HERE, '..', '..', 'drizzle');

type JournalScope =
  | 'core'
  | 'user'
  | 'workspace'
  | 'app'
  | 'services/server-knowledge'
  | 'extensions/nanohost';

const ALL_SIX_JOURNALS: readonly JournalScope[] = [
  'core',
  'user',
  'workspace',
  'app',
  'services/server-knowledge',
  'extensions/nanohost',
];

const tempDirs: string[] = [];
const fixtures: StorageFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()?.close();
  }
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(path: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

function readShippedJournal(scope: JournalScope): {
  readonly version: string;
  readonly dialect: string;
  readonly entries: {
    readonly idx: number;
    readonly version: string;
    readonly when: number;
    readonly tag: string;
    readonly breakpoints: boolean;
  }[];
} {
  return JSON.parse(readFileSync(join(DRIZZLE_ROOT, scope, 'meta', '_journal.json'), 'utf8'));
}

function createBaselineOnlyJournalCopy(scope: JournalScope): string {
  const shippedFolder = join(DRIZZLE_ROOT, scope);
  const journal = readShippedJournal(scope);
  const baseline = journal.entries[0]!;
  const copyDir = makeTempDir(`openkit-m1-base-${scope.replaceAll('/', '-')}-`);
  mkdirSync(join(copyDir, 'meta'), { recursive: true });
  writeFileSync(
    join(copyDir, 'meta', '_journal.json'),
    `${JSON.stringify({ ...journal, entries: [baseline] }, null, 2)}\n`,
    'utf8'
  );
  copyFileSync(join(shippedFolder, `${baseline.tag}.sql`), join(copyDir, `${baseline.tag}.sql`));
  return copyDir;
}

function createExtendedJournalCopy(
  scope: JournalScope,
  extraTag: string,
  extraSql: string
): string {
  const shippedFolder = join(DRIZZLE_ROOT, scope);
  const copyDir = makeTempDir(`openkit-m1-ext-${scope.replaceAll('/', '-')}-`);
  cpSync(shippedFolder, copyDir, { recursive: true });
  const journal = readShippedJournal(scope);
  const last = journal.entries.at(-1)!;
  const extended = {
    ...journal,
    entries: [
      ...journal.entries,
      {
        idx: last.idx + 1,
        version: last.version,
        when: last.when + 1000,
        tag: extraTag,
        breakpoints: true,
      },
    ],
  };
  writeFileSync(
    join(copyDir, 'meta', '_journal.json'),
    `${JSON.stringify(extended, null, 2)}\n`,
    'utf8'
  );
  writeFileSync(join(copyDir, `${extraTag}.sql`), extraSql, 'utf8');
  return copyDir;
}

function populateBaselineScope(db: Database.Database, scope: JournalScope, seedId: string): void {
  const now = '2026-12-27T12:00:00.000Z';
  const expiresAt = '2027-01-27T12:00:00.000Z';
  if (scope === 'core') {
    db.prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
       VALUES (?, 'Seed User', 'seed@example.test', 1, 'human', 'active', 1798200000000, 1798200000000)`
    ).run(seedId);
    db.prepare(
      `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
       VALUES (?, 'workspace.create', ?, '{}', 'sha256:seed', 'workspace', ?, '{"ok":true}', ?, ?)`
    ).run(`key:${seedId}`, `req:${seedId}`, seedId, now, expiresAt);
    return;
  }
  if (scope === 'workspace') {
    db.prepare(
      `INSERT INTO control_workspaces (id, revision, record_json, schema_version)
       VALUES (?, 1, ?, 1)`
    ).run(seedId, JSON.stringify({ id: seedId, name: 'Populated Workspace' }));
    db.prepare(
      `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
       VALUES (?, 'workspace.update', ?, '{}', 'sha256:seed', 'workspace', ?, '{"ok":true}', ?, ?)`
    ).run(`key:${seedId}`, `req:${seedId}`, seedId, now, expiresAt);
    return;
  }
  if (scope === 'extensions/nanohost') {
    db.prepare(
      `INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
       VALUES (?, 'dep_seed', 'active', ?)`
    ).run(seedId, now);
    db.prepare(
      `INSERT INTO lifecycle_original_commits (original_key, owner_module, object_name, request_id, committed_state, intent_json, receipt_digest, committed_at)
       VALUES (?, 'nanohost', 'SandboxParticipant', ?, 'Released', '{"ok":true}', 'sha256:seed', ?)`
    ).run(`orig:${seedId}`, `req:${seedId}`, now);
    return;
  }
  // user, app, services/server-knowledge all carry idempotency_requests at 0000_baseline.
  db.prepare(
    `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
     VALUES (?, 'seed.command', ?, '{}', 'sha256:seed', 'seed', ?, '{"ok":true}', ?, ?)`
  ).run(`key:${seedId}`, `req:${seedId}`, seedId, now, expiresAt);
}

function readSeedPresent(db: Database.Database, scope: JournalScope, seedId: string): boolean {
  if (scope === 'core') {
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(seedId);
    const req = db
      .prepare('SELECT request_key FROM idempotency_requests WHERE request_key = ?')
      .get(`key:${seedId}`);
    return Boolean(user && req);
  }
  if (scope === 'workspace') {
    const ws = db.prepare('SELECT id FROM control_workspaces WHERE id = ?').get(seedId);
    const req = db
      .prepare('SELECT request_key FROM idempotency_requests WHERE request_key = ?')
      .get(`key:${seedId}`);
    return Boolean(ws && req);
  }
  if (scope === 'extensions/nanohost') {
    const identity = db
      .prepare('SELECT identity_id FROM nanohost_integration_identities WHERE identity_id = ?')
      .get(seedId);
    const orig = db
      .prepare('SELECT original_key FROM lifecycle_original_commits WHERE original_key = ?')
      .get(`orig:${seedId}`);
    return Boolean(identity && orig);
  }
  const req = db
    .prepare('SELECT request_key FROM idempotency_requests WHERE request_key = ?')
    .get(`key:${seedId}`);
  return Boolean(req);
}

function writePostUpgradeRow(db: Database.Database, scope: JournalScope, id: string): void {
  const now = '2026-12-27T12:15:00.000Z';
  const expiresAt = '2027-01-27T12:15:00.000Z';
  if (scope === 'extensions/nanohost') {
    db.prepare(
      `INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
       VALUES (?, 'dep_post', 'active', ?)`
    ).run(id, now);
    return;
  }
  db.prepare(
    `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
     VALUES (?, 'post.upgrade', ?, '{}', 'sha256:post', 'post', ?, '{"upgraded":true}', ?, ?)`
  ).run(`key:${id}`, `req:${id}`, id, now, expiresAt);
}

function readPostUpgradeRow(db: Database.Database, scope: JournalScope, id: string): boolean {
  if (scope === 'extensions/nanohost') {
    return Boolean(
      db
        .prepare('SELECT identity_id FROM nanohost_integration_identities WHERE identity_id = ?')
        .get(id)
    );
  }
  return Boolean(
    db
      .prepare('SELECT request_key FROM idempotency_requests WHERE request_key = ?')
      .get(`key:${id}`)
  );
}

function checkpointAndClose(db: Database.Database): void {
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.pragma('journal_mode = DELETE');
  db.close();
}

describe('M1 Six-journal populated upgrade, additive proof, admission, and integrity contracts', () => {
  it('upgrades all six populated journals from 0000_baseline, verifies read/write, clean close without WAL/SHM, second reopen, and additive post-cutover migration (f20-additive-migration-proof)', () => {
    const workDir = makeTempDir('openkit-m1-six-journals-');

    for (const scope of ALL_SIX_JOURNALS) {
      const dbPath = join(workDir, `${scope.replaceAll('/', '_')}.sqlite`);
      const baselineFolder = createBaselineOnlyJournalCopy(scope);
      const seedId = `seed_${scope.replaceAll('/', '_')}`;
      const postId = `post_${scope.replaceAll('/', '_')}`;

      // 1. Initialize from 0000_baseline and populate real rows.
      const dbInit = new Database(dbPath);
      try {
        applyNativeScopeMigrations(dbInit, scope, baselineFolder);
        populateBaselineScope(dbInit, scope, seedId);
        expect(readSeedPresent(dbInit, scope, seedId)).toBe(true);
      } finally {
        checkpointAndClose(dbInit);
      }

      // 2. Upgrade populated DB to the full shipped journal.
      const dbUpgrade = new Database(dbPath);
      try {
        applyNativeScopeMigrations(dbUpgrade, scope);
        assertSupportedNativeLedger(dbUpgrade, scope);
        assertNativeBaseline(dbUpgrade, scope);

        if (scope === 'core') {
          assertCurrentCoreSchema(dbUpgrade, () => new Database(':memory:'));
          const journal = readCoreJournal(dbUpgrade, () => new Database(':memory:'));
          expect(journal.current).toBe(true);
          expect(journal.rows.length).toBe(readShippedJournal(scope).entries.length);
        } else if (scope === 'services/server-knowledge') {
          assertCurrentServerOwnerSchema(
            dbUpgrade,
            'server-knowledge',
            () => new Database(':memory:')
          );
          const journal = readServerOwnerJournal(
            dbUpgrade,
            'server-knowledge',
            () => new Database(':memory:')
          );
          expect(journal.current).toBe(true);
          expect(journal.rows.length).toBe(readShippedJournal(scope).entries.length);
        } else if (scope === 'extensions/nanohost') {
          assertCurrentServerOwnerSchema(dbUpgrade, 'nanohost', () => new Database(':memory:'));
          const journal = readServerOwnerJournal(
            dbUpgrade,
            'nanohost',
            () => new Database(':memory:')
          );
          expect(journal.current).toBe(true);
          expect(journal.rows.length).toBe(readShippedJournal(scope).entries.length);
        } else {
          expect(hasPendingScopedMigrations(dbUpgrade, scope)).toBe(false);
        }

        // Pre-upgrade rows survive and post-upgrade writes succeed.
        expect(readSeedPresent(dbUpgrade, scope, seedId)).toBe(true);
        writePostUpgradeRow(dbUpgrade, scope, postId);
        expect(readPostUpgradeRow(dbUpgrade, scope, postId)).toBe(true);
      } finally {
        checkpointAndClose(dbUpgrade);
      }

      // 3. Clean at-rest close leaves no -wal / -shm sidecars (A-STO-19).
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);

      // 4. Second reopen verifies retained rows and ledger stability.
      const dbSecond = new Database(dbPath);
      try {
        assertSupportedNativeLedger(dbSecond, scope);
        expect(readSeedPresent(dbSecond, scope, seedId)).toBe(true);
        expect(readPostUpgradeRow(dbSecond, scope, postId)).toBe(true);
      } finally {
        checkpointAndClose(dbSecond);
      }

      // 5. Additive migration proof (f20-additive-migration-proof) on disposable copy.
      const extendedFolder = createExtendedJournalCopy(
        scope,
        '0099_m1_additive_probe',
        'CREATE TABLE `m1_additive_probe` (`id` text PRIMARY KEY NOT NULL, `note` text NOT NULL);\n'
      );
      const dbAdditive = new Database(dbPath);
      try {
        applyNativeScopeMigrations(dbAdditive, scope, extendedFolder);
        assertNativeBaseline(dbAdditive, scope, extendedFolder);
        expect(readSeedPresent(dbAdditive, scope, seedId)).toBe(true);
        expect(readPostUpgradeRow(dbAdditive, scope, postId)).toBe(true);
        dbAdditive
          .prepare('INSERT INTO m1_additive_probe (id, note) VALUES (?, ?)')
          .run('probe_1', `additive-${scope}`);
        const probe = dbAdditive
          .prepare('SELECT note FROM m1_additive_probe WHERE id = ?')
          .get('probe_1') as { note: string };
        expect(probe.note).toBe(`additive-${scope}`);
      } finally {
        checkpointAndClose(dbAdditive);
      }

      // Second reopen after additive migration confirms clean persistence.
      const dbAfterAdditive = new Database(dbPath);
      try {
        assertSupportedNativeLedger(dbAfterAdditive, scope, extendedFolder);
        expect(readSeedPresent(dbAfterAdditive, scope, seedId)).toBe(true);
        const probe = dbAfterAdditive
          .prepare('SELECT note FROM m1_additive_probe WHERE id = ?')
          .get('probe_1') as { note: string };
        expect(probe.note).toBe(`additive-${scope}`);
      } finally {
        checkpointAndClose(dbAfterAdditive);
      }
    }
  });

  it('rolls back an interrupted migration cleanly on a populated database without corrupting rows or ledger', () => {
    const workDir = makeTempDir('openkit-m1-interrupt-');
    const dbPath = join(workDir, 'core.sqlite');
    const seedId = 'usr_interrupt_seed';

    const dbInit = new Database(dbPath);
    try {
      applyNativeScopeMigrations(dbInit, 'core');
      populateBaselineScope(dbInit, 'core', seedId);
    } finally {
      checkpointAndClose(dbInit);
    }

    const brokenFolder = createExtendedJournalCopy(
      'core',
      '0099_interrupted_step',
      [
        'CREATE TABLE `m1_partial_should_rollback` (`id` text PRIMARY KEY NOT NULL);',
        '--> statement-breakpoint',
        'ALTER TABLE `table_that_does_not_exist` ADD COLUMN `boom` text;',
      ].join('\n')
    );

    const dbBroken = new Database(dbPath);
    try {
      const beforeCount = (
        dbBroken.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get() as {
          count: number;
        }
      ).count;
      expect(() => applyNativeScopeMigrations(dbBroken, 'core', brokenFolder)).toThrowError(
        BootConfigError
      );
      const afterCount = (
        dbBroken.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get() as {
          count: number;
        }
      ).count;
      expect(afterCount).toBe(beforeCount);
      const partialTable = dbBroken
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get('m1_partial_should_rollback');
      expect(partialTable).toBeUndefined();
      expect(readSeedPresent(dbBroken, 'core', seedId)).toBe(true);
    } finally {
      checkpointAndClose(dbBroken);
    }
  });

  it('refuses invalid migration history before any write with byte-identical database files (A-STO-20)', () => {
    const workDir = makeTempDir('openkit-m1-invalid-history-');
    const shippedCore = readShippedJournal('core');
    const shippedNanohost = readShippedJournal('extensions/nanohost');

    const cases: readonly {
      readonly name: string;
      readonly scope: 'core' | 'extensions/nanohost';
      readonly mutate: (db: Database.Database) => void;
    }[] = [
      {
        name: 'predecessor schema_migrations table on core',
        scope: 'core',
        mutate: (db) => {
          db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY)');
        },
      },
      {
        name: 'changed migration hash on core',
        scope: 'core',
        mutate: (db) => {
          db.prepare('UPDATE __drizzle_migrations SET hash = ? WHERE created_at = ?').run(
            'deadbeef'.repeat(8),
            shippedCore.entries[1]!.when
          );
        },
      },
      {
        name: 'migration gap on core',
        scope: 'core',
        mutate: (db) => {
          db.prepare('DELETE FROM __drizzle_migrations WHERE created_at = ?').run(
            shippedCore.entries[1]!.when
          );
        },
      },
      {
        name: 'duplicate migration timestamp on core',
        scope: 'core',
        mutate: (db) => {
          const row = db
            .prepare('SELECT hash, created_at FROM __drizzle_migrations WHERE created_at = ?')
            .get(shippedCore.entries[1]!.when) as { hash: string; created_at: number };
          db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
            row.hash,
            row.created_at
          );
        },
      },
      {
        name: 'unknown migration timestamp on core',
        scope: 'core',
        mutate: (db) => {
          db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
            'abc123',
            shippedCore.entries[0]!.when + 500
          );
        },
      },
      {
        name: 'newer-version migration timestamp on core',
        scope: 'core',
        mutate: (db) => {
          db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
            'futurehash',
            shippedCore.entries.at(-1)!.when + 999999
          );
        },
      },
      {
        name: 'newer-version migration timestamp on extensions/nanohost',
        scope: 'extensions/nanohost',
        mutate: (db) => {
          db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
            'futurehash',
            shippedNanohost.entries.at(-1)!.when + 999999
          );
        },
      },
    ];

    for (const tc of cases) {
      const dbPath = join(workDir, `${tc.name.replace(/[^a-z0-9]+/gi, '_')}.sqlite`);
      const setup = new Database(dbPath);
      try {
        applyNativeScopeMigrations(setup, tc.scope);
        tc.mutate(setup);
      } finally {
        checkpointAndClose(setup);
      }

      const digestBefore = sha256File(dbPath);
      const inspectDb = new Database(dbPath, { readonly: true });
      try {
        if (tc.scope === 'core') {
          expect(() => readCoreJournal(inspectDb, () => new Database(':memory:'))).toThrowError(
            BootConfigError
          );
        } else {
          expect(() =>
            readServerOwnerJournal(inspectDb, 'nanohost', () => new Database(':memory:'))
          ).toThrowError(ServerOwnerAdmissionError);
        }
      } finally {
        inspectDb.close();
      }
      const digestAfter = sha256File(dbPath);
      expect(digestAfter).toBe(digestBefore);
    }
  });

  it('loads populated Data Root and Workspace configuration through actual configuration readers, enforces exclusive lock across symlink aliases, and verifies damaged state & usage/turn integrity reads', async () => {
    const dataRoot = makeTempDir('openkit-m1-config-lock-');
    ensureLayout(dataRoot);

    const adminId = allocateEntityId('usr');
    const core = openCoreDb(dataRoot);
    applyNativeScopeMigrations(core.sqlite, 'core');
    core.sqlite
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, 'Admin', 'admin@example.test', 1, 'human', 'active', 1798200000000, 1798200000000)`
      )
      .run(adminId);
    core.sqlite.close();

    const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
      caller: { kind: 'user', userId: adminId, isDeploymentAdministrator: true },
      requestId: randomUUID(),
      name: 'Config Reader Workspace',
    });

    // Actual configuration readers parse both Server and Workspace authored config files cleanly.
    const configSnapshot = loadRuntimeConfig(dataRoot);
    expect(configSnapshot.openKitConfig.schemaVersion).toBe(1);
    const wsConfig = configSnapshot.workspaceConfigs.find(
      (entry) => entry.workspaceId === workspaceId
    );
    expect(wsConfig).toBeDefined();
    expect(wsConfig?.config.workspace.name).toBe('Config Reader Workspace');

    // Exclusive admission across aliases: symlink alias to dataRoot must be refused while canonical root is locked.
    const aliasParent = makeTempDir('openkit-m1-alias-');
    const symlinkAlias = join(aliasParent, 'data-root-alias');
    symlinkSync(dataRoot, symlinkAlias);

    const lock1 = acquireDataRootLock(dataRoot, { bootId: 'boot-primary' });
    try {
      expect(() => acquireDataRootLock(symlinkAlias, { bootId: 'boot-alias' })).toThrowError(
        DataRootLockError
      );
    } finally {
      lock1.release();
    }
    const lock2 = acquireDataRootLock(symlinkAlias, { bootId: 'boot-alias-after-release' });
    lock2.release();

    // Damaged database fails closed on readCoreJournal.
    const corruptDir = makeTempDir('openkit-m1-corrupt-');
    const corruptDbPath = join(corruptDir, 'corrupt.sqlite');
    writeFileSync(corruptDbPath, 'not a valid sqlite database header'.repeat(8));
    const corruptDb = new Database(corruptDbPath, { readonly: true });
    try {
      expect(() => readCoreJournal(corruptDb, () => new Database(':memory:'))).toThrow();
    } finally {
      corruptDb.close();
    }

    // Usage and terminal Turn integrity reads on a populated Workspace fixture.
    const memberId = allocateEntityId('usr');
    const fixture = createStorageFixture([memberId]);
    fixtures.push(fixture);
    const owner = {
      scope: 'workspace' as const,
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
    };

    const call = await startCapabilityCall({
      workspaceDb: owner,
      workspaceId: fixture.workspaceId,
      authorityActor: { kind: 'user', id: memberId },
      family: 'llm',
      operation: 'chat_completions',
      capabilityId: 'llm.chat_completions',
      providerRef: 'openai',
      serviceRef: 'llm-gateway',
      redactionClass: 'metadata-only',
      requestId: randomUUID(),
      summary: 'M1 usage integrity check',
    });
    const usageIds = await recordUsage({
      workspaceDb: owner,
      call,
      now: new Date('2026-12-27T12:00:00.000Z'),
      records: [
        {
          category: 'llm',
          unit: 'tokens',
          quantity: 250,
          modelId: 'default',
          providerModel: 'gpt-4o-mini',
          providerRef: 'openai',
          source: 'llm-gateway-adapter-reported:input',
        },
      ],
    });
    expect(usageIds).toHaveLength(1);
    const usageListed = await listUsageRecordsOffMain(owner);
    expect(usageListed.map((r) => r.id)).toContain(usageIds[0]);

    // Verify terminal Turn row admission_order immutability trigger on the workspace DB.
    const threadId = `thr_${randomUUID()}`;
    const turnId = `trn_${randomUUID()}`;
    fixture.workspace
      .prepare(
        `INSERT INTO control_threads (id, workspace_id, status, revision, record_json, schema_version)
         VALUES (?, ?, 'active', 1, ?, 1)`
      )
      .run(
        threadId,
        fixture.workspaceId,
        JSON.stringify({ id: threadId, title: 'Terminal check' })
      );
    fixture.workspace
      .prepare(
        `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json, admission_order, thread_read_order)
         VALUES (?, ?, 'Completed', 1, 2, ?, 1, 1)`
      )
      .run(turnId, threadId, JSON.stringify({ id: turnId }));
    const stored = fixture.workspace
      .prepare('SELECT status, admission_order FROM control_turns WHERE id = ?')
      .get(turnId) as { status: string; admission_order: number };
    expect(stored.status).toBe('Completed');
    expect(stored.admission_order).toBeGreaterThanOrEqual(1);
    // Terminal turn admission_order cannot be rewritten silently and record_json cannot duplicate status.
    expect(() =>
      fixture.workspace
        .prepare('UPDATE control_turns SET admission_order = 999 WHERE id = ?')
        .run(turnId)
    ).toThrow();
    expect(() =>
      fixture.workspace
        .prepare('UPDATE control_turns SET record_json = ? WHERE id = ?')
        .run(JSON.stringify({ id: turnId, status: 'Running' }), turnId)
    ).toThrow();
  });

  it('measures deterministic receipt growth for idempotency_requests and lifecycle_original_commits without deleting required evidence (request-receipts-grow-1226)', () => {
    const workDir = makeTempDir('openkit-m1-receipt-growth-');
    const dbPath = join(workDir, 'core.sqlite');

    const db0 = new Database(dbPath);
    try {
      applyNativeScopeMigrations(db0, 'core');
    } finally {
      checkpointAndClose(db0);
    }
    // New receipts can reuse pages freed by migration without extending the checkpointed file.
    const measure = (pairs: number) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        const fileBytes = statSync(dbPath).size;
        const pageSize = db.pragma('page_size', { simple: true }) as number;
        const pages = db.pragma('page_count', { simple: true }) as number;
        const free = db.pragma('freelist_count', { simple: true }) as number;
        expect(fileBytes).toBe(pages * pageSize);
        expect(db.prepare('SELECT count(*) FROM idempotency_requests').pluck().get()).toBe(pairs);
        expect(db.prepare('SELECT count(*) FROM lifecycle_original_commits').pluck().get()).toBe(
          pairs
        );
        return { fileBytes, occupiedBytes: (pages - free) * pageSize };
      } finally {
        db.close();
      }
    };
    const baseline = measure(0);

    const insertReceipts = (startIndex: number, count: number) => {
      const db = new Database(dbPath);
      try {
        const insertIdemp = db.prepare(
          `INSERT INTO idempotency_requests (request_key, command_name, request_id, scope_json, input_hash, response_kind, response_id, response_json, created_at, expires_at)
           VALUES (?, 'workspace.backup-restore', ?, ?, ?, 'storage-receipt', ?, ?, '2026-12-27T12:00:00.000Z', NULL)`
        );
        const insertOrig = db.prepare(
          `INSERT INTO lifecycle_original_commits (original_key, owner_module, object_name, edge_id, request_id, committed_state, intent_json, receipt_digest, committed_at)
           VALUES (?, 'workspace', 'WorkspaceRestore', 'W1', ?, 'Completed', ?, ?, '2026-12-27T12:00:00.000Z')`
        );
        const tx = db.transaction(() => {
          for (let i = startIndex; i < startIndex + count; i += 1) {
            const reqId = `req_${String(i).padStart(6, '0')}`;
            const hash = `sha256:${String(i).padStart(64, '0')}`;
            const scopeJson = JSON.stringify({
              workspaceId: 'ws_019b1111111170008000000000000001',
              actorId: 'usr_019b1111111170008000000000000001',
            });
            const responseJson = JSON.stringify({
              disposition: 'restored',
              toGeneration: i + 1,
              backupId: `wsbak_${String(i).padStart(6, '0')}`,
              manifestDigest: hash,
            });
            const intentJson = JSON.stringify({
              backupId: `wsbak_${String(i).padStart(6, '0')}`,
              fromGeneration: i,
              toGeneration: i + 1,
              inputHash: hash,
              captureEvidence: {
                backupId: `wsbak_${String(i).padStart(6, '0')}`,
                manifestDigest: hash,
              },
            });
            insertIdemp.run(
              `idemp:${reqId}`,
              reqId,
              scopeJson,
              hash,
              `resp:${reqId}`,
              responseJson
            );
            insertOrig.run(`orig:${reqId}`, reqId, intentJson, hash);
          }
        });
        tx();
      } finally {
        checkpointAndClose(db);
      }
    };

    insertReceipts(0, 100);
    const at100 = measure(100);
    insertReceipts(100, 900);
    const at1000 = measure(1000);

    expect(at100.fileBytes).toBeGreaterThanOrEqual(baseline.fileBytes);
    expect(at1000.fileBytes).toBeGreaterThan(at100.fileBytes);
    const delta100 = at100.occupiedBytes - baseline.occupiedBytes;
    const delta1000 = at1000.occupiedBytes - baseline.occupiedBytes;
    const bytesPerPairAt1000 = Math.round(delta1000 / 1000);

    // Every required receipt remains intact; growth is monotonic and bounded (~1-3 KB per pair).
    expect(delta100).toBeGreaterThan(0);
    expect(delta1000).toBeGreaterThan(delta100);
    expect(bytesPerPairAt1000).toBeGreaterThan(200);
    expect(bytesPerPairAt1000).toBeLessThan(8192);
  });
});
