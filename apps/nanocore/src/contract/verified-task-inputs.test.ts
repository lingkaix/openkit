// openkit-test-platform: posix
import { cp, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { THREAD_DASHBOARD_MAX_BYTES, threadDashboardBytes } from '@openkit/app-api-schemas';
import { afterAll, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { disposeCores, ok } from '../test-support/core-process.js';
import { dispatchFor, openGoal, patient, planFirst } from '../test-support/goal-work.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { endOfTask, openWorkers, seedWorkers, startTask } from '../test-support/outside-host.js';

let provider: ModelProvider;

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('A-WRK-20, A-POL-52: shows only the objective whose exact instructions the Worker took', async () => {
  provider = await startModelProvider();
  const seed = await seedWorkers(provider);
  const { workspaceId, owner, member, outsider, administrator } = seed.team;
  await arrangeConversationPolicy(seed.team.dataRoot, administrator.userId);
  const objective = 'Finish the north wing.';
  const goal = await openGoal(seed, provider, (view) => {
    const planning = planFirst(view);
    if (planning) return planning;
    const { record, results } = view;
    return record.tasks.length === 0 && results.length === 0
      ? dispatchFor(record, objective)
      : { text: 'Waiting for the Worker.' };
  });
  await goal.decide('goal.plan.approve');
  const { lineage } = await goal.worker();
  const { threadId, turnId } = lineage;
  const dashboard = async () => ok(await goal.call('thread.dashboard', { threadId }));
  const item = (await goal.items(threadId)).find(
    (entry: { type: string; turnId: string }) =>
      entry.turnId === turnId && entry.type === 'user-message'
  );
  expect(JSON.parse(item.text).objective).toBe(objective);
  const summary = [{ itemId: item.id, objective }];
  await expect.poll(async () => (await dashboard()).taskInputs, patient).toEqual(summary);

  expect(ok(await goal.as(member)('thread.dashboard', { threadId })).taskInputs).toEqual(summary);
  expect((await goal.as(outsider)('thread.dashboard', { threadId })).status).toBe(403);

  const packageOf = (dataRoot: string, thread: string, turn: string) =>
    join(dataRoot, 'workspaces', workspaceId, 'threads', thread, 'turns', turn, 'context-package');
  const root = packageOf(goal.core().dataRoot, threadId, turnId);
  const instructions = join(root, 'instructions.md');
  const original = await readFile(instructions);
  expect(original.toString('utf8')).toBe(item.text);
  await writeFile(instructions, Buffer.from(original).fill(0x78, 0, 4));
  expect((await dashboard()).taskInputs).toEqual([]);
  await writeFile(instructions, original);
  const index = join(root, 'package.json');
  await rename(index, `${index}.missing`);
  expect((await dashboard()).taskInputs).toEqual([]);
  await rename(`${index}.missing`, index);
  expect((await dashboard()).taskInputs).toEqual(summary);
  expect(await goal.items(threadId)).toContainEqual(item);
  // Even the exact request bytes, copied by a person into a real Worker Turn, are their message.
  const { core, host } = await openWorkers(seed);
  for (const input of ['Hello.', '{"objective":"My own JSON"}', item.text]) {
    const task = await startTask(core, workspaceId, owner, undefined, input);
    await endOfTask(core, host, task, owner);
    const address = { workspaceId, threadId: task.threadId };
    const shown = ok(await core.call('thread.dashboard', address, owner.session));
    expect(shown.taskInputs).toEqual([]);
    expect(ok(await core.call('thread.items', address, owner.session)).items).toContainEqual(
      expect.objectContaining({ type: 'user-message', text: input })
    );
    if (input === item.text) {
      // Swap both the record and the intact directory. Identical words do not bind another Turn.
      const other = packageOf(core.dataRoot, task.threadId, task.turnId);
      expect(task.turnId).not.toBe(turnId);
      expect(await readFile(join(other, 'instructions.md'))).toEqual(original);
      for (const suffix of ['', '.json']) {
        const target = root + suffix;
        await rename(target, `${target}.original`);
        await cp(other + suffix, target, { recursive: true });
      }
      expect((await dashboard()).taskInputs).toEqual([]);
      for (const suffix of ['', '.json']) {
        const target = root + suffix;
        await rename(target, `${target}.other`);
        await rename(`${target}.original`, target);
      }
      expect((await dashboard()).taskInputs).toEqual(summary);
    }
  }
  await host.disconnect();
  await core.stop();

  // A later conversation restriction applies to the Task dashboard independently of the board.
  await restrictThread(goal.core(), workspaceId, owner, { target: threadId, readers: [owner] });
  expect((await goal.as(member)('thread.dashboard', { threadId })).status).toBe(404);
  await goal.host.disconnect();
  await goal.core().stop();
}, 180_000);

it('A-WRK-20: keeps a verified objective whole including the final exception', async () => {
  const model = await startModelProvider();
  try {
    const seed = await seedWorkers(model);
    const objective = `${'Review the "façade" plans.\n'.repeat(25)}Except the east wing. Leave it untouched.`;
    expect(Buffer.byteLength(JSON.stringify(objective))).toBeGreaterThan(512);
    const goal = await openGoal(seed, model, (view) => {
      const planning = planFirst(view);
      if (planning) return planning;
      const { record, results } = view;
      return record.tasks.length || results.length
        ? { text: 'Waiting.' }
        : dispatchFor(record, objective);
    });
    await goal.decide('goal.plan.approve');
    const worker = await goal.worker();
    const { threadId, turnId } = worker.lineage;
    await expect
      .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
      .toBe('running');
    const item = (await goal.items(threadId)).find(
      (entry: { type: string; turnId: string }) =>
        entry.turnId === turnId && entry.type === 'user-message'
    );
    expect(JSON.parse(item.text).objective).toBe(objective);
    await worker.finish();
    await expect
      .poll(async () => (await goal.turn(threadId, turnId)).status, patient)
      .toBe('completed');
    const shown = ok(await goal.call('thread.dashboard', { threadId }));
    const taskInputs = [{ itemId: item.id, objective }];
    expect(threadDashboardBytes({ ...shown, taskInputs })).toBeLessThanOrEqual(
      THREAD_DASHBOARD_MAX_BYTES
    );
    expect(await goal.items(threadId)).toContainEqual(item);
    expect(shown.taskInputs).toEqual(taskInputs);
    await goal.host.disconnect();
    await goal.core().stop();
  } finally {
    await model.close();
  }
}, 180_000);
