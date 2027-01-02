import { zstdDecompressSync } from 'node:zlib';
import {
  type CredentialInfo,
  type CredentialStore,
  createModels,
  type OAuthCredential,
} from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { createDefaultPiAiGatewayModels } from './stock-providers.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const WEATHER_CHAT_TOOL = {
  type: 'function' as const,
  function: {
    name: 'lookup_weather',
    description: 'Look up weather for one city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
};

const WEATHER_RESPONSES_TOOL = {
  type: 'function' as const,
  name: 'lookup_weather',
  description: 'Look up weather for one city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
};

interface CapturedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

async function readCapturedRequest(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<CapturedRequest> {
  const request = new Request(input, init);
  const raw = Buffer.from(await request.arrayBuffer());
  const text = (
    request.headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(raw) : raw
  ).toString('utf8');
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return {
    url: request.url,
    headers,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

async function readSseJsonEvents(
  stream: ReadableStream<Uint8Array>
): Promise<Record<string, unknown>[]> {
  const body = await new Response(stream).text();
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
}

function anthropicToolCallSse(model: string): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_tool_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_weather_1', name: 'lookup_weather', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"city":' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '"Sydney"}' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 9 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } }
  );
}

function googleToolCallSse(): Response {
  const chunk = {
    responseId: 'resp_google_tool_1',
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'lookup_weather', args: { city: 'Sydney' } } }],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function responsesToolCallSse(responseId: string): Response {
  const item = {
    id: 'fc_weather_1',
    type: 'function_call',
    call_id: 'call_weather_1',
    name: 'lookup_weather',
    arguments: '{"city":"Sydney"}',
    status: 'completed',
  };
  const response = {
    id: responseId,
    object: 'response',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
  };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '', status: 'in_progress' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: item.id,
      delta: '{"city":',
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: item.id,
      delta: '"Sydney"}',
    },
    {
      type: 'response.function_call_arguments.done',
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } }
  );
}

function openAIChatToolCallSse(model: string): Response {
  const chunks = [
    {
      id: 'chatcmpl_tool_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_chat_weather_1',
                type: 'function',
                function: { name: 'lookup_weather', arguments: '{"city":' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl_tool_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"Sydney"}' } }],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl_tool_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
    },
  ];
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } }
  );
}

function collectChatToolCall(events: readonly Record<string, unknown>[]) {
  let name = '';
  let args = '';
  let finishReason: unknown;
  for (const event of events) {
    const choice = (event.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta as {
      tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
    };
    const call = delta?.tool_calls?.[0]?.function;
    if (call?.name) name += call.name;
    if (call?.arguments) args += call.arguments;
  }
  return { name, args, finishReason };
}

function providerConfig(
  overrides: Partial<ResolvedLLMProviderConfig> & {
    readonly modelMetadata?: Readonly<Record<string, unknown>>;
    readonly vendor?: string;
  }
): ResolvedLLMProviderConfig {
  return {
    adapterId: 'openai',
    apiKey: 'synthetic-key',
    baseUrl: null,
    displayName: 'Synthetic Provider',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged', decisions: 'bridged' },
    id: 'synthetic',
    models: [],
    requiresApiKey: true,
    ...overrides,
  } as ResolvedLLMProviderConfig;
}

describe('pi-ai vendor formats: streamed tool call per upstream protocol', () => {
  it('Anthropic (anthropic-messages): sends Anthropic request and streams tool_use call', async () => {
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return anthropicToolCallSse('claude-sonnet-5-6');
    });

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'anthropic',
      vendor: 'anthropic',
      id: 'anthropic',
      displayName: 'Anthropic',
      apiKey: 'synthetic-anthropic-key',
      baseUrl: 'https://api.anthropic.com',
      models: ['claude-sonnet-5-6'],
    });
    const events = await readSseJsonEvents(
      await client.createChatCompletionStream(provider, {
        model: 'claude-sonnet-5-6',
        messages: [{ role: 'user', content: 'Weather in Sydney?' }],
        tools: [WEATHER_CHAT_TOOL],
        stream: true,
      })
    );

    expect(captured).toHaveLength(1);
    expect(new URL(captured[0]!.url).origin + new URL(captured[0]!.url).pathname).toBe(
      'https://api.anthropic.com/v1/messages'
    );
    expect(captured[0]?.headers['x-api-key']).toBe('synthetic-anthropic-key');
    expect(captured[0]?.headers['anthropic-version']).toBeDefined();
    expect(captured[0]?.body).toMatchObject({
      model: 'claude-sonnet-5-6',
      tools: expect.arrayContaining([
        expect.objectContaining({ name: 'lookup_weather', input_schema: expect.any(Object) }),
      ]),
    });
    expect(collectChatToolCall(events)).toEqual({
      name: 'lookup_weather',
      args: '{"city":"Sydney"}',
      finishReason: 'tool_calls',
    });
  });

  it('Google (google-generative-ai / @google/genai 3.x): sends Gemini request and streams functionCall', async () => {
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return googleToolCallSse();
    });

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'google',
      vendor: 'google',
      id: 'google',
      displayName: 'Google Gemini',
      apiKey: 'synthetic-google-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      models: ['gemini-4-neon'],
    });
    const events = await readSseJsonEvents(
      await client.createChatCompletionStream(provider, {
        model: 'gemini-4-neon',
        messages: [{ role: 'user', content: 'Weather in Sydney?' }],
        tools: [WEATHER_CHAT_TOOL],
        stream: true,
      })
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse'
    );
    expect(captured[0]?.headers['x-goog-api-key']).toBe('synthetic-google-key');
    expect(captured[0]?.body.tools).toEqual([
      expect.objectContaining({
        functionDeclarations: [expect.objectContaining({ name: 'lookup_weather' })],
      }),
    ]);
    expect(collectChatToolCall(events)).toEqual({
      name: 'lookup_weather',
      args: '{"city":"Sydney"}',
      finishReason: 'tool_calls',
    });
  });

  it('OpenAI Responses (openai-responses / openai 7.59): sends Responses request and streams function_call', async () => {
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return responsesToolCallSse('resp_openai_tool_1');
    });

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'openai',
      vendor: 'openai',
      id: 'openai',
      displayName: 'OpenAI',
      apiKey: 'synthetic-openai-key',
      baseUrl: 'https://api.openai.com/v1',
      gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native', decisions: 'native' },
      models: ['gpt-6.2-sol'],
    });
    const events = await readSseJsonEvents(
      await client.createResponsesStream(provider, {
        model: 'gpt-6.2-sol',
        input: 'Weather in Sydney?',
        tools: [WEATHER_RESPONSES_TOOL],
        stream: true,
      })
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect(captured[0]?.headers.authorization).toBe('Bearer synthetic-openai-key');
    expect(captured[0]?.body).toMatchObject({
      model: 'gpt-6.2-sol',
      input: expect.arrayContaining([
        expect.objectContaining({
          type: 'additional_tools',
          tools: [expect.objectContaining({ type: 'function', name: 'lookup_weather' })],
        }),
      ]),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'response.output_item.done',
        item: expect.objectContaining({
          type: 'function_call',
          call_id: 'call_weather_1',
          name: 'lookup_weather',
          arguments: '{"city":"Sydney"}',
          status: 'completed',
        }),
      })
    );
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          expect.objectContaining({
            type: 'function_call',
            name: 'lookup_weather',
            arguments: '{"city":"Sydney"}',
          }),
        ],
      },
    });
  });

  it('OpenAI Chat (openai-completions / openai 7.59): sends Chat Completions request and streams tool_calls', async () => {
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return openAIChatToolCallSse('openai/gpt-5.1');
    });

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'openrouter',
      vendor: 'openrouter',
      id: 'openrouter',
      displayName: 'OpenRouter',
      apiKey: 'synthetic-openrouter-key',
      baseUrl: 'https://openrouter.ai/api/v1',
      models: ['openai/gpt-5.1'],
    });
    const events = await readSseJsonEvents(
      await client.createChatCompletionStream(provider, {
        model: 'openai/gpt-5.1',
        messages: [{ role: 'user', content: 'Weather in Sydney?' }],
        tools: [WEATHER_CHAT_TOOL],
        stream: true,
      })
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(captured[0]?.headers.authorization).toBe('Bearer synthetic-openrouter-key');
    expect(captured[0]?.body).toMatchObject({
      model: 'openai/gpt-5.1',
      tools: [
        expect.objectContaining({
          type: 'function',
          function: expect.objectContaining({ name: 'lookup_weather' }),
        }),
      ],
    });
    expect(collectChatToolCall(events)).toEqual({
      name: 'lookup_weather',
      args: '{"city":"Sydney"}',
      finishReason: 'tool_calls',
    });
  });

  it('ChatGPT subscription (openai-codex-responses): sends Codex Responses request and streams function_call', async () => {
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return responsesToolCallSse('resp_codex_tool_1');
    });

    const jwt = `header.${Buffer.from(
      JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_synthetic' } })
    ).toString('base64')}.sig`;
    const credential: OAuthCredential = {
      type: 'oauth',
      access: jwt,
      refresh: 'refresh-synthetic',
      expires: Date.now() + 3_600_000,
    };
    const credentials: CredentialStore = {
      async list(): Promise<readonly CredentialInfo[]> {
        return [{ providerId: 'openai-codex', type: 'oauth' }];
      },
      async read(providerId) {
        return providerId === 'openai-codex' ? credential : undefined;
      },
      async modify() {
        throw new Error('Unexpired synthetic credential must not refresh.');
      },
      async delete() {},
    };
    const pairModels = createModels({ credentials });
    pairModels.setProvider(openaiCodexProvider());

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'openai-codex',
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'slot_1',
      id: 'openai_codex',
      displayName: 'OpenAI Codex',
      apiKey: null,
      requiresApiKey: false,
      gatewayCapabilities: {
        chatCompletions: 'bridged',
        responses: 'native',
        decisions: 'bridged',
      },
      models: ['openai-codex/gpt-6.2-sol'],
    });
    const events = await readSseJsonEvents(
      await client.createResponsesStream(
        provider,
        {
          model: 'openai-codex/gpt-6.2-sol',
          input: 'Weather in Sydney?',
          tools: [WEATHER_RESPONSES_TOOL],
          stream: true,
        },
        undefined,
        {},
        pairModels
      )
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(captured[0]?.headers.authorization).toBe(`Bearer ${jwt}`);
    expect(captured[0]?.headers['chatgpt-account-id']).toBe('acct_synthetic');
    expect(captured[0]?.body).toMatchObject({
      model: 'gpt-6.2-sol',
      input: expect.arrayContaining([
        expect.objectContaining({
          type: 'additional_tools',
          tools: [expect.objectContaining({ type: 'function', name: 'lookup_weather' })],
        }),
      ]),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'response.output_item.done',
        item: expect.objectContaining({
          type: 'function_call',
          call_id: 'call_weather_1',
          name: 'lookup_weather',
          arguments: '{"city":"Sydney"}',
          status: 'completed',
        }),
      })
    );
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          expect.objectContaining({
            type: 'function_call',
            name: 'lookup_weather',
            arguments: '{"city":"Sydney"}',
          }),
        ],
      },
    });
  });
});

describe('DA-1 dropped-model vendor format continuity', () => {
  it.each([
    { baseUrl: 'https://api.anthropic.com', expectedUrl: 'https://api.anthropic.com/v1/messages' },
    { baseUrl: null, expectedUrl: 'https://api.anthropic.com/v1/messages' },
    {
      baseUrl: 'https://proxy.example.test',
      expectedUrl: 'https://proxy.example.test/v1/messages',
    },
  ])(
    'sends dropped Anthropic model claude-sonnet-4-5 in Anthropic format (baseUrl=$baseUrl)',
    async ({ baseUrl, expectedUrl }) => {
      expect(
        createDefaultPiAiGatewayModels().getModel('anthropic', 'claude-sonnet-4-5')
      ).toBeUndefined();
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return anthropicToolCallSse('claude-sonnet-4-5');
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId: 'anthropic',
        vendor: 'anthropic',
        id: 'anthropic',
        displayName: 'Anthropic',
        apiKey: 'synthetic-anthropic-key',
        baseUrl,
        models: ['claude-sonnet-4-5'],
      });
      const events = await readSseJsonEvents(
        await client.createChatCompletionStream(provider, {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Weather in Sydney?' }],
          tools: [WEATHER_CHAT_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(new URL(captured[0]!.url).origin + new URL(captured[0]!.url).pathname).toBe(
        expectedUrl
      );
      expect(captured[0]?.headers['x-api-key']).toBe('synthetic-anthropic-key');
      expect(captured[0]?.headers.authorization).toBeUndefined();
      expect(captured[0]?.body).toMatchObject({
        model: 'claude-sonnet-4-5',
        tools: expect.arrayContaining([
          expect.objectContaining({ name: 'lookup_weather', input_schema: expect.any(Object) }),
        ]),
      });
      expect(collectChatToolCall(events)).toEqual({
        name: 'lookup_weather',
        args: '{"city":"Sydney"}',
        finishReason: 'tool_calls',
      });
    }
  );

  it.each([
    {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      expectedUrl:
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse',
    },
    {
      baseUrl: null,
      expectedUrl:
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse',
    },
    {
      baseUrl: 'https://proxy.example.test/v1beta',
      expectedUrl:
        'https://proxy.example.test/v1beta/models/gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse',
    },
  ])(
    'sends dropped Google model gemini-3.1-flash-lite-preview in Google format (baseUrl=$baseUrl)',
    async ({ baseUrl, expectedUrl }) => {
      expect(
        createDefaultPiAiGatewayModels().getModel('google', 'gemini-3.1-flash-lite-preview')
      ).toBeUndefined();
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return googleToolCallSse();
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId: 'google',
        vendor: 'google',
        id: 'google',
        displayName: 'Google Gemini',
        apiKey: 'synthetic-google-key',
        baseUrl,
        models: ['gemini-3.1-flash-lite-preview'],
      });
      const events = await readSseJsonEvents(
        await client.createChatCompletionStream(provider, {
          model: 'gemini-3.1-flash-lite-preview',
          messages: [{ role: 'user', content: 'Weather in Sydney?' }],
          tools: [WEATHER_CHAT_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe(expectedUrl);
      expect(captured[0]?.headers['x-goog-api-key']).toBe('synthetic-google-key');
      expect(captured[0]?.headers.authorization).toBeUndefined();
      expect(collectChatToolCall(events)).toEqual({
        name: 'lookup_weather',
        args: '{"city":"Sydney"}',
        finishReason: 'tool_calls',
      });
    }
  );

  it.each([
    {
      label: 'Google OpenAI-compatible address',
      adapterId: 'google',
      vendor: 'google',
      id: 'google',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-never-listed-compat',
      expectedUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    },
    {
      label: 'Anthropic /v1 Chat-compatible address',
      adapterId: 'anthropic',
      vendor: 'anthropic',
      id: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-never-listed-compat',
      expectedUrl: 'https://api.anthropic.com/v1/chat/completions',
    },
    {
      label: 'Chat-only proxy named id=anthropic without vendor',
      adapterId: 'custom-proxy',
      vendor: undefined,
      id: 'anthropic',
      baseUrl: 'https://proxy.example.test/v1',
      model: 'claude-never-listed-proxy',
      expectedUrl: 'https://proxy.example.test/v1/chat/completions',
    },
  ])(
    'keeps OpenAI Chat format for never-listed model at non-stock address ($label)',
    async ({ adapterId, vendor, id, baseUrl, model, expectedUrl }) => {
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return openAIChatToolCallSse(model);
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId,
        ...(vendor ? { vendor } : {}),
        id,
        displayName: 'Compat Proxy',
        apiKey: 'synthetic-compat-key',
        baseUrl,
        models: [model],
        modelMetadata: { [model]: { limit: { context: 128_000 } } },
      });
      const events = await readSseJsonEvents(
        await client.createChatCompletionStream(provider, {
          model,
          messages: [{ role: 'user', content: 'Weather in Sydney?' }],
          tools: [WEATHER_CHAT_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe(expectedUrl);
      expect(captured[0]?.headers.authorization).toBe('Bearer synthetic-compat-key');
      expect(captured[0]?.headers['x-api-key']).toBeUndefined();
      expect(captured[0]?.headers['x-goog-api-key']).toBeUndefined();
      expect(collectChatToolCall(events)).toEqual({
        name: 'lookup_weather',
        args: '{"city":"Sydney"}',
        finishReason: 'tool_calls',
      });
    }
  );

  it('keeps OpenAI Responses format for never-listed model at non-stock native-responses proxy', async () => {
    const model = 'gemini-never-listed-responses-proxy';
    const captured: CapturedRequest[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push(await readCapturedRequest(input, init));
      return responsesToolCallSse('resp_proxy_native');
    });

    const client = new PiAiGatewayClient();
    const provider = providerConfig({
      adapterId: 'custom-proxy',
      id: 'google',
      displayName: 'Responses Proxy',
      apiKey: 'synthetic-proxy-key',
      baseUrl: 'https://proxy.example.test/v1',
      gatewayCapabilities: {
        chatCompletions: 'bridged',
        responses: 'native',
        decisions: 'native',
      },
      models: [model],
      modelMetadata: { [model]: { limit: { context: 128_000 } } },
    });
    const events = await readSseJsonEvents(
      await client.createResponsesStream(provider, {
        model,
        input: 'Weather in Sydney?',
        tools: [WEATHER_RESPONSES_TOOL],
        stream: true,
      })
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://proxy.example.test/v1/responses');
    expect(captured[0]?.headers.authorization).toBe('Bearer synthetic-proxy-key');
    expect(captured[0]?.headers['x-goog-api-key']).toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          expect.objectContaining({
            type: 'function_call',
            name: 'lookup_weather',
            arguments: '{"city":"Sydney"}',
          }),
        ],
      },
    });
  });

  it.each(['https://api.anthropic.com', null])(
    'sends never-listed Anthropic model in Anthropic format at stock or omitted address (baseUrl=%s)',
    async (baseUrl) => {
      const model = 'claude-future-unlisted';
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return anthropicToolCallSse(model);
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId: 'anthropic',
        vendor: 'anthropic',
        id: 'anthropic',
        displayName: 'Anthropic',
        apiKey: 'synthetic-anthropic-key',
        baseUrl,
        models: [model],
        modelMetadata: { [model]: { limit: { context: 200_000 } } },
      });
      const events = await readSseJsonEvents(
        await client.createChatCompletionStream(provider, {
          model,
          messages: [{ role: 'user', content: 'Weather in Sydney?' }],
          tools: [WEATHER_CHAT_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(new URL(captured[0]!.url).origin + new URL(captured[0]!.url).pathname).toBe(
        'https://api.anthropic.com/v1/messages'
      );
      expect(captured[0]?.headers['x-api-key']).toBe('synthetic-anthropic-key');
      expect(collectChatToolCall(events)).toEqual({
        name: 'lookup_weather',
        args: '{"city":"Sydney"}',
        finishReason: 'tool_calls',
      });
    }
  );

  it.each(['https://generativelanguage.googleapis.com/v1beta', null])(
    'sends never-listed Google model in Google format at stock or omitted address (baseUrl=%s)',
    async (baseUrl) => {
      const model = 'gemini-future-unlisted';
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return googleToolCallSse();
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId: 'google',
        vendor: 'google',
        id: 'google',
        displayName: 'Google Gemini',
        apiKey: 'synthetic-google-key',
        baseUrl,
        models: [model],
        modelMetadata: { [model]: { limit: { context: 1_000_000 } } },
      });
      const events = await readSseJsonEvents(
        await client.createChatCompletionStream(provider, {
          model,
          messages: [{ role: 'user', content: 'Weather in Sydney?' }],
          tools: [WEATHER_CHAT_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-future-unlisted:streamGenerateContent?alt=sse'
      );
      expect(captured[0]?.headers['x-goog-api-key']).toBe('synthetic-google-key');
      expect(collectChatToolCall(events)).toEqual({
        name: 'lookup_weather',
        args: '{"city":"Sydney"}',
        finishReason: 'tool_calls',
      });
    }
  );

  it.each([
    { model: 'gpt-5', baseUrl: 'https://api.openai.com/v1' },
    { model: 'o3', baseUrl: null },
  ])(
    'sends dropped OpenAI model $model in OpenAI Responses format (baseUrl=$baseUrl)',
    async ({ model, baseUrl }) => {
      expect(createDefaultPiAiGatewayModels().getModel('openai', model)).toBeUndefined();
      const captured: CapturedRequest[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        captured.push(await readCapturedRequest(input, init));
        return responsesToolCallSse(`resp_dropped_${model}`);
      });

      const client = new PiAiGatewayClient();
      const provider = providerConfig({
        adapterId: 'openai',
        vendor: 'openai',
        id: 'openai',
        displayName: 'OpenAI',
        apiKey: 'synthetic-openai-key',
        baseUrl,
        gatewayCapabilities: {
          chatCompletions: 'bridged',
          responses: 'native',
          decisions: 'native',
        },
        models: [model],
      });
      const events = await readSseJsonEvents(
        await client.createResponsesStream(provider, {
          model,
          input: 'Weather in Sydney?',
          tools: [WEATHER_RESPONSES_TOOL],
          stream: true,
        })
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.url).toBe('https://api.openai.com/v1/responses');
      expect(captured[0]?.headers.authorization).toBe('Bearer synthetic-openai-key');
      expect(captured[0]?.body).toMatchObject({ model });
      expect(events.at(-1)).toMatchObject({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            expect.objectContaining({
              type: 'function_call',
              name: 'lookup_weather',
              arguments: '{"city":"Sydney"}',
            }),
          ],
        },
      });
    }
  );
});
