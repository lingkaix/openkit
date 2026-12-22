// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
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

/** A person schedules work in a shared Thread, once at the given moment and then every day. */
async function schedule(core: Core, author: Person, scheduledAt: string) {
  const { workspaceId } = seed.team;
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Scheduled work', visibility: 'workspace' },
      author.session
    )
  );
  const definition = {
    workspaceId,
    threadId,
    name: 'Check',
    prompt: 'Check the work.',
    intervalSeconds: 86_400,
    agentId: WORKER_AGENT,
  };
  const { id: automationId, revision } = ok(
    await core.call('automation.create', definition, author.session)
  );
  const start = { automationId, expectedRevision: revision, status: 'active', scheduledAt };
  ok(await core.call('automation.update', start, author.session));
  return { automationId, threadId };
}

describe('scheduled work', () => {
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
    const { owner, member } = seed.team;
    const { core, host } = await openWorkers(seed);
    const due = new Date(Date.now() + 8000).toISOString();
    const kept = await schedule(core, owner, due);
    const lost = await schedule(core, member, due);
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
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(host.failure).toBeUndefined();
    expect(host.turns.map(({ lineage }) => lineage.threadId)).toEqual([kept.threadId]);
  });
});
