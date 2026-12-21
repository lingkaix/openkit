// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { FsStore } from '../lib/store.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { readRetainedBodyBytes } from '../test-support/retained-body-observation.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { CONTROL_WORKER_LIMITS } from './control-store-worker-protocol.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { createDataRootAdminOperationImplementations } from './data-root-admin-operations.js';
import * as dataRootBackup from './data-root-backup.js';
import { coreDbPath, userDbPath, workspaceDbPath } from './fs-layout.js';
import {
  metadata,
  observeLostWrite,
  pauseFixturePublishers,
  standaloneUserFixture,
} from './test-support/control-store-pool.fixture.js';
import { nativeProductScope } from './workspace-file-records.js';

function count(path: string): number {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return reader.prepare('SELECT count(*) FROM thread_read_receipts').pluck().get() as number;
  } finally {
    reader.close();
  }
}

describe('control store backup capture', () => {
  it('holds backup copying until native acknowledgement and captures the complete Item closure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'control-backup-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
      rmSync(`${root}.backups`, { recursive: true, force: true });
    });
    const store = await createDemoStore({ dataRoot: root });
    const turn = await store.createTurn(
      DEMO_WORKSPACE_ID,
      DEMO_THREAD_ID,
      'Capture the acknowledged result.',
      { kind: 'user', id: FIXTURE_LOCAL_USER_ID }
    );
    const capture = vi.spyOn(dataRootBackup, 'writeHotDataRootBackup');
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => {
      capture.mockRestore();
      posted.mockRestore();
    });
    const database = `workspace:${workspaceDbPath(root, DEMO_WORKSPACE_ID)}`;
    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
      databaseKey: database,
      operation: 'item',
    });
    onTestFinished(() => pause.disarm());
    let acknowledged = false;
    const publication = store
      .createItem({
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'assistant-message',
        status: 'completed',
        text: 'Exact immutable backup bytes.\n',
        createdAt: turn.startedAt!,
        completedAt: turn.startedAt!,
      })
      .then((item) => {
        acknowledged = true;
        return item;
      });
    await pause.reached;
    expect(posted).toHaveBeenCalled();
    expect(acknowledged).toBe(false);
    const operations = createDataRootAdminOperationImplementations(
      root,
      undefined,
      pauseFixturePublishers
    );
    const backup = operations['backup.create']();
    let copiesWhileHeld = -1;
    let destinationWhileHeld = true;
    try {
      await nextTurn();
      copiesWhileHeld = capture.mock.calls.length;
      destinationWhileHeld = existsSync(`${root}.backups`);
    } finally {
      pause.release();
      pause.disarm();
    }
    // Settle both real owners so a failed ordering check leaves no in-flight request.
    await Promise.allSettled([publication, backup]);
    expect(copiesWhileHeld).toBe(0);
    expect(destinationWhileHeld).toBe(false);
    const item = await publication;
    const result = await backup;
    expect(acknowledged).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
    const backupRoot = join(`${root}.backups`, result.backupId);
    const verified = dataRootBackup.verifyDataRootBackupManifest({ backupRoot });
    expect(verified.manifest).toEqual(result.manifest);
    expect(operations['backup.verify']({ backupId: result.backupId }).manifest).toEqual(
      result.manifest
    );
    expect(
      new FsStore({ dataRoot: backupRoot }).listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID)
    ).toEqual([item]);
    for (const path of [coreDbPath(backupRoot), workspaceDbPath(backupRoot, DEMO_WORKSPACE_ID)]) {
      const reader = new Database(path, { readonly: true, fileMustExist: true });
      try {
        expect(reader.pragma('quick_check', { simple: true })).toBe('ok');
      } finally {
        reader.close();
      }
    }
    const reader = new Database(workspaceDbPath(backupRoot, DEMO_WORKSPACE_ID), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const entries = reader
        .prepare('SELECT content_json FROM control_product_entries ORDER BY sequence')
        .pluck()
        .all() as string[];
      expect(entries.length).toBeGreaterThan(0);
      const scope = nativeProductScope(backupRoot, turn.owner);
      for (const json of entries) {
        const content = JSON.parse(json);
        const bytes = readRetainedBodyBytes(scope.contentMount.root, content);
        expect(bytes.length).toBe(content.byteLength);
        expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(
          content.reference.contentDigest
        );
      }
    } finally {
      reader.close();
    }
  });

  it('bounds capture waiters before posting and commits them only after backup resumes', async () => {
    const f = await standaloneUserFixture('data-root');
    onTestFinished(() => rmSync(`${f.root}.backups`, { recursive: true, force: true }));
    const posted = vi.spyOn(Worker.prototype, 'postMessage');
    onTestFinished(() => posted.mockRestore());
    const userPosts: string[] = [];
    const detachEntry = observeCoreWriteEntry((event) => {
      if (event.kind === 'post' && event.databaseKey === 'user') userPosts.push(event.operation);
    });
    onTestFinished(detachEntry);
    const capture = dataRootBackup.writeHotDataRootBackup;
    const operations = createDataRootAdminOperationImplementations(
      f.root,
      undefined,
      pauseFixturePublishers
    );
    const accepted: Promise<unknown>[] = [];
    let excess: Promise<unknown> | undefined;
    let postedDuringCapture = -1;
    let rowsDuringCapture = -1;
    const captureSpy = vi
      .spyOn(dataRootBackup, 'writeHotDataRootBackup')
      .mockImplementationOnce((input) => {
        accepted.push(f.client.write('user', metadata('after-capture')));
        for (let index = 1; index < CONTROL_WORKER_LIMITS.pendingTransitions; index += 1) {
          accepted.push(
            f.client.write('user', [{ mode: 'get', sql: 'SELECT 1 AS value', parameters: [] }])
          );
        }
        excess = f.client.write('user', metadata('excess')).catch((error: unknown) => error);
        postedDuringCapture = userPosts.length;
        rowsDuringCapture = count(f.path);
        return capture(input);
      });
    onTestFinished(() => captureSpy.mockRestore());
    const result = await operations['backup.create']();
    await Promise.all(accepted);
    expect(postedDuringCapture).toBe(0);
    expect(userPosts.length).toBeGreaterThanOrEqual(CONTROL_WORKER_LIMITS.pendingTransitions);
    expect(rowsDuringCapture).toBe(0);
    expect(await excess).toMatchObject({ code: 'busy', commit: 'not-committed' });
    expect(
      count(userDbPath(join(`${f.root}.backups`, result.backupId), FIXTURE_LOCAL_USER_ID))
    ).toBe(0);
    expect(count(f.path)).toBe(1);
    const userWriteHosts = posted.mock.calls.flatMap(([request], index) =>
      request.database === 'user' && request.operation === 'write'
        ? [posted.mock.contexts[index]]
        : []
    );
    expect(userWriteHosts).toHaveLength(CONTROL_WORKER_LIMITS.pendingTransitions);
    expect(new Set(userWriteHosts).size).toBe(1);
  });

  it('resumes native commands after a real backup capture failure', async () => {
    const f = await standaloneUserFixture('data-root');
    onTestFinished(() => rmSync(`${f.root}.backups`, { recursive: true, force: true }));
    writeFileSync(`${f.root}.backups`, 'The private backup destination is a file.');
    const userPosts: string[] = [];
    const detachEntry = observeCoreWriteEntry((event) => {
      if (event.kind === 'post' && event.databaseKey === 'user') userPosts.push(event.operation);
    });
    onTestFinished(detachEntry);
    const capture = dataRootBackup.writeHotDataRootBackup;
    let waiting: Promise<unknown> | undefined;
    let postedDuringCapture = -1;
    const captureSpy = vi
      .spyOn(dataRootBackup, 'writeHotDataRootBackup')
      .mockImplementationOnce((input) => {
        waiting = f.client.write('user', metadata('resumed')).then((outcome) => outcome.results);
        postedDuringCapture = userPosts.length;
        return capture(input);
      });
    onTestFinished(() => captureSpy.mockRestore());
    await expect(
      createDataRootAdminOperationImplementations(f.root, undefined, pauseFixturePublishers)[
        'backup.create'
      ]()
    ).rejects.toMatchObject({ code: 'data_root_backup_failed', status: 400 });
    expect(await waiting).toMatchObject([{ mode: 'run', changes: 1 }]);
    expect(postedDuringCapture).toBe(0);
    expect(userPosts.length).toBeGreaterThanOrEqual(1);
    await expect(
      f.client.write('user', metadata('later')).then((outcome) => outcome.results)
    ).resolves.toMatchObject([{ mode: 'run', changes: 1 }]);
    expect(count(f.path)).toBe(2);
  });

  it('keeps posted loss unknown and unposted backup waiters not committed without replay', async () => {
    const workersByCommand = new Map<string, NativeWorker>();
    const writeWorkers: NativeWorker[] = [];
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
          if (command.database === 'user' && frame.operation === 'write') {
            writeWorkers.push(this);
          }
        }
      }
      return (
        originalPost as (this: NativeWorker, value: unknown, ...args: unknown[]) => void
      ).call(this, frame, ...rest);
    });
    onTestFinished(() => posted.mockRestore());
    const f = await standaloneUserFixture('data-root');
    onTestFinished(() => rmSync(`${f.root}.backups`, { recursive: true, force: true }));
    const seams = getCoreWriteTestSeams();
    const hold = seams.pauseWorkerAt('after-commit-before-reply', {
      databaseKey: 'user',
      operation: 'write',
    });
    onTestFinished(() => hold.disarm());
    const checkOriginal = observeLostWrite('user');
    const original = f.client
      .write('user', metadata('committed-before-lost-ack'))
      .catch((error: unknown) => error);
    const paused = await hold.reached;
    expect(count(f.path)).toBe(1);
    const capture = vi.spyOn(dataRootBackup, 'writeHotDataRootBackup');
    onTestFinished(() => capture.mockRestore());
    const nativePauseEntered = Promise.withResolvers<void>();
    const pause = f.client.pauseForDataRootBackup.bind(f.client);
    const pauseSpy = vi
      .spyOn(f.client, 'pauseForDataRootBackup')
      .mockImplementationOnce((...args) => {
        const acquiring = pause(...args);
        nativePauseEntered.resolve();
        return acquiring;
      });
    onTestFinished(() => pauseSpy.mockRestore());
    const backup = createDataRootAdminOperationImplementations(
      f.root,
      undefined,
      pauseFixturePublishers
    )
      ['backup.create']()
      .catch((error: unknown) => error);
    // Wait for native pause entry before queueing the unposted backup waiter.
    await nativePauseEntered.promise;
    const waiting = f.client
      .write('user', metadata('never-posted'))
      .catch((error: unknown) => error);
    const failedWorker = workersByCommand.get(`${paused.databaseKey}\u0000${paused.commandId}`);
    if (!failedWorker) {
      throw new Error(`No posted worker recorded for ${paused.databaseKey}#${paused.commandId}.`);
    }
    await failedWorker.terminate();
    await seams.awaitWorkerExit(paused.hostIncarnation);
    hold.disarm();
    expect(await original).toMatchObject({ code: 'unavailable', commit: 'unknown' });
    expect(await waiting).toMatchObject({ code: 'unavailable', commit: 'not-committed' });
    expect(await backup).toMatchObject({ code: 'data_root_backup_failed', status: 400 });
    expect(capture).not.toHaveBeenCalled();
    expect(writeWorkers).toHaveLength(1);
    expect(count(f.path)).toBe(1);
    expect(getControlStoreWorkerClient()).toBe(f.client);
    await checkOriginal(f.client, false);
    await expect(f.client.write('user', metadata('new-write'))).resolves.toMatchObject({
      disposition: 'committed',
    });
    expect(writeWorkers).toHaveLength(2);
    expect(writeWorkers[1]).not.toBe(failedWorker);
    expect(count(f.path)).toBe(2);
  });
});
