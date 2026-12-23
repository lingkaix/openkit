// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { arrangeSwitchedOff } from '../test-support/conversation-policy.js';
import { disposeCores, ok } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  startTask,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';
import { useTool as use } from '../test-support/worker-tools.js';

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

const EVENT = 'automation_event-admit';

const listedNames = async (worker: Awaited<ReturnType<typeof workerTurn>>) => {
  const listed = await worker.tools('openkit-work');
  expect(listed.status, listed.text).toBe(200);
  return JSON.parse(listed.text).result.tools.map(({ name }: { name: string }) => name);
};

it('a polling Automation Worker reports an event and Core starts one Task', async () => {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const found = { eventKey: 'inbox/42', input: 'Handle the message that arrived.' };
  const ordinary = await startTask(core, workspaceId, owner);
  const other = await workerTurn(host, ordinary);
  expect(await listedNames(other)).toContain(EVENT);
  expect(await use(other, EVENT, found)).toMatchObject({
    code: 'invalid_request',
  });
  accepted(await other.finish());

  const due = new Date(Date.now() + 1500).toISOString();
  const scheduled = await scheduleWork(core, workspaceId, owner, due);
  const run = await workerTurn(host, await firstRun(core, workspaceId, owner, scheduled));
  expect(await listedNames(run)).toContain(EVENT);

  const first = await use(run, EVENT, found);
  expect(first).toMatchObject({
    eventKey: found.eventKey,
    duplicate: false,
    scheduleId: scheduled.automationId,
  });
  expect(first.threadId).not.toBe(scheduled.threadId);

  const again = await use(run, EVENT, found);
  expect(again).toMatchObject({
    duplicate: true,
    threadId: first.threadId,
    turnId: first.turnId,
  });

  // The first answer is not kept. A later call with the same event key still names the same Task.
  const afterLost = await use(run, EVENT, found);
  expect(afterLost).toMatchObject({
    duplicate: true,
    threadId: first.threadId,
    turnId: first.turnId,
  });
});

it('does not offer the event Tool when Policy turns the automation group off', async () => {
  const { core, host } = await openWorkers(seed, (dataRoot) =>
    arrangeSwitchedOff(dataRoot, seed.team.administrator.userId, 'automation')
  );
  host.worker = (turn) => turn.start();
  const ordinary = await startTask(core, seed.team.workspaceId, seed.team.owner);
  const worker = await workerTurn(host, ordinary);
  expect(await listedNames(worker)).not.toContain(EVENT);
  expect(await use(worker, EVENT, { eventKey: 'inbox/1', input: 'Handle it.' })).toMatchObject({
    code: 'tool_unavailable',
  });
});

it('does not offer the event Tool while Agent work is paused', async () => {
  const { workspaceId, owner, administrator } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const due = new Date(Date.now() + 1500).toISOString();
  const scheduled = await scheduleWork(core, workspaceId, owner, due);
  const run = await workerTurn(host, await firstRun(core, workspaceId, owner, scheduled));
  expect(await listedNames(run)).toContain(EVENT);

  const path = join(core.dataRoot, 'config', 'server.jsonc');
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.security = { ...config.security, pauseAgentWork: true };
  await writeFile(path, JSON.stringify(config));
  ok(await core.call('runtime.reload', { dryRun: false, mode: 'safe' }, administrator.session));

  expect(await listedNames(run)).not.toContain(EVENT);
  expect(await use(run, EVENT, { eventKey: 'inbox/9', input: 'Handle it.' })).toMatchObject({
    code: 'tool_unavailable',
  });
});
