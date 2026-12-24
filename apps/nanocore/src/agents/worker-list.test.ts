// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { disposeCores, ok, type Person, stopCaseCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  openWorkers,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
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

it('worker.list shows the Workers that exist now, to the people who may see their Threads', async () => {
  const { workspaceId, owner, member, outsider } = seed.team;
  const { core, host } = await openWorkers(seed);
  const list = (person: Person) => core.call('worker.list', { workspaceId }, person.session);
  expect(ok(await list(owner))).toEqual({ workspaceId, items: [] });
  const evidence = async () =>
    ok(await core.call('evidence.runtime-list', { workspaceId }, owner.session)).runtimeEvidence;
  expect(await evidence()).toEqual([]);

  host.worker = (turn) => turn.start();
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  const [running] = ok(await list(owner)).items;
  expect(running).toMatchObject({
    threadId: task.threadId,
    agentId: WORKER_AGENT,
    participantState: 'claimed',
    turnOccupied: true,
    work: { kind: 'task', turnId: task.turnId },
    packageDetails: {
      kind: 'available',
      preferredLogicalModelId: expect.any(String),
      mcpServers: expect.arrayContaining([expect.objectContaining({ id: 'openkit-work' })]),
    },
    lastUsedModel: { kind: 'unavailable' },
  });
  // Where files are and what the Worker may reach stays inside Core.
  expect(JSON.stringify(running)).not.toMatch(/\/openkit\/|okt_|capability/i);

  accepted(await worker.infer('Which bird?'));
  expect(ok(await list(owner)).items[0].lastUsedModel).toMatchObject({ kind: 'available' });
  // A member sees the shared Thread. Usage needs a permission of its own.
  const [seen] = ok(await list(member)).items;
  expect(seen).toMatchObject({ threadId: task.threadId, work: running.work });
  expect((await list(outsider)).status).toBe(403);

  accepted(await worker.finish());
  await endOfTask(core, host, task, owner);
  const after = ok(await list(owner)).items as { readonly turnOccupied: boolean }[];
  expect(after.filter(({ turnOccupied }) => turnOccupied)).toEqual([]);
  expect(await evidence()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        turnId: task.turnId,
        phase: 'transcript-collection',
        outcome: 'succeeded',
      }),
    ])
  );
});
