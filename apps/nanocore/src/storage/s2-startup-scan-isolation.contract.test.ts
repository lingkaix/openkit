// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type ConfigEntityKey,
  LocalAiBackendConfigV1Schema,
  SupplyCatalogConfigV2Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertScopeAdmitted,
  isScopeAdmitted,
  scopeAuthorityFailure,
} from '../bootstrap/readiness.js';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import {
  localAiKindDescriptor,
  userPreferencesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import {
  hasPersistedS2ConfigHeadsInExistingDbs,
  hydrateRuntimeConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { configStorageOperations } from '../storage-operations/config.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreBusyError } from './control-store-config.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { deserializeStorageError, serializeStorageError } from './core-write-operation-table.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { SCOPED_TARGET_DB_FAULT_CHECK } from './storage-worker.js';
import { userTarget, workspaceGenerationTarget } from './workspace-target.js';

const tempRoots: string[] = [];
const chmodRestore: { readonly path: string; readonly mode: number }[] = [];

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

function createScopedRoot(options: {
  readonly layout: 'unconverted-legacy' | 's2-active';
  readonly workspaceIds: readonly string[];
  readonly userIds?: readonly string[] | undefined;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-s2-scan-iso-'));
  tempRoots.push(dataRoot);
  mkdirSync(join(dataRoot, 'server'), { recursive: true });
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'server', 'layout.json'),
    JSON.stringify({ layoutVersion: 1, deploymentId: allocateEntityId('dep') })
  );
  if (options.layout === 'unconverted-legacy') {
    writeFileSync(
      join(dataRoot, 'config', 'server.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local' })
    );
  } else {
    writeFileSync(
      join(dataRoot, 'config', 'boot.jsonc'),
      JSON.stringify({ schemaVersion: 1, mode: 'local' })
    );
  }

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

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  for (const entry of chmodRestore.splice(0).reverse()) {
    try {
      chmodSync(entry.path, entry.mode);
    } catch {
      // ignore cleanup failures
    }
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('S2 startup scan & hydration scoped failure isolation (A-FLT-64/65/66/68, S2 §5.4, 921fbb7d)', () => {
  it('isolates a corrupt Workspace DB via refuseScope with zero byte mutation while healthy sibling stays admitted across both probe and hydration', async () => {
    const corruptWsId = 'ws_00000000-0000-7000-8000-000000000001';
    const healthyWsId = 'ws_00000000-0000-7000-8000-000000000002';
    const { dataRoot, wsPaths } = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [corruptWsId, healthyWsId],
    });
    const corruptPath = wsPaths.get(corruptWsId)!;
    const expectedDamagedBytes = corruptHeader(corruptPath);

    // Caller 1: boot config-phase probe
    expect(await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', corruptWsId)).toBe(false);
    expect(scopeAuthorityFailure(dataRoot, 'workspace', corruptWsId)).toMatchObject({
      scope: 'workspace',
      id: corruptWsId,
      check: 'database',
      reasonCategory: 'corrupt',
    });
    expect(() => assertScopeAdmitted(dataRoot, 'workspace', corruptWsId)).toThrow(/quarantined/);
    expect(isScopeAdmitted(dataRoot, 'workspace', healthyWsId)).toBe(true);
    expect(readFileSync(corruptPath)).toEqual(expectedDamagedBytes);
    expect(existsSync(`${corruptPath}-wal`)).toBe(false);

    // Caller 2: later hydration on unconverted-legacy root skips already-refused scope cleanly
    const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot, hasActiveS2Config: false });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
      s2ConfigActive: false,
    });
    expect(await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).toEqual({
      hydratedCount: 0,
    });
    expect(isScopeAdmitted(dataRoot, 'workspace', corruptWsId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', healthyWsId)).toBe(true);
    expect(readFileSync(corruptPath)).toEqual(expectedDamagedBytes);
  });

  it('isolates a corrupt User DB alone via refuseScope with zero byte mutation while Core and Workspaces stay admitted (A-FLT-64)', async () => {
    const healthyWsId = 'ws_00000000-0000-7000-8000-000000000010';
    const corruptUserId = 'usr_00000000-0000-7000-8000-000000000011';
    const healthyUserId = 'usr_00000000-0000-7000-8000-000000000012';
    const { dataRoot, uPaths } = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [healthyWsId],
      userIds: [corruptUserId, healthyUserId],
    });
    const corruptUserPath = uPaths.get(corruptUserId)!;
    const expectedDamagedBytes = corruptHeader(corruptUserPath);

    expect(await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'user', corruptUserId)).toBe(false);
    expect(scopeAuthorityFailure(dataRoot, 'user', corruptUserId)).toMatchObject({
      scope: 'user',
      id: corruptUserId,
      check: 'database',
      reasonCategory: 'corrupt',
    });
    expect(() => assertScopeAdmitted(dataRoot, 'user', corruptUserId)).toThrow(/quarantined/);
    expect(isScopeAdmitted(dataRoot, 'user', healthyUserId)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'workspace', healthyWsId)).toBe(true);
    expect(readFileSync(corruptUserPath)).toEqual(expectedDamagedBytes);
    expect(existsSync(`${corruptUserPath}-wal`)).toBe(false);

    const { initialSnapshot } = loadStartupBootAndConfig({ dataRoot, hasActiveS2Config: false });
    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      initialSnapshot,
      s2ConfigActive: false,
    });
    expect(await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).toEqual({
      hydratedCount: 0,
    });
    expect(readFileSync(corruptUserPath)).toEqual(expectedDamagedBytes);
  });

  it('still refuses mixed root when corrupt Workspace comes first and a readable sibling holds Supply, a readable User holds a head, or Core holds a removed head', async () => {
    // Subcase A: corrupt Workspace FIRST, readable sibling holds an active supply.catalog/default head.
    const corruptWsA = 'ws_00000000-0000-7000-8000-000000000021';
    const supplyWsB = 'ws_00000000-0000-7000-8000-000000000022';
    const rootA = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [corruptWsA, supplyWsB],
    });
    const damagedBytesA = corruptHeader(rootA.wsPaths.get(corruptWsA)!);
    const supplyKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: supplyWsB,
      kind: 'supply.catalog',
      instanceId: 'default',
    };
    const supplyDb = new Database(rootA.wsPaths.get(supplyWsB)!);
    try {
      initializeConfigRevisionInTx(wrapDb(supplyDb), supplyCatalogKindDescriptor, {
        key: supplyKey,
        origin: 'shipped-defaults',
        document: supplyCatalogKindDescriptor.parseDocument(
          SupplyCatalogConfigV2Schema.parse({
            schemaVersion: 2,
            scope: 'workspace',
            mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
            skills: { entries: [], versions: [] },
            plugins: { entries: [], versions: [], installations: [] },
            connectors: { entries: [], versions: [] },
          }),
          supplyKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:00:00.000Z',
        targetGeneration: '1',
      });
      supplyDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      supplyDb.close();
    }

    expect(await hasPersistedS2ConfigHeadsInExistingDbs(rootA.dataRoot)).toBe(true);
    expect(isScopeAdmitted(rootA.dataRoot, 'workspace', corruptWsA)).toBe(false);
    expect(readFileSync(rootA.wsPaths.get(corruptWsA)!)).toEqual(damagedBytesA);

    const startupA = loadStartupBootAndConfig({
      dataRoot: rootA.dataRoot,
      hasActiveS2Config: false,
    });
    const managerA = createRuntimeConfigManager({
      dataRoot: rootA.dataRoot,
      initialSnapshot: startupA.initialSnapshot,
      s2ConfigActive: false,
    });
    await expect(hydrateRuntimeConfigFromS2Storage(rootA.dataRoot, managerA)).rejects.toMatchObject(
      { code: 'unconverted_mixed_root', status: 409 }
    );
    expect(managerA.hasActiveS2Config()).toBe(true);

    // Subcase B: corrupt Workspace FIRST, healthy sibling has 0 heads, readable User holds an active head.
    const corruptWsB = 'ws_00000000-0000-7000-8000-000000000031';
    const cleanWsB = 'ws_00000000-0000-7000-8000-000000000032';
    const userWithHead = 'usr_00000000-0000-7000-8000-000000000033';
    const rootB = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [corruptWsB, cleanWsB],
      userIds: [userWithHead],
    });
    const damagedBytesB = corruptHeader(rootB.wsPaths.get(corruptWsB)!);
    const userPrefKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: userWithHead,
      kind: 'user.preferences',
      instanceId: 'default',
    };
    const uDb = new Database(rootB.uPaths.get(userWithHead)!);
    try {
      initializeConfigRevisionInTx(wrapDb(uDb), userPreferencesKindDescriptor, {
        key: userPrefKey,
        origin: 'shipped-defaults',
        document: userPreferencesKindDescriptor.parseDocument(
          UserPreferencesConfigV1Schema.parse({ schemaVersion: 1, workspaces: [] }),
          userPrefKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:00:00.000Z',
        targetGeneration: '1',
      });
      uDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      uDb.close();
    }

    expect(await hasPersistedS2ConfigHeadsInExistingDbs(rootB.dataRoot)).toBe(true);
    expect(isScopeAdmitted(rootB.dataRoot, 'workspace', corruptWsB)).toBe(false);
    expect(readFileSync(rootB.wsPaths.get(corruptWsB)!)).toEqual(damagedBytesB);

    const startupB = loadStartupBootAndConfig({
      dataRoot: rootB.dataRoot,
      hasActiveS2Config: false,
    });
    const managerB = createRuntimeConfigManager({
      dataRoot: rootB.dataRoot,
      initialSnapshot: startupB.initialSnapshot,
      s2ConfigActive: false,
    });
    await expect(hydrateRuntimeConfigFromS2Storage(rootB.dataRoot, managerB)).rejects.toMatchObject(
      { code: 'unconverted_mixed_root', status: 409 }
    );

    // Subcase C: readable Core holds ONLY a removed (tombstoned) removable head -> still refuses mixed root.
    const corruptWsC = 'ws_00000000-0000-7000-8000-000000000034';
    const rootC = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [corruptWsC],
    });
    const damagedBytesC = corruptHeader(rootC.wsPaths.get(corruptWsC)!);
    const localAiKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'local-ai',
      instanceId: 'llama-cpp',
    };
    const coreDbC = new Database(rootC.corePath);
    try {
      const init = initializeConfigRevisionInTx(wrapDb(coreDbC), localAiKindDescriptor, {
        key: localAiKey,
        origin: 'shipped-defaults',
        document: localAiKindDescriptor.parseDocument(
          LocalAiBackendConfigV1Schema.parse({
            schemaVersion: 1,
            backendId: 'llama-cpp',
            enabled: false,
            selectedModelId: 'model-1',
            threads: 2,
            licenseAcceptance: {
              acceptedAt: '2026-12-28T15:00:00.000Z',
              modelId: 'model-1',
            },
          }),
          localAiKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:00:00.000Z',
        targetGeneration: 'dep_test',
      });
      publishConfigRevisionInTx(wrapDb(coreDbC), localAiKindDescriptor, {
        key: localAiKey,
        expectedRevisionId: init.revisionId,
        document: null,
        remove: true,
        proposer: { kind: 'user', id: rootC.ownerUserId },
        reason: 'Remove local-ai backend leaving tombstoned head',
        requestKey: `req_rm_${randomUUID()}`,
        inputHash: `sha256:${'4'.repeat(64)}`,
        decisionId: allocateEntityId('pd'),
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:01:00.000Z',
        targetGeneration: 'dep_test',
      });
      coreDbC.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      coreDbC.close();
    }

    expect(await hasPersistedS2ConfigHeadsInExistingDbs(rootC.dataRoot)).toBe(true);
    expect(readFileSync(rootC.wsPaths.get(corruptWsC)!)).toEqual(damagedBytesC);

    const startupC = loadStartupBootAndConfig({
      dataRoot: rootC.dataRoot,
      hasActiveS2Config: false,
    });
    const managerC = createRuntimeConfigManager({
      dataRoot: rootC.dataRoot,
      initialSnapshot: startupC.initialSnapshot,
      s2ConfigActive: false,
    });
    await expect(hydrateRuntimeConfigFromS2Storage(rootC.dataRoot, managerC)).rejects.toMatchObject(
      { code: 'unconverted_mixed_root', status: 409 }
    );
  });

  it('stops boot on Core corruption, cancelled reads, shared worker/busy faults, unknown errors, and unreadable scope enumeration (A-FLT-66)', async () => {
    // 1. Corrupt Core DB MUST throw and stop boot.
    const ws1 = 'ws_00000000-0000-7000-8000-000000000041';
    const rootCoreCorrupt = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [ws1],
    });
    corruptHeader(rootCoreCorrupt.corePath);
    await expect(hasPersistedS2ConfigHeadsInExistingDbs(rootCoreCorrupt.dataRoot)).rejects.toThrow(
      ControlStoreWorkerError
    );

    // 2. Cancelled signal, shared unavailable/busy worker fault, and unknown error MUST throw and
    // NEVER call refuseScope on the healthy Workspace.
    const ws2 = 'ws_00000000-0000-7000-8000-000000000042';
    const rootShared = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [ws2],
    });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      hasPersistedS2ConfigHeadsInExistingDbs(rootShared.dataRoot, aborted.signal)
    ).rejects.toThrow();
    expect(isScopeAdmitted(rootShared.dataRoot, 'workspace', ws2)).toBe(true);

    const client = getCoreStorageClient(rootShared.dataRoot);
    const realRead = client.read.bind(client);

    for (const injected of [
      new ControlStoreWorkerError('unavailable', 'not-committed', undefined, undefined, null, {
        diagnostic: { stage: 'open' },
      }),
      new ControlStoreBusyError(),
      new ControlStoreWorkerError('no-space', 'not-committed', undefined, undefined, null, {
        diagnostic: { stage: 'open' },
      }),
      new ControlStoreWorkerError('sql-failed', 'not-committed', undefined, undefined, null, {
        diagnostic: { stage: 'execute' },
      }),
      new Error('Unexpected non-storage failure'),
    ]) {
      vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, opts) => {
        if (target.scope === 'workspace') {
          throw injected;
        }
        return realRead(target, op, payload, opts);
      });
      await expect(hasPersistedS2ConfigHeadsInExistingDbs(rootShared.dataRoot)).rejects.toThrow();
      expect(isScopeAdmitted(rootShared.dataRoot, 'workspace', ws2)).toBe(true);
      vi.restoreAllMocks();
    }

    // 3. Unreadable users/ directory (scope enumeration failure) MUST throw and stop boot.
    const ws3 = 'ws_00000000-0000-7000-8000-000000000043';
    const usr3 = 'usr_00000000-0000-7000-8000-000000000044';
    const rootEnum = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [ws3],
      userIds: [usr3],
    });
    const usersDir = join(rootEnum.dataRoot, 'users');
    chmodSync(usersDir, 0o000);
    chmodRestore.push({ path: usersDir, mode: 0o755 });
    await expect(hasPersistedS2ConfigHeadsInExistingDbs(rootEnum.dataRoot)).rejects.toThrow();
  });

  it('isolates corrupt Workspace and corrupt User during current S2 root hydration while hydrating healthy sibling Workspace and User configs', async () => {
    const corruptWs = 'ws_00000000-0000-7000-8000-000000000051';
    const healthyWs = 'ws_00000000-0000-7000-8000-000000000052';
    const corruptUser = 'usr_00000000-0000-7000-8000-000000000053';
    const healthyUser = 'usr_00000000-0000-7000-8000-000000000054';
    const { dataRoot, wsPaths, uPaths } = createScopedRoot({
      layout: 's2-active',
      workspaceIds: [corruptWs, healthyWs],
      userIds: [corruptUser, healthyUser],
    });

    const damagedWsBytes = corruptHeader(wsPaths.get(corruptWs)!);
    const damagedUserBytes = corruptHeader(uPaths.get(corruptUser)!);

    const healthyWsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: healthyWs,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const wsDb = new Database(wsPaths.get(healthyWs)!);
    try {
      initializeConfigRevisionInTx(wrapDb(wsDb), workspaceSettingsKindDescriptor, {
        key: healthyWsKey,
        origin: 'shipped-defaults',
        document: workspaceSettingsKindDescriptor.parseDocument(
          WorkspaceSettingsConfigV2Schema.parse({
            schemaVersion: 2,
            defaultAgentId: 'codex',
            agents: [],
            internalRoles: [],
            roots: [],
          }),
          healthyWsKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:00:00.000Z',
        targetGeneration: '1',
      });
      wsDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      wsDb.close();
    }

    const healthyUserKey: ConfigEntityKey = {
      scopeKind: 'user',
      ownerId: healthyUser,
      kind: 'user.preferences',
      instanceId: 'default',
    };
    const uDb = new Database(uPaths.get(healthyUser)!);
    try {
      initializeConfigRevisionInTx(wrapDb(uDb), userPreferencesKindDescriptor, {
        key: healthyUserKey,
        origin: 'shipped-defaults',
        document: userPreferencesKindDescriptor.parseDocument(
          UserPreferencesConfigV1Schema.parse({
            schemaVersion: 1,
            workspaces: [{ workspaceId: healthyWs, logicalModelId: 'fast', internalRoles: [] }],
          }),
          healthyUserKey
        ).document,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T15:00:00.000Z',
        targetGeneration: '1',
      });
      uDb.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      uDb.close();
    }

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

  function createS2HydrationFixture(workspaceId: string, userId: string) {
    const root = createScopedRoot({
      layout: 's2-active',
      workspaceIds: [workspaceId],
      userIds: [userId],
    });
    const wsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const wsDb = new Database(root.wsPaths.get(workspaceId)!);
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
    const uDb = new Database(root.uPaths.get(userId)!);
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

  it('attributes proved local Workspace and User database faults at open while leaving Core corruption and serialized unexpected errors unattributed', async () => {
    const corruptWs = 'ws_00000000-0000-7000-8000-000000000061';
    const corruptUser = 'usr_00000000-0000-7000-8000-000000000062';
    const localRoot = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [corruptWs],
      userIds: [corruptUser],
    });
    const damagedWsBytes = corruptHeader(localRoot.wsPaths.get(corruptWs)!);
    const damagedUserBytes = corruptHeader(localRoot.uPaths.get(corruptUser)!);
    const localClient = getCoreStorageClient(localRoot.dataRoot);

    let wsErr: unknown;
    try {
      await localClient.read(
        workspaceGenerationTarget(localRoot.dataRoot, corruptWs, 1),
        configStorageOperations.ops.listHeads,
        { scopeKind: 'workspace', ownerId: corruptWs, includeRemoved: true }
      );
    } catch (error) {
      wsErr = error;
    }
    expect(wsErr).toBeInstanceOf(ControlStoreWorkerError);
    expect((wsErr as ControlStoreWorkerError).code).toBe('integrity');
    expect((wsErr as ControlStoreWorkerError).commit).toBe('not-committed');
    expect((wsErr as ControlStoreWorkerError).diagnostic?.stage).toBe('open');
    expect((wsErr as ControlStoreWorkerError).diagnostic?.check).toBe(
      SCOPED_TARGET_DB_FAULT_CHECK.workspace
    );
    expect(readFileSync(localRoot.wsPaths.get(corruptWs)!)).toEqual(damagedWsBytes);
    expect(existsSync(`${localRoot.wsPaths.get(corruptWs)!}-wal`)).toBe(false);
    expect(existsSync(`${localRoot.wsPaths.get(corruptWs)!}-shm`)).toBe(false);

    let userErr: unknown;
    try {
      await localClient.read(
        userTarget(localRoot.dataRoot, corruptUser),
        configStorageOperations.ops.listHeads,
        { scopeKind: 'user', ownerId: corruptUser, includeRemoved: true }
      );
    } catch (error) {
      userErr = error;
    }
    expect(userErr).toBeInstanceOf(ControlStoreWorkerError);
    expect((userErr as ControlStoreWorkerError).code).toBe('integrity');
    expect((userErr as ControlStoreWorkerError).commit).toBe('not-committed');
    expect((userErr as ControlStoreWorkerError).diagnostic?.stage).toBe('open');
    expect((userErr as ControlStoreWorkerError).diagnostic?.check).toBe(
      SCOPED_TARGET_DB_FAULT_CHECK.user
    );
    expect(readFileSync(localRoot.uPaths.get(corruptUser)!)).toEqual(damagedUserBytes);
    expect(existsSync(`${localRoot.uPaths.get(corruptUser)!}-wal`)).toBe(false);
    expect(existsSync(`${localRoot.uPaths.get(corruptUser)!}-shm`)).toBe(false);

    // Corrupt Core DB MUST NOT stamp local Workspace or User attribution when opening healthy scopes.
    const healthyWs = 'ws_00000000-0000-7000-8000-000000000063';
    const healthyUser = 'usr_00000000-0000-7000-8000-000000000064';
    const coreCorruptRoot = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [healthyWs],
      userIds: [healthyUser],
    });
    const healthyWsBytes = readFileSync(coreCorruptRoot.wsPaths.get(healthyWs)!);
    const healthyUserBytes = readFileSync(coreCorruptRoot.uPaths.get(healthyUser)!);
    corruptHeader(coreCorruptRoot.corePath);
    const coreCorruptClient = getCoreStorageClient(coreCorruptRoot.dataRoot);

    let wsViaCorruptCore: unknown;
    try {
      await coreCorruptClient.read(
        workspaceGenerationTarget(coreCorruptRoot.dataRoot, healthyWs, 1),
        configStorageOperations.ops.listHeads,
        { scopeKind: 'workspace', ownerId: healthyWs, includeRemoved: true }
      );
    } catch (error) {
      wsViaCorruptCore = error;
    }
    expect(wsViaCorruptCore).toBeInstanceOf(ControlStoreWorkerError);
    expect((wsViaCorruptCore as ControlStoreWorkerError).code).toBe('integrity');
    expect((wsViaCorruptCore as ControlStoreWorkerError).diagnostic?.stage).toBe('open');
    expect((wsViaCorruptCore as ControlStoreWorkerError).diagnostic?.check).toBeUndefined();
    expect(readFileSync(coreCorruptRoot.wsPaths.get(healthyWs)!)).toEqual(healthyWsBytes);

    let userViaCorruptCore: unknown;
    try {
      await coreCorruptClient.read(
        userTarget(coreCorruptRoot.dataRoot, healthyUser),
        configStorageOperations.ops.listHeads,
        { scopeKind: 'user', ownerId: healthyUser, includeRemoved: true }
      );
    } catch (error) {
      userViaCorruptCore = error;
    }
    expect(userViaCorruptCore).toBeInstanceOf(ControlStoreWorkerError);
    expect((userViaCorruptCore as ControlStoreWorkerError).code).toBe('integrity');
    expect((userViaCorruptCore as ControlStoreWorkerError).diagnostic?.stage).toBe('open');
    expect((userViaCorruptCore as ControlStoreWorkerError).diagnostic?.check).toBeUndefined();
    expect(readFileSync(coreCorruptRoot.uPaths.get(healthyUser)!)).toEqual(healthyUserBytes);

    // Real worker serialization of an unexpected error at open defaults to unattributed sql-failed.
    const serializedUnexpected = deserializeStorageError(
      serializeStorageError(new Error('unexpected-open-fault'), 'config.list-heads', {
        stage: 'open',
      })
    );
    expect(serializedUnexpected).toBeInstanceOf(ControlStoreWorkerError);
    expect((serializedUnexpected as ControlStoreWorkerError).code).toBe('sql-failed');
    expect((serializedUnexpected as ControlStoreWorkerError).commit).toBe('not-committed');
    expect((serializedUnexpected as ControlStoreWorkerError).diagnostic?.stage).toBe('open');
    expect((serializedUnexpected as ControlStoreWorkerError).diagnostic?.check).toBeUndefined();
  });

  it('propagates real serialized unexpected open failure on a healthy Workspace during legacy scan without holding the Workspace', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000071';
    const usr = 'usr_00000000-0000-7000-8000-000000000072';
    const root = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [ws],
      userIds: [usr],
    });
    const client = getCoreStorageClient(root.dataRoot);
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

    await expect(hasPersistedS2ConfigHeadsInExistingDbs(root.dataRoot)).rejects.toThrow(
      ControlStoreWorkerError
    );
    expect(isScopeAdmitted(root.dataRoot, 'workspace', ws)).toBe(true);
    expect(scopeAuthorityFailure(root.dataRoot, 'workspace', ws)).toBeUndefined();
    expect(isScopeAdmitted(root.dataRoot, 'user', usr)).toBe(true);
  });

  it('propagates real serialized unexpected open failure on a healthy User during legacy scan without holding the User', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000073';
    const usr = 'usr_00000000-0000-7000-8000-000000000074';
    const root = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [ws],
      userIds: [usr],
    });
    const client = getCoreStorageClient(root.dataRoot);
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

    await expect(hasPersistedS2ConfigHeadsInExistingDbs(root.dataRoot)).rejects.toThrow(
      ControlStoreWorkerError
    );
    expect(isScopeAdmitted(root.dataRoot, 'workspace', ws)).toBe(true);
    expect(isScopeAdmitted(root.dataRoot, 'user', usr)).toBe(true);
    expect(scopeAuthorityFailure(root.dataRoot, 'user', usr)).toBeUndefined();
  });

  it('propagates real serialized unexpected open failure on a healthy S2 Workspace during hydration without holding the Workspace', async () => {
    const ws = 'ws_00000000-0000-7000-8000-000000000075';
    const usr = 'usr_00000000-0000-7000-8000-000000000076';
    const { dataRoot, runtimeConfig } = createS2HydrationFixture(ws, usr);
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
    const { dataRoot, runtimeConfig } = createS2HydrationFixture(ws, usr);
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

  it('propagates unattributed or mismatched open integrity failures across scan and hydration while keeping healthy scopes admitted', async () => {
    const unattributedIntegrity = deserializeStorageError(
      serializeStorageError(
        new ControlStoreWorkerError('integrity', 'not-committed'),
        'config.list-heads',
        { stage: 'open' }
      )
    );
    const wrongScopeForWorkspace = deserializeStorageError(
      serializeStorageError(
        new ControlStoreWorkerError('integrity', 'not-committed', undefined, undefined, null, {
          diagnostic: { check: SCOPED_TARGET_DB_FAULT_CHECK.user, stage: 'open' },
        }),
        'config.list-heads',
        { stage: 'open' }
      )
    );
    const wrongScopeForUser = deserializeStorageError(
      serializeStorageError(
        new ControlStoreWorkerError('integrity', 'not-committed', undefined, undefined, null, {
          diagnostic: { check: SCOPED_TARGET_DB_FAULT_CHECK.workspace, stage: 'open' },
        }),
        'config.list-heads',
        { stage: 'open' }
      )
    );

    const wsScan = 'ws_00000000-0000-7000-8000-000000000081';
    const usrScan = 'usr_00000000-0000-7000-8000-000000000082';
    const scanRoot = createScopedRoot({
      layout: 'unconverted-legacy',
      workspaceIds: [wsScan],
      userIds: [usrScan],
    });
    const scanClient = getCoreStorageClient(scanRoot.dataRoot);
    const realScanRead = scanClient.read.bind(scanClient);
    for (const [scope, injected] of [
      ['workspace', unattributedIntegrity],
      ['workspace', wrongScopeForWorkspace],
      ['user', unattributedIntegrity],
      ['user', wrongScopeForUser],
    ] as const) {
      vi.spyOn(scanClient, 'read').mockImplementation(async (target, op, payload, opts) => {
        if (target.scope === scope) throw injected;
        return realScanRead(target, op, payload, opts);
      });
      await expect(hasPersistedS2ConfigHeadsInExistingDbs(scanRoot.dataRoot)).rejects.toThrow(
        ControlStoreWorkerError
      );
      expect(isScopeAdmitted(scanRoot.dataRoot, 'workspace', wsScan)).toBe(true);
      expect(isScopeAdmitted(scanRoot.dataRoot, 'user', usrScan)).toBe(true);
      vi.restoreAllMocks();
    }

    const wsHydrate = 'ws_00000000-0000-7000-8000-000000000083';
    const usrHydrate = 'usr_00000000-0000-7000-8000-000000000084';
    const hydrateFixture = createS2HydrationFixture(wsHydrate, usrHydrate);
    const hydrateClient = getCoreStorageClient(hydrateFixture.dataRoot);
    const realHydrateRead = hydrateClient.read.bind(hydrateClient);
    for (const [scope, injected] of [
      ['workspace', unattributedIntegrity],
      ['workspace', wrongScopeForWorkspace],
      ['user', unattributedIntegrity],
      ['user', wrongScopeForUser],
    ] as const) {
      vi.spyOn(hydrateClient, 'read').mockImplementation(async (target, op, payload, opts) => {
        if (target.scope === scope) throw injected;
        return realHydrateRead(target, op, payload, opts);
      });
      await expect(
        hydrateRuntimeConfigFromS2Storage(hydrateFixture.dataRoot, hydrateFixture.runtimeConfig)
      ).rejects.toThrow(ControlStoreWorkerError);
      expect(isScopeAdmitted(hydrateFixture.dataRoot, 'workspace', wsHydrate)).toBe(true);
      expect(isScopeAdmitted(hydrateFixture.dataRoot, 'user', usrHydrate)).toBe(true);
      vi.restoreAllMocks();
    }
  });
});
