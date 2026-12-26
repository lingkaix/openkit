// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Core, disposeCores, ok, removeMember } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  endOfTask,
  firstRun,
  openWorkers,
  scheduleWork,
  seedWorkers,
  type WorkerSeed,
} from '../test-support/outside-host.js';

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

describe('scheduled work', () => {
  it('runs for an author who belongs to the Workspace and does not own it', async () => {
    // A-POL-26
    const { workspaceId, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const due = new Date(Date.now() + 4000).toISOString();
    const { threadId } = await scheduleWork(core, workspaceId, member, due);
    await expect.poll(() => host.turns.length, { timeout: 30_000 }).toBe(1);
    expect(host.failure).toBeUndefined();
    expect(host.turns.map(({ lineage }) => lineage.threadId)).toEqual([threadId]);
  });

  it.each([
    [
      'was removed from the Workspace',
      async (core: Core) => {
        const { workspaceId, owner, member } = seed.team;
        await removeMember(core, workspaceId, owner, member);
      },
    ],
    [
      'was disabled',
      async (core: Core) => {
        const { administrator, member } = seed.team;
        ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
      },
    ],
  ])('runs once for an author who still belongs, and not for one who %s', async (_how, lose) => {
    // A-POL-26, A-POL-80, A-POL-104
    const { workspaceId, owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const due = new Date(Date.now() + 8000).toISOString();
    const kept = await scheduleWork(core, workspaceId, owner, due);
    const lost = await scheduleWork(core, workspaceId, member, due);
    await lose(core);

    const newest = async ({ automationId }: { automationId: string }) =>
      ok(await core.call('automation.history', { automationId }, owner.session)).items[0]?.record;
    await expect
      .poll(async () => (await newest(lost))?.state, { timeout: 30_000 })
      .toBe('admission-failed');
    await expect
      .poll(async () => (await newest(kept))?.state, { timeout: 30_000 })
      .toBe('admission-accepted');
    await expect.poll(() => host.turns.length, { timeout: 30_000 }).toBe(1);
    // Both admissions are final. Observe the accepted Turn through completion before counting starts.
    const task = await firstRun(core, workspaceId, owner, kept);
    expect((await endOfTask(core, host, task, owner)).status).toBe('completed');
    expect(host.failure).toBeUndefined();
    expect(host.turns.map(({ lineage }) => lineage.threadId)).toEqual([kept.threadId]);
  });
});
