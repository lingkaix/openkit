// openkit-test-platform: posix
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  type Reply,
  removeMember,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { DiscordSender, type Forgery } from '../test-support/discord-sender.js';
import { type Raised, raiseRestriction } from '../test-support/governed-change.js';

const discord = new DiscordSender();
let core: Core;
beforeEach(async () => {
  core = await runningCore(core);
});
let workspaceId: string;
let administrator: Person;
let owner: Person;
let member: Person;
let accounts = 5000;

beforeAll(async () => {
  const team = await seedTeam();
  await discord.configure(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  workspaceId = team.workspaceId;
  // The public HTTPS address of a deployment with Discord needs new Web sessions.
  administrator = await openSession(core, 'administrator');
  owner = await openSession(core, 'owner');
  member = await openSession(core, 'member');
});

afterEach(async () => {
  for (const person of [owner, member]) await unpair(person);
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** The Discord account that is paired with this person, if any. */
async function paired(person: Person): Promise<string | undefined> {
  const { binding } = ok(await core.call('channel.discord.status', {}, person.session));
  return binding?.discordUserId;
}

async function challengeFor(person: Person): Promise<string> {
  return ok(await core.call('channel.discord.pair', {}, person.session)).challenge;
}

function pair(account: string, challenge: string, forgery?: Forgery): Promise<Reply> {
  return discord.deliver(core, discord.command(account, 'pair', { challenge }), forgery);
}

/** Pairs this person with a new Discord account. */
async function pairNew(person: Person): Promise<string> {
  accounts += 1;
  const account = String(accounts);
  ok(await pair(account, await challengeFor(person)));
  expect(await paired(person)).toBe(account);
  return account;
}

async function unpair(person: Person): Promise<void> {
  const { items = [] } = (await core.call('credential.list', {}, person.session)).body;
  for (const { kind, id } of items)
    if (kind === 'discord-pairing')
      ok(await core.call('credential.revoke', { kind, id }, person.session));
}

const selectors = ({ desk, approvalRequestId }: Raised) => ({
  workspace: workspaceId,
  thread: desk,
  request: approvalRequestId,
});

function inspect(account: string, raised: Raised): Promise<Reply> {
  return discord.deliver(core, discord.command(account, 'inspect', selectors(raised)));
}

/** Whether a reply shows what the waiting request would change. */
const shows = (reply: Reply, { target }: Raised) => reply.raw.includes(target);

/** Reads the request in Discord and takes the code that a later answer has to repeat. */
async function disclosed(account: string, raised: Raised): Promise<string> {
  const reply = await inspect(account, raised);
  expect(shows(reply, raised), reply.raw).toBe(true);
  return /Disclosure: (\S+)/.exec(reply.body.data.content)![1]!;
}

/** Applies the change that was asked for; Core does that only after a person granted it. */
async function applies({ desk, approvalRequestId }: Raised): Promise<boolean> {
  const { status } = await core.call(
    'workspace.resource-access-apply',
    {
      workspaceId,
      threadId: desk,
      approvalRequestId,
      confirmation: 'APPLY WORKSPACE RESOURCE POLICY',
    },
    member.session
  );
  return status < 300;
}

async function waits(person: Person, { approvalRequestId }: Raised): Promise<boolean> {
  const reply = await core.call('attention.list', { workspaceId }, person.session);
  return ok(reply) && reply.raw.includes(approvalRequestId);
}

describe('a Discord command', () => {
  it('has no effect unless Discord signed exactly this text for this application just now', async () => {
    // A-IDN-10
    const challenge = await challengeFor(owner);
    const forgeries: readonly [string, Forgery][] = [
      ['another key', { signedBy: new DiscordSender() }],
      ['another application', { applicationId: '110000000000000002' }],
      ['an old signature', { ageSeconds: 900 }],
      ['another account in the signed text', { rewrite: ['"4000"', '"4001"'] }],
    ];
    for (const [name, forgery] of forgeries) {
      const reply = await pair('4000', challenge, forgery);
      expect(reply.status, name).toBe(401);
      expect(await paired(owner), name).toBeUndefined();
    }
    ok(await pair('4000', challenge));
    expect(await paired(owner)).toBe('4000');
  });

  it('pairs one Discord account with the person who asked, once for each challenge', async () => {
    // A-IDN-10, A-IDN-13
    const challenge = await challengeFor(member);
    ok(await pair('4100', challenge));
    expect(await paired(member)).toBe('4100');
    expect(await paired(owner)).toBeUndefined();
    ok(await pair('4101', challenge));
    expect(await paired(member)).toBe('4100');
    await unpair(member);
    expect(await paired(member)).toBeUndefined();
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      ok(await pair('4101', challenge));
      expect(await paired(member)).toBeUndefined();
    }
  });

  it('refuses a waiting request once for its paired person, also after a crash', async () => {
    // A-IDN-13, A-FLT-60
    const account = await pairNew(member);
    const raised = await raiseRestriction(core, workspaceId, member);
    const other = await raiseRestriction(core, workspaceId, member);
    await crash();
    const disclosure = await disclosed(account, raised);
    // The code belongs to one request, and to the account that read it.
    for (const [from, to] of [
      [account, other],
      ['4200', raised],
    ] as const) {
      const answer = discord.command(from, 'deny', { ...selectors(to), disclosure });
      ok(await discord.deliver(core, answer));
      expect(await waits(member, to)).toBe(true);
    }
    const answer = discord.command(account, 'deny', { ...selectors(raised), disclosure });
    ok(await discord.deliver(core, answer));
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(await waits(member, raised)).toBe(false);
      expect(await applies(raised)).toBe(false);
      expect(await waits(member, other)).toBe(true);
      expect(shows(await discord.deliver(core, answer), raised)).toBe(false);
    }
  });

  it('never grants a waiting request', async () => {
    // A-POL-65
    const account = await pairNew(member);
    const raised = await raiseRestriction(core, workspaceId, member);
    const approve = discord.command(account, 'approve', selectors(raised));
    const reply = ok(await discord.deliver(core, approve)).data.content;
    // The person decides in OpenKit, so Discord leads to exactly this request.
    expect(reply).toContain(
      `/tasks/${workspaceId}/${raised.desk}?requestId=${raised.approvalRequestId}`
    );
    expect(await waits(member, raised)).toBe(true);
    expect(await applies(raised)).toBe(false);
  });

  it('shows and changes nothing for an account that is not paired, or no longer paired', async () => {
    // A-IDN-10, A-IDN-13
    const account = await pairNew(member);
    const raised = await raiseRestriction(core, workspaceId, member);
    const disclosure = await disclosed(account, raised);
    expect(shows(await inspect('4300', raised), raised)).toBe(false);
    await unpair(member);
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(shows(await inspect(account, raised), raised)).toBe(false);
      const answer = discord.command(account, 'deny', { ...selectors(raised), disclosure });
      ok(await discord.deliver(core, answer));
      expect(await waits(member, raised)).toBe(true);
    }
    // The same account under a new pairing does not revive what the old pairing read.
    ok(await pair(account, await challengeFor(member)));
    const late = discord.command(account, 'deny', { ...selectors(raised), disclosure });
    ok(await discord.deliver(core, late));
    expect(await waits(member, raised)).toBe(true);
  });

  it('serves a member who left and joined again, for each request that waits now', async () => {
    // A-IDN-10, A-IDN-28, A-PRT-61
    const account = await pairNew(member);
    const before = await raiseRestriction(core, workspaceId, member);
    await removeMember(core, workspaceId, owner, member);
    await joinWorkspace(core, workspaceId, owner, member);
    const first = await raiseRestriction(core, workspaceId, member);
    const second = await raiseRestriction(core, workspaceId, member);
    /** Which of these requests the member is told about, read one at a time. */
    async function told(): Promise<Raised[]> {
      let read = '';
      let cursor: string | null = null;
      do {
        const input = { limit: 1, ...(cursor ? { cursor } : {}) };
        const page = ok(await core.call('notification.list', input, member.session));
        read += JSON.stringify(page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return [before, first, second].filter((raised) => read.includes(raised.approvalRequestId));
    }
    expect(await told()).toEqual([first, second]);
    const disclosure = await disclosed(account, second);
    const deny = discord.command(account, 'deny', { ...selectors(second), disclosure });
    expect(ok(await discord.deliver(core, deny)).data.content).toBe('Response recorded.');
    // The newest notification is over now. It does not hide the older one that still waits.
    expect(await told()).toEqual([first]);
  });

  it('has only the access that its paired person has now', async () => {
    // A-IDN-10, A-IDN-28, A-POL-54
    const account = await pairNew(member);
    const foreign = await raiseRestriction(core, workspaceId, owner);
    expect(shows(await inspect(account, foreign), foreign)).toBe(false);
    const raised = await raiseRestriction(core, workspaceId, member);
    await disclosed(account, raised);

    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const { revision } = items.find(({ userId }: { userId: string }) => userId === member.userId);
    ok(
      await core.call(
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: revision },
        owner.session
      )
    );
    expect(shows(await inspect(account, raised), raised)).toBe(false);

    await joinWorkspace(core, workspaceId, owner, member);
    const later = await raiseRestriction(core, workspaceId, member);
    await disclosed(account, later);
    ok(await core.call('user.disable', { targetUserId: member.userId }, administrator.session));
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(shows(await inspect(account, later), later)).toBe(false);
    }
  });
});
