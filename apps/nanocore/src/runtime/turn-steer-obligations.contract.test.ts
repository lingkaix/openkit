// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, startCore, stopCaseCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  type HarnessAnswer,
  openWorkers,
  readTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';

afterEach(stopCaseCores);

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

type Worker = {
  readonly turn: WorkerTurn;
  /** Sends an instruction, and gives back the exact bytes that the Worker got. */
  readonly steer: (words: string, answer?: HarnessAnswer) => Promise<string>;
};

/** Core is lost after this work, and an administrator sees what never arrived for the Turn. */
async function missingAfterLoss(work: (worker: Worker) => Promise<void>) {
  const { workspaceId, owner, administrator } = seed.team;
  const { core: lost, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  host.stops = false;
  const task = await startTask(lost, workspaceId, owner);
  const turn = await workerTurn(host, task);
  await expect
    .poll(async () => (await readTask(lost, task, owner)).status, { timeout: 20_000 })
    .toBe('running');
  await work({
    turn,
    steer: async (words, answer) => {
      host.answer = ({ operation }) => (operation === 'turn.steer' ? answer : undefined);
      const reply = await lost.call('task.steer', { ...task, input: words }, owner.session);
      expect(reply.status).toBe(answer ? 409 : 200);
      return host.commands.filter(({ operation }) => operation === 'turn.steer').at(-1)!.body.input;
    },
  });
  await lost.kill();
  await host.disconnect();
  const core = await startCore({ dataRoot: lost.dataRoot, mode: 'server', identified: true });
  await expect
    .poll(async () => (await readTask(core, task, owner)).status, { timeout: 30_000 })
    .toBe('interrupted');
  const { items } = ok(await core.call('administration.cleanup-read', {}, administrator.session));
  const { target, abandonment } = items.find(
    ({ source }: { source: string }) => source === 'execution-attempt'
  );
  const { missingHandoffRefs } = abandonment.scopes.find(
    ({ scopeRef }: { scopeRef: string }) => scopeRef === `turn:${task.turnId}`
  );
  return (missingHandoffRefs as string[]).map((ref) => ref.replace(target.attemptId, '<attempt>'));
}

it('an accepted instruction stays open until its Worker processed it, also when an equal one was processed', async () => {
  // A-FLT-75, A-FLT-76
  const missing = await missingAfterLoss(async ({ turn, steer }) => {
    await steer('Look at the tests');
    const second = await steer('Look at the tests');
    expect(await turn.consume(second, 'Look at the tests')).toMatchObject({ status: 409 });
    accepted(await turn.consume(second));
  });
  expect(missing).toEqual(['worker-result:<attempt>', 'worker-instructions:<attempt>']);
}, 120_000);

it('nothing stays open for an instruction that was processed, and for one that the Worker refused', async () => {
  // A-FLT-75, A-FLT-76
  const missing = await missingAfterLoss(async ({ turn, steer }) => {
    accepted(await turn.consume(await steer('Look at the tests')));
    await steer('Not now', { disposition: 'refused', body: { reasonCode: 'busy' } });
  });
  expect(missing).toEqual(['worker-result:<attempt>']);
}, 120_000);
