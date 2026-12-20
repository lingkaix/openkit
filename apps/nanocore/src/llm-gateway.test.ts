import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { createBetterAuth } from './auth/better-auth.js';
import { consumeServerBootstrapToken, ensureServerBootstrapToken } from './auth/bootstrap-token.js';
import { createAuthMiddleware } from './auth/middleware.js';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import {
  listServerCapabilityCalls,
  listWorkspaceCapabilityCalls,
  listWorkspaceUsageRecords,
} from './capability/usage-ledger.js';
import type { ProviderProfile } from './config/providers-loader.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
} from './config/runtime-config.js';
import { registerLlmGatewayRoutes } from './llm/gateway-routes.js';
import { OpenAICompatibleProviderError } from './llm/openai-compatible-client.js';
import { GatewayUnsupportedFeatureError, PiAiGatewayClient } from './llm/pi-ai-client.js';
import { attachPiAiFailure } from './llm/pi-ai-failure.js';
import { LLMGatewayProviderDispatcher } from './llm/provider-dispatcher.js';
import { ProviderSubscriptionAccountError } from './llm/provider-subscription-accounts.js';
import { resolveProviderProfileToLLMConfig } from './providers/llm-config.js';
import { ProviderRegistry } from './providers/registry.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db.js';
import { closeWorkspaceProductReadHandles } from './storage/main-read-handles.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { createApp } from './test-support/app.js';
import { createDemoStore } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { ensureLocalUser } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestOperationsAdministrator } from './test-support/operations-delegation.js';
import { asPiAiGatewayClientDouble } from './test-support/pi-ai-gateway-client-double.js';
import { openTestServerWork } from './test-support/server-work-store.js';
import { createTestStore, openTestNativeWorkspace } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { createVaultReference, revokeVaultReference } from './vault/vault-references.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';
import { listVaultUseRecords } from './vault/vault-use-records.js';
import { resolveWorkspaceMembershipRelation } from './workspace-sharing.js';

/**
 * Creates runtime app options for one Gateway provider fixture.
 *
 * @param profile Provider profile with an explicit default model.
 * @param credential Credential resolved for the profile secret reference.
 * @returns Runtime Provider supply, logical model route, and credential resolver.
 */
function createProviderOptions(
  profile: ProviderProfile & { defaultModel: string },
  credential: string | null = null
) {
  return {
    gatewayConfig: logicalGatewayConfig(profile),
    openKitConfig: {},
    providerCredentialResolver: () => credential,
    providerRegistry: new ProviderRegistry([profile]),
  };
}

function logicalGatewayConfig(profile: ProviderProfile & { defaultModel: string }) {
  return {
    schemaVersion: 1 as const,
    enabled: true,
    defaultLogicalModelId: profile.defaultModel,
    logicalModels: [
      {
        id: profile.defaultModel,
        displayName: profile.defaultModel,
        contextManagement: [{ type: 'compaction' as const, compactThreshold: 8_000 }],
        routes: [
          {
            id: 'primary',
            providerProfileId: profile.id,
            providerModel: profile.defaultModel,
          },
        ],
      },
    ],
  };
}

/**
 * Records the active local-user authority required by an attributed Gateway fixture.
 *
 * @param coreDb Core database owning identity and Workspace membership.
 * @param workspaceId Workspace attributed by the test request.
 */
function recordLocalGatewayAuthority(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceId: string
): void {
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId,
  });
}

/** Creates the runtime Ollama fixture used by Gateway tests. */
function createOllamaProviderOptions() {
  return createProviderOptions(
    {
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-5.1',
      displayName: 'OpenRouter',
      id: 'openrouter-test',
      kind: 'llm-gateway',
      models: ['openai/gpt-5.1'],
      secretRef: 'env:OPENROUTER_API_KEY',
      vendor: 'openrouter',
    },
    'openrouter-secret'
  );
}

/** Creates the runtime OpenAI fixture used by Gateway tests. */
function createOpenAIProviderOptions() {
  return createProviderOptions(
    {
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-5.1',
      displayName: 'OpenAI',
      id: 'openai',
      kind: 'direct',
      models: ['gpt-5.1'],
      secretRef: 'env:OPENAI_API_KEY',
      vendor: 'openai',
    },
    'sk-test'
  );
}

/** Creates the runtime Anthropic fixture used by Gateway tests. */
function createAnthropicProviderOptions() {
  return createProviderOptions(
    {
      defaultModel: 'claude-sonnet-4-5',
      displayName: 'Anthropic',
      id: 'anthropic',
      kind: 'direct',
      models: ['claude-sonnet-4-5'],
      secretRef: 'env:ANTHROPIC_API_KEY',
      vendor: 'anthropic',
    },
    'anthropic-secret'
  );
}

/**
 * Creates a runtime Google or OpenRouter fixture used by pi-ai Gateway tests.
 *
 * @param providerId Provider implemented by the pi-ai adapter.
 * @returns Runtime provider options with the matching credential.
 */
function createPiAiProviderOptions(providerId: 'google' | 'openrouter') {
  const model = providerId === 'google' ? 'gemini-2.5-pro' : 'anthropic/claude-sonnet-4.5';
  return createProviderOptions(
    {
      defaultModel: model,
      displayName: providerId === 'google' ? 'Gemini' : 'OpenRouter',
      id: providerId,
      kind: providerId === 'openrouter' ? 'gateway' : 'direct',
      models: [model],
      secretRef: providerId === 'google' ? 'env:GOOGLE_GEMINI_API_KEY' : 'env:OPENROUTER_API_KEY',
      vendor: providerId,
    },
    `${providerId}-secret`
  );
}

function runtimeProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    {
      defaultModel: 'gpt-5.1',
      displayName: 'Runtime OpenAI',
      id: 'runtime-openai',
      kind: 'local',
      models: ['gpt-5.1'],
      vendor: 'openai',
    },
  ]);
}

/**
 * Registers one direct Gateway app without activating production startup composition.
 *
 * @param input Runtime profiles, dispatcher, pair-handle seam, and optional Core database for attribution.
 * @returns Local-authenticated Hono app with only the direct Gateway routes registered.
 */
function createDirectGatewayApp(input: {
  readonly coreDb?: ReturnType<typeof openCoreDb>;
  readonly defaultProviderId: string;
  readonly dispatcher: LLMGatewayProviderDispatcher;
  readonly getPairHandle: unknown;
  readonly profiles: ProviderProfile[];
}): Hono {
  const providerRegistry = new ProviderRegistry(input.profiles);
  const defaultProfile = input.profiles.find((profile) => profile.id === input.defaultProviderId);
  if (!defaultProfile?.defaultModel) throw new Error('Default test Provider model is required.');
  const snapshot = createInMemoryRuntimeConfigSnapshot({
    dataRoot: null,
    gatewayConfig: {
      schemaVersion: 1,
      enabled: true,
      defaultLogicalModelId: defaultProfile.defaultModel,
      logicalModels: [
        {
          id: defaultProfile.defaultModel,
          displayName: defaultProfile.defaultModel,
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: defaultProfile.id,
              providerModel: defaultProfile.defaultModel,
            },
          ],
        },
      ],
    },
    openKitConfig: {},
    providerRegistry,
  });
  const app = new Hono();
  app.use(
    '*',
    createAuthMiddleware('local', undefined, {
      localUserId: 'usr_00000000-0000-7000-8000-000000000001',
    })
  );
  (registerLlmGatewayRoutes as unknown as (dependencies: Record<string, unknown>) => void)({
    app,
    ...(input.coreDb ? { coreDb: input.coreDb } : {}),
    llmGatewayDispatcher: input.dispatcher,
    providerSubscriptionAccountManager: {
      getPairHandle: input.getPairHandle,
      gatewayUnavailableReason: () => null,
      // Protocol/authentication fixtures explicitly admit quota, independent of account defaults.
      codexInferenceAllowed: async () => true,
    },
    resolveGatewayProvider: (providerId: string) => {
      const profile = providerRegistry.get(providerId);
      if (!profile) {
        throw new Error(`Unknown test provider: ${providerId}`);
      }
      return resolveProviderProfileToLLMConfig(profile);
    },
    runtimeConfig: () => snapshot,
  });
  return app;
}

describe('OpenAI-compatible agent gateway', () => {
  it('does not expose the historical internal Chat Completions facade', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({ store: fixtureStore });

    const res = await app.request('/internal/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openai/gpt-5.1', messages: [] }),
    });

    expect(res.status).toBe(404);
  });

  it('returns process health for gateway clients', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({ store: fixtureStore });
    const res = await app.request('/health');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      status: 'ok',
      service: 'nanocore',
    });
  });

  it('does not expose the unsupported text completions endpoint', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({ store: fixtureStore });

    const res = await app.request('/v1/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        prompt: 'Hello',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(404);
  });

  it('lists only product-visible logical models', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({ ...createOpenAIProviderOptions(), store: fixtureStore });

    const res = await app.request('/v1/models');
    const body = (await res.json()) as { data: Array<Record<string, unknown>>; object: string };

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      object: 'list',
      data: [{ id: 'gpt-5.1', display_name: 'gpt-5.1', owned_by: 'openkit' }],
    });
    expect(JSON.stringify(body)).not.toContain('openai');
  });

  it('discovers and dispatches an explicit handwritten custom logical model without rewriting the upstream model id', async () => {
    const seen: Array<{ providerId: string; model: string }> = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      gatewayConfig: {
        schemaVersion: 1,
        enabled: true,
        defaultLogicalModelId: 'local-free',
        logicalModels: [
          {
            id: 'local-free',
            displayName: 'Local Free',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [
              {
                id: 'primary',
                providerProfileId: 'orca-custom',
                providerModel: 'handwritten/local-flash',
              },
            ],
          },
        ],
      },
      openKitConfig: {},
      providerRegistry: new ProviderRegistry([
        {
          baseUrl: 'https://orca.example/v1',
          defaultModel: 'handwritten/local-flash',
          displayName: 'Orca',
          id: 'orca-custom',
          kind: 'custom',
          models: ['handwritten/local-flash'],
          modelMetadata: {
            'handwritten/local-flash': { limit: { context: 8192 } },
          },
        },
      ]),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (provider, request) => {
          seen.push({ providerId: provider.id, model: request.model });
          return {
            id: 'chatcmpl_custom',
            object: 'chat.completion',
            created: 1,
            model: request.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'custom ok' },
                finish_reason: 'stop',
              },
            ],
          };
        },
      }),
      store: fixtureStore,
    });

    const listed = await app.request('/v1/models');
    const listing = (await listed.json()) as { data: Array<Record<string, unknown>> };
    expect(listed.status).toBe(200);
    expect(listing.data).toEqual([
      {
        id: 'local-free',
        object: 'model',
        owned_by: 'openkit',
        display_name: 'Local Free',
        capabilities: ['chat-completions', 'responses'],
      },
    ]);
    expect(JSON.stringify(listing)).not.toContain('orca-custom');
    expect(JSON.stringify(listing)).not.toContain('handwritten/local-flash');

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'local-free',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      id: 'chatcmpl_custom',
      model: 'local-free',
      choices: [{ message: { content: 'custom ok' } }],
    });
    expect(JSON.stringify(body)).not.toContain('orca-custom');
    expect(JSON.stringify(body)).not.toContain('handwritten/local-flash');
    expect(seen).toEqual([{ providerId: 'orca-custom', model: 'handwritten/local-flash' }]);
  });

  it.each(['absent', 'delisted'])(
    'hides a fully unavailable %s tier and returns its typed error',
    async (kind) => {
      const attempts = vi.fn();
      const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(storeRoot);
        rmSync(storeRoot, { recursive: true, force: true });
      });
      const fixtureStore = createTestStore({ dataRoot: storeRoot });
      const app = createApp({
        gatewayConfig: {
          schemaVersion: 1,
          enabled: true,
          logicalModels: [
            {
              id: 'retained-tier',
              displayName: 'Retained',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                { id: 'missing-route', providerProfileId: 'supply', providerModel: 'gpt-5.1' },
              ],
            },
          ],
        },
        openKitConfig: {},
        providerRegistry: new ProviderRegistry(
          kind === 'absent'
            ? []
            : [
                {
                  id: 'supply',
                  displayName: 'Supply',
                  kind: 'local',
                  vendor: 'openai',
                  models: ['gpt-5.2'],
                },
              ]
        ),
        llmGatewayDispatcher: {
          createChatCompletion: attempts,
        } as unknown as LLMGatewayProviderDispatcher,
        store: fixtureStore,
      });
      await expect((await app.request('/v1/models')).json()).resolves.toEqual({
        object: 'list',
        data: [],
      });
      const response = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'retained-tier',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'gateway_logical_model_unavailable' },
      });
      expect(attempts).not.toHaveBeenCalled();
    }
  );

  it.each(['blocked', 'absent', 'delisted'])(
    'retains discovery with an available sibling and a %s primary',
    async (kind) => {
      const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(storeRoot);
        rmSync(storeRoot, { recursive: true, force: true });
      });
      const fixtureStore = createTestStore({ dataRoot: storeRoot });
      const app = createApp({
        gatewayConfig: {
          schemaVersion: 1,
          enabled: true,
          logicalModels: [
            {
              id: 'reasoning',
              displayName: 'Reasoning',
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                { id: 'blocked', providerProfileId: 'blocked', providerModel: 'gpt-5.1' },
                { id: 'ready', providerProfileId: 'ready', providerModel: 'gpt-5.1' },
              ],
            },
          ],
        },
        openKitConfig: {},
        providerRegistry: new ProviderRegistry([
          ...(kind === 'absent'
            ? []
            : [
                {
                  displayName: 'Blocked',
                  id: 'blocked',
                  kind: 'local' as const,
                  models: kind === 'delisted' ? ['gpt-5.2'] : ['gpt-5.1'],
                  ...(kind === 'blocked'
                    ? { readiness: { status: 'blocked' as const, summary: 'Unavailable' } }
                    : {}),
                  vendor: 'openai',
                },
              ]),
          {
            displayName: 'Ready',
            id: 'ready',
            kind: 'local',
            models: ['gpt-5.1'],
            vendor: 'openai',
          },
        ]),
        store: fixtureStore,
      });

      const body = (await (await app.request('/v1/models')).json()) as {
        data: Array<{ id: string }>;
      };

      expect(body.data).toEqual([expect.objectContaining({ id: 'reasoning' })]);
    }
  );

  /**
   * Steps faked gateway backoff one second at a time.
   * Synchronous advances avoid waiting on the next delay. setImmediate still delivers native replies.
   * The lone 120s deadline timer is left in place so the pre-commit budget does not expire.
   */
  async function settleFakedBackoff<T>(pending: Promise<T>): Promise<T> {
    const outcome = pending.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    let settled = false;
    void outcome.finally(() => {
      settled = true;
    });
    let advanced = 0;
    let maxTimers = 0;
    const wallDeadline = performance.now() + 8_000;
    while (!settled && performance.now() < wallDeadline && advanced < 20) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (settled) break;
      maxTimers = Math.max(maxTimers, vi.getTimerCount());
      if (vi.getTimerCount() < 2) continue;
      vi.advanceTimersByTime(1_000);
      advanced += 1;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if (!settled)
      throw new Error(
        `Gateway backoff did not settle under fake timers. timers=${vi.getTimerCount()} max=${maxTimers} advanced=${advanced}`
      );
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
  }

  it('projects JSON provider failures with stable generic OpenKit errors', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async () => {
          throw attachPiAiFailure(
            new OpenAICompatibleProviderError({
              code: 'native_quota_exceeded',
              message: 'private upstream quota text marker=upstream-json-secret',
              status: 429,
              type: 'pi_ai_provider_error',
            })
          ) as OpenAICompatibleProviderError;
        },
      }),
      store: fixtureStore,
    });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let res: Awaited<ReturnType<typeof app.request>>;
    try {
      res = await settleFakedBackoff(
        app.request('/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'openai/gpt-5.1',
            messages: [{ role: 'user', content: 'Hello' }],
          }),
          headers: { 'content-type': 'application/json' },
        })
      );
    } finally {
      vi.useRealTimers();
    }

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'gateway_logical_model_unavailable',
        cause: 'rate_limited',
        message: 'Logical model is temporarily unavailable.',
        type: 'provider_error',
      },
    });
  });

  it('does not publish provider-native codes that resemble internal vault errors', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async () => {
          throw attachPiAiFailure(
            new OpenAICompatibleProviderError({
              code: 'vault-private-upstream-code',
              message: 'private upstream vault-shaped failure marker=upstream-code-secret',
              status: 502,
              type: 'pi_ai_provider_error',
            })
          ) as OpenAICompatibleProviderError;
        },
      }),
      store: fixtureStore,
    });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let res: Awaited<ReturnType<typeof app.request>>;
    try {
      res = await settleFakedBackoff(
        app.request('/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'openai/gpt-5.1',
            messages: [{ role: 'user', content: 'Hello' }],
          }),
          headers: { 'content-type': 'application/json' },
        })
      );
    } finally {
      vi.useRealTimers();
    }

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'gateway_logical_model_unavailable',
        cause: 'provider_unavailable',
        message: 'Logical model is temporarily unavailable.',
        type: 'provider_error',
      },
    });
  });

  it('routes non-streaming chat completions through the gateway default provider', async () => {
    const seenRequests: unknown[] = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, request) => {
          seenRequests.push(request);

          return {
            id: 'chatcmpl_gateway',
            object: 'chat.completion',
            created: 1,
            model: request.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Gateway response' },
                finish_reason: 'stop',
              },
            ],
          };
        },
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      id: 'chatcmpl_gateway',
      model: 'openai/gpt-5.1',
      choices: [{ message: { content: 'Gateway response' } }],
    });
    expect(seenRequests).toEqual([
      expect.objectContaining({
        prompt_cache_key: expect.stringMatching(/^openkit:responses:request:/),
      }),
    ]);
  });

  it.each([undefined, false])(
    'uses authored failover and keeps private routes hidden: %s',
    async (autoFailover) => {
      const attempts: Array<{ model: string; providerId: string }> = [];
      const backupEndpoints: (string | null)[] = [];
      const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(storeRoot);
        rmSync(storeRoot, { recursive: true, force: true });
      });
      const fixtureStore = createTestStore({ dataRoot: storeRoot });
      const initial = createInMemoryRuntimeConfigSnapshot({
        gatewayConfig: {
          schemaVersion: 1,
          enabled: true,
          logicalModels: [
            {
              id: 'reasoning',
              displayName: 'Reasoning',
              ...(autoFailover === undefined ? {} : { routing: { autoFailover } }),
              contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
              routes: [
                { id: 'primary', providerProfileId: 'openai-primary', providerModel: 'gpt-5.1' },
                {
                  id: 'backup',
                  providerProfileId: 'openrouter-backup',
                  providerModel: 'openai/gpt-5.1',
                },
              ],
            },
          ],
        },
        openKitConfig: {},
        providerRegistry: new ProviderRegistry([
          {
            displayName: 'Primary',
            id: 'openai-primary',
            kind: 'local',
            models: ['gpt-5.1'],
            vendor: 'openai',
          },
          {
            baseUrl: 'https://old-backup.example.test',
            displayName: 'Backup',
            id: 'openrouter-backup',
            kind: 'local',
            models: ['openai/gpt-5.1'],
            vendor: 'openrouter',
          },
        ]),
      });
      const manager = createRuntimeConfigManager({ dataRoot: storeRoot, initialSnapshot: initial });
      const replacement = createInMemoryRuntimeConfigSnapshot({
        ...initial,
        version: initial.version + 1,
        providerRegistry: new ProviderRegistry(
          initial.providerRegistry
            .list()
            .map((profile) =>
              profile.id === 'openrouter-backup'
                ? { ...profile, baseUrl: 'https://new-backup.example.test' }
                : profile
            )
        ),
      });
      let active = initial;
      vi.spyOn(manager, 'current').mockImplementation(() => active);
      const app = createApp({
        runtimeConfigManager: manager,
        llmGatewayDispatcher: {
          createChatCompletion: async (provider, request) => {
            attempts.push({ model: request.model, providerId: provider.id });
            if (provider.id === 'openai-primary') {
              active = replacement;
              throw attachPiAiFailure(
                new OpenAICompatibleProviderError({ message: 'quota', status: 429 })
              ) as OpenAICompatibleProviderError;
            }
            backupEndpoints.push(provider.baseUrl);
            return {
              id: 'chatcmpl_fallback',
              object: 'chat.completion',
              created: 1,
              model: request.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'backup' },
                  finish_reason: 'stop',
                },
              ],
            };
          },
        } as unknown as LLMGatewayProviderDispatcher,
        store: fixtureStore,
      });

      const request = async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
          return await settleFakedBackoff(
            app.request('/v1/chat/completions', {
              method: 'POST',
              body: JSON.stringify({
                model: 'reasoning',
                messages: [{ role: 'user', content: 'Hello' }],
              }),
              headers: { 'content-type': 'application/json' },
            })
          );
        } finally {
          vi.useRealTimers();
        }
      };
      const res = await request();

      if (autoFailover === false) {
        expect(res.status).toBe(429);
        await expect(res.json()).resolves.toMatchObject({
          error: { code: 'gateway_provider_rate_limited' },
        });
        expect(attempts).toEqual(
          Array.from({ length: 4 }, () => ({ model: 'gpt-5.1', providerId: 'openai-primary' }))
        );
        return;
      }
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ model: 'reasoning' });
      expect(attempts).toEqual([
        ...Array.from({ length: 4 }, () => ({ model: 'gpt-5.1', providerId: 'openai-primary' })),
        { model: 'openai/gpt-5.1', providerId: 'openrouter-backup' },
      ]);
      expect(backupEndpoints).toEqual(['https://old-backup.example.test']);
      expect((await request()).status).toBe(200);
      expect(backupEndpoints).toEqual([
        'https://old-backup.example.test',
        'https://new-backup.example.test',
      ]);
    }
  );

  it('rewrites provider-native models in public SSE events', async () => {
    const options = createOpenAIProviderOptions();
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...options,
      gatewayConfig: {
        ...options.gatewayConfig,
        defaultLogicalModelId: 'reasoning',
        logicalModels: [
          {
            id: 'reasoning',
            displayName: 'Reasoning',
            contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
            routes: [{ id: 'primary', providerProfileId: 'openai', providerModel: 'gpt-5.1' }],
          },
        ],
      },
      llmGatewayDispatcher: {
        createChatCompletionStream: async () =>
          new Response(
            'data: {"id":"chunk","object":"chat.completion.chunk","model":"gpt-5.1","choices":[]}\n\ndata: [DONE]\n\n'
          ).body!,
      } as unknown as LLMGatewayProviderDispatcher,
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'reasoning',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
    });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toContain('"model":"reasoning"');
    expect(body).not.toContain('gpt-5.1');
  });

  it('passes the public request abort signal to the gateway dispatcher', async () => {
    const abortController = new AbortController();
    let dispatchedSignal: AbortSignal | undefined;
    let markProviderStarted: (() => void) | undefined;
    let releaseProvider: (() => void) | undefined;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });
    const providerRelease = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmGatewayDispatcher: {
        createChatCompletion: async (_provider, request, context = {}) => {
          dispatchedSignal = (context as { readonly transport?: { readonly signal?: AbortSignal } })
            .transport?.signal;
          markProviderStarted?.();
          await providerRelease;

          return {
            id: 'chatcmpl_signal',
            object: 'chat.completion',
            created: 1,
            model: request.model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Signal received' },
                finish_reason: 'stop',
              },
            ],
          };
        },
      } as unknown as LLMGatewayProviderDispatcher,
      store: fixtureStore,
    });

    const responsePromise = app.request('/v1/chat/completions', {
      body: JSON.stringify({
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'openai/gpt-5.1',
      }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: abortController.signal,
    });

    await providerStarted;
    expect(dispatchedSignal?.aborted).toBe(false);
    abortController.abort();
    expect(dispatchedSignal?.aborted).toBe(true);
    releaseProvider?.();

    expect((await responsePromise).status).toBe(200);
  });

  it('routes Anthropic chat completions through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({ provider: 'anthropic', models: [{ id: 'claude-sonnet-4-5' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('Anthropic through pi-ai')]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      choices: [{ message: { content: 'Anthropic through pi-ai' } }],
    });
    expect(faux.state.callCount).toBe(1);
  });

  it('routes Anthropic chat function tools through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({ provider: 'anthropic', models: [{ id: 'claude-sonnet-4-5' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_1' })], {
        stopReason: 'toolUse',
      }),
    ]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Search the docs' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'search_docs',
              description: 'Search project documentation.',
              parameters: { type: 'object', properties: { query: { type: 'string' } } },
            },
          },
        ],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'search_docs', arguments: '{"query":"OpenKit"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
    expect(faux.state.callCount).toBe(1);
  });

  it('streams Anthropic chat completions through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('Anthropic stream through pi-ai')]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const body = await res.text();

    expect(body).toContain('Anthropic stream through pi-ai');
    expect(body).toContain('data: [DONE]');
    expect(faux.state.callCount).toBe(1);
  });

  it('streams Anthropic chat function tools through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_stream_route' })],
        { stopReason: 'toolUse' }
      ),
    ]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        stream: true,
        messages: [{ role: 'user', content: 'Search the docs' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'search_docs',
              description: 'Search project documentation.',
              parameters: { type: 'object', properties: { query: { type: 'string' } } },
            },
          },
        ],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const body = await res.text();

    expect(body).toContain('"id":"call_stream_route"');
    expect(body).toContain('"name":"search_docs"');
    expect(body).toContain('"arguments":"{\\"query\\":\\"OpenKit\\"}"');
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(body).toContain('data: [DONE]');
    expect(faux.state.callCount).toBe(1);
  });

  it('bridges Anthropic Responses requests through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({ provider: 'anthropic', models: [{ id: 'claude-sonnet-4-5' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('Anthropic responses through pi-ai')]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        input: 'Hello',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      object: 'response',
      output: [{ content: [{ text: 'Anthropic responses through pi-ai' }] }],
    });
    expect(faux.state.callCount).toBe(1);
  });

  it('routes Google and OpenRouter Chat Completions through pi-ai', async () => {
    for (const providerId of ['google', 'openrouter']) {
      const model = providerId === 'google' ? 'gemini-2.5-pro' : 'anthropic/claude-sonnet-4.5';
      const faux = fauxProvider({
        provider: providerId,
        models: [{ id: model }],
        tokenSize: { min: 1000, max: 1000 },
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage(`${providerId} via pi-ai`)]);
      const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(storeRoot);
        rmSync(storeRoot, { recursive: true, force: true });
      });
      const fixtureStore = createTestStore({ dataRoot: storeRoot });
      const app = createApp({
        ...createPiAiProviderOptions(providerId),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
        store: fixtureStore,
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });
      const body = await res.text();

      expect(res.status, body).toBe(200);
      expect(body).toContain(`${providerId} via pi-ai`);
      expect(faux.state.callCount).toBe(1);
    }
  });

  it('denies an attributed Gateway call when current Workspace authority is revoked before provider dispatch', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-current-authority-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspace = await store.createWorkspace('Gateway current authority');
    const providerOptions = createOllamaProviderOptions();
    let upstreamCalls = 0;

    try {
      recordLocalGatewayAuthority(coreDb, workspace.id);
      const runtimeConfigManager = createRuntimeConfigManager({
        dataRoot,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          dataRoot,
          openKitConfig: providerOptions.openKitConfig,
          providerRegistry: providerOptions.providerRegistry,
        }),
      });
      const app = createApp({
        coreDb,
        dataRoot,
        store,
        providerCredentialResolver: providerOptions.providerCredentialResolver,
        runtimeConfigManager,
        llmPiAiClient: asPiAiGatewayClientDouble({
          createChatCompletion: async (_provider, request, onUsage) => {
            upstreamCalls += 1;
            await onUsage?.({ completion_tokens: 1, prompt_tokens: 2, total_tokens: 3 });
            return {
              choices: [],
              created: 1,
              id: 'chatcmpl_stale_authority',
              model: request.model,
              object: 'chat.completion',
            };
          },
        }),
      });
      const request = new Request('http://localhost/v1/chat/completions', {
        body: JSON.stringify({
          messages: [{ content: 'Do not dispatch', role: 'user' }],
          metadata: { openkit: { workspaceId: workspace.id } },
          model: 'openai/gpt-5.1',
        }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      // Config is also read before authentication. Revoke as the authenticated route reads its input.
      const readBody = request.text.bind(request);
      const bodyRead = vi.spyOn(request, 'text').mockImplementationOnce(async () => {
        const body = await readBody();
        coreDb.sqlite.transaction(() => {
          disableCanonicalUser(coreDb, 'usr_00000000-0000-7000-8000-000000000001');
        })();
        return body;
      });
      const response = await app.request(request);
      expect(bodyRead).toHaveBeenCalledOnce();
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ code: 'workspace_access_denied' });
      expect(upstreamCalls).toBe(0);

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        applyScopedMigrations(workspaceDb);
        expect(
          workspaceDb.sqlite.prepare('SELECT COUNT(*) AS count FROM capability_calls').get()
        ).toEqual({ count: 0 });
        expect(
          workspaceDb.sqlite.prepare('SELECT COUNT(*) AS count FROM usage_records').get()
        ).toEqual({ count: 0 });
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it.each([
    { path: '/v1/chat/completions', credential: 'ordinary' },
    { path: '/v1/responses', credential: 'ordinary' },
    { path: '/v1/chat/completions', credential: 'admin bearer' },
    { path: '/v1/responses', credential: 'admin bearer' },
    { path: '/v1/chat/completions', credential: 'admin session' },
    { path: '/v1/responses', credential: 'admin session' },
  ] as const)(
    'checks current private Turn attribution on $path with $credential',
    async ({ path, credential }) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'gateway-private-capture-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      const browserCredentials = {
        name: 'Gateway administrator',
        email: 'gateway-admin@example.invalid',
        password: 'gateway-fixture-password-2430',
      };
      const bootstrap = ensureServerBootstrapToken(coreDb);
      if (!bootstrap) throw new Error('Fixture must issue initial bootstrap.');
      const consumed = await consumeServerBootstrapToken(coreDb, {
        token: bootstrap.token,
        ownerUserId: allocateEntityId('usr'),
        displayName: browserCredentials.name,
        email: browserCredentials.email,
        password: browserCredentials.password,
        tokenExpiresAt: '2099-01-01T00:00:00.000Z',
      });
      if (consumed.status !== 'consumed') throw new Error('Fixture bootstrap must complete.');
      expect(revokeOpenKitAccessTokenRecord(coreDb, consumed.tokenId)?.status).toBe('revoked');
      const localUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Private capture');
      const privateOwnerUserId = localUserId;
      const thread = await store.createThread(workspace.id, 'Private', undefined, 'conversation', {
        visibility: 'private',
        privateOwnerUserId,
      });
      const turn = await store.createTurn(workspace.id, thread.id, 'Private prompt', {
        kind: 'user',
        id: privateOwnerUserId,
      });
      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      applyScopedMigrations(workspaceDb);
      const baseUrl = 'http://localhost';
      const auth = createBetterAuth(coreDb, {
        mode: 'server',
        env: {
          BETTER_AUTH_URL: baseUrl,
          BETTER_AUTH_SECRET: 'gateway-fixture-auth-secret-2430-owner-test-only',
        },
      });
      let administratorTokenId: string | undefined;
      let revokeAfterEffect = false;
      const withheld = 'GATEWAY_REVOKED_RESULT_CANARY';
      const upstream = vi.fn(async () => {
        if (revokeAfterEffect)
          expect(revokeOpenKitAccessTokenRecord(coreDb, administratorTokenId!)?.status).toBe(
            'revoked'
          );
        return path === '/v1/chat/completions'
          ? {
              object: 'chat.completion',
              id: 'chatcmpl_gateway_authority',
              created: 1,
              model: 'claude-sonnet-4-5',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: withheld },
                  finish_reason: 'stop',
                },
              ],
            }
          : {
              object: 'response',
              id: 'resp_gateway_authority',
              status: 'completed',
              model: 'claude-sonnet-4-5',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: withheld }],
                },
              ],
            };
      });
      try {
        const app = createApp({
          coreDb,
          dataRoot,
          store,
          mode: 'server',
          auth,
          ...createAnthropicProviderOptions(),
          llmGatewayDispatcher: {
            createChatCompletion: upstream,
            createResponses: upstream,
          } as unknown as LLMGatewayProviderDispatcher,
        });
        const body = JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'spoof' }],
          input: 'spoof',
          metadata: {
            openkit: { workspaceId: workspace.id, threadId: thread.id, turnId: turn.id },
          },
        });
        const registered = await auth.handler(
          new Request(`${baseUrl}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(browserCredentials),
          })
        );
        expect(registered.status).toBe(200);
        const { user } = (await registered.json()) as { user: { id: string } };
        recordWorkspaceOwnerMembership({
          coreDb,
          workspaceId: workspace.id,
          ownerUserId: credential === 'ordinary' ? user.id : localUserId,
        });
        expect(resolveWorkspaceMembershipRelation(coreDb, workspace.id, user.id)).toBe(
          credential === 'ordinary' ? 'owner' : null
        );
        const setCookie = registered.headers.get('set-cookie');
        if (!setCookie) throw new Error('Gateway fixture must authenticate a Web session.');
        const cookie = setCookie.split(';')[0]!;
        const ordinary = await app.request(new URL(path, baseUrl).toString(), {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body,
        });
        expect(ordinary.status).toBe(403);
        expect(upstream).not.toHaveBeenCalled();
        expect(listWorkspaceCapabilityCalls(workspaceDb, workspace.id)).toHaveLength(0);
        if (credential === 'ordinary') return;
        const issued = createOpenKitAccessTokenRecord(coreDb, {
          ownerUserId: user.id,
          scope: 'server-admin',
          workspaceIds: [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        administratorTokenId = issued.tokenId;
        const headers = {
          'content-type': 'application/json',
          ...(credential === 'admin bearer'
            ? { authorization: `Bearer ${issued.secret}` }
            : { cookie }),
        };
        const allowed = await app.request(new URL(path, baseUrl).toString(), {
          method: 'POST',
          headers,
          body,
        });
        expect(allowed.status, await allowed.text()).toBe(200);
        expect(upstream).toHaveBeenCalledTimes(1);
        expect(resolveWorkspaceMembershipRelation(coreDb, workspace.id, user.id)).toBeNull();
        const allowedCall = listWorkspaceCapabilityCalls(workspaceDb, workspace.id).find(
          (call) => call.status === 'succeeded'
        );
        expect(allowedCall).toMatchObject({ threadId: thread.id, turnId: turn.id });
        expect(listWorkspaceAuditEvents(workspaceDb, workspace.id)).toContainEqual(
          expect.objectContaining({
            actor: { kind: 'user', id: user.id },
            capabilityCallId: allowedCall!.id,
          })
        );
        // A dispatched effect stays truthful, but current audience must fence its late result.
        revokeAfterEffect = true;
        const lostAudience = await app.request(new URL(path, baseUrl).toString(), {
          method: 'POST',
          headers,
          body,
        });
        expect(lostAudience.ok).toBe(false);
        const refusedText = await lostAudience.text();
        expect(refusedText).not.toContain(withheld);
        expect(JSON.parse(refusedText)).toMatchObject({ error: { code: expect.any(String) } });
        expect(upstream).toHaveBeenCalledTimes(2);
        const retainedCalls = listWorkspaceCapabilityCalls(workspaceDb, workspace.id);
        const retainedUsage = listWorkspaceUsageRecords(workspaceDb, workspace.id);
        const revoked = await app.request(new URL(path, baseUrl).toString(), {
          method: 'POST',
          headers,
          body,
        });
        expect(revoked.status).toBe(credential === 'admin bearer' ? 401 : 403);
        expect(upstream).toHaveBeenCalledTimes(2);
        expect(listWorkspaceCapabilityCalls(workspaceDb, workspace.id)).toEqual(retainedCalls);
        expect(listWorkspaceUsageRecords(workspaceDb, workspace.id)).toEqual(retainedUsage);
      } finally {
        workspaceDb.sqlite.close();
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('records durable usage for attributed Anthropic Chat Completions through pi-ai', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-usage-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspace = await store.createWorkspace('Gateway usage');
    await store.createThread(workspace.id, 'Gateway usage', testEntityId('th', 'thread_1'));
    await store.createTurn(
      workspace.id,
      testEntityId('th', 'thread_1'),
      'Gateway usage',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { turnId: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575' }
    );
    const piAiClient: Pick<PiAiGatewayClient, 'createChatCompletion'> = {
      createChatCompletion: async (_provider, request, onUsage) => {
        await onUsage?.({
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.0012 },
          input: 6,
          output: 4,
          totalTokens: 15,
        });

        return {
          choices: [
            {
              finish_reason: 'stop',
              index: 0,
              message: { content: 'durable usage ok', role: 'assistant' },
            },
          ],
          created: 1,
          id: 'chatcmpl_durable_usage',
          model: request.model,
          object: 'chat.completion',
          usage: { completion_tokens: 4, prompt_tokens: 9, total_tokens: 13 },
        };
      },
    };

    try {
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: piAiClient as PiAiGatewayClient,
        }),
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Hello with an appended suffix' }],
          prompt_cache_key: 'private-cache-key',
          prompt_cache_retention: 'long',
          metadata: {
            openkit: {
              agentId: 'assistant',
              launchId: testEntityId('launch', 'session_1'),
              itemId: testEntityId('it', 'item_1'),
              requestId: '11111111-1111-4111-8111-111111111111',
              sourceIds: ['repo_default'],
              threadId: testEntityId('th', 'thread_1'),
              turnId: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      const responseText = await res.text();

      expect(res.status, responseText).toBe(200);
      expect(responseText).not.toContain('cacheRead');
      expect(responseText).not.toContain('cacheWrite');
      expect(responseText).not.toContain('cost');
      expect(responseText).not.toContain('private-cache-key');

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        const call = workspaceDb.sqlite
          .prepare(
            `SELECT workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
                    request_id, source_ids_json, capability_id, family, operation, provider_ref,
                    service_ref, redaction_class, status
             FROM capability_calls`
          )
          .get();
        const usageRows = workspaceDb.sqlite
          .prepare(
            `SELECT workspace_id, thread_id, turn_id, item_id, capability_call_id, request_id,
                    agent_id, launch_id, source_ids_json, category, unit, quantity,
                    model_id, provider_ref, source
             FROM usage_records
             ORDER BY source`
          )
          .all();

        expect(call).toMatchObject({
          agent_id: 'assistant',
          launch_id: testEntityId('launch', 'session_1'),
          capability_id: 'llm.chat_completions',
          family: 'llm',
          item_id: testEntityId('it', 'item_1'),
          operation: 'chat_completions',
          provider_ref: null,
          redaction_class: 'metadata-only',
          request_id: '11111111-1111-4111-8111-111111111111',
          service_ref: 'llm-gateway',
          source_ids_json: '["repo_default"]',
          status: 'succeeded',
          thread_id: testEntityId('th', 'thread_1'),
          turn_id: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
          workspace_id: workspace.id,
        });
        expect(
          usageRows.map((row) => {
            const usage = row as { quantity: number; source: string; unit: string };

            return { quantity: usage.quantity, source: usage.source, unit: usage.unit };
          })
        ).toEqual([
          {
            quantity: 0,
            source: 'llm-gateway-adapter-reported:cache_read',
            unit: 'tokens',
          },
          {
            quantity: 0,
            source: 'llm-gateway-adapter-reported:cache_write',
            unit: 'tokens',
          },
          {
            quantity: 0.0012,
            source: 'llm-gateway-adapter-reported:cost_estimate',
            unit: 'usd',
          },
          {
            quantity: 6,
            source: 'llm-gateway-adapter-reported:input',
            unit: 'tokens',
          },
          {
            quantity: 4,
            source: 'llm-gateway-adapter-reported:output',
            unit: 'tokens',
          },
        ]);
        expect(usageRows.every((row) => (row as { quantity: number }).quantity >= 0)).toBe(true);
      } finally {
        workspaceDb.sqlite.close();
      }

      const usageRes = await app.request(
        ...operationRequest('usage.read', { workspaceId: workspace.id }, {})
      );
      const usageText = await usageRes.text();
      expect(usageRes.status, usageText).toBe(200);
      const usageBody = JSON.parse(usageText);

      expect(usageBody).toMatchObject({
        capabilityCalls: [
          expect.objectContaining({
            capabilityId: 'llm.chat_completions',
            operation: 'chat_completions',
            providerRef: null,
            status: 'succeeded',
          }),
        ],
        usageRecords: expect.arrayContaining([
          expect.objectContaining({
            category: 'llm',
            modelId: 'claude-sonnet-4-5',
            providerRef: 'anthropic',
            unit: 'tokens',
            workspaceId: workspace.id,
          }),
        ]),
        workspaceId: workspace.id,
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('persists a pre-adapter system-prompt digest on attributed family llm CapabilityCall rows', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-system-prompt-digest-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspace = await store.createWorkspace('Gateway system-prompt digest');
    const defaultLiteral = 'You are a helpful assistant.';

    try {
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: asPiAiGatewayClientDouble({
            createChatCompletion: async (_provider, request, onUsage) => {
              await onUsage?.({ completion_tokens: 1, prompt_tokens: 2, total_tokens: 3 });
              return {
                choices: [
                  {
                    finish_reason: 'stop',
                    index: 0,
                    message: { content: 'digest ok', role: 'assistant' },
                  },
                ],
                created: 1,
                id: 'chatcmpl_system_prompt_digest',
                model: request.model,
                object: 'chat.completion',
              };
            },
          }),
        }),
      });

      const absentRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });
      expect(absentRes.status, await absentRes.text()).toBe(200);

      const explicitRes = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [
            { role: 'system', content: defaultLiteral },
            { role: 'user', content: 'Hello' },
          ],
          metadata: {
            openkit: {
              requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });
      expect(explicitRes.status, await explicitRes.text()).toBe(200);

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        const calls = workspaceDb.sqlite
          .prepare(
            `SELECT request_id AS requestId, family, system_prompt_digest AS systemPromptDigest
             FROM capability_calls
             ORDER BY request_id`
          )
          .all() as Array<{ family: string; requestId: string; systemPromptDigest: string }>;

        expect(calls).toHaveLength(2);
        expect(calls.every((call) => call.family === 'llm')).toBe(true);
        expect(calls[0]?.systemPromptDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(calls[1]?.systemPromptDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(calls[0]?.systemPromptDigest).not.toBe(calls[1]?.systemPromptDigest);
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('uses Server work for a public Gateway request without Workspace lineage', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-unattributed-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const providerOptions = createAnthropicProviderOptions();
    let owner: Awaited<ReturnType<typeof openTestServerWork>> | undefined;

    try {
      ensureLocalUser(coreDb);
      owner = await openTestServerWork(coreDb, providerOptions);
      const workspace = await owner.store.createWorkspace('Unattributed gateway');
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store: owner.store,
        ...providerOptions,
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: asPiAiGatewayClientDouble({
            createChatCompletion: async (_provider, request, onUsage, transport) => {
              if (!transport?.finalRequestAdmission)
                throw new Error('Server contact requires final transport admission.');
              await transport.finalRequestAdmission({
                payload: request,
                contextWindowTokens: 16_000,
                outputReserveTokens: 1_000,
              });
              await onUsage?.({ completion_tokens: 1, prompt_tokens: 2, total_tokens: 3 });
              return {
                choices: [
                  {
                    finish_reason: 'stop',
                    index: 0,
                    message: { content: 'unattributed ok', role: 'assistant' },
                  },
                ],
                created: 1,
                id: 'chatcmpl_unattributed',
                model: request.model,
                object: 'chat.completion',
              };
            },
          }),
        }),
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });
      expect(res.status, await res.text()).toBe(200);
      expect(await listServerCapabilityCalls(coreDb, owner?.products)).toEqual([
        expect.objectContaining({ status: 'succeeded', capabilityId: 'llm.chat_completions' }),
      ]);

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        applyScopedMigrations(workspaceDb);
        expect(
          workspaceDb.sqlite.prepare('SELECT COUNT(*) AS count FROM capability_calls').get()
        ).toEqual({ count: 0 });
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('records durable usage for attributed native OpenAI-compatible Chat Completions', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-openai-compatible-usage-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspace = await store.createWorkspace('Native OpenAI usage');
    await store.createThread(
      workspace.id,
      'Native OpenAI usage',
      testEntityId('th', 'thread_openai')
    );

    try {
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        gatewayConfig: logicalGatewayConfig({
          defaultModel: 'gpt-5.1',
          displayName: 'Runtime OpenAI',
          id: 'runtime-openai',
          kind: 'local',
          models: ['gpt-5.1'],
          vendor: 'openai',
        }),
        openKitConfig: {},
        providerRegistry: runtimeProviderRegistry(),
        llmPiAiClient: asPiAiGatewayClientDouble({
          createChatCompletion: async (_provider, request, onUsage) => {
            const usage = {
              prompt_tokens: 7,
              completion_tokens: 5,
              total_tokens: 12,
            };
            await onUsage?.(usage);

            return {
              id: 'chatcmpl_openai_usage',
              object: 'chat.completion',
              created: 1,
              model: request.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'Native OpenAI usage' },
                  finish_reason: 'stop',
                },
              ],
              usage,
            };
          },
        }),
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-5.1',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: '22222222-2222-4222-8222-222222222222',
              threadId: testEntityId('th', 'thread_openai'),
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });
      const body = await res.text();

      expect(res.status, body).toBe(200);

      const usageRes = await app.request(
        ...operationRequest('usage.read', { workspaceId: workspace.id }, {})
      );
      const usageText = await usageRes.text();
      expect(usageRes.status, usageText).toBe(200);

      expect(JSON.parse(usageText)).toMatchObject({
        capabilityCalls: [
          expect.objectContaining({
            capabilityId: 'llm.chat_completions',
            operation: 'chat_completions',
            providerRef: null,
            status: 'succeeded',
            threadId: testEntityId('th', 'thread_openai'),
          }),
        ],
        usageRecords: expect.arrayContaining([
          expect.objectContaining({
            category: 'llm',
            modelId: 'gpt-5.1',
            providerRef: 'runtime-openai',
            quantity: 7,
            source: 'llm-gateway-adapter-reported:input',
            unit: 'tokens',
            workspaceId: workspace.id,
          }),
          expect.objectContaining({
            category: 'llm',
            modelId: 'gpt-5.1',
            providerRef: 'runtime-openai',
            quantity: 5,
            source: 'llm-gateway-adapter-reported:output',
            unit: 'tokens',
            workspaceId: workspace.id,
          }),
        ]),
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records partial durable usage for failed attributed Anthropic Chat Completions through pi-ai', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-failed-usage-'));
    const coreDb = openCoreDb(dataRoot);
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('partial usage before failure', {
        errorMessage: 'upstream failed token=tok_secret',
        stopReason: 'error',
      }),
    ]);

    try {
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Gateway fixture');
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: '66666666-6666-4666-8666-666666666666',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(400);
      const body = await res.text();

      expect(body).toContain('"code":"provider_error"');
      expect(body).not.toContain('tok_secret');

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        expect(
          workspaceDb.sqlite
            .prepare('SELECT capability_id, operation, status, error_code FROM capability_calls')
            .get()
        ).toMatchObject({
          capability_id: 'llm.chat_completions',
          operation: 'chat_completions',
          status: 'failed',
          error_code: 'llm_gateway_failed',
        });
        const usageCount = workspaceDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM usage_records')
          .get() as { count: number };

        expect(usageCount.count).toBeGreaterThan(0);
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records durable usage for attributed Anthropic Responses through pi-ai', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-responses-usage-'));
    const coreDb = openCoreDb(dataRoot);
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('durable responses usage ok')]);

    try {
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Gateway Responses usage');
      await store.createThread(
        workspace.id,
        'Gateway Responses usage',
        testEntityId('th', 'thread_2')
      );
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
      });

      const res = await app.request('/v1/responses', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          input: 'Hello',
          metadata: {
            openkit: {
              requestId: '22222222-2222-4222-8222-222222222222',
              threadId: testEntityId('th', 'thread_2'),
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });
      const responseText = await res.text();

      expect(res.status, responseText).toBe(200);

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        expect(
          workspaceDb.sqlite
            .prepare(
              `SELECT capability_id, operation, provider_ref, request_id, status, thread_id
               FROM capability_calls`
            )
            .get()
        ).toMatchObject({
          capability_id: 'llm.responses',
          operation: 'responses',
          provider_ref: null,
          request_id: '22222222-2222-4222-8222-222222222222',
          status: 'succeeded',
          thread_id: testEntityId('th', 'thread_2'),
        });
        const usageCount = workspaceDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM usage_records')
          .get() as { count: number };

        expect(usageCount.count).toBeGreaterThan(0);
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('records partial durable usage for failed attributed Anthropic Responses through pi-ai', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-responses-failed-usage-'));
    const coreDb = openCoreDb(dataRoot);
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('partial responses usage before failure', {
        errorMessage: 'upstream failed token=tok_secret',
        stopReason: 'error',
      }),
    ]);

    try {
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Gateway fixture');
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
      });

      const res = await app.request('/v1/responses', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          input: 'Hello',
          metadata: {
            openkit: {
              requestId: '77777777-7777-4777-8777-777777777777',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(400);
      const body = await res.text();

      expect(body).toContain('"code":"provider_error"');
      expect(body).not.toContain('tok_secret');

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        expect(
          workspaceDb.sqlite
            .prepare('SELECT capability_id, operation, status, error_code FROM capability_calls')
            .get()
        ).toMatchObject({
          capability_id: 'llm.responses',
          operation: 'responses',
          status: 'failed',
          error_code: 'llm_gateway_failed',
        });
        const usageCount = workspaceDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM usage_records')
          .get() as { count: number };

        expect(usageCount.count).toBeGreaterThan(0);
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('bridges Anthropic Responses streams through the pi-ai dispatcher path', async () => {
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('Anthropic response stream through pi-ai')]);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createAnthropicProviderOptions(),
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        input: 'Hello',
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const body = await res.text();

    expect(body).toContain('response.output_text.delta');
    expect(body).toContain('Anthropic response stream through pi-ai');
    expect(body).toContain('data: [DONE]');
    expect(faux.state.callCount).toBe(1);
  });

  it('records durable usage for attributed Anthropic streams through pi-ai', async () => {
    for (const testCase of [
      {
        body: {
          model: 'claude-sonnet-4-5',
          stream: true,
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: '33333333-3333-4333-8333-333333333333',
              workspaceId: 'ws_00000000-0000-7d5b-8db6-f688b0c89ad5',
            },
          },
        },
        capabilityId: 'llm.chat_completions',
        operation: 'chat_completions',
        path: '/v1/chat/completions',
        workspaceId: 'ws_00000000-0000-7d5b-8db6-f688b0c89ad5',
      },
      {
        body: {
          model: 'claude-sonnet-4-5',
          input: 'Hello',
          stream: true,
          metadata: {
            openkit: {
              requestId: '44444444-4444-4444-8444-444444444444',
              workspaceId: 'ws_00000000-0000-7521-a0a0-01c9b4b6137f',
            },
          },
        },
        capabilityId: 'llm.responses',
        operation: 'responses',
        path: '/v1/responses',
        workspaceId: 'ws_00000000-0000-7521-a0a0-01c9b4b6137f',
      },
    ]) {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-stream-usage-'));
      const coreDb = openCoreDb(dataRoot);
      const faux = fauxProvider({
        provider: 'anthropic',
        models: [{ id: 'claude-sonnet-4-5' }],
        tokenSize: { min: 1000, max: 1000 },
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage('durable stream usage ok')]);

      try {
        applyMigrations(coreDb);
        const store = await createDemoStore({ dataRoot });
        const workspace = await store.createWorkspace('Gateway fixture');
        recordLocalGatewayAuthority(coreDb, workspace.id);

        const app = createApp({
          coreDb,
          dataRoot,
          store,
          ...createAnthropicProviderOptions(),
          llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
            piAiClient: new PiAiGatewayClient({ models }),
          }),
        });

        const res = await app.request(testCase.path, {
          method: 'POST',
          body: JSON.stringify({
            ...testCase.body,
            metadata: {
              openkit: { ...testCase.body.metadata.openkit, workspaceId: workspace.id },
            },
          }),
          headers: { 'content-type': 'application/json' },
        });

        expect(res.status).toBe(200);
        await expect(res.text()).resolves.toContain('data: [DONE]');

        const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
        try {
          expect(
            workspaceDb.sqlite
              .prepare('SELECT capability_id, operation, status FROM capability_calls')
              .get()
          ).toMatchObject({
            capability_id: testCase.capabilityId,
            operation: testCase.operation,
            status: 'succeeded',
          });
          const usageCount = workspaceDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM usage_records')
            .get() as { count: number };

          expect(usageCount.count).toBeGreaterThan(0);
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  });

  it('records partial durable usage for failed attributed Anthropic streams through pi-ai', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-stream-failed-usage-'));
    const coreDb = openCoreDb(dataRoot);
    const faux = fauxProvider({
      provider: 'anthropic',
      models: [{ id: 'claude-sonnet-4-5' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('partial usage before failure', {
        errorMessage: 'upstream failed token=tok_secret',
        stopReason: 'error',
      }),
    ]);

    try {
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Gateway fixture');
      recordLocalGatewayAuthority(coreDb, workspace.id);

      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createAnthropicProviderOptions(),
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          stream: true,
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: '55555555-5555-4555-8555-555555555555',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(200);
      const body = await res.text();

      expect(body).toContain('"usage":{"prompt_tokens"');
      expect(body).toContain('"code":"gateway_stream_failed"');
      expect(body).toContain('"stopReason":"error"');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain('tok_secret');

      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        expect(
          workspaceDb.sqlite
            .prepare('SELECT capability_id, operation, status, error_code FROM capability_calls')
            .get()
        ).toMatchObject({
          capability_id: 'llm.chat_completions',
          operation: 'chat_completions',
          status: 'failed',
          error_code: 'llm_gateway_stream_failed',
        });
        const usageCount = workspaceDb.sqlite
          .prepare('SELECT COUNT(*) AS count FROM usage_records')
          .get() as { count: number };

        expect(usageCount.count).toBeGreaterThan(0);
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('does not infer durable abort or timeout status from pi-ai provider messages', async () => {
    for (const testCase of [
      {
        code: 'gateway_request_cancelled',
        durableErrorCode: 'gateway_request_cancelled',
        message: 'client aborted token=tok_secret',
        requestId: '88888888-8888-4888-8888-888888888888',
        ledgerStatus: 'failed',
        stopReason: 'aborted' as const,
        workspaceId: 'ws_00000000-0000-7008-bcfa-f009836d7280',
      },
      {
        code: 'gateway_provider_unavailable',
        durableErrorCode: 'gateway_provider_unavailable',
        message: 'provider timeout token=tok_secret',
        requestId: '99999999-9999-4999-8999-999999999999',
        ledgerStatus: 'failed',
        stopReason: 'error' as const,
        workspaceId: 'ws_00000000-0000-7c64-bedb-4d8fe949a394',
      },
    ]) {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-stream-terminal-'));
      const coreDb = openCoreDb(dataRoot);
      const faux = fauxProvider({
        provider: 'anthropic',
        models: [{ id: 'claude-sonnet-4-5' }],
        tokenSize: { min: 1000, max: 1000 },
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage('partial usage before terminal stream failure', {
          errorMessage: testCase.message,
          stopReason: testCase.stopReason,
        }),
      ]);

      try {
        applyMigrations(coreDb);
        const store = await createDemoStore({ dataRoot });
        const workspace = await store.createWorkspace('Gateway fixture');
        recordLocalGatewayAuthority(coreDb, workspace.id);

        const app = createApp({
          coreDb,
          dataRoot,
          store,
          ...createAnthropicProviderOptions(),
          llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
            piAiClient: new PiAiGatewayClient({ models }),
          }),
        });

        const res = await app.request('/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'claude-sonnet-4-5',
            stream: true,
            messages: [{ role: 'user', content: 'Hello' }],
            metadata: {
              openkit: {
                requestId: testCase.requestId,
                workspaceId: workspace.id,
              },
            },
          }),
          headers: { 'content-type': 'application/json' },
        });

        expect(res.status).toBe(200);
        const body = await res.text();

        expect(body).toContain(`"code":"${testCase.code}"`);
        expect(body).toContain('data: [DONE]');
        expect(body).not.toContain('tok_secret');

        const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
        try {
          expect(
            workspaceDb.sqlite
              .prepare('SELECT capability_id, operation, status, error_code FROM capability_calls')
              .get()
          ).toMatchObject({
            capability_id: 'llm.chat_completions',
            operation: 'chat_completions',
            status: testCase.ledgerStatus,
            error_code: testCase.durableErrorCode,
          });
          const usageCount = workspaceDb.sqlite
            .prepare('SELECT COUNT(*) AS count FROM usage_records')
            .get() as { count: number };

          expect(usageCount.count).toBeGreaterThan(0);
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  });

  it('records only proof-backed provider terminal outcomes', async () => {
    for (const testCase of [
      {
        error: new DOMException('provider-originated abort', 'AbortError'),
        ledgerStatus: 'failed',
        ledgerCode: 'llm_gateway_failed',
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        responseStatus: 400,
        workspaceId: 'ws_00000000-0000-7dbd-a1e0-a5646c84023b',
      },
      {
        error: attachPiAiFailure(
          new OpenAICompatibleProviderError({
            message: 'provider gateway timeout',
            status: 504,
          })
        ) as OpenAICompatibleProviderError,
        ledgerStatus: 'failed',
        ledgerCode: 'gateway_logical_model_unavailable',
        requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        responseStatus: 503,
        workspaceId: 'ws_00000000-0000-7d22-9fa8-e3b7f1834fe8',
      },
    ]) {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-terminal-proof-'));
      const coreDb = openCoreDb(dataRoot);

      try {
        applyMigrations(coreDb);
        const store = await createDemoStore({ dataRoot });
        const workspace = await store.createWorkspace('Gateway fixture');
        recordLocalGatewayAuthority(coreDb, workspace.id);
        const app = createApp({
          coreDb,
          dataRoot,
          store,
          ...createOllamaProviderOptions(),
          llmGatewayDispatcher: {
            createChatCompletion: async () => {
              throw testCase.error;
            },
          } as unknown as LLMGatewayProviderDispatcher,
        });

        const res = await app.request('/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'openai/gpt-5.1',
            messages: [{ role: 'user', content: 'Hello' }],
            metadata: {
              openkit: {
                requestId: testCase.requestId,
                workspaceId: workspace.id,
              },
            },
          }),
          headers: { 'content-type': 'application/json' },
        });

        expect(res.status).toBe(testCase.responseStatus);
        const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
        try {
          expect(
            workspaceDb.sqlite.prepare('SELECT status, error_code FROM capability_calls').get()
          ).toMatchObject({
            status: testCase.ledgerStatus,
            error_code: testCase.ledgerCode,
          });
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  });

  it('records caller-attributed cancellation as aborted', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-cancelled-'));
    const coreDb = openCoreDb(dataRoot);
    const abortController = new AbortController();
    let markProviderStarted: (() => void) | undefined;
    const providerStarted = new Promise<void>((resolve) => {
      markProviderStarted = resolve;
    });

    try {
      applyMigrations(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspace = await store.createWorkspace('Gateway fixture');
      recordLocalGatewayAuthority(coreDb, workspace.id);
      const app = createApp({
        coreDb,
        dataRoot,
        store,
        ...createOllamaProviderOptions(),
        llmGatewayDispatcher: {
          createChatCompletion: async (_provider, _request, context = {}) => {
            const signal = (context as { readonly transport?: { readonly signal?: AbortSignal } })
              .transport?.signal;
            if (!signal) throw new Error('Expected request cancellation signal.');
            markProviderStarted?.();
            await new Promise<never>((_resolve, reject) => {
              const rejectWithReason = () => reject(signal.reason);
              if (signal.aborted) rejectWithReason();
              else signal.addEventListener('abort', rejectWithReason, { once: true });
            });
          },
        } as unknown as LLMGatewayProviderDispatcher,
      });

      const responsePromise = app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'openai/gpt-5.1',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              workspaceId: workspace.id,
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
        signal: abortController.signal,
      });

      await providerStarted;
      abortController.abort();
      const res = await responsePromise;

      expect(res.status).toBe(499);
      await expect(res.json()).resolves.toMatchObject({
        error: { code: 'gateway_request_cancelled' },
      });
      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        expect(
          workspaceDb.sqlite.prepare('SELECT status, error_code FROM capability_calls').get()
        ).toMatchObject({ status: 'aborted', error_code: 'llm_gateway_cancelled' });
      } finally {
        workspaceDb.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('resolves audited gateway credentials only after model authorization', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-vault-'));
    const coreDb = openCoreDb(dataRoot);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });
    const seenApiKeys: Array<string | null> = [];

    let owner: Awaited<ReturnType<typeof openTestServerWork>> | undefined;
    try {
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
      vaultUnlockState.backend().store({
        material: ['s', 'k-vault-gateway'].join(''),
        metadata: { ownerScope: 'server' },
        referenceId: 'vault_00000000-0000-74a5-95fb-e62d2749a997',
      });
      await createVaultReference(coreDb, {
        referenceId: 'vault_00000000-0000-74a5-95fb-e62d2749a997',
        ownerScope: 'server',
        displayName: 'Test key',
        secretKind: 'provider-api-key',
        backendKind: 'encrypted-file',
      });

      const profile = {
        defaultModel: 'gpt-5.1',
        displayName: 'Vault Backed Gateway',
        id: 'vault-backed',
        kind: 'direct' as const,
        models: ['gpt-5.1'],
        secretRef: 'vault://vault_00000000-0000-74a5-95fb-e62d2749a997',
        vendor: 'openai',
      };
      const resolve = vi.spyOn(vaultUnlockState.backend(), 'resolve');
      const providerRegistry = new ProviderRegistry([profile]);
      const gatewayConfig = logicalGatewayConfig(profile);
      owner = await openTestServerWork(coreDb, { gatewayConfig, providerRegistry });
      const app = createApp({
        coreDb,
        dataRoot,
        store: owner.store,
        gatewayConfig,
        openKitConfig: {},
        providerRegistry,
        llmPiAiClient: asPiAiGatewayClientDouble({
          createChatCompletion: async (provider, request, _onUsage, transport) => {
            if (!transport?.finalRequestAdmission)
              throw new Error('Server contact requires final transport admission.');
            await transport.finalRequestAdmission({
              payload: request,
              contextWindowTokens: 16_000,
              outputReserveTokens: 1_000,
            });
            seenApiKeys.push(provider.apiKey);

            return {
              id: 'chatcmpl_vault_gateway',
              object: 'chat.completion',
              created: 1,
              model: request.model,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'vault ok' },
                  finish_reason: 'stop',
                },
              ],
            };
          },
        }),
        vaultUnlockState,
      });
      const rejected = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'undeclared-model',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(rejected.status).toBe(400);
      await expect(rejected.json()).resolves.toMatchObject({
        error: { code: 'model_not_configured' },
      });
      expect(seenApiKeys).toEqual([]);
      expect(resolve).not.toHaveBeenCalled();
      expect(listVaultUseRecords(coreDb)).toEqual([]);

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-5.1',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status, await res.clone().text()).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ id: 'chatcmpl_vault_gateway' });
      expect(seenApiKeys).toEqual([['s', 'k-vault-gateway'].join('')]);
      const calls = await listServerCapabilityCalls(coreDb, owner?.products);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ capabilityId: 'llm.chat_completions', status: 'succeeded' });
      const uses = listVaultUseRecords(coreDb);
      // The Vault owner records every actual resolution, including current-authority rechecks.
      expect(resolve).toHaveBeenCalled();
      expect(uses).toHaveLength(resolve.mock.calls.length);
      for (const use of uses) {
        expect(use).toMatchObject({
          capabilityCallId: calls[0]!.id,
          outcome: 'succeeded',
          resolvingPath: 'provider',
          vaultReferenceId: 'vault_00000000-0000-74a5-95fb-e62d2749a997',
        });
      }
      expect(JSON.stringify(listVaultUseRecords(coreDb))).not.toContain(
        ['s', 'k-vault-gateway'].join('')
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('returns a fixed provider error while retaining locked-vault audit evidence', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-vault-locked-'));
    const coreDb = openCoreDb(dataRoot);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });

    let owner: Awaited<ReturnType<typeof openTestServerWork>> | undefined;
    try {
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      await createVaultReference(coreDb, {
        referenceId: 'vault_00000000-0000-79a9-ad82-3f4a5baeac82',
        ownerScope: 'server',
        displayName: 'Test key',
        secretKind: 'provider-api-key',
        backendKind: 'encrypted-file',
      });
      const profile = {
        defaultModel: 'gpt-5.1',
        displayName: 'Vault Locked Gateway',
        id: 'vault-locked',
        kind: 'direct' as const,
        models: ['gpt-5.1'],
        secretRef: 'vault://vault_00000000-0000-79a9-ad82-3f4a5baeac82',
        vendor: 'openai',
      };
      const providerRegistry = new ProviderRegistry([profile]);
      const gatewayConfig = logicalGatewayConfig(profile);
      owner = await openTestServerWork(coreDb, { gatewayConfig, providerRegistry });
      const app = createApp({
        coreDb,
        dataRoot,
        store: owner.store,
        gatewayConfig,
        openKitConfig: {},
        providerRegistry,
        llmPiAiClient: asPiAiGatewayClientDouble({
          createChatCompletion: async () => {
            throw new Error('provider should not be called while vault is locked');
          },
        }),
        vaultUnlockState,
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-5.1',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status, await res.clone().text()).toBe(503);
      await expect(res.json()).resolves.toMatchObject({
        error: {
          code: 'gateway_logical_model_unavailable',
          cause: 'provider_unavailable',
          message: 'Logical model is temporarily unavailable.',
          type: 'provider_error',
        },
      });
      const uses = listVaultUseRecords(coreDb);
      expect(uses).toHaveLength(1); // A pre-dispatch failure excludes this member without reached-attempt retries.
      expect(uses).toEqual(
        Array.from({ length: 1 }, () =>
          expect.objectContaining({
            failureCode: 'vault-locked',
            outcome: 'failed',
            resolvingPath: 'provider',
            vaultReferenceId: 'vault_00000000-0000-79a9-ad82-3f4a5baeac82',
          })
        )
      );
    } finally {
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('streams OpenAI-compatible chat completion chunks', async () => {
    const seenRequests: unknown[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
        );
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletionStream: async (_provider, request) => {
          seenRequests.push(request);

          return stream;
        },
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await expect(res.text()).resolves.toContain('data: [DONE]');
    expect(seenRequests).toEqual([
      expect.objectContaining({
        prompt_cache_key: expect.stringMatching(/^openkit:responses:request:/),
        stream: true,
      }),
    ]);
  });

  it.each([false, true])(
    'admits public native Codex Responses metadata without forwarding it to Provider options; stream=%s',
    async (stream) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-codex-responses-metadata-'));
      const coreDb = openCoreDb(dataRoot);
      const workspaceId = 'ws_00000000-0000-70a9-8c0d-fb925c73d5e5';
      const requestId = '55555555-5555-4555-8555-555555555555';
      const profile: ProviderProfile = {
        defaultModel: 'openai-codex/gpt-5.6-sol',
        displayName: 'OpenAI Codex',
        extensions: { openkit: { subscriptionAccount: { accountSlotId: 'team' } } },
        id: 'openai-codex',
        kind: 'oauth',
        models: ['openai-codex/gpt-5.6-sol'],
      };
      const faux = fauxProvider({
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        models: [{ id: 'gpt-5.6-sol', reasoning: true }],
        tokenSize: { min: 1000, max: 1000 },
      });
      const providerStream = vi.spyOn(faux.provider, 'stream');
      const models = createModels();
      models.setProvider(faux.provider);
      vi.spyOn(models, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
      faux.setResponses([fauxAssistantMessage('Codex metadata admitted')]);

      try {
        applyMigrations(coreDb);
        const fixtureWorkspaceDb = openWorkspaceDb(dataRoot, workspaceId);
        try {
          applyScopedMigrations(fixtureWorkspaceDb);
          await openTestNativeWorkspace(fixtureWorkspaceDb);
        } finally {
          fixtureWorkspaceDb.sqlite.close();
        }
        recordLocalGatewayAuthority(coreDb, workspaceId);
        const app = createDirectGatewayApp({
          coreDb,
          defaultProviderId: profile.id,
          dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
          getPairHandle: async () => ({
            credentials: {} as never,
            models,
            getCredentialVersion: async () => 'synthetic-team:1',
          }),
          profiles: [profile],
        });
        const res = await app.request('/v1/responses', {
          method: 'POST',
          body: JSON.stringify({
            input: 'Hello',
            metadata: { label: 'public-metadata-marker', openkit: { requestId, workspaceId } },
            model: profile.defaultModel,
            stream,
          }),
          headers: { 'content-type': 'application/json' },
        });
        const body = await res.text();

        expect(res.status, body).toBe(200);
        if (stream) {
          expect(res.headers.get('content-type')).toContain('text/event-stream');
          expect(body).toContain('response.completed');
          expect(body).toContain('Codex metadata admitted');
          expect(body).toContain('data: [DONE]');
        } else {
          expect(JSON.parse(body)).toMatchObject({
            model: profile.defaultModel,
            status: 'completed',
            output: [{ content: [{ text: 'Codex metadata admitted' }] }],
          });
        }
        expect(providerStream).toHaveBeenCalledTimes(1);
        expect(providerStream.mock.calls[0]?.[0]).toMatchObject({
          api: 'openai-codex-responses',
          id: 'gpt-5.6-sol',
        });
        const nativeOptions = providerStream.mock.calls[0]?.[2];
        expect(nativeOptions).toBeDefined();
        expect(nativeOptions).not.toHaveProperty('metadata');
        expect(JSON.stringify(nativeOptions)).not.toContain('public-metadata-marker');

        const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
        try {
          expect(
            workspaceDb.sqlite
              .prepare('SELECT capability_id, request_id, status FROM capability_calls')
              .all()
          ).toEqual([
            { capability_id: 'llm.responses', request_id: requestId, status: 'succeeded' },
          ]);
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );

  it('normalizes Codex HTTP 200 terminal error events before public SSE projection', async () => {
    const profile: ProviderProfile = {
      defaultModel: 'openai-codex/gpt-5.6-sol',
      displayName: 'OpenAI Codex',
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'team' } } },
      id: 'openai-codex',
      kind: 'oauth',
      models: ['openai-codex/gpt-5.6-sol'],
    };
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    vi.spyOn(models, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
    faux.setResponses([
      fauxAssistantMessage('Hi', {
        errorMessage: 'rate limit exceeded marker=codex-sse-secret',
        stopReason: 'error',
      }),
    ]);
    const getPairHandle = vi.fn(async () => ({
      credentials: {} as never,
      models,
      getCredentialVersion: async () => 'synthetic-team:1',
    }));
    const app = createDirectGatewayApp({
      defaultProviderId: profile.id,
      dispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient(),
      }),
      getPairHandle,
      profiles: [profile],
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai-codex/gpt-5.6-sol',
        input: 'Hello',
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain('response.output_text.delta');
    expect(body).toContain('"code":"gateway_provider_rate_limited"');
    expect(body).toContain('"message":"Provider rate limit exceeded."');
    expect(body).toContain('"stopReason":"error"');
    expect(body).toContain('data: [DONE]');
    expect(body).not.toContain('codex-sse-secret');
    expect(getPairHandle).toHaveBeenCalledWith({
      accountSlotId: 'team',
      subscriptionProviderId: 'openai-codex',
    });
  });

  it('normalizes chat stream read failures into terminal SSE errors', async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls === 0) {
          pulls += 1;
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
          );

          return;
        }

        if (pulls === 1) {
          pulls += 1;
          controller.error(new Error('upstream failed token=tok_secret'));
        }
      },
    });
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletionStream: async () => stream,
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain('data: {"choices":[{"delta":{"content":"Hi"}}]}');
    expect(body).toContain('"code":"gateway_stream_failed"');
    expect(body).toContain('"message":"Provider stream failed."');
    expect(body).toContain('"stopReason":"error"');
    expect(body).toContain('data: [DONE]');
    expect(body).not.toContain('tok_secret');
  });

  it('preserves known inner stream diagnostic codes on durable calls without changing the public SSE class', async () => {
    for (const testCase of [
      {
        code: 'provider_stream_truncated',
        durableErrorCode: 'provider_stream_truncated',
        workspaceId: 'ws_00000000-0000-78ed-aad6-edbc6caa9239',
      },
      {
        code: 'provider_stream_failed',
        durableErrorCode: 'provider_stream_failed',
        workspaceId: 'ws_00000000-0000-754e-8727-581fcd9a20bf',
      },
      {
        code: 'provider_transport_failure',
        durableErrorCode: 'llm_gateway_stream_failed',
        workspaceId: 'ws_00000000-0000-7df1-af53-7120f1f78f20',
      },
    ]) {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-llm-gateway-inner-stream-'));
      const coreDb = openCoreDb(dataRoot);
      let outputSent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!outputSent) {
            outputSent = true;
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
            );
            return;
          }
          controller.error(
            Object.assign(new Error('Provider stream failed. token=tok_secret'), {
              code: testCase.code,
            })
          );
        },
      });

      try {
        applyMigrations(coreDb);
        const store = await createDemoStore({ dataRoot });
        const workspace = await store.createWorkspace('Gateway fixture');
        recordLocalGatewayAuthority(coreDb, workspace.id);

        const app = createApp({
          coreDb,
          dataRoot,
          store,
          ...createOllamaProviderOptions(),
          llmPiAiClient: asPiAiGatewayClientDouble({
            createChatCompletionStream: async () => stream,
          }),
        });

        const res = await app.request('/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'openai/gpt-5.1',
            stream: true,
            messages: [{ role: 'user', content: 'Hello' }],
            metadata: {
              openkit: {
                requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                workspaceId: workspace.id,
              },
            },
          }),
          headers: { 'content-type': 'application/json' },
        });

        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain('"code":"gateway_stream_failed"');
        expect(body).toContain('"message":"Provider stream failed."');
        expect(body).toContain('"stopReason":"error"');
        expect(body).toContain('data: [DONE]');
        expect(body).not.toContain(testCase.code);
        expect(body).not.toContain('tok_secret');

        const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
        try {
          expect(
            workspaceDb.sqlite.prepare('SELECT status, error_code FROM capability_calls').get()
          ).toMatchObject({
            status: 'failed',
            error_code: testCase.durableErrorCode,
          });
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  });

  it('classifies chat stream provider failures into terminal SSE errors', async () => {
    for (const testCase of [
      {
        message: 'unauthorized invalid api key token=tok_secret',
        code: 'gateway_provider_authentication_failed',
        publicMessage: 'Provider authentication failed.',
      },
      {
        message: 'rate limit exceeded token=tok_secret',
        code: 'gateway_provider_rate_limited',
        publicMessage: 'Provider rate limit exceeded.',
      },
      {
        message: 'Your input exceeds the context window of this model token=tok_secret',
        code: 'gateway_context_overflow',
        publicMessage:
          'Provider context limit exceeded. Reduce input or retrieve a smaller excerpt.',
      },
      {
        message: 'invalid_request_error: invalid request payload token=tok_secret',
        code: 'gateway_provider_request_invalid',
        publicMessage: 'Provider rejected the request.',
      },
      {
        message: 'provider unavailable timeout token=tok_secret',
        code: 'gateway_provider_unavailable',
        publicMessage: 'Provider is unavailable.',
      },
    ]) {
      let outputSent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!outputSent) {
            outputSent = true;
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
            );
            return;
          }
          controller.error(attachPiAiFailure(new Error(testCase.message)));
        },
      });
      const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeWorkspaceProductReadHandles(storeRoot);
        rmSync(storeRoot, { recursive: true, force: true });
      });
      const fixtureStore = createTestStore({ dataRoot: storeRoot });
      const app = createApp({
        ...createOllamaProviderOptions(),
        llmPiAiClient: asPiAiGatewayClientDouble({
          createChatCompletionStream: async () => stream,
        }),
        store: fixtureStore,
      });

      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'openai/gpt-5.1',
          stream: true,
          messages: [{ role: 'user', content: 'Hello' }],
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(200);
      const body = await res.text();

      expect(body).toContain(`"code":"${testCase.code}"`);
      expect(body).toContain(`"message":"${testCase.publicMessage}"`);
      expect(body).toContain('"stopReason":"error"');
      expect(body).toContain('data: [DONE]');
      expect(body).not.toContain('tok_secret');
    }
  });

  it('classifies unsupported-feature stream failures as invalid request', async () => {
    let outputSent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!outputSent) {
          outputSent = true;
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n')
          );
          return;
        }
        controller.error(new GatewayUnsupportedFeatureError('pi-ai Responses reasoning stream'));
      },
    });
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletionStream: async () => stream,
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('"code":"gateway_provider_request_invalid"');
    expect(body).toContain('"message":"Provider rejected the request."');
    expect(body).not.toContain('reasoning stream');
    expect(body).not.toContain('unsupported_gateway_feature');
  });

  it('routes non-streaming Responses requests through native OpenAI responses support', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOpenAIProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createResponses: async (_provider, request) => ({
          id: 'resp_gateway',
          object: 'response',
          status: 'completed',
          model: request.model,
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Responses gateway' }],
            },
          ],
        }),
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.1',
        input: 'Hello',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      id: 'resp_gateway',
      model: 'gpt-5.1',
      output: [{ content: [{ text: 'Responses gateway' }] }],
    });
  });

  it('maps Responses requests directly to stock Context on chat-native providers', async () => {
    const faux = fauxProvider({
      provider: 'openrouter',
      api: 'openai-completions',
      models: [{ id: 'openai/gpt-5.1' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (context) => {
        expect(context.messages).toMatchObject([
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        ]);
        return fauxAssistantMessage('Direct response');
      },
    ]);
    const piAiClient = new PiAiGatewayClient({ models });
    const call = vi.spyOn(piAiClient, 'createResponses');
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: piAiClient,
      store: fixtureStore,
    });
    const response = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        instructions: 'Be brief.',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
      }),
      headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      object: 'response',
      output: [{ content: [{ text: 'Direct response' }] }],
    });
    expect(call.mock.calls[0]?.[1]).toMatchObject({
      instructions: 'Be brief.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }],
    });
    expect(call.mock.calls[0]?.[1].prompt_cache_key).toMatch(/^openkit:responses:request:/);
    expect(faux.state.callCount).toBe(1);
  });

  it('returns unsupported feature errors when Responses built-in tools target chat-only providers', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: new PiAiGatewayClient(),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        input: 'Hello',
        tools: [{ type: 'web_search_preview' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: {
        code: 'unsupported_gateway_feature',
      },
    });
  });

  it('injects the exact Codex pair Models before direct Responses dispatch', async () => {
    const profile: ProviderProfile = {
      defaultModel: 'openai-codex/gpt-5.6-sol',
      displayName: 'OpenAI Codex',
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'team' } } },
      id: 'openai-codex',
      kind: 'oauth',
      models: ['openai-codex/gpt-5.6-sol'],
    };
    const models = createModels();
    vi.spyOn(models, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
    const getPairHandle = vi.fn(async () => ({
      credentials: {} as never,
      models,
      getCredentialVersion: async () => 'synthetic-team:1',
    }));
    const createResponses = vi.fn(
      async (
        _provider: unknown,
        request: { readonly model: string },
        _context?: { readonly models?: unknown }
      ) => {
        return {
          id: 'resp_codex',
          object: 'response' as const,
          status: 'completed' as const,
          model: request.model,
          output: [
            {
              type: 'message' as const,
              role: 'assistant' as const,
              content: [{ type: 'output_text' as const, text: 'Codex response' }],
            },
          ],
        };
      }
    );
    const app = createDirectGatewayApp({
      defaultProviderId: profile.id,
      dispatcher: {
        createResponses,
      } as unknown as LLMGatewayProviderDispatcher,
      getPairHandle,
      profiles: [profile],
    });

    const rejected = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ input: 'Hello', model: 'openai-codex/not-configured' }),
      headers: { 'content-type': 'application/json' },
    });

    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({
      error: { code: 'model_not_configured' },
    });
    expect(getPairHandle).not.toHaveBeenCalled();
    expect(models.checkAuth).not.toHaveBeenCalled();
    expect(createResponses).not.toHaveBeenCalled();

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai-codex/gpt-5.6-sol',
        input: 'Hello',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status, await res.clone().text()).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      id: 'resp_codex',
      output: [{ content: [{ text: 'Codex response' }] }],
    });
    expect(getPairHandle).toHaveBeenCalledWith({
      accountSlotId: 'team',
      subscriptionProviderId: 'openai-codex',
    });
    expect(models.checkAuth).toHaveBeenCalledWith('openai-codex');
    expect(createResponses).toHaveBeenCalledOnce();
    expect(createResponses.mock.calls[0]?.[2]?.models).toBe(models);
  });

  it('injects exact xAI pair Models without changing native Chat capability', async () => {
    const profile: ProviderProfile = {
      defaultModel: 'grok-4.3',
      displayName: 'xAI Subscription',
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'work' } } },
      id: 'xai-work',
      kind: 'oauth',
      models: ['grok-4.3'],
      vendor: 'xai',
    };
    const models = createModels();
    vi.spyOn(models, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
    const getPairHandle = vi.fn(async () => ({ credentials: {} as never, models }));
    const createChatCompletion = vi.fn(
      async (
        _provider: unknown,
        request: { readonly model: string },
        _context?: { readonly models?: unknown }
      ) => {
        return {
          choices: [
            {
              finish_reason: 'stop',
              index: 0,
              message: { content: 'xAI native chat', role: 'assistant' as const },
            },
          ],
          created: 1,
          id: 'chat_xai',
          model: request.model,
          object: 'chat.completion' as const,
        };
      }
    );
    const app = createDirectGatewayApp({
      defaultProviderId: profile.id,
      dispatcher: {
        createChatCompletion,
      } as unknown as LLMGatewayProviderDispatcher,
      getPairHandle,
      profiles: [profile],
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'grok-4.3',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status, await res.clone().text()).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      object: 'chat.completion',
      choices: [{ message: { content: 'xAI native chat' } }],
    });
    expect(getPairHandle).toHaveBeenCalledWith({
      accountSlotId: 'work',
      subscriptionProviderId: 'xai',
    });
    expect(models.checkAuth).toHaveBeenCalledWith('xai');
    expect(createChatCompletion).toHaveBeenCalledOnce();
    expect(createChatCompletion.mock.calls[0]?.[2]?.models).toBe(models);
  });

  it('hashes explicit prompt cache hints for native Responses providers', async () => {
    const seenRequests: unknown[] = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOpenAIProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createResponses: async (_provider, request) => {
          seenRequests.push(request);
          return {
            id: 'resp_gateway',
            object: 'response',
            status: 'completed',
            model: request.model,
            output: [],
          };
        },
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.1',
        input: 'Hello',
        prompt_cache_key: 'client-key',
        prompt_cache_retention: 'in-memory',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(seenRequests).toEqual([
      expect.objectContaining({
        prompt_cache_key: expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
        prompt_cache_retention: 'in-memory',
      }),
    ]);
    expect(JSON.stringify(seenRequests)).not.toContain('client-key');
  });

  it('hashes explicit prompt cache hints for native Chat Completions providers', async () => {
    const seenRequests: unknown[] = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, request) => {
          seenRequests.push(request);

          return {
            id: 'chatcmpl_gateway',
            object: 'chat.completion',
            created: 1,
            model: request.model,
            choices: [],
          };
        },
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai/gpt-5.1',
        messages: [{ role: 'user', content: 'Hello' }],
        prompt_cache_key: 'chat-client-key',
        prompt_cache_retention: 'in-memory',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);
    expect(seenRequests).toEqual([
      expect.objectContaining({
        prompt_cache_key: expect.stringMatching(/^openkit:responses:[a-f0-9]{32}$/),
        prompt_cache_retention: 'in-memory',
      }),
    ]);
    expect(JSON.stringify(seenRequests)).not.toContain('chat-client-key');
  });

  it('derives prompt cache keys from OpenKit metadata for Chat Completions requests', async () => {
    const seenRequests: Array<{ prompt_cache_key?: unknown }> = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOllamaProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, request) => {
          seenRequests.push(request);

          return {
            id: 'chatcmpl_gateway',
            object: 'chat.completion',
            created: 1,
            model: request.model,
            choices: [],
          };
        },
      }),
      store: fixtureStore,
    });

    for (let index = 0; index < 2; index += 1) {
      const res = await app.request('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'openai/gpt-5.1',
          messages: [{ role: 'user', content: 'Hello' }],
          metadata: {
            openkit: {
              sessionId: 'session_demo',
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(200);
    }

    expect(seenRequests[0]?.prompt_cache_key).toMatch(/^openkit:responses:[a-f0-9]{32}$/);
    expect(seenRequests[0]?.prompt_cache_key).toBe(seenRequests[1]?.prompt_cache_key);
  });

  it('derives prompt cache keys from OpenKit metadata for Responses requests', async () => {
    const seenRequests: Array<{ prompt_cache_key?: unknown }> = [];
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOpenAIProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createResponses: async (_provider, request) => {
          seenRequests.push(request);
          return {
            id: 'resp_gateway',
            object: 'response',
            status: 'completed',
            model: request.model,
            output: [],
          };
        },
      }),
      store: fixtureStore,
    });

    for (let index = 0; index < 2; index += 1) {
      const res = await app.request('/v1/responses', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gpt-5.1',
          input: 'Hello',
          metadata: {
            openkit: {
              threadId: 'th_00000000-0000-7000-8000-000000000001',
            },
          },
        }),
        headers: { 'content-type': 'application/json' },
      });

      expect(res.status).toBe(200);
    }

    expect(seenRequests[0]?.prompt_cache_key).toMatch(/^openkit:responses:[a-f0-9]{32}$/);
    expect(seenRequests[0]?.prompt_cache_key).toBe(seenRequests[1]?.prompt_cache_key);
  });

  it('reports provider cache read and write quantities without a derived hit rate', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...createOpenAIProviderOptions(),
      llmPiAiClient: asPiAiGatewayClientDouble({
        createResponses: async (_provider, request, onUsage) => {
          const usage = {
            cacheRead: 60,
            cacheWrite: 20,
            input_tokens: 100,
            output_tokens: 25,
            total_tokens: 125,
          };
          await onUsage?.(usage);

          return {
            id: 'resp_gateway',
            object: 'response',
            status: 'completed',
            model: request.model,
            output: [],
            usage,
          };
        },
      }),
      store: fixtureStore,
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-5.1',
        input: 'Hello',
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status).toBe(200);

    const diagnostics = await app.request(...operationRequest('diagnostics.app', {}));

    expect(diagnostics.status).toBe(200);
    const diagnosticsBody = (await diagnostics.json()) as {
      gateway: { usage: { summaries: unknown[] } };
    };
    expect(diagnosticsBody.gateway.usage.summaries).toEqual([
      {
        cacheReadTokens: 60,
        cacheWriteTokens: 20,
        completionTokens: 25,
        endpoint: 'responses',
        inputTokens: 100,
        lastObservedAt: expect.any(String),
        model: 'gpt-5.1',
        providerId: 'openai',
        requestCount: 1,
        totalTokens: 125,
      },
    ]);
  });

  it('maps unavailable subscription pairs before upstream or SSE startup', async () => {
    const profile: ProviderProfile = {
      defaultModel: 'grok-4.3',
      displayName: 'xAI Subscription',
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'unavailable' } } },
      id: 'xai-unavailable',
      kind: 'oauth',
      models: ['grok-4.3'],
      vendor: 'xai',
    };
    const getPairHandle = vi.fn(async () => {
      throw new ProviderSubscriptionAccountError(
        'provider_subscription_vault_unavailable',
        'vault detail token=pair-secret'
      );
    });
    const createResponses = vi.fn();
    const createResponsesStream = vi.fn(async () => new Response('data: [DONE]\n\n').body!);
    const app = createDirectGatewayApp({
      defaultProviderId: profile.id,
      dispatcher: {
        createResponses,
        createResponsesStream,
      } as unknown as LLMGatewayProviderDispatcher,
      getPairHandle,
      profiles: [profile],
    });

    const res = await app.request('/v1/responses', {
      method: 'POST',
      body: JSON.stringify({
        model: 'grok-4.3',
        input: 'Hello',
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status, await res.clone().text()).toBe(503);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-type')).not.toContain('text/event-stream');
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'gateway_logical_model_unavailable',
        cause: 'provider_unavailable',
        message: 'Logical model is temporarily unavailable.',
        type: 'provider_error',
      },
    });
    expect(getPairHandle).toHaveBeenCalledWith({
      accountSlotId: 'unavailable',
      subscriptionProviderId: 'xai',
    });
    expect(createResponses).not.toHaveBeenCalled();
    expect(createResponsesStream).not.toHaveBeenCalled();
  });

  it('maps missing subscription credentials before upstream or SSE startup', async () => {
    const profile: ProviderProfile = {
      defaultModel: 'openai-codex/gpt-5.6-sol',
      displayName: 'OpenAI Codex',
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'logged-out' } } },
      id: 'openai-codex',
      kind: 'oauth',
      models: ['openai-codex/gpt-5.6-sol'],
    };
    const models = createModels();
    vi.spyOn(models, 'checkAuth').mockResolvedValue(undefined);
    const getPairHandle = vi.fn(async () => ({ credentials: {} as never, models }));
    const createChatCompletion = vi.fn();
    const createChatCompletionStream = vi.fn(async () => new Response('data: [DONE]\n\n').body!);
    const app = createDirectGatewayApp({
      defaultProviderId: profile.id,
      dispatcher: {
        createChatCompletion,
        createChatCompletionStream,
      } as unknown as LLMGatewayProviderDispatcher,
      getPairHandle,
      profiles: [profile],
    });

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'openai-codex/gpt-5.6-sol',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
      }),
      headers: { 'content-type': 'application/json' },
    });

    expect(res.status, await res.clone().text()).toBe(503);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-type')).not.toContain('text/event-stream');
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'gateway_logical_model_unavailable',
        cause: 'auth_rejected',
        message: 'Logical model is temporarily unavailable.',
        type: 'provider_error',
      },
    });
    expect(getPairHandle).toHaveBeenCalledWith({
      accountSlotId: 'logged-out',
      subscriptionProviderId: 'openai-codex',
    });
    expect(models.checkAuth).toHaveBeenCalledWith('openai-codex');
    expect(createChatCompletion).not.toHaveBeenCalled();
    expect(createChatCompletionStream).not.toHaveBeenCalled();
  });
});

/** Round 2 wire oracle: only an exhausted attempt contributes a public closed kind. */
const publicCauseCases = [
  { name: 'retryable rate final', kind: 'rate_limited', text: 'rate limit exceeded', attempts: 4 },
  {
    name: 'retryable unavailable final',
    kind: 'provider_unavailable',
    text: '503 Service Unavailable',
    attempts: 4,
  },
  {
    name: 'auth final',
    kind: 'auth_rejected',
    text: 'invalid_api_key',
    attempts: 1,
  },
  {
    name: 'quota final',
    kind: 'quota_exhausted',
    text: 'usage_limit_reached: Usage limit reached',
    attempts: 1,
  },
  { name: 'no available member', kind: undefined, text: '', attempts: 0 },
  {
    name: 'failover disabled auth',
    kind: 'auth_rejected',
    text: 'invalid_api_key',
    attempts: 1,
    disabled: true,
  },
  {
    name: 'failover disabled rate',
    kind: 'rate_limited',
    text: 'rate limit exceeded',
    attempts: 4,
    disabled: true,
  },
  {
    name: 'request-terminal context',
    kind: 'context_overflow',
    text: 'Your input exceeds the context window of this model',
    attempts: 1,
  },
] as const;

describe('Round 2 public exhaustion cause', () => {
  for (const endpoint of ['responses', 'chat/completions'] as const) {
    for (const stream of [false, true]) {
      it.each(publicCauseCases)(`${endpoint} stream=${stream}: $name`, async (scenario) => {
        vi.useFakeTimers();
        try {
          const disabled = 'disabled' in scenario;
          const terminal = scenario.kind === 'context_overflow';
          const selected = scenario.kind !== undefined;
          const primary = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-5.1' }] });
          const backup = fauxProvider({
            provider: 'anthropic',
            models: [{ id: 'claude-sonnet-4-5' }],
          });
          const models = createModels();
          models.setProvider(primary.provider);
          models.setProvider(backup.provider);
          const primaryText =
            disabled || terminal
              ? scenario.text
              : scenario.kind === 'auth_rejected'
                ? 'usage_limit_reached: Usage limit reached'
                : 'invalid_api_key';
          primary.setResponses(
            Array.from({ length: 4 }, () =>
              Object.assign(
                fauxAssistantMessage([], {
                  stopReason: 'error',
                  errorMessage: `${primaryText} marker=private-primary-secret`,
                }),
                disabled && scenario.kind === 'rate_limited' ? { code: 'rate_limit_exceeded' } : {}
              )
            )
          );
          backup.setResponses(
            Array.from({ length: 4 }, () =>
              Object.assign(
                fauxAssistantMessage([], {
                  stopReason: 'error',
                  errorMessage: `${scenario.text} marker=private-backup-secret`,
                }),
                // Retained Provider status/code is evidence; human-readable status/limit wording alone is not.
                scenario.kind === 'provider_unavailable'
                  ? { status: 503 }
                  : scenario.kind === 'rate_limited'
                    ? { code: 'rate_limit_exceeded' }
                    : {}
              )
            )
          );
          const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
          onTestFinished(async () => {
            await shutdownControlStoreWorkerClient();
            closeWorkspaceProductReadHandles(storeRoot);
            rmSync(storeRoot, { recursive: true, force: true });
          });
          const fixtureStore = createTestStore({ dataRoot: storeRoot });
          const app = createApp({
            gatewayConfig: {
              schemaVersion: 1,
              enabled: true,
              defaultLogicalModelId: 'reasoning',
              logicalModels: [
                {
                  id: 'reasoning',
                  displayName: 'Reasoning',
                  routing: { autoFailover: !disabled },
                  contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
                  routes: [
                    {
                      id: 'primary',
                      providerProfileId: selected ? 'private-primary' : 'missing-primary',
                      providerModel: 'gpt-5.1',
                    },
                    {
                      id: 'backup',
                      providerProfileId: selected ? 'private-backup' : 'missing-backup',
                      providerModel: 'claude-sonnet-4-5',
                    },
                  ],
                },
              ],
            },
            openKitConfig: {},
            providerRegistry: new ProviderRegistry([
              {
                id: 'private-primary',
                displayName: 'Private primary',
                kind: 'local',
                vendor: 'openai',
                models: ['gpt-5.1'],
              },
              {
                id: 'private-backup',
                displayName: 'Private backup',
                kind: 'local',
                vendor: 'anthropic',
                models: ['claude-sonnet-4-5'],
              },
            ]),
            llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
              piAiClient: new PiAiGatewayClient({ models }),
            }),
            store: fixtureStore,
          });
          const pending = app.request(`/v1/${endpoint}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'reasoning',
              stream,
              ...(endpoint === 'responses'
                ? { input: 'Hello' }
                : { messages: [{ role: 'user', content: 'Hello' }] }),
            }),
          });
          await vi.runAllTimersAsync();
          const response = await pending;
          expect(response.headers.get('content-type')).toContain('application/json');
          const body = await response.json();
          if (disabled || terminal) {
            expect(response.status).toBe(
              terminal ? 400 : scenario.kind === 'rate_limited' ? 429 : 401
            );
            expect(body).toEqual({
              error: {
                type: 'provider_error',
                code: terminal
                  ? 'gateway_context_overflow'
                  : scenario.kind === 'rate_limited'
                    ? 'gateway_provider_rate_limited'
                    : 'gateway_provider_authentication_failed',
                message: terminal
                  ? 'Provider context limit exceeded. Reduce input or retrieve a smaller excerpt.'
                  : scenario.kind === 'rate_limited'
                    ? 'Provider rate limit exceeded.'
                    : 'Provider authentication failed.',
              },
            });
          } else {
            expect(response.status).toBe(503);
            expect(body).toEqual({
              error: {
                code: 'gateway_logical_model_unavailable',
                type: 'provider_error',
                message: 'Logical model is temporarily unavailable.',
                ...(selected ? { cause: scenario.kind } : {}),
              },
            });
          }
          expect(primary.state.callCount).toBe(
            selected ? (disabled || terminal ? scenario.attempts : 1) : 0
          );
          expect(backup.state.callCount).toBe(
            selected && !disabled && !terminal ? scenario.attempts : 0
          );
        } finally {
          vi.useRealTimers();
        }
      });
    }
  }
});

describe('API key member availability', () => {
  it.each([
    'unset-env',
    'absent-vault',
    'revoked-vault',
    'active-vault',
    'set-env',
    'injected',
    'no-ref',
    'keyless',
    'subscription',
  ] as const)('projects %s without resolving Vault material or recording use', async (kind) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'gateway-key-availability-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    const vaultUnlockState = createVaultUnlockState({
      backendKind: 'encrypted-file',
      storeDir: join(dataRoot, 'server', 'vault'),
    });
    const referenceId = testEntityId('vault', 'availability_key');
    if (kind === 'active-vault' || kind === 'revoked-vault') {
      await createVaultReference(coreDb, {
        referenceId,
        ownerScope: 'server',
        displayName: 'Test key',
        secretKind: 'provider-api-key',
        backendKind: 'encrypted-file',
      });
      if (kind === 'revoked-vault') await revokeVaultReference(coreDb, { referenceId });
    }
    // The Vault stays locked: configuration presence must not read its material.
    const backend = vi.spyOn(vaultUnlockState, 'backend');
    const envName = 'OPENKIT_GATEWAY_KEY_AVAIL_TEST';
    const previous = process.env[envName];
    delete process.env[envName];
    if (kind === 'set-env') process.env[envName] = 'synthetic-env-key';
    const profile: ProviderProfile & { defaultModel: string } = {
      id: 'key-profile',
      displayName: 'Key profile',
      vendor: 'openai',
      kind: 'direct',
      models: ['gpt-5.1'],
      defaultModel: 'gpt-5.1',
      ...(kind === 'no-ref' || kind === 'keyless' || kind === 'subscription'
        ? {}
        : { secretRef: kind.includes('vault') ? `vault://${referenceId}` : `env:${envName}` }),
      ...(kind === 'keyless' ? { kind: 'local' as const } : {}),
      ...(kind === 'subscription'
        ? {
            kind: 'oauth' as const,
            vendor: 'openai-codex',
            extensions: { openkit: { subscriptionAccount: { accountSlotId: 'absent' } } },
          }
        : {}),
    };
    const providerOptions = createProviderOptions(profile);
    const app = createApp({
      ...providerOptions,
      coreDb,
      dataRoot,
      vaultUnlockState,
      ...(kind === 'injected'
        ? { providerCredentialResolver: () => 'synthetic-injected-key' }
        : {}),
    });
    const missing = ['unset-env', 'absent-vault', 'revoked-vault', 'no-ref'].includes(kind);
    const unavailableReason = missing
      ? 'provider_api_key_missing'
      : kind === 'subscription'
        ? 'subscription_vault_unavailable'
        : null;
    try {
      const auditBefore = coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_events').get();
      const response = await app.request(...operationRequest('diagnostics.app', {}));
      expect(response.status).toBe(200);
      const diagnostics = await response.json();
      expect(diagnostics.gateway.models[0].routes[0]).toMatchObject({
        available: unavailableReason === null,
        unavailableReason,
      });
      const models = await (await app.request('/v1/models')).json();
      expect(models.data).toHaveLength(unavailableReason === null ? 1 : 0);
      if (kind !== 'subscription') expect(backend).not.toHaveBeenCalled();
      expect(listVaultUseRecords(coreDb)).toEqual([]);
      expect(coreDb.sqlite.prepare('SELECT COUNT(*) AS count FROM audit_events').get()).toEqual(
        auditBefore
      );
    } finally {
      backend.mockRestore();
      if (previous === undefined) delete process.env[envName];
      else process.env[envName] = previous;
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
    }
  });

  it('hides missing-key-only supply and refuses a request before the Provider callback', async () => {
    const options = createOpenAIProviderOptions();
    const synthetic = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-5.1' }] });
    const models = createModels();
    models.setProvider(synthetic.provider);
    const storeRoot = mkdtempSync(join(tmpdir(), 'llm-gateway-store-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeWorkspaceProductReadHandles(storeRoot);
      rmSync(storeRoot, { recursive: true, force: true });
    });
    const fixtureStore = createTestStore({ dataRoot: storeRoot });
    const app = createApp({
      ...options,
      providerRegistry: new ProviderRegistry(
        options.providerRegistry
          .list()
          .map((p) => ({ ...p, secretRef: 'vault://vault_00000000-0000-73a7-8709-04172ea26d0d' }))
      ),
      providerCredentialResolver: () => null,
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      }),
      store: fixtureStore,
    });
    expect(await (await app.request('/v1/models')).json()).toMatchObject({ data: [] });
    const response = await app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.1', input: 'Hello' }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: 'gateway_logical_model_unavailable' },
    });
    expect(synthetic.state.callCount).toBe(0);
  });
});

it('the API-key path restores the same member on next resolve without reload', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'gateway-key-activation-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const { token: operator } = await createTestOperationsAdministrator(coreDb);
  ensureLocalUser(coreDb);
  const vaultUnlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'server', 'vault'),
  });
  const profile = {
    ...createOpenAIProviderOptions().providerRegistry.list()[0]!,
    secretRef: 'vault://vault_00000000-0000-70e0-9db7-7919c87f7a5c',
    id: 'activation-profile',
  } as ProviderProfile & { defaultModel: string };
  mkdirSync(join(dataRoot, 'config', 'providers'), { recursive: true });
  writeFileSync(
    join(dataRoot, 'config', 'providers', 'openai.provider.jsonc'),
    JSON.stringify({ ...profile, schemaVersion: 1 })
  );
  const options = createProviderOptions(profile);
  const manager = createRuntimeConfigManager({
    dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...options,
      dataRoot,
      agentManifests: [],
    }),
  });
  const app = createApp({
    ...options,
    coreDb,
    dataRoot,
    vaultUnlockState,
    runtimeConfigManager: manager,
  });
  const reload = vi.spyOn(manager, 'reload');
  try {
    expect((await (await app.request('/v1/models')).json()).data).toEqual([]);
    vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 7) });
    const response = await app.request(
      ...operationRequest(
        'vault.provider-api-key-set',
        { providerId: 'activation-profile' },
        {
          method: 'PUT',
          headers: { authorization: `Bearer ${operator.secret}` },
          body: JSON.stringify({ apiKey: 'synthetic-activation-key' }),
        }
      )
    );
    expect(response.status, await response.text()).toBe(200);
    vaultUnlockState.lock();
    const useBefore = listVaultUseRecords(coreDb);
    expect((await (await app.request('/v1/models')).json()).data).toHaveLength(1);
    const diagnostics = await (
      await app.request(...operationRequest('diagnostics.app', {}))
    ).json();
    expect(diagnostics.gateway.models[0].routes[0]).toMatchObject({
      id: 'primary',
      available: true,
      unavailableReason: null,
    });
    expect(listVaultUseRecords(coreDb)).toEqual(useBefore);
    expect(reload).not.toHaveBeenCalled();
  } finally {
    reload.mockRestore();
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
  }
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
