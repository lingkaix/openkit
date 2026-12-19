import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OperationId } from '@openkit/app-api-schemas';
import { expect } from 'vitest';
import { createBetterAuth } from '../auth/better-auth.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { createTestAgentSetup } from './agent-environment.js';
import { createApp, prepareTestAppOptions } from './app.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from './local-user.js';
import { operationRequest } from './operation-request.js';

/** Owns one isolated real App/API fixture and removes every synthetic record at closeout. */
export function fixture(sessionUserId = FIXTURE_LOCAL_USER_ID) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'vault-grant-request-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server', 'vault'),
  });
  vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 19) });
  const store = new FsStore({ dataRoot });
  const agentManifests = [createTestAgentSetup().manifest];
  const options = prepareTestAppOptions({
    coreDb,
    dataRoot,
    vaultUnlockState,
    store,
    agentManifests,
  });
  const manager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({ ...options, dataRoot }),
  });
  const app = createApp({ ...options, runtimeConfigManager: manager });
  let server: ReturnType<typeof createApp> | undefined;
  let sessionServer: ReturnType<typeof createApp> | undefined;
  let sessionCookie: string | undefined;
  return {
    coreDb,
    dataRoot,
    store,
    manager,
    sessionSend: async (id: string, body: Record<string, unknown>) => {
      if (!sessionServer) {
        // The retained canonical User signs in through the original SDK, including its native Session.
        const auth = createBetterAuth(coreDb, { env: {} });
        const context = await auth.$context;
        const user = await context.internalAdapter.findUserById(sessionUserId);
        expect(user).not.toBeNull();
        const password = randomUUID();
        await context.internalAdapter.linkAccount({
          userId: sessionUserId,
          accountId: sessionUserId,
          providerId: 'credential',
          password: await context.password.hash(password),
        });
        const signedIn = await auth.api.signInEmail({
          body: { email: user!.email, password },
          asResponse: true,
        });
        expect(signedIn.status).toBe(200);
        sessionCookie = signedIn.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; ');
        sessionServer = createApp({
          coreDb,
          dataRoot,
          vaultUnlockState,
          store,
          agentManifests,
          runtimeConfigManager: manager,
          mode: 'server',
          auth,
        });
      }
      return sessionServer.request(
        ...operationRequest(
          id as OperationId,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: sessionCookie! },
            body: JSON.stringify(body),
          }
        )
      );
    },
    serverSend: (id: string, body: Record<string, unknown>, secret: string) => {
      server ??= createApp({
        coreDb,
        dataRoot,
        vaultUnlockState,
        store,
        agentManifests,
        runtimeConfigManager: manager,
        mode: 'server',
        auth: { api: { getSession: async () => null }, handler: async () => Response.json({}) },
      });
      return server.request(
        ...operationRequest(
          id as OperationId,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
            body: JSON.stringify(body),
          }
        )
      );
    },
    vaultUnlockState,
    send: (id: string, body: Record<string, unknown>) =>
      app.request(
        ...operationRequest(
          id as OperationId,
          {},
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        )
      ),
    cleanup: async () => {
      await shutdownControlStoreWorkerClient();
      vaultUnlockState.lock();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

/** Creates existing native records before exercising the new command boundary. */
export async function prepare(
  f: ReturnType<typeof fixture>,
  ownerScope: 'workspace' | 'server' = 'workspace',
  visibility: 'private' | 'workspace' = 'private',
  secretKind = 'mcp-credential'
) {
  const workspace = await f.send('workspace.create', {
    name: 'Grant authority',
    requestId: randomUUID(),
  });
  expect(workspace.status).toBe(201);
  const workspaceId = (await workspace.json()).id;
  const thread = await f.send('thread.create', {
    workspaceId,
    name: 'Exact grant review',
    visibility,
    requestId: randomUUID(),
  });
  expect(thread.status).toBe(200);
  const threadId = (await thread.json()).id;
  const reference = await f.send(
    ownerScope === 'server' ? 'vault.server-mcp-secret-create' : 'vault.secret-create',
    {
      ...(ownerScope === 'server' ? { requestId: randomUUID() } : {}),
      material: 'synthetic-resolution-canary',
      ...(ownerScope === 'workspace' ? { workspaceId, secretKind } : {}),
    }
  );
  expect(reference.status).toBe(200);
  const referenceId = (await reference.json()).referenceId as string;
  const terms = {
    referenceId,
    ownerScope,
    lifetime: ownerScope,
    injectionPath: 'gateway-only' as const,
    targetCapabilityId: 'mcp.call-tool' as const,
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  return { workspaceId, threadId, terms };
}

/** Resolve the existing approval owner after the raising Turn has completed. */
export function decision(
  request: {
    workspaceId: string;
    threadId: string;
    raisingTurnId: string;
    approvalRequestId: string;
  },
  value: 'granted' | 'denied'
) {
  return {
    workspaceId: request.workspaceId,
    threadId: request.threadId,
    turnId: request.raisingTurnId,
    approvalRequestId: request.approvalRequestId,
    decision: value,
    requestId: randomUUID(),
  };
}
