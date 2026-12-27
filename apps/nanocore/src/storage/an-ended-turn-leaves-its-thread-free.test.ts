// openkit-test-platform: posix
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getTurnMetadata, workspaceHistory } from '../history/work-history.js';
import { disposeCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import { seedWorkers, type WorkerSeed } from '../test-support/outside-host.js';
import { setupSeededRunner } from '../test-support/seeded-worker-runner.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

describe('a Turn that ended before it had a Sandbox', () => {
  /** A runner whose Host cannot make the Worker image ready until `repairImage` is called. */
  async function setupWithoutImage(dataRoot?: string) {
    let isBroken = true;
    const ctx = await setupSeededRunner(seed, {
      waitForSessionReady: async () => {},
      inspectImage: async () => {
        if (isBroken) throw new Error('The image is damaged.');
      },
      ...(dataRoot ? { dataRoot } : {}),
    });
    const scope = workspaceHistory(ctx.dataRoot, ctx.workspaceId, CORE_CALLER);
    return {
      ...ctx,
      repairImage: () => {
        isBroken = false;
      },
      error: async (turnId: string) => (await getTurnMetadata(scope, turnId)).error,
    };
  }

  const attemptsOf = (dataRoot: string, turnId: string) => {
    const db = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      return db
        .prepare(
          'SELECT phase, terminal_cause AS cause FROM scheduler_execution_attempts WHERE turn_id = ?'
        )
        .all(turnId);
    } finally {
      db.close();
    }
  };

  it('leaves its Thread free also when the storage was busy as it ended', async () => {
    const ctx = await setupWithoutImage();
    const client = getCoreStorageClient(ctx.dataRoot);
    const write = client.write.bind(client);
    let refusals = 0;
    vi.spyOn(client, 'write').mockImplementation((target, op, input, options) => {
      if ((input as { readonly kind?: unknown }).kind !== 'close' || refusals === 2)
        return write(target, op, input, options);
      refusals += 1;
      return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
    });
    try {
      const { threadId, turnId } = await ctx.enqueueTurn('Its image is damaged');
      await expect
        .poll(() => ctx.error(turnId), { timeout: 5_000 })
        .toMatchObject({ code: 'worker_image_unavailable' });

      ctx.repairImage();
      const before = ctx.inspectImageSpy.mock.calls.length;
      await ctx.enqueueTurn('Try again', threadId);
      await expect
        .poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 })
        .toBe(before + 1);
      expect(refusals).toBe(2);
      expect(attemptsOf(ctx.dataRoot, turnId)).toEqual([
        { phase: 'closed', cause: 'image_inspect_failed' },
      ]);
    } finally {
      await ctx.close();
    }
  });

  it('leaves its Thread free after a start of Core, when its attempt was still open', async () => {
    const earlier = await setupWithoutImage();
    const { threadId, turnId } = await earlier.enqueueTurn('Its image is damaged');
    try {
      await expect
        .poll(() => earlier.error(turnId), { timeout: 5_000 })
        .toMatchObject({ code: 'worker_image_unavailable' });
    } finally {
      await earlier.close();
    }
    const db = new Database(coreDbPath(earlier.dataRoot));
    try {
      db.prepare(
        "UPDATE scheduler_execution_attempts SET phase = 'open', terminal_cause = NULL WHERE turn_id = ?"
      ).run(turnId);
    } finally {
      db.close();
    }

    const ctx = await setupWithoutImage(earlier.dataRoot);
    try {
      ctx.repairImage();
      await ctx.enqueueTurn('Try again', threadId);
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
      expect(attemptsOf(ctx.dataRoot, turnId)).toMatchObject([{ phase: 'closed' }]);
      expect(await ctx.error(turnId)).toMatchObject({ code: 'worker_image_unavailable' });
    } finally {
      await ctx.close();
    }
  });
});
