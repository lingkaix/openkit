import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
import * as resourceCatalog from '../catalog/resource-catalog.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule } from '../composition/gateway.js';
import { createVaultModule } from '../composition/vault.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

function connectorDeclaration(summary: string) {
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

function makeServerContext(userId: string): Extract<AdmittedOperationContext, { kind: 'public' }> {
  const actor: Actor = {
    kind: 'local',
    userId,
  };
  return {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator: true },
    scope: { kind: 'server' },
  };
}

describe('Server connector version lookup off-Main placement (internal)', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()?.close();
    }
  });

  it('wires createGatewayModule -> createVaultModule to read confirmed Server connector versions off Main without calling loadResourceCatalog on Main', async () => {
    const adminA = allocateEntityId('usr');
    const fixture = createStorageFixture([adminA]);
    let coreDb: Database.Database = fixture.core;
    const originalClose = fixture.close;
    fixtures.push({
      ...fixture,
      close: async () => {
        if (fixture.workspace.open) fixture.workspace.close();
        if (coreDb.open) coreDb.close();
        await originalClose();
      },
    });
    coreDb
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', ?, ?)`
      )
      .run(adminA, adminA, `${adminA}@example.test`, 1_766_361_600_000, 1_766_361_600_000);

    const serverOps = createServerMcpOperationImplementations({
      dataRoot: fixture.dataRoot,
      vaultUnlockState: { backend: () => null } as never,
      authorizeConnectorSelection: () => true,
      closeServerMcpSessions: async () => {},
    });

    const unlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      dataRoot: fixture.dataRoot,
    });
    await unlockState.unlock({ masterKey: randomBytes(32) });

    const services = {
      dataRoot: fixture.dataRoot,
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
    if (!secretCreate || !grantCreate) {
      throw new Error('Vault module did not supply Server MCP operations.');
    }

    const runVaultServer = <T>(fn: (ctx: AdmittedOperationContext) => T | Promise<T>) => {
      const ctx = makeServerContext(adminA);
      return withWorkerWorkspaceMembership(
        { dataRoot: fixture.dataRoot },
        { mode: 'all', actor: authorityActorFromActor(ctx.actor) },
        async () => await fn(ctx)
      );
    };

    const stagedA1 = await serverOps['administration.connector-stage'](
      {
        catalogScope: { kind: 'server' },
        entryId: 'srv-conn-a',
        expectedRevision: 0,
        requestId: randomUUID(),
        declaration: connectorDeclaration('Version 1 of A'),
      },
      makeServerContext(adminA)
    );
    const stagedB1 = await serverOps['administration.connector-stage'](
      {
        catalogScope: { kind: 'server' },
        entryId: 'srv-conn-b',
        expectedRevision: stagedA1.revision,
        requestId: randomUUID(),
        declaration: connectorDeclaration('Version 1 of B'),
      },
      makeServerContext(adminA)
    );

    const secretRef = (await runVaultServer((ctx) =>
      secretCreate(
        { requestId: randomUUID(), material: 'connector-placement-secret-material' },
        ctx
      )
    )) as { referenceId: string };

    const mainLoadSpy = vi.spyOn(resourceCatalog, 'loadResourceCatalog');
    try {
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
                workspaceIds: [fixture.workspaceId],
              },
            },
          },
          ctx
        )
      )) as { grantId: string };
      expect(createdA1.grantId).toBeTruthy();
      expect(mainLoadSpy).not.toHaveBeenCalled();

      // Simulate Commit 2 failure after server/catalog/catalog.json publishes v2 of srv-conn-a.
      coreDb.exec(`
        CREATE TRIGGER fail_srv_conn_a_v2_complete
        BEFORE INSERT ON audit_events
        WHEN NEW.action = 'administration.connector-stage'
        BEGIN
          SELECT RAISE(ABORT, 'simulated commit 2 failure after server connector file publish');
        END;
      `);
      await expect(
        serverOps['administration.connector-stage'](
          {
            catalogScope: { kind: 'server' },
            entryId: 'srv-conn-a',
            expectedRevision: stagedB1.revision,
            requestId: randomUUID(),
            declaration: connectorDeclaration('Version 2 unconfirmed'),
          },
          makeServerContext(adminA)
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      coreDb.exec('DROP TRIGGER fail_srv_conn_a_v2_complete;');
      if (fixture.workspace.open) fixture.workspace.close();
      coreDb.close();
      await shutdownCoreStorageClient(fixture.dataRoot);
      coreDb = new Database(coreDbPath(fixture.dataRoot));

      const serverPath = resourceCatalog.resourceCatalogDocumentPath(fixture.dataRoot, {
        kind: 'server',
      });
      const unconfirmedDoc = JSON.parse(readFileSync(serverPath, 'utf8'));
      const v2Version = unconfirmedDoc.connectors.versions.find(
        (v: { entryId: string; digest: string }) =>
          v.entryId === 'srv-conn-a' && v.digest !== stagedA1.versionDigest
      );
      expect(v2Version?.digest).toBeTruthy();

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
                  workspaceIds: [fixture.workspaceId],
                },
              },
            },
            ctx
          )
        )
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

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
                workspaceIds: [fixture.workspaceId],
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
