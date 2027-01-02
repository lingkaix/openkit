import fs, { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpanKind, SpanStatusCode, type Tracer } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan, TracerProvider } from '@opentelemetry/sdk-trace';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import {
  createHttpTelemetryMiddleware,
  shutdownTelemetry,
  startTelemetry as startProductionTelemetry,
} from '../telemetry.js';
import { asPiAiGatewayClientDouble } from '../test-support/pi-ai-gateway-client-double.js';
import { ModelCapture } from './model-capture.js';
import type {
  OpenAICompatibleChatCompletionResponse,
  OpenAICompatibleResponsesResponse,
} from './openai-compatible-client.js';
import { OpenAICompatibleProviderError } from './openai-compatible-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

const VALID_ENDPOINT = 'http://127.0.0.1:4318';
const SECRET_CANARY = 'FAKE_PROVIDER_CREDENTIAL_9999';
const PROMPT_CANARY = 'PROMPT_CANARY_PRIVATE_TEXT_8888';
const ANSWER_CANARY = 'ANSWER_CANARY_PRIVATE_TEXT_7777';
const HEADER_CANARY = 'Bearer FAKE_HEADER_CREDENTIAL_6666';

const readFilesystemStats = fs.statfs;
let logDirectory: string;
let telemetryDirectory: string;

beforeEach(async () => {
  logDirectory = await mkdtemp(join(tmpdir(), 'model-telemetry-'));
  telemetryDirectory = join(logDirectory, 'data.telemetry');
  vi.spyOn(fs, 'statfs').mockImplementation(async (...args) => {
    const stats = await readFilesystemStats(...args);
    const capacity = {
      type: 0xef53,
      bsize: 4096,
      blocks: 1_048_576,
      bfree: 1_048_576,
      bavail: 1_048_576,
      files: 1_000_000,
      ffree: 900_000,
    };
    return Object.assign(
      stats,
      typeof stats.bsize === 'bigint'
        ? Object.fromEntries(Object.entries(capacity).map(([key, value]) => [key, BigInt(value)]))
        : capacity
    );
  });
});

afterEach(async () => {
  try {
    await shutdownTelemetry();
  } finally {
    vi.restoreAllMocks();
    await rm(logDirectory, { recursive: true, force: true });
  }
});

function startTestTelemetry(exporter: InMemorySpanExporter, env: NodeJS.ProcessEnv = {}) {
  return startProductionTelemetry({
    bootId: 'boot_model-telemetry',
    telemetryDirectory,
    readReserveBytes: () => 1_000_000_000,
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: VALID_ENDPOINT, ...env },
    exporter,
  });
}

function testProvider(
  overrides: Partial<ResolvedLLMProviderConfig> = {}
): ResolvedLLMProviderConfig {
  return {
    adapterId: 'openai',
    apiKey: SECRET_CANARY,
    backend: 'pi-ai',
    baseUrl: 'https://api.example.invalid/v1',
    displayName: 'Example OpenAI',
    gatewayCapabilities: { chatCompletions: 'native', responses: 'native' },
    id: 'openai_primary',
    models: ['gpt-test'],
    requiresApiKey: true,
    vendor: 'openai',
    ...overrides,
  } as unknown as ResolvedLLMProviderConfig;
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function serializeSpans(spans: readonly ReadableSpan[]): string {
  return JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      kind: span.kind,
      status: span.status,
      attributes: span.attributes,
      events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
      links: span.links.map((link) => ({ attributes: link.attributes })),
      resource: span.resource.attributes,
    }))
  );
}

describe('LLMGatewayProviderDispatcher model-request telemetry spans (gh-219)', () => {
  it('records one product-safe span for non-streaming chat and responses calls with token counts and correlation IDs', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter);

    const chatResponse: OpenAICompatibleChatCompletionResponse = {
      id: 'chatcmpl_1',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-test',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: ANSWER_CANARY },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 42, completion_tokens: 17, total_tokens: 59 },
    };
    const responsesResponse: OpenAICompatibleResponsesResponse = {
      id: 'resp_1',
      object: 'response',
      status: 'completed',
      model: 'gpt-test',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: ANSWER_CANARY }],
        },
      ],
      usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 },
    };

    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, _request, onUsage) => {
          await onUsage?.(chatResponse.usage);
          return chatResponse;
        },
        withOpenKitResponsesReasoningSummary: (_provider, request) => request,
        createResponses: async (_provider, _request, onUsage) => {
          await onUsage?.(responsesResponse.usage);
          return responsesResponse;
        },
      }),
    });

    const provider = testProvider();
    const gotChat = await dispatcher.createChatCompletion(provider, {
      model: 'gpt-test',
      messages: [{ role: 'user', content: PROMPT_CANARY }],
    });
    expect(gotChat).toBe(chatResponse);

    const gotResponses = await dispatcher.createResponses(provider, {
      model: 'gpt-test',
      input: PROMPT_CANARY,
    });
    expect(gotResponses).toBe(responsesResponse);

    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'llm.model.request');
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({
      name: 'llm.model.request',
      kind: SpanKind.CLIENT,
      status: { code: SpanStatusCode.OK },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': 'gpt-test',
        'gen_ai.provider.name': 'openai',
        'openkit.provider.id': 'openai_primary',
        'openkit.model.streaming': false,
        'openkit.outcome.class': 'success',
        'gen_ai.usage.input_tokens': 42,
        'gen_ai.usage.output_tokens': 17,
      },
    });
    expect(spans[1]).toMatchObject({
      name: 'llm.model.request',
      kind: SpanKind.CLIENT,
      status: { code: SpanStatusCode.OK },
      attributes: {
        'gen_ai.operation.name': 'responses',
        'gen_ai.request.model': 'gpt-test',
        'gen_ai.provider.name': 'openai',
        'openkit.provider.id': 'openai_primary',
        'openkit.model.streaming': false,
        'openkit.outcome.class': 'success',
        'gen_ai.usage.input_tokens': 100,
        'gen_ai.usage.output_tokens': 25,
      },
    });
    const serialized = serializeSpans(spans);
    expect(serialized).not.toContain(SECRET_CANARY);
    expect(serialized).not.toContain(PROMPT_CANARY);
    expect(serialized).not.toContain(ANSWER_CANARY);
    expect(serialized).not.toContain(HEADER_CANARY);
  });

  it('ends streaming spans on completion, when the reader cancels, and when the request signal aborts', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter);

    const cancelReasons: unknown[] = [];
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletionStream: async (_provider, _request, onUsage) =>
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encode(`data: ${ANSWER_CANARY}\n\n`));
              await onUsage?.({ prompt_tokens: 15, completion_tokens: 6, total_tokens: 21 });
              controller.enqueue(encode('data: [DONE]\n\n'));
              controller.close();
            },
          }),
        withOpenKitResponsesReasoningSummary: (_provider, request) => request,
        createResponsesStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encode('data: first-frame\n\n'));
            },
            cancel(reason) {
              cancelReasons.push(reason);
            },
          }),
      }),
    });

    const provider = testProvider();

    // 1. Stream completes normally.
    const chatStream = await dispatcher.createChatCompletionStream(provider, {
      model: 'gpt-test',
      stream: true,
      messages: [{ role: 'user', content: PROMPT_CANARY }],
    });
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    for await (const chunk of chatStream) chunks.push(decoder.decode(chunk));
    expect(chunks.join('')).toBe(`data: ${ANSWER_CANARY}\n\ndata: [DONE]\n\n`);

    // 2. Reader reads one chunk and goes away (cancel).
    const cancelledStream = await dispatcher.createResponsesStream(provider, {
      model: 'gpt-test',
      stream: true,
      input: PROMPT_CANARY,
    });
    const reader = cancelledStream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe('data: first-frame\n\n');
    await reader.cancel('reader-left');
    expect(cancelReasons).toEqual(['reader-left']);

    // 3. Reader stops pulling without cancel(), and transport.signal aborts.
    const abortController = new AbortController();
    const abandonedStream = await dispatcher.createResponsesStream(
      provider,
      {
        model: 'gpt-test',
        stream: true,
        input: PROMPT_CANARY,
      },
      { transport: { signal: abortController.signal } }
    );
    const abandonedReader = abandonedStream.getReader();
    expect((await abandonedReader.read()).done).toBe(false);
    abortController.abort(new Error('client-disconnected'));

    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'llm.model.request');
    expect(spans).toHaveLength(3);
    expect(spans[0]).toMatchObject({
      status: { code: SpanStatusCode.OK },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'openkit.model.streaming': true,
        'openkit.outcome.class': 'success',
        'gen_ai.usage.input_tokens': 15,
        'gen_ai.usage.output_tokens': 6,
      },
    });
    expect(spans[1]).toMatchObject({
      status: { code: SpanStatusCode.UNSET },
      attributes: {
        'gen_ai.operation.name': 'responses',
        'openkit.model.streaming': true,
        'openkit.outcome.class': 'cancelled',
      },
    });
    expect(spans[2]).toMatchObject({
      status: { code: SpanStatusCode.UNSET },
      attributes: {
        'gen_ai.operation.name': 'responses',
        'openkit.model.streaming': true,
        'openkit.outcome.class': 'cancelled',
      },
    });
    expect(serializeSpans(spans)).not.toContain(ANSWER_CANARY);
    expect(serializeSpans(spans)).not.toContain(PROMPT_CANARY);
  });

  it('leaks no credential, header, prompt, answer, or provider error text on refusal or mid-stream error', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter);

    const providerRefusal = new OpenAICompatibleProviderError({
      code: 'provider_rejected',
      message: `Refused ${SECRET_CANARY} ${HEADER_CANARY} for prompt ${PROMPT_CANARY}`,
      status: 401,
      type: 'authentication_error',
    });
    const streamCrash = new Error(
      `Upstream stream failed carrying ${SECRET_CANARY} ${HEADER_CANARY} ${ANSWER_CANARY}`
    );

    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async () => {
          throw providerRefusal;
        },
        withOpenKitResponsesReasoningSummary: (_provider, request) => request,
        createResponsesStream: async () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(streamCrash);
            },
          }),
      }),
    });

    const provider = testProvider();
    await expect(
      dispatcher.createChatCompletion(provider, {
        model: 'gpt-test',
        messages: [{ role: 'user', content: PROMPT_CANARY }],
      })
    ).rejects.toBe(providerRefusal);

    const brokenStream = await dispatcher.createResponsesStream(provider, {
      model: 'gpt-test',
      stream: true,
      input: PROMPT_CANARY,
    });
    const reader = brokenStream.getReader();
    await expect(reader.read()).rejects.toBe(streamCrash);

    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'llm.model.request');
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({
      status: { code: SpanStatusCode.ERROR },
      attributes: {
        'gen_ai.operation.name': 'chat',
        'openkit.outcome.class': 'failure',
      },
    });
    expect(spans[0]?.status.message).toBeUndefined();
    expect(spans[1]).toMatchObject({
      status: { code: SpanStatusCode.ERROR },
      attributes: {
        'gen_ai.operation.name': 'responses',
        'openkit.outcome.class': 'failure',
      },
    });
    expect(spans[1]?.status.message).toBeUndefined();

    const serialized = serializeSpans(spans);
    for (const canary of [SECRET_CANARY, HEADER_CANARY, PROMPT_CANARY, ANSWER_CANARY]) {
      expect(serialized).not.toContain(canary);
    }
  });

  it('never alters the answer when telemetry is disabled or when telemetry startup or completion throws', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter, { OTEL_SDK_DISABLED: 'true' });

    const expectedResponse: OpenAICompatibleChatCompletionResponse = {
      id: 'chatcmpl_disabled',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-test',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    };
    const expectedSnapshot = structuredClone(expectedResponse);
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async () => expectedResponse,
        withOpenKitResponsesReasoningSummary: (_provider, request) => request,
        createResponsesStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encode('data: ok\n\n'));
              controller.close();
            },
          }),
      }),
    });
    const provider = testProvider();

    const disabledAnswer = await dispatcher.createChatCompletion(provider, {
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(disabledAnswer).toBe(expectedResponse);
    expect(disabledAnswer).toEqual(expectedSnapshot);
    expect(exporter.getFinishedSpans()).toHaveLength(0);

    await shutdownTelemetry();
    startTestTelemetry(exporter);

    // Telemetry startup fault never blocks or alters sync or streaming responses.
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => {
        throw new Error('telemetry startup fault');
      },
    } as unknown as Tracer);
    const startFaultAnswer = await dispatcher.createChatCompletion(provider, {
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(startFaultAnswer).toBe(expectedResponse);
    expect(startFaultAnswer).toEqual(expectedSnapshot);
    const streamAfterStartFault = await dispatcher.createResponsesStream(provider, {
      model: 'gpt-test',
      stream: true,
      input: 'hi',
    });
    const chunksA: string[] = [];
    for await (const chunk of streamAfterStartFault) chunksA.push(new TextDecoder().decode(chunk));
    expect(chunksA.join('')).toBe('data: ok\n\n');

    // Telemetry attribute/end fault never replaces sync or streaming answers.
    vi.spyOn(TracerProvider.prototype, 'getTracer').mockReturnValue({
      startSpan: () => ({
        spanContext: () => ({ traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 0 }),
        setAttribute: () => {
          throw new Error('telemetry attribute fault');
        },
        setStatus: () => {
          throw new Error('telemetry status fault');
        },
        end: () => {
          throw new Error('telemetry end fault');
        },
      }),
    } as unknown as Tracer);
    const endFaultAnswer = await dispatcher.createChatCompletion(provider, {
      model: 'gpt-test',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(endFaultAnswer).toBe(expectedResponse);
    expect(endFaultAnswer).toEqual(expectedSnapshot);
    const streamAfterEndFault = await dispatcher.createResponsesStream(provider, {
      model: 'gpt-test',
      stream: true,
      input: 'hi',
    });
    const chunksB: string[] = [];
    for await (const chunk of streamAfterEndFault) chunksB.push(new TextDecoder().decode(chunk));
    expect(chunksB.join('')).toBe('data: ok\n\n');
  });

  it('propagates existing Turn, Thread, Workspace, and CapabilityCall IDs and HTTP parent trace without inventing tokens', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter);
    vi.spyOn(ModelCapture.prototype, 'request').mockResolvedValue(undefined);

    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, _request, onUsage) => {
          // Empty usage payload must not fabricate zero token counts.
          await onUsage?.({});
          return {
            id: 'chatcmpl_corr',
            object: 'chat.completion',
            created: 1,
            model: 'gpt-test',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
            ],
          };
        },
        withOpenKitResponsesReasoningSummary: (_provider, request) => request,
        createResponses: async () => {
          const timeoutError = new Error('timed out');
          timeoutError.name = 'TimeoutError';
          throw timeoutError;
        },
      }),
    });

    const app = new Hono();
    app.use('*', createHttpTelemetryMiddleware());
    app.post('/v1/chat/completions', async (c) => {
      await dispatcher.createChatCompletion(
        testProvider(),
        { model: 'gpt-test', messages: [{ role: 'user', content: PROMPT_CANARY }] },
        {
          capture: {
            owner: {
              scope: 'workspace',
              dataRoot: logDirectory,
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            },
            threadId: 'th_00000000-0000-7000-8000-000000000002',
            turnId: 'turn_00000000-0000-7000-8000-000000000003',
            capabilityCallId: 'cap_00000000-0000-7000-8000-000000000004',
            corr: 'corr_1',
          },
        }
      );
      return c.json({ ok: true });
    });

    const response = await app.request('http://localhost/v1/chat/completions', { method: 'POST' });
    expect(response.status).toBe(200);

    await expect(
      dispatcher.createResponses(testProvider(), { model: 'gpt-test', input: PROMPT_CANARY })
    ).rejects.toMatchObject({ name: 'TimeoutError' });

    const allSpans = exporter.getFinishedSpans();
    const httpSpan = allSpans.find((span) => span.name === 'http.server.request');
    const modelSpans = allSpans.filter((span) => span.name === 'llm.model.request');
    expect(httpSpan).toBeDefined();
    expect(modelSpans).toHaveLength(2);
    expect(modelSpans[0]?.spanContext().traceId).toBe(httpSpan?.spanContext().traceId);
    expect(modelSpans[0]?.parentSpanContext?.spanId).toBe(httpSpan?.spanContext().spanId);
    expect(modelSpans[0]?.attributes).toMatchObject({
      'openkit.workspace.id': 'ws_00000000-0000-7000-8000-000000000001',
      'openkit.thread.id': 'th_00000000-0000-7000-8000-000000000002',
      'openkit.turn.id': 'turn_00000000-0000-7000-8000-000000000003',
      'openkit.capability_call.id': 'cap_00000000-0000-7000-8000-000000000004',
      'openkit.outcome.class': 'success',
    });
    expect(modelSpans[0]?.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    expect(modelSpans[0]?.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
    expect(modelSpans[1]).toMatchObject({
      status: { code: SpanStatusCode.ERROR },
      attributes: {
        'gen_ai.operation.name': 'responses',
        'openkit.outcome.class': 'timeout',
      },
    });
  });

  it('omits input tokens when a provider reports only cache counters without an input count', async () => {
    const exporter = new InMemorySpanExporter();
    startTestTelemetry(exporter);

    const payloads: unknown[] = [
      { prompt_tokens_details: { cached_tokens: 12 }, completion_tokens: 5 },
      { cacheRead: 20, output: 8 },
      { input: 10, cacheRead: 20, cacheWrite: 2, output: 8 },
    ];
    let index = 0;
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: asPiAiGatewayClientDouble({
        createChatCompletion: async (_provider, _request, onUsage) => {
          await onUsage?.(payloads[index++]);
          return {
            id: `chatcmpl_cache_${index}`,
            object: 'chat.completion',
            created: 1,
            model: 'gpt-test',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
            ],
          };
        },
      }),
    });

    const provider = testProvider();
    for (let i = 0; i < payloads.length; i += 1) {
      await dispatcher.createChatCompletion(provider, {
        model: 'gpt-test',
        messages: [{ role: 'user', content: PROMPT_CANARY }],
      });
    }

    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'llm.model.request');
    expect(spans).toHaveLength(3);
    expect(spans[0]?.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    expect(spans[0]?.attributes['gen_ai.usage.output_tokens']).toBe(5);
    expect(spans[1]?.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    expect(spans[1]?.attributes['gen_ai.usage.output_tokens']).toBe(8);
    expect(spans[2]?.attributes['gen_ai.usage.input_tokens']).toBe(32);
    expect(spans[2]?.attributes['gen_ai.usage.output_tokens']).toBe(8);
  });
});
