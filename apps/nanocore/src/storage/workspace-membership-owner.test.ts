import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { FsStore, quickChatWorkspaceIdForUser } from '../lib/store.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { armCommit, releaseCommit } from '../test-support/control-native-transport.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { operationRequest } from '../test-support/operation-request.js';
import { runPlacementMembershipSql } from '../test-support/workspace-membership-location.js';
import { withTestWorkspaceMembershipWriteTransaction as withWorkspaceMembershipWriteTransaction } from '../test-support/workspace-membership-tx.js';
import {
  ensureUserQuickChatWorkspace,
  publishWorkspaceOwnerMembership as recordWorkspaceOwnerMembership,
  WorkspaceOwnerMembershipRemovedError,
} from '../workspace-membership.js';
import {
  getWorkspaceMember,
  getWorkspaceRegistryFact,
  resolveWorkspaceMembershipRelation,
} from '../workspace-sharing.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  openCoreDb,
  readWorkspaceLifecycle,
} from './db.js';
import { coreDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { nativeProductScope } from './workspace-file-records.js';

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const roots: string[] = [];
const handles: CoreDb[] = [];
const blockers: Worker[] = [];

afterEach(async () => {
  releaseCommit();
  vi.restoreAllMocks();
  await Promise.all(blockers.splice(0).map((worker) => worker.terminate()));
  await shutdownControlStoreWorkerClient();
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates real identity and storage owners without pre-provisioning membership. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-membership-owner-'));
  roots.push(root);
  const coreDb = openCoreDb(root);
  handles.push(coreDb);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot: root });
  return { coreDb, root, store, userId };
}

/** Holds the real Core file with the native Worker's connection policy, releasing off Main. */
async function holdCoreWriter(root: string, holdMs = 250): Promise<Worker> {
  // This independent lock holder is not the product Worker selected by the commit observer.
  const { Worker: CorePolicyWorker } =
    await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads');
  const worker = new CorePolicyWorker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const Database = require(workerData.module);
     const db = new Database(workerData.path, { fileMustExist: true });
     db.pragma('secure_delete = ON');
     db.pragma('journal_mode = WAL');
     db.pragma('synchronous = FULL');
     db.pragma('foreign_keys = ON');
     db.exec('BEGIN IMMEDIATE');
     parentPort.once('message', () => {
       setTimeout(() => {
         db.exec('COMMIT');
         db.close();
         parentPort.postMessage('released');
         parentPort.close();
       }, workerData.holdMs);
     });
     parentPort.postMessage('locked');`,
    {
      eval: true,
      workerData: {
        module: createRequire(import.meta.url).resolve('better-sqlite3'),
        path: coreDbPath(root),
        holdMs,
      },
    }
  );
  blockers.push(worker);
  await new Promise<void>((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', (message) => {
      if (message === 'locked') resolve();
      else reject(new Error('Core writer did not acquire its transaction.'));
    });
  });
  return worker;
}

type Fixture = ReturnType<typeof fixture>;
type Stage = 'reserve' | 'bind' | 'register' | 'activate';

/** Test-only interception immediately before the real, exact Core post. */
function atPrivateStage(stage: Stage, before: (workspaceId?: string) => void | Promise<void>) {
  const client = getControlStoreWorkerClient();
  const post = client.privateWorkspace.bind(client);
  return vi.spyOn(client, 'privateWorkspace').mockImplementation(async (database, input) => {
    if (input.action === stage) {
      const id =
        'workspaceId' in input && typeof input.workspaceId === 'string'
          ? input.workspaceId
          : undefined;
      await before(id);
    }
    return post(database, input);
  });
}

function w1Receipt(f: Fixture, workspaceId: string) {
  const row = f.coreDb.sqlite
    .prepare(`SELECT response_json FROM idempotency_requests
    WHERE command_name='workspace.initialize' AND request_id=?`)
    .pluck()
    .get(workspaceId.slice(3)) as string | undefined;
  return row ? JSON.parse(row) : undefined;
}

function read(f: Fixture, workspaceId: string) {
  return readWorkspaceLifecycle(f.coreDb.sqlite, workspaceId);
}

function assertNotServing(f: Fixture, workspaceId: string) {
  expect(() => {
    const serving = openAdmittedWorkspaceReadDb(f.root, workspaceId);
    serving.sqlite.close();
  }).toThrow();
}

function createWorkspace(f: Fixture, name: string, requestId: string) {
  const app = createAppWithLocalIdentity({ coreDb: f.coreDb, store: f.store });
  return app.request(
    ...operationRequest(
      'workspace.create',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, requestId }),
      }
    )
  );
}

function releaseWriter(worker: Worker) {
  const released = new Promise<unknown>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  worker.postMessage('release');
  return released;
}

it('provisions owner membership after a concurrent native-policy Core writer releases its lock', async () => {
  const f = fixture();
  let released: Promise<unknown> | undefined;
  atPrivateStage('reserve', async () => {
    released = releaseWriter(await holdCoreWriter(f.root));
  });
  f.coreDb.sqlite.pragma('query_only = ON');
  await expect(ensureUserQuickChatWorkspace(f)).resolves.toBeUndefined();
  expect(released).toBeDefined();
  await expect(released).resolves.toBe('released');
  const workspaceId = quickChatWorkspaceIdForUser(f.userId, f.root);
  expect(read(f, workspaceId)).toMatchObject({ state: 'active', generation: 1 });
  expect(resolveWorkspaceMembershipRelation(f.coreDb, workspaceId, f.userId)).toBe('owner');
});

it('returns a safe public storage refusal when Core contention outlasts its bounded wait', async () => {
  const f = fixture();
  let released: Promise<unknown> | undefined;
  atPrivateStage('register', async (workspaceId) => {
    expect(workspaceId).toBeDefined();
    expect(existsSync(join(f.root, 'workspaces', workspaceId!))).toBe(false);
    // The Core opening is ready; only the authorized five-second post wait is exhausted.
    released = releaseWriter(await holdCoreWriter(f.root, 6_000));
  });
  const requestId = randomUUID();
  const response = await createWorkspace(f, 'Contended owner Workspace', requestId);
  const text = await response.text();
  expect(released).toBeDefined();
  expect(response.status, text).toBe(503);
  const failure = JSON.parse(text) as { code: string; message: string };
  expect(failure.code).toBe('operation_storage_unavailable');
  expect(failure.message).toMatch(/inspect.*original.*request.*outcome.*before.*retry/i);
  expect(text).not.toMatch(/SQLITE|INSERT|DELETE|SELECT|workspace_members|workspace_registry/i);
  expect(text).not.toMatch(/not.committed|rolled.back|permission|forbidden/i);
  expect(text).not.toContain(f.root);
  expect(f.store.getCommandRequest('workspace.create', requestId, { userId: f.userId })).toBeNull();
  await expect(released).resolves.toBe('released');
}, 30_000);

it.each(['disabled user', 'changed binding'] as const)(
  'refuses a %s after personal reservation but before W1',
  async (fault) => {
    const f = fixture();
    const workspaceId = quickChatWorkspaceIdForUser(f.userId, f.root);
    const successorId = testEntityId('ws', 'changed-personal-owner-binding');
    const faultDb = openCoreDb(f.root);
    handles.push(faultDb);
    let member: ReturnType<typeof getWorkspaceMember>;
    const hook = atPrivateStage('bind', (selected) => {
      expect(selected).toBe(workspaceId);
      expect(read(f, workspaceId)).toMatchObject({ state: 'restoring', generation: null });
      member = getWorkspaceMember(f.coreDb, workspaceId, f.userId);
      // Workspace-DB membership exists only once gen_1 is published at W1.
      expect(member).toBeNull();
      expect(w1Receipt(f, workspaceId)).toBeUndefined();
      if (fault === 'disabled user') {
        faultDb.sqlite.transaction(() => disableCanonicalUser(faultDb, f.userId))();
      } else {
        faultDb.sqlite
          .prepare('UPDATE users SET personal_workspace_id = ? WHERE id = ?')
          .run(successorId, f.userId);
      }
    });
    f.coreDb.sqlite.pragma('query_only = ON');
    await expect(ensureUserQuickChatWorkspace(f)).rejects.toBeInstanceOf(Error);
    expect(hook.mock.calls.map(([, input]) => input.action)).toEqual(['reserve', 'bind']);
    // This cut observes refusal, not the separate abandoned-candidate W3 recovery pass.
    expect(read(f, workspaceId)).toMatchObject({ state: 'restoring', generation: null });
    expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toEqual(member!);
    expect(w1Receipt(f, workspaceId)).toBeUndefined();
    assertNotServing(f, workspaceId);
    if (fault === 'changed binding') {
      expect(quickChatWorkspaceIdForUser(f.userId, f.root)).toBe(successorId);
      expect(getWorkspaceRegistryFact(f.coreDb, successorId)).toBeNull();
      expect(getWorkspaceMember(f.coreDb, successorId, f.userId)).toBeNull();
    }
  }
);

it('does not revive a removed personal owner on re-ensure of a previously published Workspace', async () => {
  const f = fixture();
  await ensureUserQuickChatWorkspace(f);
  const workspaceId = quickChatWorkspaceIdForUser(f.userId, f.root);
  const before = read(f, workspaceId);
  expect(before).toMatchObject({ state: 'active', generation: 1 });
  const originalW1 = w1Receipt(f, workspaceId);
  expect(originalW1).toMatchObject({ workspaceId, generation: 1 });
  const removedAt = new Date().toISOString();
  runPlacementMembershipSql(f.coreDb, workspaceId, (db) => {
    db.prepare(
      "UPDATE workspace_members SET status='removed', removed_at=?, revision=revision+1 WHERE workspace_id=? AND user_id=?"
    ).run(removedAt, workspaceId, f.userId);
  });
  const removed = getWorkspaceMember(f.coreDb, workspaceId, f.userId);
  const post = vi.spyOn(getControlStoreWorkerClient(), 'privateWorkspace');
  await expect(ensureUserQuickChatWorkspace(f)).rejects.toBeInstanceOf(
    WorkspaceOwnerMembershipRemovedError
  );
  expect(post.mock.calls.map(([, input]) => input.action)).toEqual(['reserve']);
  expect(resolveWorkspaceMembershipRelation(f.coreDb, workspaceId, f.userId)).toBeNull();
  expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toEqual(removed);
  expect(read(f, workspaceId)).toEqual(before);
  expect(w1Receipt(f, workspaceId)).toEqual(originalW1);
});

it('rechecks the canonical User during a real reservation posting wait, before any file preparation', async () => {
  const f = fixture();
  const client = getControlStoreWorkerClient();
  const scope = nativeProductScope(f.root, { kind: 'server' });
  const database = `core:${scope.path}`;
  await client.open({
    database,
    path: scope.path,
    dataRoot: f.root,
    create: false,
    initialize: 'core',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
  const resume = await client.pauseForDataRootBackup(database);
  const publication = vi.spyOn(f.store, 'ensureQuickChatWorkspace');
  const workspaceId = quickChatWorkspaceIdForUser(f.userId, f.root);
  f.coreDb.sqlite.pragma('query_only = ON');
  let settled = false;
  const original = ensureUserQuickChatWorkspace(f).then(
    () => {
      settled = true;
      return undefined;
    },
    (error: unknown) => {
      settled = true;
      return error;
    }
  );
  try {
    await nextTurn();
    expect(settled).toBe(false);
    expect(publication).not.toHaveBeenCalled();
    const writer = openCoreDb(f.root);
    handles.push(writer);
    writer.sqlite.transaction(() => disableCanonicalUser(writer, f.userId))();
  } finally {
    resume();
  }
  expect(await original).toBeInstanceOf(Error);
  expect(publication).not.toHaveBeenCalled();
  expect(quickChatWorkspaceIdForUser(f.userId, f.root)).toBe(workspaceId);
  expect(getWorkspaceRegistryFact(f.coreDb, workspaceId)).toBeNull();
  expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toBeNull();
  expect(existsSync(join(f.root, 'workspaces', workspaceId))).toBe(false);
});

it.each(['register', 'activate'] as const)(
  'awaits the original %s FULL acknowledgement before the separate User success receipt',
  async (stage) => {
    const f = fixture();
    const requestId = randomUUID();
    let workspaceId!: string;
    let gate: Int32Array | undefined;
    const post = atPrivateStage(stage, (selected) => {
      expect(selected).toBeDefined();
      workspaceId = selected!;
      gate = armCommit(2);
    });
    f.coreDb.sqlite.pragma('query_only = ON');
    let completed = false;
    const response = createWorkspace(f, 'Exact owner registration', requestId).finally(() => {
      completed = true;
    });
    void response.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(gate && Atomics.load(gate, 0)).toBe(1), { timeout: 5000 });
      await nextTurn();
      expect(completed).toBe(false);
      expect(Atomics.load(gate!, 5)).toBe(2);
      expect(
        f.store.getCommandRequest('workspace.create', requestId, { userId: f.userId })
      ).toBeNull();
      if (stage === 'register') {
        expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toBeNull();
        expect(read(f, workspaceId)).toMatchObject({ state: 'restoring', generation: null });
        expect(w1Receipt(f, workspaceId)).toBeUndefined();
        expect(existsSync(join(f.root, 'workspaces', workspaceId))).toBe(false);
        assertNotServing(f, workspaceId);
      } else {
        expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toMatchObject({
          isOwner: true,
          status: 'active',
        });
        expect(read(f, workspaceId)).toMatchObject({ state: 'active', generation: 1 });
        expect(w1Receipt(f, workspaceId)).toMatchObject({ workspaceId, generation: 1 });
      }
    } finally {
      releaseCommit();
    }
    expect((await response).status).toBe(201);
    expect(post.mock.calls.map(([, input]) => input.action)).toEqual(['register', 'activate']);
    post.mockRestore(); // Only the original initialization should pause at FULL/ACK.
    expect(read(f, workspaceId)).toMatchObject({ state: 'active', generation: 1 });
    expect(
      f.store.getCommandRequest('workspace.create', requestId, { userId: f.userId })
    ).toMatchObject({ response: { kind: 'workspace', id: workspaceId } });
    expect(f.store.getWorkspace(workspaceId).id).toBe(workspaceId);
    const registry = read(f, workspaceId);
    const member = getWorkspaceMember(f.coreDb, workspaceId, f.userId);
    const receipt = w1Receipt(f, workspaceId);
    await recordWorkspaceOwnerMembership({
      coreDb: f.coreDb,
      workspaceId,
      ownerUserId: f.userId,
      now: new Date('2099-01-01T00:00:00Z'),
    });
    expect(read(f, workspaceId)).toEqual(registry);
    expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toEqual(member);
    expect(w1Receipt(f, workspaceId)).toEqual(receipt);
  }
);

it('keeps W1 unpublished when the gen_1 initial member INSERT fails, then retries on the original request', async () => {
  const f = fixture();
  const requestId = randomUUID();
  let workspaceId!: string;
  // P04: the initial owner row is written in the gen_1 Workspace DB just before W1
  // (private-workspace-native.ts activate -> activateInitialWorkspaceInDb). Inject the fault there.
  const onGeneration = (sql: string) =>
    withWorkspaceMembershipWriteTransaction(f.root, workspaceId, 1, (db) => db.exec(sql));
  const post = atPrivateStage('activate', (id) => {
    expect(id).toBeDefined();
    workspaceId = id!;
    onGeneration(`CREATE TRIGGER refuse_fixture_initial_member BEFORE INSERT ON workspace_members
      WHEN NEW.workspace_id='${workspaceId}' BEGIN SELECT RAISE(ABORT, 'injected late member failure'); END`);
  });
  const response = await createWorkspace(f, 'Interrupted owner registration', requestId);
  expect(response.ok).toBe(false);
  expect(post.mock.calls.map(([, input]) => input.action)).toEqual(['register', 'activate']);
  // An unpublished registry reservation may remain; W1 and every success receipt stay absent.
  expect(read(f, workspaceId)?.generation ?? null).toBeNull();
  expect(getWorkspaceMember(f.coreDb, workspaceId, f.userId)).toBeNull();
  expect(w1Receipt(f, workspaceId)).toBeUndefined();
  expect(f.store.getCommandRequest('workspace.create', requestId, { userId: f.userId })).toBeNull();
  post.mockRestore();
  onGeneration('DROP TRIGGER refuse_fixture_initial_member');
  expect((await createWorkspace(f, 'Interrupted owner registration', requestId)).status).toBe(201);
  const receipt = f.store.getCommandRequest('workspace.create', requestId, { userId: f.userId });
  expect(receipt?.response).toMatchObject({ kind: 'workspace', id: expect.any(String) });
  const committed = receipt!.response!.id;
  // The retry joins the original request identity; the failed attempt's reservation stays unpublished.
  expect(read(f, workspaceId)?.generation ?? null).toBeNull();
  expect(resolveWorkspaceMembershipRelation(f.coreDb, committed, f.userId)).toBe('owner');
  expect(read(f, committed)).toMatchObject({ state: 'active', generation: 1 });
});
