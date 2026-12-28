import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { controlStoreFor, executeRunnerStatement, type StorageWriteTx } from './control-store.js';
import { executeRunnerIdempotencyReceiptDelete } from './core-write-operation-table.js';
import { applyNativeScopeMigrations } from './migrate.js';
import {
  pruneExpiredReceiptsInTx,
  pruneExpiredWorkGrantsInTx,
  RECEIPT_PRUNE_BATCH_LIMIT,
  selectEligibleExpiredReceiptKeysInTx,
} from './receipt-pruning.js';

function createPruneTestDb(): { db: Database.Database; tx: StorageWriteTx } {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE idempotency_requests (
      request_key TEXT PRIMARY KEY NOT NULL,
      command_name TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      response_kind TEXT NOT NULL,
      response_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      schema_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX idx_idempotency_due ON idempotency_requests(expires_at, request_key) WHERE expires_at IS NOT NULL;
    CREATE TABLE control_turns (
      id TEXT PRIMARY KEY NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE evidence_bundles (
      bundle_id TEXT PRIMARY KEY NOT NULL,
      retention_class TEXT NOT NULL
    );
    CREATE TABLE workspace_quarantine_records (
      quarantine_record_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      resolved_at TEXT,
      PRIMARY KEY (workspace_id, quarantine_record_id)
    );
    CREATE TABLE work_policy_statements (
      grant_id TEXT PRIMARY KEY NOT NULL,
      not_after_ms INTEGER
    );
    CREATE TABLE scoped_policy_grants (
      grant_id TEXT PRIMARY KEY NOT NULL
    );
    CREATE TABLE work_policy_grant_closures (
      grant_id TEXT PRIMARY KEY NOT NULL,
      audit_event_id TEXT NOT NULL,
      cause TEXT NOT NULL,
      actor_kind TEXT,
      actor_id TEXT,
      responsible_user_id TEXT,
      effective_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
  `);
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
  return { db, tx };
}

describe('receipt-pruning (S3 §4.5, §5.2, A-PRT-109/115-117)', () => {
  it('filters oldest pinned prepare receipts BEFORE taking the 256 batch limit so pins never starve cleanup', () => {
    const { db, tx } = createPruneTestDb();
    try {
      const nowIso = '2026-12-28T12:00:00.000Z';
      // 300 oldest rows are pinned open worker_environment.prepare turns!
      for (let i = 0; i < 300; i += 1) {
        const turnId = `trn_pin_${String(i).padStart(4, '0')}`;
        tx.run(`INSERT INTO control_turns VALUES (?, 'running')`, turnId);
        tx.run(
          `INSERT INTO idempotency_requests VALUES (?, 'worker_environment.prepare', ?, lower(hex(zeroblob(32))), 'turn', ?, '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 1)`,
          `key_pin_${String(i).padStart(4, '0')}`,
          `req_pin_${i}`,
          turnId
        );
      }
      // 270 newer expired ordinary rows follow behind the 300 pinned rows.
      for (let i = 0; i < 270; i += 1) {
        tx.run(
          `INSERT INTO idempotency_requests VALUES (?, 'thread.create', ?, lower(hex(zeroblob(32))), 'thread', ?, '2026-12-21T00:00:00.000Z', '2026-12-28T00:00:00.000Z', 1)`,
          `key_due_${String(i).padStart(4, '0')}`,
          `req_due_${i}`,
          `thr_${i}`
        );
      }
      // 1 permanent channel.inbound receipt (expires_at IS NULL) and 1 unexpired receipt.
      tx.run(
        `INSERT INTO idempotency_requests VALUES ('key_perm', 'channel.inbound', 'req_perm', lower(hex(zeroblob(32))), 'item', 'itm_1', '2026-12-01T00:00:00.000Z', NULL, 1)`
      );
      tx.run(
        `INSERT INTO idempotency_requests VALUES ('key_future', 'thread.create', 'req_fut', lower(hex(zeroblob(32))), 'thread', 'thr_fut', '2026-12-28T00:00:00.000Z', '2026-12-29T00:00:00.000Z', 1)`
      );

      const deleteBatch = (deleteNowIso: string, keys: readonly string[]) => {
        const placeholders = keys.map(() => '?').join(', ');
        return tx.run(
          `DELETE FROM idempotency_requests WHERE expires_at IS NOT NULL AND expires_at <= ? AND request_key IN (${placeholders})`,
          deleteNowIso,
          ...keys
        ).changes;
      };
      const firstPass = pruneExpiredReceiptsInTx(tx, {
        scope: 'workspace',
        nowIso,
        executePrivateDelete: deleteBatch,
      });
      expect(firstPass.skippedPinnedCount).toBe(300);
      expect(firstPass.deletedKeys).toHaveLength(RECEIPT_PRUNE_BATCH_LIMIT);
      expect(firstPass.hasMoreEligible).toBe(true);

      const secondPass = pruneExpiredReceiptsInTx(tx, {
        scope: 'workspace',
        nowIso,
        executePrivateDelete: deleteBatch,
      });
      expect(secondPass.deletedKeys).toHaveLength(14);
      expect(secondPass.hasMoreEligible).toBe(false);

      // Once a pinned prepare Turn finishes, its receipt becomes eligible immediately (no new 7-day window).
      tx.run(`UPDATE control_turns SET status = 'completed' WHERE id = 'trn_pin_0000'`);
      const afterTerminal = pruneExpiredReceiptsInTx(tx, {
        scope: 'workspace',
        nowIso,
        executePrivateDelete: deleteBatch,
      });
      expect(afterTerminal.deletedKeys).toEqual(['key_pin_0000']);

      // Permanent and unexpired rows remain untouched.
      const remainingSpecial = tx.all<{ request_key: string }>(
        `SELECT request_key FROM idempotency_requests WHERE request_key IN ('key_perm', 'key_future') ORDER BY request_key`
      );
      expect(remainingSpecial.map((r) => r.request_key)).toEqual(['key_future', 'key_perm']);
    } finally {
      db.close();
    }
  });

  it('blocks physical deletion under legal-hold and fails closed on damaged prepare proof', () => {
    const { db, tx } = createPruneTestDb();
    try {
      tx.run(
        `INSERT INTO idempotency_requests VALUES ('key_1', 'thread.create', 'req_1', lower(hex(zeroblob(32))), 'thread', 'thr_1', '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z', 1)`
      );
      tx.run(`INSERT INTO evidence_bundles VALUES ('evb_1', 'legal-hold')`);

      const held = selectEligibleExpiredReceiptKeysInTx(tx, {
        scope: 'workspace',
        nowIso: '2026-12-28T12:00:00.000Z',
      });
      expect(held.eligibleKeys).toEqual([]);

      // Release hold -> becomes eligible.
      tx.run(`DELETE FROM evidence_bundles`);
      const released = selectEligibleExpiredReceiptKeysInTx(tx, {
        scope: 'workspace',
        nowIso: '2026-12-28T12:00:00.000Z',
      });
      expect(released.eligibleKeys).toEqual(['key_1']);

      // Missing Turn for a prepare receipt is a damaged proof and must NOT be skipped silently.
      tx.run(
        `INSERT INTO idempotency_requests VALUES ('key_bad_prep', 'worker_environment.prepare', 'req_bad', lower(hex(zeroblob(32))), 'turn', 'trn_missing', '2026-12-19T00:00:00.000Z', '2026-12-26T00:00:00.000Z', 1)`
      );
      expect(() =>
        selectEligibleExpiredReceiptKeysInTx(tx, {
          scope: 'workspace',
          nowIso: '2026-12-28T12:00:00.000Z',
        })
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('settles deferred expired work grants using the actual bound as effective_at and respects legal-hold', () => {
    const { db, tx } = createPruneTestDb();
    try {
      const boundIso = '2026-12-28T01:00:00.000Z';
      const boundMs = Date.parse(boundIso);
      const laterMs = Date.parse('2026-12-28T05:00:00.000Z');
      tx.run(`INSERT INTO work_policy_statements VALUES ('aud_g1', ?)`, boundMs);
      tx.run(`INSERT INTO scoped_policy_grants VALUES ('aud_g1')`);

      // Under legal-hold: closure link is recorded with actual bound, live row stays physically present.
      const heldResult = pruneExpiredWorkGrantsInTx(tx, {
        nowMs: laterMs,
        auditEventId: allocateEntityId('aud'),
        legalHold: true,
      });
      expect(heldResult.settledGrantIds).toEqual(['aud_g1']);
      expect(heldResult.deletedLiveRows).toBe(0);
      const closure = tx.get<{ effective_at: string; cause: string }>(
        `SELECT effective_at, cause FROM work_policy_grant_closures WHERE grant_id = 'aud_g1'`
      );
      expect(closure).toEqual({ effective_at: boundIso, cause: 'expired' });
      expect(
        tx.get(`SELECT grant_id FROM scoped_policy_grants WHERE grant_id = 'aud_g1'`)
      ).toBeTruthy();

      // Once hold releases, live row is physically deleted.
      const releasedResult = pruneExpiredWorkGrantsInTx(tx, {
        nowMs: laterMs + 1000,
        auditEventId: allocateEntityId('aud'),
        legalHold: false,
      });
      expect(releasedResult.deletedLiveRows).toBe(1);
      expect(
        tx.get(`SELECT grant_id FROM scoped_policy_grants WHERE grant_id = 'aud_g1'`)
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('enforces the ControlStore runner-only DELETE barrier on idempotency_requests (S3 §4.5 #4, §5.2)', () => {
    const db = new Database(':memory:');
    try {
      applyNativeScopeMigrations(db, 'workspace');
      const store = controlStoreFor(db);
      const expiredIso = '2026-12-20T00:00:00.000Z';
      const nowIso = '2026-12-28T00:00:00.000Z';
      const futureIso = '2027-01-05T00:00:00.000Z';

      // Insert one expired receipt, one live receipt, and one lifecycle_original_commits row via runner INSERT.
      store.write((tx) => {
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'workspace.update', 'r1', '{}', 'h1', 'ws', 'ws_1', ?, ?)`,
          ['key-expired', expiredIso, expiredIso]
        );
        executeRunnerStatement(
          tx,
          [{ table: 'idempotency_requests', action: 'INSERT' }],
          `INSERT INTO idempotency_requests (
             request_key, command_name, request_id, scope_json, input_hash,
             response_kind, response_id, created_at, expires_at
           ) VALUES (?, 'workspace.update', 'r2', '{}', 'h2', 'ws', 'ws_1', ?, ?)`,
          ['key-live', nowIso, futureIso]
        );
        executeRunnerStatement(
          tx,
          [{ table: 'lifecycle_original_commits', action: 'INSERT' }],
          `INSERT INTO lifecycle_original_commits (
             original_key, owner_module, object_name, edge_id, committed_state,
             intent_json, receipt_digest, committed_at
           ) VALUES ('orig-1', 'Workspace', 'Workspace', 'W1', 'Active', '{}', 'sha256:abc', ?)`,
          [expiredIso]
        );
      });

      // 1. Direct participant DELETE on idempotency_requests FAILS at lifecycle barrier!
      expect(() =>
        store.write((tx) => {
          tx.run(`DELETE FROM idempotency_requests WHERE request_key = 'key-expired'`);
        })
      ).toThrow(/LIFECYCLE_BARRIER:idempotency_requests:DELETE/);

      // 2. Direct participant DELETE on lifecycle_original_commits FAILS at lifecycle barrier!
      expect(() =>
        store.write((tx) => {
          tx.run(`DELETE FROM lifecycle_original_commits WHERE original_key = 'orig-1'`);
        })
      ).toThrow(/LIFECYCLE_BARRIER:lifecycle_original_commits:DELETE/);

      // 3. Generic executeRunnerStatement NEVER grants DELETE (even if cast at runtime)!
      expect(() =>
        store.write((tx) => {
          executeRunnerStatement(
            tx,
            [{ table: 'idempotency_requests', action: 'DELETE' as 'INSERT' }],
            `DELETE FROM idempotency_requests WHERE request_key = 'key-expired'`,
            []
          );
        })
      ).toThrow();

      // 4. Failed runner delete (e.g. >256 keys) aborts tx and leaves permit closed (cannot reuse after failure).
      const tooManyKeys = Array.from({ length: 257 }, (_, i) => `k-${i}`);
      expect(() =>
        store.write((tx) => {
          try {
            executeRunnerIdempotencyReceiptDelete(tx, nowIso, tooManyKeys);
          } catch {
            // Attempting a participant DELETE after failure MUST STILL FAIL!
            tx.run(`DELETE FROM idempotency_requests WHERE request_key = 'key-expired'`);
          }
        })
      ).toThrow();

      // 5. Private runner delete removes ONLY expired key <= nowIso, leaves live key and lifecycle_original_commits intact!
      const deleted = store.write((tx) => {
        const res = executeRunnerIdempotencyReceiptDelete(tx, nowIso, ['key-expired', 'key-live']);
        return res.changes;
      });
      expect(deleted).toBe(1);
      const remainingKeys = db
        .prepare(`SELECT request_key FROM idempotency_requests ORDER BY request_key`)
        .all() as Array<{ request_key: string }>;
      expect(remainingKeys.map((r) => r.request_key)).toEqual(['key-live']);
      expect(db.prepare(`SELECT original_key FROM lifecycle_original_commits`).all()).toHaveLength(
        1
      );
    } finally {
      db.close();
    }
  });
});
