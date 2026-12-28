// Gateway route layers §§2–4 and nested access checks.
// Admin diagnostics use the authored routing object and direct member targets.
// Product discovery exposes only logical models and their common contract.
import { randomUUID } from 'node:crypto';
import { AppDiagnosticsResponseSchema } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AuthoredAgentConfig } from '../agents/manifest.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import { computeBootReadinessSnapshot } from '../bootstrap/readiness.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { compileServerPolicy, registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  WorkerControlGateway,
  WorkerControlGatewayError,
} from '../runtime/worker-control-gateway.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  gateway,
  leaf,
  link,
  model,
  profile,
  subscription,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import {
  dispatchLogicalModel,
  registerLlmGatewayRoutes,
  registerWorkerInferenceRoutes,
} from './gateway-routes.js';
import { resolveHarnessLogicalModelCatalog, resolveLogicalModel } from './logical-models.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

const writing = model('writing', [leaf('active')]);
const empty = model('empty-pool', []);
const available = new ProviderRegistry([profile('active')]);

function agentManifest(overrides: Partial<AuthoredAgentConfig> = {}): AuthoredAgentConfig {
  return {
    schemaVersion: 1,
    id: 'agent_codex_host',
    displayName: 'Codex Agent',
    models: {
      preferredLogicalModelId: writing.id,
      allowedLogicalModelIds: [writing.id],
    },
    runtime: {
      kind: 'codex',
      adapter: 'codex-app-server',
      binaries: [
        { id: 'openkit-worker-shim', path: '/usr/local/bin/openkit-worker-shim' },
        { id: 'node', path: '/usr/local/bin/node' },
        { id: 'codex', path: '/usr/local/bin/codex' },
      ],
      image: {
        kind: 'reference',
        pullPolicy: 'if-not-present',
        ref: 'ghcr.io/openkit/worker-codex:test',
      },
      version: '0.130.0',
    },
    extensions: {},
    ...overrides,
  } as AuthoredAgentConfig;
}

it('accepts an explicit allowlist with a declared empty route and offers only the supplied choice', () => {
  const config = agentManifest({
    models: { preferredLogicalModelId: writing.id, allowedLogicalModelIds: [writing.id, empty.id] },
  });
  const deps = {
    gatewayConfig: gateway(writing, empty),
    providerRegistry: available,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  };
  const result = resolveAgentSetup(config, deps);
  expect(result.diagnostics).toEqual([]);
  expect(result.setup?.logicalModels.preferredLogicalModelId).toBe(writing.id);
  expect(result.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([writing.id]);
  const selected = resolveAgentSetup(config, { ...deps, requestedLogicalModelId: empty.id });
  expect(selected.setup).toBeNull();
  expect(selected.diagnostics).not.toContainEqual(
    expect.objectContaining({ code: 'agent_setup.logical_model_not_found' })
  );
  expect(selected.diagnostics).toContainEqual(
    expect.objectContaining({ message: expect.stringContaining(empty.id) })
  );
});

it('native all skips empty and mixed groups and keeps recursively unambiguous Codex mappings', () => {
  const native = (id: string) => leaf(id, id, 'gpt-5.4');
  const config = gateway(
    model('mixed', [link('pure'), leaf('other')]),
    empty,
    model('pure', [link('inner'), native('east')]),
    model('inner', [native('west')])
  );
  const registry = new ProviderRegistry([
    subscription('east'),
    subscription('west'),
    profile('other'),
  ]);
  expect(
    resolveHarnessLogicalModelCatalog(config, registry, 'all')
      .map((m) => m.id)
      .sort()
  ).toEqual(['inner', 'pure']);
  expect(() => resolveHarnessLogicalModelCatalog(config, registry, ['mixed'])).toThrow(/mixed/);
});

it('excludes a missing-key leaf and an unknown-context leaf from the shared contract while intersecting both when keyed', () => {
  const small = {
    ...profile('small', 'native-small', 64000),
    kind: 'direct' as const,
    secretRef: 'test:missing',
  };
  const unknown = {
    id: 'unknown',
    displayName: 'Unknown',
    kind: 'custom' as const,
    models: ['native-unknown'],
  };
  const config = gateway(
    model('combined', [link('known'), leaf('unknown')]),
    model('known', [leaf('small'), leaf('large')])
  );
  const registry = new ProviderRegistry([small, profile('large'), unknown]);
  const unkeyed = resolveLogicalModel(config, registry, 'combined', undefined, () => false);
  expect(unkeyed?.contract?.context).toBe(128000);
  expect(unkeyed?.capabilities).toContain('tool-calling');
  expect(unkeyed?.routes).toContainEqual(
    expect.objectContaining({
      providerProfileId: 'unknown',
      available: false,
      unavailableReason: 'provider_not_dispatchable',
    })
  );
  const keyed = resolveLogicalModel(config, registry, 'combined', undefined, () => true);
  expect(keyed?.contract?.context).toBe(64000);
});

async function publicRoutes(config: ReturnType<typeof gateway>, registry = available) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  const resolveGatewayProvider = vi.fn(() => {
    throw new Error('No provider contact expected');
  });
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => snapshot,
    resolveGatewayProvider,
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
  });
  return { app, fixture, userId, resolveGatewayProvider };
}

it('an authorized direct request names the unavailable root in a 503 without an attempt cause', async () => {
  const { app, fixture, resolveGatewayProvider } = await publicRoutes(gateway(writing, empty));
  const response = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: empty.id,
      input: 'Hello',
      metadata: { openkit: { workspaceId: fixture.workspaceId } },
    }),
  });
  const body = await response.json();
  expect(response.status).toBe(503);
  expect(body.error).toMatchObject({
    code: 'gateway_logical_model_unavailable',
    message: expect.stringContaining(empty.id),
  });
  expect(body.error).not.toHaveProperty('cause');
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});

it('product discovery includes the supplied parent without exposing concrete targets or an empty sibling', async () => {
  const parent = model('editor', [link('writing', 'private-hop')]);
  const { app, resolveGatewayProvider } = await publicRoutes(gateway(parent, writing, empty));
  const response = await app.request('/v1/models');
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data.map((m: { id: string }) => m.id).sort()).toEqual(['editor', 'writing']);
  expect(JSON.stringify(body)).not.toMatch(
    /private-hop|active|native-active|providerProfileId|providerModel|"routes"/
  );
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});

it('diagnostics.app returns the strategy and both direct target kinds under the strict response schema', async () => {
  const parent = model('editor', [link('writing', 'pool'), leaf('spare')], 'manual', 'pool');
  const config = gateway(parent, writing);
  const registry = new ProviderRegistry([profile('active'), profile('spare')]);
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    providerDiagnostics: { summaries: [] },
    agentManifests: [],
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  const impl = createDiagnosticsOperationImplementations({
    dataRoot: null,
    mode: 'local',
    releaseIdentity: { releaseTag: null, sourceCommit: null },
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    runtimeConfig: () => snapshot,
    runtimeConfigManager: {
      status: () => ({
        currentVersion: 1,
        loadedAt: new Date().toISOString(),
        lastReload: null,
        lastFailedReload: null,
        pendingRestart: [],
      }),
    },
    getBootReadiness: () => computeBootReadinessSnapshot({ bootId: 'boot_test' }),
    gatewayUsageTracker: { snapshot: () => ({ summaries: [] }) },
    observeSupply: async () => ({
      modelsAvailable: true,
      providerCredentialConfigured: () => true,
      subscriptionAccounts: { gatewayUnavailableReason: () => null },
    }),
    readinessPorts: () => ({
      dataRoot: null,
      mode: 'server',
      updateState: 'unconfigured',
      isIdle: () => true,
      hasOpenMaintenanceWork: () => false,
      readExecutionHost: async () => ({
        state: 'unconfigured',
        observedAt: null,
        observationAgeMs: null,
        liveProbe: false,
        freshEmpty: null,
      }),
    }),
    securityPosturePorts: () => ({}) as never,
  });
  const raw = await impl['diagnostics.app']({}, {
    caller: CORE_CALLER,
    signal: new AbortController().signal,
  } as never);
  const body = AppDiagnosticsResponseSchema.parse(raw);
  const row = body.gateway.models.find((m) => m.id === 'editor');
  expect(row).toMatchObject({
    routing: { strategy: 'manual', pick: 'pool' },
    routes: [
      expect.objectContaining({ id: 'pool', logicalModelId: 'writing' }),
      expect.objectContaining({ id: 'spare', providerProfileId: 'spare' }),
    ],
  });
  expect(row).not.toHaveProperty('autoFailover');
});

// Access rule for nested logical model names.
it('enforces Agent allowedLogicalModelIds on nested names so a wrapper cannot reach a forbidden logical model', async () => {
  const forbidden = model('forbidden', [leaf('restricted')]);
  const wrapperOnly = model('wrapper-only', [link('forbidden')]);
  const wrapperWithBackup = model('wrapper-with-backup', [link('forbidden'), leaf('allowed')]);
  const config = gateway(wrapperOnly, wrapperWithBackup, forbidden);
  const registry = new ProviderRegistry([profile('restricted'), profile('allowed')]);

  const bothAllowedSetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-only',
        allowedLogicalModelIds: ['wrapper-only', 'forbidden'],
      },
    }),
    {
      gatewayConfig: config,
      providerRegistry: registry,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }
  );
  expect(bothAllowedSetup.diagnostics).toEqual([]);
  expect(bothAllowedSetup.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([
    'wrapper-only',
    'forbidden',
  ]);

  const onlySetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-only',
        allowedLogicalModelIds: ['wrapper-only'],
      },
    }),
    {
      gatewayConfig: config,
      providerRegistry: registry,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }
  );
  expect(onlySetup.setup).toBeNull();
  expect(onlySetup.diagnostics).toContainEqual(
    expect.objectContaining({ code: 'agent_setup.logical_model_not_allowed' })
  );

  const backupSetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'wrapper-with-backup',
        allowedLogicalModelIds: ['wrapper-with-backup'],
      },
    }),
    {
      gatewayConfig: config,
      providerRegistry: registry,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }
  );
  expect(backupSetup.diagnostics).toEqual([]);
  expect(backupSetup.setup?.logicalModels.allowed.map((m) => m.id)).toEqual([
    'wrapper-with-backup',
  ]);

  const routes = supply(config, [profile('restricted'), profile('allowed')]);
  const contacted: string[] = [];
  const answer = await dispatchLogicalModel({
    logicalModel: routes.resolve('wrapper-with-backup').logicalModel,
    signal: new AbortController().signal,
    resolveGatewayProvider: routes.provider,
    isLogicalModelAllowed: (id) => id === 'wrapper-with-backup',
    attempt: async ({ provider }) => {
      contacted.push(provider.id);
      return provider.id;
    },
  });
  expect(answer).toBe('allowed');
  expect(contacted).toEqual(['allowed']);
});

it('enforces Server Policy llm.gateway.use prohibition on nested logical model wrappers and discovery', async () => {
  const nested = model('outer', [link('writing')]);
  const { app, fixture, userId, resolveGatewayProvider } = await publicRoutes(
    gateway(nested, writing)
  );
  const adminId = allocateEntityId('usr');
  const compiled = compileServerPolicy({
    schemaVersion: 1,
    statements: [
      {
        id: 'prohibit-user-gateway',
        kind: 'permission',
        state: 'active',
        effect: 'prohibit',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: adminId },
        authority: { kind: 'human', userId: adminId },
        authoredAt: new Date().toISOString(),
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['llm.gateway.use'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      },
    ],
  });
  expect(compiled.invalidError).toBeUndefined();
  await recordProductPermissionDecision({
    coreDb: { dataRoot: fixture.dataRoot },
    decisionId: allocateEntityId('pd'),
    ownerScope: 'server',
    policyEngineVersion: 'openkit-policy-kernel:v1',
    policySnapshotId: compiled.revision,
    subjectSummary: { kind: 'human', id: adminId },
    action: 'workspace.configure',
    resourceSummary: { kind: 'policy-document', policyRevision: compiled.revision },
    contextSummary: { operation: 'policy.write' },
    result: 'allow',
    reasonCode: 'policy_write_admitted',
    enforcementPoint: 'administration.configuration.apply',
  });
  onTestFinished(registerLoadedServerPolicy(fixture.dataRoot, () => compiled));
  const directRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'writing', input: 'Hello' }),
  });
  const nestedRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'outer', input: 'Hello' }),
  });
  const modelsRes = await app.request('/v1/models');
  expect(directRes.status).toBe(403);
  expect(nestedRes.status).toBe(403);
  expect(modelsRes.status).toBe(403);
  expect(resolveGatewayProvider).not.toHaveBeenCalled();
});

it('Worker Turn uses a recovered nested model allowed by the Agent and never reaches a forbidden nested model', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const workspaceId = fixture.workspaceId;
  const owner = { kind: 'workspace' as const, workspaceId };
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'user' as const, id: userId };
  const nowIso = new Date().toISOString();
  const thread = await createThread(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    id: allocateEntityId('th'),
    owner,
    name: 'Worker Nested Recovery',
    preview: 'Worker Nested Recovery',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const turn = await createTurn(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Run',
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });

  const forbidden = model('nested-forbidden', [leaf('forbidden-p')]);
  const recovered = model('nested-recovered', [leaf('recovered-p')]);
  const root = model(
    'worker-root',
    [link('nested-forbidden'), link('nested-recovered'), leaf('primary-p')],
    'order'
  );
  const config = gateway(root, forbidden, recovered);
  const manifest = agentManifest({
    models: {
      preferredLogicalModelId: 'worker-root',
      allowedLogicalModelIds: ['worker-root', 'nested-recovered'],
    },
  });

  // At Turn start, recovered-p is absent so the AEP package only lists worker-root.
  const startRegistry = new ProviderRegistry([profile('forbidden-p'), profile('primary-p')]);
  const setupResult = resolveAgentSetup(manifest, {
    gatewayConfig: config,
    providerRegistry: startRegistry,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  expect(setupResult.diagnostics).toEqual([]);
  expect(setupResult.setup).not.toBeNull();
  expect(setupResult.setup!.logicalModels.allowed.map((m) => m.id)).toEqual(['worker-root']);

  const launchId = allocateEntityId('launch');
  const snapshotId = `snap_${randomUUID()}`;
  const aep = buildWorkerEnvironmentPackage({
    snapshotId,
    launchId,
    requestId: randomUUID(),
    turn: { ...turn, items: [] },
    inputText: 'Check nested recovery',
    setup: setupResult.setup!,
    supply: {
      environment: {
        imageDigest: `sha256:${'a'.repeat(64)}`,
        defaultsDigest: `sha256:${'b'.repeat(64)}`,
        values: {},
      },
      skills: { skills: [], files: [] },
      teamServers: [],
      secrets: {
        credentials: { declarations: [] },
        vault: { grants: [], references: [] },
      },
      secretFiles: [],
      policy: {
        rules: {
          filesystem: { default: 'deny', enforcement: 'openshell', rules: [] },
          network: { default: 'deny', enforcement: 'openshell', rules: [] },
        },
        intent: {
          additionalFilesystemGrants: [],
          additionalNetworkEndpoints: [],
        },
      },
      observability: {
        captureCoverage: { scope: 'server', value: 'off' },
        audit: { required: true, formats: { preferred: 'ocsf-json' } },
        evidence: { collectBackendLogs: true, collectSessionFiles: true },
      },
    },
    imageDigest: `sha256:${'a'.repeat(64)}`,
    workSlotRef: 'slot-1',
    source: null,
    context: {
      id: `context_${turn.id}`,
      kind: 'generated',
      access: 'read-only',
      source: { kind: 'generated', pathRef: 'context/test' },
      target: '/workspace/context',
      materialization: {
        strategy: 'filesystem',
        slotId: 'context',
        contentDigest: `sha256:${'c'.repeat(64)}`,
      },
    },
    now: nowIso,
  });
  expect(aep.llm.routes.map((r) => r.model)).toEqual(['worker-root']);

  // Mid-Turn, recovered-p comes back online.
  const recoveredProfiles = [profile('forbidden-p'), profile('recovered-p'), profile('primary-p')];
  const recoveredSupply = supply(config, recoveredProfiles);
  const liveSnapshot = {
    gatewayConfig: config,
    providerRegistry: new ProviderRegistry(recoveredProfiles),
    openKitConfig: { schemaVersion: 1 },
    agentManifests: [manifest],
    workspaceConfigs: [
      {
        workspaceId,
        path: 'workspace.jsonc',
        config: {
          schemaVersion: 1,
          workspace: { id: workspaceId, displayName: 'Test', agents: [] },
        },
      },
    ],
  } as unknown as RuntimeConfigSnapshot;

  const controlGateway = new WorkerControlGateway({
    resolveTokenBinding: async () => ({ status: 'accepted' }),
  });
  const { workerInferenceToken } = controlGateway.registerSession(aep, {
    sandboxBindingRef: 'sbx-nested-recovery',
  });
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const contacted: string[] = [];
  vi.spyOn(dispatcher, 'createResponses').mockImplementation(async (provider, request, context) => {
    contacted.push(provider.id);
    const done = context?.transport?.rawOutput?.sourceStarted?.();
    context?.transport?.rawOutput?.sourceEvent?.();
    done?.();
    return {
      id: `resp-${provider.id}`,
      object: 'response',
      model: request.model,
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Done' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
  });

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: dispatcher,
    workerControlGateway: controlGateway,
    runtimeConfig: () => liveSnapshot,
    resolveGatewayProvider: recoveredSupply.provider,
    readWorkerAdmission: async () => ({
      workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      triggerActor: actor,
      serverAdminTokenId: null,
      credentialRef: null,
    }),
    onRawOutputStop: async () => {},
  });

  const res = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'worker-root', input: 'Hello' }),
  });
  expect(res.status).toBe(200);
  expect(contacted).toEqual(['recovered-p']);
});

it('Worker Turn keeps using its started root model when removed from live Agent allowlist while live list still governs nested names', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const workspaceId = fixture.workspaceId;
  const owner = { kind: 'workspace' as const, workspaceId };
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'user' as const, id: userId };
  const nowIso = new Date().toISOString();
  const thread = await createThread(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    id: allocateEntityId('th'),
    owner,
    name: 'Worker Root Exempt',
    preview: 'Worker Root Exempt',
    status: 'active',
    entryPath: 'conversation',
    visibility: 'workspace',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const turn = await createTurn(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: thread.id,
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Run',
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });

  const forbidden = model('nested-forbidden', [leaf('forbidden-p')]);
  const allowed = model('nested-allowed', [leaf('allowed-p')]);
  const root = model(
    'worker-root',
    [link('nested-forbidden'), link('nested-allowed'), leaf('primary-p')],
    'order'
  );
  const other = model('other-model', [leaf('other-p')]);
  const config = gateway(root, forbidden, allowed, other);
  const allProfiles = [
    profile('forbidden-p'),
    profile('allowed-p'),
    profile('primary-p'),
    profile('other-p'),
  ];
  const allRegistry = new ProviderRegistry(allProfiles);
  const allSupply = supply(config, allProfiles);

  const startManifest = agentManifest({
    models: {
      preferredLogicalModelId: 'worker-root',
      allowedLogicalModelIds: ['worker-root', 'nested-allowed'],
    },
  });
  const setupResult = resolveAgentSetup(startManifest, {
    gatewayConfig: config,
    providerRegistry: allRegistry,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  expect(setupResult.diagnostics).toEqual([]);
  expect(setupResult.setup).not.toBeNull();

  const launchId = allocateEntityId('launch');
  const snapshotId = `snap_${randomUUID()}`;
  const aep = buildWorkerEnvironmentPackage({
    snapshotId,
    launchId,
    requestId: randomUUID(),
    turn: { ...turn, items: [] },
    inputText: 'Keep started root model',
    setup: setupResult.setup!,
    supply: {
      environment: {
        imageDigest: `sha256:${'a'.repeat(64)}`,
        defaultsDigest: `sha256:${'b'.repeat(64)}`,
        values: {},
      },
      skills: { skills: [], files: [] },
      teamServers: [],
      secrets: {
        credentials: { declarations: [] },
        vault: { grants: [], references: [] },
      },
      secretFiles: [],
      policy: {
        rules: {
          filesystem: { default: 'deny', enforcement: 'openshell', rules: [] },
          network: { default: 'deny', enforcement: 'openshell', rules: [] },
        },
        intent: {
          additionalFilesystemGrants: [],
          additionalNetworkEndpoints: [],
        },
      },
      observability: {
        captureCoverage: { scope: 'server', value: 'off' },
        audit: { required: true, formats: { preferred: 'ocsf-json' } },
        evidence: { collectBackendLogs: true, collectSessionFiles: true },
      },
    },
    imageDigest: `sha256:${'a'.repeat(64)}`,
    workSlotRef: 'slot-1',
    source: null,
    context: {
      id: `context_${turn.id}`,
      kind: 'generated',
      access: 'read-only',
      source: { kind: 'generated', pathRef: 'context/test' },
      target: '/workspace/context',
      materialization: {
        strategy: 'filesystem',
        slotId: 'context',
        contentDigest: `sha256:${'c'.repeat(64)}`,
      },
    },
    now: nowIso,
  });

  // Mid-Turn, an administrator removes worker-root from the live Agent allowlist.
  let liveAllowedIds: string[] = ['nested-allowed'];
  const liveSnapshot = () =>
    ({
      gatewayConfig: config,
      providerRegistry: allRegistry,
      openKitConfig: { schemaVersion: 1 },
      agentManifests: [
        agentManifest({
          models: {
            preferredLogicalModelId: 'other-model',
            allowedLogicalModelIds: liveAllowedIds,
          },
        }),
      ],
      workspaceConfigs: [
        {
          workspaceId,
          path: 'workspace.jsonc',
          config: {
            schemaVersion: 1,
            workspace: { id: workspaceId, displayName: 'Test', agents: [] },
          },
        },
      ],
    }) as unknown as RuntimeConfigSnapshot;

  const controlGateway = new WorkerControlGateway({
    resolveTokenBinding: async () => ({ status: 'accepted' }),
  });
  const { workerInferenceToken } = controlGateway.registerSession(aep, {
    sandboxBindingRef: 'sbx-root-exempt',
  });
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const contacted: string[] = [];
  vi.spyOn(dispatcher, 'createResponses').mockImplementation(async (provider, request, context) => {
    contacted.push(provider.id);
    const done = context?.transport?.rawOutput?.sourceStarted?.();
    context?.transport?.rawOutput?.sourceEvent?.();
    done?.();
    return {
      id: `resp-${provider.id}`,
      object: 'response',
      model: request.model,
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Done' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
  });

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: dispatcher,
    workerControlGateway: controlGateway,
    runtimeConfig: liveSnapshot,
    resolveGatewayProvider: allSupply.provider,
    readWorkerAdmission: async () => ({
      workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      triggerActor: actor,
      serverAdminTokenId: null,
      credentialRef: null,
    }),
    onRawOutputStop: async () => {},
  });

  // Root model worker-root still works for this Turn via nested-allowed (never nested-forbidden).
  const firstRes = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'worker-root', input: 'Hello' }),
  });
  expect(firstRes.status).toBe(200);
  expect(contacted).toEqual(['allowed-p']);

  // Removing nested-allowed too still allows worker-root's own direct route while blocking both nested names.
  liveAllowedIds = ['other-model'];
  const secondRes = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'worker-root', input: 'Hello again' }),
  });
  expect(secondRes.status).toBe(200);
  expect(contacted).toEqual(['allowed-p', 'primary-p']);
});

it('preserves 503 service_unavailable from WorkerControlGatewayError while keeping 401 and 403 unauthorized without leaking reasons', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);

  const authResults: Array<() => never> = [
    () => {
      throw new WorkerControlGatewayError(
        'shared_sandbox_drain_pending',
        'Private internal drain reason that must not leak.',
        503
      );
    },
    () => {
      throw new WorkerControlGatewayError(
        'token_mismatch',
        'Private unauthorized reason that must not leak.',
        401
      );
    },
    () => {
      throw new WorkerControlGatewayError(
        'token_forbidden',
        'Private forbidden reason that must not leak.',
        403
      );
    },
  ];
  let index = 0;
  const controlGateway = {
    authenticatePackageToken: async () => {
      const next = authResults[index++]!;
      return next();
    },
  } as unknown as WorkerControlGateway;

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
    workerControlGateway: controlGateway,
    runtimeConfig: () =>
      ({
        gatewayConfig: gateway(writing),
        providerRegistry: available,
        openKitConfig: { schemaVersion: 1 },
      }) as unknown as RuntimeConfigSnapshot,
    resolveGatewayProvider: () => {
      throw new Error('Should not be called');
    },
    onRawOutputStop: async () => {},
  });

  const unavailableRes = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'writing', input: 'Hello' }),
  });
  expect(unavailableRes.status).toBe(503);
  const unavailableBody = (await unavailableRes.json()) as {
    error: { code: string; message: string; type: string };
  };
  expect(unavailableBody.error).toEqual({
    code: 'worker_inference_unavailable',
    message: 'OpenKit could not check the access of this Worker right now. Try the request again.',
    type: 'service_unavailable',
  });
  expect(JSON.stringify(unavailableBody)).not.toContain('shared_sandbox_drain_pending');
  expect(JSON.stringify(unavailableBody)).not.toContain('Private internal drain');

  const unauthRes = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'writing', input: 'Hello' }),
  });
  expect(unauthRes.status).toBe(401);
  const unauthBody = (await unauthRes.json()) as {
    error: { code: string; message: string; type: string };
  };
  expect(unauthBody.error).toEqual({
    code: 'worker_inference_unauthorized',
    message: 'Worker inference authorization failed.',
    type: 'invalid_request_error',
  });
  expect(JSON.stringify(unauthBody)).not.toContain('Private unauthorized');

  const forbiddenRes = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'writing', input: 'Hello' }),
  });
  expect(forbiddenRes.status).toBe(403);
  const forbiddenBody = (await forbiddenRes.json()) as {
    error: { code: string; message: string; type: string };
  };
  expect(forbiddenBody.error).toEqual({
    code: 'worker_inference_unauthorized',
    message: 'Worker inference authorization failed.',
    type: 'invalid_request_error',
  });
  expect(JSON.stringify(forbiddenBody)).not.toContain('Private forbidden');
});
