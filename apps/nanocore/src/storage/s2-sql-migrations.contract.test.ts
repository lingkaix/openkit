// openkit-test-platform: posix
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { configCopy } from '../config/config-copy.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import type { StorageReadTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { WorkspaceCopy, withoutOwner } from './workspace-copy.js';

const DRIZZLE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../drizzle');
const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function applySqlFile(db: Database.Database, relativePath: string): number {
  const raw = readFileSync(join(DRIZZLE_ROOT, relativePath), 'utf8');
  const statements = raw
    .split('--> statement-breakpoint')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);
  for (const stmt of statements) {
    db.exec(stmt);
  }
  return statements.length;
}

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

describe('S2 concrete Drizzle SQL migrations (Core 0015 / Workspace 0014 / User 0010)', () => {
  it('applies Core 0015_s2_runtime_config_spine.sql cleanly on top of current native Core migrations', () => {
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    applyNativeScopeMigrations(db, 'core');

    const count = applySqlFile(db, 'core/0015_s2_runtime_config_spine.sql');
    expect(count).toBeGreaterThan(20);

    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[]
    );
    expect(tables.has('config_revisions')).toBe(true);
    expect(tables.has('config_heads')).toBe(true);
    expect(tables.has('config_server_runtime_bodies')).toBe(true);
    expect(tables.has('config_provider_bodies')).toBe(true);
    expect(tables.has('config_local_ai_bodies')).toBe(true);
    expect(tables.has('supply_versions')).toBe(true);
    expect(tables.has('provider_subscription_accounts')).toBe(true);
    expect(tables.has('turn_config_refs')).toBe(true);

    const triggers = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).pluck().all() as string[]
    );
    expect(triggers.has('config_revisions_no_update')).toBe(true);
    expect(triggers.has('config_revisions_no_delete')).toBe(true);
    expect(triggers.has('config_heads_no_delete')).toBe(true);
  });

  it('applies Workspace 0014_s2_runtime_config_spine.sql cleanly with 100% configCopy WorkspaceRecords ownership', () => {
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    applyNativeScopeMigrations(db, 'workspace');

    const count = applySqlFile(db, 'workspace/0014_s2_runtime_config_spine.sql');
    expect(count).toBeGreaterThan(20);

    const sql = wrapSqlite(db);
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
      publishedAt: '2026-12-28T07:35:00.000Z',
      targetGeneration: 'gen_1',
    });
    expect(readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, key)?.revisionId).toBe(
      rev.revisionId
    );

    const copy = new WorkspaceCopy(workspaceId, '/nowhere', new Set(), sql);
    expect(withoutOwner([...WORKSPACE_RECORDS, ...configCopy], copy)).toEqual([]);
    for (const owner of configCopy) {
      expect(() => owner.verify(copy)).not.toThrow();
      const { rows = [], written = [], leftOut = {} } = owner.exports;
      expect([...rows, ...written, ...Object.keys(leftOut)].sort()).toEqual(
        [...owner.tables, ...owner.paths].sort()
      );
    }
  });

  it('applies User 0010_s2_runtime_config_spine.sql cleanly on top of current native User migrations', () => {
    const db = new Database(':memory:');
    cleanup.push(() => db.close());
    applyNativeScopeMigrations(db, 'user');

    const count = applySqlFile(db, 'user/0010_s2_runtime_config_spine.sql');
    expect(count).toBeGreaterThan(5);

    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[]
    );
    expect(tables.has('config_revisions')).toBe(true);
    expect(tables.has('config_heads')).toBe(true);
    expect(tables.has('config_user_preferences_bodies')).toBe(true);
    expect(tables.has('config_user_workspace_preferences')).toBe(true);
  });
});
