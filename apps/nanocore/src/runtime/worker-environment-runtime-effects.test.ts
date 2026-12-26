import { expect, it } from 'vitest';
import type { NanoHostObjectExchange } from '../hosts/nanohost-object-exchange.js';
import { createWorkerEnvironmentRuntimeEffects } from './worker-environment-runtime-effects.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

it.each(['image.acquire', 'image.inspect'])(
  'stops waiting for a Host that does not answer %s, so the next Worker gets its turn',
  async (silent) => {
    // A-FLT-95: one answer that never comes must not hold every later Turn back.
    const runImageObject: NanoHostObjectExchange['runImageObject'] = ({ operation, signal }) =>
      operation === silent
        ? new Promise((_, reject) => {
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        : Promise.resolve({ digest: DIGEST });
    const { inspectImage } = createWorkerEnvironmentRuntimeEffects(
      { objectExchange: { runImageObject } as NanoHostObjectExchange },
      { imageAnswerMs: 50 }
    );
    const wait = (signal?: AbortSignal) =>
      inspectImage({ authorize: () => true, imageDigest: DIGEST, requestId: 'req', signal });
    await expect(wait()).rejects.toThrow('did not make the Worker image ready in time');
    await expect(wait(AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped');
  }
);
