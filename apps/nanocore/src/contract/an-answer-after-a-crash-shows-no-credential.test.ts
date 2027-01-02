// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Core, disposeCores, ok, startCore } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  type OutsideHost,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  type Withdrawal,
  withdrawSecret,
} from '../test-support/worker-secret.js';

/*
 * Core can die between the final report of a Worker and its answer. The next Core gets the answer from
 * the Host, and it no longer has the credentials of that Worker in its memory. It shows the answer only
 * after the same check as before (A-FLT-62, A-FLT-87, A-SBX-73, A-VLT-6).
 */

const SECRET = `fixture-secret-${randomUUID()}`;
const HARMLESS = 'The harbour is quiet.';

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET, 'runtime-file');
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

/** Runs a Task whose Worker says these words, and loses Core before the answer is there. */
async function loseCoreBeforeTheAnswer(words: (host: OutsideHost) => readonly string[]) {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkersWithSecret(seed, secret);
  const ordinary = host.exported;
  let died = () => {};
  const isDead = new Promise<void>((resolve) => {
    died = resolve;
  });
  host.exported = async () => {
    host.exported = ordinary;
    await core.kill();
    died();
    return null;
  };
  host.worker = async (turn: WorkerTurn) => {
    await turn.start();
    for (const text of words(host)) turn.say(text);
    await turn.finish();
  };
  const task = await startTask(core, workspaceId, owner);
  await isDead;
  await host.disconnect();
  const next = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
  return { host, task, next };
}

/** The end of the Turn, and everything that the owner reads of its Thread. */
async function whatPeopleSee(core: Core, host: OutsideHost, task: WorkerTask) {
  const { owner } = seed.team;
  const turn = await endOfTask(core, host, task, owner);
  const { workspaceId, threadId } = task;
  const list = { workspaceId, threadId, limit: 100 };
  const items = await core.call('thread.items', list, owner.session);
  ok(items);
  return {
    turn,
    answers: turn.items
      .filter(({ type }: { type: string }) => type === 'assistant-message')
      .map(({ text }: { text: string }) => text),
    everything: [JSON.stringify(turn), items.raw, core.output()].join('\n'),
  };
}

it('marks the place of a stored secret, as in an answer that no crash delayed', async () => {
  const { host, task, next } = await loseCoreBeforeTheAnswer(() => [
    HARMLESS,
    `The file has ${SECRET} in it.`,
  ]);
  await host.connect();
  const { turn, answers, everything } = await whatPeopleSee(next, host, task);
  expect(turn).toMatchObject({ status: 'completed', error: null });
  expect(answers).toEqual([HARMLESS, 'The file has [credential] in it.']);
  expect(everything).not.toContain(SECRET);
}, 180_000);

it('never shows a credential with which the Worker reached Core', async () => {
  let credentials: string[] = [];
  const { host, task, next } = await loseCoreBeforeTheAnswer(({ commands }) => {
    const { body } = commands.find(({ operation }) => operation === 'turn.start')!;
    credentials = [body.workerControlToken, body.capabilityToken, body.inferenceToken].map(String);
    return [HARMLESS, ...credentials.map((value) => `I found ${value} here.`)];
  });
  await host.connect();
  const { answers, everything } = await whatPeopleSee(next, host, task);
  expect(credentials.every((value) => value.length > 15)).toBe(true);
  for (const value of credentials) expect(everything.includes(value)).toBe(false);
  expect(answers).toContain(HARMLESS);
}, 180_000);

it.each(['vault.grant-revoke', 'vault.secret-revoke'] as const)(
  'withholds the answer when Core can no longer look for the secret after %s, and the Turn says so',
  async (withdrawal: Withdrawal) => {
    const { host, task, next } = await loseCoreBeforeTheAnswer(() => [
      HARMLESS,
      `The file has ${SECRET} in it.`,
    ]);
    // Without its Host nobody can prove the end of the Sandbox yet, so the withdrawal may answer that.
    const { status } = await withdrawSecret(next, seed, secret, withdrawal);
    expect([200, 409]).toContain(status);
    await host.connect();
    const { turn, answers, everything } = await whatPeopleSee(next, host, task);
    expect(turn.status).not.toBe('completed');
    expect(turn.error).toMatchObject({
      code: 'worker_answer_unavailable',
      message: expect.stringContaining('can no longer read a credential that the Worker had'),
    });
    expect(answers).toEqual([]);
    expect(everything).not.toContain(SECRET);
  },
  180_000
);
