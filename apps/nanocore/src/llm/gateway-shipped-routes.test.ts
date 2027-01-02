// Contract & format-condition proofs for routes: "preset" (A-MED-41 and Format Conditions 1-4, 6).
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import type { GatewayConfig, ModelPresetsConfig, ProviderProfile } from '@openkit/config-schema';
import { GATEWAY_PRESET_TIER_IDS, GATEWAY_ROUTING_FEATURE } from '@openkit/config-schema';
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
import {
  parseModelPresetsFromText,
  readSuppliedModelPresetsTemplate,
} from '../config/model-presets.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { createDiagnosticsOperationImplementations } from '../diagnostics/diagnostics-operations.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { prepareInternalAgentContext } from '../internal-agents/rolling-context.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  leaf,
  link,
  model,
  publishGatewayPolicy,
  subscriptions,
} from '../test-support/gateway-routing-fixture.js';
import { readSubscriptionBase, workspaceSettingsFixture } from '../test-support/runtime-config.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { planLogicalModel } from './gateway-execution.js';
import { registerLlmGatewayRoutes, registerWorkerInferenceRoutes } from './gateway-routes.js';
import {
  isResolvedLogicalModelConcreteRoute,
  resolveHarnessLogicalModelCatalog,
  resolveLogicalModelCatalog,
  resolveLogicalModelSupply,
  summarizeGatewayModelSupply,
} from './logical-models.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

const SUPPLIED_MODEL_PRESETS: ModelPresetsConfig = parseModelPresetsFromText(
  readSuppliedModelPresetsTemplate(),
  'data-templates/config/model-presets.jsonc'
)!;
const CORE_CODEX_MODEL = SUPPLIED_MODEL_PRESETS.tiers.core.find(
  (e) => e.provider === 'openai-codex'
)!.model;
const CORE_OPENAI_MODEL = SUPPLIED_MODEL_PRESETS.tiers.core.find(
  (e) => e.provider === 'openai'
)!.model;
const CORE_XAI_MODEL = SUPPLIED_MODEL_PRESETS.tiers.core.find((e) => e.provider === 'xai')!.model;
const CORE_ANTHROPIC_MODEL = SUPPLIED_MODEL_PRESETS.tiers.core.find(
  (e) => e.provider === 'anthropic'
)!.model;
const CORE_OPENROUTER_ANTHROPIC_MODEL = SUPPLIED_MODEL_PRESETS.tiers.core.find(
  (e) => e.provider === 'openrouter' && e.model.startsWith('anthropic/')
)!.model;

afterEach(() => {
  vi.restoreAllMocks();
});

function presetGateway(...extraModels: GatewayConfig['logicalModels']): GatewayConfig {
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
        routes: 'preset',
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
  const models = options.models ?? [CORE_OPENAI_MODEL];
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

it('never expands a custom, local, or non-official baseUrl profile into a preset tier', async () => {
  const customProxy = directProfile('custom-proxy', {
    kind: 'custom',
    vendor: 'openai',
    baseUrl: 'https://proxy.example.invalid/v1',
    models: [CORE_OPENAI_MODEL],
  });
  const localEndpoint = directProfile('local-endpoint', {
    kind: 'local',
    vendor: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: [CORE_OPENAI_MODEL],
  });
  const nonOfficialProxy = directProfile('openai-proxy', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://evil-proxy.example.invalid/v1',
    models: [CORE_OPENAI_MODEL],
  });
  const httpDowngrade = directProfile('openai-http', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'http://api.openai.com/v1',
    models: [CORE_OPENAI_MODEL],
  });
  const queryTampered = directProfile('openai-query', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1?route=proxy',
    models: [CORE_OPENAI_MODEL],
  });
  const unknownVendor = directProfile('custom-vendor', {
    kind: 'direct',
    vendor: 'my-custom-vendor',
    baseUrl: 'https://custom-vendor.example.invalid/v1',
    models: [CORE_OPENAI_MODEL],
  });
  const localBackendProfile: ProviderProfile = {
    ...directProfile('local-llama-spoof', {
      kind: 'direct',
      vendor: 'openai',
      models: [CORE_OPENAI_MODEL],
    }),
    extensions: { openkit: { localBackend: { backendId: 'llama-cpp' } } },
  };
  const oauthCustomBaseUrl: ProviderProfile = {
    ...subProfile('codex-custom-url', 'openai-codex', 'codex-custom-slot', [CORE_CODEX_MODEL]),
    baseUrl: 'https://proxy.example.invalid/codex',
  };
  const officialExplicit = directProfile('openai-official', {
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1/',
    models: [CORE_OPENAI_MODEL],
  });
  const officialDefault = directProfile('anthropic-official', {
    kind: 'direct',
    vendor: 'anthropic',
    models: [CORE_ANTHROPIC_MODEL],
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
    presetGateway(),
    registry,
    undefined,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  const concrete = core!.routes.filter(isResolvedLogicalModelConcreteRoute);
  expect(concrete.map((r) => [r.providerProfileId, r.providerModel])).toEqual([
    ['openai-official', CORE_OPENAI_MODEL],
    ['anthropic-official', CORE_ANTHROPIC_MODEL],
  ]);

  // With no authored preset configuration (modelPresets: null), preset tiers expand to zero routes
  // even when official profiles are connected (A-MED-41: no fallback list in code).
  const [missingPresetCore] = resolveLogicalModelCatalog(
    presetGateway(),
    registry,
    undefined,
    () => true,
    null
  );
  expect(missingPresetCore!.routes).toEqual([]);
  expect(missingPresetCore!.preset?.missingPreset).toBe(true);
  expect(missingPresetCore!.preset?.emptyReason).toContain('model presets');

  // When only custom/non-official profiles exist, a preset tier call fails 503 with zero Provider contact,
  // while an explicit authored route member can still reach the custom profile.
  const onlyCustomRegistry = new ProviderRegistry([customProxy, nonOfficialProxy]);
  const config = presetGateway(
    model('explicit-custom', [leaf('custom-proxy', 'c', CORE_OPENAI_MODEL)])
  );
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const snapshot = {
    gatewayConfig: config,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    providerRegistry: onlyCustomRegistry,
    openKitConfig: { schemaVersion: 1 },
  } as unknown as RuntimeConfigSnapshot;
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const spy = vi.spyOn(dispatcher, 'createResponses').mockResolvedValue({
    id: 'resp-custom',
    object: 'response',
    model: CORE_OPENAI_MODEL,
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
  const offline = { subscriptionProviderId: 'xai' as const, accountSlotId: 'xai-offline' };
  await subs.manager.createAccount({
    ...offline,
    expectedReadSet: await readSubscriptionBase(subs.dataRoot, offline),
  });

  const codexSub = subProfile('codex-sub', 'openai-codex', 'codex-slot', [CORE_CODEX_MODEL]);
  const openaiKey = directProfile('openai-key', {
    vendor: 'openai',
    models: [CORE_OPENAI_MODEL],
    secretRef: 'vault_openai',
  });
  const xaiSubB = subProfile('xai-sub-b', 'xai', 'xai-slot-b', [CORE_XAI_MODEL]);
  const xaiSubA = subProfile('xai-sub-a', 'xai', 'xai-slot-a', [CORE_XAI_MODEL]);
  const xaiSubOffline = subProfile('xai-sub-offline', 'xai', 'xai-offline', [CORE_XAI_MODEL]);
  const xaiKeyZ = directProfile('xai-key-z', {
    vendor: 'xai',
    models: [CORE_XAI_MODEL],
    secretRef: 'vault_xai_z',
  });
  const xaiKeyA = directProfile('xai-key-a', {
    vendor: 'xai',
    models: [CORE_XAI_MODEL],
    secretRef: 'vault_xai_a',
  });
  const xaiKeyMissing = directProfile('xai-key-missing', {
    vendor: 'xai',
    models: [CORE_XAI_MODEL],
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
    presetGateway(),
    registry,
    subs.manager,
    (secretRef) => secretRef !== 'vault_missing',
    SUPPLIED_MODEL_PRESETS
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

  // Format Condition 1 deciding call: when both a Codex subscription and an OpenAI API key are connected,
  // a live Gateway request asks the Codex subscription first.
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const twoProviderRegistry = new ProviderRegistry([openaiKey, codexSub]);
  const snapshot = {
    gatewayConfig: presetGateway(),
    modelPresets: SUPPLIED_MODEL_PRESETS,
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
    models: [CORE_OPENAI_MODEL],
  });
  const prefixedCodex = subProfile('codex-prefixed', 'openai-codex', 'codex-prefixed', [
    `openai-codex/${CORE_CODEX_MODEL}`,
  ]);
  const openrouter = directProfile('openrouter-main', {
    vendor: 'openrouter',
    models: [CORE_OPENROUTER_ANTHROPIC_MODEL],
  });
  const anthropicUnlisted = directProfile('anthropic-other', {
    vendor: 'anthropic',
    models: ['not-a-shipped-model'],
  });

  const registry = new ProviderRegistry([
    vendorlessOpenAi,
    prefixedCodex,
    openrouter,
    anthropicUnlisted,
  ]);
  const [core] = resolveLogicalModelCatalog(
    presetGateway(),
    registry,
    subs.manager,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  const concrete = core!.routes.filter(isResolvedLogicalModelConcreteRoute);
  expect(concrete.map((r) => [r.id, r.providerProfileId, r.providerModel])).toEqual([
    [
      `preset:codex-prefixed:openai-codex/${CORE_CODEX_MODEL}`,
      'codex-prefixed',
      `openai-codex/${CORE_CODEX_MODEL}`,
    ],
    [`preset:openai:${CORE_OPENAI_MODEL}`, 'openai', CORE_OPENAI_MODEL],
    [
      `preset:openrouter-main:${CORE_OPENROUTER_ANTHROPIC_MODEL}`,
      'openrouter-main',
      CORE_OPENROUTER_ANTHROPIC_MODEL,
    ],
  ]);
});

it('explains empty preset tier expansions in readiness, setup diagnostics, and 503 responses while diagnostics.app shows present members and preset entries', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);

  const emptyConfig = presetGateway(model('team-wrapper', [link('core')]));
  const emptyRegistry = new ProviderRegistry([]);
  const supplySummary = summarizeGatewayModelSupply(
    {
      gatewayConfig: emptyConfig,
      providerRegistry: emptyRegistry,
      modelPresets: SUPPLIED_MODEL_PRESETS,
    },
    undefined,
    () => true
  );
  expect(supplySummary.available).toBe(false);
  expect(supplySummary.unavailableReason).toContain('openai-codex');
  expect(supplySummary.unavailableReason).toMatch(/(?<![a-z0-9-])openai(?![a-z0-9-])/);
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
  expect(readiness.subsystems.llmGateway.reasons[0]?.message).toMatch(
    /(?<![a-z0-9-])openai(?![a-z0-9-])/
  );

  const setup = resolveAgentSetup(
    agentManifest({
      models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
    }),
    {
      gatewayConfig: emptyConfig,
      providerRegistry: emptyRegistry,
      modelPresets: SUPPLIED_MODEL_PRESETS,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }
  );
  expect(setup.diagnostics[0]?.message).toBe(
    'Model "core" has no usable provider now. An administrator can connect or check one in Models and providers.'
  );

  // The Worker sees the chosen model even when a nested tier is empty.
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
      modelPresets: SUPPLIED_MODEL_PRESETS,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }
  );
  expect(nestedSetup.diagnostics[0]?.message).toBe(
    'Model "team-wrapper" has no usable provider now. An administrator can connect or check one in Models and providers.'
  );

  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
  registerLlmGatewayRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    runtimeConfig: () =>
      ({
        gatewayConfig: emptyConfig,
        modelPresets: SUPPLIED_MODEL_PRESETS,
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
    expect(body503.error.message).toMatch(/(?<![a-z0-9-])openai(?![a-z0-9-])/);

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
    expect(chatBody503.error.message).toMatch(/(?<![a-z0-9-])openai(?![a-z0-9-])/);
  }

  // Once an official profile connects, diagnostics.app exposes the present preset tier members and entry statuses.
  const connectedRegistry = new ProviderRegistry([
    directProfile('openai-main', { vendor: 'openai', models: [CORE_OPENAI_MODEL] }),
  ]);
  const connectedSnapshot = {
    gatewayConfig: emptyConfig,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    providerRegistry: connectedRegistry,
    openKitConfig: { schemaVersion: 1 },
    providerDiagnostics: { summaries: [] },
    agentManifests: [],
  } as unknown as RuntimeConfigSnapshot;
  const diag = createDiagnosticsOperationImplementations({
    dataRoot: fixture.dataRoot,
    mode: 'local',
    releaseIdentity: { releaseTag: null, sourceCommit: null },
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    securityPosturePorts: () => {
      throw new Error('Unexpected posture read in diagnostics.app');
    },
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
      id: `preset:openai-main:${CORE_OPENAI_MODEL}`,
      providerProfileId: 'openai-main',
      providerModel: CORE_OPENAI_MODEL,
      available: true,
      unavailableReason: null,
    },
  ]);
  expect(coreDiag?.presetEntries).toEqual(
    expect.arrayContaining([
      { provider: 'openai', model: CORE_OPENAI_MODEL, status: 'active' },
      {
        provider: 'anthropic',
        model: CORE_ANTHROPIC_MODEL,
        status: 'unused',
        reason: 'provider_not_connected',
      },
    ])
  );
});

it('enforces Policy and Agent allowlists on expanded preset members at call time and records synthetic routeMemberId in usage and lineage', async () => {
  const userId = allocateEntityId('usr');
  const adminId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId, adminId]);
  onTestFinished(fixture.close);
  const openaiOfficial = directProfile('openai-official', {
    vendor: 'openai',
    models: [CORE_OPENAI_MODEL],
  });
  const registry = new ProviderRegistry([openaiOfficial]);
  const config = presetGateway(model('team-wrapper', [link('core')]));

  // Agent allowlist forbids reaching preset tier `core` through `team-wrapper`.
  const resolved = resolveLogicalModelCatalog(
    config,
    registry,
    undefined,
    () => true,
    SUPPLIED_MODEL_PRESETS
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
    modelPresets: SUPPLIED_MODEL_PRESETS,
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
    providerModel: CORE_OPENAI_MODEL,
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
        routeMemberId: `preset:openai-official:${CORE_OPENAI_MODEL}`,
        providerProfileId: 'openai-official',
        providerModel: CORE_OPENAI_MODEL,
      }),
    ])
  );

  // 2. Policy revoked after discovery: call to shipped tier and parent wrapper are both refused 403 with zero Provider contact.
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
  await publishGatewayPolicy(fixture.dataRoot, adminId, compiled.document);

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
    models: [CORE_XAI_MODEL],
  };
  const authoredBackup = directProfile('openai-authored', {
    vendor: 'openai',
    models: [CORE_OPENAI_MODEL],
  });
  const config = presetGateway(
    model('second-model', [leaf('openai-authored', 'o', CORE_OPENAI_MODEL)])
  );
  const registry = new ProviderRegistry([xaiRealCatalog, authoredBackup]);

  const resolved = resolveLogicalModelCatalog(
    config,
    registry,
    undefined,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  const core = resolved.find((m) => m.id === 'core')!;
  expect(
    core.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([
    ['openai-authored', CORE_OPENAI_MODEL],
    ['xai-official', CORE_XAI_MODEL],
  ]);

  // With only xai connected (real catalog 500k/500k) plus a second authored model on another provider:
  const xaiOnlyCoreRegistry = new ProviderRegistry([
    xaiRealCatalog,
    directProfile('custom-second', {
      kind: 'custom',
      vendor: 'openai',
      baseUrl: 'https://custom.example.invalid/v1',
      models: [CORE_OPENAI_MODEL],
    }),
  ]);
  const xaiOnlyConfig = presetGateway(
    model('second-model', [leaf('custom-second', 'c', CORE_OPENAI_MODEL)])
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
    modelPresets: SUPPLIED_MODEL_PRESETS,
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
    ['xai-official', CORE_XAI_MODEL],
    ['custom-second', CORE_OPENAI_MODEL],
  ]);

  // An unfit shipped candidate (32k context < 48k compactThreshold) is skipped without taking down
  // another shipped member or a second logical model, and explains the exclusion when no member fits.
  const tinyOpenAi: ProviderProfile = {
    id: 'openai-tiny',
    displayName: 'Tiny OpenAI',
    kind: 'direct',
    vendor: 'openai',
    models: [CORE_OPENAI_MODEL],
    modelMetadata: {
      [CORE_OPENAI_MODEL]: {
        limit: { context: 32_000, output: 4_096 },
        modalities: { input: ['text'], output: ['text'] },
      },
    },
  };
  const mixedRegistry = new ProviderRegistry([tinyOpenAi, xaiRealCatalog]);
  const [mixedCore] = resolveLogicalModelCatalog(
    presetGateway(),
    mixedRegistry,
    undefined,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  expect(
    mixedCore!.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([['xai-official', CORE_XAI_MODEL]]);

  activeSnapshot = {
    gatewayConfig: xaiOnlyConfig,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    providerRegistry: new ProviderRegistry([
      tinyOpenAi,
      directProfile('custom-second', {
        kind: 'custom',
        vendor: 'openai',
        baseUrl: 'https://custom.example.invalid/v1',
        models: [CORE_OPENAI_MODEL],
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
  expect(unfitBody.error.message).toContain(
    `None of the connected models for core has a large enough context: openai-tiny/${CORE_OPENAI_MODEL}.`
  );
  expect(unfitBody.error.message).toContain('Or lower the compaction threshold of core.');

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
    models: [CORE_OPENAI_MODEL],
    modelMetadata: {
      [CORE_OPENAI_MODEL]: {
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
    models: [CORE_CODEX_MODEL],
    extensions: { openkit: { subscriptionAccount: { accountSlotId: 'codex-small-slot' } } },
    modelMetadata: {
      [CORE_CODEX_MODEL]: {
        limit: { context: 64_000, output: 4_096 },
        modalities: { input: ['text'], output: ['text'] },
        reasoning: true,
        tool_call: true,
      },
    },
  };
  const config = presetGateway();
  const startRegistry = new ProviderRegistry([openaiLarge]);
  const manifest = agentManifest({
    models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
  });
  const setupResult = resolveAgentSetup(manifest, {
    gatewayConfig: config,
    providerRegistry: startRegistry,
    providerCredentialConfigured: () => true,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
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
  const [liveCore] = resolveLogicalModelCatalog(
    config,
    midTurnRegistry,
    subs.manager,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  expect(liveCore?.contract?.context).toBe(64_000);

  const liveSnapshot = {
    gatewayConfig: config,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    providerRegistry: midTurnRegistry,
    openKitConfig: { schemaVersion: 1 },
    agentManifests: [manifest],
    ...workspaceSettingsFixture(workspaceId, 'Test'),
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
    models: [CORE_CODEX_MODEL],
    modelMetadata: {
      [CORE_CODEX_MODEL]: {
        limit: { context: 128_000, output: 16_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoning: true,
        tool_call: true,
      },
    },
  };
  const anthropicProfile = directProfile('anthropic-main', {
    vendor: 'anthropic',
    models: [CORE_ANTHROPIC_MODEL],
  });
  const config = presetGateway();

  // With both Codex and Anthropic profiles present, Codex harness resolution selects only the Codex member.
  const mixedRegistry = new ProviderRegistry([anthropicProfile, codexProfile]);
  const explicit = resolveHarnessLogicalModelCatalog(
    config,
    mixedRegistry,
    ['core'],
    SUPPLIED_MODEL_PRESETS
  );
  expect(explicit).toHaveLength(1);
  expect(
    explicit[0]!.routes
      .filter(isResolvedLogicalModelConcreteRoute)
      .map((r) => [r.providerProfileId, r.providerModel])
  ).toEqual([['codex-harness', CORE_CODEX_MODEL]]);
  expect(
    resolveHarnessLogicalModelCatalog(config, mixedRegistry, 'all', SUPPLIED_MODEL_PRESETS).map(
      (m) => m.id
    )
  ).toEqual(['core']);

  // With only an Anthropic profile, explicit Codex harness resolution fails closed with a plain reason.
  const anthropicOnlyRegistry = new ProviderRegistry([anthropicProfile]);
  expect(() =>
    resolveHarnessLogicalModelCatalog(
      config,
      anthropicOnlyRegistry,
      ['core'],
      SUPPLIED_MODEL_PRESETS
    )
  ).toThrow(/Preset logical model core has no OpenAI Codex profile/);
  expect(
    resolveHarnessLogicalModelCatalog(config, anthropicOnlyRegistry, 'all', SUPPLIED_MODEL_PRESETS)
  ).toEqual([]);
});

it('expands every preset tier to the real first choice from model-presets.jsonc for a single connected provider', () => {
  const expectedPresets = structuredClone(SUPPLIED_MODEL_PRESETS);
  const allTiersConfig: GatewayConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    defaultLogicalModelId: 'core',
    logicalModels: GATEWAY_PRESET_TIER_IDS.map((id) => ({
      id,
      displayName: id,
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'preset',
    })),
  };

  for (const vendor of ['openai', 'anthropic', 'google', 'xai', 'openrouter'] as const) {
    const models = [
      ...new Set(
        GATEWAY_PRESET_TIER_IDS.flatMap((tier) =>
          expectedPresets.tiers[tier]
            .filter((entry) => entry.provider === vendor)
            .map((entry) => entry.model)
        )
      ),
    ];
    // Real catalog limits (no modelMetadata override).
    const profile: ProviderProfile = {
      id: `${vendor}-official`,
      displayName: vendor,
      kind: 'direct',
      vendor,
      models,
    };
    const resolved = resolveLogicalModelCatalog(
      allTiersConfig,
      new ProviderRegistry([profile]),
      undefined,
      () => true,
      structuredClone(expectedPresets)
    );
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const expectedFirst = expectedPresets.tiers[tier].find((entry) => entry.provider === vendor);
      expect(expectedFirst, `${vendor} in ${tier}`).toBeDefined();
      const logical = resolved.find((m) => m.id === tier)!;
      const concrete = logical.routes.filter(isResolvedLogicalModelConcreteRoute);
      expect(concrete[0]).toMatchObject({
        providerProfileId: `${vendor}-official`,
        providerModel: expectedFirst!.model,
        available: true,
        unavailableReason: null,
      });
    }
  }
});

/** A model server that keeps each request and answers `xai ok`. */
async function modelStub() {
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const capturedAuthHeaders: Array<string | undefined> = [];
  const stubServer: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      const bodyBytes = req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(raw) : raw;
      const payload = JSON.parse(bodyBytes.toString('utf8')) as Record<string, unknown>;
      capturedPayloads.push(payload);
      capturedAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (req.url?.includes('/responses')) {
        const events = [
          {
            type: 'response.created',
            response: { id: 'resp_xai_local', status: 'in_progress' },
          },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'msg_xai_local',
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: [],
            },
          },
          {
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: 'xai ok',
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'msg_xai_local',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'xai ok' }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_xai_local',
              status: 'completed',
              output: [
                {
                  id: 'msg_xai_local',
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'xai ok' }],
                },
              ],
              usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
            },
          },
        ];
        res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      } else if (req.url?.includes('/messages')) {
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'msg_local',
              type: 'message',
              role: 'assistant',
              model: 'local',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 12, output_tokens: 0 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ];
        res.end(
          events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
        );
      } else {
        const event = {
          id: 'chatcmpl_xai_local',
          object: 'chat.completion.chunk',
          created: 1,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'xai ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        };
        res.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
      }
    })().catch((error: unknown) => res.destroy(error as Error));
  });
  onTestFinished(async () => {
    stubServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      stubServer.close((error) => (error ? reject(error) : resolve()))
    );
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const address = stubServer.address();
  if (!address || typeof address === 'string') throw new Error('Stub server unavailable.');
  const stubBaseUrl = `http://127.0.0.1:${address.port}/v1`;
  return { capturedPayloads, capturedAuthHeaders, stubBaseUrl };
}

/** The inference route of one Worker whose Turn started with the logical model `core`. */
function workerInference({
  config,
  registry,
  fixture,
  thread,
  turn,
  dispatcher,
  resolveGatewayProvider,
  providerSubscriptionAccountManager,
  providerCredentialConfigured = () => true,
  runtimeConfig: runtimeConfigOverride,
  runtimeAdapter,
}: {
  readonly config: GatewayConfig;
  readonly registry: ProviderRegistry;
  readonly fixture: Awaited<ReturnType<typeof createWorkspaceFixture>>;
  readonly thread: Awaited<ReturnType<typeof createThread>>;
  readonly turn: Awaited<ReturnType<typeof createTurn>>;
  readonly dispatcher: LLMGatewayProviderDispatcher;
  readonly resolveGatewayProvider: Parameters<
    typeof registerWorkerInferenceRoutes
  >[0]['resolveGatewayProvider'];
  readonly providerSubscriptionAccountManager?: Parameters<
    typeof registerWorkerInferenceRoutes
  >[0]['providerSubscriptionAccountManager'];
  readonly providerCredentialConfigured?: Parameters<
    typeof registerWorkerInferenceRoutes
  >[0]['providerCredentialConfigured'];
  readonly runtimeConfig?: () => Partial<RuntimeConfigSnapshot>;
  readonly runtimeAdapter?: string;
}) {
  const baseManifest = agentManifest({
    models: { preferredLogicalModelId: 'core', allowedLogicalModelIds: ['core'] },
  });
  const manifest: AuthoredAgentConfig = runtimeAdapter
    ? { ...baseManifest, runtime: { ...baseManifest.runtime, adapter: runtimeAdapter } }
    : baseManifest;
  const setupResult = resolveAgentSetup(manifest, {
    gatewayConfig: config,
    providerRegistry: registry,
    ...(providerSubscriptionAccountManager
      ? { subscriptionAccounts: providerSubscriptionAccountManager }
      : {}),
    providerCredentialConfigured,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  expect(setupResult.diagnostics).toEqual([]);
  const aep = buildWorkerEnvironmentPackage({
    snapshotId: `snap_${randomUUID()}`,
    launchId: allocateEntityId('launch'),
    requestId: randomUUID(),
    turn: { ...turn, items: [] },
    inputText: 'Test xai worker',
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
    now: new Date().toISOString(),
  });

  const controlGateway = new WorkerControlGateway({
    resolveTokenBinding: async () => ({ status: 'accepted' }),
  });
  const { workerInferenceToken } = controlGateway.registerSession(aep, {
    sandboxBindingRef: 'sbx-xai-ceiling',
  });
  const liveSnapshot = {
    gatewayConfig: config,
    modelPresets: SUPPLIED_MODEL_PRESETS,
    providerRegistry: registry,
    openKitConfig: { schemaVersion: 1 },
    agentManifests: [manifest],
    ...workspaceSettingsFixture(fixture.workspaceId, 'Test'),
  } as unknown as RuntimeConfigSnapshot;

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot: fixture.dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: dispatcher,
    ...(providerSubscriptionAccountManager ? { providerSubscriptionAccountManager } : {}),
    providerCredentialConfigured,
    workerControlGateway: controlGateway,
    runtimeConfig: () =>
      ({
        ...liveSnapshot,
        ...runtimeConfigOverride?.(),
      }) as RuntimeConfigSnapshot,
    resolveGatewayProvider,
    readWorkerAdmission: async () => ({
      workspaceId: fixture.workspaceId,
      threadId: thread.id,
      turnId: turn.id,
      triggerActor: turn.triggerActor,
      serverAdminTokenId: null,
      credentialRef: null,
    }),
    onRawOutputStop: async () => {},
  });
  return { app, workerInferenceToken, setupResult };
}

/** A running Turn that this person started. */
async function startedTurn(
  fixture: Awaited<ReturnType<typeof createWorkspaceFixture>>,
  userId: string
) {
  const { workspaceId } = fixture;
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
    name: 'xAI Shared Ceiling',
    preview: 'xAI Shared Ceiling',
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
    preview: 'Run xai grok-4.7',
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  return { thread, turn };
}

it('serves grok-4.7 (real catalog output = context) through Worker inference and internal Agents without impossible max_output_tokens, while refusing explicit full-window reserves and context-filling inputs', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);

  const { capturedPayloads, stubBaseUrl } = await modelStub();

  // Real catalog limits (no modelMetadata): xai grok-4.7 has context = 500,000, output = 500,000.
  const xaiProfile: ProviderProfile = {
    id: 'xai-official',
    displayName: 'xAI',
    kind: 'direct',
    vendor: 'xai',
    secretRef: 'vault_xai',
    models: [CORE_XAI_MODEL],
  };
  const config = presetGateway();
  const registry = new ProviderRegistry([xaiProfile]);
  const [resolvedCore] = resolveLogicalModelCatalog(
    config,
    registry,
    undefined,
    () => true,
    SUPPLIED_MODEL_PRESETS
  );
  expect(resolvedCore?.contract).toMatchObject({ context: 500_000, output: 500_000 });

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
  const { thread, turn } = await startedTurn(fixture, userId);

  const piClient = new PiAiGatewayClient();
  const dispatcher = new LLMGatewayProviderDispatcher({ piAiClient: piClient });
  const resolveToStub = async (
    id: string,
    nativeModel: string,
    _ctx: unknown,
    reg: ProviderRegistry
  ) => {
    const resolved = await resolveProviderProfileToLLMConfig(
      reg.get(id)!,
      () => 'test-xai-key',
      nativeModel
    );
    return { ...resolved, baseUrl: stubBaseUrl };
  };

  // 1. Worker inference path (real PiAiGatewayClient + bindFinalRequestAdmission + admitModelRequest).
  const { app, workerInferenceToken } = workerInference({
    config,
    registry,
    fixture,
    thread,
    turn,
    dispatcher,
    resolveGatewayProvider: resolveToStub,
  });

  // 1a. Worker inference WITHOUT max_output_tokens succeeds and sends no impossible max_tokens/max_output_tokens.
  const workerOk = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'core', input: 'Hello grok-4.7 from Worker' }),
  });
  expect(workerOk.status, await workerOk.clone().text()).toBe(200);
  expect(capturedPayloads).toHaveLength(1);
  expect(capturedPayloads[0]).not.toHaveProperty('max_tokens');
  expect(capturedPayloads[0]).not.toHaveProperty('max_completion_tokens');
  expect(capturedPayloads[0]).not.toHaveProperty('max_output_tokens');

  // 1b. Worker inference WITH explicit max_output_tokens = 500,000 keeps that reserve in full and refuses before HTTP.
  const workerExplicitFull = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'core',
      input: 'Explicit full reserve must fail',
      max_output_tokens: 500_000,
    }),
  });
  expect(workerExplicitFull.status).toBe(400);
  expect(capturedPayloads).toHaveLength(1);

  // 1b'. A smaller limit that the Worker chose reaches the model as it is.
  const workerExplicitSmall = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'core', input: 'A short answer', max_output_tokens: 20_000 }),
  });
  expect(workerExplicitSmall.status, await workerExplicitSmall.clone().text()).toBe(200);
  expect(capturedPayloads.splice(1)).toEqual([
    expect.objectContaining({ max_output_tokens: 20_000 }),
  ]);

  // 1c. Worker inference whose input fills the 500,000 context window is still refused before HTTP.
  const workerOverflow = await app.request('/api/worker-inference/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${workerInferenceToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'core', input: 'x'.repeat(1_500_000) }),
  });
  expect(workerOverflow.status).toBe(400);
  expect(capturedPayloads).toHaveLength(1);

  // 2. Internal Agent rolling-context + gateway-provider path on real-catalog grok-4.7.
  const internalCall = createInternalAgentGatewayProvider({
    capture: {
      owner: { scope: 'workspace', dataRoot: fixture.dataRoot, workspaceId },
      threadId: thread.id,
      turnId: turn.id,
    },
    logicalModel: resolvedCore!,
    resolveLogicalModelSupply: (id) =>
      resolveLogicalModelSupply(
        { gatewayConfig: config, providerRegistry: registry, modelPresets: SUPPLIED_MODEL_PRESETS },
        id,
        undefined,
        () => true
      ),
    dispatcher,
    resolveGatewayProvider: resolveToStub,
    promptCacheScope: { sessionId: `sess_${randomUUID()}`, workspaceId },
    usageEndpoint: 'responses',
    singleAttempt: true,
  });

  // 2a. Rolling context preparation succeeds with positive threshold (500,000 - 4,096 = 495,904).
  const internalThread = await createThread(
    workspaceHistory(fixture.dataRoot, workspaceId, caller),
    {
      id: allocateEntityId('th'),
      owner,
      name: 'Internal xAI Thread',
      preview: 'Internal xAI Thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
  );
  const internalTurn = await createTurn(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
    turn: {
      id: allocateEntityId('tu'),
      owner,
      threadId: internalThread.id,
      agentId: 'personal-assistant',
      triggerActor: actor,
      error: null,
      configVersion: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    },
    preview: 'Internal Agent xai grok-4.7',
    start: true,
    captureCoverage: { scope: 'server', value: 'off' },
  });
  const prepared = await prepareInternalAgentContext({
    history: workspaceHistory(fixture.dataRoot, workspaceId, caller),
    turn: internalTurn,
    systemPrompt: 'Answer concisely.',
    tools: [],
    model: {
      logicalModelId: resolvedCore!.id,
      capabilities: resolvedCore!.capabilities,
      modelFamilyId: resolvedCore!.modelFamilyId,
    },
    bounds: resolvedCore!.contract!,
    requiredMessages: [{ role: 'user', content: [{ type: 'text', text: 'Hi internal Agent' }] }],
    profileId: null,
    limits: { maxModelTurns: 2, maxToolCalls: 1, deadlineMs: 10_000 },
    signal: new AbortController().signal,
    assertCurrent: async () => {},
    callProvider: internalCall,
  });
  expect(prepared.messages.length).toBeGreaterThan(0);

  // 2b. Internal Agent call succeeds and omits max_output_tokens / max_tokens on the wire payload.
  const answer = await internalCall({
    systemPrompt: 'Answer concisely.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi internal Agent' }] }],
    tools: [],
    model: {
      logicalModelId: resolvedCore!.id,
      capabilities: resolvedCore!.capabilities,
      modelFamilyId: resolvedCore!.modelFamilyId,
    },
    signal: new AbortController().signal,
  });
  expect(answer.message.content).toEqual([{ type: 'text', text: 'xai ok' }]);
  expect(capturedPayloads).toHaveLength(2);
  expect(capturedPayloads[1]).not.toHaveProperty('max_tokens');
  expect(capturedPayloads[1]).not.toHaveProperty('max_completion_tokens');
  expect(capturedPayloads[1]).not.toHaveProperty('max_output_tokens');

  // 2c. Internal Agent call whose input fills the 500,000 context window is refused before HTTP.
  await expect(
    internalCall({
      systemPrompt: 'Answer concisely.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(1_500_000) }] }],
      tools: [],
      model: {
        logicalModelId: resolvedCore!.id,
        capabilities: resolvedCore!.capabilities,
        modelFamilyId: resolvedCore!.modelFamilyId,
      },
      signal: new AbortController().signal,
    })
  ).rejects.toMatchObject({ code: 'internal_agent_context_exceeded' });
  expect(capturedPayloads).toHaveLength(2);
});

const sharedWindow = { model: 'shared', vendor: 'xai', limit: { context: 32_768, output: 32_768 } };

it.each([
  {
    label: 'a separate output limit beside a shared window',
    members: [
      sharedWindow,
      { model: 'separate', vendor: 'xai', limit: { context: 65_536, output: 40_960 } },
    ],
  },
  {
    label: 'no output limit beside a shared window',
    members: [sharedWindow, { model: 'unstated', vendor: 'xai', limit: { context: 65_536 } }],
  },
  {
    // The Messages API requires a limit, so its adapter writes the one of the model.
    label: 'a separate output limit beside a shared window of the Messages API',
    members: [
      { ...sharedWindow, model: 'claude-haiku-4-5', vendor: 'anthropic' },
      { model: 'separate', vendor: 'xai', limit: { context: 65_536, output: 40_960 } },
    ],
  },
])(
  'serves a Worker request without an output limit in both orders when its models state $label',
  async ({ members }) => {
    const userId = allocateEntityId('usr');
    const fixture = await createWorkspaceFixture([userId]);
    onTestFinished(fixture.close);
    const { capturedPayloads, stubBaseUrl } = await modelStub();
    const registry = new ProviderRegistry(
      members.map(({ model, vendor, limit }) => ({
        id: model,
        displayName: model,
        kind: 'direct' as const,
        vendor,
        secretRef: `vault_${model}`,
        models: [model],
        modelMetadata: { [model]: { limit, modalities: { input: ['text'] } } },
      }))
    );
    const started = await startedTurn(fixture, userId);
    for (const order of [members, members.toReversed()]) {
      const config: GatewayConfig = {
        ...presetGateway(),
        logicalModels: [
          {
            id: 'core',
            displayName: 'Core',
            contextManagement: [{ type: 'compaction', compactThreshold: 16_384 }],
            routes: order.map(({ model }) => ({
              id: model,
              providerProfileId: model,
              providerModel: model,
            })),
          },
        ],
      };
      const { app, workerInferenceToken } = workerInference({
        config,
        registry,
        fixture,
        ...started,
        dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
        resolveGatewayProvider: async (id, nativeModel, _context, profiles) => ({
          ...(await resolveProviderProfileToLLMConfig(
            profiles.get(id)!,
            () => 'test-mixed-key',
            nativeModel
          )),
          baseUrl: stubBaseUrl,
        }),
      });
      const ask = (body: object) =>
        app.request('/api/worker-inference/v1/responses', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${workerInferenceToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ model: 'core', input: 'Hello', ...body }),
        });
      const sentLimit = () => {
        const sent = capturedPayloads.at(-1)!;
        return sent.max_output_tokens ?? sent.max_completion_tokens ?? sent.max_tokens;
      };

      const answered = await ask({});
      expect(answered.status, await answered.clone().text()).toBe(200);
      // Each model is asked with the limit of the contract, whatever its adapter would send alone.
      expect(sentLimit()).toBe(8_192);
      // A smaller limit of the Worker stays.
      expect((await ask({ max_output_tokens: 100 })).status).toBe(200);
      expect(sentLimit()).toBe(100);
      // An input that does not fit is still refused before the model is asked.
      expect((await ask({ input: 'x'.repeat(94_000) })).status).toBe(400);
      expect(capturedPayloads.splice(0)).toHaveLength(2);
    }
  }
);

it('bounds Worker Responses and Chat Completions output limits (omitted and explicit) to the unstated default in both orders while keeping smaller explicit limits', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const { capturedPayloads, stubBaseUrl } = await modelStub();
  const members = [
    {
      model: 'unstated-256k',
      limit: { context: 256_000 },
    },
    {
      model: 'explicit-48k',
      limit: { context: 256_000, output: 48_000 },
    },
  ] as const;
  const registry = new ProviderRegistry(
    members.map(({ model: modelId, limit }) => ({
      id: modelId,
      displayName: modelId,
      kind: 'custom' as const,
      baseUrl: stubBaseUrl,
      models: [modelId],
      modelMetadata: { [modelId]: { limit, modalities: { input: ['text'] } } },
    }))
  );
  const started = await startedTurn(fixture, userId);

  for (const order of [members, [...members].reverse()]) {
    const config: GatewayConfig = {
      ...presetGateway(),
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: order.map(({ model: modelId }) => ({
            id: modelId,
            providerProfileId: modelId,
            providerModel: modelId,
          })),
        },
      ],
    };
    const { app, workerInferenceToken, setupResult } = workerInference({
      config,
      registry,
      fixture,
      ...started,
      dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
      resolveGatewayProvider: async (id, nativeModel, _context, profiles) => ({
        ...(await resolveProviderProfileToLLMConfig(profiles.get(id)!, () => null, nativeModel)),
        baseUrl: stubBaseUrl,
      }),
    });
    expect(setupResult.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
      contextWindow: 256_000,
      maxOutputTokens: 32_000,
      inputModalities: ['text'],
      reasoning: false,
    });

    const sentLimit = () => {
      const sent = capturedPayloads.at(-1)!;
      return sent.max_output_tokens ?? sent.max_completion_tokens ?? sent.max_tokens;
    };
    const askResponses = (body: object) =>
      app.request('/api/worker-inference/v1/responses', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${workerInferenceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'core', input: 'Hello', ...body }),
      });
    const askChat = (body: object) =>
      app.request('/api/worker-inference/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${workerInferenceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'core',
          messages: [{ role: 'user', content: 'Hello' }],
          ...body,
        }),
      });

    // Responses: omitted -> 32,000; explicit 40,000 -> capped to 32,000; smaller 10,000 -> stays 10,000.
    expect((await askResponses({})).status).toBe(200);
    expect(sentLimit()).toBe(32_000);
    expect((await askResponses({ max_output_tokens: 40_000 })).status).toBe(200);
    expect(sentLimit()).toBe(32_000);
    expect((await askResponses({ max_output_tokens: 10_000 })).status).toBe(200);
    expect(sentLimit()).toBe(10_000);

    // Chat Completions: omitted -> 32,000; explicit 40,000 -> capped to 32,000; smaller 10,000 -> stays 10,000.
    expect((await askChat({})).status).toBe(200);
    expect(sentLimit()).toBe(32_000);
    expect((await askChat({ max_tokens: 40_000 })).status).toBe(200);
    expect(sentLimit()).toBe(32_000);
    expect((await askChat({ max_tokens: 10_000 })).status).toBe(200);
    expect(sentLimit()).toBe(10_000);

    expect(capturedPayloads.splice(0)).toHaveLength(6);
  }
});

it('keeps a running Worker on transient shipped subscription bounds and dispatches to the recovered subscription without excluding it', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const subs = await subscriptions();
  onTestFinished(subs.close);
  const codexLogin = await subs.login('codex-slot', 'openai-codex');
  const codexJwt = `synthetic.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'codex-slot' } })).toString('base64')}.synthetic`;
  await codexLogin.handle.credentials.modify('openai-codex', async (current) => ({
    ...current!,
    accountId: 'codex-slot',
    access: codexJwt,
  }));
  await subs.manager.updateCodexSettings(
    codexLogin.pair,
    { codexUseCredits: true },
    (await subs.manager.getStatus(codexLogin.pair)).readSet
  );
  const { capturedPayloads, capturedAuthHeaders, stubBaseUrl } = await modelStub();
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('https://chatgpt.com/')) {
      return input instanceof Request
        ? realFetch(new Request(`${stubBaseUrl}/responses`, input), init)
        : realFetch(`${stubBaseUrl}/responses`, init);
    }
    return realFetch(input, init);
  });

  const directOfficial: ProviderProfile = {
    id: 'openai-official',
    displayName: 'OpenAI Official',
    kind: 'direct',
    vendor: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    secretRef: 'vault_openai',
    models: [CORE_OPENAI_MODEL],
    modelMetadata: {
      [CORE_OPENAI_MODEL]: {
        limit: { context: 128_000, output: 4_096 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    },
  };
  const codexOfficial: ProviderProfile = {
    id: 'codex-official',
    displayName: 'OpenAI Codex Official',
    kind: 'oauth',
    vendor: 'openai-codex',
    models: [CORE_CODEX_MODEL],
    extensions: { openkit: { subscriptionAccount: { accountSlotId: 'codex-slot' } } },
    modelMetadata: {
      [CORE_CODEX_MODEL]: {
        limit: { context: 64_000, output: 2_048 },
        modalities: { input: ['text'], output: ['text'] },
      },
    },
  };

  let codexUnavailableReason: 'subscription_vault_unavailable' | null =
    'subscription_vault_unavailable';
  let openaiConfigured = true;
  const origUnavailableReason = subs.manager.gatewayUnavailableReason.bind(subs.manager);
  vi.spyOn(subs.manager, 'gatewayUnavailableReason').mockImplementation(
    (pair) => codexUnavailableReason ?? origUnavailableReason(pair)
  );

  const config: GatewayConfig = {
    ...presetGateway(),
    logicalModels: [
      {
        id: 'core',
        displayName: 'Core',
        contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
        routes: 'preset',
      },
    ],
  };
  const registry = new ProviderRegistry([directOfficial, codexOfficial]);
  const started = await startedTurn(fixture, userId);

  const { app, workerInferenceToken, setupResult } = workerInference({
    config,
    registry,
    fixture,
    ...started,
    providerSubscriptionAccountManager: subs.manager,
    providerCredentialConfigured: (ref) => (ref === 'vault_openai' ? openaiConfigured : true),
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
    resolveGatewayProvider: async (id, nativeModel, _context, profiles) => {
      const profile = profiles.get(id)!;
      const resolved = await resolveProviderProfileToLLMConfig(
        profile,
        () => 'test-openai-key',
        nativeModel
      );
      return id === 'codex-official' ? resolved : { ...resolved, baseUrl: stubBaseUrl };
    },
  });

  // Setup bounds the Worker to 64k/2048 while Codex is transiently unavailable.
  expect(setupResult.setup?.logicalModels.allowed[0]?.modelParameters).toEqual({
    contextWindow: 64_000,
    maxOutputTokens: 2_048,
    inputModalities: ['text'],
    reasoning: true,
  });

  const ask = (body: object) =>
    app.request('/api/worker-inference/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerInferenceToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'core', input: 'Hello', ...body }),
    });

  // While Vault is unavailable, dispatch skips Codex and uses Direct, capping 3,000 to pinned 2,048.
  const first = await ask({ max_output_tokens: 3_000 });
  expect(first.status, await first.clone().text()).toBe(200);
  expect(capturedAuthHeaders).toEqual(['Bearer test-openai-key']);
  const firstPayload = capturedPayloads.at(-1)!;
  expect(
    firstPayload.max_output_tokens ?? firstPayload.max_completion_tokens ?? firstPayload.max_tokens
  ).toBe(2_048);

  // When Vault recovers mid-Turn and Direct leaves supply, the running Worker fails over
  // cleanly to Codex because its pinned 64k/2048 contract admits the recovered subscription.
  codexUnavailableReason = null;
  openaiConfigured = false;
  const second = await ask({ max_output_tokens: 1_024 });
  expect(second.status, await second.clone().text()).toBe(200);
  expect(capturedAuthHeaders).toEqual(['Bearer test-openai-key', `Bearer ${codexJwt}`]);
  const secondPayload = capturedPayloads.at(-1)!;
  expect(
    secondPayload.max_output_tokens ??
      secondPayload.max_completion_tokens ??
      secondPayload.max_tokens
  ).toBe(1_024);
});

it('distinguishes missing model catalog entries, catalog resolution errors, and provider exhaustion on Worker inference', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const { workspaceId } = fixture;
  const started = await startedTurn(fixture, userId);
  const { stubBaseUrl } = await modelStub();

  const validRegistry = new ProviderRegistry([
    {
      id: 'direct-openai',
      displayName: 'OpenAI',
      kind: 'direct',
      vendor: 'openai',
      secretRef: 'vault_openai',
      models: ['gpt-5.4'],
      modelMetadata: {
        'gpt-5.4': {
          limit: { context: 128_000, output: 16_000 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    },
  ]);
  const validConfig: GatewayConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    defaultLogicalModelId: 'core',
    logicalModels: [
      {
        id: 'core',
        displayName: 'Core',
        contextManagement: [{ type: 'compaction', compactThreshold: 64_000 }],
        routes: [
          {
            id: 'r-direct',
            providerProfileId: 'direct-openai',
            providerModel: 'gpt-5.4',
          },
        ],
      },
    ],
  };

  let liveConfig: GatewayConfig = validConfig;
  const liveRegistry = validRegistry;
  let providerAvailable = true;
  const { app, workerInferenceToken } = workerInference({
    config: validConfig,
    registry: validRegistry,
    fixture,
    ...started,
    runtimeConfig: () => ({
      gatewayConfig: liveConfig,
      providerRegistry: liveRegistry,
      modelPresets: SUPPLIED_MODEL_PRESETS,
    }),
    providerCredentialConfigured: () => providerAvailable,
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
    resolveGatewayProvider: async (id, nativeModel, _context, profiles) => {
      const profile = profiles.get(id)!;
      const resolved = await resolveProviderProfileToLLMConfig(
        profile,
        () => 'test-openai-key',
        nativeModel
      );
      return { ...resolved, baseUrl: stubBaseUrl };
    },
  });

  const post = () =>
    app.request('/api/worker-inference/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerInferenceToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'core', input: 'Hello' }),
    });

  // 1. Model removed from catalog -> 400 model_not_configured (not worker_inference_provider_unavailable).
  liveConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    logicalModels: [],
  };
  const missingResp = await post();
  expect(missingResp.status).toBe(400);
  expect(await missingResp.json()).toMatchObject({
    error: { code: 'model_not_configured', type: 'invalid_request_error' },
  });

  // 2. Catalog resolution throws (cyclic nested logical model route) -> 503 gateway_not_configured.
  liveConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    defaultLogicalModelId: 'core',
    logicalModels: [
      {
        id: 'core',
        displayName: 'Core',
        contextManagement: [{ type: 'compaction', compactThreshold: 64_000 }],
        routes: [{ id: 'r-cycle', logicalModelId: 'core' }],
      },
    ],
  };
  const brokenCatalogResp = await post();
  expect(brokenCatalogResp.status).toBe(503);
  expect(await brokenCatalogResp.json()).toMatchObject({
    error: { code: 'gateway_not_configured', type: 'provider_error' },
  });

  // 3. Valid catalog with all providers unavailable -> HTTP 503 gateway_logical_model_unavailable
  //    and durable capability call records worker_inference_provider_unavailable.
  liveConfig = validConfig;
  providerAvailable = false;
  const exhaustedResp = await post();
  expect(exhaustedResp.status).toBe(503);
  expect(await exhaustedResp.json()).toMatchObject({
    error: { code: 'gateway_logical_model_unavailable' },
  });

  const recordedCodes = (
    await listCapabilityCallsOffMain({
      scope: 'workspace',
      dataRoot: fixture.dataRoot,
      workspaceId,
    })
  )
    .filter((call) => call.family === 'llm')
    .map((call) => call.errorCode);
  expect(recordedCodes).toEqual([
    'model_not_configured',
    'gateway_not_configured',
    'worker_inference_provider_unavailable',
  ]);
});

it('distinguishes Core local context estimation from upstream provider overflow on ordinary, streaming, and compaction requests', async () => {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const { workspaceId } = fixture;
  const started = await startedTurn(fixture, userId);

  let nextStubMode: 'ok' | 'overflow' | 'unavailable' = 'ok';
  const localServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (nextStubMode === 'overflow') {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            error: {
              message: 'This model maximum context length is 32768 tokens.',
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
            },
          })
        );
        return;
      }
      if (nextStubMode === 'unavailable') {
        res.statusCode = 503;
        res.setHeader('content-type', 'application/json');
        res.setHeader('retry-after', '60');
        res.end(JSON.stringify({ error: { message: 'Service unavailable' } }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'resp_1', output: [], status: 'completed' }));
    });
  });
  await new Promise<void>((resolveListen) => localServer.listen(0, '127.0.0.1', resolveListen));
  const localAddr = localServer.address();
  const localBaseUrl = `http://127.0.0.1:${(localAddr as { port: number }).port}/v1`;
  onTestFinished(() => {
    localServer.closeAllConnections();
    return new Promise<void>((resolveClose) => localServer.close(() => resolveClose()));
  });

  const registry = new ProviderRegistry([
    {
      id: 'direct-openai',
      displayName: 'OpenAI',
      kind: 'direct',
      vendor: 'openai',
      secretRef: 'vault_openai',
      models: ['gpt-5.4'],
      modelMetadata: {
        'gpt-5.4': {
          limit: { context: 32_768, output: 4_096 },
          modalities: { input: ['text'], output: ['text'] },
        },
      },
    },
  ]);
  const config: GatewayConfig = {
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [GATEWAY_ROUTING_FEATURE],
    defaultLogicalModelId: 'core',
    logicalModels: [
      {
        id: 'core',
        displayName: 'Core',
        contextManagement: [{ type: 'compaction', compactThreshold: 16_000 }],
        routes: [
          {
            id: 'r-direct',
            providerProfileId: 'direct-openai',
            providerModel: 'gpt-5.4',
          },
        ],
      },
    ],
  };

  const { app, workerInferenceToken } = workerInference({
    config,
    registry,
    fixture,
    ...started,
    runtimeAdapter: 'codex',
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
    resolveGatewayProvider: async (id, nativeModel, _context, profiles) => {
      const profile = profiles.get(id)!;
      const resolved = await resolveProviderProfileToLLMConfig(
        profile,
        () => 'test-openai-key',
        nativeModel
      );
      return { ...resolved, baseUrl: localBaseUrl };
    },
  });

  const post = (body: object) =>
    app.request('/api/worker-inference/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerInferenceToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'core', ...body }),
    });
  const compactionHint = {
    openkit_runtime_hint: {
      nativeSessionId: 'ses-1',
      nativeThreadId: 'thr-1',
      runtimeFamily: 'codex',
      requestKind: 'compaction',
    },
  };

  // 1. Local estimate refusal (ordinary JSON) -> 400 gateway_request_context_exceeded without blaming provider.
  const localJson = await post({ input: 'word '.repeat(25_000) });
  expect(localJson.status).toBe(400);
  const localJsonBody = await localJson.json();
  expect(localJsonBody).toMatchObject({
    error: { code: 'gateway_request_context_exceeded', type: 'invalid_request_error' },
  });
  expect(localJsonBody.error.message).not.toMatch(/provider/i);

  // 2. Local estimate refusal (SSE streaming) -> 400 gateway_request_context_exceeded.
  const localStream = await post({ input: 'word '.repeat(25_000), stream: true });
  expect(localStream.status).toBe(400);
  expect(await localStream.json()).toMatchObject({
    error: { code: 'gateway_request_context_exceeded', type: 'invalid_request_error' },
  });

  // 3. Upstream provider overflow (ordinary) -> keeps 400 gateway_context_overflow (provider_error).
  nextStubMode = 'overflow';
  const providerOverflow = await post({ input: 'Short prompt rejected by provider' });
  expect(providerOverflow.status).toBe(400);
  expect(await providerOverflow.json()).toMatchObject({
    error: { code: 'gateway_context_overflow', type: 'provider_error' },
  });

  // 4. Compaction local estimate refusal -> keeps 400 gateway_request_context_exceeded (NOT 503 context_compaction_unavailable).
  const compactionLocal = await post({ input: 'word '.repeat(25_000), ...compactionHint });
  expect(compactionLocal.status).toBe(400);
  expect(await compactionLocal.json()).toMatchObject({
    error: { code: 'gateway_request_context_exceeded', type: 'invalid_request_error' },
  });

  // 5. Compaction provider overflow -> keeps 400 gateway_context_overflow (NOT 503 context_compaction_unavailable).
  const compactionProvider = await post({
    input: 'Short compaction rejected by provider',
    ...compactionHint,
  });
  expect(compactionProvider.status).toBe(400);
  expect(await compactionProvider.json()).toMatchObject({
    error: { code: 'gateway_context_overflow', type: 'provider_error' },
  });

  // 6. Compaction provider unavailability -> still returns 503 context_compaction_unavailable.
  nextStubMode = 'unavailable';
  const compactionUnavailable = await post({
    input: 'Short compaction during outage',
    ...compactionHint,
  });
  expect(compactionUnavailable.status).toBe(503);
  expect(await compactionUnavailable.json()).toMatchObject({
    error: { code: 'context_compaction_unavailable', type: 'provider_error' },
  });

  const recordedCodes = (
    await listCapabilityCallsOffMain({
      scope: 'workspace',
      dataRoot: fixture.dataRoot,
      workspaceId,
    })
  )
    .filter((call) => call.family === 'llm')
    .map((call) => call.errorCode);
  expect(recordedCodes).toEqual([
    'gateway_request_context_exceeded',
    'gateway_request_context_exceeded',
    'gateway_context_overflow',
    'gateway_request_context_exceeded',
    'gateway_context_overflow',
    'gateway_provider_unavailable',
  ]);

  // 7. Missing physical bounds (internal_agent_context_unavailable) stays invalid_request, not context exceeded.
  const { GatewayAttemptFailure } = await import('./gateway-execution.js');
  const { ModelRequestAdmissionError } = await import('./model-request-admission.js');
  const { projectGatewayFailure } = await import('./gateway-routes.js');
  expect(
    projectGatewayFailure(
      new GatewayAttemptFailure(
        { kind: 'invalid_request', settled: true },
        new ModelRequestAdmissionError(
          'internal_agent_context_unavailable',
          'The selected model has no usable physical context bounds.'
        ),
        true
      ),
      'gateway_request_failed'
    )
  ).toEqual({ type: 'provider_error', code: 'gateway_provider_request_invalid' });
});
