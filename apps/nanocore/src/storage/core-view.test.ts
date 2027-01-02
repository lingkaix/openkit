import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  ANSWERS_NO_RECORD,
  createStorageOperationRegistry,
  defineOwnerStorageOperations,
  type StorageReadContext,
} from './core-write-operation-table.js';
import { coreDbPath, serverStoragePath, userDbPath } from './fs-layout.js';
import { applyServerOwnerJournal } from './migrate.js';
import { StorageOperationRefusalError } from './storage-operation-refusal.js';
import { type StorageWorkerReply, wireStorageWorker } from './storage-worker.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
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
    requiredNanoHost: {
      ...probe,
      kind: 'write',
      op: 'probe.required-nanohost',
      readsCore: true,
      readsNanoHost: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx, coreTx, nanohostTx }, { workspaceId }) => {
        expect(coreTx).toBeDefined();
        expect(nanohostTx).toBeDefined();
        tx.run('UPDATE control_workspaces SET revision = revision + 1 WHERE id = ?', workspaceId);
        return 'committed';
      },
    },
    failingRequiredNanoHost: {
      ...probe,
      kind: 'write',
      op: 'probe.failing-required-nanohost',
      readsCore: true,
      readsNanoHost: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx }, { workspaceId }): string => {
        tx.run('UPDATE control_workspaces SET revision = revision + 1 WHERE id = ?', workspaceId);
        throw new StorageOperationRefusalError('invalid_request');
      },
    },
    coreReadOnly: {
      ...probe,
      kind: 'write',
      op: 'probe.core-view',
      readsCore: true,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx }, { workspaceId }) => {
        tx.run('UPDATE control_workspaces SET revision = revision + 1 WHERE id = ?', workspaceId);
        return 'committed-core';
      },
    },
    ownerView: {
      ...probe,
      kind: 'write',
      op: 'probe.owner-view',
      families: ['core'],
      bindSubject: () => 'core',
      readsOwnerOf: ({ workspaceId }) => ({ scope: 'workspace', workspaceId }),
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: ({ tx, ownerTx }) => {
        const rev = ownerTx?.get<{ revision: number }>(
          'SELECT revision FROM control_workspaces'
        )?.revision;
        tx.run(`UPDATE users SET display_name = ?`, `slow-${rev}`);
        return `committed-owner-${rev}`;
      },
    },
  }),
  defineOwnerStorageOperations('Vault', {
    claim: {
      kind: 'write',
      op: 'vault.claim',
      families: ['core', 'workspace', 'user'],
      readsCore: true,
      readsOwnerOf: (payload: {
        readonly userId: string;
        readonly workspaceId: string;
        readonly attemptMutate?: 'core' | 'owner';
      }) => ({ scope: 'workspace' as const, workspaceId: payload.workspaceId }),
      validateInput: (payload: unknown) =>
        payload as {
          readonly userId: string;
          readonly workspaceId: string;
          readonly attemptMutate?: 'core' | 'owner';
        },
      bindSubject: ({ userId }: { readonly userId: string }) => `user:${userId}`,
      authorize: () => ({ allowed: true as const, grant: null }),
      validateOutput: (value: unknown) => value,
      receipt: { mode: 'none' },
      answer: ANSWERS_NO_RECORD,
      handler: (
        { coreTx, ownerTx },
        payload: {
          readonly userId: string;
          readonly workspaceId: string;
          readonly attemptMutate?: 'core' | 'owner';
        }
      ) => {
        if (payload.attemptMutate === 'core') {
          return coreTx!.get(`UPDATE users SET status = 'disabled' RETURNING 1`);
        }
        if (payload.attemptMutate === 'owner') {
          return ownerTx!.get(`UPDATE control_workspaces SET revision = revision + 1 RETURNING 1`);
        }
        const userStatus = coreTx?.get<{ readonly status: string }>(
          'SELECT status FROM users WHERE id = ?',
          payload.userId
        )?.status;
        const workspaceRevision = ownerTx?.get<{ readonly revision: number }>(
          'SELECT revision FROM control_workspaces WHERE id = ?',
          payload.workspaceId
        )?.revision;
        return { userStatus, workspaceRevision };
      },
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
  | 'host-reads-core'
  | 'required-nanohost'
  | 'failing-required-nanohost'
  | 'core-view'
  | 'owner-view';

const reads: readonly Probe[] = ['without', 'host-fact', 'host-reads-core'];

async function targetOf(op: Probe) {
  const { dataRoot, workspaceId } = fixture;
  if (op === 'host-reads-core')
    return { dbKey: 'nanohost', dbPath: nanoHostPath(), scope: 'nanohost' };
  return op === 'grant' || op === 'owner-change' || op === 'host-fact' || op === 'owner-view'
    ? { dbKey: 'core', dbPath: coreDbPath(dataRoot), scope: 'core' }
    : await workspaceTarget(dataRoot, workspaceId);
}

const nanoHostPath = () => serverStoragePath(fixture.dataRoot, 'nanohost');

async function runReply(op: Probe): Promise<StorageWorkerReply> {
  const { workspaceId } = fixture;
  const target = await targetOf(op);
  return await new Promise<StorageWorkerReply>((resolve) => {
    channel.port1.once('message', resolve);
    channel.port1.postMessage({
      id: 1,
      kind: reads.includes(op) ? 'read' : 'write',
      ...target,
      op: `probe.${op}`,
      payload: { workspaceId },
    });
  });
}

async function run(op: Probe): Promise<unknown> {
  const reply = await runReply(op);
  return reply.ok ? reply.value : { refused: true };
}

it('shows Core as it is now to a Workspace write that declares it, and lets it change nothing', async () => {
  seedFixtureUsers(fixture);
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
    defineOwnerStorageOperations('Light Apps', {
      app: {
        ...probe,
        kind: 'read',
        op: 'probe.app',
        families: ['app'],
        readsCore: true,
        handler: () => null,
      },
    })
  ).toThrow('Only a Workspace, User, or NanoHost operation reads Core');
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

it('keeps a committed write answer and leaves a refused write unchanged across required NanoHost, Core, and owner read views', async () => {
  mkdirSync(dirname(nanoHostPath()), { recursive: true });
  const store = new Database(nanoHostPath());
  store.pragma('journal_mode = WAL');
  applyServerOwnerJournal(store, 'nanohost', () => new Database(':memory:'));
  store.close();
  seedFixtureUsers(fixture);

  const revision = () =>
    Number(fixture.workspace.prepare('SELECT revision FROM control_workspaces').pluck().get());

  // 1. Committed write inside required NanoHost + Core read views returns its answer.
  const before = revision();
  expect(await run('required-nanohost')).toBe('committed');
  expect(revision()).toBe(before + 1);

  // 2. Refused write inside the required NanoHost view surfaces its error and commits nothing.
  expect(await runReply('failing-required-nanohost')).toMatchObject({
    ok: false,
    error: { kind: 'OperationRefusal', code: 'invalid_request' },
  });
  expect(revision()).toBe(before + 1);

  // 3. Committed write inside Core view and owner view returns its answer.
  expect(await run('core-view')).toBe('committed-core');
  expect(revision()).toBe(before + 2);
  expect(await run('owner-view')).toBe(`committed-owner-${before + 2}`);

  // 4. Pre-run failure of the required NanoHost view refuses without running the write.
  channel.port1.close();
  await new Promise((resolve) => channel.port2.once('close', resolve));
  writeFileSync(nanoHostPath(), '');
  channel = new MessageChannel();
  wireStorageWorker(channel.port2, registry, { dataRoot: fixture.dataRoot });
  expect(await run('required-nanohost')).toEqual({ refused: true });
  expect(revision()).toBe(before + 2);
});

it('shows both Core and consuming Workspace views to Vault claim on a User database without allowing mutation of either', async () => {
  const userId = fixture.memberIds[0]!;
  seedFixtureUsers(fixture);
  const runClaim = (attemptMutate?: 'core' | 'owner') =>
    new Promise<StorageWorkerReply>((resolve) => {
      channel.port1.once('message', resolve);
      channel.port1.postMessage({
        id: 1,
        kind: 'write',
        dbKey: `user:${userId}`,
        dbPath: userDbPath(fixture.dataRoot, userId),
        scope: 'user',
        op: 'vault.claim',
        payload: {
          userId,
          workspaceId: fixture.workspaceId,
          ...(attemptMutate ? { attemptMutate } : {}),
        },
      });
    });

  const beforeRevision = Number(
    fixture.workspace.prepare('SELECT revision FROM control_workspaces').pluck().get()
  );
  const ok = await runClaim();
  expect(ok).toEqual({
    id: 1,
    ok: true,
    value: { userStatus: 'active', workspaceRevision: beforeRevision },
    replayed: false,
    grownTurnStreams: [],
  });

  // Neither Core nor the consuming Workspace can be written through the read-only claim views.
  expect((await runClaim('core')).ok).toBe(false);
  expect((await runClaim('owner')).ok).toBe(false);
  expect(
    Number(fixture.workspace.prepare('SELECT revision FROM control_workspaces').pluck().get())
  ).toBe(beforeRevision);
});

it('limits cross-owner Vault reads to named claims, share decisions and grant writes', () => {
  const define = (owner: 'Vault' | 'Execution', op: string) =>
    defineOwnerStorageOperations(owner, {
      check: {
        ...probe,
        kind: 'read',
        op,
        families: ['user'],
        readsCore: true,
        readsOwnerOf: () => null,
        handler: () => null,
      },
    });
  for (const op of [
    'vault.share.create',
    'vault.share.list',
    'vault.grant.create',
    'vault.grant.narrow',
  ]) {
    expect(() => define('Vault', op)).not.toThrow();
    expect(() => define('Execution', op)).toThrow();
  }
  expect(() => define('Vault', 'vault.share.revoke')).toThrow();
});
