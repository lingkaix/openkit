// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { prepareDatabases } from './boot-preparation.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import {
  coreDbPath,
  ensureLayout,
  ensureWorkspaceLayout,
  userDbPath,
  workspaceGenerationPath,
} from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { oldSecret } from './test-support/legacy-vault.js';

const at = '2026-12-01T00:00:00.000Z';

function previousJournal(root: string, scope: 'user' | 'core' | 'workspace') {
  const source = fileURLToPath(new URL(`../../drizzle/${scope}`, import.meta.url));
  const prior = join(root, scope);
  mkdirSync(join(prior, 'meta'), { recursive: true });
  const journal: { entries: { tag: string }[] } = JSON.parse(
    readFileSync(join(source, 'meta/_journal.json'), 'utf8')
  );
  const entries: typeof journal.entries = [];
  for (const entry of journal.entries) {
    if (entry.tag.endsWith('_vault_owner_records')) break;
    entries.push(entry);
    copyFileSync(join(source, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  return prior;
}

// A-STO-35, A-VLT-2. Run the shipped predecessor journal, close the owner, then upgrade its data.
it('keeps the items, grants, use history and memberships of a populated deployment', () => {
  const root = mkdtempSync(join(tmpdir(), 'owner-upgrade-'));
  try {
    for (const scope of ['core', 'workspace', 'user'] as const) {
      const prior = previousJournal(root, scope);
      const path = join(root, `${scope}.sqlite`);
      const db = new Database(path);
      const owner = scope === 'core' ? 'server' : scope;
      try {
        applyNativeScopeMigrations(db, scope, prior);
        if (scope === 'workspace')
          db.exec(
            `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES ('ws',1,1,'{"id":"ws"}')`
          );
        const insert = db.prepare(`INSERT INTO vault_references
          (reference_id, display_name, secret_kind, backend_kind, backend_locator, status,
           current_version, created_at, updated_at, login_provider, login_account_id, login_quarantined)
          VALUES (?, 'saved', ?, 'encrypted-file', ?, ?, 3, ?, ?, ?, ?, ?)`);
        const login = scope === 'user';
        insert.run(
          'current',
          login ? 'login' : scope === 'core' ? 'provider-subscription-oauth' : 'other',
          login ? null : 'locator',
          'active',
          at,
          at,
          login ? 'codex' : null,
          login ? 'account' : null,
          login ? 0 : null
        );
        insert.run('past', 'other', null, 'revoked', at, at, null, null, null);
        db.prepare(`INSERT INTO vault_grants (grant_id, vault_reference_id, issuance, reference_scope,
          reference_owner_id, reference_generation, allowed_injection_paths, lifetime, status, created_at)
          VALUES ('grant', 'past', 'target', ?, ?, 1, '["file"]', 'workspace', 'revoked', ?)`).run(
          owner,
          owner,
          at
        );
        if (!login) {
          db.prepare(`INSERT INTO vault_use_records (use_id, owner_scope, workspace_id, vault_reference_id,
            material_version, backend_kind, resolving_path, outcome, used_at, stop_requested_at)
            VALUES ('use', ?, ?, 'past', 3, 'encrypted-file', 'grant', 'succeeded', ?, ?)`).run(
            owner,
            scope === 'workspace' ? 'ws' : null,
            at,
            at
          );
        }
        if (scope === 'workspace') {
          db.prepare(`INSERT INTO workspace_members (workspace_id,user_id,status,joined_at,removed_at,created_at,updated_at)
            VALUES ('ws','owner','active',?,NULL,?,?), ('ws','prior','removed',?,?,?,?)`).run(
            at,
            at,
            at,
            at,
            at,
            at,
            at
          );
        }
      } finally {
        db.close();
      }
      const reopened = new Database(path);
      try {
        const guards = () =>
          reopened
            .prepare(`SELECT name FROM sqlite_schema WHERE type = 'trigger'
          OR name = 'vault_use_records_open_stop_wish_idx' ORDER BY name`)
            .pluck()
            .all();
        const original = guards();
        applyNativeScopeMigrations(reopened, scope);
        // The User journal introduces the use table, its stop index, and its owner guards together.
        const expected =
          scope === 'user'
            ? [
                ...original,
                'vault_use_records_open_stop_wish_idx',
                'vault_use_records_user_owner_insert',
                'vault_use_records_user_owner_update',
              ].sort()
            : original;
        expect(guards()).toEqual(expected);
        if (scope === 'user') {
          expect(() =>
            reopened
              .prepare(
                `INSERT INTO vault_use_records (use_id, owner_scope, workspace_id, vault_reference_id,
                resolving_path, outcome, used_at) VALUES ('bad-ws', 'user', 'ws_other', 'current', 'grant', 'succeeded', ?)`
              )
              .run(at)
          ).toThrow('User vault_use_records requires user owner_scope and null workspace_id.');
          expect(() =>
            reopened
              .prepare(
                `INSERT INTO vault_use_records (use_id, owner_scope, workspace_id, vault_reference_id,
                resolving_path, outcome, used_at) VALUES ('bad-scope', 'workspace', NULL, 'current', 'grant', 'succeeded', ?)`
              )
              .run(at)
          ).toThrow('User vault_use_records requires user owner_scope and null workspace_id.');
        }
        expect(
          reopened.prepare('SELECT * FROM vault_references ORDER BY reference_id').all()
        ).toMatchObject([
          {
            reference_id: 'current',
            status: 'active',
            current_version: 3,
            backend_locator: scope === 'user' ? null : 'locator',
            login_provider: scope === 'user' ? 'codex' : null,
            created_by_json: null,
            fields_json: '[{"id":"value","type":"concealed"}]',
            workers_may_hold: Number(scope === 'workspace'),
            people_may_see: 0,
          },
          { reference_id: 'past', status: 'revoked', ended_reason: null },
        ]);
        expect(reopened.prepare('SELECT * FROM vault_grants').get()).toMatchObject({
          grant_id: 'grant',
          status: 'revoked',
          ended_at: null,
        });
        expect(
          reopened.prepare('SELECT use_id, stop_requested_at FROM vault_use_records').all()
        ).toEqual(scope === 'user' ? [] : [{ use_id: 'use', stop_requested_at: at }]);
        expect(reopened.prepare('SELECT count(*) FROM vault_material').pluck().get()).toBe(0);
        if (scope === 'workspace') {
          expect(
            reopened
              .prepare('SELECT count(DISTINCT membership_id) FROM workspace_members')
              .pluck()
              .get()
          ).toBe(2);
          expect(() => reopened.exec('DELETE FROM workspace_members')).toThrow(
            'workspace_member_tombstone_required'
          );
        }
      } finally {
        reopened.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});

// A-STO-35, A-VLT-2 and A-VLT-7. The copy has only the previous journals and encrypted files.
it('upgrades a whole deployment with Server, Workspace and disabled User values before the first unlock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'upgrade-deployment-'));
  const dataRoot = join(root, 'deployment');
  const workspaceId = allocateEntityId('ws');
  const userId = allocateEntityId('usr');
  const masterKey = randomBytes(32);
  const vault = createVaultUnlockState({ dataRoot });
  const cwd = process.cwd();
  const original = join(root, 'drizzle');
  try {
    for (const scope of ['core', 'workspace', 'user'] as const) previousJournal(original, scope);
    process.chdir(root);
    ensureLayout(dataRoot);
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    ensureWorkspaceLayout(dataRoot, workspaceId);
    const workspacePath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    const userPath = userDbPath(dataRoot, userId);
    mkdirSync(dirname(userPath), { recursive: true });
    const core = new Database(coreDbPath(dataRoot));
    const workspace = new Database(workspacePath);
    const user = new Database(userPath);
    const arrange = () => {
      core
        .prepare(
          "INSERT INTO users(id,display_name,email,status,disabled_at) VALUES (?,'Example','example','disabled',?)"
        )
        .run(userId, at);
      core
        .prepare(
          "INSERT INTO workspace_registry(workspace_id,owner_user_id,status,lifecycle_state,active_db_generation,revision,created_at,updated_at) VALUES (?,?,'active','active',1,1,?,?)"
        )
        .run(workspaceId, userId, at, at);
      applyNativeScopeMigrations(workspace, 'workspace');
      workspace
        .prepare(
          'INSERT INTO control_workspaces(id,schema_version,revision,record_json) VALUES (?,1,1,?)'
        )
        .run(workspaceId, JSON.stringify({ id: workspaceId, kind: 'general' }));
      applyNativeScopeMigrations(user, 'user');
      return [
        oldSecret(core, dataRoot, masterKey, { ownerScope: 'server' }, { priorJournal: true }),
        oldSecret(
          workspace,
          dataRoot,
          masterKey,
          { ownerScope: 'workspace', workspaceId },
          { priorJournal: true }
        ),
        oldSecret(
          user,
          dataRoot,
          masterKey,
          { ownerScope: 'user', userId },
          { priorJournal: true }
        ),
      ];
    };
    const items = (() => {
      try {
        return arrange();
      } finally {
        core.close();
        workspace.close();
        user.close();
      }
    })();
    process.chdir(cwd);
    await prepareDatabases(dataRoot, {
      freshInitialization: false,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });
    for (const item of items) expect(existsSync(item.file)).toBe(true);
    const opened = await vault.unlock({ masterKey });
    for (const item of items) {
      expect(existsSync(item.file)).toBe(false);
      expect(Buffer.from(await opened.resolve(item.input)).equals(item.material)).toBe(true);
    }
  } finally {
    process.chdir(cwd);
    vault.lock();
    await shutdownCoreStorageClient(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
