// openkit-test-platform: posix
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';

const NAME = 'Shared siskin';

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A second member, whom no change names. */
let other: Person;

beforeAll(async () => {
  team = await seedTeam();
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
  const seen = [];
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
});
