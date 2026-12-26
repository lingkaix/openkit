// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, seedTeam, startCore } from '../test-support/core-process.js';
import { askMainLoopProbe } from '../test-support/main-loop-probe.js';

/*
 * The probe runs in the main thread of Core. A hold of 30 ms on that thread has to show in the
 * raw maximum. This file is not the required latency job.
 */

const probe = fileURLToPath(new URL('../test-support/main-loop-probe.mjs', import.meta.url));
const socketPath = `/tmp/ok-ml-h-${randomUUID().slice(0, 8)}.sock`;

let core: Core;

beforeAll(async () => {
  const team = await seedTeam();
  core = await startCore({
    dataRoot: team.dataRoot,
    mode: 'server',
    identified: true,
    env: {
      NODE_OPTIONS: `--import=${probe}`,
      OPENKIT_MAIN_LOOP_PROBE: socketPath,
    },
  });
});

afterAll(disposeCores);

it('sees a 30 ms hold of the Core main thread', async () => {
  await expect.poll(() => askMainLoopProbe(socketPath, 'read').then(() => true)).toBe(true);
  await askMainLoopProbe(socketPath, 'reset');
  for (let i = 0; i < 8; i += 1) await askMainLoopProbe(socketPath, 'hold 30');
  const seen = await askMainLoopProbe(socketPath, 'read');
  process.stdout.write(`main-loop-hold ${JSON.stringify(seen)}\n`);
  expect(seen.maxMs).toBeGreaterThanOrEqual(30);
  expect(seen.longestHoldMs).toBeGreaterThanOrEqual(30);
  void core;
});
