import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { isCanonicalUserActive } from '../auth/canonical-user-records.js';
import {
  getOpenKitAccessTokenRecordInTx,
  insertOpenKitAccessTokenRecordInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
  revokeOpenKitAccessTokenRecordInTx,
  rotateOpenKitAccessTokenRecordInTx,
  verifyAndRecordOpenKitAccessTokenUseInTx,
} from '../auth/identity-tx.js';
import { disableCanonicalUserInTx } from '../auth/user-lifecycle.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { type CoreDb, openCoreDb } from './db.js';
import { applyMigrations } from './migrate.js';

function txAdapter(coreDb: CoreDb): StorageWriteTx {
  return {
    get: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).get(...params) as T | undefined,
    all: <T>(sqlText: string, ...params: unknown[]) =>
      coreDb.sqlite.prepare(sqlText).all(...params) as T[],
    run: (sqlText: string, ...params: unknown[]) => {
      const result = coreDb.sqlite.prepare(sqlText).run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
  };
}

/** Inserts one active canonical user for lifecycle tests. */
function insertUser(coreDb: ReturnType<typeof openCoreDb>): void {
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
        id, display_name, email, email_verified, image, created_at, updated_at, kind, last_seen_at
      ) VALUES ('usr_00000000-0000-745a-abae-746e1401d9c4', 'Target', 'target@example.com', false, NULL, ?, ?, 'human', NULL)`
    )
    .run(now, now);
}

describe('canonical user lifecycle', () => {
  it.each([
    'user_legacy',
    'ws_00000000-0000-7000-8000-000000000001',
    'usr_00000000-0000-5000-8000-000000000001',
  ])('does not authorize a malformed retained User identity %s', (userId) => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-user-kind-'));
    const coreDb = openCoreDb(root);
    try {
      applyMigrations(coreDb);
      insertUser(coreDb);
      coreDb.sqlite.prepare('UPDATE users SET id = ?').run(userId);
      expect(isCanonicalUserActive(coreDb, userId)).toBe(false);
      expect(coreDb.sqlite.prepare('SELECT status FROM users WHERE id = ?').get(userId)).toEqual({
        status: 'active',
      });
    } finally {
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed for missing and disabled canonical users', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-user-active-'));
    const coreDb = openCoreDb(root);

    try {
      applyMigrations(coreDb);
      insertUser(coreDb);

      expect(isCanonicalUserActive(coreDb, 'usr_00000000-0000-745a-abae-746e1401d9c4')).toBe(true);
      expect(isCanonicalUserActive(coreDb, 'usr_00000000-0000-7241-80d8-0d46cb74b40d')).toBe(false);

      coreDb.sqlite
        .prepare("UPDATE users SET status = 'disabled', disabled_at = ? WHERE id = ?")
        .run('2026-07-19T01:02:03.000Z', 'usr_00000000-0000-745a-abae-746e1401d9c4');

      expect(isCanonicalUserActive(coreDb, 'usr_00000000-0000-745a-abae-746e1401d9c4')).toBe(false);
    } finally {
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds no administrator, and no error, when a person without a usable Token has an unreadable default', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-user-default-token-'));
    const coreDb = openCoreDb(root);
    const userId = 'usr_00000000-0000-745a-abae-746e1401d9c4';

    try {
      applyMigrations(coreDb);
      insertUser(coreDb);
      coreDb.sqlite
        .prepare(
          'INSERT INTO server_settings (key, value, updated_at, schema_version) VALUES (?, ?, ?, 99)'
        )
        .run(`auth.default_server_admin_token.${userId}`, '{}', '2026-07-19T00:00:00.000Z');

      expect(resolveSessionDeploymentAdminTokenIdInTx(txAdapter(coreDb), userId)).toBeNull();
    } finally {
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a Channel binding private and refuses bearer use and rotation without mutating it', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-channel-principal-'));
    const coreDb = openCoreDb(root);
    const tx = txAdapter(coreDb);
    try {
      applyMigrations(coreDb);
      insertUser(coreDb);
      const ownerUserId = 'usr_00000000-0000-745a-abae-746e1401d9c4';
      const tokenId = allocateEntityId('tok');
      const now = new Date('2026-07-19T00:01:00.000Z');
      const tokenHash = hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret());
      const channel = { id: 'channel', ends: `sha256:${'a'.repeat(64)}` };
      const input = {
        tokenId,
        tokenHash,
        ownerUserId,
        scope: 'user' as const,
        workspaceIds: [],
        issuerRef: { kind: 'user' as const, id: ownerUserId },
        principalRef: { kind: 'integration' as const, id: tokenId, channel },
        issuedAt: '2026-07-19T00:00:00.000Z',
        expiresAt: '2026-07-20T00:00:00.000Z',
      };
      expect(() =>
        insertOpenKitAccessTokenRecordInTx(tx, { ...input, scope: 'server-admin' })
      ).toThrow();
      expect(() =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          ...input,
          principalRef: { ...input.principalRef, id: 'another' },
        })
      ).toThrow();
      expect(() =>
        insertOpenKitAccessTokenRecordInTx(tx, {
          ...input,
          issuerRef: { kind: 'token', id: 'another' },
        })
      ).toThrow();
      const stored = insertOpenKitAccessTokenRecordInTx(tx, input);
      expect(stored.principalRef).toEqual(input.principalRef);
      expect(
        verifyAndRecordOpenKitAccessTokenUseInTx(tx, {
          expectedHash: tokenHash,
          now: now.toISOString(),
        })
      ).toBeNull();
      const successor = {
        tokenId: allocateEntityId('tok'),
        tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
      };
      expect(
        rotateOpenKitAccessTokenRecordInTx(tx, tokenId, { graceSeconds: 60, now, successor })
      ).toBeNull();
      expect(getOpenKitAccessTokenRecordInTx(tx, successor.tokenId)).toBeNull();
      expect(getOpenKitAccessTokenRecordInTx(tx, tokenId)).toEqual(stored);
      const workspace = allocateEntityId('ws');
      const change = coreDb.sqlite.prepare(
        'UPDATE openkit_access_tokens SET scope = ?, expires_at = ?, status = ?, revoked_at = ? WHERE token_id = ?'
      );
      const clear = coreDb.sqlite.prepare('DELETE FROM token_workspaces WHERE token_id = ?');
      const bind = coreDb.sqlite.prepare(
        'INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)'
      );
      const setBindings = (ids: readonly string[]) => {
        clear.run(tokenId);
        for (const id of ids) bind.run(tokenId, id);
      };
      const read = () => getOpenKitAccessTokenRecordInTx(tx, tokenId);
      for (const [expires, status, revoked] of [
        ['not a date', 'active', null],
        [input.expiresAt, 'active', now.toISOString()],
        [input.expiresAt, 'revoked', null],
        [input.expiresAt, 'revoked', 'not a date'],
        [input.expiresAt, 'unexpected', null],
      ] as const) {
        change.run('user', expires, status, revoked, tokenId);
        expect.soft(read, `Channel lifecycle: ${status} / ${expires} / ${revoked}`).toThrow();
      }
      for (const [scope, ids] of [
        ['unknown', [workspace]],
        ['workspace', []],
        ['workspace-readonly', []],
        ['workspace-readonly', [workspace, 'not a Workspace ID']],
        ['workspace', ['not a Workspace ID']],
        ['user', [workspace]],
        ['server-admin', [workspace]],
        ['server-admin', []],
      ] as const) {
        change.run(scope, input.expiresAt, 'active', null, tokenId);
        setBindings(ids);
        expect.soft(read, `Channel scope: ${scope} / ${JSON.stringify(ids)}`).toThrow();
      }
      setBindings([workspace]);
      for (const scope of ['workspace', 'workspace-readonly'] as const) {
        change.run(scope, input.expiresAt, 'active', null, tokenId);
        expect(read()).toMatchObject({ scope, status: 'active', workspaceIds: [workspace] });
      }
      change.run('workspace', now.toISOString(), 'expired', null, tokenId);
      expect(read()).toMatchObject({ status: 'expired', workspaceIds: [workspace] });
      clear.run(tokenId);
      change.run('user', input.expiresAt, 'active', null, tokenId);
      expect(revokeOpenKitAccessTokenRecordInTx(tx, tokenId, now)?.status).toBe('revoked');
      expect(read()).toMatchObject({ status: 'revoked', revokedAt: now.toISOString() });
      // A reader must also check the association when a restored row did not pass through insert.
      const replace = coreDb.sqlite.prepare(
        'UPDATE openkit_access_tokens SET principal_ref_json = ? WHERE token_id = ?'
      );
      replace.run(JSON.stringify({ ...input.principalRef, id: 'another' }), tokenId);
      expect(() => getOpenKitAccessTokenRecordInTx(tx, tokenId)).toThrow('Invalid Channel Token');
      replace.run(JSON.stringify({ ...input.principalRef, channel: { id: channel.id } }), tokenId);
      expect(() => getOpenKitAccessTokenRecordInTx(tx, tokenId)).toThrow();
    } finally {
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('disables once inside the canonical transaction helper and invalidates sessions and tokens', () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-user-disable-'));
    const coreDb = openCoreDb(root);
    const tx = txAdapter(coreDb);

    try {
      applyMigrations(coreDb);
      insertUser(coreDb);
      coreDb.sqlite
        .prepare(
          `INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id)
           VALUES ('auth_00000000-0000-7000-8000-000000000001', ?, 'session-secret', ?, ?, 'usr_00000000-0000-745a-abae-746e1401d9c4')`
        )
        .run(Date.now() + 60_000, Date.now(), Date.now());
      const active = insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId: allocateEntityId('tok'),
        tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
        issuedAt: '2026-07-19T00:00:00.000Z',
        expiresAt: '2026-07-20T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-745a-abae-746e1401d9c4',
        scope: 'server-admin',
        workspaceIds: [],
      });
      const predecessor = insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId: allocateEntityId('tok'),
        tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
        issuedAt: '2026-07-19T00:00:00.000Z',
        expiresAt: '2026-07-20T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-745a-abae-746e1401d9c4',
        scope: 'workspace',
        workspaceIds: ['ws_00000000-0000-7000-8000-000000000001'],
      });
      const rotation = rotateOpenKitAccessTokenRecordInTx(tx, predecessor.tokenId, {
        graceSeconds: 60,
        now: new Date('2026-07-19T00:01:00.000Z'),
        successor: {
          tokenId: allocateEntityId('tok'),
          tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
        },
      });
      const alreadyRevoked = insertOpenKitAccessTokenRecordInTx(tx, {
        tokenId: allocateEntityId('tok'),
        tokenHash: hashOpenKitAccessTokenSecret(createOpenKitAccessTokenSecret()),
        issuedAt: '2026-07-19T00:00:00.000Z',
        expiresAt: '2026-07-20T00:00:00.000Z',
        ownerUserId: 'usr_00000000-0000-745a-abae-746e1401d9c4',
        scope: 'server-admin',
        workspaceIds: [],
      });
      revokeOpenKitAccessTokenRecordInTx(
        tx,
        alreadyRevoked.tokenId,
        new Date('2026-07-19T00:02:00.000Z')
      );

      const first = coreDb.sqlite.transaction(() =>
        disableCanonicalUserInTx(
          tx,
          'usr_00000000-0000-745a-abae-746e1401d9c4',
          new Date('2026-07-19T01:02:03.000Z')
        )
      )();
      const second = coreDb.sqlite.transaction(() =>
        disableCanonicalUserInTx(
          tx,
          'usr_00000000-0000-745a-abae-746e1401d9c4',
          new Date('2026-07-19T02:03:04.000Z')
        )
      )();
      const tokens = coreDb.sqlite
        .prepare(
          `SELECT token_id AS tokenId, status, revoked_at AS revokedAt
           FROM openkit_access_tokens
           WHERE owner_user_id = ?
           ORDER BY token_id`
        )
        .all('usr_00000000-0000-745a-abae-746e1401d9c4') as Array<{
        tokenId: string;
        status: string;
        revokedAt: string | null;
      }>;

      expect(first).toEqual({
        changed: true,
        user: {
          disabledAt: '2026-07-19T01:02:03.000Z',
          status: 'disabled',
          userId: 'usr_00000000-0000-745a-abae-746e1401d9c4',
        },
      });
      expect(second).toEqual({ ...first, changed: false });
      expect(coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM session').get()).toEqual({
        count: 0,
      });
      expect(tokens).toHaveLength(4);
      expect(tokens).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tokenId: active.tokenId, status: 'revoked' }),
          expect.objectContaining({ tokenId: predecessor.tokenId, status: 'revoked' }),
          expect.objectContaining({ tokenId: rotation?.tokenId, status: 'revoked' }),
          {
            revokedAt: '2026-07-19T00:02:00.000Z',
            status: 'revoked',
            tokenId: alreadyRevoked.tokenId,
          },
        ])
      );
      expect(
        coreDb.sqlite
          .prepare('SELECT id FROM users WHERE id = ?')
          .get('usr_00000000-0000-745a-abae-746e1401d9c4')
      ).toEqual({
        id: 'usr_00000000-0000-745a-abae-746e1401d9c4',
      });
    } finally {
      coreDb.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
