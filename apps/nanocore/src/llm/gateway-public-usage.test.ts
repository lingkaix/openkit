import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { GatewayUsageTracker, parseUsage } from './gateway-usage.js';
import { PiAiGatewayClient } from './pi-ai-client.js';

const model = 'gpt-test';
const provider: ResolvedLLMProviderConfig = {
  adapterId: 'anthropic',
  apiKey: 'test',
  baseUrl: null,
  displayName: 'Anthropic',
  gatewayCapabilities: { chatCompletions: 'native', responses: 'bridged' },
  id: 'anthropic',
  models: [model],
  requiresApiKey: true,
};

/** Supply exact terminal counters instead of the faux provider's prompt estimate. */
function clientWithUsage(usage: unknown) {
  const faux = fauxProvider({
    api: 'anthropic-messages',
    provider: 'anthropic',
    models: [{ id: model }],
  });
  const models = createModels();
  models.setProvider({
    ...faux.provider,
    stream: () => {
      const events = createAssistantMessageEventStream();
      const message = Object.assign(fauxAssistantMessage('Done'), { usage });
      events.push({ type: 'done', reason: 'stop', message });
      return events;
    },
  });
  return new PiAiGatewayClient({ models });
}

async function terminalUsage(stream: ReadableStream<Uint8Array>) {
  const events = (await new Response(stream).text())
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => JSON.parse(line.slice(6)));
  const terminal = events.at(-1);
  return terminal.response?.usage ?? terminal.usage;
}

const hit = { input: 40, cacheRead: 60, cacheWrite: 20, output: 5 };
for (const endpoint of ['chat_completions', 'responses'] as const) {
  for (const stream of [false, true]) {
    describe(`${endpoint} stream=${stream}`, () => {
      it.each([
        {
          name: 'cache read and write',
          usage: { ...hit, totalTokens: 125 },
          input: 120,
          total: 125,
        },
        { name: 'missing total', usage: hit, input: 120, total: 125 },
        { name: 'stale total', usage: { ...hit, totalTokens: 105 }, input: 120, total: 125 },
        {
          name: 'zero cache',
          usage: { ...hit, cacheRead: 0, cacheWrite: 0 },
          input: 40,
          total: 45,
        },
      ])('agrees with diagnostics for $name', async ({ usage, input, total }) => {
        const client = clientWithUsage(usage);
        const tracker = new GatewayUsageTracker();
        const observe = (raw: unknown) =>
          tracker.recordUsage({ provider, model, endpoint, usage: raw });
        if (endpoint === 'chat_completions') {
          const request = {
            model,
            stream,
            messages: [{ role: 'user' as const, content: 'Hello' }],
          };
          const result = stream
            ? await terminalUsage(
                await client.createChatCompletionStream(provider, request, observe)
              )
            : (await client.createChatCompletion(provider, request, observe)).usage;
          expect(result).toEqual({
            prompt_tokens: input,
            completion_tokens: 5,
            total_tokens: total,
            ...(usage.cacheRead ? { prompt_tokens_details: { cached_tokens: 60 } } : {}),
          });
        } else {
          const request = { model, stream, input: 'Hello' };
          const result = stream
            ? await terminalUsage(await client.createResponsesStream(provider, request, observe))
            : (await client.createResponses(provider, request, observe)).usage;
          expect(result).toEqual({
            input_tokens: input,
            input_tokens_details: { cached_tokens: usage.cacheRead },
            output_tokens: 5,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: total,
          });
        }
        expect(tracker.snapshot().summaries).toMatchObject([
          {
            inputTokens: input,
            completionTokens: 5,
            totalTokens: total,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: usage.cacheWrite,
            requestCount: 1,
          },
        ]);
      });
    });
  }
}

it('keeps already-inclusive OpenAI input and its cache subsets in diagnostics', () => {
  const tracker = new GatewayUsageTracker();
  tracker.recordUsage({
    provider: { ...provider, id: 'openai', adapterId: 'openai' },
    model,
    endpoint: 'responses',
    usage: {
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 60, cache_write_tokens: 20 },
      output_tokens: 5,
      total_tokens: 125,
    },
  });
  expect(tracker.snapshot().summaries).toMatchObject([
    {
      inputTokens: 120,
      completionTokens: 5,
      totalTokens: 125,
      cacheReadTokens: 60,
      cacheWriteTokens: 20,
    },
  ]);
});

it('keeps disjoint usage for ledger observers', () => {
  const tracker = new GatewayUsageTracker();
  const observed: unknown[] = [];
  tracker.recordUsage({
    provider,
    model,
    endpoint: 'chat_completions',
    usage: hit,
    onUsage(raw) {
      observed.push(parseUsage(raw));
    },
  });
  expect(observed).toMatchObject([
    {
      inputTokens: 40,
      completionTokens: 5,
      cacheReadTokens: 60,
      cacheWriteTokens: 20,
    },
  ]);
});
