// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import {
  hydrateRuntimeConfigFromS2Storage,
  refreshRestoredWorkspaceConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';

const tempRoots: string[] = [];

function wrapDb(db: Database.Database): ConfigSqlHandle {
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

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('One Workspace name S2 runtime projection and fail-closed controls (S2 §§4.6-4.8, 5.4)', () => {
  it('hydrates authoritative Workspace name via M1 readWorkspaceIdentityInTx on startup and post-restore refresh, refuses missing name without ID fallback, and keeps pinned Turn overlay scoped', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-ws-name-'));
    tempRoots.push(dataRoot);
    const workspaceId = allocateEntityId('ws');
    const userId = allocateEntityId('usr');

    const cPath = coreDbPath(dataRoot);
    mkdirSync(dirname(cPath), { recursive: true });
    const core = new Database(cPath);
    applyNativeScopeMigrations(core, 'core');
    core
      .prepare(`INSERT INTO users (id, display_name, email, status) VALUES (?, ?, ?, 'active')`)
      .run(userId, 'Owner', `${userId}@example.invalid`);
    core
      .prepare(
        `INSERT INTO workspace_registry
           (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
         VALUES (?, ?, 'active', 'active', 1, 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
      )
      .run(workspaceId, userId);
    core.close();

    const wsPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    mkdirSync(dirname(wsPath), { recursive: true });
    const ws = new Database(wsPath);
    applyNativeScopeMigrations(ws, 'workspace');
    const storedRow = StoredWorkspaceV1Schema.parse({
      schemaVersion: 1,
      id: workspaceId,
      kind: 'general',
      name: 'Authoritative SQLite WS',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    });
    ws.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
    ).run(workspaceId, JSON.stringify(writeRetainedV1(storedRow)));

    const wsSettingsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.settings' as const,
      instanceId: 'default',
    };
    const wsDataSourcesKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'workspace.data-sources' as const,
      instanceId: 'default',
    };
    const wsSql = wrapDb(ws);
    const settingsRev = initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
      key: wsSettingsKey,
      origin: 'admitted-import',
      document: workspaceSettingsKindDescriptor.parseDocument(
        { schemaVersion: 2, channels: 'off', defaultAgentId: 'agent-live' },
        wsSettingsKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: '1',
    });
    initializeConfigRevisionInTx(wsSql, workspaceDataSourcesKindDescriptor, {
      key: wsDataSourcesKey,
      origin: 'admitted-import',
      document: workspaceDataSourcesKindDescriptor.parseDocument(
        { schemaVersion: 2, sources: [] },
        wsDataSourcesKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: '1',
    });
    ws.close();

    const settingsDoc = settingsRev.document;
    if (!settingsDoc) {
      throw new Error('Expected seeded workspace.settings document');
    }

    // 1. Direct projection without authoritative workspaceName refuses (zero workspaceId ID fallback!).
    const emptyManager = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    expect(() =>
      emptyManager.publishCommittedConfigRevision(wsSettingsKey, settingsDoc, false, {
        revisionId: settingsRev.revisionId,
        documentDigest: settingsRev.documentDigest,
      })
    ).toThrow(/authoritative Workspace name/i);
    expect(() =>
      emptyManager.reloadRecoveredWorkspaceFromSql(workspaceId, {
        workspaceSettings: {
          revisionId: settingsRev.revisionId,
          documentDigest: settingsRev.documentDigest,
          document: settingsDoc,
        },
      })
    ).toThrow(/authoritative Workspace name/i);

    // 2. Startup hydration reads authoritative name off-Main via M1 readWorkspaceIdentityInTx with
    // zero config/workspace.jsonc on disk.
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local' });
    const hydratedWs = runtimeConfig
      .current()
      .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace;
    expect(hydratedWs?.name).toBe('Authoritative SQLite WS');
    expect(hydratedWs?.channels).toBe('off');
    expect(hydratedWs?.defaultAgentId).toBe('agent-live');

    // 3. Post-restore refresh installs renamed Workspace name from restored SQLite generation.
    await shutdownAllCoreStorageClients();
    const wsRenamed = new Database(wsPath);
    const { schemaVersion: _sv1, ...baseRow } = storedRow;
    const renamedRow = StoredWorkspaceV1Schema.parse(
      writeRetainedV1({
        ...baseRow,
        name: 'Restored Backup Name',
        updatedAt: '2026-12-28T01:00:00.000Z',
      })
    );
    wsRenamed
      .prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`)
      .run(JSON.stringify(renamedRow), workspaceId);
    wsRenamed.close();

    await refreshRestoredWorkspaceConfigFromS2Storage(dataRoot, workspaceId, runtimeConfig);
    const refreshedWs = runtimeConfig
      .current()
      .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace;
    expect(refreshedWs?.name).toBe('Restored Backup Name');

    // 4. Pinned Turn overlay keeps live authoritative name while projecting older settings rev.
    const overlay = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot: runtimeConfig.current(),
      s2ConfigActive: true,
    });
    const pinnedOldSettings = workspaceSettingsKindDescriptor.parseDocument(
      { schemaVersion: 2 },
      wsSettingsKey
    ).document;
    overlay.publishCommittedConfigRevision(wsSettingsKey, pinnedOldSettings, false, {
      revisionId: `sha256:${'a'.repeat(64)}`,
      documentDigest: `sha256:${'b'.repeat(64)}`,
    });
    const overlayWs = overlay
      .current()
      .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace;
    expect(overlayWs?.name).toBe('Restored Backup Name');
    expect(overlayWs?.defaultAgentId).toBeUndefined();
    expect(
      runtimeConfig.current().workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)
        ?.config.workspace.defaultAgentId
    ).toBe('agent-live');

    // 5. Missing control_workspaces.record_json.name fails closed on startup hydration (never falls
    // back to workspaceId).
    await shutdownAllCoreStorageClients();
    const wsNoName = new Database(wsPath);
    const { schemaVersion: _sv2, name: _dropped, ...nameless } = renamedRow;
    wsNoName
      .prepare(`UPDATE control_workspaces SET record_json = ? WHERE id = ?`)
      .run(JSON.stringify(writeRetainedV1(nameless)), workspaceId);
    wsNoName.close();

    const failClosedManager = await openRuntimeConfig({
      dataRoot,
      mode: 'local',
      hydrate: false,
    });
    await expect(
      hydrateRuntimeConfigFromS2Storage(dataRoot, failClosedManager)
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });
});
