import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { host } from './core-write-witness-host.fixture.js';
import { journal, within } from './core-write-witness-journal.fixture.js';

it('X7 W11 Main samples the entire 24-write, 12-cancel, 8-expiry burst including first enqueue', async () => {
  const f = journal(await host());
  const callers = Array.from({ length: 24 }, () => new AbortController());
  const sampler = monitorEventLoopDelay({ resolution: 1 });
  const gaps: number[] = [];
  let prior = performance.now();
  const tick = () => {
    const now = performance.now();
    gaps.push(now - prior);
    prior = now;
  };
  const unlock = f.lock();
  sampler.enable();
  const sentinel = setInterval(tick, 1);
  let locked = true;
  try {
    await delay(20);
    expect(sampler.count).toBeGreaterThan(0);
    expect(gaps.length).toBeGreaterThan(0);
    const start = performance.now();
    const firstTick = delay(1).then(() => performance.now() - start);
    const writes = callers.map((caller, i) => f.submit(`burst-${i}`, caller.signal));
    for (const caller of callers.slice(0, 12)) caller.abort();
    const short = Array.from({ length: 8 }, (_, i) => f.submit(`expiry-${i}`, undefined, 100));
    const submitted = performance.now();
    const revoked = Promise.all([...writes.slice(0, 12), ...short]).then(() => performance.now());
    const survivor = Promise.race([writes[12]!, delay(1500, 'waiting' as const)]);
    const blocked = await survivor;
    const released = performance.now();
    unlock();
    locked = false;
    const results = await within(Promise.all([...writes, ...short]), 6000);
    await delay(5);
    sampler.disable();
    clearInterval(sentinel);
    const samples = sampler.count;
    const sorted = gaps.sort((a, b) => a - b);
    const quantile = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1]!;
    const p99 = sampler.percentile(99) / 1e6;
    const p999 = sampler.percentile(99.9) / 1e6;
    const notCommitted = results.filter(
      (item) => !item.ok && (item.error as { commit?: string })?.commit === 'not-committed'
    ).length;
    const firstMs = await firstTick;
    console.info(
      'X7 Main ms',
      JSON.stringify({
        samples,
        p99,
        p999,
        max: sampler.max / 1e6,
        sentinelSamples: sorted.length,
        sentinelP99: quantile(0.99),
        sentinelP999: quantile(0.999),
        sentinelMax: sorted.at(-1),
        firstMs,
        enqueueMs: submitted - start,
        lockWaitMs: released - start,
        callerExitMs: (await revoked) - start,
        notCommitted,
        committed: results.filter((item) => item.ok).length,
      })
    );
    expect(blocked).toBe('waiting');
    expect(samples).toBeGreaterThanOrEqual(1000);
    expect(sorted.length).toBeGreaterThanOrEqual(1000);
    expect.soft(Math.max(p99, quantile(0.99))).toBeLessThanOrEqual(20);
    expect.soft(Math.max(p999, quantile(0.999), firstMs)).toBeLessThanOrEqual(50);
    expect.soft(await revoked).toBeLessThan(released);
    expect.soft(notCommitted).toBe(20);
    const committed = results.flatMap((result, i) => (result.ok ? [i] : []));
    const durable = results.flatMap((_, i) =>
      f.object(i < 24 ? `burst-${i}` : `expiry-${i - 24}`) ? [i] : []
    );
    const expected = Array.from({ length: 12 }, (_, i) => i + 12);
    expect.soft(committed).toEqual(expected);
    expect(durable).toEqual(expected);
  } finally {
    if (locked) unlock();
    clearInterval(sentinel);
    sampler.disable();
  }
});
