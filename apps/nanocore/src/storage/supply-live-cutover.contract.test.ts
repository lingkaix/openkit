import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CATALOG_OPERATION_DEFINITIONS,
  type OperationInput,
  SERVER_MCP_OPERATION_DEFINITIONS,
} from '@openkit/app-api-schemas';
import {
  type ConfigEntityKey,
  digestMcpConfig,
  type ResourceCatalogDocument,
} from '@openkit/config-schema';
import type {
  ConnectorConnection,
  ConnectorDeclaration,
  ResourceCatalogOwner,
} from '@openkit/config-schema/action-declaration';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { projectCatalogExportInTx } from '../catalog/catalog-portability.js';
import { computeConnectorProposalDigest } from '../catalog/connector-compiler.js';
import {
  CatalogIntegrityError,
  importWorkspaceSkill,
  mcpEntries,
  readResourceCatalogAt,
  resourceCatalogDocumentPath,
  skillSnapshotPath,
} from '../catalog/resource-catalog.js';
import {
  buildSupplyCatalogRollbackDocument,
  convertLegacyCatalogDocumentToSupplyV2,
  ensureSupplyCatalogSchema,
  importLegacySkillCandidateInTx,
  importLegacySkillPayloadStateInTx,
  inspectSkillPayloadStateInTx,
  publishAutomaticRestoreSupplyDeactivationInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import {
  disableSupplyToolsOnRestoreInTx,
  projectSupplyToolResetInTx,
  SUPPLY_RESTORE_SYSTEM_ACTOR,
  supplyCopy,
} from '../catalog/supply-copy.js';
import { verifyLegacyCatalogPublicationMarkersInTx } from '../catalog/supply-publication-proof.js';
import {
  createMcpOffMain,
  createServerMcpOffMain,
  decideSkillCandidateOffMain,
  diffWorkspaceSkillVersionsOffMain,
  disableOrRemoveConnectorOffMain,
  importPluginOffMain,
  importSkillOffMain,
  pinSkillOffMain,
  projectServerCatalogToolResetOffMain,
  purgeSkillOffMain,
  readServerCatalogOffMain,
  readToolServersOffMain,
  readWorkerSkillOffMain,
  readWorkspaceCatalogOffMain,
  readWorkspaceSkillContentOffMain,
  readWorkspaceSkillVersionOffMain,
  removeMcpOffMain,
  removeServerMcpOffMain,
  removeSkillOffMain,
  type SupplyCommandSender,
  selectConnectorOffMain,
  selectMcpOffMain,
  selectSkillOffMain,
  setSharedMcpDisabledOffMain,
  stageConnectorOffMain,
  stageServerMcpVersionOffMain,
  submitSkillCandidateOffMain,
  updateMcpBindingOffMain,
  updateServerMcpBindingOffMain,
  withdrawSkillCandidateOffMain,
} from '../catalog/supply-storage.js';
import {
  bootConfigPath,
  legacyMixedServerConfigPath,
  loadBootConfig,
} from '../config/boot-config.js';
import { workspaceSettingsKindDescriptor } from '../config/config-kind-descriptors.js';
import { hasPersistedS2ConfigHeadsInExistingDbs } from '../config/config-operation-implementations.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
  readConfigHeadInTx,
  readConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { createKernelOperations } from '../generative-kernel/commands.js';
import { createDefinitionOperations } from '../generative-kernel/light-app-commands.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { IdempotencyKeyConflictError } from '../operation-error.js';
import {
  keepChannelRefusalInSql,
  WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
} from '../workspace/channel-refusal.js';
import { controlStoreFor } from './control-store.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { StorageOperationRefusalError } from './core-write-operation-table.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import type { StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import type { WorkspaceRestore } from './workspace-copy.js';

function sqlHandle(db: Database.Database): ConfigSqlHandle {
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

function countSupplyRevisions(db: Database.Database, key: ConfigEntityKey): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM config_revisions
       WHERE scope_kind = ? AND owner_id = ? AND kind = ? AND instance_id = ?`
    )
    .get(key.scopeKind, key.ownerId, key.kind, key.instanceId) as { count: number };
  return row.count;
}

function skillTree(name: string, body: string) {
  return [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: ${name}\ndescription: Test skill\n---\n${body}\n`
      ).toString('base64'),
    },
  ];
}

const SAMPLE_CONNECTOR_ENDPOINT = 'https://records.example.invalid/api';

function sampleConnectorDecl(purpose: string): ConnectorDeclaration {
  return {
    kind: 'http-openapi',
    authentication: { kind: 'none' },
    connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
    actions: [
      {
        id: 'list_records',
        purpose,
        effect: 'read',
        objectType: 'Record',
        targets: ['orgSlug'],
        dataClass: 'workspace',
        openapi: {
          method: 'GET',
          path: '/orgs/{org}/records',
          parameters: [
            {
              name: 'org',
              in: 'path',
              required: true,
              schema: { connectionField: 'orgSlug' },
            },
          ],
          response: {
            successStatus: [200],
            schema: {
              type: 'object',
              properties: {
                items: {
                  type: 'array',
                  maxItems: 10,
                  items: {
                    type: 'object',
                    properties: {
                      recordId: { type: 'string', maxLength: 64 },
                    },
                    required: ['recordId'],
                  },
                },
              },
              required: ['items'],
            },
          },
        },
      },
    ],
  };
}

function assertNoCatalogJson(dataRoot: string, workspaceId: string): void {
  expect(existsSync(resourceCatalogDocumentPath(dataRoot, { kind: 'server' }))).toBe(false);
  expect(
    existsSync(resourceCatalogDocumentPath(dataRoot, { kind: 'workspace', workspaceId }))
  ).toBe(false);
}

describe('Supply live SQLite cutover (S2 §§4.6–4.8, 5.3–5.5, R1 #2/#3, zero catalog.json)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  function setupFixture() {
    const ownerId = allocateEntityId('usr');
    const memberId = allocateEntityId('usr');
    const outsiderId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId, memberId]);
    fixtures.push(fixture);
    const adminCaller: StorageCaller = {
      kind: 'user',
      userId: ownerId,
      isDeploymentAdministrator: true,
    };
    const memberCaller: StorageCaller = {
      kind: 'user',
      userId: memberId,
      isDeploymentAdministrator: false,
    };
    const adminSender: SupplyCommandSender = {
      actor: { kind: 'user', id: ownerId },
      authentication: { credentialKind: 'session', credentialId: null },
    };
    const memberSender: SupplyCommandSender = {
      actor: { kind: 'user', id: memberId },
      authentication: { credentialKind: 'session', credentialId: null },
    };
    return {
      fixture,
      ownerId,
      memberId,
      outsiderId,
      adminCaller,
      memberCaller,
      adminSender,
      memberSender,
    };
  }

  it('runs real Workspace Skill, MCP, Connector, Light App, export, and restore operations with ZERO catalog.json', async () => {
    const { fixture, ownerId, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const wsOwner: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
    const wsKey = supplyCatalogConfigKey(wsOwner);

    // 1. Skill import, Worker skill inspection, content/diff read, pin, select, remove (no ID reuse).
    const imp1 = await importSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      publicInput: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        activate: true,
        displayName: 'Alpha Skill',
        id: 'alpha-skill',
      },
      tree: skillTree('alpha-skill', 'v1 body'),
    });
    expect(imp1.value.revision).toBe(1);
    assertNoCatalogJson(dataRoot, workspaceId);

    const imp2 = await importSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      publicInput: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        activate: false,
        displayName: 'Alpha Skill',
        id: 'alpha-skill',
      },
      tree: skillTree('alpha-skill', 'v2 body'),
    });
    expect(imp2.value.revision).toBe(2);

    // Worker skill inspection reads SQLite directly (no catalog.json).
    const workerSkill = await readWorkerSkillOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'alpha-skill',
    });
    expect(workerSkill.version.digest).toBe(imp1.value.version.digest);
    expect(workerSkill.selectionSource).toBe('current');

    const contentV2 = await readWorkspaceSkillContentOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'alpha-skill',
      digest: imp2.value.version.digest,
      path: 'SKILL.md',
    });
    expect(Buffer.from(contentV2.contentBase64, 'base64').toString('utf8')).toContain('v2 body');

    const diff = await diffWorkspaceSkillVersionsOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'alpha-skill',
      baseDigest: imp1.value.version.digest,
      candidateDigest: imp2.value.version.digest,
    });
    expect(diff.changes).toHaveLength(1);

    const pinned = await pinSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        skillId: 'alpha-skill',
        digest: imp2.value.version.digest,
        expectedPinDigest: null,
      },
    });
    expect(pinned.value.revision).toBe(3);

    const workerPinned = await readWorkerSkillOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'alpha-skill',
    });
    expect(workerPinned.version.digest).toBe(imp2.value.version.digest);
    expect(workerPinned.selectionSource).toBe('pin');

    // 2. Light App definition import + instantiate + export on SQLite with zero catalog.json.
    const tokenId = allocateEntityId('tok');
    const lightAppCaller: AdmittedOperationContext = {
      kind: 'public',
      modelRole: null,
      authentication: { credentialKind: 'token', credentialId: tokenId },
      actor: { kind: 'token', userId: ownerId, tokenScope: 'server-admin', tokenId },
      actorRef: { kind: 'user', id: ownerId },
      caller: { kind: 'user', userId: ownerId, isDeploymentAdministrator: true },
      scope: { kind: 'workspace', workspaceId },
    };
    const defOps = createDefinitionOperations(dataRoot);
    const kernelOps = createKernelOperations(dataRoot, () => false);
    const proposal: OperationInput<'catalog.light-app-import'> = {
      workspaceId,
      requestId: randomUUID(),
      entryId: 'notes',
      expectedRevision: 3,
      selectDefault: true,
      displayName: 'Notes',
      definition: {
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Notes',
        purpose: 'Track notes.',
        references: [],
        collections: [
          {
            name: 'entries',
            type: 'base',
            description: 'Entries.',
            fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
            indexes: [],
          },
        ],
      },
    };
    const importedDef = await defOps['catalog.light-app-import'](proposal, lightAppCaller);
    expect(importedDef.revision).toBe(4);
    const exportedDef = await defOps['catalog.light-app-export'](
      { workspaceId, entryId: 'notes' },
      lightAppCaller
    );
    expect(exportedDef.entry.id).toBe('notes');
    const instantiated = await kernelOps['kernel.apps.instantiate'](
      { workspaceId, entryId: 'notes', requestId: randomUUID() },
      lightAppCaller
    );
    expect(instantiated.definitionSource).toEqual({
      entryId: 'notes',
      digest: importedDef.version.digest,
    });
    assertNoCatalogJson(dataRoot, workspaceId);

    // 3. Server MCP + Workspace MCP + shared MCP masking + HTTP headers in digest + restore clearing
    //    personActions EVEN ON AN ALREADY-DISABLED MCP binding.
    const dHeaderA = digestMcpConfig(
      { kind: 'http', endpoint: 'https://mcp.example.com/v1', headers: { 'X-Route': 'a' } },
      null
    );
    const dHeaderB = digestMcpConfig(
      { kind: 'http', endpoint: 'https://mcp.example.com/v1', headers: { 'X-Route': 'b' } },
      null
    );
    expect(dHeaderA).not.toBe(dHeaderB);

    const serverMcp = await createServerMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'shared-mcp',
        displayName: 'Shared MCP',
        allowedTools: ['read_item'],
        declaration: {
          kind: 'http',
          endpoint: 'https://shared.example.com/mcp',
          headers: { 'X-Tenant': 'shared' },
        },
      },
    });
    expect(serverMcp.value.revision).toBe(1);

    const serverBindingOn = await updateServerMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 1,
        mcpId: 'shared-mcp',
        bindingRevision: 1,
        allowedTools: ['read_item'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    expect(serverBindingOn.value.revision).toBe(2);

    // Workspace tool servers join Server + Workspace SQLite catalogs cleanly (zero catalog.json).
    const joinedBeforeMask = await readToolServersOffMain(dataRoot, workspaceId, adminCaller);
    expect(joinedBeforeMask.servers.map((s) => s.id)).toEqual(['shared-mcp']);

    // Mask shared MCP in Workspace.
    const masked = await setSharedMcpDisabledOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 4,
        mcpId: 'shared-mcp',
        disabled: true,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    expect(masked.value.revision).toBe(5);
    const joinedAfterMask = await readToolServersOffMain(dataRoot, workspaceId, adminCaller);
    expect(joinedAfterMask.servers).toEqual([]);

    // Workspace MCP with enabled: false STILL carrying personActions -> restore MUST clear personActions!
    const wsMcp = await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 5,
        id: 'local-mcp',
        displayName: 'Local MCP',
        allowedTools: ['read_note'],
        declaration: {
          kind: 'http',
          endpoint: 'https://local.example.com/mcp',
          headers: { 'X-Route': 'v1' },
        },
      },
    });
    expect(wsMcp.value.revision).toBe(6);

    const wsMcpDisabledWithPerson = await updateMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 6,
        mcpId: 'local-mcp',
        bindingRevision: 1,
        allowedTools: ['read_note'],
        enabled: false,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
        personActions: {
          tools: [
            {
              name: 'read_note',
              effect: 'read',
              definition: {
                name: 'read_note',
                description: 'Read note',
                inputSchema: { type: 'object', properties: {} },
              },
            },
          ],
          credentialBindings: [],
        },
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    expect(wsMcpDisabledWithPerson.value.revision).toBe(7);

    // Export from SQLite directly (zero catalog.json).
    const wsSql = sqlHandle(fixture.workspace);
    const exported = projectCatalogExportInTx(
      wsSql,
      join(dataRoot, 'workspaces', workspaceId, 'catalog'),
      wsOwner
    );
    expect(exported.catalog.skills.entries.map((e) => e.id)).toEqual(['alpha-skill']);
    expect(exported.catalog.lightApps.entries.map((e) => e.id)).toEqual(['notes']);
    expect(exported.payloads).toHaveLength(2);

    // Restore projection reports empty SQLite cleanly (catalog-missing, no targets), fails closed
    // on damaged SQLite and bad tx, and reports disabled MCP carrying personActions on populated SQLite.
    const emptyFixture = createStorageFixture([ownerId]);
    fixtures.push(emptyFixture);
    expect(
      projectSupplyToolResetInTx(sqlHandle(emptyFixture.workspace) as never, {
        kind: 'workspace',
        workspaceId: emptyFixture.workspaceId,
      })
    ).toEqual({
      available: true,
      reason: 'catalog-missing',
      catalogRevision: 0,
      catalogDigest: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    });
    expect(
      projectSupplyToolResetInTx(sqlHandle(emptyFixture.core) as never, { kind: 'server' })
    ).toEqual({
      available: true,
      reason: 'catalog-missing',
      catalogRevision: 0,
      catalogDigest: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    });
    // Corrupt ONLY supply_disabled_shared_mcp on a copy of a populated SQLite catalog -> fails closed with proof-unverified.
    const damagedFixture = createStorageFixture([ownerId]);
    fixtures.push(damagedFixture);
    const damagedWsOwner: ResourceCatalogOwner = {
      kind: 'workspace',
      workspaceId: damagedFixture.workspaceId,
    };
    const damagedWsSql = sqlHandle(damagedFixture.workspace);
    initializeConfigRevisionInTx(damagedWsSql, supplyCatalogKindDescriptor, {
      key: supplyCatalogConfigKey(damagedWsOwner),
      origin: 'admitted-import',
      document: {
        schemaVersion: 2,
        scope: 'workspace',
        skills: { entries: [], versions: [], pins: [] },
        mcp: { entries: [], versions: [], bindings: [], disabledServerIds: ['shared-a'] },
        plugins: { entries: [], versions: [], installations: [] },
        connectors: { entries: [], versions: [] },
        lightApps: { entries: [], versions: [], pins: [] },
      },
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'gen_1',
      reason: 'Seed workspace supply catalog before simulating digest corruption',
    });
    damagedFixture.workspace
      .prepare(`UPDATE supply_disabled_shared_mcp SET server_id = 'tampered'`)
      .run();
    expect(projectSupplyToolResetInTx(damagedWsSql as never, damagedWsOwner)).toEqual({
      available: false,
      reason: 'proof-unverified',
      catalogRevision: null,
      catalogDigest: null,
      enabledTargets: [],
      disabledTargets: [],
      keptTargets: [],
    });

    expect(projectSupplyToolResetInTx({} as never, wsOwner)).toMatchObject({
      available: false,
      reason: 'proof-unverified',
      catalogRevision: null,
      catalogDigest: null,
    });
    const srvKey = supplyCatalogConfigKey({ kind: 'server' });
    const beforeRestoreHead = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey);
    const resetProjection = projectSupplyToolResetInTx(wsSql as never, wsOwner);
    expect(resetProjection.available).toBe(true);
    expect(resetProjection.reason).toBe('confirmed');
    expect(resetProjection.catalogDigest).toBe(beforeRestoreHead?.documentDigest ?? null);
    expect(resetProjection.disabledTargets).toEqual([
      expect.objectContaining({
        targetKind: 'mcp',
        targetId: 'local-mcp',
        audiences: { workers: false, people: true },
        action: 'disable',
      }),
    ]);

    const srvHeadBefore = readConfigHeadInTx(
      sqlHandle(fixture.core),
      supplyCatalogKindDescriptor,
      srvKey
    );
    const serverResetProj = await projectServerCatalogToolResetOffMain(dataRoot, adminCaller);
    expect(serverResetProj.available).toBe(true);
    expect(serverResetProj.reason).toBe('confirmed');
    expect(serverResetProj.catalogDigest).toBe(srvHeadBefore?.documentDigest ?? null);
    expect(serverResetProj.disabledTargets).toEqual([
      expect.objectContaining({
        targetKind: 'mcp',
        targetId: 'shared-mcp',
        audiences: { workers: true, people: false },
        action: 'disable',
      }),
    ]);

    // Read actual Workspace generation via its Core registry owner and execute restore deactivation
    // on SQLite -> clears personActions even on already-disabled MCP and records real generation!
    const wsGenRow = fixture.core
      .prepare(`SELECT active_db_generation FROM workspace_registry WHERE workspace_id = ?`)
      .get(workspaceId) as { readonly active_db_generation: number | null } | undefined;
    expect(wsGenRow?.active_db_generation).toBeGreaterThan(0);
    const wsTargetGeneration = String(wsGenRow!.active_db_generation!);
    const restoreRequestId = randomUUID();
    const deactivated = disableSupplyToolsOnRestoreInTx({
      tx: wsSql as never,
      owner: wsOwner,
      now: '2026-12-28T10:00:00.000Z',
      actor: { kind: 'user', id: ownerId },
      requestId: restoreRequestId,
      targetGeneration: wsTargetGeneration,
    });
    expect(deactivated).toEqual([{ targetKind: 'mcp', targetId: 'local-mcp' }]);
    const afterRestoreHead = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey);
    const afterRestoreHeadState = readSupplyCatalogHeadStateInTx(wsSql, wsOwner);
    expect(afterRestoreHead?.decisionId).toBeNull();
    expect(afterRestoreHead?.targetGeneration).toBe(wsTargetGeneration);
    expect(afterRestoreHead?.documentDigest).toBe(afterRestoreHeadState.documentDigest);
    const restoreAuditRow = fixture.workspace
      .prepare(
        `SELECT audit_event_id, action, request_id, outcome, actor_json, delegated_by_json, permission_decision_id
         FROM audit_events WHERE audit_event_id = ?`
      )
      .get(afterRestoreHead!.auditEventId) as
      | {
          readonly audit_event_id: string;
          readonly action: string;
          readonly request_id: string;
          readonly outcome: string;
          readonly actor_json: string;
          readonly delegated_by_json: string | null;
          readonly permission_decision_id: string | null;
        }
      | undefined;
    expect(restoreAuditRow).toEqual({
      audit_event_id: afterRestoreHead!.auditEventId,
      action: 'workspace.restore.supply-deactivate',
      request_id: restoreRequestId,
      outcome: 'succeeded',
      actor_json: JSON.stringify(SUPPLY_RESTORE_SYSTEM_ACTOR),
      delegated_by_json: JSON.stringify([{ kind: 'user', id: ownerId }]),
      permission_decision_id: null,
    });
    const afterRestore = readSupplyCatalogDocumentInTx(wsSql, wsOwner);
    const localBindingAfterRestore = afterRestore.mcp.bindings.find(
      (b) => b.entryId === 'local-mcp'
    );
    expect(localBindingAfterRestore?.enabled).toBe(false);
    expect(localBindingAfterRestore?.personActions).toBeUndefined();
    expect(localBindingAfterRestore?.revision).toBe(3);

    // Verify supplyCopy.verify succeeds on SQLite-only restored copy with zero catalog.json.
    supplyCopy[0]!.verify!({
      workspaceId,
      root: join(dataRoot, 'workspaces', workspaceId),
      tx: wsSql as never,
      files: new Set<string>(),
      restored: true,
    } as never);

    // Removing a Skill refuses ID reuse; removing a Server MCP clears binding & tombstones.
    const removedSkill = await removeSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: afterRestore.revision,
        skillId: 'alpha-skill',
      },
    });
    expect(removedSkill.value.revision).toBe(afterRestore.revision + 1);
    await expect(
      importSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        publicInput: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: removedSkill.value.revision,
          activate: false,
          displayName: 'Alpha Skill',
          id: 'alpha-skill',
        },
        tree: skillTree('alpha-skill', 'v3 after remove'),
      })
    ).rejects.toThrow();

    const removedServerMcp = await removeServerMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 2,
        mcpId: 'shared-mcp',
      },
    });
    expect(removedServerMcp.value.revision).toBe(3);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(removedSkill.value.revision);
    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('preserves V1 export after inactive V2 addition, keeps masks/history on rollback, and preserves connector source-only vs disable->re-enable binding_revision', async () => {
    const { fixture, ownerId, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const srvOwner: ResourceCatalogOwner = { kind: 'server' };
    const wsOwner: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
    const srvKey = supplyCatalogConfigKey(srvOwner);
    const wsKey = supplyCatalogConfigKey(wsOwner);

    // 1. Server Connector: stage V1 -> select (binding_revision 1) -> stage inactive V2 (source-only: binding_revision stays 1!)
    //    -> disable (2) -> re-enable (3).
    const conn: ConnectorConnection = {
      kind: 'http-openapi',
      connectionId: 'records-primary',
      endpoint: SAMPLE_CONNECTOR_ENDPOINT,
      accountId: 'acct-1',
      connectionValues: { orgSlug: 'org-1' },
      workspaceIds: [workspaceId],
      audiences: { people: true, workers: false },
      grants: {},
    };
    const declV1 = sampleConnectorDecl('Records v1');
    const v1ProposalDigest = computeConnectorProposalDigest({
      entryId: 'records',
      endpoint: SAMPLE_CONNECTOR_ENDPOINT,
      declaration: declV1,
    });
    const staged1 = await stageConnectorOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        catalogScope: srvOwner,
        requestId: randomUUID(),
        expectedRevision: 0,
        entryId: 'records',
        declaration: declV1,
        proposedEndpoint: SAMPLE_CONNECTOR_ENDPOINT,
        expectedProposalDigest: v1ProposalDigest,
      },
    });
    const selected1 = await selectConnectorOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        catalogScope: srvOwner,
        requestId: randomUUID(),
        expectedRevision: staged1.value.revision,
        entryId: 'records',
        versionDigest: staged1.value.versionDigest,
        connection: conn,
        expectedProposalDigest: v1ProposalDigest,
      },
      authorized: true,
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    const srvSql = sqlHandle(fixture.core);
    const rev1Head = readSupplyCatalogHeadStateInTx(srvSql, srvOwner);
    const v1ExportBefore = supplyCatalogKindDescriptor.formatExportText(rev1Head.document!);
    expect(rev1Head.document!.connectors.entries[0]!.binding?.revision).toBe(1);

    // Stage inactive V2 -> V1 historical revision export remains byte-exact, and binding_revision stays 1!
    const declV2 = sampleConnectorDecl('Records v2 inactive');
    const staged2 = await stageConnectorOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        catalogScope: srvOwner,
        requestId: randomUUID(),
        expectedRevision: selected1.value.revision,
        entryId: 'records',
        declaration: declV2,
        proposedEndpoint: SAMPLE_CONNECTOR_ENDPOINT,
        expectedProposalDigest: computeConnectorProposalDigest({
          entryId: 'records',
          endpoint: SAMPLE_CONNECTOR_ENDPOINT,
          declaration: declV2,
        }),
      },
    });
    const rev1ReadBack = readConfigRevisionInTx(
      srvSql,
      supplyCatalogKindDescriptor,
      srvKey,
      rev1Head.revisionId!
    );
    expect(supplyCatalogKindDescriptor.formatExportText(rev1ReadBack!.document!)).toBe(
      v1ExportBefore
    );
    const afterStage2 = await readServerCatalogOffMain(dataRoot, adminCaller);
    expect(afterStage2.connectors?.entries[0]?.binding?.revision).toBe(1);

    // Disable -> re-enable advances binding_revision 1 -> 2 -> 3.
    const disabled = await disableOrRemoveConnectorOffMain(dataRoot, {
      kind: 'disable',
      caller: adminCaller,
      sender: adminSender,
      command: {
        catalogScope: srvOwner,
        requestId: randomUUID(),
        expectedRevision: staged2.value.revision,
        entryId: 'records',
      },
    });
    const reenabled = await selectConnectorOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        catalogScope: srvOwner,
        requestId: randomUUID(),
        expectedRevision: disabled.value.revision,
        entryId: 'records',
        versionDigest: staged1.value.versionDigest,
        connection: conn,
        expectedProposalDigest: v1ProposalDigest,
      },
      authorized: true,
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    expect(reenabled.value.revision).toBe(5);
    const afterReenable = await readServerCatalogOffMain(dataRoot, adminCaller);
    expect(afterReenable.connectors?.entries[0]?.binding?.revision).toBe(3);

    // 2. Rollback after removal + mask + newer entry preserves tombstones, local masks, later versions,
    //    and advances MCP binding_revision from CURRENT predecessor.
    const wsSql = sqlHandle(fixture.workspace);
    const m1 = await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'mcp-keep',
        displayName: 'Keep MCP',
        allowedTools: ['read_a'],
        declaration: { kind: 'http', endpoint: 'https://keep.example.com/mcp', headers: {} },
      },
    });
    const m2 = await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: m1.value.revision,
        id: 'mcp-gone',
        displayName: 'Gone MCP',
        allowedTools: ['read_b'],
        declaration: { kind: 'http', endpoint: 'https://gone.example.com/mcp', headers: {} },
      },
    });
    const historicalHead = readSupplyCatalogHeadStateInTx(wsSql, wsOwner);

    const removedM2 = await removeMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: m2.value.revision,
        mcpId: 'mcp-gone',
      },
    });
    const maskedShared = await setSharedMcpDisabledOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: removedM2.value.revision,
        mcpId: 'shared-masked',
        disabled: true,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: maskedShared.value.revision,
        id: 'mcp-newer',
        displayName: 'Newer MCP',
        allowedTools: ['read_c'],
        declaration: { kind: 'http', endpoint: 'https://newer.example.com/mcp', headers: {} },
      },
    });
    const currentHead = readSupplyCatalogHeadStateInTx(wsSql, wsOwner);
    const rolledDoc = buildSupplyCatalogRollbackDocument({
      current: currentHead.document!,
      historicalTarget: historicalHead.document!,
    });
    // Removed ID stays removed, local mask stays, newer entry stays, binding_revision advances from current!
    expect(rolledDoc.mcp.entries.find((e) => e.id === 'mcp-gone')?.availability).toBe('removed');
    expect(rolledDoc.mcp.disabledServerIds).toContain('shared-masked');
    expect(rolledDoc.mcp.entries.find((e) => e.id === 'mcp-newer')?.availability).toBe('available');
    expect(rolledDoc.mcp.bindings.find((b) => b.entryId === 'mcp-keep')?.revision).toBe(2);

    // Publishing rollback succeeds cleanly on config_revisions spine.
    const rbAudit = allocateEntityId('aud');
    publishConfigRevisionInTx(wsSql, supplyCatalogKindDescriptor, {
      key: wsKey,
      expectedRevisionId: currentHead.revisionId,
      document: rolledDoc,
      proposer: { kind: 'user', id: ownerId },
      reason: 'Rollback test',
      decisionId: rbAudit,
      auditEventId: rbAudit,
      publishedAt: '2026-12-28T10:05:00.000Z',
      targetGeneration: '1',
      requestKey: `rollback:${randomUUID()}`,
      inputHash: sha256CanonicalJson({ rollback: true }),
    });
    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('enforces candidate submitter/owner withdrawal, atomic promotion, zero-revision rejection/withdrawal, purge protection of both digests, damaged retained refusal, and exact reimport with first origin', async () => {
    const { fixture, memberId, adminCaller, memberCaller, adminSender, memberSender } =
      setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const wsOwner: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
    const wsKey = supplyCatalogConfigKey(wsOwner);
    const wsSql = sqlHandle(fixture.workspace);

    // Import Skill v1 (active default).
    const imp1 = await importSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      publicInput: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        activate: true,
        displayName: 'Skill One',
        id: 'skill-one',
      },
      tree: skillTree('skill-one', 'original v1'),
    });
    const v1Digest = imp1.value.version.digest;
    const v1CreatedAt = imp1.value.version.createdAt;
    const v1Producer = imp1.value.version.producer;

    // Member submits candidate v2 (producer = agent, submitter = member).
    const sub1 = await submitSkillCandidateOffMain(dataRoot, {
      caller: memberCaller,
      sender: memberSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        skillId: 'skill-one',
        baseDigest: v1Digest,
        summary: 'Propose v2',
      },
      tree: skillTree('skill-one', 'candidate v2'),
      producer: { kind: 'agent', id: 'worker-agent-1' },
      uploadedSourceId: null,
      evidenceRefs: ['ev:1', 'ev:2'],
    });
    const cand1Id = sub1.value.candidate.id;
    const v2Digest = sub1.value.candidate.candidateDigest;
    expect(sub1.value.revision).toBe(2);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(2);

    // BOTH baseDigest (v1) AND candidateDigest (v2) resist purge while candidate is proposed!
    await expect(
      purgeSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          skillId: 'skill-one',
          digest: v1Digest,
        },
      })
    ).rejects.toThrow();
    await expect(
      purgeSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          skillId: 'skill-one',
          digest: v2Digest,
        },
      })
    ).rejects.toThrow();

    // Non-submitter non-owner CANNOT withdraw; submitter CAN withdraw with ZERO new config_revisions!
    const thirdUserId = allocateEntityId('usr');
    fixture.workspace
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES (?, ?, 'active', '2026-12-22T00:00:00.000Z', 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
      )
      .run(workspaceId, thirdUserId);
    await expect(
      withdrawSkillCandidateOffMain(dataRoot, {
        caller: { kind: 'user', userId: thirdUserId, isDeploymentAdministrator: false },
        sender: {
          actor: { kind: 'user', id: thirdUserId },
          authentication: { credentialKind: 'session', credentialId: null },
        },
        command: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          candidateId: cand1Id,
        },
        configurationOwner: false,
      })
    ).rejects.toThrow();

    const withdrawn = await withdrawSkillCandidateOffMain(dataRoot, {
      caller: memberCaller,
      sender: memberSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        candidateId: cand1Id,
      },
      configurationOwner: false,
    });
    expect(withdrawn.value.revision).toBe(2);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(2); // ZERO new standing revisions!

    // Submit candidate v3 and REJECT -> ZERO new config_revisions!
    const sub2 = await submitSkillCandidateOffMain(dataRoot, {
      caller: memberCaller,
      sender: memberSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        skillId: 'skill-one',
        baseDigest: v1Digest,
        summary: 'Propose v3 to reject',
      },
      tree: skillTree('skill-one', 'candidate v3'),
      producer: { kind: 'user', id: memberId },
      uploadedSourceId: null,
      evidenceRefs: ['ev:3'],
    });
    expect(sub2.value.revision).toBe(3);
    const rejected = await decideSkillCandidateOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 3,
        candidateId: sub2.value.candidate.id,
        decision: 'rejected',
        expectedCurrentDigest: v1Digest,
      },
    });
    expect(rejected.value.revision).toBe(3);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(3); // ZERO new standing revisions!

    // Submit candidate v4 and PROMOTE -> atomically advances supply.catalog/default AND marks promoted!
    const sub3 = await submitSkillCandidateOffMain(dataRoot, {
      caller: memberCaller,
      sender: memberSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 3,
        skillId: 'skill-one',
        baseDigest: v1Digest,
        summary: 'Propose v4 to promote',
      },
      tree: skillTree('skill-one', 'candidate v4 promoted'),
      producer: { kind: 'user', id: memberId },
      uploadedSourceId: null,
      evidenceRefs: ['ev:4'],
    });
    expect(sub3.value.revision).toBe(4);
    const v4Digest = sub3.value.candidate.candidateDigest;
    const promoted = await decideSkillCandidateOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 4,
        candidateId: sub3.value.candidate.id,
        decision: 'promoted',
        expectedCurrentDigest: v1Digest,
      },
    });
    expect(promoted.value.revision).toBe(5);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(5);

    const catAfterPromote = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, adminCaller);
    expect(catAfterPromote.skills.entries.find((e) => e.id === 'skill-one')?.currentDigest).toBe(
      v4Digest
    );
    expect(
      catAfterPromote.skills.candidates.find((c) => c.id === sub3.value.candidate.id)?.disposition
    ).toBe('promoted');

    // Payload-only purge of old v1 -> ZERO new config_revisions!
    const purgeReqId = randomUUID();
    const purged = await purgeSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: purgeReqId,
        expectedRevision: 5,
        skillId: 'skill-one',
        digest: v1Digest,
      },
    });
    expect(purged.value.revision).toBe(5);
    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(5); // ZERO new standing revisions!
    expect(
      inspectSkillPayloadStateInTx(wsSql, {
        entryId: 'skill-one',
        digest: v1Digest,
        bytesPresentAndVerified: false,
      })
    ).toBe('purged');

    // Purged version metadata stays readable, content fails as resource_unavailable (distinct from recovery_required).
    const v1Meta = await readWorkspaceSkillVersionOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'skill-one',
      digest: v1Digest,
    });
    expect(v1Meta.contentState).toBe('purged');
    await expect(
      readWorkspaceSkillContentOffMain(dataRoot, {
        caller: adminCaller,
        workspaceId,
        entryId: 'skill-one',
        digest: v1Digest,
        path: 'SKILL.md',
      })
    ).rejects.toMatchObject({ code: 'resource_unavailable' });

    // Exact reimport of purged v1 restores retained bytes AND preserves FIRST origin!
    const reimported = await importSkillOffMain(dataRoot, {
      caller: memberCaller,
      sender: memberSender,
      publicInput: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 5,
        activate: false,
        displayName: 'Skill One',
        id: 'skill-one',
      },
      tree: skillTree('skill-one', 'original v1'),
    });
    expect(reimported.value.version.digest).toBe(v1Digest);
    expect(reimported.value.version.createdAt).toBe(v1CreatedAt);
    expect(reimported.value.version.producer).toEqual(v1Producer);
    expect(reimported.value.version.contentState).toBe('retained');

    // Damaged/missing retained bytes on v2 NEVER infer purged: refuses as recovery_required / CatalogIntegrityError!
    rmSync(skillSnapshotPath(dataRoot, workspaceId, 'skill-one', v2Digest), {
      recursive: true,
      force: true,
    });
    expect(
      inspectSkillPayloadStateInTx(wsSql, {
        entryId: 'skill-one',
        digest: v2Digest,
        bytesPresentAndVerified: false,
      })
    ).toBe('integrity-failure');
    await expect(
      readWorkspaceSkillContentOffMain(dataRoot, {
        caller: adminCaller,
        workspaceId,
        entryId: 'skill-one',
        digest: v2Digest,
        path: 'SKILL.md',
      })
    ).rejects.toMatchObject({ code: 'recovery_required' });
    expect(() =>
      projectCatalogExportInTx(wsSql, join(dataRoot, 'workspaces', workspaceId, 'catalog'), wsOwner)
    ).toThrow(CatalogIntegrityError);

    // Expired receipt (> 7 days) replays exact prior result from SQLite audit_events + supply.catalog,
    // and conflicting input on same requestId refuses with IdempotencyKeyConflictError!
    const replayReqId = randomUUID();
    const sel = await selectSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: replayReqId,
        expectedRevision: reimported.value.revision,
        skillId: 'skill-one',
        digest: v1Digest,
        expectedCurrentDigest: v4Digest,
      },
    });
    const oldCreatedAtMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const oldCreatedAt = new Date(oldCreatedAtMs).toISOString();
    const oldExpiresAt = new Date(oldCreatedAtMs + 7 * 24 * 60 * 60 * 1000).toISOString();
    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests SET created_at = ?, expires_at = ? WHERE request_id = ?`
      )
      .run(oldCreatedAt, oldExpiresAt, replayReqId);
    fixture.workspace
      .prepare(`UPDATE audit_events SET created_at = ? WHERE request_id = ?`)
      .run(oldCreatedAt, replayReqId);
    const replayedAfterExpiry = await selectSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: replayReqId,
        expectedRevision: reimported.value.revision,
        skillId: 'skill-one',
        digest: v1Digest,
        expectedCurrentDigest: v4Digest,
      },
    });
    expect(replayedAfterExpiry.replayed).toBe(true);
    expect(replayedAfterExpiry.value.revision).toBe(sel.value.revision);

    await expect(
      selectSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          workspaceId,
          requestId: replayReqId,
          expectedRevision: reimported.value.revision,
          skillId: 'skill-one',
          digest: v4Digest,
          expectedCurrentDigest: v4Digest,
        },
      })
    ).rejects.toThrow(IdempotencyKeyConflictError);

    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('supports stopped conversion: refuses uncertain legacy markers, preserves terminal candidates & null submitter without reopening, and serves converted roots with zero catalog.json', async () => {
    const { fixture, ownerId, memberId, adminCaller, memberCaller, adminSender, memberSender } =
      setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const wsOwner: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
    const srvOwner: ResourceCatalogOwner = { kind: 'server' };
    const wsSql = sqlHandle(fixture.workspace);
    const srvSql = sqlHandle(fixture.core);

    // 1. Arrange a legacy catalog.json with an UNCONFIRMED publication marker (interrupted commit).
    //    verifyLegacyCatalogPublicationMarkersInTx MUST refuse with recovery_required without mutating source!
    const legacyDir = join(dataRoot, 'legacy-predecessor');
    mkdirSync(legacyDir, { recursive: true });
    const legacyImported = importWorkspaceSkill({
      activate: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      dataRoot: legacyDir,
      displayName: 'Legacy Skill',
      expectedRevision: 0,
      id: 'legacy-skill',
      producer: { kind: 'user', id: ownerId },
      publicationAuditAdmissionId: allocateEntityId('aud'),
      tree: skillTree('legacy-skill', 'legacy body'),
      workspaceId,
    });
    const legacyPath = resourceCatalogDocumentPath(legacyDir, wsOwner);
    const strictRead = readResourceCatalogAt(legacyPath, wsOwner);
    expect(strictRead.skills.entries[0]!.id).toBe('legacy-skill');
    expect(() =>
      verifyLegacyCatalogPublicationMarkersInTx(wsSql as never, {
        owner: wsOwner,
        catalog: strictRead,
        catalogExists: true,
        check: 'stopped-conversion-check',
      })
    ).toThrow(StorageOperationRefusalError);

    // 2. Convert legacy Workspace + Server documents into SQLite via stopped-conversion interfaces,
    //    including a terminal rejected candidate AND a proposed legacy candidate with submitter: null.
    const convertedDoc: ResourceCatalogDocument = {
      ...strictRead,
      publicationAuditRefs: undefined,
    };
    const wsV2 = convertLegacyCatalogDocumentToSupplyV2(convertedDoc);
    initializeConfigRevisionInTx(wsSql, supplyCatalogKindDescriptor, {
      key: supplyCatalogConfigKey(wsOwner),
      origin: 'admitted-import',
      document: wsV2,
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T09:00:00.000Z',
      targetGeneration: '1',
      reason: 'Stopped A1 conversion import',
    });
    importLegacySkillPayloadStateInTx(wsSql, {
      entryId: 'legacy-skill',
      digest: legacyImported.version.digest,
      contentState: 'retained',
    });
    // Copy the immutable Skill snapshot tree into the converted root (zero catalog.json!).
    const convertedTree = importWorkspaceSkill({
      activate: true,
      baseCatalog: {
        ...convertedDoc,
        revision: 0,
        skills: { entries: [], versions: [], pins: [], candidates: [] },
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      dataRoot,
      displayName: 'Legacy Skill',
      expectedRevision: 0,
      id: 'legacy-skill',
      persist: false,
      producer: { kind: 'user', id: ownerId },
      tree: skillTree('legacy-skill', 'legacy body'),
      workspaceId,
    });
    expect(convertedTree.version.digest).toBe(legacyImported.version.digest);

    const terminalCandId = allocateEntityId('cand');
    const terminalAuditId = allocateEntityId('aud');
    importLegacySkillCandidateInTx(wsSql, {
      id: terminalCandId,
      entryId: 'legacy-skill',
      producer: { kind: 'user', id: memberId },
      submitter: { kind: 'user', id: memberId },
      summary: 'Already rejected before conversion',
      createdAt: '2026-12-01T00:01:00.000Z',
      baseDigest: legacyImported.version.digest,
      candidateDigest: legacyImported.version.digest,
      disposition: 'rejected',
      decisionAuditRef: terminalAuditId,
      decider: { kind: 'user', id: ownerId },
      decidedAt: '2026-12-01T00:02:00.000Z',
      evidenceRefs: ['ev:legacy-1', 'ev:legacy-2'],
    });

    const nullSubmitterCandId = allocateEntityId('cand');
    importLegacySkillCandidateInTx(wsSql, {
      id: nullSubmitterCandId,
      entryId: 'legacy-skill',
      producer: { kind: 'user', id: memberId },
      submitter: null,
      summary: 'Historical candidate with unknown submitter',
      createdAt: '2026-12-01T00:03:00.000Z',
      baseDigest: legacyImported.version.digest,
      candidateDigest: legacyImported.version.digest,
      disposition: 'proposed',
      decisionAuditRef: null,
      decider: null,
      decidedAt: null,
      evidenceRefs: ['ev:null-sub'],
    });

    // Also initialize Server catalog in core.sqlite via stopped-conversion interface.
    initializeConfigRevisionInTx(srvSql, supplyCatalogKindDescriptor, {
      key: supplyCatalogConfigKey(srvOwner),
      origin: 'admitted-import',
      document: convertLegacyCatalogDocumentToSupplyV2({
        schemaVersion: 1,
        scope: 'server',
        revision: 1,
        skills: { entries: [], versions: [], pins: [], candidates: [] },
        mcp: {
          entries: [
            {
              id: 'converted-srv-mcp',
              displayName: 'Converted Server MCP',
              availability: 'available',
              currentVersionDigest: digestMcpConfig(
                { kind: 'http', endpoint: 'https://conv.example.com/mcp', headers: {} },
                null
              ),
            },
          ],
          versions: [
            {
              entryId: 'converted-srv-mcp',
              digest: digestMcpConfig(
                { kind: 'http', endpoint: 'https://conv.example.com/mcp', headers: {} },
                null
              ),
              digestFormat: 'openkit-mcp-config-v1',
              createdAt: '2026-12-01T00:00:00.000Z',
              declaration: { kind: 'http', endpoint: 'https://conv.example.com/mcp', headers: {} },
              packageRootDigest: null,
              pluginVersionDigest: null,
              provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
              publisherLabel: null,
            },
          ],
          bindings: [],
          disabledServerIds: [],
        },
        plugins: { entries: [], versions: [], installations: [] },
        lightApps: { entries: [], versions: [], pins: [] },
      }),
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-28T09:00:00.000Z',
      targetGeneration: '1',
      reason: 'Stopped A1 server conversion import',
    });

    assertNoCatalogJson(dataRoot, workspaceId);

    // 3. Exercise LIVE Storage Worker callers directly on the converted Server & Workspace root!
    const liveServer = await readServerCatalogOffMain(dataRoot, adminCaller);
    expect(liveServer.revision).toBe(1);
    expect(liveServer.mcp.entries.map((e) => e.id)).toEqual(['converted-srv-mcp']);

    const stagedSrvV2 = await stageServerMcpVersionOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 1,
        mcpId: 'converted-srv-mcp',
        displayName: 'Converted Server MCP',
        allowedTools: ['read_item'],
        declaration: { kind: 'http', endpoint: 'https://conv-v2.example.com/mcp', headers: {} },
      },
    });
    expect(stagedSrvV2.value.revision).toBe(2);

    const liveWsSkill = await readWorkerSkillOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'legacy-skill',
    });
    expect(liveWsSkill.version.digest).toBe(legacyImported.version.digest);

    // Terminal candidate is NOT reopened: attempting to promote or withdraw it refuses!
    await expect(
      decideSkillCandidateOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          candidateId: terminalCandId,
          decision: 'promoted',
          expectedCurrentDigest: legacyImported.version.digest,
        },
      })
    ).rejects.toThrow();

    // Legacy null-submitter candidate grants NO withdrawal right to member (even though member is producer!),
    // while configuration owner CAN withdraw it with ZERO new config_revisions!
    await expect(
      withdrawSkillCandidateOffMain(dataRoot, {
        caller: memberCaller,
        sender: memberSender,
        command: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          candidateId: nullSubmitterCandId,
        },
        configurationOwner: false,
      })
    ).rejects.toThrow();

    const ownerWithdrewNullSubmitter = await withdrawSkillCandidateOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        candidateId: nullSubmitterCandId,
      },
      configurationOwner: true,
    });
    expect(ownerWithdrewNullSubmitter.value.revision).toBe(1);
    expect(ownerWithdrewNullSubmitter.value.evidenceRefs).toEqual(['ev:null-sub']);

    // Also verify selectMcpOffMain works on SQLite root (exercises workspace MCP select).
    const wsMcp = await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        id: 'ws-mcp',
        displayName: 'WS MCP',
        allowedTools: ['read_a'],
        declaration: { kind: 'http', endpoint: 'https://ws.example.com/mcp', headers: {} },
      },
    });
    const selWsMcp = await selectMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: wsMcp.value.revision,
        mcpId: 'ws-mcp',
        digest: wsMcp.value.versionDigest,
        expectedCurrentDigest: wsMcp.value.versionDigest,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    expect(selWsMcp.value.revision).toBe(wsMcp.value.revision + 1);
    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('keeps Supply writes atomic inside one SQLite transaction: rolled-back tx leaves no head or selection even if snapshot bytes exist on disk', async () => {
    const { fixture, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const wsKey = supplyCatalogConfigKey({ kind: 'workspace', workspaceId });

    // Arm an INSERT-only expression index in `onAfterAdmit` (AFTER Commit 1 durable admission
    // commits, BEFORE Commit 2 runs). Unlike a trigger on protected `idempotency_requests` (which
    // fails connection admission in `control-store.ts`), SQLite evaluates this index ONLY at the
    // `INSERT INTO idempotency_requests` inside Commit 2 after disk staging and SQLite publication.
    let admitHookCalls = 0;
    const failedReqId = randomUUID();
    let caughtError: unknown;
    try {
      await importSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        publicInput: {
          workspaceId,
          requestId: failedReqId,
          expectedRevision: 0,
          activate: true,
          displayName: 'Atomic Skill',
          id: 'atomic-skill',
        },
        tree: skillTree('atomic-skill', 'atomic body'),
        onAfterAdmit: () => {
          admitHookCalls += 1;
          fixture.workspace.exec(
            `CREATE INDEX refuse_receipt
             ON idempotency_requests(json_extract(command_name, '$.name'))
             WHERE command_name = 'catalog.skill-import'`
          );
        },
      });
    } catch (error) {
      caughtError = error;
    }

    // Prove Commit 1 ran and Commit 2 reached receipt INSERT and failed with commit-unknown.
    expect(admitHookCalls).toBe(1);
    expect(caughtError).toBeInstanceOf(ControlStoreWorkerError);
    expect(caughtError).toMatchObject({
      code: 'commit-unknown',
      commit: 'unknown',
    });

    // Separate earlier durable admission (Commit 1) persisted, while Commit 2 rolled back cleanly
    // with the failed receipt INSERT: zero completion audit, zero receipt, zero supply.catalog rows.
    const admissionRows = fixture.workspace
      .prepare(
        `SELECT action, outcome FROM audit_events
         WHERE request_id = ? AND action = 'catalog.skill-import.admit'`
      )
      .all(failedReqId) as Array<{ readonly action: string; readonly outcome: string }>;
    expect(admissionRows).toEqual([{ action: 'catalog.skill-import.admit', outcome: 'succeeded' }]);

    const completionCount = (
      fixture.workspace
        .prepare(
          `SELECT COUNT(*) AS count FROM audit_events
           WHERE request_id = ? AND action = 'catalog.skill-import'`
        )
        .get(failedReqId) as { readonly count: number }
    ).count;
    expect(completionCount).toBe(0);

    const receiptCount = (
      fixture.workspace
        .prepare(`SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?`)
        .get(failedReqId) as { readonly count: number }
    ).count;
    expect(receiptCount).toBe(0);

    expect(countSupplyRevisions(fixture.workspace, wsKey)).toBe(0);
    for (const table of [
      'config_heads',
      'supply_versions',
      'supply_entries',
      'supply_revision_versions',
      'supply_skill_inventory',
      'supply_payload_state',
    ] as const) {
      const count = (
        fixture.workspace.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
          readonly count: number;
        }
      ).count;
      expect(count, `expected 0 rows in ${table} after Commit 2 rollback`).toBe(0);
    }

    // Staged Skill snapshot bytes WERE written on disk inside Commit 2 handler before the receipt
    // INSERT aborted — proving Commit 2 handler executed AND that unreferenced disk bytes alone
    // confer zero catalog selection or Worker visibility.
    const stagedSkillDir = join(
      dataRoot,
      'workspaces',
      workspaceId,
      'catalog',
      'skill-snapshots',
      'atomic-skill'
    );
    expect(existsSync(stagedSkillDir)).toBe(true);
    const stagedDigests = readdirSync(stagedSkillDir);
    expect(stagedDigests).toHaveLength(1);
    expect(existsSync(join(stagedSkillDir, stagedDigests[0]!, 'SKILL.md'))).toBe(true);

    const afterRollback = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, adminCaller);
    expect(afterRollback.revision).toBe(0);
    expect(afterRollback.skills.entries).toEqual([]);
    expect(afterRollback.skills.versions).toEqual([]);
    await expect(
      readWorkerSkillOffMain(dataRoot, {
        caller: adminCaller,
        workspaceId,
        entryId: 'atomic-skill',
      })
    ).rejects.toThrow();
    assertNoCatalogJson(dataRoot, workspaceId);

    // Drop the fault index and verify replay consequences through the real owner:
    // 1) Replaying the SAME failed requestId fails closed (`recovery_required`) on the prior
    //    Commit 1 admission without selecting the Skill or mutating the catalog.
    fixture.workspace.exec(`DROP INDEX refuse_receipt`);
    await expect(
      importSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        publicInput: {
          workspaceId,
          requestId: failedReqId,
          expectedRevision: 0,
          activate: true,
          displayName: 'Atomic Skill',
          id: 'atomic-skill',
        },
        tree: skillTree('atomic-skill', 'atomic body'),
      })
    ).rejects.toMatchObject({
      code: 'recovery_required',
    });
    const afterSameIdReplay = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, adminCaller);
    expect(afterSameIdReplay.revision).toBe(0);
    expect(afterSameIdReplay.skills.entries).toEqual([]);

    // 2) Retrying with a FRESH requestId succeeds cleanly and serves the exact digest.
    const succeeded = await importSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      publicInput: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        activate: true,
        displayName: 'Atomic Skill',
        id: 'atomic-skill',
      },
      tree: skillTree('atomic-skill', 'atomic body'),
    });
    expect(succeeded.value.revision).toBe(1);
    const workerSkill = await readWorkerSkillOffMain(dataRoot, {
      caller: adminCaller,
      workspaceId,
      entryId: 'atomic-skill',
    });
    expect(workerSkill.version.digest).toBe(succeeded.value.version.digest);
    expect(`sha256:${stagedDigests[0]}`).toBe(succeeded.value.version.digest);
    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('enforces SUP-RESTORE-DECISION-VIA-AUDIT-1228 (9003) automatic Supply deactivation: NULL decision_id, same-tx system Audit, simultaneous Channel+Supply restore, Server whole-restore, negatives, and rollback', async () => {
    const { fixture, ownerId, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const wsOwner: ResourceCatalogOwner = { kind: 'workspace', workspaceId };
    const wsKey = supplyCatalogConfigKey(wsOwner);
    const srvOwner: ResourceCatalogOwner = { kind: 'server' };
    const srvKey = supplyCatalogConfigKey(srvOwner);
    const wsSql = sqlHandle(fixture.workspace);
    const coreSql = sqlHandle(fixture.core);

    // Seed enabled Workspace MCP + enabled Server MCP through the live off-Main owners.
    const wsMcp = await createMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'restore-mcp',
        displayName: 'Restore MCP',
        allowedTools: ['search_docs'],
        declaration: { kind: 'http', endpoint: 'https://restore.example.com/mcp', headers: {} },
      },
    });
    await updateMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: wsMcp.value.revision,
        mcpId: 'restore-mcp',
        bindingRevision: 1,
        allowedTools: ['search_docs'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
        personActions: {
          tools: [
            {
              name: 'search_docs',
              effect: 'read',
              definition: {
                name: 'search_docs',
                description: 'Search docs',
                inputSchema: { type: 'object', properties: {} },
              },
            },
          ],
          credentialBindings: [],
        },
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    const srvMcp = await createServerMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'srv-restore-mcp',
        displayName: 'Server Restore MCP',
        allowedTools: ['lookup'],
        declaration: { kind: 'http', endpoint: 'https://srv-restore.example.com/mcp', headers: {} },
      },
    });
    await updateServerMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: srvMcp.value.revision,
        mcpId: 'srv-restore-mcp',
        bindingRevision: 1,
        allowedTools: ['lookup'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });

    // 1) Production caller (`supplyCopy[0].restore`) with real WorkspaceRestore.targetGeneration.
    const restoreReqId1 = randomUUID();
    const wsRoot = join(dataRoot, 'workspaces', workspaceId);
    const restoreBeforeHead = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)!;
    const restoreObj = {
      copy: {
        workspaceId,
        root: wsRoot,
        tx: wsSql as never,
        restored: true,
      },
      targetGeneration: '2',
      replaced: null,
      replacedRoot: wsRoot,
      now: '2026-12-28T11:00:00.000Z',
      restoredBy: { userId: ownerId, requestId: restoreReqId1 },
    } as unknown as WorkspaceRestore;
    supplyCopy[0]!.restore?.(restoreObj);
    // Verification passes on the restored copy (all enabled targets + personActions cleared).
    supplyCopy[0]!.verify?.(restoreObj.copy);
    const afterProdHead = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)!;
    expect(afterProdHead.predecessorId).toBe(restoreBeforeHead.revisionId);
    expect(afterProdHead.decisionId).toBeNull();
    expect(afterProdHead.targetGeneration).toBe('2');
    const prodAudit = fixture.workspace
      .prepare(
        `SELECT audit_event_id, action, request_id, outcome, actor_json, delegated_by_json, permission_decision_id
         FROM audit_events WHERE audit_event_id = ?`
      )
      .get(afterProdHead.auditEventId) as {
      readonly audit_event_id: string;
      readonly action: string;
      readonly request_id: string;
      readonly outcome: string;
      readonly actor_json: string;
      readonly delegated_by_json: string | null;
      readonly permission_decision_id: string | null;
    };
    expect(prodAudit).toEqual({
      audit_event_id: afterProdHead.auditEventId,
      action: 'workspace.restore.supply-deactivate',
      request_id: restoreReqId1,
      outcome: 'succeeded',
      actor_json: JSON.stringify(SUPPLY_RESTORE_SYSTEM_ACTOR),
      delegated_by_json: JSON.stringify([{ kind: 'user', id: ownerId }]),
      permission_decision_id: null,
    });
    const bindingAfterProd = readSupplyCatalogDocumentInTx(wsSql, wsOwner).mcp.bindings.find(
      (b) => b.entryId === 'restore-mcp'
    );
    expect(bindingAfterProd?.enabled).toBe(false);
    expect(bindingAfterProd?.personActions).toBeUndefined();

    // 2) Simultaneous Channel refusal + Supply deactivation in ONE SQLite transaction sharing ONE
    //    genuine initiating restore Policy decision ID (9003): BOTH succeed with zero unique-index
    //    collision, BOTH config_revisions rows have decision_id IS NULL, and BOTH distinct same-tx
    //    system Audits link to the exact initiating Policy decision ID!
    const wsDocBeforeMulti = readSupplyCatalogDocumentInTx(wsSql, wsOwner);
    const wsBindBeforeMulti = wsDocBeforeMulti.mcp.bindings.find(
      (b) => b.entryId === 'restore-mcp'
    )!;
    await updateMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: wsDocBeforeMulti.revision,
        mcpId: 'restore-mcp',
        bindingRevision: wsBindBeforeMulti.revision,
        allowedTools: ['search_docs'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    const settingsKey: ConfigEntityKey = {
      scopeKind: 'workspace',
      ownerId: workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const settingsInitAudit = prepareAuditEvent({
      workspaceId,
      action: 'workspace.settings.init',
      category: 'system',
      actor: { kind: 'system', id: 'test-init', responsibleUserId: null },
      requestId: randomUUID(),
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      summary: 'Seed workspace settings allowing channels.',
      now: new Date('2026-12-28T11:05:00.000Z'),
    });
    appendAuditEvent(wsSql as never, settingsInitAudit);
    initializeConfigRevisionInTx(wsSql, workspaceSettingsKindDescriptor, {
      key: settingsKey,
      document: workspaceSettingsKindDescriptor.parseDocument({ schemaVersion: 2 }, settingsKey)
        .document,
      origin: 'shipped-defaults',
      auditEventId: settingsInitAudit.id,
      publishedAt: '2026-12-28T11:05:00.000Z',
      targetGeneration: '1',
    });

    const sharedRestoreReqId = randomUUID();
    const sharedInitiatingDecisionId = allocateEntityId('pd');
    const channelAudit = prepareAuditEvent({
      workspaceId,
      action: 'workspace.channels.keep-refusal',
      category: 'command',
      actor: WORKSPACE_RESTORE_CHANNEL_SYSTEM_ACTOR,
      delegatedBy: [{ kind: 'user', id: ownerId }],
      permissionDecisionId: sharedInitiatingDecisionId,
      requestId: sharedRestoreReqId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      summary: 'Keep channel refusal on restore.',
      now: new Date('2026-12-28T11:10:00.000Z'),
    });

    const multiKeyResult = controlStoreFor(fixture.workspace).write((tx) => {
      const channelOutcome = keepChannelRefusalInSql({
        stagedTx: tx,
        workspaceId,
        targetGeneration: '3',
        actor: { kind: 'user', id: ownerId },
        requestId: sharedRestoreReqId,
        decisionId: sharedInitiatingDecisionId,
        auditEventId: channelAudit.id,
        publishedAt: '2026-12-28T11:10:00.000Z',
        replacedState: { channels: 'off', hasOpenRefusal: false, liveBlocked: false },
        onRecordKeepRefusalAudit: () => appendAuditEvent(tx, channelAudit),
      });
      const supplyDisabled = disableSupplyToolsOnRestoreInTx({
        tx,
        owner: wsOwner,
        now: '2026-12-28T11:10:00.000Z',
        actor: { kind: 'user', id: ownerId },
        requestId: sharedRestoreReqId,
        targetGeneration: '3',
        initiatingDecisionId: sharedInitiatingDecisionId,
        actionPrefix: 'workspace.restore.supply-deactivate',
      });
      return { channelOutcome, supplyDisabled };
    });

    expect(multiKeyResult.channelOutcome.addedRefusal).toBe(true);
    expect(multiKeyResult.supplyDisabled).toEqual([{ targetKind: 'mcp', targetId: 'restore-mcp' }]);
    const settingsAfterMulti = readConfigHeadInTx(
      wsSql,
      workspaceSettingsKindDescriptor,
      settingsKey
    )!;
    const supplyAfterMulti = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)!;
    expect(settingsAfterMulti.decisionId).toBeNull();
    expect(supplyAfterMulti.decisionId).toBeNull();
    expect(settingsAfterMulti.auditEventId).not.toBe(supplyAfterMulti.auditEventId);
    expect(settingsAfterMulti.targetGeneration).toBe('3');
    expect(supplyAfterMulti.targetGeneration).toBe('3');

    const linkedAudits = fixture.workspace
      .prepare(
        `SELECT audit_event_id, action, permission_decision_id FROM audit_events
         WHERE audit_event_id IN (?, ?) ORDER BY action`
      )
      .all(settingsAfterMulti.auditEventId, supplyAfterMulti.auditEventId) as Array<{
      readonly audit_event_id: string;
      readonly action: string;
      readonly permission_decision_id: string | null;
    }>;
    expect(linkedAudits).toEqual([
      {
        audit_event_id: settingsAfterMulti.auditEventId,
        action: 'workspace.channels.keep-refusal',
        permission_decision_id: sharedInitiatingDecisionId,
      },
      {
        audit_event_id: supplyAfterMulti.auditEventId,
        action: 'workspace.restore.supply-deactivate',
        permission_decision_id: sharedInitiatingDecisionId,
      },
    ]);

    // 3) Server-scoped whole-restore deactivation with real deploymentId & synthetic CLI requestId.
    const deploymentId = allocateEntityId('dep');
    const srvDisabled = controlStoreFor(fixture.core).write((tx) =>
      disableSupplyToolsOnRestoreInTx({
        tx,
        owner: srvOwner,
        now: '2026-12-28T11:15:00.000Z',
        actor: { kind: 'system', id: 'backup-restore', responsibleUserId: null },
        requestId: 'backup-restore:bk_9003:server',
        targetGeneration: deploymentId,
        actionPrefix: 'backup.restore.supply-deactivate',
      })
    );
    expect(srvDisabled).toEqual([{ targetKind: 'mcp', targetId: 'srv-restore-mcp' }]);
    const srvAfter = readConfigHeadInTx(coreSql, supplyCatalogKindDescriptor, srvKey)!;
    expect(srvAfter.decisionId).toBeNull();
    expect(srvAfter.targetGeneration).toBe(deploymentId);
    const srvAudit = fixture.core
      .prepare(
        `SELECT action, request_id, actor_json, permission_decision_id
         FROM audit_events WHERE audit_event_id = ?`
      )
      .get(srvAfter.auditEventId) as {
      readonly action: string;
      readonly request_id: string | null;
      readonly actor_json: string;
      readonly permission_decision_id: string | null;
    };
    expect(srvAudit).toEqual({
      action: 'backup.restore.supply-deactivate',
      request_id: null,
      actor_json: JSON.stringify({ kind: 'system', id: 'backup-restore', responsibleUserId: null }),
      permission_decision_id: null,
    });

    // 4) Negative controls: widening/re-enablement, invented aud_ decision, zero targetGeneration,
    //    missing/wrong-action Audit, and ordinary publication rejecting null decision.
    const curWsDoc = readSupplyCatalogDocumentInTx(wsSql, wsOwner);
    const reEnabledDoc: ResourceCatalogDocument = {
      ...curWsDoc,
      mcp: {
        ...curWsDoc.mcp,
        bindings: curWsDoc.mcp.bindings.map((b) =>
          b.entryId === 'restore-mcp' ? { ...b, enabled: true, revision: b.revision + 1 } : b
        ),
      },
    };
    const negReqId = randomUUID();
    const negAudit = prepareAuditEvent({
      workspaceId,
      action: 'workspace.restore.supply-deactivate',
      category: 'command',
      actor: SUPPLY_RESTORE_SYSTEM_ACTOR,
      requestId: negReqId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      summary: 'Negative narrowing control audit.',
      now: new Date('2026-12-28T11:20:00.000Z'),
    });
    appendAuditEvent(wsSql as never, negAudit);

    // 4a. Re-enabling a disabled MCP binding is refused 403.
    expect(() =>
      publishAutomaticRestoreSupplyDeactivationInTx(wsSql, {
        owner: wsOwner,
        expectedRevision: curWsDoc.revision,
        document: reEnabledDoc,
        systemActor: SUPPLY_RESTORE_SYSTEM_ACTOR,
        restoreCause: 'Attempted illegal re-enablement',
        restoreRequestId: negReqId,
        initiatingDecisionId: null,
        auditEventId: negAudit.id,
        publishedAt: '2026-12-28T11:20:00.000Z',
        targetGeneration: '3',
        requestKey: `neg-reenable:${negReqId}`,
        inputHash: sha256CanonicalJson({ neg: 'reenable' }),
      })
    ).toThrow(/widening|re-enabl|deactivat|narrow|forbidden/i);

    // 4b. Zero targetGeneration refused 409 before any write.
    expect(() =>
      disableSupplyToolsOnRestoreInTx({
        tx: wsSql as never,
        owner: wsOwner,
        now: '2026-12-28T11:20:00.000Z',
        actor: { kind: 'user', id: ownerId },
        requestId: randomUUID(),
        targetGeneration: '0',
      })
    ).toThrow(/targetGeneration/i);

    // 4c. Invented aud_* as initiatingDecisionId refused before writing any revision.
    expect(() =>
      publishAutomaticRestoreSupplyDeactivationInTx(wsSql, {
        owner: wsOwner,
        expectedRevision: curWsDoc.revision,
        document: reEnabledDoc,
        systemActor: SUPPLY_RESTORE_SYSTEM_ACTOR,
        restoreCause: 'Attempted invented aud_ decision',
        restoreRequestId: negReqId,
        initiatingDecisionId: allocateEntityId('aud'),
        auditEventId: negAudit.id,
        publishedAt: '2026-12-28T11:20:00.000Z',
        targetGeneration: '3',
        requestKey: `neg-aud-dec:${negReqId}`,
        inputHash: sha256CanonicalJson({ neg: 'aud-dec' }),
      })
    ).toThrow(/initiatingDecisionId|Audit/i);
    const curBindBeforeRollback = curWsDoc.mcp.bindings.find((b) => b.entryId === 'restore-mcp')!;
    await updateMcpBindingOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: curWsDoc.revision,
        mcpId: 'restore-mcp',
        bindingRevision: curBindBeforeRollback.revision,
        allowedTools: ['search_docs'],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 15_000,
      },
      reviewPolicy: async () => ({ writes: 0, restrictions: [] }),
    });
    const enabledBeforeRollback = readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)!;
    const enabledDocBeforeRollback = readSupplyCatalogDocumentInTx(wsSql, wsOwner);
    expect(() =>
      controlStoreFor(fixture.workspace).write((tx) =>
        disableSupplyToolsOnRestoreInTx({
          tx,
          owner: wsOwner,
          now: '2026-12-28T11:25:00.000Z',
          actor: { kind: 'user', id: ownerId },
          requestId: randomUUID(),
          targetGeneration: '4',
          initiatingDecisionId: allocateEntityId('aud'),
        })
      )
    ).toThrow();
    expect(readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)?.revisionId).toBe(
      enabledBeforeRollback.revisionId
    );

    // 4d. Missing Audit and wrong-action Audit are refused 409 before writing any revision.
    const deactivatedCandidate: ResourceCatalogDocument = {
      ...enabledDocBeforeRollback,
      mcp: {
        ...enabledDocBeforeRollback.mcp,
        bindings: enabledDocBeforeRollback.mcp.bindings.map((b) =>
          b.entryId === 'restore-mcp' ? { ...b, enabled: false, revision: b.revision + 1 } : b
        ),
      },
    };
    expect(() =>
      publishAutomaticRestoreSupplyDeactivationInTx(wsSql, {
        owner: wsOwner,
        expectedRevision: enabledDocBeforeRollback.revision,
        document: deactivatedCandidate,
        systemActor: SUPPLY_RESTORE_SYSTEM_ACTOR,
        restoreCause: 'Missing audit control',
        restoreRequestId: randomUUID(),
        initiatingDecisionId: null,
        auditEventId: allocateEntityId('aud'),
        publishedAt: '2026-12-28T11:25:00.000Z',
        targetGeneration: '4',
        requestKey: `neg-missing-audit:${randomUUID()}`,
        inputHash: sha256CanonicalJson({ neg: 'missing-audit' }),
      })
    ).toThrow(/same-transaction system Audit/i);

    const wrongActionReqId = randomUUID();
    const wrongActionAudit = prepareAuditEvent({
      workspaceId,
      action: 'workspace.update',
      category: 'command',
      actor: SUPPLY_RESTORE_SYSTEM_ACTOR,
      requestId: wrongActionReqId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      summary: 'Wrong action for supply deactivation.',
      now: new Date('2026-12-28T11:25:00.000Z'),
    });
    appendAuditEvent(wsSql as never, wrongActionAudit);
    expect(() =>
      publishAutomaticRestoreSupplyDeactivationInTx(wsSql, {
        owner: wsOwner,
        expectedRevision: enabledDocBeforeRollback.revision,
        document: deactivatedCandidate,
        systemActor: SUPPLY_RESTORE_SYSTEM_ACTOR,
        restoreCause: 'Wrong action audit control',
        restoreRequestId: wrongActionReqId,
        initiatingDecisionId: null,
        auditEventId: wrongActionAudit.id,
        publishedAt: '2026-12-28T11:25:00.000Z',
        targetGeneration: '4',
        requestKey: `neg-wrong-action:${wrongActionReqId}`,
        inputHash: sha256CanonicalJson({ neg: 'wrong-action' }),
      })
    ).toThrow(/not permitted for supply-deactivation/i);
    expect(readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)?.revisionId).toBe(
      enabledBeforeRollback.revisionId
    );

    // 4e. Unrelated edit alongside deactivation is refused 403 by narrowing verification.
    const unrelatedEditAudit = prepareAuditEvent({
      workspaceId,
      action: 'workspace.restore.supply-deactivate',
      category: 'command',
      actor: SUPPLY_RESTORE_SYSTEM_ACTOR,
      requestId: negReqId,
      outcome: 'succeeded',
      resource: `workspace:${workspaceId}`,
      summary: 'Unrelated edit narrowing control.',
      now: new Date('2026-12-28T11:25:00.000Z'),
    });
    appendAuditEvent(wsSql as never, unrelatedEditAudit);
    const unrelatedEditDoc: ResourceCatalogDocument = {
      ...deactivatedCandidate,
      mcp: {
        ...deactivatedCandidate.mcp,
        entries: deactivatedCandidate.mcp.entries.map((e) =>
          e.id === 'restore-mcp' ? { ...e, displayName: 'Tampered Name' } : e
        ),
      },
    };
    expect(() =>
      publishAutomaticRestoreSupplyDeactivationInTx(wsSql, {
        owner: wsOwner,
        expectedRevision: enabledDocBeforeRollback.revision,
        document: unrelatedEditDoc,
        systemActor: SUPPLY_RESTORE_SYSTEM_ACTOR,
        restoreCause: 'Attempted unrelated edit during restore deactivation',
        restoreRequestId: negReqId,
        initiatingDecisionId: null,
        auditEventId: unrelatedEditAudit.id,
        publishedAt: '2026-12-28T11:25:00.000Z',
        targetGeneration: '4',
        requestKey: `neg-unrelated-edit:${randomUUID()}`,
        inputHash: sha256CanonicalJson({ neg: 'unrelated-edit' }),
      })
    ).toThrow(/only disable|unrelated|forbidden|narrow|deactivat/i);
    expect(readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)?.revisionId).toBe(
      enabledBeforeRollback.revisionId
    );

    // 5) Transactional rollback: aborting INSERT ON config_revisions rolls back BOTH the
    //    pre-inserted same-tx system Audit AND the Supply revision atomically!
    const rollbackReqId = randomUUID();
    fixture.workspace.exec(
      `CREATE TEMP TRIGGER abort_supply_auto_restore_rev BEFORE INSERT ON config_revisions
       WHEN NEW.kind = 'supply.catalog'
       BEGIN SELECT RAISE(ABORT, 'simulated_supply_restore_rev_abort'); END;`
    );
    try {
      expect(() =>
        controlStoreFor(fixture.workspace).write((tx) =>
          disableSupplyToolsOnRestoreInTx({
            tx,
            owner: wsOwner,
            now: '2026-12-28T11:30:00.000Z',
            actor: { kind: 'user', id: ownerId },
            requestId: rollbackReqId,
            targetGeneration: '4',
          })
        )
      ).toThrow(/simulated_supply_restore_rev_abort/);
    } finally {
      fixture.workspace.exec(`DROP TRIGGER IF EXISTS temp.abort_supply_auto_restore_rev;`);
    }
    expect(readConfigHeadInTx(wsSql, supplyCatalogKindDescriptor, wsKey)?.revisionId).toBe(
      enabledBeforeRollback.revisionId
    );
    const rolledBackAuditCount = (
      fixture.workspace
        .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE request_id = ?`)
        .get(rollbackReqId) as { readonly count: number }
    ).count;
    expect(rolledBackAuditCount).toBe(0);
    assertNoCatalogJson(dataRoot, workspaceId);
  });

  it('refuses Server, Workspace, Promotion, and Light App Supply writes on unconverted or mixed roots before admission, file staging, or head creation (P1, S2 §§4.6,5.4)', async () => {
    const { fixture, ownerId, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const tokenId = allocateEntityId('tok');
    const lightAppCaller: AdmittedOperationContext = {
      kind: 'public',
      modelRole: null,
      authentication: { credentialKind: 'token', credentialId: tokenId },
      actor: { kind: 'token', userId: ownerId, tokenScope: 'server-admin', tokenId },
      actorRef: { kind: 'user', id: ownerId },
      caller: { kind: 'user', userId: ownerId, isDeploymentAdministrator: true },
      scope: { kind: 'workspace', workspaceId },
    };
    const defOps = createDefinitionOperations(dataRoot);
    const p1LightAppDefinition = {
      format: 'openkit.light-app' as const,
      schemaVersion: 1 as const,
      title: 'P1 Notes',
      purpose: 'P1 root-authority Light App definition.',
      references: [],
      collections: [
        {
          name: 'notes',
          type: 'base' as const,
          description: 'Notes.',
          fields: [{ name: 'title', type: 'text' as const, required: true, description: 'Title.' }],
          indexes: [],
        },
      ],
    };
    const serverJsoncPath = legacyMixedServerConfigPath(dataRoot);
    const bootJsoncPath = bootConfigPath(dataRoot);
    const wsCatalogDir = join(dataRoot, 'workspaces', workspaceId, 'catalog');

    const countRows = (db: Database.Database, sql: string, ...params: unknown[]): number =>
      (db.prepare(sql).get(...params) as { readonly count: number }).count;

    // 1) Unconverted predecessor root: config/server.jsonc present, zero config_heads rows.
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(serverJsoncPath, JSON.stringify({ schemaVersion: 1, mode: 'server' }), 'utf8');

    const serverReqId = randomUUID();
    await expect(
      createServerMcpOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          requestId: serverReqId,
          expectedRevision: 0,
          id: 'p1-server-mcp',
          displayName: 'P1 Server MCP',
          allowedTools: ['read_item'],
          declaration: { kind: 'http', endpoint: 'https://p1.example.com/mcp', headers: {} },
        },
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'unconverted_root_requires_stopped_conversion',
    });

    const skillReqId = randomUUID();
    await expect(
      importSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        publicInput: {
          workspaceId,
          requestId: skillReqId,
          expectedRevision: 0,
          activate: true,
          displayName: 'P1 Unconverted Skill',
          id: 'p1-skill',
        },
        tree: skillTree('p1-skill', 'must not stage on unconverted root'),
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'unconverted_root_requires_stopped_conversion',
    });

    const lightAppReqId = randomUUID();
    await expect(
      defOps['catalog.light-app-import'](
        {
          workspaceId,
          requestId: lightAppReqId,
          entryId: 'p1-notes',
          expectedRevision: 0,
          selectDefault: true,
          displayName: 'P1 Notes',
          definition: p1LightAppDefinition,
        },
        lightAppCaller
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'unconverted_root_requires_stopped_conversion',
    });

    // Zero residual heads, admissions, completions, receipts, or staged files across both scopes.
    expect(countRows(fixture.core, 'SELECT COUNT(*) AS count FROM config_heads')).toBe(0);
    expect(countRows(fixture.workspace, 'SELECT COUNT(*) AS count FROM config_heads')).toBe(0);
    expect(
      countRows(
        fixture.core,
        'SELECT COUNT(*) AS count FROM audit_events WHERE request_id = ?',
        serverReqId
      )
    ).toBe(0);
    expect(
      countRows(
        fixture.workspace,
        'SELECT COUNT(*) AS count FROM audit_events WHERE request_id IN (?, ?)',
        skillReqId,
        lightAppReqId
      )
    ).toBe(0);
    expect(
      countRows(
        fixture.core,
        'SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?',
        serverReqId
      )
    ).toBe(0);
    expect(
      countRows(
        fixture.workspace,
        'SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id IN (?, ?)',
        skillReqId,
        lightAppReqId
      )
    ).toBe(0);
    expect(existsSync(wsCatalogDir)).toBe(false);

    // 2) Mixed-root boundary with config/boot.jsonc beside config/server.jsonc refuses with 409 unconverted_mixed_root.
    writeFileSync(bootJsoncPath, JSON.stringify({ schemaVersion: 1, mode: 'server' }), 'utf8');
    await expect(
      createServerMcpOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          requestId: randomUUID(),
          expectedRevision: 0,
          id: 'p1-mixed-server-mcp',
          displayName: 'P1 Mixed Server MCP',
          allowedTools: ['read_item'],
          declaration: { kind: 'http', endpoint: 'https://p1.example.com/mcp', headers: {} },
        },
      })
    ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
    await expect(
      importSkillOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        publicInput: {
          workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          activate: true,
          displayName: 'P1 Mixed Skill',
          id: 'p1-mixed-skill',
        },
        tree: skillTree('p1-mixed-skill', 'must not stage on mixed root'),
      })
    ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
    expect(countRows(fixture.core, 'SELECT COUNT(*) AS count FROM config_heads')).toBe(0);
    expect(countRows(fixture.workspace, 'SELECT COUNT(*) AS count FROM config_heads')).toBe(0);
    expect(existsSync(wsCatalogDir)).toBe(false);

    // 3) Ordinary fresh S2 root (config/server.jsonc absent): Server, Workspace, Candidate submit,
    //    and Light App writes succeed and survive restart cleanly.
    rmSync(serverJsoncPath);
    rmSync(bootJsoncPath);

    const serverOk = await createServerMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: serverReqId,
        expectedRevision: 0,
        id: 'p1-server-mcp',
        displayName: 'P1 Server MCP',
        allowedTools: ['read_item'],
        declaration: { kind: 'http', endpoint: 'https://p1.example.com/mcp', headers: {} },
      },
    });
    expect(serverOk.value.revision).toBe(1);

    const skillOk = await importSkillOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      publicInput: {
        workspaceId,
        requestId: skillReqId,
        expectedRevision: 0,
        activate: true,
        displayName: 'P1 Fresh Skill',
        id: 'p1-skill',
      },
      tree: skillTree('p1-skill', 'v1 fresh body'),
    });
    expect(skillOk.value.revision).toBe(1);

    const lightAppOk = await defOps['catalog.light-app-import'](
      {
        workspaceId,
        requestId: lightAppReqId,
        entryId: 'p1-notes',
        expectedRevision: 1,
        selectDefault: true,
        displayName: 'P1 Notes',
        definition: p1LightAppDefinition,
      },
      lightAppCaller
    );
    expect(lightAppOk.revision).toBe(2);

    const submittedCand = await submitSkillCandidateOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 2,
        skillId: 'p1-skill',
        baseDigest: skillOk.value.version.digest,
        summary: 'Candidate for promotion root-authority check',
      },
      producer: { kind: 'user', id: ownerId },
      uploadedSourceId: randomUUID(),
      evidenceRefs: ['ev:p1-promote'],
      tree: skillTree('p1-skill', 'v2 candidate body'),
    });
    expect(submittedCand.value.revision).toBe(3);

    // Restart boundary: close direct test handles before draining the Storage Worker cleanly,
    // then verify the fresh S2 root boots cleanly and reads persisted Server + Workspace Supply.
    fixture.workspace.close();
    fixture.core.close();
    await shutdownCoreStorageClient(dataRoot, { drain: true });
    expect(loadBootConfig({ dataRoot, env: {}, explicitMode: 'local' }).launchView.mode).toBe(
      'local'
    );
    const srvAfterRestart = await readServerCatalogOffMain(dataRoot, adminCaller);
    expect(srvAfterRestart.revision).toBe(1);
    const wsAfterRestart = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, adminCaller);
    expect(wsAfterRestart.revision).toBe(3);
    const appAfterRestart = await defOps['catalog.light-app-read'](
      { workspaceId, entryId: 'p1-notes' },
      lightAppCaller
    );
    expect(appAfterRestart.revision).toBe(3);

    // 4) Re-introducing config/server.jsonc beside persisted supply.catalog/default heads (no boot.jsonc)
    //    prevents startup and new writes, including promotion.
    writeFileSync(serverJsoncPath, JSON.stringify({ schemaVersion: 1, mode: 'server' }), 'utf8');
    expect(await hasPersistedS2ConfigHeadsInExistingDbs(dataRoot)).toBe(true);
    expect(() => loadBootConfig({ dataRoot, env: {}, explicitMode: 'local' })).toThrow(
      /unconverted mixed/i
    );

    const promoteReqId = randomUUID();
    await expect(
      decideSkillCandidateOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          workspaceId,
          requestId: promoteReqId,
          expectedRevision: 3,
          candidateId: submittedCand.value.candidate.id,
          decision: 'promoted',
          expectedCurrentDigest: skillOk.value.version.digest,
        },
      })
    ).rejects.toMatchObject({ status: 409, code: 'unconverted_mixed_root' });
    const wsRead = new Database(
      workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
      { readonly: true }
    );
    try {
      expect(
        countRows(
          wsRead,
          'SELECT COUNT(*) AS count FROM audit_events WHERE request_id = ?',
          promoteReqId
        )
      ).toBe(0);
    } finally {
      wsRead.close();
    }

    // A-PRT-105. The completed requests still identify their original results under current authority.
    const replayEvidence = (path: string, owner: ResourceCatalogOwner, requestId: string) => {
      const db = new Database(path, { readonly: true });
      try {
        const head = readSupplyCatalogHeadStateInTx(sqlHandle(db), owner);
        expect(head.revisionId).not.toBeNull();
        const audits = countRows(
          db,
          'SELECT COUNT(*) AS count FROM audit_events WHERE request_id = ?',
          requestId
        );
        const receipts = countRows(
          db,
          'SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?',
          requestId
        );
        expect(audits).toBeGreaterThan(0);
        expect(receipts).toBe(1);
        return {
          head,
          audits,
          receipts,
          payloads: db
            .prepare(
              'SELECT entry_id, digest, content_state FROM supply_payload_state ORDER BY entry_id, digest'
            )
            .all(),
        };
      } finally {
        db.close();
      }
    };
    const serverEvidence = () =>
      replayEvidence(coreDbPath(dataRoot), { kind: 'server' }, serverReqId);
    const appEvidence = () =>
      replayEvidence(
        workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
        { kind: 'workspace', workspaceId },
        lightAppReqId
      );
    const beforeServerReplay = serverEvidence();
    const beforeAppReplay = appEvidence();
    await expect(
      createServerMcpOffMain(dataRoot, {
        caller: adminCaller,
        sender: adminSender,
        command: {
          requestId: serverReqId,
          expectedRevision: 0,
          id: 'p1-server-mcp',
          displayName: 'P1 Server MCP',
          allowedTools: ['read_item'],
          declaration: { kind: 'http', endpoint: 'https://p1.example.com/mcp', headers: {} },
        },
      })
    ).resolves.toStrictEqual({ replayed: true, value: serverOk.value });
    await expect(
      defOps['catalog.light-app-import'](
        {
          workspaceId,
          requestId: lightAppReqId,
          entryId: 'p1-notes',
          expectedRevision: 1,
          selectDefault: true,
          displayName: 'P1 Notes',
          definition: p1LightAppDefinition,
        },
        lightAppCaller
      )
    ).resolves.toStrictEqual(lightAppOk);
    expect(serverEvidence()).toStrictEqual(beforeServerReplay);
    expect(appEvidence()).toStrictEqual(beforeAppReplay);
  });

  it('refuses retired stdio across Server MCP and Workspace catalog public boundaries without disclosing commands while HTTP siblings work (A-SUP-22, Decision 9010)', async () => {
    const { fixture, adminCaller, adminSender } = setupFixture();
    const { dataRoot, workspaceId } = fixture;
    const retiredArg = 'old server.js';

    // 1. Public App API input schemas refuse retired stdio on both Server and Workspace write surfaces
    //    and output schemas cannot carry retired stdio commands/arguments.
    const srvWriteParsed = SERVER_MCP_OPERATION_DEFINITIONS[
      'administration.server-mcp-create'
    ].inputSchema.safeParse({
      requestId: randomUUID(),
      displayName: 'Retired Server Stdio',
      allowedTools: ['read'],
      declaration: { kind: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
      expectedRevision: 0,
    });
    expect(srvWriteParsed.success).toBe(false);
    if (!srvWriteParsed.success) {
      const text = srvWriteParsed.error.issues.map((i) => i.message).join('\n');
      expect(text).not.toContain(retiredArg);
      expect(text).not.toContain('--offline');
    }

    const wsWriteParsed = CATALOG_OPERATION_DEFINITIONS['catalog.mcp-create'].inputSchema.safeParse(
      {
        workspaceId,
        requestId: randomUUID(),
        displayName: 'Retired Workspace Stdio',
        allowedTools: ['read'],
        declaration: { kind: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
        expectedRevision: 0,
      }
    );
    expect(wsWriteParsed.success).toBe(false);
    if (!wsWriteParsed.success) {
      const text = wsWriteParsed.error.issues.map((i) => i.message).join('\n');
      expect(text).not.toContain(retiredArg);
      expect(text).not.toContain('--offline');
    }

    // Worker boundary also refuses retired stdio writes on both Server and Workspace scopes.
    for (const attempt of [
      () =>
        createServerMcpOffMain(dataRoot, {
          caller: adminCaller,
          sender: adminSender,
          command: {
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Retired Server Stdio',
            allowedTools: ['read'],
            declaration: {
              kind: 'stdio',
              command: 'node',
              args: [retiredArg, '--offline'],
            } as never,
          },
        }),
      () =>
        createMcpOffMain(dataRoot, {
          caller: adminCaller,
          sender: adminSender,
          command: {
            workspaceId,
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Retired Workspace Stdio',
            allowedTools: ['read'],
            declaration: {
              kind: 'stdio',
              command: 'node',
              args: [retiredArg, '--offline'],
            } as never,
          },
        }),
    ]) {
      let caught: unknown;
      try {
        await attempt();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      const msg = caught instanceof Error ? caught.message : String(caught);
      expect(msg).not.toContain(retiredArg);
      expect(msg).not.toContain('--offline');
    }

    // 2. Unrelated HTTP Server MCP entry continues to work on Server MCP read/list projections.
    const srvHttp = await createServerMcpOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'healthy-server-http',
        displayName: 'Healthy Server HTTP',
        allowedTools: ['ping'],
        declaration: { kind: 'http', endpoint: 'https://server-mcp.example.test/mcp', headers: {} },
      },
    });
    const srvCatalog = await readServerCatalogOffMain(dataRoot, adminCaller);
    const srvProjected = mcpEntries(srvCatalog);
    expect(srvProjected).toHaveLength(1);
    expect(srvProjected[0]).toMatchObject({ id: srvHttp.value.entry.id, transportKind: 'http' });
    expect(
      SERVER_MCP_OPERATION_DEFINITIONS['administration.server-mcp-list'].outputSchema.safeParse({
        entries: srvProjected,
        revision: srvCatalog.revision,
      }).success
    ).toBe(true);

    // 3. Workspace plugin import with retired stdio + valid HTTP sibling keeps stdio unavailable
    //    with zero command/argument disclosure while the HTTP sibling works on catalog.read.
    const mixedPluginTree = [
      {
        kind: 'file' as const,
        path: 'plugin.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
            name: 'mixed-stdio-http',
            version: '1.0.0',
            description: 'Mixed transport plugin',
          }),
          'utf8'
        ).toString('base64'),
      },
      {
        kind: 'file' as const,
        path: 'skills/helper/SKILL.md',
        contentBase64: Buffer.from(
          '---\nname: helper\ndescription: Helper\n---\nHelper skill.\n',
          'utf8'
        ).toString('base64'),
      },
      {
        kind: 'file' as const,
        path: 'mcp.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: {
              'retired-stdio': { type: 'stdio', command: 'node', args: [retiredArg, '--offline'] },
              'healthy-http': { type: 'streamable-http', url: 'https://ws-mcp.example.test/mcp' },
            },
          }),
          'utf8'
        ).toString('base64'),
      },
    ];
    const imported = await importPluginOffMain(dataRoot, {
      caller: adminCaller,
      sender: adminSender,
      command: {
        workspaceId,
        requestId: randomUUID(),
        expectedRevision: 0,
        install: true,
        tree: mixedPluginTree,
      },
    });
    expect(JSON.stringify(imported.value.diagnostics)).not.toContain(retiredArg);
    expect(JSON.stringify(imported.value.diagnostics)).not.toContain('--offline');

    const wsCatalog = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, adminCaller);
    const wsProjected = mcpEntries(wsCatalog);
    expect(JSON.stringify(wsProjected)).not.toContain(retiredArg);
    expect(JSON.stringify(wsProjected)).not.toContain('--offline');
    expect(wsProjected).toHaveLength(1);
    expect(wsProjected[0]?.id).toBe('healthy-http');
    expect(wsProjected[0]?.versions).toHaveLength(1);
    expect(wsProjected[0]?.versions[0]?.transportKind).toBe('http');
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.read'].outputSchema.safeParse({
        candidates: [],
        mcp: wsProjected,
        plugins: [],
        revision: wsCatalog.revision,
        skills: [],
      }).success
    ).toBe(true);

    // 4. Predecessor SQLite row holding mcp_transport_kind='stdio' fails closed in
    //    readSupplyCatalogDocumentInTx naming the retired entry and removal step without disclosing commands.
    const legacyDb = new Database(':memory:');
    try {
      const legacyTx = sqlHandle(legacyDb);
      ensureConfigSpineSchema(legacyTx, 'server');
      ensureSupplyCatalogSchema(legacyTx, 'server');
      const seeded = initializeConfigRevisionInTx(legacyTx, supplyCatalogKindDescriptor, {
        key: supplyCatalogConfigKey({ kind: 'server' }),
        origin: 'admitted-import',
        document: {
          schemaVersion: 2,
          scope: 'server',
          skills: { entries: [], versions: [], pins: [] },
          mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
          plugins: { entries: [], versions: [], installations: [] },
          connectors: { entries: [], versions: [] },
          lightApps: { entries: [], versions: [], pins: [] },
        },
        auditEventId: 'aud_1',
        publishedAt: '2026-12-28T00:00:00.000Z',
        targetGeneration: 'gen_1',
        reason: 'Seed server catalog before simulating pre-9010 stdio row',
      });
      // Recreate supply_versions without the http-only CHECK to simulate a pre-9010 database row.
      legacyDb.exec(`
        DROP TABLE supply_versions;
        CREATE TABLE supply_versions (
          family TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          format TEXT NOT NULL,
          created_at TEXT NOT NULL,
          producer_kind TEXT,
          producer_id TEXT,
          publisher_label TEXT,
          publisher_version TEXT,
          base_digest TEXT,
          parent_digest TEXT,
          source_locator TEXT,
          source_commit TEXT,
          source_subpath TEXT,
          uploaded_source_id TEXT,
          plugin_version_digest TEXT,
          plugin_member_key TEXT,
          mcp_transport_kind TEXT,
          mcp_endpoint TEXT,
          mcp_package_root_digest TEXT,
          definition_json TEXT,
          schema_version INTEGER NOT NULL,
          extensions_json TEXT,
          PRIMARY KEY (family, entry_id, digest)
        );
      `);
      const digest = `sha256:${'f'.repeat(64)}`;
      legacyDb
        .prepare(
          `INSERT INTO supply_versions (family, entry_id, digest, format, created_at, mcp_transport_kind, schema_version)
           VALUES ('mcp', 'legacy-stdio-row', ?, 'openkit-mcp-config-v1', '2026-12-28T00:00:00.000Z', 'stdio', 1)`
        )
        .run(digest);
      legacyDb
        .prepare(
          `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
           VALUES (?, 'mcp', 'legacy-stdio-row', ?, 0)`
        )
        .run(seeded.revisionId, digest);
      legacyDb
        .prepare(
          `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, selected_digest)
           VALUES (?, 'mcp', 'legacy-stdio-row', 0, 'available', 'Legacy Stdio', ?)`
        )
        .run(seeded.revisionId, digest);

      let sqlReadErr: unknown;
      try {
        readSupplyCatalogDocumentInTx(legacyTx, { kind: 'server' });
      } catch (error) {
        sqlReadErr = error;
      }
      expect(sqlReadErr).toBeDefined();
      const msg = sqlReadErr instanceof Error ? sqlReadErr.message : String(sqlReadErr);
      expect(msg).toContain('legacy-stdio-row');
      expect(msg).toContain('stdio');
      expect(msg).toMatch(/remove/i);
      expect(msg).not.toContain(retiredArg);
      expect(msg).not.toContain('--offline');
    } finally {
      legacyDb.close();
    }
  });
});
