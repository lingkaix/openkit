// openkit-test-platform: posix
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  recordTurnConfigRefsInTx,
} from '../config/config-spine-sql.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import type { StorageReadTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { WorkspaceCopy, withoutOwner } from './workspace-copy.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function wrapSqlite(db: Database.Database): ConfigSqlHandle & StorageReadTx {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
}

describe('S2 configCopy WorkspaceRecords owner (A-STO-43 / workspace-copy parity)', () => {
  it('owns every S2 Workspace table, verifies valid revisions, and rejects tampered digests', () => {
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    applyNativeScopeMigrations(db, 'workspace');
    const sql = wrapSqlite(db);
    ensureConfigSpineSchema(sql, 'workspace');

    const workspaceId = allocateEntityId('ws');
    const key = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const rev = initializeConfigRevisionInTx(sql, workspaceSettingsKindDescriptor, {
      key,
      origin: 'shipped-defaults',
      document: WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        agents: [],
        internalRoles: [],
        roots: [],
      }),
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T06:00:00.000Z',
      targetGeneration: 'gen_1',
    });
    recordTurnConfigRefsInTx(sql, allocateEntityId('tu'), [
      { key, revisionId: rev.revisionId, documentDigest: rev.documentDigest },
    ]);

    const copy = new WorkspaceCopy(workspaceId, '/nowhere', new Set(), sql);
    expect(withoutOwner(WORKSPACE_RECORDS, copy)).toEqual([]);
    const registeredConfigOwner = WORKSPACE_RECORDS.find((entry) =>
      entry.tables.includes('config_workspace_settings_bodies')
    );
    expect(registeredConfigOwner).toBeDefined();
    expect(() => registeredConfigOwner!.verify(copy)).not.toThrow();

    // Tampering with a typed body row must fail digest verification closed.
    db.prepare(
      `UPDATE config_workspace_settings_bodies SET channels = 'off' WHERE revision_id = ?`
    ).run(rev.revisionId);
    expect(() => registeredConfigOwner!.verify(copy)).toThrow(/digest/i);
  });
});
