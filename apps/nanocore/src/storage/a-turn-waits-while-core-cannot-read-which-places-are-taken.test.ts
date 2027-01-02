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

describe('a Turn that waits for its place while Core cannot read which places are taken', () => {
  /** A runner whose read of the places fails with `code` until `answerAgain` is called. */
  async function setupUnreadablePlaces(code: 'busy' | 'unavailable' | 'sql-failed') {
    let failing = true;
    let failures = 0;
    const ctx = await setupSeededRunner(seed, {
      waitForSessionReady: async () => {},
      inspectImage: async () => {},
      slotCount: 1,
    });
    const client = getCoreStorageClient(ctx.dataRoot);
    const read = client.read.bind(client);
    vi.spyOn(client, 'read').mockImplementation((target, op, input, options) => {
      if (
        !failing ||
        (op as { readonly op?: unknown }).op !== 'hosts.desired-objects.capacity-projection'
      )
        return read(target, op, input, options);
      failures += 1;
      return Promise.reject(new ControlStoreWorkerError(code, 'not-committed'));
    });
    const scope = workspaceHistory(ctx.dataRoot, ctx.workspaceId, CORE_CALLER);
    return {
      ...ctx,
      failures: () => failures,
      answerAgain: () => {
        failing = false;
      },
      turn: (turnId: string) => getTurnMetadata(scope, turnId),
    };
  }

  it.each(['busy', 'unavailable'] as const)(
    'starts when the storage answers again (%s)',
    async (code) => {
      const ctx = await setupUnreadablePlaces(code);
      try {
        const { turnId } = await ctx.enqueueTurn('Wait for the storage');
        await expect.poll(ctx.failures, { timeout: 10_000 }).toBeGreaterThan(2);
        expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
        expect((await ctx.turn(turnId)).completedAt).toBeNull();

        ctx.answerAgain();
        await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
      } finally {
        await ctx.close();
      }
    }
  );

  it('can be stopped meanwhile', async () => {
    const ctx = await setupUnreadablePlaces('busy');
    try {
      const turn = await ctx.enqueueTurn('Stop me');
      await expect.poll(ctx.failures, { timeout: 10_000 }).toBeGreaterThan(2);
      await ctx.runner.turnExecution.stop({ workspaceId: ctx.workspaceId, ...turn });
      await expect
        .poll(async () => (await ctx.turn(turn.turnId)).error?.code, { timeout: 5_000 })
        .toBe('turn_interrupted');
      expect(ctx.inspectImageSpy).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  });

  it('ends with a reason when a repeat cannot help, and leaves its Thread free', async () => {
    const ctx = await setupUnreadablePlaces('sql-failed');
    const client = getCoreStorageClient(ctx.dataRoot);
    const write = client.write.bind(client);
    let isBusy = true;
    let refusedCloses = 0;
    const closes: Array<{
      readonly kind: unknown;
      readonly attemptId?: unknown;
      readonly turnId?: unknown;
    }> = [];
    /** What Core stored about the admission of a Turn, and about the end of its attempt. */
    const records = (turnId: string) => {
      const db = new Database(coreDbPath(ctx.dataRoot), { readonly: true });
      try {
        return {
          admissions: db
            .prepare('SELECT status FROM scheduler_admission_entries WHERE turn_id = ?')
            .pluck()
            .all(turnId),
          attempts: db
            .prepare(
              'SELECT phase, terminal_cause AS cause FROM scheduler_execution_attempts WHERE turn_id = ?'
            )
            .all(turnId),
          audit: db
            .prepare(
              "SELECT COUNT(*) FROM audit_events WHERE turn_id = ? AND action = 'execution.attempt.closed'"
            )
            .pluck()
            .get(turnId),
        };
      } finally {
        db.close();
      }
    };
    vi.spyOn(client, 'write').mockImplementation((target, op, input, options) => {
      const {
        kind,
        attemptId,
        turnId: closedTurnId,
      } = input as {
        readonly kind?: unknown;
        readonly attemptId?: unknown;
        readonly turnId?: unknown;
      };
      const isClose = kind === 'close' || kind === 'close-cancelled-queued';
      if (!isClose || !isBusy) {
        if (isClose) closes.push({ kind, attemptId, turnId: closedTurnId });
        return write(target, op, input, options);
      }
      refusedCloses += 1;
      return Promise.reject(new ControlStoreWorkerError('busy', 'not-committed'));
    });
    try {
      const { threadId, turnId, repeat } = await ctx.enqueueTurn('Damaged records');
      await expect.poll(() => refusedCloses, { timeout: 5_000 }).toBeGreaterThan(0);
      // The same request once more, while its Turn is about to end.
      await repeat();
      isBusy = false;
      await expect
        .poll(async () => (await ctx.turn(turnId)).status, { timeout: 5_000 })
        .toBe('failed');
      expect((await ctx.turn(turnId)).error).toEqual({
        code: 'worker_preparation_failed',
        message: expect.stringContaining('could not start the Worker'),
      });
      expect(closes.map((entry) => entry.kind)).toEqual(['close']);
      const firstAttemptId = closes[0]?.attemptId;
      expect(firstAttemptId).toBeTruthy();

      ctx.answerAgain();
      // Enqueuing the next Turn on the same Thread waits in claimFreeThread for every active hold on turnId and drains the single-slot queue without aborting shutdown, so any duplicate close finishes its normal retry pause before Try again starts.
      await ctx.enqueueTurn('Try again', threadId);
      await expect.poll(() => ctx.inspectImageSpy.mock.calls.length, { timeout: 5_000 }).toBe(1);
      expect(
        closes
          .filter((entry) => entry.attemptId === firstAttemptId || entry.turnId === turnId)
          .map((entry) => entry.kind)
      ).toEqual(['close']);
      // A failed read is not a cancellation, and the end of the attempt is on record.
      expect(records(turnId)).toEqual({
        admissions: ['admitted'],
        attempts: [{ phase: 'closed', cause: 'host_capacity_unavailable' }],
        audit: 1,
      });
    } finally {
      await ctx.close();
    }
  });
});
