// openkit-test-platform: posix
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { issueToken } from '../test-support/outside-agent.js';
import { startProgram } from '../test-support/outside-program.js';

type Listed = OperationOutput<'credential.list'>;
type Key = Extract<Listed['items'][number], { kind: 'extension-key' }>;

let team: Awaited<ReturnType<typeof seedTeam>>;
beforeAll(async () => {
  team = await seedTeam();
}, 60_000);
afterAll(disposeCores);

const start = async () => startCore({ dataRoot: await copyRoot(team.dataRoot), mode: 'server' });
const credentials = async (core: Core, { session }: Person): Promise<Listed> =>
  ok(await core.call('credential.list', {}, session));
const keysOf = async (core: Core, person: Person) =>
  (await credentials(core, person)).items.filter(
    (item): item is Key => item.kind === 'extension-key'
  );
const keyOf = async (core: Core, person: Person, connection: string) =>
  (await keysOf(core, person)).find(({ id }) => id.startsWith(`${connection}.`))!.id;
const end = (core: Core, { session }: Person, id: string) =>
  core.call('credential.revoke', { kind: 'extension-key', id }, session);
const add = async (core: Core, { session }: Person, owner: object) => {
  const input = { name: 'Bridge', owner, program: 'own', settings: {} };
  const { connection, key } = ok(await core.call('channel.connection-add', input, session));
  return { id: connection.id as string, key: key as string };
};
const connectionOf = async (core: Core, { session }: Person, id: string) =>
  ok(await core.call('channel.list', {}, session)).connections.find(
    (connection: { id: string }) => connection.id === id
  );

it('ends there at once and stays ended after a restart, and a new key starts the program again (A-IDN-7)', async () => {
  let core = await start();
  const { member } = team;
  const { id, key } = await add(core, member, { kind: 'user', id: member.userId });
  const ended = await keyOf(core, member, id);
  expect(await keysOf(core, member)).toEqual([
    { kind: 'extension-key', id: ended, name: 'Bridge', lastUsedAt: null },
  ]);
  // The name of a key opens nothing.
  const authorization = `Bearer ${ended.split('.')[1]}`;
  const named = await core.send('/api/channels/program', {
    headers: { authorization },
    body: '{}',
  });
  expect(named.status).toBe(401);
  const program = await startProgram(core, key);
  expect(await keysOf(core, member)).toMatchObject([{ id: ended, lastUsedAt: expect.any(String) }]);

  expect(ok(await end(core, member, ended))).toEqual({ status: 'revoked' });
  const refused = async () => (await program.ask('next', { after: 0, outcome: null })).status;
  expect(await refused()).toBe(401);
  expect(await keysOf(core, member)).toEqual([]);
  expect(await connectionOf(core, member, id)).toMatchObject({
    ...{ enabled: true, ready: false },
    problem: 'The key of this connection was ended. The connection waits for a new key.',
  });
  // An answer can be lost, so a repeat succeeds.
  ok(await end(core, member, ended));

  await core.stop();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  await expect(startProgram(core, key)).rejects.toThrow('401');
  const audit = await core.call('audit.server-list', { limit: 100 }, team.administrator.session);
  const acts: { resource: string; outcome: string; actor: { id: string } }[] =
    ok(audit).auditEvents;
  const ends = acts.filter(({ resource }) => resource === `program-key:${ended}`);
  expect(ends.map(({ outcome }) => outcome).sort()).toEqual(['succeeded', 'unknown']);
  expect(ends.map(({ actor }) => actor.id)).toEqual([member.userId, member.userId]);

  const renewed = ok(
    await core.call('channel.connection-update', { id, change: { kind: 'key' } }, member.session)
  );
  const next = await startProgram(core, renewed.key, { replaces: program.session });
  // The same request again names the earlier key, so the program with the new key goes on.
  ok(await end(core, member, ended));
  await next.ready();
  expect(await keyOf(core, member, id)).not.toBe(ended);
  expect(await connectionOf(core, member, id)).toMatchObject({ ready: true, problem: null });
});

it('keeps a replacement poll through an old end and wakes it when its own key ends (A-IDN-7)', async () => {
  const core = await start();
  const { member } = team;
  const { id } = await add(core, member, { kind: 'user', id: member.userId });
  const old = await keyOf(core, member, id);
  const renewed = ok(
    await core.call('channel.connection-update', { id, change: { kind: 'key' } }, member.session)
  );
  const current = await keyOf(core, member, id);
  expect(current === old).toBe(false);
  const program = await startProgram(core, renewed.key, { input: false });
  const lastRequest = async () => (await connectionOf(core, member, id)).lastRequestAt;

  const initialized = await lastRequest();
  const waiting = program.next();
  await expect.poll(lastRequest).not.toBe(initialized);
  ok(await end(core, member, old));
  // Only the original poll can receive this offer. An empty answer would also lose it.
  ok(
    await core.call(
      'channel.open',
      {
        connection: id,
        inside: { kind: 'inbox', workspaces: null },
        place: 'destination',
      },
      member.session
    )
  );
  expect((await waiting)?.number).toBe(1);

  const first = await lastRequest();
  const report = { after: 1, outcome: { result: 'sent', text: null } } as const;
  let settled = false;
  const next = program.ask('next', report).finally(() => {
    settled = true;
  });
  await expect.poll(lastRequest).not.toBe(first);
  ok(await end(core, member, old));
  expect(settled).toBe(false);
  const started = performance.now();
  ok(await end(core, member, current));
  const reply = await next;
  expect(performance.now() - started).toBeLessThan(5000);
  expect(reply.status).toBe(200);
  expect(
    reply.answer &&
      'result' in reply.answer &&
      'send' in reply.answer.result &&
      reply.answer.result.send === null
  ).toBe(true);
  expect((await program.ask('next', report)).status).toBe(401);
});

it('is shown to nobody who cannot manage its connection, and they cannot end it', async () => {
  const core = await start();
  const { member, owner, administrator } = team;
  const own = await add(core, member, { kind: 'user', id: member.userId });
  const shared = await add(core, administrator, { kind: 'server' });
  const ids = async (person: Person) => (await keysOf(core, person)).map(({ id }) => id);
  const ownKey = await keyOf(core, member, own.id);
  const sharedKey = await keyOf(core, administrator, shared.id);
  expect(await ids(member)).toEqual([ownKey]);
  expect(await ids(owner)).toEqual([]);
  expect(await ids(administrator)).toEqual([sharedKey]);

  expect((await end(core, owner, ownKey)).status).toBe(404);
  expect((await end(core, administrator, ownKey)).status).toBe(404);
  // A member can use the connection of the Server, but not change it.
  expect(await connectionOf(core, member, shared.id)).toMatchObject({ canManage: false });
  expect((await end(core, member, sharedKey)).status).toBe(403);
  const program = await startProgram(core, own.key);
  // Only the complete name of one key is a request to end it.
  for (const part of [own.id, `${own.id}.`, `${ownKey}.more`, ownKey.slice(0, -1)])
    expect((await end(core, member, part)).status, part).toBe(400);
  await program.ready();
  await startProgram(core, shared.key);
});

it('is ended only by a signed-in person, while the Token of an administrator can remove the connection', async () => {
  const core = await start();
  const { administrator } = team;
  const { id, key } = await add(core, administrator, { kind: 'server' });
  const callerOf = async (scope: 'user' | 'server-admin') => {
    const { token } = await issueToken(core, administrator, administrator, { scope });
    return { ...administrator, session: { authorization: `Bearer ${token}` } };
  };
  const remove = ({ session }: Person) => core.call('channel.connection-remove', { id }, session);

  const keyId = await keyOf(core, administrator, id);
  const agent = await callerOf('user');
  expect((await core.call('credential.list', {}, agent.session)).status).toBe(403);
  expect((await end(core, agent, keyId)).status).toBe(403);
  expect((await remove(agent)).status).toBe(403);

  const caller = await callerOf('server-admin');
  expect((await keysOf(core, caller)).map((item) => item.id)).toEqual([keyId]);
  expect((await end(core, caller, keyId)).status).toBe(403);
  const program = await startProgram(core, key);
  ok(await remove(caller));
  expect((await program.ask('next', { after: 0, outcome: null })).status).toBe(401);
});

it('leaves every other credential listed and revocable while the extension is down (A-IDN-12)', async () => {
  let core = await start();
  const { member } = team;
  const { id } = await add(core, member, { kind: 'user', id: member.userId });
  const { items: expected } = await credentials(core, member);
  const keyId = await keyOf(core, member, id);
  const path = join(core.dataRoot, 'server', 'extensions', 'channels', 'channels.json');
  const good = await readFile(path, 'utf8');
  await core.stop();
  await writeFile(path, good.slice(0, -20));
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });

  const listed = await credentials(core, member);
  expect(listed.extensionKeysUnavailable).toBe(true);
  const others = (items: Listed['items']) =>
    items.filter(({ kind }) => kind !== 'extension-key').map((item) => item.id);
  expect(others(listed.items)).toEqual(others(expected));
  expect(await end(core, member, keyId)).toMatchObject({
    status: 503,
    body: { code: 'extension_key_end_unconfirmed' },
  });
  const session = listed.items.find((item) => item.kind === 'auth-session')!;
  const selector = { kind: session.kind, id: session.id };
  ok(await core.call('credential.revoke', selector, member.session));
  expect((await core.call('credential.list', {}, member.session)).status).toBe(401);
});
