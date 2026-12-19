import { randomUUID } from 'node:crypto';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationId } from '@openkit/app-api-schemas';
import { describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { FsStore } from '../lib/store.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { ensureWorkspaceLayout } from '../storage/fs-layout.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { operationRequest } from '../test-support/operation-request.js';
import { createTestOperationsAdministrator } from '../test-support/operations-delegation.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { loadWorkspaceResourceCatalog } from './resource-catalog.js';

describe('Catalog mutation Audit', () => {
  it('retains the caller, exact resource, revision and request without declarations or bindings', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'catalog-mutation-audit-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const { token: operator, actor } = await createTestOperationsAdministrator(coreDb);
    const userId = actor.userId;
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Audit');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId: workspace.id, ownerUserId: userId });
    const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
    applyScopedMigrations(workspaceDb);
    const app = createApp({ coreDb, dataRoot, store, mode: 'server' });
    const requests = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const call = (id: OperationId, input: unknown) =>
      app.request(
        ...operationRequest(
          id,
          {},
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${operator.secret}`,
            },
            body: JSON.stringify(input),
          }
        )
      );
    // The public result cannot expose private-root lifetime; observe real allocation only.
    const scratch: string[] = [];
    const createDirectory = fs.mkdtempSync;
    const allocation = vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix, options) => {
      const directory = createDirectory(prefix, options);
      if (prefix.toString() === join(tmpdir(), 'openkit-plugin-upload-')) {
        scratch.push(directory.toString());
      }
      return directory;
    });
    syncBuiltinESMExports();
    try {
      const created = await call('catalog.mcp-create', {
        workspaceId: workspace.id,
        requestId: requests[0],
        expectedRevision: 0,
        id: 'stub',
        displayName: 'Harmless stub',
        allowedTools: ['echo'],
        declaration: { kind: 'http', endpoint: 'https://private-locator-sentinel.invalid/mcp' },
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const mcp = await created.json();
      const selected = await call('catalog.mcp-select', {
        workspaceId: workspace.id,
        requestId: requests[1],
        expectedRevision: 1,
        mcpId: 'stub',
        digest: mcp.versionDigest,
        expectedCurrentDigest: mcp.versionDigest,
      });
      expect(selected.status, await selected.clone().text()).toBe(200);
      const binding = await call('catalog.mcp-binding', {
        workspaceId: workspace.id,
        requestId: requests[2],
        expectedRevision: 2,
        mcpId: 'stub',
        bindingRevision: 1,
        enabled: true,
        allowedTools: ['echo'],
        schemaPolicy: 'tracking',
      });
      expect(binding.status, await binding.clone().text()).toBe(200);
      const pluginInput = {
        workspaceId: workspace.id,
        requestId: requests[3],
        expectedRevision: 3,
        tree: [
          {
            kind: 'file',
            path: 'plugin.json',
            contentBase64: Buffer.from(
              JSON.stringify({
                $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
                name: 'audit-pack',
                version: '1.0.0',
              })
            ).toString('base64'),
          },
        ],
      };
      const imported = await call('catalog.plugin-import', pluginInput);
      expect(imported.status, await imported.clone().text()).toBe(201);
      const plugin = await imported.json();
      // Plugin admission owns a fresh root and discards staging after publication.
      expect(scratch).toHaveLength(1);
      expect(() => fs.lstatSync(scratch[0]!)).toThrowError(
        expect.objectContaining({ code: 'ENOENT' })
      );
      expect(plugin.revision).toBe(4);
      const catalog = loadWorkspaceResourceCatalog(dataRoot, workspace.id);
      expect(catalog.revision).toBe(4);
      const originalPackage = join(
        ensureWorkspaceLayout(dataRoot, workspace.id).catalogPluginSnapshots,
        plugin.entry.id,
        plugin.versionDigest.slice('sha256:'.length),
        'plugin.json'
      );
      // The retained original is distinct from the disposable upload root.
      const originalBytes = Buffer.from(pluginInput.tree[0]!.contentBase64, 'base64');
      expect(readFileSync(originalPackage)).toEqual(originalBytes);
      const events = listWorkspaceAuditEvents(workspaceDb, workspace.id);
      const actions = [
        'catalog.mcp-create',
        'catalog.mcp-select',
        'catalog.mcp-binding',
        'catalog.plugin-import',
      ];
      const resources = [
        `mcp:stub@${mcp.versionDigest}`,
        `mcp:stub@${mcp.versionDigest}`,
        'mcp:stub',
        `plugin:${plugin.entry.id}@${plugin.versionDigest}`,
      ];
      for (const [index, action] of actions.entries()) {
        expect(events.find((event) => event.action === action)).toMatchObject({
          actor: { kind: 'integration', id: operator.tokenId, responsibleUserId: userId },
          authentication: { credentialKind: 'token', credentialId: operator.tokenId },
          requestId: requests[index],
          resource: resources[index],
          resourceRevision: index + 1,
          outcome: 'succeeded',
          category: 'command',
        });
      }
      expect(JSON.stringify(events)).not.toContain('private-locator-sentinel');
      const refused = await call('catalog.mcp-select', {
        workspaceId: workspace.id,
        requestId: randomUUID(),
        expectedRevision: 0,
        mcpId: 'stub',
        digest: mcp.versionDigest,
        expectedCurrentDigest: mcp.versionDigest,
      });
      expect(refused.status).toBe(409);
      expect(listWorkspaceAuditEvents(workspaceDb, workspace.id)).toEqual(events);
      const refusedPlugin = await call('catalog.plugin-import', {
        ...pluginInput,
        requestId: randomUUID(),
        expectedRevision: 0,
      });
      expect(refusedPlugin.status, await refusedPlugin.clone().text()).toBe(409);
      expect(await refusedPlugin.json()).toMatchObject({ code: 'conflict' });
      // Prove this refusal reached its own actual scratch root before checking absence.
      expect(scratch).toHaveLength(2);
      expect(scratch[1]).not.toBe(scratch[0]);
      expect(() => fs.lstatSync(scratch[1]!)).toThrowError(
        expect.objectContaining({ code: 'ENOENT' })
      );
      expect(loadWorkspaceResourceCatalog(dataRoot, workspace.id)).toEqual(catalog);
      expect(listWorkspaceAuditEvents(workspaceDb, workspace.id)).toEqual(events);
      expect(readFileSync(originalPackage)).toEqual(originalBytes);
    } finally {
      allocation.mockRestore();
      syncBuiltinESMExports();
      for (const directory of scratch) rmSync(directory, { recursive: true, force: true });
      workspaceDb.sqlite.close();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
