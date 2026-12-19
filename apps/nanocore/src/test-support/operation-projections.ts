import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightAppSchemaInput } from '@openkit/app-api-schemas';
import { type KernelOperationId, operationToolName } from '@openkit/app-api-schemas';
import { createCoreClient } from '@openkit/core-client';
import { ApiErrorSchema, deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, vi } from 'vitest';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import type { AuthVariables } from '../auth/middleware.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createLightApp } from '../generative-kernel/commands.js';
import * as goalCoordinator from '../runtime/goal-coordinator.js';
import { runIdempotentCommand } from '../runtime/idempotent-command.js';
import type { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { createDefaultWorkerMcpGateway } from '../runtime/worker-mcp-gateway.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { registerWorkerMcpRoutes } from '../worker-mcp-routes.js';
import { createTestAgentSetup } from './agent-environment.js';
import { type CreateAppOptions, createApp, createLoopbackAppFetch } from './app.js';
import { createDemoStore } from './demo-store.js';
import { testEntityId } from './entity-ids.js';
import { recordTestExecutionAttempt } from './execution-attempt.js';
import { ensureLocalUser } from './local-user.js';
import { resolveAgentEnvironmentPackage } from './prepared-agent-environment.js';
import { schedulerFixtureInput } from './scheduler-admissions.js';
import { createTestServerWorkDemoStore } from './server-work-store.js';
import { createTestCoreDb } from './store.js';
import { admitTestWorkerTurn } from './thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './workspace-membership.js';

/** Isolated domain authority shared by every projection in this invariant. */
export async function operationFixture(
  options: Pick<CreateAppOptions, 'llmGatewayDispatcher' | 'mode' | 'auth'> & {
    readonly serverWork?: true;
  } = {}
) {
  const { serverWork, ...appOptions } = options;
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-operation-slice-'));
  const coreDb = createTestCoreDb(dataRoot);
  ensureLocalUser(coreDb);
  const store = serverWork
    ? await createTestServerWorkDemoStore(coreDb)
    : await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const command = {
    store,
    dataRoot,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    actor: { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' },
    requestId: randomUUID(),
    inflightCommands: new WeakMap(),
  };
  const schema: LightAppSchemaInput = {
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Operation slice',
    purpose: 'Invariant',
    collections: [
      {
        name: 'entries',
        type: 'base',
        description: 'Entries',
        indexes: [],
        fields: [{ name: 'note', type: 'text', required: true, description: 'Note' }],
      },
    ],
  };
  const appRecord = await createLightApp(command, schema);
  // Join the real App boot before this fixture publishes live Goal work.
  const createCoordinator = goalCoordinator.createGoalCoordinator;
  const coordinators = vi
    .spyOn(goalCoordinator, 'createGoalCoordinator')
    .mockImplementation((options) => {
      const coordinator = createCoordinator(options);
      vi.spyOn(coordinator, 'boot');
      return coordinator;
    });
  try {
    const app = createApp({ coreDb, dataRoot, store, ...appOptions });
    for (const { value: coordinator } of coordinators.mock.results)
      await vi.mocked(coordinator.boot).mock.results[0]!.value;
    return { app, coreDb, store, command, appRecord, schema, mode: options.mode ?? 'local' };
  } finally {
    for (const { value: coordinator } of coordinators.mock.results)
      vi.mocked(coordinator.boot).mockRestore();
    coordinators.mockRestore();
  }
}

/** Reuses the real projection assembly over one isolated Kernel authority and exact Worker admission. */
export async function operationProjections(f: Awaited<ReturnType<typeof operationFixture>>) {
  const cliModule = new URL('../../../../skills/openkit-operations.mjs', import.meta.url).href;
  const { operationCatalog } = await import(cliModule);
  const client = createCoreClient({
    baseUrl: 'http://nanocore.test',
    fetch: createLoopbackAppFetch(f.app),
  });
  const requestId = randomUUID();
  const scope = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000001',
  };
  const turn = await runIdempotentCommand({
    store: f.store,
    inflightCommands: new WeakMap(),
    command: 'turn.start',
    requestId,
    scope,
    input: { ...scope, requestId, input: 'Operation invariant' },
    responseKind: 'turn',
    replay: (record) => f.store.getTurn(scope.workspaceId, scope.threadId, record.response.id),
    responseId: (created) => created.id,
    execute: (commandReceipt) =>
      f.store.createTurn(
        scope.workspaceId,
        scope.threadId,
        'Operation invariant',
        f.command.actor,
        undefined,
        {
          commandReceipt,
          agentId: 'agent_codex_host',
          executorKind: 'worker',
          status: 'pending',
          turnId: deriveEntityId('tu', [
            JSON.stringify(f.command.actor),
            scope.workspaceId,
            scope.threadId,
            requestId,
            null,
          ]),
          triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
        }
      ),
  });
  const environmentPackage = await resolveAgentEnvironmentPackage({
    captureCoverage: { scope: 'server', value: 'off' },
    launchId: 'launch_00000000-0000-7dd2-9c72-030c3ef6118f',
    agentSetup: createTestAgentSetup(),
    backend: { kind: 'openshell' },
    createdAt: new Date().toISOString(),
    requestId,
    triggerActor: turn.triggerActor,
    turn,
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  admitTestWorkerTurn(f.store, turn, environmentPackage.scope.launchId, {
    attemptId: testEntityId('attempt', 'lease_operation'),
    environmentPackageSnapshotId: environmentPackage.snapshotId,
  });
  const workerAuthority = createOpenKitAccessTokenRecord(f.coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue_operation',
    requestId,
    triggerActor: turn.triggerActor,
    serverAdminTokenId: workerAuthority.record.tokenId,
    workspaceId: workspaceIdForOwner(turn.owner),
    threadId: turn.threadId,
    turnId: turn.id,
    inputRef: schedulerFixtureInput(
      workspaceIdForOwner(turn.owner),
      turn.id,
      'Operation invariant'
    ),
    requestedAgentId: environmentPackage.agent.agentId,
  });
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'lease_operation'),
    launchId: 'launch_00000000-0000-7dd2-9c72-030c3ef6118f',
    inputRef: environmentPackage.snapshotId,
    bindingRef: 'binding_operation',
    sessionCompatibilityKey: 'operation-projection-session',
    now: () => new Date().toISOString(),
    operationId: 'submit_operation',
  });
  const mcp = new Hono<{ Variables: AuthVariables }>();
  registerWorkerMcpRoutes({
    app: mcp,
    coreDb: f.coreDb,
    store: f.store,
    runtimeConfig: () =>
      createInMemoryRuntimeConfigSnapshot({
        dataRoot: f.command.dataRoot,
        agentManifests: [],
        workspaceMcpServerCatalogs: [],
      }),
    workerMcpGateway: createDefaultWorkerMcpGateway(f.coreDb),
    workerControlGateway: {
      afterWorkerControlAcknowledgement: async <Value>(read: () => Value) => read(),
      authenticatePackageToken: () => environmentPackage,
    } as unknown as WorkerControlGateway,
  });
  const projections: Record<
    string,
    (id: KernelOperationId, args: Record<string, unknown>) => Promise<unknown>
  > = {
    http: async (id, args) => {
      const { requestId, ...body } = args;
      const response = await f.app.request(`/api/app/operations/${id}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw ApiErrorSchema.parse(await response.json());
      expect(response.status).toBe(200);
      return response.json();
    },
    client: (id, args) => client.operations[id](args as never),
    worker: async (id, args) => {
      const { requestId, workspaceId: _workspaceId, ...modelInput } = args;
      const response = await mcp.request('/api/worker-capabilities/mcp/openkit-generative', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer private-test-capability',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: requestId ?? randomUUID(),
          method: 'tools/call',
          params: { name: operationToolName(id), arguments: modelInput },
        }),
      });
      expect(response.status).toBe(200);
      const envelope = (await response.json()) as {
        result?: { structuredContent: unknown };
        error?: { message: string; data?: { code: string } };
      };
      if (envelope.error) throw { ...envelope.error.data, message: envelope.error.message };
      return envelope.result!.structuredContent;
    },
    cli: async (id, args) => {
      const operation = operationCatalog.find((entry: { id: string }) => entry.id === id);
      expect(operation, 'CLI must derive canonical ids from the definition').toBeDefined();
      return operation.handler({ client }, operation.inputSchema.parse(args));
    },
  };
  return { projections, mcp, workerAuthorityTokenId: workerAuthority.record.tokenId };
}

export function generativeRequest(mcp: Hono<{ Variables: AuthVariables }>) {
  return async (method: string, params: Record<string, unknown>) => {
    const response = await mcp.request('/api/worker-capabilities/mcp/openkit-generative', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer private-test-capability',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
}
