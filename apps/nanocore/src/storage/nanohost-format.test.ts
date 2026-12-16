import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import {
  admitWorkerStorageContributor,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import { applyServerOwnerJournal } from './migrate.js';
import { isSandboxReadyByBinding } from './sandbox-allocation-read.js';

const require = createRequire(import.meta.url);

const now = '2026-11-21T00:00:00.000Z';

function fixture() {
  const sqlite = new Database(':memory:');
  onTestFinished(() => {
    sqlite.close();
  });
  applyServerOwnerJournal(sqlite, 'nanohost', () => new Database(':memory:'));
  sqlite
    .prepare(`INSERT INTO nanohost_runtime_targets (
    target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
    ready, fresh_empty, observed_at, slot_count, lifecycle_state
  ) VALUES ('target', 'identity', 'deployment', 1, 1, 1, 1, ?, 1, 'Online')`)
    .run(now);
  return { sqlite };
}

it('H1/H2: ready requires Online, but Online can await reattachment', () => {
  const { sqlite } = fixture();
  for (const state of ['Fenced', 'Unreachable']) {
    expect(() =>
      sqlite.prepare('UPDATE nanohost_runtime_targets SET lifecycle_state = ?').run(state)
    ).toThrow('nanohost_ready_online');
  }
  expect(sqlite.prepare('UPDATE nanohost_runtime_targets SET ready = 0').run().changes).toBe(1);
});

it('S1/S4: validates the initial idle deadline and the closed Sandbox state sets', async () => {
  const { sqlite } = fixture();
  sqlite
    .prepare(`INSERT INTO sandbox_runtime_records (
    sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
    sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
    max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
    drain_state, cleanup_state, created_at, updated_at, idle_expires_at
  ) VALUES ('sandbox', 'target', 'epoch', 'binding', 'integration', 'compat', 'image', 'shared-worker',
    2, 2, 1, 'open', 'ready', 'accepting', 'clean', ?, ?, ?)`)
    .run(now, now, '2026-11-21T00:05:00.000Z');
  expect(isSandboxReadyByBinding(sqlite, 'binding')).toBe(true);
  sqlite.exec('UPDATE sandbox_runtime_records SET idle_expires_at = NULL');
  expect(isSandboxReadyByBinding(sqlite, 'binding')).toBe(false);
  sqlite.exec('UPDATE sandbox_runtime_records SET membership_revision = 1');
  expect(isSandboxReadyByBinding(sqlite, 'binding')).toBe(true);
  for (const update of [
    "lifecycle_state = 'cleaned'",
    "lifecycle_state = 'failed'",
    "health_state = 'invalid'",
    "drain_state = 'invalid'",
    "cleanup_state = 'unknown'",
    "lifecycle_state = 'lost'",
    "first_send_state = 'invalid'",
  ]) {
    expect(() => sqlite.exec(`UPDATE sandbox_runtime_records SET ${update}`)).toThrow('CHECK');
  }
  const dir = mkdtempSync(join(tmpdir(), 'openkit-nanohost-format-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'nanohost.sqlite');
  const fileDb = new Database(dbPath);
  try {
    applyServerOwnerJournal(fileDb, 'nanohost', () => new Database(':memory:'));
    fileDb
      .prepare(`INSERT INTO nanohost_runtime_targets (
      target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
      ready, fresh_empty, observed_at, slot_count, lifecycle_state
    ) VALUES ('target', 'identity', 'deployment', 1, 1, 1, 1, ?, 1, 'Online')`)
      .run(now);
    fileDb
      .prepare(`INSERT INTO sandbox_runtime_records (
      sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
      sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
      max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
      drain_state, cleanup_state, created_at, updated_at, idle_expires_at,
      stop_request_id, delete_repeat_count, first_send_state
    ) VALUES ('sandbox', 'target', 'epoch', 'binding', 'integration', 'compat', 'image', 'shared-worker',
      2, 2, 1, 'closing', 'ready', 'accepting', 'clean', ?, ?, '2026-11-21T00:05:00.000Z',
      'original', 1, 'unsent')`)
      .run(now, now);
  } finally {
    fileDb.close();
  }
  const worker = new Worker(
    `const { workerData } = require('node:worker_threads');
     const Database = require(workerData.sqlite);
     (async () => {
       const { reserveSandboxDeleteRepeatInTransaction } = await import(workerData.nativeModule);
       const db = new Database(workerData.dbPath);
       try {
         reserveSandboxDeleteRepeatInTransaction(db, {
           sandboxRuntimeId: 'sandbox',
           now: workerData.now,
           deleteRepeatSupported: true,
         });
       } finally {
         db.close();
       }
     })().catch((error) => {
       process.nextTick(() => {
         throw error;
       });
     });`,
    {
      eval: true,
      workerData: {
        dbPath,
        now,
        sqlite: require.resolve('better-sqlite3'),
        nativeModule:
          process.env.VITEST === 'true'
            ? pathToFileURL(
                join(tmpdir(), 'nanocore-worker', 'dist', 'storage', 'sandbox-allocation-native.js')
              ).href
            : new URL('../../dist/storage/sandbox-allocation-native.js', import.meta.url).href,
      },
    }
  );
  try {
    await expect(
      new Promise<void>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`))
        );
      })
    ).rejects.toThrow('contradicts the retained first send');
  } finally {
    await worker.terminate();
  }
});

it('V1/V2: a shared slot keeps the reservation contributor of only the attached generation', () => {
  const owner = fixture();
  const input = {
    workspaceId: 'workspace',
    runtimeTargetId: 'target',
    deploymentId: 'deployment',
    layout: {
      family: null,
      version: null,
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    responsibleUserId: 'user',
    purpose: 'work' as const,
    authorizeContributor: () => true,
    threadId: 'first',
    launchId: 'session-1',
    sandboxBindingRef: 'sandbox-1',
    now,
  };
  const initial = createWorkerStorageBinding(owner, input);
  const storageRef = initial.storageRef;
  expect(() => owner.sqlite.exec("UPDATE worker_storage_bindings SET state = 'abandoned'")).toThrow(
    'CHECK'
  );
  const attached = reserveWorkerStorageAttachment(owner, {
    ...input,
    storageRef,
    expectedRevision: initial.revision,
  });
  const second = {
    ...input,
    storageRef,
    expectedRevision: attached.revision,
    threadId: 'second',
    reuseWorkSlotRef: attached.currentWorkSlotRef!,
  };
  const shared = admitWorkerStorageContributor(owner, second);
  expect(shared.contributors).toHaveLength(2);
  expect(shared.contributors[1]?.workSlotRef).toBe(attached.currentWorkSlotRef);
  expect(shared).toMatchObject({ currentThreadId: 'first', reservationLaunchId: 'session-1' });
  expect(() =>
    owner.sqlite.exec(
      `UPDATE worker_storage_contributors SET reservation_launch_id = 'second' WHERE thread_id = 'second'`
    )
  ).toThrow('UNIQUE');
  const idle = releaseWorkerStorageAttachment(owner, {
    storageRef,
    expectedRevision: shared.revision,
    attachmentGeneration: shared.attachmentGeneration,
    sandboxBindingRef: input.sandboxBindingRef,
    cleanupProved: true,
  });
  expect(idle).toMatchObject({
    currentThreadId: null,
    reservationLaunchId: null,
    currentSandboxBindingRef: null,
  });
  reserveWorkerStorageAttachment(owner, {
    ...input,
    storageRef,
    expectedRevision: idle.revision,
    threadId: 'third',
    launchId: 'session-3',
    sandboxBindingRef: 'sandbox-2',
  });
  expect(getWorkerStorageBinding(owner, { storageRef })).toMatchObject({
    currentThreadId: 'third',
    reservationLaunchId: 'session-3',
    currentSandboxBindingRef: 'sandbox-2',
  });
  owner.sqlite.exec('DELETE FROM worker_storage_contributors WHERE attachment_generation = 2');
  expect(() => getWorkerStorageBinding(owner, { storageRef })).toThrow('reservation is invalid');
});
