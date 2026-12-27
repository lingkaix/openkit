import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  type Model,
  normalizeContext,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedLLMProviderConfig } from '../providers/llm-config.js';
import { projectTurnErrorPresentation } from '../turns/turn-error-presentation.js';
import { dispatchLogicalModel, gatewayProviderProblem } from './gateway-routes.js';
import type { ResolvedLogicalModel } from './logical-models.js';
import { PiAiGatewayClient } from './pi-ai-client.js';
import { classifyPiAiFailure } from './pi-ai-failure.js';
import {
  LLMGatewayProviderDispatcher,
  type LLMGatewayTransportContext,
} from './provider-dispatcher.js';
import { createDefaultPiAiGatewayModels } from './stock-providers.js';

/** Synthetic auth is consumed only by an intercepted fetch; no live account is used. */
const syntheticAuth = `fixture.${Buffer.from(
  JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-only' } })
).toString('base64')}.fixture`;

/** Creates the explicit adapter configuration without consulting account or credential stores. */
function providerConfig(model: string): ResolvedLLMProviderConfig {
  return {
    adapterId: 'openai-codex',
    apiKey: syntheticAuth,
    baseUrl: null,
    displayName: 'Fixture',
    gatewayCapabilities: { chatCompletions: 'bridged', responses: 'native' },
    id: 'fixture',
    models: [model],
    requiresApiKey: true,
  };
}

/** Selects a real stock Codex model with sufficient physical input capacity. */
function stockFixture() {
  const models = createModels();
  const stock = openaiCodexProvider();
  models.setProvider(stock);
  const model = models
    .getModels()
    .find(
      (entry): entry is Model<'openai-codex-responses'> =>
        entry.api === 'openai-codex-responses' && entry.contextWindow - entry.maxTokens > 8192
    );
  if (!model) throw new Error('The stock Codex fixture requires an admitted model.');
  return { models, stock, model, provider: providerConfig(model.id) };
}

/** Returns an opaque HTTP rejection whose body supplies no classification or status evidence. */
function rejection(status: number): Response {
  return new Response(JSON.stringify({ error: { message: 'Opaque synthetic rejection.' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Exercises each existing dispatcher entry and consumes a stream through its terminal outcome. */
async function invoke(
  dispatcher: LLMGatewayProviderDispatcher,
  provider: ResolvedLLMProviderConfig,
  format: 'chat' | 'responses',
  stream: boolean,
  transport: LLMGatewayTransportContext
): Promise<unknown> {
  const context = { transport };
  if (format === 'chat') {
    const request = {
      model: provider.models[0]!,
      messages: [{ role: 'user' as const, content: 'Hi.' }],
    };
    if (!stream) return dispatcher.createChatCompletion(provider, request, context);
    return new Response(
      await dispatcher.createChatCompletionStream(provider, { ...request, stream: true }, context)
    ).text();
  }
  const request = { model: provider.models[0]!, input: 'Hi.' };
  if (!stream) return dispatcher.createResponses(provider, request, context);
  return new Response(
    await dispatcher.createResponsesStream(provider, { ...request, stream: true }, context)
  ).text();
}

/** Asserts the pre-existing routing metadata without granting authority to diagnostic evidence. */
function expectUnsettledUnknown(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  const failure = (error as { failure?: object }).failure;
  expect(failure).toMatchObject({ kind: 'unknown', settled: false });
  expect(failure).not.toHaveProperty('status');
}

/** Supplies controlled hook evidence through stock Models for guards the real HTTP parser cannot emit. */
function semanticFixture(
  respond: (options: StreamOptions | undefined, model: Model<string>) => Promise<void>,
  success = false
) {
  const faux = fauxProvider({
    api: 'openai-codex-responses',
    provider: 'openai-codex',
    models: [{ id: 'fixture-model', reasoning: true }],
  });
  faux.setResponses([
    async (_context, options, _state, model) => {
      await respond(options, model);
      return success
        ? fauxAssistantMessage([fauxText('Accepted.')])
        : fauxAssistantMessage([], {
            stopReason: 'error',
            errorMessage: 'Opaque synthetic failure with untrusted status=401 text.',
          });
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    dispatcher: new LLMGatewayProviderDispatcher({ piAiClient: new PiAiGatewayClient({ models }) }),
    provider: providerConfig('fixture-model'),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('stock Codex HTTP rejection diagnostics', () => {
  it('observes HTTP 401 at the stock hook while the terminal result has no HTTP status', async () => {
    const { stock, model } = stockFixture();
    const fetch = vi.fn(async () => rejection(401));
    vi.stubGlobal('fetch', fetch);
    const observed: number[] = [];
    const events = stock.stream(
      model,
      normalizeContext({ messages: [{ role: 'user', content: 'Hi.', timestamp: 0 }] }),
      {
        apiKey: syntheticAuth,
        env: {},
        maxRetries: 0,
        transport: 'sse',
        onResponse: (response) => {
          observed.push(response.status);
        },
      }
    );
    const types: string[] = [];
    for await (const event of events) types.push(event.type);
    const result = await events.result();
    expect(observed).toEqual([401]);
    expect(types).toEqual(['error']);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toBe('Opaque synthetic rejection.');
    expect(result).not.toHaveProperty('status');
    expect(result).not.toHaveProperty('response');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['chat', false, false],
    ['chat', true, false],
    ['responses', false, false],
    ['responses', true, false],
    ['chat', false, true],
    ['chat', true, true],
    ['responses', false, true],
    ['responses', true, true],
  ] as const)(
    'carries only diagnostic HTTP status without replay: format=%s stream=%s observerThrows=%s',
    async (format, stream, observerThrows) => {
      const { models, model, provider } = stockFixture();
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      });
      const fetch = vi.fn(async () => rejection(401));
      vi.stubGlobal('fetch', fetch);
      const observe = vi.fn((_status: number) => {
        if (observerThrows) throw new Error('Diagnostic sink failed.');
      });
      const handoff = vi.fn();
      const attempted: string[] = [];
      const logicalModel: ResolvedLogicalModel = {
        id: 'fixture-logical',
        displayName: 'Fixture',
        capabilities: [],
        contextManagement: { type: 'compaction', compactThreshold: 120_000 },
        modelFamilyId: null,
        routing: { strategy: 'order' },
        routes: ['primary', 'backup'].map((id) => ({
          id,
          providerProfileId: id,
          providerModel: model.id,
          available: true,
          unavailableReason: null,
        })),
      };
      const outcome = await dispatchLogicalModel({
        logicalModel,
        signal: new AbortController().signal,
        resolveGatewayProvider: () => provider,
        attempt: async ({ provider: selected, execution }) => {
          attempted.push(`${execution.attemptOrder}:${execution.retryIndex}`);
          return invoke(dispatcher, selected, format, stream, {
            onProviderHttpRejection: observe,
            onProviderHandoff: handoff,
          });
        },
      }).catch((error: unknown) => error);
      expectUnsettledUnknown(outcome);
      expect(outcome).toHaveProperty('cause.message', 'Opaque synthetic rejection.');
      expect(attempted).toEqual(['0:0']);
      expect(handoff).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(observe.mock.calls).toEqual([[401]]);
    }
  );

  it('keeps overlapping call observers isolated when responses arrive in reverse order', async () => {
    const { models, provider } = stockFixture();
    const dispatcher = new LLMGatewayProviderDispatcher({
      piAiClient: new PiAiGatewayClient({ models }),
    });
    let releaseFirst!: () => void;
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      if (++calls === 1) {
        startedFirst();
        await firstGate;
        return rejection(401);
      }
      return rejection(403);
    });
    const first = vi.fn();
    const second = vi.fn();
    const firstResult = invoke(dispatcher, provider, 'responses', false, {
      onProviderHttpRejection: first,
    }).catch((error: unknown) => error);
    await firstStarted;
    const secondResult = await invoke(dispatcher, provider, 'responses', false, {
      onProviderHttpRejection: second,
    }).catch((error: unknown) => error);
    releaseFirst();
    expectUnsettledUnknown(await firstResult);
    expectUnsettledUnknown(secondResult);
    expect(calls).toBe(2);
    expect(first.mock.calls).toEqual([[401]]);
    expect(second.mock.calls).toEqual([[403]]);
  });
});

describe('stock xAI HTTP rejection diagnostics', () => {
  it.each(['nested', 'flat', 'invalid', 'oversized'] as const)(
    'retains bounded typed HTTP 422 details without granting replay: %s',
    async (shape) => {
      const models = createModels();
      models.setProvider(xaiProvider());
      const model = models
        .getModels()
        .find((entry) => entry.provider === 'xai' && entry.api === 'openai-responses');
      if (!model) throw new Error('The stock xAI fixture requires a native Responses model.');
      const provider = { ...providerConfig(model.id), adapterId: 'xai' };
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      });
      const urls: string[] = [];
      const fetch = vi.fn(async (input: RequestInfo | URL) => {
        urls.push(input instanceof Request ? input.url : String(input));
        const response = new Response(
          shape === 'invalid'
            ? 'not JSON'
            : shape === 'oversized'
              ? JSON.stringify({ error: { message: 'x'.repeat(17 * 1024) } })
              : JSON.stringify(
                  shape === 'nested'
                    ? {
                        error: {
                          type: 'schema_error',
                          code: 'tool_type_rejected',
                          param: 'tools[0].type',
                          message: `Unsupported custom tool; ${syntheticAuth}; ${'detail '.repeat(80)}`,
                          body: 'body-canary',
                        },
                        private: 'unselected-canary',
                      }
                    : {
                        type: 'schema_error',
                        code: 'tool_type_rejected',
                        param: 'tools[0].type',
                        error: `Unsupported custom tool; ${syntheticAuth}; ${'detail '.repeat(80)}`,
                        body: 'body-canary',
                        private: 'unselected-canary',
                      }
                ),
          { status: 422 }
        );
        response.headers.set('x-private-provider', 'header-canary');
        return response;
      });
      vi.stubGlobal('fetch', fetch);
      const observe = vi.fn();
      const attempted: string[] = [];
      const logicalModel: ResolvedLogicalModel = {
        id: 'fixture-logical',
        displayName: 'Fixture',
        capabilities: [],
        contextManagement: { type: 'compaction', compactThreshold: 120_000 },
        modelFamilyId: null,
        routing: { strategy: 'order' },
        routes: ['primary', 'backup'].map((id) => ({
          id,
          providerProfileId: id,
          providerModel: model.id,
          available: true,
          unavailableReason: null,
        })),
      };
      const outcome = await dispatchLogicalModel({
        logicalModel,
        signal: new AbortController().signal,
        resolveGatewayProvider: () => provider,
        attempt: async ({ provider: selected, execution }) => {
          attempted.push(`${execution.attemptOrder}:${execution.retryIndex}`);
          return invoke(dispatcher, selected, 'responses', true, {
            onProviderHttpRejection: observe,
          });
        },
      }).catch((error: unknown) => error);
      expectUnsettledUnknown(outcome);
      expect(attempted).toEqual(['0:0']);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(urls).toEqual(['https://api.x.ai/v1/responses']);
      if (shape === 'invalid' || shape === 'oversized') {
        expect(observe.mock.calls).toEqual([[422]]);
        return;
      }
      expect(observe.mock.calls).toEqual([
        [
          422,
          {
            type: 'schema_error',
            code: 'tool_type_rejected',
            param: 'tools[0].type',
            message: `Unsupported custom tool; [redacted]; ${'detail '.repeat(80)}`.slice(0, 200),
          },
        ],
      ]);
      expect(JSON.stringify(observe.mock.calls)).not.toContain(syntheticAuth);
      expect(JSON.stringify(observe.mock.calls)).not.toMatch(
        /header-canary|body-canary|unselected-canary/
      );
    }
  );
});

describe('controlled Codex hook evidence guards', () => {
  it('keeps the diagnostic absent when the Provider never supplies an HTTP observation', async () => {
    const { dispatcher, provider } = semanticFixture(async () => {});
    const observe = vi.fn();
    expectUnsettledUnknown(
      await invoke(dispatcher, provider, 'responses', false, {
        onProviderHttpRejection: observe,
      }).catch((error: unknown) => error)
    );
    expect(observe).not.toHaveBeenCalled();
  });

  it('keeps a terminal failure after HTTP 200 separate from accepted turn-state continuity', async () => {
    const { dispatcher, provider } = semanticFixture(async (options, model) => {
      await options?.onResponse?.(
        { status: 200, headers: { 'x-codex-turn-state': 'accepted-state' } },
        model
      );
    });
    const observe = vi.fn();
    const turnStates = vi.fn();
    expectUnsettledUnknown(
      await invoke(dispatcher, provider, 'responses', false, {
        onCodexTurnState: turnStates,
        onProviderHttpRejection: observe,
      }).catch((error: unknown) => error)
    );
    expect(turnStates.mock.calls).toEqual([['accepted-state']]);
    expect(observe).not.toHaveBeenCalled();
  });

  it.each([0, 199, 200, 299, 302, 399, 401.5, 600, NaN, Infinity, '401', undefined])(
    'ignores non-rejection or malformed observed status %s',
    async (status) => {
      const { dispatcher, provider } = semanticFixture(async (options, model) => {
        await options?.onResponse?.({ status: status as number, headers: {} }, model);
      });
      const observe = vi.fn();
      expectUnsettledUnknown(
        await invoke(dispatcher, provider, 'responses', false, {
          onProviderHttpRejection: observe,
        }).catch((error: unknown) => error)
      );
      expect(observe).not.toHaveBeenCalled();
    }
  );

  it.each([400, 599])('accepts bounded integer HTTP rejection status %s', async (status) => {
    const { dispatcher, provider } = semanticFixture(async (options, model) => {
      await options?.onResponse?.({ status, headers: {} }, model);
    });
    const observe = vi.fn();
    expectUnsettledUnknown(
      await invoke(dispatcher, provider, 'responses', false, {
        onProviderHttpRejection: observe,
      }).catch((error: unknown) => error)
    );
    expect(observe.mock.calls).toEqual([[status]]);
  });

  it.each(['id', 'provider'] as const)(
    'ignores rejection evidence for a foreign model %s',
    async (key) => {
      const { dispatcher, provider } = semanticFixture(async (options, model) => {
        await options?.onResponse?.({ status: 401, headers: {} }, { ...model, [key]: 'foreign' });
      });
      const observe = vi.fn();
      expectUnsettledUnknown(
        await invoke(dispatcher, provider, 'responses', false, {
          onProviderHttpRejection: observe,
        }).catch((error: unknown) => error)
      );
      expect(observe).not.toHaveBeenCalled();
    }
  );

  it('preserves successful Codex turn-state continuity without emitting rejection evidence', async () => {
    let headers: StreamOptions['headers'];
    const { dispatcher, provider } = semanticFixture(async (options, model) => {
      headers = options?.headers;
      await options?.onResponse?.(
        { status: 200, headers: { 'x-codex-turn-state': 'foreign-state' } },
        { ...model, id: 'foreign' }
      );
      await options?.onResponse?.(
        { status: 200, headers: { 'x-codex-turn-state': 'accepted-state' } },
        model
      );
    }, true);
    const observe = vi.fn();
    const turnStates = vi.fn();
    const result = await invoke(dispatcher, provider, 'responses', false, {
      codexTurnState: 'request-state',
      onCodexTurnState: turnStates,
      onProviderHttpRejection: observe,
    });
    expect(result).toMatchObject({ status: 'completed' });
    expect(headers).toMatchObject({ 'x-codex-turn-state': 'request-state' });
    expect(turnStates.mock.calls).toEqual([['accepted-state']]);
    expect(observe).not.toHaveBeenCalled();
  });
});

// A-MED-19. Only a response from the adapter can establish a 402 or 404.
describe.each(['openai', 'openrouter', 'anthropic', 'google', 'xai', 'openai-codex'])(
  '%s rejection evidence',
  (adapterId) => {
    it.each([
      [402, 'quota_exhausted'],
      [404, 'refused'],
    ] as const)('keeps HTTP %i on a failed model call', async (status, kind) => {
      const models = createDefaultPiAiGatewayModels();
      models.setProvider(openaiCodexProvider());
      const model = models
        .getModels()
        .find(
          (entry) => entry.provider === adapterId && entry.contextWindow - entry.maxTokens > 8192
        );
      if (!model) throw new Error(`No stock model for ${adapterId}`);
      const provider = { ...providerConfig(model.id), adapterId };
      const dispatcher = new LLMGatewayProviderDispatcher({
        piAiClient: new PiAiGatewayClient({ models }),
      });
      const fetch = vi.fn(async () => rejection(status));
      vi.stubGlobal('fetch', fetch);
      await expect(invoke(dispatcher, provider, 'chat', true, {})).rejects.toMatchObject({
        failure: { kind, status, settled: true },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
);

it.each([true, false])(
  'keeps the last model response on Responses calls (stream %s)',
  async (stream) => {
    const { dispatcher, provider } = semanticFixture(async (options, model) => {
      await options?.onResponse?.({ status: 402, headers: {} }, model);
      await options?.onResponse?.({ status: 404, headers: {} }, model);
    });
    await expect(invoke(dispatcher, provider, 'responses', stream, {})).rejects.toMatchObject({
      failure: { kind: 'refused', status: 404, settled: true },
    });
  }
);

it('discards earlier and foreign HTTP rejections when the selected model answered', async () => {
  const { dispatcher, provider } = semanticFixture(async (options, model) => {
    await options?.onResponse?.({ status: 404, headers: {} }, model);
    await options?.onResponse?.({ status: 200, headers: {} }, model);
    await options?.onResponse?.({ status: 402, headers: {} }, { ...model, id: 'other' });
  });
  expectUnsettledUnknown(
    await invoke(dispatcher, provider, 'responses', false, {}).catch((error) => error)
  );
});

// An opaque HTTP reply can explain a Turn without proving that a replay is safe.
const refusedRequest =
  'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.';
const throttledRequest =
  'The model provider refused the request because of too many requests. Try again later or choose another model.';

it.each([
  ['openai', 429, throttledRequest],
  ['xai', 429, throttledRequest],
  ['google', 429, throttledRequest],
  ['openai-codex', 429, refusedRequest],
  ['openai', 401, refusedRequest],
  ['xai', 401, refusedRequest],
  ['google', 401, refusedRequest],
  ['openai-codex', 401, refusedRequest],
] as const)('%s explains HTTP %i without granting replay', async (adapterId, status, message) => {
  const models = createDefaultPiAiGatewayModels();
  models.setProvider(openaiCodexProvider());
  const model = models
    .getModels()
    .find(
      (entry) =>
        entry.provider === adapterId &&
        (entry.api === 'openai-responses' ||
          entry.api === 'openai-codex-responses' ||
          entry.api === 'google-generative-ai') &&
        entry.contextWindow - entry.maxTokens > 8192
    );
  if (!model) throw new Error('Missing stock Responses or Google model.');
  const dispatcher = new LLMGatewayProviderDispatcher({
    piAiClient: new PiAiGatewayClient({ models }),
  });
  const fetch = vi.fn(async () => rejection(status));
  vi.stubGlobal('fetch', fetch);
  const error = await invoke(
    dispatcher,
    { ...providerConfig(model.id), adapterId },
    'responses',
    false,
    {}
  ).catch((error) => error);
  expect(gatewayProviderProblem(error)?.message).toBe(message);
  expect(error).toMatchObject({ failure: { settled: false } });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not infer a status from text or reuse a rejection after success', async () => {
  const { dispatcher, provider } = semanticFixture(async (options, model) => {
    await options?.onResponse?.({ status: 429, headers: {} }, model);
    await options?.onResponse?.({ status: 200, headers: {} }, model);
  });
  const error = await invoke(dispatcher, provider, 'responses', false, {}).catch((error) => error);
  expectUnsettledUnknown(error);
  expect(gatewayProviderProblem(error)).toBeNull();
});

it('retains a specific quota rejection when the response is HTTP 429', () => {
  const failure = classifyPiAiFailure({
    stopReason: 'error',
    errorMessage: 'insufficient_quota',
    rejectionStatus: 429,
  });
  expect(failure).toMatchObject({ kind: 'quota_exhausted', settled: true });
  expect(gatewayProviderProblem({ failure })?.code).toBe('gateway_provider_quota_exhausted');
});

const googleKeyError = {
  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
  domain: 'googleapis.com',
  reason: 'API_KEY_INVALID',
};

async function stockRejection(
  adapterId: string,
  model: string,
  status: number,
  details: readonly unknown[],
  stream = false,
  contentType = 'application/json'
) {
  const models = createDefaultPiAiGatewayModels();
  const dispatcher = new LLMGatewayProviderDispatcher({
    piAiClient: new PiAiGatewayClient({ models }),
  });
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({ error: { code: status, message: 'Private synthetic detail.', details } }),
        { status, headers: { 'content-type': contentType } }
      )
  );
  vi.stubGlobal('fetch', fetch);
  const error = await invoke(
    dispatcher,
    { ...providerConfig(model), adapterId },
    'responses',
    stream,
    {}
  ).catch((error) => error);
  expect(fetch).toHaveBeenCalledTimes(1);
  if (!(error instanceof Error) || !('failure' in error))
    throw new Error('Expected a classified provider error.');
  return error;
}

it.each([
  ['google', 'gemini-3.1-flash-lite', 400],
  ['google', 'gemini-3.1-flash-lite', 401],
  ['openai', 'gpt-6-luna', 401],
  ['anthropic', 'claude-haiku-5-5', 401],
  ['openrouter', 'openai/gpt-6-luna', 401],
  ['openrouter', 'anthropic/claude-haiku-5.5', 401],
  ['xai', 'grok-4.7', 401],
] as const)('explains a refused credential for %s %s (%i)', async (adapter, model, status) => {
  const error = await stockRejection(
    adapter,
    model,
    status,
    status === 400 ? [googleKeyError] : []
  );
  if (adapter === 'google')
    expect(error.failure).toEqual({ kind: 'unknown', turnKind: 'auth_rejected', settled: false });
  const problem = gatewayProviderProblem(error);
  expect(problem).toEqual({
    code: 'gateway_provider_authentication_failed',
    message: refusedRequest,
  });
  if (!problem) throw new Error('Missing provider refusal.');
  expect(projectTurnErrorPresentation(problem)).toMatchObject({
    class: 'needs-you',
    summary: refusedRequest,
  });
});

it.each([
  ['google', 'gemini-3.1-flash-lite', 400, []],
  ['google', 'gemini-3.1-flash-lite', 400, [{ ...googleKeyError, reason: 'INVALID_ARGUMENT' }]],
  ['google', 'gemini-3.1-flash-lite', 400, [{ ...googleKeyError, domain: 'example.org' }]],
  ['google', 'gemini-3.1-flash-lite', 400, [{ ...googleKeyError, '@type': 'other' }]],
  ['google', 'gemini-3.1-flash-lite', 429, [googleKeyError]],
  ['google', 'gemini-3.1-flash-lite', 503, [googleKeyError]],
  ['openai', 'gpt-6-luna', 400, [googleKeyError]],
  ['anthropic', 'claude-haiku-5-5', 400, [googleKeyError]],
  ['openrouter', 'openai/gpt-6-luna', 400, [googleKeyError]],
  ['xai', 'grok-4.7', 400, [googleKeyError]],
] as const)(
  'does not infer a credential refusal for %s %s (%i, %j)',
  async (adapter, model, status, details) => {
    const error = await stockRejection(adapter, model, status, details);
    if (status === 400) expect(error.failure).toEqual({ kind: 'unknown', settled: false });
    expect(gatewayProviderProblem(error)?.code).not.toBe('gateway_provider_authentication_failed');
  }
);

it.each(['application/json', 'text/event-stream', 'text/event-stream; charset=utf-8'])(
  'explains the same Google refusal during streaming with %s without settling the call',
  async (contentType) => {
    const error = await stockRejection(
      'google',
      'gemini-3.1-flash-lite',
      400,
      [googleKeyError],
      true,
      contentType
    );
    expect(error.failure).toEqual({ kind: 'unknown', turnKind: 'auth_rejected', settled: false });
    expect(gatewayProviderProblem(error)).toEqual({
      code: 'gateway_provider_authentication_failed',
      message: refusedRequest,
    });
  }
);

it('requires both the observed Google 400 and the structured reason', () => {
  const result = {
    api: 'google-generative-ai',
    stopReason: 'error',
    errorMessage: JSON.stringify({ error: { code: 400, details: [googleKeyError] } }),
  };
  expect(classifyPiAiFailure(result)).toEqual({ kind: 'unknown', settled: false });
  expect(
    classifyPiAiFailure({ ...result, rejectionStatus: 400, errorMessage: 'API_KEY_INVALID' })
  ).toEqual({ kind: 'unknown', settled: false });
  expect(classifyPiAiFailure({ ...result, rejectionStatus: 400, rawStopReason: 'SAFETY' })).toEqual(
    { kind: 'refused', settled: true }
  );
  expect(
    classifyPiAiFailure({ ...result, rejectionStatus: 400, code: 'insufficient_quota' })
  ).toMatchObject({ kind: 'quota_exhausted', settled: true });
});

it('does not search arbitrary Google text or nested messages for a credential refusal', () => {
  const wrap = (message: string) =>
    JSON.stringify({ error: { code: 400, status: 'Bad Request', message } });
  const body = JSON.stringify({ error: { details: [googleKeyError] } });
  for (const errorMessage of [wrap('API_KEY_INVALID'), wrap('Prefix ' + body), wrap(wrap(body))]) {
    expect(
      classifyPiAiFailure({
        api: 'google-generative-ai',
        stopReason: 'error',
        rejectionStatus: 400,
        errorMessage,
      })
    ).toEqual({ kind: 'unknown', settled: false });
  }
});
