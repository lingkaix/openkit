// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  runningCore,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { copyTeam } from '../test-support/stopped-team.js';

const NAME = 'Shared siskin';

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof copyTeam>>;
/** A second member, whom no change names. */
let other: Person;

beforeAll(async () => {
  team = await copyTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  other = team.outsider;
  await joinWorkspace(core, team.workspaceId, team.owner, other);
});

afterAll(disposeCores);

async function open(name = NAME): Promise<string> {
  const input = { workspaceId: team.workspaceId, name, visibility: 'workspace' };
  return ok(await core.call('thread.create', input, team.owner.session)).id;
}

const restrict = (target: string, readers: readonly Person[]) =>
  restrictThread(core, team.workspaceId, team.owner, { target, readers });

/** The reads through which one member sees the Thread or its name. */
async function seenThrough(threadId: string, { session }: Person): Promise<string[]> {
  const { workspaceId } = team;
  const seen: string[] = [];
  for (const [operation, input] of [
    ['thread.read', { workspaceId, threadId }],
    ['thread.items', { workspaceId, threadId }],
    ['thread.timeline', { workspaceId, threadId }],
    ['thread.list', { workspaceId }],
  ] as const) {
    const { status, raw } = await core.call(operation, input, session);
    // A list answers without the Thread; each other read refuses.
    if (operation === 'thread.list' ? raw.includes(threadId) : status === 200) seen.push(operation);
    else expect(operation === 'thread.list' ? [200, 403] : [403, 404], raw).toContain(status);
  }
  return seen;
}

const EVERY_READ = ['thread.read', 'thread.items', 'thread.timeline', 'thread.list'];

describe('a shared Thread that is restricted to named members', () => {
  it('admits the member that the restriction names, and no other member', async () => {
    // A-POL-30, A-POL-54
    const thread = await open();
    for (const member of [team.member, other])
      expect(await seenThrough(thread, member)).toEqual(EVERY_READ);
    await restrict(thread, [team.member]);
    expect(await seenThrough(thread, team.member)).toEqual(EVERY_READ);
    expect(await seenThrough(thread, other)).toEqual([]);
  });

  it('is closed also for an administrator, who reads every other Thread', async () => {
    // A-POL-75
    const { administrator } = team;
    const thread = await open();
    const unrestricted = await open('Another shared Thread');
    expect(await seenThrough(thread, administrator)).toEqual(EVERY_READ);
    await restrict(thread, [team.member]);
    expect(await seenThrough(thread, administrator)).toEqual([]);
    expect(await seenThrough(unrestricted, administrator)).toEqual(EVERY_READ);
  });

  it('stays closed when the last name is withdrawn, also after a crash', async () => {
    // A-POL-31
    const thread = await open();
    const unrestricted = await open('Another shared Thread');
    await restrict(thread, [team.member]);
    await restrict(thread, []);
    for (const crash of [false, true]) {
      if (crash) {
        await core.kill();
        core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
      }
      for (const member of [team.member, other]) {
        expect(await seenThrough(thread, member)).toEqual([]);
        expect(await seenThrough(unrestricted, member)).toEqual(EVERY_READ);
      }
    }
  });

  it('closes for a named member who leaves the Workspace', async () => {
    // A-POL-30
    const thread = await open();
    await restrict(thread, [other]);
    expect(await seenThrough(thread, other)).toEqual(EVERY_READ);
    const { workspaceId, owner } = team;
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const { revision } = items.find(({ userId }: { userId: string }) => userId === other.userId);
    const leave = { workspaceId, expectedRevision: revision };
    ok(await core.call('workspace.leave', leave, other.session));
    expect(await seenThrough(thread, other)).toEqual([]);
  });

  it('keeps a Thread restriction in force and keeps other Threads and Policy updates working after its author leaves or is disabled', async () => {
    // A-POL-30, A-POL-31, A-POL-93
    const isolated = await copyTeam();
    const isolatedCore = await startCore({ dataRoot: isolated.dataRoot, mode: 'server' });
    const { workspaceId, owner, member, administrator, outsider } = isolated;
    await joinWorkspace(isolatedCore, workspaceId, owner, outsider);

    const openIsolated = async (name: string): Promise<string> =>
      ok(
        await isolatedCore.call(
          'thread.create',
          { workspaceId, name, visibility: 'workspace' },
          owner.session
        )
      ).id as string;

    const readStatus = async (threadId: string, person: Person): Promise<number> =>
      (await isolatedCore.call('thread.read', { workspaceId, threadId }, person.session)).status;

    const withdrawThreadPolicy = async (target: string, person: Person): Promise<void> => {
      const desk = await openIsolated('Withdrawal desk');
      const raised = ok(
        await isolatedCore.call(
          'workspace.resource-access-request',
          {
            workspaceId,
            threadId: desk,
            change: { resource: { family: 'thread', id: target }, replacement: null },
          },
          person.session
        )
      );
      ok(
        await isolatedCore.call(
          'approval.respond',
          {
            workspaceId,
            threadId: desk,
            turnId: raised.turnId,
            approvalRequestId: raised.id,
            decision: 'granted',
          },
          person.session
        )
      );
      ok(
        await isolatedCore.call(
          'workspace.resource-access-apply',
          {
            workspaceId,
            threadId: desk,
            approvalRequestId: raised.id,
            confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
          },
          person.session
        )
      );
    };

    const free = await openIsolated('Unrestricted shared Thread');
    const targetByRemoved = await openIsolated('Restricted by member');

    // Part 1: member restricts targetByRemoved, then owner removes member from the Workspace.
    await restrictThread(isolatedCore, workspaceId, member, {
      target: targetByRemoved,
      readers: [owner, member],
    });
    expect(await readStatus(targetByRemoved, owner)).toBe(200);
    expect(await readStatus(targetByRemoved, outsider)).toBe(404);
    expect(await readStatus(targetByRemoved, administrator)).toBe(404);

    const { items: members } = ok(
      await isolatedCore.call('workspace.member-list', { workspaceId }, owner.session)
    );
    const { revision } = members.find(
      (entry: { userId: string }) => entry.userId === member.userId
    );
    ok(
      await isolatedCore.call(
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: revision },
        owner.session
      )
    );

    // Other Threads stay readable, thread.list still lists them, and thread.create keeps working.
    for (const person of [owner, outsider, administrator]) {
      expect(await readStatus(free, person)).toBe(200);
      const listed = ok(await isolatedCore.call('thread.list', { workspaceId }, person.session));
      expect(listed.items.some((entry: { id: string }) => entry.id === free)).toBe(true);
      expect(listed.items.some((entry: { id: string }) => entry.id === targetByRemoved)).toBe(
        false
      );
      const dashboard = ok(
        await isolatedCore.call('workspace.dashboard', { workspaceId }, person.session)
      );
      expect(dashboard.counts.threadCount).toBe(listed.items.length);
      expect(dashboard.workspace.counts.threadCount).toBe(listed.items.length);
      expect(dashboard.recentThreads.some((entry: { id: string }) => entry.id === free)).toBe(true);
      for (const section of [
        dashboard.recentThreads,
        dashboard.activeWork,
        dashboard.recentCompletions,
        dashboard.attentionNeeded,
      ]) {
        expect(JSON.stringify(section)).not.toContain(targetByRemoved);
        expect(JSON.stringify(section)).not.toContain('Restricted by member');
      }
    }
    expect(
      (
        await isolatedCore.call(
          'thread.create',
          { workspaceId, name: 'After removal', visibility: 'workspace' },
          owner.session
        )
      ).status
    ).toBe(200);

    // The managed boundary stays in force, while the removed author's allow permissions end.
    for (const person of [owner, outsider, administrator])
      expect(await readStatus(targetByRemoved, person)).toBe(404);

    // The owner can still update and then withdraw the Policy that the removed author wrote.
    await restrictThread(isolatedCore, workspaceId, owner, {
      target: targetByRemoved,
      readers: [owner],
    });
    expect(await readStatus(targetByRemoved, owner)).toBe(200);
    expect(await readStatus(targetByRemoved, outsider)).toBe(404);
    expect(await readStatus(targetByRemoved, administrator)).toBe(404);

    await withdrawThreadPolicy(targetByRemoved, owner);
    expect(await readStatus(targetByRemoved, outsider)).toBe(200);
    expect(await readStatus(targetByRemoved, administrator)).toBe(200);

    // Part 2: outsider restricts targetByDisabled, then administrator disables outsider.
    const targetByDisabled = await openIsolated('Restricted by disabled member');
    await restrictThread(isolatedCore, workspaceId, outsider, {
      target: targetByDisabled,
      readers: [owner, outsider],
    });
    expect(await readStatus(targetByDisabled, owner)).toBe(200);
    expect(await readStatus(targetByDisabled, administrator)).toBe(404);

    ok(
      await isolatedCore.call(
        'user.disable',
        { targetUserId: outsider.userId },
        administrator.session
      )
    );

    expect(await readStatus(free, owner)).toBe(200);
    expect(await readStatus(free, administrator)).toBe(200);
    expect(
      (
        await isolatedCore.call(
          'thread.create',
          { workspaceId, name: 'After disable', visibility: 'workspace' },
          owner.session
        )
      ).status
    ).toBe(200);
    expect(await readStatus(targetByDisabled, owner)).toBe(404);
    expect(await readStatus(targetByDisabled, administrator)).toBe(404);

    await restrictThread(isolatedCore, workspaceId, owner, {
      target: targetByDisabled,
      readers: [owner],
    });
    expect(await readStatus(targetByDisabled, owner)).toBe(200);
    expect(await readStatus(targetByDisabled, administrator)).toBe(404);

    await isolatedCore.stop();
  }, 120_000);
});
