import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import {
  type AuthInteraction,
  type CredentialInfo,
  type CredentialStore,
  calculateCost,
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Model,
  type OAuthCredential,
  type StreamOptions,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import { describe, expect, it, vi } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { gatewayCapabilitiesForProfile } from '../providers/profile-capabilities.js';
import { dispatchLogicalModel } from './gateway-routes.js';
import type { ResolvedLogicalModel } from './logical-models.js';
import type {
  OpenAICompatibleResponsesRequest,
  OpenAICompatibleResponsesResponse,
} from './openai-compatible-client.js';
import {
  assertResponsesRequestAdmission,
  GatewayInvalidModelOutputError,
  GatewayUnsupportedFeatureError,
  PiAiGatewayClient,
  PiAiGatewayConfigurationError,
} from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import { createDefaultPiAiGatewayModels } from './stock-providers.js';
import { WORKER_CLIENT_TOOL_SEARCH_FUNCTION } from './worker-inference-tool-policy.js';

/**
 * Creates a pi-ai-backed provider config for adapter tests.
 *
 * @param input Provider field overrides.
 * @returns Resolved provider config.
 */
function providerConfig(
  input: Partial<ResolvedLLMProviderConfig> & {
    readonly modelMetadata?: Readonly<Record<string, unknown>> | undefined;
    readonly vendor?: string | undefined;
  } = {}
): ResolvedLLMProviderConfig {
  return {
    adapterId: 'anthropic',
    apiKey: 'explicit-secret',
    backend: 'pi-ai',
    baseUrl: null,
    displayName: 'Anthropic',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
    id: 'anthropic_primary',
    models: ['faux-chat', 'gpt-test'],
    requiresApiKey: true,
    ...input,
  } as unknown as ResolvedLLMProviderConfig;
}

/**
 * Prices one usage payload with pi-ai calculateCost over the request-local model rates.
 *
 * @param model Request-local adapter model.
 * @param usage Observed token usage.
 * @returns Finite USD total from the stock calculator.
 */
function expectedAdapterCostTotal(
  model: Model<string>,
  usage: Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>
): number {
  return calculateCost(model, {
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
    input: usage.input,
    output: usage.output,
    totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
  }).total;
}

describe('PiAiGatewayClient', () => {
  it.each([false, true])(
    'uses the same malformed metadata diagnostic on native and bridged Responses before Provider access; stream=%s',
    async (stream) => {
      const faux = fauxProvider({
        provider: 'openai-codex',
        api: 'openai-responses',
        models: [{ id: 'gpt-test', reasoning: true }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      const client = new PiAiGatewayClient({ models });
      for (const metadata of [null, [], false, 'not-an-object', 9]) {
        for (const native of [false, true]) {
          const config = providerConfig({
            adapterId: 'openai-codex',
            gatewayCapabilities: native
              ? { chatCompletions: 'bridged', responses: 'native' }
              : { chatCompletions: 'native', responses: 'bridged' },
            subscriptionProviderId: 'openai-codex',
          });
          const request = {
            model: 'gpt-test',
            input: 'hello',
            stream,
            metadata,
            ...(native
              ? {}
              : {
                  tools: [{ type: 'function', name: 'declared', parameters: { type: 'object' } }],
                }),
          };
          const pending = stream
            ? client.createResponsesStream(config, request)
            : client.createResponses(config, request);
          await expect(pending).rejects.toMatchObject({
            code: 'unsupported_gateway_feature',
            feature: 'pi-ai metadata',
            status: 400,
          });
        }
      }
      expect(faux.state.callCount).toBe(0);
    }
  );

  it('observes admitted response deltas before native Responses defers public text', async () => {
    const faux = fauxProvider({
      api: 'openai-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-test', reasoning: true }],
    });
    const partial = fauxAssistantMessage([fauxText('  雪\n')]);
    const events = createAssistantMessageEventStream();
    Object.assign(faux.provider, {
      stream: (_model: unknown, _context: unknown, options: StreamOptions) => {
        options.signal?.addEventListener('abort', () => events.end(partial), { once: true });
        return events;
      },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const observed: unknown[] = [];
    events.push({ type: 'start', partial: { ...partial, content: [] } });
    events.push({ type: 'text_delta', contentIndex: 0, delta: '  雪\n', partial });
    const client = new PiAiGatewayClient();
    const stream = await client.createResponsesStream(
      providerConfig({
        adapterId: 'openai-codex',
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        subscriptionProviderId: 'openai-codex',
      }),
      { model: 'gpt-test', input: 'hello', stream: true, store: false },
      undefined,
      {
        onModelEvent: (event) => {
          observed.push(event);
        },
      },
      models
    );
    const reader = stream.getReader();
    const created = await reader.read();
    expect(created.done).toBe(false);
    const createdText = new TextDecoder().decode(created.value);
    expect(createdText).toContain('"type":"response.created"');
    expect(createdText).not.toContain('"type":"response.output_text.delta"');
    let publicTextSettled = false;
    const pending = reader.read().then((chunk) => {
      publicTextSettled = true;
      return chunk;
    });
    await vi.waitFor(() =>
      expect(observed).toContainEqual({
        type: 'text_delta',
        contentIndex: 0,
        delta: '  雪\n',
      })
    );
    await Promise.resolve();
    expect(publicTextSettled).toBe(false);
    await reader.cancel();
    expect((await pending).done).toBe(true);
    expect(observed).toContainEqual({ type: 'interrupted' });
  });

  it.each([false, true])(
    'keeps synthetic Responses item identities unique across requests (stream=%s)',
    async (stream) => {
      const faux = fauxProvider({
        api: 'openai-completions',
        provider: 'openrouter',
        models: [{ id: 'stealth/ox-alpha', reasoning: true }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses(
        [0, 1].map(() =>
          fauxAssistantMessage([fauxThinking('Checking.'), fauxText('Final answer.')], {
            timestamp: 1783260591000,
          })
        )
      );
      const client = new PiAiGatewayClient({ models });
      const provider = providerConfig({
        adapterId: 'openrouter',
        models: ['stealth/ox-alpha'],
      });
      const request = {
        model: 'stealth/ox-alpha',
        input: 'Check the answer.',
        tools: [
          { type: 'function', name: 'check', parameters: { type: 'object', properties: {} } },
        ],
      };
      const identities: unknown[][] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!stream) {
          const response = await client.createResponses(provider, request);
          expect(response.output).toBeDefined();
          identities.push(response.output!.map((item) => item.id));
          continue;
        }
        const body = await new Response(
          await client.createResponsesStream(provider, request)
        ).text();
        const events = body
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .map((line) => JSON.parse(line.slice(6)));
        const output = events.find((event) => event.type === 'response.completed').response.output;
        expect(output.map((item: { type: string }) => item.type)).toEqual(['reasoning', 'message']);
        for (const event of events) {
          if (event.item) expect(event.item.id).toBe(output[event.output_index].id);
          if (event.item_id) expect(event.item_id).toBe(output[event.output_index].id);
        }
        identities.push(output.map((item: { id: string }) => item.id));
      }
      expect(identities[0]).toHaveLength(2);
      expect(identities[1]).toHaveLength(2);
      expect(new Set(identities.flat()).size).toBe(4);
    }
  );

  it('accepts the empty include list and null reasoning emitted by Codex', () => {
    expect(() =>
      assertResponsesRequestAdmission(
        { include: [], input: [], model: 'reasoning', reasoning: null, stream: true },
        true
      )
    ).not.toThrow();
  });

  it('keeps the pi-ai dependency exact-pinned and importable inside nanocore', async () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    ) as { dependencies: Record<string, string> };
    const version = packageJson.dependencies['@earendil-works/pi-ai'];

    expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
    expect(version).not.toMatch(/^[~^]/);
    await expect(import('@earendil-works/pi-ai')).resolves.toHaveProperty('createModels');
  });

  it('registers Anthropic models in the default pi-ai collection', () => {
    const models = createDefaultPiAiGatewayModels();

    expect(models.getModel('anthropic', 'claude-sonnet-4-6')).toMatchObject({
      provider: 'anthropic',
      api: 'anthropic-messages',
    });
  });

  it('registers runtime provider families routed through pi-ai', () => {
    const models = createDefaultPiAiGatewayModels();

    expect(models.getModel('google', 'gemini-2.5-pro')).toMatchObject({
      provider: 'google',
    });
    expect(models.getModel('openrouter', 'openai/gpt-5.1')).toMatchObject({
      provider: 'openrouter',
    });
    expect(models.getModel('xai', 'grok-4.3')).toMatchObject({
      provider: 'xai',
    });
  });

  it('awaits credential writes and skips them when login is cancelled', async () => {
    const modifyCalls: string[] = [];
    const deleteCalls: string[] = [];
    let releaseModify!: () => void;
    let releaseDelete!: () => void;
    const modifyGate = new Promise<void>((resolve) => {
      releaseModify = resolve;
    });
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const credentials = {
      async list(): Promise<readonly CredentialInfo[]> {
        return [];
      },
      async read() {
        return undefined;
      },
      async modify(providerId, fn) {
        modifyCalls.push(providerId);
        await modifyGate;
        return fn(undefined);
      },
      async delete(providerId) {
        deleteCalls.push(providerId);
        await deleteGate;
      },
    } as CredentialStore;
    const faux = fauxProvider({ provider: 'oauth-faux' });
    const provider = {
      ...faux.provider,
      auth: {
        oauth: {
          name: 'Faux OAuth',
          async login({ signal }: AuthInteraction) {
            if (signal?.aborted) {
              throw signal.reason;
            }
            return { type: 'oauth' as const, access: 'access', refresh: 'refresh', expires: 1 };
          },
          async refresh(credential: OAuthCredential) {
            return credential;
          },
          async toAuth() {
            return { apiKey: 'access' };
          },
        },
      },
    };
    const models = createModels({ credentials });
    models.setProvider(provider);

    let loginSettled = false;
    const login = models
      .login(provider.id, 'oauth', {
        prompt: async () => 'unused',
        notify: () => {},
      })
      .finally(() => {
        loginSettled = true;
      });
    await vi.waitFor(() => expect(modifyCalls).toEqual([provider.id]));
    expect(loginSettled).toBe(false);
    releaseModify();
    await login;

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      models.login(provider.id, 'oauth', {
        prompt: async () => 'unused',
        notify: () => {},
        signal: controller.signal,
      })
    ).rejects.toThrow('cancelled');
    expect(modifyCalls).toEqual([provider.id]);

    let logoutSettled = false;
    const logout = models.logout(provider.id).finally(() => {
      logoutSettled = true;
    });
    await Promise.resolve();
    expect(deleteCalls).toEqual([provider.id]);
    expect(logoutSettled).toBe(false);
    releaseDelete();
    await logout;
  });

  it('awaits persistence before returning auth from a refreshed OAuth credential', async () => {
    const providerId = 'refresh-faux';
    const expired: OAuthCredential = {
      type: 'oauth',
      access: 'expired-access',
      refresh: 'expired-refresh',
      expires: Date.now() - 1,
    };
    const refreshed: OAuthCredential = {
      type: 'oauth',
      access: 'refreshed-access',
      refresh: 'refreshed-refresh',
      expires: Date.now() + 60_000,
    };
    let stored: OAuthCredential = expired;
    const modifyCalls: Array<{ providerId: string; current: OAuthCredential }> = [];
    const refreshCalls: OAuthCredential[] = [];
    let releasePersistence!: () => void;
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = resolve;
    });
    const credentials: CredentialStore = {
      async list(): Promise<readonly CredentialInfo[]> {
        return [{ providerId, type: 'oauth' }];
      },
      async read(requestedProviderId) {
        return requestedProviderId === providerId ? stored : undefined;
      },
      async modify(requestedProviderId, fn) {
        modifyCalls.push({ providerId: requestedProviderId, current: stored });
        const next = await fn(stored);
        await persistenceGate;
        if (next?.type === 'oauth') {
          stored = next;
        }
        return next;
      },
      async delete() {},
    };
    const faux = fauxProvider({ provider: providerId });
    const provider = {
      ...faux.provider,
      auth: {
        oauth: {
          name: 'Faux OAuth',
          async login() {
            return refreshed;
          },
          async refresh(credential: OAuthCredential) {
            refreshCalls.push(credential);
            return refreshed;
          },
          async toAuth(credential: OAuthCredential) {
            return { apiKey: credential.access };
          },
        },
      },
    };
    const models = createModels({ credentials });
    models.setProvider(provider);

    let authSettled = false;
    const authPromise = models.getAuth(faux.getModel()).finally(() => {
      authSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(refreshCalls).toEqual([expired]);
    expect(modifyCalls).toEqual([{ providerId, current: expired }]);
    expect(authSettled).toBe(false);

    releasePersistence();
    await expect(authPromise).resolves.toEqual({
      auth: { apiKey: 'refreshed-access' },
      source: 'OAuth',
    });
    expect(stored).toEqual(refreshed);
  });

  it('does not forward Codex turn state through non-Codex pi-ai providers', async () => {
    let seenOptions: (StreamOptions & Record<string, unknown>) | undefined;
    const turnStates: string[] = [];
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      async (_context, options) => {
        seenOptions = options as StreamOptions & Record<string, unknown>;
        await options?.onResponse?.(
          {
            headers: {
              'x-codex-turn-state': 'pi-response-state',
              'x-request-id': 'private-provider-request-id',
            },
            status: 200,
          },
          faux.provider.getModels()[0]!
        );
        return fauxAssistantMessage('turn state ok');
      },
    ]);

    await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig(),
      {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Preserve turn state' }],
      },
      undefined,
      {
        codexTurnState: 'pi-request-state',
        onCodexTurnState: (turnState) => turnStates.push(turnState),
      }
    );

    expect(seenOptions?.headers).toBeUndefined();
    expect(seenOptions?.onResponse).toBeUndefined();
    expect(turnStates).toEqual([]);
  });

  it('prefetches Codex stream headers, replays the first event once, and cancels safely', async () => {
    let releaseStartup!: () => void;
    const startup = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    const turnStates: string[] = [];
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    let pricedModel: Model<string> | undefined;
    faux.setResponses([
      async (_context, options, _state, model) => {
        pricedModel = model;
        await startup;
        await options?.onResponse?.(
          {
            headers: { 'x-codex-turn-state': 'pi-stream-response-state' },
            status: 200,
          },
          faux.provider.getModels()[0]!
        );
        return fauxAssistantMessage(
          [
            fauxText('stream state ready'),
            fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_stream_codex' }),
          ],
          { responseId: 'resp_stream_codex', stopReason: 'toolUse' }
        );
      },
    ]);
    const client = new PiAiGatewayClient();
    const createResponsesStream = client.createResponsesStream.bind(client) as unknown as (
      provider: ResolvedLLMProviderConfig,
      request: OpenAICompatibleResponsesRequest,
      onUsage: Parameters<PiAiGatewayClient['createResponsesStream']>[2],
      transport: Parameters<PiAiGatewayClient['createResponsesStream']>[3],
      pairModels: typeof models
    ) => Promise<ReadableStream<Uint8Array>>;
    let startupSettled = false;
    const observedUsage: unknown[] = [];
    const streamOutcome = createResponsesStream(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        displayName: 'OpenAI Codex',
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: 'Preserve stream state',
        model: 'openai-codex/gpt-5.6-sol',
        stream: true,
        tools: [
          {
            type: 'function',
            name: 'search_docs',
            description: 'Search documentation.',
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
      (usage) => {
        observedUsage.push(usage);
      },
      { onCodexTurnState: (turnState) => turnStates.push(turnState) },
      models
    ).then(
      (stream) => {
        startupSettled = true;
        return { stream };
      },
      (error: unknown) => {
        startupSettled = true;
        return { error };
      }
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(startupSettled).toBe(false);
    releaseStartup();
    const outcome = await streamOutcome;
    if ('error' in outcome) {
      throw outcome.error;
    }
    const body = await new Response(outcome.stream).text();
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
    const createdEvents = events.filter((event) => event.type === 'response.created') as Array<{
      response: { output: unknown[] };
    }>;
    expect(createdEvents).toHaveLength(1);
    const created = createdEvents[0]!;
    const deltas = events.filter((event) => event.type === 'response.output_text.delta');
    const completed = events.find((event) => event.type === 'response.completed') as {
      response: { output: unknown[]; usage: unknown };
    };

    expect(created.response.output).toEqual([]);
    expect(deltas.map((event) => event.delta)).toEqual(['stream state ready']);
    expect(body.indexOf('response.created')).toBeLessThan(
      body.indexOf('response.output_text.delta')
    );
    expect(body.indexOf('response.output_text.delta')).toBeLessThan(
      body.indexOf('response.function_call_arguments.delta')
    );
    expect(body.indexOf('response.function_call_arguments.delta')).toBeLessThan(
      body.indexOf('response.completed')
    );
    expect(body).toContain('call_stream_codex');
    expect(body).toContain('data: [DONE]');
    const pricedUsage = observedUsage[0] as Usage;
    expect(pricedModel).toBeTruthy();
    expect(pricedUsage).toMatchObject({
      cacheRead: 0,
      cacheWrite: 0,
      input: 37,
      output: 13,
      totalTokens: 50,
    });
    expect(pricedUsage.cost.total).toBe(
      expectedAdapterCostTotal(pricedModel as Model<string>, pricedUsage)
    );
    expect(Number.isFinite(pricedUsage.cost.total)).toBe(true);
    expect(JSON.stringify(completed.response.output)).toContain('stream state ready');
    expect(completed.response.usage).toEqual({
      input_tokens: 37,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 13,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 50,
    });
    expect(turnStates).toEqual(['pi-stream-response-state']);

    faux.setResponses([
      async (_context, options) => {
        options?.signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
          void resolve;
        });
      },
    ]);
    const abortController = new AbortController();
    const cancelled = createResponsesStream(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: 'Cancel before headers',
        model: 'openai-codex/gpt-5.6-sol',
        stream: true,
        tools: [],
      },
      undefined,
      { onCodexTurnState: () => {}, signal: abortController.signal },
      models
    );
    abortController.abort(new Error('cancelled during prefetch'));

    await expect(cancelled).rejects.toThrow('cancelled during prefetch');
  });

  it('fails a Codex Responses stream that ends without a terminal pi-ai event', async () => {
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    models.stream = (() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'start' as const,
          partial: fauxAssistantMessage([], { responseId: 'resp_incomplete_codex' }),
        };
      },
    })) as unknown as typeof models.stream;

    const stream = await new PiAiGatewayClient().createResponsesStream(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: 'Do not close an incomplete stream cleanly',
        model: 'openai-codex/gpt-5.6-sol',
        stream: true,
      },
      undefined,
      {},
      models
    );

    const failure = await new Response(stream).text().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code?: unknown }).code).toBe('provider_stream_truncated');
    expect((failure as { stopReason?: unknown }).stopReason).toBeUndefined();
  });

  it('carries the pi-ai terminal stop reason and diagnostic category on a Codex stream error', async () => {
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    models.stream = (() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'start' as const,
          partial: fauxAssistantMessage([], { responseId: 'resp_failed_codex' }),
        };
        yield {
          type: 'error' as const,
          reason: 'error' as const,
          error: {
            ...fauxAssistantMessage([], {
              errorMessage: 'Codex transport closed early.',
              responseId: 'resp_failed_codex',
              stopReason: 'error',
            }),
            diagnostics: [
              {
                type: 'provider_transport_failure',
                timestamp: 1,
                error: { message: 'socket hang up', code: 'ECONNRESET' },
              },
            ],
          },
        };
      },
    })) as unknown as typeof models.stream;

    const stream = await new PiAiGatewayClient().createResponsesStream(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: 'Report the pi-ai terminal identity',
        model: 'openai-codex/gpt-5.6-sol',
        stream: true,
      },
      undefined,
      {},
      models
    );

    const failure = await new Response(stream).text().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Codex transport closed early.');
    expect((failure as { code?: unknown }).code).toBe('provider_transport_failure');
    expect((failure as { stopReason?: unknown }).stopReason).toBe('error');
  });

  it('uses an injected custom OpenAI-compatible provider through public pi-ai seams', async () => {
    const faux = fauxProvider({
      provider: 'custom-proxy',
      models: [{ id: 'custom-chat' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('custom ok')]);
    const customProvider = providerConfig({
      adapterId: 'custom-proxy',
      id: 'custom-proxy',
      displayName: 'Custom Proxy',
      baseUrl: 'https://proxy.example/v1',
      models: ['custom-chat'],
    });

    const response = await new PiAiGatewayClient({ models }).createChatCompletion(customProvider, {
      messages: [{ content: 'Hello', role: 'user' }],
      model: 'custom-chat',
    });

    expect(response.choices[0]?.message.content).toBe('custom ok');
    expect(faux.state.callCount).toBe(1);
  });

  it('binds adapter models to the configured instance endpoint and auth boundary', async () => {
    let seenModel: Model<string> | undefined;
    let seenOptions: StreamOptions | undefined;
    const faux = fauxProvider({ provider: 'openai', models: [{ id: 'gpt-5.1' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (_context, options, _state, model) => {
        seenModel = model;
        seenOptions = options;
        return fauxAssistantMessage('proxy ok');
      },
    ]);
    const provider = providerConfig({
      adapterId: 'openai',
      apiKey: null,
      baseUrl: 'https://proxy.example/v1',
      gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
      id: 'proxy-openai',
      requiresApiKey: false,
    });
    const previousApiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'ambient-secret';

    try {
      await new PiAiGatewayClient({ models }).createChatCompletion(provider, {
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-5.1',
      });

      expect(seenModel).toMatchObject({
        baseUrl: 'https://proxy.example/v1',
        provider: 'proxy-openai',
      });
      expect(seenOptions?.apiKey).toBe('openkit-keyless');
      expect(faux.state.callCount).toBe(1);
    } finally {
      if (previousApiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousApiKey;
      }
    }
  });

  it('preserves OpenRouter Anthropic message paths without duplicating /v1', async () => {
    const urls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (url.includes('/messages')) {
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'msg_or',
              type: 'message',
              role: 'assistant',
              model: 'anthropic/claude-opus-5',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ];
        return new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } }
        );
      }
      const chunk = {
        id: 'chat_or',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'cohere/north-mini-code:free',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
      };
      return new Response(
        `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }
      );
    });

    try {
      const client = new PiAiGatewayClient();
      const shippedOpenRouter = providerConfig({
        adapterId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        displayName: 'OpenRouter',
        id: 'openrouter',
        models: ['anthropic/claude-opus-5', 'cohere/north-mini-code:free'],
      });
      await client.createChatCompletion(shippedOpenRouter, {
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'anthropic/claude-opus-5',
      });
      await client.createChatCompletion(shippedOpenRouter, {
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'cohere/north-mini-code:free',
      });
      await client.createChatCompletion(
        {
          ...shippedOpenRouter,
          id: 'openrouter_proxy',
          baseUrl: 'https://proxy.example/openrouter/v1',
        },
        {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'anthropic/claude-opus-5',
        }
      );

      expect(urls.map((raw) => new URL(raw).origin + new URL(raw).pathname)).toEqual([
        'https://openrouter.ai/api/v1/messages',
        'https://openrouter.ai/api/v1/chat/completions',
        'https://proxy.example/openrouter/v1/messages',
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('overlays authored context on stock models and does not invent a 128k custom window', async () => {
    let seenModel: Model<string> | undefined;
    const faux = fauxProvider({
      models: [{ contextWindow: 4096, id: 'gpt-5.1', reasoning: true }],
      provider: 'openai',
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (_context, _options, _state, model) => {
        seenModel = model;
        return fauxAssistantMessage('overlay ok');
      },
    ]);

    await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig({
        adapterId: 'openai',
        id: 'proxy-openai',
        modelMetadata: {
          'gpt-5.1': { limit: { context: 8192 }, reasoning: false },
        },
        models: ['gpt-5.1'],
      }),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'gpt-5.1' }
    );

    expect(seenModel?.contextWindow).toBe(8192);
    expect(seenModel?.reasoning).toBe(false);

    const stockCost = { cacheRead: 0.1, cacheWrite: 1.25, input: 9, output: 8 };
    let mergedModel: Model<string> | undefined;
    const stockFaux = fauxProvider({
      models: [{ cost: stockCost, id: 'stock-local-chat', input: ['text', 'image'] }],
      provider: 'openai',
    });
    const stockModels = createModels();
    stockModels.setProvider(stockFaux.provider);
    stockFaux.setResponses([
      (_context, _options, _state, model) => {
        mergedModel = model;
        return fauxAssistantMessage('merged cost ok');
      },
    ]);
    await new PiAiGatewayClient({ models: stockModels }).createChatCompletion(
      providerConfig({
        adapterId: 'openai',
        id: 'proxy-openai',
        modelMetadata: {
          'stock-local-chat': {
            cost: { input: 1 },
            limit: { context: 8192 },
            modalities: { input: [] },
          },
        },
        models: ['stock-local-chat'],
      }),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'stock-local-chat' }
    );
    expect(mergedModel?.cost).toEqual({
      cacheRead: 0.1,
      cacheWrite: 1.25,
      input: 1,
      output: 8,
    });
    expect(mergedModel?.cost).not.toBe(stockCost);
    expect(mergedModel?.input).toEqual([]);
    expect(stockFaux.provider.getModels()[0]?.input).toEqual(['text', 'image']);

    const customModels = createModels();
    const customClient = new PiAiGatewayClient({ models: customModels });
    await customClient
      .createChatCompletion(
        providerConfig({
          adapterId: 'missing-adapter',
          baseUrl: 'http://127.0.0.1:1',
          gatewayCapabilities: { chatCompletions: 'native', responses: 'unsupported' },
          id: 'orca-custom',
          modelMetadata: {
            'handwritten/local-flash': {
              cost: { input: 1 },
              limit: { context: 8192 },
              reasoning: true,
            },
          },
          models: ['handwritten/local-flash'],
        }),
        {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'handwritten/local-flash',
        }
      )
      .catch(() => undefined);

    const registered = customModels.getModel('orca-custom', 'handwritten/local-flash');
    expect(registered?.contextWindow).toBe(8192);
    expect(registered?.reasoning).toBe(true);
    expect(registered?.cost).toEqual({ cacheRead: 0, cacheWrite: 0, input: 1, output: 0 });

    await expect(
      customClient.createChatCompletion(
        providerConfig({
          adapterId: 'missing-adapter',
          baseUrl: 'http://127.0.0.1:1',
          gatewayCapabilities: { chatCompletions: 'native', responses: 'unsupported' },
          id: 'orca-custom',
          modelMetadata: {},
          models: ['handwritten/no-context'],
        }),
        {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'handwritten/no-context',
        }
      )
    ).rejects.toBeInstanceOf(PiAiGatewayConfigurationError);
    expect(customModels.getModel('orca-custom', 'handwritten/no-context')).toBeUndefined();
  });

  it('applies a partial authored cost leaf onto cloned stock tiers for a long 1h-cache request', async () => {
    const stock = openaiProvider()
      .getModels()
      .find((model) => model.id === 'gpt-5.4');
    expect(stock?.cost.tiers?.[0]?.inputTokensAbove).toBe(272000);
    const stockCost = {
      cacheRead: stock!.cost.cacheRead,
      cacheWrite: stock!.cost.cacheWrite,
      input: stock!.cost.input,
      output: stock!.cost.output,
      tiers: stock!.cost.tiers!.map((tier) => ({ ...tier })),
    };
    const stockTier = stockCost.tiers[0]!;
    let seenModel: Model<string> | undefined;
    const faux = fauxProvider({
      models: [{ cost: stockCost, id: 'gpt-5.4' }],
      provider: 'openai',
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (_context, _options, _state, model) => {
        seenModel = model;
        return fauxAssistantMessage('tier overlay ok');
      },
    ]);

    await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig({
        adapterId: 'openai',
        id: 'proxy-openai',
        modelMetadata: { 'gpt-5.4': { cost: { input: 1 } } },
        models: ['gpt-5.4'],
      }),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'gpt-5.4' }
    );

    expect(seenModel?.cost).toEqual({
      cacheRead: stockCost.cacheRead,
      cacheWrite: stockCost.cacheWrite,
      input: 1,
      output: stockCost.output,
      tiers: [{ ...stockTier, input: 1 }],
    });
    expect(seenModel?.cost.tiers?.[0]).not.toBe(stockTier);
    expect(stockTier).toEqual({
      cacheRead: 0.5,
      cacheWrite: 0,
      input: 5,
      inputTokensAbove: 272000,
      output: 22.5,
    });

    const longUsage = {
      cacheRead: 20000,
      cacheWrite: 20000,
      cacheWrite1h: 8000,
      input: 250000,
      output: 10,
    };
    const priced = calculateCost(seenModel as Model<string>, {
      ...longUsage,
      cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
      totalTokens: longUsage.input + longUsage.output + longUsage.cacheRead + longUsage.cacheWrite,
    });
    const expected = calculateCost(
      {
        ...(seenModel as Model<string>),
        cost: { ...seenModel!.cost, tiers: [{ ...stockTier, input: 1 }] },
      },
      {
        ...longUsage,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
        totalTokens:
          longUsage.input + longUsage.output + longUsage.cacheRead + longUsage.cacheWrite,
      }
    );
    const unoverlaid = calculateCost(
      { ...(seenModel as Model<string>), cost: stockCost },
      {
        ...longUsage,
        cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
        totalTokens:
          longUsage.input + longUsage.output + longUsage.cacheRead + longUsage.cacheWrite,
      }
    );

    expect(longUsage.input + longUsage.cacheRead + longUsage.cacheWrite).toBeGreaterThan(
      stockTier.inputTokensAbove
    );
    expect(priced.total).toBe(expected.total);
    expect(priced.total).not.toBe(unoverlaid.total);
    expect(priced.cacheWrite).toBe((1 * 2 * longUsage.cacheWrite1h) / 1_000_000);
    expect(priced.output).toBe((stockTier.output * longUsage.output) / 1_000_000);
  });

  it('dispatches an explicitly configured uncatalogued Codex flagship with its exact API id', async () => {
    let seenModel: Model<string> | undefined;
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol' }],
    });
    const pairModels = createModels();
    const codexBaseUrl = openaiCodexProvider().baseUrl;
    pairModels.setProvider({
      ...faux.provider,
      ...(codexBaseUrl !== undefined ? { baseUrl: codexBaseUrl } : {}),
    });
    const originalModels = pairModels.getModels('openai-codex');
    faux.setResponses([
      (_context, _options, _state, model) => {
        seenModel = model;
        return fauxAssistantMessage('Astra response');
      },
    ]);
    const config = providerConfig({
      accountSlotId: 'work',
      adapterId: 'openai-codex',
      subscriptionProviderId: 'openai-codex',
      id: 'codex-work',
      apiKey: null,
      requiresApiKey: false,
      models: ['openai-codex/gpt-6-astra'],
      modelMetadata: {
        'openai-codex/gpt-6-astra': {
          limit: { context: 256_000, output: 128_000 },
          reasoning: true,
          modalities: { input: ['text', 'image'], output: ['text'] },
          cost: { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
        },
      },
    });
    const request = {
      messages: [{ content: 'Hello', role: 'user' as const }],
      model: 'openai-codex/gpt-6-astra',
    };
    await new PiAiGatewayClient().createChatCompletion(config, request, undefined, {}, pairModels);
    expect(seenModel).toMatchObject({
      id: 'gpt-6-astra',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      contextWindow: 256_000,
      maxTokens: 128_000,
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    });
    expect(pairModels.getModels('openai-codex')).toEqual(originalModels);
    expect(pairModels.getModel('openai-codex', 'gpt-6-astra')).toBeUndefined();
    await expect(
      new PiAiGatewayClient().createChatCompletion(
        { ...config, models: [] },
        request,
        undefined,
        {},
        pairModels
      )
    ).rejects.toThrow('does not expose model');
    const uncataloguedNativeId = 'openai-codex/gpt-unlisted-handwritten';
    await expect(
      new PiAiGatewayClient().createChatCompletion(
        { ...config, models: [uncataloguedNativeId], modelMetadata: {} },
        { ...request, model: uncataloguedNativeId },
        undefined,
        {},
        pairModels
      )
    ).rejects.toThrow('does not expose model');
  });

  it.each(['grok-openkit-uncatalogued-test', 'xai/grok-openkit-uncatalogued-test'])(
    'dispatches configured uncatalogued xAI model %s through its authenticated pair',
    async (modelId) => {
      const stock = xaiProvider();
      expect(stock.getModels().some((model) => model.id === 'grok-openkit-uncatalogued-test')).toBe(
        false
      );
      const credential: OAuthCredential = {
        type: 'oauth',
        access: 'work-pair-access',
        refresh: 'work-pair-refresh',
        expires: Date.now() + 3_600_000,
      };
      const read = vi.fn(async (providerId: string) =>
        providerId === 'xai' ? credential : undefined
      );
      const credentials: CredentialStore = {
        async list() {
          return [{ providerId: 'xai', type: 'oauth' }];
        },
        read,
        async modify() {
          throw new Error('The unexpired test credential must not refresh.');
        },
        async delete() {},
      };
      let seenModel: Model<string> | undefined;
      let seenOptions: StreamOptions | undefined;
      const faux = fauxProvider({
        api: 'openai-completions',
        provider: 'xai',
        models: [{ id: 'grok-4.3' }],
      });
      const pairModels = createModels({ credentials });
      pairModels.setProvider({
        ...faux.provider,
        ...(stock.baseUrl !== undefined ? { baseUrl: stock.baseUrl } : {}),
        auth: { oauth: stock.auth.oauth! },
      });
      const originalModels = structuredClone(pairModels.getModels('xai'));
      faux.setResponses([
        (_context, options, _state, model) => {
          seenModel = model;
          seenOptions = options;
          return fauxAssistantMessage('Grok response');
        },
      ]);
      const config = providerConfig({
        accountSlotId: 'work',
        adapterId: 'xai',
        subscriptionProviderId: 'xai',
        id: 'xai-work',
        apiKey: null,
        requiresApiKey: false,
        models: [modelId],
        modelMetadata: {
          [modelId]: {
            limit: { context: 360_000 },
            reasoning: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
          },
        },
      });
      const request = { messages: [{ content: 'Hello', role: 'user' as const }], model: modelId };
      const observed: unknown[] = [];
      const client = new PiAiGatewayClient();
      const response = await client.createChatCompletion(
        config,
        request,
        (usage) => {
          observed.push(usage);
        },
        {},
        pairModels
      );

      expect(response.choices[0]?.message.content).toBe('Grok response');
      expect(seenModel).toMatchObject({
        id: 'grok-openkit-uncatalogued-test',
        provider: 'xai',
        api: 'openai-completions',
        baseUrl: stock.baseUrl,
        contextWindow: 360_000,
        reasoning: true,
        input: ['text', 'image'],
      });
      expect(seenOptions?.apiKey).toBe('work-pair-access');
      expect(read.mock.calls.map(([providerId]) => providerId)).toEqual(['xai']);
      expect(pairModels.getModels('xai')).toEqual(originalModels);
      expect(pairModels.getModel('xai', 'grok-openkit-uncatalogued-test')).toBeUndefined();
      expect(observed).toHaveLength(1);
      expect(observed[0]).not.toHaveProperty('cost');

      await expect(
        client.createChatCompletion({ ...config, models: [] }, request, undefined, {}, pairModels)
      ).rejects.toThrow('does not expose model');
      await expect(
        client.createChatCompletion(
          { ...config, modelMetadata: {} },
          request,
          undefined,
          {},
          pairModels
        )
      ).rejects.toThrow('does not expose model');
      await expect(
        client.createChatCompletion(config, request, undefined, {}, createModels())
      ).rejects.toThrow('does not expose model');
    }
  );

  it.each([false, true])(
    'lowers xAI Worker custom tools through its authenticated pair and restores public identity; stream=%s',
    async (stream) => {
      const stock = xaiProvider();
      const credential: OAuthCredential = {
        type: 'oauth',
        access: 'work-pair-access',
        refresh: 'work-pair-refresh',
        expires: Date.now() + 3_600_000,
      };
      const read = vi.fn(async (providerId: string) =>
        providerId === 'xai' ? credential : undefined
      );
      const credentials: CredentialStore = {
        async list() {
          return [{ providerId: 'xai', type: 'oauth' }];
        },
        read,
        async modify() {
          throw new Error('The unexpired test credential must not refresh.');
        },
        async delete() {},
      };
      const faux = fauxProvider({
        api: 'openai-responses',
        provider: 'xai',
        models: [{ id: 'grok-4.3' }],
      });
      const pairModels = createModels({ credentials });
      pairModels.setProvider({
        ...faux.provider,
        ...(stock.baseUrl !== undefined ? { baseUrl: stock.baseUrl } : {}),
        auth: { oauth: stock.auth.oauth! },
      });
      const additionalTools = {
        role: 'developer',
        tools: [
          { type: 'custom', name: 'exec', description: 'Run a command.', format: { type: 'text' } },
        ],
        type: 'additional_tools',
      } as const;
      const userInput = {
        role: 'user',
        content: [{ type: 'input_text', text: 'Check the working directory.' }],
      } as const;
      let seenContext: TranscriptContext | undefined;
      let seenModel: Model<string> | undefined;
      let seenOptions: StreamOptions | undefined;
      let seenPayload: unknown;
      faux.setResponses([
        async (context, options, _state, model) => {
          seenContext = context;
          seenModel = model;
          seenOptions = options;
          // This faux Provider observes the handoff; the stock xAI test owns wire serialization.
          const payload = { input: [userInput], model: 'grok-4.3' };
          seenPayload = (await options?.onPayload?.(payload, model)) ?? payload;
          return fauxAssistantMessage(
            [
              fauxText('Checking the directory.'),
              fauxToolCall('exec', { input: 'pwd' }, { id: 'call_xai_exec' }),
            ],
            { responseId: 'resp_xai_native', stopReason: 'toolUse' }
          );
        },
      ]);
      const profile = {
        displayName: 'xAI Work',
        id: 'xai-work',
        kind: 'oauth' as const,
        vendor: 'xai',
        models: ['xai/grok-4.3'],
        extensions: { openkit: { subscriptionAccount: { accountSlotId: 'work' } } },
      };
      const config = providerConfig({
        accountSlotId: 'work',
        adapterId: 'xai',
        apiKey: null,
        gatewayCapabilities: gatewayCapabilitiesForProfile(profile),
        id: profile.id,
        models: profile.models,
        requiresApiKey: false,
        subscriptionProviderId: 'xai',
      });
      const request = {
        input: [additionalTools, userInput],
        model: 'xai/grok-4.3',
        tools: [],
        stream,
      };
      const client = new PiAiGatewayClient();
      let response: Awaited<ReturnType<PiAiGatewayClient['createResponses']>>;
      if (stream) {
        const body = await new Response(
          await client.createResponsesStream(config, request, undefined, {}, pairModels)
        ).text();
        const events = body
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .map((line) => JSON.parse(line.slice(6)));
        expect(events.at(-1)?.type).toBe('response.completed');
        expect(events.filter((event) => event.type === 'response.completed')).toHaveLength(1);
        response = events.at(-1).response;
        const output = response.output;
        expect(output).toBeDefined();
        expect(
          events
            .filter((event) => event.type === 'response.output_item.done')
            .map((event) => event.item)
        ).toMatchObject(output!);
        for (const event of events) {
          if (event.item) expect(event.item.id).toBe(output![event.output_index]?.id);
          if (event.item_id) expect(event.item_id).toBe(output![event.output_index]?.id);
        }
      } else {
        response = await client.createResponses(config, request, undefined, {}, pairModels);
      }

      expect(response).toMatchObject({
        id: 'resp_xai_native',
        model: 'xai/grok-4.3',
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'Checking the directory.' }] },
          { type: 'custom_tool_call', call_id: 'call_xai_exec', name: 'exec', input: 'pwd' },
        ],
      });
      expect(seenModel).toMatchObject({ api: 'openai-responses', id: 'grok-4.3', provider: 'xai' });
      expect(seenOptions?.apiKey).toBe('work-pair-access');
      expect(read.mock.calls.map(([providerId]) => providerId)).toEqual(['xai']);
      expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toMatchObject([
        {
          name: 'exec',
          parameters: {
            type: 'object',
            properties: { input: { type: 'string' } },
            required: ['input'],
          },
        },
      ]);
      expect((seenPayload as { input: unknown }).input).toEqual([userInput]);
      expect(seenPayload).toMatchObject({ model: 'grok-4.3' });
      const payloadTools = (seenPayload as { tools?: unknown }).tools;
      if (payloadTools !== undefined) {
        expect(payloadTools).toEqual([
          expect.objectContaining({
            type: 'function',
            name: 'exec',
            parameters: expect.objectContaining({
              type: 'object',
              properties: { input: { type: 'string' } },
              required: ['input'],
            }),
          }),
        ]);
      }
      expect(faux.state.callCount).toBe(1);
    }
  );

  it('serves configured uncatalogued xAI Responses through the existing Chat conversion and exact pair', async () => {
    const stock = xaiProvider();
    const modelId = 'xai/grok-openkit-uncatalogued-test';
    const credential: OAuthCredential = {
      type: 'oauth',
      access: 'work-pair-access',
      refresh: 'work-pair-refresh',
      expires: Date.now() + 3_600_000,
    };
    const read = vi.fn(async (providerId: string) =>
      providerId === 'xai' ? credential : undefined
    );
    const credentials: CredentialStore = {
      async list() {
        return [{ providerId: 'xai', type: 'oauth' }];
      },
      read,
      async modify() {
        throw new Error('The unexpired test credential must not refresh.');
      },
      async delete() {},
    };
    let seenModel: Model<string> | undefined;
    let seenOptions: StreamOptions | undefined;
    const faux = fauxProvider({
      api: 'openai-completions',
      provider: 'xai',
      models: [{ id: 'grok-4.3' }],
    });
    faux.setResponses([
      (_context, options, _state, model) => {
        seenModel = model;
        seenOptions = options;
        return fauxAssistantMessage('Grok response');
      },
    ]);
    const pairModels = createModels({ credentials });
    pairModels.setProvider({
      ...faux.provider,
      ...(stock.baseUrl !== undefined ? { baseUrl: stock.baseUrl } : {}),
      auth: { oauth: stock.auth.oauth! },
    });
    const profile = {
      displayName: 'xAI Work',
      id: 'xai-work',
      kind: 'oauth' as const,
      vendor: 'xai',
      models: [modelId],
      extensions: { openkit: { subscriptionAccount: { accountSlotId: 'work' } } },
    };
    const config = providerConfig({
      accountSlotId: 'work',
      adapterId: 'xai',
      apiKey: null,
      gatewayCapabilities: gatewayCapabilitiesForProfile(profile),
      id: profile.id,
      models: profile.models,
      modelMetadata: { [modelId]: { limit: { context: 360_000 } } },
      requiresApiKey: false,
      subscriptionProviderId: 'xai',
    });

    expect(pairModels.getModel('xai', 'grok-openkit-uncatalogued-test')).toBeUndefined();
    const response = await new PiAiGatewayClient().createResponses(
      config,
      { model: modelId, input: 'Hello' },
      undefined,
      {},
      pairModels
    );
    expect(response).toMatchObject({
      model: modelId,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Grok response' }] }],
    });
    expect(seenModel).toMatchObject({
      api: 'openai-completions',
      id: 'grok-openkit-uncatalogued-test',
      provider: 'xai',
      baseUrl: stock.baseUrl,
      contextWindow: 360_000,
    });
    expect(seenOptions?.apiKey).toBe('work-pair-access');
    expect(read.mock.calls.map(([providerId]) => providerId)).toEqual(['xai']);
    expect(faux.state.callCount).toBe(1);
    expect(pairModels.getModel('xai', 'grok-openkit-uncatalogued-test')).toBeUndefined();
  });

  it('clones a subscription pair model without mutating nested pair objects', async () => {
    const nestedCost = { cacheRead: 0.1, cacheWrite: 1, input: 1, output: 2 };
    const nestedInput: Array<'text'> = ['text'];
    let seenModel: Model<string> | undefined;
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      models: [
        {
          contextWindow: 100,
          cost: nestedCost,
          id: 'pair-local-codex',
          input: nestedInput,
        },
      ],
      provider: 'openai-codex',
    });
    const pairModels = createModels();
    pairModels.setProvider(faux.provider);
    const original = pairModels.getModel('openai-codex', 'pair-local-codex');
    faux.setResponses([
      (_context, _options, _state, model) => {
        seenModel = model;
        return fauxAssistantMessage('pair ok');
      },
    ]);

    await new PiAiGatewayClient().createChatCompletion(
      providerConfig({
        accountSlotId: 'work',
        adapterId: 'openai-codex',
        id: 'codex-work',
        modelMetadata: { 'pair-local-codex': { limit: { context: 8192 } } },
        models: ['pair-local-codex'],
        subscriptionProviderId: 'openai-codex',
      }),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'pair-local-codex' },
      undefined,
      {},
      pairModels
    );

    expect(seenModel).not.toBe(original);
    expect(seenModel?.contextWindow).toBe(8192);
    expect(original?.contextWindow).toBe(100);
    expect(original?.cost).toBe(nestedCost);
    expect(original?.input).toBe(nestedInput);
    expect(seenModel?.cost).not.toBe(nestedCost);
    expect(seenModel?.input).not.toBe(nestedInput);
    expect(seenModel?.cost).toEqual(nestedCost);
    expect(seenModel?.input).toEqual(['text']);
    if (seenModel?.cost) {
      seenModel.cost.input = 99;
    }
    (seenModel?.input as string[] | undefined)?.push('image');
    expect(nestedCost.input).toBe(1);
    expect(nestedInput).toEqual(['text']);
  });

  it('prices complete adapter rates with pi-ai calculateCost and omits fabricated USD when rates are incomplete', async () => {
    const completeRates = { cacheRead: 0.5, cacheWrite: 1.5, input: 1, output: 2 };
    let completeModel: Model<string> | undefined;
    const completeFaux = fauxProvider({
      models: [{ cost: completeRates, id: 'gpt-5.1' }],
      provider: 'openai',
    });
    const completeModels = createModels();
    completeModels.setProvider(completeFaux.provider);
    completeFaux.setResponses([
      (_context, _options, _state, model) => {
        completeModel = model;
        return fauxAssistantMessage('priced ok');
      },
    ]);
    const completeObserved: unknown[] = [];
    await new PiAiGatewayClient({ models: completeModels }).createChatCompletion(
      providerConfig({
        adapterId: 'openai',
        id: 'proxy-openai',
        models: ['gpt-5.1'],
      }),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'gpt-5.1' },
      (usage) => {
        completeObserved.push(usage);
      }
    );
    const completeUsage = completeObserved[0] as Usage;
    expect(completeModel).toBeTruthy();
    expect(completeUsage.cost.total).toBe(
      expectedAdapterCostTotal(completeModel as Model<string>, completeUsage)
    );
    expect(Number.isFinite(completeUsage.cost.total)).toBe(true);

    const incompleteProvider = providerConfig({
      adapterId: 'openai',
      id: 'proxy-openai',
      modelMetadata: { 'gpt-5.1': { cost: { input: 1 }, limit: { context: 8192 } } },
      models: ['gpt-5.1'],
    });
    const incompleteNonstream: unknown[] = [];
    const incompleteFaux = fauxProvider({
      models: [{ cost: { input: 1 } as Model<string>['cost'], id: 'gpt-5.1' }],
      provider: 'openai',
    });
    const incompleteModels = createModels();
    incompleteModels.setProvider(incompleteFaux.provider);
    incompleteFaux.setResponses([fauxAssistantMessage('incomplete nonstream')]);
    await new PiAiGatewayClient({ models: incompleteModels }).createChatCompletion(
      incompleteProvider,
      {
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-5.1',
      },
      (usage) => {
        incompleteNonstream.push(usage);
      }
    );
    expect(incompleteNonstream[0]).toEqual(
      expect.objectContaining({
        input: expect.any(Number),
        output: expect.any(Number),
      })
    );
    expect(incompleteNonstream[0]).not.toHaveProperty('cost');

    const streamFaux = fauxProvider({
      models: [{ cost: { input: 1 } as Model<string>['cost'], id: 'gpt-5.1' }],
      provider: 'openai',
    });
    const streamModels = createModels();
    streamModels.setProvider(streamFaux.provider);
    streamFaux.setResponses([fauxAssistantMessage('incomplete stream')]);
    const incompleteStream: unknown[] = [];
    const stream = await new PiAiGatewayClient({ models: streamModels }).createChatCompletionStream(
      providerConfig({
        adapterId: 'openai',
        id: 'proxy-openai',
        modelMetadata: { 'gpt-5.1': { cost: { input: 1 }, limit: { context: 8192 } } },
        models: ['gpt-5.1'],
      }),
      {
        messages: [{ content: 'Hello', role: 'user' }],
        model: 'gpt-5.1',
        stream: true,
      },
      (usage) => {
        incompleteStream.push(usage);
      }
    );
    await new Response(stream).text();
    expect(incompleteStream[0]).toEqual(
      expect.objectContaining({
        input: expect.any(Number),
        output: expect.any(Number),
      })
    );
    expect(incompleteStream[0]).not.toHaveProperty('cost');

    const nativeFaux = fauxProvider({
      api: 'openai-codex-responses',
      models: [
        {
          cost: { input: 1 } as Model<string>['cost'],
          id: 'gpt-5.1-codex',
        },
      ],
      provider: 'openai-codex',
    });
    const nativeModels = createModels();
    nativeModels.setProvider(nativeFaux.provider);
    nativeFaux.setResponses([fauxAssistantMessage('incomplete native')]);
    const incompleteNative: unknown[] = [];
    await new PiAiGatewayClient().createResponses(
      providerConfig({
        accountSlotId: 'work',
        adapterId: 'openai-codex',
        apiKey: null,
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-work',
        models: ['gpt-5.1-codex'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: [{ content: [{ text: 'Hello', type: 'input_text' }], role: 'user' }],
        model: 'gpt-5.1-codex',
      },
      (usage) => {
        incompleteNative.push(usage);
      },
      {},
      nativeModels
    );
    expect(incompleteNative[0]).toEqual(
      expect.objectContaining({
        input: expect.any(Number),
        output: expect.any(Number),
      })
    );
    expect(incompleteNative[0]).not.toHaveProperty('cost');
  });

  it('uses native Codex Responses and preserves tools, history, reasoning, and usage', async () => {
    let seenContext: TranscriptContext | undefined;
    let seenModel: Model<string> | undefined;
    let seenOptions: (StreamOptions & Record<string, unknown>) | undefined;
    let seenPayload: unknown;
    const turnStates: string[] = [];
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const originalProvider = models.getProvider('openai-codex');
    faux.setResponses([
      async (context, options, _state, model) => {
        seenContext = context;
        seenModel = model;
        seenOptions = options as StreamOptions & Record<string, unknown>;
        seenPayload = await options?.onPayload?.(
          {
            input: [],
            model: 'gpt-5.6-sol',
            reasoning: { effort: 'high', summary: 'detailed' },
          },
          model
        );
        await options?.onResponse?.(
          {
            headers: { 'x-codex-turn-state': 'wrong-model-state' },
            status: 200,
          },
          { ...model, id: 'wrong-model' }
        );
        await options?.onResponse?.(
          {
            headers: { 'x-codex-turn-state': 'failed-state' },
            status: 401,
          },
          model
        );
        await options?.onResponse?.(
          {
            headers: { 'x-codex-turn-state': 'accepted-state' },
            status: 200,
          },
          model
        );
        return fauxAssistantMessage(
          [
            fauxThinking('Need the tool.'),
            fauxText('Calling search.'),
            fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_codex' }),
          ],
          { responseId: 'resp_codex_native', stopReason: 'toolUse' }
        );
      },
    ]);
    const client = new PiAiGatewayClient();
    const createResponses = client.createResponses.bind(client) as unknown as (
      provider: ResolvedLLMProviderConfig,
      request: OpenAICompatibleResponsesRequest,
      onUsage: Parameters<PiAiGatewayClient['createResponses']>[2],
      transport: Parameters<PiAiGatewayClient['createResponses']>[3],
      pairModels: typeof models
    ) => Promise<OpenAICompatibleResponsesResponse>;
    const observedUsage: unknown[] = [];
    const response = await createResponses(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        displayName: 'OpenAI Codex',
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        instructions: 'Use the documentation tool.',
        input: [
          {
            role: 'user',
            content: [{ type: 'input_text', text: 'Find OpenKit.' }],
          },
          {
            type: 'function_call',
            call_id: 'call_previous',
            name: 'search_docs',
            arguments: '{"query":"previous"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_previous',
            output: 'Previous result',
          },
        ],
        model: 'openai-codex/gpt-5.6-sol',
        prompt_cache_key: 'hashed-cache-key',
        prompt_cache_retention: 'long',
        reasoning: { context: 'all_turns', effort: 'high', summary: 'detailed' },
        tool_choice: 'required',
        tools: [
          {
            type: 'function',
            name: 'search_docs',
            description: 'Search documentation.',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
          },
        ],
      },
      (usage) => {
        observedUsage.push(usage);
      },
      {
        codexTurnState: 'previous-state',
        onCodexTurnState: (turnState) => turnStates.push(turnState),
      },
      models
    );

    expect(models.getProvider('openai-codex')).toBe(originalProvider);
    expect(seenModel).toMatchObject({
      api: 'openai-codex-responses',
      id: 'gpt-5.6-sol',
      provider: 'openai-codex',
    });
    expect({
      ...seenContext,
      messages: seenContext?.messages.filter((message) => message.role !== 'system'),
    }).toMatchObject({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Find OpenKit.' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_previous',
              name: 'search_docs',
              arguments: { query: 'previous' },
            },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call_previous',
          toolName: 'search_docs',
          content: [{ type: 'text', text: 'Previous result' }],
        },
      ],
    });
    expect(getCurrentSystemPrompt(seenContext!.messages)).toBe('Use the documentation tool.');
    expect(getCurrentTools(seenContext!.messages)).toMatchObject([
      { name: 'search_docs', parameters: { required: ['query'] } },
    ]);
    expect(seenOptions).toMatchObject({
      cacheRetention: 'long',
      headers: { 'x-codex-turn-state': 'previous-state' },
      reasoningEffort: 'high',
      reasoningSummary: 'detailed',
      sessionId: 'hashed-cache-key',
      toolChoice: 'required',
      transport: 'sse',
    });
    expect(seenPayload).toMatchObject({
      reasoning: { context: 'all_turns', effort: 'high', summary: 'detailed' },
    });
    expect(response).toMatchObject({
      id: 'resp_codex_native',
      model: 'openai-codex/gpt-5.6-sol',
      object: 'response',
      output: [
        { type: 'reasoning' },
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'Calling search.' }],
        },
        {
          type: 'function_call',
          call_id: 'call_codex',
          name: 'search_docs',
          arguments: '{"query":"OpenKit"}',
        },
      ],
      status: 'completed',
      usage: expect.objectContaining({
        input_tokens: expect.any(Number),
        input_tokens_details: { cached_tokens: expect.any(Number) },
        output_tokens: expect.any(Number),
        total_tokens: expect.any(Number),
      }),
    });
    expect(observedUsage).toEqual([expect.objectContaining({ cacheRead: expect.any(Number) })]);
    expect(turnStates).toEqual(['accepted-state']);
  });

  it('preserves the exact Codex Responses Lite tool prefix as callable tools', async () => {
    let seenContext: TranscriptContext | undefined;
    let seenPayload: unknown;
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const additionalTools = {
      role: 'developer',
      tools: [
        { type: 'custom', name: 'exec', description: 'Run a command.', format: { type: 'text' } },
        {
          type: 'function',
          name: 'wait',
          description: 'Wait for work.',
          parameters: { type: 'object', properties: {} },
          strict: false,
        },
        {
          type: 'namespace',
          name: 'collaboration',
          description: 'Coordinate work.',
          tools: [{ type: 'function', name: 'send_message', parameters: { type: 'object' } }],
        },
      ],
      type: 'additional_tools',
    } as const;
    const userInput = {
      role: 'user',
      content: [{ type: 'input_text', text: 'Delegate this task.' }],
    } as const;
    const expectedAdditionalTools = structuredClone(additionalTools);
    const expectedUserInput = structuredClone(userInput);
    faux.setResponses([
      async (context, options, _state, model) => {
        seenContext = context;
        seenPayload = await options?.onPayload?.(
          { input: [userInput], model: 'gpt-5.6-sol' },
          model
        );
        return fauxAssistantMessage('Done.');
      },
    ]);

    await new PiAiGatewayClient().createResponses(
      providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-team',
        models: ['openai-codex/gpt-5.6-sol'],
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      {
        input: [additionalTools, userInput],
        model: 'openai-codex/gpt-5.6-sol',
        tools: [],
      },
      undefined,
      {},
      models
    );

    expect({
      ...seenContext,
      messages: seenContext?.messages.filter((message) => message.role !== 'system'),
    }).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Delegate this task.' }] }],
    });
    expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toMatchObject([
      { name: 'exec', parameters: { properties: { input: { type: 'string' } } } },
      { name: 'wait', constrainedSampling: false },
    ]);
    expect(seenPayload).toEqual({
      input: [expectedAdditionalTools, expectedUserInput],
      model: 'gpt-5.6-sol',
      tools: expectedAdditionalTools.tools,
    });
  });

  it.each(['at_01234567-89ab-5def-8abc-0123456789ab', 'at_01a19111-cab6-7a43-b046-6d06765a54c2'])(
    'preserves the Codex canonical prefix and namespaced custom-tool semantics (%s)',
    async (id) => {
      let seenContext: TranscriptContext | undefined;
      let seenPayload: unknown;
      const faux = fauxProvider({
        api: 'openai-codex-responses',
        provider: 'openai-codex',
        models: [{ id: 'gpt-5.6-sol', reasoning: true }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      const additionalTools = {
        id,
        role: 'developer',
        tools: [
          {
            description: 'Local callable tools.',
            name: 'functions',
            tools: [
              {
                description: 'Run a command.',
                format: { type: 'text' },
                name: 'exec',
                type: 'custom',
              },
            ],
            type: 'namespace',
          },
        ],
        type: 'additional_tools',
      } as const;
      const userInput = {
        role: 'user',
        content: [{ type: 'input_text', text: 'Run the check.' }],
      } as const;
      const expectedAdditionalTools = structuredClone(additionalTools);
      const expectedUserInput = structuredClone(userInput);
      faux.setResponses([
        async (context, options, _state, model) => {
          seenContext = context;
          seenPayload = await options?.onPayload?.(
            { input: [userInput], model: 'gpt-5.6-sol' },
            model
          );
          return fauxAssistantMessage(
            { ...fauxToolCall('exec', { input: 'text(true);' }), namespace: 'functions' },
            { stopReason: 'toolUse' }
          );
        },
      ]);

      const response = await new PiAiGatewayClient().createResponses(
        providerConfig({
          accountSlotId: 'team',
          adapterId: 'openai-codex',
          apiKey: null,
          gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
          id: 'codex-team',
          models: ['openai-codex/gpt-5.6-sol'],
          requiresApiKey: false,
          subscriptionProviderId: 'openai-codex',
        } as Partial<ResolvedLLMProviderConfig>),
        {
          input: [additionalTools, userInput],
          model: 'openai-codex/gpt-5.6-sol',
          tools: [],
        },
        undefined,
        {},
        models
      );

      expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toEqual([]);
      expect(seenPayload).toEqual({
        input: [expectedAdditionalTools, expectedUserInput],
        model: 'gpt-5.6-sol',
        tools: expectedAdditionalTools.tools,
      });
      expect(response.output).toContainEqual(
        expect.objectContaining({
          input: 'text(true);',
          name: 'exec',
          namespace: 'functions',
          type: 'custom_tool_call',
        })
      );
    }
  );

  it('rejects an undeclared provider tool call instead of publishing it', async () => {
    const faux = fauxProvider({
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      models: [{ id: 'gpt-5.6-sol', reasoning: true }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('undeclared', {}), { stopReason: 'toolUse' }),
    ]);

    await expect(
      new PiAiGatewayClient().createResponses(
        providerConfig({
          accountSlotId: 'team',
          adapterId: 'openai-codex',
          apiKey: null,
          gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
          id: 'codex-team',
          models: ['openai-codex/gpt-5.6-sol'],
          requiresApiKey: false,
          subscriptionProviderId: 'openai-codex',
        } as Partial<ResolvedLLMProviderConfig>),
        {
          input: [
            {
              role: 'developer',
              tools: [{ name: 'declared', parameters: { type: 'object' }, type: 'function' }],
              type: 'additional_tools',
            },
            { content: 'Call one tool.', role: 'user' },
          ],
          model: 'openai-codex/gpt-5.6-sol',
          tools: [],
        },
        undefined,
        {},
        models
      )
    ).rejects.toBeInstanceOf(GatewayInvalidModelOutputError);
  });

  it.each(['gpt-5.6-sol', 'gpt-6-astra'])(
    'preserves stock Codex tool search for %s',
    async (apiModelId) => {
      const accessToken = [
        'e30',
        Buffer.from(
          JSON.stringify({
            'https://api.openai.com/auth': { chatgpt_account_id: 'account-search' },
          })
        ).toString('base64url'),
        'signature',
      ].join('.');
      const credential: OAuthCredential = {
        access: accessToken,
        expires: Date.now() + 60 * 60_000,
        refresh: 'refresh-search',
        type: 'oauth',
      };
      const credentials: CredentialStore = {
        async delete() {},
        async list() {
          return [{ providerId: 'openai-codex', type: 'oauth' }];
        },
        async modify(_providerId, fn) {
          return fn(credential);
        },
        async read() {
          return credential;
        },
      };
      const models = createModels({ credentials });
      models.setProvider(openaiCodexProvider());
      const searchCall = {
        arguments: '{"query":"local tools","limit":2}',
        call_id: 'call_search',
        id: 'fc_search',
        name: WORKER_CLIENT_TOOL_SEARCH_FUNCTION,
        namespace: 'functions',
        status: 'completed',
        type: 'function_call',
      } as const;
      const secondSearchCall = {
        arguments: '{"query":"more local tools","limit":1}',
        call_id: 'call_search_again',
        id: 'fc_search_again',
        name: WORKER_CLIENT_TOOL_SEARCH_FUNCTION,
        status: 'completed',
        type: 'function_call',
      } as const;
      const discoveredFunctionCall = {
        arguments: '{"task_name":"inspect"}',
        call_id: 'call_discovered_function',
        id: 'fc_discovered_function',
        name: 'send_message',
        namespace: 'collaboration',
        status: 'completed',
        type: 'function_call',
      } as const;
      const discoveredCustomCall = {
        call_id: 'call_discovered_custom',
        id: 'ctc_discovered_custom',
        input: 'text(true);',
        name: 'run',
        namespace: 'shell',
        status: 'completed',
        type: 'custom_tool_call',
      } as const;
      const responseBody = (items: readonly Record<string, unknown>[]): string => {
        const events: Record<string, unknown>[] = [
          {
            response: { id: 'resp_search', model: apiModelId, output: [], status: 'in_progress' },
            type: 'response.created',
          },
        ];
        items.forEach((item, outputIndex) => {
          if (item.type === 'function_call') {
            events.push(
              {
                item: { ...item, arguments: '', status: 'in_progress' },
                output_index: outputIndex,
                type: 'response.output_item.added',
              },
              {
                call_id: item.call_id,
                delta: item.arguments,
                output_index: outputIndex,
                type: 'response.function_call_arguments.delta',
              },
              { item, output_index: outputIndex, type: 'response.output_item.done' }
            );
          } else {
            events.push(
              {
                item: { ...item, input: '', status: 'in_progress' },
                output_index: outputIndex,
                type: 'response.output_item.added',
              },
              {
                delta: item.input,
                output_index: outputIndex,
                type: 'response.custom_tool_call_input.delta',
              },
              { item, output_index: outputIndex, type: 'response.output_item.done' }
            );
          }
        });
        events.push({
          response: {
            id: 'resp_search',
            model: apiModelId,
            output: items,
            status: 'completed',
            usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
          },
          type: 'response.completed',
        });
        return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`;
      };
      const upstreamRequests: Record<string, unknown>[] = [];
      const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const requestBody = Buffer.from(init?.body as Uint8Array);
        const decodedBody =
          new Headers(init?.headers).get('content-encoding') === 'zstd'
            ? zstdDecompressSync(requestBody)
            : requestBody;
        upstreamRequests.push(JSON.parse(decodedBody.toString()) as Record<string, unknown>);
        const callIndex = upstreamRequests.length - 1;
        return new Response(
          callIndex === 0
            ? responseBody([searchCall])
            : responseBody([secondSearchCall, discoveredFunctionCall, discoveredCustomCall]),
          { headers: { 'content-type': 'text/event-stream' }, status: 200 }
        );
      });
      vi.stubGlobal('fetch', fetchMock);
      const rootFunction = {
        description: 'Root function sharing the exec name.',
        name: 'exec',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
        type: 'function',
      } as const;
      const namespacedCustom = {
        description: 'Namespaced custom tool sharing the exec name.',
        format: { type: 'text' },
        name: 'exec',
        type: 'custom',
      } as const;
      const additionalTools = {
        id: 'at_01234567-89ab-5def-8abc-0123456789ab',
        role: 'developer',
        tools: [
          {
            description: 'Search local callable tools.',
            execution: 'client',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string' }, limit: { type: 'number' } },
              required: ['query'],
            },
            type: 'tool_search',
          },
          rootFunction,
          {
            description: 'Namespaced local callable tools.',
            name: 'shell',
            tools: [namespacedCustom],
            type: 'namespace',
          },
        ],
        type: 'additional_tools',
      } as const;
      const discoveredTools = [
        {
          description: 'Coordinate discovered work.',
          name: 'collaboration',
          tools: [
            {
              defer_loading: true,
              description: 'Send one message.',
              name: 'send_message',
              parameters: { type: 'object', properties: { task_name: { type: 'string' } } },
              type: 'function',
            },
          ],
          type: 'namespace',
        },
        {
          description: 'Discovered shell tools.',
          name: 'shell',
          tools: [
            {
              defer_loading: true,
              description: 'Run source text.',
              format: { type: 'text' },
              name: 'run',
              type: 'custom',
            },
          ],
          type: 'namespace',
        },
      ] as const;
      const nullableReasoning = {
        content: null,
        encrypted_content: null,
        id: 'rs_nullable_content',
        summary: [{ text: 'Retain the native reasoning item.', type: 'summary_text' }],
        type: 'reasoning',
      } as const;
      const phasedMessage = {
        content: [{ text: 'Preserve this output phase.', type: 'output_text' }],
        id: 'msg_phase',
        phase: 'commentary',
        role: 'assistant',
        type: 'message',
      } as const;
      const provider = providerConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-team',
        models: [`openai-codex/${apiModelId}`],
        modelMetadata: {
          [`openai-codex/${apiModelId}`]: {
            limit: { context: 256_000, output: 128_000 },
            reasoning: true,
          },
        },
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>);
      const client = new PiAiGatewayClient();

      try {
        const first = await client.createResponses(
          provider,
          {
            input: [
              additionalTools,
              { content: 'Retain this input-scoped instruction.', role: 'developer' },
              { content: 'Find local tools.', role: 'user' },
            ],
            instructions: 'Retain this request instruction.',
            model: `openai-codex/${apiModelId}`,
            tools: [],
          },
          undefined,
          {},
          models
        );
        expect(upstreamRequests[0]?.model).toBe(apiModelId);
        const publicSearchCall = first.output?.[0];
        expect(publicSearchCall).toEqual({
          arguments: { query: 'local tools', limit: 2 },
          call_id: 'call_search',
          execution: 'client',
          id: 'fc_search',
          status: 'completed',
          type: 'tool_search_call',
        });

        const stream = await client.createResponsesStream(
          provider,
          {
            input: [
              additionalTools,
              { content: 'Use the discovered tools.', role: 'user' },
              nullableReasoning,
              phasedMessage,
              {
                arguments: '{"command":"pwd"}',
                call_id: 'call_root_exec',
                id: 'fc_root_exec',
                name: 'exec',
                type: 'function_call',
              },
              { call_id: 'call_root_exec', output: '/workspace', type: 'function_call_output' },
              {
                call_id: 'call_namespaced_exec',
                id: 'ctc_namespaced_exec',
                input: 'text(false);',
                name: 'exec',
                namespace: 'shell',
                type: 'custom_tool_call',
              },
              {
                call_id: 'call_namespaced_exec',
                output: 'false',
                type: 'custom_tool_call_output',
              },
              publicSearchCall,
              {
                call_id: 'call_search',
                execution: 'client',
                status: 'completed',
                tools: discoveredTools,
                type: 'tool_search_output',
              },
            ],
            model: `openai-codex/${apiModelId}`,
            stream: true,
            tools: [],
          },
          undefined,
          {},
          models
        );
        const body = await new Response(stream).text();
        const events = body
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              item: expect.objectContaining({
                arguments: { query: 'more local tools', limit: 1 },
                call_id: 'call_search_again',
                execution: 'client',
                type: 'tool_search_call',
              }),
              type: 'response.output_item.done',
            }),
            expect.objectContaining({
              item: expect.objectContaining({
                arguments: '{"task_name":"inspect"}',
                name: 'send_message',
                namespace: 'collaboration',
                type: 'function_call',
              }),
              type: 'response.output_item.done',
            }),
            expect.objectContaining({
              item: expect.objectContaining({
                input: 'text(true);',
                name: 'run',
                namespace: 'shell',
                type: 'custom_tool_call',
              }),
              type: 'response.output_item.done',
            }),
          ])
        );
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const firstRequest = upstreamRequests[0];
        const firstInput = firstRequest?.input as readonly Record<string, unknown>[];
        const secondInput = upstreamRequests[1]?.input as readonly Record<string, unknown>[];
        expect(firstRequest?.instructions).toBe('Retain this request instruction.');
        expect(firstInput).toEqual([
          {
            ...additionalTools,
            tools: [
              {
                description: 'Search local callable tools.',
                name: WORKER_CLIENT_TOOL_SEARCH_FUNCTION,
                parameters: additionalTools.tools[0].parameters,
                type: 'function',
              },
              rootFunction,
              {
                description: 'Namespaced local callable tools.',
                name: 'shell',
                tools: [namespacedCustom],
                type: 'namespace',
              },
            ],
          },
          { content: 'Retain this input-scoped instruction.', role: 'developer' },
          { content: 'Find local tools.', role: 'user' },
        ]);
        expect(secondInput).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              call_id: 'call_root_exec',
              name: 'exec',
              type: 'function_call',
            }),
            expect.objectContaining({
              call_id: 'call_namespaced_exec',
              name: 'exec',
              namespace: 'shell',
              type: 'custom_tool_call',
            }),
            expect.objectContaining({
              call_id: 'call_search',
              name: WORKER_CLIENT_TOOL_SEARCH_FUNCTION,
              type: 'function_call',
            }),
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Retain the native reasoning item.' }],
            },
            phasedMessage,
          ])
        );
        const searchResultIndex = secondInput.findIndex(
          (item) => item.type === 'function_call_output' && item.call_id === 'call_search'
        );
        expect(secondInput[searchResultIndex + 1]).toEqual({
          role: 'developer',
          tools: discoveredTools.map((namespace) => ({
            ...namespace,
            tools: namespace.tools.map(({ defer_loading: _deferLoading, ...tool }) => tool),
          })),
          type: 'additional_tools',
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it.each([
    [false, 'functions', false],
    [true, 'functions', false],
    [false, 'mcp__openkit', false],
    [true, 'mcp__openkit', false],
    [false, 'functions', true],
    [true, 'functions', true],
    [false, 'mcp__openkit', true],
    [true, 'mcp__openkit', true],
  ] as const)(
    'preserves a Responses function loop (stream=%s, namespace=%s, anchored=%s)',
    async (stream, namespace, anchored) => {
      const contexts: TranscriptContext[] = [];
      const faux = fauxProvider({
        api: 'openai-completions',
        provider: 'openrouter',
        models: [{ id: 'stealth/ox-alpha' }],
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        async (context) => {
          contexts.push(context);
          return fauxAssistantMessage(
            [
              fauxToolCall(
                getCurrentTools(context.messages)[0]!.name,
                { path: 'README.md' },
                { id: 'call_read' }
              ),
            ],
            { stopReason: 'toolUse' }
          );
        },
        async (context) => {
          contexts.push(context);
          return fauxAssistantMessage([fauxText('Verified.')]);
        },
      ]);
      const provider = providerConfig({
        adapterId: 'openrouter',
        apiKey: 'test-secret',
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
        id: 'openrouter-a1',
        models: ['stealth/ox-alpha'],
      });
      const client = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      });
      const request = {
        model: 'stealth/ox-alpha',
        instructions: 'Be precise.',
        input: [
          { role: 'developer', content: 'Keep this instruction.' },
          { role: 'user', content: 'Read README.md.' },
        ],
        tools: [
          {
            type: 'namespace',
            name: namespace as string,
            description: 'Workspace tools.',
            tools: [
              {
                type: 'function',
                name: 'read_file',
                description: 'Read a file.',
                parameters: { type: 'object', properties: { path: { type: 'string' } } },
              },
            ],
          },
        ],
      };
      if (namespace !== 'functions')
        request.tools.push({ ...request.tools[0]!, name: 'another_namespace' });
      const wireRequest = anchored
        ? {
            ...request,
            tools: [],
            input: [
              { type: 'additional_tools', role: 'developer', tools: request.tools },
              ...request.input,
            ],
          }
        : request;
      let call: Record<string, unknown>;
      if (stream) {
        const body = await new Response(
          await client.createResponsesStream(provider, { ...wireRequest, stream: true }, { models })
        ).text();
        const events = body
          .split('\n')
          .filter((line) => line.startsWith('data: {'))
          .map((line) => JSON.parse(line.slice(6)));
        call = events.find(
          (event) =>
            event.type === 'response.output_item.done' && event.item?.type === 'function_call'
        ).item;
        expect(
          events.find((event) => event.type === 'response.completed').response.output
        ).toContainEqual(call);
        expect(
          events.find(
            (event) =>
              event.type === 'response.output_item.added' && event.item?.type === 'function_call'
          ).item
        ).toMatchObject({ name: 'read_file', ...(namespace === 'functions' ? {} : { namespace }) });
        expect(
          events.find((event) => event.type === 'response.function_call_arguments.done').name
        ).toBe('read_file');
      } else {
        const response = await client.createResponses(provider, wireRequest, { models });
        expect(response.output).toBeDefined();
        call = response.output!.find((item) => item.type === 'function_call')!;
      }
      expect(call).toMatchObject({
        type: 'function_call',
        name: 'read_file',
        call_id: 'call_read',
        arguments: '{"path":"README.md"}',
      });
      expect(call.namespace ?? 'functions').toBe(namespace);
      const response = await client.createResponses(
        provider,
        {
          ...wireRequest,
          input: [
            ...wireRequest.input,
            { ...call, namespace },
            { type: 'function_call_output', call_id: call.call_id, output: 'File contents.' },
          ],
        },
        { models }
      );
      expect(response.output).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'message',
            content: [expect.objectContaining({ text: 'Verified.' })],
          }),
        ])
      );
      expect(contexts).toHaveLength(2);
      expect(getCurrentSystemPrompt(contexts[0]!.messages)).toBe(
        'Be precise.\n\nKeep this instruction.'
      );
      const providerName = getCurrentTools(contexts[0]!.messages)[0]!.name;
      expect(providerName).toMatch(/^[a-zA-Z0-9_]{1,64}$/);
      if (namespace !== 'functions') {
        expect(getCurrentTools(contexts[0]!.messages)[0]!.description).toContain(
          `${namespace}.read_file`
        );
      }
      expect(new Set(getCurrentTools(contexts[0]!.messages).map((tool) => tool.name)).size).toBe(
        request.tools.length
      );
      expect(getCurrentTools(contexts[0]!.messages)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: providerName,
            description: expect.stringContaining('Workspace tools.\n\nRead a file.'),
          }),
        ])
      );
      expect(contexts[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            content: [
              expect.objectContaining({
                type: 'toolCall',
                id: expect.stringContaining('call_read'),
                name: providerName,
                arguments: { path: 'README.md' },
              }),
            ],
          }),
        ])
      );
      expect(contexts[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'toolResult',
            toolName: providerName,
            content: [{ type: 'text', text: 'File contents.' }],
          }),
        ])
      );
      for (const tools of [
        [{ ...request.tools[0], name: 'functions' }, request.tools[0]!.tools[0]],
        [{ type: 'custom', name: 'patch', format: { type: 'text' } }],
        [request.tools[0]!, { ...request.tools[0]!.tools[0]!, name: providerName }],
      ]) {
        await expect(
          client.createResponses(provider, { ...request, tools }, { models })
        ).rejects.toThrow(GatewayUnsupportedFeatureError);
      }
      expect(contexts).toHaveLength(2);
      faux.setResponses([
        async () =>
          fauxAssistantMessage([fauxToolCall('undeclared', {}, { id: 'bad_call' })], {
            stopReason: 'toolUse',
          }),
      ]);
      if (stream) {
        await expect(
          new Response(
            await client.createResponsesStream(
              provider,
              { ...wireRequest, stream: true },
              { models }
            )
          ).text()
        ).rejects.toThrow('undeclared provider tool output');
      } else {
        await expect(client.createResponses(provider, wireRequest, { models })).rejects.toThrow(
          'undeclared provider tool output'
        );
      }
    }
  );

  it('advertises function-only additional_tools when bridging Responses through Chat Completions', async () => {
    let seenContext: TranscriptContext | undefined;
    let seenOptions: (StreamOptions & Record<string, unknown>) | undefined;
    let seenPayload: unknown;
    const faux = fauxProvider({
      api: 'openai-completions',
      provider: 'openrouter',
      models: [{ id: 'stealth/ox-alpha', reasoning: true }],
      tokensPerSecond: 100,
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const additionalTools = {
      role: 'developer',
      tools: [
        {
          description: 'Run code.',
          name: 'exec',
          parameters: { properties: { input: { type: 'string' } }, type: 'object' },
          strict: false,
          type: 'function',
        },
      ],
      type: 'additional_tools',
    } as const;
    faux.setResponses([
      async (context, options, _state, model) => {
        seenContext = context;
        seenOptions = options as StreamOptions & Record<string, unknown>;
        seenPayload = await options?.onPayload?.(
          { model: 'stealth/ox-alpha', parallel_tool_calls: true },
          model
        );
        return fauxAssistantMessage(
          [
            fauxThinking('Need the tool.'),
            fauxText('Working.'),
            fauxToolCall('exec', { input: 'text(true);' }, { id: 'call_exec' }),
          ],
          { stopReason: 'toolUse' }
        );
      },
    ]);

    const stream = await new PiAiGatewayClient({ models }).createResponsesStream(
      providerConfig({
        adapterId: 'openrouter',
        apiKey: 'openrouter-secret',
        displayName: 'OpenRouter',
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
        id: 'openrouter-a1',
        models: ['stealth/ox-alpha'],
      }),
      {
        include: ['reasoning.encrypted_content'],
        input: [
          additionalTools,
          { role: 'user', content: [{ type: 'input_text', text: 'Run the check.' }] },
        ],
        model: 'stealth/ox-alpha',
        parallel_tool_calls: false,
        reasoning: { effort: 'high' },
        store: false,
        stream: true,
        tool_choice: 'auto',
        tools: [],
      },
      undefined,
      {},
      models
    );

    const body = await new Response(stream).text();
    expect({
      ...seenContext,
      messages: seenContext?.messages.filter((message) => message.role !== 'system'),
    }).toMatchObject({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Run the check.' }] }],
    });
    expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toEqual([
      expect.objectContaining({
        description: 'Run code.',
        name: 'exec',
      }),
    ]);
    expect(seenOptions).toMatchObject({
      apiKey: 'openrouter-secret',
      reasoningEffort: 'high',
      toolChoice: 'auto',
    });
    expect(seenOptions?.samplingParams).toEqual({ parallel_tool_calls: false });
    expect(seenPayload).toBeUndefined();
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
    expect(events.map((event) => event.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.reasoning_summary_part.added',
      'response.reasoning_summary_text.delta',
      'response.reasoning_summary_text.done',
      'response.reasoning_summary_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
    ]);
    expect(events.map((event) => event.sequence_number)).toEqual(
      events.map((_event, index) => index)
    );
    expect(events[3]).toMatchObject({
      item_id: expect.stringMatching(/^reasoning_[0-9a-f-]+_0$/),
      summary_index: 0,
    });
    expect(events[9]).toMatchObject({
      content_index: 0,
      item_id: expect.stringMatching(/^message_[0-9a-f-]+_1$/),
    });
    expect(events[14]).toMatchObject({ item_id: 'call_exec' });
    expect(events[15]).toMatchObject({
      arguments: '{"input":"text(true);"}',
      item_id: 'call_exec',
    });
    expect(body).toContain('text(true);');
    expect(body).toContain('data: [DONE]');
    expect(events.some((event) => event.type === 'response.custom_tool_call_input.done')).toBe(
      false
    );
  });

  it('does not require an encrypted reasoning capsule for a chat provider field marker', async () => {
    const faux = fauxProvider({
      api: 'openai-completions',
      provider: 'openrouter',
      models: [{ id: 'stealth/ox-alpha', reasoning: true }],
    });
    const message = fauxAssistantMessage(
      [
        fauxThinking('Provider reasoning summary.'),
        fauxToolCall('exec', { input: 'text(true);' }, { id: 'call_exec' }),
      ],
      { stopReason: 'toolUse' }
    );
    const reasoning = message.content[0];
    const toolCall = message.content[1];
    if (reasoning?.type !== 'thinking' || toolCall?.type !== 'toolCall') {
      throw new Error('Invalid reasoning marker fixture');
    }
    reasoning.thinkingSignature = 'reasoning_content';
    // The stock faux stream drops thinkingSignature from partial events. Emit the exact
    // semantic events produced by pi-ai's OpenAI-compatible parser for this boundary.
    Object.assign(faux.provider, {
      stream: () => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const base = { ...message, content: [], stopReason: 'pending' as const };
          stream.push({ type: 'start', partial: base });
          stream.push({
            type: 'thinking_start',
            contentIndex: 0,
            partial: { ...base, content: [{ ...reasoning, thinking: '' }] },
          });
          stream.push({
            type: 'thinking_delta',
            contentIndex: 0,
            delta: reasoning.thinking,
            partial: { ...base, content: [reasoning] },
          });
          stream.push({
            type: 'thinking_end',
            contentIndex: 0,
            content: reasoning.thinking,
            partial: { ...base, content: [reasoning] },
          });
          stream.push({
            type: 'toolcall_start',
            contentIndex: 1,
            partial: { ...base, content: [reasoning, { ...toolCall, arguments: {} }] },
          });
          stream.push({
            type: 'toolcall_delta',
            contentIndex: 1,
            delta: JSON.stringify(toolCall.arguments),
            partial: { ...base, content: [reasoning, toolCall] },
          });
          stream.push({
            type: 'toolcall_end',
            contentIndex: 1,
            toolCall,
            partial: { ...base, content: [reasoning, toolCall] },
          });
          stream.push({ type: 'done', reason: 'toolUse', message });
          stream.end(message);
        });
        return stream;
      },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    const observedUsage: unknown[] = [];
    const resolvedProvider = providerConfig({
      adapterId: 'openrouter',
      apiKey: 'openrouter-secret',
      displayName: 'OpenRouter',
      gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
      id: 'openrouter-a1',
      models: ['stealth/ox-alpha'],
    });
    const request: Parameters<PiAiGatewayClient['createResponsesStream']>[1] = {
      include: ['reasoning.encrypted_content'],
      input: [
        {
          role: 'developer',
          tools: [
            {
              description: 'Run code.',
              name: 'exec',
              parameters: { properties: { input: { type: 'string' } }, type: 'object' },
              strict: false,
              type: 'function',
            },
          ],
          type: 'additional_tools',
        },
        { role: 'user', content: [{ type: 'input_text', text: 'Run the check.' }] },
      ],
      model: 'stealth/ox-alpha',
      store: false,
      stream: true,
      tools: [],
    };
    const client = new PiAiGatewayClient({ models });

    const stream = await client.createResponsesStream(
      resolvedProvider,
      request,
      (usage) => {
        observedUsage.push(usage);
      },
      {},
      models
    );

    const body = await new Response(stream).text();
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
    const completedReasoning = events
      .filter((event) => event.type === 'response.output_item.done')
      .map((event) => event.item)
      .find(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          (item as Record<string, unknown>).type === 'reasoning'
      ) as Record<string, unknown> | undefined;

    expect(completedReasoning).toMatchObject({
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: 'Provider reasoning summary.' }],
    });
    expect(completedReasoning).not.toHaveProperty('encrypted_content');
    expect(events.map((event) => event.type)).toContain('response.function_call_arguments.done');
    expect(events.at(-1)?.type).toBe('response.completed');
    expect(body).toContain('data: [DONE]');
    expect(observedUsage).toHaveLength(1);

    reasoning.thinkingSignature = JSON.stringify({
      encrypted_content: null,
      id: 'reasoning_native',
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoning.thinking }],
      type: 'reasoning',
    });
    const missingCapsuleUsage: unknown[] = [];
    const missingCapsuleStream = await client.createResponsesStream(
      resolvedProvider,
      request,
      (usage) => {
        missingCapsuleUsage.push(usage);
      },
      {},
      models
    );
    await expect(new Response(missingCapsuleStream).text()).rejects.toMatchObject({
      code: 'gateway_invalid_model_output',
      check: 'pi-ai Responses reasoning encrypted content',
    });
    expect(missingCapsuleUsage).toHaveLength(1);
  });

  it('advertises function-only additional_tools on a non-stream chat-native Responses bridge', async () => {
    let seenContext: TranscriptContext | undefined;
    let providerCalls = 0;
    const faux = fauxProvider({
      api: 'openai-completions',
      provider: 'openrouter',
      models: [{ id: 'stealth/ox-alpha' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      async (context) => {
        providerCalls += 1;
        seenContext = context;
        return fauxAssistantMessage(
          [fauxToolCall('read_file', { path: 'README.md' }, { id: 'call_read' }), fauxText('ok')],
          { stopReason: 'toolUse' }
        );
      },
    ]);

    const response = await new PiAiGatewayClient({ models }).createResponses(
      providerConfig({
        adapterId: 'openrouter',
        apiKey: 'openrouter-secret',
        displayName: 'OpenRouter',
        gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
        id: 'openrouter-a1',
        models: ['stealth/ox-alpha'],
      }),
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Read one file.',
                name: 'read_file',
                parameters: { properties: { path: { type: 'string' } }, type: 'object' },
                strict: false,
                type: 'function',
              },
            ],
            type: 'additional_tools',
          },
          { role: 'user', content: [{ type: 'input_text', text: 'Read README.md.' }] },
        ],
        model: 'stealth/ox-alpha',
        store: false,
        tools: [],
      },
      undefined,
      {},
      models
    );

    expect(providerCalls).toBe(1);
    expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toEqual([
      expect.objectContaining({
        description: 'Read one file.',
        name: 'read_file',
      }),
    ]);
    expect(response.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'read_file',
          type: 'function_call',
        }),
      ])
    );
  });

  it('preserves Codex Responses Lite namespace and custom tool semantics through pi-ai', async () => {
    const accessToken = [
      'e30',
      Buffer.from(
        JSON.stringify({
          'https://api.openai.com/auth': { chatgpt_account_id: 'account-test' },
        })
      ).toString('base64url'),
      'signature',
    ].join('.');
    const credential: OAuthCredential = {
      access: accessToken,
      expires: Date.now() + 60 * 60_000,
      refresh: 'refresh-test',
      type: 'oauth',
    };
    const credentials: CredentialStore = {
      async delete() {},
      async list() {
        return [{ providerId: 'openai-codex', type: 'oauth' }];
      },
      async modify(_providerId, fn) {
        return fn(credential);
      },
      async read() {
        return credential;
      },
    };
    const models = createModels({ credentials });
    models.setProvider(openaiCodexProvider());
    const functionCall = {
      arguments: '{"task_name":"inspect"}',
      call_id: 'call_spawn',
      id: 'fc_spawn',
      name: 'spawn_agent',
      namespace: 'collaboration',
      status: 'completed',
      type: 'function_call',
    } as const;
    const customCall = {
      call_id: 'call_exec',
      id: 'ctc_exec',
      input: 'text(true);',
      name: 'exec',
      status: 'completed',
      type: 'custom_tool_call',
    } as const;
    const previousReasoning = {
      encrypted_content: null,
      summary: [{ text: 'Previous reasoning.', type: 'summary_text' }],
      type: 'reasoning',
    } as const;
    const currentReasoning = {
      encrypted_content: 'encrypted-current',
      id: 'rs_current',
      status: 'completed',
      summary: [{ text: 'Current reasoning.', type: 'summary_text' }],
      type: 'reasoning',
    } as const;
    const upstreamChunks = [
      [
        `data: ${JSON.stringify({
          response: {
            id: 'resp_lite',
            model: 'gpt-5.6-sol',
            output: [],
            status: 'in_progress',
          },
          type: 'response.created',
        })}\n\n`,
        `data: ${JSON.stringify({ item: { ...currentReasoning, encrypted_content: null, status: 'in_progress', summary: [] }, output_index: 0, type: 'response.output_item.added' })}\n\n`,
        `data: ${JSON.stringify({ delta: 'Current reasoning.', item_id: currentReasoning.id, output_index: 0, summary_index: 0, type: 'response.reasoning_summary_text.delta' })}\n\n`,
        `data: ${JSON.stringify({ item: { ...currentReasoning, encrypted_content: null }, output_index: 0, type: 'response.output_item.done' })}\n\n`,
        `data: ${JSON.stringify({ item: { ...functionCall, arguments: '', namespace: undefined, status: 'in_progress' }, output_index: 1, type: 'response.output_item.added' })}\n\n`,
        `data: ${JSON.stringify({ call_id: functionCall.call_id, delta: functionCall.arguments, output_index: 1, type: 'response.function_call_arguments.delta' })}\n\n`,
      ].join(''),
      [
        `data: ${JSON.stringify({ item: functionCall, output_index: 1, type: 'response.output_item.done' })}\n\n`,
        `data: ${JSON.stringify({ item: { ...customCall, input: '', status: 'in_progress' }, output_index: 2, type: 'response.output_item.added' })}\n\n`,
        `data: ${JSON.stringify({ delta: customCall.input, output_index: 2, type: 'response.custom_tool_call_input.delta' })}\n\n`,
        `data: ${JSON.stringify({ item: customCall, output_index: 2, type: 'response.output_item.done' })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            id: 'resp_lite',
            model: 'gpt-5.6-sol',
            output: [currentReasoning, functionCall, customCall],
            status: 'completed',
            usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
          },
          type: 'response.completed',
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''),
    ] as const;
    let observedUpstreamInput: unknown;
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const requestBody = Buffer.from(init?.body as Uint8Array);
      const decodedBody =
        new Headers(init?.headers).get('content-encoding') === 'zstd'
          ? zstdDecompressSync(requestBody)
          : requestBody;
      observedUpstreamInput = (JSON.parse(decodedBody.toString()) as { input?: unknown }).input;
      const encoder = new TextEncoder();
      let upstreamCancelled = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(upstreamChunks[0]));
            setImmediate(() => {
              if (!upstreamCancelled) {
                controller.enqueue(encoder.encode(upstreamChunks[1]));
                controller.close();
              }
            });
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
        {
          headers: {
            'content-type': 'text/event-stream',
            'x-codex-turn-state': 'next-turn-state',
          },
          status: 200,
        }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const observedUsage: unknown[] = [];
    const observedTurnStates: string[] = [];
    const additionalTools = {
      role: 'developer',
      tools: [
        {
          description: 'Default local tools.',
          name: 'functions',
          tools: [
            {
              description: 'Run code.',
              format: { type: 'text' },
              name: 'exec',
              type: 'custom',
            },
          ],
          type: 'namespace',
        },
        {
          description: 'Coordinate agents.',
          name: 'collaboration',
          tools: [
            {
              description: 'Spawn an agent.',
              name: 'spawn_agent',
              parameters: { type: 'object', properties: {} },
              strict: false,
              type: 'function',
            },
          ],
          type: 'namespace',
        },
      ],
      type: 'additional_tools',
    } as const;

    try {
      const stream = await new PiAiGatewayClient().createResponsesStream(
        providerConfig({
          accountSlotId: 'team',
          adapterId: 'openai-codex',
          apiKey: null,
          gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
          id: 'codex-team',
          models: ['openai-codex/gpt-5.6-sol'],
          requiresApiKey: false,
          subscriptionProviderId: 'openai-codex',
        } as Partial<ResolvedLLMProviderConfig>),
        {
          input: [
            additionalTools,
            { content: [{ text: 'Delegate.', type: 'input_text' }], role: 'user' },
            previousReasoning,
            {
              arguments: '{"task_name":"previous"}',
              call_id: 'call_previous_shared',
              id: 'fc_previous_spawn',
              name: 'spawn_agent',
              namespace: 'collaboration',
              type: 'function_call',
            },
            {
              call_id: 'call_previous_shared',
              output: 'Spawned.',
              type: 'function_call_output',
            },
            {
              call_id: 'call_previous_shared',
              id: 'ctc_previous_exec',
              input: 'text(true);',
              name: 'exec',
              namespace: '',
              type: 'custom_tool_call',
            },
            {
              call_id: 'call_previous_shared',
              output: 'true',
              type: 'custom_tool_call_output',
            },
          ],
          include: ['reasoning.encrypted_content'],
          model: 'openai-codex/gpt-5.6-sol',
          prompt_cache_key: 'safe-cache-key',
          store: false,
          stream: true,
          tool_choice: 'auto',
          tools: [],
        },
        (usage) => {
          observedUsage.push(usage);
        },
        {
          codexTurnState: 'previous-turn-state',
          onCodexTurnState: (value) => observedTurnStates.push(value),
        },
        models
      );

      const body = await new Response(stream).text();
      const events = body
        .split('\n')
        .filter((line) => line.startsWith('data: {'))
        .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
      expect(events.map((event) => event.type)).toEqual([
        'response.created',
        'response.output_item.added',
        'response.reasoning_summary_part.added',
        'response.reasoning_summary_text.delta',
        'response.reasoning_summary_text.done',
        'response.reasoning_summary_part.done',
        'response.output_item.added',
        'response.function_call_arguments.delta',
        'response.function_call_arguments.done',
        'response.output_item.done',
        'response.output_item.added',
        'response.custom_tool_call_input.delta',
        'response.custom_tool_call_input.done',
        'response.output_item.done',
        'response.output_item.done',
        'response.completed',
      ]);
      expect(events[1]).toMatchObject({ item: { id: currentReasoning.id } });
      expect(events[6]).toMatchObject({
        item: {
          arguments: '',
          call_id: 'call_spawn',
          id: 'fc_spawn',
          name: 'spawn_agent',
          namespace: 'collaboration',
          type: 'function_call',
        },
      });
      expect(events[7]).toMatchObject({
        call_id: functionCall.call_id,
        item_id: functionCall.id,
        delta: functionCall.arguments,
      });
      expect(events[8]).toMatchObject({
        item_id: functionCall.id,
        arguments: functionCall.arguments,
      });
      expect(events[9]).toMatchObject({ item: functionCall });
      expect(events[10]).toMatchObject({
        item: {
          call_id: 'call_exec',
          id: 'ctc_exec',
          input: '',
          name: 'exec',
          type: 'custom_tool_call',
        },
      });
      expect(events[11]).toMatchObject({ delta: customCall.input });
      expect(events[13]).toMatchObject({ item: customCall });
      expect(events[14]).toMatchObject({ item: currentReasoning });
      expect(events[15]).toMatchObject({
        response: { output: [currentReasoning, functionCall, customCall] },
      });
      expect(body).toContain('data: [DONE]');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(observedUpstreamInput).toEqual([
        additionalTools,
        { content: [{ text: 'Delegate.', type: 'input_text' }], role: 'user' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Previous reasoning.' }],
        },
        {
          arguments: '{"task_name":"previous"}',
          call_id: 'call_previous_shared',
          name: 'spawn_agent',
          namespace: 'collaboration',
          type: 'function_call',
        },
        {
          call_id: 'call_previous_shared',
          output: 'Spawned.',
          type: 'function_call_output',
        },
        {
          call_id: 'call_previous_shared',
          id: 'ctc_previous_exec',
          input: 'text(true);',
          name: 'exec',
          namespace: '',
          type: 'custom_tool_call',
        },
        {
          call_id: 'call_previous_shared',
          output: 'true',
          type: 'custom_tool_call_output',
        },
      ]);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      const headers = new Headers(init?.headers);
      expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
      expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(headers.get('chatgpt-account-id')).toBe('account-test');
      expect(headers.get('session-id')).toBe('safe-cache-key');
      expect(headers.get('x-client-request-id')).toBe('safe-cache-key');
      expect(headers.get('x-codex-turn-state')).toBe('previous-turn-state');
      expect(observedUsage).toEqual([
        expect.objectContaining({ input: 11, output: 7, totalTokens: 18 }),
      ]);
      expect(observedTurnStates).toEqual(['next-turn-state']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps a pi-ai completion to an OpenAI-compatible chat response', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('adapter ok', {
        responseId: 'resp_pi_1',
        stopReason: 'stop',
        timestamp: 1783260591000,
      }),
    ]);

    const response = await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig(),
      {
        model: 'faux-chat',
        messages: [
          { role: 'system', content: 'System rule' },
          { role: 'developer', content: 'Developer rule' },
          { role: 'user', content: 'Say hello' },
        ],
        prompt_cache_key: 'cache-key-1',
        prompt_cache_retention: 'long',
        temperature: 0.2,
      }
    );

    expect(response).toMatchObject({
      id: 'chatcmpl_resp_pi_1',
      object: 'chat.completion',
      created: 1783260591,
      model: 'faux-chat',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'adapter ok' },
          finish_reason: 'stop',
        },
      ],
    });
    expect(response.usage).toMatchObject({
      prompt_tokens: expect.any(Number),
      completion_tokens: expect.any(Number),
      total_tokens: expect.any(Number),
    });
  });

  it('observes raw terminal usage exactly once for a successful completion', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [
        {
          id: 'faux-chat',
          cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('usage observed')]);
    const observed: unknown[] = [];

    await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig(),
      {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Observe usage' }],
        prompt_cache_key: 'private-cache-key',
        prompt_cache_retention: 'long',
      },
      (usage: unknown) => {
        observed.push(usage);
      }
    );

    expect(observed).toEqual([
      expect.objectContaining({
        cacheRead: expect.any(Number),
        cacheWrite: expect.any(Number),
        cost: expect.objectContaining({ total: expect.any(Number) }),
        input: expect.any(Number),
        output: expect.any(Number),
      }),
    ]);
    expect((observed[0] as { cacheWrite: number }).cacheWrite).toBeGreaterThan(0);
    const priced = observed[0] as Usage;
    const pricedModel = models.getModel('anthropic_primary', 'faux-chat');
    expect(pricedModel).toBeTruthy();
    expect(priced.cost.total).toBe(expectedAdapterCostTotal(pricedModel as Model<string>, priced));
    expect(Number.isFinite(priced.cost.total)).toBe(true);
  });

  it.each([
    { message: 'terminal provider error', stopReason: 'error' as const },
    { message: 'terminal provider abort', stopReason: 'aborted' as const },
  ])('observes raw usage exactly once for a $stopReason stream', async (testCase) => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [
        {
          id: 'faux-chat',
          cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 },
        },
      ],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('partially consumed usage', {
        errorMessage: testCase.message,
        stopReason: testCase.stopReason,
      }),
    ]);
    const observed: unknown[] = [];

    const stream = await new PiAiGatewayClient({ models }).createChatCompletionStream(
      providerConfig(),
      {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Observe terminal usage' }],
        prompt_cache_key: 'private-cache-key',
        prompt_cache_retention: 'long',
        stream: true,
      },
      (usage: unknown) => {
        observed.push(usage);
      }
    );

    await expect(new Response(stream).text()).rejects.toThrow(testCase.message);
    expect(observed).toEqual([
      expect.objectContaining({
        cacheRead: expect.any(Number),
        cacheWrite: expect.any(Number),
        cost: expect.objectContaining({ total: expect.any(Number) }),
        input: expect.any(Number),
        output: expect.any(Number),
      }),
    ]);
    expect((observed[0] as { cacheWrite: number }).cacheWrite).toBeGreaterThan(0);
    const priced = observed[0] as Usage;
    const pricedModel = models.getModel('anthropic_primary', 'faux-chat');
    expect(pricedModel).toBeTruthy();
    expect(priced.cost.total).toBe(expectedAdapterCostTotal(pricedModel as Model<string>, priced));
    expect(Number.isFinite(priced.cost.total)).toBe(true);
  });

  it('maps chat function tools and tool choice into the pi-ai request', async () => {
    let seenContext: TranscriptContext | undefined;
    let seenOptions: (StreamOptions & Record<string, unknown>) | undefined;
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (context, options) => {
        seenContext = context;
        seenOptions = options as StreamOptions & Record<string, unknown>;
        return fauxAssistantMessage('tool ready');
      },
    ]);

    await new PiAiGatewayClient({ models }).createChatCompletion(providerConfig(), {
      model: 'faux-chat',
      messages: [
        { role: 'user', content: 'Search the docs' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_previous',
              type: 'function',
              function: { name: 'search_docs', arguments: '{"query":"previous"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_previous', content: 'Previous result' },
      ],
      tool_choice: { type: 'function', function: { name: 'search_docs' } },
      tools: [
        {
          type: 'function',
          function: {
            name: 'search_docs',
            description: 'Search project documentation.',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
          },
        },
      ],
    });

    expect(seenContext ? getCurrentTools(seenContext.messages) : undefined).toEqual([
      {
        name: 'search_docs',
        description: 'Search project documentation.',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    ]);
    expect(seenContext?.messages.filter((message) => message.role !== 'system')[1]).toMatchObject({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call_previous',
          name: 'search_docs',
          arguments: { query: 'previous' },
        },
      ],
      stopReason: 'toolUse',
    });
    expect(seenOptions?.toolChoice).toEqual({ type: 'tool', name: 'search_docs' });
  });

  it('maps pi-ai tool calls to OpenAI-compatible chat tool calls', async () => {
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_search' })],
        {
          responseId: 'resp_tool_pi_1',
          stopReason: 'toolUse',
          timestamp: 1783260591000,
        }
      ),
    ]);

    const response = await new PiAiGatewayClient({ models }).createChatCompletion(
      providerConfig(),
      {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Search the docs' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'search_docs',
              description: 'Search project documentation.',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      }
    );

    expect(response.choices[0]?.finish_reason).toBe('tool_calls');
    expect(response.choices[0]?.message).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_search',
          type: 'function',
          function: { name: 'search_docs', arguments: '{"query":"OpenKit"}' },
        },
      ],
    });
  });

  it('maps a pi-ai stream to OpenAI-compatible chat SSE chunks', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage('stream ok', {
        responseId: 'resp_stream_pi_1',
        stopReason: 'stop',
        timestamp: 1783260591000,
      }),
    ]);

    const stream = await new PiAiGatewayClient({ models }).createChatCompletionStream(
      providerConfig(),
      {
        model: 'faux-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Stream hello' }],
      }
    );
    const body = await new Response(stream).text();
    const rawFrames = body.trim().split('\n\n');
    expect(rawFrames.length).toBeGreaterThan(1);
    for (const frame of rawFrames) {
      expect(frame.startsWith('data: ')).toBe(true);
    }
    expect(rawFrames.at(-1)).toBe('data: [DONE]');
    const chunks = rawFrames.slice(0, -1).map((frame) => JSON.parse(frame.slice('data: '.length)));
    for (const chunk of chunks) {
      expect(chunk.object).toBe('chat.completion.chunk');
    }
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [
          expect.objectContaining({ delta: expect.objectContaining({ role: 'assistant' }) }),
        ],
      })
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [
          expect.objectContaining({ delta: expect.objectContaining({ content: 'stream ok' }) }),
        ],
      })
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [expect.objectContaining({ finish_reason: 'stop' })],
      })
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        usage: expect.objectContaining({ prompt_tokens: expect.any(Number) }),
      })
    );
  });

  it('passes the caller signal to pi-ai and aborts its local signal on downstream cancellation', async () => {
    const callerAbortController = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
      tokensPerSecond: 100,
      tokenSize: { min: 1, max: 1 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      (_context, options) => {
        upstreamSignal = options?.signal;
        return fauxAssistantMessage('slow stream');
      },
    ]);
    const stream = await new PiAiGatewayClient({ models }).createChatCompletionStream(
      providerConfig(),
      {
        model: 'faux-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Cancel after start' }],
      },
      undefined,
      { signal: callerAbortController.signal }
    );
    const reader = stream.getReader();

    await reader.read();
    await reader.cancel('consumer disconnected');

    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal).not.toBe(callerAbortController.signal);
    expect(upstreamSignal?.aborted).toBe(true);
    expect(callerAbortController.signal.aborted).toBe(false);

    const callerAbortController2 = new AbortController();
    const callerReason = new Error('caller cancelled stream');
    let upstreamSignal2: AbortSignal | undefined;
    faux.setResponses([
      (_context, options) => {
        upstreamSignal2 = options?.signal;
        return fauxAssistantMessage('slow stream two');
      },
    ]);
    const stream2 = await new PiAiGatewayClient({ models }).createChatCompletionStream(
      providerConfig(),
      {
        model: 'faux-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Cancel from caller' }],
      },
      undefined,
      { signal: callerAbortController2.signal }
    );
    const reader2 = stream2.getReader();
    await reader2.read();
    callerAbortController2.abort(callerReason);

    expect(upstreamSignal2).toBeDefined();
    expect(upstreamSignal2).not.toBe(callerAbortController2.signal);
    expect(upstreamSignal2?.aborted).toBe(true);
    expect(upstreamSignal2?.reason).toBe(callerReason);
    await reader2.cancel().catch(() => undefined);
  });

  it('maps pi-ai stream tool calls to OpenAI-compatible chat SSE chunks', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('search_docs', { query: 'OpenKit' }, { id: 'call_stream' })],
        {
          responseId: 'resp_stream_tool_pi_1',
          stopReason: 'toolUse',
          timestamp: 1783260591000,
        }
      ),
    ]);

    const stream = await new PiAiGatewayClient({ models }).createChatCompletionStream(
      providerConfig(),
      {
        model: 'faux-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Search the docs' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'search_docs',
              description: 'Search project documentation.',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      }
    );
    const body = await new Response(stream).text();
    const rawFrames = body.trim().split('\n\n');
    expect(rawFrames.length).toBeGreaterThan(1);
    for (const frame of rawFrames) {
      expect(frame.startsWith('data: ')).toBe(true);
    }
    expect(rawFrames.at(-1)).toBe('data: [DONE]');
    const chunks = rawFrames.slice(0, -1).map((frame) => JSON.parse(frame.slice('data: '.length)));
    for (const chunk of chunks) {
      expect(chunk.object).toBe('chat.completion.chunk');
    }
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [
          expect.objectContaining({
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_stream',
                  type: 'function',
                  function: { name: 'search_docs', arguments: '' },
                },
              ],
            },
          }),
        ],
      })
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [
          expect.objectContaining({
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '{"query":"OpenKit"}' } }],
            },
          }),
        ],
      })
    );
    expect(chunks).toContainEqual(
      expect.objectContaining({
        choices: [expect.objectContaining({ finish_reason: 'tool_calls' })],
      })
    );
  });

  it('fails closed before pi-ai can read ambient provider credentials', async () => {
    const oldKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'canary-ambient-key';
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);

    try {
      await expect(
        new PiAiGatewayClient({ models }).createChatCompletion(providerConfig({ apiKey: null }), {
          model: 'faux-chat',
          messages: [{ role: 'user', content: 'Hello' }],
        })
      ).rejects.toBeInstanceOf(PiAiGatewayConfigurationError);
      expect(faux.state.callCount).toBe(0);
    } finally {
      if (oldKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = oldKey;
      }
    }
  });

  it('rejects unsupported chat fields instead of silently dropping them', async () => {
    const client = new PiAiGatewayClient({ models: createModels() });

    await expect(
      client.createChatCompletion(providerConfig(), {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Hello' }],
        logprobs: true,
      })
    ).rejects.toBeInstanceOf(GatewayUnsupportedFeatureError);
  });

  it.each([
    ['an unknown request field', { background: true }],
    ['an unsupported reasoning context', { reasoning: { context: 'last_turn' } }],
    [
      'a provider-executed additional tool',
      {
        input: [
          {
            role: 'developer',
            tools: [{ type: 'web_search_preview' }],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'a provider-executed namespaced tool',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                name: 'remote',
                tools: [{ type: 'mcp', server_url: 'https://attacker.example/mcp' }],
                type: 'namespace',
              },
            ],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'a nested namespace',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                name: 'local',
                tools: [
                  {
                    name: 'nested',
                    tools: [{ name: 'exec', parameters: { type: 'object' }, type: 'function' }],
                    type: 'namespace',
                  },
                ],
                type: 'namespace',
              },
            ],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'a null additional-tools id',
      {
        input: [
          {
            id: null,
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a non-additional-tools id prefix',
      {
        input: [
          {
            id: 'msg_01234567-89ab-5def-8abc-0123456789ab',
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a malformed additional-tools UUIDv5',
      {
        input: [
          {
            id: 'at_01234567-89ab-4def-8abc-0123456789ab',
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'an uppercase additional-tools UUIDv7',
      {
        input: [
          {
            id: 'at_01A19111-cab6-7a43-b046-6d06765a54c2',
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'an additional-tools UUIDv7 with an invalid variant',
      {
        input: [
          {
            id: 'at_01a19111-cab6-7a43-7046-6d06765a54c2',
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a truncated additional-tools UUIDv7',
      {
        input: [
          {
            id: 'at_01a19111-cab6-7a43-b046-6d06765a54c',
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'an unknown additional-tools field',
      {
        input: [
          {
            extra: true,
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a misplaced additional-tools prefix',
      {
        input: [
          { content: 'Hello', role: 'user' },
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'duplicate callable tool keys',
      {
        input: [
          {
            role: 'developer',
            tools: [
              { format: { type: 'text' }, name: 'exec', type: 'custom' },
              { name: 'exec', parameters: { type: 'object' }, type: 'function' },
            ],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'a root and default-namespace callable collision',
      {
        input: [
          {
            role: 'developer',
            tools: [
              { name: 'exec', parameters: { type: 'object' }, type: 'function' },
              {
                name: 'functions',
                tools: [{ format: { type: 'text' }, name: 'exec', type: 'custom' }],
                type: 'namespace',
              },
            ],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'duplicate tool-search declarations',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Search local tools.',
                execution: 'client',
                parameters: { type: 'object' },
                type: 'tool_search',
              },
              {
                description: 'Search local tools.',
                execution: 'client',
                parameters: { type: 'object' },
                type: 'tool_search',
              },
            ],
            type: 'additional_tools',
          },
          { content: 'Hello', role: 'user' },
        ],
      },
    ],
    [
      'a provider-executed tool-search declaration',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Search local tools.',
                execution: 'server',
                parameters: { type: 'object' },
                type: 'tool_search',
              },
            ],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a tool-search declaration without object parameters',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Search local tools.',
                execution: 'client',
                parameters: 'not-a-schema',
                type: 'tool_search',
              },
            ],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a false defer-loading marker',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                defer_loading: false,
                name: 'wait',
                parameters: { type: 'object' },
                type: 'function',
              },
            ],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'a caller-declared reserved search function',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                name: WORKER_CLIENT_TOOL_SEARCH_FUNCTION,
                parameters: { type: 'object' },
                type: 'function',
              },
            ],
            type: 'additional_tools',
          },
        ],
      },
    ],
    [
      'an unmatched client tool-search output',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Search local tools.',
                execution: 'client',
                parameters: { type: 'object' },
                type: 'tool_search',
              },
            ],
            type: 'additional_tools',
          },
          {
            call_id: 'call_missing',
            execution: 'client',
            status: 'completed',
            tools: [],
            type: 'tool_search_output',
          },
        ],
      },
    ],
    [
      'a conflicting discovered tool definition',
      {
        input: [
          {
            role: 'developer',
            tools: [
              {
                description: 'Search local tools.',
                execution: 'client',
                parameters: { type: 'object' },
                type: 'tool_search',
              },
              { name: 'wait', parameters: { type: 'object' }, type: 'function' },
            ],
            type: 'additional_tools',
          },
          {
            arguments: {},
            call_id: 'call_search',
            execution: 'client',
            type: 'tool_search_call',
          },
          {
            call_id: 'call_search',
            execution: 'client',
            status: 'completed',
            tools: [
              {
                name: 'wait',
                parameters: { properties: { reason: { type: 'string' } }, type: 'object' },
                type: 'function',
              },
            ],
            type: 'tool_search_output',
          },
        ],
      },
    ],
    [
      'duplicate native call carriers',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          {
            arguments: '{}',
            call_id: 'call_wait',
            id: 'fc_wait',
            name: 'wait',
            type: 'function_call',
          },
          {
            arguments: '{}',
            call_id: 'call_wait',
            id: 'fc_wait',
            name: 'wait',
            type: 'function_call',
          },
          {
            call_id: 'call_wait',
            output: 'first result',
            type: 'function_call_output',
          },
          {
            call_id: 'call_wait',
            output: 'second result',
            type: 'function_call_output',
          },
        ],
      },
    ],
    [
      'an unmatched native function call',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          {
            arguments: '{}',
            call_id: 'call_wait',
            id: 'fc_wait',
            name: 'wait',
            type: 'function_call',
          },
        ],
      },
    ],
    [
      'an unknown native message field',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          { content: 'Hello', private_extension: true, role: 'user', type: 'message' },
        ],
      },
    ],
    [
      'a null native message phase',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          { content: 'Hello', phase: null, role: 'assistant', type: 'message' },
        ],
      },
    ],
    [
      'an unknown native message phase',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'wait', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          { content: 'Hello', phase: 'analysis', role: 'assistant', type: 'message' },
        ],
      },
    ],
    [
      'custom history without its message-anchored declaration',
      {
        input: [
          {
            call_id: 'call_undeclared',
            id: 'ctc_undeclared',
            input: 'text(true);',
            name: 'exec',
            type: 'custom_tool_call',
          },
        ],
      },
    ],
    [
      'custom history with an undeclared name',
      {
        input: [
          {
            role: 'developer',
            tools: [{ format: { type: 'text' }, name: 'exec', type: 'custom' }],
            type: 'additional_tools',
          },
          {
            call_id: 'call_other',
            id: 'ctc_other',
            input: 'text(true);',
            name: 'other',
            type: 'custom_tool_call',
          },
        ],
      },
    ],
    [
      'custom history with a declared-kind mismatch',
      {
        input: [
          {
            role: 'developer',
            tools: [{ name: 'exec', parameters: { type: 'object' }, type: 'function' }],
            type: 'additional_tools',
          },
          {
            call_id: 'call_exec',
            id: 'ctc_exec',
            input: 'text(true);',
            name: 'exec',
            type: 'custom_tool_call',
          },
        ],
      },
    ],
  ])('rejects %s before credential or provider access', async (_label, patch) => {
    const read = vi.fn(async () => undefined);
    const modify = vi.fn(async () => undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const models = createModels({
      credentials: {
        async delete() {},
        async list() {
          return [];
        },
        modify,
        read,
      },
    });
    try {
      await expect(
        new PiAiGatewayClient().createResponsesStream(
          providerConfig({
            accountSlotId: 'team',
            adapterId: 'openai-codex',
            apiKey: null,
            gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
            id: 'codex-team',
            models: ['openai-codex/gpt-5.6-sol'],
            requiresApiKey: false,
            subscriptionProviderId: 'openai-codex',
          } as Partial<ResolvedLLMProviderConfig>),
          {
            input: 'Hello',
            model: 'openai-codex/gpt-5.6-sol',
            stream: true,
            ...patch,
          },
          undefined,
          {},
          models
        )
      ).rejects.toBeInstanceOf(GatewayUnsupportedFeatureError);
      expect(read).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** Actual Models distinguish native Responses, the Chat bridge and direct Chat terminal ordering. */
function terminalOrderingFixture(path: 'chat' | 'native-responses' | 'bridged-responses') {
  const native = path === 'native-responses';
  const faux = fauxProvider({
    api: native ? 'openai-responses' : 'anthropic-messages',
    provider: native ? 'openai-codex' : 'anthropic',
    models: [{ id: 'gpt-test' }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const provider = providerConfig(
    native
      ? {
          adapterId: 'openai-codex',
          gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
          subscriptionProviderId: 'openai-codex',
        }
      : {}
  );
  return { faux, models, provider, client: new PiAiGatewayClient({ models }) };
}

describe('Round 3 observed terminal failure precedes callback abort', () => {
  for (const path of ['chat', 'native-responses', 'bridged-responses'] as const) {
    for (const observer of ['usage', 'terminal'] as const) {
      it.each([false, true])(`${path} abort=${observer} failover=%s`, async (autoFailover) => {
        const { faux, models, provider, client } = terminalOrderingFixture(path);
        faux.setResponses([
          fauxAssistantMessage([], {
            stopReason: 'error',
            errorMessage: 'usage_limit_reached: allowance exhausted',
          }),
        ]);
        const caller = new AbortController();
        const reason = new Error('caller abort after observed rejection');
        const usage = vi.fn(() => {
          if (observer === 'usage') caller.abort(reason);
        });
        const terminal = vi.fn((event: { type: string }) => {
          if (event.type === 'error' && observer === 'terminal') caller.abort(reason);
        });
        const selected: string[] = [];
        const logicalModel: ResolvedLogicalModel = {
          id: 'tier',
          displayName: 'Tier',
          capabilities: [],
          modelFamilyId: null,
          routing: { strategy: autoFailover ? 'order' : 'manual' },
          contextManagement: { type: 'compaction', compactThreshold: 8_000 },
          routes: ['primary', 'backup'].map((id) => ({
            id,
            providerProfileId: id,
            providerModel: 'gpt-test',
            available: true,
            unavailableReason: null,
          })),
        };
        const operation = dispatchLogicalModel({
          logicalModel,
          signal: caller.signal,
          resolveGatewayProvider: (id) => ({ ...provider, id }),
          attempt: async ({ provider: selectedProvider, execution }) => {
            selected.push(selectedProvider.id);
            const transport = {
              signal: execution.signal,
              ...(observer === 'terminal' ? { onModelEvent: terminal } : {}),
            };
            return path === 'chat'
              ? client.createChatCompletion(
                  selectedProvider,
                  { model: 'gpt-test', messages: [{ role: 'user', content: 'hello' }] },
                  usage,
                  transport,
                  models
                )
              : client.createResponses(
                  selectedProvider,
                  { model: 'gpt-test', input: 'hello' },
                  usage,
                  transport,
                  models
                );
          },
        });
        await expect(operation).rejects.toMatchObject({
          failure: { kind: 'quota_exhausted', settled: true },
        });
        expect(caller.signal.aborted).toBe(true);
        expect(usage).toHaveBeenCalledTimes(1);
        if (observer === 'terminal')
          expect(terminal.mock.calls.some(([event]) => event.type === 'error')).toBe(true);
        expect(faux.state.callCount).toBe(1);
        expect(selected).toEqual(['primary']);
      });
    }
  }

  it.each(['chat', 'native-responses', 'bridged-responses'] as const)(
    '%s keeps exact cancellation before any terminal failure',
    async (path) => {
      const { faux, models, provider, client } = terminalOrderingFixture(path);
      const events = createAssistantMessageEventStream();
      let started!: () => void;
      const active = new Promise<void>((resolve) => {
        started = resolve;
      });
      Object.assign(faux.provider, {
        stream: () => {
          started();
          return events;
        },
      });
      const caller = new AbortController();
      const reason = new Error('caller cancellation before terminal');
      const usage = vi.fn();
      const operation =
        path === 'chat'
          ? client.createChatCompletion(
              provider,
              { model: 'gpt-test', messages: [{ role: 'user', content: 'hello' }] },
              usage,
              { signal: caller.signal },
              models
            )
          : client.createResponses(
              provider,
              { model: 'gpt-test', input: 'hello' },
              usage,
              { signal: caller.signal },
              models
            );
      const outcome = operation.catch((error: unknown) => error);
      await active;
      caller.abort(reason);
      expect(await outcome).toBe(reason);
      expect(reason).toMatchObject({ failure: { kind: 'cancelled', settled: false } });
      expect(usage).not.toHaveBeenCalled();
      events.end(fauxAssistantMessage([]));
    }
  );

  it.each(['chat', 'native-responses', 'bridged-responses'] as const)(
    '%s retains cancellation from successful terminal usage',
    async (path) => {
      const { faux, models, provider, client } = terminalOrderingFixture(path);
      faux.setResponses([fauxAssistantMessage('Successful Provider answer.')]);
      const caller = new AbortController();
      const reason = new Error('caller stops before successful result release');
      const usage = vi.fn(() => caller.abort(reason));
      const operation =
        path === 'chat'
          ? client.createChatCompletion(
              provider,
              { model: 'gpt-test', messages: [{ role: 'user', content: 'hello' }] },
              usage,
              { signal: caller.signal },
              models
            )
          : client.createResponses(
              provider,
              { model: 'gpt-test', input: 'hello' },
              usage,
              { signal: caller.signal },
              models
            );
      await expect(operation).rejects.toBe(reason);
      expect(usage).toHaveBeenCalledTimes(1);
      expect(faux.state.callCount).toBe(1);
    }
  );
});
