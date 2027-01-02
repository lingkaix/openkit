// Contract test: Core 0014 S3 §4.2 token_workspaces relation, lossless one-way migration,
// fail-closed validation, lifecycle atomicity, administration recovery, and restore narrowing.
// Traces to A-IDN-32, A-STO-123, DA-1, DA-2, S3 §4.2.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { AdminRecoveryError, runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { listChannelTokensInTx } from '../auth/channel-token-tx.js';
import {
  getOpenKitAccessTokenRecordInTx,
  insertOpenKitAccessTokenRecordInTx,
  listOpenKitAccessTokenRecordsInTx,
  readAccessTokenSnapshotForRestoreInTx,
  reconcileAccessTokensOnRestoreInTx,
  revokeOpenKitAccessTokenRecordInTx,
  rotateOpenKitAccessTokenRecordInTx,
  verifyAndRecordOpenKitAccessTokenUseInTx,
} from '../auth/identity-tx.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import { createVaultGrantOffMain, createVaultReferenceOffMain } from '../vault/vault-storage.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { coreDbPath, ensureLayout } from './fs-layout.js';
import {
  applyMigrations,
  applyNativeScopeMigrations,
  listAppliedNativeMigrationIds,
} from './migrate.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';
import { createStorageFixture, seedFixtureUsers } from './test-support/storage-fixture.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_DRIZZLE_DIR = resolve(HERE, '..', '..', 'drizzle', 'core');
const tempDirs: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(prefix = 'openkit-token-workspaces-s3-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function coreJournalBefore(step: number): string {
  const preJournalDir = createTempDir('openkit-core-prefix-');
  mkdirSync(join(preJournalDir, 'meta'), { recursive: true });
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
  const preEntries = fullJournal.entries.filter((entry) => entry.idx < step);
  writeFileSync(
    join(preJournalDir, 'meta', '_journal.json'),
    JSON.stringify({ ...fullJournal, entries: preEntries }, null, 2)
  );
  for (const entry of preEntries) {
    copyFileSync(
      join(CORE_DRIZZLE_DIR, `${entry.tag}.sql`),
      join(preJournalDir, `${entry.tag}.sql`)
    );
  }
  return preJournalDir;
}

function createPre0014CoreDb(sqlitePath: string): Database.Database {
  const db = new Database(sqlitePath);
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, 'core', coreJournalBefore(14));
  return db;
}

function seedHumanUser(db: Database.Database, userId: string, name = 'Owner'): void {
  db.prepare(
    `INSERT INTO users (id, display_name, email, kind, status)
     VALUES (?, ?, ?, 'human', 'active')`
  ).run(userId, name, `${userId}@example.test`);
}

function tokenHashFor(label: string): string {
  return `sha256:${createHash('sha256').update(label).digest('hex')}`;
}

const ISSUED_AT = '2026-12-28T05:00:00.000Z';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const PAST_AT = '2025-01-01T00:00:00.000Z';
const REVOKED_AT = '2026-12-28T05:30:00.000Z';
const NOW = new Date('2026-12-28T08:00:00.000Z');
const CHANNEL_ENDS = `sha256:${'a'.repeat(64)}`;

function tokenIndexes(db: Database.Database) {
  return db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'openkit_access_tokens' AND sql IS NOT NULL ORDER BY name"
    )
    .pluck()
    .all();
}

function expectHistoricalIndexes(db: Database.Database) {
  expect(tokenIndexes(db)).toEqual([
    'openkit_access_tokens_hash_idx',
    'openkit_access_tokens_live_run_idx',
    'openkit_access_tokens_owner_idx',
    'openkit_access_tokens_plan_idx',
    'openkit_access_tokens_run_idx',
  ]);
}

function expectCurrentTokens(db: Database.Database) {
  expect(
    db.prepare("SELECT name FROM pragma_table_info('openkit_access_tokens')").pluck().all()
  ).not.toContain('run_subject_json');
  expect(tokenIndexes(db)).toEqual([
    'openkit_access_tokens_hash_idx',
    'openkit_access_tokens_owner_idx',
  ]);
}

function tokenMigrationState(db: Database.Database) {
  return {
    schema: db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all(),
    journal: db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all(),
    tokens: db.prepare('SELECT * FROM openkit_access_tokens ORDER BY token_id').all(),
    bindings: db.prepare('SELECT * FROM token_workspaces ORDER BY token_id, workspace_id').all(),
    grants: db.prepare('SELECT * FROM vault_grants ORDER BY rowid').all(),
  };
}

describe('S3 §4.2 token_workspaces Core 0014 migration and identity owner', () => {
  it('migrates all four valid scopes, ended tokens, and Channel tokens once, drops workspace_ids_json, preserves indexes, and survives restart', async () => {
    const dataRoot = createTempDir();
    await ensureLayout(dataRoot);
    const dbPath = coreDbPath(dataRoot);
    const ownerId = allocateEntityId('usr');
    const wsA = 'ws_00000000-0000-7000-8000-000000000001';
    const wsB = 'ws_00000000-0000-7000-8000-000000000002';

    const adminActiveId = allocateEntityId('tok');
    const adminRevokedId = allocateEntityId('tok');
    const userActiveId = allocateEntityId('tok');
    const userExpiredId = allocateEntityId('tok');
    const workspaceActiveId = allocateEntityId('tok');
    const workspaceReadonlyActiveId = allocateEntityId('tok');
    const workspaceReadonlyRevokedId = allocateEntityId('tok');
    const channelUserId = allocateEntityId('tok');
    const channelWorkspaceId = allocateEntityId('tok');
    const channelReadonlyId = allocateEntityId('tok');

    let upgradedJournal: unknown[];
    const preDb = createPre0014CoreDb(dbPath);
    try {
      seedHumanUser(preDb, ownerId);
      const insertLegacy = preDb.prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, workspace_ids_json,
           status, issued_at, expires_at, revoked_at, schema_version,
           issuer_ref_json, principal_ref_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      );
      insertLegacy.run(
        adminActiveId,
        tokenHashFor('admin-active'),
        ownerId,
        'server-admin',
        '[]',
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        null,
        null
      );
      insertLegacy.run(
        adminRevokedId,
        tokenHashFor('admin-revoked'),
        ownerId,
        'server-admin',
        '[]',
        'revoked',
        ISSUED_AT,
        EXPIRES_AT,
        REVOKED_AT,
        null,
        null
      );
      insertLegacy.run(
        userActiveId,
        tokenHashFor('user-active'),
        ownerId,
        'user',
        '[]',
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        null,
        null
      );
      insertLegacy.run(
        userExpiredId,
        tokenHashFor('user-expired'),
        ownerId,
        'user',
        '[]',
        'expired',
        ISSUED_AT,
        PAST_AT,
        null,
        null,
        null
      );
      insertLegacy.run(
        workspaceActiveId,
        tokenHashFor('ws-active'),
        ownerId,
        'workspace',
        JSON.stringify([wsB, wsA]),
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        null,
        null
      );
      insertLegacy.run(
        workspaceReadonlyActiveId,
        tokenHashFor('ws-ro-active'),
        ownerId,
        'workspace-readonly',
        JSON.stringify([wsA]),
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        null,
        null
      );
      insertLegacy.run(
        workspaceReadonlyRevokedId,
        tokenHashFor('ws-ro-revoked'),
        ownerId,
        'workspace-readonly',
        JSON.stringify([wsB]),
        'revoked',
        ISSUED_AT,
        EXPIRES_AT,
        REVOKED_AT,
        null,
        null
      );
      insertLegacy.run(
        channelUserId,
        tokenHashFor('ch-user'),
        ownerId,
        'user',
        '[]',
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        JSON.stringify({ kind: 'user', id: ownerId }),
        JSON.stringify({
          kind: 'integration',
          id: channelUserId,
          channel: { id: 'chan-user', ends: CHANNEL_ENDS },
        })
      );
      insertLegacy.run(
        channelWorkspaceId,
        tokenHashFor('ch-ws'),
        ownerId,
        'workspace',
        JSON.stringify([wsB, wsA]),
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        JSON.stringify({ kind: 'user', id: ownerId }),
        JSON.stringify({
          kind: 'integration',
          id: channelWorkspaceId,
          channel: { id: 'chan-ws', ends: CHANNEL_ENDS },
        })
      );
      insertLegacy.run(
        channelReadonlyId,
        tokenHashFor('ch-ro'),
        ownerId,
        'workspace-readonly',
        JSON.stringify([wsA]),
        'active',
        ISSUED_AT,
        EXPIRES_AT,
        null,
        JSON.stringify({ kind: 'user', id: ownerId }),
        JSON.stringify({
          kind: 'integration',
          id: channelReadonlyId,
          channel: { id: 'chan-ro', ends: CHANNEL_ENDS },
        })
      );

      applyNativeScopeMigrations(preDb, 'core', coreJournalBefore(15));
      expect(listAppliedNativeMigrationIds(preDb, 'core').at(-1)).toBe(
        'core_0014_s3_storage_formats_and_lifetime'
      );

      const columns = (
        preDb.prepare("PRAGMA table_info('openkit_access_tokens')").all() as { name: string }[]
      ).map((col) => col.name);
      expect(columns).not.toContain('workspace_ids_json');

      expectHistoricalIndexes(preDb);

      const pairs = preDb
        .prepare(
          'SELECT token_id, workspace_id FROM token_workspaces ORDER BY token_id, workspace_id'
        )
        .all();
      expect(pairs).toEqual(
        [
          { token_id: workspaceActiveId, workspace_id: wsA },
          { token_id: workspaceActiveId, workspace_id: wsB },
          { token_id: workspaceReadonlyActiveId, workspace_id: wsA },
          { token_id: workspaceReadonlyRevokedId, workspace_id: wsB },
          { token_id: channelWorkspaceId, workspace_id: wsA },
          { token_id: channelWorkspaceId, workspace_id: wsB },
          { token_id: channelReadonlyId, workspace_id: wsA },
        ].sort((left, right) =>
          left.token_id === right.token_id
            ? left.workspace_id.localeCompare(right.workspace_id)
            : left.token_id.localeCompare(right.token_id)
        )
      );

      applyNativeScopeMigrations(preDb, 'core', coreJournalBefore(19));
      const previousIds = listAppliedNativeMigrationIds(preDb, 'core');
      expect(previousIds.at(-1)).toBe('core_0018_vault_session_fields');
      expectHistoricalIndexes(preDb);
      const before = tokenMigrationState(preDb);
      expect(before.tokens).toHaveLength(10);
      const retained = before.tokens.map((token) => {
        const { run_subject_json, ...fields } = token as Record<string, unknown>;
        expect(run_subject_json).toBeNull();
        return { ...fields, client_name: null };
      });
      expect(before.bindings).toEqual(pairs);
      applyNativeScopeMigrations(preDb, 'core', CORE_DRIZZLE_DIR);
      expectCurrentTokens(preDb);
      const after = tokenMigrationState(preDb);
      expect(after.tokens).toEqual(retained);
      expect(after.bindings).toEqual(pairs);
      expect(after.journal.slice(0, -2)).toEqual(before.journal);
      expect(listAppliedNativeMigrationIds(preDb, 'core')).toEqual([
        ...previousIds,
        'core_0019_drop_unused_token_run_subject',
        'core_0020_token_client_name',
      ]);
      upgradedJournal = after.journal;
    } finally {
      preDb.close();
    }

    // Reopen through the production Core DB opener (restart proof) and read all migrated tokens.
    const reopened = openCoreDb(dataRoot);
    try {
      applyMigrations(reopened);
      expect(tokenMigrationState(reopened.sqlite).journal).toEqual(upgradedJournal);
      const store = controlStoreFor(reopened.sqlite);
      const records = store.read((tx) => listOpenKitAccessTokenRecordsInTx(tx));
      const byId = new Map(records.map((record) => [record.tokenId, record]));
      expect(byId.get(adminActiveId)).toMatchObject({ scope: 'server-admin', workspaceIds: [] });
      expect(byId.get(adminRevokedId)).toMatchObject({
        scope: 'server-admin',
        status: 'revoked',
        workspaceIds: [],
      });
      expect(byId.get(userActiveId)).toMatchObject({ scope: 'user', workspaceIds: [] });
      expect(byId.get(userExpiredId)).toMatchObject({
        scope: 'user',
        status: 'expired',
        workspaceIds: [],
      });
      expect(byId.get(workspaceActiveId)).toMatchObject({
        scope: 'workspace',
        workspaceIds: [wsA, wsB],
      });
      expect(byId.get(workspaceReadonlyActiveId)).toMatchObject({
        scope: 'workspace-readonly',
        workspaceIds: [wsA],
      });
      expect(byId.get(workspaceReadonlyRevokedId)).toMatchObject({
        scope: 'workspace-readonly',
        status: 'revoked',
        workspaceIds: [wsB],
      });
      expect(
        store.read((tx) => listChannelTokensInTx(tx, { owner: ownerId, channel: 'chan-user' }))
      ).toMatchObject([{ tokenId: channelUserId, scope: 'user', workspaceIds: [] }]);
      expect(
        store.read((tx) => listChannelTokensInTx(tx, { owner: ownerId, channel: 'chan-ws' }))
      ).toMatchObject([
        { tokenId: channelWorkspaceId, scope: 'workspace', workspaceIds: [wsA, wsB] },
      ]);
      expect(
        store.read((tx) => listChannelTokensInTx(tx, { owner: ownerId, channel: 'chan-ro' }))
      ).toMatchObject([
        { tokenId: channelReadonlyId, scope: 'workspace-readonly', workspaceIds: [wsA] },
      ]);
    } finally {
      reopened.sqlite.close();
    }
  });

  const wsValid = allocateEntityId('ws');
  it.each([
    ['Channel [workspace, null]', 'workspace-readonly', JSON.stringify([wsValid, null]), true],
    ['Channel [false]', 'user', JSON.stringify([false]), true],
    ['Channel {}', 'user', JSON.stringify({}), true],
    ['Channel broken JSON {', 'workspace', '{', true],
    ['Channel broken JSON damaged', 'workspace', 'damaged', true],
    ['Channel non-WorkspaceId string', 'workspace', JSON.stringify(['not a Workspace ID']), true],
    ['Channel server-admin scope', 'server-admin', '[]', true],
    ['workspace with empty array', 'workspace', '[]', false],
    ['workspace-readonly with empty array', 'workspace-readonly', '[]', false],
    ['server-admin with workspace binding', 'server-admin', JSON.stringify([wsValid]), false],
    ['user with workspace binding', 'user', JSON.stringify([wsValid]), false],
    ['duplicate workspace IDs', 'workspace', JSON.stringify([wsValid, wsValid]), false],
    ['empty workspace string', 'workspace', JSON.stringify(['']), false],
    [
      'whitespace-padded workspace string',
      'workspace-readonly',
      JSON.stringify([` ${wsValid} `]),
      false,
    ],
    ['unknown scope', 'unknown', JSON.stringify([wsValid]), false],
  ] as const)(
    'refuses pre-0014 Core upgrade on %s and leaves pre-upgrade database unchanged',
    (_label, scope, rawWorkspaceIdsJson, isChannel) => {
      const dir = createTempDir();
      const dbPath = join(dir, 'core.sqlite');
      const db = createPre0014CoreDb(dbPath);
      try {
        const ownerId = allocateEntityId('usr');
        const tokenId = allocateEntityId('tok');
        seedHumanUser(db, ownerId);
        db.prepare(
          `INSERT INTO openkit_access_tokens (
             token_id, token_hash, owner_user_id, scope, workspace_ids_json,
             status, issued_at, expires_at, schema_version, issuer_ref_json, principal_ref_json
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 1, ?, ?)`
        ).run(
          tokenId,
          tokenHashFor(tokenId),
          ownerId,
          scope,
          rawWorkspaceIdsJson,
          ISSUED_AT,
          EXPIRES_AT,
          isChannel ? JSON.stringify({ kind: 'user', id: ownerId }) : null,
          isChannel
            ? JSON.stringify({
                kind: 'integration',
                id: tokenId,
                channel: { id: 'chan-bad', ends: CHANNEL_ENDS },
              })
            : null
        );

        const beforeRows = db.prepare('SELECT * FROM openkit_access_tokens').all();
        const beforeLedger = db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all();

        expect(() => applyNativeScopeMigrations(db, 'core', CORE_DRIZZLE_DIR)).toThrow(
          /migration=core_0014_s3_storage_formats_and_lifetime; statement_index=9/
        );

        const columns = (
          db.prepare("PRAGMA table_info('openkit_access_tokens')").all() as { name: string }[]
        ).map((col) => col.name);
        expect(columns).toContain('workspace_ids_json');
        expect(
          db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'token_workspaces'"
            )
            .get()
        ).toBeUndefined();
        expect(db.prepare('SELECT * FROM openkit_access_tokens').all()).toEqual(beforeRows);
        expect(db.prepare('SELECT * FROM __drizzle_migrations ORDER BY id').all()).toEqual(
          beforeLedger
        );
      } finally {
        db.close();
      }
    }
  );

  // A-STO-35, A-IDN-5. No stored restriction may turn into an ordinary token.
  it.each(['active', 'encoded null', 'revoked', 'malformed'])(
    'refuses Core upgrade on one %s historical subject without changing the predecessor',
    async (kind) => {
      const ownerUserId = allocateEntityId('usr');
      const tokenId = allocateEntityId('tok');
      const referenceId = allocateEntityId('vault');
      const grantId = allocateEntityId('grant');
      const path = join(createTempDir(), 'core.sqlite');
      const fixture = createStorageFixture([ownerUserId]);
      const { dataRoot, workspaceId } = fixture;
      try {
        seedFixtureUsers(fixture);
        await createVaultReferenceOffMain(dataRoot, {
          sealed: fixtureMaterial({ ownerScope: 'server' }, referenceId, 1),
          actor: { kind: 'system', id: 'core', responsibleUserId: null },
          ownerScope: 'server',
          workspaceId: null,
          referenceId,
          secretKind: 'api-key',
          displayName: 'Stored key',
        });
        await createVaultGrantOffMain(dataRoot, {
          ownerScope: 'server',
          workspaceId: null,
          grantId,
          vaultReferenceId: referenceId,
          allowedInjectionPaths: ['tool-header'],
          lifetime: 'workspace',
        });
        controlStoreFor(fixture.core).write((tx) => {
          for (const id of [allocateEntityId('tok'), tokenId]) {
            insertOpenKitAccessTokenRecordInTx(tx, {
              tokenId: id,
              tokenHash: tokenHashFor(id),
              ownerUserId,
              scope: 'workspace',
              workspaceIds: [workspaceId],
              issuedAt: ISSUED_AT,
              expiresAt: EXPIRES_AT,
            });
          }
          if (kind === 'revoked') revokeOpenKitAccessTokenRecordInTx(tx, tokenId, NOW);
        });
        await fixture.core.backup(path);
      } finally {
        await fixture.close();
      }

      rewindSqliteDatabaseToMigration(path, {
        scope: 'core',
        throughTag: '0018_vault_session_fields',
      });
      const subject =
        kind === 'encoded null'
          ? 'null'
          : kind === 'malformed'
            ? "{planId:'historical'}"
            : JSON.stringify({
                kind: 'automation',
                id: `auto_${randomUUID()}`,
                responsibleUserId: ownerUserId,
                grants: [],
                lineage: {
                  workspaceId,
                  threadId: allocateEntityId('th'),
                  turnId: allocateEntityId('tu'),
                  launchId: allocateEntityId('launch'),
                  packageSnapshotId: `pkg_${randomUUID()}`,
                },
                attemptId: `att_${randomUUID()}`,
                planId: randomUUID(),
                grantId,
                referenceId,
                materialVersion: 1,
                receiptId: randomUUID(),
              });
      const db = new Database(path, { fileMustExist: true });
      let before: ReturnType<typeof tokenMigrationState>;
      try {
        expect(listAppliedNativeMigrationIds(db, 'core').at(-1)).toBe(
          'core_0018_vault_session_fields'
        );
        expectHistoricalIndexes(db);
        // SQLite's expression indexes accept JSON5 even though it is invalid JSON.
        if (kind === 'malformed') expect(() => JSON.parse(subject)).toThrow(SyntaxError);
        db.prepare('UPDATE openkit_access_tokens SET run_subject_json = ? WHERE token_id = ?').run(
          subject,
          tokenId
        ); // write-time-exception: current Identity cannot issue a historical subject.
        before = tokenMigrationState(db);
        expect(before.grants).toHaveLength(1);
        expect(before.bindings).toHaveLength(2);
        expect(
          db
            .prepare(
              'SELECT token_id, status, run_subject_json FROM openkit_access_tokens WHERE run_subject_json IS NOT NULL'
            )
            .all()
        ).toEqual([
          {
            token_id: tokenId,
            status: kind === 'revoked' ? 'revoked' : 'active',
            run_subject_json: subject,
          },
        ]);
        let failure: unknown;
        try {
          applyNativeScopeMigrations(db, 'core', CORE_DRIZZLE_DIR);
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toMatch(/migration=core_0019_drop_unused_token_run_subject;/);
        expect(String(failure)).not.toContain(subject);
        expect(tokenMigrationState(db)).toEqual(before);
      } finally {
        db.close();
      }
      const reopened = new Database(path, { fileMustExist: true, readonly: true });
      try {
        expect(tokenMigrationState(reopened)).toEqual(before);
      } finally {
        reopened.close();
      }
    }
  );

  it('keeps creation, verification, rotation, revocation, and fail-closed contradiction checks atomic on token_workspaces', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    seedFixtureUsers(fixture);
    const { dataRoot } = fixture;
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      expectCurrentTokens(coreDb.sqlite);
      const store = controlStoreFor(coreDb.sqlite);
      const wsA = 'ws_00000000-0000-7000-8000-000000000011';
      const wsB = 'ws_00000000-0000-7000-8000-000000000012';

      const readonlyTokenId = allocateEntityId('tok');
      const readonlySecret = createOpenKitAccessTokenSecret();
      const readonlyHash = hashOpenKitAccessTokenSecret(readonlySecret);
      const successorId = allocateEntityId('tok');
      const successorHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());

      const created = store.write((tx) =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId: readonlyTokenId,
          tokenHash: readonlyHash,
          ownerUserId: ownerId,
          scope: 'workspace-readonly',
          workspaceIds: [wsB, wsA],
          issuedAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
        })
      );
      expect(created.workspaceIds).toEqual([wsA, wsB]);

      const verified = store.write((tx) =>
        verifyAndRecordOpenKitAccessTokenUseInTx(tx, {
          expectedHash: readonlyHash,
          now: NOW.toISOString(),
          channel: 'http',
          source: '127.0.0.1',
        })
      );
      expect(verified).toMatchObject({
        tokenId: readonlyTokenId,
        scope: 'workspace-readonly',
        workspaceIds: [wsA, wsB],
        lastUsedEntry: 'http',
      });

      const rotated = store.write((tx) =>
        rotateOpenKitAccessTokenRecordInTx(tx, readonlyTokenId, {
          graceSeconds: 60,
          now: NOW,
          successor: { tokenId: successorId, tokenHash: successorHash },
        })
      );
      expect(rotated?.record).toMatchObject({
        tokenId: successorId,
        scope: 'workspace-readonly',
        workspaceIds: [wsA, wsB],
      });

      // Revoking the rotation family ends both rows while keeping historical bindings readable.
      store.write((tx) => revokeOpenKitAccessTokenRecordInTx(tx, successorId, NOW));
      expect(
        store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, readonlyTokenId))
      ).toMatchObject({
        status: 'revoked',
        workspaceIds: [wsA, wsB],
      });
      expect(store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, successorId))).toMatchObject({
        status: 'revoked',
        workspaceIds: [wsA, wsB],
      });

      // SQLite CHECK rejects empty/whitespace workspace_id, and ON DELETE CASCADE cleans bindings.
      expect(() =>
        coreDb.sqlite
          .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
          .run(successorId, '')
      ).toThrow();
      expect(() =>
        coreDb.sqlite
          .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
          .run(successorId, ` ${wsA}`)
      ).toThrow();

      // Contradiction 1: workspace-readonly with zero token_workspaces rows fails closed on read & verify.
      const brokenWsId = allocateEntityId('tok');
      const brokenWsHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
      store.write((tx) =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId: brokenWsId,
          tokenHash: brokenWsHash,
          ownerUserId: ownerId,
          scope: 'workspace-readonly',
          workspaceIds: [wsA],
          issuedAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
        })
      );
      coreDb.sqlite.prepare('DELETE FROM token_workspaces WHERE token_id = ?').run(brokenWsId);
      expect(() => store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, brokenWsId))).toThrow();
      expect(() =>
        store.write((tx) =>
          verifyAndRecordOpenKitAccessTokenUseInTx(tx, {
            expectedHash: brokenWsHash,
            now: NOW.toISOString(),
          })
        )
      ).toThrow();

      // Contradiction 2: server-admin or user with a token_workspaces row fails closed.
      const adminId = allocateEntityId('tok');
      const userId = allocateEntityId('tok');
      store.write((tx) => {
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId: adminId,
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          ownerUserId: ownerId,
          scope: 'server-admin',
          workspaceIds: [],
          issuedAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
        });
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId: userId,
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          ownerUserId: ownerId,
          scope: 'user',
          workspaceIds: [],
          issuedAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
        });
      });
      coreDb.sqlite
        .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
        .run(adminId, wsA);
      coreDb.sqlite
        .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
        .run(userId, wsA);
      expect(() => store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, adminId))).toThrow();
      expect(() => store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, userId))).toThrow();

      // Contradiction 3: Channel workspace token with non-WorkspaceId binding fails closed on read and returns [] from listChannelTokensInTx.
      const channelBadId = allocateEntityId('tok');
      store.write((tx) =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          tokenId: channelBadId,
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
          ownerUserId: ownerId,
          scope: 'workspace',
          workspaceIds: [wsA],
          issuedAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
          issuerRef: { kind: 'user', id: ownerId },
          principalRef: {
            kind: 'integration',
            id: channelBadId,
            channel: { id: 'chan-damaged-ws', ends: CHANNEL_ENDS },
          },
        })
      );
      coreDb.sqlite
        .prepare('UPDATE token_workspaces SET workspace_id = ? WHERE token_id = ?')
        .run('not-a-workspace-id', channelBadId);
      expect(() => store.read((tx) => getOpenKitAccessTokenRecordInTx(tx, channelBadId))).toThrow();
      expect(
        store.read((tx) =>
          listChannelTokensInTx(tx, { owner: ownerId, channel: 'chan-damaged-ws' })
        )
      ).toEqual([]);

      // Cascade delete removes token_workspaces rows cleanly when the owning token row is deleted.
      coreDb.sqlite.prepare('DELETE FROM openkit_access_tokens WHERE token_id = ?').run(adminId);
      expect(
        coreDb.sqlite
          .prepare('SELECT count(*) AS count FROM token_workspaces WHERE token_id = ?')
          .get(adminId)
      ).toEqual({ count: 0 });
    } finally {
      coreDb.sqlite.close();
      await fixture.close();
    }
  });

  it('checks zero token_workspaces rows on administration recovery and same-path lost-reply retry', async () => {
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    seedFixtureUsers(fixture);
    const { dataRoot } = fixture;
    // The recovery works on a stopped deployment, where nothing else has the database open.
    fixture.core.close();
    fixture.workspace.close();

    const outputPath = join(createTempDir(), 'recovery.json');
    const expiresAt = '2026-12-28T20:00:00.000Z';
    const args = [
      'admin',
      'recover-access',
      '--data-root',
      dataRoot,
      '--owner-user-id',
      ownerId,
      '--expires-at',
      expiresAt,
      '--output',
      outputPath,
      '--confirm',
      `issue-server-admin-token:${ownerId}:${expiresAt}`,
    ];
    const first = await runOpenKitOperatorCli(args, { now: () => NOW, write() {} });
    const retry = await runOpenKitOperatorCli(args, { now: () => NOW, write() {} });
    if (!('tokenId' in first) || !('tokenId' in retry)) {
      throw new Error('Expected recovery summary.');
    }
    expect(retry.tokenId).toBe(first.tokenId);
    expect(retry.auditEventId).toBe(first.auditEventId);

    // Injecting a Workspace binding onto the server-admin recovery token must fail closed on retry.
    const checkDb = new Database(coreDbPath(dataRoot));
    try {
      checkDb
        .prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)')
        .run(first.tokenId, allocateEntityId('ws'));
    } finally {
      checkDb.close();
    }
    await expect(
      runOpenKitOperatorCli(args, { now: () => NOW, write() {} })
    ).rejects.toBeInstanceOf(AdminRecoveryError);
    await fixture.close();
  });

  it('reconciles narrowed workspace bindings, workspace-readonly changes, revoked tokens, and Channel revocation on whole restore', async () => {
    const ownerId = allocateEntityId('usr');
    const staged = createStorageFixture([ownerId]);
    const replaced = createStorageFixture([ownerId]);
    seedFixtureUsers(staged);
    seedFixtureUsers(replaced);
    const stagedDb = openCoreDb(staged.dataRoot);
    const replacedDb = openCoreDb(replaced.dataRoot);
    try {
      applyMigrations(stagedDb);
      applyMigrations(replacedDb);
      const wsA = 'ws_00000000-0000-7000-8000-000000000021';
      const wsB = 'ws_00000000-0000-7000-8000-000000000022';
      const narrowedTokenId = allocateEntityId('tok');
      const narrowedTokenHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
      const readonlyNarrowedId = allocateEntityId('tok');
      const readonlyNarrowedHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
      const revokedTokenId = allocateEntityId('tok');
      const revokedTokenHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
      const channelReadonlyId = allocateEntityId('tok');
      const channelReadonlyHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());

      for (const db of [stagedDb.sqlite, replacedDb.sqlite]) {
        const store = controlStoreFor(db);
        store.write((tx) => {
          insertOpenKitAccessTokenRecordInTx(tx, {
            tokenId: narrowedTokenId,
            tokenHash: narrowedTokenHash,
            ownerUserId: ownerId,
            scope: 'workspace',
            workspaceIds: [wsA, wsB],
            issuedAt: ISSUED_AT,
            expiresAt: EXPIRES_AT,
          });
          insertOpenKitAccessTokenRecordInTx(tx, {
            tokenId: readonlyNarrowedId,
            tokenHash: readonlyNarrowedHash,
            ownerUserId: ownerId,
            scope: 'workspace',
            workspaceIds: [wsA],
            issuedAt: ISSUED_AT,
            expiresAt: EXPIRES_AT,
          });
          insertOpenKitAccessTokenRecordInTx(tx, {
            tokenId: revokedTokenId,
            tokenHash: revokedTokenHash,
            ownerUserId: ownerId,
            scope: 'workspace-readonly',
            workspaceIds: [wsB],
            issuedAt: ISSUED_AT,
            expiresAt: EXPIRES_AT,
          });
          insertOpenKitAccessTokenRecordInTx(tx, {
            tokenId: channelReadonlyId,
            tokenHash: channelReadonlyHash,
            ownerUserId: ownerId,
            scope: 'workspace-readonly',
            workspaceIds: [wsA],
            issuedAt: ISSUED_AT,
            expiresAt: EXPIRES_AT,
            issuerRef: { kind: 'user', id: ownerId },
            principalRef: {
              kind: 'integration',
              id: channelReadonlyId,
              channel: { id: `chan-${randomUUID()}`, ends: CHANNEL_ENDS },
            },
          });
        });
      }

      // Post-backup changes in the replaced Core:
      // 1. narrowedTokenId loses wsB (keeps only wsA)
      // 2. readonlyNarrowedId narrows from workspace to workspace-readonly
      // 3. revokedTokenId is revoked
      replacedDb.sqlite
        .prepare('DELETE FROM token_workspaces WHERE token_id = ? AND workspace_id = ?')
        .run(narrowedTokenId, wsB);
      replacedDb.sqlite
        .prepare("UPDATE openkit_access_tokens SET scope = 'workspace-readonly' WHERE token_id = ?")
        .run(readonlyNarrowedId);
      controlStoreFor(replacedDb.sqlite).write((tx) =>
        revokeOpenKitAccessTokenRecordInTx(tx, revokedTokenId, NOW)
      );

      const replacedSnapshot = controlStoreFor(replacedDb.sqlite).read((tx) =>
        readAccessTokenSnapshotForRestoreInTx(tx, NOW, 'replaced')
      );
      const outcome = controlStoreFor(stagedDb.sqlite).write((tx) =>
        reconcileAccessTokensOnRestoreInTx(tx, replacedSnapshot, NOW)
      );

      expect(outcome.narrowedAccessTokens).toBe(2);
      expect(outcome.endedAccessTokens).toBe(2);

      const stagedStore = controlStoreFor(stagedDb.sqlite);
      expect(
        stagedStore.read((tx) => getOpenKitAccessTokenRecordInTx(tx, narrowedTokenId))
      ).toMatchObject({ status: 'active', scope: 'workspace', workspaceIds: [wsA] });
      expect(
        stagedStore.read((tx) => getOpenKitAccessTokenRecordInTx(tx, readonlyNarrowedId))
      ).toMatchObject({ status: 'active', scope: 'workspace-readonly', workspaceIds: [wsA] });
      expect(
        stagedStore.read((tx) => getOpenKitAccessTokenRecordInTx(tx, revokedTokenId))
      ).toMatchObject({ status: 'revoked', scope: 'workspace-readonly', workspaceIds: [wsB] });
      expect(
        stagedStore.read((tx) => getOpenKitAccessTokenRecordInTx(tx, channelReadonlyId))
      ).toMatchObject({ status: 'revoked', scope: 'workspace-readonly', workspaceIds: [wsA] });

      // A replaced Core with a damaged scope/binding contradiction must fail closed on restore snapshot.
      replacedDb.sqlite
        .prepare('DELETE FROM token_workspaces WHERE token_id = ?')
        .run(narrowedTokenId);
      expect(() =>
        controlStoreFor(replacedDb.sqlite).read((tx) =>
          readAccessTokenSnapshotForRestoreInTx(tx, NOW, 'replaced')
        )
      ).toThrow();
    } finally {
      stagedDb.sqlite.close();
      replacedDb.sqlite.close();
      await staged.close();
      await replaced.close();
    }
  });
});
