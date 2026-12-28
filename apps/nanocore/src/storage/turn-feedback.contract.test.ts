import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  appendTurnFeedbackInTx,
  readTurnFeedbackInTx,
  restoreTurnFeedbackInTx,
  verifyTurnFeedbackTableInTx,
} from '../history/feedback.js';
import { historyCopy } from '../history/history-copy.js';
import type { StorageWriteTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';

const WORKSPACE_S3_SQL = readFileSync(
  resolve(process.cwd(), 'drizzle/workspace/0013_s3_storage_formats_and_lifetime.sql'),
  'utf8'
);

function execMigrationSql(db: Database.Database, sqlText: string): void {
  for (const statement of sqlText.split('--> statement-breakpoint')) {
    const trimmed = statement.trim();
    if (trimmed.length > 0) db.exec(trimmed);
  }
}

function openFeedbackTestDb(): {
  db: Database.Database;
  tx: StorageWriteTx;
  workspaceId: string;
  turnId: string;
} {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, 'workspace');
  execMigrationSql(db, WORKSPACE_S3_SQL);

  const workspaceId = allocateEntityId('ws');
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');

  db.prepare(
    `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
     VALUES (?, 1, 1, '{}')`
  ).run(workspaceId);
  db.prepare(
    `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
     VALUES (?, ?, 'active', 1, 1, '{}')`
  ).run(threadId, workspaceId);
  db.prepare(
    `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
     VALUES (?, ?, 'Completed', 1, 1, ?)`
  ).run(turnId, threadId, JSON.stringify({ agentId: 'worker-alpha' }));

  const tx: StorageWriteTx = {
    get: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).all(...params) as TRow[],
    run: (sqlText: string, ...params: unknown[]) => {
      const info = db.prepare(sqlText).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
  return { db, tx, workspaceId, turnId };
}

describe('turn_feedback (S3 §§4.2, 4.5, 5.2, Verdict R1 #4)', () => {
  it('replays R after clear S and receipt pruning without appending or undoing S, conflicts on changed R, and allows new ID to resubmit good', () => {
    const { db, tx, workspaceId, turnId } = openFeedbackTestDb();
    try {
      const userId = allocateEntityId('usr');
      const actor = { kind: 'user' as const, id: userId };
      const reqR = randomUUID();
      const reqS = randomUUID();
      const reqT = randomUUID();

      // 1. Submit good under R (reply assumed lost).
      const first = appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: reqR,
        actor,
        rating: 'good',
        note: 'Helpful',
        submittedAt: '2026-12-28T01:00:00.000Z',
      });
      expect(first.inserted).toBe(true);
      expect(first.response).toMatchObject({
        turnId,
        agentId: 'worker-alpha',
        rating: 'good',
        note: 'Helpful',
      });

      // 2. Clear under S.
      const cleared = appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: reqS,
        actor,
        rating: null,
        note: null,
        submittedAt: '2026-12-28T01:05:00.000Z',
      });
      expect(cleared.inserted).toBe(true);
      expect(cleared.response.rating).toBeNull();
      expect(cleared.response.note).toBeNull();
      expect(cleared.response.history).toHaveLength(2);

      // 3. After R's receipt is pruned, retry R with exact same actor, rating, note ->
      //    no append and S (null, null) stays current!
      const replayR = appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: reqR,
        actor,
        rating: 'good',
        note: 'Helpful',
        submittedAt: '2026-12-28T09:00:00.000Z',
      });
      expect(replayR.inserted).toBe(false);
      expect(replayR.response.rating).toBeNull();
      expect(replayR.response.note).toBeNull();
      expect(replayR.response.history).toHaveLength(2);

      // 4. Changed R (different rating, note, or actor) conflicts!
      expect(() =>
        appendTurnFeedbackInTx(tx, {
          workspaceId,
          turnId,
          requestId: reqR,
          actor,
          rating: 'bad',
          note: 'Helpful',
          submittedAt: '2026-12-28T09:01:00.000Z',
        })
      ).toThrow();
      expect(() =>
        appendTurnFeedbackInTx(tx, {
          workspaceId,
          turnId,
          requestId: reqR,
          actor: { kind: 'user', id: allocateEntityId('usr') },
          rating: 'good',
          note: 'Helpful',
          submittedAt: '2026-12-28T09:02:00.000Z',
        })
      ).toThrow();

      // 5. Intentional new request ID T can resubmit good.
      const resubmit = appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: reqT,
        actor,
        rating: 'good',
        note: 'Helpful',
        submittedAt: '2026-12-28T09:05:00.000Z',
      });
      expect(resubmit.inserted).toBe(true);
      expect(resubmit.response.rating).toBe('good');
      expect(resubmit.response.history).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it('retains exact ordinal order on timestamp ties and preserves legacy null-requestId history without proving retries fresh', () => {
    const { db, tx, workspaceId, turnId } = openFeedbackTestDb();
    try {
      const userId = allocateEntityId('usr');
      const actor = { kind: 'user' as const, id: userId };
      const sameTime = '2026-12-28T02:00:00.000Z';

      // Historical entry without request_id (migrated from pre-requestId feedback).
      tx.run(
        `INSERT INTO turn_feedback (
           turn_id, ordinal, schema_version, request_id,
           actor_kind, actor_id, responsible_user_id,
           submitted_at, rating, note, extensions_json
         ) VALUES (?, 0, 1, NULL, 'user', ?, NULL, ?, 'good', 'Legacy', NULL)`,
        turnId,
        userId,
        sameTime
      );

      // Two concurrent ties with identical timestamp preserve exact ordinal order.
      appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: randomUUID(),
        actor,
        rating: 'bad',
        note: 'Tie-1',
        submittedAt: sameTime,
      });
      appendTurnFeedbackInTx(tx, {
        workspaceId,
        turnId,
        requestId: randomUUID(),
        actor,
        rating: 'good',
        note: 'Tie-2',
        submittedAt: sameTime,
      });

      const read = readTurnFeedbackInTx(tx, turnId);
      expect(read?.history.map((e) => e.note)).toEqual(['Legacy', 'Tie-1', 'Tie-2']);
      expect(read?.rating).toBe('good');

      // An expired receipt with no matching row refuses (never treats uncertain effect as fresh).
      expect(() =>
        appendTurnFeedbackInTx(tx, {
          workspaceId,
          turnId,
          requestId: randomUUID(),
          actor,
          rating: 'good',
          note: 'Uncertain',
          submittedAt: sameTime,
          expiredReceipt: {
            requestKey: 'k',
            commandName: 'turn.feedback',
            requestId: randomUUID(),
            scopeJson: '{}',
            inputHash: 'a'.repeat(64),
            responseKind: 'turn',
            responseId: turnId,
            createdAt: sameTime,
            expiresAt: sameTime,
          },
        })
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('carries forward later feedback during restore and refuses contradictory overlapping ordinals', () => {
    const backup = openFeedbackTestDb();
    const live = openFeedbackTestDb();
    try {
      // Align IDs between backup and live DBs.
      const userId = allocateEntityId('usr');
      const actor = { kind: 'user' as const, id: userId };
      const sharedTurnId = backup.turnId;
      const sharedWsId = backup.workspaceId;
      const sharedThreadId = allocateEntityId('th');
      live.db.exec(
        'DELETE FROM control_turns; DELETE FROM control_threads; DELETE FROM control_workspaces;'
      );
      live.db
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
           VALUES (?, 1, 1, '{}')`
        )
        .run(sharedWsId);
      live.db
        .prepare(
          `INSERT INTO control_threads (id, workspace_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'active', 1, 1, '{}')`
        )
        .run(sharedThreadId, sharedWsId);
      live.db
        .prepare(
          `INSERT INTO control_turns (id, thread_id, status, schema_version, revision, record_json)
           VALUES (?, ?, 'Completed', 1, 1, '{"agentId":"worker-alpha"}')`
        )
        .run(sharedTurnId, sharedThreadId);

      const req0 = randomUUID();
      const req1 = randomUUID();
      // Both backup and live share ordinal 0.
      appendTurnFeedbackInTx(backup.tx, {
        workspaceId: sharedWsId,
        turnId: sharedTurnId,
        requestId: req0,
        actor,
        rating: 'good',
        note: 'Before backup',
        submittedAt: '2026-12-28T01:00:00.000Z',
      });
      appendTurnFeedbackInTx(live.tx, {
        workspaceId: sharedWsId,
        turnId: sharedTurnId,
        requestId: req0,
        actor,
        rating: 'good',
        note: 'Before backup',
        submittedAt: '2026-12-28T01:00:00.000Z',
      });
      // Live later cleared feedback at ordinal 1.
      appendTurnFeedbackInTx(live.tx, {
        workspaceId: sharedWsId,
        turnId: sharedTurnId,
        requestId: req1,
        actor,
        rating: null,
        note: null,
        submittedAt: '2026-12-28T02:00:00.000Z',
      });

      restoreTurnFeedbackInTx(backup.tx, live.tx);
      verifyTurnFeedbackTableInTx(backup.tx);
      const conversationsOwner = historyCopy.find((entry) => entry.name === 'conversations');
      expect(conversationsOwner?.tables).toContain('turn_feedback');
      const afterRestore = readTurnFeedbackInTx(backup.tx, sharedTurnId);
      expect(afterRestore?.rating).toBeNull();
      expect(afterRestore?.history).toHaveLength(2);

      // Contradictory ordinal 0 refuses restore.
      live.db
        .prepare(`UPDATE turn_feedback SET rating = 'bad' WHERE turn_id = ? AND ordinal = 0`)
        .run(sharedTurnId);
      expect(() => restoreTurnFeedbackInTx(backup.tx, live.tx)).toThrow(/contradicts/);
    } finally {
      backup.db.close();
      live.db.close();
    }
  });
});
