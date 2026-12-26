// Gateway route layers §4 unit 6. Chat and Responses Policy decisions record the selected
// Profile or null when no member is eligible.
import { randomUUID } from 'node:crypto';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { listServerPermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { gateway, leaf, model, profile, supply } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { GATEWAY_PRECOMMIT_DEADLINE_MS, GatewayAttemptFailure } from './gateway-execution.js';
import { registerLlmGatewayRoutes } from './gateway-routes.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

for (const endpoint of ['chat/completions', 'responses'] as const) {
  it.each([true, false])(
    `${endpoint} Policy names the selected Profile or null when none is eligible (ready=%s)`,
    async (ready) => {
      const userId = allocateEntityId('usr');
      const fixture = await createWorkspaceFixture([userId]);
      onTestFinished(fixture.close);
      const models = createModels();
      const remote = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-5.1' }] });
      remote.setResponses([fauxAssistantMessage('served')]);
      models.setProvider(remote.provider);
      const providerRegistry = new ProviderRegistry(
        ready
          ? [
              {
                id: 'selected',
                displayName: 'Selected',
                kind: 'local',
                vendor: 'openai',
                models: ['gpt-5.1'],
                modelMetadata: {
                  'gpt-5.1': {
                    limit: { context: 128_000, output: 4096 },
                    modalities: { input: ['text'], output: ['text'] },
                  },
                },
              },
            ]
          : []
      );
      const config = gateway(model('work', [leaf('absent'), leaf('selected', 'next', 'gpt-5.1')]));
      const snapshot = {
        gatewayConfig: config,
        providerRegistry,
        openKitConfig: { schemaVersion: 1 },
      } as unknown as RuntimeConfigSnapshot;
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
      registerLlmGatewayRoutes({
        app,
        coreDb: { dataRoot: fixture.dataRoot },
        isOn: async () => true,
        runtimeConfig: () => snapshot,
        resolveGatewayProvider: (id, nativeModel, _ctx, registry) => {
          const profile = registry.get(id);
          if (!profile) throw new Error(`Missing profile ${id}`);
          return resolveProviderProfileToLLMConfig(profile, () => null, nativeModel);
        },
        llmGatewayDispatcher: new LLMGatewayProviderDispatcher({
          piAiClient: new PiAiGatewayClient({ models }),
        }),
      });
      const response = await app.request(`/v1/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'work',
          metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
          ...(endpoint === 'responses'
            ? { input: 'Hello' }
            : { messages: [{ role: 'user', content: 'Hello' }] }),
        }),
      });
      expect(response.status).toBe(ready ? 200 : 503);
      if (ready) expect(remote.state.callCount).toBeGreaterThan(0);
      else expect(remote.state.callCount).toBe(0);
      const action =
        endpoint === 'responses' ? 'llm.gateway.responses' : 'llm.gateway.chat_completions';
      const decisions = await listServerPermissionDecisionsOffMain(fixture.dataRoot, CORE_CALLER);
      const providers = decisions
        .filter((d) => d.action === action)
        .map((d) => (d.resourceSummary as { providerId: string | null }).providerId);
      expect(new Set(providers)).toEqual(new Set([ready ? 'selected' : null]));
    }
  );
}

for (const endpoint of ['chat/completions', 'responses'] as const) {
  it(`${endpoint} Policy records the warm Thread Provider rather than the cold preview guess`, async () => {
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
      name: 'Warm Policy',
      preview: 'Warm Policy',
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
      preview: 'Hello',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });

    const profiles = [profile('warm-first'), profile('warm-second')];
    const providerRegistry = new ProviderRegistry(profiles);
    const config = gateway(
      model(`warm-policy-${endpoint}`, [leaf('warm-first'), leaf('warm-second')], 'order')
    );
    const routes = supply(config, profiles);
    const snapshot = {
      gatewayConfig: config,
      providerRegistry,
      openKitConfig: { schemaVersion: 1 },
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

    const dispatcher = new LLMGatewayProviderDispatcher({});
    let callNumber = 0;
    const failFirst = (providerId: string) => {
      if (callNumber === 1 && providerId === 'warm-first') {
        throw new GatewayAttemptFailure({
          kind: 'rate_limited',
          settled: true,
          status: 429,
          retryAfter: '20',
        });
      }
    };
    vi.spyOn(dispatcher, 'createChatCompletion').mockImplementation(
      async (provider, request, context) => {
        failFirst(provider.id);
        await context?.onUsage?.({
          prompt_tokens: 1024,
          completion_tokens: 4,
          total_tokens: 1028,
        });
        return {
          id: `chat-${provider.id}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: request.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1024, completion_tokens: 4, total_tokens: 1028 },
        };
      }
    );
    vi.spyOn(dispatcher, 'createResponses').mockImplementation(
      async (provider, request, context) => {
        failFirst(provider.id);
        await context?.onUsage?.({
          input_tokens: 1024,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 4,
          total_tokens: 1028,
        });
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
          usage: {
            input_tokens: 1024,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens: 4,
            total_tokens: 1028,
          },
        };
      }
    );

    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
    registerLlmGatewayRoutes({
      app,
      coreDb: { dataRoot: fixture.dataRoot },
      isOn: async () => true,
      runtimeConfig: () => snapshot,
      resolveGatewayProvider: routes.provider,
      llmGatewayDispatcher: dispatcher,
    });

    const post = () => {
      callNumber += 1;
      return app.request(`/v1/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: `warm-policy-${endpoint}`,
          metadata: {
            openkit: {
              workspaceId,
              threadId: thread.id,
              turnId: turn.id,
              requestId: randomUUID(),
            },
          },
          ...(endpoint === 'responses'
            ? { input: 'Hello' }
            : { messages: [{ role: 'user', content: 'Hello' }] }),
        }),
      });
    };

    expect((await post()).status).toBe(200);
    // Advance past warm-first's 20s cooldown so a cold preview would guess warm-first, while the warm Thread plans warm-second.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 25_000);
    expect((await post()).status).toBe(200);

    const action =
      endpoint === 'responses' ? 'llm.gateway.responses' : 'llm.gateway.chat_completions';
    const decisions = (
      await listServerPermissionDecisionsOffMain(fixture.dataRoot, CORE_CALLER)
    ).filter((d) => d.action === action);
    expect(decisions).toHaveLength(2);
    expect((decisions[1]!.resourceSummary as { providerId: string | null }).providerId).toBe(
      'warm-second'
    );
  });

  it(`${endpoint} Policy record is still written with null Provider when planning fails before any route can be used`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const userId = allocateEntityId('usr');
    const fixture = await createWorkspaceFixture([userId]);
    onTestFinished(fixture.close);
    const profiles = [profile('stalled-p')];
    const providerRegistry = new ProviderRegistry(profiles);
    const config = gateway(model(`no-plan-${endpoint}`, [leaf('stalled-p')], 'order'));
    const routes = supply(config, profiles);
    const snapshot = {
      gatewayConfig: config,
      providerRegistry,
      openKitConfig: { schemaVersion: 1 },
    } as unknown as RuntimeConfigSnapshot;

    const app = new Hono<{ Variables: AuthVariables }>();
    app.use('*', createAuthMiddleware('local', undefined, { localUserId: userId }));
    registerLlmGatewayRoutes({
      app,
      coreDb: { dataRoot: fixture.dataRoot },
      isOn: async () => true,
      runtimeConfig: () => snapshot,
      resolveGatewayProvider: (id) => {
        vi.setSystemTime(Date.now() + GATEWAY_PRECOMMIT_DEADLINE_MS + 1_000);
        return routes.provider(id);
      },
      llmGatewayDispatcher: new LLMGatewayProviderDispatcher({}),
    });

    const response = await app.request(`/v1/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: `no-plan-${endpoint}`,
        metadata: { openkit: { workspaceId: fixture.workspaceId, requestId: randomUUID() } },
        ...(endpoint === 'responses'
          ? { input: 'Hello' }
          : { messages: [{ role: 'user', content: 'Hello' }] }),
      }),
    });
    expect(response.status).toBe(503);

    const action =
      endpoint === 'responses' ? 'llm.gateway.responses' : 'llm.gateway.chat_completions';
    const decisions = (
      await listServerPermissionDecisionsOffMain(fixture.dataRoot, CORE_CALLER)
    ).filter((d) => d.action === action);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.result).toBe('allow');
    expect(decisions[0]!.reasonCode).toBe('gateway_allowed');
    expect((decisions[0]!.resourceSummary as { providerId: string | null }).providerId).toBeNull();
  });
}
