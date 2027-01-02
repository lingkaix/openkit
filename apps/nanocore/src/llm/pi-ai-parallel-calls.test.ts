import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { AuthoredAgentConfig } from '../agents/manifest.js';
import { resolveAgentSetup } from '../agents/setup-resolver.js';
import type { AuthVariables } from '../auth/middleware.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { workspaceHistory } from '../history/work-history.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import { buildWorkerEnvironmentPackage } from '../runtime/worker-package.js';
import { EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { gateway, leaf, model, profile, supply } from '../test-support/gateway-routing-fixture.js';
import { startPrivateTurn } from '../test-support/running-turn.js';
import { workspaceSettingsFixture } from '../test-support/runtime-config.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { registerWorkerInferenceRoutes } from './gateway-routes.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import { ReasoningAttribution } from './reasoning-attribution.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const formats = ['chat', 'anthropic', 'responses'] as const;
type Format = (typeof formats)[number];
type Wire = Record<string, unknown>;
const name = 'entry_lookup';
const parameters = { type: 'object', properties: { n: { type: 'integer' } } };
const tool = { type: 'function', name, parameters };
const user = { role: 'user', content: 'Read the entries.' };
const call = (n: number) => ({
  type: 'function_call',
  name,
  call_id: `call_${n}`,
  arguments: JSON.stringify({ n }),
});
const result = (n: number) => ({
  type: 'function_call_output',
  call_id: `call_${n}`,
  output: `value ${n}`,
});

const reasoning = {
  type: 'reasoning',
  id: 'rs_keep',
  summary: [{ type: 'summary_text', text: 'Review.' }],
  encrypted_content: 'opaque-fixture',
};

function provider(format: Format): ResolvedLLMProviderConfig {
  const id = 'fixture';
  const native = format === 'responses';
  const physical = format === 'anthropic' ? 'claude-sonnet-5-6' : 'wire-model';
  return {
    id,
    displayName: id,
    adapterId: format === 'anthropic' ? 'anthropic' : 'openai',
    models: [physical],
    apiKey: randomUUID(),
    requiresApiKey: true,
    baseUrl: 'https://fixture.example.invalid/v1',
    modelMetadata: {
      [physical]: {
        limit: { context: 128000, output: 4096 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        tool_call: true,
      },
    },
    gatewayCapabilities: {
      chatCompletions: native ? 'bridged' : 'native',
      responses: native ? 'native' : 'bridged',
    },
  };
}

/** Only the final HTTP exchange is synthetic. The stock adapters build the request. */
function capture() {
  const bodies: Wire[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json();
    bodies.push(body);
    const data = (item: unknown) => `data: ${JSON.stringify(item)}\n\n`;
    const headers = { 'content-type': 'text/event-stream' };
    if (new URL(request.url).pathname.endsWith('/messages')) {
      const events = [
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            usage: { input_tokens: 4, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ready.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\n${data(event)}`).join(''), {
        headers,
      });
    }
    if (request.url.endsWith('/responses')) {
      const item = {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Ready.' }],
      };
      return new Response(
        [
          { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { ...item, content: [], status: 'in_progress' },
          },
          {
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            delta: 'Ready.',
          },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: 'resp_1',
              status: 'completed',
              output: [item],
              usage: { input_tokens: 4, output_tokens: 1, total_tokens: 5 },
            },
          },
        ]
          .map(data)
          .join(''),
        { headers }
      );
    }
    return new Response(
      `${data({
        id: 'chatcmpl_1',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [
          { index: 0, delta: { role: 'assistant', content: 'Ready.' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      })}data: [DONE]\n\n`,
      { headers }
    );
  });
  return bodies;
}

function expectBatch(format: Format, body: Wire, ids: number[], order = ids) {
  expect(JSON.stringify(body)).not.toContain('No result provided');
  if (format === 'responses') {
    const input = body.input as Wire[];
    expect(input.filter((item) => item.type === 'function_call')).toMatchObject(ids.map(call));
    expect(input.filter((item) => item.type === 'function_call_output')).toMatchObject(
      order.map(result)
    );
    return;
  }
  const messages = body.messages as Wire[];
  const answers = messages.filter((m) => m.role === 'assistant');
  expect(answers).toHaveLength(1);
  const answer = answers[0]!;
  const next = messages.indexOf(answer) + 1;
  if (format === 'chat') {
    expect(answer.tool_calls).toMatchObject(
      ids.map((n) => ({ id: call(n).call_id, function: { name, arguments: call(n).arguments } }))
    );
    expect(messages.filter((m) => m.role === 'tool')).toHaveLength(order.length);
    expect(messages.slice(next, next + order.length)).toMatchObject(
      order.map((n) => ({ role: 'tool', tool_call_id: call(n).call_id, content: result(n).output }))
    );
    return;
  }
  const content = answer.content as Wire[];
  expect(content.filter((c) => c.type === 'tool_use')).toMatchObject(
    ids.map((n) => ({ id: call(n).call_id, name, input: { n } }))
  );
  expect(messages[next]).toMatchObject({
    role: 'user',
    content: order.map((n) => ({
      type: 'tool_result',
      tool_use_id: call(n).call_id,
      content: result(n).output,
      is_error: false,
    })),
  });
}

async function send(format: Format, input: Wire[], tools: Wire[] = [tool]) {
  const p = provider(format);
  const attribution = new ReasoningAttribution();
  for (const id of ['rs_keep', 'rs_next'])
    attribution.record(id, { providerId: p.id, modelId: p.models[0]! });
  const client = new PiAiGatewayClient({ reasoningAttribution: attribution });
  return client.createResponses(p, { model: p.models[0]!, input, tools });
}

it.each(formats)('sends four calls and exactly four results over %s', async (format) => {
  const bodies = capture();
  const ids = [1, 2, 3, 4];
  await send(format, [user, ...ids.map(call), ...ids.map(result)]);
  expect(bodies).toHaveLength(1);
  expectBatch(format, bodies[0]!, ids);
});

it('preserves signed reasoning and custom calls in native Responses input', async () => {
  const bodies = capture();
  const input = [
    user,
    structuredClone(reasoning),
    call(1),
    { type: 'custom_tool_call', name: 'note', call_id: 'call_2', input: 'abc' },
    { type: 'custom_tool_call_output', call_id: 'call_2', output: 'written' },
    result(1),
  ];
  const expected = JSON.stringify(input);
  await send('responses', input, [
    tool,
    { type: 'custom', name: 'note', format: { type: 'text' } },
  ]);
  expect(JSON.stringify(bodies[0]?.input)).toBe(expected);
});

async function route(format: Format) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const { workspaceId, dataRoot } = fixture;
  const turn = await startPrivateTurn(
    workspaceHistory(dataRoot, workspaceId, {
      kind: 'user',
      userId,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    }),
    userId,
    { scope: 'server', value: 'off' }
  );
  const p = provider(format);
  const physical = p.models[0]!;
  const config = gateway(model('core', [leaf(p.id, p.id, physical)]));
  const routes = supply(config, [{ ...profile(p.id, physical), modelMetadata: p.modelMetadata! }]);
  const dispatcher = new LLMGatewayProviderDispatcher({});
  const resolveGatewayProvider = () => p;
  return { dataRoot, workspaceId, turn, config, routes, dispatcher, resolveGatewayProvider };
}

it.each(['chat', 'anthropic'] as const)(
  'keeps the Assistant answer together on the %s wire',
  async (format) => {
    const { dataRoot, workspaceId, turn, routes, dispatcher, resolveGatewayProvider } =
      await route(format);
    const { logicalModel } = routes.resolve();
    const ask = createInternalAgentGatewayProvider({
      capture: {
        owner: { scope: 'workspace', dataRoot, workspaceId },
        threadId: turn.threadId,
        turnId: turn.id,
      },
      logicalModel,
      resolveLogicalModelSupply: routes.resolve,
      dispatcher,
      resolveGatewayProvider,
      promptCacheScope: { sessionId: turn.threadId, workspaceId },
      usageEndpoint: 'responses',
      singleAttempt: true,
    });
    const bodies = capture();
    const ids = [1, 2, 3, 4];
    await ask({
      systemPrompt: 'Read entries.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: user.content }] },
        {
          role: 'assistant',
          truncated: false,
          content: [
            { type: 'text', text: 'Checking.' },
            ...ids.map((n) => ({
              type: 'toolCall' as const,
              name: 'entry.lookup',
              callId: call(n).call_id,
              arguments: { n },
            })),
          ],
        },
        ...ids.map((n) => ({
          role: 'tool' as const,
          callId: call(n).call_id,
          content: [{ type: 'text' as const, text: result(n).output }],
          isError: false,
        })),
      ],
      tools: [{ name: 'entry.lookup', description: 'Look up one entry.', inputSchema: parameters }],
      model: {
        logicalModelId: logicalModel.id,
        capabilities: ['responses', 'tool-calling'],
        modelFamilyId: logicalModel.modelFamilyId,
      },
      signal: new AbortController().signal,
    });
    expect(bodies).toHaveLength(1);
    const messages = bodies[0]?.messages as Wire[];
    const first = messages.findIndex((m) => m.role === 'assistant');
    expect(JSON.stringify(messages[first])).toContain('Checking.');
    expectBatch(format, { messages: messages.slice(first + 1) }, ids);
  }
);

/** Exercise Worker admission and the streaming route with a real package and Turn. */
async function workerRoute(format: Format) {
  const {
    workspaceId,
    dataRoot,
    turn,
    config,
    routes: { registry },
    dispatcher,
    resolveGatewayProvider,
  } = await route(format);
  const nowIso = new Date().toISOString();
  const manifest = {
    schemaVersion: 1,
    id: 'agent_wire_test',
    displayName: 'Worker',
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
  } as AuthoredAgentConfig;
  const setupResult = resolveAgentSetup(manifest, {
    gatewayConfig: config,
    providerRegistry: registry,
    providerCredentialConfigured: () => true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  expect(setupResult.diagnostics).toEqual([]);
  const aep = buildWorkerEnvironmentPackage({
    snapshotId: `snap_${randomUUID()}`,
    launchId: allocateEntityId('launch'),
    requestId: randomUUID(),
    turn: { ...turn, items: [] },
    inputText: 'Read entries.',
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

  const controlGateway = new WorkerControlGateway({
    resolveTokenBinding: async () => ({ status: 'accepted' }),
  });
  const { workerInferenceToken } = controlGateway.registerSession(aep, {
    sandboxBindingRef: 'sbx-wire',
  });
  const liveSnapshot = {
    gatewayConfig: config,
    providerRegistry: registry,
    openKitConfig: { schemaVersion: 1 },
    agentManifests: [manifest],
    ...workspaceSettingsFixture(workspaceId, 'Test'),
  } as unknown as RuntimeConfigSnapshot;

  const app = new Hono<{ Variables: AuthVariables }>();
  registerWorkerInferenceRoutes({
    app,
    coreDb: { dataRoot },
    isOn: async () => true,
    llmGatewayDispatcher: dispatcher,
    providerCredentialConfigured: () => true,
    workerControlGateway: controlGateway,
    runtimeConfig: () => liveSnapshot,
    resolveGatewayProvider,
    readWorkerAdmission: async () => ({
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      triggerActor: turn.triggerActor,
      serverAdminTokenId: null,
      credentialRef: null,
    }),
    onRawOutputStop: async () => {},
  });

  return (body: Wire) =>
    app.request('/api/worker-inference/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${workerInferenceToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
}

it.each(['chat', 'anthropic'] as const)(
  'keeps Worker calls and out-of-order results together on the %s wire',
  async (format) => {
    const post = await workerRoute(format);
    const bodies = capture();
    const ids = [1, 2, 3, 4];
    const order = [3, 1, 4, 2];
    const response = await post({
      model: 'core',
      stream: true,
      input: [
        { type: 'additional_tools', role: 'developer', tools: [tool] },
        user,
        ...ids.map(call),
        ...order.map(result),
      ],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('response.completed');
    expect(bodies).toHaveLength(1);
    expectBatch(format, bodies[0]!, ids, order);
  }
);

it.each(['chat', 'anthropic'] as const)(
  'keeps readable reasoning with its parallel calls on %s',
  async (format) => {
    const bodies = capture();
    await send(format, [user, reasoning, call(1), call(2), result(2), result(1)]);
    const messages = bodies[0]?.messages as Wire[];
    const first = messages.findIndex((m) => m.role === 'assistant');
    const text = JSON.stringify(messages[first]);
    expectBatch(format, { messages: messages.slice(first + 1) }, [1, 2], [2, 1]);
    expect(text).toContain('Review.');
    expect(text).not.toContain(reasoning.encrypted_content);
  }
);

it.each(formats)(
  'keeps the two answers separate in a single-call history on %s',
  async (format) => {
    const bodies = capture();
    await send(format, [
      user,
      { role: 'assistant', content: 'Checking.' },
      call(1),
      result(1),
      call(2),
      result(2),
    ]);
    // The serialized history is part of the prompt cache prefix.
    expect(JSON.stringify(bodies[0]?.messages ?? bodies[0]?.input)).toMatchSnapshot();
  }
);

it.each(formats)('refuses an incomplete pair before %s HTTP', async (format) => {
  const bodies = capture();
  await expect(send(format, [user, call(1), call(2), result(2)])).rejects.toMatchObject({
    code: 'unsupported_gateway_feature',
  });
  expect(bodies).toHaveLength(0);
});

const image = {
  type: 'input_image',
  image_url:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  detail: 'high',
};

it('preserves the image and exact result order in native Responses input', async () => {
  const bodies = capture();
  const input = [user, call(1), call(2), { ...result(2), output: [{ ...image }] }, result(1)];
  const expected = JSON.stringify(input);
  await send('responses', input);
  expect(JSON.stringify(bodies[0]?.input)).toBe(expected);
});

it('retains signed reasoning next to native function calls without a replacement input', async () => {
  const bodies = capture();
  const expected = structuredClone([reasoning, call(1), call(2), result(1), result(2)]);
  await send('responses', [
    user,
    structuredClone(reasoning),
    call(1),
    call(2),
    result(1),
    result(2),
  ]);
  const input = bodies[0]?.input as Wire[];
  expect(input.slice(-5)).toMatchObject(expected);
});

it.each(['chat', 'anthropic'] as const)(
  'keeps two parallel answers separate on %s',
  async (format) => {
    const bodies = capture();
    await send(format, [
      user,
      call(1),
      call(2),
      result(2),
      result(1),
      call(3),
      call(4),
      result(3),
      result(4),
    ]);
    const messages = bodies[0]?.messages as Wire[];
    const answers = messages.filter((m) => m.role === 'assistant');
    expect(answers).toHaveLength(2);
    const second = messages.indexOf(answers[1]!);
    expectBatch(format, { messages: messages.slice(0, second) }, [1, 2], [2, 1]);
    expectBatch(format, { messages: messages.slice(second) }, [3, 4]);
  }
);

it.each(['chat', 'anthropic'] as const)(
  'keeps native-only results out of the %s bridge',
  async (format) => {
    const bodies = capture();
    await expect(
      send(format, [user, call(1), call(2), result(1), { ...result(2), output: [image] }])
    ).rejects.toMatchObject({ code: 'unsupported_gateway_feature' });
    await expect(
      send(
        format,
        [
          user,
          call(1),
          { type: 'custom_tool_call', name: 'note', call_id: 'call_2', input: 'abc' },
          result(1),
          { type: 'custom_tool_call_output', call_id: 'call_2', output: 'written' },
        ],
        [tool, { type: 'custom', name: 'note', format: { type: 'text' } }]
      )
    ).rejects.toMatchObject({ code: 'unsupported_gateway_feature' });
    expect(bodies).toHaveLength(0);
  }
);

it('keeps a stopped Chat call visibly unanswered before the next complete answer', async () => {
  const bodies = capture();
  const p = provider('chat');
  const answer = (ids: number[]) => ({
    role: 'assistant' as const,
    content: null,
    tool_calls: ids.map((n) => ({
      type: 'function',
      id: call(n).call_id,
      function: { name, arguments: call(n).arguments },
    })),
  });
  const reply = (n: number) => ({
    role: 'tool' as const,
    tool_call_id: call(n).call_id,
    content: result(n).output,
  });
  await new PiAiGatewayClient().createChatCompletion(p, {
    model: p.models[0]!,
    tools: [{ type: 'function', function: { name, parameters } }],
    messages: [
      { role: 'user', content: user.content },
      answer([1]),
      answer([2, 3]),
      reply(3),
      reply(2),
    ],
  });
  const messages = bodies[0]?.messages as Wire[];
  expect(messages.filter((m) => m.role === 'tool')).toMatchObject([
    { tool_call_id: 'call_1', content: 'No result provided' },
    reply(3),
    reply(2),
  ]);
  expectBatch('chat', { messages: messages.slice(-3) }, [2, 3], [3, 2]);
});

it.each(formats)(
  'carries interleaved text and reasoning across both calls on %s',
  async (format) => {
    const bodies = capture();
    const text = { role: 'assistant', content: 'Checking.' };
    const expectedText = text.content;
    const expectedReasoning = structuredClone(reasoning);
    await send(format, [
      user,
      call(1),
      text,
      structuredClone(reasoning),
      call(2),
      result(1),
      result(2),
    ]);
    expectBatch(format, bodies[0]!, [1, 2]);
    if (format === 'responses') {
      const input = bodies[0]?.input as Wire[];
      expect(input.slice(-6)).toMatchObject([
        call(1),
        { role: 'assistant', content: [{ type: 'output_text', text: expectedText }] },
        expectedReasoning,
        call(2),
        result(1),
        result(2),
      ]);
      return;
    }
    const messages = bodies[0]?.messages as Wire[];
    const answer = messages.find((m) => m.role === 'assistant');
    if (format === 'anthropic') {
      expect(answer?.content).toMatchObject([
        { type: 'tool_use', id: 'call_1' },
        { type: 'text', text: expectedText },
        { type: 'text', text: 'Review.' },
        { type: 'tool_use', id: 'call_2' },
      ]);
    } else {
      // Chat has one content field alongside its array of calls.
      expect(answer?.content).toBe('Checking.Review.');
    }
  }
);

it('leaves each signed block with its own native answer', async () => {
  const bodies = capture();
  const next = {
    ...structuredClone(reasoning),
    id: 'rs_next',
    encrypted_content: 'second-fixture',
  };
  const items = [
    structuredClone(reasoning),
    call(1),
    call(2),
    result(2),
    result(1),
    next,
    call(3),
    call(4),
    result(3),
    result(4),
  ];
  const expected = structuredClone(items);
  await send('responses', [user, ...items]);
  const input = bodies[0]?.input as Wire[];
  expect(input.slice(1)).toMatchObject(expected);
});
