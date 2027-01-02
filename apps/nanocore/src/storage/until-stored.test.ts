import { describe, expect, it } from 'vitest';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import type { AbsoluteMonotonicDeadline, MonotonicMs } from './core-write-time.js';
import { untilStored } from './until-stored.js';

const busy = () => new ControlStoreWorkerError('busy', 'not-committed');

describe('untilStored', () => {
  it('gives each attempt only the time that is left, and begins none after the deadline', async () => {
    let now = 0;
    const left: (number | undefined)[] = [];
    const deadline = { deadlineMs: 500, originBudgetMs: 500 } as AbsoluteMonotonicDeadline;
    await expect(
      untilStored(
        async (timeLeft) => {
          const remaining = timeLeft();
          left.push(remaining);
          if (remaining === 0) throw new Error('untilStored began an attempt after its deadline');
          now += 120;
          throw busy();
        },
        () => true,
        {
          signal: new AbortController().signal,
          deadline,
          now: () => now as MonotonicMs,
          sleep: async (ms) => {
            now += ms;
          },
        }
      )
    ).rejects.toMatchObject({ code: 'busy' });
    expect(left).toEqual([500, 280]);
    expect(now).toBe(500);
  });

  it('begins no attempt after its signal ended the wait', async () => {
    const over = new AbortController();
    let attempts = 0;
    let waitedMs: number | undefined;
    let signalPassed: AbortSignal | undefined;
    const stored = untilStored(
      async () => {
        attempts += 1;
        throw busy();
      },
      () => true,
      {
        signal: over.signal,
        sleep: async (ms, signal) => {
          waitedMs = ms;
          signalPassed = signal;
          over.abort();
        },
      }
    );
    await expect(stored).rejects.toMatchObject({ code: 'busy' });
    expect(attempts).toBe(1);
    expect(waitedMs).toBeGreaterThan(0);
    expect(signalPassed).toBe(over.signal);
  });
});
