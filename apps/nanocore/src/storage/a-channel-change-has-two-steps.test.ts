import type { Channel, Connection, Manage, ManagementCalls } from '@openkit/channels';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createChannelManagementModule } from '../composition/channel-management.js';
import type { CoreServices } from '../composition/core-module.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';

/** What the extension answers between the two steps of a change. The public path cannot arrange it. */
const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';
const SECRET_PLACE = 'the-outside-place';
const as: OperationInvocationContext = {
  kind: 'public',
  actor: { kind: 'session', userId: MEMBER },
};

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([OWNER, MEMBER]);
  const user = fixture.core.prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)');
  for (const id of [OWNER, MEMBER]) user.run(id, 'Person', `${id}@example.test`);
});
afterEach(() => fixture.close());

function setup() {
  const connection: Connection = {
    ...{ id: 'connection', name: 'Bridge', program: 'own', settings: {}, by: MEMBER },
    ...{ owner: { kind: 'user', id: MEMBER }, account: 'account', enabled: true, held: null },
  };
  let channel: Channel = {
    ...{ id: 'channel', binding: 'first', owner: MEMBER, connection: connection.id },
    outside: { place: SECRET_PLACE, sender: SECRET_PLACE },
    inside: { kind: 'inbox', workspaces: [fixture.workspaceId] },
    ...{ state: 'open', since: TIME },
  };
  const commit = vi.fn(async ({ next }: ManagementCalls['commit']['input']) => {
    channel = next;
    return true as ManagementCalls['commit']['output'];
  });
  const answers: { [K in keyof ManagementCalls]?: (input: never) => unknown } = {
    configuration: () => ({ connections: [connection], channels: [channel] }),
    list: ({ status }: ManagementCalls['list']['input']) => {
      const { id, connection, inside, outside, state, since } = channel;
      const { expiresAt, problem } = status[id]!;
      return {
        channels: [{ id, connection, inside, outside, state, since, expiresAt, problem }],
        connections: [],
        connectionOwners: [],
      };
    },
    prepare: ({ change }: ManagementCalls['prepare']['input']) => ({
      current: channel,
      next: change.kind === 'inside' ? { ...channel, binding: crypto.randomUUID() } : channel,
      connection,
    }),
    commit,
  };
  const manage = vi.fn(async (op: keyof ManagementCalls, input: never) => answers[op]!(input));
  const admission = {
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never,
      refusesChannels: () => false,
    },
    readers: {},
  };
  const module = createChannelManagementModule(
    { ...admission, admission } as unknown as CoreServices,
    manage as unknown as Manage
  );
  const invoke = createOperationEngine(module.operations!, admission);
  const inside = channel.inside;
  return {
    ...{ manage, commit, module },
    list: async () => (await invoke('channel.list', {}, as)).channels[0]!,
    renew: () => invoke('channel.update', { id: 'channel', change: { kind: 'renew' } }, as),
    move: () => invoke('channel.update', { id: 'channel', change: { kind: 'inside', inside } }, as),
  };
}
const tokens = () =>
  fixture.core.prepare('SELECT status FROM openkit_access_tokens ORDER BY rowid').pluck().all();

it('shows at once that a change was not finished if the record changed after the new Token', async () => {
  const { list, renew, move, commit } = setup();
  await renew();
  expect(await list()).toMatchObject({ state: 'open', problem: null });
  commit.mockResolvedValueOnce({ refused: 'changed' });
  await expect(move()).rejects.toMatchObject({ code: 'channel_changed', status: 409 });
  expect(tokens()).toEqual(['revoked', 'revoked']);
  expect(await list()).toMatchObject({
    ...{ state: 'paused', expiresAt: null },
    problem: 'The last change was not finished. Resume the Channel, or make the change again.',
  });
  await renew();
  expect(await list()).toMatchObject({ state: 'open', problem: null });
});

it('a damaged Token stops only its Channel, and a renewal ends it', async () => {
  const { list, renew } = setup();
  await renew();
  fixture.core.prepare("UPDATE openkit_access_tokens SET workspace_ids_json = 'damaged'").run();
  expect(await list()).toMatchObject({ state: 'paused', expiresAt: null });
  await renew();
  expect(tokens()).toEqual(['revoked', 'active']);
  expect(await list()).toMatchObject({ state: 'open', problem: null });
});

it('gives no Token to a person who left while the extension prepared the change', async () => {
  const { renew, manage, commit } = setup();
  const answer = manage.getMockImplementation()!;
  manage.mockImplementation(async (op, input) => {
    if (op === 'prepare')
      fixture.workspace
        .prepare(
          "UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE user_id = ?"
        )
        .run(TIME, MEMBER);
    return answer(op, input);
  });
  await expect(renew()).rejects.toMatchObject({ status: 403 });
  expect(tokens()).toEqual([]);
  expect(commit).not.toHaveBeenCalled();
});

it('makes no change before Core has compared the Tokens with the records', async () => {
  const { renew, list, manage, commit, module } = setup();
  await renew();
  const cause = `cannot read ${SECRET_PLACE}`;
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    manage.mockRejectedValueOnce(new Error(cause)).mockRejectedValueOnce(new Error(cause));
    await module.recover!();
    commit.mockClear();
    const refusal = await renew().catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'channels_unavailable', status: 503 });
    expect(String(refusal)).not.toContain(SECRET_PLACE);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET_PLACE);
  } finally {
    log.mockRestore();
  }
  expect(commit).not.toHaveBeenCalled();
  expect(tokens()).toEqual(['active']);
  expect(await list()).toMatchObject({ state: 'open', problem: null });
});
