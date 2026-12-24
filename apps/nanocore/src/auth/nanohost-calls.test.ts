import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { HOST_SILENCE_MS } from './nanohost-calls.js';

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
  expect(HOST_SILENCE_MS).toBeGreaterThan((pauseMinutes * 60 + stopSeconds + startSeconds) * 1000);
});
