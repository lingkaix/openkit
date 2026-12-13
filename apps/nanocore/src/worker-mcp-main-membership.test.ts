// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { createOpenKitAccessTokenRecord } from './auth/access-token-store.js';
import { ensureServerBootstrapTokenForStartup } from './auth/bootstrap-ensure.js';
import type { AuthVariables } from './auth/middleware.js';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from './auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './config/runtime-config.js';
import { FsStore } from './lib/store.js';
import { registerOperationJsonRoutes } from './operation-json-routes.js';
import { createGoalTaskPolicyService } from './policy/goal-task-policy.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { runIdempotentCommand } from './runtime/idempotent-command.js';
import { OPENKIT_WORK_CATALOG_DIGEST, OPENKIT_WORK_MCP_ID } from './runtime/openkit-work-mcp.js';
import {
  hashWorkerRouteToken,
  type WorkerControlGateway,
} from './runtime/worker-control-gateway.js';
import { createDefaultWorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { admitDataRootForBoot, openCoreDb, openWorkspaceDb } from './storage/db.js';
import { applyMigrations } from './storage/migrate.js';
import { openAdmittedTestNanoHost } from './test-support/admitted-nanohost.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { admitTestThreadRun } from './test-support/thread-session-report.js';
import { registerWorkerMcpRoutes } from './worker-mcp-routes.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await closeRetrievalServices();
  await shutdownControlStoreWorkerClient();
});

async function createMainThreadMcpFixture(options?: { readonly memberKind?: 'admin' | 'member' }) {
  // Mirror production Main-thread module loading: workspace-membership-native.ts must never be loaded here.
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-mcp-main-'));
  tempDirs.push(dataRoot);
  mkdirSync(join(dataRoot, 'config'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config/server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'server' })
  );
  await admitDataRootForBoot(dataRoot);
  const coreDb = openCoreDb(dataRoot, { allowInitialize: true });
  applyMigrations(coreDb);
  await openAdmittedTestNanoHost(coreDb);
  expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);
  const boot = await ensureServerBootstrapTokenForStartup(coreDb, { mode: 'server' });
  if (!boot) throw new Error('Expected bootstrap token.');
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  getControlStoreWorkerClient().setFileStorageAdmission(dataRoot, fileAdmission);
  const bootstrapApp = createApp({
    coreDb,
    dataRoot,
    mode: 'server',
    runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
    fileAdmission,
  });

  const op = async (name: string, body: Record<string, unknown>, token?: string) => {
    const response = await bootstrapApp.request(`http://127.0.0.1/api/app/operations/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(typeof body.requestId === 'string' ? { 'x-openkit-request-id': body.requestId } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${name} failed (${response.status}): ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };

  const ownerUserId = 'usr_0190f4c8-0000-7000-8000-000000000603';
  const admin = (await op('bootstrap.consume', {
    token: boot.token,
    ownerUserId,
    displayName: 'Admin Owner',
    email: 'admin@example.invalid',
    password: 'ReproPassword123!@#',
    tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  })) as { readonly token: string; readonly tokenId: string };

  const adminTokenRow = coreDb.sqlite
    .prepare(
      'SELECT token_id AS tokenId FROM openkit_access_tokens WHERE owner_user_id = ? LIMIT 1'
    )
    .get(ownerUserId) as { readonly tokenId: string } | undefined;
  if (!adminTokenRow) throw new Error('Expected admin access token record.');

  const ws = (await op(
    'workspace.create',
    { requestId: randomUUID(), name: 'Main Membership WS' },
    admin.token
  )) as { readonly id: string };

  let triggerUserId = ownerUserId;
  let serverAdminTokenId: string | null = adminTokenRow.tokenId;
  let credentialRef: { readonly kind: 'token'; readonly id: string } | null = {
    kind: 'token',
    id: adminTokenRow.tokenId,
  };
  let threadId: string;

  if (options?.memberKind === 'member') {
    const memberUserId = 'usr_0190f4c8-0000-7000-8000-000000000604';
    const nowMs = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
        ) VALUES (?, ?, ?, false, ?, ?, 'human', 'active', NULL)`
      )
      .run(memberUserId, 'Workspace Member', 'member@example.invalid', nowMs, nowMs);
    const memberAccess = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: memberUserId,
      name: 'member-token',
      scope: 'workspace-readwrite',
      workspaceIds: [ws.id],
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
    });
    const invitation = (await op(
      'workspace.invitation-create',
      { requestId: randomUUID(), workspaceId: ws.id, inviteeEmail: 'member@example.invalid' },
      admin.token
    )) as { readonly invitation: { readonly invitationId: string; readonly revision: number } };
    const sessionStore = new FsStore({ dataRoot });
    const sessionApp = new Hono<{ Variables: AuthVariables }>();
    sessionApp.use('*', async (context, next) => {
      context.set('actor', { kind: 'session', userId: memberUserId });
      await next();
    });
    registerOperationJsonRoutes({
      app: sessionApp,
      coreDb,
      inflightCommands: new WeakMap(),
      requestStore: () => sessionStore,
    });
    const sessionOp = async (name: string, body: Record<string, unknown>) => {
      const reqId = randomUUID();
      const res = await sessionApp.request(`http://127.0.0.1/api/app/operations/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': reqId },
        body: JSON.stringify({ requestId: reqId, ...body }),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${name} failed (${res.status}): ${text}`);
      return JSON.parse(text) as Record<string, unknown>;
    };
    await sessionOp('workspace.my-invitation-accept', {
      invitationId: invitation.invitation.invitationId,
      expectedRevision: invitation.invitation.revision,
    });
    const memberThread = (await sessionOp('thread.create', {
      workspaceId: ws.id,
      name: 'Main Membership Thread',
    })) as { readonly id: string };
    threadId = memberThread.id;
    triggerUserId = memberUserId;
    serverAdminTokenId = null;
    credentialRef = null;
  } else {
    const adminThread = (await op(
      'thread.create',
      { workspaceId: ws.id, name: 'Main Membership Thread', requestId: randomUUID() },
      admin.token
    )) as { readonly id: string };
    threadId = adminThread.id;
  }

  const th = { id: threadId };

  const store = new FsStore({ dataRoot });
  const commandRequestId = randomUUID();
  const triggerActor = { kind: 'user', id: triggerUserId } as const;
  const turnId = deriveEntityId('tu', [
    JSON.stringify(triggerActor),
    ws.id,
    th.id,
    commandRequestId,
    null,
  ]);
  const turn = await runIdempotentCommand({
    store,
    inflightCommands: new WeakMap(),
    command: 'turn.start',
    requestId: commandRequestId,
    scope: { actorId: triggerUserId, workspaceId: ws.id, threadId: th.id },
    input: {
      workspaceId: ws.id,
      threadId: th.id,
      requestId: commandRequestId,
      input: 'Submit artifact on Main',
    },
    responseKind: 'turn',
    replay: (record) => store.getTurn(ws.id, th.id, record.response.id),
    responseId: (created) => created.id,
    execute: (commandReceipt) =>
      store.createTurn(ws.id, th.id, 'Submit artifact on Main', triggerActor, null, {
        turnId,
        agentId: 'agent_pi',
        status: 'pending',
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        commandReceipt,
      }),
  });
  const launchId = testEntityId('launch', `main_mcp_${turn.id}`);
  const snapshotId = `aepsnap_${turn.id}_${launchId}`;
  const outputRoot = `/openkit/sessions/${launchId}/outputs`;
  const pkg = {
    schemaVersion: 1,
    snapshotId,
    scope: {
      workspaceId: ws.id,
      threadId: th.id,
      turnId: turn.id,
      launchId,
      requestId: commandRequestId,
      triggerActor: { kind: 'user', id: triggerUserId },
    },
    agent: {
      agentId: 'agent_pi',
      displayName: 'Pi Agent',
      runtimeKind: 'pi',
      runtimeVersion: '1.5.2',
      profileId: 'default',
      profileKind: null,
      instructions: [],
      capabilityRequests: [],
    },
    capabilities: {
      mode: 'enabled',
      protocol: 'openkit-worker-capability-v1',
      routes: [],
    },
    supply: {
      mcpServers: [
        {
          id: OPENKIT_WORK_MCP_ID,
          catalogDigest: OPENKIT_WORK_CATALOG_DIGEST,
          allowedTools: ['work_artifact_submit'],
          schemaPolicy: 'pinned',
          pinnedSchemaSnapshotId: null,
        },
      ],
    },
    workspace: {
      outputs: [
        {
          id: 'turn-output',
          path: outputRoot,
          registerAsArtifacts: true,
          retention: 'sync-on-turn-end',
        },
      ],
    },
    control: {},
  } as unknown as AgentEnvironmentPackage;

  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_${turn.id}`,
    requestId: commandRequestId,
    triggerActor: { kind: 'user', id: triggerUserId },
    serverAdminTokenId,
    credentialRef,
    workspaceId: ws.id,
    threadId: th.id,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(ws.id, turn.id, 'Submit artifact on Main'),
    requestedAgentId: 'agent_pi',
  });
  const attemptId = testEntityId('attempt', `lease_${turn.id}`);
  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId: ws.id, listMembers: true },
    () => {
      recordTestExecutionAttempt(coreDb, {
        entry,
        attemptId,
        launchId,
        inputRef: snapshotId,
        bindingRef: `binding_${turn.id}`,
        phase: 'open',
        disposition: 'accepted',
      });
    }
  );
  const wsDb = openWorkspaceDb(dataRoot, ws.id);
  try {
    wsDb.sqlite.transaction(() =>
      admitTestThreadRun(wsDb, th.id, turn.id, launchId, {
        attemptId,
        environmentPackageSnapshotId: snapshotId,
        retainedStorage: {
          storageRef: testEntityId('wst', turn.id),
          attachmentGeneration: 1,
          workSlotRef: 'fixture',
        },
      })
    )();
  } finally {
    wsDb.sqlite.close();
  }

  const payloadBytes = Buffer.from('golden-path-persistent-file-v1\n', 'utf8');
  const payloadDigest = `sha256:${createHash('sha256').update(payloadBytes).digest('hex')}`;
  const captureArtifact = vi.fn(async () => ({
    source: Readable.from([payloadBytes]),
    byteLength: payloadBytes.byteLength,
    contentDigest: payloadDigest,
    credentialCheckValues: {
      sensitiveValues: [],
      loopbackDigests: ['c', 'd'].map((value) =>
        createHash('sha256').update(value.repeat(43)).digest('hex')
      ),
      routeTokenHashes: {
        workerControl: hashWorkerRouteToken('a'.repeat(43)),
        inference: hashWorkerRouteToken('b'.repeat(43)),
        capability: hashWorkerRouteToken('e'.repeat(43)),
      },
    },
    remove: async () => undefined,
  }));

  const app = new Hono();
  const gateway = createDefaultWorkerMcpGateway(coreDb);
  registerWorkerMcpRoutes({
    goalTaskPolicy: () => createGoalTaskPolicyService({ coreDb, store }),
    app,
    coreDb,
    store,
    runtimeConfig: () =>
      createInMemoryRuntimeConfigSnapshot({
        dataRoot,
        agentManifests: [],
        workspaceMcpServerCatalogs: [],
      }),
    workerControlGateway: {
      afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
      authenticatePackageToken: vi.fn(() => pkg),
    } as unknown as WorkerControlGateway,
    workerMcpGateway: gateway,
    fileAdmission,
    captureArtifact,
  });

  const mcpPost = (serverId: string, body: Record<string, unknown>) =>
    app.request(`http://127.0.0.1/api/worker-capabilities/mcp/${serverId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer worker-cap-token',
      },
      body: JSON.stringify(body),
    });

  return {
    app,
    coreDb,
    dataRoot,
    workspaceId: ws.id,
    outputRoot,
    captureArtifact,
    mcpPost,
    close: () => {
      coreDb.sqlite.close();
    },
  };
}

describe('worker-mcp-routes Main-thread Workspace membership loading', () => {
  it('loads Workspace membership through the Storage Worker for tools/list and tools/call work_artifact_submit without a Main synchronous reader', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'admin' });
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const listServers = await fixture.mcpPost('_list-servers', {});
      expect(listServers.status).toBe(200);

      const listTools = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listTools.status).toBe(200);
      const listJson = (await listTools.json()) as {
        readonly result?: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      expect(listJson.result?.tools.some((tool) => tool.name === 'work_artifact_submit')).toBe(
        true
      );

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/golden-path.txt`,
            kind: 'file',
            title: 'golden-path.txt',
            mediaType: 'text/plain',
          },
        },
      });
      expect(callTool.status).toBe(200);
      const callJson = (await callTool.json()) as {
        readonly error?: { readonly code: number; readonly message: string };
        readonly result?: {
          readonly isError?: boolean;
          readonly structuredContent?: { readonly artifactId?: string };
        };
      };
      expect(callJson.error).toBeUndefined();
      expect(callJson.result?.isError).not.toBe(true);
      expect(callJson.result?.structuredContent?.artifactId).toMatch(/^ar_/);
      expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it('authorizes an active non-admin Workspace member on _list-servers, tools/list, and tools/call without a Main synchronous reader', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'member' });
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const listServers = await fixture.mcpPost('_list-servers', {});
      expect(listServers.status).toBe(200);

      const listTools = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listTools.status).toBe(200);
      const listJson = (await listTools.json()) as {
        readonly error?: unknown;
        readonly result?: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      expect(listJson.error).toBeUndefined();
      expect(listJson.result?.tools.some((tool) => tool.name === 'work_artifact_submit')).toBe(
        true
      );

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/member-output.txt`,
            kind: 'file',
            title: 'member-output.txt',
            mediaType: 'text/plain',
          },
        },
      });
      expect(callTool.status).toBe(200);
      const callJson = (await callTool.json()) as {
        readonly error?: unknown;
        readonly result?: {
          readonly isError?: boolean;
          readonly structuredContent?: { readonly artifactId?: string };
        };
      };
      expect(callJson.error).toBeUndefined();
      expect(callJson.result?.structuredContent?.artifactId).toMatch(/^ar_/);
      expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it('keeps unavailable Workspace membership as a fail-closed refusal on tools/call even for a deployment administrator', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'admin' });
    const client = getControlStoreWorkerClient();
    const originalCoreSharing = client.coreSharing.bind(client);
    client.coreSharing = async (database, input) => {
      if (input.command === 'workspace.membership.query') {
        return { kind: 'membership-snapshots', value: [] };
      }
      return await originalCoreSharing(database, input);
    };
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/denied.txt`,
            kind: 'file',
            title: 'denied.txt',
            mediaType: 'text/plain',
          },
        },
      });
      const callJson = (await callTool.json()) as {
        readonly error?: { readonly code: number; readonly message: string };
        readonly result?: { readonly structuredContent?: { readonly artifactId?: string } };
      };
      expect(callJson.result?.structuredContent?.artifactId).toBeUndefined();
      expect(callJson.error?.message).toContain(
        `Workspace membership authority is unavailable for ${fixture.workspaceId}.`
      );
      expect(fixture.captureArtifact).not.toHaveBeenCalled();
    } finally {
      client.coreSharing = originalCoreSharing;
      fixture.close();
    }
  });
});
