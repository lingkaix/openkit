import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StartTaskModeResponseSchema } from '@openkit/app-api-schemas';
import { policyDigest } from '@openkit/protocol/digest';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from './config/runtime-config.js';
import { listExportableWorkspacePermissionDecisions } from './policy/permission-decisions.js';
import { ProviderRegistry } from './providers/registry.js';
import * as productTurnStart from './runtime/product-turn-start.js';
import { getSchedulerPreparationClaims } from './runtime/scheduler-dispatch-loop.js';
import { getWorkerCheckpoint } from './runtime/worker-checkpoints.js';
import { createDefaultWorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import { commandInputHash } from './storage/control-store-input.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from './test-support/app.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { createMcpHttpStub } from './test-support/mcp-http-stub.js';
import { admitTestMcpApproval } from './test-support/mcp-tool-policy.js';
import { admitTestNativeEnvironmentForRoot } from './test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from './test-support/native-task-admission.js';
import { operationRequest } from './test-support/operation-request.js';
import { createPendingRequestFixture } from './test-support/pending-request.js';
import { createTestCoreDb, createTestWorkspaceDb, disposeTestStore } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

vi.mock('./runtime/agent-environment.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/agent-environment.js')>();
  const { withTestPreparedNativeEnvironment } = await import(
    './test-support/native-environment.js'
  );
  return withTestPreparedNativeEnvironment(actual);
});

async function directTask() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'task-format-'));
  const coreDb = createTestCoreDb(dataRoot);
  const userId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = 'th_00000000-0000-7000-8000-000000000001';
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
  const workspaceDb = createTestWorkspaceDb(dataRoot, workspaceId);
  const upstream = await createMcpHttpStub();
  const calls = () => upstream.observed.filter((request) => request.endsWith('|POST|tools/call'));
  const catalog = {
    schemaVersion: 1 as const,
    servers: [
      {
        id: 'echo',
        enabled: true,
        allowedTools: ['echo'],
        credentialBindings: [],
        pinnedSchemaSnapshotId: null,
        packageRootDigest: null,
        componentVersionDigest: `sha256:${'6'.repeat(64)}`,
        bindingRevision: 1,
        lineage: { pluginMemberKey: null, pluginVersionDigest: null },
        schemaPolicy: 'tracking' as const,
        timeoutMs: 2_000,
        transport: { kind: 'http' as const, endpoint: upstream.url, headers: {} },
      },
    ],
  };
  const { manifest } = createTestAgentSetup({
    mcpIds: ['echo'],
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  const snapshot = createInMemoryRuntimeConfigSnapshot({
    dataRoot,
    openKitConfig: { defaults: { defaultAgentId: manifest.id } },
    workspaceConfigs: loadRuntimeConfig(dataRoot).workspaceConfigs,
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: new ProviderRegistry([
      {
        id: 'agent-openrouter',
        displayName: 'Agent OpenRouter',
        kind: 'local',
        models: ['openai/gpt-5.2'],
      },
    ]),
    agentManifests: [manifest],
    workspaceMcpServerCatalogs: [{ catalog, path: join(dataRoot, 'catalog.json'), workspaceId }],
  });
  const mediation = await admitTestMcpApproval({
    coreDb,
    workspaceId,
    serverId: 'echo',
    toolName: 'echo',
    userId,
    threadId,
    turnId: testEntityId('tu', 'conversation-mcp-policy'),
  });
  snapshot.openKitConfig.policy = { ...snapshot.openKitConfig.policy, mediation };
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => snapshot,
  });
  await admitTestNativeEnvironmentForRoot(coreDb, manifest);
  const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
  const app = createApp({
    coreDb,
    store,
    workerMcpGateway,
    fileAdmission: native.fileAdmission,
    turnExecutor: native.executor,
    workerControlGateway: native.workerControlGateway,
    runtimeConfigManager: createRuntimeConfigManager({
      dataRoot: null,
      initialSnapshot: snapshot,
    }),
  });
  const taskAdmissions = vi.spyOn(productTurnStart, 'observeTurnAdmission');
  onTestFinished(async () => {
    native.executor.completion.resolve();
    if (native.executor.launches) await native.executor.execution.catch(() => undefined);
    await Promise.allSettled(
      taskAdmissions.mock.results
        .filter((result) => result.type === 'return')
        .map((result) => result.value.closeout)
    );
    taskAdmissions.mockRestore();
    await Promise.allSettled(getSchedulerPreparationClaims(coreDb).values());
    await native.restore();
    await workerMcpGateway.close();
    await upstream.close();
    await disposeTestStore(dataRoot, coreDb, workspaceDb);
  });
  const requestId = randomUUID();
  const input = 'Call echo';
  const modelId = 'openai/gpt-5.2';
  const start = () =>
    app.request(
      ...operationRequest(
        'task.start',
        { workspaceId, threadId },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, input, modelId }),
        }
      )
    );
  const started = await start();
  expect(started.status, await started.clone().text()).toBe(202);
  const { turn } = StartTaskModeResponseSchema.parse(await started.json());
  await native.executor.launched.promise;
  await native.waitForStartup(turn.id);
  return {
    start,
    coreDb,
    workspaceId,
    threadId,
    userId,
    workspaceDb,
    turn,
    manifest,
    requestId,
    input,
    modelId,
    store,
    app,
    native,
    calls,
  };
}

it('task.start replays the exact logicalModelId hash stored in the checkpoint and receipt', async () => {
  const {
    start,
    workspaceId,
    threadId,
    userId,
    workspaceDb,
    turn,
    requestId,
    input,
    modelId,
    store,
  } = await directTask();
  const expected = commandInputHash({ input, logicalModelId: modelId });
  const replay = await start();
  expect(replay.status, await replay.clone().text()).toBe(202);
  expect(StartTaskModeResponseSchema.parse(await replay.json()).turn.id).toBe(turn.id);
  expect(getWorkerCheckpoint(workspaceDb, workspaceId, threadId, turn.id)?.requestInputHash).toBe(
    expected
  );
  expect(
    store.getCommandRequest('task.start', requestId, { actorId: userId, workspaceId, threadId })
      ?.inputHash
  ).toBe(expected);
  expect(expected).not.toBe(commandInputHash({ input, modelId }));
});

it('G_1 rechecks the same direct Task Worker and initiating human on an original-key approval replay', async () => {
  const {
    coreDb,
    store,
    workspaceId,
    threadId,
    userId,
    workspaceDb,
    turn,
    manifest,
    app,
    native,
    calls,
  } = await directTask();
  const requests = createPendingRequestFixture({ coreDb, store, workspaceId });
  const client = new Client({ name: 'task-format', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL('http://nanocore.test/api/worker-capabilities/mcp/echo'),
        {
          fetch: async (input, init) => app.fetch(new Request(input, init)),
          requestInit: { headers: { authorization: `Bearer ${native.executor.capabilityToken}` } },
        }
      )
    );
    await client.listTools();
    const pending = await client.callTool({
      name: 'echo',
      arguments: { message: 'captured effect' },
    });
    expect(pending.structuredContent).toMatchObject({ status: 'pending-approval' });
    const [record] = requests.list(threadId);
    const decisions = () => listExportableWorkspacePermissionDecisions(workspaceDb, workspaceId);
    const source = decisions().find((d) => d.decisionId === record!.policyDecisionId)!.mediation!;
    const subject = {
      principal: { kind: 'agent', id: manifest.id },
      onBehalfOf: userId,
      actor: { kind: 'agent', id: manifest.id, responsibleUserId: userId },
      responsibleHumanId: userId,
      credentialKind: 'worker-package',
      process: { workspaceId, threadId, turnId: turn.id },
    };
    expect(source.subject).toEqual(subject);
    const logical = {
      operation: 'mcp.call-tool',
      workspaceId,
      resource: { kind: 'mcp-tool', workspaceId, serverId: 'echo', toolName: 'echo' },
      inputReferences: {
        argumentsDigest: policyDigest({ message: 'captured effect' }),
        catalogRevision: record!.catalogRevision,
        packageSnapshotId: record!.packageDigest,
        schemaDigest: null,
      },
      inputAttributes: { contract: 'mcp-tool-summary-v1' },
      restrictingPrincipals: [{ kind: 'human', id: userId }],
    };
    expect(source.proposalDigest).toBe(policyDigest({ ...logical, subject }));
    expect(source.proposalDigest).not.toBe(
      policyDigest({
        ...logical,
        restrictingPrincipals: [],
        subject: { ...subject, principal: { kind: 'human', id: userId }, onBehalfOf: null },
      })
    );
    expect(calls()).toHaveLength(0);
    const requestId = randomUUID();
    const approve = () =>
      app.request(
        ...operationRequest(
          'approval.respond',
          { workspaceId, threadId, turnId: turn.id, approvalRequestId: record!.requestId },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'granted', requestId }),
          }
        )
      );
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await approve();
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'granted' });
    }
    expect(
      decisions()
        .filter((d) => d.approvalId === record!.requestId && d.result === 'allow')
        .map((d) => d.mediation)
    ).toMatchObject([{ subject, proposalDigest: source.proposalDigest }]);
    expect(calls()).toHaveLength(1);
  } finally {
    requests.close();
    await client.close();
  }
});
