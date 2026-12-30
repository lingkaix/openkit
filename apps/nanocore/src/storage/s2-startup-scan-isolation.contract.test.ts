// openkit-test-platform: posix

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  assertScopeAdmitted,
  isScopeAdmitted,
  scopeAuthorityFailure,
} from '../bootstrap/readiness.js';
import { hydrateRuntimeConfigFromS2Storage } from '../config/config-operation-implementations.js';
import { createRuntimeConfigManager, loadStartupBootAndConfig } from '../config/runtime-config.js';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { page } from '../test-support/workspace-content.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, userDbPath, workspaceGenerationPath } from './fs-layout.js';

interface SeededHydrationBase {
  readonly dataRoot: string;
  readonly corruptWsId: string;
  readonly healthyWsId: string;
  readonly corruptUserId: string;
  readonly healthyUserId: string;
}

const tempRoots: string[] = [];
let base: SeededHydrationBase;

function corruptHeader(filePath: string): Buffer {
  const original = readFileSync(filePath);
  const damaged = Buffer.from(original);
  damaged.fill(0xa5, 0, Math.min(4096, damaged.length));
  writeFileSync(filePath, damaged);
  return damaged;
}

function wsDbPathFor(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

function createHydrationRuntime(dataRoot: string) {
  const { initialSnapshot } = loadStartupBootAndConfig({
    dataRoot,
    hasActiveS2Config: true,
    env: { BETTER_AUTH_SECRET: 's2-startup-scan-isolation-secret-0123456789abcdef' },
  });
  return createRuntimeConfigManager({
    dataRoot,
    initialSnapshot,
    s2ConfigActive: true,
  });
}

async function copySeededRoot(): Promise<string> {
  const dataRoot = await copyRoot(base.dataRoot);
  tempRoots.push(dataRoot);
  return dataRoot;
}

beforeAll(async () => {
  const team = await seedTeam();
  const adminCaller = { authorization: `Bearer ${team.setup.token}` };
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  let healthyWsId: string;
  try {
    healthyWsId = ok(
      await core.call(
        'workspace.create',
        { name: 'Healthy Sibling WS' },
        team.administrator.session
      )
    ).id as string;

    const healthyWsKey = {
      scopeKind: 'workspace' as const,
      ownerId: healthyWsId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const wsHead = await readStandingConfig(core, adminCaller, healthyWsKey);
    await applyStandingConfig(
      core,
      adminCaller,
      healthyWsKey,
      {
        schemaVersion: 2,
        defaultAgentId: 'codex',
        agents: [],
        internalRoles: [],
        roots: [],
      },
      wsHead,
      'Publish Workspace settings through owner for hydration isolation check'
    );

    const healthyUserKey = {
      scopeKind: 'user' as const,
      ownerId: team.administrator.userId,
      kind: 'user.preferences',
      instanceId: 'default',
    };
    const healthyUserHead = await readStandingConfig(core, adminCaller, healthyUserKey);
    await applyStandingConfig(
      core,
      adminCaller,
      healthyUserKey,
      {
        schemaVersion: 1,
        workspaces: [{ workspaceId: healthyWsId, logicalModelId: 'fast', internalRoles: [] }],
      },
      healthyUserHead,
      'Publish healthy sibling User preferences through owner'
    );

    // Initialize the second registered User's database through a public User-scope operation so
    // the corruption case damages an authentic User database rather than hand-planting SQLite rows.
    ok(
      await core.call(
        'memory.create',
        {
          baseRevision: null,
          pageId: 'memory',
          summary: 'Initialize second User database',
          content: page('Sibling User Memory', 'Sibling user memory entry.', {
            kind: 'user',
            userId: team.owner.userId,
          }),
        },
        team.owner.session
      )
    );
  } finally {
    expect(await core.stop()).toBe(0);
  }

  base = {
    dataRoot: team.dataRoot,
    corruptWsId: team.workspaceId,
    healthyWsId,
    corruptUserId: team.owner.userId,
    healthyUserId: team.administrator.userId,
  };
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownAllCoreStorageClients().catch(() => undefined);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

afterAll(disposeCores);

describe('Current S2 root hydration scoped failure isolation (A-FLT-64/65/66/68)', () => {
  it('isolates corrupt Workspace and corrupt User during current S2 root hydration with bytes unchanged while hydrating healthy sibling Workspace and User configs', async () => {
    const dataRoot = await copySeededRoot();
    const corruptWsPath = wsDbPathFor(dataRoot, base.corruptWsId);
    const corruptUserPath = userDbPath(dataRoot, base.corruptUserId);

    const damagedWsBytes = corruptHeader(corruptWsPath);
    const damagedUserBytes = corruptHeader(corruptUserPath);
    const runtimeConfig = createHydrationRuntime(dataRoot);

    const result = await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    expect(result.hydratedCount).toBeGreaterThanOrEqual(2);
    expect(isScopeAdmitted(dataRoot, 'workspace', base.corruptWsId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'user', base.corruptUserId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', base.healthyWsId)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'user', base.healthyUserId)).toBe(true);
    expect(readFileSync(corruptWsPath)).toEqual(damagedWsBytes);
    expect(readFileSync(corruptUserPath)).toEqual(damagedUserBytes);
    expect(existsSync(`${corruptWsPath}-wal`)).toBe(false);
    expect(existsSync(`${corruptUserPath}-wal`)).toBe(false);
    expect(
      runtimeConfig.current().workspaceConfigs.find((w) => w.workspaceId === base.healthyWsId)
        ?.config.workspace.defaultAgentId
    ).toBe('codex');
    expect(
      runtimeConfig
        .current()
        .userConfigs.find((u) => u.userId === base.healthyUserId)
        ?.config.workspaces.find((w) => w.workspaceId === base.healthyWsId)?.logicalModelId
    ).toBe('fast');
  });

  it('holds a busy Workspace and a busy User as unavailable during configuration loading while loading healthy sibling Workspace and User configs', async () => {
    const dataRoot = await copySeededRoot();
    const runtimeConfig = createHydrationRuntime(dataRoot);
    const client = getCoreStorageClient(dataRoot);
    const realRead = client.read.bind(client);
    const busyWsDbPath = wsDbPathFor(dataRoot, base.corruptWsId);
    const busyUserDbPath = userDbPath(dataRoot, base.corruptUserId);
    const busyWsBytesBefore = readFileSync(busyWsDbPath);
    const busyUserBytesBefore = readFileSync(busyUserDbPath);

    vi.spyOn(client, 'read').mockImplementation(async (target, op, payload, opts) => {
      if (target.scope === 'workspace' && target.dbPath === busyWsDbPath) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
      if (target.scope === 'user' && target.dbPath === busyUserDbPath) {
        throw new ControlStoreWorkerError('busy', 'not-committed');
      }
      return realRead(target, op, payload, opts);
    });

    const result = await hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig);
    expect(result.hydratedCount).toBeGreaterThanOrEqual(2);
    expect(isScopeAdmitted(dataRoot, 'workspace', base.corruptWsId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'user', base.corruptUserId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', base.healthyWsId)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'user', base.healthyUserId)).toBe(true);
    expect(scopeAuthorityFailure(dataRoot, 'workspace', base.corruptWsId)).toMatchObject({
      check: 'database',
      reasonCategory: 'unavailable',
    });
    expect(scopeAuthorityFailure(dataRoot, 'workspace', base.corruptWsId)?.stage).toBeUndefined();
    expect(scopeAuthorityFailure(dataRoot, 'user', base.corruptUserId)).toMatchObject({
      check: 'database',
      reasonCategory: 'unavailable',
    });
    expect(() => assertScopeAdmitted(dataRoot, 'workspace', base.corruptWsId)).toThrow(
      expect.objectContaining({ code: 'operation_storage_unavailable', status: 503 })
    );
    expect(() => assertScopeAdmitted(dataRoot, 'user', base.corruptUserId)).toThrow(
      expect.objectContaining({ code: 'operation_storage_unavailable', status: 503 })
    );
    expect(readFileSync(busyWsDbPath)).toEqual(busyWsBytesBefore);
    expect(readFileSync(busyUserDbPath)).toEqual(busyUserBytesBefore);
    expect(
      runtimeConfig.current().workspaceConfigs.find((w) => w.workspaceId === base.healthyWsId)
        ?.config.workspace.defaultAgentId
    ).toBe('codex');
    expect(
      runtimeConfig
        .current()
        .userConfigs.find((u) => u.userId === base.healthyUserId)
        ?.config.workspaces.find((w) => w.workspaceId === base.healthyWsId)?.logicalModelId
    ).toBe('fast');
  });

  it('stops hydration on Core corruption without mutating healthy sibling Workspace or User bytes (A-FLT-66)', async () => {
    const dataRoot = await copySeededRoot();
    const runtimeConfig = createHydrationRuntime(dataRoot);
    const healthyWsPath = wsDbPathFor(dataRoot, base.healthyWsId);
    const healthyUserPath = userDbPath(dataRoot, base.healthyUserId);
    const healthyWsBytes = readFileSync(healthyWsPath);
    const healthyUserBytes = readFileSync(healthyUserPath);
    corruptHeader(coreDbPath(dataRoot));

    await expect(hydrateRuntimeConfigFromS2Storage(dataRoot, runtimeConfig)).rejects.toThrow();
    expect(readFileSync(healthyWsPath)).toEqual(healthyWsBytes);
    expect(readFileSync(healthyUserPath)).toEqual(healthyUserBytes);
  });
});
