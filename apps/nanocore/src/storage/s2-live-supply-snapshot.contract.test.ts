// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createCatalogOperationImplementations } from '../catalog/catalog-operations.js';
import { readWorkspaceCatalogOffMain } from '../catalog/supply-storage.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import {
  hasPersistedS2ConfigHeadsInExistingDbs,
  hydrateRuntimeConfigFromS2Storage,
  refreshRestoredWorkspaceConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readTeamToolSupply } from '../runtime/team-tools.js';
import type { StorageWriteTx } from './control-store.js';
import { workspaceLiveDir } from './fs-layout.js';
import type { StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

// S2 §4.8, A-STO-43, d762defc: live SQLite Supply snapshot projection via projectCommittedSupplyMcpSnapshot,
// catalog.mcp-create / catalog.mcp-binding immediate activation & restart continuity with zero catalog.json,
// invalidation on activation uncertainty, and legacy-root Supply hydration preserving mixed-root exclusion.

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    await fixtures.pop()!.close();
  }
});

function wrapDbSql(db: StorageFixture['workspace']): ConfigSqlHandle {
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

function seedFixturePolicies(fixture: StorageFixture): void {
  const wrapTx = (db: StorageFixture['core']): StorageWriteTx =>
    ({
      get: (sql: string, ...params: unknown[]) => db.prepare(sql).get(...params),
      all: (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params),
      run: (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params),
      exec: (sql: string) => db.exec(sql),
    }) as unknown as StorageWriteTx;
  ensureInitialPolicyRevisionInTx(wrapTx(fixture.core), { kind: 'server' });
  ensureInitialPolicyRevisionInTx(wrapTx(fixture.workspace), {
    kind: 'workspace',
    workspaceId: fixture.workspaceId,
  });
}

function makeAdminContext(userId: string): Extract<AdmittedOperationContext, { kind: 'public' }> {
  return {
    kind: 'public',
    delivery: 'human',
    modelRole: null,
    actor: { kind: 'local', userId },
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true } satisfies StorageCaller,
    scope: { kind: 'server' },
    signal: new AbortController().signal,
  };
}

describe('S2 live Supply SQLite snapshot projection, reauthorization, and activation controls (d762defc)', () => {
  it('activates catalog.mcp-create and catalog.mcp-binding from SQLite with zero catalog.json, keeps both initially off, reauthorizes one, survives restart and restore refresh', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    seedFixturePolicies(fixture);
    const { dataRoot, workspaceId } = fixture;

    // Seed workspace.settings/default in Workspace SQLite so refreshRestoredWorkspaceConfigFromS2Storage
    // has a valid S2 Workspace standing settings head alongside supply.catalog/default.
    initializeConfigRevisionInTx(wrapDbSql(fixture.workspace), workspaceSettingsKindDescriptor, {
      key: {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      origin: 'shipped-defaults',
      document: WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        agents: [],
        internalRoles: [],
        roots: [],
      }),
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:00:00.000Z',
      targetGeneration: '1',
    });

    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      s2ConfigActive: true,
    });
    const ops = createCatalogOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeAdminContext(adminId);
    const runWs = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, memberUserIds: [adminId] },
        fn
      );

    // 1. Create two HTTP MCP servers through public catalog.mcp-create (zero catalog.json on disk).
    const createdEcho = await runWs(() =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-echo',
          displayName: 'Echo Server',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41901/mcp' },
          expectedRevision: 0,
        },
        ctx
      )
    );
    const createdBeta = await runWs(() =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-beta',
          displayName: 'Beta Server',
          allowedTools: ['beta'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41902/mcp' },
          expectedRevision: createdEcho.revision,
        },
        ctx
      )
    );

    expect(
      existsSync(join(workspaceLiveDir(dataRoot, workspaceId), 'catalog', 'catalog.json'))
    ).toBe(false);

    // Both servers are installed immediately in RuntimeConfig and initially off.
    const afterCreateEntry = runtimeConfig
      .current()
      .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId);
    expect(afterCreateEntry?.path).toBe(
      `sqlite://workspaces/${workspaceId}/supply.catalog/default`
    );
    expect(afterCreateEntry?.catalog.servers.find((s) => s.id === 'mcp-echo')?.enabled).toBe(false);
    expect(afterCreateEntry?.catalog.servers.find((s) => s.id === 'mcp-beta')?.enabled).toBe(false);
    expect(afterCreateEntry?.entryIdentities?.get('mcp-echo')?.availability).toBe('available');
    expect(afterCreateEntry?.entryIdentities?.get('mcp-beta')?.availability).toBe('available');

    const signal = new AbortController().signal;
    await expect(
      readTeamToolSupply(dataRoot, workspaceId, ['mcp-echo'], signal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });
    await expect(
      readTeamToolSupply(dataRoot, workspaceId, ['mcp-beta'], signal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });

    // 2. Reauthorize ONLY mcp-echo through public catalog.mcp-binding; mcp-beta stays off.
    const beforeReauth = await runWs(() =>
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, ctx.caller, signal)
    );
    const echoBinding = beforeReauth.mcp.bindings.find((b) => b.entryId === 'mcp-echo')!;
    await runWs(() =>
      ops['catalog.mcp-binding'](
        {
          workspaceId,
          requestId: randomUUID(),
          mcpId: 'mcp-echo',
          expectedRevision: createdBeta.revision,
          bindingRevision: echoBinding.revision,
          allowedTools: ['echo'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );

    const afterReauthDoc = await runWs(() =>
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, ctx.caller, signal)
    );
    const liveEntry = runtimeConfig
      .current()
      .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId);
    expect(liveEntry?.catalog.servers.find((s) => s.id === 'mcp-echo')?.enabled).toBe(true);
    expect(liveEntry?.catalog.servers.find((s) => s.id === 'mcp-beta')?.enabled).toBe(false);
    expect(runtimeConfig.matchesWorkspaceMcpEntry(workspaceId, 'mcp-echo', afterReauthDoc)).toBe(
      true
    );
    expect(runtimeConfig.matchesWorkspaceMcpEntry(workspaceId, 'mcp-beta', afterReauthDoc)).toBe(
      true
    );
    const suppliedEcho = await readTeamToolSupply(dataRoot, workspaceId, ['mcp-echo'], signal);
    expect(suppliedEcho.map((s) => s.id)).toEqual(['mcp-echo']);
    await expect(
      readTeamToolSupply(dataRoot, workspaceId, ['mcp-beta'], signal)
    ).rejects.toMatchObject({ status: 409, code: 'mcp-server-unavailable' });

    // 3. Restart hydration (fresh manager + hydrateRuntimeConfigFromS2Storage) preserves exact
    // SQLite Supply selection and entryIdentities with zero catalog.json.
    const restarted = createRuntimeConfigManager({ dataRoot, s2ConfigActive: true });
    const hydrated = await hydrateRuntimeConfigFromS2Storage(dataRoot, restarted, signal);
    expect(hydrated.hydratedCount).toBeGreaterThanOrEqual(2);
    expect(
      restarted
        .current()
        .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId)
        ?.catalog.servers.find((s) => s.id === 'mcp-echo')?.enabled
    ).toBe(true);
    expect(
      restarted
        .current()
        .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId)
        ?.catalog.servers.find((s) => s.id === 'mcp-beta')?.enabled
    ).toBe(false);
    expect(restarted.matchesWorkspaceMcpEntry(workspaceId, 'mcp-echo', afterReauthDoc)).toBe(true);
    expect(restarted.matchesWorkspaceMcpEntry(workspaceId, 'mcp-beta', afterReauthDoc)).toBe(true);

    // 4. Post-restore targeted SQLite refresh (refreshRestoredWorkspaceConfigFromS2Storage) plus
    // full safe S2 refresh (hydrateRuntimeConfigFromS2Storage) both populate entryIdentities.
    const restored = createRuntimeConfigManager({ dataRoot, s2ConfigActive: true });
    await refreshRestoredWorkspaceConfigFromS2Storage(dataRoot, workspaceId, restored, { signal });
    expect(restored.matchesWorkspaceMcpEntry(workspaceId, 'mcp-echo', afterReauthDoc)).toBe(true);
    expect(restored.matchesWorkspaceMcpEntry(workspaceId, 'mcp-beta', afterReauthDoc)).toBe(true);
    await hydrateRuntimeConfigFromS2Storage(dataRoot, restored, signal);
    expect(restored.matchesWorkspaceMcpEntry(workspaceId, 'mcp-echo', afterReauthDoc)).toBe(true);
    expect(
      existsSync(join(workspaceLiveDir(dataRoot, workspaceId), 'catalog', 'catalog.json'))
    ).toBe(false);
  });

  it('invalidates cached Workspace MCP projection and fails closed with 409 mcp_config_saved_activation_unknown when post-commit SQL projection is unreadable or uncertain', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    seedFixturePolicies(fixture);
    const { dataRoot, workspaceId } = fixture;

    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      s2ConfigActive: true,
    });
    const ops = createCatalogOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeAdminContext(adminId);
    const signal = new AbortController().signal;
    const runWs = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, memberUserIds: [adminId] },
        fn
      );

    const created = await runWs(() =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-echo',
          displayName: 'Echo Server',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41903/mcp' },
          expectedRevision: 0,
        },
        ctx
      )
    );
    const initialDoc = await runWs(() =>
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, ctx.caller, signal)
    );
    const binding1 = initialDoc.mcp.bindings.find((b) => b.entryId === 'mcp-echo')!;
    await runWs(() =>
      ops['catalog.mcp-binding'](
        {
          workspaceId,
          requestId: randomUUID(),
          mcpId: 'mcp-echo',
          expectedRevision: created.revision,
          bindingRevision: binding1.revision,
          allowedTools: ['echo'],
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );
    expect(
      runtimeConfig
        .current()
        .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId)
        ?.catalog.servers.find((s) => s.id === 'mcp-echo')?.enabled
    ).toBe(true);

    // Inject unreadable post-commit SQL projection on the next catalog.mcp-binding update:
    // must throw 409 mcp_config_saved_activation_unknown AND invalidate the previously enabled cache!
    const failingOps = createCatalogOperationImplementations({
      dataRoot,
      runtimeConfig: {
        current: () => runtimeConfig.current(),
        matchesWorkspaceMcpEntry: (wsId, entryId, saved) =>
          runtimeConfig.matchesWorkspaceMcpEntry(wsId, entryId, saved),
        invalidateWorkspaceMcpCatalog: (wsId) => runtimeConfig.invalidateWorkspaceMcpCatalog(wsId),
        publishCommittedConfigRevision: () => {
          throw new OperationError(
            'recovery_required',
            'Injected unreadable committed Supply snapshot.',
            409
          );
        },
      },
    });
    const beforeDisable = await runWs(() =>
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, ctx.caller, signal)
    );
    const binding2 = beforeDisable.mcp.bindings.find((b) => b.entryId === 'mcp-echo')!;
    await expect(
      runWs(() =>
        failingOps['catalog.mcp-binding'](
          {
            workspaceId,
            requestId: randomUUID(),
            mcpId: 'mcp-echo',
            expectedRevision: beforeDisable.revision,
            bindingRevision: binding2.revision,
            allowedTools: ['echo'],
            enabled: false,
            schemaPolicy: 'tracking',
            timeoutMs: 9_000,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'mcp_config_saved_activation_unknown',
      details: expect.objectContaining({
        auditAcknowledged: true,
        reloadStatus: 'unknown',
      }),
    });

    // Cached entry and committed ref MUST be invalidated on uncertainty so stale enabled=true cannot serve.
    expect(
      runtimeConfig.current().workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId)
    ).toBeUndefined();
    expect(
      runtimeConfig
        .current()
        .committedConfigRefs.get(`workspace:${workspaceId}:supply.catalog:default`)
    ).toBeUndefined();
  });

  it('hydrates globally-SQLite supply.catalog on an unconverted-legacy root without falsely tripping mixed-root exclusion, while still refusing real S2 config heads beside server.jsonc', async () => {
    const adminId = allocateEntityId('usr');
    const fixture = createStorageFixture([adminId]);
    fixtures.push(fixture);
    seedFixturePolicies(fixture);
    const { dataRoot, workspaceId } = fixture;

    // Place legacy config/server.jsonc (like legacy test roots / unconverted deployments).
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(join(dataRoot, 'config', 'server.jsonc'), JSON.stringify({ schemaVersion: 1 }));

    const runtimeConfig = createRuntimeConfigManager({
      dataRoot,
      s2ConfigActive: false,
    });
    const ops = createCatalogOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeAdminContext(adminId);
    const signal = new AbortController().signal;
    const runWs = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, memberUserIds: [adminId] },
        fn
      );

    await runWs(() =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'team-tool',
          displayName: 'Team Tool',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41904/mcp' },
          expectedRevision: 0,
        },
        ctx
      )
    );
    expect(runtimeConfig.hasActiveS2Config()).toBe(false);
    expect(await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot, signal)).toBe(false);

    // Restart hydration on legacy root hydrates supply.catalog/default without latching S2 config authority.
    const restarted = createRuntimeConfigManager({ dataRoot, s2ConfigActive: false });
    const hydrated = await hydrateRuntimeConfigFromS2Storage(dataRoot, restarted, signal);
    expect(hydrated.hydratedCount).toBe(1);
    expect(restarted.hasActiveS2Config()).toBe(false);
    expect(
      restarted
        .current()
        .workspaceMcpServerCatalogs.find((e) => e.workspaceId === workspaceId)
        ?.catalog.servers.find((s) => s.id === 'team-tool')?.id
    ).toBe('team-tool');

    // Adding a real non-supply S2 standing head beside config/server.jsonc MUST still fail closed!
    initializeConfigRevisionInTx(wrapDbSql(fixture.workspace), workspaceSettingsKindDescriptor, {
      key: {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      },
      origin: 'shipped-defaults',
      document: WorkspaceSettingsConfigV2Schema.parse({
        schemaVersion: 2,
        agents: [],
        internalRoles: [],
        roots: [],
      }),
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T11:05:00.000Z',
      targetGeneration: '1',
    });
    expect(await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot, signal)).toBe(true);
    await expect(
      hydrateRuntimeConfigFromS2Storage(
        dataRoot,
        createRuntimeConfigManager({ dataRoot, s2ConfigActive: false }),
        signal
      )
    ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
  });
});
