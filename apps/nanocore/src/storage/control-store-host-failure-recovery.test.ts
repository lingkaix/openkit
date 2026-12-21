// openkit-test-platform: posix

import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import {
  nativeRequest,
  observeLostWrite,
  poolFixture,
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

describe('control store host failure recovery', () => {
  it('settles an accepted producer and shutdown when its idle host exits before the causal write', async () => {
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => posted.mockRestore());
    const f = await poolFixture(2);
    const original = f.scope(0);
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let resume!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const observe = <T>(value: Promise<T>) =>
      value.then(
        (result) => ({ status: 'ok' as const, result }),
        (error: unknown) => ({ status: 'error' as const, error })
      );
    const producer = observe(
      f.client.runOperation(async () => {
        enter();
        await barrier;
        return f.client.write(original.database, nativeRequest('causal-after-loss'));
      })
    );
    await entered;
    const shutdown = observe(f.client.shutdown());
    try {
      const call = posted.mock.calls.findIndex(
        ([request]) => request.database === original.database && request.operation === 'open'
      );
      await (posted.mock.contexts[call] as NativeWorker).terminate();
    } finally {
      resume();
    }
    const produced = await producer;
    const stopped = await shutdown;
    expect(f.client.isClosed).toBe(true);
    expect(produced).toMatchObject({
      status: 'error',
      error: { code: 'unavailable', commit: 'not-committed' },
    });
    expect(stopped).toMatchObject({ status: 'error', error: expect.any(AggregateError) });
    if (
      produced.status !== 'error' ||
      stopped.status !== 'error' ||
      !(stopped.error instanceof AggregateError)
    )
      throw new Error('Shutdown must report the rejected accepted producer.');
    expect(stopped.error.errors).toHaveLength(1);
    expect(stopped.error.errors[0]).toBe(produced.error);
    expect(nativeRequests(original.path)).toEqual([]);
    expect(
      posted.mock.calls.filter(
        ([request]) => request.database === original.database && request.operation === 'write'
      )
    ).toHaveLength(0);
  });

  it.each(['before', 'after'] as const)(
    'keeps healthy Workspace ACKs independent of a sibling held %s COMMIT and its lost host',
    async (point) => {
      const workersByCommand = new Map<string, NativeWorker>();
      const writeWorkers: NativeWorker[] = [];
      let originalDatabase = '';
      const originalPost = Worker.prototype.postMessage;
      const posted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
        this: NativeWorker,
        frame: unknown,
        ...rest: unknown[]
      ) {
        if (isCoreWriteWireCommandEnvelope(frame)) {
          const command = frame.command as { database?: string };
          if (typeof command.database === 'string' && typeof frame.id === 'number') {
            workersByCommand.set(`${command.database}\u0000${frame.id}`, this);
            if (command.database === originalDatabase && frame.operation === 'write') {
              writeWorkers.push(this);
            }
          }
        }
        return (
          originalPost as (this: NativeWorker, value: unknown, ...args: unknown[]) => void
        ).call(this, frame, ...rest);
      });
      onTestFinished(() => posted.mockRestore());
      const f = await poolFixture(2);
      const original = f.scope(0);
      const healthy = f.scope(1);
      originalDatabase = original.database;
      const seams = getCoreWriteTestSeams();
      const pause = seams.pauseWorkerAt(
        point === 'before' ? 'after-deciding-before-commit' : 'after-commit-before-reply',
        { databaseKey: original.database, operation: 'write' }
      );
      onTestFinished(() => pause.disarm());
      const checkOriginal = observeLostWrite(original.database);
      const write = f.client
        .write(original.database, nativeRequest('original'), undefined, {
          originalKey: { kind: 'receipt', scope: original.database, key: 'original' },
        })
        .catch((error: unknown) => error);
      try {
        const paused = await pause.reached;
        expect(nativeRequests(original.path)).toEqual(point === 'after' ? ['original'] : []);
        // Sibling progress must complete while the target native thread is still paused, before termination.
        await expect(
          f.client
            .write(healthy.database, nativeRequest('healthy'))
            .then((outcome) => outcome.results)
        ).resolves.toHaveLength(1);
        expect(nativeRequests(healthy.path)).toEqual(['healthy']);
        const failedHost = workersByCommand.get(`${paused.databaseKey}\u0000${paused.commandId}`);
        if (!failedHost) {
          throw new Error(
            `No posted worker recorded for ${paused.databaseKey}#${paused.commandId}.`
          );
        }
        await failedHost.terminate();
        await seams.awaitWorkerExit(paused.hostIncarnation);
        pause.disarm();
        expect(await write).toMatchObject({ code: 'unavailable', commit: 'unknown' });
        await checkOriginal(f.client, point === 'after');
        await expect(
          f.client.write(original.database, nativeRequest('new-write'))
        ).resolves.toMatchObject({ disposition: 'committed' });
        await expect(
          f.client
            .write(healthy.database, nativeRequest('later'))
            .then((outcome) => outcome.results)
        ).resolves.toHaveLength(1);
        expect(nativeRequests(original.path)).toEqual(
          point === 'after' ? ['new-write', 'original'] : ['new-write']
        );
        expect(nativeRequests(healthy.path)).toEqual(['healthy', 'later']);
        expect(writeWorkers).toHaveLength(2);
        expect(writeWorkers[1]).not.toBe(failedHost);
      } finally {
        pause.release();
        pause.disarm();
      }
    }
  );
});
