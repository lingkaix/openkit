// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import { createCatalogOperationImplementations } from '../catalog/catalog-operations.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
} from '../catalog/supply-catalog-sql.js';
import { readToolServersOffMain, supplyStorageOperations } from '../catalog/supply-storage.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

function makeSqlHandle(db: Database.Database): ConfigSqlHandle {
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
          body: {
            corporationId: { from: 'connection' as const, field: 'corporationId' as const },
          },
        },
      },
    ],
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
  };
  return {
    kind: 'public',
    modelRole: null,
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
  };
  return {
    kind: 'public',
    modelRole: null,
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
  initializeFixturePolicy(fixture);

  let reloads = 0;
  let closedSessions = 0;
  let vaultCalls = 0;

  const catalogOps = createCatalogOperationImplementations({
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ version: 1 }) as never,
      reload: async () => {
        reloads += 1;
        return {
          status: 'applied' as const,
          runtimeConfig: {
            currentVersion: 1,
            loadedAt: '2026-01-01T00:00:00.000Z',
            lastReload: null,
            lastFailedReload: null,
            pendingRestart: [],
          },
          plan: {
            previousVersion: 1,
            nextVersion: 1,
            applied: [],
            deferred: [],
            requiresRestart: [],
            rejected: [],
            warnings: [],
          },
        };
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

  const runWs = async <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => T | Promise<T>,
    isDeploymentAdministrator = true
  ): Promise<Awaited<T>> => {
    const context = makeContext(fixture.workspaceId, userId, isDeploymentAdministrator);
    return await withWorkerWorkspaceMembership(
      { dataRoot: fixture.dataRoot },
      { mode: 'workspace', workspaceId: fixture.workspaceId, memberUserIds: [userId] },
      () => fn(context)
    );
  };

  const runServer = async <T>(
    userId: string,
    fn: (context: AdmittedOperationContext) => T | Promise<T>,
    isDeploymentAdministrator = true
  ): Promise<Awaited<T>> => await fn(makeServerContext(userId, isDeploymentAdministrator));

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
    for (const fixture of fixtures) {
      if (fixture.workspace.open) fixture.workspace.close();
      if (fixture.core.open) fixture.core.close();
    }
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('enforces identity, authority, exact 7-day boundary, pruned expiry, early receipt loss, changed/unknown inputs, and fresh-key revision conflict independently', async () => {
    const h = makeHarness(fixtures, 2);
    const [adminA, adminB] = h.members as [string, string];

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
    // Damage a persisted supply_entries row so authorized reads fail closed with recovery_required
    // (digest mismatch), proving that a revoked caller receives 403 before storage damage is disclosed.
    h.workspaceDb.prepare(`UPDATE supply_entries SET display_name = 'Tampered Entry'`).run();
    await expect(
      h.runWs(adminB, (ctx) =>
        h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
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

  it('handles concurrent same-key requests, Commit 1 interruption and Commit 2 rollback across restart, and damaged SQLite Supply state with zero extra side effects', async () => {
    const h = makeHarness(fixtures, 1);
    const [adminA] = h.members as [string];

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
    const wsAfterFirst = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
    );
    expect(wsAfterFirst.revision).toBe(1);
    expect(wsAfterFirst.mcp).toHaveLength(1);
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
    const srvAfterFirst = await h.runServer(adminA, (ctx) =>
      h.serverOps['administration.server-mcp-list']({}, ctx)
    );
    expect(srvAfterFirst.revision).toBe(1);
    expect(srvAfterFirst.entries).toHaveLength(1);
    expect(h.closedSessions).toBe(1);
    expect(h.countReceipts('server')).toBe(1);

    // --- 2. Interruption after Commit 1 BEFORE Commit 2 + restart ---
    const preCommitReqId = randomUUID();
    const preCommitInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: preCommitReqId,
      expectedRevision: 1,
      displayName: 'Interrupted Pre Commit',
      allowedTools: ['a'],
      declaration: { kind: 'http' as const, endpoint: 'https://precommit.example.test/mcp' },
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
        input: preCommitInput,
      }
    );
    // Simulate Core restart (cold worker client)
    await h.restartWorker();
    const wsSnapshotBeforeRetry = JSON.stringify(
      await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
      )
    );
    const auditsBeforeRetry = h.countAudits('workspace');
    const receiptsBeforeRetry = h.countReceipts('workspace');
    const reloadsBeforeRetry = h.reloads;
    // Retry with identical input AND changed input both refuse recovery_required with zero changes!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](preCommitInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-create']({ ...preCommitInput, displayName: 'Changed Name' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      JSON.stringify(
        await h.runWs(adminA, (ctx) =>
          h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
        )
      )
    ).toBe(wsSnapshotBeforeRetry);
    expect(h.countAudits('workspace')).toBe(auditsBeforeRetry);
    expect(h.countReceipts('workspace')).toBe(receiptsBeforeRetry);
    expect(h.reloads).toBe(reloadsBeforeRetry);

    // --- 3. Commit 2 rolled back + restart: SQLite rolls back atomically while exact retry stays refused ---
    h.workspaceDb.exec(
      `CREATE TRIGGER fail_mcp_create_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.mcp-create'
       BEGIN SELECT RAISE(ABORT, 'commit2_blocked'); END;`
    );
    const rolledBackInput = {
      workspaceId: h.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 1,
      displayName: 'Unconfirmed Tool',
      allowedTools: ['run'],
      declaration: { kind: 'http' as const, endpoint: 'https://unconfirmed.example.test/mcp' },
    };
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](rolledBackInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    h.workspaceDb.exec('DROP TRIGGER fail_mcp_create_complete;');

    // Restart storage workers and verify:
    await h.restartWorker();
    const wsAfterFault = await h.runWs(adminA, (ctx) =>
      h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
    );
    const wsSnapshotAfterFault = JSON.stringify(wsAfterFault);
    const auditsAfterFault = h.countAudits('workspace');
    const receiptsAfterFault = h.countReceipts('workspace');
    const reloadsAfterFault = h.reloads;
    // Atomic SQLite Commit 2 rollback keeps standing catalog clean at revision 1.
    expect(wsAfterFault.revision).toBe(1);
    expect(wsAfterFault.mcp.map((entry) => entry.displayName)).toEqual(['Concurrent Tool']);

    // (a) Dependent tool-server execution read sees only the confirmed revision-1 entries (not the rolled-back entry).
    const toolServers = await readToolServersOffMain(
      h.fixture.dataRoot,
      h.fixture.workspaceId,
      CORE_CALLER
    );
    expect(toolServers.servers.map((server) => server.transport.endpoint)).toEqual([
      'https://concurrent-ws.example.test/mcp',
      'https://concurrent-srv.example.test/mcp',
    ]);

    // (b) Retrying rolledBackInput (same OR changed input) refuses recovery_required with zero changes!
    await expect(
      h.runWs(adminA, (ctx) => h.catalogOps['catalog.mcp-create'](rolledBackInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    await expect(
      h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.mcp-create']({ ...rolledBackInput, displayName: 'Different' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      JSON.stringify(
        await h.runWs(adminA, (ctx) =>
          h.catalogOps['catalog.read']({ workspaceId: h.fixture.workspaceId }, ctx)
        )
      )
    ).toBe(wsSnapshotAfterFault);
    expect(h.countAudits('workspace')).toBe(auditsAfterFault);
    expect(h.countReceipts('workspace')).toBe(receiptsAfterFault);
    expect(h.reloads).toBe(reloadsAfterFault);

    // (c) Server-side Commit 1 admission without Commit 2 + restart also refuses with zero side effects.
    const srvPreCommitInput = {
      requestId: randomUUID(),
      expectedRevision: 1,
      displayName: 'Server Pre Commit',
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
        input: srvPreCommitInput,
      }
    );
    await h.restartWorker();
    const srvSnapshotBefore = JSON.stringify(
      await h.runServer(adminA, (ctx) => h.serverOps['administration.server-mcp-list']({}, ctx))
    );
    const srvAuditsBefore = h.countAudits('server');
    const srvReceiptsBefore = h.countReceipts('server');
    const srvClosedBefore = h.closedSessions;
    const srvVaultBefore = h.vaultCalls;
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](srvPreCommitInput, ctx)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      JSON.stringify(
        await h.runServer(adminA, (ctx) => h.serverOps['administration.server-mcp-list']({}, ctx))
      )
    ).toBe(srvSnapshotBefore);
    expect(h.countAudits('server')).toBe(srvAuditsBefore);
    expect(h.countReceipts('server')).toBe(srvReceiptsBefore);
    expect(h.closedSessions).toBe(srvClosedBefore);
    expect(h.vaultCalls).toBe(srvVaultBefore);

    // --- 4. Damaged SQLite Supply revision after publication refuses recovery_required (never read as empty) ---
    h.coreDb.prepare(`UPDATE supply_entries SET display_name = 'Tampered Server Entry'`).run();
    await h.restartWorker();
    await expect(
      h.runServer(adminA, (ctx) => h.serverOps['administration.server-mcp-list']({}, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    // Even a fresh new Server write refuses recovery_required instead of overwriting damaged state!
    const srvAuditsBeforeDamagedWrite = h.countAudits('server');
    await expect(
      h.runServer(adminA, (ctx) =>
        h.serverOps['administration.server-mcp-create'](
          {
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Should Refuse On Damaged Supply',
            allowedTools: ['run'],
            declaration: { kind: 'http', endpoint: 'https://damaged.example.test/mcp' },
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(h.countAudits('server')).toBe(srvAuditsBeforeDamagedWrite);
  });

  it('preserves full catalog IDs above 128 characters across retained reads, accepted writes, replay, and interruption isolation', async () => {
    const id128 = `s${'a'.repeat(127)}`;
    const id129 = `s${'b'.repeat(128)}`;
    const id255 = `s${'c'.repeat(254)}`;
    const id300 = `s${'d'.repeat(299)}`;
    expect(id128).toHaveLength(128);
    expect(id129).toHaveLength(129);
    expect(id255).toHaveLength(255);
    expect(id300).toHaveLength(300);

    // 1. Skills imported through the public owner interface remain readable at 128, 129, and 255 chars.
    for (const [index, skillId] of [id128, id129, id255].entries()) {
      const h = makeHarness(fixtures, 1);
      const [adminA] = h.members as [string];
      const seeded = await h.runWs(adminA, (ctx) =>
        h.catalogOps['catalog.skill-import'](
          {
            workspaceId: h.fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 0,
            id: skillId,
            displayName: `Retained Skill ${skillId.length}`,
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

    // 2. A retained >255-char purged SQLite catalog entry also remains readable without truncation,
    // and an invalid non-catalog lookup string returns 404 rather than 500.
    const hLegacy = makeHarness(fixtures, 1);
    const [legacyAdmin] = hLegacy.members as [string];
    const legacySeed = await hLegacy.runWs(legacyAdmin, (ctx) =>
      hLegacy.catalogOps['catalog.skill-import'](
        {
          workspaceId: hLegacy.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          id: id129,
          displayName: 'Base Retained 129',
          activate: true,
          tree: skillTree(id129, 'base-129'),
        },
        ctx
      )
    );
    const legacyOwner = {
      kind: 'workspace' as const,
      workspaceId: hLegacy.fixture.workspaceId,
    };
    const legacyTx = makeSqlHandle(hLegacy.workspaceDb);
    const legacyDoc = readSupplyCatalogDocumentInTx(legacyTx, legacyOwner);
    publishSupplyCatalogDocumentInTx(legacyTx, {
      owner: legacyOwner,
      expectedRevision: legacyDoc.revision,
      document: {
        ...legacyDoc,
        revision: legacyDoc.revision + 1,
        skills: {
          ...legacyDoc.skills,
          entries: [
            ...legacyDoc.skills.entries,
            {
              id: id300,
              displayName: 'Retained Purged 300',
              description: null,
              availability: 'available',
              currentDigest: null,
            },
          ],
          versions: [
            ...legacyDoc.skills.versions,
            {
              ...legacySeed.version,
              entryId: id300,
              contentState: 'purged',
            },
          ],
        },
      },
      proposer: { kind: 'user', id: legacyAdmin },
      reason: 'Seed retained >255-char purged Skill entry in SQLite',
      decisionId: `dec_${randomUUID()}`,
      auditEventId: allocateEntityId('aud'),
      publishedAt: new Date().toISOString(),
      targetGeneration: 'gen_1',
      requestKey: `seed-300:${randomUUID()}`,
      inputHash: 'a'.repeat(64),
    });
    hLegacy.workspaceDb
      .prepare(
        `UPDATE supply_payload_state SET content_state = 'purged' WHERE entry_id = ? AND digest = ?`
      )
      .run(id300, legacySeed.version.digest);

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
    // Commit 2 rollback refusal, and unrelated healthy long-ID isolation.
    const hWrite = makeHarness(fixtures, 1);
    const [adminW] = hWrite.members as [string];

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
    const pinned255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(pinned255.revision).toBe(3);

    hWrite.ageReceiptPastSevenDays('workspace', pin255Req.requestId, { prune: true });
    const replayedPin255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-pin'](pin255Req, ctx)
    );
    expect(replayedPin255).toEqual(pinned255);

    // Abort Commit 2 on a subsequent 255-char update: exact retry refuses recovery_required while
    // SQLite preserves the confirmed revision-3 state and keeps the unrelated 129-char Skill readable.
    hWrite.workspaceDb.exec(
      `CREATE TRIGGER fail_255_unpin_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-pin'
       BEGIN SELECT RAISE(ABORT, 'commit2_blocked'); END;`
    );
    const unpin255Req = {
      workspaceId: hWrite.fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 3,
      skillId: id255,
      digest: null,
      expectedPinDigest: imported255.version.digest,
    };
    await expect(
      hWrite.runWs(adminW, (ctx) => hWrite.catalogOps['catalog.skill-pin'](unpin255Req, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    hWrite.workspaceDb.exec('DROP TRIGGER fail_255_unpin_complete;');

    await expect(
      hWrite.runWs(adminW, (ctx) => hWrite.catalogOps['catalog.skill-pin'](unpin255Req, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const confirmed255 = await hWrite.runWs(adminW, (ctx) =>
      hWrite.catalogOps['catalog.skill-version-read'](
        {
          workspaceId: hWrite.fixture.workspaceId,
          skillId: id255,
          digest: imported255.version.digest,
        },
        ctx
      )
    );
    expect(confirmed255.version.entryId).toBe(id255);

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

  it('refuses vault.server-mcp-grant-create on an unconfirmed Server connector publication while keeping an unrelated healthy connector available at the public HTTP boundary (A-STO-12, A-FLT-63)', async () => {
    const team = await seedTeam();
    await placeVaultKey(team.dataRoot);
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const operator = await openOperator(core, team.administrator);

    // Stage two Server connectors through the public operation boundary.
    const stagedA1 = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-a',
          expectedRevision: 0,
          declaration: connectorDeclaration('srv-conn-a', 'Version 1 of A'),
        },
        operator
      )
    ) as { revision: number; versionDigest: string };
    const stagedB1 = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-b',
          expectedRevision: stagedA1.revision,
          declaration: connectorDeclaration('srv-conn-b', 'Version 1 of B'),
        },
        operator
      )
    ) as { revision: number; versionDigest: string };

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
            slot: 'appKey',
            connection: {
              connectionId: 'conn-primary',
              region: 'US',
              corporationId: 'corp-1',
              workspaceIds: [team.workspaceId],
            },
          },
        },
        operator
      )
    ) as { grantId: string };
    expect(createdA1.grantId).toBeTruthy();

    // 2. Stage version 2 of srv-conn-a through the public operation, then roll back only its
    // Commit 2 completion Audit (leaving the published catalog.json and admission Audit intact).
    const stagedA2RequestId = randomUUID();
    const stagedA2 = ok(
      await core.call(
        'administration.connector-stage',
        {
          catalogScope: { kind: 'server' },
          entryId: 'srv-conn-a',
          expectedRevision: stagedB1.revision,
          declaration: connectorDeclaration('srv-conn-a', 'Version 2 unconfirmed'),
        },
        operator,
        stagedA2RequestId
      )
    ) as { revision: number; versionDigest: string };
    await core.stop();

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

    // administration.connector-inspect refuses srv-conn-a with 409 recovery_required.
    const inspectRefused = await core.call(
      'administration.connector-inspect',
      { catalogScope: { kind: 'server' }, entryId: 'srv-conn-a' },
      operator
    );
    expect(inspectRefused.status).toBe(409);
    expect(inspectRefused.body).toMatchObject({ code: 'recovery_required' });

    const grantsBefore = ok(await core.call('vault.server-mcp-grant-list', {}, operator)) as {
      items: unknown[];
    };

    // vault.server-mcp-grant-create agrees and refuses srv-conn-a (both unconfirmed v2 and v1) with 409 recovery_required.
    for (const digest of [stagedA2.versionDigest, stagedA1.versionDigest]) {
      const refused = await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: secretRef.referenceId,
          connectorTarget: {
            entryId: 'srv-conn-a',
            versionDigest: digest,
            slot: 'secretKey',
            connection: {
              connectionId: 'conn-primary',
              region: 'US',
              corporationId: 'corp-1',
              workspaceIds: [team.workspaceId],
            },
          },
        },
        operator
      );
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'recovery_required' });
    }

    const grantsAfter = ok(await core.call('vault.server-mcp-grant-list', {}, operator)) as {
      items: unknown[];
    };
    expect(grantsAfter.items).toHaveLength(grantsBefore.items.length);

    // 3. Healthy unrelated Server connector srv-conn-b stays available.
    const createdB1 = ok(
      await core.call(
        'vault.server-mcp-grant-create',
        {
          referenceId: secretRef.referenceId,
          connectorTarget: {
            entryId: 'srv-conn-b',
            versionDigest: stagedB1.versionDigest,
            slot: 'appKey',
            connection: {
              connectionId: 'conn-primary',
              region: 'US',
              corporationId: 'corp-1',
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
