import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { resolveWorkspaceMcpServer, WorkspaceMcpServerSchema } from '@openkit/config-schema';
import { Hono } from 'hono';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthVariables } from './auth/middleware.js';
import { createInMemoryRuntimeConfigSnapshot } from './config/runtime-config.js';
import { registerWorkerInferenceRoutes } from './llm/gateway-routes.js';
import { LLMGatewayProviderDispatcher } from './llm/provider-dispatcher.js';
import { ProviderRegistry } from './providers/registry.js';
import { WorkerControlGateway } from './runtime/worker-control-gateway.js';
import {
  createDefaultWorkerMcpGateway,
  resolveWorkerMcpCredentials,
} from './runtime/worker-mcp-gateway.js';
import { createTestAgentSetup, createTestGatewayConfig } from './test-support/agent-environment.js';
import { testEntityId } from './test-support/entity-ids.js';
import { resolveAgentEnvironmentPackage } from './test-support/prepared-agent-environment.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  createTestWorkspaceDb,
  disposeTestStore,
} from './test-support/store.js';

// As in worker-inference-diagnostics.test.ts, isolate membership from the real inference route.
vi.mock('./auth/operation-authorizer.js', async (load) => ({
  ...(await load<typeof import('./auth/operation-authorizer.js')>()),
  currentWorkerLineageWorkspaceAuthority: () => true,
}));
afterEach(() => {
  vi.restoreAllMocks();
});

const cases = [
  {
    form: 'JSON fields',
    message: JSON.stringify({
      detail: 'upstream session expired',
      api_key: 'markerKey',
      access_token: 'markerAccess',
    }),
    markers: ['markerKey', 'markerAccess'],
  },
  {
    form: 'text assignments',
    message: 'upstream exchange failed password=markerPassword refresh_token=markerRefresh',
    markers: ['markerPassword', 'markerRefresh'],
  },
  {
    form: 'Bearer and apiKey controls',
    message: 'upstream authorization refused Bearer markerBearer apiKey=markerPlain',
    markers: ['markerBearer', 'markerPlain'],
  },
  {
    form: 'short bearer before equals',
    message: 'upstream rejected Bearer: qK7mR2s=',
    markers: ['qK7mR2s'],
  },
  {
    form: 'quoted-key JSON after provider text',
    message:
      'provider rejected request: {"api_key":"markerQuotedKey","access_token":"markerQuotedAccess"}',
    markers: ['markerQuotedKey', 'markerQuotedAccess'],
  },
  {
    form: 'URL token control',
    message: 'upstream rejected https://provider.invalid/session?token=markerQuery',
    markers: ['markerQuery'],
  },
];

function expectMasked(records: unknown[][], markers: string[]) {
  const log = inspect(records, { depth: null, maxStringLength: null });
  expect(markers.filter((marker) => log.includes(marker))).toEqual([]);
}

const model = {
  logicalModelId: 'worker-model',
  privateRoute: { providerProfileId: 'provider', providerModel: 'native-model' },
};

async function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'operator-cause-'));
  const coreDb = createTestCoreDb(dataRoot);
  onTestFinished(() => disposeTestStore(dataRoot, coreDb));
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace('Diagnostics');
  const thread = await store.createThread(workspace.id, 'Diagnostics');
  const triggerActor = { kind: 'user', id: testEntityId('usr', 'operator-log') } as const;
  const turn = await store.createTurn(workspace.id, thread.id, 'Request', triggerActor);
  const environmentPackage = await resolveAgentEnvironmentPackage({
    agentSetup: createTestAgentSetup({
      ...model,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }),
    launchId: testEntityId('launch', 'operator-log'),
    backend: { kind: 'openshell' },
    captureCoverage: (await store.getTurnCaptureCoverage(turn.id))!,
    createdAt: new Date().toISOString(),
    requestId: 'req_diagnostics',
    triggerActor,
    turn,
    workspaceCwd: '/workspace',
    workspaceRoots: [],
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { coreDb, environmentPackage, log };
}

it.each(cases)('masks $form in MCP cleanup causes', async (sample) => {
  const { coreDb, environmentPackage, log } = await fixture();
  const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
  onTestFinished(() => {
    closeTestCoreDb(workspaceDb);
  });
  const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
  onTestFinished(() => workerMcpGateway.close());
  const server = WorkspaceMcpServerSchema.parse({
    id: 'remote',
    enabled: true,
    allowedTools: ['echo'],
    schemaPolicy: 'tracking',
    transport: { kind: 'http', endpoint: 'https://mcp.invalid/mcp' },
    credentialBindings: [
      {
        slot: 'auth',
        sink: { kind: 'header', name: 'authorization' },
        vaultGrantId: testEntityId('grant', 'operator-log'),
      },
    ],
  });
  // An unavailable Vault forces teardown. The external client fails during close.
  vi.spyOn(workerMcpGateway, 'closeServer').mockRejectedValue(
    new Error('Client close failed', { cause: new Error(sample.message) })
  );
  await expect(
    resolveWorkerMcpCredentials({
      call: { id: testEntityId('cap', 'operator-log') },
      environmentPackage,
      input: { coreDb, workerMcpGateway },
      operation: 'mcp.list-tools',
      resolved: resolveWorkspaceMcpServer({
        catalog: { schemaVersion: 1, servers: [server] },
        serverId: server.id,
      }),
      workspaceDb,
    })
  ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  expect(log).toHaveBeenCalledWith(
    'worker.mcp.credential-failure',
    expect.objectContaining({
      stage: 'cleanup',
      causes: expect.arrayContaining([expect.any(Object)]),
    })
  );
  expectMasked(log.mock.calls, sample.markers);
});

it.each(cases)('masks $form in provider stream failures at the gateway', async (sample) => {
  const { coreDb, environmentPackage, log } = await fixture();
  const workerControlGateway = new WorkerControlGateway({
    resolveTokenBinding: () => ({ status: 'accepted' }),
  });
  const token = 'B'.repeat(43);
  workerControlGateway.registerSession(environmentPackage, {
    sandboxBindingRef: 'diagnostics-binding',
    workerCapabilityToken: 'C'.repeat(43),
    workerControlToken: 'A'.repeat(43),
    workerInferenceToken: token,
  });
  const profile = {
    id: model.privateRoute.providerProfileId,
    displayName: 'Provider',
    models: [model.privateRoute.providerModel],
    modelMetadata: { 'native-model': { limit: { context: 400_000, output: 32_000 } } },
  };
  const config = createInMemoryRuntimeConfigSnapshot({
    dataRoot: null,
    gatewayConfig: createTestGatewayConfig(model),
    providerRegistry: new ProviderRegistry([{ ...profile, kind: 'local', vendor: 'ollama' }]),
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb,
    workerControlGateway,
    onRawOutputStop: async () => {},
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
    resolveGatewayProvider: () => ({
      ...profile,
      adapterId: 'diagnostic-fixture',
      apiKey: 'synthetic',
      baseUrl: 'https://provider.invalid/v1',
      requiresApiKey: true,
      gatewayCapabilities: { responses: 'bridged', chatCompletions: 'native' },
    }),
    runtimeConfig: () => config,
  });

  // Commit output before the error so the stock client reports a stream-read failure.
  const frames = [
    {
      id: 'chat_test',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'native-model',
      choices: [{ index: 0, delta: { content: 'first chunk' }, finish_reason: null }],
    },
    { error: { message: sample.message } },
  ];
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const response = await app.request('/api/worker-inference/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: model.logicalModelId,
      stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  expect(await response.text()).toContain('first chunk');
  expect(log).toHaveBeenCalledWith(
    'worker.inference.failed',
    expect.objectContaining({
      phase: 'stream-read',
      causes: expect.arrayContaining([expect.any(Object)]),
    })
  );
  expectMasked(log.mock.calls, sample.markers);
});
