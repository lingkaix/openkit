import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { zstdDecompressSync } from 'node:zlib';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { describe, expect, it, vi } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { gatewayCapabilitiesForProfile } from '../providers/profile-capabilities.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import {
  executeGatewayPlan,
  type GatewayAttemptContext,
  type GatewaySelection,
} from './gateway-execution.js';
import { GatewayUsageTracker } from './gateway-usage.js';
import type {
  OpenAICompatibleChatCompletionRequest,
  OpenAICompatibleChatCompletionResponse,
  OpenAICompatibleChatMessage,
  OpenAICompatibleResponsesRequest,
  OpenAICompatibleResponsesResponse,
} from './openai-compatible-client.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import type { ProviderSubscriptionAccountManager } from './provider-subscription-accounts.js';

/**
 * Creates a pi-ai-backed provider config for dispatcher tests.
 *
 * @returns Resolved provider config.
 */
function piProviderConfig(
  input: Partial<ResolvedLLMProviderConfig> = {}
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

type SingleWire = 'chat' | 'responses';

const singleWireArguments = '{"query":"openkit"}';
const singleWireToolParameters = {
  type: 'object',
  properties: { query: { type: 'string' } },
  required: ['query'],
  additionalProperties: false,
};

/** Encodes one JSON value as an SSE data frame. */
function dataFrame(value: Record<string, unknown>): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

/** Supplies one complete tool call through upstream argument deltas on a Chat-only wire. */
function chatOnlyToolSse(model: string): string {
  const chunk = (delta: Record<string, unknown>, finishReason?: string, usage?: unknown) =>
    dataFrame({
      id: 'chatcmpl_single_wire',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
      ...(usage ? { usage } : {}),
    });
  return [
    chunk({ role: 'assistant' }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call_single_wire',
          type: 'function',
          function: { name: 'lookup', arguments: '' },
        },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"openkit"}' } }] }),
    chunk({}, 'tool_calls', {
      prompt_tokens: 11,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens: 3,
      completion_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 14,
    }),
    'data: [DONE]\n\n',
  ].join('');
}

/** Supplies one complete function call through upstream argument deltas on a Responses-only wire. */
function responsesOnlyToolSse(model: string): string {
  const item = {
    id: 'fc_single_wire',
    type: 'function_call',
    call_id: 'call_single_wire',
    name: 'lookup',
    arguments: singleWireArguments,
    status: 'completed',
  };
  return [
    dataFrame({
      type: 'response.created',
      response: { id: 'resp_single_wire', model, status: 'in_progress' },
    }),
    dataFrame({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    }),
    dataFrame({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: 'fc_single_wire',
      delta: '{"query":',
    }),
    dataFrame({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: 'fc_single_wire',
      delta: '"openkit"}',
    }),
    dataFrame({ type: 'response.output_item.done', output_index: 0, item }),
    dataFrame({
      type: 'response.completed',
      response: {
        id: 'resp_single_wire',
        model,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 11,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 14,
        },
      },
    }),
    'data: [DONE]\n\n',
  ].join('');
}

/** Runs one local upstream that records requests and refuses every method except its single native wire. */
async function recordingSingleWireUpstream(
  wire: SingleWire,
  model: string
): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
  readonly requests: { path: string | undefined; payload: Record<string, unknown> }[];
}> {
  const requests: { path: string | undefined; payload: Record<string, unknown> }[] = [];
  const expectedPath = wire === 'chat' ? '/v1/chat/completions' : '/v1/responses';
  const server: Server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const encoded = Buffer.concat(chunks);
      const decoded =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(encoded) : encoded;
      requests.push({ path: request.url, payload: JSON.parse(decoded.toString('utf8')) });
      if (request.url !== expectedPath) {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'wire unavailable' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(wire === 'chat' ? chatOnlyToolSse(model) : responsesOnlyToolSse(model));
    })().catch((error: unknown) => response.destroy(error as Error));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Single-wire fixture unavailable.');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
    requests,
  };
}

/** Creates one dispatcher and provider profile whose only stock transport is the requested wire. */
async function singleWireFixture(wire: SingleWire) {
  const stock = wire === 'chat' ? deepseekProvider() : openaiProvider();
  const models = createModels();
  models.setProvider(stock);
  const api = wire === 'chat' ? 'openai-completions' : 'openai-responses';
  const model = models.getModels().find((candidate) => candidate.api === api);
  if (!model) throw new Error(`Single-wire ${api} fixture model unavailable.`);
  const upstream = await recordingSingleWireUpstream(wire, model.id);
  const provider = piProviderConfig({
    adapterId: stock.id,
    baseUrl: upstream.baseUrl,
    displayName: `${wire} single-wire fixture`,
    gatewayCapabilities: gatewayCapabilitiesForProfile({
      baseUrl: upstream.baseUrl,
      displayName: `${wire} single-wire fixture`,
      id: stock.id,
      kind: 'direct',
      models: [model.id],
      vendor: stock.id,
    }),
    id: `single_wire_${wire}`,
    models: [model.id],
  });
  return {
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient({ models }) }),
    model,
    provider,
    upstream,
  };
}

/** Creates the representable Chat caller used by the single-wire matrix. */
function singleWireChatRequest(
  model: string,
  stream: boolean
): OpenAICompatibleChatCompletionRequest {
  return {
    model,
    messages: [{ role: 'user', content: 'Look up OpenKit.' }],
    max_tokens: 32,
    tools: [
      {
        type: 'function',
        function: {
          name: 'lookup',
          description: 'Look up a value.',
          parameters: singleWireToolParameters,
        },
      },
    ],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    ...(stream ? { stream: true } : {}),
  };
}

/** Creates the representable Responses caller used by the single-wire matrix. */
function singleWireResponsesRequest(
  model: string,
  stream: boolean
): OpenAICompatibleResponsesRequest {
  return {
    model,
    input: 'Look up OpenKit.',
    max_output_tokens: 32,
    tools: [
      {
        type: 'function',
        name: 'lookup',
        description: 'Look up a value.',
        parameters: singleWireToolParameters,
      },
    ],
    tool_choice: { type: 'function', name: 'lookup' },
    ...(stream ? { stream: true } : {}),
  };
}

/** Parses data frames from one public SSE body. */
function publicSseFrames(body: string): Record<string, unknown>[] {
  return body
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as Record<string, unknown>);
}

describe('LLMGatewayProviderDispatcher pi-ai routing', () => {
  it.each(
    (['chat', 'responses'] as const).flatMap((wire) =>
      (['chat', 'responses'] as const).flatMap((caller) =>
        (['json', 'sse'] as const).map((mode) => ({ wire, caller, mode }))
      )
    )
  )(
    'qualifies a $wire-only upstream for a public $caller $mode caller without an alternate-wire retry',
    async ({ wire, caller, mode }) => {
      const fixture = await singleWireFixture(wire);
      expect(fixture.provider.gatewayCapabilities).toMatchObject(
        wire === 'chat'
          ? { chatCompletions: 'native', responses: 'bridged' }
          : { chatCompletions: 'bridged', responses: 'native' }
      );
      const onUsage = vi.fn();
      try {
        let chatResponse: OpenAICompatibleChatCompletionResponse | undefined;
        let responsesResponse: OpenAICompatibleResponsesResponse | undefined;
        let sseBody: string | undefined;
        if (caller === 'chat') {
          const request = singleWireChatRequest(fixture.model.id, mode === 'sse');
          if (mode === 'json') {
            chatResponse = await fixture.dispatcher.createChatCompletion(
              fixture.provider,
              request,
              {
                onUsage,
              }
            );
          } else {
            sseBody = await new Response(
              await fixture.dispatcher.createChatCompletionStream(fixture.provider, request, {
                onUsage,
              })
            ).text();
          }
        } else {
          const request = singleWireResponsesRequest(fixture.model.id, mode === 'sse');
          if (mode === 'json') {
            responsesResponse = await fixture.dispatcher.createResponses(
              fixture.provider,
              request,
              {
                onUsage,
              }
            );
          } else {
            sseBody = await new Response(
              await fixture.dispatcher.createResponsesStream(fixture.provider, request, { onUsage })
            ).text();
          }
        }

        expect(fixture.upstream.requests).toHaveLength(1);
        const outgoing = fixture.upstream.requests[0]!;
        expect(outgoing.path).toBe(wire === 'chat' ? '/v1/chat/completions' : '/v1/responses');
        expect(outgoing.payload.model).toBe(fixture.model.id);
        expect(outgoing.payload.stream).toBe(true);
        expect(outgoing.payload.tools).toEqual(
          wire === 'chat'
            ? [
                {
                  type: 'function',
                  function: {
                    name: 'lookup',
                    description: 'Look up a value.',
                    parameters: singleWireToolParameters,
                    strict: false,
                  },
                },
              ]
            : [
                {
                  type: 'function',
                  name: 'lookup',
                  description: 'Look up a value.',
                  parameters: singleWireToolParameters,
                  strict: false,
                },
              ]
        );
        expect(outgoing.payload.tool_choice).toEqual(
          wire === 'chat'
            ? { type: 'function', function: { name: 'lookup' } }
            : { type: 'function', name: 'lookup' }
        );
        expect(onUsage).toHaveBeenCalledOnce();
        expect(onUsage).toHaveBeenCalledWith(
          expect.objectContaining({ input: 9, output: 3, cacheRead: 2, totalTokens: 14 })
        );

        if (caller === 'chat' && chatResponse) {
          expect(chatResponse.choices[0]?.finish_reason).toBe('tool_calls');
          expect(chatResponse.choices[0]?.message.tool_calls).toEqual([
            {
              id: 'call_single_wire',
              type: 'function',
              function: { name: 'lookup', arguments: singleWireArguments },
            },
          ]);
          expect(chatResponse.usage).toEqual({
            prompt_tokens: 11,
            prompt_tokens_details: { cached_tokens: 2 },
            completion_tokens: 3,
            total_tokens: 14,
          });
        }
        if (caller === 'responses' && responsesResponse) {
          expect(responsesResponse.status).toBe('completed');
          expect(responsesResponse.output).toEqual([
            expect.objectContaining({
              type: 'function_call',
              call_id: 'call_single_wire',
              name: 'lookup',
              arguments: singleWireArguments,
              status: 'completed',
            }),
          ]);
          expect(responsesResponse.usage).toEqual({
            input_tokens: 11,
            input_tokens_details: { cached_tokens: 2 },
            output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 14,
          });
        }
        if (sseBody !== undefined) {
          expect(sseBody).toContain('data: [DONE]');
          const frames = publicSseFrames(sseBody);
          if (caller === 'chat') {
            type ChatFrame = {
              choices?: {
                delta?: {
                  tool_calls?: { function?: { arguments?: string } }[];
                };
                finish_reason?: string | null;
              }[];
              usage?: unknown;
            };
            const chatFrames = frames as ChatFrame[];
            const argumentDelta = chatFrames
              .flatMap((frame) => frame.choices ?? [])
              .flatMap((choice) => choice.delta?.tool_calls ?? [])
              .map((toolCall) => toolCall.function?.arguments ?? '')
              .join('');
            const terminal = chatFrames.find((frame) =>
              (frame.choices ?? []).some((choice) => choice.finish_reason)
            );
            expect(argumentDelta).toBe(singleWireArguments);
            expect(terminal?.choices?.[0]?.finish_reason).toBe('tool_calls');
            expect(terminal?.usage).toEqual({
              prompt_tokens: 11,
              prompt_tokens_details: { cached_tokens: 2 },
              completion_tokens: 3,
              total_tokens: 14,
            });
          } else {
            const argumentDelta = frames
              .filter((frame) => frame.type === 'response.function_call_arguments.delta')
              .map((frame) => frame.delta as string)
              .join('');
            const terminal = frames.find((frame) => frame.type === 'response.completed');
            const terminalResponse = terminal?.response as Record<string, unknown> | undefined;
            expect(argumentDelta).toBe(singleWireArguments);
            expect(terminalResponse?.status).toBe('completed');
            expect(terminalResponse?.usage).toEqual({
              input_tokens: 11,
              input_tokens_details: { cached_tokens: 2 },
              output_tokens: 3,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 14,
            });
          }
        }
      } finally {
        await fixture.upstream.close();
      }
    }
  );

  it.each(['json', 'sse'] as const)(
    'rejects Responses verbosity on a chat-only upstream before credential resolution: %s',
    async (mode) => {
      const fixture = await singleWireFixture('chat');
      const provider = { ...fixture.provider, apiKey: null };
      const request = {
        ...singleWireResponsesRequest(fixture.model.id, mode === 'sse'),
        text: { verbosity: 'low' },
      };
      try {
        const act = async () => {
          if (mode === 'json') {
            await fixture.dispatcher.createResponses(provider, request);
          } else {
            await new Response(
              await fixture.dispatcher.createResponsesStream(provider, request)
            ).text();
          }
        };
        await expect(act()).rejects.toMatchObject({
          code: 'unsupported_gateway_feature',
          status: 400,
        });
        expect(fixture.upstream.requests).toEqual([]);
      } finally {
        await fixture.upstream.close();
      }
    }
  );

  it.each([
    { declarations: 'anchored', codex: false },
    { declarations: 'absent', codex: false },
    { declarations: 'anchored', codex: true },
    { declarations: 'absent', codex: true },
  ])(
    'replays the exact pinned Codex compaction request at real Gateway admission: $declarations codex=$codex',
    async ({ declarations, codex }) => {
      const rawRequest = JSON.parse(
        readFileSync(new URL('./codex-compaction-request.json', import.meta.url), 'utf8')
      ) as OpenAICompatibleResponsesRequest;
      const request: OpenAICompatibleResponsesRequest =
        declarations === 'absent'
          ? { ...rawRequest, input: (rawRequest.input as unknown[]).slice(1) }
          : rawRequest;
      const stock = codex ? openaiCodexProvider() : openaiProvider();
      const models = createModels();
      models.setProvider(stock);
      const template = models
        .getModels()
        .find((model) => model.api === (codex ? 'openai-codex-responses' : 'openai-responses'))!;
      models.setProvider({ ...stock, getModels: () => [{ ...template, id: request.model }] });
      const client = new PiAiGatewayClient({ models });
      const dispatcher = new LLMGatewayProviderDispatcher({ piAiClient: client });
      const provider = piProviderConfig({
        adapterId: stock.id,
        apiKey: codex
          ? `synthetic.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url')}.synthetic`
          : 'explicit-secret',
        models: [request.model],
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
      });
      const payloads: Record<string, unknown>[] = [];
      const urls: string[] = [];
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        urls.push(String(url));
        const body =
          new Headers(init?.headers).get('content-encoding') === 'zstd'
            ? zstdDecompressSync(init?.body as Uint8Array).toString()
            : String(init?.body);
        payloads.push(JSON.parse(body));
        return new Response(
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_summary', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } })}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } }
        );
      });
      try {
        // Admission success alone is insufficient: both paths must reach stock serialization without changing history or authority.
        await new Response(await dispatcher.createResponsesStream(provider, request)).text();
        await new Response(await client.createResponsesStream(provider, request)).text();
        expect(payloads).toHaveLength(2);
        for (const payload of payloads) {
          expect(payload.input).toEqual(request.input);
          expect(payload.tools ?? []).toEqual([]);
          expect(payload).not.toHaveProperty('compaction_trigger');
          expect(payload).not.toHaveProperty('context_management');
        }
        expect(urls.every((url) => url.endsWith('/responses'))).toBe(true);
      } finally {
        fetchMock.mockRestore();
      }
    }
  );

  it('routes pi-ai backend chat completions through the pi-ai client', async () => {
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('dispatcher ok', { responseId: 'resp_dispatcher' })]);
    const usageTracker = new GatewayUsageTracker();
    const onUsage = vi.fn();
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
      usageTracker,
    });

    const response = await dispatcher.createChatCompletion(
      piProviderConfig(),
      {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Hello' }],
      },
      { onUsage }
    );

    expect(response.choices[0]?.message.content).toBe('dispatcher ok');
    expect(faux.state.callCount).toBe(1);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(usageTracker.snapshot().summaries[0]?.requestCount).toBe(1);
  });

  it('honors the provider capability matrix before calling the pi-ai client', async () => {
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const provider = piProviderConfig({
      gatewayCapabilities: { chatCompletions: 'unsupported', responses: 'unsupported' },
    });
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
    });

    await expect(
      dispatcher.createChatCompletion(provider, {
        model: 'faux-chat',
        messages: [{ role: 'user', content: 'Hello' }],
      })
    ).rejects.toMatchObject({ code: 'unsupported_gateway_feature' });
    expect(faux.state.callCount).toBe(0);
  });

  it('rejects models outside the configured provider allowlist before every adapter call', async () => {
    const invocations = [
      (dispatcher: LLMGatewayProviderDispatcher) =>
        dispatcher.createChatCompletion(piProviderConfig({ models: ['configured-model'] }), {
          model: 'adapter-catalog-only-model',
          messages: [{ role: 'user', content: 'Hello' }],
        }),
      (dispatcher: LLMGatewayProviderDispatcher) =>
        dispatcher.createChatCompletionStream(piProviderConfig({ models: ['configured-model'] }), {
          model: 'adapter-catalog-only-model',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: true,
        }),
      (dispatcher: LLMGatewayProviderDispatcher) =>
        dispatcher.createResponses(piProviderConfig({ models: ['configured-model'] }), {
          model: 'adapter-catalog-only-model',
          input: 'Hello',
        }),
      (dispatcher: LLMGatewayProviderDispatcher) =>
        dispatcher.createResponsesStream(piProviderConfig({ models: ['configured-model'] }), {
          model: 'adapter-catalog-only-model',
          input: 'Hello',
          stream: true,
        }),
    ];

    for (const invoke of invocations) {
      const adapterCalls = {
        createChatCompletion: vi.fn(),
        createChatCompletionStream: vi.fn(),
        createResponses: vi.fn(),
        createResponsesStream: vi.fn(),
      };
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: asPiAiGatewayClientDouble(adapterCalls as Record<string, unknown>),
      });

      await expect(invoke(dispatcher)).rejects.toMatchObject({
        code: 'model_not_configured',
        status: 400,
      });
      expect(Object.values(adapterCalls).every((call) => call.mock.calls.length === 0)).toBe(true);
    }
  });

  it('routes pi-ai backend chat completion streams through the pi-ai client', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('dispatcher stream')]);
    const usageTracker = new GatewayUsageTracker();
    const onUsage = vi.fn();
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
      usageTracker,
    });

    const stream = await dispatcher.createChatCompletionStream(
      piProviderConfig(),
      {
        model: 'faux-chat',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
        prompt_cache_key: 'private-cache-key',
        prompt_cache_retention: 'long',
      },
      { onUsage }
    );

    const body = await new Response(stream).text();

    expect(body).toContain('dispatcher stream');
    expect(body).not.toMatch(/cacheWrite|"cost"|private-cache-key/);
    expect(faux.state.callCount).toBe(1);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(usageTracker.snapshot().summaries[0]?.requestCount).toBe(1);
  });

  it.each([
    { message: 'terminal provider error', stopReason: 'error' as const },
    { message: 'terminal provider abort', stopReason: 'aborted' as const },
  ])(
    'records $stopReason stream usage exactly once without leaking private usage',
    async (testCase) => {
      const faux = fauxProvider({
        provider: 'anthropic_primary',
        models: [
          { id: 'faux-chat', cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 } },
        ],
        tokenSize: { min: 1000, max: 1000 },
      });
      const models = createModels();
      models.setProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage('partial dispatcher stream', {
          errorMessage: testCase.message,
          stopReason: testCase.stopReason,
        }),
      ]);
      const usageTracker = new GatewayUsageTracker();
      const onUsage = vi.fn();
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
        usageTracker,
      });
      const stream = await dispatcher.createChatCompletionStream(
        piProviderConfig(),
        {
          model: 'faux-chat',
          messages: [{ role: 'user', content: 'Hello' }],
          prompt_cache_key: 'private-cache-key',
          prompt_cache_retention: 'long',
          stream: true,
        },
        { onUsage }
      );
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let body = '';
      let streamError: unknown;

      try {
        while (true) {
          const result = await reader.read();

          if (result.done) {
            break;
          }
          body += decoder.decode(result.value, { stream: true });
        }
      } catch (error) {
        streamError = error;
      }

      expect(streamError).toMatchObject({ message: testCase.message });
      expect(body).not.toMatch(/cacheWrite|"cost"|private-cache-key/);
      expect(onUsage).toHaveBeenCalledOnce();
      expect(usageTracker.snapshot().summaries[0]?.requestCount).toBe(1);
    }
  );

  it('bridges pi-ai Responses without forwarding Codex-private continuity state', async () => {
    let seenOptions: StreamOptions | undefined;
    const turnStates: string[] = [];
    const faux = fauxProvider({ provider: 'anthropic_primary', models: [{ id: 'faux-chat' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      async (_context, options) => {
        seenOptions = options;
        await options?.onResponse?.(
          {
            headers: { 'x-codex-turn-state': 'dispatcher-pi-response-state' },
            status: 200,
          },
          faux.provider.getModels()[0]!
        );
        return fauxAssistantMessage('dispatcher responses');
      },
    ]);
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
    });

    const response = await dispatcher.createResponses(
      piProviderConfig(),
      {
        model: 'faux-chat',
        input: 'Hello',
      },
      {
        transport: {
          codexTurnState: 'dispatcher-pi-request-state',
          onCodexTurnState: (turnState) => turnStates.push(turnState),
        },
      }
    );

    expect(response).toMatchObject({
      object: 'response',
      status: 'completed',
      output: [{ content: [{ text: 'dispatcher responses' }] }],
    });
    expect(faux.state.callCount).toBe(1);
    expect(seenOptions?.headers).toBeUndefined();
    expect(seenOptions?.onResponse).toBeUndefined();
    expect(turnStates).toEqual([]);
  });

  it('routes native pi-ai backend Responses requests through the pi-ai responses client', async () => {
    class NativeResponsesClient extends PiAiGatewayClient {
      public callCount = 0;

      /**
       * Creates a native test Responses payload.
       *
       * @param _provider Resolved provider config.
       * @param request Responses request.
       * @returns OpenAI-compatible Responses payload.
       */
      public override async createResponses(
        _provider: ResolvedLLMProviderConfig,
        request: OpenAICompatibleResponsesRequest
      ): Promise<OpenAICompatibleResponsesResponse> {
        this.callCount += 1;
        return {
          id: 'resp_native_pi',
          object: 'response',
          status: 'completed',
          model: request.model,
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'native ok' }] }],
        };
      }
    }

    const piAiClient = new NativeResponsesClient();
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient,
    });

    const response = await dispatcher.createResponses(
      piProviderConfig({
        gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
      }),
      {
        model: 'faux-chat',
        input: 'Hello',
      }
    );

    expect(response.output?.[0]).toMatchObject({
      content: [{ text: 'native ok' }],
    });
    expect(piAiClient.callCount).toBe(1);
  });

  it('bridges pi-ai backend Responses streams with client-executed tools', async () => {
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      models: [{ id: 'faux-chat' }],
      tokenSize: { min: 1000, max: 1000 },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage('dispatcher response stream')]);
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
    });

    const stream = await dispatcher.createResponsesStream(piProviderConfig(), {
      model: 'faux-chat',
      input: [
        {
          role: 'developer',
          tools: [
            {
              description: 'Run code.',
              name: 'exec',
              parameters: { type: 'object', properties: { code: { type: 'string' } } },
              type: 'function',
            },
          ],
          type: 'additional_tools',
        },
        { content: 'Hello', role: 'user' },
      ],
      stream: true,
    });

    const body = await new Response(stream).text();

    expect(body).toContain('response.output_text.delta');
    expect(body).toContain('dispatcher response stream');
    expect(body).toContain('data: [DONE]');
    expect(faux.state.callCount).toBe(1);
  });
});

describe('LLMGatewayProviderDispatcher subscription routing', () => {
  it('rejects malformed Codex tool history before subscription or provider access', async () => {
    const getPairHandle = vi.fn();
    const piAiCalls = {
      createChatCompletion: vi.fn(),
      createChatCompletionStream: vi.fn(),
      createResponses: vi.fn(),
      createResponsesStream: vi.fn(),
    };
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble(piAiCalls as Record<string, unknown>),
      providerSubscriptionAccountManager: {
        getPairHandle,
      } as unknown as ProviderSubscriptionAccountManager,
    });
    const provider = piProviderConfig({
      accountSlotId: 'shared_slot',
      adapterId: 'openai-codex',
      apiKey: null,
      gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
      id: 'codex-work',
      requiresApiKey: false,
      subscriptionProviderId: 'openai-codex',
    } as Partial<ResolvedLLMProviderConfig>);
    const cases = [
      dispatcher.createResponses(provider, {
        input: [
          {
            call_id: 'call_undeclared',
            id: 'ctc_undeclared',
            input: 'text(true);',
            name: 'exec',
            type: 'custom_tool_call',
          },
        ],
        model: 'gpt-test',
      }),
      dispatcher.createResponsesStream(provider, {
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
        model: 'gpt-test',
        stream: true,
      }),
    ];

    for (const response of cases) {
      await expect(response).rejects.toMatchObject({ code: 'unsupported_gateway_feature' });
    }
    expect(getPairHandle).not.toHaveBeenCalled();
    expect(Object.values(piAiCalls).every((call) => call.mock.calls.length === 0)).toBe(true);
  });

  it('routes every subscription candidate only through pi-ai with the exact pair Models', async () => {
    const codexModels = createModels();
    const xaiModels = createModels();
    vi.spyOn(codexModels, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
    vi.spyOn(xaiModels, 'checkAuth').mockResolvedValue({ source: 'OAuth', type: 'oauth' });
    const turnStates: string[] = [];
    const usage = { input_tokens: 8, output_tokens: 2, total_tokens: 10 };
    const piAiCalls = {
      createChatCompletion: vi.fn(
        async (
          _provider: ResolvedLLMProviderConfig,
          _request: OpenAICompatibleChatCompletionRequest,
          _onUsage?: (value: unknown) => void,
          _transport?: unknown,
          _models?: unknown
        ) => ({
          choices: [
            {
              finish_reason: 'stop',
              index: 0,
              message: { content: 'chat', role: 'assistant' },
            },
          ],
          created: 1,
          id: 'chatcmpl_subscription',
          model: 'gpt-test',
          object: 'chat.completion',
        })
      ),
      createChatCompletionStream: vi.fn(async () => new Response('data: [DONE]\n\n').body!),
      createResponses: vi.fn(
        async (
          _provider: ResolvedLLMProviderConfig,
          _request: OpenAICompatibleResponsesRequest,
          onUsage?: (value: unknown) => void,
          transport?: { readonly onCodexTurnState?: (value: string) => void },
          _models?: unknown
        ) => {
          onUsage?.(usage);
          transport?.onCodexTurnState?.('pi-codex-state');
          return {
            id: 'resp_subscription',
            model: 'gpt-test',
            object: 'response',
            output: [],
            status: 'completed',
            usage,
          };
        }
      ),
      createResponsesStream: vi.fn(async () => new Response('data: [DONE]\n\n').body!),
    };
    const getPairHandle = vi.fn(
      async (pair: {
        readonly accountSlotId: string;
        readonly subscriptionProviderId: string;
      }) => ({
        credentials: {} as never,
        models: pair.subscriptionProviderId === 'openai-codex' ? codexModels : xaiModels,
      })
    );
    const providerSubscriptionAccountManager = {
      getPairHandle,
    } as unknown as ProviderSubscriptionAccountManager;
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble(piAiCalls as Record<string, unknown>),
      providerSubscriptionAccountManager,
    });
    const codex = piProviderConfig({
      accountSlotId: 'shared_slot',
      adapterId: 'openai-codex',
      apiKey: null,
      displayName: 'OpenAI Codex',
      gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
      id: 'codex-work',
      requiresApiKey: false,
      subscriptionProviderId: 'openai-codex',
    } as Partial<ResolvedLLMProviderConfig>);
    const xai = piProviderConfig({
      accountSlotId: 'shared_slot',
      adapterId: 'xai',
      apiKey: null,
      displayName: 'xAI',
      gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
      id: 'xai-work',
      requiresApiKey: false,
      subscriptionProviderId: 'xai',
    } as Partial<ResolvedLLMProviderConfig>);
    const codexContext = {
      onUsage: vi.fn(),
      transport: {
        codexTurnState: 'previous-state',
        onCodexTurnState: (state: string) => turnStates.push(state),
      },
    } as unknown as NonNullable<Parameters<LLMGatewayProviderDispatcher['createResponses']>[2]>;
    const xaiContext = {} as NonNullable<
      Parameters<LLMGatewayProviderDispatcher['createResponses']>[2]
    >;

    await dispatcher.createResponses(codex, { input: 'Hello', model: 'gpt-test' }, codexContext);
    await dispatcher.createChatCompletion(
      xai,
      { messages: [{ content: 'Hello', role: 'user' }], model: 'gpt-test' },
      xaiContext
    );

    expect(getPairHandle.mock.calls.map(([pair]) => pair)).toEqual([
      { accountSlotId: 'shared_slot', subscriptionProviderId: 'openai-codex' },
      { accountSlotId: 'shared_slot', subscriptionProviderId: 'xai' },
    ]);
    expect(codexModels.checkAuth).toHaveBeenCalledOnce();
    expect(codexModels.checkAuth).toHaveBeenCalledWith('openai-codex');
    expect(xaiModels.checkAuth).toHaveBeenCalledOnce();
    expect(xaiModels.checkAuth).toHaveBeenCalledWith('xai');
    expect(piAiCalls.createResponses).toHaveBeenCalledOnce();
    expect(piAiCalls.createResponses.mock.calls[0]?.[4]).toBe(codexModels);
    expect(piAiCalls.createChatCompletion).toHaveBeenCalledOnce();
    expect(piAiCalls.createChatCompletion.mock.calls[0]?.[4]).toBe(xaiModels);
    expect(piAiCalls.createChatCompletionStream).not.toHaveBeenCalled();
    expect(piAiCalls.createResponsesStream).not.toHaveBeenCalled();
    expect(codexContext.onUsage).toHaveBeenCalledOnce();
    expect(codexContext.onUsage).toHaveBeenCalledWith(usage);
    expect(turnStates).toEqual(['pi-codex-state']);
  });
});

describe('LLMGatewayProviderDispatcher cancellation', () => {
  it('forwards one dispatch signal through pi-ai for ordinary and subscription calls', async () => {
    const abortController = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    const piAiClient = asPiAiGatewayClientDouble({
      createChatCompletion: async (
        _provider: ResolvedLLMProviderConfig,
        request: OpenAICompatibleChatCompletionRequest,
        _onUsage?: (usage: unknown) => void,
        transport?: { readonly signal?: AbortSignal }
      ): Promise<OpenAICompatibleChatCompletionResponse> => {
        seenSignals.push(transport?.signal);
        return {
          choices: [
            {
              finish_reason: 'stop',
              index: 0,
              message: { content: 'pi signal', role: 'assistant' },
            },
          ],
          created: 1,
          id: 'chatcmpl_pi_signal',
          model: request.model,
          object: 'chat.completion',
        };
      },
      createResponses: async (
        _provider: ResolvedLLMProviderConfig,
        request: OpenAICompatibleResponsesRequest,
        _onUsage?: (usage: unknown) => void,
        transport?: { readonly signal?: AbortSignal }
      ): Promise<OpenAICompatibleResponsesResponse> => {
        seenSignals.push(transport?.signal);
        return {
          id: 'resp_codex_signal',
          model: request.model,
          object: 'response',
          output: [],
          status: 'completed',
        };
      },
    });
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient,
    });
    const dispatchContext = {
      models: createModels(),
      transport: { signal: abortController.signal },
    } as NonNullable<Parameters<LLMGatewayProviderDispatcher['createResponses']>[2]> & {
      readonly transport: { readonly signal: AbortSignal };
    };

    await dispatcher.createChatCompletion(
      piProviderConfig(),
      { messages: [{ content: 'Hello', role: 'user' }], model: 'faux-chat' },
      dispatchContext
    );
    await dispatcher.createResponses(
      piProviderConfig({
        accountSlotId: 'team',
        adapterId: 'openai-codex',
        apiKey: null,
        displayName: 'OpenAI Codex',
        gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        id: 'codex-team',
        requiresApiKey: false,
        subscriptionProviderId: 'openai-codex',
      } as Partial<ResolvedLLMProviderConfig>),
      { input: 'Hello', model: 'gpt-test' },
      dispatchContext
    );

    expect(seenSignals).toEqual([abortController.signal, abortController.signal]);
  });
});

describe('LLMGatewayProviderDispatcher Codex chat bridge admission', () => {
  function codexPair() {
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
    faux.setResponses([fauxAssistantMessage('Codex admitted.')]);
    return { faux, pairModels };
  }

  function codexProvider() {
    return piProviderConfig({
      accountSlotId: 'work',
      adapterId: 'openai-codex',
      apiKey: null,
      displayName: 'OpenAI Codex',
      gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
      id: 'codex-work',
      models: ['openai-codex/gpt-5.6-sol'],
      requiresApiKey: false,
      subscriptionProviderId: 'openai-codex',
    } as Partial<ResolvedLLMProviderConfig>);
  }

  it('rejects malformed metadata on the Codex Chat Completions bridge before Provider access', async () => {
    const { faux, pairModels } = codexPair();
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient(),
    });

    await expect(
      dispatcher.createChatCompletion(
        codexProvider(),
        {
          model: 'openai-codex/gpt-5.6-sol',
          messages: [
            { role: 'system', content: 'You are the OpenKit Assistant.' },
            { role: 'user', content: 'Hello' },
          ],
          metadata: [],
        },
        {
          models: pairModels,
          promptCacheScope: {
            sessionId:
              'chat-mode:ws_00000000-0000-7210-b610-cfb6bd7096ee:th_00000000-0000-7f5f-834d-441994676939',
            workspaceId: 'ws_00000000-0000-7210-b610-cfb6bd7096ee',
          },
          usageEndpoint: 'quick_chat',
        }
      )
    ).rejects.toMatchObject({
      code: 'unsupported_gateway_feature',
      feature: 'pi-ai metadata',
    });
    expect(faux.state.callCount).toBe(0);
  });

  it.each([false, true])(
    'admits a scoped Codex Chat Completions bridge through real Responses admission; metadata=%s',
    async (withMetadata) => {
      const { faux, pairModels } = codexPair();
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient(),
      });

      const response = await dispatcher.createChatCompletion(
        codexProvider(),
        {
          model: 'openai-codex/gpt-5.6-sol',
          messages: [
            { role: 'system', content: 'You are the OpenKit Assistant.' },
            { role: 'user', content: 'Hello' },
          ],
          ...(withMetadata
            ? {
                metadata: {
                  openkit: {
                    sessionId:
                      'chat-mode:ws_00000000-0000-7210-b610-cfb6bd7096ee:th_00000000-0000-7f5f-834d-441994676939',
                    workspaceId: 'ws_00000000-0000-7210-b610-cfb6bd7096ee',
                  },
                },
              }
            : {}),
        },
        {
          models: pairModels,
          promptCacheScope: {
            sessionId:
              'chat-mode:ws_00000000-0000-7210-b610-cfb6bd7096ee:th_00000000-0000-7f5f-834d-441994676939',
            workspaceId: 'ws_00000000-0000-7210-b610-cfb6bd7096ee',
          },
          usageEndpoint: 'quick_chat',
        }
      );

      expect(response.choices[0]?.message.content).toBe('Codex admitted.');
      expect(faux.state.callCount).toBe(1);
    }
  );
});

describe('Responses-native Chat function round trip', () => {
  it.each(['{"x":1}', '{ "x": 1 }'])(
    'preserves stock-parser function arguments through the production bridge: %s',
    async (args) => {
      // Only external fetch is replaced: stock parsing, PiAiGatewayClient and dispatch remain real.
      const credential = {
        type: 'oauth' as const,
        access: [
          'e30',
          Buffer.from(
            JSON.stringify({
              'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-probe' },
            })
          ).toString('base64url'),
          'signature',
        ].join('.'),
        refresh: 'synthetic',
        expires: Date.now() + 3_600_000,
      };
      const models = createModels({
        credentials: {
          async delete() {},
          async list() {
            return [{ providerId: 'openai-codex', type: 'oauth' }];
          },
          async modify(_id, update) {
            return update(credential);
          },
          async read() {
            return credential;
          },
        },
      });
      models.setProvider(openaiCodexProvider());
      const item = {
        type: 'function_call',
        id: 'fc_probe',
        call_id: 'call_probe',
        name: 'lookup',
        namespace: 'functions',
        arguments: args,
        status: 'completed',
      };
      const events = [
        {
          type: 'response.created',
          response: { id: 'resp_probe', status: 'in_progress', output: [] },
        },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...item, arguments: '', status: 'in_progress' },
        },
        {
          type: 'response.function_call_arguments.delta',
          output_index: 0,
          item_id: item.id,
          delta: args,
        },
        { type: 'response.output_item.done', output_index: 0, item },
        {
          type: 'response.completed',
          response: {
            id: 'resp_probe',
            status: 'completed',
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ];
      const fetch = vi.fn(
        async () =>
          new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
      );
      vi.stubGlobal('fetch', fetch);
      try {
        const stream = await new LLMGatewayProviderDispatcher({}).createChatCompletionStream(
          piProviderConfig({
            adapterId: 'openai-codex',
            apiKey: null,
            gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
            id: 'codex-probe',
            models: ['openai-codex/gpt-5.6-sol'],
            requiresApiKey: false,
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'probe',
          } as Partial<ResolvedLLMProviderConfig>),
          {
            model: 'openai-codex/gpt-5.6-sol',
            messages: [{ role: 'user', content: 'Call lookup' }],
            tools: [
              {
                type: 'function',
                function: {
                  name: 'lookup',
                  parameters: {
                    type: 'object',
                    properties: { x: { type: 'number' } },
                    required: ['x'],
                  },
                },
              },
            ],
          },
          { models }
        );
        const wire = await new Response(stream).text();
        const chunks = wire
          .split('\n\n')
          .filter((frame) => frame && frame !== 'data: [DONE]')
          .map((frame) => JSON.parse(frame.slice(6)));
        const calls = chunks.flatMap((chunk) => chunk.choices[0].delta.tool_calls ?? []);
        expect(calls[0]).toMatchObject({
          id: 'call_probe',
          index: 0,
          type: 'function',
          function: { name: 'lookup' },
        });
        // Completion reserializes JSON; retain the raw delta bytes exactly once downstream.
        expect(calls.map((call) => call.function.arguments ?? '').join('')).toBe(args);
        expect(chunks.at(-1).choices[0].finish_reason).toBe('tool_calls');
        expect(wire.split('data: [DONE]')).toHaveLength(2);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('releases function output with correlated success and maps continuation through the actual dispatcher', async () => {
    const item = {
      call_id: 'call_dispatch',
      id: 'fc_dispatch',
      name: 'lookup',
      arguments: '{"id":"one"}',
    };
    const faux = fauxProvider({
      provider: 'anthropic_primary',
      api: 'openai-responses',
      models: [{ id: 'faux-chat' }],
    });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall(item.name, { id: 'one' }, { id: `${item.call_id}|${item.id}` })],
        { responseId: 'resp_dispatch_tool', stopReason: 'toolUse' }
      ),
      (context) => {
        expect(context.messages.filter((message) => message.role !== 'system')).toMatchObject([
          { role: 'user', content: 'Lookup one' },
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: item.call_id, name: item.name, arguments: { id: 'one' } },
            ],
          },
          {
            role: 'toolResult',
            toolCallId: item.call_id,
            content: [{ type: 'text', text: 'one-result' }],
          },
        ]);
        return fauxAssistantMessage('Found');
      },
    ]);
    const piAiClient = new PiAiGatewayClient({ models });
    const nativeStream = vi.spyOn(piAiClient, 'createChatCompletionStream');
    const provider = piProviderConfig({
      gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
    });
    const dispatcher = new LLMGatewayProviderDispatcher({ piAiClient });
    const onUsage = vi.fn();
    let execution: GatewayAttemptContext | undefined;
    const states: string[] = [];
    const stream = await executeGatewayPlan({
      allowFailover: false,
      selections: [{ selected: true, reason: 'primary' } as GatewaySelection],
      signal: new AbortController().signal,
      attempt: async (_selection, context) => {
        execution = context;
        return context.prepareStream(
          await dispatcher.createChatCompletionStream(
            provider,
            {
              model: 'faux-chat',
              messages: [{ role: 'user', content: 'Lookup one' }],
              tools: [{ type: 'function', function: { name: 'lookup' } }],
            },
            { onUsage }
          ),
          (state) => {
            states.push(state);
          }
        );
      },
    });
    const wire = await new Response(stream).text();
    const chunks = wire
      .split('\n\n')
      .filter((frame) => frame && frame !== 'data: [DONE]')
      .map((frame) => JSON.parse(frame.slice(6)));
    const calls = chunks.flatMap((frame) => frame.choices[0].delta.tool_calls ?? []);
    expect(calls[0]).toMatchObject({
      index: 0,
      id: 'call_dispatch',
      type: 'function',
      function: { name: 'lookup' },
    });
    expect(calls.map((call) => call.function.arguments ?? '').join('')).toBe(item.arguments);
    expect(chunks.at(-1)).toMatchObject({
      id: 'chatcmpl_resp_dispatch_tool',
      choices: [{ finish_reason: 'tool_calls' }],
    });
    expect(execution?.outputBegan).toBe(true);
    expect(states).toContain('output');
    expect(states.at(-1)).toBe('completed');
    expect(onUsage).toHaveBeenCalledOnce();
    const nativeComplete = vi.spyOn(piAiClient, 'createChatCompletion');
    const result = await dispatcher.createChatCompletion(provider, {
      model: 'faux-chat',
      messages: [
        { role: 'user', content: 'Lookup one' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: item.call_id,
              type: 'function',
              function: { name: item.name, arguments: item.arguments },
            },
          ],
        } as OpenAICompatibleChatMessage,
        { role: 'tool', tool_call_id: item.call_id, content: 'one-result' },
      ],
    });
    expect(result.choices[0]?.message.content).toBe('Found');
    expect(nativeComplete).toHaveBeenCalledOnce();
    expect(faux.state.callCount).toBe(2);
    expect(nativeStream).toHaveBeenCalledOnce();
  });

  it('rejects unsupported Chat semantics before a native provider call', async () => {
    const piAiClient = new PiAiGatewayClient();
    const call = vi.spyOn(piAiClient, 'createResponsesStream');
    const dispatcher = new LLMGatewayProviderDispatcher({ piAiClient });
    await expect(
      dispatcher.createChatCompletionStream(
        piProviderConfig({
          gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
        }),
        {
          model: 'faux-chat',
          messages: [{ role: 'user', content: 'Hi' }],
          response_format: { type: 'json_schema' },
        }
      )
    ).rejects.toMatchObject({ code: 'unsupported_gateway_feature', status: 400 });
    expect(call).not.toHaveBeenCalled();
  });
});
