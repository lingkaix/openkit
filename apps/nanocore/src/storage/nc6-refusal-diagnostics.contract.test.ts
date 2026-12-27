// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { mapWorkspaceRestoreAuthorityToEvidence } from '../auth/membership-copy.js';
import { projectOperationError } from '../operation-error.js';
import {
  CONTROL_STORE_BUDGET,
  ControlStore,
  ControlStoreBusyError,
  configureOwnedSqlite,
} from './control-store.js';
import { deserializeStorageError, serializeStorageError } from './core-write-operation-table.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSyntheticDb(): {
  readonly dir: string;
  readonly dbPath: string;
  readonly sqlite: Database.Database;
} {
  const dir = mkdtempSync(join(tmpdir(), 'openkit-nc6-diag-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'synthetic.sqlite');
  const sqlite = new Database(dbPath);
  configureOwnedSqlite(sqlite);
  sqlite.exec('CREATE TABLE nc6_items (id TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL)');
  return { dir, dbPath, sqlite };
}

function busyWaitSync(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // Synchronous CPU spin to trigger ControlStore synchronous read budget deterministically.
  }
}

describe('NC6 content-free storage refusal diagnostics and M2/M3 restore join guards (e0c8f47e)', () => {
  it('keeps production CONTROL_STORE_BUDGET thresholds unchanged', () => {
    expect(CONTROL_STORE_BUDGET).toEqual({
      checkpointBytes: 8 * 1024 * 1024,
      checkpointAgeMs: 1000,
      maxWalBytes: 32 * 1024 * 1024,
      maxWalAgeMs: 5000,
      maxReadMs: 250,
    });
  });

  it('produces distinct content-free diagnostics for slow read, pinned-reader denied write, and recovery after release while preserving public 503 semantics', () => {
    const { dbPath, sqlite } = makeSyntheticDb();
    const store = new ControlStore(sqlite, {
      checkpointBytes: 8 * 1024 * 1024,
      checkpointAgeMs: 25,
      maxWalBytes: 32 * 1024 * 1024,
      maxWalAgeMs: 60,
      maxReadMs: 35,
    });

    try {
      // Seed one committed row.
      store.write((tx) => {
        tx.run('INSERT INTO nc6_items (id, note) VALUES (?, ?)', 'item-1', 'seed');
      });

      // 1. Distinguishing input A: slow read exceeding maxReadMs -> read_budget_exceeded (NOT checkpoint pressure!).
      let slowReadError: unknown;
      try {
        store.read((tx) => {
          tx.get('SELECT id FROM nc6_items WHERE id = ?', 'item-1');
          busyWaitSync(50);
          return 'ok';
        });
      } catch (error) {
        slowReadError = error;
      }
      expect(slowReadError).toBeInstanceOf(ControlStoreBusyError);
      const readWire = serializeStorageError(
        slowReadError,
        'workspace.lifecycle.restore-preflight-read'
      );
      expect(readWire.kind).toBe('ControlStoreBusyError');
      if (readWire.kind === 'ControlStoreBusyError') {
        expect(readWire.message).not.toContain('checkpoint pressure');
        expect(readWire.diagnostic).toMatchObject({
          operation: 'workspace.lifecycle.restore-preflight-read',
          mode: 'read',
          limitingCondition: 'read_budget_exceeded',
          configuredBound: 35,
          checkpointProgress: { available: false },
        });
        expect(readWire.diagnostic?.actualValue).toBeGreaterThanOrEqual(35);
      }
      const readMain = deserializeStorageError(readWire);
      expect(readMain).toBeInstanceOf(ControlStoreBusyError);
      expect(projectOperationError(readMain)).toMatchObject({
        code: 'operation_storage_unavailable',
        status: 503,
      });

      // 2. Distinguishing input B: pinned external reader holds WAL past maxWalAgeMs -> wal_pressure_age with checkpoint progress.
      const pinnedReader = new Database(dbPath, { readonly: true });
      try {
        pinnedReader.exec('BEGIN');
        pinnedReader.prepare('SELECT count(*) AS c FROM nc6_items').get();

        // Write a second row so WAL holds frames newer than pinnedReader's snapshot.
        store.write((tx) => {
          tx.run('INSERT INTO nc6_items (id, note) VALUES (?, ?)', 'item-2', 'pinned-wal');
        });
        busyWaitSync(75);

        let pinnedWriteError: unknown;
        try {
          store.write((tx) => {
            tx.run('INSERT INTO nc6_items (id, note) VALUES (?, ?)', 'item-3', 'must-not-commit');
          });
        } catch (error) {
          pinnedWriteError = error;
        }
        expect(pinnedWriteError).toBeInstanceOf(ControlStoreBusyError);
        const writeWire = serializeStorageError(
          pinnedWriteError,
          'workspace.lifecycle.restore-activate'
        );
        expect(writeWire.kind).toBe('ControlStoreBusyError');
        if (writeWire.kind === 'ControlStoreBusyError') {
          expect(writeWire.diagnostic).toMatchObject({
            operation: 'workspace.lifecycle.restore-activate',
            mode: 'write',
            limitingCondition: 'wal_pressure_age',
            configuredBound: 60,
          });
          expect(writeWire.diagnostic?.actualValue).toBeGreaterThanOrEqual(60);
          expect(writeWire.diagnostic?.checkpointProgress.available).toBe(true);
          if (writeWire.diagnostic?.checkpointProgress.available) {
            expect(writeWire.diagnostic.checkpointProgress.walBytes).toBeGreaterThan(0);
            expect(writeWire.diagnostic.checkpointProgress.walAgeMs).toBeGreaterThanOrEqual(60);
            expect(writeWire.diagnostic.checkpointProgress.loggedFrames).toBeGreaterThan(0);
            expect(writeWire.diagnostic.checkpointProgress.copiedFrames).not.toBeNull();
          }
        }
        const writeMain = deserializeStorageError(writeWire);
        expect(writeMain).toBeInstanceOf(ControlStoreBusyError);
        expect(projectOperationError(writeMain)).toMatchObject({
          code: 'operation_storage_unavailable',
          status: 503,
        });

        // Confirm refused write did NOT commit item-3.
        const absent = store.read((tx) =>
          tx.get('SELECT id FROM nc6_items WHERE id = ?', 'item-3')
        );
        expect(absent).toBeUndefined();
      } finally {
        pinnedReader.exec('COMMIT');
        pinnedReader.close();
      }

      // 3. Distinguishing input C: once reader releases, checkpoint clears and write succeeds immediately.
      store.write((tx) => {
        tx.run('INSERT INTO nc6_items (id, note) VALUES (?, ?)', 'item-3', 'after-release');
      });
      const recovered = store.read((tx) =>
        tx.get<{ readonly note: string }>('SELECT note FROM nc6_items WHERE id = ?', 'item-3')
      );
      expect(recovered?.note).toBe('after-release');

      // 4. Distinguishing input D: expired deadline before admission -> deadline_exceeded (distinct from WAL pressure).
      let deadlineError: unknown;
      try {
        store.write(
          (tx) => {
            tx.run('INSERT INTO nc6_items (id, note) VALUES (?, ?)', 'item-4', 'never');
          },
          { deadline: deadlineFromTimeoutMs(0) }
        );
      } catch (error) {
        deadlineError = error;
      }
      expect(deadlineError).toBeInstanceOf(ControlStoreBusyError);
      const deadlineWire = serializeStorageError(
        deadlineError,
        'workspace.lifecycle.restore-start'
      );
      expect(deadlineWire.kind).toBe('ControlStoreBusyError');
      if (deadlineWire.kind === 'ControlStoreBusyError') {
        expect(deadlineWire.diagnostic?.limitingCondition).toBe('deadline_exceeded');
        expect(deadlineWire.diagnostic?.mode).toBe('write');
        expect(deadlineWire.diagnostic?.configuredBound).toBeNull();
      }
      try {
        store.read(() => 'unreachable', { deadline: deadlineFromTimeoutMs(0) });
        throw new Error('An expired read must not start.');
      } catch (error) {
        expect(serializeStorageError(error, 'workspace.lifecycle.restore-preflight')).toMatchObject(
          {
            kind: 'ControlStoreBusyError',
            diagnostic: {
              mode: 'read',
              limitingCondition: 'deadline_exceeded',
              configuredBound: null,
            },
          }
        );
      }
    } finally {
      store.closeClean();
    }
  });

  it('redacts payloads, names, paths, SQL, IDs, and raw exceptions from ControlStoreBusyError serialization', () => {
    const sentinel = 'SECRET_PAYLOAD_NC6_999';
    const leakedCause = new Error(
      `SELECT material FROM vault_material WHERE token = "${sentinel}" at /srv/openkit/core.sqlite ws_019b`
    );
    const busyError = new ControlStoreBusyError({
      cause: leakedCause,
      diagnostic: {
        mode: 'write',
        limitingCondition: 'sqlite_lock_busy',
        actualValue: null,
        configuredBound: 5000,
        checkpointProgress: { available: false },
      },
    });
    const wire = serializeStorageError(busyError, `bad/op/${sentinel}/ws_019b`);
    const json = JSON.stringify(wire);
    expect(json).not.toContain(sentinel);
    expect(json).not.toContain('/srv/openkit');
    expect(json).not.toContain('SELECT material');
    expect(json).not.toContain('ws_019b');
    expect(wire.kind).toBe('ControlStoreBusyError');
    if (wire.kind === 'ControlStoreBusyError') {
      expect(wire.diagnostic?.operation).toBe('storage');
      expect(wire.diagnostic?.limitingCondition).toBe('sqlite_lock_busy');
      expect(wire.diagnostic?.configuredBound).toBe(5000);
    }
    const projected = projectOperationError(deserializeStorageError(wire));
    expect(JSON.stringify(projected)).not.toContain(sentinel);
    expect(projected).toMatchObject({
      code: 'operation_storage_unavailable',
      status: 503,
    });
  });

  it('M2 authority adapter blocks publication on both blocked and unknown M2 statuses and never bypasses M2 decisions', () => {
    const wsId = 'ws_019b1111-1111-7000-8000-000000000001';
    const ownerId = 'usr_019b1111-1111-7000-8000-000000000002';
    // A-IDN-22, A-POL-35. A current account alone cannot supply a missing membership.
    const inviteeId = 'usr_019b1111-1111-7000-8000-000000000003';
    const at = '2026-12-27T00:00:00.000Z';
    const owner = {
      workspace_id: wsId,
      user_id: ownerId,
      status: 'active' as const,
      invitation_id: null,
      joined_at: at,
      removed_at: null,
      revision: 1,
      created_at: at,
      updated_at: at,
    };
    const invitation = {
      invitation_id: 'inv_019b1111-1111-7000-8000-000000000004',
      workspace_id: wsId,
      invitee_user_id: inviteeId,
      inviter_user_id: ownerId,
      status: 'pending' as const,
      code_digest: 'sha256:pending',
      expires_at: '2026-12-28T00:00:00.000Z',
      accepted_at: null,
      declined_at: null,
      revoked_at: null,
      revision: 1,
      created_at: at,
      updated_at: at,
    };
    const policy = { schemaVersion: 1 as const, statements: [] };
    const authorityInput = {
      workspaceId: wsId,
      captured: { members: [owner], invitations: [invitation] },
      capturedWorkspacePolicy: policy,
      currentMembers: [owner],
      currentServerUsers: new Map<string, 'active'>([
        [ownerId, 'active'],
        [inviteeId, 'active'],
      ]),
      currentRegistryOwnerUserId: ownerId,
      currentServerPolicy: policy,
      nowIso: at,
    };
    const knowledgeMaskChange = {
      capturedMaskPageIds: [],
      liveMaskPageIds: [],
      lostLaterMaskPageIds: [],
      restoredMaskPageIds: [],
    };

    const unknown = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: { ...authorityInput, currentServerPolicy: { unreadable: true } },
      knowledgeMaskChange,
    });
    expect(unknown.authorityProjection.status).toBe('unknown');
    expect(unknown.valid).toBe(false);
    expect(unknown.blockingIssues).toMatchObject([
      { code: 'access_reference_invalid', details: { authorityCode: 'server_policy_unreadable' } },
    ]);

    const blocked = mapWorkspaceRestoreAuthorityToEvidence({
      authorityInput: { ...authorityInput, captured: { ...authorityInput.captured, members: [] } },
      knowledgeMaskChange,
    });
    expect(blocked.authorityProjection.status).toBe('blocked');
    expect(blocked.valid).toBe(false);
    expect(blocked.blockingIssues).toMatchObject([
      {
        code: 'owner_not_active_in_captured_membership',
        details: { authorityCode: 'owner_not_active_at_capture' },
      },
    ]);
    expect(blocked.ownerActiveOnServer).toBe(true);
    expect(blocked.ownerActiveInCapturedMembership).toBe(false);
    expect(blocked.authorityProjection.resultingMembers).toEqual([]);
    expect(blocked.resultingActiveMemberIds).toEqual([]);

    const allowed = mapWorkspaceRestoreAuthorityToEvidence({ authorityInput, knowledgeMaskChange });
    expect(allowed.authorityProjection.status).toBe('allowed');
    expect(allowed.valid).toBe(true);
    expect(allowed.blockingIssues).toEqual([]);
    expect(allowed.ownerUserId).toBe(ownerId);
    expect(allowed.ownerActiveInCapturedMembership).toBe(true);
    expect(allowed.ownerActiveOnServer).toBe(true);
    expect(allowed.pendingInvitationCount).toBe(1);
    expect(allowed.authorityProjection.revokedPendingInvitationIds).toEqual([
      invitation.invitation_id,
    ]);
    expect(allowed.resultingActiveMemberIds).toEqual([ownerId]);
  });
});
