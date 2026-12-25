// Contract & format-condition proofs for routes: "shipped" (A-MED-41 and Format Conditions 1-4, 6).
import { randomUUID } from 'node:crypto';
import type { GatewayConfig, ProviderProfile } from '@openkit/config-schema';
import { GATEWAY_ROUTING_FEATURE } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthoredAgentConfig } from '../agents/manifest.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import {
  computeBootReadinessSnapshot,
  computeCurrentReadiness,
  createBootId,
} from '../bootstrap/readiness.js';
import {
  listCapabilityCallsOffMain,
  listUsageRecordsOffMain,
} from '../capability/gateway-storage.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { compileServerPolicy, registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn } from '../runtime/work-history-writes.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { leaf, link, model, subscriptions } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { planLogicalModel } from './gateway-execution.js';
import { registerLlmGatewayRoutes, registerWorkerInferenceRoutes } from './gateway-routes.js';
import {
  isResolvedLogicalModelConcreteRoute,
  resolveHarnessLogicalModelCatalog,
  resolveLogicalModelCatalog,
  summarizeGatewayModelSupply,
} from './logical-models.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import type { ShippedModelTierTable } from './shipped-tier-expansion.js';

const { SAMPLE_SHIPPED_TIERS, activeTierTable } = vi.hoisted(() => {
  const sample: ShippedModelTierTable = {
    pro: [
      { provider: 'openai-codex', model: 'gpt-5.4' },
      { provider: 'openai', model: 'gpt-5.4' },
      { provider: 'anthropic', model: 'claude-opus-4.6' },
    ],
    core: [
      { provider: 'openai-codex', model: 'gpt-5.4' },
      { provider: 'openai', model: 'gpt-5.4' },
      { provider: 'xai', model: 'grok-4.7' },
      { provider: 'anthropic', model: 'claude-sonnet-4.6' },
      { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6' },
    ],
    flash: [{ provider: 'google', model: 'gemini-2.5-flash' }],
    lite: [{ provider: 'openai', model: 'gpt-5-mini' }],
  };
  return { SAMPLE_SHIPPED_TIERS: sample, activeTierTable: { current: sample } };
});

vi.mock('./shipped-tier-expansion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shipped-tier-expansion.js')>();
  return {
    ...actual,
    expandShippedTierRoutes: (input: Parameters<typeof actual.expandShippedTierRoutes>[0]) =>
      actual.expandShippedTierRoutes(input, activeTierTable.current),
  };
});

afterEach(() => {
  activeTierTable.current = SAMPLE_SHIPPED_TIERS;
  vi.restoreAllMocks();
});

function shippedGateway(...extraModels: GatewayConfig['logicalModels']): GatewayConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    defaultLogicalModelId: 'core',
    logicalModels: [
      {
        id: 'core',
        displayName: 'Core',
        contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
        routes: 'shipped',
      },
      ...extraModels,
    ],
  };
}

function directProfile(
  id: string,
  options: {
    readonly vendor?: string;
    readonly kind?: 'direct' | 'custom' | 'local';
    readonly baseUrl?: string;
    readonly models?: string[];
    readonly secretRef?: string;
  } = {}
): ProviderProfile {
  const models = options.models ?? ['gpt-5.4'];
  return {
    id,
    displayName: id,
    kind: options.kind ?? 'direct',
    ...(options.vendor !== undefined ? { vendor: options.vendor } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.secretRef !== undefined ? { secretRef: options.secretRef } : {}),
    models,
    modelMetadata: Object.fromEntries(
      models.map((m) => [
        m,
        {
          limit: { context: 128_000, output: 4096 },
          modalities: { input: ['text'], output: ['text'] },
        },
      ])
    ),
  };
}

function subProfile(
  id: string,
  family: 'openai-codex' | 'xai',
  accountSlotId: string,
  models: string[]
): ProviderProfile {
  return {
    id,
    displayName: id,
    kind: 'oauth',
    vendor: family,
    models,
    extensions: { openkit: { subscriptionAccount: { accountSlotId } } },
    modelMetadata: Object.fromEntries(
      models.map((m) => [
        m,
        {
          limit: { context: 128_000, output: 4096 },
          modalities: { input: ['text'], output: ['text'] },
        },
      ])
    ),
  };
}

function agentManifest(overrides: Partial<AuthoredAgentConfig> = {}): AuthoredAgentConfig {
  return {
    schemaVersion: 1,
    id: 'agent_shipped_test',
    displayName: 'Shipped Agent',
    models: {
      preferredLogicalModelId: 'core',
      allowedLogicalModelIds: ['core'],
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

it('never expands a custom, local, or non-official baseUrl profile into a shipped tier', async () => {
  const customProxy = directProfile('custom-proxy', {
    kind: 'custom',
    vendor: 'openai',
    baseUrl: 'https://proxy.example.invalid/v1',
    models: ['gpt-5.4'],
  });
  const localEndpoint = directProfile('local-endpoint', {
    kind: 'local',
    vendor: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['gpt-5.4'],
  });
  const nonOfficialProxy = directProfile('openai-proxy', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://evil-proxy.example.invalid/v1',
    models: ['gpt-5.4'],
  });
  const httpDowngrade = directProfile('openai-http', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'http://api.openai.com/v1',
    models: ['gpt-5.4'],
  });
  const queryTampered = directProfile('openai-query', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1?route=proxy',
    models: ['gpt-5.4'],
  });
  const unknownVendor = directProfile('custom-vendor', {
    kind: 'direct',
    vendor: 'my-custom-vendor',
    baseUrl: 'https://custom-vendor.example.invalid/v1',
    models: ['gpt-5.4'],
  });
  const localBackendProfile: ProviderProfile = {
    ...directProfile('local-llama-spoof', {
      kind: 'direct',
      vendor: 'openai',
      models: ['gpt-5.4'],
    }),
    extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
  };
  const oauthCustomBaseUrl: ProviderProfile = {
    ...subProfile('codex-custom-url', 'openai-codex', 'codex-custom-slot', ['gpt-5.4']),
    baseUrl: 'https://proxy.example.invalid/codex',
  };
  const officialExplicit = directProfile('openai-official', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1/',
    models: ['gpt-5.4'],
  });
  const officialDefault = directProfile('anthropic-official', {
    kind: 'direct',
    vendor: 'anthropic',
    models: ['claude-sonnet-4.6'],
  });

  const registry = new ProviderRegistry([
    customProxy,
    localEndpoint,
    nonOfficialProxy,
    httpDowngrade,
    queryTampered,
    unknownVendor,
    localBackendProfile,
    oauthCustomBaseUrl,
    officialExplicit,
    officialDefault,
  ]);
  const [core] = resolveLogicalModelCatalog(shippedGateway(), registry, undefined, () => true);
  const concrete = core!.routes.filter(isResolvedLogicalModelConcreteRoute);
  expect(concrete.map((r) => [r.providerProfileId, r.providerModel])).toEqual([
    ['openai-official', 'gpt-5.4'],
    ['anthropic-official', 'claude-sonnet-4.6'],
  ]);

  // When only custom/non-official profiles exist, a shipped tier call fails 503 with zero Provider contact,
  // while an explicit authored route member can still reach the custom profile.
  const onlyCustomRegistry = new ProviderRegistry([customProxy, nonOfficialProxy]);
  const config = shippedGateway(model('explicit-custom', [leaf('custom-proxy', 'c', 'gpt-5.4')]));
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: onlyCustomRegistry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const spy = vi.spyOn(dispatcher, 'createResponses').mockResolvedValue({
    id: 'resp-custom',
    object: 'response',
    model: 'gpt-5.4',
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'ok' }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => snapshot,
    providerCredentialConfigured: () => true,
    resolveGatewayProvider: (id, nativeModel, _ctx, reg) =>
      resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel),
    llmGatewayDispatcher: dispatcher,
  });

  const shippedRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Hello',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(shippedRes.status).toBe(503);
  expect(spy).not.toHaveBeenCalled();

  const authoredRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'explicit-custom',
      input: 'Hello',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(authoredRes.status).toBe(200);
  expect(spy).toHaveBeenCalledTimes(1);
});

it('orders subscription accounts before API keys across codex/openai and within xai in deterministic profile-id order', async () => {
  const subs = await subscriptions();
  onTestFinished(subs.close);
  await subs.login('codex-slot', 'openai-codex');
  await subs.login('xai-slot-b', 'xai');
  await subs.login('xai-slot-a', 'xai');
  await subs.manager.createAccount({ subscriptionProviderId: 'xai', accountSlotId: 'xai-offline' });

  const codexSub = subProfile('codex-sub', 'openai-codex', 'codex-slot', ['gpt-5.4']);
  const openaiKey = directProfile('openai-key', {
    vendor: 'openai',
    models: ['gpt-5.4'],
    secretRef: 'vault_openai',
  });
  const xaiSubB = subProfile('xai-sub-b', 'xai', 'xai-slot-b', ['grok-4.7']);
  const xaiSubA = subProfile('xai-sub-a', 'xai', 'xai-slot-a', ['grok-4.7']);
  const xaiSubOffline = subProfile('xai-sub-offline', 'xai', 'xai-offline', ['grok-4.7']);
  const xaiKeyZ = directProfile('xai-key-z', {
    vendor: 'xai',
    models: ['grok-4.7'],
    secretRef: 'vault_xai_z',
  });
  const xaiKeyA = directProfile('xai-key-a', {
    vendor: 'xai',
    models: ['grok-4.7'],
    secretRef: 'vault_xai_a',
  });
  const xaiKeyMissing = directProfile('xai-key-missing', {
    vendor: 'xai',
    models: ['grok-4.7'],
    secretRef: 'vault_missing',
  });

  const registry = new ProviderRegistry([
    openaiKey,
    codexSub,
    xaiKeyZ,
    xaiSubB,
    xaiKeyA,
    xaiSubA,
    xaiSubOffline,
    xaiKeyMissing,
  ]);
  const [core] = resolveLogicalModelCatalog(
    shippedGateway(),
    registry,
    subs.manager,
    (secretRef) => secretRef !== 'vault_missing'
  );
  const concrete = core!.routes.filter(isResolvedLogicalModelConcreteRoute);
  // Codex subscription precedes OpenAI API key; xAI subscriptions precede xAI API keys in code-unit id order;
  // logged-out subscriptions and missing-key profiles are omitted without unavailable entries.
  expect(concrete.map((r) => r.providerProfileId)).toEqual([
    'codex-sub',
    'openai-key',
    'xai-sub-a',
    'xai-sub-b',
    'xai-key-a',
    'xai-key-z',
  ]);
  expect(concrete.every((r) => r.available && r.unavailableReason === null)).toBe(true);

  // Format Condition 1 table-order invariant: for every tier and shared model, openai-codex precedes openai.
  for (const [tier, entries] of Object.entries(SAMPLE_SHIPPED_TIERS)) {
    const firstCodexByModel = new Map<string, number>();
    const firstOpenAiByModel = new Map<string, number>();
    entries.forEach((entry, index) => {
      if (entry.provider === 'openai-codex' && !firstCodexByModel.has(entry.model)) {
        firstCodexByModel.set(entry.model, index);
      }
      if (entry.provider === 'openai' && !firstOpenAiByModel.has(entry.model)) {
        firstOpenAiByModel.set(entry.model, index);
      }
    });
    for (const [modelName, codexIndex] of firstCodexByModel) {
      const openAiIndex = firstOpenAiByModel.get(modelName);
      if (openAiIndex !== undefined) {
        expect(
          codexIndex,
          `${tier}:${modelName} must list openai-codex before openai`
        ).toBeLessThan(openAiIndex);
      }
    }
  }

  // Format Condition 1 deciding call: when both a Codex subscription and an OpenAI API key are connected,
  // a live Gateway request asks the Codex subscription first.
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const twoProviderRegistry = new ProviderRegistry([openaiKey, codexSub]);
  const snapshot = {
    gatewayConfig: shippedGateway(),
    providerRegistry: twoProviderRegistry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const askedProviders: string[] = [];
  vi.spyOn(dispatcher, 'createResponses').mockImplementation(async (provider, request) => {
    askedProviders.push(provider.id);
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
          content: [{ type: 'output_text', text: `answered by ${provider.id}` }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => snapshot,
    providerSubscriptionAccountManager: subs.manager,
    providerCredentialConfigured: () => true,
    resolveGatewayProvider: (id, nativeModel, _ctx, reg) =>
      resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel),
    llmGatewayDispatcher: dispatcher,
  });

  const liveRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Which provider answers first?',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(liveRes.status).toBe(200);
  expect(askedProviders).toEqual(['codex-sub']);
});

it('matches vendorless profiles by id via readProviderAdapterId, prefixed models, and OpenRouter maker prefixes while skipping unlisted models', async () => {
  const subs = await subscriptions();
  onTestFinished(subs.close);
  await subs.login('codex-prefixed', 'openai-codex');

  const vendorlessOpenAi = directProfile('openai', {
    // No vendor field: must match "openai" via readProviderAdapterId.
    models: ['gpt-5.4'],
  });
  const prefixedCodex = subProfile('codex-prefixed', 'openai-codex', 'codex-prefixed', [
    'openai-codex/gpt-5.4',
  ]);
  const openrouter = directProfile('openrouter-main', {
    vendor: 'openrouter',
    models: ['anthropic/claude-sonnet-4.6'],
  });
  const anthropicUnlisted = directProfile('anthropic-other', {
    vendor: 'anthropic',
    models: ['claude-haiku-4.5'],
  });

  const registry = new ProviderRegistry([
    vendorlessOpenAi,
    prefixedCodex,
    openrouter,
    anthropicUnlisted,
  ]);
  const [core] = resolveLogicalModelCatalog(shippedGateway(), registry, subs.manager, () => true);
  const concrete = core!.routes.filter(isResolvedLogicalModelConcreteRoute);
  expect(concrete.map((r) => [r.id, r.providerProfileId, r.providerModel])).toEqual([
    ['shipped:codex-prefixed:openai-codex/gpt-5.4', 'codex-prefixed', 'openai-codex/gpt-5.4'],
    ['shipped:openai:gpt-5.4', 'openai', 'gpt-5.4'],
    [
      'shipped:openrouter-main:anthropic/claude-sonnet-4.6',
      'openrouter-main',
      'anthropic/claude-sonnet-4.6',
    ],
  ]);
});

it('explains empty shipped tier expansions in readiness, setup diagnostics, and 503 responses while diagnostics.app shows present members', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);

  const emptyConfig = shippedGateway(model('team-wrapper', [link('core')]));
  const emptyRegistry = new ProviderRegistry([]);
  const supplySummary = summarizeGatewayModelSupply(
    { gatewayConfig: emptyConfig, providerRegistry: emptyRegistry },
    undefined,
    () => true
  );
  expect(supplySummary.available).toBe(false);
  expect(supplySummary.unavailableReason).toContain('openai-codex');
  expect(supplySummary.unavailableReason).toContain('openai');
  expect(supplySummary.unavailableReason).toContain('anthropic');

  const readiness = computeCurrentReadiness({
    snapshot: computeBootReadinessSnapshot({ bootId: createBootId() }),
    vaultHealth: 'available',
    llmGatewayAvailable: supplySummary.available,
    llmGatewayUnavailableMessage: supplySummary.unavailableReason,
    dataRoot: fixture.dataRoot,
  });
  expect(readiness.subsystems.llmGateway.state).toBe('degraded');
  expect(readiness.subsystems.llmGateway.reasons[0]?.message).toContain('openai-codex');
  expect(readiness.subsystems.llmGateway.reasons[0]?.message).toContain('openai');

  const setup = resolveAgentSetup(
    agentManifest({
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
    }),
    {
      gatewayConfig: emptyConfig,
      providerRegistry: emptyRegistry,
    }
  );
  expect(setup.diagnostics[0]?.message).toContain('openai-codex');
  expect(setup.diagnostics[0]?.message).toContain('core');

  // Empty shipped tier behind another logical model explains the missing providers in setup too.
  const nestedSetup = resolveAgentSetup(
    agentManifest({
      models: {
        preferredLogicalModelId: 'team-wrapper',
        allowedLogicalModelIds: ['team-wrapper', 'core'],
      },
    }),
    {
      gatewayConfig: emptyConfig,
      providerRegistry: emptyRegistry,
    }
  );
  expect(nestedSetup.diagnostics[0]?.message).toContain('team-wrapper');
  expect(nestedSetup.diagnostics[0]?.message).toContain('openai-codex');
  expect(nestedSetup.diagnostics[0]?.message).toContain('openai');

  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () =>
      ({
        gatewayConfig: emptyConfig,
        providerRegistry: emptyRegistry,
        openKitConfig: { schemaVersion: 1 },
      }) as unknown as RuntimeConfigSnapshot,
    resolveGatewayProvider: () => {
      throw new Error('Should not be called');
    },
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
  });
  for (const requestedModel of ['core', 'team-wrapper']) {
    const res503 = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: requestedModel,
        input: 'Hello',
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
      }),
    });
    expect(res503.status).toBe(503);
    const body503 = (await res503.json()) as { error: { code: string; message: string } };
    expect(body503.error.code).toBe('gateway_logical_model_unavailable');
    expect(body503.error.message).toContain('openai-codex');
    expect(body503.error.message).toContain('openai');

    const chatRes503 = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: requestedModel,
        messages: [{ role: 'user', content: 'Hello' }],
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
      }),
    });
    expect(chatRes503.status).toBe(503);
    const chatBody503 = (await chatRes503.json()) as { error: { code: string; message: string } };
    expect(chatBody503.error.code).toBe('gateway_logical_model_unavailable');
    expect(chatBody503.error.message).toContain('openai-codex');
    expect(chatBody503.error.message).toContain('openai');
  }

  // Once an official profile connects, diagnostics.app exposes the present shipped tier members.
  const connectedRegistry = new ProviderRegistry([
    directProfile('openai-main', { vendor: 'openai', models: ['gpt-5.4'] }),
  ]);
  const connectedSnapshot = {
    gatewayConfig: emptyConfig,
    providerRegistry: connectedRegistry,
    openKitConfig: { schemaVersion: 1 },
    providerDiagnostics: { summaries: [] },
    agentManifests: [],
  } as unknown as RuntimeConfigSnapshot;
  const diag = createDiagnosticsOperationImplementations({
    dataRoot: fixture.dataRoot,
    mode: 'local',
    releaseIdentity: { releaseTag: null, sourceCommit: null },
    runtimeConfig: () => connectedSnapshot,
    runtimeConfigManager: {
      status: () => ({
        currentVersion: 1,
        loadedAt: new Date().toISOString(),
        lastReload: null,
        lastFailedReload: null,
        pendingRestart: [],
      }),
    },
    getBootReadiness: () => computeBootReadinessSnapshot({ bootId: createBootId() }),
    gatewayUsageTracker: { snapshot: () => ({ summaries: [] }) },
    observeSupply: async () => ({
      providerCredentialConfigured: () => true,
      subscriptionAccounts: { gatewayUnavailableReason: () => null },
      modelsAvailable: true,
    }),
    readinessPorts: () => ({ mode: 'local' }),
  });
  const appDiag = await diag['diagnostics.app']({}, {
    caller: { kind: 'user', userId, isDeploymentAdministrator: true },
    signal: new AbortController().signal,
  } as never);
  const coreDiag = appDiag.gateway.models.find((m) => m.id === 'core');
  expect(coreDiag?.routes).toEqual([
    {
      id: 'shipped:openai-main:gpt-5.4',
      providerProfileId: 'openai-main',
      providerModel: 'gpt-5.4',
      available: true,
      unavailableReason: null,
    },
  ]);
});

it('enforces Policy and Agent allowlists on expanded shipped members at call time and records synthetic routeMemberId in usage and lineage', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const openaiOfficial = directProfile('openai-official', {
    vendor: 'openai',
    models: ['gpt-5.4'],
  });
  const registry = new ProviderRegistry([openaiOfficial]);
  const config = shippedGateway(model('team-wrapper', [link('core')]));

  // Agent allowlist forbids reaching shipped tier `core` through `team-wrapper`.
  const resolved = resolveLogicalModelCatalog(config, registry, undefined, () => true);
  const wrapper = resolved.find((m) => m.id === 'team-wrapper')!;
  expect(
    planLogicalModel(wrapper, [], () => true, {
      isLogicalModelAllowed: (id) => id === 'team-wrapper',
    }).some((s) => s.selected)
  ).toBe(false);
  expect(
    planLogicalModel(wrapper, [], () => true, {
      isLogicalModelAllowed: (id) => id === 'team-wrapper' || id === 'core',
    }).some((s) => s.selected)
  ).toBe(true);

  // Policy enforcement at call time (after discovery) + synthetic routeMemberId in usage and lineage.
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;

  const dispatcher = new LLMGatewayProviderDispatcher({});
  const createResponsesSpy = vi
    .spyOn(dispatcher, 'createResponses')
    .mockImplementation(async (provider, request, context) => {
      const usage = { input_tokens: 120, output_tokens: 30, total_tokens: 150 };
      await context?.onUsage?.(usage);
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
            content: [{ type: 'output_text', text: 'Shipped ok' }],
          },
        ],
        usage,
      };
    });

  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => snapshot,
    providerCredentialConfigured: () => true,
    resolveGatewayProvider: (id, nativeModel, _ctx, reg) =>
      resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel),
    llmGatewayDispatcher: dispatcher,
  });

  // 1. Allowed call succeeds and records synthetic routeMemberId alongside real providerRef/providerModel.
  const modelsRes = await app.request('/v1/models');
  expect(modelsRes.status).toBe(200);
  const okRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Hello shipped',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(okRes.status).toBe(200);
  expect(createResponsesSpy).toHaveBeenCalledTimes(1);

  const usageRows = await listUsageRecordsOffMain(
    { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId: fixture.workspaceId },
    { caller: CORE_CALLER }
  );
  const inputRow = usageRows.find((row) => row.source === 'llm-gateway-adapter-reported:input');
  expect(inputRow).toMatchObject({
    modelId: 'core',
    providerRef: 'openai-official',
    providerModel: 'gpt-5.4',
    quantity: 120,
  });
  const calls = await listCapabilityCallsOffMain({
    scope: 'workspace',
    dataRoot: fixture.dataRoot,
    workspaceId: fixture.workspaceId,
  });
  const callRecord = calls.find((call) => call.id === inputRow!.capabilityCallId);
  expect(callRecord?.extensions?.['openkit.gateway/routeLineage']?.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'attempt',
        routeMemberId: 'shipped:openai-official:gpt-5.4',
        providerProfileId: 'openai-official',
        providerModel: 'gpt-5.4',
      }),
    ])
  );

  // 2. Policy revoked after discovery: call to shipped tier and parent wrapper are both refused 403 with zero Provider contact.
  const adminId = allocateEntityId('usr');
  const compiled = compileServerPolicy({
    schemaVersion: 1,
    statements: [
      {
        id: 'prohibit-shipped-gateway',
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

  const deniedDirect = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Denied direct',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  const deniedWrapper = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'team-wrapper',
      input: 'Denied wrapper',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(deniedDirect.status).toBe(403);
  expect(deniedWrapper.status).toBe(403);
  expect(createResponsesSpy).toHaveBeenCalledTimes(1);
});

it('serves xai with real catalog limits (output = context) and isolates unfit shipped candidates from other members and models', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);

  // Real catalog limits (no modelMetadata override): xai grok-4.7 reports context = 500,000 and output = 500,000.
  const xaiRealCatalog: ProviderProfile = {
    id: 'xai-official',
    displayName: 'xAI',
    kind: 'direct',
    vendor: 'xai',
    models: ['grok-4.7'],
  };
  const authoredBackup = directProfile('openai-authored', {
    vendor: 'openai',
    models: ['gpt-5.4'],
  });
  const config = shippedGateway(model('second-model', [leaf('openai-authored', 'o', 'gpt-5.4')]));
  const registry = new ProviderRegistry([xaiRealCatalog, authoredBackup]);

  const resolved = resolveLogicalModelCatalog(config, registry, undefined, () => true);
  const core = resolved.find((m) => m.id === 'core')!;
  expect(
    core.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([
    ['openai-authored', 'gpt-5.4'],
    ['xai-official', 'grok-4.7'],
  ]);

  // With only xai connected (real catalog 500k/500k) plus a second authored model on another provider:
  const xaiOnlyCoreRegistry = new ProviderRegistry([
    xaiRealCatalog,
    directProfile('custom-second', {
      kind: 'custom',
      vendor: 'openai',
      baseUrl: 'https://custom.example.invalid/v1',
      models: ['gpt-5.4'],
    }),
  ]);
  const xaiOnlyConfig = shippedGateway(
    model('second-model', [leaf('custom-second', 'c', 'gpt-5.4')])
  );
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const asked: Array<[string, string]> = [];
  vi.spyOn(dispatcher, 'createResponses').mockImplementation(async (provider, request) => {
    asked.push([provider.id, request.model]);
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
          content: [{ type: 'output_text', text: 'ok' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
  });

  let activeSnapshot = {
    gatewayConfig: xaiOnlyConfig,
    providerRegistry: xaiOnlyCoreRegistry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;

  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () => activeSnapshot,
    providerCredentialConfigured: () => true,
    resolveGatewayProvider: (id, nativeModel, _ctx, reg) =>
      resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel),
    llmGatewayDispatcher: dispatcher,
  });

  const xaiRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Answer via xai real catalog limits',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(xaiRes.status).toBe(200);
  const secondRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'second-model',
      input: 'Answer via second model',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(secondRes.status).toBe(200);
  expect(asked).toEqual([
    ['xai-official', 'grok-4.7'],
    ['custom-second', 'gpt-5.4'],
  ]);

  // An unfit shipped candidate (32k context < 48k compactThreshold) is skipped without taking down
  // another shipped member or a second logical model, and explains the exclusion when no member fits.
  const tinyOpenAi: ProviderProfile = {
    id: 'openai-tiny',
    displayName: 'Tiny OpenAI',
    kind: 'direct',
    vendor: 'openai',
    models: ['gpt-5.4'],
    modelMetadata: {
      'gpt-5.4': {
        limit: { context: 32_000, output: 4_096 },
        modalities: { input: ['text'], output: ['text'] },
      },
    },
  };
  const mixedRegistry = new ProviderRegistry([tinyOpenAi, xaiRealCatalog]);
  const [mixedCore] = resolveLogicalModelCatalog(
    shippedGateway(),
    mixedRegistry,
    undefined,
    () => true
  );
  expect(
    mixedCore!.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([['xai-official', 'grok-4.7']]);

  activeSnapshot = {
    gatewayConfig: xaiOnlyConfig,
    providerRegistry: new ProviderRegistry([
      tinyOpenAi,
      directProfile('custom-second', {
        kind: 'custom',
        vendor: 'openai',
        baseUrl: 'https://custom.example.invalid/v1',
        models: ['gpt-5.4'],
      }),
    ]),
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;

  const unfitCoreRes = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
      input: 'Only unfit shipped candidate exists',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(unfitCoreRes.status).toBe(503);
  const unfitBody = (await unfitCoreRes.json()) as { error: { message: string } };
  expect(unfitBody.error.message).toContain('openai-tiny/gpt-5.4');
  expect(unfitBody.error.message).toContain('compaction threshold');

  const secondStillWorks = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'second-model',
      input: 'Second model still answers',
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(secondStillWorks.status).toBe(200);
});

it('keeps a running Worker Turn on its started capability contract when a smaller-context official provider connects mid-Turn', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const workspaceId = fixture.workspaceId;
  const owner = { kind: 'workspace' as const, workspaceId };
  const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: false };
  const actor = { kind: 'user' as const, id: userId };
  const nowIso = new Date().toISOString();
  const thread = await createThread(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    id: allocateEntityId('th'),
    owner,
    name: 'Shipped Turn Pin',
    preview: 'Shipped Turn Pin',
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
    preview: 'Run shipped Turn',
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });

  const subs = await subscriptions();
  onTestFinished(subs.close);

  // At Turn start, only openai-large (256k context / 16k output) is connected.
  const openaiLarge: ProviderProfile = {
    id: 'openai-large',
    displayName: 'OpenAI Large',
    kind: 'direct',
    vendor: 'openai',
    models: ['gpt-5.4'],
    modelMetadata: {
      'gpt-5.4': {
        limit: { context: 256_000, output: 16_000 },
        modalities: { input: ['text'], output: ['text'] },
        reasoning: true,
        tool_call: true,
      },
    },
  };
  const codexSmall: ProviderProfile = {
    id: 'codex-small',
    displayName: 'Codex Small',
    kind: 'oauth',
    vendor: 'openai-codex',
    models: ['gpt-5.4'],
    extensions: { openkit: { subscriptionAccount: { accountSlotId: 'codex-small-slot' } } },
    modelMetadata: {
      'gpt-5.4': {
        limit: { context: 64_000, output: 4_096 },
        modalities: { input: ['text'], output: ['text'] },
        reasoning: true,
        tool_call: true,
      },
    },
  };
  const config = shippedGateway();
  const startRegistry = new ProviderRegistry([openaiLarge]);
  const manifest = agentManifest({
    models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
  });
  const setupResult = resolveAgentSetup(manifest, {
    gatewayConfig: config,
    providerRegistry: startRegistry,
    providerCredentialConfigured: () => true,
  });
  expect(setupResult.diagnostics).toEqual([]);
  expect(setupResult.setup?.logicalModels.allowed[0]?.modelParameters).toMatchObject({
    contextWindow: 256_000,
    maxOutputTokens: 16_000,
  });

  const aep = buildWorkerEnvironmentPackage({
    snapshotId: `snap_${randomUUID()}`,
    launchId: allocateEntityId('launch'),
    requestId: randomUUID(),
    turn: { ...turn, items: [] },
    inputText: 'Keep started contract',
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

  // Mid-Turn, codex-small (higher in tier order, 64k context) connects and shrinks core.contract.context to 64k.
  await subs.login('codex-small-slot', 'openai-codex');
  const midTurnRegistry = new ProviderRegistry([codexSmall, openaiLarge]);
  const [liveCore] = resolveLogicalModelCatalog(config, midTurnRegistry, subs.manager, () => true);
  expect(liveCore?.contract?.context).toBe(64_000);

  const liveSnapshot = {
    gatewayConfig: config,
    providerRegistry: midTurnRegistry,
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
    sandboxBindingRef: 'sbx-shipped-pin',
  });
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const contacted: string[] = [];
  vi.spyOn(dispatcher, 'createResponses').mockImplementation(async (provider, request, context) => {
    contacted.push(provider.id);
    // Run finalRequestAdmission with a ~80k-token payload that exceeds codex-small (64k)
    // while fitting inside the Turn's pinned 256k context contract.
    await context?.transport?.finalRequestAdmission?.({
      payload: { input: 'x'.repeat(240_000) },
      contextWindowTokens: 256_000,
      outputReserveTokens: 4_096,
    });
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
          content: [{ type: 'output_text', text: 'Kept pinned contract' }],
        },
      ],
      usage: { input_tokens: 80_000, output_tokens: 100, total_tokens: 80_100 },
    };
  });

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: dispatcher,
    providerSubscriptionAccountManager: subs.manager,
    providerCredentialConfigured: () => true,
    workerControlGateway: controlGateway,
    runtimeConfig: () => liveSnapshot,
    resolveGatewayProvider: (id, nativeModel, _ctx, reg) =>
      resolveProviderProfileToLLMConfig(reg.get(id)!, () => 'sk-test', nativeModel),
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
    body: JSON.stringify({ model: 'core', input: 'Continue Turn under pinned 256k contract' }),
  });
  expect(res.status).toBe(200);
  expect(contacted).toEqual(['openai-large']);
});

it('resolves a shipped tier for a Codex-login Agent using only the Codex member even when an Anthropic profile is configured, and refuses plainly without Codex', () => {
  const codexProfile: ProviderProfile = {
    id: 'codex-harness',
    displayName: 'OpenAI Codex',
    kind: 'oauth',
    vendor: 'openai-codex',
    models: ['gpt-5.4'],
    modelMetadata: {
      'gpt-5.4': {
        limit: { context: 128_000, output: 16_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoning: true,
        tool_call: true,
      },
    },
  };
  const anthropicProfile = directProfile('anthropic-main', {
    vendor: 'anthropic',
    models: ['claude-sonnet-4.6'],
  });
  const config = shippedGateway();

  // With both Codex and Anthropic profiles present, Codex harness resolution selects only the Codex member.
  const mixedRegistry = new ProviderRegistry([anthropicProfile, codexProfile]);
  const explicit = resolveHarnessLogicalModelCatalog(config, mixedRegistry, ['core']);
  expect(explicit).toHaveLength(1);
  expect(
    explicit[0]!.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([['codex-harness', 'gpt-5.4']]);
  expect(resolveHarnessLogicalModelCatalog(config, mixedRegistry, 'all').map((m) => m.id)).toEqual([
    'core',
  ]);

  // With only an Anthropic profile, explicit Codex harness resolution fails closed with a plain reason.
  const anthropicOnlyRegistry = new ProviderRegistry([anthropicProfile]);
  expect(() => resolveHarnessLogicalModelCatalog(config, anthropicOnlyRegistry, ['core'])).toThrow(
    /Shipped logical model core has no OpenAI Codex profile/
  );
  expect(resolveHarnessLogicalModelCatalog(config, anthropicOnlyRegistry, 'all')).toEqual([]);
});
