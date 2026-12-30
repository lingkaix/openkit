// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it } from 'vitest';
import { commandSender } from '../catalog/catalog-operations.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import { resourceCatalogDocumentPath } from '../catalog/resource-catalog.js';
import {
  readWorkspaceCatalogOffMain,
  selectConnectorOffMain,
  stageConnectorOffMain,
} from '../catalog/supply-storage.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { reviewedStorageRestore } from '../test-support/confirmed-workspace-restore.js';
import { archiveWorkspaceOffMain } from '../workspace/workspace-lifecycle-service.js';
import { createWorkspaceOffMain } from '../workspace/workspace-provisioning.js';
import { restoreWorkspaceWithChoice } from '../workspace/workspace-restore-evidence.js';
import {
  captureWorkspaceBackupOffMain,
  verifyWorkspaceBackupOffMain,
} from '../workspace/workspace-snapshot-service.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { ensureLayout } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { seedFixtureSession } from './test-support/storage-fixture.js';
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

const endpoint = 'https://records.example.invalid/api';
const declaration = {
  kind: 'http-openapi' as const,
  authentication: { kind: 'none' as const },
  connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
  actions: [
    {
      id: 'records',
      purpose: 'Read records',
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
            properties: { ok: { type: 'boolean' as const } },
            required: ['ok'],
          },
        },
      },
    },
  ],
};

/** One deployment with an administrator who owns one Workspace on S2 SQLite storage. */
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
  controlStoreFor(core.sqlite).write((tx) =>
    ensureInitialPolicyRevisionInTx(tx, { kind: 'server' })
  );
  const session = seedFixtureSession(core.sqlite, userId, 'administrator');
  core.sqlite.close();
  const { caller } = session;
  const sender = commandSender(session);
  const { id: workspaceId } = await createWorkspaceOffMain(dataRoot, {
    caller,
    requestId: randomUUID(),
    name: 'Records',
  });
  return { dataRoot, workspaceId, caller, sender };
}

it('a connector that a restore brings back is off until an administrator allows it again', async () => {
  // A-STO-37, A-PRT-104
  const { dataRoot, workspaceId, caller, sender } = await openWorkspace();
  const catalogScope = { kind: 'workspace' as const, workspaceId };
  const read = async () => {
    const { revision, connectors } = await readWorkspaceCatalogOffMain(
      dataRoot,
      workspaceId,
      caller
    );
    return { revision, binding: connectors!.entries.find(({ id }) => id === 'records')!.binding };
  };

  // Arrange Workspace connector state directly through the SQLite storage owner (zero catalog.json,
  // preserving the Server-only public staging guard).
  const staged = await stageConnectorOffMain(dataRoot, {
    caller,
    sender,
    command: {
      catalogScope,
      entryId: 'records',
      requestId: randomUUID(),
      expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, workspaceId, caller)).readSet,
      declaration,
    },
  });
  const selectionCommand = {
    catalogScope,
    entryId: 'records',
    requestId: randomUUID(),
    expectedReadSet: staged.value.readSet,
    versionDigest: staged.value.versionDigest,
    connection: {
      kind: 'http-openapi' as const,
      connectionId: 'conn-primary',
      endpoint,
      accountId: 'acct-1',
      connectionValues: { orgSlug: 'org-1' },
      workspaceIds: [workspaceId],
      audiences: { people: true, workers: false },
      grants: {},
    },
  };
  const selected = await selectConnectorOffMain(dataRoot, {
    caller,
    sender,
    command: selectionCommand,
    authorized: true,
    reviewPolicy: readSupplyPolicy,
  });
  const allowed = await read();
  expect(allowed.binding).toMatchObject({ enabled: true, revision: 1 });
  expect(existsSync(resourceCatalogDocumentPath(dataRoot, catalogScope))).toBe(false);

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

  const restored = await read();
  expect(restored).toEqual({
    revision: allowed.revision + 1,
    binding: { ...allowed.binding, enabled: false, revision: 2 },
  });
  expect(existsSync(resourceCatalogDocumentPath(dataRoot, catalogScope))).toBe(false);
  // The backup itself did not change.
  expect(await verifyWorkspaceBackupOffMain(dataRoot, backup)).toBeTruthy();

  // The command from before the backup returns its old answer and switches nothing on.
  expect(
    await selectConnectorOffMain(dataRoot, {
      caller,
      sender,
      command: selectionCommand,
      authorized: true,
      reviewPolicy: readSupplyPolicy,
    })
  ).toMatchObject({
    replayed: true,
    value: { revision: selected.value.revision },
  });
  await expect(
    selectConnectorOffMain(dataRoot, {
      caller,
      sender,
      command: { ...selectionCommand, requestId: randomUUID() },
      authorized: true,
      reviewPolicy: readSupplyPolicy,
    })
  ).rejects.toMatchObject({ status: 409 });
  expect(await read()).toEqual(restored);

  await selectConnectorOffMain(dataRoot, {
    caller,
    sender,
    command: {
      ...selectionCommand,
      requestId: randomUUID(),
      expectedReadSet: (await readWorkspaceCatalogOffMain(dataRoot, workspaceId, caller)).readSet,
    },
    authorized: true,
    reviewPolicy: readSupplyPolicy,
  });
  expect(await read()).toEqual({
    revision: restored.revision + 1,
    binding: { ...allowed.binding, enabled: true, revision: 3 },
  });
  expect(existsSync(resourceCatalogDocumentPath(dataRoot, catalogScope))).toBe(false);
});
