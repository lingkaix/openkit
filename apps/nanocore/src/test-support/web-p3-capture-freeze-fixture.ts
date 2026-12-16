import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app.js';
import type { Actor } from '../auth/identity.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { admitDataRootForBoot, openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { ensureLocalUser } from './local-user.js';
import { operationRequest } from './operation-request.js';

export interface CaptureFreezeHttpFixture {
  readonly dataRoot: string;
  readonly localActor: Actor;
  readonly workspaceId: string;
  readonly app: ReturnType<typeof createApp>;
  readonly postThreadCreate: (extraHeaders?: Record<string, string>) => Promise<Response>;
  dispose(): Promise<void>;
}

/**
 * Production Main-thread HTTP App fixture (local mode, no sync membership reader) for testing
 * Workspace capture-freeze `409 workspace_frozen` retry headers during acquisition and recovery.
 */
export async function createCaptureFreezeHttpFixture(): Promise<CaptureFreezeHttpFixture> {
  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Production Main-thread fixture must not register a synchronous reader.');
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'web-p3-capture-freeze-'));
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config/server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local' })
  );
  await admitDataRootForBoot(dataRoot);
  const coreDb = openCoreDb(dataRoot, { freshInitialization: true });
  applyMigrations(coreDb);
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, fileAdmission);
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
  const store = new FsStore({ dataRoot });
  const localUserId = ensureLocalUser(coreDb);
  const localActor: Actor = { kind: 'local', userId: localUserId };

  const app = createApp({
    coreDb,
    dataRoot,
    fileAdmission,
    mode: 'local',
    runtimeConfigManager,
    store,
  });

  const createWorkspaceResponse = await app.request(
    ...operationRequest(
      'workspace.create',
      {},
      { body: JSON.stringify({ name: 'Capture Freeze Witness', requestId: randomUUID() }) }
    )
  );
  if (createWorkspaceResponse.status !== 201) {
    throw new Error(
      `Expected 201 workspace.create, got ${createWorkspaceResponse.status}: ${await createWorkspaceResponse.text()}`
    );
  }
  const created = (await createWorkspaceResponse.json()) as { id: string };

  if (hasRegisteredWorkspaceMembershipReader()) {
    throw new Error('Fixture setup registered a synchronous membership reader.');
  }

  return {
    dataRoot,
    localActor,
    workspaceId: created.id,
    app,
    postThreadCreate: async (extraHeaders) =>
      app.request(
        ...operationRequest(
          'thread.create',
          { workspaceId: created.id },
          {
            ...(extraHeaders ? { headers: extraHeaders } : {}),
            body: JSON.stringify({
              name: 'Retryable startup thread',
              visibility: 'workspace',
              requestId: randomUUID(),
            }),
          }
        )
      ),
    async dispose() {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}
