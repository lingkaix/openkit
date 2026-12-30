import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EMPTY_RESOURCE_CATALOG,
  type ResourceCatalogDocument,
  resolveWorkspaceMcpServer,
  type SupplyCatalogConfigV2,
} from '@openkit/config-schema';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type ConfigSqlHandle,
  publishConfigRevisionInTx,
  readConfigHeadIdInTx,
} from '../config/config-spine-sql.js';
import type { StorageReadTx } from '../storage/control-store.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import {
  createMcpConfig,
  joinMcpServers,
  projectEffectiveWorkspaceMcpCatalog,
  updateMcpBinding,
} from './resource-catalog.js';
import {
  convertLegacyCatalogDocumentToSupplyV2,
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from './supply-catalog-sql.js';
import { readServerCatalogOffMain, readWorkspaceCatalogOffMain } from './supply-storage.js';

let template: { dataRoot: string; workspaceId: string; userId: `usr_${string}` };

beforeAll(async () => {
  const fixture = await createLocalWorkspaceFixture();
  await shutdownCoreStorageClient(fixture.dataRoot);
  template = {
    dataRoot: fixture.dataRoot,
    workspaceId: fixture.workspaceId,
    userId: fixture.memberIds[0]! as `usr_${string}`,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { recursive: true, force: true });
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await shutdownCoreStorageClient(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function cloneDataRoot(prefix: string): string {
  const dataRoot = mkdtempSync(join(tmpdir(), prefix));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  roots.push(dataRoot);
  return dataRoot;
}

function wsDbPath(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

function readWorkspaceCatalog(dataRoot: string, workspaceId: string): ResourceCatalogDocument {
  return withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'workspace', workspaceId })
  );
}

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

function readWorkspaceHeadId(dataRoot: string, workspaceId: string): string | null {
  return withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
    readConfigHeadIdInTx(
      toReadOnlyConfigSql(tx),
      supplyCatalogConfigKey({ kind: 'workspace', workspaceId })
    )
  );
}

function publishWorkspaceCatalog(
  dataRoot: string,
  workspaceId: string,
  document: ResourceCatalogDocument
): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId };
  return withStagedDatabaseWrite(wsDbPath(dataRoot, workspaceId), 'workspace', (tx) => {
    const current = readSupplyCatalogHeadStateInTx(tx, owner);
    return publishSupplyCatalogDocumentInTx(tx, {
      owner,
      document,
      proposer: { kind: 'user', id: template.userId },
      reason: 'test workspace catalog publication',
      decisionId: `dec_${randomUUID()}`,
      auditEventId: `aud_${randomUUID()}`,
      publishedAt: '2026-10-16T00:00:00.000Z',
      expectedReadSet: {
        expectedRevision: current.revisionId,
        targetGeneration: 'gen-scope-test',
        dependencies: [],
      },
      resolvedDependencies: [],
      targetGeneration: 'gen-scope-test',
      requestKey: `req_${randomUUID()}`,
      inputHash: `sha256:${'0'.repeat(64)}`,
    }).catalog;
  });
}

function plantBadScopeWorkspaceRevision(
  dataRoot: string,
  workspaceId: string,
  badStanding: Record<string, unknown>
): string {
  const owner = { kind: 'workspace' as const, workspaceId };
  return withStagedDatabaseWrite(wsDbPath(dataRoot, workspaceId), 'workspace', (tx) => {
    const current = readSupplyCatalogHeadStateInTx(tx, owner);
    // write-time-exception: bypass schema validation to store a revision computed with missing or wrong scope
    return publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
      key: current.key,
      document: badStanding as unknown as SupplyCatalogConfigV2,
      proposer: { kind: 'user', id: template.userId },
      reason: 'plant bad-scope catalog revision',
      recordDecision: () => ({
        decisionId: `dec_${randomUUID()}`,
        auditEventId: `aud_${randomUUID()}`,
      }),
      publishedAt: '2026-10-16T00:00:00.000Z',
      expectedReadSet: {
        expectedRevision: current.revisionId,
        targetGeneration: 'gen-scope-test',
        dependencies: [],
      },
      resolvedDependencies: [],
      targetGeneration: 'gen-scope-test',
      requestKey: `req_${randomUUID()}`,
      inputHash: `sha256:${'0'.repeat(64)}`,
    }).revision.revisionId;
  });
}

/** Produces an explicitly scoped Workspace catalog and its independently fixed raw-binding digest. */
function workspaceCatalog() {
  const dataRoot = cloneDataRoot('openkit-catalog-scope-');
  const workspaceId = template.workspaceId;
  const owner = { kind: 'workspace' as const, workspaceId };
  const initial = readWorkspaceCatalog(dataRoot, workspaceId);
  const created = createMcpConfig({
    baseCatalog: initial,
    dataRoot,
    owner,
    id: 'echo',
    displayName: 'Echo',
    expectedRevision: 0,
    createdAt: '2026-10-16T00:00:00.000Z',
    selectCurrent: true,
    allowedTools: ['echo'],
    declaration: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
  });
  const afterCreate = publishWorkspaceCatalog(dataRoot, workspaceId, created.catalog);
  const binding = afterCreate.mcp.bindings[0]!;
  const updated = updateMcpBinding({
    baseCatalog: afterCreate,
    dataRoot,
    owner,
    entryId: 'echo',
    expectedRevision: afterCreate.revision,
    binding: {
      ...binding,
      enabled: true,
      credentialBindings: [
        {
          slot: 'token',
          // This fixed canonical grant is part of the independently calculated digest below.
          vaultGrantId: 'grant_00000000-0000-7a77-8a56-84fc4fb5c8ba',
          sink: { kind: 'header', name: 'Authorization' },
        },
      ],
    },
  });
  const catalog = publishWorkspaceCatalog(dataRoot, workspaceId, updated);
  const headId = readWorkspaceHeadId(dataRoot, workspaceId);
  return { dataRoot, workspaceId, catalog, headId };
}

describe('one scoped resource catalog owner', () => {
  it('observes absent catalogs without creating a Workspace directory', async () => {
    const dataRoot = cloneDataRoot('openkit-catalog-read-only-');
    const workspaceId = testEntityId('ws', 'deleted-workspace');
    await expect(
      readWorkspaceCatalogOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: template.userId,
        isDeploymentAdministrator: false,
        closed: EMPTY_CLOSED_THREADS,
      })
    ).rejects.toThrow();
    const server = await readServerCatalogOffMain(dataRoot, CORE_CALLER);
    joinMcpServers(EMPTY_RESOURCE_CATALOG, server, { schemaVersion: 1, servers: [] });
    expect(existsSync(join(dataRoot, 'workspaces', workspaceId))).toBe(false);
  });

  it('roundtrips explicit Workspace scope without rewriting reads or changing resource identity', () => {
    const f = workspaceCatalog();
    const loaded = readWorkspaceCatalog(f.dataRoot, f.workspaceId);
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(f.headId);
    expect(loaded).toHaveProperty('scope', 'workspace');
    expect(
      resolveWorkspaceMcpServer({
        catalog: projectEffectiveWorkspaceMcpCatalog(loaded),
        serverId: 'echo',
      }).catalogDigest
    ).toBe('sha256:395ed21496f3ffeb99bc4b56026828a206b359001c9872917591015aceba94e6');
    const next = updateMcpBinding({
      baseCatalog: loaded,
      dataRoot: f.dataRoot,
      owner: { kind: 'workspace', workspaceId: f.workspaceId },
      expectedRevision: loaded.revision,
      entryId: 'echo',
      binding: loaded.mcp.bindings[0]!,
    });
    publishWorkspaceCatalog(f.dataRoot, f.workspaceId, next);
    const reopened = readWorkspaceCatalog(f.dataRoot, f.workspaceId);
    expect(reopened.revision).toBe(loaded.revision + 1);
    expect(reopened.mcp.bindings[0]?.revision).toBe(loaded.mcp.bindings[0]!.revision + 1);
    expect(
      resolveWorkspaceMcpServer({
        catalog: projectEffectiveWorkspaceMcpCatalog(reopened),
        serverId: 'echo',
      }).catalogDigest
    ).toBe('sha256:395ed21496f3ffeb99bc4b56026828a206b359001c9872917591015aceba94e6');
  });

  it('rejects missing Workspace scope without converting the catalog', () => {
    const f = workspaceCatalog();
    const badCatalog = { ...f.catalog } as Record<string, unknown>;
    delete badCatalog.scope;
    expect(() =>
      publishWorkspaceCatalog(
        f.dataRoot,
        f.workspaceId,
        badCatalog as unknown as ResourceCatalogDocument
      )
    ).toThrow();
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(f.headId);

    const badStanding = { ...convertLegacyCatalogDocumentToSupplyV2(f.catalog) } as Record<
      string,
      unknown
    >;
    delete badStanding.scope;
    const plantedHeadId = plantBadScopeWorkspaceRevision(f.dataRoot, f.workspaceId, badStanding);
    expect(() => readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toThrow();
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(plantedHeadId);
  });

  it.each(['server', 'unknown'])(
    'rejects a misplaced or unknown %s scope without rewriting it',
    (scope) => {
      const f = workspaceCatalog();
      expect(() =>
        publishWorkspaceCatalog(f.dataRoot, f.workspaceId, {
          ...f.catalog,
          scope: scope as ResourceCatalogDocument['scope'],
        })
      ).toThrow();
      expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(f.headId);

      const badStanding = {
        ...convertLegacyCatalogDocumentToSupplyV2(f.catalog),
        scope,
      } as Record<string, unknown>;
      const plantedHeadId = plantBadScopeWorkspaceRevision(f.dataRoot, f.workspaceId, badStanding);
      expect(() => readWorkspaceCatalog(f.dataRoot, f.workspaceId)).toThrow();
      expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(plantedHeadId);
    }
  );
});
