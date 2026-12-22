import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  type StorageReadContext,
} from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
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
    grant: {
      ...probe,
      kind: 'write',
      op: 'probe.grant',
      families: ['core'],
      bindSubject: () => 'core',
      readsOwnerOf: ({ workspaceId }) => ({ scope: 'workspace', workspaceId }),
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx, ownerTx }): unknown => {
        const stored = ownerTx?.get<{ revision: number }>(
          'SELECT revision FROM control_workspaces'
        );
        if (!stored) return 'no active Workspace';
        tx.run('UPDATE users SET display_name = ?', String(stored.revision));
        return stored.revision;
      },
    },
    hostFact: {
      ...probe,
      kind: 'read',
      op: 'probe.host-fact',
      families: ['core'],
      bindSubject: () => 'core',
      readsOwnerOf: () => ({ scope: 'nanohost' }),
      handler: ({ ownerTx }: StorageReadContext) =>
        ownerTx?.get('SELECT count(*) AS targets FROM nanohost_runtime_targets') ?? 'no store',
    },
    hostReadsCore: {
      ...probe,
      kind: 'read',
      op: 'probe.host-reads-core',
      families: ['nanohost'],
      bindSubject: () => 'nanohost',
      readsCore: true,
      handler: ({ coreTx }: StorageReadContext) => coreTx!.get('SELECT count(*) AS n FROM users'),
    },
    ownerChange: {
      ...probe,
      kind: 'write',
      op: 'probe.owner-change',
      families: ['core'],
      bindSubject: () => 'core',
      readsOwnerOf: ({ workspaceId }) => ({ scope: 'workspace', workspaceId }),
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ ownerTx }) =>
        ownerTx!.get('UPDATE control_workspaces SET revision = revision + 1 RETURNING 1'),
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

type Probe =
  | 'state'
  | 'change'
  | 'ignores'
  | 'without'
  | 'grant'
  | 'owner-change'
  | 'host-fact'
  | 'host-reads-core';

const reads: readonly Probe[] = ['without', 'host-fact', 'host-reads-core'];

async function targetOf(op: Probe) {
  const { dataRoot, workspaceId } = fixture;
  if (op === 'host-reads-core')
    return { dbKey: 'nanohost', dbPath: nanoHostPath(), scope: 'nanohost' };
  return op === 'grant' || op === 'owner-change' || op === 'host-fact'
    ? { dbKey: 'core', dbPath: coreDbPath(dataRoot), scope: 'core' }
    : await workspaceTarget(dataRoot, workspaceId);
}

const nanoHostPath = () => serverStoragePath(fixture.dataRoot, 'nanohost');

async function run(op: Probe): Promise<unknown> {
  const { workspaceId } = fixture;
  const target = await targetOf(op);
  const reply = await new Promise<StorageWorkerReply>((resolve) => {
    channel.port1.once('message', resolve);
    channel.port1.postMessage({
      id: 1,
      kind: reads.includes(op) ? 'read' : 'write',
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

it('shows a Core write that names a Workspace what this Workspace stores now', async () => {
  const revision = () =>
    fixture.workspace.prepare('SELECT revision FROM control_workspaces').pluck().get();
  const before = revision();
  expect(await run('grant')).toBe(before);
  fixture.workspace.prepare('UPDATE control_workspaces SET revision = revision + 1').run();
  expect(await run('grant')).toBe(Number(before) + 1);
  expect(await run('owner-change')).toEqual({ refused: true });
  expect(revision()).toBe(Number(before) + 1);

  // A Workspace without an active database shows nothing, so the operation must refuse or say so.
  fixture.core.prepare(`UPDATE workspace_registry SET active_db_generation = NULL`).run();
  expect(await run('grant')).toBe('no active Workspace');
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
  ).toThrow('Only a Workspace or a NanoHost operation reads Core');
  expect(() =>
    defineOwnerStorageOperations('Execution', {
      workspace: {
        ...probe,
        kind: 'read',
        op: 'probe.workspace',
        readsOwnerOf: () => null,
        handler: () => null,
      },
    })
  ).toThrow('Only a Core operation reads a record owner');
});

it('lets Core and the NanoHost store decide from the facts of each other', async () => {
  expect(await run('host-fact')).toBe('no store');
  mkdirSync(dirname(nanoHostPath()), { recursive: true });
  const store = new Database(nanoHostPath());
  store.pragma('journal_mode = WAL');
  applyServerOwnerJournal(store, 'nanohost', () => new Database(':memory:'));
  store.close();
  expect(await run('host-fact')).toEqual({ targets: 0 });
  expect(await run('host-reads-core')).toEqual({ n: expect.any(Number) });
});

it('refuses, and reports no missing fact, when the NanoHost store was emptied', async () => {
  mkdirSync(dirname(nanoHostPath()), { recursive: true });
  writeFileSync(nanoHostPath(), '');
  expect(await run('host-fact')).toEqual({ refused: true });
});
