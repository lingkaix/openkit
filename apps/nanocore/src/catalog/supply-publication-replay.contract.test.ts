import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerMcpOperationImplementations } from '../administration/server-mcp-operations.js';
import type { Actor } from '../auth/identity.js';
import {
  authorityActorFromActor,
  withWorkerWorkspaceMembership,
} from '../auth/workspace-membership-worker-read.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule } from '../composition/gateway.js';
import { createVaultModule } from '../composition/vault.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createCatalogOperationImplementations } from './catalog-operations.js';
import * as resourceCatalog from './resource-catalog.js';
import { readToolServersOffMain, supplyStorageOperations } from './supply-storage.js';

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

function connectorDeclaration(_name: string, summary: string) {
  return {
    kind: 'http' as const,
    authentication: 'restosuite-signature' as const,
    actions: [
      {
        id: 'shops',
        purpose: summary,
        effect: 'read' as const,
        objectType: 'Shop',
        input: { type: 'object' as const, properties: {}, required: [] as string[] },
        output: {
          type: 'object' as const,
          properties: {
            ok: { type: 'boolean' as const, dataClass: 'workspace' as const },
          },
          required: ['ok'],
        },
        targets: ['corporationId'],
        http: {
          method: 'POST' as const,
          path: '/api/v1/bo/shop/queryShopList' as const,
          response: 'biz-data' as const,
          body: { corporationId: { from: 'connection' as const, field: 'corporationId' } },
        },
      },
    ],
  };
}

function connectorConnection(workspaceId: string, region: 'US' | 'EU' | 'SEA') {
  return {
    connectionId: 'conn-primary',
    region,
    corporationId: 'corp-1',
    grants: {
      appKey: allocateEntityId('grant'),
      secretKey: allocateEntityId('grant'),
    },
    workspaceIds: [workspaceId],
  };
}

function seedAdminUsers(fixture: StorageFixture, userIds: readonly string[]) {
  for (const userId of userIds) {
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', ?, ?)`
      )
      .run(userId, userId, `${userId}@example.test`, 1_766_361_600_000, 1_766_361_600_000);
  }
}

function makeContext(
  workspaceId: string,
  userId: string,
  isDeploymentAdministrator = true
): AdmittedOperationContext {
  const actor: Actor = {
    kind: 'local',
    userId,
    role: isDeploymentAdministrator ? 'admin' : 'owner',
    displayName: userId,
    subjectId: userId,
  };
  return {
    kind: 'public',
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator },
    scope: { kind: 'workspace', workspaceId },
  };
}

function makeServerContext(
  userId: string,
  isDeploymentAdministrator = true
): AdmittedOperationContext {
  const actor: Actor = {
    kind: 'local',
    userId,
    role: isDeploymentAdministrator ? 'admin' : 'member',
    displayName: userId,
    subjectId: userId,
  };
  return {
    kind: 'public',
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator },
    scope: { kind: 'server' },
  };
}

function makeHarness(fixtures: StorageFixture[], memberCount = 2) {
  const members = Array.from({ length: memberCount }, () => allocateEntityId('usr'));
  const fixture = createStorageFixture(members);
  fixtures.push(fixture);
  seedAdminUsers(fixture, members);

  let reloads = 0;
  let closedSessions = 0;
  let vaultCalls = 0;

  const catalogOps = createCatalogOperationImplementations({
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ version: 1 }) as never,
      reload: async () => {
        reloads += 1;
        return { status: 'applied' as const };
      },
      matchesWorkspaceMcpEntry: () => true,
    },
  });

  const serverOps = createServerMcpOperationImplementations({
    dataRoot: fixture.dataRoot,
    vaultUnlockState: {
      backend: () => {
        vaultCalls += 1;
        return null;
      },
    } as never,
    authorizeConnectorSelection: () => true,
    closeServerMcpSessions: async () => {
      closedSessions += 1;
    },
  });

  const runWs = <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => Promise<T>,
    isDeploymentAdministrator = true
  ) => {
    const context = makeContext(fixture.workspaceId, userId, isDeploymentAdministrator);
    return withWorkerWorkspaceMembership(
      { dataRoot: fixture.dataRoot },
      { mode: 'workspace', workspaceId: fixture.workspaceId, memberUserIds: [userId] },
      () => fn(context)
    );
  };

  const runServer = <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => Promise<T>,
    isDeploymentAdministrator = true
  ) => fn(makeServerContext(userId, isDeploymentAdministrator));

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
    members,
    catalogOps,
    serverOps,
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
    vi.restoreAllMocks();
    for (const fixture of fixtures) {
      if (fixture.workspace.open) fixture.workspace.close();
      if (fixture.core.open) fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('ignores unrelated edits on complete files and still refuses rolled-back files after unrelated edits catch up revision (MCP timeout & Connector region, Server and Workspace, live and expired)', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];
    const wsPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: h.fixture.workspaceId,
    });
    const serverPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'server',
    });

    // --- 1. Workspace MCP timeoutMs (15s vs rolled-back 10s + unrelated edit by admin B) ---
    const wsMcp = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Primary Tool',
          allowedTools: ['search'],
          declaration: { kind: 'http', endpoint: 'https://primary.example.test/mcp' },
        },
        ctx
      )
    );
    const bind10 = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-binding'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: wsMcp.revision,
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
    const wsBytesBefore15 = readFileSync(wsPath, 'utf8');
    const bind15Input = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: bind10.revision,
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

    // Admin B edits an unrelated MCP entry, advancing document revision to 4.
    const unrelatedWsMcp = await h.runWs(adminB, (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          displayName: 'Unrelated Tool',
          allowedTools: ['ping'],
          declaration: { kind: 'http', endpoint: 'https://unrelated.example.test/mcp' },
        },
        ctx
      )
    );
    expect(unrelatedWsMcp.revision).toBe(4);
    const wsCompleteBytes = readFileSync(wsPath, 'utf8');

    // Complete file + unrelated edit: live replay AND post-expiry pruned replay both succeed.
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

    // Rolled-back file (rev 2, timeoutMs=10_000) + admin B publishes an unrelated entry to push
    // catalog.revision back up to 3 (matching publishedRevision) and 4 (exceeding it):
    // Target mcp:primary-tool still carries old marker & 10s digest -> MUST refuse recovery_required!
    const rolledBackWithUnrelated = JSON.parse(wsCompleteBytes);
    const before15Doc = JSON.parse(wsBytesBefore15);
    rolledBackWithUnrelated.mcp.bindings = rolledBackWithUnrelated.mcp.bindings.map(
      (b: { entryId: string }) =>
        b.entryId === wsMcp.entry.id
          ? before15Doc.mcp.bindings.find((o: { entryId: string }) => o.entryId === wsMcp.entry.id)
          : b
    );
    rolledBackWithUnrelated.publicationAuditRefs[`mcp:${wsMcp.entry.id}`] =
      before15Doc.publicationAuditRefs[`mcp:${wsMcp.entry.id}`];
    writeFileSync(wsPath, `${JSON.stringify(rolledBackWithUnrelated, null, 2)}\n`, 'utf8');

    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-binding'](bind15Input, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Restore healthy file and verify same check inside live 7-day window as well!
    writeFileSync(wsPath, wsCompleteBytes, 'utf8');
    const bind20Input = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 4,
      mcpId: wsMcp.entry.id,
      allowedTools: ['search'],
      bindingRevision: 3,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 20_000,
    };
    const bind20 = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-binding'](bind20Input, ctx)
    );
    expect(bind20.revision).toBe(5);
    // Roll back ONLY primary-tool binding to 15s while keeping unrelated-tool & revision=6 via admin B!
    const docAfter20 = JSON.parse(readFileSync(wsPath, 'utf8'));
    const unrelated2 = await h.runWs(adminB, (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 5,
          displayName: 'Unrelated Tool Two',
          allowedTools: ['pong'],
          declaration: { kind: 'http', endpoint: 'https://unrelated2.example.test/mcp' },
        },
        ctx
      )
    );
    expect(unrelated2.revision).toBe(6);
    const liveRolled = JSON.parse(readFileSync(wsPath, 'utf8'));
    const completeRev4Doc = JSON.parse(wsCompleteBytes);
    liveRolled.mcp.bindings = liveRolled.mcp.bindings.map((b: { entryId: string }) =>
      b.entryId === wsMcp.entry.id
        ? completeRev4Doc.mcp.bindings.find(
            (o: { entryId: string }) => o.entryId === wsMcp.entry.id
          )
        : b
    );
    liveRolled.publicationAuditRefs[`mcp:${wsMcp.entry.id}`] =
      completeRev4Doc.publicationAuditRefs[`mcp:${wsMcp.entry.id}`];
    writeFileSync(wsPath, `${JSON.stringify(liveRolled, null, 2)}\n`, 'utf8');
    // Inside live 7-day window, rolled-back target STILL refuses recovery_required!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-binding'](bind20Input, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(docAfter20.revision).toBe(5);

    // --- 2. Server MCP timeoutMs (15s vs rolled-back 10s + unrelated Server MCP edit by admin B) ---
    const srvMcp = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Server Primary',
          allowedTools: ['fetch'],
          declaration: { kind: 'http', endpoint: 'https://srv-primary.example.test/mcp' },
        },
        ctx
      )
    );
    const srvBind10 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](
        {
          requestId: randomUUID(),
          expectedRevision: srvMcp.revision,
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
    const srvBytesBefore15 = readFileSync(serverPath, 'utf8');
    const srvBind15Input = {
      requestId: randomUUID(),
      expectedRevision: srvBind10.revision,
      mcpId: srvMcp.entry.id,
      allowedTools: ['fetch'],
      bindingRevision: 2,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 15_000,
    };
    const srvBind15 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
    );
    expect(srvBind15.revision).toBe(3);

    const srvUnrelated = await h.runServer(adminB, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: 3,
          displayName: 'Server Other',
          allowedTools: ['status'],
          declaration: { kind: 'http', endpoint: 'https://srv-other.example.test/mcp' },
        },
        ctx
      )
    );
    expect(srvUnrelated.revision).toBe(4);
    const srvCompleteBytes = readFileSync(serverPath, 'utf8');

    const closedBefore = h.closedSessions;
    const vaultBefore = h.vaultCalls;
    // Live replay on complete Server file succeeds with zero session close or Vault calls.
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
        )
      ).revision
    ).toBe(3);
    // Expired pruned replay also succeeds with zero side effects.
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

    // Roll back ONLY Server Primary MCP binding to 10s while revision stays 4 -> refuses recovery_required.
    const srvRolled = JSON.parse(srvCompleteBytes);
    const srvBefore15Doc = JSON.parse(srvBytesBefore15);
    srvRolled.mcp.bindings = srvRolled.mcp.bindings.map((b: { entryId: string }) =>
      b.entryId === srvMcp.entry.id
        ? srvBefore15Doc.mcp.bindings.find(
            (o: { entryId: string }) => o.entryId === srvMcp.entry.id
          )
        : b
    );
    srvRolled.publicationAuditRefs[`mcp:${srvMcp.entry.id}`] =
      srvBefore15Doc.publicationAuditRefs[`mcp:${srvMcp.entry.id}`];
    writeFileSync(serverPath, `${JSON.stringify(srvRolled, null, 2)}\n`, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](srvBind15Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Restore Server file for Connector region test.
    writeFileSync(serverPath, srvCompleteBytes, 'utf8');

    // --- 3. Connector same digest, same enabled, different region (Workspace scope) ---
    const hConn = makeHarness(fixtures, 2);
    const [cAdminA, cAdminB] = hConn.members as [string, string];
    const wsConnPath = resourceCatalog.resourceCatalogDocumentPath(hConn.fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: hConn.fixture.workspaceId,
    });
    const wsScope = { kind: 'workspace' as const, workspaceId: hConn.fixture.workspaceId };
    const staged = await hConn.runWs(cAdminA, (ctx) =>
      hConn.serverOps['administration.connector-stage'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: 0,
          entryId: 'ding-main',
          declaration: connectorDeclaration('Ding Main', 'Read main connector'),
        },
        ctx
      )
    );
    const selUs = await hConn.runWs(cAdminA, (ctx) =>
      hConn.serverOps['administration.connector-select'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: staged.revision,
          entryId: 'ding-main',
          versionDigest: staged.versionDigest,
          connection: connectorConnection(hConn.fixture.workspaceId, 'US'),
        },
        ctx
      )
    );
    const wsConnBeforeEuBytes = readFileSync(wsConnPath, 'utf8');
    const selEuInput = {
      catalogScope: wsScope,
      requestId: randomUUID(),
      expectedRevision: selUs.revision,
      entryId: 'ding-main',
      versionDigest: staged.versionDigest,
      connection: connectorConnection(hConn.fixture.workspaceId, 'EU'),
    };
    const selEu = await hConn.runWs(cAdminA, (ctx) =>
      hConn.serverOps['administration.connector-select'](selEuInput, ctx)
    );
    expect(selEu.revision).toBe(3);

    // Admin B stages an unrelated connector advancing revision to 4.
    const stagedOther = await hConn.runWs(cAdminB, (ctx) =>
      hConn.serverOps['administration.connector-stage'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: 3,
          entryId: 'ding-other',
          declaration: connectorDeclaration('Ding Other', 'Unrelated connector'),
        },
        ctx
      )
    );
    expect(stagedOther.revision).toBe(4);
    const wsConnCompleteBytes = readFileSync(wsConnPath, 'utf8');

    // Complete file + unrelated edit: live and expired replays both succeed.
    expect(
      (
        await hConn.runWs(cAdminA, (ctx) =>
          hConn.serverOps['administration.connector-select'](selEuInput, ctx)
        )
      ).revision
    ).toBe(3);
    hConn.ageReceiptPastSevenDays('workspace', selEuInput.requestId, { prune: true });
    expect(
      (
        await hConn.runWs(cAdminA, (ctx) =>
          hConn.serverOps['administration.connector-select'](selEuInput, ctx)
        )
      ).revision
    ).toBe(3);

    // Roll back ONLY ding-main to us-east (same digest, same enabled=true, different region!) while
    // keeping ding-other so catalog.revision stays 4 (>= publishedRevision 3): MUST refuse recovery_required!
    const rolledConn = JSON.parse(wsConnCompleteBytes);
    const beforeEuDoc = JSON.parse(wsConnBeforeEuBytes);
    rolledConn.connectors.entries = rolledConn.connectors.entries.map((e: { id: string }) =>
      e.id === 'ding-main'
        ? beforeEuDoc.connectors.entries.find((o: { id: string }) => o.id === 'ding-main')
        : e
    );
    rolledConn.publicationAuditRefs['connector:ding-main'] =
      beforeEuDoc.publicationAuditRefs['connector:ding-main'];
    writeFileSync(wsConnPath, `${JSON.stringify(rolledConn, null, 2)}\n`, 'utf8');

    await expect(
      hConn.runWs(cAdminA, (ctx) =>
        hConn.serverOps['administration.connector-select'](selEuInput, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('proves lawful successors (source-only version switch, disable/re-enable, remove, A -> B -> A, multi-target Plugin) and rejects old files, edited target content, forged revisions, missing middle rows, and writes onto rolled-back targets', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];
    const wsScope = { kind: 'workspace' as const, workspaceId: h.fixture.workspaceId };
    const wsPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, wsScope);
    const serverPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'server',
    });

    // --- 1. Connector source-only version switch (binding revision unchanged!) + disable -> re-enable + remove ---
    const stageV1Input = {
      catalogScope: wsScope,
      requestId: randomUUID(),
      expectedRevision: 0,
      entryId: 'conn-life',
      declaration: connectorDeclaration('Conn Life', 'v1 action'),
    };
    const cV1 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](stageV1Input, ctx)
    );
    const cV2 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: cV1.revision,
          entryId: 'conn-life',
          declaration: connectorDeclaration('Conn Life', 'v2 action'),
        },
        ctx
      )
    );
    const conn = connectorConnection(h.fixture.workspaceId, 'SEA');
    const selectV1Input = {
      catalogScope: wsScope,
      requestId: randomUUID(),
      expectedRevision: cV2.revision,
      entryId: 'conn-life',
      versionDigest: cV1.versionDigest,
      connection: conn,
    };
    const selV1 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-select'](selectV1Input, ctx)
    );
    // Source-only version switch to v2 with exact same connection (binding revision stays 1!).
    const selV2 = await h.runWs(adminB, (ctx) =>
      h.serverOps['administration.connector-select'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: selV1.revision,
          entryId: 'conn-life',
          versionDigest: cV2.versionDigest,
          connection: conn,
        },
        ctx
      )
    );
    const docAfterSourceOnly = JSON.parse(readFileSync(wsPath, 'utf8'));
    expect(
      docAfterSourceOnly.connectors.entries.find((e: { id: string }) => e.id === 'conn-life')
        .binding.revision
    ).toBe(1);

    // Disable -> re-enable
    const disableInput = {
      catalogScope: wsScope,
      requestId: randomUUID(),
      expectedRevision: selV2.revision,
      entryId: 'conn-life',
    };
    const disabled = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-disable'](disableInput, ctx)
    );
    const reEnabled = await h.runWs(adminB, (ctx) =>
      h.serverOps['administration.connector-select'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: disabled.revision,
          entryId: 'conn-life',
          versionDigest: cV2.versionDigest,
          connection: conn,
        },
        ctx
      )
    );
    // Remove connector
    const removed = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-remove'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: reEnabled.revision,
          entryId: 'conn-life',
        },
        ctx
      )
    );
    expect(removed.revision).toBe(7);

    // Original stageV1, selectV1, and disable ALL replay cleanly through the continuous chain (live & expired)!
    const replayedStageV1 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](stageV1Input, ctx)
    );
    expect(replayedStageV1).toEqual({ revision: 1, versionDigest: cV1.versionDigest });
    h.ageReceiptPastSevenDays('workspace', selectV1Input.requestId, { prune: true });
    expect(
      await h.runWs(adminA, (ctx) =>
        h.serverOps['administration.connector-select'](selectV1Input, ctx)
      )
    ).toEqual({ revision: 3 });
    h.ageReceiptPastSevenDays('workspace', disableInput.requestId, { prune: true });
    expect(
      await h.runWs(adminA, (ctx) =>
        h.serverOps['administration.connector-disable'](disableInput, ctx)
      )
    ).toEqual({ revision: 5 });

    // --- 2. Shared MCP disable -> re-enable retains publication marker and replays cleanly ---
    const srvMcp = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: 0,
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
      expectedRevision: 7,
      mcpId: srvMcp.entry.id,
      disabled: true,
    };
    const disabledShared = await h.runWs(adminA, (ctx) =>
      h.serverOps['catalog.shared-mcp-set-disabled'](disableSharedInput, ctx)
    );
    const reEnabledShared = await h.runWs(adminB, (ctx) =>
      h.serverOps['catalog.shared-mcp-set-disabled'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: disabledShared.revision,
          mcpId: srvMcp.entry.id,
          disabled: false,
        },
        ctx
      )
    );
    expect(reEnabledShared.revision).toBe(9);
    const docAfterReEnable = JSON.parse(readFileSync(wsPath, 'utf8'));
    expect(
      docAfterReEnable.publicationAuditRefs[`shared-mcp-disable:${srvMcp.entry.id}`]
    ).toBeTruthy();
    h.ageReceiptPastSevenDays('workspace', disableSharedInput.requestId, { prune: true });
    expect(
      await h.runWs(adminA, (ctx) =>
        h.serverOps['catalog.shared-mcp-set-disabled'](disableSharedInput, ctx)
      )
    ).toEqual({ revision: 8 });

    // --- 3. Server MCP A -> B -> A + remove + adversarial history/file checks ---
    const srvMcpCreateInput = {
      requestId: randomUUID(),
      expectedRevision: srvMcp.revision,
      displayName: 'Aba Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://aba.example.test/mcp' },
    };
    const abaCreated = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](srvMcpCreateInput, ctx)
    );
    const bindA1Input = {
      requestId: randomUUID(),
      expectedRevision: abaCreated.revision,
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
    const serverBytesA1 = readFileSync(serverPath, 'utf8');

    const bindBInput = {
      requestId: randomUUID(),
      expectedRevision: bindA1.revision,
      mcpId: abaCreated.entry.id,
      allowedTools: ['run'],
      bindingRevision: 2,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 24_000,
    };
    const bindB = await h.runServer(adminB, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](bindBInput, ctx)
    );

    const bindA2Input = {
      requestId: randomUUID(),
      expectedRevision: bindB.revision,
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
    const serverBytesA2 = readFileSync(serverPath, 'utf8');
    expect(bindA2.revision).toBe(5);

    // Genuine A -> B -> A: A1 replays cleanly (both live and after 7d expiry)!
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
        )
      ).revision
    ).toBe(3);
    h.ageReceiptPastSevenDays('server', bindA1Input.requestId, { prune: true });
    expect(
      (
        await h.runServer(adminA, (ctx) =>
          h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
        )
      ).revision
    ).toBe(3);

    // (a) Restoring old A1 file bytes (with A1 marker instead of A2): MUST refuse recovery_required!
    writeFileSync(serverPath, serverBytesA1, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // (a2) Writing a NEW command onto a rolled-back target MUST refuse recovery_required BEFORE
    // touching catalog.json or inserting a new .admit row!
    const serverAuditsBeforeBlockedWrite = h.countAudits('server');
    const serverBytesBeforeBlockedWrite = readFileSync(serverPath, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](
          {
            requestId: randomUUID(),
            expectedRevision: 3,
            mcpId: abaCreated.entry.id,
            allowedTools: ['run'],
            bindingRevision: 2,
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 30_000,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(h.countAudits('server')).toBe(serverAuditsBeforeBlockedWrite);
    expect(readFileSync(serverPath, 'utf8')).toBe(serverBytesBeforeBlockedWrite);

    // (b) Keeping new A2 marker while hand-editing target content (timeoutMs): MUST refuse recovery_required!
    const editedContentDoc = JSON.parse(serverBytesA2);
    editedContentDoc.mcp.bindings = editedContentDoc.mcp.bindings.map((b: { entryId: string }) =>
      b.entryId === abaCreated.entry.id ? { ...b, timeoutMs: 99_000 } : b
    );
    writeFileSync(serverPath, `${JSON.stringify(editedContentDoc, null, 2)}\n`, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA2Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // (c) Forging a larger document revision (revision: 99) on BOTH rolled-back AND current file -> refused!
    const forgedOldDoc = JSON.parse(serverBytesA1);
    forgedOldDoc.revision = 99;
    writeFileSync(serverPath, `${JSON.stringify(forgedOldDoc, null, 2)}\n`, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const forgedCurrentDoc = JSON.parse(serverBytesA2);
    forgedCurrentDoc.revision = 99;
    writeFileSync(serverPath, `${JSON.stringify(forgedCurrentDoc, null, 2)}\n`, 'utf8');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA2Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Restore valid A2 file, remove abaCreated, verify original create STILL replays original revision/id/digest!
    writeFileSync(serverPath, serverBytesA2, 'utf8');
    const abaRemoved = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-remove'](
        {
          requestId: randomUUID(),
          expectedRevision: 5,
          mcpId: abaCreated.entry.id,
        },
        ctx
      )
    );
    expect(abaRemoved.revision).toBe(6);
    const replayedCreateAfterRemove = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](srvMcpCreateInput, ctx)
    );
    expect(replayedCreateAfterRemove.revision).toBe(abaCreated.revision);
    expect(replayedCreateAfterRemove.entry.id).toBe(abaCreated.entry.id);
    expect(replayedCreateAfterRemove.versionDigest).toBe(abaCreated.versionDigest);

    // (d) Deleting the middle B completion Audit row breaks the chain -> A1 & A2 replays refuse recovery_required!
    h.fixture.core
      .prepare(
        `DELETE FROM audit_events WHERE request_id = ? AND action = 'administration.server-mcp-update-binding'`
      )
      .run(bindBInput.requestId);
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA1Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](bindA2Input, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // --- 4. Multi-target Plugin import + member Skill edit & member Skill corruption check ---
    const hPlugin = makeHarness(fixtures, 1);
    const [ownerId] = hPlugin.members as [string];
    const pluginPath = resourceCatalog.resourceCatalogDocumentPath(hPlugin.fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: hPlugin.fixture.workspaceId,
    });
    const pluginInput = {
      workspaceId: hPlugin.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 0,
      install: true,
      tree: pluginTree('multi-target-plugin', 'v1 helper body'),
    };
    const importedPlugin = await hPlugin.runWs(ownerId, (ctx) =>
      hPlugin.catalogOps['catalog.plugin-import'](pluginInput, ctx)
    );
    expect(importedPlugin.revision).toBe(1);
    const pluginDoc1 = JSON.parse(readFileSync(pluginPath, 'utf8'));
    expect(pluginDoc1.publicationAuditRefs['plugin:multi-target-plugin']).toBeTruthy();
    expect(pluginDoc1.publicationAuditRefs['skill:helper']).toBeTruthy();

    // Legitimate edit to member Skill advances skill:helper's chain -> original plugin import still replays!
    const editedHelper = await hPlugin.runWs(ownerId, (ctx) =>
      hPlugin.catalogOps['catalog.skill-import'](
        {
          workspaceId: hPlugin.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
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

    // Hand-editing ONLY member skill:helper breaks one of the plugin's touched target chains -> refuses!
    const brokenPluginDoc = JSON.parse(readFileSync(pluginPath, 'utf8'));
    brokenPluginDoc.skills.entries = brokenPluginDoc.skills.entries.map((e: { id: string }) =>
      e.id === 'helper' ? { ...e, currentDigest: null } : e
    );
    writeFileSync(pluginPath, `${JSON.stringify(brokenPluginDoc, null, 2)}\n`, 'utf8');
    await expect(
      hPlugin.runWs(ownerId, (ctx) => hPlugin.catalogOps['catalog.plugin-import'](pluginInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('enforces identity, authority, exact 7-day boundary, pruned expiry, early receipt loss, changed/unknown inputs, and fresh-key revision conflict independently', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];
    const wsPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: h.fixture.workspaceId,
    });

    // 1. Two Server admins reusing the EXACT same requestId stay independent.
    const sharedServerReqId = randomUUID();
    const srvA = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: sharedServerReqId,
          expectedRevision: 0,
          displayName: 'Admin A Tool',
          allowedTools: ['a'],
          declaration: { kind: 'http', endpoint: 'https://a.example.test/mcp' },
        },
        ctx
      )
    );
    const srvB = await h.runServer(adminB, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: sharedServerReqId,
          expectedRevision: srvA.revision,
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
    const wsSkillInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: wsReqId,
      expectedRevision: 0,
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
    //    verified through completion Audit!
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

    // 4. Pruned expired receipt (row deleted after >= 7 days) replays via completion Audit.
    h.ageReceiptPastSevenDays('workspace', wsReqId, { prune: true });
    expect(
      (await h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](wsSkillInput, ctx)))
        .revision
    ).toBe(1);

    // 5. Fresh requestId with stale expectedRevision on healthy file returns normal 409 conflict.
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-import'](
          {
            ...wsSkillInput,
            requestId: randomUUID(),
            expectedRevision: 0,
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
      expectedRevision: 1,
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
      expectedRevision: 2,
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
    // Break catalog.json to ensure even recovery_required is not disclosed to a revoked caller.
    writeFileSync(wsPath, '{not valid json', 'utf8');
    // Remove adminA from Workspace membership and drop deployment administrator role.
    h.fixture.workspace
      .prepare(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = '2026-12-22T01:00:00.000Z'
         WHERE user_id = ?`
      )
      .run(adminA);
    await expect(
      h.runServer(
        adminA,
        (ctx) =>
          h.serverOps['administration.server-mcp-create'](
            {
              requestId: sharedServerReqId,
              expectedRevision: 0,
              displayName: 'Admin A Tool',
              allowedTools: ['a'],
              declaration: { kind: 'http', endpoint: 'https://a.example.test/mcp' },
            },
            ctx
          ),
        false
      )
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.skill-import'](wsSkillInput, ctx), false)
    ).rejects.toMatchObject({ status: 403 });
  });

  it('handles interruption before file write, interruption after file write with Commit 2 rollback, restart, missing file, unconfirmed dependent reads, and concurrent same-key requests with zero extra side effects', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];
    const wsPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: h.fixture.workspaceId,
    });
    const serverPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'server',
    });

    // --- 1. Concurrent same-key requests (Workspace & Server): at most 1 publication, 1 audit, 1 receipt ---
    const wsConcurrentInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 0,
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
    expect(JSON.parse(readFileSync(wsPath, 'utf8')).revision).toBe(1);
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
      expectedRevision: 0,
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
    expect(JSON.parse(readFileSync(serverPath, 'utf8')).revision).toBe(1);
    expect(h.closedSessions).toBe(1);
    expect(h.countReceipts('server')).toBe(1);

    // --- 2. Interruption after Commit 1 BEFORE file write + restart ---
    const preFileReqId = randomUUID();
    const preFileInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: preFileReqId,
      expectedRevision: 1,
      displayName: 'Interrupted Pre File',
      allowedTools: ['a'],
      declaration: { kind: 'http' as const, endpoint: 'https://prefile.example.test/mcp' },
    };
    const client = getCoreStorageClient(h.fixture.dataRoot);
    await client.write(
      await workspaceTarget(h.fixture.dataRoot, h.fixture.workspaceId, { access: 'write' }),
      supplyStorageOperations.ops.commandAdmit,
      {
        caller: { kind: 'user', userId: adminA, isDeploymentAdministrator: true },
        sender: { actor: { kind: 'user', id: adminA } },
        dataRoot: h.fixture.dataRoot,
        admissionAuditEventId: allocateEntityId('aud'),
        commandName: 'catalog.mcp-create',
        input: preFileInput,
      }
    );
    // Simulate Core restart (cold worker client)
    await h.restartWorker();
    const wsBytesBeforeRetry = readFileSync(wsPath, 'utf8');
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
    expect(readFileSync(wsPath, 'utf8')).toBe(wsBytesBeforeRetry);
    expect(h.countAudits('workspace')).toBe(auditsBeforeRetry);
    expect(h.countReceipts('workspace')).toBe(receiptsBeforeRetry);
    expect(h.reloads).toBe(reloadsBeforeRetry);

    // --- 3. Interruption AFTER file write with Commit 2 rolled back + restart + dependent read guard ---
    h.workspaceDb.exec(
      `CREATE TRIGGER fail_mcp_create_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.mcp-create'
       BEGIN SELECT RAISE(ABORT, 'commit2_blocked'); END;`
    );
    const postFileInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      displayName: 'Unconfirmed Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://unconfirmed.example.test/mcp' },
    };
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](postFileInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    h.workspaceDb.exec('DROP TRIGGER fail_mcp_create_complete;');

    // Restart storage workers and verify:
    await h.restartWorker();
    const wsBytesAfterFault = readFileSync(wsPath, 'utf8');
    const auditsAfterFault = h.countAudits('workspace');
    const receiptsAfterFault = h.countReceipts('workspace');
    const reloadsAfterFault = h.reloads;
    expect(JSON.parse(wsBytesAfterFault).revision).toBe(2);

    // (a) Dependent tool-server execution read refuses unconfirmed MCP target!
    await expect(
      readToolServersOffMain(h.fixture.dataRoot, h.fixture.workspaceId, CORE_CALLER)
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // (b) Retrying postFileInput (same OR changed input) refuses recovery_required with zero changes!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](postFileInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-create']({ ...postFileInput, displayName: 'Different' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(readFileSync(wsPath, 'utf8')).toBe(wsBytesAfterFault);
    expect(h.countAudits('workspace')).toBe(auditsAfterFault);
    expect(h.countReceipts('workspace')).toBe(receiptsAfterFault);
    expect(h.reloads).toBe(reloadsAfterFault);

    // (c) Server-side Commit 1 admission without Commit 2 + restart also refuses with zero side effects.
    const srvPreFileInput = {
      requestId: randomUUID(),
      expectedRevision: 1,
      displayName: 'Server Pre File',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://srv-pre.example.test/mcp' },
    };
    await getCoreStorageClient(h.fixture.dataRoot).write(
      coreTarget(h.fixture.dataRoot),
      supplyStorageOperations.ops.serverCommandAdmit,
      {
        caller: { kind: 'user', userId: adminA, isDeploymentAdministrator: true },
        sender: { actor: { kind: 'user', id: adminA } },
        dataRoot: h.fixture.dataRoot,
        admissionAuditEventId: allocateEntityId('aud'),
        commandName: 'administration.server-mcp-create',
        input: srvPreFileInput,
      }
    );
    await h.restartWorker();
    const srvBytesBefore = readFileSync(serverPath, 'utf8');
    const srvAuditsBefore = h.countAudits('server');
    const srvReceiptsBefore = h.countReceipts('server');
    const srvClosedBefore = h.closedSessions;
    const srvVaultBefore = h.vaultCalls;
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvPreFileInput, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(readFileSync(serverPath, 'utf8')).toBe(srvBytesBefore);
    expect(h.countAudits('server')).toBe(srvAuditsBefore);
    expect(h.countReceipts('server')).toBe(srvReceiptsBefore);
    expect(h.closedSessions).toBe(srvClosedBefore);
    expect(h.vaultCalls).toBe(srvVaultBefore);

    // --- 4. Missing catalog.json after publication refuses recovery_required (never read as empty) ---
    rmSync(serverPath, { force: true });
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvConcurrentInput, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    // Even a fresh new Server write refuses recovery_required instead of treating missing file as rev 0!
    const srvAuditsBeforeMissingWrite = h.countAudits('server');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](
          {
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Should Refuse On Missing File',
            allowedTools: ['run'],
            declaration: { kind: 'http', endpoint: 'https://missing.example.test/mcp' },
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(h.countAudits('server')).toBe(srvAuditsBeforeMissingWrite);
  });

  it('refuses unconfirmed public catalog views across file-replaced/DB-rolled-back cuts in both Workspace and Server scopes while preserving unrelated healthy reads (review2-n3-e512a00d4 A2)', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];
    const wsScope = { kind: 'workspace' as const, workspaceId: h.fixture.workspaceId };
    const wsPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, wsScope);
    const serverPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
      kind: 'server',
    });

    // --- 1. Workspace scope: disabled MCP A + healthy Skill S1 + healthy Skill S2 + healthy Connectors C1/C2 ---
    const wsMcpA = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-create'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Guarded Tool A',
          allowedTools: ['ping'],
          declaration: { kind: 'http', endpoint: 'https://guarded-a.example.test/mcp' },
        },
        ctx
      )
    );
    const wsMcpADisabled = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-binding'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: wsMcpA.revision,
          mcpId: wsMcpA.entry.id,
          allowedTools: ['ping'],
          bindingRevision: 1,
          enabled: false,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );
    const skill1 = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-import'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: wsMcpADisabled.revision,
          displayName: 'Healthy Skill One',
          activate: true,
          tree: skillTree('healthy-skill-one', 'v1 body'),
        },
        ctx
      )
    );
    const skill2 = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-import'](
        {
          workspaceId: h.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: skill1.revision,
          displayName: 'Guarded Skill Two',
          activate: true,
          tree: skillTree('guarded-skill-two', 'v1 body'),
        },
        ctx
      )
    );
    const conn1 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: skill2.revision,
          entryId: 'healthy-conn',
          declaration: connectorDeclaration('Healthy Conn', 'Healthy connector'),
        },
        ctx
      )
    );
    const conn2 = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: wsScope,
          requestId: randomUUID(),
          expectedRevision: conn1.revision,
          entryId: 'guarded-conn',
          declaration: connectorDeclaration('Guarded Conn', 'Guarded connector'),
        },
        ctx
      )
    );

    const mcpListBefore = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.mcp-list']({ workspaceId: h.fixture.workspaceId }, ctx)
    );
    expect(mcpListBefore.items.find((item) => item.id === wsMcpA.entry.id)?.enabled).toBe(false);

    // Block completion Audit insert on catalog.mcp-binding enabling MCP A (file replaced, DB rolled back).
    h.workspaceDb.exec(
      `CREATE TRIGGER fail_ws_mcp_binding_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.mcp-binding'
       BEGIN SELECT RAISE(ABORT, 'ws_mcp_binding_blocked'); END;`
    );
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-binding'](
          {
            workspaceId: h.fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: conn2.revision,
            mcpId: wsMcpA.entry.id,
            allowedTools: ['ping'],
            bindingRevision: 2,
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    h.workspaceDb.exec('DROP TRIGGER fail_ws_mcp_binding_complete;');
    await h.restartWorker();

    // Every MCP-dependent and full-summary public view MUST refuse recovery_required (never report enabled: true).
    await expect(
      readToolServersOffMain(h.fixture.dataRoot, h.fixture.workspaceId, CORE_CALLER)
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-list']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.serverOps['catalog.shared-mcp-list']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Unrelated healthy Skill, Plugin, and Connector reads MUST still succeed!
    const healthySkills = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-list']({ workspaceId: h.fixture.workspaceId }, ctx)
    );
    expect(healthySkills.items.some((item) => item.id === skill1.entry.id)).toBe(true);
    const healthyVersions = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-version-list'](
        { workspaceId: h.fixture.workspaceId, skillId: skill1.entry.id },
        ctx
      )
    );
    expect(healthyVersions.items).toHaveLength(1);
    const healthyVersionRead = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.skill-version-read'](
        {
          workspaceId: h.fixture.workspaceId,
          skillId: skill1.entry.id,
          digest: skill1.version.digest,
        },
        ctx
      )
    );
    expect(healthyVersionRead.version.digest).toBe(skill1.version.digest);
    const healthyPlugins = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.plugin-list']({ workspaceId: h.fixture.workspaceId }, ctx)
    );
    expect(healthyPlugins.items).toEqual([]);
    const healthyConn = await h.runWs(adminA, (ctx) =>
      h.serverOps['administration.connector-inspect'](
        { catalogScope: wsScope, entryId: 'healthy-conn' },
        ctx
      )
    );
    expect(healthyConn.entry.id).toBe('healthy-conn');

    // Now also interrupt Skill S2 pin and Connector C2 select on separate clean fixtures to verify
    // Skill and Connector public reads refuse the unconfirmed target while keeping unrelated targets open.
    const hSkillConn = makeHarness(fixtures, 1);
    const [scAdmin] = hSkillConn.members as [string];
    const scScope = { kind: 'workspace' as const, workspaceId: hSkillConn.fixture.workspaceId };
    const scS1 = await hSkillConn.runWs(scAdmin, (ctx) =>
      hSkillConn.catalogOps['catalog.skill-import'](
        {
          workspaceId: hSkillConn.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Skill Alpha',
          activate: true,
          tree: skillTree('skill-alpha', 'alpha v1'),
        },
        ctx
      )
    );
    const scS2 = await hSkillConn.runWs(scAdmin, (ctx) =>
      hSkillConn.catalogOps['catalog.skill-import'](
        {
          workspaceId: hSkillConn.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: scS1.revision,
          displayName: 'Skill Beta',
          activate: true,
          tree: skillTree('skill-beta', 'beta v1'),
        },
        ctx
      )
    );
    const scC1 = await hSkillConn.runWs(scAdmin, (ctx) =>
      hSkillConn.serverOps['administration.connector-stage'](
        {
          catalogScope: scScope,
          requestId: randomUUID(),
          expectedRevision: scS2.revision,
          entryId: 'conn-alpha',
          declaration: connectorDeclaration('Conn Alpha', 'Alpha'),
        },
        ctx
      )
    );
    const scC2 = await hSkillConn.runWs(scAdmin, (ctx) =>
      hSkillConn.serverOps['administration.connector-stage'](
        {
          catalogScope: scScope,
          requestId: randomUUID(),
          expectedRevision: scC1.revision,
          entryId: 'conn-beta',
          declaration: connectorDeclaration('Conn Beta', 'Beta'),
        },
        ctx
      )
    );

    hSkillConn.workspaceDb.exec(
      `CREATE TRIGGER fail_sc_pin BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-pin'
       BEGIN SELECT RAISE(ABORT, 'pin_blocked'); END;`
    );
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.catalogOps['catalog.skill-pin'](
          {
            workspaceId: hSkillConn.fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: scC2.revision,
            skillId: scS2.entry.id,
            digest: scS2.version.digest,
            expectedPinDigest: null,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    hSkillConn.workspaceDb.exec('DROP TRIGGER fail_sc_pin;');

    hSkillConn.workspaceDb.exec(
      `CREATE TRIGGER fail_sc_conn_select BEFORE INSERT ON audit_events
       WHEN NEW.action = 'administration.connector-select'
       BEGIN SELECT RAISE(ABORT, 'conn_select_blocked'); END;`
    );
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.serverOps['administration.connector-select'](
          {
            catalogScope: scScope,
            requestId: randomUUID(),
            expectedRevision: scC2.revision + 1,
            entryId: 'conn-beta',
            versionDigest: scC2.versionDigest,
            connection: connectorConnection(hSkillConn.fixture.workspaceId, 'US'),
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    hSkillConn.workspaceDb.exec('DROP TRIGGER fail_sc_conn_select;');
    await hSkillConn.restartWorker();

    // Affected Skill S2 & Connector C2 views refuse recovery_required:
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.catalogOps['catalog.skill-list'](
          { workspaceId: hSkillConn.fixture.workspaceId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.catalogOps['catalog.skill-version-list'](
          { workspaceId: hSkillConn.fixture.workspaceId, skillId: scS2.entry.id },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.catalogOps['catalog.skill-version-read'](
          {
            workspaceId: hSkillConn.fixture.workspaceId,
            skillId: scS2.entry.id,
            digest: scS2.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      hSkillConn.runWs(scAdmin, (ctx) =>
        hSkillConn.serverOps['administration.connector-inspect'](
          { catalogScope: scScope, entryId: 'conn-beta' },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Unrelated healthy Skill S1 and Connector C1 reads STILL succeed!
    expect(
      (
        await hSkillConn.runWs(scAdmin, (ctx) =>
          hSkillConn.catalogOps['catalog.skill-version-read'](
            {
              workspaceId: hSkillConn.fixture.workspaceId,
              skillId: scS1.entry.id,
              digest: scS1.version.digest,
            },
            ctx
          )
        )
      ).version.digest
    ).toBe(scS1.version.digest);
    expect(
      (
        await hSkillConn.runWs(scAdmin, (ctx) =>
          hSkillConn.serverOps['administration.connector-inspect'](
            { catalogScope: scScope, entryId: 'conn-alpha' },
            ctx
          )
        )
      ).entry.id
    ).toBe('conn-alpha');

    // --- 2. Server scope across file-replaced/DB-rolled-back cut + restart ---
    const srvA = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Server Guarded A',
          allowedTools: ['ping'],
          declaration: { kind: 'http', endpoint: 'https://srv-a.example.test/mcp' },
        },
        ctx
      )
    );
    const srvADisabled = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](
        {
          requestId: randomUUID(),
          expectedRevision: srvA.revision,
          mcpId: srvA.entry.id,
          allowedTools: ['ping'],
          bindingRevision: 1,
          enabled: false,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
        },
        ctx
      )
    );
    const srvB = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: srvADisabled.revision,
          displayName: 'Server Healthy B',
          allowedTools: ['status'],
          declaration: { kind: 'http', endpoint: 'https://srv-b.example.test/mcp' },
        },
        ctx
      )
    );
    const srvConn = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: { kind: 'server' },
          requestId: randomUUID(),
          expectedRevision: srvB.revision,
          entryId: 'srv-healthy-conn',
          declaration: connectorDeclaration('Server Healthy Conn', 'Healthy'),
        },
        ctx
      )
    );

    h.coreDb.exec(
      `CREATE TRIGGER fail_srv_mcp_binding_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'administration.server-mcp-update-binding'
       BEGIN SELECT RAISE(ABORT, 'srv_mcp_binding_blocked'); END;`
    );
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-update-binding'](
          {
            requestId: randomUUID(),
            expectedRevision: srvConn.revision,
            mcpId: srvA.entry.id,
            allowedTools: ['ping'],
            bindingRevision: 2,
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    h.coreDb.exec('DROP TRIGGER fail_srv_mcp_binding_complete;');
    await h.restartWorker();

    // Affected Server MCP list & read MUST refuse recovery_required:
    await expect(
      h.runServer(adminA, (ctx) => h.serverOps['administration.server-mcp-list']({}, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-read']({ mcpId: srvA.entry.id }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Unrelated healthy Server MCP B and Server Connector MUST still succeed!
    const healthySrvB = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-read']({ mcpId: srvB.entry.id }, ctx)
    );
    expect(healthySrvB.entry.id).toBe(srvB.entry.id);
    const healthySrvConn = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-inspect'](
        { catalogScope: { kind: 'server' }, entryId: 'srv-healthy-conn' },
        ctx
      )
    );
    expect(healthySrvConn.entry.id).toBe('srv-healthy-conn');

    // --- 3. Missing catalog.json after committed publication refuses public reads ---
    rmSync(wsPath, { force: true });
    rmSync(serverPath, { force: true });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-list']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runServer(adminA, (ctx) => h.serverOps['administration.server-mcp-list']({}, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('narrows per-target history queries and validates the catalog view once under growing unrelated history (review2-n3-e512a00d4 C1)', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];

    // Seed 20 unrelated Server MCP entries (20 completion Audit rows across distinct targets).
    let revision = 0;
    let firstMcpId = '';
    for (let i = 0; i < 20; i += 1) {
      const created = await h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](
          {
            requestId: randomUUID(),
            expectedRevision: revision,
            displayName: `Scale Tool ${i}`,
            allowedTools: ['run'],
            declaration: { kind: 'http', endpoint: `https://scale-${i}.example.test/mcp` },
          },
          ctx
        )
      );
      revision = created.revision;
      if (i === 0) firstMcpId = created.entry.id;
    }

    const singleReadStart = performance.now();
    const readOne = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-read']({ mcpId: firstMcpId }, ctx)
    );
    const singleReadMs = performance.now() - singleReadStart;
    expect(readOne.entry.id).toBe(firstMcpId);

    const listAllStart = performance.now();
    const listAll = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-list']({}, ctx)
    );
    const listAllMs = performance.now() - listAllStart;
    expect(listAll.entries).toHaveLength(20);

    const updateStart = performance.now();
    const updated = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-update-binding'](
        {
          requestId: randomUUID(),
          expectedRevision: revision,
          mcpId: firstMcpId,
          allowedTools: ['run'],
          bindingRevision: 1,
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 12_000,
        },
        ctx
      )
    );
    const updateMs = performance.now() - updateStart;
    expect(updated.revision).toBe(21);
    expect(singleReadMs).toBeLessThan(2_000);
    expect(listAllMs).toBeLessThan(2_000);
    expect(updateMs).toBeLessThan(2_000);
  });

  it('preserves full catalog IDs above 128 characters across retained reads, accepted writes, replay, and rollback (review2-n3-725e717b4 A1)', async () => {
    const id128 = `s${'a'.repeat(127)}`;
    const id129 = `s${'b'.repeat(128)}`;
    const id255 = `s${'c'.repeat(254)}`;
    const id300 = `s${'d'.repeat(299)}`;
    expect(id128).toHaveLength(128);
    expect(id129).toHaveLength(129);
    expect(id255).toHaveLength(255);
    expect(id300).toHaveLength(300);

    // 1. Retained Skills seeded without publicationAuditRefs remain readable at 128, 129, and 255 chars.
    for (const [index, skillId] of [id128, id129, id255].entries()) {
      const h = makeHarness(fixtures, 1);
      const [adminA] = h.members as [string];
      const seeded = resourceCatalog.importWorkspaceSkill({
        createdAt: new Date().toISOString(),
        dataRoot: h.fixture.dataRoot,
        workspaceId: h.fixture.workspaceId,
        expectedRevision: 0,
        id: skillId,
        displayName: `Retained Skill ${skillId.length}`,
        activate: true,
        producer: { id: adminA, kind: 'user' },
        tree: skillTree(skillId, `retained-body-${index}`),
      });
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
      expect(versions.items[0]?.digest).toBe(seeded.version.digest);

      const readVersion = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-version-read'](
          {
            workspaceId: h.fixture.workspaceId,
            skillId,
            digest: seeded.version.digest,
          },
          ctx
        )
      );
      expect(readVersion.version.digest).toBe(seeded.version.digest);

      const readContent = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-content-read'](
          {
            workspaceId: h.fixture.workspaceId,
            skillId,
            digest: seeded.version.digest,
            path: 'SKILL.md',
          },
          ctx
        )
      );
      expect(Buffer.from(readContent.contentBase64, 'base64').toString('utf8')).toContain(
        `retained-body-${index}`
      );
    }

    // 2. A retained >255-char purged catalog entry also remains readable without truncation,
    // and an invalid non-catalog lookup string returns 404 rather than 500.
    const hLegacy = makeHarness(fixtures, 1);
    const [legacyAdmin] = hLegacy.members as [string];
    const legacySeed = resourceCatalog.importWorkspaceSkill({
      createdAt: new Date().toISOString(),
      dataRoot: hLegacy.fixture.dataRoot,
      workspaceId: hLegacy.fixture.workspaceId,
      expectedRevision: 0,
      id: id129,
      displayName: 'Base Retained 129',
      activate: true,
      producer: { id: legacyAdmin, kind: 'user' },
      tree: skillTree(id129, 'base-129'),
    });
    const legacyPath = resourceCatalog.catalogDocumentPath(
      hLegacy.fixture.dataRoot,
      hLegacy.fixture.workspaceId
    );
    const legacyDoc = JSON.parse(readFileSync(legacyPath, 'utf8'));
    legacyDoc.skills.entries.push({
      id: id300,
      displayName: 'Retained Purged 300',
      description: null,
      availability: 'available',
      currentDigest: null,
    });
    legacyDoc.skills.versions.push({
      ...legacySeed.version,
      entryId: id300,
      contentState: 'purged',
    });
    writeFileSync(legacyPath, `${JSON.stringify(legacyDoc, null, 2)}\n`, 'utf8');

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
          digest: legacySeed.version.digest,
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
    // rollback refusal, and unrelated healthy long-ID isolation.
    const hWrite = makeHarness(fixtures, 1);
    const [adminW] = hWrite.members as [string];
    const wsPath = resourceCatalog.catalogDocumentPath(
      hWrite.fixture.dataRoot,
      hWrite.fixture.workspaceId
    );

    const import129Req = {
      workspaceId: hWrite.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 0,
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
      expectedRevision: 1,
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

    const docAfterImport = JSON.parse(readFileSync(wsPath, 'utf8'));
    expect(docAfterImport.publicationAuditRefs[`skill:${id129}`]).toBeTruthy();
    expect(docAfterImport.publicationAuditRefs[`skill:${id255}`]).toBeTruthy();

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
      expectedRevision: 2,
      skillId: id255,
      digest: imported255.version.digest,
      expectedPinDigest: null,
    };
    const beforePinDoc = readFileSync(wsPath, 'utf8');
    const pinned255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(pinned255.revision).toBe(3);

    hWrite.ageReceiptPastSevenDays('workspace', pin255Req.requestId, { prune: true });
    const replayedPin255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(replayedPin255).toEqual(pinned255);

    // Roll back catalog.json for the 255-char Skill (keeping rev 3 so only target 255 is rolled back).
    const rolledDoc = JSON.parse(beforePinDoc);
    rolledDoc.revision = 3;
    writeFileSync(wsPath, `${JSON.stringify(rolledDoc, null, 2)}\n`, 'utf8');

    await expect(
      hWrite.runWs(adminW, (ctx) =>
        hWrite.catalogOps['catalog.skill-version-list'](
          { workspaceId: hWrite.fixture.workspaceId, skillId: id255 },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      hWrite.runWs(adminW, (ctx) =>
        hWrite.catalogOps['catalog.skill-version-read'](
          {
            workspaceId: hWrite.fixture.workspaceId,
            skillId: id255,
            digest: imported255.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      hWrite.runWs(adminW, (ctx) => hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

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

  it('checks Server connector versions off Main against confirmed publication proof during vault.server-mcp-grant-create (review2-n3-725e717b4 A2)', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];

    const unlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(h.fixture.dataRoot, 'vault-store'),
    });
    unlockState.unlock({ masterKey: randomBytes(32) });

    const services = {
      dataRoot: h.fixture.dataRoot,
      vault: unlockState,
      runtimeConfig: {
        current: () => ({ version: 1, openKitConfig: {} }),
        reload: async () => ({ status: 'applied' as const }),
        matchesWorkspaceMcpEntry: () => true,
      },
    } as unknown as CoreServices;
    const gateway = createGatewayModule(services);
    const vaultModule = createVaultModule(services, gateway);
    const vaultOps = vaultModule.operations;
    if (!vaultOps) throw new Error('Vault module did not supply operations.');
    const secretCreate = vaultOps['vault.server-mcp-secret-create'];
    const grantCreate = vaultOps['vault.server-mcp-grant-create'];
    const grantList = vaultOps['vault.server-mcp-grant-list'];
    if (!secretCreate || !grantCreate || !grantList) {
      throw new Error('Vault module did not supply Server MCP operations.');
    }

    // Stage two Server connectors cleanly: conn-a and conn-b.
    const stagedA1 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-a',
          expectedRevision: 0,
          requestId: randomUUID(),
          declaration: connectorDeclaration('srv-conn-a', 'Version 1 of A'),
        },
        ctx
      )
    );
    const stagedB1 = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.connector-stage'](
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-b',
          expectedRevision: stagedA1.revision,
          requestId: randomUUID(),
          declaration: connectorDeclaration('srv-conn-b', 'Version 1 of B'),
        },
        ctx
      )
    );

    const runVaultServer = <T>(fn: (ctx: AdmittedOperationContext) => Promise<T>) =>
      h.runServer(adminA, (ctx) =>
        withWorkerWorkspaceMembership(
          { dataRoot: h.fixture.dataRoot },
          { mode: 'all', actor: authorityActorFromActor(ctx.actor) },
          () => fn(ctx)
        )
      );

    const secretRef = (await runVaultServer((ctx) =>
      secretCreate({ requestId: randomUUID(), material: 'connector-test-secret-material' }, ctx)
    )) as { referenceId: string };

    const mainLoadSpy = vi.spyOn(resourceCatalog, 'loadResourceCatalog');
    try {
      // 1. Confirmed staged Server connector version succeeds off Main with zero Main catalog reads.
      const createdA1 = (await runVaultServer((ctx) =>
        grantCreate(
          {
            requestId: randomUUID(),
            referenceId: secretRef.referenceId,
            connectorTarget: {
              entryId: 'srv-conn-a',
              versionDigest: stagedA1.versionDigest,
              slot: 'appKey',
              connection: {
                connectionId: 'conn-primary',
                region: 'US',
                corporationId: 'corp-1',
                workspaceIds: [h.fixture.workspaceId],
              },
            },
          },
          ctx
        )
      )) as { grantId: string };
      expect(createdA1.grantId).toBeTruthy();
      expect(mainLoadSpy).not.toHaveBeenCalled();

      // 2. Stage version 2 of srv-conn-a where file publication reaches disk but Commit 2 rolls back.
      h.coreDb.exec(`
        CREATE TRIGGER fail_srv_conn_a_v2_complete
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'administration.connector-stage'
        BEGIN
          SELECT RAISE(ABORT, 'simulated commit 2 failure after server connector file publish');
        END;
      `);
      const unconfirmedDecl = connectorDeclaration('srv-conn-a', 'Version 2 unconfirmed');
      await expect(
        h.runServer(adminA, (ctx) =>
          h.serverOps['administration.connector-stage'](
            {
              catalogScope: { kind: 'server' },
              entryId: 'srv-conn-a',
              expectedRevision: stagedB1.revision,
              requestId: randomUUID(),
              declaration: unconfirmedDecl,
            },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      h.coreDb.exec('DROP TRIGGER fail_srv_conn_a_v2_complete;');
      await h.restartWorker();

      // Read the staged unconfirmed v2 digest directly from server/catalog/catalog.json.
      const serverPath = resourceCatalog.resourceCatalogDocumentPath(h.fixture.dataRoot, {
        kind: 'server',
      });
      const unconfirmedDoc = JSON.parse(readFileSync(serverPath, 'utf8'));
      const v2Version = unconfirmedDoc.connectors.versions.find(
        (v: { entryId: string; digest: string }) =>
          v.entryId === 'srv-conn-a' && v.digest !== stagedA1.versionDigest
      );
      expect(v2Version?.digest).toBeTruthy();

      // administration.connector-inspect refuses srv-conn-a with 409 recovery_required.
      await expect(
        h.runServer(adminA, (ctx) =>
          h.serverOps['administration.connector-inspect'](
            { catalogScope: { kind: 'server' }, entryId: 'srv-conn-a' },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      const grantsBeforeRefusal = (await runVaultServer((ctx) => grantList({}, ctx))) as {
        items: unknown[];
      };

      // vault.server-mcp-grant-create MUST agree and refuse srv-conn-a (both v2 and v1) with 409 recovery_required!
      await expect(
        runVaultServer((ctx) =>
          grantCreate(
            {
              requestId: randomUUID(),
              referenceId: secretRef.referenceId,
              connectorTarget: {
                entryId: 'srv-conn-a',
                versionDigest: v2Version.digest,
                slot: 'secretKey',
                connection: {
                  connectionId: 'conn-primary',
                  region: 'US',
                  corporationId: 'corp-1',
                  workspaceIds: [h.fixture.workspaceId],
                },
              },
            },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      await expect(
        runVaultServer((ctx) =>
          grantCreate(
            {
              requestId: randomUUID(),
              referenceId: secretRef.referenceId,
              connectorTarget: {
                entryId: 'srv-conn-a',
                versionDigest: stagedA1.versionDigest,
                slot: 'secretKey',
                connection: {
                  connectionId: 'conn-primary',
                  region: 'US',
                  corporationId: 'corp-1',
                  workspaceIds: [h.fixture.workspaceId],
                },
              },
            },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      const grantsAfterRefusal = (await runVaultServer((ctx) => grantList({}, ctx))) as {
        items: unknown[];
      };
      expect(grantsAfterRefusal.items).toHaveLength(grantsBeforeRefusal.items.length);

      // 3. Healthy unrelated Server connector srv-conn-b MUST stay available!
      const createdB1 = (await runVaultServer((ctx) =>
        grantCreate(
          {
            requestId: randomUUID(),
            referenceId: secretRef.referenceId,
            connectorTarget: {
              entryId: 'srv-conn-b',
              versionDigest: stagedB1.versionDigest,
              slot: 'appKey',
              connection: {
                connectionId: 'conn-primary',
                region: 'US',
                corporationId: 'corp-1',
                workspaceIds: [h.fixture.workspaceId],
              },
            },
          },
          ctx
        )
      )) as { grantId: string };
      expect(createdB1.grantId).toBeTruthy();
      expect(mainLoadSpy).not.toHaveBeenCalled();
    } finally {
      mainLoadSpy.mockRestore();
      await gateway.stop?.();
    }
  });
});
