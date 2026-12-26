// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
} from '../test-support/outside-host.js';
import {
  countOpenSandboxes,
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
} from '../test-support/worker-secret.js';

/*
 * A Turn whose Worker had a withdrawn credential says that OpenKit asked the Worker to stop.
 * It does not say that the Worker is stopped, because the Turn can end before the Host proves
 * the end of the Sandbox. While that proof is missing, the withdrawal says so and the Sandbox
 * stays. A Worker that never answers after its start leaves the outcome unknown.
 */

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, 'value-of-the-stored-token-77d1');
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const UNKNOWN_AFTER_WITHDRAWAL = {
  status: 'interrupted',
  error: {
    code: 'worker_deadline_exceeded',
    message: expect.stringMatching(/was withdrawn.*asked the Worker to stop.*is unknown/),
  },
};

it('does not say the Worker is stopped before its Host proves it', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkersWithSecret(seed, secret);
  try {
    host.stops = false;
    host.answer = ({ operation }) =>
      operation === 'turn.interrupt'
        ? { disposition: 'succeeded', body: { childState: 'running', state: 'interrupted' } }
        : undefined;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    host.worker = async (turn) => {
      await turn.start();
      started();
      await new Promise(() => {});
    };
    const task = await startTask(
      core,
      workspaceId,
      owner,
      undefined,
      'Its credential is withdrawn.'
    );
    await running;

    // The ordinary caller stops at 30s. This call waits out the minute of the proof.
    const unproved = await core.request(
      '/api/app/operations/vault.secret-emergency-revoke',
      {
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': randomUUID() },
        body: JSON.stringify({ workspaceId, referenceId: secret.referenceId }),
        signal: AbortSignal.timeout(90_000),
      },
      seed.team.administrator.session
    );
    expect(unproved.status).toBe(200);
    expect(unproved.body).toMatchObject({
      status: 'revoked',
      stoppedTurns: { turns: [], hiddenCount: 0, complete: true },
      stillMayHave: {
        turns: [{ threadId: task.threadId, turnId: task.turnId }],
        hiddenCount: 0,
        complete: true,
      },
    });
    expect(await countOpenSandboxes(core, seed)).toBe(1);
    const during = await readTask(core, task, owner);
    if (during.completedAt) expect(during).toMatchObject(UNKNOWN_AFTER_WITHDRAWAL);
    else expect(during).toMatchObject({ status: 'running', completedAt: null });

    host.stops = true;
    await expect
      .poll(async () => countOpenSandboxes(core, seed), { timeout: 90_000, interval: 200 })
      .toBe(0);
    expect(await endOfTask(core, host, task, owner)).toMatchObject(UNKNOWN_AFTER_WITHDRAWAL);
  } finally {
    host.stops = true;
    await host.disconnect();
    await core.kill();
  }
}, 240_000);
