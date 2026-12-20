// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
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
import { openCoreDb } from './db.js';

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
