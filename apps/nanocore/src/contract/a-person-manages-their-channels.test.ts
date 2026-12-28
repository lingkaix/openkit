// openkit-test-platform: posix
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { ChannelSendSchema } from '@openkit/protocol/channel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restorePreview, reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import { arrangePersonRestriction } from '../test-support/conversation-policy.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Person,
  type Reply,
  removeMember,
  runRestoreCommand,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { raiseRestriction } from '../test-support/governed-change.js';
import { issueToken } from '../test-support/outside-agent.js';
import { dailyBackupIsMade } from '../test-support/outside-host.js';
import { type OutsideProgram, startProgram } from '../test-support/outside-program.js';
import { whileSettingsCannotBeWritten } from '../test-support/unstored-settings.js';

type Listed = OperationOutput<'channel.list'>;
type Owner = Listed['connectionOwners'][number];

const inbox = { kind: 'inbox', workspaces: null } as const;
const place = 'room-one';
const YEAR = 365 * 24 * 60 * 60_000;
const NEEDS_KEY =
  'This connection needs a new key. The member who received the last one has left the Workspace, or a restore could not confirm their membership. A present member who may change the Workspace must make the new key.';

let team: Awaited<ReturnType<typeof seedTeam>>;
beforeAll(async () => {
  team = await seedTeam();
}, 60_000);
afterAll(disposeCores);

/** Each case works on its own copy of the same deployment. */
const start = async () => startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
/** The member may use the Workspace but not configure it, which a member may otherwise do. */
const startRestricted = async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  await arrangePersonRestriction(dataRoot, team.administrator.userId, team.member.userId, [
    'workspace.configure',
    'workspace.lifecycle',
  ]);
  return startCore({ dataRoot, mode: 'server' });
};
const restart = async (core: Core, between: () => Promise<void> = async () => undefined) => {
  await core.stop();
  await between();
  return startCore({ dataRoot: core.dataRoot, mode: 'server' });
};
const damageRecords = async (core: Core) => {
  const files = (await walkLiveTree(core.dataRoot)).filter(
    ({ kind, path }) => kind === 'file' && path.includes(`/${team.workspaceId}/db/`)
  );
  expect(files.length).toBeGreaterThan(0);
  for (const { path } of files) await writeFile(path, 'not a database');
};
/** The person asks, and the settings cannot be written. */
const failsToStore = async (core: Core, channels: 'on' | 'off') => {
  const { owner, workspaceId } = team;
  const reply = await whileSettingsCannotBeWritten(core, workspaceId, () =>
    core.call('workspace.update', { workspaceId, channels }, owner.session)
  );
  expect([reply.status, reply.body.code]).toEqual([409, 'recovery_required']);
};
const list = async (core: Core, { session }: Person): Promise<Listed> =>
  ok(await core.call('channel.list', {}, session));
const channelOf = async (core: Core, person: Person, id: string) =>
  (await list(core, person)).channels.find((channel) => channel.id === id);
const refused = (reply: Reply) => [reply.status, reply.body.message];

/** A person adds a connection for their own program, and the program starts with its key. */
async function connect(core: Core, person: Person, owner: Owner, input = true) {
  const added = ok(
    await core.call(
      'channel.connection-add',
      { name: 'Bridge', owner, program: 'own', settings: {} },
      person.session
    )
  ) as OperationOutput<'channel.connection-add'>;
  if (!added.key) throw new Error('A program of a person needs its key.');
  return {
    id: added.connection.id,
    key: added.key,
    program: await startProgram(core, added.key, { input }),
  };
}

/** Opens a Channel: the person sends the code from the outside place and confirms this place. */
async function openChannel(
  core: Core,
  person: Person,
  { id: connection, program }: { id: string; program: OutsideProgram },
  inside: object = inbox
): Promise<string> {
  const { channel, code } = ok(
    await core.call('channel.open', { connection, inside }, person.session)
  );
  await program.message(place, person.userId, code);
  const answer = { place, sender: person.userId };
  const opened = ok(await core.call('channel.confirm', { id: channel.id, answer }, person.session));
  expect(opened).toMatchObject({ id: channel.id, state: 'open', outside: answer, problem: null });
  return channel.id;
}

const update = (core: Core, { session }: Person, id: string, change: object) =>
  core.call('channel.update', { id, change }, session);
const refuseChannels = async (core: Core, channels: 'on' | 'off') =>
  ok(
    await core.call(
      'workspace.update',
      { workspaceId: team.workspaceId, channels },
      team.owner.session
    )
  );

/** The statuses of the Tokens of a person's Channels, the last one first. */
async function channelTokens(core: Core, { session }: Person): Promise<string[]> {
  const { items } = ok(await core.call('credential.list', {}, session));
  return items
    .filter((item: { kind: string }) => item.kind === 'access-token')
    .map(({ record }: { record: { status: string } }) => record.status);
}

describe('a person manages the Channels to their own inbox', () => {
  it('opens, pauses, resumes, renews and closes one, and its Token lives no longer than it', async () => {
    const core = await start();
    const { member } = team;
    const before = (await channelTokens(core, member)).length;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    const { expiresAt } = (await channelOf(core, member, id))!;
    expect(Date.parse(expiresAt!)).toBeGreaterThan(Date.now() + YEAR - 60_000);
    expect(await channelTokens(core, member)).toHaveLength(before + 1);

    const change = (kind: string) => update(core, member, id, { kind });
    expect(ok(await change('pause')).channel.state).toBe('paused');
    expect(ok(await change('resume')).channel).toMatchObject({ state: 'open', problem: null });
    const renewed = ok(await change('renew')).channel;
    expect(renewed.state).toBe('open');
    expect(renewed.expiresAt > expiresAt!).toBe(true);
    const active = (await channelTokens(core, member)).filter((status) => status === 'active');
    expect(active).toHaveLength(before + 1);

    ok(await core.call('channel.close', { id }, member.session));
    expect((await list(core, member)).channels).toEqual([]);
    const left = (await channelTokens(core, member)).filter((status) => status === 'active');
    expect(left).toHaveLength(before);
  });

  it('cannot act after its Token was ended in the list of credentials, and nobody can replace it there', async () => {
    const core = await start();
    const { member, administrator } = team;
    const tokenIds = async (): Promise<string[]> =>
      ok(await core.call('credential.list', {}, member.session))
        .items.filter(({ kind }: { kind: string }) => kind === 'access-token')
        .map((item: { id: string }) => item.id);
    const earlier = new Set(await tokenIds());
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    const [tokenId] = (await tokenIds()).filter((item) => !earlier.has(item));
    const rotated = await core.call(
      'token.rotate',
      { tokenId, graceSeconds: 0 },
      administrator.session
    );
    expect(rotated.status, rotated.raw).toBe(404);
    expect((await channelOf(core, member, id))?.state).toBe('open');

    ok(await core.call('credential.revoke', { kind: 'access-token', id: tokenId }, member.session));
    expect(await channelOf(core, member, id)).toMatchObject({
      ...{ state: 'paused', expiresAt: null },
      problem: 'The access of this Channel was ended. Resume the Channel to use it again.',
    });
    const resumed = ok(await update(core, member, id, { kind: 'resume' }));
    expect(resumed.channel).toMatchObject({ state: 'open', problem: null });
  });

  it('needs the confirmation of the exact place and sender that the code came from', async () => {
    const core = await start();
    const { member } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const { channel, code } = ok(
      await core.call('channel.open', { connection: own.id, inside: inbox }, member.session)
    );
    // The end of the code is the same in every answer, and a new inside end changes nothing about it.
    const { since, expiresAt } = channel;
    expect(Date.parse(expiresAt!) - Date.parse(since)).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(expiresAt!) - Date.parse(since)).toBeLessThan(11 * 60_000);
    const inside = { kind: 'inbox', workspaces: [team.workspaceId] };
    for (const end of [inside, inbox]) {
      const updated = ok(await update(core, member, channel.id, { kind: 'inside', inside: end }));
      expect(updated.channel).toMatchObject({ inside: end, since, expiresAt, state: 'waiting' });
      expect(await channelOf(core, member, channel.id)).toEqual(updated.channel);
    }
    const confirm = (answer: object | string, person = member) =>
      core.call('channel.confirm', { id: channel.id, answer }, person.session);
    expect((await confirm({ place, sender: 'someone' })).status).toBe(400);
    await own.program.message(place, 'someone', code);
    expect((await channelOf(core, member, channel.id))?.outside).toEqual({
      place,
      sender: 'someone',
    });
    expect((await confirm({ place, sender: member.userId })).status).toBe(400);
    expect((await confirm({ place, sender: 'someone' }, team.owner)).status).toBe(404);
    expect(ok(await confirm({ place, sender: 'someone' })).state).toBe('open');
  });

  it.each([false, true])(
    'holds a ready poll for an offer on the same session (previous HTTP request dropped: %s, A-COM-43)',
    async (drop) => {
      const core = await start();
      const { member } = team;
      const { id, key, program } = await connect(
        core,
        member,
        { kind: 'user', id: member.userId },
        false
      );
      const lastRequest = async () =>
        (await list(core, member)).connections.find((c) => c.id === id)?.lastRequestAt;
      const before = await lastRequest();
      if (drop) {
        const abort = new AbortController();
        const first = core.send('/api/channels/program', {
          signal: abort.signal,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'next',
            params: { session: program.session, after: 0, outcome: null },
          }),
        });
        await expect.poll(lastRequest).not.toBe(before);
        abort.abort();
        await expect(first).rejects.toHaveProperty('name', 'AbortError');
      }
      const previous = await lastRequest();
      const started = performance.now();
      const waiting = program.next();
      await expect.poll(lastRequest).not.toBe(previous);
      // The request has reached the worker. An empty immediate answer cannot deliver this offer.
      ok(await core.call('channel.open', { connection: id, inside: inbox, place }, member.session));
      const send = await waiting;
      expect(send?.number).toBe(1);
      expect(send?.place === place).toBe(true);
      expect(performance.now() - started).toBeLessThan(30_000);
    }
  );

  it('refuses an oversized destination before opening or moving a confirmation (A-COM-43)', async () => {
    const core = await start();
    const { member } = team;
    const { id: connection, program } = await connect(
      core,
      member,
      { kind: 'user', id: member.userId },
      false
    );
    const destination = '🟦'.repeat(256);
    const oversized = `${destination}🟦`;
    const open = (place: string) =>
      core.call('channel.open', { connection, inside: inbox, place }, member.session);
    const invalid = (reply: Reply) => {
      expect(reply.status).toBe(400);
      expect(reply.body.message).toContain('place');
      expect(reply.body.message).toContain('256');
      expect(reply.raw.includes(oversized)).toBe(false);
    };
    invalid(await open(oversized));
    expect((await list(core, member)).channels).toHaveLength(0);
    const { channel } = ok(await open(destination));
    const initial = await program.next();
    expect(ChannelSendSchema.safeParse(initial).success).toBe(true);
    expect(initial?.place === destination).toBe(true);
    const move = (place: string) =>
      update(core, member, channel.id, { kind: 'outside', connection, place });
    invalid(await move(oversized));
    expect(await channelOf(core, member, channel.id)).toEqual(channel);
    const repeated = await program.next();
    expect(repeated?.number).toBe(initial?.number);
    expect(repeated?.text === initial?.text).toBe(true);
    const other = '🟩'.repeat(256);
    const moved = ok(await move(other));
    expect(moved.channel.outside.place === other).toBe(true);
    const result = await program.ask('next', { after: 1, outcome: { result: 'sent', text: null } });
    const send =
      result.answer && 'result' in result.answer && 'send' in result.answer.result
        ? result.answer.result.send
        : null;
    expect(ChannelSendSchema.safeParse(send).success).toBe(true);
    expect(send?.place === other).toBe(true);
  });

  it('leads to no agent in this version, and says so in one sentence', async () => {
    const core = await start();
    const { member, workspaceId } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const thread = ok(
      await core.call('thread.create', { workspaceId, name: 'Work' }, member.session)
    ).id;
    const inside = { kind: 'agent', workspace: workspaceId, thread, target: 'assistant' };
    const says = [400, 'A Channel can lead to your inbox. It cannot lead to an agent yet.'];
    const open = { connection: own.id, inside };
    expect(refused(await core.call('channel.open', open, member.session))).toEqual(says);
    const id = await openChannel(core, member, own);
    expect(refused(await update(core, member, id, { kind: 'inside', inside }))).toEqual(says);
    expect((await channelOf(core, member, id))?.inside).toEqual(inbox);
  });
});

describe('every person sees and changes only what they may', () => {
  it('offers each person the owners for which they can add a connection', async () => {
    const core = await startRestricted();
    const { owner, member, administrator, workspaceId } = team;
    const own = ({ userId: id }: Person) => ({ kind: 'user', id });
    const shared = { kind: 'workspace', id: workspaceId };
    const offered = async (person: Person) => (await list(core, person)).connectionOwners;
    expect(await offered(member)).toEqual([own(member)]);
    expect(await offered(owner)).toEqual(expect.arrayContaining([own(owner), shared]));
    expect(await offered(owner)).not.toContainEqual({ kind: 'server' });
    expect(await offered(administrator)).toContainEqual({ kind: 'server' });

    for (const [person, target] of [
      [member, shared],
      [member, { kind: 'server' }],
      [member, own(owner)],
      [owner, { kind: 'server' }],
      [team.outsider, shared],
    ] as const) {
      const input = { name: 'Bridge', owner: target, program: 'own', settings: {} };
      const reply = await core.call('channel.connection-add', input, person.session);
      expect(reply.status, reply.raw).toBe(403);
    }
  });

  it('shows the outside account and the changes of a shared connection only to who manages it', async () => {
    const core = await startRestricted();
    const { owner, member, outsider, workspaceId } = team;
    const shared = await connect(core, owner, { kind: 'workspace', id: workspaceId });
    const seen = async (person: Person) =>
      (await list(core, person)).connections.find(({ id }) => id === shared.id);
    expect(await seen(owner)).toMatchObject({ canManage: true, account: 'account-one' });
    expect(await seen(member)).toMatchObject({
      ...{ canManage: false, account: null, problem: null, lastRequestAt: null },
      ready: true,
    });
    expect(await seen(outsider)).toBeUndefined();

    const settings = { kind: 'settings', name: 'Taken over', settings: {}, enabled: false };
    for (const [person, status] of [
      [member, 403],
      [outsider, 404],
    ] as const) {
      const call = async (operation: string, input: object) =>
        (await core.call(operation, { id: shared.id, ...input }, person.session)).status;
      for (const change of [settings, { kind: 'account' }, { kind: 'key' }])
        expect(await call('channel.connection-update', { change })).toBe(status);
      expect(await call('channel.connection-retry', {})).toBe(status);
      expect(await call('channel.connection-remove', {})).toBe(status);
    }
    expect(await seen(owner)).toMatchObject({ name: 'Bridge', enabled: true });

    // The connection of a Workspace leads only into this Workspace, for each of its members.
    const inside = { kind: 'inbox', workspaces: [workspaceId] };
    const open = (person: Person, end: object) =>
      core.call('channel.open', { connection: shared.id, inside: end }, person.session);
    expect((await open(member, inbox)).status).toBe(400);
    expect((await open(outsider, inside)).status).toBe(404);
    const id = await openChannel(core, member, shared, inside);
    // Who manages the connection learns nothing about the Channel of another person.
    expect((await list(core, owner)).channels).toEqual([]);
    for (const reply of [
      await update(core, owner, id, { kind: 'pause' }),
      await core.call('channel.close', { id }, owner.session),
    ])
      expect(reply.status).toBe(404);
    expect((await channelOf(core, member, id))?.state).toBe('open');
  });

  it('lets the Token of an administrator read and end, but not give new access', async () => {
    const core = await start();
    const { member, administrator } = team;
    const own = await connect(core, administrator, { kind: 'user', id: administrator.userId });
    const id = await openChannel(core, administrator, own);
    const callerOf = async (person: Person, scope: 'user' | 'server-admin'): Promise<Caller> => {
      const { token } = await issueToken(core, administrator, person, { scope });
      return { authorization: `Bearer ${token}` };
    };
    const caller = await callerOf(administrator, 'server-admin');
    const listed: Listed = ok(await core.call('channel.list', {}, caller));
    expect(listed).toMatchObject({ connectionOwners: [], channels: [{ id }] });
    const giving = [
      ['channel.open', { connection: own.id, inside: inbox }],
      ['channel.update', { id, change: { kind: 'renew' } }],
      ['channel.connection-update', { id: own.id, change: { kind: 'key' } }],
    ] as const;
    for (const [operation, input] of giving)
      expect((await core.call(operation, input, caller)).status, operation).toBe(403);

    // The Token that a person gives to an outside agent does not reach their Channels at all.
    const agents = [await callerOf(member, 'user'), await callerOf(administrator, 'user')];
    for (const agent of agents)
      for (const [operation, input] of [
        ...giving,
        ['channel.list', {}],
        ['channel.close', { id }],
        ['channel.connection-remove', { id: own.id }],
      ] as const)
        expect((await core.call(operation, input, agent)).status, operation).toBe(403);

    ok(await core.call('channel.close', { id }, caller));
    expect((await list(core, administrator)).channels).toEqual([]);
  });
});

describe('a management change ends what it replaces before it answers', () => {
  it('shows a key once, and a new key ends the program with the old one', async () => {
    const core = await start();
    const { member } = team;
    // `startProgram` lets every later answer of this case fail if it shows the key.
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    const change = { kind: 'key' };
    const { key } = ok(
      await core.call('channel.connection-update', { id: own.id, change }, member.session)
    );
    const next = { after: 0, outcome: null } as const;
    expect((await own.program.ask('next', next)).status).toBe(401);
    const successor = await startProgram(core, key, { replaces: own.program.session });
    expect(await successor.ask('next', next)).toMatchObject({ status: 200 });
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'open', problem: null });
  });

  it('another outside account makes the Channel wait for a new confirmation, without a Token', async () => {
    const core = await start();
    const { member } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    const before = (await channelTokens(core, member)).filter((status) => status === 'active');
    const change = { kind: 'account' };
    ok(await core.call('channel.connection-update', { id: own.id, change }, member.session));
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'waiting', outside: null });
    const after = (await channelTokens(core, member)).filter((status) => status === 'active');
    expect(after).toHaveLength(before.length - 1);
  });

  it('refuses settings for the program of a person instead of dropping them', async () => {
    const core = await start();
    const { member } = team;
    const input = {
      ...{ name: 'Bridge', owner: { kind: 'user', id: member.userId }, program: 'own' },
      settings: { botToken: 'outside-secret-value' },
    };
    const reply = await core.call('channel.connection-add', input, member.session);
    expect(reply.status).toBe(400);
    expect(reply.raw).toContain('settings: Unknown field.');
    expect(reply.raw).not.toContain('outside-secret-value');
    expect((await list(core, member)).connections).toEqual([]);
  });
});

describe('a person who has left', () => {
  const inside = () => ({ kind: 'inbox', workspaces: [team.workspaceId] });
  const newKey = async (core: Core, { session }: Person, id: string): Promise<string> =>
    ok(await core.call('channel.connection-update', { id, change: { kind: 'key' } }, session)).key;

  /** The owner gets the key of a shared connection, hands the Workspace over and leaves it. */
  async function holderLeaves() {
    const core = await start();
    const { owner, member, administrator, workspaceId } = team;
    const shared = await connect(core, owner, { kind: 'workspace', id: workspaceId });
    const id = await openChannel(core, member, shared, inside());
    const { items } = ok(await core.call('workspace.list', {}, administrator.session));
    const { registryRevision } = items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    const transfer = {
      ...{ workspaceId, targetUserId: member.userId },
      expectedRegistryRevision: registryRevision,
    };
    ok(await core.call('workspace.ownership-transfer', transfer, owner.session));
    // Another role is not another stay.
    expect((await channelOf(core, member, id))?.problem).toBeNull();
    const seen = async () => (await list(core, member)).connections;
    expect(await seen()).toMatchObject([{ ready: true, problem: null }]);
    await removeMember(core, workspaceId, member, owner);
    expect((await channelOf(core, member, id))?.problem).toBe(NEEDS_KEY);
    // The program still runs, but it cannot take a code.
    expect(await seen()).toMatchObject([{ ready: false, input: true, problem: NEEDS_KEY }]);
    return { core, shared, id };
  }

  it('does not bring the shared connection back by returning, but with a new key', async () => {
    const left = await holderLeaves();
    const { shared, id } = left;
    let { core } = left;
    const { owner, member, workspaceId } = team;
    await joinWorkspace(core, workspaceId, member, owner);
    core = await restart(core);
    expect((await channelOf(core, member, id))?.problem).toBe(NEEDS_KEY);
    expect((await list(core, owner)).connections).toMatchObject([{ problem: NEEDS_KEY }]);
    expect(refused(await update(core, member, id, { kind: 'renew' }))).toEqual([400, NEEDS_KEY]);

    const key = await newKey(core, owner, shared.id);
    await startProgram(core, key, { replaces: shared.program.session });
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'open', problem: null });
    ok(await update(core, member, id, { kind: 'renew' }));
  });

  it('changes nothing by returning after a present member has made a new key', async () => {
    const { core, shared, id } = await holderLeaves();
    const { owner, member, workspaceId } = team;
    expect((await list(core, owner)).connections).toEqual([]);
    const key = await newKey(core, member, shared.id);
    const program = await startProgram(core, key, { replaces: shared.program.session });
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'open', problem: null });
    expect((await list(core, member)).connections).toMatchObject([{ ready: true, problem: null }]);

    await joinWorkspace(core, workspaceId, member, owner);
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'open', problem: null });

    // A member who has left keeps the record, so that they can close it, and no access.
    const other = await openChannel(core, owner, { id: shared.id, program }, inside());
    await removeMember(core, workspaceId, member, owner);
    expect(await channelOf(core, owner, other)).toMatchObject({
      problem: 'You have no access to the Workspace of this Channel now.',
    });
    expect((await update(core, owner, other, { kind: 'renew' })).status).toBe(404);
    ok(await core.call('channel.close', { id: other }, owner.session));
  });
});

it.each(['in place', 'at a new path'] as const)(
  'restores no Channel, program key, session or pending confirmation %s (A-STO-123)',
  checkDeploymentRestore
);

async function checkDeploymentRestore(target: 'in place' | 'at a new path') {
  const source = await start();
  const { member, administrator } = team;
  const owner = { kind: 'user', id: member.userId } as const;
  const credentials = async (core: Core, person: Person) => {
    const result: OperationOutput<'credential.list'> = ok(
      await core.call('credential.list', {}, person.session)
    );
    expect(result.extensionKeysUnavailable).not.toBe(true);
    return result.items;
  };
  const live = await connect(source, member, owner);
  await openChannel(source, member, live);
  const tokens = (await credentials(source, member)).filter(
    (item) => item.kind === 'access-token' && item.record.status === 'active'
  );
  expect(tokens.length).toBe(1);
  const ended = await connect(source, member, owner);
  const closed = await openChannel(source, member, ended);
  const pending = await connect(source, member, owner);
  const { channel, code } = ok(
    await source.call('channel.open', { connection: pending.id, inside: inbox }, member.session)
  );
  const answer = { place, sender: member.userId };
  await pending.program.message(place, member.userId, code);
  const waiting = await channelOf(source, member, channel.id);
  expect(waiting?.state).toBe('waiting');
  expect(waiting?.outside?.place === place && waiting.outside.sender === member.userId).toBe(true);
  const keys = (await credentials(source, member)).filter((item) => item.kind === 'extension-key');
  expect(keys.length).toBe(3);
  const { backupId } = ok(await source.call('backup.create', {}, administrator.session));
  ok(await source.call('backup.verify', { backupId }, administrator.session));
  const backup = join(`${source.dataRoot}.backups`, backupId);
  const path = join('server', 'extensions', 'channels');
  expect((await readdir(join(source.dataRoot, path))).includes('channels.json')).toBe(true);
  const files = await readdir(backup, { recursive: true });
  expect(files.some((file) => file.startsWith(`${path}/`))).toBe(false);

  ok(await source.call('channel.close', { id: closed }, member.session));
  const id = keys.find((item) => item.id.startsWith(`${ended.id}.`))!.id;
  ok(await source.call('credential.revoke', { kind: 'extension-key', id }, member.session));
  expect((await ended.program.ask('next', { after: 0, outcome: null })).status).toBe(401);
  ok(await source.call('channel.connection-remove', { id: ended.id }, member.session));
  await live.program.ready();
  // A-STO-124: the copy allows Channels, but the deployment being replaced does not.
  expect(await refuseChannels(source, 'off')).toMatchObject({ channels: 'off' });
  await source.stop();

  const inPlace = target === 'in place';
  const dataRoot = inPlace ? source.dataRoot : join(dirname(source.dataRoot), 'restored');
  const restored = await runRestoreCommand(
    '--backup-root',
    backup,
    '--data-root',
    dataRoot,
    ...(inPlace ? [] : ['--replaces', source.dataRoot])
  );
  expect(restored.code).toBe(0);
  const core = await startCore({
    dataRoot,
    mode: 'server',
    shorterWaits: { overMs: 20_000, by: 10 },
  });
  for (const { key, program } of [live, ended, pending]) {
    for (const request of [
      { method: 'next', params: { after: 0, outcome: null } },
      {
        method: 'message',
        params: { id: 'after-restore', ...answer, time: new Date().toISOString(), text: 'Hello' },
      },
    ]) {
      const response = await core.send('/api/channels/program', {
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: request.method,
          params: { session: program.session, ...request.params },
        }),
      });
      await response.body?.cancel();
      expect(response.status).toBe(401);
    }
    await expect(startProgram(core, key)).rejects.toThrow('401');
  }
  const person = await openSession(core, 'member');
  const listed = await list(core, person);
  expect(listed.channels.length).toBe(0);
  expect(listed.connections.length).toBe(0);
  expect(
    (await core.call('channel.confirm', { id: channel.id, answer }, person.session)).status
  ).toBe(404);
  const items = await credentials(core, person);
  expect(items.some((item) => item.kind === 'extension-key')).toBe(false);
  expect(
    items.some((item) => item.kind === 'access-token' && item.record.status === 'active')
  ).toBe(false);
  const admin = await openSession(core, 'administrator');
  const { auditEvents } = ok(await core.call('audit.server-list', { limit: 100 }, admin.session));
  expect(
    auditEvents.some(
      (event: { action: string; resource: string; actor: { kind: string }; outcome: string }) =>
        event.action === 'auth.token.revoke' &&
        event.resource === `auth-token:${tokens[0]!.id}` &&
        event.actor.kind === 'system' &&
        event.outcome === 'succeeded'
    )
  ).toBe(true);
  const { workspaceId } = team;
  expect(
    ok(await core.call('workspace.read', { workspaceId }, person.session)).channels
  ).toBeUndefined();
  await raiseRestriction(core, workspaceId, person);
  const fresh = await connect(core, person, owner);
  const input = { connection: fresh.id, inside: { kind: 'inbox', workspaces: [workspaceId] } };
  const opened = ok(await core.call('channel.open', input, person.session));
  await fresh.program.message(place, person.userId, opened.code);
  expect(await fresh.program.next()).toBeNull();
  const confirmed = ok(
    await core.call('channel.confirm', { id: opened.channel.id, answer }, person.session)
  );
  expect(confirmed).toMatchObject({
    id: opened.channel.id,
    state: 'open',
    outside: answer,
    problem: null,
  });
  expect(await fresh.program.next()).toMatchObject({
    place,
    text: 'OpenKit needs your attention.',
  });
}

describe('a change that was not finished', () => {
  const files = (core: Core) => join(core.dataRoot, 'server', 'extensions', 'channels');

  it('leaves no Token, and the App offers to repeat it', async () => {
    let core = await start();
    const { member } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    // The new Token is stored, and then the record cannot be written.
    await chmod(files(core), 0o500);
    try {
      const inside = { kind: 'inbox', workspaces: [team.workspaceId] };
      const reply = await update(core, member, id, { kind: 'inside', inside });
      expect(reply.status).toBe(503);
      expect(reply.raw).not.toContain(place);
    } finally {
      await chmod(files(core), 0o700);
    }
    expect(await channelTokens(core, member)).not.toContain('active');
    core = await restart(core);
    expect(await channelOf(core, member, id)).toMatchObject({
      ...{ state: 'paused', inside: inbox, expiresAt: null },
      problem: 'The last change was not finished. Resume the Channel, or make the change again.',
    });
    expect(ok(await update(core, member, id, { kind: 'resume' })).channel).toMatchObject({
      state: 'open',
      problem: null,
    });
  });

  it('ends nothing while the records cannot be read, and the rest of OpenKit goes on', async () => {
    let core = await start();
    const { member, workspaceId } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own);
    const path = join(files(core), 'channels.json');
    const good = await readFile(path, 'utf8');
    const newer = good.replace('"version":2', '"version":3');
    expect(newer).not.toBe(good);
    for (const damaged of ['', good.slice(0, -20), newer]) {
      core = await restart(core, () => writeFile(path, damaged));
      const reply = await core.call('channel.list', {}, member.session);
      expect(reply.status).toBe(503);
      expect(reply.body.message).toContain('Channels are not available');
      // A-COM-43: an unreadable configuration does not tell the program that its key ended.
      const program = await core.send('/api/channels/program', {
        headers: { authorization: `Bearer ${own.key}` },
        body: '{',
      });
      expect(program.status).toBe(503);
      await program.body?.cancel();
      ok(await core.call('thread.create', { workspaceId, name: 'Work' }, member.session));
      expect(core.output()).not.toContain(place);
    }
    core = await restart(core, () => writeFile(path, good));
    expect(await channelOf(core, member, id)).toMatchObject({ state: 'open', problem: null });
  });
});

describe('a Workspace that refuses Channels', () => {
  const REFUSED = 'This Workspace does not allow Channels.';

  async function restoreBackup(core: Core, backupId: string, damaged: boolean) {
    const { administrator, workspaceId } = team;
    const caller = administrator.session;
    let acceptedDamage: string | undefined;
    if (damaged) {
      const offer = await restorePreview(core, { workspaceId, backupId }, caller);
      expect(offer.canRestore).toBe(false);
      expect(offer.blockers).toContainEqual(
        expect.objectContaining({ code: 'live_damage_unaccepted' })
      );
      expect(offer.kept.damageDigest).toMatch(/^sha256:/);
      acceptedDamage = offer.kept.damageDigest;
    }
    const choice = await reviewedRestore(core, workspaceId, backupId, caller, acceptedDamage);
    ok(await core.call('workspace.backup-restore', choice, caller));
  }

  it('refuses each of them at once and after a restart, until its manager allows them again', async () => {
    let core = await startRestricted();
    const { owner, member, workspaceId } = team;
    const inside = { kind: 'inbox', workspaces: [workspaceId] };
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own, inside);
    // Who may not configure the Workspace may still refuse, and nothing more.
    const change = (input: object) =>
      core.call('workspace.update', { workspaceId, ...input }, member.session);
    expect((await change({ channels: 'off', name: 'Taken over' })).status).toBe(403);
    expect(ok(await change({ channels: 'off' }))).toMatchObject({ channels: 'off' });
    expect((await change({ channels: 'on' })).status).toBe(403);

    const open = { connection: own.id, inside };
    expect(refused(await core.call('channel.open', open, member.session))).toEqual([400, REFUSED]);
    expect((await channelOf(core, member, id))?.problem).toBe(REFUSED);
    // Another change of the settings keeps the refusal.
    ok(await core.call('workspace.update', { workspaceId, name: 'Renamed' }, owner.session));
    core = await restart(core);
    expect((await channelOf(core, member, id))?.problem).toBe(REFUSED);
    expect(ok(await core.call('workspace.read', { workspaceId }, member.session))).toMatchObject({
      ...{ name: 'Renamed', channels: 'off' },
    });

    expect(await refuseChannels(core, 'on')).not.toHaveProperty('channels');
    expect((await channelOf(core, member, id))?.problem).toBeNull();
  });

  it('keeps a refusal that could not be stored, also through a restore, and other Workspaces work', async () => {
    const core = await start();
    const { owner, member, administrator, workspaceId } = team;
    const own = await connect(core, member, { kind: 'user', id: member.userId });
    const id = await openChannel(core, member, own, { kind: 'inbox', workspaces: [workspaceId] });
    const { id: elsewhere } = ok(
      await core.call('workspace.create', { name: 'Elsewhere' }, member.session)
    );
    const second = { kind: 'inbox', workspaces: [elsewhere] };
    const other = ok(
      await core.call('channel.open', { connection: own.id, inside: second }, member.session)
    ).channel.id;
    const backupId = allocateEntityId('wsbak');
    const backup = { workspaceId, backupId };
    await dailyBackupIsMade(core, team);
    ok(
      await core.call(
        'workspace.backup-capture',
        { ...backup, purpose: 'backup' },
        administrator.session
      )
    );
    const summaries = async (): Promise<string[]> =>
      ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      ).auditEvents.map((event: { summary: string }) => event.summary);
    await failsToStore(core, 'off');
    const settings = join(core.dataRoot, 'workspaces', workspaceId, 'config', 'workspace.jsonc');
    expect(await readFile(settings, 'utf8')).not.toContain('channels');
    expect((await channelOf(core, member, id))?.problem).toBe(REFUSED);
    expect((await channelOf(core, member, other))?.problem).toBeNull();
    expect(await summaries()).toContain('Workspace update requested: refuse Channels.');
    expect((await summaries()).join()).not.toContain('Channels are refused');

    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    await restoreBackup(core, backupId, false);
    expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
      channels: 'off',
    });
    expect((await summaries()).join()).toContain('The backup allowed Channels.');

    // A permission that fails says only what was asked for, and changes nothing.
    await failsToStore(core, 'on');
    expect((await channelOf(core, member, id))?.problem).toBe(REFUSED);
    expect(await summaries()).toContain('Workspace update requested: allow Channels.');
    expect((await summaries()).join()).not.toContain('Channels are allowed');
    await refuseChannels(core, 'on');
    expect(await summaries()).toContain('Workspace settings synchronized. Channels are allowed.');
  });

  it.each(['active', 'archived'])(
    'holds a refusal that could not be stored over a reload and a new start with the Workspace %s, until a permission is stored',
    async (state) => {
      let core = await start();
      const { owner, member, administrator, workspaceId } = team;
      const own = await connect(core, member, { kind: 'user', id: member.userId });
      const inside = { kind: 'inbox', workspaces: [workspaceId] };
      const id = await openChannel(core, member, own, inside);
      const { id: elsewhere } = ok(
        await core.call('workspace.create', { name: 'Elsewhere' }, member.session)
      );
      const second = { kind: 'inbox', workspaces: [elsewhere] };
      const other = ok(
        await core.call('channel.open', { connection: own.id, inside: second }, member.session)
      ).channel.id;
      const isRefused = async (expected: boolean) => {
        const { items } = ok(await core.call('workspace.list', {}, owner.session));
        const shown = items.find(
          (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
        );
        const read = ok(await core.call('workspace.read', { workspaceId }, owner.session));
        const channels = expected ? 'off' : undefined;
        expect([shown.workspace.channels, read.channels]).toEqual([channels, channels]);
        expect((await channelOf(core, member, id))?.problem).toBe(expected ? REFUSED : null);
        expect((await channelOf(core, member, other))?.problem).toBeNull();
      };

      await failsToStore(core, 'off');
      ok(await core.call('runtime.reload', { dryRun: false, mode: 'safe' }, administrator.session));
      await isRefused(true);
      if (state === 'archived')
        ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      core = await restart(core);
      if (state === 'archived')
        ok(await core.call('workspace.unarchive', { workspaceId }, owner.session));
      await isRefused(true);
      const open = { connection: own.id, inside };
      expect(refused(await core.call('channel.open', open, member.session))).toEqual([
        400,
        REFUSED,
      ]);
      ok(await core.call('workspace.update', { workspaceId, name: 'Renamed' }, owner.session));
      await isRefused(true);

      await refuseChannels(core, 'on');
      await isRefused(false);
      core = await restart(core);
      await isRefused(false);
    },
    30_000
  );

  it.each([
    { later: 'nothing', kept: 'off' },
    { later: 'a stored permission', kept: undefined },
    // Nobody can tell any more whether a refusal was asked for.
    { later: 'only damage', kept: 'off' },
  ])(
    'keeps a refusal that could not be stored through a new start and a restore (followed by $later)',
    async ({ later, kept }) => {
      let core = await start();
      const { owner, administrator, workspaceId } = team;
      await dailyBackupIsMade(core, team);
      const backup = { workspaceId, backupId: allocateEntityId('wsbak') };
      ok(
        await core.call(
          'workspace.backup-capture',
          { ...backup, purpose: 'backup' },
          administrator.session
        )
      );
      await failsToStore(core, 'off');
      if (later === 'a stored permission') await refuseChannels(core, 'on');
      if (later === 'only damage') {
        ok(await core.call('workspace.archive', { workspaceId }, owner.session));
        core = await restart(core, () => damageRecords(core));
      } else {
        core = await restart(core);
        ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      }
      await restoreBackup(core, backup.backupId, later === 'only damage');
      const { channels } = ok(await core.call('workspace.read', { workspaceId }, owner.session));
      expect(channels).toBe(kept);
      const { auditEvents } = ok(
        await core.call('audit.workspace-list', { workspaceId, limit: 100 }, owner.session)
      );
      const named = auditEvents.some(({ summary }: { summary: string }) =>
        summary.startsWith('The backup allowed Channels.')
      );
      expect(named).toBe(kept === 'off');
    }
  );

  it('restores a removed member without reviving the key of the earlier stay (A-COM-40, A-POL-35)', async () => {
    const core = await start();
    const { owner, member, administrator, workspaceId } = team;
    await connect(core, owner, { kind: 'workspace', id: workspaceId });
    await dailyBackupIsMade(core, team);
    const backupId = allocateEntityId('wsbak');
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    const { items } = ok(await core.call('workspace.list', {}, administrator.session));
    const { registryRevision } = items.find(
      (item: { workspace: { id: string } }) => item.workspace.id === workspaceId
    );
    ok(
      await core.call(
        'workspace.ownership-transfer',
        {
          workspaceId,
          targetUserId: member.userId,
          expectedRegistryRevision: registryRevision,
        },
        owner.session
      )
    );
    await removeMember(core, workspaceId, member, owner);
    expect((await list(core, member)).connections).toMatchObject([{ problem: NEEDS_KEY }]);
    ok(await core.call('workspace.archive', { workspaceId }, member.session));
    await restoreBackup(core, backupId, false);
    expect(ok(await core.call('workspace.read', { workspaceId }, owner.session)).ownerUserId).toBe(
      member.userId
    );
    expect((await list(core, member)).connections).toMatchObject([{ problem: NEEDS_KEY }]);
  });

  it.each([false, true])(
    'refuses them also after the restore of a backup that allowed them, and keeps only a proved key holder (damaged database: %s)',
    async (isDamaged) => {
      let core = await start();
      const { owner, administrator, workspaceId } = team;
      await connect(core, owner, { kind: 'workspace', id: workspaceId });
      await dailyBackupIsMade(core, team);
      const backupId = allocateEntityId('wsbak');
      ok(
        await core.call(
          'workspace.backup-capture',
          { workspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      );
      ok(await core.call('workspace.update', { workspaceId, channels: 'off' }, owner.session));
      ok(await core.call('workspace.archive', { workspaceId }, owner.session));
      if (isDamaged) {
        // The records are lost, and only the settings file still says that Channels are refused.
        core = await restart(core, () => damageRecords(core));
      }
      await restoreBackup(core, backupId, isDamaged);
      expect(ok(await core.call('workspace.read', { workspaceId }, owner.session))).toMatchObject({
        channels: 'off',
      });
      // The copy names the same stay of the member who got the key. Damaged records name none.
      expect((await list(core, owner)).connections).toMatchObject([
        { problem: isDamaged ? NEEDS_KEY : null },
      ]);
    }
  );
});
