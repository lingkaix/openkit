// Gateway route layers §§2, 4. Observe selected credentials and actual upstream effects
// through the shared dispatcher. These requests deliberately carry no trusted Thread.
import { expect, it } from 'vitest';
import {
  gateway,
  leaf,
  link,
  model,
  profile,
  supply,
} from '../test-support/gateway-routing-fixture.js';
import { type GatewayAttemptContext, GatewayAttemptFailure } from './gateway-execution.js';
import { dispatchLogicalModel } from './gateway-routes.js';

function scenario(...models: Parameters<typeof gateway>) {
  const f = supply(
    gateway(...models),
    ['alpha', 'beta', 'gamma', 'early', 'late'].map((id) => profile(id))
  );
  const calls: string[] = [];
  const send = <T>(effect: (id: string, execution: GatewayAttemptContext) => Promise<T>) =>
    dispatchLogicalModel({
      logicalModel: f.resolve().logicalModel,
      signal: new AbortController().signal,
      resolveGatewayProvider: f.provider,
      requiredCapabilities: ['responses'],
      attempt: async ({ provider, providerModel, execution }) => {
        calls.push(provider.id);
        expect(providerModel).toBe(`native-${provider.id}`);
        return effect(provider.id, execution);
      },
    });
  return { calls, send };
}
function refused() {
  return new GatewayAttemptFailure({ kind: 'auth_rejected', settled: true, status: 401 });
}
function cooldown(seconds: number) {
  return new GatewayAttemptFailure({
    kind: 'rate_limited',
    settled: true,
    status: 429,
    retryAfter: String(seconds),
  });
}

it('manual picks the direct alpha even when an earlier group also contains alpha and never falls through', async () => {
  const f = scenario(
    model(
      'manual-root',
      [link('earlier'), leaf('alpha', 'chosen'), leaf('gamma')],
      'manual',
      'chosen'
    ),
    model('earlier', [leaf('beta'), leaf('alpha')])
  );
  const response = await f
    .send(async (id) => {
      if (id === 'alpha') throw refused();
      return id;
    })
    .catch((error) => error);
  expect(f.calls).toEqual(['alpha']);
  expect(response).toBeInstanceOf(GatewayAttemptFailure);
});

it('manual keeps the only attempted 401 as the original authentication failure with its status', async () => {
  const f = scenario(model('manual-auth', [leaf('alpha'), leaf('beta')], 'manual'));
  const failure = await f
    .send(async () => {
      throw refused();
    })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(GatewayAttemptFailure);
  expect(failure.failure).toMatchObject({ kind: 'auth_rejected', status: 401 });
  expect(f.calls).not.toContain('beta');
});

it('order exhausts the child before the next distinct parent target and never repeats alpha', async () => {
  const f = scenario(
    model('ordered-root', [link('pair'), leaf('alpha', 'again'), leaf('gamma')]),
    model('pair', [leaf('alpha'), leaf('beta')])
  );
  const result = await f.send(async (id) => {
    if (id !== 'gamma') throw refused();
    return id;
  });
  expect(result).toBe('gamma');
  expect(f.calls).toEqual(['alpha', 'beta', 'gamma']);
});

it('sibling groups with identical local ids resolve credentials from their own complete paths', async () => {
  const f = scenario(
    model('separate-paths', [link('west'), link('east')]),
    model('west', [leaf('alpha', 'local')]),
    model('east', [leaf('beta', 'local')])
  );
  await expect(
    f.send(async (id) => {
      if (id === 'alpha') throw refused();
      return id;
    })
  ).resolves.toBe('beta');
  expect(f.calls).toEqual(['alpha', 'beta']);
});

it('when all members cool down only the one recovering earliest may be attempted', async () => {
  const f = scenario(model('cooling', [leaf('late'), leaf('early')]));
  await expect(
    f.send(async (id) => {
      throw cooldown(id === 'early' ? 60 : 120);
    })
  ).rejects.toMatchObject({ code: 'gateway_logical_model_unavailable' });
  expect(f.calls).toEqual(['late', 'early']);
  f.calls.length = 0;
  await expect(
    f.send(async () => {
      throw refused();
    })
  ).rejects.toBeDefined();
  expect(f.calls).toEqual(['early']);
});

it('after beta releases text, a broken stream cannot cross to the next parent target', async () => {
  const f = scenario(
    model('stream-root', [link('stream-child'), leaf('gamma')]),
    model('stream-child', [leaf('alpha'), leaf('beta')])
  );
  const interrupted = new GatewayAttemptFailure({
    kind: 'provider_unavailable',
    status: 502,
    settled: true,
    retryAfter: '30',
  });
  let released = '';
  const result = await f
    .send(async (id, execution) => {
      if (id === 'alpha') throw refused();
      if (id !== 'beta') return id;
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          source = controller;
        },
      });
      source.enqueue(
        new TextEncoder().encode(
          'data: {"type":"response.output_text.delta","delta":"visible"}\n\n'
        )
      );
      const reader = (await execution.prepareStream(stream)).getReader();
      released = new TextDecoder().decode((await reader.read()).value);
      source.error(interrupted);
      await reader.read();
      return id;
    })
    .catch((error) => error);
  expect(released).toContain('visible');
  expect(result).toBeInstanceOf(GatewayAttemptFailure);
  expect(f.calls).toEqual(['alpha', 'beta']);
});
