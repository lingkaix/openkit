// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceSettingsConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createCatalogOperationImplementations } from '../catalog/catalog-operations.js';
import { readWorkspaceCatalogOffMain } from '../catalog/supply-storage.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import {
  hydrateRuntimeConfigFromS2Storage,
  publishActiveWorkspaceConfigFromS2Storage,
} from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { readTeamToolSupply } from '../runtime/team-tools.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import type { StorageWriteTx } from './control-store.js';
import { workspaceLiveDir } from './fs-layout.js';
import type { StorageCaller } from './storage-caller.js';
import {
  createStorageFixture,
  readFixtureSupplySet,
  type StorageFixture,
} from './test-support/storage-fixture.js';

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

    // Seed workspace.settings/default in Workspace SQLite so publishActiveWorkspaceConfigFromS2Storage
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

    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    const ops = createCatalogOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeAdminContext(adminId);
    const runWs = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, memberUserIds: [adminId] },
        fn
      );

    // 1. Create two HTTP MCP servers through public catalog.mcp-create (zero catalog.json on disk).
    await runWs(async () =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-echo',
          displayName: 'Echo Server',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41901/mcp' },
          expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
        },
        ctx
      )
    );
    await runWs(async () =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-beta',
          displayName: 'Beta Server',
          allowedTools: ['beta'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41902/mcp' },
          expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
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
          expectedReadSet: beforeReauth.readSet,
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
    const restarted = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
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

    // 4. Post-restore targeted SQLite refresh (publishActiveWorkspaceConfigFromS2Storage) plus
    // full safe S2 refresh (hydrateRuntimeConfigFromS2Storage) both populate entryIdentities.
    const restored = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    await publishActiveWorkspaceConfigFromS2Storage(dataRoot, restored, workspaceId, { signal });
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

    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    const ops = createCatalogOperationImplementations({ dataRoot, runtimeConfig });
    const ctx = makeAdminContext(adminId);
    const signal = new AbortController().signal;
    const runWs = <T>(fn: () => Promise<T>) =>
      withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, memberUserIds: [adminId] },
        fn
      );

    await runWs(async () =>
      ops['catalog.mcp-create'](
        {
          workspaceId,
          requestId: randomUUID(),
          id: 'mcp-echo',
          displayName: 'Echo Server',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'http://127.0.0.1:41903/mcp' },
          expectedReadSet: await readFixtureSupplySet(fixture, 'workspace'),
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
          expectedReadSet: initialDoc.readSet,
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
            expectedReadSet: beforeDisable.readSet,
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
});
