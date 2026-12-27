import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { permitsEntry } from '../policy/authority-evaluator.js';
import {
  createLocalWorkspaceFixture,
  createWorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { confirmWorkspaceRestore } from '../workspace/workspace-snapshot-service.js';
import { coreDbPath } from './fs-layout.js';

const time = '2026-12-01T00:00:00.000Z';
const restoreId = 'a'.repeat(64);
function pending(db: Database.Database, workspaceId: string) {
  db.prepare(`INSERT INTO vault_restores (restore_id,kind,workspace_id,backup_id,backup_started_at,restored_at,unreadable_owners_json)
    VALUES (?,'workspace',?,?,?,?,?)`).run(
    restoreId,
    workspaceId,
    allocateEntityId('wsbak'),
    time,
    time,
    JSON.stringify([workspaceId])
  );
  return { workspaceId, restoreId };
}
function confirmedBy(db: Database.Database) {
  const row = db
    .prepare('SELECT confirmed_by_json FROM vault_restores WHERE restore_id=?')
    .pluck()
    .get(restoreId);
  return typeof row === 'string' ? JSON.parse(row) : null;
}
const count = (db: Database.Database) =>
  db
    .prepare("SELECT COUNT(*) FROM audit_events WHERE action='workspace.restore-confirm'")
    .pluck()
    .get();

it('records the local person and one Audit event in the same write', async () => {
  const fixture = await createLocalWorkspaceFixture();
  const { dataRoot, workspaceId, memberIds } = fixture;
  const db = new Database(coreDbPath(dataRoot));
  try {
    const input = pending(db, workspaceId);
    const actor = { kind: 'local' as const, userId: memberIds[0]! };
    db.exec(
      `CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'stop'); END`
    );
    await expect(confirmWorkspaceRestore(dataRoot, actor, input)).rejects.toThrow();
    expect(confirmedBy(db)).toBeNull();
    db.exec('DROP TRIGGER refuse_audit');
    const first = await confirmWorkspaceRestore(dataRoot, actor, input);
    expect(await confirmWorkspaceRestore(dataRoot, actor, input)).toEqual(first);
    expect(confirmedBy(db)).toEqual({
      principal: { kind: 'user', id: actor.userId },
      credentialKind: 'local',
    });
    expect(count(db)).toBe(1);
  } finally {
    db.close();
    await fixture.close();
  }
});

it('reads ownership and the delegation again inside the confirmation write', async () => {
  const userId = allocateEntityId('usr');
  const next = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId, next]);
  const { dataRoot, workspaceId } = fixture;
  const db = new Database(coreDbPath(dataRoot));
  try {
    const input = pending(db, workspaceId);
    await expect(
      confirmWorkspaceRestore(dataRoot, { kind: 'local', userId }, input)
    ).rejects.toThrow();
    expect(confirmedBy(db)).toBeNull();
    const sessionId = allocateEntityId('auth');
    db.prepare(
      'INSERT INTO session(id,expires_at,token,updated_at,user_id) VALUES (?,?,?, ?,?)'
    ).run(sessionId, Date.now() + 3600000, 'synthetic', Date.now(), userId);
    const owner = { kind: 'session' as const, userId, sessionId };
    db.prepare('UPDATE workspace_registry SET owner_user_id=? WHERE workspace_id=?').run(
      next,
      workspaceId
    );
    await expect(confirmWorkspaceRestore(dataRoot, owner, input)).rejects.toThrow();
    expect(confirmedBy(db)).toBeNull();
    const tokenId = allocateEntityId('tok');
    const token = { kind: 'token' as const, userId, tokenId, tokenScope: 'server-admin' as const };
    db.prepare(`INSERT INTO openkit_access_tokens (token_id, token_hash, owner_user_id, scope, workspace_ids_json, status, issued_at, expires_at)
      VALUES (?, 'hash', ?, 'server-admin', '[]', 'active', ?, '2099-01-01T00:00:00.000Z')`).run(
      tokenId,
      userId,
      time
    );
    await expect(confirmWorkspaceRestore(dataRoot, token, input)).rejects.toThrow();
    expect(confirmedBy(db)).toBeNull();
    db.prepare('UPDATE openkit_access_tokens SET principal_ref_json=? WHERE token_id=?').run(
      JSON.stringify({ kind: 'integration', id: tokenId, delegation: 'operations' }),
      tokenId
    );
    await expect(
      confirmWorkspaceRestore(dataRoot, token, { ...input, workspaceId: allocateEntityId('ws') })
    ).rejects.toThrow();
    db.prepare("UPDATE vault_restores SET kind='whole',workspace_id=NULL").run();
    await expect(confirmWorkspaceRestore(dataRoot, token, input)).rejects.toThrow();
    expect(confirmedBy(db)).toBeNull();
    expect(count(db)).toBe(0);
    db.prepare("UPDATE vault_restores SET kind='workspace',workspace_id=?").run(workspaceId);
    await confirmWorkspaceRestore(dataRoot, token, input);
    expect(confirmedBy(db)).toEqual({
      principal: { kind: 'integration', id: tokenId, responsibleUserId: userId },
      credentialKind: 'token',
    });
    expect(count(db)).toBe(1);
  } finally {
    db.close();
    await fixture.close();
  }
});

it('keeps confirmation outside model calls even with an administrator delegation', () => {
  const actor = {
    kind: 'token',
    userId: allocateEntityId('usr'),
    tokenId: allocateEntityId('tok'),
    tokenScope: 'server-admin',
  } as const;
  const facts = {
    operationId: 'workspace.restore-confirm',
    policyOperation: 'workspace.lifecycle',
    input: {},
    administrator: true,
    delegated: true,
    actor,
    principal: actor.tokenId,
  } as const;
  expect(permitsEntry({ ...facts, modelRole: null })).toBe(true);
  for (const modelRole of ['other', 'coordinator', 'worker'] as const)
    expect(permitsEntry({ ...facts, modelRole })).toBe(false);
});
