import { MessageChannel } from 'node:worker_threads';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  type StorageReadContext,
} from './core-write-operation-table.js';
import { type StorageWorkerReply, wireStorageWorker } from './storage-worker.js';
import { workspaceTarget } from './workspace-target.js';

const probe = {
  families: ['workspace'] as const,
  validateInput: (payload: unknown) => payload as { readonly workspaceId: string },
  bindSubject: ({ workspaceId }: { readonly workspaceId: string }) => `workspace:${workspaceId}`,
  authorize: () => ({ allowed: true as const, grant: null }),
  validateOutput: (value: unknown) => value,
};
const registry = createStorageOperationRegistry([
  defineOwnerStorageOperations('Execution', {
    state: {
      ...probe,
      kind: 'write',
      op: 'probe.state',
      readsCore: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ coreTx }) => coreTx!.get<{ status: string }>('SELECT status FROM users')?.status,
    },
    change: {
      ...probe,
      kind: 'write',
      op: 'probe.change',
      readsCore: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ coreTx }) => coreTx!.get(`UPDATE users SET status = 'active' RETURNING 1`),
    },
    ignores: {
      ...probe,
      kind: 'write',
      op: 'probe.ignores',
      readsCore: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx, coreTx }, { workspaceId }) => {
        tx.run('UPDATE control_workspaces SET revision = revision + 1 WHERE id = ?', workspaceId);
        try {
          coreTx!.get('SELECT no_such_column FROM users');
        } catch {
          // An operation that goes on without its deciding fact.
        }
      },
    },
    without: {
      ...probe,
      kind: 'read',
      op: 'probe.without',
      handler: ({ coreTx }: StorageReadContext) => (coreTx ? 'Core' : 'nothing'),
    },
  }),
]);

let fixture: StorageFixture;
let channel: MessageChannel;
beforeEach(() => {
  fixture = createStorageFixture(['usr_00000000-0000-7000-8000-000000000001']);
  channel = new MessageChannel();
  wireStorageWorker(channel.port2, registry, { dataRoot: fixture.dataRoot });
});
afterEach(async () => {
  channel.port1.close();
  await new Promise((resolve) => channel.port2.once('close', resolve));
  await fixture.close();
});

async function run(op: 'state' | 'change' | 'ignores' | 'without'): Promise<unknown> {
  const { dataRoot, workspaceId } = fixture;
  const target = await workspaceTarget(dataRoot, workspaceId);
  const reply = await new Promise<StorageWorkerReply>((resolve) => {
    channel.port1.once('message', resolve);
    channel.port1.postMessage({
      id: 1,
      kind: op === 'without' ? 'read' : 'write',
      ...target,
      op: `probe.${op}`,
      payload: { workspaceId },
    });
  });
  return reply.ok ? reply.value : { refused: true };
}

it('shows Core as it is now to a Workspace write that declares it, and lets it change nothing', async () => {
  fixture.core
    .prepare(`INSERT INTO users (id, display_name, email) VALUES (?, 'Ada', 'ada@example.com')`)
    .run(fixture.memberIds[0]);
  expect(await run('state')).toBe('active');
  fixture.core.prepare(`UPDATE users SET status = 'disabled'`).run();
  expect(await run('state')).toBe('disabled');
  expect(await run('change')).toEqual({ refused: true });
  expect(await run('state')).toBe('disabled');
  expect(await run('without')).toBe('nothing');
});

it('commits nothing when the deciding read failed, also when the operation goes on', async () => {
  const revision = () =>
    fixture.workspace.prepare('SELECT revision FROM control_workspaces').pluck().get();
  const before = revision();
  expect(before).toBeGreaterThan(0);
  expect(await run('ignores')).toEqual({ refused: true });
  expect(revision()).toBe(before);
});

it('refuses the declaration for any other database', () => {
  expect(() =>
    defineOwnerStorageOperations('LightApps', {
      app: {
        ...probe,
        kind: 'read',
        op: 'probe.app',
        families: ['app'],
        readsCore: true,
        handler: () => null,
      },
    })
  ).toThrow('Only a Workspace operation reads Core');
});
