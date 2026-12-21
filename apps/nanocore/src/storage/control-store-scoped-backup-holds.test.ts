// openkit-test-platform: posix

import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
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

describe('control store scoped backup holds', () => {
  it('drains only matching posted ACKs and defers matching posts while a sibling progresses', async () => {
    const f = await poolFixture(2);
    const target = f.scope(0);
    const sibling = f.scope(1);
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => posted.mockRestore());
    const holds: Promise<() => void>[] = [];
    let acquired = false;
    const seams = getCoreWriteTestSeams();
    const targetHold = seams.pauseWorkerAt('after-commit-before-reply', {
      databaseKey: target.database,
      operation: 'write',
    });
    onTestFinished(() => targetHold.disarm());
    const original = f.client.write(target.database, nativeRequest('before-hold'));
    const originalSettled = Promise.allSettled([original]);
    let deferred: Promise<unknown> | undefined;
    try {
      await targetHold.reached;
      const pause = f.client.pauseForDataRootBackup(target.database).then((resume) => {
        acquired = true;
        return resume;
      });
      holds.push(pause);
      deferred = f.client.write(target.database, nativeRequest('during-hold'));
      void deferred.catch(() => {});
      await expect(
        f.client
          .write(sibling.database, nativeRequest('healthy'))
          .then((outcome) => outcome.results)
      ).resolves.toHaveLength(1);
      expect(acquired).toBe(false);
      expect(nativeRequests(target.path)).toEqual(['before-hold']);
      expect(
        posted.mock.calls.filter(
          ([request]) => request.database === target.database && request.operation === 'write'
        )
      ).toHaveLength(1);
      targetHold.release();
      targetHold.disarm();
      await original;
      const resume = await pause;
      expect(acquired).toBe(true);
      expect(nativeRequests(target.path)).toEqual(['before-hold']);
      resume();
      await deferred;

      // Arm the same real ACK cutpoint on the sibling; it must not join the target's drain.
      const siblingHold = seams.pauseWorkerAt('after-commit-before-reply', {
        databaseKey: sibling.database,
        operation: 'write',
      });
      onTestFinished(() => siblingHold.disarm());
      let siblingSettled = false;
      const siblingWrite = f.client.write(sibling.database, nativeRequest('sibling-held'));
      void siblingWrite.then(
        () => {
          siblingSettled = true;
        },
        () => {
          siblingSettled = true;
        }
      );
      try {
        await siblingHold.reached;
        const targetPause = f.client.pauseForDataRootBackup(target.database);
        holds.push(targetPause);
        await targetPause;
        expect(siblingSettled).toBe(false);
        expect(nativeRequests(sibling.path)).toContain('sibling-held');
      } finally {
        siblingHold.release();
        siblingHold.disarm();
        await Promise.allSettled([siblingWrite]);
      }
      expect(siblingSettled).toBe(true);
      await expect(siblingWrite.then((outcome) => outcome.results)).resolves.toHaveLength(1);
    } finally {
      targetHold.release();
      targetHold.disarm();
      for (const hold of holds) (await hold)();
      await originalSettled;
      await Promise.allSettled(deferred === undefined ? [] : [deferred]);
    }
  });

  it('refuses the interrupted hold and admits a new hold after exit without replaying posted or deferred writes', async () => {
    const workersByCommand = new Map<string, NativeWorker>();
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
        }
      }
      return (
        originalPost as (this: NativeWorker, value: unknown, ...args: unknown[]) => void
      ).call(this, frame, ...rest);
    });
    onTestFinished(() => posted.mockRestore());
    const f = await poolFixture(2);
    const target = f.scope(0);
    const sibling = f.scope(1);
    const seams = getCoreWriteTestSeams();
    const hold = seams.pauseWorkerAt('after-commit-before-reply', {
      databaseKey: target.database,
      operation: 'write',
    });
    onTestFinished(() => hold.disarm());
    const checkOriginal = observeLostWrite(target.database);
    const original = f.client
      .write(target.database, nativeRequest('committed-before-loss'), undefined, {
        originalKey: { kind: 'receipt', scope: target.database, key: 'committed-before-loss' },
      })
      .catch((error: unknown) => error);
    let pause: Promise<unknown> | undefined;
    let deferred: Promise<unknown> | undefined;
    try {
      const paused = await hold.reached;
      pause = f.client.pauseForDataRootBackup(target.database).catch((error: unknown) => error);
      deferred = f.client
        .write(target.database, nativeRequest('never-posted'))
        .catch((error: unknown) => error);
      const targetWorker = workersByCommand.get(`${paused.databaseKey}\u0000${paused.commandId}`);
      if (!targetWorker) {
        throw new Error(`No posted worker recorded for ${paused.databaseKey}#${paused.commandId}.`);
      }
      await targetWorker.terminate();
      await seams.awaitWorkerExit(paused.hostIncarnation);
      hold.disarm();
      expect(await original).toMatchObject({ code: 'unavailable', commit: 'unknown' });
      expect(await pause).toMatchObject({ code: 'unavailable' });
      expect(await deferred).toMatchObject({ code: 'unavailable', commit: 'not-committed' });
      await checkOriginal(f.client, true);
      const resumed = await f.client.pauseForDataRootBackup(target.database);
      resumed();
      expect(seams.isHostIsolated(paused.hostIndex)).toBe(false);
      await expect(
        f.client
          .write(sibling.database, nativeRequest('healthy-after-loss'))
          .then((outcome) => outcome.results)
      ).resolves.toHaveLength(1);
      expect(nativeRequests(target.path)).toEqual(['committed-before-loss']);
      expect(
        posted.mock.calls.filter(
          ([request]) => request.database === target.database && request.operation === 'write'
        )
      ).toHaveLength(1);
      expect(getControlStoreWorkerClient()).toBe(f.client);
    } finally {
      hold.release();
      hold.disarm();
      const held = await pause;
      if (typeof held === 'function') held();
      await Promise.allSettled(deferred === undefined ? [original] : [original, deferred]);
    }
  });

  it('orders same-database holds FIFO and excludes other work only when the global backup drains or holds', async () => {
    const f = await poolFixture(3);
    const target = f.scope(0);
    const sibling = f.scope(1);
    const other = f.scope(2);
    const holds: Promise<() => void>[] = [];
    const queued: Promise<unknown>[] = [];
    const first = f.client.pauseForDataRootBackup(target.database);
    holds.push(first);
    const releaseFirst = await first;
    let secondAcquired = false;
    let globalAcquired = false;
    let laterTargetAcquired = false;
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => posted.mockRestore());
    const writes = (database: string) =>
      posted.mock.calls.filter(
        ([frame]) => frame.database === database && frame.operation === 'write'
      );
    try {
      const second = f.client.pauseForDataRootBackup(target.database).then((resume) => {
        secondAcquired = true;
        return resume;
      });
      holds.push(second);
      const independent = f.client.pauseForDataRootBackup(sibling.database);
      holds.push(independent);
      const releaseIndependent = await independent;
      expect(secondAcquired).toBe(false);
      const global = f.client.pauseForDataRootBackup().then((resume) => {
        globalAcquired = true;
        return resume;
      });
      holds.push(global);
      // A waiting global ticket holds nothing; the unrelated database remains writable.
      const otherWrite = f.client.write(other.database, nativeRequest('during-wait'));
      queued.push(otherWrite);
      await expect(otherWrite.then((outcome) => outcome.results)).resolves.toHaveLength(1);
      expect(writes(other.database)).toHaveLength(1);
      expect(globalAcquired).toBe(false);
      expect(secondAcquired).toBe(false);
      releaseFirst();
      const releaseSecond = await second;
      releaseFirst();
      releaseIndependent();
      await nextTurn();
      expect(globalAcquired).toBe(false);
      releaseSecond();
      const resumeGlobal = await global;
      const laterTarget = f.client.pauseForDataRootBackup(target.database).then((resume) => {
        laterTargetAcquired = true;
        return resume;
      });
      holds.push(laterTarget);
      const laterSibling = f.client.pauseForDataRootBackup(sibling.database);
      holds.push(laterSibling);
      const afterGlobal = f.client.write(other.database, nativeRequest('after-global'));
      queued.push(afterGlobal);
      await nextTurn();
      expect(laterTargetAcquired).toBe(false);
      expect(writes(other.database)).toHaveLength(1);
      resumeGlobal();
      await Promise.all([laterTarget, laterSibling]);
      await expect(afterGlobal.then((outcome) => outcome.results)).resolves.toHaveLength(1);
      expect(writes(other.database)).toHaveLength(2);
      const targetWrite = f.client.write(target.database, nativeRequest('after-local'));
      queued.push(targetWrite);
      await nextTurn();
      expect(writes(target.database)).toHaveLength(0);
    } finally {
      // Creation order is safe on assertion failure: each release lets its queued successor settle.
      for (const hold of holds) (await hold)();
      await Promise.allSettled(queued);
    }
    await expect(Promise.all(queued)).resolves.toHaveLength(3);
    expect(nativeRequests(target.path)).toEqual(['after-local']);
    expect(nativeRequests(other.path)).toEqual(['after-global', 'during-wait']);
  });
});
