// openkit-test-platform: posix
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { applyNativeScopeMigrations } from './migrate.js';

const at = '2026-12-01T00:00:00.000Z';

function previousJournal(
  root: string,
  scope: 'user' | 'core' | 'workspace',
  before = '_vault_owner_records'
) {
  const source = fileURLToPath(new URL(`../../drizzle/${scope}`, import.meta.url));
  const prior = join(root, scope);
  mkdirSync(join(prior, 'meta'), { recursive: true });
  const journal: { entries: { tag: string }[] } = JSON.parse(
    readFileSync(join(source, 'meta/_journal.json'), 'utf8')
  );
  const entries: typeof journal.entries = [];
  for (const entry of journal.entries) {
    if (entry.tag.endsWith(before)) break;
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
        // The Policy journals add immutable records in Core and Workspace. All three own settings.
        const expected = [
          ...original,
          'config_heads_initial_insert_check',
          'config_heads_advance_check',
          'config_heads_no_delete',
          'config_revisions_no_update',
          'config_revisions_no_delete',
          ...(scope === 'user'
            ? [
                'vault_use_records_open_stop_wish_idx',
                'vault_use_records_user_owner_insert',
                'vault_use_records_user_owner_update',
              ]
            : [
                'policy_heads_initial_insert_check',
                'policy_heads_advance_check',
                'policy_heads_no_delete',
                ...(scope === 'workspace' ? ['policy_revisions_workspace_owner_insert'] : []),
                ...[
                  'policy_revisions',
                  'policy_revision_groups',
                  'policy_revision_group_members',
                  'policy_revision_statements',
                  'policy_revision_statement_subjects',
                  'policy_revision_statement_actions',
                  'policy_revision_statement_resources',
                  'policy_revision_bindings',
                  'policy_revision_permissions',
                  'policy_revision_permission_values',
                  'policy_revision_agent_principals',
                ].flatMap((table) => [`${table}_no_update`, `${table}_no_delete`]),
              ]),
        ].sort();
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

it.each(['core', 'workspace', 'user'] as const)(
  'preserves %s uses, delivery evidence and open stop requests across the owner table rebuild',
  (scope) => {
    const root = mkdtempSync(join(tmpdir(), 'use-upgrade-'));
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, scope, previousJournal(root, scope, '_drop_old_vault_forms'));
      if (scope === 'workspace')
        db.exec(
          `INSERT INTO control_workspaces (id,schema_version,revision,record_json) VALUES ('ws',1,1,'{"id":"ws"}')`
        );
      const columns =
        'use_id, owner_scope, workspace_id, vault_reference_id, resolving_path, outcome, used_at, holder_kind, holder_id, launch_id, delivered_at, delivery_proof_json, stop_requested_at, holder_ended_at, holder_end_proof';
      const insert = db.prepare(
        `INSERT INTO vault_use_records (${columns}) VALUES (?, ?, ?, 'item', ?, 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const owner = scope === 'core' ? 'server' : scope;
      const ws = scope === 'workspace' ? 'ws' : null;
      insert.run(
        'worker',
        owner,
        ws,
        'grant',
        at,
        'worker',
        'attempt',
        'launch',
        at,
        '{"kind":"host-file"}',
        at,
        null,
        null
      );
      insert.run(
        'program',
        owner,
        ws,
        'grant',
        at,
        'program',
        'session',
        null,
        at,
        null,
        null,
        at,
        'exit'
      );
      insert.run(
        'display',
        owner,
        ws,
        'person',
        at,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null
      );
      const uses = () =>
        db.prepare(`SELECT ${columns} FROM vault_use_records ORDER BY use_id`).all();
      const before = uses();
      applyNativeScopeMigrations(db, scope);
      expect(uses()).toEqual(before);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(() => db.exec("UPDATE vault_use_records SET holder_kind = 'person'")).toThrow(/CHECK/);
      expect(() => db.exec("UPDATE vault_use_records SET resolving_path = 'other'")).toThrow(
        /CHECK/
      );
      expect(
        db
          .prepare(
            `SELECT use_id FROM vault_use_records INDEXED BY vault_use_records_open_stop_wish_idx WHERE stop_requested_at IS NOT NULL AND holder_ended_at IS NULL`
          )
          .pluck()
          .all()
      ).toEqual(['worker']);
    } finally {
      db.close();
      rmSync(root, { recursive: true });
    }
  }
);
