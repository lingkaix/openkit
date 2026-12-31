import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from '@earendil-works/pi-ai';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { listUsageRecordsOffMain } from '../capability/gateway-storage.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  gateway,
  leaf,
  model as logicalModel,
  profile,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { GatewayUsageTracker, parseUsage } from './gateway-usage.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';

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

it('stores the tokens of one model call by an Agent of Core once for each source', async () => {
  // The model counts 100 input tokens. 20 of them came from its cache.
  const answer = {
    id: 'resp_1',
    status: 'completed',
    output: [
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Ready.' }],
      },
    ],
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 10,
      total_tokens: 110,
    },
  };
  const asked: string[] = [];
  const upstream = createServer((request, response) => {
    asked.push(request.url ?? '');
    request.resume().on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        [
          { type: 'response.output_item.done', output_index: 0, item: answer.output[0] },
          { type: 'response.completed', response: answer },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void upstream.close());
  const userId = allocateEntityId('usr');
  const { close, dataRoot, workspaceId } = await createWorkspaceFixture([userId]);
  onTestFinished(close);
  const workspaceDb = { scope: 'workspace' as const, dataRoot, workspaceId };
  const actor = { kind: 'user' as const, id: userId };
  const history = workspaceHistory(dataRoot, workspaceId, {
    ...{ kind: 'user', userId, isDeploymentAdministrator: false, closed: EMPTY_CLOSED_THREADS },
  });
  const owner = { kind: 'workspace' as const, workspaceId };
  const at = new Date().toISOString();
  const thread = await createThread(history, {
    ...{ id: allocateEntityId('th'), owner, name: 'Count', preview: 'Count', status: 'active' },
    ...{ entryPath: 'conversation', visibility: 'workspace', createdAt: at, updatedAt: at },
  });
  const turn = await createTurn(history, {
    turn: {
      ...{ id: allocateEntityId('tu'), owner, threadId: thread.id, triggerActor: actor },
      ...{ error: null, configVersion: null, startedAt: null, completedAt: null, durationMs: null },
    },
    ...{ preview: 'Count', start: true, captureCoverage: { scope: 'server', value: 'off' } },
  });
  const routes = supply(gateway(logicalModel('counted', [leaf('counted')])), [
    {
      ...profile('counted'),
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
    },
  ]);
  const counted = routes.resolve().logicalModel;
  const ask = createInternalAgentGatewayProvider({
    capture: { owner: workspaceDb, threadId: thread.id, turnId: turn.id },
    logicalModel: counted,
    resolveLogicalModelSupply: routes.resolve,
    resolveGatewayProvider: (id) => ({ ...routes.provider(id), apiKey: 'test' }),
    promptCacheScope: { workspaceId, sessionId: 'counted' },
    usageEndpoint: 'responses',
    callContext: {
      workspaceId,
      authorityActor: actor,
      agentId: 'assistant',
      family: 'llm',
      operation: 'quick_chat',
      capabilityId: 'inference.local.quick_chat',
      redactionClass: 'metadata-only',
    },
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient() }),
  });
  await ask({
    systemPrompt: 'Help.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Write.' }] }],
    tools: [],
    model: {
      logicalModelId: counted.id,
      capabilities: ['responses'],
      modelFamilyId: counted.modelFamilyId,
    },
    signal: new AbortController().signal,
  });

  expect(asked).toHaveLength(1);
  const records = await listUsageRecordsOffMain(workspaceDb, { caller: CORE_CALLER });
  expect(new Set(records.map((record) => record.capabilityCallId)).size).toBe(1);
  const stored: Record<string, number> = {};
  for (const { source, quantity } of records)
    stored[source ?? ''] = (stored[source ?? ''] ?? 0) + quantity;
  expect(stored).toEqual({
    'llm-gateway-adapter-reported:input': 80,
    'llm-gateway-adapter-reported:cache_read': 20,
    'llm-gateway-adapter-reported:cache_write': 0,
    'llm-gateway-adapter-reported:output': 10,
  });
});
