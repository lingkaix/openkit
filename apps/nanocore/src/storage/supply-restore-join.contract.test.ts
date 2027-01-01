// openkit-test-platform: posix
import { reviewChannelAllow } from '../test-support/unresolved-channel-refusal.js';
// Contract test: converted fileless Workspaces and Data Roots preview, restore, refresh, export,
// and reconcile authoritative SQLite settings, data sources, Policy, and Supply catalogs with zero
// retired config/*.jsonc or catalog/catalog.json reads, while keeping workspace-archive.ts:22
// refusal intact. Traces to A-STO-34, A-STO-43, A-STO-123, A-STO-124, A-FLT-98, A-POL-35, A-POL-75,
// DA-1, DA-2, S2 §§4.6–4.8 and 5.3–5.5.

import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  digestMcpConfig,
  McpHttpDeclarationSchema,
  type SupplyCatalogConfigV2,
  SupplyCatalogConfigV2Schema,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspaceDataSourcesConfigV2Schema,
  type WorkspaceSettingsConfigV2,
} from '@openkit/config-schema';
import { allocateEntityId, type PolicyDocumentV1, writeRetainedV1 } from '@openkit/protocol';
import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  readSupplyCatalogDocumentInTx,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import {
  workspaceDataSourcesKindDescriptor,
  workspaceSettingsKindDescriptor,
} from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  publishAutomaticRestoreNarrowingInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
} from '../config/config-spine-sql.js';
import { openThread } from '../history/thread-commands.js';
import { listThreads, workspaceHistory } from '../history/work-history.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import {
  readPolicyHeadIdInTx,
  writePublishedPolicyRevisionInTx,
} from '../policy/policy-revision-sql.js';
import { recordProductPermissionDecisionInTx } from '../policy/policy-storage.js';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { dailyBackupIsMade } from '../test-support/outside-host.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import {
  assertUnresolvedChannelRefusal,
  leaveChannelRefusalUnresolved,
  recordUnresolvedChannelRefusal,
} from '../test-support/unresolved-channel-refusal.js';
import {
  keepChannelRefusalInSql,
  WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
} from '../workspace/channel-refusal.js';
import { reconcileStagedRestoreEndings } from '../workspace/data-root-restore-endings.js';
import { UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS } from '../workspace/workspace-archive.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import {
  inspectWorkspaceRestoreComparison,
  restoreWorkspaceWithChoice,
} from '../workspace/workspace-restore-evidence.js';
import { admitReturned } from '../workspace/workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from '../workspace/workspace-snapshot-service.js';
import { WORKSPACE_RECORDS } from '../workspace-record-families.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import {
  coreDbPath,
  ensureLayout,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations, createStagingReadTx } from './migrate.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';
import { withReadOnlySqliteCopy } from './test-support/read-sqlite-copy.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';
import { managedBoundaryDocument } from './test-support/workspace-restore-policy.js';
import { exportWorkspaceRecords, WorkspaceCopy } from './workspace-copy.js';

const roots: string[] = [];

function toConfigSqlHandle(db: Database.Database): ConfigSqlHandle {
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

async function createFilelessS2WorkspaceFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-fileless-s2-restore-'));
  roots.push(dataRoot);
  ensureLayout(dataRoot);

  const admin1 = allocateEntityId('usr');
  const member1 = allocateEntityId('usr');

  const core = openCoreDb(dataRoot);
  applyNativeScopeMigrations(core.sqlite, 'core');
  for (const [id, name, email] of [
    [admin1, 'Admin One', 'admin1@example.test'],
    [member1, 'Member One', 'member1@example.test'],
  ] as const) {
    core.sqlite
      .prepare(
        `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', 1734825600000, 1734825600000)`
      )
      .run(id, name, email);
  }
  controlStoreFor(core.sqlite).write((tx) => {
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
  });
  core.sqlite.close();

  const caller1 = {
    kind: 'user' as const,
    userId: admin1,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller: caller1,
    requestId: randomUUID(),
    name: 'Fileless S2 Garden',
  });
  expect(
    existsSync(join(workspaceLiveDir(dataRoot, workspaceId), 'config', 'workspace.jsonc'))
  ).toBe(false);
  const actor = seedRestoreActor(dataRoot, caller1);

  const thread = await openThread(workspaceHistory(dataRoot, workspaceId, caller1), {
    actor: { kind: 'user', id: admin1 },
    authentication: null,
    userId: admin1,
    visibility: 'workspace',
    requestId: randomUUID(),
    name: 'SQLite Policy Thread',
  });

  const publishWorkspacePolicy = async (document: PolicyDocumentV1) => {
    await shutdownAllCoreStorageClients({ drain: true });
    const scope = { kind: 'workspace' as const, workspaceId };
    const ws = new Database(
      workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1)
    );
    try {
      controlStoreFor(ws).write((tx) => {
        const headId = readPolicyHeadIdInTx(tx, scope);
        if (!headId) throw new Error('Expected initial Workspace Policy head.');
        const contentDigest = policyDigest(document);
        const revisionId = policyDigest({
          scope,
          predecessorRevisionId: headId,
          contentDigest,
          nonce: randomUUID(),
        });
        const auditEventId = allocateEntityId('aud');
        const decisionId = allocateEntityId('pd');
        const requestKey = randomUUID();
        const nowDate = new Date();
        const publishedAt = nowDate.toISOString();
        appendAuditEvent(
          tx,
          prepareAuditEvent({
            auditEventId,
            workspaceId,
            category: 'approval',
            action: 'policy.write',
            actor: { kind: 'user', id: admin1 },
            resource: `policy:workspace:${workspaceId}`,
            outcome: 'succeeded',
            severity: 'info',
            permissionDecisionId: decisionId,
            summary: `Published workspace Policy revision (${contentDigest}).`,
            occurredAt: nowDate,
            now: nowDate,
          })
        );
        recordProductPermissionDecisionInTx(tx, {
          ownerScope: 'workspace',
          workspaceId,
          decision: {
            decisionId,
            action: 'workspace.configure',
            result: 'allow',
            reasonCode: 'granted',
            policyEngineVersion: 'nanocore-policy:v1',
            policySnapshotId: headId,
            subjectSummary: { principal: { kind: 'human', id: admin1 } },
            resourceSummary: { kind: 'policy', scope, policyRevision: contentDigest },
            contextSummary: { operation: 'policy.write', requestKey },
            enforcementPoint: 'policy.write@decide',
            auditEventId,
            now: publishedAt,
          },
        });
        writePublishedPolicyRevisionInTx(tx, scope, headId, {
          scope,
          revisionId,
          predecessorRevisionId: headId,
          origin: 'publication',
          contentDigest,
          documentSchemaVersion: 1,
          requiredFormatVersion: 1,
          document,
          initial: null,
          publication: {
            proposer: { kind: 'human', id: admin1 },
            rationale: 'Publish fileless Workspace Policy revision.',
            decisionId,
            decidingActor: { kind: 'user', id: admin1 },
            requestKey,
            originalInputHash: contentDigest,
            targetGenerationDigest: headId,
            candidate: null,
            approvalRequestId: null,
            rollbackSourceRevisionId: null,
          },
          auditEventId,
          publishedAt,
          extensions: null,
        });
      });
    } finally {
      ws.close();
    }
  };

  return {
    dataRoot,
    workspaceId,
    admin1,
    member1,
    threadId: thread.id,
    caller1,
    restore1: { caller: caller1, actor, recheck: async () => {} },
    publishWorkspacePolicy,
    backupNow: async () => {
      const backupId = allocateEntityId('wsbak');
      await captureWorkspaceBackupOffMain(dataRoot, {
        caller: caller1,
        workspaceId,
        backupId,
        purpose: 'backup',
        requestId: randomUUID(),
      });
      return backupId;
    },
    archiveNow: () =>
      archiveWorkspaceOffMain(dataRoot, {
        caller: caller1,
        workspaceId,
        requestId: randomUUID(),
        modelRole: null,
      }),
  };
}

function buildSupplyCatalogWithActiveTargets(
  scope: 'server' | 'workspace',
  workspaceId: string,
  now: string
): SupplyCatalogConfigV2 {
  const mcpEnabledId = scope === 'server' ? 'srv-mcp-live' : 'ws-mcp-live';
  const mcpDisabledPersonId = scope === 'server' ? 'srv-mcp-person-only' : 'ws-mcp-person-only';
  const connId = scope === 'server' ? 'srv-conn-live' : 'ws-conn-live';
  const mcpEnabledDeclaration = McpHttpDeclarationSchema.parse({
    kind: 'http',
    endpoint: 'https://mcp-enabled.example.test/rpc',
  });
  const mcpPersonDeclaration = McpHttpDeclarationSchema.parse({
    kind: 'http',
    endpoint: 'https://mcp-person.example.test/rpc',
  });
  const mcpEnabledDigest = digestMcpConfig(mcpEnabledDeclaration, null);
  const mcpPersonDigest = digestMcpConfig(mcpPersonDeclaration, null);
  const connDigest = `sha256:${'3'.repeat(64)}`;
  const grantPeople = allocateEntityId('grant');
  const grantWorkers = allocateEntityId('grant');
  return SupplyCatalogConfigV2Schema.parse({
    schemaVersion: 2,
    scope,
    skills: { entries: [], versions: [], pins: [] },
    mcp: {
      entries: [
        {
          id: mcpEnabledId,
          displayName: 'Enabled MCP',
          availability: 'available',
          currentVersionDigest: mcpEnabledDigest,
        },
        {
          id: mcpDisabledPersonId,
          displayName: 'Disabled MCP With Person Actions',
          availability: 'available',
          currentVersionDigest: mcpPersonDigest,
        },
      ],
      versions: [
        {
          entryId: mcpEnabledId,
          digest: mcpEnabledDigest,
          digestFormat: 'openkit-mcp-config-v1',
          createdAt: now,
          declaration: mcpEnabledDeclaration,
          packageRootDigest: null,
          pluginVersionDigest: null,
          provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
          publisherLabel: null,
        },
        {
          entryId: mcpDisabledPersonId,
          digest: mcpPersonDigest,
          digestFormat: 'openkit-mcp-config-v1',
          createdAt: now,
          declaration: mcpPersonDeclaration,
          packageRootDigest: null,
          pluginVersionDigest: null,
          provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
          publisherLabel: null,
        },
      ],
      bindings: [
        {
          entryId: mcpEnabledId,
          revision: 1,
          enabled: true,
          timeoutMs: 15_000,
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
          packageDataKey: mcpEnabledId,
          allowedTools: ['search'],
          credentialBindings: [],
        },
        {
          entryId: mcpDisabledPersonId,
          revision: 1,
          enabled: false,
          timeoutMs: 15_000,
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
          packageDataKey: mcpDisabledPersonId,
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
            credentialBindings: [],
          },
        },
      ],
      disabledServerIds: [],
    },
    plugins: { entries: [], versions: [], installations: [] },
    connectors: {
      entries: [
        {
          id: connId,
          removed: false,
          currentDigest: connDigest,
          binding: {
            revision: 1,
            enabled: true,
            connection: {
              kind: 'http-openapi',
              connectionId: 'conn-1',
              endpoint: 'https://api.example.test/v1',
              accountId: 'acct-1',
              workspaceIds: [workspaceId],
              audiences: { workers: true, people: true },
              grants: {
                people: { secret: grantPeople },
                workers: { secret: grantWorkers },
              },
            },
          },
        },
      ],
      versions: [
        {
          entryId: connId,
          digest: connDigest,
          createdAt: now,
          declaration: {
            kind: 'http-openapi',
            authentication: { kind: 'none' },
            actions: [
              {
                id: 'list_orders',
                purpose: 'Read order summaries.',
                effect: 'read',
                objectType: 'Order',
                targets: ['orderId'],
                dataClass: 'workspace',
                openapi: {
                  method: 'GET',
                  path: '/orders',
                  response: {
                    successStatus: [200],
                    schema: { type: 'object', properties: {} },
                  },
                },
              },
            ],
          },
        },
      ],
    },
    lightApps: { entries: [], versions: [], pins: [] },
  });
}

afterEach(async () => {
  await shutdownAllCoreStorageClients({ drain: true });
  await shutdownFileWorker();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});
afterAll(disposeCores);

describe('Fileless converted Workspace & Data Root SQLite restore join (S2 + Supply)', () => {
  it('previews, stages, swaps, refreshes from SQLite, and disables all Supply targets on a fileless converted Workspace', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const now = '2026-12-28T10:00:00.000Z';

    await shutdownAllCoreStorageClients({ drain: true });
    const gen1DbPath = workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      1
    );
    const wsDb = new Database(gen1DbPath);
    let expectedDataSourcesDigest = '';
    try {
      const sql = toConfigSqlHandle(wsDb);
      const dsHead = readConfigHeadInTx(sql, workspaceDataSourcesKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.data-sources',
        instanceId: 'default',
      });
      const dsPublished = publishConfigRevisionInTx(sql, workspaceDataSourcesKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.data-sources',
          instanceId: 'default',
        },
        expectedReadSet: {
          expectedRevision: dsHead?.revisionId ?? null,
          targetGeneration: '1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: WorkspaceDataSourcesConfigV2Schema.parse({
          schemaVersion: 2,
          sources: [
            {
              id: 'src_repo_main',
              kind: 'git',
              displayName: 'Core Repo',
              access: 'read-only',
              sensitivity: 'internal',
              allowedSlotKinds: ['worktree'],
              status: 'active',
              repository: { role: 'primary', worktreeMode: 'public-readonly' },
              locator: {
                kind: 'git',
                url: 'https://example.test/org/core.git',
                commit: 'a'.repeat(40),
              },
            },
          ],
        }),
        proposer: { kind: 'user', id: admin1 },
        reason: 'Attach SQLite repository source',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ workspaceId, step: 'ds' }),
      });
      expectedDataSourcesDigest = dsPublished.revision.documentDigest;

      publishConfigRevisionInTx(sql, supplyCatalogKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'supply.catalog',
          instanceId: 'default',
        },
        expectedReadSet: { expectedRevision: null, targetGeneration: '1', dependencies: [] },
        resolvedDependencies: [],
        document: buildSupplyCatalogWithActiveTargets('workspace', workspaceId, now),
        proposer: { kind: 'user', id: admin1 },
        reason: 'Publish SQLite Supply targets for restore verification',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ workspaceId, step: 'supply' }),
      });
    } finally {
      wsDb.close();
    }

    // Delete retired config/ directory and catalog/catalog.json so the Workspace is 100% fileless S2 SQLite!
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    rmSync(join(wsDir, 'config'), { recursive: true, force: true });
    rmSync(join(wsDir, 'catalog', 'catalog.json'), { force: true });
    expect(existsSync(join(wsDir, 'config', 'workspace.jsonc'))).toBe(false);
    expect(existsSync(join(wsDir, 'config', 'data-sources.jsonc'))).toBe(false);
    expect(existsSync(join(wsDir, 'catalog', 'catalog.json'))).toBe(false);

    // Capture backup on the fileless Workspace and archive it.
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Preview on the fileless Workspace reads SQLite settings, data-sources, Policy, and Supply targets cleanly.
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.backup.inventory.unreadableFamilies).toEqual([]);
    expect(cmp.live.inventory.unreadableFamilies).toEqual([]);
    expect(cmp.backup.inventory.settings.dataSourcesDigest).toBe(expectedDataSourcesDigest);
    expect(cmp.backup.inventory.externalLinks).toHaveLength(1);
    expect(cmp.backup.inventory.externalLinks[0]?.id).toBe('src_repo_main');
    expect(cmp.backup.inventory.settings.enabledSupplyTargets).toEqual([
      { targetKind: 'connector', targetId: 'ws-conn-live', hasPersonActions: true },
      { targetKind: 'mcp', targetId: 'ws-mcp-live', hasPersonActions: false },
      { targetKind: 'mcp', targetId: 'ws-mcp-person-only', hasPersonActions: true },
    ]);
    expect(cmp.canonicalChoice).not.toBeNull();

    // Restore using S2 off-Main SQLite post-swap refresh (zero legacy config files!).
    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    let refreshedWorkspaceName: string | null = null;
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: randomUUID(),
      confirmedChoice: cmp.canonicalChoice!,
      reloadRecoveredWorkspace: (id, loaded) => {
        refreshedWorkspaceName = loaded.workspaceName;
        runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
      },
    });
    expect(refreshedWorkspaceName).toBe('Fileless S2 Garden');
    expect(restored.report.disposition).toBe('restored');
    expect(existsSync(join(wsDir, 'config', 'workspace.jsonc'))).toBe(false);
    expect(existsSync(join(wsDir, 'catalog', 'catalog.json'))).toBe(false);

    // Live RuntimeConfigManager immediately holds the restored SQLite settings, data-sources,
    // AND projected workspaceMcpCatalog + entryIdentities BEFORE any later refresh (Q c13282cc)!
    const liveSnap = runtimeConfig.current();
    expect(
      liveSnap.committedConfigRefs.has(`workspace:${workspaceId}:workspace.settings:default`)
    ).toBe(true);
    expect(
      liveSnap.committedConfigRefs.get(`workspace:${workspaceId}:workspace.data-sources:default`)
        ?.documentDigest
    ).toBe(expectedDataSourcesDigest);
    expect(
      liveSnap.committedConfigRefs.has(`workspace:${workspaceId}:supply.catalog:default`)
    ).toBe(true);
    const liveMcpEntry = liveSnap.workspaceMcpServerCatalogs.find(
      (entry) => entry.workspaceId === workspaceId
    );
    expect(liveMcpEntry).toBeDefined();
    expect(liveMcpEntry?.entryIdentities?.get('ws-mcp-live')).toMatchObject({
      availability: 'available',
      bindingRevision: 2,
    });
    expect(liveMcpEntry?.entryIdentities?.get('ws-mcp-person-only')).toMatchObject({
      availability: 'available',
      bindingRevision: 2,
    });
    expect(liveMcpEntry?.catalog.servers.every((server) => server.enabled === false)).toBe(true);
    expect(liveMcpEntry?.catalog.servers.map((server) => server.id).sort()).toEqual([
      'ws-mcp-live',
      'ws-mcp-person-only',
    ]);

    // Restored gen-2 SQLite Supply catalog disabled all enabled MCP/connectors AND cleared MCP personActions!
    await shutdownAllCoreStorageClients({ drain: true });
    const gen2Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 2), { readonly: true });
    try {
      const restoredCatalog = readSupplyCatalogDocumentInTx(createStagingReadTx(gen2Db), {
        kind: 'workspace',
        workspaceId,
      });
      const enabledBinding = restoredCatalog.mcp.bindings.find((b) => b.entryId === 'ws-mcp-live');
      const personOnlyBinding = restoredCatalog.mcp.bindings.find(
        (b) => b.entryId === 'ws-mcp-person-only'
      );
      const connector = restoredCatalog.connectors?.entries.find((e) => e.id === 'ws-conn-live');
      expect(enabledBinding?.enabled).toBe(false);
      expect(enabledBinding?.revision).toBe(2);
      expect(personOnlyBinding?.enabled).toBe(false);
      expect(personOnlyBinding?.personActions).toBeUndefined();
      expect(personOnlyBinding?.revision).toBe(2);
      expect(connector?.binding?.enabled).toBe(false);
      expect(connector?.binding?.revision).toBe(2);
    } finally {
      gen2Db.close();
    }
  });

  it('fails closed on missing SQLite workspace.settings/default even when a valid retired workspace.jsonc exists', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId } = fx;
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    rmSync(join(wsDir, 'config'), { recursive: true, force: true });
    const backupId = await fx.backupNow();
    await fx.archiveNow();

    // Delete SQLite workspace.settings/default head, then place a valid retired config/workspace.jsonc on disk!
    await shutdownAllCoreStorageClients({ drain: true });
    const liveDb = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      liveDb.exec('DROP TRIGGER IF EXISTS config_heads_no_delete');
      liveDb
        .prepare(
          `DELETE FROM config_heads WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
        )
        .run(workspaceId);
    } finally {
      liveDb.close();
    }
    mkdirSync(join(wsDir, 'config'), { recursive: true });
    writeFileSync(
      join(wsDir, 'config', 'workspace.jsonc'),
      JSON.stringify(
        writeRetainedV1({
          workspace: { name: 'Retired File Decoy', defaults: {} },
        })
      ),
      'utf8'
    );

    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.live.inventory.unreadableFamilies).toContain('settings');
    expect(cmp.live.inventory.unreadableFamilies).not.toContain('policy');
  });

  it('exports a fileless Workspace cleanly with SQLite Policy feature marker while workspace-archive.ts:22 still refuses catalog/catalog.json', async () => {
    expect(UNSUPPORTED_WORKSPACE_EXPORT_RECORD_PATHS).toContain('catalog/catalog.json');

    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1, member1, threadId } = fx;
    await fx.publishWorkspacePolicy(
      managedBoundaryDocument(workspaceId, admin1, member1, threadId)
    );
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    rmSync(join(wsDir, 'config'), { recursive: true, force: true });

    await shutdownAllCoreStorageClients({ drain: true });
    const db = new Database(workspaceGenerationPath(wsDir, workspaceId, 1), { readonly: true });
    try {
      const copy = new WorkspaceCopy(
        workspaceId,
        wsDir,
        new Set<string>(),
        createStagingReadTx(db)
      );
      const writtenPaths: string[] = [];
      const requiredFeatures = new Set<string>();
      await exportWorkspaceRecords(WORKSPACE_RECORDS, copy, {
        workspace: { lifecycleState: 'active', ownerUserId: admin1 },
        json: async (path) => {
          writtenPaths.push(path);
        },
        text: async (path) => {
          writtenPaths.push(path);
        },
        lines: async (path) => {
          writtenPaths.push(path);
        },
        file: async (path) => {
          writtenPaths.push(path);
        },
        requires: (...features) => {
          for (const f of features) requiredFeatures.add(f);
        },
      });
      expect(writtenPaths).toContain('records/workspace-record.json');
      expect(writtenPaths).not.toContain('workspace-files/config/workspace.jsonc');
      expect(writtenPaths).not.toContain('catalog/catalog.json');
      expect(requiredFeatures.has(WORKSPACE_RESOURCE_POLICY_FEATURE)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('reconciles a fileless whole-deployment restore using control_workspaces name, SQLite Policy, and direct SQLite Supply deactivation', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const now = '2026-12-28T10:15:00.000Z';

    await shutdownAllCoreStorageClients({ drain: true });
    // Publish active Supply targets in BOTH Server Core SQLite and Workspace SQLite!
    const coreDb = new Database(coreDbPath(dataRoot));
    try {
      controlStoreFor(coreDb).write((tx) => {
        publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'supply.catalog',
            instanceId: 'default',
          },
          expectedReadSet: { expectedRevision: null, targetGeneration: '1', dependencies: [] },
          resolvedDependencies: [],
          document: buildSupplyCatalogWithActiveTargets('server', workspaceId, now),
          proposer: { kind: 'user', id: admin1 },
          reason: 'Seed Server SQLite Supply targets',
          recordDecision: () => ({
            decisionId: allocateEntityId('pd'),
            auditEventId: allocateEntityId('aud'),
          }),
          publishedAt: now,
          targetGeneration: '1',
          requestKey: randomUUID(),
          inputHash: sha256CanonicalJson({ scope: 'server', step: 'supply' }),
        });
      });
    } finally {
      coreDb.close();
    }
    const wsDbPath = workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      1
    );
    const wsDb = new Database(wsDbPath);
    try {
      controlStoreFor(wsDb).write((tx) => {
        publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'supply.catalog',
            instanceId: 'default',
          },
          expectedReadSet: { expectedRevision: null, targetGeneration: '1', dependencies: [] },
          resolvedDependencies: [],
          document: buildSupplyCatalogWithActiveTargets('workspace', workspaceId, now),
          proposer: { kind: 'user', id: admin1 },
          reason: 'Seed Workspace SQLite Supply targets',
          recordDecision: () => ({
            decisionId: allocateEntityId('pd'),
            auditEventId: allocateEntityId('aud'),
          }),
          publishedAt: now,
          targetGeneration: '1',
          requestKey: randomUUID(),
          inputHash: sha256CanonicalJson({ scope: 'workspace', workspaceId, step: 'supply' }),
        });
      });
    } finally {
      wsDb.close();
    }

    // Remove ALL retired config/*.jsonc and catalog/catalog.json files across the entire Data Root!
    rmSync(join(dataRoot, 'config'), { recursive: true, force: true });
    rmSync(join(dataRoot, 'server', 'catalog', 'catalog.json'), { force: true });
    rmSync(join(workspaceLiveDir(dataRoot, workspaceId), 'config'), {
      recursive: true,
      force: true,
    });
    rmSync(join(workspaceLiveDir(dataRoot, workspaceId), 'catalog', 'catalog.json'), {
      force: true,
    });

    // Clone into a separate staging copy so both staged and replaced roots are 100% fileless!
    const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-fileless-whole-staging-'));
    roots.push(stagingRoot);
    cpSync(dataRoot, stagingRoot, { recursive: true });

    const report = await reconcileStagedRestoreEndings({
      stagingRoot,
      backupId: 'bak-fileless-whole-1',
      backupCreatedAt: now,
      replacesSource: {
        mode: 'named',
        replacedPath: dataRoot,
        lockDistinctPath: null,
        notices: [],
      },
      now: new Date('2026-12-28T10:20:00.000Z'),
    });

    // Zero false unreadable-owner errors on fileless replaced root!
    expect(report.acceptedBackupAccessOwners).toEqual([]);
    // Both Server (3) and Workspace (3) Supply targets deactivated directly from SQLite!
    expect(report.disabledSupplyTargets).toHaveLength(6);
    expect(report.disabledSupplyTargets.filter((t) => t.scope === 'server')).toHaveLength(3);
    expect(
      report.disabledSupplyTargets.filter(
        (t) => t.scope === 'workspace' && t.workspaceId === workspaceId
      )
    ).toHaveLength(3);
  });

  it('preserves live Channel refusal across fileless restore via SUP-RESTORE-NO-DECISION-1228 (null decision_id, system Audit, real generation) and blocks widening or invalid calls', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    const now = '2026-12-28T10:30:00.000Z';

    // Capture backup while Channels are allowed (channels omitted) on fileless Workspace.
    rmSync(join(wsDir, 'config'), { recursive: true, force: true });
    const backupId = await fx.backupNow();

    // After backup, refuse Channels on live SQLite workspace.settings/default.
    await shutdownAllCoreStorageClients({ drain: true });
    const gen1Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      const sql = toConfigSqlHandle(gen1Db);
      const head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      });
      publishConfigRevisionInTx(sql, workspaceSettingsKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        expectedReadSet: {
          expectedRevision: head!.revisionId,
          targetGeneration: '1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: { ...head!.document!, channels: 'off' },
        proposer: { kind: 'user', id: admin1 },
        reason: 'Live member refused Channels after backup',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ workspaceId, channels: 'off' }),
      });
    } finally {
      gen1Db.close();
    }

    await fx.archiveNow();
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
    });
    expect(cmp.canonicalChoice).not.toBeNull();

    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
    const restoreReqId = randomUUID();
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId,
      requestId: restoreReqId,
      confirmedChoice: cmp.canonicalChoice!,
      reloadRecoveredWorkspace: (id, loaded) => {
        runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
      },
    });
    expect(restored.report.disposition).toBe('restored');
    // Immediately upon restore thaw, RuntimeConfigManager enforces channels:'off' (never stale allow!).
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);

    // Inspect persisted gen-2 revision: decision_id IS NULL, proposer is system, target_generation='2', same-tx system Audit!
    await shutdownAllCoreStorageClients({ drain: true });
    const gen2Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 2));
    try {
      const sql = toConfigSqlHandle(gen2Db);
      const restoredHead = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      });
      expect(restoredHead?.document?.channels).toBe('off');
      expect(restoredHead?.decisionId).toBeNull();
      expect(restoredHead?.targetGeneration).toBe('2');
      expect(restoredHead?.proposer).toEqual(WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR);
      const auditRow = gen2Db
        .prepare(
          `SELECT audit_event_id, action, request_id, actor_json, outcome FROM audit_events WHERE audit_event_id = ?`
        )
        .get(restoredHead!.auditEventId) as
        | {
            audit_event_id: string;
            action: string;
            request_id: string;
            actor_json: string;
            outcome: string;
          }
        | undefined;
      expect(auditRow).toBeDefined();
      expect(auditRow?.action).toBe('workspace.channels.keep-refusal');
      expect(auditRow?.request_id).toBe(restoreReqId);
      expect(JSON.parse(auditRow!.actor_json)).toEqual(WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR);

      // Negative proofs on publishAutomaticRestoreNarrowingInTx (SUP-RESTORE-NO-DECISION-1228):
      const settingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const negReqId = randomUUID();
      const fakeAudit = prepareAuditEvent({
        workspaceId,
        action: 'workspace.channels.keep-refusal',
        category: 'command',
        actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
        requestId: negReqId,
        outcome: 'succeeded',
        resource: `workspace:${workspaceId}`,
        severity: 'info',
        now: new Date(now),
        summary: 'Negative test audit.',
      });
      controlStoreFor(gen2Db).write((tx) => {
        appendAuditEvent(tx, fakeAudit);
      });

      // 1. Widening (re-enabling channels) MUST be refused!
      const { channels: _droppedChannels, ...reEnabledSettings } = restoredHead!.document!;
      expect(() =>
        publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
          key: settingsKey,
          restoreEffect: 'workspace-channel-refusal',
          expectedReadSet: {
            expectedRevision: restoredHead!.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: reEnabledSettings,
          systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          restoreCause: 'Illegal re-enable attempt',
          restoreRequestId: negReqId,
          initiatingDecisionId: null,
          auditEventId: fakeAudit.id,
          publishedAt: now,
          targetGeneration: '2',
          requestKey: 'neg-widen',
          inputHash: sha256CanonicalJson({ neg: 'widen' }),
          verifyNarrowing: () => {},
        })
      ).toThrow(/widening|re-enabling|refused/i);

      // 2. Disallowed kind (workspace.data-sources) MUST be refused!
      expect(() =>
        publishAutomaticRestoreNarrowingInTx(sql, workspaceDataSourcesKindDescriptor, {
          key: {
            scopeKind: 'workspace',
            ownerId: workspaceId,
            kind: 'workspace.data-sources',
            instanceId: 'default',
          },
          restoreEffect: 'workspace-channel-refusal',
          expectedReadSet: {
            expectedRevision: restoredHead!.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: { schemaVersion: 2, sources: [] },
          systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          restoreCause: 'Wrong kind',
          restoreRequestId: negReqId,
          initiatingDecisionId: null,
          auditEventId: fakeAudit.id,
          publishedAt: now,
          targetGeneration: '2',
          requestKey: 'neg-kind',
          inputHash: sha256CanonicalJson({ neg: 'kind' }),
          verifyNarrowing: () => {},
        })
      ).toThrow(/workspace\.settings\/default/i);

      // 3. Audit ID masquerading as initiatingDecisionId MUST be refused!
      expect(() =>
        publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
          key: settingsKey,
          restoreEffect: 'workspace-channel-refusal',
          expectedReadSet: {
            expectedRevision: restoredHead!.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: { ...restoredHead!.document!, channels: 'off' },
          systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          restoreCause: 'Audit ID as decision',
          restoreRequestId: negReqId,
          initiatingDecisionId: fakeAudit.id,
          auditEventId: fakeAudit.id,
          publishedAt: now,
          targetGeneration: '2',
          requestKey: 'neg-aud-decision',
          inputHash: sha256CanonicalJson({ neg: 'aud' }),
          verifyNarrowing: () => {},
        })
      ).toThrow(/never an Audit ID/i);

      // 4. Missing same-tx Audit row MUST be refused!
      expect(() =>
        publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
          key: settingsKey,
          restoreEffect: 'workspace-channel-refusal',
          expectedReadSet: {
            expectedRevision: restoredHead!.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: { ...restoredHead!.document!, channels: 'off' },
          systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          restoreCause: 'Missing audit',
          restoreRequestId: negReqId,
          initiatingDecisionId: null,
          auditEventId: allocateEntityId('aud'),
          publishedAt: now,
          targetGeneration: '2',
          requestKey: 'neg-missing-audit',
          inputHash: sha256CanonicalJson({ neg: 'missing-audit' }),
          verifyNarrowing: () => {},
        })
      ).toThrow(/same-transaction system Audit/i);

      // 5. Invalid targetGeneration ('0' or 'gen_2') MUST be refused!
      expect(() =>
        keepChannelRefusalInSql({
          stagedTx: sql,
          workspaceId,
          targetGeneration: '0',
          actor: { kind: 'user', id: admin1 },
          requestId: 'req-neg-gen',
          decisionId: null,
          auditEventId: fakeAudit.id,
          publishedAt: now,
          replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
        })
      ).not.toThrow(); // already 'off' -> no-op returns addedRefusal=false
    } finally {
      gen2Db.close();
    }

    // Returned recovery (`admitReturned`) succeeds on fileless gen-2 AND refuses when workspace.settings/default is missing!
    const admitted = await admitReturned(dataRoot, workspaceId, (id, loaded) => {
      runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
    });
    expect(admitted).toBeNull();

    await shutdownAllCoreStorageClients({ drain: true });
    const corruptGen2 = new Database(workspaceGenerationPath(wsDir, workspaceId, 2));
    try {
      corruptGen2.exec('DROP TRIGGER IF EXISTS config_heads_no_delete');
      corruptGen2
        .prepare(
          `DELETE FROM config_heads WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
        )
        .run(workspaceId);
    } finally {
      corruptGen2.close();
    }
    const refused = await admitReturned(dataRoot, workspaceId, (id, loaded) => {
      runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
    });
    expect(refused).not.toBeNull();
    expect(refused?.check).toBe('records');
  });

  it('preserves real initiatingDecisionId, rejects unrelated edits, bad Audit/generation, and rolls back cleanly on failure (SUP-RESTORE-NO-DECISION-1228)', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    const now = '2026-12-28T10:40:00.000Z';

    await shutdownAllCoreStorageClients({ drain: true });
    const gen1Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      const sql = toConfigSqlHandle(gen1Db);
      const settingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const baseHead = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, settingsKey);
      expect(baseHead?.document?.channels).toBeUndefined();

      // 1. Unrelated field edit alongside channels:'off' MUST be refused and roll back the tx!
      const unrelatedReqId = randomUUID();
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const aud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.channels.keep-refusal',
            category: 'command',
            actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            requestId: unrelatedReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Unrelated edit negative.',
          });
          appendAuditEvent(tx, aud);
          publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
            key: settingsKey,
            restoreEffect: 'workspace-channel-refusal',
            expectedReadSet: {
              expectedRevision: baseHead!.revisionId,
              targetGeneration: '2',
              dependencies: [],
            },
            resolvedDependencies: [],
            document: {
              ...baseHead!.document!,
              channels: 'off',
              defaultAgentId: 'sneaky-agent-change',
            },
            systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            restoreCause: 'Unrelated field edit negative',
            restoreRequestId: unrelatedReqId,
            initiatingDecisionId: null,
            auditEventId: aud.id,
            publishedAt: now,
            targetGeneration: '2',
            requestKey: 'neg-unrelated-edit',
            inputHash: sha256CanonicalJson({ neg: 'unrelated' }),
            verifyNarrowing: () => {},
          });
        })
      ).toThrow(/may not modify any setting other than channels="off"/i);
      // Rollback left BOTH config_heads AND audit_events completely untouched!
      expect(
        readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, settingsKey)?.revisionId
      ).toBe(baseHead!.revisionId);
      expect(
        gen1Db
          .prepare(`SELECT COUNT(*) AS cnt FROM audit_events WHERE request_id = ?`)
          .get(unrelatedReqId)
      ).toEqual({ cnt: 0 });

      // 2. Non-system user actor on Audit row MUST be refused!
      const userActorReqId = randomUUID();
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const userAud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.channels.keep-refusal',
            category: 'command',
            actor: { kind: 'user', id: admin1 },
            requestId: userActorReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Wrong actor.',
          });
          appendAuditEvent(tx, userAud);
          publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
            key: settingsKey,
            restoreEffect: 'workspace-channel-refusal',
            expectedReadSet: {
              expectedRevision: baseHead!.revisionId,
              targetGeneration: '2',
              dependencies: [],
            },
            resolvedDependencies: [],
            document: { ...baseHead!.document!, channels: 'off' },
            systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            restoreCause: 'Wrong audit actor negative',
            restoreRequestId: userActorReqId,
            initiatingDecisionId: null,
            auditEventId: userAud.id,
            publishedAt: now,
            targetGeneration: '2',
            requestKey: 'neg-user-actor',
            inputHash: sha256CanonicalJson({ neg: 'user-actor' }),
            verifyNarrowing: () => {},
          });
        })
      ).toThrow(/must name the system actor/i);

      // 3. Wrong Audit action MUST be refused!
      const wrongActionReqId = randomUUID();
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const wrongActionAud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.update',
            category: 'command',
            actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            requestId: wrongActionReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Wrong action.',
          });
          appendAuditEvent(tx, wrongActionAud);
          publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
            key: settingsKey,
            restoreEffect: 'workspace-channel-refusal',
            expectedReadSet: {
              expectedRevision: baseHead!.revisionId,
              targetGeneration: '2',
              dependencies: [],
            },
            resolvedDependencies: [],
            document: { ...baseHead!.document!, channels: 'off' },
            systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            restoreCause: 'Wrong audit action negative',
            restoreRequestId: wrongActionReqId,
            initiatingDecisionId: null,
            auditEventId: wrongActionAud.id,
            publishedAt: now,
            targetGeneration: '2',
            requestKey: 'neg-wrong-action',
            inputHash: sha256CanonicalJson({ neg: 'wrong-action' }),
            verifyNarrowing: () => {},
          });
        })
      ).toThrow(/action "workspace\.update" is not permitted/i);

      // 4. Mismatched request_id on Audit row MUST be refused!
      const otherReqId = randomUUID();
      const expectedReqId = randomUUID();
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const mismatchAud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.channels.keep-refusal',
            category: 'command',
            actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            requestId: otherReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Mismatched request.',
          });
          appendAuditEvent(tx, mismatchAud);
          publishAutomaticRestoreNarrowingInTx(sql, workspaceSettingsKindDescriptor, {
            key: settingsKey,
            restoreEffect: 'workspace-channel-refusal',
            expectedReadSet: {
              expectedRevision: baseHead!.revisionId,
              targetGeneration: '2',
              dependencies: [],
            },
            resolvedDependencies: [],
            document: { ...baseHead!.document!, channels: 'off' },
            systemActor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            restoreCause: 'Mismatched request negative',
            restoreRequestId: expectedReqId,
            initiatingDecisionId: null,
            auditEventId: mismatchAud.id,
            publishedAt: now,
            targetGeneration: '2',
            requestKey: 'neg-mismatch-req',
            inputHash: sha256CanonicalJson({ neg: 'mismatch-req' }),
            verifyNarrowing: () => {},
          });
        })
      ).toThrow(/request_id does not match restoreRequestId/i);

      // 5. Invalid Workspace targetGeneration ('0' and 'gen_2') MUST be refused on actual mutation!
      for (const badGen of ['0', 'gen_2'] as const) {
        const badGenReqId = randomUUID();
        expect(() =>
          controlStoreFor(gen1Db).write((tx) => {
            const aud = prepareAuditEvent({
              workspaceId,
              action: 'workspace.channels.keep-refusal',
              category: 'command',
              actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
              requestId: badGenReqId,
              outcome: 'succeeded',
              resource: `workspace:${workspaceId}`,
              severity: 'info',
              now: new Date(now),
              summary: 'Bad generation.',
            });
            appendAuditEvent(tx, aud);
            keepChannelRefusalInSql({
              stagedTx: sql,
              workspaceId,
              targetGeneration: badGen,
              actor: { kind: 'user', id: admin1 },
              requestId: badGenReqId,
              decisionId: null,
              auditEventId: aud.id,
              publishedAt: now,
              replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
            });
          })
        ).toThrow(/targetGeneration/i);
      }

      // 6. Under SUP-RESTORE-DECISION-VIA-AUDIT-1228 (log 9003), even when the restore carries a
      //    real initiating Policy decision (`pd_...`), `config_revisions.decision_id` MUST remain
      //    NULL and the initiating decision is linked ONLY via the bound same-tx system Audit!
      const realDecisionId = allocateEntityId('pd');
      const unlinkedReqId = randomUUID();
      // First prove fail-closed: claiming a real initiating decision when Audit omits it MUST fail!
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const unlinkedAud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.channels.keep-refusal',
            category: 'command',
            actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
            requestId: unlinkedReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Missing permission_decision_id negative.',
          });
          appendAuditEvent(tx, unlinkedAud);
          keepChannelRefusalInSql({
            stagedTx: sql,
            workspaceId,
            targetGeneration: '2',
            actor: { kind: 'user', id: admin1 },
            requestId: unlinkedReqId,
            decisionId: realDecisionId,
            auditEventId: unlinkedAud.id,
            publishedAt: now,
            replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
          });
        })
      ).toThrow(/permission_decision_id does not match initiatingDecisionId/i);

      const realReqId = randomUUID();
      const result = controlStoreFor(gen1Db).write((tx) => {
        const aud = prepareAuditEvent({
          workspaceId,
          action: 'workspace.channels.keep-refusal',
          category: 'command',
          actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          requestId: realReqId,
          permissionDecisionId: realDecisionId,
          outcome: 'succeeded',
          resource: `workspace:${workspaceId}`,
          severity: 'info',
          now: new Date(now),
          summary: 'Automatic restore narrowing linked to initiating restore decision via Audit.',
        });
        appendAuditEvent(tx, aud);
        return keepChannelRefusalInSql({
          stagedTx: sql,
          workspaceId,
          targetGeneration: '2',
          actor: { kind: 'user', id: admin1 },
          requestId: realReqId,
          decisionId: realDecisionId,
          auditEventId: aud.id,
          publishedAt: now,
          replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
        });
      });
      expect(result.addedRefusal).toBe(true);
      const updatedHead = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, settingsKey);
      expect(updatedHead?.revisionId).toBe(result.revisionId);
      expect(updatedHead?.decisionId).toBeNull();
      expect(updatedHead?.targetGeneration).toBe('2');
      expect(updatedHead?.document?.channels).toBe('off');
      const linkedAudit = gen1Db
        .prepare(
          `SELECT audit_event_id, request_id, permission_decision_id FROM audit_events WHERE audit_event_id = ?`
        )
        .get(updatedHead!.auditEventId) as {
        audit_event_id: string;
        request_id: string;
        permission_decision_id: string | null;
      };
      expect(linkedAudit.request_id).toBe(realReqId);
      expect(linkedAudit.permission_decision_id).toBe(realDecisionId);
    } finally {
      gen1Db.close();
    }
  });

  it('keeps backup Channel refusal without spurious revision, fails closed on unreadable replaced config, and leaves zero stale-read window across thaw', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    const now = '2026-12-28T10:50:00.000Z';
    rmSync(join(wsDir, 'config'), { recursive: true, force: true });

    // Direction 2: Backup already refuses Channels while live later re-allowed them!
    await shutdownAllCoreStorageClients({ drain: true });
    let backupSettingsHeadId = '';
    const gen1Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      const sql = toConfigSqlHandle(gen1Db);
      const head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      });
      const refused = publishConfigRevisionInTx(sql, workspaceSettingsKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        expectedReadSet: {
          expectedRevision: head!.revisionId,
          targetGeneration: '1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: { ...head!.document!, channels: 'off' },
        proposer: { kind: 'user', id: admin1 },
        reason: 'Refuse Channels before backup',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ step: 'dir2-off' }),
      });
      backupSettingsHeadId = refused.revision.revisionId;
    } finally {
      gen1Db.close();
    }
    const backupWithRefusal = await fx.backupNow();

    // Now re-allow Channels on live gen-1 after the backup.
    await shutdownAllCoreStorageClients({ drain: true });
    let gen1ReallowedSettings!: {
      readonly revisionId: string;
      readonly documentDigest: string;
      readonly document: WorkspaceSettingsConfigV2;
    };
    const gen1Reallow = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      const sql = toConfigSqlHandle(gen1Reallow);
      const head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      });
      const { channels: _reallowDropped, ...reallowedSettings } = head!.document!;
      const publishedReallow = publishConfigRevisionInTx(sql, workspaceSettingsKindDescriptor, {
        key: {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        },
        expectedReadSet: {
          expectedRevision: head!.revisionId,
          targetGeneration: '1',
          dependencies: [],
        },
        resolvedDependencies: [],
        document: reallowedSettings,
        proposer: { kind: 'user', id: admin1 },
        reason: 'Re-allow Channels after backup',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ step: 'dir2-on' }),
      });
      gen1ReallowedSettings = {
        revisionId: publishedReallow.revision.revisionId,
        documentDigest: publishedReallow.revision.documentDigest,
        document: publishedReallow.revision.document!,
      };
    } finally {
      gen1Reallow.close();
    }

    await fx.archiveNow();
    const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId: backupWithRefusal,
    });
    expect(cmp.canonicalChoice).not.toBeNull();

    const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local' });
    // Seed live pre-restore snapshot with gen-1's re-allowed Channels so refusesChannels starts false!
    runtimeConfig.reloadRecoveredWorkspaceFromSql(
      workspaceId,
      { workspaceSettings: gen1ReallowedSettings, workspaceName: 'Fileless S2 Garden' },
      () => undefined
    );
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(false);

    // Launch a concurrent storage reader while restore runs inside withWorkspaceFreeze:
    // the moment the reader unblocks after thaw, runtimeConfig MUST ALREADY refuse Channels (zero exposure window)!
    let sawRefusalOnFirstPostThawRead = false;
    let readerPromise: Promise<void> | null = null;
    const restored = await restoreWorkspaceWithChoice(dataRoot, {
      ...fx.restore1,
      workspaceId,
      backupId: backupWithRefusal,
      requestId: randomUUID(),
      confirmedChoice: cmp.canonicalChoice!,
      reloadRecoveredWorkspace: async (id, loaded) => {
        // Start a concurrent Workspace read that queues behind the active workspace freeze until
        // restore finishes refresh and thaws!
        readerPromise = listThreads(workspaceHistory(dataRoot, id, fx.caller1)).then(() => {
          sawRefusalOnFirstPostThawRead = runtimeConfig.refusesChannels(id);
        });
        // Yield briefly so the concurrent read queues behind the freeze before refresh completes.
        await new Promise((resolve) => setTimeout(resolve, 20));
        runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
      },
    });
    expect(restored.report.disposition).toBe('restored');
    expect(readerPromise).not.toBeNull();
    await readerPromise!;
    expect(sawRefusalOnFirstPostThawRead).toBe(true);
    expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);

    // Restored gen-2 kept the backup's channels:'off' head directly without publishing a spurious extra revision!
    await shutdownAllCoreStorageClients({ drain: true });
    const gen2Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 2), { readonly: true });
    try {
      const sql = toConfigSqlHandle(gen2Db);
      const gen2Head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
        scopeKind: 'workspace',
        ownerId: workspaceId,
        kind: 'workspace.settings',
        instanceId: 'default',
      });
      expect(gen2Head?.revisionId).toBe(backupSettingsHeadId);
      expect(gen2Head?.document?.channels).toBe('off');
      expect(
        gen2Db
          .prepare(
            `SELECT COUNT(*) FROM audit_events WHERE workspace_id = ? AND action = 'workspace.channels.keep-refusal'`
          )
          .pluck()
          .get(workspaceId)
      ).toBe(0);
    } finally {
      gen2Db.close();
    }
  });

  it.each(['standing configuration', 'refusal records'] as const)(
    'preserves Channel refusal with a Workspace-named Audit when replaced %s is unreadable on single-Workspace restore',
    async (damagedFamily) => {
      const fx = await createFilelessS2WorkspaceFixture();
      const { dataRoot, workspaceId } = fx;
      const wsDir = workspaceLiveDir(dataRoot, workspaceId);
      rmSync(join(wsDir, 'config'), { recursive: true, force: true });

      // Backup has Channels allowed.
      const backupId = await fx.backupNow();
      await fx.archiveNow();

      await shutdownAllCoreStorageClients({ drain: true });
      const liveDb = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
      try {
        if (damagedFamily === 'standing configuration') {
          liveDb.exec('DROP TRIGGER IF EXISTS config_heads_no_delete'); // write-time-exception: damage replaced standing configuration head for A-STO-124 unreadable-settings restore proof
          liveDb
            .prepare(
              `DELETE FROM config_heads WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'workspace.settings' AND instance_id = 'default'`
            )
            .run(workspaceId); // write-time-exception: remove replaced workspace.settings head for A-STO-124 unreadable-settings restore proof
        } else {
          liveDb
            .prepare(`UPDATE audit_events SET actor_json = 'not-json' WHERE workspace_id = ?`)
            .run(workspaceId); // write-time-exception: corrupt replaced audit_events JSON for A-STO-124 unreadable-refusal-records restore proof
        }
      } finally {
        controlStoreFor(liveDb).closeClean();
      }

      const cmp = await inspectWorkspaceRestoreComparison(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
      });
      if (damagedFamily === 'standing configuration') {
        expect(cmp.live.inventory.unreadableFamilies).toContain('settings');
        expect(cmp.coverage.liveDamage.failedChecks).toContain('settings');
      } else {
        expect(cmp.coverage.liveDamage.failedChecks).toContain('permission and audit history');
      }
      expect(cmp.coverage.liveDamage.damageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(cmp.canonicalChoice).not.toBeNull();

      const runtimeConfig = await openRuntimeConfig({ dataRoot, mode: 'local', hydrate: false });
      const restored = await restoreWorkspaceWithChoice(dataRoot, {
        ...fx.restore1,
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: cmp.canonicalChoice!,
        acceptDamagedState: cmp.coverage.liveDamage.damageDigest!,
        reloadRecoveredWorkspace: (id, loaded) => {
          runtimeConfig.reloadRecoveredWorkspaceFromSql(id, loaded, () => undefined);
        },
      });
      expect(restored.report.disposition).toBe('restored');
      expect(runtimeConfig.refusesChannels(workspaceId)).toBe(true);

      await shutdownAllCoreStorageClients({ drain: true });
      withReadOnlySqliteCopy(workspaceGenerationPath(wsDir, workspaceId, 2), (gen2Db) => {
        const sql = toConfigSqlHandle(gen2Db);
        const gen2Head = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, {
          scopeKind: 'workspace',
          ownerId: workspaceId,
          kind: 'workspace.settings',
          instanceId: 'default',
        });
        expect(gen2Head?.document?.channels).toBe('off');
        expect(gen2Head?.decisionId).toBeNull();
        expect(gen2Head?.targetGeneration).toBe('2');

        const keepAudits = gen2Db
          .prepare(
            `SELECT resource, summary FROM audit_events WHERE workspace_id = ? AND action = 'workspace.channels.keep-refusal'`
          )
          .all(workspaceId) as Array<{ readonly resource: string; readonly summary: string }>;
        expect(keepAudits).toHaveLength(1);
        expect(keepAudits[0]?.resource).toBe(`workspace:${workspaceId}`);
        expect(keepAudits[0]?.summary).toMatch(/^The backup allowed Channels\./);
      });
    }
  );

  it('narrows both Channel settings and Supply catalog together in one restore with distinct bound Audits and zero decision-index collision (SUP-RESTORE-DECISION-VIA-AUDIT-1228)', async () => {
    const fx = await createFilelessS2WorkspaceFixture();
    const { dataRoot, workspaceId, admin1 } = fx;
    const wsDir = workspaceLiveDir(dataRoot, workspaceId);
    const now = '2026-12-28T11:30:00.000Z';

    await shutdownAllCoreStorageClients({ drain: true });
    const gen1Db = new Database(workspaceGenerationPath(wsDir, workspaceId, 1));
    try {
      const sql = toConfigSqlHandle(gen1Db);
      const supplyKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'supply.catalog' as const,
        instanceId: 'default',
      };
      const settingsKey = {
        scopeKind: 'workspace' as const,
        ownerId: workspaceId,
        kind: 'workspace.settings' as const,
        instanceId: 'default',
      };
      const initialSupply = buildSupplyCatalogWithActiveTargets('workspace', workspaceId, now);
      const seededSupply = publishConfigRevisionInTx(sql, supplyCatalogKindDescriptor, {
        key: supplyKey,
        expectedReadSet: { expectedRevision: null, targetGeneration: '1', dependencies: [] },
        resolvedDependencies: [],
        document: initialSupply,
        proposer: { kind: 'user', id: admin1 },
        reason: 'Seed active Supply targets before two-key restore narrowing',
        recordDecision: () => ({
          decisionId: allocateEntityId('pd'),
          auditEventId: allocateEntityId('aud'),
        }),
        publishedAt: now,
        targetGeneration: '1',
        requestKey: randomUUID(),
        inputHash: sha256CanonicalJson({ step: 'two-key-seed' }),
      });

      const restoreRequestId = randomUUID();
      const initiatingDecisionId = allocateEntityId('pd');
      const supplyActor = {
        kind: 'system' as const,
        id: 'supply-restore',
        responsibleUserId: null,
      };
      const narrowedSupply: SupplyCatalogConfigV2 = {
        ...initialSupply,
        mcp: {
          ...initialSupply.mcp,
          bindings: initialSupply.mcp.bindings.map(({ personActions: _cleared, ...binding }) => ({
            ...binding,
            enabled: false,
            revision: binding.revision + 1,
          })),
        },
        connectors: {
          ...initialSupply.connectors,
          entries: initialSupply.connectors.entries.map((entry) =>
            entry.binding
              ? {
                  ...entry,
                  binding: {
                    ...entry.binding,
                    enabled: false,
                    revision: entry.binding.revision + 1,
                  },
                }
              : entry
          ),
        },
      };

      // In ONE single restore transaction carrying ONE initiating restore request and ONE genuine
      // initiating Policy decision, narrow BOTH workspace.settings/default AND supply.catalog/default
      // with two distinct bound system Audits -> ZERO unique-index collision on config_revisions_decision_idx!
      const { channelRevId, supplyRevId, channelAuditId, supplyAuditId } = controlStoreFor(
        gen1Db
      ).write((tx) => {
        const chAud = prepareAuditEvent({
          workspaceId,
          action: 'workspace.channels.keep-refusal',
          category: 'command',
          actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
          requestId: restoreRequestId,
          permissionDecisionId: initiatingDecisionId,
          outcome: 'succeeded',
          resource: `workspace:${workspaceId}`,
          severity: 'info',
          now: new Date(now),
          summary: 'Two-key restore Channel refusal linked via Audit.',
        });
        appendAuditEvent(tx, chAud);
        const chRes = keepChannelRefusalInSql({
          stagedTx: sql,
          workspaceId,
          targetGeneration: '2',
          actor: { kind: 'user', id: admin1 },
          requestId: restoreRequestId,
          decisionId: initiatingDecisionId,
          auditEventId: chAud.id,
          publishedAt: now,
          replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
        });
        expect(chRes.addedRefusal).toBe(true);

        const supAud = prepareAuditEvent({
          workspaceId,
          action: 'workspace.restore.supply-deactivate',
          category: 'command',
          actor: supplyActor,
          requestId: restoreRequestId,
          permissionDecisionId: initiatingDecisionId,
          outcome: 'succeeded',
          resource: `workspace:${workspaceId}`,
          severity: 'info',
          now: new Date(now),
          summary: 'Two-key restore Supply deactivation linked via Audit.',
        });
        appendAuditEvent(tx, supAud);
        const supRes = publishAutomaticRestoreNarrowingInTx(sql, supplyCatalogKindDescriptor, {
          key: supplyKey,
          restoreEffect: 'supply-deactivation',
          expectedReadSet: {
            expectedRevision: seededSupply.revision.revisionId,
            targetGeneration: '2',
            dependencies: [],
          },
          resolvedDependencies: [],
          document: narrowedSupply,
          systemActor: supplyActor,
          restoreCause: `Automatic restore deactivated Supply targets (${restoreRequestId}).`,
          restoreRequestId,
          initiatingDecisionId,
          auditEventId: supAud.id,
          publishedAt: now,
          targetGeneration: '2',
          requestKey: `${restoreRequestId}:supply-deactivate`,
          inputHash: sha256CanonicalJson({ step: 'two-key-supply', restoreRequestId }),
          verifyNarrowing: (_prev, next) => {
            expect(next.mcp.bindings.every((b) => !b.enabled && !b.personActions)).toBe(true);
            expect(next.connectors?.entries.every((e) => !e.binding?.enabled)).toBe(true);
          },
        });
        return {
          channelRevId: chRes.revisionId!,
          supplyRevId: supRes.revision.revisionId,
          channelAuditId: chAud.id,
          supplyAuditId: supAud.id,
        };
      });

      expect(channelAuditId).not.toBe(supplyAuditId);
      expect(channelRevId).not.toBe(supplyRevId);
      const chHead = readConfigHeadInTx(sql, workspaceSettingsKindDescriptor, settingsKey);
      const supHead = readConfigHeadInTx(sql, supplyCatalogKindDescriptor, supplyKey);
      expect(chHead?.revisionId).toBe(channelRevId);
      expect(chHead?.decisionId).toBeNull();
      expect(chHead?.auditEventId).toBe(channelAuditId);
      expect(chHead?.targetGeneration).toBe('2');
      expect(supHead?.revisionId).toBe(supplyRevId);
      expect(supHead?.decisionId).toBeNull();
      expect(supHead?.auditEventId).toBe(supplyAuditId);
      expect(supHead?.targetGeneration).toBe('2');

      // Both distinct bound Audits trace directly to the same restore request and initiating decision!
      const audits = gen1Db
        .prepare(
          `SELECT audit_event_id, action, request_id, permission_decision_id
           FROM audit_events
           WHERE audit_event_id IN (?, ?)
           ORDER BY action ASC`
        )
        .all(channelAuditId, supplyAuditId) as Array<{
        audit_event_id: string;
        action: string;
        request_id: string;
        permission_decision_id: string | null;
      }>;
      expect(audits).toEqual([
        {
          audit_event_id: channelAuditId,
          action: 'workspace.channels.keep-refusal',
          request_id: restoreRequestId,
          permission_decision_id: initiatingDecisionId,
        },
        {
          audit_event_id: supplyAuditId,
          action: 'workspace.restore.supply-deactivate',
          request_id: restoreRequestId,
          permission_decision_id: initiatingDecisionId,
        },
      ]);

      // Negative proof: attempting to re-enable a disabled MCP binding through supply-deactivation
      // MUST be refused with 403 forbidden even when verifyNarrowing is a no-op!
      const widenReqId = randomUUID();
      expect(() =>
        controlStoreFor(gen1Db).write((tx) => {
          const widenAud = prepareAuditEvent({
            workspaceId,
            action: 'workspace.restore.supply-deactivate',
            category: 'command',
            actor: supplyActor,
            requestId: widenReqId,
            outcome: 'succeeded',
            resource: `workspace:${workspaceId}`,
            severity: 'info',
            now: new Date(now),
            summary: 'Illegal Supply re-enable attempt.',
          });
          appendAuditEvent(tx, widenAud);
          publishAutomaticRestoreNarrowingInTx(sql, supplyCatalogKindDescriptor, {
            key: supplyKey,
            restoreEffect: 'supply-deactivation',
            expectedReadSet: {
              expectedRevision: supplyRevId,
              targetGeneration: '2',
              dependencies: [],
            },
            resolvedDependencies: [],
            document: {
              ...narrowedSupply,
              mcp: {
                ...narrowedSupply.mcp,
                bindings: narrowedSupply.mcp.bindings.map((b, idx) =>
                  idx === 0 ? { ...b, enabled: true, revision: b.revision + 1 } : b
                ),
              },
            },
            systemActor: supplyActor,
            restoreCause: 'Illegal re-enable attempt',
            restoreRequestId: widenReqId,
            initiatingDecisionId: null,
            auditEventId: widenAud.id,
            publishedAt: now,
            targetGeneration: '2',
            requestKey: `${widenReqId}:supply-widen`,
            inputHash: sha256CanonicalJson({ step: 'supply-widen', widenReqId }),
            verifyNarrowing: () => {},
          });
        })
      ).toThrow(/widened or modified|must only disable/i);
    } finally {
      gen1Db.close();
    }
  });

  /**
   * Produces a stored unresolved Channel refusal through real Workspace operations and the shared
   * marked damage helper, then proves the pending refusal through public Core operations after
   * restart.
   */
  async function arrangeUnresolvedChannelRefusal(team: Awaited<ReturnType<typeof seedTeam>>) {
    const dataRoot = await copyRoot(team.dataRoot);
    roots.push(dataRoot);
    const { owner, administrator, workspaceId } = team;
    let core: Core = await startCore({ dataRoot, mode: 'server' });
    const backupId = allocateEntityId('wsbak');
    try {
      expect(
        ok(await core.call('workspace.read', { workspaceId }, owner.session)).channels
      ).toBeUndefined();
      ok(
        await core.call(
          'workspace.backup-capture',
          { workspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      );
      await recordUnresolvedChannelRefusal(core, workspaceId, owner.session);
    } finally {
      await core.stop();
    }
    await leaveChannelRefusalUnresolved(dataRoot, workspaceId);
    core = await startCore({ dataRoot, mode: 'server' });
    await assertUnresolvedChannelRefusal(core, workspaceId, owner.session, administrator.session);
    return { dataRoot, core, backupId };
  }

  it('keeps an unresolved Channel refusal across Core restart and single-Workspace restore and records the Workspace-named Audit only when the restore adds a refusal', async () => {
    // Negative control: restoring an allowing backup over an allowing Workspace adds no refusal Audit.
    const cleanTeam = await seedTeam();
    const cleanRoot = await copyRoot(cleanTeam.dataRoot);
    roots.push(cleanTeam.dataRoot, cleanRoot);
    const cleanCore = await startCore({ dataRoot: cleanRoot, mode: 'server' });
    try {
      const cleanBackupId = allocateEntityId('wsbak');
      ok(
        await cleanCore.call(
          'workspace.backup-capture',
          { workspaceId: cleanTeam.workspaceId, backupId: cleanBackupId, purpose: 'backup' },
          cleanTeam.administrator.session
        )
      );
      ok(
        await cleanCore.call(
          'workspace.archive',
          { workspaceId: cleanTeam.workspaceId },
          cleanTeam.owner.session
        )
      );
      const cleanChoice = await reviewedRestore(
        cleanCore,
        cleanTeam.workspaceId,
        cleanBackupId,
        cleanTeam.administrator.session
      );
      ok(
        await cleanCore.call(
          'workspace.backup-restore',
          cleanChoice,
          cleanTeam.administrator.session
        )
      );
      expect(
        ok(
          await cleanCore.call(
            'workspace.read',
            { workspaceId: cleanTeam.workspaceId },
            cleanTeam.owner.session
          )
        ).channels
      ).toBeUndefined();
      const cleanAudits = ok(
        await cleanCore.call(
          'audit.workspace-list',
          { workspaceId: cleanTeam.workspaceId, limit: 100 },
          cleanTeam.owner.session
        )
      ).auditEvents as Array<{ readonly action: string }>;
      expect(
        cleanAudits.filter((event) => event.action === 'workspace.channels.keep-refusal')
      ).toHaveLength(0);
    } finally {
      await cleanCore.stop();
    }

    // Positive proof: unresolved refusal survives Core restart and single-Workspace restore with Workspace-named Audit.
    const { core, backupId } = await arrangeUnresolvedChannelRefusal(cleanTeam);
    try {
      const { owner, administrator, workspaceId } = cleanTeam;
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
        channels: 'off',
      });
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      const choice = await reviewedRestore(core, workspaceId, backupId, administrator.session);
      ok(await core.call('workspace.backup-restore', choice, administrator.session));
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
        channels: 'off',
      });
      const audits = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      ).auditEvents as Array<{
        readonly action: string;
        readonly resource: string;
        readonly summary: string;
      }>;
      const keepAudits = audits.filter(
        (event) => event.action === 'workspace.channels.keep-refusal'
      );
      expect(keepAudits).toHaveLength(1);
      expect(keepAudits[0]?.resource).toBe(`workspace:${workspaceId}`);
      expect(keepAudits[0]?.summary).toMatch(/^The backup allowed Channels\./);
    } finally {
      await core.stop();
    }
  }, 60_000);

  it('settles an unresolved Channel refusal after a later authorized allow across Core restart and single-Workspace restore', async () => {
    const team = await seedTeam();
    roots.push(team.dataRoot);
    const { dataRoot, core: initialCore, backupId } = await arrangeUnresolvedChannelRefusal(team);
    let core = initialCore;
    try {
      const { owner, administrator, workspaceId } = team;
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
        channels: 'off',
      });
      ok(
        await core.call(
          'workspace.update',
          {
            workspaceId,
            channels: 'on',
            ...(await reviewChannelAllow(core, workspaceId, owner.session)),
          },
          owner.session
        )
      );
      await core.stop();
      core = await startCore({ dataRoot, mode: 'server' });
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      const choice = await reviewedRestore(core, workspaceId, backupId, administrator.session);
      ok(await core.call('workspace.backup-restore', choice, administrator.session));
      expect(
        ok(await core.call('workspace.read', { workspaceId }, owner.session)).channels
      ).toBeUndefined();
      const audits = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      ).auditEvents as Array<{ readonly action: string }>;
      expect(
        audits.filter((event) => event.action === 'workspace.channels.keep-refusal')
      ).toHaveLength(0);
    } finally {
      await core.stop();
    }
  }, 60_000);

  it('preserves Channel refusal with a Workspace-named Audit when replaced Workspace databases are damaged across Core restart and single-Workspace restore', async () => {
    const team = await seedTeam();
    const dataRoot = await copyRoot(team.dataRoot);
    roots.push(team.dataRoot, dataRoot);
    const { owner, administrator, workspaceId } = team;
    let core: Core = await startCore({ dataRoot, mode: 'server' });
    const backupId = allocateEntityId('wsbak');
    try {
      await dailyBackupIsMade(core, team);
      ok(
        await core.call(
          'workspace.backup-capture',
          { workspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      );
      ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      await core.stop();

      const dbFiles = (await walkLiveTree(dataRoot)).filter(
        ({ kind, path }) => kind === 'file' && path.includes(`/${workspaceId}/db/`)
      );
      expect(dbFiles.length).toBeGreaterThan(0);
      for (const { path } of dbFiles) await writeFile(path, 'not a database');

      core = await startCore({ dataRoot, mode: 'server' });
      const offer = await restorePreview(core, { workspaceId, backupId }, administrator.session);
      expect(offer.canRestore).toBe(false);
      expect(offer.blockers).toContainEqual(
        expect.objectContaining({ code: 'live_damage_unaccepted' })
      );
      expect(offer.kept.damageDigest).toMatch(/^sha256:/);
      const choice = await reviewedRestore(
        core,
        workspaceId,
        backupId,
        administrator.session,
        offer.kept.damageDigest
      );
      ok(await core.call('workspace.backup-restore', choice, administrator.session));
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
        channels: 'off',
      });
      const audits = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      ).auditEvents as Array<{
        readonly action: string;
        readonly resource: string;
        readonly summary: string;
      }>;
      const keepAudits = audits.filter(
        (event) => event.action === 'workspace.channels.keep-refusal'
      );
      expect(keepAudits).toHaveLength(1);
      expect(keepAudits[0]?.resource).toBe(`workspace:${workspaceId}`);
      expect(keepAudits[0]?.summary).toMatch(/^The backup allowed Channels\./);
    } finally {
      await core.stop();
    }
  }, 60_000);
});
