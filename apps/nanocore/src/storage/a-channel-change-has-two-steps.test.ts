import type {
  ProgramChannel as Channel,
  Connection,
  Manage,
  ManagementCalls,
} from '@openkit/channels';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCredentialOperationImplementations } from '../auth/credential-operations.js';
import * as identityStorage from '../auth/identity-storage.js';
import { createChannelManagementModule } from '../composition/channel-management.js';
import type { CoreServices } from '../composition/core-module.js';
import type { OperationInvocationContext } from '../operation-contract.js';
import { createOperationEngine } from '../operation-invocation.js';
import { compileServerPolicy } from '../policy/admitted-document.js';
import { readActiveServerPolicyOffMain } from '../policy/policy-storage.js';
import { admitPolicy, restrictionOf } from '../test-support/conversation-policy.js';
import { ensurePersonalWorkspace } from '../workspace/workspace-provisioning.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { seedRestoreActor } from './test-support/workspace-restore-actor.js';

/** What the extension answers between the two steps of a change. The public path cannot arrange it. */
const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const TIME = '2026-12-22T00:00:00.000Z';
const SECRET_PLACE = 'the-outside-place';
const KEY = 'a'.repeat(32);
const id = '00000000-0000-4000-8000-000000000004';
const as: OperationInvocationContext = {
  kind: 'public',
  actor: { kind: 'session', userId: MEMBER },
};

let fixture: StorageFixture;
beforeEach(() => {
  fixture = createStorageFixture([OWNER, MEMBER]);
  const user = fixture.core.prepare('INSERT INTO users (id, display_name, email) VALUES (?, ?, ?)');
  for (const id of [OWNER, MEMBER]) user.run(id, 'Person', `${id}@example.test`);
  initializeFixturePolicy(fixture);
});
afterEach(() => fixture.close());

function setup(shared: Partial<Connection> = {}) {
  const connection: Connection = {
    ...{ id, name: 'Bridge', program: 'own', settings: {}, by: MEMBER },
    ...{ owner: { kind: 'user', id: MEMBER }, account: 'account', enabled: true, held: null },
    ...shared,
  };
  let channel: Channel = {
    ...{ id: 'channel', binding: 'first', owner: MEMBER },
    ends: [
      {
        kind: 'program',
        connection: connection.id,
        outside: { place: SECRET_PLACE, sender: SECRET_PLACE },
      },
      { kind: 'inbox', workspaces: [fixture.workspaceId] },
    ],
    ...{ state: 'open', since: TIME },
  };
  const commit = vi.fn(async ({ next }: ManagementCalls['commit']['input']) => {
    channel = next;
    return true as ManagementCalls['commit']['output'];
  });
  const answers: { [K in keyof ManagementCalls]?: (input: never) => unknown } = {
    configuration: () => ({ connections: [{ ...connection, keyId: KEY }], channels: [channel] }),
    list: () => {
      const {
        id,
        ends: [{ connection: on, outside }, inside],
        state,
        since,
      } = channel;
      const { settings: _, by: _by, held: problem, ...shown } = connection;
      return {
        channels: [{ id, connection: on, inside, outside, state, since, expiresAt: null }],
        connections: [
          { ...shown, keyId: KEY, ready: true, input: true, problem, lastRequestAt: TIME },
        ],
      };
    },
    'connection-stop': () => true,
    'connection-go': () => true,
    'connection-key': () => ({ key: 'new-key' }),
    'connection-key-end': () => true,
    'connection-account': () => true,
    'connection-settings': () => true,
    'connection-retry': () => true,
    'connection-remove': () => true,
    'message-retained': () => [],
    prepare: ({ change }: ManagementCalls['prepare']['input']) => ({
      current: channel,
      next: change.kind === 'inside' ? { ...channel, binding: crypto.randomUUID() } : channel,
      connection,
    }),
    commit,
  };
  const manage = vi.fn(async (op: keyof ManagementCalls, input: never) => answers[op]!(input));
  let compiledServerPolicy = compileServerPolicy(null);
  const admission = {
    dataRoot: fixture.dataRoot,
    runtimeConfig: {
      current: () => ({ openKitConfig: {}, workspaceConfigs: [], compiledServerPolicy }) as never,
      refusesChannels: () => false,
    },
    readers: {},
  };
  const module = createChannelManagementModule(
    { ...admission, admission } as unknown as CoreServices,
    manage as unknown as Manage
  );
  const invoke = createOperationEngine(
    {
      ...module.operations!,
      ...createCredentialOperationImplementations({
        ...{ coreDb: { dataRoot: fixture.dataRoot }, mode: 'server' },
        extensionKeys: module.keys,
      }),
    },
    admission
  );
  const inside = channel.ends[1];
  /** Lets something happen while the extension carries out one call, before its answer. */
  function during(moment: keyof ManagementCalls, act: () => unknown) {
    const answer = manage.getMockImplementation()!;
    manage.mockImplementation(async (op, input) => {
      if (op === moment) await act();
      return answer(op, input);
    });
  }
  /** An administrator takes the right to configure from the member, who stays in the Workspace. */
  async function withdraw() {
    const { dataRoot } = fixture;
    seedRestoreActor(dataRoot, { kind: 'user', userId: OWNER, isDeploymentAdministrator: true });
    await ensurePersonalWorkspace(dataRoot, OWNER);
    const initial = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    const rule = restrictionOf(MEMBER, ['workspace.configure']);
    const document = await admitPolicy(dataRoot, OWNER, [rule]);
    const active = await readActiveServerPolicyOffMain(dataRoot, CORE_CALLER);
    expect(active.headRevisionId).not.toBe(initial.headRevisionId);
    expect(active.document).toEqual(document);
    compiledServerPolicy = compileServerPolicy(document);
  }
  return {
    ...{ manage, commit, module, invoke, during, withdraw },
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
  expect(
    fixture.core
      .prepare(
        `DELETE FROM token_workspaces WHERE workspace_id = ? AND token_id IN (
           SELECT token_id FROM openkit_access_tokens
           WHERE owner_user_id = ? AND scope = 'workspace-readonly' AND status = 'active'
         )`
      )
      .run(fixture.workspaceId, MEMBER).changes
  ).toBe(1);
  expect(await list()).toMatchObject({ state: 'paused', expiresAt: null });
  await renew();
  expect(tokens()).toEqual(['revoked', 'active']);
  expect(await list()).toMatchObject({ state: 'open', problem: null });
});

it('gives no Token to a person who left while the extension prepared the change', async () => {
  const { renew, during, commit } = setup();
  during('prepare', () =>
    fixture.workspace
      .prepare("UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE user_id = ?")
      .run(TIME, MEMBER)
  );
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

const key = { kind: 'extension-key', id: `${id}.${KEY}` } as const;
const shared = () => ({ owner: { kind: 'workspace' as const, id: fixture.workspaceId } });
const settings = { kind: 'settings', name: 'Bridge', settings: {}, enabled: false } as const;

it.each([
  ['connection-key', 'channel.connection-update', { id, change: { kind: 'key' } }, null],
  ['connection-account', 'channel.connection-update', { id, change: { kind: 'account' } }, null],
  ['connection-key-end', 'credential.revoke', key, null],
  ['connection-settings', 'channel.connection-update', { id, change: settings }, null],
  ['connection-retry', 'channel.connection-retry', { id }, 'It stopped.'],
  ['connection-remove', 'channel.connection-remove', { id }, null],
] as const)(
  'does not carry out %s for a member who lost the right while its program stopped',
  async (stored, operation, input, held) => {
    const { manage, invoke, during, withdraw } = setup({ ...shared(), held });
    during('connection-stop', withdraw);
    await expect(invoke(operation, input as never, as)).rejects.toMatchObject({ status: 403 });
    const calls = manage.mock.calls.map(([op]) => op);
    expect(calls).toContain('connection-stop');
    expect(calls).not.toContain(stored);
    // The program goes on with the connection as it was.
    expect(calls.at(-1)).toBe('connection-go');
  }
);

it('hides a key whose manager loses the right while the list still reads other credentials', async () => {
  const { invoke, withdraw } = setup(shared());
  const keys = async () => {
    const { items, extensionKeysUnavailable } = await invoke('credential.list', {}, as);
    expect(extensionKeysUnavailable).toBeUndefined();
    return items.map((item) => item.id);
  };
  expect(await keys()).toEqual([key.id]);
  const read = identityStorage.readCredentialSnapshotOffMain;
  const later = vi.spyOn(identityStorage, 'readCredentialSnapshotOffMain');
  later.mockImplementation(async (...input) => {
    const snapshot = await read(...input);
    await withdraw();
    return snapshot;
  });
  try {
    expect(await keys()).toEqual([]);
  } finally {
    later.mockRestore();
  }
});

const ends = () =>
  fixture.core
    .prepare(
      `SELECT outcome, summary FROM audit_events
       WHERE action = 'auth.program-key.revoke' AND resource = ? AND actor_json LIKE ?
       ORDER BY rowid`
    )
    .all(`program-key:${key.id}`, `%${MEMBER}%`);
const asked = { outcome: 'unknown', summary: expect.stringContaining('no answer yet') };

it.each([
  ['credential.revoke', key, 'by request'],
  ['channel.connection-update', { id, change: { kind: 'key' } }, 'because a new key replaced it'],
  ['channel.connection-remove', { id }, 'with its connection'],
] as const)(
  '%s records who ended a key, and never an end that it does not know (A-EVD-1)',
  async (operation, input, why) => {
    const { invoke, during } = setup();
    await invoke(operation, input as never, as);
    const ended = { outcome: 'succeeded', summary: `Program key ${key.id} ended ${why}.` };
    expect(ends()).toEqual([asked, ended]);

    during('connection-stop', () => {
      throw new Error('No answer');
    });
    await expect(invoke(operation, input as never, as)).rejects.toMatchObject({ status: 503 });
    expect(ends()).toEqual([asked, ended, asked]);
  }
);

it('records that a key was not ended for a member who lost the right', async () => {
  const { invoke, during, withdraw } = setup(shared());
  during('connection-stop', withdraw);
  await expect(invoke('credential.revoke', key, as)).rejects.toMatchObject({ status: 403 });
  const kept = { outcome: 'failed', summary: `Program key ${key.id} was not ended.` };
  expect(ends()).toEqual([asked, kept]);
});

it('gives the new key to a member who still has the right after a change of the owner', async () => {
  const { manage, invoke, during } = setup(shared());
  fixture.core.prepare('UPDATE workspace_registry SET owner_user_id = ?').run(MEMBER);
  during('connection-stop', () =>
    fixture.core.prepare('UPDATE workspace_registry SET owner_user_id = ?').run(OWNER)
  );
  const input = { id, change: { kind: 'key' } } as const;
  expect(await invoke('channel.connection-update', input, as)).toMatchObject({
    ...{ key: 'new-key', connection: { canManage: true } },
  });
  const calls = manage.mock.calls.map(([op]) => op);
  expect(calls.indexOf('connection-go')).toBeGreaterThan(calls.indexOf('connection-key'));
});

it('makes no key for a member whose stay in the Workspace cannot be proved', async () => {
  const { manage, invoke } = setup(shared());
  const { owner } = shared();
  const owners = async () => (await invoke('channel.list', {}, as)).connectionOwners;
  expect(await owners()).toContainEqual(owner);
  fixture.workspace.prepare("UPDATE workspace_members SET membership_id = ''").run();
  // The list offers only the owners for which Add gives a key.
  expect(await owners()).toEqual([{ kind: 'user', id: MEMBER }]);
  const added = { name: 'Bridge', owner, program: 'own', settings: {} };
  for (const refused of [
    invoke('channel.connection-update', { id, change: { kind: 'key' } }, as),
    invoke('channel.connection-add', added, as),
  ])
    await expect(refused).rejects.toMatchObject({ status: 400, message: /made no key/u });
  const changes = () =>
    manage.mock.calls.map(([op]) => op).filter((op) => op.startsWith('connection-'));
  expect(changes()).toEqual([]);
  // This member can still turn the connection off, so they can also end its key.
  await invoke('credential.revoke', key, as);
  expect(changes()).toEqual(['connection-stop', 'connection-key-end', 'connection-go']);
});

it('never shows the new end of a Channel with the Token of the earlier end', async () => {
  const { list, renew, move, during } = setup();
  await renew();
  const expired = '2024-01-01T00:00:00.000Z';
  fixture.core.prepare('UPDATE openkit_access_tokens SET expires_at = ?').run(expired);
  expect(await list()).toMatchObject({ state: 'paused', expiresAt: expired });
  // The list has read the Token of the earlier end when the change comes.
  let isMoved = false;
  during('list', async () => {
    if (isMoved) return;
    isMoved = true;
    await move();
  });
  const seen = await list();
  expect(isMoved).toBe(true);
  expect(seen).toMatchObject({ state: 'open', problem: null });
  expect(seen).toEqual(await list());
});

it('answers a list with the rights that hold after everything was read', async () => {
  const { invoke, during, withdraw } = setup(shared());
  const { workspaceId } = fixture;
  const before = await invoke('channel.list', {}, as);
  expect(before.connections).toMatchObject([{ canManage: true, account: 'account' }]);
  expect(before.connectionOwners).toContainEqual({ kind: 'workspace', id: workspaceId });
  let withdrew = false;
  during('list', async () => {
    if (withdrew) return;
    withdrew = true;
    await withdraw();
  });
  const after = await invoke('channel.list', {}, as);
  expect(withdrew).toBe(true);
  const active = await readActiveServerPolicyOffMain(fixture.dataRoot, CORE_CALLER);
  expect(active.headRevisionId).not.toBeNull();
  expect(active.document?.statements).toMatchObject([
    restrictionOf(MEMBER, ['workspace.configure']),
  ]);
  expect(after.connections).toMatchObject([
    { canManage: false, account: null, problem: null, lastRequestAt: null },
  ]);
  expect(after.connectionOwners).toEqual([{ kind: 'user', id: MEMBER }]);
});
