// Gateway route layers §§2, 4 and B-R2-1. Thread and Turn authority comes from the Store.
// Inject only provider responses and quota HTTP, never router state or a planner.
import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { type AuthVariables, createAuthMiddleware } from '../auth/middleware.js';
import { listUsageRecordsOffMain } from '../capability/gateway-storage.js';
import type { RuntimeConfigSnapshot } from '../config/runtime-config.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { ProviderRegistry } from '../providers/registry.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import {
  gateway,
  leaf,
  link,
  model,
  profile,
  subscription,
  subscriptions,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import * as vaultStorage from '../vault/vault-storage.js';
import {
  GATEWAY_ROUTE_COOLDOWN_MAX_MS,
  GatewayAttemptFailure,
  planLogicalModel,
} from './gateway-execution.js';
import { dispatchLogicalModel, registerLlmGatewayRoutes } from './gateway-routes.js';
import { LLMGatewayProviderDispatcher } from './provider-dispatcher.js';
import { createProviderSubscriptionOperationImplementations } from './provider-subscription-operation-implementations.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function conversations(routes: ReturnType<typeof supply>) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const workspaceId = fixture.workspaceId;
  const workspaceDb = { scope: 'workspace' as const, dataRoot: fixture.dataRoot, workspaceId };
  const owner = { kind: 'workspace' as const, workspaceId };
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'user' as const, id: userId };
  const historyScope = () => workspaceHistory(fixture.dataRoot, workspaceId, caller);
  const contact: string[] = [];

  async function turn(threadId?: string) {
    const nowIso = new Date().toISOString();
    const thread =
      threadId ??
      (
        await createThread(historyScope(), {
          id: allocateEntityId('th'),
          owner,
          name: 'Routing',
          preview: 'Routing',
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: nowIso,
          updatedAt: nowIso,
        })
      ).id;
    const admitted = await createTurn(historyScope(), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: thread,
        triggerActor: actor,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Write',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    const { logicalModel } = routes.resolve();
    async function ask(effect?: (id: string) => void | Promise<void>) {
      let answer: string | undefined;
      const send = createInternalAgentGatewayProvider({
        capture: { owner: workspaceDb, threadId: thread, turnId: admitted.id },
        logicalModel,
        resolveLogicalModelSupply: routes.resolve,
        resolveGatewayProvider: routes.provider,
        ...(routes.accounts ? { providerSubscriptionAccountManager: routes.accounts } : {}),
        promptCacheScope: { workspaceId, sessionId: thread },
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
        dispatcher: {
          createResponses: async (provider, request) => {
            contact.push(provider.id);
            await effect?.(provider.id);
            return {
              id: `reply-${provider.id}`,
              object: 'response',
              model: request.model,
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Ready.' }],
                },
              ],
              usage: {
                input_tokens: 1024,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                output_tokens: 3,
                total_tokens: 1027,
              },
            };
          },
        },
        onDispatch: (result) => {
          answer = result.providerId;
        },
      });
      await send({
        systemPrompt: 'Help.',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Write.' }] }],
        tools: [],
        model: {
          logicalModelId: logicalModel.id,
          capabilities: ['responses'],
          modelFamilyId: logicalModel.modelFamilyId,
        },
        signal: new AbortController().signal,
      });
      return answer;
    }
    return {
      ask,
      thread,
      finish: () =>
        endTurn(workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER), admitted.id, {
          outcome: 'completed',
        }),
    };
  }
  return {
    turn,
    contact,
    usage: () => listUsageRecordsOffMain(workspaceDb, { caller: CORE_CALLER }),
  };
}

const standard = () => [profile('a'), profile('b')];
it('rotate selects the first leaf of each overlapping group for successive new Threads', async () => {
  const routes = supply(
    gateway(
      model('overlap', [link('forward'), link('reverse')], 'rotate'),
      model('forward', [leaf('a'), leaf('b')]),
      model('reverse', [leaf('b'), leaf('a')])
    ),
    standard()
  );
  const chat = await conversations(routes);
  // Preview may not consume a dispatch turn.
  planLogicalModel(routes.resolve().logicalModel, [], () => true);
  const first = await chat.turn();
  await expect(first.ask()).resolves.toBe('a');
  const second = await chat.turn();
  await expect(second.ask()).resolves.toBe('b');
});

it('1024 input tokens with zero cache tokens keep the next Turn on A after ten seconds without advancing rotate', async () => {
  const chat = await conversations(
    supply(gateway(model('warm-rotation', [leaf('a'), leaf('b')], 'rotate')), standard())
  );
  const first = await chat.turn();
  const cold = await first.ask();
  await first.finish();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 10000);
  const same = await chat.turn(first.thread);
  const next = await chat.turn();
  expect([cold, await same.ask(), await next.ask()]).toEqual(['a', 'a', 'b']);
});

it('meters the answering model after A fails and retains hot B when A recovers', async () => {
  const chat = await conversations(
    supply(gateway(model('metered', [leaf('meter-a'), leaf('meter-b')])), [
      profile('meter-a'),
      profile('meter-b'),
    ])
  );
  const session = await chat.turn();
  await expect(
    session.ask((id) => {
      if (id === 'meter-a')
        throw new GatewayAttemptFailure({
          kind: 'rate_limited',
          settled: true,
          status: 429,
          retryAfter: '20',
        });
    })
  ).resolves.toBe('meter-b');
  expect(chat.contact).toEqual(['meter-a', 'meter-b']);
  const input = (await chat.usage()).filter(
    (record) => record.source === 'llm-gateway-adapter-reported:input'
  );
  expect(input.reduce((total, row) => total + row.quantity, 0)).toBe(1024);
  for (const row of input)
    expect(row).toMatchObject({
      modelId: 'metered',
      providerRef: 'meter-b',
      providerModel: 'native-meter-b',
    });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 21000);
  await expect(session.ask()).resolves.toBe('meter-b');
  await expect((await chat.turn()).ask()).resolves.toBe('meter-a');
});

it('evicts the failed sticky key immediately, before any replacement succeeds and without Retry-After', async () => {
  const chat = await conversations(
    supply(gateway(model('eviction', [leaf('a'), leaf('b')])), standard())
  );
  const session = await chat.turn();
  const reject = () => {
    throw new GatewayAttemptFailure({ kind: 'auth_rejected', settled: true, status: 401 });
  };
  await expect(
    session.ask((id) => {
      if (id === 'a') reject();
    })
  ).resolves.toBe('b');
  const second: string[] = [];
  let duringFallback: string | undefined;
  await expect(
    session.ask(async (id) => {
      second.push(id);
      // Observe the next independent request while the fallback is still unresolved.
      if (id === 'a' && second[0] === 'b') duringFallback = await session.ask();
      reject();
    })
  ).rejects.toMatchObject({ code: 'gateway_logical_model_unavailable' });
  expect(second).toEqual(['b', 'a']);
  expect(duringFallback).toBe('a');
});

async function smart(id: string) {
  const accounts = await subscriptions();
  onTestFinished(accounts.close);
  const a = await accounts.login('first');
  const b = await accounts.login('second');
  for (const slot of [a, b])
    await accounts.manager.updateCodexSettings(
      slot.pair,
      { codexUseCredits: true },
      (await accounts.manager.getStatus(slot.pair)).readSet
    );
  const routes = supply(
    gateway(model(id, [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')], 'smart')),
    [subscription('first'), subscription('second')],
    accounts.manager
  );
  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Planning cannot refresh quota'));
  const answerQuotaOnce = (percent: number, seconds: number) =>
    remote.mockResolvedValueOnce(
      Response.json({
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: percent,
            limit_window_seconds: 604800,
            reset_at: Math.floor(Date.now() / 1000) + seconds,
            reset_after_seconds: seconds,
          },
          secondary_window: null,
        },
      })
    );
  async function observe(slot: typeof a, percent: number, hours: number) {
    answerQuotaOnce(percent, hours * 3600);
    const read = await accounts.manager.getCodexQuota(slot.pair, undefined, true);
    expect(read.quota).toMatchObject({
      availability: 'available',
      windows: [{ usedPercent: percent }],
    });
    remote.mockClear();
  }
  await observe(a, 30, 6);
  await observe(b, 40, 2);
  const cold = async () => {
    const selected = await dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: routes.provider,
      providerSubscriptionAccountManager: accounts.manager,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => provider.id,
    });
    expect(remote).not.toHaveBeenCalled();
    return selected;
  };
  return { a, b, accounts: accounts.manager, answerQuotaOnce, cold, observe, routes, remote };
}

it('smart prefers the earlier reset while both accounts are plentiful, then changes cold selection at 90 percent', async () => {
  const f = await smart('reset-order');
  const before = await f.cold();
  await f.observe(f.b, 90, 2);
  expect([before, await f.cold()]).toEqual(['second', 'first']);
});

it.each(['credential replacement', '60 seconds'] as const)(
  'smart forgets both readings after %s and uses declaration order without a billing call',
  async (reason) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await smart(reason === '60 seconds' ? 'expire' : 'replace');
    // Put the first account into tier 2 (95%) while the second stays tier 0 (40%), so declaration order ('first') wins only when BOTH readings are forgotten.
    await f.observe(f.a, 95, 6);
    const before = await f.cold();
    if (reason === '60 seconds') {
      vi.setSystemTime(Date.now() + 60000);
    } else {
      await f.a.replace();
      await f.b.replace();
    }
    expect([before, await f.cold()]).toEqual(['second', 'first']);
  }
);

it('smart retains a hot account at 97 percent and gives it up at 98 percent', async () => {
  const f = await smart('hot-smart');
  const chat = await conversations(f.routes);
  const session = await chat.turn();
  const first = await session.ask();
  await f.observe(f.b, 97, 2);
  const warm = await session.ask();
  expect(f.remote).not.toHaveBeenCalled();
  await f.observe(f.b, 98, 2);
  expect([first, warm, await session.ask()]).toEqual(['second', 'second', 'first']);
  expect(f.remote).not.toHaveBeenCalled();
});

it.each(['WEEKLY', 'MONTHLY'])(
  'smart uses the xAI %s reset learned by the quota operation without querying billing on dispatch',
  async (period) => {
    const accounts = await subscriptions();
    onTestFinished(accounts.close);
    const ops = createProviderSubscriptionOperationImplementations({
      accountManager: accounts.manager,
      boundProviderIds: () => [],
    });
    const remote = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected quota request'));
    const slots = ['primary', 'earlier'];
    for (const slot of slots) {
      const { pair } = await accounts.login(slot, 'xai');
      const hours = slot === 'earlier' ? 2 : 6;
      const end = Date.now() + hours * 3600000;
      const start = end - (period === 'WEEKLY' ? 7 : 30) * 86400000;
      remote
        .mockResolvedValueOnce(Response.json({ userId: slot, subscriptionTier: 'SuperGrok' }))
        .mockResolvedValueOnce(
          Response.json({
            config: {
              creditUsagePercent: 25,
              currentPeriod: {
                start: new Date(start).toISOString(),
                end: new Date(end).toISOString(),
                type: `USAGE_PERIOD_TYPE_${period}`,
              },
            },
          })
        );
      const userId = accounts.fixture.memberIds[0]!;
      const result = await ops['provider-subscription.account-quota'](pair, {
        actor: { kind: 'local', userId },
        actorRef: { kind: 'user', id: userId },
        signal: new AbortController().signal,
      } as never);
      expect(result).toMatchObject({
        availability: 'available',
        windows: [{ usedPercent: 25, resetsAt: new Date(end).toISOString() }],
      });
    }
    remote.mockClear();
    const f = supply(
      gateway(
        model(
          `grok-${period}`,
          slots.map((id) => leaf(id, id, 'grok-4.7')),
          'smart'
        )
      ),
      slots.map((id) => subscription(id, 'xai')),
      accounts.manager
    );
    const selected = await dispatchLogicalModel({
      logicalModel: f.resolve().logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: f.provider,
      providerSubscriptionAccountManager: accounts.manager,
      attempt: async ({ provider }) => provider.id,
    });
    expect(remote).not.toHaveBeenCalled();
    expect(selected).toBe('earlier');
  }
);

it('rotate across nested equal groups puts every ready leaf first equally often', async () => {
  const routes = supply(
    gateway(
      model('nested-rot-root', [link('nested-rot-g1'), link('nested-rot-g2')], 'rotate'),
      model('nested-rot-g1', [leaf('a'), leaf('b')], 'rotate'),
      model('nested-rot-g2', [leaf('c'), leaf('d')], 'rotate')
    ),
    [profile('a'), profile('b'), profile('c'), profile('d')]
  );
  const firstChoices: string[] = [];
  for (let i = 0; i < 8; i++) {
    const chosen = await dispatchLogicalModel({
      logicalModel: routes.resolve('nested-rot-root').logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: routes.provider,
      attempt: async ({ provider }) => provider.id,
    });
    firstChoices.push(chosen);
  }
  expect(firstChoices).toEqual(['a', 'c', 'b', 'd', 'a', 'c', 'b', 'd']);
});

it('a backup rotate group does not advance while the first member answers, and rotates only when dispatched', async () => {
  const routes = supply(
    gateway(
      model('backup-rot-root', [leaf('primary'), link('backup-rot-pool')], 'order'),
      model('backup-rot-pool', [leaf('b1'), leaf('b2')], 'rotate')
    ),
    [profile('primary'), profile('b1'), profile('b2')]
  );
  for (let i = 0; i < 3; i++) {
    const answer = await dispatchLogicalModel({
      logicalModel: routes.resolve('backup-rot-root').logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: routes.provider,
      attempt: async ({ provider }) => provider.id,
    });
    expect(answer).toBe('primary');
  }
  const failPrimary = async () =>
    dispatchLogicalModel({
      logicalModel: routes.resolve('backup-rot-root').logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: routes.provider,
      attempt: async ({ provider }) => {
        if (provider.id === 'primary') {
          throw new GatewayAttemptFailure({
            kind: 'auth_rejected',
            settled: true,
            status: 401,
          });
        }
        return provider.id;
      },
    });
  expect(await failPrimary()).toBe('b1');
  expect(await failPrimary()).toBe('b2');
});

async function streamedPublicHarness(
  config: ReturnType<typeof gateway>,
  profiles: readonly ReturnType<typeof profile>[]
) {
  const userId = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([userId]);
  onTestFinished(fixture.close);
  const workspaceId = fixture.workspaceId;
  const owner = { kind: 'workspace' as const, workspaceId };
  const caller = {
    kind: 'user' as const,
    userId,
    isDeploymentAdministrator: false,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor = { kind: 'user' as const, id: userId };
  const historyScope = () => workspaceHistory(fixture.dataRoot, workspaceId, caller);
  const routes = supply(config, [...profiles]);
  const snapshot = {
    gatewayConfig: config,
    providerRegistry: new ProviderRegistry([...profiles]),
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

  async function openTurn(threadId?: string) {
    const nowIso = new Date().toISOString();
    const thread =
      threadId ??
      (
        await createThread(historyScope(), {
          id: allocateEntityId('th'),
          owner,
          name: 'Stream Routing',
          preview: 'Stream Routing',
          status: 'active',
          entryPath: 'conversation',
          visibility: 'workspace',
          createdAt: nowIso,
          updatedAt: nowIso,
        })
      ).id;
    const admitted = await createTurn(historyScope(), {
      turn: {
        id: allocateEntityId('tu'),
        owner,
        threadId: thread,
        triggerActor: actor,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Stream',
      start: true,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    return {
      thread,
      turnId: admitted.id,
      finish: () =>
        endTurn(workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER), admitted.id, {
          outcome: 'completed',
        }),
    };
  }

  return { app, dispatcher, workspaceId, openTurn };
}

it('a streamed answer whose usage arrives late keeps the warm route across Turns after ten seconds', async () => {
  const encoder = new TextEncoder();
  const h = await streamedPublicHarness(
    gateway(model('stream-warm-rot', [leaf('a'), leaf('b')], 'rotate')),
    standard()
  );
  const contacted: string[] = [];
  const releases: Array<() => void> = [];
  let usageEmitted = false;
  vi.spyOn(h.dispatcher, 'createResponsesStream').mockImplementation(
    async (provider, _request, context) => {
      contacted.push(provider.id);
      let step = 0;
      const tailReady = new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (step === 0) {
              step = 1;
              controller.enqueue(
                encoder.encode('data: {"type":"response.output_text.delta","delta":"Hello"}\n\n')
              );
              return;
            }
            if (step === 1) {
              step = 2;
              await tailReady;
              usageEmitted = true;
              await context?.onUsage?.({
                input_tokens: 1024,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                output_tokens: 4,
                total_tokens: 1028,
              });
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n'
                )
              );
              controller.close();
            }
          },
        },
        { highWaterMark: 0 }
      );
    }
  );

  const postStream = async (thread: string, turnId: string) => {
    usageEmitted = false;
    releases.length = 0;
    const res = await h.app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'stream-warm-rot',
        stream: true,
        input: 'Hello',
        metadata: {
          openkit: {
            workspaceId: h.workspaceId,
            threadId: thread,
            turnId,
            requestId: randomUUID(),
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    // Response committed on first output before terminal usage arrived.
    expect(usageEmitted).toBe(false);
    const release = releases.shift();
    expect(release).toBeDefined();
    release!();
    await res.text();
    expect(usageEmitted).toBe(true);
  };

  const first = await h.openTurn();
  await postStream(first.thread, first.turnId);
  await first.finish();

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 10_000);

  const second = await h.openTurn(first.thread);
  await postStream(second.thread, second.turnId);
  await second.finish();

  const fresh = await h.openTurn();
  await postStream(fresh.thread, fresh.turnId);
  await fresh.finish();

  expect(contacted).toEqual(['a', 'a', 'b']);
});

it('a stream that breaks after first output drops the warm route without failing over, while caller cancellation keeps it', async () => {
  const encoder = new TextEncoder();
  const h = await streamedPublicHarness(
    gateway(model('stream-evict', [leaf('a'), leaf('b')], 'order')),
    standard()
  );
  const contacted: string[] = [];
  let mode: 'warm-b' | 'cancel-b' | 'break-b' | 'normal' = 'warm-b';
  vi.spyOn(h.dispatcher, 'createResponsesStream').mockImplementation(
    async (provider, _request, context) => {
      contacted.push(provider.id);
      if (mode === 'warm-b' && provider.id === 'a') {
        throw new GatewayAttemptFailure({ kind: 'auth_rejected', settled: true, status: 401 });
      }
      let step = 0;
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (step === 0) {
              step = 1;
              controller.enqueue(
                encoder.encode('data: {"type":"response.output_text.delta","delta":"Part 1"}\n\n')
              );
              return;
            }
            if (mode === 'cancel-b') {
              await new Promise<void>((_, reject) => {
                const sig = context?.transport?.signal;
                if (sig?.aborted) {
                  reject(sig.reason);
                  return;
                }
                sig?.addEventListener('abort', () => reject(sig.reason), { once: true });
              });
              return;
            }
            if (mode === 'break-b') {
              controller.error(new Error('upstream stream reset mid-answer'));
              return;
            }
            await context?.onUsage?.({
              input_tokens: 1024,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 4,
              total_tokens: 1028,
            });
            controller.enqueue(
              encoder.encode(
                'data: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n'
              )
            );
            controller.close();
          },
        },
        { highWaterMark: 0 }
      );
    }
  );

  const session = await h.openTurn();
  const sendStream = (signal?: AbortSignal) =>
    h.app.request('/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        model: 'stream-evict',
        stream: true,
        input: 'Hello',
        metadata: {
          openkit: {
            workspaceId: h.workspaceId,
            threadId: session.thread,
            turnId: session.turnId,
            requestId: randomUUID(),
          },
        },
      }),
    });

  // Step 1: a fails, b answers and warms the Thread on b.
  const warmRes = await sendStream();
  expect(warmRes.status).toBe(200);
  await warmRes.text();
  expect(contacted).toEqual(['a', 'b']);

  // Step 2: caller cancels after first output — NOT a route failure; b stays warm.
  contacted.length = 0;
  mode = 'cancel-b';
  const abortController = new AbortController();
  const cancelRes = await sendStream(abortController.signal);
  expect(cancelRes.status).toBe(200);
  const cancelReader = cancelRes.body!.getReader();
  const firstChunk = await cancelReader.read();
  expect(firstChunk.done).toBe(false);
  abortController.abort(new Error('caller cancelled'));
  await cancelReader.cancel().catch(() => undefined);
  expect(contacted).toEqual(['b']);

  // Step 3: next request still hits warm b, which now breaks after first output; no failover to a.
  contacted.length = 0;
  mode = 'break-b';
  const brokenRes = await sendStream();
  expect(brokenRes.status).toBe(200);
  await brokenRes.text();
  expect(contacted).toEqual(['b']);

  // Step 4: warm b was evicted immediately on post-output failure, so the next request asks a first.
  contacted.length = 0;
  mode = 'normal';
  const recoveredRes = await sendStream();
  expect(recoveredRes.status).toBe(200);
  await recoveredRes.text();
  expect(contacted).toEqual(['a']);
});

it('quota_exhausted cools an account until its valid cached reset time or Provider Retry-After', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = await smart('quota-cooldown');
  await f.observe(f.a, 100, 2);
  const routes = supply(
    gateway(
      model(
        'quota-cooldown-order',
        [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')],
        'order'
      )
    ),
    [subscription('first'), subscription('second')],
    f.routes.accounts
  );
  const contacted: string[] = [];
  const call = () =>
    dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: routes.provider,
      ...(f.routes.accounts ? { providerSubscriptionAccountManager: f.routes.accounts } : {}),
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        if (provider.id === 'first' && contacted.length === 1) {
          throw new GatewayAttemptFailure({
            kind: 'quota_exhausted',
            settled: true,
            status: 429,
          });
        }
        return provider.id;
      },
    });

  // First request hits exhausted first, records cooldown from valid cached reset (+2h), fails over to second.
  expect(await call()).toBe('second');
  expect(contacted).toEqual(['first', 'second']);

  // Next request before reset skips first and goes straight to second.
  vi.setSystemTime(Date.now() + 10_000);
  expect(await call()).toBe('second');
  expect(contacted).toEqual(['first', 'second', 'second']);

  // After the cached reset time passes, first is eligible again.
  vi.setSystemTime(Date.now() + 2 * 3_600_000 + 1000);
  expect(await call()).toBe('first');
  expect(contacted).toEqual(['first', 'second', 'second', 'first']);

  // Also verify explicit Provider Retry-After on quota_exhausted cools without a quota cache.
  const plain = supply(gateway(model('quota-retry-after', [leaf('q1'), leaf('q2')], 'order')), [
    profile('q1'),
    profile('q2'),
  ]);
  const plainContacted: string[] = [];
  const callPlain = () =>
    dispatchLogicalModel({
      logicalModel: plain.resolve().logicalModel,
      resolveGatewayProvider: plain.provider,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        plainContacted.push(provider.id);
        if (provider.id === 'q1' && plainContacted.length === 1) {
          throw new GatewayAttemptFailure({
            kind: 'quota_exhausted',
            settled: true,
            status: 429,
            retryAfter: '60',
          });
        }
        return provider.id;
      },
    });
  expect(await callPlain()).toBe('q2');
  expect(await callPlain()).toBe('q2');
  expect(plainContacted).toEqual(['q1', 'q2', 'q2']);
  vi.setSystemTime(Date.now() + 61_000);
  expect(await callPlain()).toBe('q1');
  expect(plainContacted).toEqual(['q1', 'q2', 'q2', 'q1']);
});

it('refuses a full account without credits until its quota resets, then asks for its quota again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = await smart('quota-reset');
  await f.accounts.updateCodexSettings(
    f.a.pair,
    { codexUseCredits: false, codexAutoUseWeeklyReset: false },
    (await f.accounts.getStatus(f.a.pair)).readSet
  );
  const routes = supply(
    gateway(model('quota-reset-one', [leaf('first', 'a', 'gpt-5.4')])),
    [subscription('first')],
    f.accounts
  );
  const contacted: string[] = [];
  const call = () =>
    dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: routes.provider,
      providerSubscriptionAccountManager: f.accounts,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        return provider.id;
      },
    });

  // Before reset: cached 100% observation is reused by both admission and smart routing with no remote read.
  const startMs = Math.floor(Date.now() / 1000) * 1000;
  vi.setSystemTime(startMs);
  await f.observe(f.a, 100, 15 / 3600);
  expect(await f.accounts.getCachedQuotaForSmart(f.a.pair, startMs + 10_000)).not.toBeNull();
  await expect(call()).rejects.toMatchObject({ failure: { kind: 'quota_exhausted' } });
  expect(contacted).toEqual([]);
  expect(f.remote).not.toHaveBeenCalled();

  // Exact reset boundary (resetsAtMs === nowMs): both smart routing and inference admission treat it as expired.
  vi.setSystemTime(startMs + 15_000);
  expect(await f.accounts.getCachedQuotaForSmart(f.a.pair, startMs + 15_000)).toBeNull();
  f.remote.mockRejectedValueOnce(new Error('quota endpoint temporarily unavailable'));
  // A failed refresh after reset with credits off never refuses on the expired observation.
  await expect(call()).resolves.toBe('first');
  expect(f.remote).toHaveBeenCalledTimes(1);

  // After reset (20 s < 60 s age): a successful fresh read refreshes the balance and allows dispatch.
  vi.setSystemTime(startMs + 20_000);
  f.answerQuotaOnce(1, 604_800);
  await expect(call()).resolves.toBe('first');
  expect(f.remote).toHaveBeenCalledTimes(2);
});

it('forced quota refresh (fresh=true) never falls back to a cached observation when Codex or xAI fails', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const startMs = Math.floor(Date.now() / 1000) * 1000;
  vi.setSystemTime(startMs);
  const accounts = await subscriptions();
  onTestFinished(accounts.close);
  const codex = await accounts.login('fresh-codex');
  const xai = await accounts.login('fresh-xai', 'xai');

  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('provider quota endpoint down'));

  // Populate reusable Codex observation (future reset, 20% used).
  remote.mockResolvedValueOnce(
    Response.json({
      plan_type: 'pro',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: 20,
          limit_window_seconds: 604_800,
          reset_at: Math.floor(startMs / 1000) + 3_600,
          reset_after_seconds: 3_600,
        },
        secondary_window: null,
      },
    })
  );
  const codexFirst = await accounts.manager.getCodexQuota(codex.pair, undefined, true);
  expect(codexFirst.quota?.availability).toBe('available');

  // Populate reusable xAI observation (future reset, 25% used).
  const xaiEnd = startMs + 3_600_000;
  remote
    .mockResolvedValueOnce(Response.json({ userId: 'fresh-xai', subscriptionTier: 'SuperGrok' }))
    .mockResolvedValueOnce(
      Response.json({
        config: {
          creditUsagePercent: 25,
          currentPeriod: {
            start: new Date(xaiEnd - 7 * 86_400_000).toISOString(),
            end: new Date(xaiEnd).toISOString(),
            type: 'USAGE_PERIOD_TYPE_WEEKLY',
          },
        },
      })
    );
  const xaiFirst = await accounts.manager.getXaiQuota(xai.pair, undefined, true);
  expect(xaiFirst.quota?.availability).toBe('available');

  // 10s later (cache still valid): forced refresh (fresh=true) against failing provider must return wait/null, never cached available.
  vi.setSystemTime(startMs + 10_000);
  const codexForced = await accounts.manager.getCodexQuota(codex.pair, undefined, true);
  expect(codexForced).toMatchObject({ quota: null, gap: 'wait' });

  const xaiForced = await accounts.manager.getXaiQuota(xai.pair, undefined, true);
  expect(xaiForced).toMatchObject({ quota: null, gap: 'wait' });
});

it('delayed pending quota read racing a confirmed reset consults a newer post-reset full observation with credits off', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const startMs = Math.floor(Date.now() / 1000) * 1000;
  vi.setSystemTime(startMs);
  const f = await smart('quota-reset-race');
  await f.accounts.updateCodexSettings(
    f.a.pair,
    { codexUseCredits: false, codexAutoUseWeeklyReset: false },
    (await f.accounts.getStatus(f.a.pair)).readSet
  );

  const codexUsageBody = (percent: number, resetAfterSeconds: number) =>
    Response.json({
      plan_type: 'pro',
      rate_limit: {
        allowed: percent < 100,
        limit_reached: percent >= 100,
        primary_window: {
          used_percent: percent,
          limit_window_seconds: 604_800,
          reset_at: Math.floor(Date.now() / 1000) + resetAfterSeconds,
          reset_after_seconds: resetAfterSeconds,
        },
        secondary_window: null,
      },
    });

  const queueConfirmedReset = () => {
    f.remote
      .mockResolvedValueOnce(
        Response.json({
          plan_type: 'pro',
          rate_limit: {
            allowed: false,
            limit_reached: true,
            primary_window: {
              used_percent: 100,
              limit_window_seconds: 604_800,
              reset_at: Math.floor(Date.now() / 1000) + 3_600,
              reset_after_seconds: 3_600,
            },
            secondary_window: null,
          },
          rate_limit_reset_credits: { available_count: 1 },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          available_count: 1,
          credits: [
            {
              id: `credit_${randomUUID()}`,
              reset_type: 'weekly',
              status: 'available',
              expires_at: null,
            },
          ],
        })
      )
      .mockResolvedValueOnce(Response.json({ code: 'reset', windows_reset: true }));
  };

  // Expire smart()'s pre-populated cache so Case A triggers a live quota read.
  vi.setSystemTime(startMs + 70_000);

  // Case A: delayed first read FAILS while a confirmed reset + newer 100% post-reset read land.
  const firstStarted = Promise.withResolvers<void>();
  const firstFailedDeferred = Promise.withResolvers<Response>();
  f.remote.mockImplementationOnce(() => {
    firstStarted.resolve();
    return firstFailedDeferred.promise;
  });
  const pendingFailedAdmission = f.accounts.codexInferenceAllowed(f.a.pair);
  await firstStarted.promise;

  // Confirm reset (advances quotaResetGeneration and clears cache) then cache a post-reset 100% observation.
  queueConfirmedReset();
  const resetA = await f.accounts.useCodexReset(f.a.pair, randomUUID(), { trigger: 'manual' });
  expect(resetA.outcome).toBe('reset');
  f.remote.mockResolvedValueOnce(codexUsageBody(100, 3_600));
  const postResetFull = await f.accounts.getCodexQuota(f.a.pair, undefined, true);
  expect(postResetFull.quota?.availability).toBe('available');

  firstFailedDeferred.reject(new Error('delayed first read failed'));
  expect(await pendingFailedAdmission).toBe(false);
  const callsAfterFirst = f.remote.mock.calls.length;
  expect(await f.accounts.codexInferenceAllowed(f.a.pair)).toBe(false);
  expect(f.remote).toHaveBeenCalledTimes(callsAfterFirst);

  // Case B: delayed first read SUCCEEDS with stale pre-reset 0% while a confirmed reset + newer 100% read land.
  vi.setSystemTime(Date.now() + 70_000);
  const secondStarted = Promise.withResolvers<void>();
  const firstStaleDeferred = Promise.withResolvers<Response>();
  f.remote.mockImplementationOnce(() => {
    secondStarted.resolve();
    return firstStaleDeferred.promise;
  });
  const pendingStaleAdmission = f.accounts.codexInferenceAllowed(f.a.pair);
  await secondStarted.promise;

  queueConfirmedReset();
  const resetB = await f.accounts.useCodexReset(f.a.pair, randomUUID(), { trigger: 'manual' });
  expect(resetB.outcome).toBe('reset');
  f.remote.mockResolvedValueOnce(codexUsageBody(100, 3_600));
  await f.accounts.getCodexQuota(f.a.pair, undefined, true);

  firstStaleDeferred.resolve(codexUsageBody(0, 3_600));
  expect(await pendingStaleAdmission).toBe(false);
  const callsAfterSecond = f.remote.mock.calls.length;
  expect(await f.accounts.codexInferenceAllowed(f.a.pair)).toBe(false);
  expect(f.remote).toHaveBeenCalledTimes(callsAfterSecond);
});

it('quota_exhausted without Retry-After or valid quota cache invents no cooldown', async () => {
  const plain = supply(gateway(model('quota-no-time', [leaf('nt1'), leaf('nt2')], 'order')), [
    profile('nt1'),
    profile('nt2'),
  ]);
  const contacted: string[] = [];
  const call = (failFirst: boolean) =>
    dispatchLogicalModel({
      logicalModel: plain.resolve().logicalModel,
      resolveGatewayProvider: plain.provider,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        if (failFirst && provider.id === 'nt1') {
          throw new GatewayAttemptFailure({
            kind: 'quota_exhausted',
            settled: true,
            status: 429,
          });
        }
        return provider.id;
      },
    });
  expect(await call(true)).toBe('nt2');
  expect(await call(false)).toBe('nt1');
  expect(contacted).toEqual(['nt1', 'nt2', 'nt1']);
});

it('clears a route cooldown immediately when the account, API key, or address behind the profile changes', async () => {
  // Part A: API key and baseUrl change behind the same profile id.
  let currentApiKey = 'key-one';
  let currentBaseUrl = 'https://ep-one.example.invalid/v1';
  const routes = supply(
    gateway(model('cool-rebind-api', [leaf('rebind-a'), leaf('rebind-b')], 'order')),
    [profile('rebind-a'), profile('rebind-b')]
  );
  const resolveDynamic = (id: string) => {
    const base = routes.provider(id);
    if (id !== 'rebind-a') return base;
    return { ...base, apiKey: currentApiKey, baseUrl: currentBaseUrl };
  };
  const contacted: string[] = [];
  const runApi = (failA: boolean) =>
    dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: resolveDynamic,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        if (failA && provider.id === 'rebind-a') {
          throw new GatewayAttemptFailure({
            kind: 'rate_limited',
            settled: true,
            status: 429,
            retryAfter: '600',
          });
        }
        return provider.id;
      },
    });

  // Cool rebind-a for 600s -> fails over to rebind-b; next call skips rebind-a.
  expect(await runApi(true)).toBe('rebind-b');
  expect(await runApi(false)).toBe('rebind-b');
  expect(contacted).toEqual(['rebind-a', 'rebind-b', 'rebind-b']);

  // Changing the API key behind rebind-a clears cooldown immediately.
  currentApiKey = 'key-two';
  expect(await runApi(false)).toBe('rebind-a');

  // Cool rebind-a again, then change its baseUrl -> clears cooldown immediately.
  expect(await runApi(true)).toBe('rebind-b');
  expect(await runApi(false)).toBe('rebind-b');
  currentBaseUrl = 'https://ep-two.example.invalid/v1';
  expect(await runApi(false)).toBe('rebind-a');

  // Part B: Subscription account replacement on the same profile slot clears cooldown immediately.
  const sub = await smart('cool-rebind-sub');
  const subRoutes = supply(
    gateway(
      model(
        'cool-rebind-sub-order',
        [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')],
        'order'
      )
    ),
    [subscription('first'), subscription('second')],
    sub.routes.accounts
  );
  const subContacted: string[] = [];
  const runSub = (failFirst: boolean) =>
    dispatchLogicalModel({
      logicalModel: subRoutes.resolve().logicalModel,
      resolveGatewayProvider: subRoutes.provider,
      ...(sub.routes.accounts ? { providerSubscriptionAccountManager: sub.routes.accounts } : {}),
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        subContacted.push(provider.id);
        if (failFirst && provider.id === 'first') {
          throw new GatewayAttemptFailure({
            kind: 'rate_limited',
            settled: true,
            status: 429,
            retryAfter: '600',
          });
        }
        return provider.id;
      },
    });

  expect(await runSub(true)).toBe('second');
  expect(await runSub(false)).toBe('second');
  expect(subContacted).toEqual(['first', 'second', 'second']);
  await sub.a.replace();
  expect(await runSub(false)).toBe('first');
});

it('caps Provider Retry-After cooldown duration at Core maximum so a Provider cannot close a route for a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const routes = supply(gateway(model('cool-cap', [leaf('cap-a'), leaf('cap-b')], 'order')), [
    profile('cap-a'),
    profile('cap-b'),
  ]);
  const contacted: string[] = [];
  const call = (failA: boolean) =>
    dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: routes.provider,
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        if (failA && provider.id === 'cap-a') {
          throw new GatewayAttemptFailure({
            kind: 'rate_limited',
            settled: true,
            status: 429,
            retryAfter: '86400',
          });
        }
        return provider.id;
      },
    });

  expect(await call(true)).toBe('cap-b');
  vi.setSystemTime(Date.now() + 60_000);
  expect(await call(false)).toBe('cap-b');
  expect(contacted).toEqual(['cap-a', 'cap-b', 'cap-b']);

  // Core caps Provider cooldown at GATEWAY_ROUTE_COOLDOWN_MAX_MS (15 minutes), far shorter than Retry-After: 86400.
  expect(GATEWAY_ROUTE_COOLDOWN_MAX_MS).toBe(15 * 60 * 1000);
  vi.setSystemTime(Date.now() + GATEWAY_ROUTE_COOLDOWN_MAX_MS + 1_000);
  expect(await call(false)).toBe('cap-a');
  expect(contacted).toEqual(['cap-a', 'cap-b', 'cap-b', 'cap-a']);

  // Weekly quota_exhausted reset (7 days) is likewise capped at 15m and cleared immediately on account re-login.
  const sub = await smart('cool-cap-weekly');
  await sub.observe(sub.a, 100, 168);
  const subRoutes = supply(
    gateway(
      model(
        'cool-cap-weekly-order',
        [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')],
        'order'
      )
    ),
    [subscription('first'), subscription('second')],
    sub.routes.accounts
  );
  const runWeekly = (failFirst: boolean) =>
    dispatchLogicalModel({
      logicalModel: subRoutes.resolve().logicalModel,
      resolveGatewayProvider: subRoutes.provider,
      ...(sub.routes.accounts ? { providerSubscriptionAccountManager: sub.routes.accounts } : {}),
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        if (failFirst && provider.id === 'first') {
          throw new GatewayAttemptFailure({
            kind: 'quota_exhausted',
            settled: true,
            status: 429,
          });
        }
        return provider.id;
      },
    });
  expect(await runWeekly(true)).toBe('second');
  expect(await runWeekly(false)).toBe('second');
  await sub.a.replace();
  expect(await runWeekly(false)).toBe('first');
  // Re-exhaust and confirm the 7-day reset window still expires after Core's 15m cap.
  await sub.observe(sub.a, 100, 168);
  expect(await runWeekly(true)).toBe('second');
  expect(await runWeekly(false)).toBe('second');
  vi.setSystemTime(Date.now() + GATEWAY_ROUTE_COOLDOWN_MAX_MS + 1_000);
  expect(await runWeekly(false)).toBe('first');
});

it('ordinary OAuth token refresh keeps a warm Thread route across calls while a new sign-in drops it', async () => {
  const sub = await smart('refresh-keeps-warm');
  const routes = supply(
    gateway(
      model(
        'refresh-warm-rotate',
        [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')],
        'rotate'
      )
    ),
    [subscription('first'), subscription('second')],
    sub.routes.accounts
  );
  const run = await conversations(routes);
  const t = await run.turn();

  // First call warms one account AND simulates an ordinary OAuth access-token refresh during the call.
  const firstWinner = await t.ask(async (id) => {
    await (id === 'first' ? sub.a : sub.b).refresh();
  });
  const winningAccount = firstWinner === 'first' ? sub.a : sub.b;
  // Next call on the same warm Thread MUST stay on the same account after the refresh (no rotate advance).
  expect(await t.ask()).toBe(firstWinner);
  // A second refresh between calls ALSO keeps the warm route.
  await winningAccount.refresh();
  expect(await t.ask()).toBe(firstWinner);

  // In-place startLogin (new sign-in on the same slot without logout) drops the warm route immediately so rotate advances.
  await winningAccount.reloginInPlace();
  const afterRelogin = await t.ask();
  expect(afterRelogin).not.toBe(firstWinner);
  expect(run.contact).toEqual([firstWinner, firstWinner, firstWinner, afterRelogin]);
});

it('ordinary OAuth token refresh keeps an active route cooldown while a new sign-in ends it at once', async () => {
  const sub = await smart('refresh-keeps-cooldown');
  const routes = supply(
    gateway(
      model(
        'refresh-cooldown-order',
        [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')],
        'order'
      )
    ),
    [subscription('first'), subscription('second')],
    sub.routes.accounts
  );
  const contacted: string[] = [];
  const call = (failFirst: boolean, refreshDuringFailure = false) =>
    dispatchLogicalModel({
      logicalModel: routes.resolve().logicalModel,
      resolveGatewayProvider: routes.provider,
      ...(sub.routes.accounts ? { providerSubscriptionAccountManager: sub.routes.accounts } : {}),
      signal: new AbortController().signal,
      attempt: async ({ provider }) => {
        contacted.push(provider.id);
        if (failFirst && provider.id === 'first') {
          if (refreshDuringFailure) await sub.a.refresh();
          throw new GatewayAttemptFailure({
            kind: 'rate_limited',
            settled: true,
            status: 429,
            retryAfter: '600',
          });
        }
        return provider.id;
      },
    });

  // Cool first during a call that also refreshed its token -> fails over to second.
  expect(await call(true, true)).toBe('second');
  // Next call MUST still see first as cooling down after the refresh.
  expect(await call(false)).toBe('second');
  // Another refresh between calls MUST STILL keep first in cooldown.
  await sub.a.refresh();
  expect(await call(false)).toBe('second');
  expect(contacted).toEqual(['first', 'second', 'second', 'second']);

  // An in-place new sign-in (startLogin on live slot, same Vault referenceId) ends cooldown immediately.
  await sub.a.reloginInPlace();
  expect(await call(false)).toBe('first');

  // Drop the answer after the sign-in and its observation commit together.
  expect(await call(true, false)).toBe('second');
  expect(await call(false)).toBe('second');
  const before = await sub.a.handle.getCredentialVersion();
  expect(before).toBeDefined();
  const advance = vaultStorage.advanceVaultReferenceOffMain;
  const commits: string[] = [];
  const reply = vi
    .spyOn(vaultStorage, 'advanceVaultReferenceOffMain')
    .mockImplementationOnce(async (root, input) => {
      const saved = await advance(root, input);
      commits.push(`${saved.referenceId}:${saved.currentVersion}`);
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });
  try {
    await sub.a.reloginInPlace();
    const [referenceId, version] = before!.split(':');
    const next = `${referenceId}:${Number(version) + 1}`;
    expect(commits).toEqual([next]);
    expect(await sub.a.handle.getCredentialVersion()).toBe(next);
    expect(await call(false)).toBe('first');
    expect(reply).toHaveBeenCalledTimes(1);
    expect(await sub.a.handle.getCredentialVersion()).toBe(next);
  } finally {
    reply.mockRestore();
  }

  // Standard (a): handle invalidation and recreation on the same referenceId never returns to an earlier identity.
  const idBeforeInvalidate = await sub.a.handle.getBindingIdentity();
  expect(idBeforeInvalidate).toBeDefined();
  (
    sub.routes.accounts as unknown as {
      invalidateHandle: (pair: typeof sub.a.pair) => void;
    }
  ).invalidateHandle(sub.a.pair);
  const recreatedHandle = await sub.routes.accounts!.getPairHandle(sub.a.pair);
  const idAfterInvalidate = await recreatedHandle.getBindingIdentity();
  expect(idAfterInvalidate).toBeDefined();
  expect(idAfterInvalidate).not.toBe(idBeforeInvalidate);
});
