// openkit-test-platform: posix

import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { endAccessTokenRowInTx } from '../auth/identity-tx.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import {
  commandSender,
  createCatalogOperationImplementations,
} from '../catalog/catalog-operations.js';
import { computeConnectorProposalDigest } from '../catalog/connector-compiler.js';
import * as ecosystem from '../catalog/skill-ecosystem-source.js';
import {
  markSkillPayloadPurgedInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import {
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
  supplyStorageOperations,
} from '../catalog/supply-storage.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { prepareOperation } from '../operation-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { createServerMcpVaultOperationImplementations } from '../vault/server-mcp-vault-operations.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { controlStoreFor } from './control-store.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import {
  createStorageOperationRegistry,
  executeRegisteredStorageWrite,
} from './core-write-operation-table.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  readFixtureSupplySet,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

function skillTree(name: string, body: string) {
  return [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: ${name}\ndescription: Supply replay test skill\n---\n${body}\n`
      ).toString('base64'),
    },
  ];
}

function pluginTree(pluginName: string, skillBody: string) {
  const manifest = JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: pluginName,
    version: '1.0.0',
    description: 'Supply replay test plugin',
  });
  return [
    {
      kind: 'file' as const,
      path: 'plugin.json',
      contentBase64: Buffer.from(manifest, 'utf8').toString('base64'),
    },
    {
      kind: 'file' as const,
      path: 'skills/helper/SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: helper\ndescription: Plugin helper skill\n---\n${skillBody}\n`,
        'utf8'
      ).toString('base64'),
    },
  ];
}

const CONNECTOR_AUTH = {
  kind: 'header' as const,
  headerName: 'Authorization',
  scheme: 'bearer' as const,
};

function connectorEndpoint(region: 'US' | 'EU' | 'SEA' = 'US') {
  return `https://${region.toLowerCase()}-records.example.invalid/api`;
}

function connectorDeclaration(
  _name: string,
  summary: string,
  authentication: typeof CONNECTOR_AUTH | { readonly kind: 'none' } = CONNECTOR_AUTH
) {
  return {
    kind: 'http-openapi' as const,
    authentication,
    connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'records',
        purpose: summary,
        effect: 'read' as const,
        objectType: 'Record',
        targets: ['orgSlug'],
        dataClass: 'workspace' as const,
        openapi: {
          method: 'GET' as const,
          path: '/orgs/{org}/records',
          parameters: [
            {
              name: 'org',
              in: 'path' as const,
              required: true,
              schema: { connectionField: 'orgSlug' },
            },
          ],
          response: {
            successStatus: [200],
            schema: {
              type: 'object' as const,
              properties: {
                ok: { type: 'boolean' as const },
              },
              required: ['ok'],
            },
          },
        },
      },
    ],
  };
}

function connectorStageReview(
  entryId: string,
  declaration: ReturnType<typeof connectorDeclaration>,
  region: 'US' | 'EU' | 'SEA' = 'US'
) {
  const endpoint = connectorEndpoint(region);
  return {
    proposedEndpoint: endpoint,
    expectedProposalDigest: computeConnectorProposalDigest({ entryId, endpoint, declaration }),
  };
}

function connectorSelectReview(
  entryId: string,
  declaration: ReturnType<typeof connectorDeclaration>,
  region: 'US' | 'EU' | 'SEA' = 'US'
) {
  const endpoint = connectorEndpoint(region);
  return {
    expectedProposalDigest: computeConnectorProposalDigest({ entryId, endpoint, declaration }),
  };
}

function connectorConnection(workspaceId: string, region: 'US' | 'EU' | 'SEA') {
  return {
    kind: 'http-openapi' as const,
    connectionId: 'conn-primary',
    endpoint: connectorEndpoint(region),
    accountId: 'acct-1',
    connectionValues: { orgSlug: 'org-1' },
    audiences: { people: true, workers: false },
    grants: {},
    workspaceIds: [workspaceId],
  };
}

function makeHarness(fixtures: StorageFixture[], memberCount = 2) {
  const members = Array.from({ length: memberCount }, () => allocateEntityId('usr'));
  const fixture = createStorageFixture(members);
  const unregisterPolicy = registerLoadedServerPolicy(
    fixture.dataRoot,
    () => EMPTY_COMPILED_SERVER_POLICY
  );
  fixtures.push(fixture);
  seedFixtureUsers(fixture);
  const sessions = new Map<string, ReturnType<typeof seedFixtureSession>>(
    members.map((id) => [id, seedFixtureSession(fixture.dataRoot, id, 'administrator')])
  );
  initializeFixturePolicy(fixture);

  let reloads = 0;
  let closedSessions = 0;
  let vaultCalls = 0;

  const vaultUnlockState = createVaultUnlockState({ dataRoot: fixture.dataRoot });
  const countedVaultUnlockState = {
    backend: () => {
      vaultCalls += 1;
      return vaultUnlockState.backend();
    },
  } as typeof vaultUnlockState;

  const catalogOps = createCatalogOperationImplementations({
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ version: 1 }) as never,
      publishCommittedConfigRevision: () => {
        reloads += 1;
      },
      matchesWorkspaceMcpEntry: () => true,
    },
  });

  const serverOps = createServerMcpOperationImplementations({
    dataRoot: fixture.dataRoot,
    vaultUnlockState: countedVaultUnlockState,
    authorizeConnectorSelection: () => true,
    closeServerMcpSessions: async () => {
      closedSessions += 1;
    },
  });

  const vaultOps = createServerMcpVaultOperationImplementations({
    dataRoot: fixture.dataRoot,
    vaultUnlockState,
  });

  const runWs = async <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => T | Promise<T>
  ): Promise<Awaited<T>> => {
    const context = {
      ...sessions.get(userId)!,
      scope: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
    };
    return await withWorkerWorkspaceMembership(
      { dataRoot: fixture.dataRoot },
      { mode: 'workspace', workspaceId: fixture.workspaceId, memberUserIds: [userId] },
      () => fn(context)
    );
  };

  const runServer = async <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => T | Promise<T>
  ): Promise<Awaited<T>> => await fn(sessions.get(userId)!);

  let coreDb: Database.Database = fixture.core;
  let workspaceDb: Database.Database = fixture.workspace;
  const originalClose = fixture.close;
  fixtures[fixtures.length - 1] = {
    ...fixture,
    get core() {
      return coreDb;
    },
    get workspace() {
      return workspaceDb;
    },
    close: async () => {
      vaultUnlockState.lock();
      unregisterPolicy();
      if (workspaceDb.open) workspaceDb.close();
      if (coreDb.open) coreDb.close();
      await originalClose();
    },
  };

  const restartWorker = async () => {
    if (workspaceDb.open) workspaceDb.close();
    if (coreDb.open) coreDb.close();
    await shutdownCoreStorageClient(fixture.dataRoot);
    coreDb = new Database(coreDbPath(fixture.dataRoot));
    coreDb.pragma('foreign_keys = OFF');
    workspaceDb = new Database(
      workspaceGenerationPath(
        join(fixture.dataRoot, 'workspaces', fixture.workspaceId),
        fixture.workspaceId,
        1
      )
    );
    workspaceDb.pragma('foreign_keys = OFF');
  };

  const countAudits = (scope: 'workspace' | 'server') =>
    (
      (scope === 'workspace' ? workspaceDb : coreDb)
        .prepare('SELECT COUNT(*) AS count FROM audit_events')
        .get() as { count: number }
    ).count;

  const countReceipts = (scope: 'workspace' | 'server') =>
    (
      (scope === 'workspace' ? workspaceDb : coreDb)
        .prepare('SELECT COUNT(*) AS count FROM idempotency_requests')
        .get() as { count: number }
    ).count;

  const ageReceiptPastSevenDays = (
    scope: 'workspace' | 'server',
    requestId: string,
    options?: { prune?: boolean; exactBoundaryMs?: number }
  ) => {
    const db = scope === 'workspace' ? workspaceDb : coreDb;
    if (options?.exactBoundaryMs !== undefined) {
      const expiresAt = new Date(options.exactBoundaryMs).toISOString();
      const createdAt = new Date(options.exactBoundaryMs - 7 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare(
        `UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?`
      ).run(createdAt, expiresAt, requestId);
      db.prepare(`UPDATE audit_events SET created_at = ? WHERE request_id = ?`).run(
        createdAt,
        requestId
      );
      return;
    }
    const oldCreated = '2019-12-25T00:00:00.000Z';
    const oldExpired = '2020-01-01T00:00:00.000Z';
    db.prepare(`UPDATE audit_events SET created_at = ? WHERE request_id = ?`).run(
      oldCreated,
      requestId
    );
    if (options?.prune) {
      db.prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`).run(requestId);
    } else {
      db.prepare(
        `UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?`
      ).run(oldCreated, oldExpired, requestId);
    }
  };

  return {
    fixture,
    get coreDb() {
      return coreDb;
    },
    get workspaceDb() {
      return workspaceDb;
    },
    restartWorker,
    sessions,
    members,
    catalogOps,
    serverOps,
    vaultOps,
    unlockVault: async () => {
      await vaultUnlockState.unlock({ masterKey: randomBytes(32) });
    },
    runWs,
    runServer,
    countAudits,
    countReceipts,
    ageReceiptPastSevenDays,
    get reloads() {
      return reloads;
    },
    get closedSessions() {
      return closedSessions;
    },
    get vaultCalls() {
      return vaultCalls;
    },
  };
}

describe('CR-SUPPLY-REPLAY-1222 per-target Supply publication proof contract', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    for (const fixture of fixtures) {
      if (fixture.workspace.open) fixture.workspace.close();
      if (fixture.core.open) fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('replays Workspace and Server MCP binding updates across unrelated edits and 7-day receipt expiry with zero extra reloads, session closes, or Vault calls', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];

    // --- 1. Workspace MCP binding (15s after 10s + unrelated Workspace MCP create by admin B) ---
    const wsMcp = await h.runWs(adminA, async (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
          displayName: 'Primary Tool',
          allowedTools: ['search'],
          declaration: { kind: 'http', endpoint: 'https://primary.example.test/mcp' },
        },
        ctx
      )
    );
    await h.runWs(adminA, async (ctx) =>
      h.catalogOps['catalog.mcp-binding'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
          mcpId: wsMcp.entry.id,
          allowedTools: ['search'],
          bindingRevision: 1,
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );
    const bind15Input = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      mcpId: wsMcp.entry.id,
      allowedTools: ['search'],
      bindingRevision: 2,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 15_000,
    };
    const bind15 = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-binding'](bind15Input, ctx)
    );
    expect(bind15.revision).toBe(3);

    const unrelatedWsMcp = await h.runWs(adminB, async (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
          displayName: 'Unrelated Tool',
          allowedTools: ['ping'],
          declaration: { kind: 'http', endpoint: 'https://unrelated.example.test/mcp' },
        },
        ctx
      )
    );
    expect(unrelatedWsMcp.revision).toBe(4);

    // Live replay AND post-expiry pruned replay both succeed with zero extra reloads.
    const reloadsBefore = h.reloads;
    expect(
      (await h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-binding'](bind15Input, ctx)))
        .revision
    ).toBe(3);
    h.ageReceiptPastSevenDays('workspace', bind15Input.requestId, { prune: true });
    expect(
      (await h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-binding'](bind15Input, ctx)))
        .revision
    ).toBe(3);
    expect(h.reloads).toBe(reloadsBefore);

    // --- 2. Server MCP binding (15s after 10s + active Vault credential + unrelated Server MCP create by admin B) ---
    await h.unlockVault();
    const vaultAdmission = {
      dataRoot: h.fixture.dataRoot,
      runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
      readers: {},
    };
    const adminEntry = { kind: 'public' as const, actor: h.sessions.get(adminA)!.actor };
    const secretCreateInput = {
      requestId: randomUUID(),
      material: `fixture-server-mcp-secret-${randomUUID()}`,
    };
    const secretCreateOp = await prepareOperation(
      vaultAdmission,
      OPERATION_DEFINITIONS['vault.server-mcp-secret-create'],
      secretCreateInput,
      adminEntry
    );
    const { referenceId: srvRefId } = await secretCreateOp.run(({ context }) => {
      if (context.kind === 'bootstrap') throw new Error('Expected admitted context.');
      return h.vaultOps['vault.server-mcp-secret-create'](secretCreateInput, context);
    });
    const grantCreateInput = {
      requestId: randomUUID(),
      referenceId: srvRefId,
      destination: 'https://srv-primary.example.test',
    };
    const grantCreateOp = await prepareOperation(
      vaultAdmission,
      OPERATION_DEFINITIONS['vault.server-mcp-grant-create'],
      grantCreateInput,
      adminEntry
    );
    const { grantId: srvGrantId } = await grantCreateOp.run(({ context }) => {
      if (context.kind === 'bootstrap') throw new Error('Expected admitted context.');
      return h.vaultOps['vault.server-mcp-grant-create'](grantCreateInput, context);
    });
    const srvMcp = await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          displayName: 'Server Primary',
          allowedTools: ['fetch'],
          declaration: { kind: 'http', endpoint: 'https://srv-primary.example.test/mcp' },
        },
        ctx
      )
    );
    await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](
        {
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          mcpId: srvMcp.entry.id,
          allowedTools: ['fetch'],
          bindingRevision: 1,
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );
    const srvBind15Input = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      mcpId: srvMcp.entry.id,
      allowedTools: ['fetch'],
      bindingRevision: 2,
      credentialBindings: [
        {
          slot: 'token',
          vaultGrantId: srvGrantId,
          sink: { kind: 'header' as const, name: 'Authorization' },
          presentation: 'bearer' as const,
        },
      ],
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 15_000,
    };
    const vaultBeforeFirst = h.vaultCalls;
    const srvBind15 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
    );
    expect(srvBind15.revision).toBe(3);
    expect(h.vaultCalls).toBeGreaterThan(vaultBeforeFirst);

    const srvUnrelated = await h.runServer(adminB, async (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          displayName: 'Server Other',
          allowedTools: ['status'],
          declaration: { kind: 'http', endpoint: 'https://srv-other.example.test/mcp' },
        },
        ctx
      )
    );
    expect(srvUnrelated.revision).toBe(4);

    // Live replay AND expired pruned replay both succeed with zero session closes or Vault calls.
    const closedBefore = h.closedSessions;
    const vaultBefore = h.vaultCalls;
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
        )
      ).revision
    ).toBe(3);
    h.ageReceiptPastSevenDays('server', srvBind15Input.requestId, { prune: true });
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
        )
      ).revision
    ).toBe(3);
    expect(h.closedSessions).toBe(closedBefore);
    expect(h.vaultCalls).toBe(vaultBefore);
  });

  it('proves lawful SQLite Supply successors across version switch, disable/re-enable, remove, A -> B -> A, and multi-target Plugin member edits', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];
    const serverScope = { kind: 'server' as const };

    // --- 1. Server connector source-only version switch + disable -> re-enable -> remove ---
    const lifeV1Decl = connectorDeclaration('Conn Life', 'v1 action', { kind: 'none' });
    const stageV1Input = {
      catalogScope: serverScope,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      entryId: 'conn-life',
      declaration: lifeV1Decl,
      ...connectorStageReview('conn-life', lifeV1Decl, 'SEA'),
    };
    const cV1 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](stageV1Input, ctx)
    );
    const lifeV2Decl = connectorDeclaration('Conn Life', 'v2 action', { kind: 'none' });
    const cV2 = await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: serverScope,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          entryId: 'conn-life',
          declaration: lifeV2Decl,
          ...connectorStageReview('conn-life', lifeV2Decl, 'SEA'),
        },
        ctx
      )
    );
    const conn = connectorConnection(h.fixture.workspaceId, 'SEA');
    const selectV1Input = {
      catalogScope: serverScope,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      entryId: 'conn-life',
      versionDigest: cV1.versionDigest,
      connection: conn,
      ...connectorSelectReview('conn-life', lifeV1Decl, 'SEA'),
    };
    await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-select'](selectV1Input, ctx)
    );
    await h.runServer(adminB, async (ctx) =>
      h.serverOps['administration.connector-select'](
        {
          catalogScope: serverScope,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          entryId: 'conn-life',
          versionDigest: cV2.versionDigest,
          connection: conn,
          ...connectorSelectReview('conn-life', lifeV2Decl, 'SEA'),
        },
        ctx
      )
    );
    const afterSourceOnly = await readServerCatalogOffMain(h.fixture.dataRoot, CORE_CALLER);
    expect(
      afterSourceOnly.connectors?.entries.find((e) => e.id === 'conn-life')?.binding?.revision
    ).toBe(2);

    const disableInput = {
      catalogScope: serverScope,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      entryId: 'conn-life',
    };
    await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-disable'](disableInput, ctx)
    );
    await h.runServer(adminB, async (ctx) =>
      h.serverOps['administration.connector-select'](
        {
          catalogScope: serverScope,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          entryId: 'conn-life',
          versionDigest: cV2.versionDigest,
          connection: conn,
          ...connectorSelectReview('conn-life', lifeV2Decl, 'SEA'),
        },
        ctx
      )
    );
    const removed = await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.connector-remove'](
        {
          catalogScope: serverScope,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          entryId: 'conn-life',
        },
        ctx
      )
    );
    expect(removed.revision).toBe(7);

    // Original stageV1, selectV1, and disable ALL replay cleanly through live and pruned expiry.
    const replayedStageV1 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](stageV1Input, ctx)
    );
    expect(replayedStageV1).toEqual({
      revision: 1,
      versionDigest: cV1.versionDigest,
      readSet: cV1.readSet,
    });
    h.ageReceiptPastSevenDays('server', selectV1Input.requestId, { prune: true });
    expect(
      await h.runServer(adminA, (ctx) =>
        h.serverOps['administration.connector-select'](selectV1Input, ctx)
      )
    ).toEqual({ revision: 3 });
    h.ageReceiptPastSevenDays('server', disableInput.requestId, { prune: true });
    expect(
      await h.runServer(adminA, (ctx) =>
        h.serverOps['administration.connector-disable'](disableInput, ctx)
      )
    ).toEqual({ revision: 5 });

    // --- 2. Shared MCP disable -> re-enable replays cleanly after 7-day receipt expiry ---
    const srvMcp = await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          displayName: 'Shared Tool',
          allowedTools: ['read'],
          declaration: { kind: 'http', endpoint: 'https://shared.example.test/mcp' },
        },
        ctx
      )
    );
    const disableSharedInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      mcpId: srvMcp.entry.id,
      disabled: true,
    };
    await h.runWs(adminA, (ctx) =>
      h.serverOps['catalog.shared-mcp-set-disabled'](disableSharedInput, ctx)
    );
    const reEnabledShared = await h.runWs(adminB, async (ctx) =>
      h.serverOps['catalog.shared-mcp-set-disabled'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
          mcpId: srvMcp.entry.id,
          disabled: false,
        },
        ctx
      )
    );
    expect(reEnabledShared.revision).toBe(2);
    h.ageReceiptPastSevenDays('workspace', disableSharedInput.requestId, { prune: true });
    expect(
      await h.runWs(adminA, (ctx) =>
        h.serverOps['catalog.shared-mcp-set-disabled'](disableSharedInput, ctx)
      )
    ).toEqual({ revision: 1 });

    // --- 3. Server MCP A -> B -> A + remove: create STILL replays original revision/id/digest ---
    const srvMcpCreateInput = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      displayName: 'Aba Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://aba.example.test/mcp' },
    };
    const abaCreated = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](srvMcpCreateInput, ctx)
    );
    const bindA1Input = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      mcpId: abaCreated.entry.id,
      allowedTools: ['run'],
      bindingRevision: 1,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 12_000,
    };
    const bindA1 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
    );
    const bindBInput = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      mcpId: abaCreated.entry.id,
      allowedTools: ['run'],
      bindingRevision: 2,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 24_000,
    };
    await h.runServer(adminB, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](bindBInput, ctx)
    );
    const bindA2Input = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      mcpId: abaCreated.entry.id,
      allowedTools: ['run'],
      bindingRevision: 3,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 12_000,
    };
    const bindA2 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](bindA2Input, ctx)
    );

    // Genuine A -> B -> A: A1 replays cleanly (both live and after 7d expiry).
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
        )
      ).revision
    ).toBe(bindA1.revision);
    h.ageReceiptPastSevenDays('server', bindA1Input.requestId, { prune: true });
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
        )
      ).revision
    ).toBe(bindA1.revision);

    // Remove abaCreated, then verify original create STILL replays original revision/id/digest
    // both live and after 7-day receipt expiry.
    const abaRemoved = await h.runServer(adminA, async (ctx) =>
      h.serverOps['administration.server-mcp-remove'](
        {
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          mcpId: abaCreated.entry.id,
        },
        ctx
      )
    );
    expect(abaRemoved.revision).toBe(bindA2.revision + 1);
    const replayedCreateAfterRemove = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](srvMcpCreateInput, ctx)
    );
    expect(replayedCreateAfterRemove.revision).toBe(abaCreated.revision);
    expect(replayedCreateAfterRemove.entry.id).toBe(abaCreated.entry.id);
    expect(replayedCreateAfterRemove.versionDigest).toBe(abaCreated.versionDigest);
    h.ageReceiptPastSevenDays('server', srvMcpCreateInput.requestId, { prune: true });
    const replayedCreateAfterExpiry = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](srvMcpCreateInput, ctx)
    );
    expect(replayedCreateAfterExpiry.revision).toBe(abaCreated.revision);
    expect(replayedCreateAfterExpiry.entry.id).toBe(abaCreated.entry.id);
    expect(replayedCreateAfterExpiry.versionDigest).toBe(abaCreated.versionDigest);

    // --- 4. Multi-target Plugin import + member Skill edit replays cleanly after 7-day expiry ---
    const hPlugin = makeHarness(fixtures, 1);
    const [ownerId] = hPlugin.members as [string];
    const pluginInput = {
      workspaceId: hPlugin.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(hPlugin.fixture, 'workspace'),
      install: true,
      tree: pluginTree('multi-target-plugin', 'v1 helper body'),
    };
    const importedPlugin = await hPlugin.runWs(ownerId, (ctx) =>
      hPlugin.catalogOps['catalog.plugin-import'](pluginInput, ctx)
    );
    expect(importedPlugin.revision).toBe(1);

    const editedHelper = await hPlugin.runWs(ownerId, async (ctx) =>
      hPlugin.catalogOps['catalog.skill-import'](
        {
          workspaceId: hPlugin.fixture.workspaceId,
          requestId: randomUUID(),
          expectedReadSet: await readFixtureSupplySet(hPlugin.fixture, 'workspace'),
          id: 'helper',
          displayName: 'helper',
          activate: true,
          tree: skillTree('helper', 'v2 updated helper body'),
        },
        ctx
      )
    );
    expect(editedHelper.revision).toBe(2);
    hPlugin.ageReceiptPastSevenDays('workspace', pluginInput.requestId, { prune: true });
    const replayedPlugin = await hPlugin.runWs(ownerId, (ctx) =>
      hPlugin.catalogOps['catalog.plugin-import'](pluginInput, ctx)
    );
    expect(replayedPlugin.revision).toBe(1);
    expect(replayedPlugin.entry.id).toBe(importedPlugin.entry.id);
    expect(replayedPlugin.versionDigest).toBe(importedPlugin.versionDigest);
  });

  it('refuses a stale Skill import before acquiring its remote source', async () => {
    const h = makeHarness(fixtures, 1);
    const [admin] = h.members as [string];
    const reviewed = {
      workspaceId: h.fixture.workspaceId,
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      activate: true,
    };
    await h.runWs(admin, (ctx) =>
      h.catalogOps['catalog.skill-import'](
        {
          ...reviewed,
          requestId: randomUUID(),
          displayName: 'Local Skill',
          tree: skillTree('local-skill', 'local body'),
        },
        ctx
      )
    );
    const acquire = vi
      .spyOn(ecosystem, 'acquireRemoteEcosystemSkill')
      .mockRejectedValue(new Error('unexpected remote acquisition'));
    try {
      await expect(
        h.runWs(admin, (ctx) =>
          h.catalogOps['catalog.skill-import'](
            {
              ...reviewed,
              requestId: randomUUID(),
              displayName: 'Remote Skill',
              source: 'https://example.invalid/skill.tgz',
            },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'conflict', status: 409 });
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      acquire.mockRestore();
    }
  });

  it('enforces identity, authority, exact 7-day boundary, pruned expiry, early receipt loss, changed/unknown inputs, and fresh-key revision conflict independently', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];

    // 1. Two Server admins reusing the EXACT same requestId stay independent.
    const sharedServerReqId = randomUUID();
    const initialServer = await readFixtureSupplySet(h.fixture, 'server');
    const srvA = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: sharedServerReqId,
          expectedReadSet: initialServer,
          displayName: 'Admin A Tool',
          allowedTools: ['a'],
          declaration: { kind: 'http', endpoint: 'https://a.example.test/mcp' },
        },
        ctx
      )
    );
    const srvB = await h.runServer(adminB, async (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: sharedServerReqId,
          expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
          displayName: 'Admin B Tool',
          allowedTools: ['b'],
          declaration: { kind: 'http', endpoint: 'https://b.example.test/mcp' },
        },
        ctx
      )
    );
    expect(srvA.revision).toBe(1);
    expect(srvB.revision).toBe(2);

    // 2. Workspace second admin reusing first admin's requestId refuses idempotency_key_conflict.
    const wsReqId = randomUUID();
    const initialWorkspace = await readFixtureSupplySet(h.fixture, 'workspace');
    const wsSkillInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: wsReqId,
      expectedReadSet: initialWorkspace,
      displayName: 'Identity Skill',
      activate: true,
      tree: skillTree('identity-skill', 'v1 body'),
    };
    const createdSkill = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-import'](wsSkillInput, ctx)
    );
    expect(createdSkill.revision).toBe(1);
    await expect(
      h.runWs(adminB, (ctx) => h.catalogOps['catalog.skill-import'](wsSkillInput, ctx))
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // 3. Exact 7-day boundary (expires_at <= now, row NOT yet pruned) is treated as expired and
    //    verified through completion Audit, whereas expires_at === now + 1ms is still live!
    const exactNow = Date.now() - 1;
    h.ageReceiptPastSevenDays('workspace', wsReqId, { exactBoundaryMs: exactNow });
    const replayedAtExactBoundary = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-import'](wsSkillInput, ctx)
    );
    expect(replayedAtExactBoundary.revision).toBe(1);
    // Changed input at exact 7-day boundary returns idempotency_key_conflict.
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-import']({ ...wsSkillInput, activate: false }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Prove exact millisecond equality (expiresAtMs === nowMs -> expired, expiresAtMs === nowMs + 1 -> live) deterministically on the storage write path.
    const boundaryReqId = randomUUID();
    const boundaryReadSet = await readFixtureSupplySet(h.fixture, 'server');
    const boundaryInput = {
      requestId: boundaryReqId,
      expectedReadSet: boundaryReadSet,
      displayName: 'Exact Boundary Tool',
      allowedTools: ['b'],
      declaration: { kind: 'http' as const, endpoint: 'https://boundary.example.test/mcp' },
    };
    const boundaryCreated = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](boundaryInput, ctx)
    );
    expect(boundaryCreated.revision).toBe(3);
    const exactBoundaryMs = Date.parse('2026-12-29T00:00:00.000Z');
    h.ageReceiptPastSevenDays('server', boundaryReqId, { exactBoundaryMs });
    h.coreDb.prepare('DELETE FROM audit_events WHERE request_id = ?').run(boundaryReqId); // write-time-exception: remove completion Audit after commit to distinguish live receipt conflict from expired receipt audit lookup at exact 7-day equality.
    const supplyRegistry = createStorageOperationRegistry([supplyStorageOperations]);
    const adminSession = h.sessions.get(adminA)!;
    const changedBoundaryPayload = {
      caller: adminSession.caller,
      sender: commandSender(adminSession),
      dataRoot: h.fixture.dataRoot,
      admissionAuditEventId: null,
      input: { ...boundaryInput, displayName: 'Changed At Exact Boundary' },
    };
    vi.useFakeTimers();
    try {
      vi.setSystemTime(exactBoundaryMs - 1);
      let caughtAtMinusOne: unknown;
      try {
        executeRegisteredStorageWrite(
          supplyRegistry,
          h.coreDb,
          'core',
          'core',
          undefined,
          supplyStorageOperations.ops.serverMcpCreate.op,
          changedBoundaryPayload,
          { dataRoot: h.fixture.dataRoot, replayOnly: true }
        );
      } catch (error) {
        caughtAtMinusOne = error;
      }
      expect(caughtAtMinusOne).toMatchObject({ code: 'idempotency_key_conflict' });

      vi.setSystemTime(exactBoundaryMs);
      let caughtAtEquality: unknown;
      try {
        executeRegisteredStorageWrite(
          supplyRegistry,
          h.coreDb,
          'core',
          'core',
          undefined,
          supplyStorageOperations.ops.serverMcpCreate.op,
          changedBoundaryPayload,
          { dataRoot: h.fixture.dataRoot, replayOnly: true }
        );
      } catch (error) {
        caughtAtEquality = error;
      }
      expect(caughtAtEquality).toMatchObject({ code: 'recovery_required' });
    } finally {
      vi.useRealTimers();
    }

    // 4. Pruned expired receipt (row deleted after >= 7 days) replays via completion Audit.
    h.ageReceiptPastSevenDays('workspace', wsReqId, { prune: true });
    expect(
      (await h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](wsSkillInput, ctx)))
        .revision
    ).toBe(1);

    // 5. Fresh requestId with a stale catalog read set returns normal 409 conflict.
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-import'](
          {
            ...wsSkillInput,
            requestId: randomUUID(),
            expectedReadSet: initialWorkspace,
            displayName: 'Fresh Stale Skill',
            tree: skillTree('fresh-stale-skill', 'stale'),
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });

    // 6. Early-lost receipt inside 7-day window refuses recovery_required EVEN on changed input.
    const earlyLostInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      displayName: 'Early Lost Skill',
      activate: true,
      tree: skillTree('early-lost-skill', 'body'),
    };
    const earlyCreated = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-import'](earlyLostInput, ctx)
    );
    expect(earlyCreated.revision).toBe(2);
    h.fixture.workspace
      .prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`)
      .run(earlyLostInput.requestId);
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](earlyLostInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-import']({ ...earlyLostInput, activate: false }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // 7. Unknown/uncomparable completed Audit after 7-day expiry refuses idempotency_key_conflict.
    const unknownInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      displayName: 'Unknown Input Skill',
      activate: true,
      tree: skillTree('unknown-input-skill', 'body'),
    };
    await h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](unknownInput, ctx));
    h.ageReceiptPastSevenDays('workspace', unknownInput.requestId, { prune: true });
    h.fixture.workspace
      .prepare(
        `UPDATE audit_events
         SET summary = 'Completed without input digest', supply_publication_json = NULL
         WHERE request_id = ? AND action = 'catalog.skill-import'`
      )
      .run(unknownInput.requestId);
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](unknownInput, ctx))
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // 8. Revoked authority returns 403 BEFORE revealing replay, conflict, or recovery_required!
    // Remove adminA from Workspace membership and drop deployment administrator role.
    const session = h.sessions.get(adminA)!;
    controlStoreFor(h.coreDb).write((tx) =>
      endAccessTokenRowInTx(tx, session.actor.adminTokenId!, new Date())
    );
    h.sessions.set(adminA, seedFixtureSession(h.fixture.dataRoot, adminA, 'member'));
    h.fixture.workspace
      .prepare(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = '2026-12-22T01:00:00.000Z'
         WHERE user_id = ?`
      )
      .run(adminA);
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](
          {
            requestId: sharedServerReqId,
            expectedReadSet: initialServer,
            displayName: 'Admin A Tool',
            allowedTools: ['a'],
            declaration: { kind: 'http', endpoint: 'https://a.example.test/mcp' },
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](wsSkillInput, ctx))
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](earlyLostInput, ctx))
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](unknownInput, ctx))
    ).rejects.toMatchObject({ status: 403 });
  });

  it('handles interruption before Commit 2, restart, and concurrent same-key requests with zero extra side effects', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];
    const readWsCatalog = () =>
      readWorkspaceCatalogOffMain(h.fixture.dataRoot, h.fixture.workspaceId, CORE_CALLER);
    const readSrvCatalog = () => readServerCatalogOffMain(h.fixture.dataRoot, CORE_CALLER);

    // --- 1. Concurrent same-key requests (Workspace & Server): at most 1 publication, 1 audit, 1 receipt ---
    const wsConcurrentInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
      displayName: 'Concurrent Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://concurrent-ws.example.test/mcp' },
    };
    const wsResults = await Promise.allSettled([
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](wsConcurrentInput, ctx)),
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](wsConcurrentInput, ctx)),
    ]);
    const wsFulfilled = wsResults.filter((r) => r.status === 'fulfilled');
    const wsRejected = wsResults.filter((r) => r.status === 'rejected');
    expect(wsFulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of wsFulfilled) {
      expect(r.value.revision).toBe(1);
    }
    for (const r of wsRejected) {
      expect(r.reason).toMatchObject({ code: 'recovery_required', status: 409 });
    }
    expect((await readWsCatalog()).revision).toBe(1);
    expect(h.reloads).toBe(1);
    expect(h.countReceipts('workspace')).toBe(1);
    // Subsequent retry replays cleanly with zero extra reload.
    const wsAfterConcurrent = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-create'](wsConcurrentInput, ctx)
    );
    expect(wsAfterConcurrent.revision).toBe(1);
    expect(h.reloads).toBe(1);

    const srvConcurrentInput = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      displayName: 'Server Concurrent Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://concurrent-srv.example.test/mcp' },
    };
    const srvResults = await Promise.allSettled([
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvConcurrentInput, ctx)
      ),
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvConcurrentInput, ctx)
      ),
    ]);
    const srvFulfilled = srvResults.filter((r) => r.status === 'fulfilled');
    const srvRejected = srvResults.filter((r) => r.status === 'rejected');
    expect(srvFulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of srvFulfilled) {
      expect(r.value.revision).toBe(1);
    }
    for (const r of srvRejected) {
      expect(r.reason).toMatchObject({ code: 'recovery_required', status: 409 });
    }
    expect((await readSrvCatalog()).revision).toBe(1);
    expect(h.closedSessions).toBe(1);
    expect(h.countReceipts('server')).toBe(1);

    // --- 2. Interruption after Commit 1 BEFORE Commit 2 + restart ---
    const preFileReqId = randomUUID();
    const beforeFailedImport = await readFixtureSupplySet(h.fixture, 'workspace');
    const preFileInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: preFileReqId,
      expectedReadSet: beforeFailedImport,
      displayName: 'Interrupted Pre Commit 2',
      allowedTools: ['a'],
      declaration: { kind: 'http' as const, endpoint: 'https://prefile.example.test/mcp' },
    };
    const client = getCoreStorageClient(h.fixture.dataRoot);
    await client.write(
      await workspaceTarget(h.fixture.dataRoot, h.fixture.workspaceId, { access: 'write' }),
      supplyStorageOperations.ops.commandAdmit,
      {
        caller: h.sessions.get(adminA)!.caller,
        sender: commandSender(h.sessions.get(adminA)!),
        dataRoot: h.fixture.dataRoot,
        admissionAuditEventId: allocateEntityId('aud'),
        commandName: 'catalog.mcp-create',
        input: preFileInput,
      }
    );
    // Simulate Core restart (cold worker client)
    await h.restartWorker();
    const wsBeforeRetry = await readWsCatalog();
    const auditsBeforeRetry = h.countAudits('workspace');
    const receiptsBeforeRetry = h.countReceipts('workspace');
    const reloadsBeforeRetry = h.reloads;
    // Retry with identical input AND changed input both refuse recovery_required with zero changes!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](preFileInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-create']({ ...preFileInput, displayName: 'Changed Name' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(await readWsCatalog()).toEqual(wsBeforeRetry);
    expect(h.countAudits('workspace')).toBe(auditsBeforeRetry);
    expect(h.countReceipts('workspace')).toBe(receiptsBeforeRetry);
    expect(h.reloads).toBe(reloadsBeforeRetry);

    // --- 3. Interruption when Commit 2 rolls back + restart ---
    // write-time-exception: trigger aborts completion Audit inside Commit 2 to prove atomic rollback + A-PRT-106 retry refusal.
    h.workspaceDb.exec(
      `CREATE TRIGGER fail_mcp_create_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.mcp-create'
       BEGIN SELECT RAISE(ABORT, 'commit2_blocked'); END;`
    );
    const postFileInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: beforeFailedImport,
      displayName: 'Unconfirmed Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://unconfirmed.example.test/mcp' },
    };
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](postFileInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    h.workspaceDb.exec('DROP TRIGGER fail_mcp_create_complete;');

    // Restart storage workers and verify atomic SQLite rollback (revision stays 1) and retry refusal.
    await h.restartWorker();
    const wsAfterFault = await readWsCatalog();
    const auditsAfterFault = h.countAudits('workspace');
    const receiptsAfterFault = h.countReceipts('workspace');
    const reloadsAfterFault = h.reloads;
    expect(wsAfterFault.revision).toBe(1);

    // Retrying postFileInput (same OR changed input) refuses recovery_required with zero changes!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](postFileInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-create']({ ...postFileInput, displayName: 'Different' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(await readWsCatalog()).toEqual(wsAfterFault);
    expect(h.countAudits('workspace')).toBe(auditsAfterFault);
    expect(h.countReceipts('workspace')).toBe(receiptsAfterFault);
    expect(h.reloads).toBe(reloadsAfterFault);

    // Server-side Commit 1 admission without Commit 2 + restart also refuses with zero side effects.
    const srvPreFileInput = {
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(h.fixture, 'server'),
      displayName: 'Server Pre Commit 2',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://srv-pre.example.test/mcp' },
    };
    await getCoreStorageClient(h.fixture.dataRoot).write(
      coreTarget(h.fixture.dataRoot),
      supplyStorageOperations.ops.serverCommandAdmit,
      {
        caller: h.sessions.get(adminA)!.caller,
        sender: commandSender(h.sessions.get(adminA)!),
        dataRoot: h.fixture.dataRoot,
        admissionAuditEventId: allocateEntityId('aud'),
        commandName: 'administration.server-mcp-create',
        input: srvPreFileInput,
      }
    );
    await h.restartWorker();
    const srvBefore = await readSrvCatalog();
    const srvAuditsBefore = h.countAudits('server');
    const srvReceiptsBefore = h.countReceipts('server');
    const srvClosedBefore = h.closedSessions;
    const srvVaultBefore = h.vaultCalls;
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvPreFileInput, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(await readSrvCatalog()).toEqual(srvBefore);
    expect(h.countAudits('server')).toBe(srvAuditsBefore);
    expect(h.countReceipts('server')).toBe(srvReceiptsBefore);
    expect(h.closedSessions).toBe(srvClosedBefore);
    expect(h.vaultCalls).toBe(srvVaultBefore);
  });

  it('preserves full catalog IDs above 128 characters across retained reads, accepted writes, and expired-receipt replay', async () => {
    const id128 = `s${'a'.repeat(127)}`;
    const id129 = `s${'b'.repeat(128)}`;
    const id255 = `s${'c'.repeat(254)}`;
    const id300 = `s${'d'.repeat(299)}`;
    expect(id128).toHaveLength(128);
    expect(id129).toHaveLength(129);
    expect(id255).toHaveLength(255);
    expect(id300).toHaveLength(300);

    // 1. Skills at 128, 129, and 255 chars import and remain readable across list, version, and content reads.
    for (const [index, skillId] of [id128, id129, id255].entries()) {
      const h = makeHarness(fixtures, 1);
      const [adminA] = h.members as [string];
      const imported = await h.runWs(adminA, async (ctx) =>
        h.catalogOps['catalog.skill-import'](
          {
            workspaceId: h.fixture.workspaceId,
            requestId: randomUUID(),
            expectedReadSet: await readFixtureSupplySet(h.fixture, 'workspace'),
            id: skillId,
            displayName: `Long Skill ${skillId.length}`,
            activate: true,
            tree: skillTree(skillId, `retained-body-${index}`),
          },
          ctx
        )
      );
      const listed = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-list']({ workspaceId: h.fixture.workspaceId }, ctx)
      );
      expect(listed.items.map((item) => item.id)).toContain(skillId);

      const versions = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-version-list'](
          { workspaceId: h.fixture.workspaceId, skillId },
          ctx
        )
      );
      expect(versions.items).toHaveLength(1);
      expect(versions.items[0]?.digest).toBe(imported.version.digest);

      const readVersion = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-version-read'](
          {
            workspaceId: h.fixture.workspaceId,
            skillId,
            digest: imported.version.digest,
          },
          ctx
        )
      );
      expect(readVersion.version.digest).toBe(imported.version.digest);

      const readContent = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-content-read'](
          {
            workspaceId: h.fixture.workspaceId,
            skillId,
            digest: imported.version.digest,
            path: 'SKILL.md',
          },
          ctx
        )
      );
      expect(Buffer.from(readContent.contentBase64, 'base64').toString('utf8')).toContain(
        `retained-body-${index}`
      );
    }

    // 2. A retained >255-char purged catalog entry in SQLite remains readable without truncation,
    // and an invalid non-catalog lookup string returns 404 rather than 500.
    const hLegacy = makeHarness(fixtures, 1);
    const [legacyAdmin] = hLegacy.members as [string];
    const purgedDigest = `sha256:${'1'.repeat(64)}`;
    const legacySql: ConfigSqlHandle = {
      get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        hLegacy.workspaceDb.prepare(sql).get(...params) as T | undefined,
      all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
        hLegacy.workspaceDb.prepare(sql).all(...params) as T[],
      run: (sql: string, ...params: unknown[]) => ({
        changes: hLegacy.workspaceDb.prepare(sql).run(...params).changes,
      }),
    };
    initializeConfigRevisionInTx(legacySql, supplyCatalogKindDescriptor, {
      key: supplyCatalogConfigKey({ kind: 'workspace', workspaceId: hLegacy.fixture.workspaceId }),
      origin: 'admitted-import',
      document: {
        schemaVersion: 2,
        scope: 'workspace',
        skills: {
          entries: [
            {
              id: id300,
              displayName: 'Retained Purged 300',
              description: null,
              availability: 'available',
              currentDigest: null,
            },
          ],
          versions: [
            {
              entryId: id300,
              digest: purgedDigest,
              digestFormat: 'openkit-tree-v1',
              createdAt: '2026-12-22T00:00:00.000Z',
              producer: { kind: 'user', id: legacyAdmin },
              publisherVersion: null,
              provenance: {
                baseDigest: null,
                sourceCommit: null,
                sourceSubpath: null,
                uploadedSourceId: null,
                pluginVersionDigest: null,
                pluginMemberKey: null,
              },
              inventory: [],
            },
          ],
          pins: [],
        },
        mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
        plugins: { entries: [], versions: [], installations: [] },
        connectors: { entries: [], versions: [] },
        lightApps: { entries: [], versions: [], pins: [] },
      },
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-22T00:00:00.000Z',
      targetGeneration: '1',
      reason: 'Seed retained >255-char purged Skill for long-ID read verification.',
    });
    markSkillPayloadPurgedInTx(legacySql, {
      entryId: id300,
      digest: purgedDigest,
      purgedAt: '2026-12-22T00:00:00.000Z',
      purgeAuditRef: allocateEntityId('aud'),
    });

    const versions300 = await hLegacy.runWs(legacyAdmin, (ctx) =>
      hLegacy.catalogOps['catalog.skill-version-list'](
        { workspaceId: hLegacy.fixture.workspaceId, skillId: id300 },
        ctx
      )
    );
    expect(versions300.items).toHaveLength(1);
    expect(versions300.items[0]?.entryId).toBe(id300);

    const read300 = await hLegacy.runWs(legacyAdmin, (ctx) =>
      hLegacy.catalogOps['catalog.skill-version-read'](
        {
          workspaceId: hLegacy.fixture.workspaceId,
          skillId: id300,
          digest: purgedDigest,
        },
        ctx
      )
    );
    expect(read300.version.entryId).toBe(id300);

    await expect(
      hLegacy.runWs(legacyAdmin, (ctx) =>
        hLegacy.catalogOps['catalog.skill-version-list'](
          { workspaceId: hLegacy.fixture.workspaceId, skillId: 'Not_A_Catalog_Id' },
          ctx
        )
      )
    ).rejects.toMatchObject({ status: 404 });

    // 3. Accepted write range (129 and 255 chars): confirmed publication, expired-receipt replay,
    // and unrelated healthy long-ID reads.
    const hWrite = makeHarness(fixtures, 1);
    const [adminW] = hWrite.members as [string];

    const import129Req = {
      workspaceId: hWrite.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(hWrite.fixture, 'workspace'),
      id: id129,
      displayName: 'Healthy 129 Skill',
      activate: true,
      tree: skillTree(id129, 'healthy-129'),
    };
    const imported129 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-import'](import129Req, ctx)
    );
    expect(imported129.entry.id).toBe(id129);
    expect(imported129.revision).toBe(1);

    const import255Req = {
      workspaceId: hWrite.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(hWrite.fixture, 'workspace'),
      id: id255,
      displayName: 'Long 255 Skill',
      activate: true,
      tree: skillTree(id255, 'v1-255'),
    };
    const imported255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-import'](import255Req, ctx)
    );
    expect(imported255.entry.id).toBe(id255);
    expect(imported255.revision).toBe(2);

    const docAfterImport = await readWorkspaceCatalogOffMain(
      hWrite.fixture.dataRoot,
      hWrite.fixture.workspaceId,
      CORE_CALLER
    );
    expect(docAfterImport.skills.entries.map((e) => e.id)).toEqual(
      expect.arrayContaining([id129, id255])
    );

    const versions255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-version-list'](
        { workspaceId: hWrite.fixture.workspaceId, skillId: id255 },
        ctx
      )
    );
    expect(versions255.items).toHaveLength(1);
    expect(versions255.items[0]?.digest).toBe(imported255.version.digest);

    // Pin the 255-char Skill, verify expired-receipt replay matches exact full target ID.
    const pin255Req = {
      workspaceId: hWrite.fixture.workspaceId,
      requestId: randomUUID(),
      expectedReadSet: await readFixtureSupplySet(hWrite.fixture, 'workspace'),
      skillId: id255,
      digest: imported255.version.digest,
      expectedPinDigest: null,
    };
    const pinned255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(pinned255.revision).toBe(3);

    hWrite.ageReceiptPastSevenDays('workspace', pin255Req.requestId, { prune: true });
    const replayedPin255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(replayedPin255).toEqual(pinned255);

    // Healthy unrelated 129-char Skill stays readable!
    const healthy129 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-version-read'](
        {
          workspaceId: hWrite.fixture.workspaceId,
          skillId: id129,
          digest: imported129.version.digest,
        },
        ctx
      )
    );
    expect(healthy129.version.entryId).toBe(id129);
  });

  afterAll(disposeCores);

  it('refuses retrying a Server connector stage with damaged completion proof while keeping confirmed grants and unrelated connectors available at the public HTTP boundary', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const operator = await openOperator(core, team.administrator);

    // Stage two Server connectors through the public operation boundary.
    const declA1 = connectorDeclaration('srv-conn-a', 'Version 1 of A');
    const stagedA1 = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-a',
          expectedReadSet: (
            ok(await core.call('administration.connector-list', {}, operator)) as {
              readSet: import('@openkit/app-api-schemas').ConfigReadSet;
            }
          ).readSet,
          declaration: declA1,
          ...connectorStageReview('srv-conn-a', declA1),
        },
        operator
      )
    ) as {
      revision: number;
      versionDigest: string;
      readSet: import('@openkit/app-api-schemas').ConfigReadSet;
    };
    const declB1 = connectorDeclaration('srv-conn-b', 'Version 1 of B');
    const stagedB1 = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-b',
          expectedReadSet: stagedA1.readSet,
          declaration: declB1,
          ...connectorStageReview('srv-conn-b', declB1),
        },
        operator
      )
    ) as {
      revision: number;
      versionDigest: string;
      readSet: import('@openkit/app-api-schemas').ConfigReadSet;
    };

    const secretRef = ok(
      await core.call(
        'vault.server-mcp-secret-create',
        { material: 'public-connector-contract-secret' },
        operator
      )
    ) as { referenceId: string };

    // 1. Confirmed staged Server connector version succeeds through the public operation.
    const createdA1 = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: secretRef.referenceId,
          connectorTarget: {
            entryId: 'srv-conn-a',
            versionDigest: stagedA1.versionDigest,
            slot: 'secret',
            audience: 'people',
            authentication: CONNECTOR_AUTH,
            expectedVersion: 1,
            connection: {
              kind: 'http-openapi',
              connectionId: 'conn-primary',
              endpoint: connectorEndpoint('US'),
              accountId: 'acct-1',
              connectionValues: { orgSlug: 'org-1' },
              workspaceIds: [team.workspaceId],
            },
          },
        },
        operator
      )
    ) as { grantId: string };
    expect(createdA1.grantId).toBeTruthy();

    // 2. Stage version 2 of srv-conn-a through the public operation, then remove its Commit 2
    // completion Audit and receipt while Core is stopped to simulate damaged completion proof.
    const stagedA2RequestId = randomUUID();
    const declA2 = connectorDeclaration('srv-conn-a', 'Version 2 unconfirmed');
    const stageA2Input = {
      catalogScope: { kind: 'server' as const },
      entryId: 'srv-conn-a',
      expectedReadSet: stagedB1.readSet,
      declaration: declA2,
      ...connectorStageReview('srv-conn-a', declA2),
    };
    const stagedA2 = ok(
      await core.call('administration.connector-stage', stageA2Input, operator, stagedA2RequestId)
    ) as { revision: number; versionDigest: string };
    await core.stop();

    // write-time-exception: remove completion Audit and receipt after commit to prove fail-closed retry on damaged proof
    const coreSqlite = new Database(coreDbPath(team.dataRoot));
    try {
      coreSqlite
        .prepare(
          `DELETE FROM audit_events
           WHERE request_id = ? AND action = 'administration.connector-stage'`
        )
        .run(stagedA2RequestId);
      coreSqlite
        .prepare(`DELETE FROM idempotency_requests WHERE request_id = ?`)
        .run(stagedA2RequestId);
    } finally {
      coreSqlite.close();
    }

    core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });

    // Retrying the original connector-stage request with missing completion proof fails closed with 409 recovery_required.
    const retryRefused = await core.call(
      'administration.connector-stage',
      stageA2Input,
      operator,
      stagedA2RequestId
    );
    expect(retryRefused.status).toBe(409);
    expect(retryRefused.body).toMatchObject({ code: 'recovery_required' });

    // Ordinary Server connector inspection reads the committed SQLite head cleanly, and exact
    // grants on confirmed srv-conn-a v2 succeed without blocking unrelated connectors.
    const inspectedA = ok(
      await core.call(
        'administration.connector-inspect',
        { catalogScope: { kind: 'server' }, entryId: 'srv-conn-a' },
        operator
      )
    ) as { versions: readonly { digest: string }[] };
    expect(inspectedA.versions.some((version) => version.digest === stagedA2.versionDigest)).toBe(
      true
    );

    const grantsBefore = ok(await core.call('vault.server-mcp-grant-list', {}, operator)) as {
      items: unknown[];
    };

    const createdA2 = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: secretRef.referenceId,
          connectorTarget: {
            entryId: 'srv-conn-a',
            versionDigest: stagedA2.versionDigest,
            slot: 'secret',
            audience: 'workers',
            authentication: CONNECTOR_AUTH,
            expectedVersion: 1,
            connection: {
              kind: 'http-openapi',
              connectionId: 'conn-primary',
              endpoint: connectorEndpoint('US'),
              accountId: 'acct-1',
              connectionValues: { orgSlug: 'org-1' },
              workspaceIds: [team.workspaceId],
            },
          },
        },
        operator
      )
    ) as { grantId: string };
    expect(createdA2.grantId).toBeTruthy();

    const grantsAfter = ok(await core.call('vault.server-mcp-grant-list', {}, operator)) as {
      items: unknown[];
    };
    expect(grantsAfter.items).toHaveLength(grantsBefore.items.length + 1);

    // 3. Healthy unrelated Server connector srv-conn-b stays available.
    const createdB1 = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: secretRef.referenceId,
          connectorTarget: {
            entryId: 'srv-conn-b',
            versionDigest: stagedB1.versionDigest,
            slot: 'secret',
            audience: 'people',
            authentication: CONNECTOR_AUTH,
            expectedVersion: 1,
            connection: {
              kind: 'http-openapi',
              connectionId: 'conn-primary',
              endpoint: connectorEndpoint('US'),
              accountId: 'acct-1',
              connectionValues: { orgSlug: 'org-1' },
              workspaceIds: [team.workspaceId],
            },
          },
        },
        operator
      )
    ) as { grantId: string };
    expect(createdB1.grantId).toBeTruthy();
  });
});
