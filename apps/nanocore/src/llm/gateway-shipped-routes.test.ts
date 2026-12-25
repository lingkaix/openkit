// Contract & format-condition proofs for routes: "shipped" (A-MED-41 and Format Conditions 1-4, 6).
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { prepareGatewayConfigForStartup } from '../config/gateway-routing-migration.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { compileServerPolicy, registerLoadedServerPolicy } from '../policy/admitted-document.js';
import { recordProductPermissionDecision } from '../policy/permission-decisions.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { leaf, link, model, subscriptions } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { planLogicalModel } from './gateway-execution.js';
import { registerLlmGatewayRoutes } from './gateway-routes.js';
import {
  isResolvedLogicalModelConcreteRoute,
  resolveLogicalModelCatalog,
  summarizeGatewayModelSupply,
} from './logical-models.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import type { ShippedModelTierTable } from './shipped-tier-expansion.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const SAMPLE_SHIPPED_TIERS: ShippedModelTierTable = {
  pro: [
    { provider: 'openai-codex', model: 'gpt-5.4' },
    { provider: 'openai', model: 'gpt-5.4' },
    { provider: 'anthropic', model: 'claude-opus-4.6' },
  ],
  core: [
    { provider: 'openai-codex', model: 'gpt-5.4' },
    { provider: 'openai', model: 'gpt-5.4' },
    { provider: 'xai', model: 'grok-4' },
    { provider: 'anthropic', model: 'claude-sonnet-4.6' },
    { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6' },
  ],
  flash: [{ provider: 'google', model: 'gemini-2.5-flash' }],
  lite: [{ provider: 'openai', model: 'gpt-5-mini' }],
};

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
  const [core] = resolveLogicalModelCatalog(
    shippedGateway(),
    registry,
    undefined,
    () => true,
    SAMPLE_SHIPPED_TIERS
  );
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
    shippedTierTable: SAMPLE_SHIPPED_TIERS,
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
  const xaiSubB = subProfile('xai-sub-b', 'xai', 'xai-slot-b', ['grok-4']);
  const xaiSubA = subProfile('xai-sub-a', 'xai', 'xai-slot-a', ['grok-4']);
  const xaiSubOffline = subProfile('xai-sub-offline', 'xai', 'xai-offline', ['grok-4']);
  const xaiKeyZ = directProfile('xai-key-z', {
    vendor: 'xai',
    models: ['grok-4'],
    secretRef: 'vault_xai_z',
  });
  const xaiKeyA = directProfile('xai-key-a', {
    vendor: 'xai',
    models: ['grok-4'],
    secretRef: 'vault_xai_a',
  });
  const xaiKeyMissing = directProfile('xai-key-missing', {
    vendor: 'xai',
    models: ['grok-4'],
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
    (secretRef) => secretRef !== 'vault_missing',
    SAMPLE_SHIPPED_TIERS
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
    shippedTierTable: SAMPLE_SHIPPED_TIERS,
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
  const [core] = resolveLogicalModelCatalog(
    shippedGateway(),
    registry,
    subs.manager,
    () => true,
    SAMPLE_SHIPPED_TIERS
  );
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

  const emptyConfig = shippedGateway();
  const emptyRegistry = new ProviderRegistry([]);
  const supplySummary = summarizeGatewayModelSupply(
    { gatewayConfig: emptyConfig, providerRegistry: emptyRegistry },
    undefined,
    () => true,
    SAMPLE_SHIPPED_TIERS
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
      shippedTierTable: SAMPLE_SHIPPED_TIERS,
    }
  );
  expect(setup.diagnostics[0]?.message).toContain('openai-codex');
  expect(setup.diagnostics[0]?.message).toContain('core');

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
    shippedTierTable: SAMPLE_SHIPPED_TIERS,
    resolveGatewayProvider: () => {
      throw new Error('Should not be called');
    },
    llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
  });
  const res503 = await app.request('/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'core',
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
      model: 'core',
      messages: [{ role: 'user', content: 'Hello' }],
      metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
    }),
  });
  expect(chatRes503.status).toBe(503);
  const chatBody503 = (await chatRes503.json()) as { error: { code: string; message: string } };
  expect(chatBody503.error.code).toBe('gateway_logical_model_unavailable');
  expect(chatBody503.error.message).toContain('openai-codex');
  expect(chatBody503.error.message).toContain('openai');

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
    shippedTierTable: SAMPLE_SHIPPED_TIERS,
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
  const resolved = resolveLogicalModelCatalog(
    config,
    registry,
    undefined,
    () => true,
    SAMPLE_SHIPPED_TIERS
  );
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
    shippedTierTable: SAMPLE_SHIPPED_TIERS,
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

  // 3. Startup migration leaves a gateway.jsonc that already declares routes: "shipped" byte-for-byte untouched.
  const dataRoot = await mkdtemp(join(tmpdir(), 'openkit-shipped-startup-'));
  onTestFinished(() => rm(dataRoot, { recursive: true, force: true }));
  const configDir = join(dataRoot, 'config');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(configDir, { recursive: true });
  const gatewayPath = join(configDir, 'gateway.jsonc');
  const authoredBytes = [
    '// Authored shipped tier comment stays intact.',
    '{',
    '  "schemaVersion": 1,',
    '  "requiredFeatures": ["gateway.routing.v1"],',
    '  "defaultLogicalModelId": "core",',
    '  "logicalModels": [',
    '    {',
    '      "id": "core",',
    '      "displayName": "Core",',
    '      "contextManagement": [{ "type": "compaction", "compactThreshold": 48000 }],',
    '      "routes": "shipped"',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n');
  await writeFile(gatewayPath, authoredBytes, 'utf8');
  const migrationResult = prepareGatewayConfigForStartup(dataRoot, { bootId: createBootId() });
  expect(migrationResult.migrated).toBe(false);
  expect(migrationResult.lock).toBeNull();
  expect(await readFile(gatewayPath, 'utf8')).toBe(authoredBytes);
});
