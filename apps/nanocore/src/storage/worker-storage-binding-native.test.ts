// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { expect, it, onTestFinished } from 'vitest';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  markWorkerStorageAttachmentUnknown,
  prepareWorkerStorageContributor,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  selectWorkerStorageBinding,
} from '../runtime/worker-storage-binding-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';

/** Runs the first A4.1 identity predicate on the admitted Native writer and retained bytes. */
it('A4.1 retains a Core-issued Sandbox identity on a new association after FULL commit and reopen', async () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-a4-placement-'));
  const coreDb = openCoreDb(root);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const admitted = await openAdmittedTestNanoHost(coreDb);
  const path = serverStoragePath(root, 'nanohost');
  const now = '2026-11-20T00:00:00.000Z';
  const targetId = 'fixture-a4-target';
  const sqlite = new Database(path, { fileMustExist: true });
  try {
    sqlite
      .prepare(`INSERT INTO nanohost_runtime_targets (
      target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
      ready, fresh_empty, physical_epoch, observed_at, slot_count
    ) VALUES (?, ?, 'fixture-a4-deployment', 1, 1, 1, 1, ?, ?, 1)`)
      .run(targetId, testEntityId('host', 'a4-host'), testEntityId('hepoch', 'a4-origin'), now);
  } finally {
    sqlite.close();
  }
  const storageRef = testEntityId('wst', 'a4-storage');
  const facts = {
    kind: 'create-and-reserve' as const,
    agentSessionId: testEntityId('as', 'a4-session'),
    deploymentId: 'fixture-a4-deployment',
    expectedRevision: 1,
    layout: {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
    now,
    purpose: 'work' as const,
    responsibleUserId: testEntityId('usr', 'a4-user'),
    runtimeTargetId: targetId,
    storageRef,
    threadId: testEntityId('th', 'a4-thread'),
    workspaceId: testEntityId('ws', 'a4-workspace'),
  };
  const userId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: facts.workspaceId, ownerUserId: userId });
  const workspace = openWorkspaceDb(root, facts.workspaceId);
  try {
    applyScopedMigrations(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const entry = await createTestQueueEntry(coreDb, {
    workspaceId: facts.workspaceId,
    threadId: facts.threadId,
    backendId: 'nanohost',
    queueEntryId: 'queue-a4-placement',
    requestedAgentId: 'agent_worker',
    text: 'Reserve the original A4 storage association.',
    triggerActor: { kind: 'user', id: userId },
    turnId: testEntityId('tu', 'a4-turn'),
  });
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId: facts.workspaceId, contributors: [] },
    { ...facts, authorizeContributor: () => true },
    now,
    1
  );
  const reserved = await admitted.value.owner.writeStorageAttachment(
    {
      ...facts,
      authorizedContributorRefs: [contributor.contributorRef],
    },
    {
      attemptId: attempt.attemptId,
      verifyBeforePost: (handle) =>
        requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open' &&
        Boolean(
          handle
            .prepare(
              'SELECT 1 FROM nanohost_runtime_targets WHERE target_id = ? AND ready = 1 AND physical_epoch = ?'
            )
            .get(targetId, testEntityId('hepoch', 'a4-origin'))
        ),
    }
  );
  // The independent connection observes actual committed bytes, not a writer-return-only fixture.
  const reader = new Database(path, { fileMustExist: true, readonly: true });
  let row: Record<string, unknown>;
  try {
    row = reader
      .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
      .get(storageRef) as Record<string, unknown>;
    expect(row).toMatchObject({
      storage_ref: storageRef,
      state: 'reserved',
      attachment_generation: 1,
    });
    expect(
      reader
        .prepare('SELECT count(*) AS count FROM worker_storage_contributors WHERE storage_ref = ?')
        .get(storageRef)
    ).toEqual({ count: 1 });
  } finally {
    reader.close();
  }
  await shutdownControlStoreWorkerClient();
  const reopened = new Database(path, { fileMustExist: true, readonly: true });
  try {
    expect(
      reopened
        .prepare('SELECT * FROM worker_storage_bindings WHERE storage_ref = ?')
        .get(storageRef)
    ).toEqual(row);
    expect(row.sandbox_id).toEqual(
      expect.stringMatching(
        /^sbx_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      )
    );
    expect(reserved).toMatchObject({ sandboxId: row.sandbox_id });
  } finally {
    reopened.close();
  }
});

it('keeps an unproved attachment fenced across reopen while a disjoint binding can proceed', () => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-nanohost-storage-binding-'));
  const path = join(root, 'state.sqlite');
  const layout = {
    family: 'openkit-worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/workspace' }],
  };
  const factsFor = (scope: string) => ({
    agentSessionId: `session-${scope}`,
    authorizeContributor: () => true,
    deploymentId: 'fixture-deployment',
    expectedRevision: 1,
    layout,
    now: '2026-11-20T00:00:00.000Z',
    purpose: 'work' as const,
    responsibleUserId: 'fixture-user',
    runtimeTargetId: 'fixture-target',
    storageRef: `storage-${scope}`,
    threadId: `thread-${scope}`,
    workspaceId: `workspace-${scope}`,
  });
  const held = factsFor('held');
  const independent = factsFor('independent');

  let sqlite = new Database(path);
  try {
    sqlite.pragma('foreign_keys = ON');
    migrate(drizzle(sqlite), {
      migrationsFolder: fileURLToPath(
        new URL('../../drizzle/extensions/nanohost/', import.meta.url)
      ),
    });
    sqlite
      .prepare(`INSERT INTO nanohost_runtime_targets (
      target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
      ready, fresh_empty, observed_at, slot_count
    ) VALUES ('fixture-target', 'fixture-identity', 'fixture-deployment', 1, 1, 1, 1, ?, 1)`)
      .run(held.now);
    createWorkerStorageBinding({ sqlite }, held);
    sqlite.exec(`CREATE TEMP TRIGGER refuse_contributor BEFORE INSERT ON worker_storage_contributors
      BEGIN SELECT RAISE(ABORT, 'fixture contributor write failed'); END`);
    expect(() => reserveWorkerStorageAttachment({ sqlite }, held)).toThrow(
      'fixture contributor write failed'
    );
    expect(getWorkerStorageBinding({ sqlite }, held)).toMatchObject({
      attachmentGeneration: 0,
      contributors: [],
      revision: 1,
      state: 'idle',
    });
    sqlite.exec('DROP TRIGGER refuse_contributor');

    const reserved = reserveWorkerStorageAttachment({ sqlite }, held);
    const attachment = {
      attachmentGeneration: reserved.attachmentGeneration,
      expectedRevision: reserved.revision,
      storageRef: held.storageRef,
    };
    expect(() =>
      markWorkerStorageAttachmentUnknown(
        { sqlite },
        {
          ...attachment,
          attachmentGeneration: reserved.attachmentGeneration + 1,
        }
      )
    ).toThrow('Worker storage revision changed.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(reserved);
    const retained = markWorkerStorageAttachmentUnknown({ sqlite }, attachment);
    expect(retained).toMatchObject({
      attachmentGeneration: 1,
      contributors: [{ attachmentGeneration: 1, storageRef: held.storageRef }],
      state: 'unknown',
    });

    sqlite.close();
    sqlite = new Database(path, { fileMustExist: true });
    sqlite.pragma('foreign_keys = ON');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);
    expect(() =>
      selectWorkerStorageBinding(
        { sqlite },
        {
          ...held,
          expectedRevision: retained.revision,
        }
      )
    ).toThrow('Worker storage is fenced.');
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        {
          ...attachment,
          cleanupProved: false,
          expectedRevision: retained.revision,
        }
      )
    ).toThrow('Worker storage cleanup is not proved.');

    createWorkerStorageBinding({ sqlite }, independent);
    const disjoint = reserveWorkerStorageAttachment({ sqlite }, independent);
    expect(disjoint).toMatchObject({
      attachmentGeneration: 1,
      contributors: [{ storageRef: independent.storageRef }],
      state: 'reserved',
    });
    expect(disjoint.targets[0]?.volumeRef).not.toBe(retained.targets[0]?.volumeRef);
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(retained);

    const idle = releaseWorkerStorageAttachment(
      { sqlite },
      { ...attachment, cleanupProved: true, expectedRevision: retained.revision, now: held.now }
    );
    expect(idle).toMatchObject({ currentAgentSessionId: null, state: 'idle' });
    const successorFacts = {
      ...held,
      agentSessionId: 'session-successor',
      expectedRevision: idle.revision,
      threadId: 'thread-successor',
    };
    expect(() =>
      reserveWorkerStorageAttachment(
        { sqlite },
        {
          ...successorFacts,
          authorizeContributor: (contributor) => contributor.threadId === held.threadId,
        }
      )
    ).toThrow('Worker storage contributor is not currently authorized.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(idle);

    const successor = reserveWorkerStorageAttachment(
      { sqlite },
      {
        ...successorFacts,
        authorizeContributor: (contributor) =>
          contributor.threadId === held.threadId ||
          contributor.threadId === successorFacts.threadId,
      }
    );
    expect(successor).toMatchObject({
      attachmentGeneration: retained.attachmentGeneration + 1,
      currentAgentSessionId: successorFacts.agentSessionId,
      state: 'reserved',
      targets: retained.targets,
    });
    expect(() =>
      releaseWorkerStorageAttachment(
        { sqlite },
        { ...attachment, cleanupProved: true, expectedRevision: successor.revision, now: held.now }
      )
    ).toThrow('Worker storage revision changed.');
    expect(getWorkerStorageBinding({ sqlite }, held)).toEqual(successor);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    if (sqlite.open) sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});
