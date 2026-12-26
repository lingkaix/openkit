import type { Http2Session } from 'node:http2';
import { afterEach, expect, it, vi } from 'vitest';
import { endedInSilence, nanoHostConnectionAnswers } from './nanohost-physical-connections.js';

afterEach(() => {
  vi.useRealTimers();
});

it('does not call a connection silent whose answer is read right after the limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let answer = (_error: Error | null) => {};
  const connection = {
    ping: (settle: typeof answer) => {
      answer = settle;
    },
  } as unknown as Http2Session;
  const answers = nanoHostConnectionAnswers(connection);
  // After a stall of this process both are due: first the limit, then the answer that arrived in time.
  vi.runAllTimers();
  answer(null);
  await expect(answers).resolves.toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(endedInSilence(connection)).toBe(false);
});
