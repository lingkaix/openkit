// openkit-test-platform: posix

/**
 * Main holds a NanoHost transport that names a Core identity while an ordinary
 * Core SQL write on that Core is still unposted. A Workspace write posted on
 * the other host conflicts with the Core write, so the Core write stays in
 * Main. Token issue must stay unposted until that Core write settles.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observedWorkerCommand } from '../test-support/control-worker-observation.js';
import {
  openNanoHostTransportOrderFixture,
  releaseNanoHostTransportOrderFixtures,
  transportOrderExpiresAt,
} from '../test-support/nanohost-transport-order-fixture.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';
import { coreDbPath, ensureWorkspaceLayout, workspaceDbPath } from './fs-layout.js';

afterEach(async () => {
  await releaseNanoHostTransportOrderFixtures();
  vi.restoreAllMocks();
});

function watchPosts(coreKey: string) {
  let transportPosts = 0;
  let coreWrites = 0;
  const original = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: Parameters<Worker['postMessage']>
  ) {
    const command = observedWorkerCommand(args[0]);
    const mutation = command?.mutation;
    if (
      command?.operation === 'nanohost-owner' &&
      typeof mutation === 'object' &&
      mutation !== null &&
      'kind' in mutation &&
      mutation.kind === 'transport'
    ) {
      transportPosts += 1;
    }
    if (command?.operation === 'write' && command.database === coreKey) coreWrites += 1;
    return original.apply(this, args);
  });
  return {
    transport: () => transportPosts,
    core: () => coreWrites,
    reset: () => {
      transportPosts = 0;
      coreWrites = 0;
    },
    restore: () => {
      spy.mockRestore();
    },
  };
}

function armWorkspaceWritePause(databaseKey: string) {
  try {
    return getCoreWriteTestSeams().pauseWorkerAt('before-dequeue', {
      operation: 'write',
      databaseKey,
    });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError)
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    throw error;
  }
}

function settled<T>(work: Promise<T>) {
  return work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

describe('NanoHost transport unposted core order', () => {
  it('does not post the transport while an ordinary core write is still unposted', async () => {
    const f = await openNanoHostTransportOrderFixture();
    const root = f.db.dataRoot;
    const coreKey = `core:${coreDbPath(root)}`;
    const posts = watchPosts(coreKey);
    const workspaceId = allocateEntityId('ws');
    ensureWorkspaceLayout(root, workspaceId);
    const path = workspaceDbPath(root, workspaceId);
    const workspaceKey = `workspace:${path}`;
    const client = getControlStoreWorkerClient();
    await client.open({
      database: workspaceKey,
      path,
      create: true,
      initialize: 'workspace',
      productOwner: { kind: 'workspace', workspaceId },
      dataRoot: root,
    });
    const pause = armWorkspaceWritePause(workspaceKey);
    const holding = settled(
      client.write(workspaceKey, [{ mode: 'get', sql: 'SELECT 1 AS held', parameters: [] }])
    );
    try {
      await Promise.race([
        pause.reached,
        delay(8_000).then(() => {
          throw new Error('The workspace write never paused before dequeue.');
        }),
      ]);
      posts.reset();
      const ordinary = settled(
        client.write(coreKey, [{ mode: 'get', sql: 'SELECT 1 AS ordinary', parameters: [] }])
      );
      let ordinaryDone = false;
      void ordinary.then(() => {
        ordinaryDone = true;
      });
      const holdDeadline = Date.now() + 300;
      while (Date.now() < holdDeadline && !ordinaryDone && posts.core() === 0) await delay(10);
      if (ordinaryDone || posts.core() !== 0) {
        throw new Error(
          `Ordinary core write did not stay unposted: posts=${posts.core()} settled=${ordinaryDone}`
        );
      }
      const issuing = settled(
        f.op('nanohost.token-issue', { targetSlot: 'A', expiresAt: transportOrderExpiresAt })
      );
      let issueDone = false;
      void issuing.then(() => {
        issueDone = true;
      });
      const windowDeadline = Date.now() + 300;
      while (
        Date.now() < windowDeadline &&
        !issueDone &&
        posts.transport() === 0 &&
        posts.core() === 0
      )
        await delay(10);
      if (issueDone || posts.transport() !== 0 || posts.core() !== 0) {
        throw new Error(
          `Transport ordering window failed: posts=${posts.transport()} core=${posts.core()} issued=${issueDone}`
        );
      }
      pause.release();
      const postDeadline = Date.now() + 8_000;
      while (Date.now() < postDeadline && posts.transport() === 0) await delay(10);
      if (posts.transport() === 0) {
        throw new Error('Transport stayed unposted after the ordinary core write could settle.');
      }
      const issued = await issuing;
      expect(issued).toMatchObject({
        ok: true,
        value: expect.objectContaining({ targetSlot: 'A' }),
      });
      const wrote = await ordinary;
      expect(wrote).toMatchObject({
        ok: true,
        value: expect.objectContaining({ disposition: 'committed' }),
      });
      await holding;
    } finally {
      pause.release();
      pause.disarm();
      posts.restore();
    }
  });
});
