// openkit-test-platform: posix

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type ConfigEntityKey,
  UserPreferencesConfigV1Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted, scopeAuthorityFailure } from '../bootstrap/readiness.js';
import {
  userPreferencesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { deserializeStorageError, serializeStorageError } from './core-write-operation-table.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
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

function corruptHeader(filePath: string): Buffer {
  const original = readFileSync(filePath);
  const damaged = Buffer.from(original);
  damaged.fill(0xa5, 0, Math.min(4096, damaged.length));
  writeFileSync(filePath, damaged);
  return damaged;
}

/**
 * Builds a current-shape S2 root with a deployment layout marker (`schemaVersion: 1`), Core DB,
 * and registered Workspace/User databases for current-root hydration isolation checks.
 */
function createCurrentScopedRoot(options: {
  readonly workspaceIds: readonly string[];
  readonly userIds?: readonly string[] | undefined;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-hydrate-iso-'));
  tempRoots.push(dataRoot);
  mkdirSync(join(dataRoot, 'server'), { recursive: true });
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'server', 'layout.json'),
    JSON.stringify({ schemaVersion: 1, layoutVersion: 1, deploymentId: allocateEntityId('dep') })
  );
  writeFileSync(
    join(dataRoot, 'config', 'boot.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local' })
  );

  const ownerUserId = options.userIds?.[0] ?? allocateEntityId('usr');
  const nowIso = '2026-12-28T15:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const corePath = coreDbPath(dataRoot);
  mkdirSync(dirname(corePath), { recursive: true });
  const coreDb = new Database(corePath);
  try {
    applyNativeScopeMigrations(coreDb, 'core');
    coreDb
      .prepare(
        `INSERT INTO users (
           id, display_name, email, email_verified, image,
           created_at, updated_at, kind, last_seen_at, status, disabled_at, personal_workspace_id
         ) VALUES (?, 'Owner', 'owner@example.invalid', 1, NULL, ?, ?, 'server', ?, 'active', NULL, ?)`
      )
      .run(ownerUserId, nowMs, nowMs, nowIso, options.workspaceIds[0] ?? null);
    for (const workspaceId of options.workspaceIds) {
      coreDb
        .prepare(
          `INSERT INTO workspace_registry (
             workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
             delete_after, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
        )
        .run(workspaceId, ownerUserId, nowIso, nowIso);
    }
    controlStoreFor(coreDb).write((tx) => {
      ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
    });
    coreDb.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    coreDb.close();
  }

  const wsPaths = new Map<string, string>();
  for (const workspaceId of options.workspaceIds) {
    const wsPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    mkdirSync(dirname(wsPath), { recursive: true });
    const wsDb = new Database(wsPath);
    try {
      applyNativeScopeMigrations(wsDb, 'workspace');
      const wsRow = StoredWorkspaceV1Schema.parse(
        writeRetainedV1({
          id: workspaceId,
          kind: 'general',
          name: `WS ${workspaceId.slice(-6)}`,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
      );
      wsDb
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
           VALUES (?, 1, 1, ?)`
        )
        .run(workspaceId, JSON.stringify(wsRow));
      controlStoreFor(wsDb).write((tx) => {
        ensureInitialPolicyRevisionInTx(tx, { kind: 'workspace', workspaceId });
      });
      wsDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      wsDb.close();
    }
    wsPaths.set(workspaceId, wsPath);
  }

  const uPaths = new Map<string, string>();
  for (const userId of options.userIds ?? []) {
    const uPath = userDbPath(dataRoot, userId);
    mkdirSync(dirname(uPath), { recursive: true });
    const uDb = new Database(uPath);
    try {
      applyNativeScopeMigrations(uDb, 'user');
      uDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      uDb.close();
    }
    uPaths.set(userId, uPath);
  }

  return { dataRoot, corePath, wsPaths, uPaths, ownerUserId };
}

function seedHealthyWorkspaceAndUserHeads(
  wsPath: string,
  workspaceId: string,
  uPath: string,
  userId: string
): void {
  const wsKey: ConfigEntityKey = {
    scopeKind: 'workspace',
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const wsDb = new Database(wsPath);
  try {
    initializeConfigRevisionInTx(wrapDb(wsDb), workspaceSettingsKindDescriptor, {
      key: wsKey,
      origin: 'shipped-defaults',
      document: workspaceSettingsKindDescriptor.parseDocument(
        WorkspaceSettingsConfigV2Schema.parse({
          schemaVersion: 2,
          defaultAgentId: 'codex',
          agents: [],
          internalRoles: [],
          roots: [],
        }),
        wsKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T15:00:00.000Z',
      targetGeneration: '1',
    });
    wsDb.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    wsDb.close();
  }

  const userKey: ConfigEntityKey = {
    scopeKind: 'user',
    ownerId: userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const uDb = new Database(uPath);
  try {
    initializeConfigRevisionInTx(wrapDb(uDb), userPreferencesKindDescriptor, {
      key: userKey,
      origin: 'shipped-defaults',
      document: userPreferencesKindDescriptor.parseDocument(
        UserPreferencesConfigV1Schema.parse({
          schemaVersion: 1,
          workspaces: [{ workspaceId, logicalModelId: 'fast', internalRoles: [] }],
        }),
        userKey
      ).document,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T15:00:00.000Z',
      targetGeneration: '1',
    });
    uDb.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    uDb.close();
  }
}

function createCurrentHydrationFixture(workspaceId: string, userId: string) {
  const root = createCurrentScopedRoot({
    workspaceIds: [workspaceId],
    userIds: [userId],
  });
  seedHealthyWorkspaceAndUserHeads(
    root.wsPaths.get(workspaceId)!,
    workspaceId,
    root.uPaths.get(userId)!,
    userId
  );
  const { initialSnapshot } = loadStartupBootAndConfig({
    dataRoot: root.dataRoot,
    hasActiveS2Config: true,
  });
  const runtimeConfig = createRuntimeConfigManager({
    dataRoot: root.dataRoot,
    initialSnapshot,
    s2ConfigActive: true,
  });
  return { ...root, runtimeConfig };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Current S2 root hydration scoped failure isolation (consensus 2; A-FLT-64/65/66/68)', () => {
  it('isolates corrupt Workspace and corrupt User during current S2 root hydration with bytes unchanged while hydrating healthy sibling Workspace and User configs', async () => {
    const corruptWs = 'ws_00000000-0000-7000-8000-000000000051';
    const healthyWs = 'ws_00000000-0000-7000-8000-000000000052';
    const corruptUser = 'usr_00000000-0000-7000-8000-000000000053';
    const healthyUser = 'usr_00000000-0000-7000-8000-000000000054';
    const { dataRoot, wsPaths, uPaths } = createCurrentScopedRoot({
      workspaceIds: [corruptWs, healthyWs],
      userIds: [corruptUser, healthyUser],
    });

    const damagedWsBytes = corruptHeader(wsPaths.get(corruptWs)!);
    const damagedUserBytes = corruptHeader(uPaths.get(corruptUser)!);
    seedHealthyWorkspaceAndUserHeads(
      wsPaths.get(healthyWs)!,
      healthyWs,
      uPaths.get(healthyUser)!,
      healthyUser
    );

    const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot, hasActiveS2Config: true });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
      s2ConfigActive: true,
    });

    const result = await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    expect(result.hydratedCount).toBe(2);
    expect(isScopeAdmitted(dataRoot, 'workspace', corruptWs)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'user', corruptUser)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', healthyWs)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'user', healthyUser)).toBe(true);
    expect(readFileSync(wsPaths.get(corruptWs)!)).toEqual(damagedWsBytes);
    expect(readFileSync(uPaths.get(corruptUser)!)).toEqual(damagedUserBytes);
    expect(existsSync(`${wsPaths.get(corruptWs)!}-wal`)).toBe(false);
    expect(existsSync(`${uPaths.get(corruptUser)!}-wal`)).toBe(false);
    expect(
      runtimeConfig.current().workspaceConfigs.find((w) => w.workspaceId === healthyWs)?.config
        .workspace.defaultAgentId
    ).toBe('codex');
    expect(
      runtimeConfig
        .current()
        .userConfigs.find((u) => u.userId === healthyUser)
        ?.config.workspaces.find((w) => w.workspaceId === healthyWs)?.logicalModelId
    ).toBe('fast');
  });

  it('propagates real serialized unexpected open failure on a healthy S2 Workspace during hydration without holding the Workspace', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000075';
    const usr = 'usr_00000000-0000-7000-8000-000000000076';
    const { dataRoot, runtimeConfig } = createCurrentHydrationFixture(ws, usr);
    const client = getCoreStorageClient(dataRoot);
    const realRead = client.read.bind(client);
    const injected = deserializeStorageError(
      serializeStorageError(new Error('unexpected-open-fault'), 'config.list-heads', {
        stage: 'open',
      })
    );
    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, opts) => {
      if (target.scope === 'workspace') throw injected;
      return realRead(target, op, payload, opts);
    });

    await expect(hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).rejects.toThrow(
      ControlStoreWorkerError
    );
    expect(isScopeAdmitted(dataRoot, 'workspace', ws)).toBe(true);
    expect(scopeAuthorityFailure(dataRoot, 'workspace', ws)).toBeUndefined();
    expect(isScopeAdmitted(dataRoot, 'user', usr)).toBe(true);
  });

  it('propagates real serialized unexpected open failure on a healthy S2 User during hydration without holding the User', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000077';
    const usr = 'usr_00000000-0000-7000-8000-000000000078';
    const { dataRoot, runtimeConfig } = createCurrentHydrationFixture(ws, usr);
    const client = getCoreStorageClient(dataRoot);
    const realRead = client.read.bind(client);
    const injected = deserializeStorageError(
      serializeStorageError(new Error('unexpected-open-fault'), 'config.list-heads', {
        stage: 'open',
      })
    );
    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, opts) => {
      if (target.scope === 'user') throw injected;
      return realRead(target, op, payload, opts);
    });

    await expect(hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).rejects.toThrow(
      ControlStoreWorkerError
    );
    expect(isScopeAdmitted(dataRoot, 'workspace', ws)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'user', usr)).toBe(true);
    expect(scopeAuthorityFailure(dataRoot, 'user', usr)).toBeUndefined();
  });

  it('stops hydration on Core corruption without mutating healthy sibling Workspace or User bytes (A-FLT-66)', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000079';
    const usr = 'usr_00000000-0000-7000-8000-000000000080';
    const { dataRoot, corePath, wsPaths, uPaths, runtimeConfig } = createCurrentHydrationFixture(
      ws,
      usr
    );
    const healthyWsBytes = readFileSync(wsPaths.get(ws)!);
    const healthyUserBytes = readFileSync(uPaths.get(usr)!);
    corruptHeader(corePath);

    await expect(hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).rejects.toThrow();
    expect(readFileSync(wsPaths.get(ws)!)).toEqual(healthyWsBytes);
    expect(readFileSync(uPaths.get(usr)!)).toEqual(healthyUserBytes);
  });
});
