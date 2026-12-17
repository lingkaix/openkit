// openkit-test-platform: posix

/**
 * A currently failed host refuses capture acquisition.
 * armFailNextReattach makes the workspace host's next reattach fail.
 * tryPauseForWorkspaceCapture then rejects unavailable / not-committed
 * while that host stays isolated.
 *
 * The grant is a separate case: the unarmed native-drain reattach in
 * workspace-snapshot-capture.test.ts. One terminate cannot do both.
 */

import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observedWorkerCommand } from '../test-support/control-worker-observation.js';
import {
  openNanoHostTransportOrderFixture,
  releaseNanoHostTransportOrderFixtures,
} from '../test-support/nanohost-transport-order-fixture.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { CoreWriteTestSeamNotBoundError, getCoreWriteTestSeams } from './core-write-test-seams.js';
import { ensureWorkspaceLayout, workspaceDbPath } from './fs-layout.js';

afterEach(async () => {
  await releaseNanoHostTransportOrderFixtures();
  vi.restoreAllMocks();
});

function watchWorkspaceWorker(databaseKey: string) {
  let worker: Worker | undefined;
  const original = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: Parameters<Worker['postMessage']>
  ) {
    const command = observedWorkerCommand(args[0]);
    if (command?.database === databaseKey) worker = this;
    return original.apply(this, args);
  });
  return {
    current: () => worker,
    restore: () => {
      spy.mockRestore();
    },
  };
}

function armReattachFailure(databaseKey: string) {
  try {
    return getCoreWriteTestSeams().armFailNextReattach({ databaseKey });
  } catch (error) {
    if (error instanceof CoreWriteTestSeamNotBoundError)
      expect.fail(`${error.ownerLane}: ${error.seamName} did not arm (${error.code})`);
    throw error;
  }
}

describe('failed host capture refusal', () => {
  it('refuses capture acquisition while the host reattach is armed to fail', async () => {
    const f = await openNanoHostTransportOrderFixture();
    const root = f.db.dataRoot;
    const workspaceId = allocateEntityId('ws');
    ensureWorkspaceLayout(root, workspaceId);
    const path = workspaceDbPath(root, workspaceId);
    const databaseKey = `workspace:${path}`;
    const client = getControlStoreWorkerClient();
    await client.open({
      database: databaseKey,
      path,
      create: true,
      initialize: 'workspace',
      productOwner: { kind: 'workspace', workspaceId },
      dataRoot: root,
    });
    const watched = watchWorkspaceWorker(databaseKey);
    try {
      await client.checkpoint(databaseKey);
      const worker = watched.current();
      if (!worker) throw new Error('The workspace checkpoint did not reach a worker.');
      const fault = armReattachFailure(databaseKey);
      try {
        await worker.terminate();
        const failed = await Promise.race([
          fault.failed,
          delay(8_000).then(() => {
            throw new Error('The armed reattach failure did not fire.');
          }),
        ]);
        expect(getCoreWriteTestSeams().isHostIsolated(failed.hostIndex)).toBe(true);
        await expect(client.tryPauseForWorkspaceCapture(databaseKey)).rejects.toMatchObject({
          code: 'unavailable',
          commit: 'not-committed',
        });
      } finally {
        fault.disarm();
      }
    } finally {
      watched.restore();
    }
  });
});
