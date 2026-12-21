// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createLightApp,
  createRecord,
  type KernelCommandContext,
} from '../generative-kernel/commands.js';
import {
  controlWorkerReply,
  controlWorkerRequest,
} from '../test-support/control-native-transport.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestStore } from '../test-support/store.js';
import { readOwnerMembershipRows } from '../test-support/workspace-membership-location.js';
import { publishWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { openCoreDb } from './db.js';
import {
  nativeRequest,
  poolFixture,
  productPoolFixture,
  trackPostedWorkers,
} from './test-support/control-store-pool.fixture.js';

function nativeRequests(path: string): string[] {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return reader
      .prepare(
        "SELECT request_id FROM idempotency_requests WHERE command_name <> 'core-write.receipt' ORDER BY request_id"
      )
      .pluck()
      .all() as string[];
  } finally {
    reader.close();
  }
}

it('ORACLE S7 refuses logical Workspace effects in Core while sibling Core publication stays usable', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-core-workspace-freeze-'));
  const store = createTestStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  let releaseFreeze: (() => void) | undefined;
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  const replies = vi.spyOn(Worker.prototype, 'emit');
  try {
    const ownerUserId = ensureLocalUser(coreDb);
    const target = await store.createWorkspace('Frozen target');
    const sibling = await store.createWorkspace('Unfrozen sibling');
    const before = coreDb.sqlite
      .prepare('SELECT * FROM workspace_registry WHERE workspace_id=?')
      .get(target.id);
    expect(before).toBeUndefined();
    const frozen = await getControlStoreWorkerClient().tryFreezeWorkspace(
      dataRoot,
      target.id,
      () => []
    );
    expect(frozen.status).toBe('frozen');
    if (frozen.status !== 'frozen') throw new Error('Expected actual target freeze.');
    releaseFreeze = frozen.release;
    coreDb.sqlite.pragma('query_only = ON');
    // Native Core publication remains usable for an unrelated Workspace with the same actual User.
    await publishWorkspaceOwnerMembership({ coreDb, workspaceId: sibling.id, ownerUserId });
    expect(
      coreDb.sqlite
        .prepare('SELECT status FROM workspace_registry WHERE workspace_id=?')
        .pluck()
        .get(sibling.id)
    ).toBe('active');
    const siblingPosts = posts.mock.calls
      .map(([message]) => controlWorkerRequest(message))
      .filter(
        (message): message is NonNullable<typeof message> =>
          message?.operation === 'private-workspace' && message.input.workspaceId === sibling.id
      );
    expect(siblingPosts.length).toBeGreaterThan(0);
    expect(
      siblingPosts.some((request) =>
        replies.mock.calls.some(([event, rawReply]) => {
          const reply = controlWorkerReply(rawReply);
          return (
            event === 'message' &&
            reply?.id === request.id &&
            reply?.operation === request.operation &&
            reply?.status === 'ok'
          );
        })
      )
    ).toBe(true);
    let refusal: unknown;
    try {
      await publishWorkspaceOwnerMembership({ coreDb, workspaceId: target.id, ownerUserId });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: 'workspace_frozen', status: 409 });
    expect(
      coreDb.sqlite.prepare('SELECT * FROM workspace_registry WHERE workspace_id=?').get(target.id)
    ).toEqual(before);
    expect(readOwnerMembershipRows(coreDb, target.id)).toEqual([]);
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, target.id)).toBe(true);
    releaseFreeze();
    releaseFreeze = undefined;
    await publishWorkspaceOwnerMembership({ coreDb, workspaceId: target.id, ownerUserId });
    expect(
      coreDb.sqlite
        .prepare('SELECT status FROM workspace_registry WHERE workspace_id=?')
        .pluck()
        .get(target.id)
    ).toBe('active');
  } finally {
    releaseFreeze?.();
    posts.mockRestore();
    replies.mockRestore();
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}, 120_000);

it('ORACLE S7 retains the logical Core target and its distinct original parent through ACK', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-core-target-ack-'));
  const store = createTestStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  const emit = Worker.prototype.emit;
  let forwardAck: (() => void) | undefined;
  let published: Promise<void> | undefined;
  const cuts: (() => void)[] = [];
  const reached = Promise.withResolvers<void>();
  let replies: ReturnType<typeof vi.spyOn> | undefined;
  try {
    const ownerUserId = ensureLocalUser(coreDb);
    const target = await store.createWorkspace('Logical target');
    const original = await store.createWorkspace('Original accepted scope');
    replies = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (event, ...args) {
      const request = posts.mock.calls
        .map(([message]) => controlWorkerRequest(message))
        .find(
          (message) =>
            message?.operation === 'private-workspace' && message.input.workspaceId === target.id
        );
      const reply = controlWorkerReply(args[0]);
      if (event === 'message' && request && reply?.id === request.id && !forwardAck) {
        forwardAck = () => {
          emit.call(this, event, ...args);
        };
        reached.resolve();
        return true;
      }
      return emit.call(this, event, ...args);
    });
    coreDb.sqlite.pragma('query_only = ON');
    // The original scope lease is accounting, not authority for the real Core membership command.
    const parent = getControlStoreWorkerClient().runWorkerCloseout(
      dataRoot,
      original.id,
      async () => {
        published = publishWorkspaceOwnerMembership({
          coreDb,
          workspaceId: target.id,
          ownerUserId,
        });
        await reached.promise;
      }
    );
    expect(parent).not.toBeNull();
    await parent;
    for (const workspaceId of [target.id, original.id]) {
      const cut = await getControlStoreWorkerClient().tryFreezeWorkspace(
        dataRoot,
        workspaceId,
        () => []
      );
      if (cut.status === 'frozen') cuts.push(cut.release);
      expect(cut.status).toBe('busy');
    }
    forwardAck!();
    await published;
    expect(
      coreDb.sqlite
        .prepare('SELECT status FROM workspace_registry WHERE workspace_id=?')
        .pluck()
        .get(target.id)
    ).toBe('active');
    for (const workspaceId of [target.id, original.id]) {
      const cut = await getControlStoreWorkerClient().tryFreezeWorkspace(
        dataRoot,
        workspaceId,
        () => []
      );
      if (cut.status === 'frozen') cuts.push(cut.release);
      expect(cut.status).toBe('frozen');
    }
  } finally {
    for (const release of cuts) release();
    forwardAck?.();
    await published;
    replies?.mockRestore();
    posts.mockRestore();
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}, 120_000);

it('rejects a Proxy recovery origin as a Promise rather than throwing synchronously', async () => {
  const client = getControlStoreWorkerClient();
  const proxyOrigin = new Proxy(
    { captureId: 'c' } as unknown as {
      readonly kind: 'restore';
      readonly restoreId: string;
    },
    {}
  );
  let returned: Promise<unknown>;
  expect(() => {
    returned = client.tryResumeWorkspaceRecovery('.', 'ws', proxyOrigin, () => []);
  }).not.toThrow();
  await expect(returned!).rejects.toMatchObject({
    name: 'CoreWriteEntryError',
    code: 'accessor_or_proxy',
  });
});

it('hides a recovered deletion fence while preserving exact continuation and capture reads', async () => {
  const f = await poolFixture(1);
  const workspaceId = f.scope(0).productOwner.workspaceId;
  const capture = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
  expect(capture.status).toBe('frozen');
  expect(f.client.isWorkspaceLifecycleClosed(f.root, workspaceId)).toBe(false);
  if (capture.status !== 'frozen') throw new Error('Expected the idle Workspace to freeze.');
  capture.release();

  const captureOrigin = { captureId: allocateEntityId('wsbak') };
  f.client.restoreWorkspaceRecoveryClosed(f.root, workspaceId, captureOrigin);
  expect(f.client.isWorkspaceLifecycleClosed(f.root, workspaceId)).toBe(false);
  f.client.reopenWorkspaceMutations(f.root, workspaceId, 'capture');

  const deletionOrigin = { deletionRequestId: randomUUID(), revision: 1 };
  f.client.restoreWorkspaceRecoveryClosed(f.root, workspaceId, deletionOrigin);
  expect(f.client.isWorkspaceLifecycleClosed(f.root, workspaceId)).toBe(true);
  expect(f.client.enterWorkspaceMutation(f.root, workspaceId)).toBeNull();
  expect(
    (
      await f.client.tryResumeWorkspaceRecovery(
        f.root,
        workspaceId,
        { ...deletionOrigin, deletionRequestId: randomUUID() },
        () => []
      )
    ).status
  ).toBe('busy');
  const resumed = await f.client.tryResumeWorkspaceRecovery(
    f.root,
    workspaceId,
    deletionOrigin,
    () => []
  );
  expect(resumed.status).toBe('frozen');
  if (resumed.status !== 'frozen') throw new Error('Expected the exact deletion to resume.');
  resumed.release();
  expect(f.client.isWorkspaceLifecycleClosed(f.root, workspaceId)).toBe(true);
});

it('owns the actual App producer before schema and JSON preparation', async () => {
  const f = await productPoolFixture();
  const workspaceId = f.workspaces[0]!.id;
  const context: KernelCommandContext = {
    store: f.store,
    inflightCommands: new WeakMap(),
    dataRoot: f.root,
    workspaceId,
    actor: { kind: 'user', id: f.userId },
    requestId: randomUUID(),
  };
  const app = await createLightApp(context, {
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Preparation ownership',
    purpose: 'Retain the original native producer through preparation.',
    collections: [
      {
        name: 'entries',
        type: 'base',
        description: 'Original entries.',
        fields: [{ name: 'note', type: 'text', required: true, description: 'Retained text.' }],
        indexes: [],
      },
    ],
  });
  let reads = 0;
  const appKernel = f.client.appKernel.bind(f.client);
  const observed = vi
    .spyOn(f.client, 'appKernel')
    .mockImplementationOnce((database, input, capacity) =>
      appKernel(
        database,
        {
          ...input,
          get change() {
            reads++;
            return input.change;
          },
        },
        capacity
      )
    );
  try {
    const create = () =>
      createRecord(
        { ...context, requestId: randomUUID() },
        app.appId,
        'entries',
        app.schemaRevision,
        { note: 'Original native preparation.' }
      );
    await expect(create()).rejects.toMatchObject({ code: 'accessor_or_proxy' });
    expect(observed).toHaveBeenCalledOnce();
    expect(reads).toBe(0);
    let status: string | undefined;
    let observedFreeze: Promise<void> | undefined;
    const stop = observeCoreWriteEntry((event) => {
      if (event.kind !== 'post' || event.operation !== 'app-kernel') return;
      observedFreeze = f.client
        .tryFreezeWorkspace(f.root, workspaceId, () => [])
        .then((cut) => {
          status = cut.status;
          if (cut.status === 'frozen') cut.release();
        });
    });
    const record = await create().finally(stop);
    await observedFreeze;
    expect(record.data).toEqual({ note: 'Original native preparation.' });
    expect(status).toBe('busy');
    const after = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
    if (after.status === 'frozen') after.release();
    expect(after.status).toBe('frozen');
    const [database, prepared] = observed.mock.calls[0]!;
    const capacity = f.client.reserveAppRollback(database, 64);
    const released = vi.spyOn(capacity, 'release');
    const cut = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
    expect(cut.status).toBe('frozen');
    try {
      await expect(appKernel(database, prepared, capacity)).rejects.toMatchObject({
        code: 'workspace_frozen',
        status: 409,
      });
      expect(released).toHaveBeenCalledTimes(1);
    } finally {
      if (cut.status === 'frozen') cut.release();
      capacity.release();
      released.mockRestore();
    }
  } finally {
    observed.mockRestore();
  }
});

it('owns a standalone physical close until its real native ACK is delivered', async () => {
  const f = await poolFixture(1);
  const scope = f.scope(0);
  const reached = Promise.withResolvers<void>();
  const emit = Worker.prototype.emit;
  let resume: (() => void) | undefined;
  const replies = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event,
    ...args
  ) {
    if (event === 'message' && args[0]?.operation === 'close' && !resume) {
      resume = () => {
        emit.call(this, event, ...args);
      };
      reached.resolve();
      return true;
    }
    return emit.call(this, event, ...args);
  });
  const closing = f.client.close(scope.database);
  let cut: Awaited<ReturnType<typeof f.client.tryFreezeWorkspace>> | undefined;
  try {
    await reached.promise;
    cut = await f.client.tryFreezeWorkspace(f.root, scope.productOwner.workspaceId, () => []);
    expect(cut.status).toBe('busy');
  } finally {
    if (cut?.status === 'frozen') cut.release();
    resume?.();
    await closing;
    replies.mockRestore();
  }
  const afterAck = await f.client.tryFreezeWorkspace(
    f.root,
    scope.productOwner.workspaceId,
    () => []
  );
  expect(afterAck.status).toBe('frozen');
  if (afterAck.status === 'frozen') afterAck.release();
});

it('owns direct Turn publication before JSON and before its first native post', async () => {
  const f = await poolFixture(1);
  const scope = f.scope(0);
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let jsonCut: string | undefined;
  let jsonFreeze: Promise<void> | undefined;
  const input = {
    toJSON() {
      jsonFreeze = f.client
        .tryFreezeWorkspace(f.root, scope.productOwner.workspaceId, () => [])
        .then((cut) => {
          jsonCut = cut.status;
          if (cut.status === 'frozen') cut.release();
        });
      return { id: 'native-preparation-owner' };
    },
  };
  const prepare = vi.fn(async () => {});
  await expect(
    f.client.runTurnPublication(scope, [allocateEntityId('tu')], input, prepare)
  ).rejects.toMatchObject({ code: 'invalid-request', commit: 'not-committed' });
  await jsonFreeze;
  expect(jsonCut).toBeUndefined();
  expect(prepare).not.toHaveBeenCalled();
  const publication = f.client.runTurnPublication(
    scope,
    [allocateEntityId('tu')],
    { id: 'native-preparation-owner' },
    async () => {
      reached.resolve();
      await resume.promise;
      return f.client.write(scope.database, nativeRequest('native-preparation-owner'));
    }
  );
  let cut: Awaited<ReturnType<typeof f.client.tryFreezeWorkspace>> | undefined;
  try {
    await reached.promise;
    await jsonFreeze;
    expect(jsonCut).toBeUndefined();
    expect(nativeRequests(scope.path)).toEqual([]);
    cut = await f.client.tryFreezeWorkspace(f.root, scope.productOwner.workspaceId, () => []);
    expect(cut.status).toBe('busy');
  } finally {
    if (cut?.status === 'frozen') cut.release();
    resume.resolve();
    await publication;
  }
  expect(nativeRequests(scope.path)).toEqual(['native-preparation-owner']);
  const afterAck = await f.client.tryFreezeWorkspace(
    f.root,
    scope.productOwner.workspaceId,
    () => []
  );
  expect(afterAck.status).toBe('frozen');
  if (afterAck.status === 'frozen') afterAck.release();
});

it('retains a native child ACK after its original closeout lease parent returns', async () => {
  const f = await poolFixture(1);
  const scope = f.scope(0);
  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
    databaseKey: scope.database,
    operation: 'write',
  });
  onTestFinished(() => pause.disarm());
  let child: Promise<unknown> | undefined;
  let cut: Awaited<ReturnType<typeof f.client.tryFreezeWorkspace>> | undefined;
  try {
    // Isolate lease bookkeeping with an existing transport journal write, not Worker permission.
    const parent = f.client.runWorkerCloseout(f.root, scope.productOwner.workspaceId, async () => {
      child = f.client.write(scope.database, nativeRequest('unawaited-native-child'));
      await pause.reached;
    });
    expect(parent).not.toBeNull();
    await parent;
    expect(nativeRequests(scope.path)).toEqual([]);
    cut = await f.client.tryFreezeWorkspace(f.root, scope.productOwner.workspaceId, () => []);
    expect(cut.status).toBe('busy');
  } finally {
    if (cut?.status === 'frozen') cut.release();
    pause.release();
    pause.disarm();
    await child;
  }
  expect(nativeRequests(scope.path)).toEqual(['unawaited-native-child']);
  const afterAck = await f.client.tryFreezeWorkspace(
    f.root,
    scope.productOwner.workspaceId,
    () => []
  );
  expect(afterAck.status).toBe('frozen');
  if (afterAck.status === 'frozen') afterAck.release();
});

it('owns a standalone Workspace write through its original native ACK', async () => {
  const f = await poolFixture(1);
  const scope = f.scope(0);
  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
    databaseKey: scope.database,
    operation: 'write',
  });
  onTestFinished(() => pause.disarm());
  const write = f.client.write(scope.database, nativeRequest('standalone-native-write'));
  let cut: Awaited<ReturnType<typeof f.client.tryFreezeWorkspace>> | undefined;
  try {
    await pause.reached;
    expect(nativeRequests(scope.path)).toEqual([]);
    cut = await f.client.tryFreezeWorkspace(f.root, scope.productOwner.workspaceId, () => []);
    expect(cut.status).toBe('busy');
  } finally {
    if (cut?.status === 'frozen') cut.release();
    pause.release();
    pause.disarm();
    await write;
  }
  expect(nativeRequests(scope.path)).toEqual(['standalone-native-write']);
  const afterAck = await f.client.tryFreezeWorkspace(
    f.root,
    scope.productOwner.workspaceId,
    () => []
  );
  expect(afterAck.status).toBe('frozen');
  if (afterAck.status === 'frozen') afterAck.release();
});

it('retains the original parent alongside a distinct publication target through preparation and ACK', async () => {
  const f = await poolFixture(2);
  const original = f.scope(0);
  const target = f.scope(1);
  const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
    databaseKey: target.database,
    operation: 'write',
  });
  onTestFinished(() => pause.disarm());
  const reached = Promise.withResolvers<void>();
  const resumePreparation = Promise.withResolvers<void>();
  const cuts: (() => void)[] = [];
  let publication: Promise<unknown> | undefined;
  try {
    const parent = f.client.runWorkerCloseout(
      f.root,
      original.productOwner.workspaceId,
      async () => {
        publication = f.client.runTurnPublication(
          target,
          [allocateEntityId('tu')],
          {},
          async () => {
            reached.resolve();
            await resumePreparation.promise;
            return f.client.write(target.database, nativeRequest('distinct-publication-target'));
          }
        );
        await reached.promise;
      }
    );
    expect(parent).not.toBeNull();
    await parent;
    for (const workspaceId of [
      original.productOwner.workspaceId,
      target.productOwner.workspaceId,
    ]) {
      const cut = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
      if (cut.status === 'frozen') cuts.push(cut.release);
      expect(cut.status).toBe('busy');
    }
    resumePreparation.resolve();
    await pause.reached;
    for (const workspaceId of [
      original.productOwner.workspaceId,
      target.productOwner.workspaceId,
    ]) {
      const cut = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
      if (cut.status === 'frozen') cuts.push(cut.release);
      expect(cut.status).toBe('busy');
    }
    pause.release();
    pause.disarm();
    await publication;
    expect(nativeRequests(target.path)).toEqual(['distinct-publication-target']);
    for (const workspaceId of [
      original.productOwner.workspaceId,
      target.productOwner.workspaceId,
    ]) {
      const cut = await f.client.tryFreezeWorkspace(f.root, workspaceId, () => []);
      if (cut.status === 'frozen') cuts.push(cut.release);
      expect(cut.status).toBe('frozen');
    }
  } finally {
    for (const end of cuts) end();
    resumePreparation.resolve();
    pause.release();
    pause.disarm();
    await publication;
  }
});

it('retains unknown child backing and the original deletion fence across native restart', async () => {
  const workers = trackPostedWorkers();
  const f = await poolFixture(1);
  const scope = f.scope(0);
  const seams = getCoreWriteTestSeams();
  const pause = seams.pauseWorkerAt('after-commit-before-reply', {
    databaseKey: scope.database,
    operation: 'write',
  });
  onTestFinished(() => pause.disarm());
  let outcome: Promise<unknown> | undefined;
  let deletion: Promise<void> | undefined;
  let closed = false;
  let paused: Awaited<typeof pause.reached> | undefined;
  try {
    const parent = f.client.runWorkerCloseout(f.root, scope.productOwner.workspaceId, async () => {
      outcome = f.client.write(scope.database, nativeRequest('unknown-native-child')).then(
        () => ({ accepted: true }),
        (error: unknown) => error
      );
      paused = await pause.reached;
    });
    expect(parent).not.toBeNull();
    await parent;
    if (!paused) throw new Error('Expected child write to reach post-commit pause.');
    deletion = f.client.closeWorkspaceMutations(f.root, scope.productOwner.workspaceId).then(() => {
      closed = true;
    });
    await nextTurn();
    expect(closed).toBe(false);
    await workers.workerFor(paused.databaseKey, paused.commandId).terminate();
    await seams.awaitWorkerExit(paused.hostIncarnation);
    expect(await outcome).toMatchObject({ code: 'unavailable', commit: 'unknown' });
    // Known physical disposal releases the IO unit, never the original deletion fence.
    await deletion;
    expect(closed).toBe(true);
    await f.client.shutdown();
    const restarted = getControlStoreWorkerClient();
    onTestFinished(async () => {
      if (!restarted.isClosed) await restarted.shutdown();
    });
    expect(restarted.isWorkspaceLifecycleClosed(f.root, scope.productOwner.workspaceId)).toBe(true);
    expect(restarted.enterWorkspaceMutation(f.root, scope.productOwner.workspaceId)).toBeNull();
    expect(nativeRequests(scope.path)).toEqual(['unknown-native-child']);
  } finally {
    pause.release();
    pause.disarm();
    workers.restore();
    if (!f.client.isClosed) await f.client.shutdown();
    await deletion;
  }
});
