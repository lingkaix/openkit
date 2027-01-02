import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { createNanoHostCalls, HOST_SILENCE_MS } from './nanohost-calls.js';

/** Reads one file of the shipped Host. */
const ofTheHost = (path: string) =>
  readFile(new URL(`../../../nanohost/${path}`, import.meta.url), 'utf8');
const numberIn = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1]);

it('listens for a Host longer than the longest silence between two calls of one that Core refuses', async () => {
  // A-FLT-54: the service ends the Host, waits, and starts it again before it calls.
  const service = await ofTheHost('deploy/openkit-nanohost.service');
  const limits = await ofTheHost('src/epoch_runtime/fault.rs');
  const pauseMinutes = numberIn(service, /^RestartMaxDelaySec=(\d+)min$/m);
  const stopSeconds = numberIn(service, /^TimeoutStopSec=(\d+)s$/m);
  const startSeconds = numberIn(
    limits,
    /STARTUP_READINESS_HARD_LIMIT: Duration = Duration::from_secs\((\d+)\)/
  );
  const longestSilenceMs = (pauseMinutes * 60 + stopSeconds + startSeconds) * 1000;
  expect(HOST_SILENCE_MS).toBeGreaterThan(longestSilenceMs);

  vi.useFakeTimers();
  try {
    const calls = createNanoHostCalls();
    calls.record('tok_refused_host');
    vi.advanceTimersByTime(longestSilenceMs);
    expect(calls.hasListened()).toBe(false);
    expect(calls.of(['tok_refused_host']).isRecent).toBe(true);
    vi.advanceTimersByTime(HOST_SILENCE_MS - longestSilenceMs);
    expect(calls.hasListened()).toBe(true);
    expect(calls.of(['tok_refused_host']).isRecent).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
