// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { readRetainedBodyBytes } from '../test-support/retained-body-observation.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import * as dataRootBackup from './data-root-backup.js';
import { nativeProductScope } from './workspace-file-records.js';

describe('control store recovery seal', () => {
  it('reports a post-close recovery seal refusal and permits an explicit fresh opening', async () => {
    const root = mkdtempSync(join(tmpdir(), 'control-recovery-seal-refusal-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    });
    const client = getControlStoreWorkerClient();
    const store = await createDemoStore({ dataRoot: root });
    const turn = await store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Private recovery', {
      kind: 'user',
      id: FIXTURE_LOCAL_USER_ID,
    });
    const scope = nativeProductScope(root, turn.owner);
    const database = `workspace:${scope.path}`;
    const tree = join(root, 'workspaces', DEMO_WORKSPACE_ID);
    const before = store.listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID);
    const inode = statSync(scope.path).ino;
    expect(dataRootBackup.inventoryRegularFiles(tree).length).toBeGreaterThan(0);
    // Fault injection follows valid owner setup; inventory and sealing must refuse this link.
    const link = join(tree, 'forbidden-recovery-link');
    symlinkSync(scope.path, link);
    await expect(client.sealRecovery(database)).resolves.toBeNull();
    expect(statSync(scope.path).ino).toBe(inode);
    rmSync(link);
    await client.open({
      database,
      path: scope.path,
      dataRoot: root,
      productOwner: scope.owner,
      contentMount: scope.contentMount,
      create: false,
      initialize: 'workspace',
    });
    const item = await store.createItem({
      id: allocateEntityId('it'),
      owner: turn.owner,
      threadId: turn.threadId,
      turnId: turn.id,
      type: 'assistant-message',
      status: 'completed',
      text: 'Explicitly reopened after a seal refusal.',
      createdAt: turn.startedAt!,
      completedAt: turn.startedAt!,
    });
    expect(store.listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID)).toEqual([...before, item]);
    expect(statSync(scope.path).ino).toBe(inode);
  });

  it('seals recovery only after accepted Item publications and hashes the closed tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'control-recovery-seal-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    });
    const client = getControlStoreWorkerClient();
    const store = await createDemoStore({ dataRoot: root });
    const turn = await store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Private recovery', {
      kind: 'user',
      id: FIXTURE_LOCAL_USER_ID,
    });
    const scope = nativeProductScope(root, turn.owner);
    const database = `workspace:${scope.path}`;
    const tree = join(root, 'workspaces', DEMO_WORKSPACE_ID);
    const publish = (text: string) =>
      store.createItem({
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'assistant-message',
        status: 'completed',
        text,
        createdAt: turn.startedAt!,
        completedAt: turn.startedAt!,
      });
    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
      databaseKey: database,
      operation: 'item',
    });
    onTestFinished(() => pause.disarm());
    const first = publish('Complete immutable recovery content.\n'.repeat(2048));
    await pause.reached;
    const second = publish('Accepted after the first publication, before its acknowledgement.');
    await nextTurn();
    let settled = false;
    const sealing = client.sealRecovery(database).then((digest) => {
      settled = true;
      return digest;
    });
    let settledWhileHeld: boolean;
    try {
      await nextTurn();
      settledWhileHeld = settled;
    } finally {
      pause.release();
      pause.disarm();
    }
    await Promise.allSettled([first, second, sealing]);
    expect(settledWhileHeld).toBe(false);
    const items = await Promise.all([first, second]);
    const digest = await sealing;
    // Same-Deployment Restore seals the complete post-close inventory before placement.
    const expected = createHash('sha256')
      .update(JSON.stringify(dataRootBackup.inventoryRegularFiles(tree)))
      .digest('hex');
    expect(digest).toBe(expected);
    expect(store.listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID)).toEqual(items);
    await client.open({
      database,
      path: scope.path,
      dataRoot: root,
      productOwner: scope.owner,
      contentMount: scope.contentMount,
      create: false,
      initialize: 'workspace',
    });
    const later = await publish('A new explicit opening can publish after the seal.');
    expect(store.listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID)).toEqual([...items, later]);
  });

  it('closes only after accepted same-Turn Item publications are durable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'control-close-publication-'));
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      rmSync(root, { recursive: true, force: true });
    });
    const client = getControlStoreWorkerClient();
    const store = await createDemoStore({ dataRoot: root });
    const turn = await store.createTurn(DEMO_WORKSPACE_ID, DEMO_THREAD_ID, 'Private close', {
      kind: 'user',
      id: FIXTURE_LOCAL_USER_ID,
    });
    const scope = nativeProductScope(root, turn.owner);
    const database = `workspace:${scope.path}`;
    const publish = (text: string) =>
      store.createItem({
        id: allocateEntityId('it'),
        owner: turn.owner,
        threadId: turn.threadId,
        turnId: turn.id,
        type: 'assistant-message',
        status: 'completed',
        text,
        createdAt: turn.startedAt!,
        completedAt: turn.startedAt!,
      });
    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-commit-before-reply', {
      databaseKey: database,
      operation: 'item',
    });
    onTestFinished(() => pause.disarm());
    const first = publish('Complete immutable close content.\n'.repeat(2048));
    await pause.reached;
    const second = publish('Accepted after the first publication, before its acknowledgement.');
    await nextTurn();
    let closed = false;
    const closing = client.close(database).then(() => {
      closed = true;
    });
    let closedWhileHeld: boolean;
    try {
      await nextTurn();
      closedWhileHeld = closed;
    } finally {
      pause.release();
      pause.disarm();
    }
    const outcomes = await Promise.allSettled([first, second, closing]);
    expect(closedWhileHeld).toBe(false);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
    const items = await Promise.all([first, second]);
    await closing;
    await client.open({
      database,
      path: scope.path,
      dataRoot: root,
      productOwner: scope.owner,
      contentMount: scope.contentMount,
      create: false,
      initialize: 'workspace',
    });
    expect(store.listThreadItems(DEMO_WORKSPACE_ID, DEMO_THREAD_ID)).toEqual(items);
    const reader = new Database(scope.path, { readonly: true, fileMustExist: true });
    try {
      reader.pragma('query_only = ON');
      const retained = reader
        .prepare(
          "SELECT content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
        )
        .pluck()
        .all(turn.id) as string[];
      expect(retained).toHaveLength(items.length);
      expect(
        retained.map((json) => readRetainedBodyBytes(scope.contentMount.root, JSON.parse(json)))
      ).toEqual(items.map((item) => Buffer.from(JSON.stringify(writeRetainedV1(item)), 'utf8')));
    } finally {
      reader.close();
    }
  });
});
