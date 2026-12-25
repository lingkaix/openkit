// Gateway route layers §4 unit 6. Chat and Responses Policy decisions record the selected
// Profile or null when no member is eligible.
import { randomUUID } from 'node:crypto';
import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { expect, it, onTestFinished } from 'vitest';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { listServerPermissionDecisionsOffMain } from '../policy/permission-decisions.js';
import { resolveProviderProfileToLLMConfig } from '../providers/llm-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { gateway, leaf, model } from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { registerLlmGatewayRoutes } from './gateway-routes.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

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
