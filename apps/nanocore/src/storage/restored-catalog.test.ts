// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import {
  readWorkspaceResourceCatalog,
  resourceCatalogDocumentPath,
} from '../catalog/resource-catalog.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { restoreWorkspaceWithChoice } from '../workspace/workspace-restore-evidence.js';
import {
  captureWorkspaceBackupOffMain,
  verifyWorkspaceBackupOffMain,
} from '../workspace/workspace-snapshot-service.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

const roots: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
    rmSync(`${root}.backups`, { recursive: true, force: true });
  }
});

const declaration = {
  kind: 'http' as const,
  authentication: 'restosuite-signature' as const,
  actions: [
    {
      id: 'shops',
      purpose: 'Read shops',
      effect: 'read' as const,
      objectType: 'Shop',
      input: { type: 'object' as const, properties: {}, required: [] as string[] },
      output: {
        type: 'object' as const,
        properties: { ok: { type: 'boolean' as const, dataClass: 'workspace' as const } },
        required: ['ok'],
      },
      targets: ['corporationId'],
      http: {
        method: 'POST' as const,
        path: '/api/v1/bo/shop/queryShopList' as const,
        response: 'biz-data' as const,
        body: { corporationId: { from: 'connection' as const, field: 'corporationId' as const } },
      },
    },
  ],
};

/** One deployment with an administrator who owns one Workspace. */
async function openWorkspace() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-restored-catalog-'));
  roots.push(dataRoot);
  cleanups.push(registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY));
  ensureLayout(dataRoot);
  const core = openCoreDb(dataRoot);
  applyMigrations(core);
  const userId = allocateEntityId('usr');
  core.sqlite
    .prepare(
      `INSERT INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
       VALUES (?, 'Admin', 'admin@example.test', 1, 'human', 'active', 1734825600000, 1734825600000)`
    )
    .run(userId);
  core.sqlite.close();
  const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: true };
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Shops',
  });
  const operations = createServerMcpOperationImplementations({
    dataRoot,
    vaultUnlockState: { backend: () => null } as never,
    authorizeConnectorSelection: () => true,
    closeServerMcpSessions: async () => undefined,
  });
  const context = {
    kind: 'public',
    modelRole: null,
    delivery: 'human',
    actor: { kind: 'local', userId, role: 'admin' },
    actorRef: { kind: 'user', id: userId },
    caller,
    scope: { kind: 'workspace', workspaceId },
  } as AdmittedOperationContext;
  const connector = <
    K extends
      | 'administration.connector-stage'
      | 'administration.connector-select'
      | 'administration.connector-disable',
  >(
    operation: K,
    input: Omit<Parameters<(typeof operations)[K]>[0], 'catalogScope' | 'entryId'>
  ) =>
    withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'workspace', workspaceId, memberUserIds: [userId] },
      () => {
        const handler = operations[operation] as (
          payload: Record<string, unknown>,
          ctx: AdmittedOperationContext
        ) => ReturnType<(typeof operations)[K]>;
        return handler(
          { catalogScope: { kind: 'workspace', workspaceId }, entryId: 'shops', ...input },
          context
        );
      }
    );
  return { dataRoot, workspaceId, caller, connector };
}

it('a connector that a restore brings back is off until an administrator allows it again', async () => {
  // A-STO-37, A-PRT-104
  const { dataRoot, workspaceId, caller, connector } = await openWorkspace();
  const read = () => {
    const { revision, connectors } = readWorkspaceResourceCatalog(dataRoot, workspaceId);
    return { revision, binding: connectors!.entries.find(({ id }) => id === 'shops')!.binding };
  };
  const { revision, versionDigest } = await connector('administration.connector-stage', {
    requestId: randomUUID(),
    expectedRevision: 0,
    declaration,
  });
  const selection = {
    requestId: randomUUID(),
    expectedRevision: revision,
    versionDigest,
    connection: {
      connectionId: 'conn-primary',
      region: 'US' as const,
      corporationId: 'corp-1',
      grants: { appKey: allocateEntityId('grant'), secretKey: allocateEntityId('grant') },
      workspaceIds: [workspaceId],
    },
  };
  const selected = await connector('administration.connector-select', selection);
  const allowed = read();
  expect(allowed.binding).toMatchObject({ enabled: true, revision: 1 });

  const backup = { caller, workspaceId, backupId: allocateEntityId('wsbak') };
  await captureWorkspaceBackupOffMain(dataRoot, {
    ...backup,
    purpose: 'backup',
    requestId: randomUUID(),
  });
  await archiveWorkspaceOffMain(dataRoot, {
    caller,
    workspaceId,
    requestId: randomUUID(),
    modelRole: null,
  });
  const restore = {
    ...(await reviewedStorageRestore(dataRoot, {
      ...backup,
      actor: seedRestoreActor(dataRoot, caller),
      recheck: async () => {},
    })),
    requestId: randomUUID(),
  };
  expect((await restoreWorkspaceWithChoice(dataRoot, restore)).report).toMatchObject({
    disposition: 'restored',
  });

  const restored = read();
  expect(restored).toEqual({
    revision: allowed.revision + 1,
    binding: { ...allowed.binding, enabled: false, revision: 2 },
  });
  // The backup itself did not change.
  expect(await verifyWorkspaceBackupOffMain(dataRoot, backup)).toBeTruthy();

  // The command from before the backup returns its old answer and switches nothing on.
  expect(await connector('administration.connector-select', selection)).toEqual({
    revision: selected.revision,
  });
  await expect(
    connector('administration.connector-select', { ...selection, requestId: randomUUID() })
  ).rejects.toMatchObject({ status: 409 });
  expect(read()).toEqual(restored);

  await connector('administration.connector-select', {
    ...selection,
    requestId: randomUUID(),
    expectedRevision: restored.revision,
  });
  expect(read()).toMatchObject({ binding: { enabled: true, revision: 3 } });
  expect(
    JSON.parse(
      readFileSync(
        resourceCatalogDocumentPath(dataRoot, { kind: 'workspace', workspaceId }),
        'utf8'
      )
    ).revision
  ).toBe(restored.revision + 1);
});
