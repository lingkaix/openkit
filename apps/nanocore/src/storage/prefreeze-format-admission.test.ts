import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { ControlPendingCommandInputSchema } from '../runtime/pending-request-codecs.js';
import { readPendingRequest } from '../runtime/pending-requests.js';
import { applyNativeScopeMigrations } from './migrate.js';

const PENDING_COLUMNS =
  'request_id, workspace_id, thread_id, raising_turn_id, request_item_id, kind, requester_kind, responsible_user_id, state, claim, delivery, created_at, updated_at';

function pendingValues(requesterKind: string, requestId = 'request-1') {
  return [
    requestId,
    'ws-1',
    'thread-1',
    'turn-1',
    'item-1',
    'approval',
    requesterKind,
    'user-1',
    'pending',
    'unclaimed',
    'undelivered',
    '2026-12-20T00:00:00.000Z',
    '2026-12-20T00:00:00.000Z',
  ];
}

it('admits external-agent in the retained pending_requests requester CHECK', () => {
  const db = new Database(':memory:');
  try {
    applyNativeScopeMigrations(db, 'workspace');
    db.prepare(
      `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(...pendingValues('external-agent'));
    const row = db
      .prepare('SELECT requester_kind FROM pending_requests WHERE request_id = ?')
      .get('request-1') as { requester_kind: string };
    expect(row.requester_kind).toBe('external-agent');
  } finally {
    db.close();
  }
});

it('still refuses a requester kind outside the widened set', () => {
  const db = new Database(':memory:');
  try {
    applyNativeScopeMigrations(db, 'workspace');
    expect(() =>
      db
        .prepare(
          `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(...pendingValues('external-agent-typo'))
    ).toThrow(/CHECK/);
  } finally {
    db.close();
  }
});

it('refuses external-agent at the native raise codec while runtime issuance stays closed', () => {
  // The retained CHECK admits the value so pre-freeze data cannot be trapped, but principal
  // binding, Thread binding, revocation and delivery ship before runtime issuance opens.
  expect(() =>
    ControlPendingCommandInputSchema.parse({
      action: 'raise',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      input: {
        requestId: 'request-1',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        raisingTurnId: 'tu_00000000-0000-7000-8000-000000000001',
        requestItemId: 'it_00000000-0000-7000-8000-000000000001',
        kind: 'approval',
        requesterKind: 'external-agent',
        responsibleUserId: 'user-1',
        approval: { kind: 'permission', title: 't', description: 'd' },
        now: '2026-12-20T00:00:00.000Z',
      },
    })
  ).toThrow();
});

it('refuses a retained external-agent row at the owner decode boundary while delivery stays closed', () => {
  // DA-2 fail-closed: the retained row is legal data, but the closed-core reader rejects the
  // unknown core value instead of routing it through a default branch.
  const db = new Database(':memory:');
  try {
    applyNativeScopeMigrations(db, 'workspace');
    db.prepare(
      `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(...pendingValues('external-agent'));
    expect(() => readPendingRequest(db, 'request-1')).toThrow(/closed core value/);
  } finally {
    db.close();
  }
});

const WORKSPACE_MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../../drizzle/workspace', import.meta.url)
);

it('applies as an appended migration on a populated pre-migration root, preserving rows and rowids', () => {
  // Upgrade proof for the post-cutover path: a root that applied only the baseline keeps
  // every pending_requests row and rowid across the rebuild, the ledger then carries both
  // journal identities, and the widened CHECK admits external-agent while still refusing
  // values outside the set.
  const baselineOnly = mkdtempSync(join(tmpdir(), 'pfe-baseline-only-'));
  try {
    mkdirSync(join(baselineOnly, 'meta'), { recursive: true });
    copyFileSync(
      join(WORKSPACE_MIGRATIONS_FOLDER, '0000_baseline.sql'),
      join(baselineOnly, '0000_baseline.sql')
    );
    const journal = JSON.parse(
      readFileSync(join(WORKSPACE_MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')
    ) as { entries: unknown[] };
    journal.entries = journal.entries.slice(0, 1);
    writeFileSync(
      join(baselineOnly, 'meta', '_journal.json'),
      `${JSON.stringify(journal, null, 2)}\n`
    );

    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      applyNativeScopeMigrations(db, 'workspace', baselineOnly);
      db.prepare(
        `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(...pendingValues('worker'));
      db.prepare(
        `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(...pendingValues('automation', 'request-legacy-2'));
      const before = db
        .prepare('SELECT request_id AS id, rowid FROM pending_requests ORDER BY rowid')
        .all() as { id: string; rowid: number }[];
      expect(before.map((row) => row.id)).toEqual(['request-1', 'request-legacy-2']);
      // The pre-migration CHECK still refuses external-agent on the baseline-only root.
      expect(() =>
        db
          .prepare(
            `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(...pendingValues('external-agent', 'request-pre'))
      ).toThrow(/CHECK/);

      applyNativeScopeMigrations(db, 'workspace');

      const after = db
        .prepare(
          'SELECT request_id AS id, rowid, requester_kind AS kind FROM pending_requests ORDER BY rowid'
        )
        .all() as { id: string; rowid: number; kind: string }[];
      expect(after.map((row) => [row.id, row.rowid, row.kind])).toEqual([
        ['request-1', before[0]!.rowid, 'worker'],
        ['request-legacy-2', before[1]!.rowid, 'automation'],
      ]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(
        (
          db
            .prepare('SELECT created_at AS at FROM __drizzle_migrations ORDER BY created_at')
            .all() as unknown[]
        ).length
      ).toBe(2);
      expect(
        db
          .prepare(
            "SELECT type, name FROM sqlite_master WHERE name LIKE 'pending_requests%' ORDER BY type, name"
          )
          .all()
      ).toEqual([
        { type: 'index', name: 'pending_requests_goal_active_idx' },
        { type: 'index', name: 'pending_requests_thread_active_idx' },
        { type: 'index', name: 'pending_requests_thread_state_idx' },
        { type: 'table', name: 'pending_requests' },
        { type: 'trigger', name: 'pending_requests_goal_scope_insert' },
        { type: 'trigger', name: 'pending_requests_goal_scope_update' },
      ]);
      db.prepare(
        `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(...pendingValues('external-agent', 'request-upgraded'));
      expect(() =>
        db
          .prepare(
            `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(...pendingValues('external-agent-typo', 'request-typo'))
      ).toThrow(/CHECK/);
    } finally {
      db.close();
    }
  } finally {
    rmSync(baselineOnly, { recursive: true, force: true });
  }
});

it('keeps the goal-scope insert trigger live across the table rebuild', () => {
  // The recreated AFTER INSERT trigger must still backfill read_goal_id from the thread's
  // goal — the recreated objects are not inert copies.
  const db = new Database(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    applyNativeScopeMigrations(db, 'workspace');
    db.prepare("INSERT INTO goals VALUES ('goal-1', 'thread-1', '{}', 1)").run();
    db.prepare(
      `INSERT INTO pending_requests (${PENDING_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(...pendingValues('worker'));
    expect(
      db
        .prepare('SELECT read_goal_id AS goal FROM pending_requests WHERE request_id = ?')
        .get('request-1')
    ).toEqual({ goal: 'goal-1' });
  } finally {
    db.close();
  }
});
