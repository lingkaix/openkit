// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  digestMcpConfig,
  McpHttpDeclarationSchema,
  SupplyCatalogConfigV2Schema,
} from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyControlBetterAuthInTx } from '../auth/better-auth-native.js';
import {
  readSupplyCatalogDocumentInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { publishConfigRevisionInTx, readConfigHeadInTx } from '../config/config-spine-sql.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { controlStoreFor, type StorageReadTx } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import {
  coreDbPath,
  ensureLayout,
  readDataRootLayoutMarker,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations, createStagingReadTx } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

const roots: string[] = [];

function toReadOnlyConfigSql(tx: StorageReadTx): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.get<T>(sql, ...params),
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      tx.all<T>(sql, ...params),
    run: () => {
      throw new Error('Read-only config SQL handle cannot mutate.');
    },
  };
}

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildEnabledMcpCatalog(scope: 'server' | 'workspace', now: string) {
  const mcpId = scope === 'server' ? 'srv-mcp-active' : 'ws-mcp-active';
  const personMcpId = scope === 'server' ? 'srv-mcp-person' : 'ws-mcp-person';
  const activeDeclaration = McpHttpDeclarationSchema.parse({
    kind: 'http',
    endpoint: 'https://active-mcp.example.test/rpc',
  });
  const personDeclaration = McpHttpDeclarationSchema.parse({
    kind: 'http',
    endpoint: 'https://person-mcp.example.test/rpc',
  });
  const activeDigest = digestMcpConfig(activeDeclaration, null);
  const personDigest = digestMcpConfig(personDeclaration, null);
  return SupplyCatalogConfigV2Schema.parse({
    schemaVersion: 2,
    scope,
    skills: { entries: [], versions: [], pins: [] },
    mcp: {
      entries: [
        {
          id: mcpId,
          displayName: 'Active MCP',
          availability: 'available',
          currentVersionDigest: activeDigest,
        },
        {
          id: personMcpId,
          displayName: 'Disabled MCP With Person Actions',
          availability: 'available',
          currentVersionDigest: personDigest,
        },
      ],
      versions: [
        {
          entryId: mcpId,
          digest: activeDigest,
          digestFormat: 'openkit-mcp-config-v1',
          createdAt: now,
          declaration: activeDeclaration,
          packageRootDigest: null,
          pluginVersionDigest: null,
          provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
          publisherLabel: null,
        },
        {
          entryId: personMcpId,
          digest: personDigest,
          digestFormat: 'openkit-mcp-config-v1',
          createdAt: now,
          declaration: personDeclaration,
          packageRootDigest: null,
          pluginVersionDigest: null,
          provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
          publisherLabel: null,
        },
      ],
      bindings: [
        {
          entryId: mcpId,
          revision: 1,
          enabled: true,
          timeoutMs: 15_000,
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
          packageDataKey: mcpId,
          allowedTools: ['search'],
          credentialBindings: [],
        },
        {
          entryId: personMcpId,
          revision: 1,
          enabled: false,
          timeoutMs: 15_000,
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
          packageDataKey: personMcpId,
          allowedTools: ['read_item'],
          credentialBindings: [],
          personActions: {
            tools: [
              {
                name: 'read_item',
                effect: 'read',
                definition: {
                  name: 'read_item',
                  description: 'Read one item.',
                  inputSchema: { type: 'object' },
                },
              },
            ],
          },
        },
      ],
    },
    connectors: { entries: [], versions: [] },
    lightApps: { entries: [], versions: [] },
  });
}

async function createNonInitialGenerationRoot(generation: number) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-whole-supply-gen-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);
  const adminId = allocateEntityId('usr');

  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  controlStoreFor(core.sqlite).write((tx) => {
    const createdAt = new Date(1734825600000);
    const created = applyControlBetterAuthInTx(
      tx,
      {
        kind: 'human-create',
        requireBootstrap: false,
        record: {
          id: adminId,
          displayName: 'Admin One',
          email: 'admin@example.test',
          emailVerified: true,
          image: null,
          createdAt,
          updatedAt: createdAt,
          kind: 'human',
          lastSeenAt: null,
          status: 'active',
          disabledAt: null,
        },
      },
      createdAt
    );
    if (!created.ok) throw new Error('Expected fixture human user creation to succeed.');
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  core.sqlite.close();

  const caller = {
    kind: 'user' as const,
    userId: adminId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Generation Two Garden',
  });
  const actor = seedRestoreActor(dataRoot, caller);

  // Advance active_db_generation cleanly through real backup + restore transitions (1 -> 2 -> ...).
  for (let currentGen = 1; currentGen < generation; currentGen += 1) {
    const backupId = allocateEntityId('wsbak');
    await captureWorkspaceBackupOffMain(dataRoot, {
      caller,
      workspaceId,
      backupId,
      purpose: 'backup',
      requestId: randomUUID(),
    });
    await archiveWorkspaceOffMain(dataRoot, {
      caller,
      workspaceId,
      requestId: randomUUID(),
      modelRole: null,
    });
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      workspaceId,
      backupId,
      caller,
      actor,
      recheck: async () => {},
    });
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      workspaceId,
      backupId,
      caller,
      actor,
      requestId: randomUUID(),
      confirmedChoice: cmp.canonicalChoice!,
      recheck: async () => {},
    });
    expect(restored.report.disposition).toBe('restored');
  }
  await shutdownAllCoreStorageClients({ drain: true });

  const wsDir = workspaceLiveDir(dataRoot, workspaceId);
  const targetGenPath = workspaceGenerationPath(wsDir, workspaceId, generation);
  const checkCoreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const regRow = createStagingReadTx(checkCoreDb).get<{
      readonly active_db_generation: number | null;
    }>('SELECT active_db_generation FROM workspace_registry WHERE workspace_id = ?', workspaceId);
    expect(regRow?.active_db_generation).toBe(generation);
  } finally {
    checkCoreDb.close();
  }
  expect(existsSync(targetGenPath)).toBe(true);

  return {
    dataRoot,
    adminId,
    workspaceId,
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    wsDbPath: targetGenPath,
  };
}

describe('whole-root Supply deactivation passes verified staged generations (c9ec83c0, A-FLT-71, 9003)', () => {
  it('deactivates Server and non-initial Workspace generation catalogs with verified deploymentId, exact generation, NULL decision_id, linked system Audit, and survives cold reopen', async () => {
    const now = '2026-12-28T13:40:00.000Z';
    const fx = await createNonInitialGenerationRoot(2);
    const { dataRoot, adminId, workspaceId, deploymentId, wsDbPath } = fx;

    const serverKey = {
      scopeKind: 'server' as const,
      ownerId: 'server',
      kind: 'supply.catalog' as const,
      instanceId: 'default',
    };
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: workspaceId,
      kind: 'supply.catalog' as const,
      instanceId: 'default',
    };

    // Seed published Server and Workspace gen-2 Supply catalogs with active targets and zero catalog.json.
    {
      const coreDb = new Database(coreDbPath(dataRoot));
      try {
        controlStoreFor(coreDb).write((tx) => {
          publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
            key: serverKey,
            expectedReadSet: {
              expectedRevision: null,
              targetGeneration: deploymentId,
              dependencies: [],
            },
            resolvedDependencies: [],
            document: buildEnabledMcpCatalog('server', now),
            proposer: { kind: 'user', id: adminId },
            reason: 'Seed Server Supply catalog',
            recordDecision: () => ({
              decisionId: allocateEntityId('pd'),
              auditEventId: allocateEntityId('aud'),
            }),
            publishedAt: now,
            targetGeneration: deploymentId,
            requestKey: randomUUID(),
            inputHash: sha256CanonicalJson({ scope: 'server', gen: deploymentId }),
          });
        });
      } finally {
        coreDb.close();
      }
      const wsDb = new Database(wsDbPath);
      try {
        controlStoreFor(wsDb).write((tx) => {
          publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
            key: wsKey,
            expectedReadSet: { expectedRevision: null, targetGeneration: '2', dependencies: [] },
            resolvedDependencies: [],
            document: buildEnabledMcpCatalog('workspace', now),
            proposer: { kind: 'user', id: adminId },
            reason: 'Seed Workspace gen-2 Supply catalog',
            recordDecision: () => ({
              decisionId: allocateEntityId('pd'),
              auditEventId: allocateEntityId('aud'),
            }),
            publishedAt: now,
            targetGeneration: '2',
            requestKey: randomUUID(),
            inputHash: sha256CanonicalJson({ scope: 'workspace', workspaceId, gen: 2 }),
          });
        });
      } finally {
        wsDb.close();
      }
    }

    const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-whole-supply-staging-'));
    roots.push(stagingRoot);
    cpSync(dataRoot, stagingRoot, { recursive: true });

    const report = await reconcileStagedRestoreEndings({
      stagingRoot,
      backupId: 'bak_supply_gen2_positive',
      backupCreatedAt: now,
      replacesSource: { mode: 'none', replacedPath: null, lockDistinctPath: null, notices: [] },
      now: new Date('2026-12-28T13:45:00.000Z'),
    });

    expect(report.counts.disabledSupplyTargets).toBe(4);
    expect(report.disabledSupplyTargets.filter((t) => t.scope === 'server')).toHaveLength(2);
    expect(
      report.disabledSupplyTargets.filter(
        (t) => t.scope === 'workspace' && t.workspaceId === workspaceId
      )
    ).toHaveLength(2);

    // Cold reopen (restart readback) verifies exact targetGeneration, NULL decision_id, linked system Audit, and disabled targets.
    const stagedCoreDb = new Database(coreDbPath(stagingRoot), { readonly: true });
    try {
      const coreReadTx = createStagingReadTx(stagedCoreDb);
      const serverHead = readConfigHeadInTx(
        toReadOnlyConfigSql(coreReadTx),
        supplyCatalogKindDescriptor,
        serverKey
      );
      expect(serverHead).not.toBeNull();
      expect(serverHead?.decisionId).toBeNull();
      expect(serverHead?.targetGeneration).toBe(deploymentId);
      const serverAudit = coreReadTx.get<{
        readonly action: string;
        readonly outcome: string;
        readonly permission_decision_id: string | null;
        readonly actor_json: string;
      }>(
        `SELECT action, outcome, permission_decision_id, actor_json
         FROM audit_events WHERE audit_event_id = ?`,
        serverHead!.auditEventId
      );
      expect(serverAudit).toEqual({
        action: 'backup.restore.supply-deactivate',
        outcome: 'succeeded',
        permission_decision_id: null,
        actor_json: JSON.stringify({
          kind: 'system',
          id: 'openkit-restore',
          responsibleUserId: null,
        }),
      });
      const serverCatalog = readSupplyCatalogDocumentInTx(coreReadTx, { kind: 'server' });
      for (const binding of serverCatalog.mcp.bindings) {
        expect(binding.enabled).toBe(false);
        expect(binding.personActions).toBeUndefined();
      }
    } finally {
      stagedCoreDb.close();
    }

    const stagedWsDbPath = workspaceGenerationPath(
      workspaceLiveDir(stagingRoot, workspaceId),
      workspaceId,
      2
    );
    const stagedWsDb = new Database(stagedWsDbPath, { readonly: true });
    try {
      const wsReadTx = createStagingReadTx(stagedWsDb);
      const wsHead = readConfigHeadInTx(
        toReadOnlyConfigSql(wsReadTx),
        supplyCatalogKindDescriptor,
        wsKey
      );
      expect(wsHead).not.toBeNull();
      expect(wsHead?.decisionId).toBeNull();
      expect(wsHead?.targetGeneration).toBe('2');
      const wsAudit = wsReadTx.get<{
        readonly action: string;
        readonly outcome: string;
        readonly permission_decision_id: string | null;
        readonly actor_json: string;
        readonly workspace_id: string | null;
      }>(
        `SELECT action, outcome, permission_decision_id, actor_json, workspace_id
         FROM audit_events WHERE audit_event_id = ?`,
        wsHead!.auditEventId
      );
      expect(wsAudit).toEqual({
        action: 'backup.restore.supply-deactivate',
        outcome: 'succeeded',
        permission_decision_id: null,
        actor_json: JSON.stringify({
          kind: 'system',
          id: 'openkit-restore',
          responsibleUserId: null,
        }),
        workspace_id: workspaceId,
      });
      const wsCatalog = readSupplyCatalogDocumentInTx(wsReadTx, {
        kind: 'workspace',
        workspaceId,
      });
      for (const binding of wsCatalog.mcp.bindings) {
        expect(binding.enabled).toBe(false);
        expect(binding.personActions).toBeUndefined();
      }
    } finally {
      stagedWsDb.close();
    }

    expect(existsSync(join(stagingRoot, 'server', 'catalog', 'catalog.json'))).toBe(false);
    expect(
      existsSync(join(workspaceLiveDir(stagingRoot, workspaceId), 'catalog', 'catalog.json'))
    ).toBe(false);
  });

  it('succeeds cleanly when Server and non-initial Workspace generation catalogs were never published and refuses missing staged layout.json before mutation', async () => {
    const now = '2026-12-28T13:42:00.000Z';
    const fx = await createNonInitialGenerationRoot(3);
    const { dataRoot, workspaceId } = fx;

    const absentStagingRoot = mkdtempSync(join(tmpdir(), 'openkit-whole-supply-absent-'));
    roots.push(absentStagingRoot);
    cpSync(dataRoot, absentStagingRoot, { recursive: true });

    const report = await reconcileStagedRestoreEndings({
      stagingRoot: absentStagingRoot,
      backupId: 'bak_supply_gen3_absent',
      backupCreatedAt: now,
      replacesSource: { mode: 'none', replacedPath: null, lockDistinctPath: null, notices: [] },
      now: new Date('2026-12-28T13:46:00.000Z'),
    });

    expect(report.counts.disabledSupplyTargets).toBe(0);
    expect(report.disabledSupplyTargets).toEqual([]);

    const stagedCoreDb = new Database(coreDbPath(absentStagingRoot), { readonly: true });
    try {
      const coreReadTx = createStagingReadTx(stagedCoreDb);
      const serverSupplyRevs = coreReadTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM config_revisions WHERE kind = 'supply.catalog'`
      );
      expect(serverSupplyRevs?.count).toBe(0);
      const serverDeactivateAudits = coreReadTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM audit_events WHERE action = 'backup.restore.supply-deactivate'`
      );
      expect(serverDeactivateAudits?.count).toBe(0);
    } finally {
      stagedCoreDb.close();
    }

    const stagedWsDb = new Database(
      workspaceGenerationPath(workspaceLiveDir(absentStagingRoot, workspaceId), workspaceId, 3),
      { readonly: true }
    );
    try {
      const wsReadTx = createStagingReadTx(stagedWsDb);
      const wsSupplyRevs = wsReadTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM config_revisions WHERE kind = 'supply.catalog'`
      );
      expect(wsSupplyRevs?.count).toBe(0);
      const wsDeactivateAudits = wsReadTx.get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM audit_events WHERE action = 'backup.restore.supply-deactivate'`
      );
      expect(wsDeactivateAudits?.count).toBe(0);
    } finally {
      stagedWsDb.close();
    }

    // Negative control: missing staged server/layout.json fails closed before any DB write.
    const missingLayoutRoot = mkdtempSync(join(tmpdir(), 'openkit-whole-supply-no-layout-'));
    roots.push(missingLayoutRoot);
    cpSync(dataRoot, missingLayoutRoot, { recursive: true });
    const countAudits = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return (
          createStagingReadTx(db).get<{ readonly count: number }>(
            'SELECT COUNT(*) AS count FROM audit_events'
          )?.count ?? 0
        );
      } finally {
        db.close();
      }
    };
    const coreAuditsBefore = countAudits(coreDbPath(missingLayoutRoot));
    const missingLayoutWsDbPath = workspaceGenerationPath(
      workspaceLiveDir(missingLayoutRoot, workspaceId),
      workspaceId,
      3
    );
    const wsAuditsBefore = countAudits(missingLayoutWsDbPath);
    rmSync(join(missingLayoutRoot, 'server', 'layout.json'), { force: true });
    await expect(
      reconcileStagedRestoreEndings({
        stagingRoot: missingLayoutRoot,
        backupId: 'bak_supply_missing_layout',
        backupCreatedAt: now,
        replacesSource: { mode: 'none', replacedPath: null, lockDistinctPath: null, notices: [] },
        now: new Date('2026-12-28T13:47:00.000Z'),
      })
    ).rejects.toThrow(/layout|ENOENT/i);
    expect(countAudits(coreDbPath(missingLayoutRoot))).toBe(coreAuditsBefore);
    expect(countAudits(missingLayoutWsDbPath)).toBe(wsAuditsBefore);
    const refusedCoreDb = new Database(coreDbPath(missingLayoutRoot), { readonly: true });
    try {
      const refusedRevs = createStagingReadTx(refusedCoreDb).get<{ readonly count: number }>(
        `SELECT COUNT(*) AS count FROM config_revisions WHERE kind = 'supply.catalog'`
      );
      expect(refusedRevs?.count).toBe(0);
    } finally {
      refusedCoreDb.close();
    }
  });
});
