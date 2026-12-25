// Gateway route layers §§2, 4 and B-R2-1. Thread and Turn authority comes from the Store.
// Inject only provider responses and quota HTTP, never router state or a planner.
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { listUsageRecordsOffMain } from '../capability/gateway-storage.js';
import { createInternalAgentGatewayProvider } from '../internal-agents/gateway-provider.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn, endTurn } from '../runtime/work-history-writes.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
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
import { GatewayAttemptFailure, planLogicalModel } from './gateway-execution.js';
import { dispatchLogicalModel } from './gateway-routes.js';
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
  const caller = { kind: 'user' as const, userId, isDeploymentAdministrator: false };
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
    await accounts.manager.updateCodexSettings(slot.pair, { codexUseCredits: true });
  const routes = supply(
    gateway(model(id, [leaf('first', 'a', 'gpt-5.4'), leaf('second', 'b', 'gpt-5.4')], 'smart')),
    [subscription('first'), subscription('second')],
    accounts.manager
  );
  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Planning cannot refresh quota'));
  async function observe(slot: typeof a, percent: number, hours: number) {
    const seconds = hours * 3600;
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
  return { a, b, cold, observe, routes, remote };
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
