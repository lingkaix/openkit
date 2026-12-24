import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { deadlineFromTimeoutMs } from './core-write-time.js';
import { untilStored } from './until-stored.js';

const busy = () => new ControlStoreWorkerError('busy', 'not-committed');

describe('untilStored', () => {
  it('gives each attempt only the time that is left, and begins none after the deadline', async () => {
    const left: (number | undefined)[] = [];
    const begin = performance.now();
    await expect(
      untilStored(
        async (timeLeft) => {
          left.push(timeLeft());
          await delay(120);
          throw busy();
        },
        () => true,
        { signal: new AbortController().signal, deadline: deadlineFromTimeoutMs(500) }
      )
    ).rejects.toMatchObject({ code: 'busy' });
    expect(left.length).toBeGreaterThan(1);
    expect(left.every((ms) => ms !== undefined && ms > 0 && ms <= 500)).toBe(true);
    expect(left).toEqual([...left].sort((a, b) => b! - a!));
    expect(performance.now() - begin).toBeLessThan(2_000);
  });

  it('begins no attempt after its signal ended the wait', async () => {
    const over = new AbortController();
    let attempts = 0;
    const stored = untilStored(
      async () => {
        attempts += 1;
        setTimeout(() => over.abort(), 10);
        throw busy();
      },
      () => true,
      { signal: over.signal }
    );
    await expect(stored).rejects.toMatchObject({ code: 'busy' });
    expect(attempts).toBe(1);
  });
});
