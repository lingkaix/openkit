import { expect, it } from 'vitest';
import type { NanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { createWorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

it.each(['image.acquire', 'image.inspect', 'image.presence'])(
  'stops waiting for a Host that does not answer %s, so the next Worker gets its turn',
  async (silent) => {
    // A-FLT-95: one answer that never comes must not hold every later Turn back.
    const operations: string[] = [];
    const signals = new Set<AbortSignal | undefined>();
    const runImageObject: NanoHostObjectExchange['runImageObject'] = ({ operation, signal }) => {
      operations.push(operation);
      signals.add(signal);
      return operation === silent
        ? new Promise((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        : Promise.resolve(
            operation === 'image.presence'
              ? { digest: DIGEST, presence: 'present' }
              : { digest: DIGEST }
          );
    };
    const { inspectImage } = createWorkerEnvironmentRuntimeEffects(
      { objectExchange: { runImageObject } as NanoHostObjectExchange },
      { imageAnswerMs: 50 }
    );
    const wait = (signal?: AbortSignal) =>
      inspectImage({
        authorize: () => true,
        targetId: 'target',
        placement: { isCurrent: () => true },
        imageDigest: DIGEST,
        requestId: 'req',
        signal,
      });
    await expect(wait()).rejects.toThrow('did not make the Worker image ready in time');
    const order = ['image.presence', 'image.acquire', 'image.inspect'];
    expect(operations).toEqual(order.slice(0, order.indexOf(silent) + 1));
    expect(signals.size).toBe(1);
    expect([...signals][0]?.aborted).toBe(true);
    await expect(wait(AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
  }
);

it('asks the Host for nothing more when the permission is gone after the first answer', async () => {
  // A-PRT-116
  const asked: string[] = [];
  const runImageObject: NanoHostObjectExchange['runImageObject'] = async ({ operation }) => {
    asked.push(operation);
    return { digest: DIGEST };
  };
  const { inspectImage } = createWorkerEnvironmentRuntimeEffects({
    objectExchange: { runImageObject } as NanoHostObjectExchange,
  });
  await expect(
    inspectImage({
      authorize: async () => asked.length === 0,
      imageDigest: DIGEST,
      requestId: 'req',
      signal: undefined,
    })
  ).rejects.toThrow('not authorized');
  expect(asked).toEqual(['image.acquire']);
});
