import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker as NativeWorker, WorkerOptions } from 'node:worker_threads';
import { allocateEntityId, isRecord } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  isWorkspaceOperationAuthorized,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { admitCoreScheduler } from '../storage/control-store-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { requireTestNanoHostOwner } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  createSchedulerExecutionAttempt,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import { stageSchedulerStartInput } from './scheduler-input-staging.js';
import { workerStorageWorkSlotRef } from './worker-governance-turn-executor.js';
import {
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  createWorkerStorageBinding as seedStorageBinding,
} from './worker-storage-binding-records.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageBinding,
  listWorkerStorageBindings,
  markWorkerStorageAttachmentUnknown,
  markWorkerStoragePurgePending,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  selectWorkerStorageBinding,
  settleWorkerStoragePurge,
  type WorkerStorageContributor,
  type WorkerStorageLayout,
  workerStorageLayoutDigest,
  workerStorageScopeDigest,
} from './worker-storage-bindings.js';

const purgeRace = vi.hoisted(() => ({
  signal: undefined as SharedArrayBuffer | undefined,
  database: undefined as string | undefined,
  posted: undefined as (() => void) | undefined,
  queueEntryId: 'queue-purge-reference-race',
  posts: 0,
}));
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: WorkerOptions) {
        if (!purgeRace.signal) {
          super(filename, options);
        } else {
          // Observe the real successful reply after its covering FULL COMMIT.
          // No early message listener starts the port before native entry import.
          const prelude = `
            const { parentPort, workerData } = require('node:worker_threads');
            const post = parentPort.postMessage;
            const signal = new Int32Array(workerData.purgeRaceSignal);
            parentPort.postMessage = function(value, ...args) {
              if (value?.operation === 'transition' && value.status === 'ok' &&
                  value.result?.kind === 'queue' &&
                  value.result.entry.queueEntryId === workerData.purgeRaceQueueEntryId) {
                Atomics.store(signal, 0, 1);
                Atomics.notify(signal, 0);
              }
              return post.call(this, value, ...args);
            };
          `;
          const entry = options?.eval
            ? String(filename)
            : `import(${JSON.stringify(String(filename))});`;
          super(prelude + entry, {
            ...options,
            eval: true,
            workerData: {
              ...options?.workerData,
              purgeRaceSignal: purgeRace.signal,
              purgeRaceQueueEntryId: purgeRace.queueEntryId,
            },
          });
        }
      }
      override postMessage(...args: Parameters<NativeWorker['postMessage']>) {
        const message: unknown = args[0];
        let selected = false;
        if (
          isRecord(message) &&
          message.operation === 'transition' &&
          message.database === purgeRace.database &&
          isRecord(message.transition) &&
          message.transition.kind === 'scheduler-work' &&
          message.content instanceof ArrayBuffer
        ) {
          const input: unknown = JSON.parse(new TextDecoder().decode(message.content));
          selected =
            isRecord(input) &&
            isRecord(input.entry) &&
            input.entry.queueEntryId === purgeRace.queueEntryId;
        }
        super.postMessage(...args);
        if (selected) {
          purgeRace.posts += 1;
          purgeRace.posted?.();
        }
      }
    },
  };
});

const NOW = '2026-09-10T00:00:00.000Z';
const LAYOUT: WorkerStorageLayout = {
  family: 'openkit-worker',
  version: '1',
  uid: 1000,
  gid: 1000,
  workingDirectory: '/tmp/openkit-bootstrap',
  platform: { architecture: 'amd64', os: 'linux' },
  targets: [{ target: '/workspace' }, { target: '/sandbox' }],
};

const nativeFixtures = new Map<string, { sqlite: Database.Database }>();

function bindingDb(coreDb: CoreDb) {
  return nativeFixtures.get(coreDb.dataRoot)!;
}

/** Creates one migrated Core database with its configured NanoHost target. */
async function createCoreDb(): Promise<CoreDb> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-worker-storage-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    nativeFixtures.get(dataRoot)?.sqlite.close();
    nativeFixtures.delete(dataRoot);
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { force: true, recursive: true });
  });
  applyMigrations(coreDb);
  await openAdmittedTestNanoHost(coreDb);
  const sqlite = new Database(serverStoragePath(dataRoot, 'nanohost'), { fileMustExist: true });
  nativeFixtures.set(dataRoot, { sqlite });
  sqlite
    .prepare(
      `INSERT INTO nanohost_runtime_targets (
           target_id, identity_id, deployment_id, connection_generation,
           predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count
         ) VALUES ('target_1', 'identity_1', 'deployment_1', 1, 1, 1, 1, ?, ?, 1)`
    )
    .run(testEntityId('hepoch', 'worker-storage-bindings'), NOW);
  return coreDb;
}

/** Drains the native owner before closing the Main view of its Core database. */
async function closeCoreDb(coreDb: CoreDb): Promise<void> {
  await shutdownControlStoreWorkerClient();
  if (coreDb.sqlite.open) coreDb.sqlite.close();
}

/** Gives the attachment operation a real pending Core attempt and its acknowledged Workspace. */
async function admitAttachmentFixture(
  coreDb: CoreDb,
  input: { workspaceId: string; threadId: string },
  sandboxBindingRef = 'sandbox_1'
) {
  const { value } = await openAdmittedTestNanoHost(coreDb);
  const target = value.owner.readRuntimeTarget('target_1');
  if (target.state !== 'ready' || !target.value) throw new Error('Fixture target is unavailable.');
  const ownerUserId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: input.workspaceId, ownerUserId });
  const workspace = openWorkspaceDb(coreDb.dataRoot, input.workspaceId);
  try {
    applyScopedMigrations(workspace);
  } finally {
    workspace.sqlite.close();
  }
  const turnId = allocateEntityId('tu');
  const entry = await createTestQueueEntry(coreDb, {
    workspaceId: input.workspaceId,
    threadId: testEntityId('th', input.threadId),
    backendId: 'nanohost',
    queueEntryId: `queue-attachment-fixture-${turnId}`,
    requestedAgentId: 'agent_worker',
    text: 'Prepare an attachment for the original Workspace.',
    triggerActor: { kind: 'user', id: ownerUserId },
    turnId,
  });
  const attempt = createSchedulerExecutionAttempt(coreDb, {
    entry,
    preparationInput: { admission: entry },
  });
  const owner: AdmittedWorkerStorageAttachment = {
    attemptId: attempt.attemptId,
    target: target.value,
    read: value.owner.read,
    write: value.owner.writeStorageAttachment,
    placement: {
      createOperationId: `fixture-create-${turnId}`,
      createPayloadDigest: `sha256:${'a'.repeat(64)}`,
      createPrincipalRef: 'fixture-original-principal',
      createDeadline: '2099-09-10T01:00:00.000Z',
      providerGatewayRef: 'fixture-original-gateway',
      providerWorkspace: 'fixture-original-workspace',
      providerMappingVersion: 1,
      providerRequestUuid: null,
      projection: {
        sandboxBindingRef,
        sandboxIntegrationBindingRef: `integration-${sandboxBindingRef}`,
        sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
        imageDigest: `sha256:${'c'.repeat(64)}`,
        environmentClass: 'fixture',
        maxOpenSessions: 2,
        maxHarnesses: 2,
        maxActiveTurns: 1,
      },
    },
    authorizeContributor: allowContributor,
    isCurrentAttempt: () =>
      requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
  };
  return {
    owner,
    reserve: (input: Parameters<typeof reserveWorkerStorageAttachment>[1]) =>
      reserveWorkerStorageAttachment(coreDb, input, owner),
    activate: (input: Parameters<typeof activateWorkerStorageAttachment>[1]) =>
      activateWorkerStorageAttachment(coreDb, input, owner),
    // Exact-generation CAS is a Native predicate; public original-attempt checks have separate witnesses.
    activateNative: (input: Parameters<typeof activateWorkerStorageAttachment>[1]) =>
      value.owner.writeStorageAttachment(
        { ...input, kind: 'activate' },
        {
          attemptId: attempt.attemptId,
          verifyBeforePost: () =>
            requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
        }
      ),
    release: (input: Parameters<typeof releaseWorkerStorageAttachment>[1]) =>
      releaseWorkerStorageAttachment(
        coreDb,
        input,
        requireTestNanoHostOwner(coreDb).releaseIdleSandboxStorage
      ),
  };
}

/** Supplies the original reservation tuple for either a fixture seed or the API under test. */
function reservation(workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201', seed = 'fixture') {
  return {
    agentSessionId: `session_${seed}`,
    authorizeContributor: allowContributor,
    deploymentId: 'deployment_1',
    layout: LAYOUT,
    now: NOW,
    purpose: 'work' as const,
    responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
    runtimeTargetId: 'target_1',
    threadId: `thread_${seed}`,
    workspaceId,
  };
}

/** Creates never-materialized idle metadata; it contains no retired writer or contributor history. */
function createIdleBinding(coreDb: CoreDb, workspaceId?: string, seed?: string) {
  return seedStorageBinding(bindingDb(coreDb), reservation(workspaceId, seed));
}

/** Commits a first reservation and its original claim through the real admitted Native owner. */
async function createHeldBinding(
  coreDb: CoreDb,
  input: ReturnType<typeof reservation>,
  sandboxBindingRef = 'sandbox_1'
) {
  const attachment = await admitAttachmentFixture(coreDb, input, sandboxBindingRef);
  const reserved = await createAndReserveWorkerStorageAttachment(coreDb, input, attachment.owner);
  return { ...attachment, reserved };
}

/** Explicitly unimplemented: only A6.4's rereadable retirement sample can cross this boundary. */
async function qualifiedRetirementFixture(
  _held: NonNullable<ReturnType<typeof getWorkerStorageBinding>>
): Promise<NonNullable<ReturnType<typeof getWorkerStorageBinding>>> {
  throw new Error(
    'OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.'
  );
}

/** Allows every contributor in tests that are not exercising revocation. */
function allowContributor(_contributor: WorkerStorageContributor): boolean {
  return true;
}

/** Builds the exact selection facts for one binding revision. */
function selection(binding: ReturnType<typeof createIdleBinding>) {
  return {
    authorizeContributor: allowContributor,
    expectedRevision: binding.revision,
    layout: LAYOUT,
    purpose: 'work' as const,
    responsibleUserId: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
    storageRef: binding.storageRef,
    threadId: 'thread_1',
    workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
  };
}

describe('Worker storage bindings', () => {
  it('refuses purge when a native Scheduler reference commits after the authentic absence callback', async () => {
    await shutdownControlStoreWorkerClient();
    const coreDb = await createCoreDb();
    const userId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', 'purge-reference-race');
    const threadId = testEntityId('th', 'purge-reference-race');
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    purgeRace.database = `core:${coreDb.sqlite.name}`;
    purgeRace.signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    purgeRace.posts = 0;
    const signal = new Int32Array(purgeRace.signal);
    let blocker: CoreDb | undefined;
    let admission: ReturnType<typeof admitCoreScheduler> | undefined;
    try {
      // Purge starts from owner-created idle metadata, not an unproved detach or retained-writer history.
      const idle = seedStorageBinding(bindingDb(coreDb), {
        deploymentId: 'deployment_1',
        layout: LAYOUT,
        now: NOW,
        runtimeTargetId: 'target_1',
        workspaceId,
      });
      const requestId = 'request-purge-reference-race';
      const turnId = testEntityId('tu', 'purge-reference-race');
      const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        applyScopedMigrations(workspaceDb);
      } finally {
        workspaceDb.sqlite.close();
      }
      const inputRef = await stageSchedulerStartInput(
        coreDb.dataRoot,
        { workspaceId, threadId, turnId },
        requestId,
        'Preserve the selected Worker storage.'
      );
      // The baseline fixture admitted the owner before the race fault was armed.
      await shutdownControlStoreWorkerClient();
      const nativeOwner = (await openAdmittedTestNanoHost(coreDb)).value.owner;
      blocker = openCoreDb(coreDb.dataRoot);
      blocker.sqlite.exec('BEGIN IMMEDIATE');
      const posted = new Promise<void>((resolve) => {
        purgeRace.posted = resolve;
      });
      admission = admitCoreScheduler(coreDb, {
        mode: 'create',
        entry: {
          backendId: 'nanohost',
          queueEntryId: purgeRace.queueEntryId,
          requestId,
          requestedAgentId: 'agent_worker',
          timestamp: NOW,
          triggerActor: { kind: 'user', id: userId },
          workspaceId,
          threadId,
          turnId,
          inputRef,
          workerStorageChoice: {
            kind: 'selected',
            storageRef: idle.storageRef,
            expectedRevision: idle.revision,
            purpose: 'work',
            goalId: null,
            taskId: null,
          },
        },
      });
      void admission.catch(() => undefined);
      await Promise.race([
        posted,
        admission.then(() => {
          throw new Error('Scheduler admission completed before its post was observed.');
        }),
      ]);
      let referenceChecks = 0;
      const actor = { kind: 'local' as const, userId };
      const disposition = await markWorkerStoragePurgePending(
        coreDb,
        {
          authorizePurge: () => {
            requireCurrentDeploymentAdmin(coreDb, actor);
            return isWorkspaceOperationAuthorized(coreDb, actor, workspaceId, {
              authentication: 'deployment-admin',
              mutating: true,
              policyOperation: 'workspace.configure',
            });
          },
          expectedRevision: idle.revision,
          hasSurvivingReferences: () => {
            referenceChecks += 1;
            const hasReference = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
              workspaceId,
              statuses: ['queued', 'denied', 'admitted'],
            }).some(
              (entry) =>
                entry.workerStorageChoice?.kind === 'selected' &&
                entry.workerStorageChoice.storageRef === idle.storageRef
            );
            expect(hasReference).toBe(false);
            blocker!.sqlite.exec('COMMIT');
            // Main must wait synchronously here so the callback returns its genuine
            // earlier observation only after the actual native admission commits.
            const waited = Atomics.wait(signal, 0, 0, 10_000);
            if (waited === 'timed-out')
              throw new Error('The genuine Scheduler FULL reply was not observed.');
            expect(Atomics.load(signal, 0)).toBe(1);
            return hasReference;
          },
          storageRef: idle.storageRef,
        },
        nativeOwner.reserveStoragePurge
      ).then(
        (binding) => ({ kind: 'fulfilled' as const, binding }),
        (error: unknown) => ({ kind: 'rejected' as const, error })
      );
      expect(
        referenceChecks,
        disposition.kind === 'rejected' ? String(disposition.error) : disposition.kind
      ).toBe(1);
      const queued = await admission;
      if (queued.kind !== 'queue')
        throw new Error('The real Scheduler did not retain its queue entry.');
      expect(purgeRace.posts).toBe(1);
      // Persistent Worker Volumes forbids purge while future work references it.
      // Soft assertions retain the OLD counterexample and its cold durable state.
      expect.soft(disposition.kind).toBe('rejected');
      if (disposition.kind === 'rejected')
        expect(disposition.error).toMatchObject({ code: 'purge_blocked' });
      expect
        .soft(getWorkerStorageBinding(bindingDb(coreDb), { storageRef: idle.storageRef }))
        .toEqual(idle);
      expect(requireSchedulerAdmissionEntry(coreDb, purgeRace.queueEntryId)).toEqual(queued.entry);
      await closeCoreDb(coreDb);
      const reopened = openCoreDb(coreDb.dataRoot);
      try {
        expect
          .soft(getWorkerStorageBinding(bindingDb(reopened), { storageRef: idle.storageRef }))
          .toEqual(idle);
        expect(requireSchedulerAdmissionEntry(reopened, purgeRace.queueEntryId)).toEqual(
          queued.entry
        );
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      if (blocker?.sqlite.inTransaction) blocker.sqlite.exec('ROLLBACK');
      if (blocker?.sqlite.open) blocker.sqlite.close();
      await admission?.catch(() => undefined);
      await closeCoreDb(coreDb);
      purgeRace.signal = undefined;
      purgeRace.database = undefined;
      purgeRace.posted = undefined;
      purgeRace.posts = 0;
    }
  });

  it('creates and reserves one association atomically through the native owner', async () => {
    let coreDb = await createCoreDb();
    const dataRoot = coreDb.dataRoot;
    try {
      const input = reservation(undefined, 'atomic');
      const { owner } = await admitAttachmentFixture(coreDb, input);
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      const reserved = await createAndReserveWorkerStorageAttachment(coreDb, input, owner);

      expect(reserved).toMatchObject({
        attachmentGeneration: 1,
        contributors: [
          expect.objectContaining({
            attachmentGeneration: 1,
            threadId: 'thread_atomic',
          }),
        ],
        revision: 2,
        state: 'reserved',
      });
      const key = { admissionAttemptId: owner.attemptId };
      const original = getWorkerStorageParticipant(bindingDb(coreDb), key);
      expect(original).toMatchObject({
        storageRef: reserved.storageRef,
        attachmentGeneration: 1,
        agentSessionId: input.agentSessionId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        workSlotRef: reserved.contributors[0]!.workSlotRef,
        contributorRef: reserved.contributors[0]!.contributorRef,
        admissionAttemptId: owner.attemptId,
        releaseProofRef: null,
      });
      await closeCoreDb(coreDb);
      coreDb = openCoreDb(dataRoot);
      const reopened = new Database(serverStoragePath(dataRoot, 'nanohost'), {
        fileMustExist: true,
        readonly: true,
      });
      try {
        expect(getWorkerStorageParticipant({ sqlite: reopened }, key)).toEqual(original);
      } finally {
        reopened.close();
      }
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: reserved.storageRef })
      ).toEqual(reserved);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('publishes an existing binding reservation through the native owner while Main is query-only', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb);
      const input = {
        ...selection(binding),
        agentSessionId: 'session_native_owner',
        runtimeTargetId: 'target_1',
      };
      const { owner } = await admitAttachmentFixture(coreDb, input);
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      const reserved = await reserveWorkerStorageAttachment(coreDb, input, owner);

      expect(reserved).toMatchObject({
        attachmentGeneration: binding.attachmentGeneration + 1,
        revision: binding.revision + 1,
        state: 'reserved',
        storageRef: binding.storageRef,
      });
      expect(reserved.contributors.at(-1)).toMatchObject({ threadId: 'thread_1' });
      expect(
        getWorkerStorageParticipant(bindingDb(coreDb), { admissionAttemptId: owner.attemptId })
      ).toMatchObject({
        storageRef: binding.storageRef,
        attachmentGeneration: reserved.attachmentGeneration,
        agentSessionId: input.agentSessionId,
        workspaceId: input.workspaceId,
        threadId: input.threadId,
        workSlotRef: reserved.contributors[0]!.workSlotRef,
        contributorRef: reserved.contributors[0]!.contributorRef,
        admissionAttemptId: owner.attemptId,
        releaseProofRef: null,
      });
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(reserved);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('preserves the original held slot and admits a second contributor on a different slot', async () => {
    const coreDb = await createCoreDb();
    try {
      const {
        reserved,
        activate,
        owner: originalOwner,
      } = await createHeldBinding(
        coreDb,
        reservation(undefined, 'shared-owner'),
        'sandbox_shared_owner'
      );
      const attached = await activate({
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_shared_owner',
        storageRef: reserved.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      const database = bindingDb(coreDb);
      const originalKey = { admissionAttemptId: originalOwner.attemptId };
      const original = getWorkerStorageParticipant(database, originalKey)!;
      expect(original).toMatchObject({ workSlotRef: expect.any(String), releaseProofRef: null });
      const sharedContributor = {
        ...selection(attached),
        agentSessionId: 'session_shared_contributor',
        responsibleUserId: 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
        threadId: 'thread_shared_contributor',
      };
      const { owner } = await admitAttachmentFixture(coreDb, sharedContributor);
      const sharedKey = { admissionAttemptId: owner.attemptId };
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      await expect(
        admitWorkerStorageContributor(
          coreDb,
          {
            ...sharedContributor,
            reuseWorkSlotRef: original.workSlotRef,
          },
          owner
        )
      ).rejects.toMatchObject({ code: 'occupied' });
      expect(getWorkerStorageBinding(database, attached)).toEqual(attached);
      expect(getWorkerStorageParticipant(database, originalKey)).toEqual(original);
      expect(getWorkerStorageParticipant(database, sharedKey)).toBeNull();

      const admitted = await admitWorkerStorageContributor(coreDb, sharedContributor, owner);
      const contributor = admitted.contributors.find(
        ({ threadId }) => threadId === sharedContributor.threadId
      )!;
      expect(admitted.contributors).toHaveLength(2);
      expect(contributor).toMatchObject({
        responsibleUserId: sharedContributor.responsibleUserId,
        threadId: sharedContributor.threadId,
        workSlotRef: expect.any(String),
      });
      expect(contributor.workSlotRef).not.toBe(original.workSlotRef);
      expect(getWorkerStorageParticipant(database, originalKey)).toEqual(original);
      expect(getWorkerStorageParticipant(database, sharedKey)).toMatchObject({
        storageRef: attached.storageRef,
        attachmentGeneration: attached.attachmentGeneration,
        agentSessionId: sharedContributor.agentSessionId,
        workspaceId: sharedContributor.workspaceId,
        threadId: sharedContributor.threadId,
        workSlotRef: contributor.workSlotRef,
        contributorRef: contributor.contributorRef,
        admissionAttemptId: owner.attemptId,
        releaseProofRef: null,
      });
      expect(admitted).toMatchObject({
        attachmentGeneration: attached.attachmentGeneration,
        currentSandboxBindingRef: attached.currentSandboxBindingRef,
        state: 'attached',
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses a contributor whose authority changes after the native owner opens', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb, undefined, 'revoked');
      const before = getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef });
      let authorityChecks = 0;
      const input = {
        ...selection(binding),
        agentSessionId: 'session_revoked',
        authorizeContributor: () => {
          authorityChecks += 1;
          return false;
        },
        runtimeTargetId: 'target_1',
      };
      const { owner } = await admitAttachmentFixture(coreDb, input);
      coreDb.sqlite.exec('PRAGMA query_only = ON');

      await expect(reserveWorkerStorageAttachment(coreDb, input, owner)).rejects.toMatchObject({
        code: 'authorization_denied',
      });

      expect(authorityChecks).toBe(1);
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(before);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('writes v1 storage and reads inert target additions without changing retained identity', async () => {
    const coreDb = await createCoreDb();
    try {
      const original = createIdleBinding(coreDb);
      const retained = JSON.stringify(
        original.targets.map((target) => ({
          ...target,
          description: { note: 'volume annotation' },
        }))
      );
      bindingDb(coreDb)
        .sqlite.prepare('UPDATE worker_storage_bindings SET targets_json = ? WHERE storage_ref = ?')
        .run(retained, original.storageRef);
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
      ).toEqual(original);
      expect(
        bindingDb(coreDb)
          .sqlite.prepare(
            'SELECT schema_version AS schemaVersion, targets_json AS bytes FROM worker_storage_bindings WHERE storage_ref = ?'
          )
          .get(original.storageRef)
      ).toEqual({ schemaVersion: 1, bytes: retained });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('refuses an unknown storage version before target decode or attachment reservation', async () => {
    const coreDb = await createCoreDb();
    try {
      const original = createIdleBinding(coreDb);
      bindingDb(coreDb)
        .sqlite.prepare(`UPDATE worker_storage_bindings SET schema_version = 2,
        targets_json = '{' WHERE storage_ref = ?`)
        .run(original.storageRef);
      bindingDb(
        coreDb
      ).sqlite.exec(`CREATE TRIGGER reject_unsupported_storage_update BEFORE UPDATE ON worker_storage_bindings
        BEGIN SELECT RAISE(FAIL, 'Unsupported storage reached an UPDATE'); END`);
      expect(() =>
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
      ).toThrow('Unsupported retained record format.');
      expect(() =>
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: allowContributor,
          workspaceId: original.workspaceId,
        })
      ).toThrow('Unsupported retained record format.');
      await expect(
        reserveWorkerStorageAttachment(coreDb, {
          ...selection(original),
          agentSessionId: 'session_unknown_version',
          runtimeTargetId: original.runtimeTargetId,
        })
      ).rejects.toThrow('Unsupported retained record format.');
      expect(
        bindingDb(coreDb)
          .sqlite.prepare(`SELECT schema_version AS schemaVersion, targets_json, state, revision
        FROM worker_storage_bindings WHERE storage_ref = ?`)
          .get(original.storageRef)
      ).toEqual({
        schemaVersion: 2,
        targets_json: '{',
        state: original.state,
        revision: original.revision,
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it.each([
    { active: 'true' },
    { initialized: null },
    { target: 'relative-path' },
    { requiredFeatures: ['future-attachment'] },
  ])(
    'refuses invalid or unsupported required retained target semantics %# without changing bytes',
    async (change) => {
      const coreDb = await createCoreDb();
      try {
        const original = createIdleBinding(coreDb);
        const retained = JSON.stringify(
          original.targets.map((target) => ({ ...target, ...change }))
        );
        bindingDb(coreDb)
          .sqlite.prepare(
            'UPDATE worker_storage_bindings SET targets_json = ? WHERE storage_ref = ?'
          )
          .run(retained, original.storageRef);
        expect(() =>
          getWorkerStorageBinding(bindingDb(coreDb), { storageRef: original.storageRef })
        ).toThrow();
        expect(
          bindingDb(coreDb)
            .sqlite.prepare(
              'SELECT targets_json AS bytes FROM worker_storage_bindings WHERE storage_ref = ?'
            )
            .get(original.storageRef)
        ).toEqual({ bytes: retained });
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('refuses attachment generation exhaustion before changing storage or contributors', async () => {
    const coreDb = await createCoreDb();
    try {
      const initial = createIdleBinding(coreDb);
      bindingDb(coreDb)
        .sqlite.prepare(
          'UPDATE worker_storage_bindings SET attachment_generation = ? WHERE storage_ref = ?'
        )
        .run(Number.MAX_SAFE_INTEGER, initial.storageRef);
      const binding = getWorkerStorageBinding(bindingDb(coreDb), {
        storageRef: initial.storageRef,
      })!;
      const input = {
        ...selection(binding),
        agentSessionId: 'session_1',
        runtimeTargetId: 'target_1',
      };
      const { owner } = await admitAttachmentFixture(coreDb, input);
      await expect(reserveWorkerStorageAttachment(coreDb, input, owner)).rejects.toThrow(
        'attachment generation is exhausted'
      );
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: initial.storageRef })
      ).toEqual(binding);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('authorizes only the exact selected revision attached to a replaced Sandbox', async () => {
    const coreDb = await createCoreDb();
    try {
      const { reserved, activate } = await createHeldBinding(coreDb, {
        ...reservation(),
        agentSessionId: 'session_1',
        threadId: 'thread_1',
      });
      const binding = reserved;
      const attached = await activate({
        attachmentGeneration: reserved.attachmentGeneration,
        expectedRevision: reserved.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      });

      const acting = { ...selection(attached), agentSessionId: 'session_1' };
      expect(
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...acting,
          sandboxBindingRef: 'sandbox_1',
        })
      ).toMatchObject({ revision: attached.revision, state: 'attached' });
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...acting,
          expectedRevision: attached.revision - 1,
          sandboxBindingRef: 'sandbox_1',
        })
      ).toThrow('revision changed');
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...acting,
          sandboxBindingRef: 'sandbox_other',
        })
      ).toThrow('not attached to the Sandbox being replaced');
      expect(() =>
        authorizeAttachedWorkerStorageReplacement(bindingDb(coreDb), {
          ...acting,
          reuseWorkSlotRef: 'wsl_unrelated',
          sandboxBindingRef: 'sandbox_1',
        })
      ).toThrow('work slot is unavailable');
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('stores a host-verifiable layout and exposes only currently authorized candidates', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb);
      const canonical = JSON.stringify({
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/tmp/openkit-bootstrap',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/sandbox' }, { target: '/workspace' }],
      });
      expect(binding.layoutDigest).toBe(
        `sha256:${createHash('sha256').update(canonical).digest('hex')}`
      );
      expect(binding.scopeDigest).toBe(workerStorageScopeDigest(binding.workspaceId));
      expect(workerStorageLayoutDigest(LAYOUT)).toBe(binding.layoutDigest);
      expect(binding.targets.map(({ initialized, target }) => ({ initialized, target }))).toEqual([
        { initialized: false, target: '/sandbox' },
        { initialized: false, target: '/workspace' },
      ]);

      const attachment = await admitAttachmentFixture(coreDb, selection(binding));
      const reserved = await attachment.reserve({
        ...selection(binding),
        agentSessionId: 'session_1',
        runtimeTargetId: 'target_1',
      });
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: allowContributor,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toHaveLength(1);
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: () => false,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toEqual([]);
      expect(reserved.contributors).toHaveLength(1);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // Only post-retirement history is OPEN; all original history assertions remain below.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: stores a host-verifiable layout and exposes only currently authorized candidates after retirement',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const { reserved: originalHeld } = await createHeldBinding(coreDb, reservation());
        const binding = await qualifiedRetirementFixture(originalHeld);
        const canonical = JSON.stringify({
          family: 'openkit-worker',
          version: '1',
          uid: 1000,
          gid: 1000,
          workingDirectory: '/tmp/openkit-bootstrap',
          platform: { architecture: 'amd64', os: 'linux' },
          targets: [{ target: '/sandbox' }, { target: '/workspace' }],
        });
        expect(binding).toMatchObject({
          attachmentGeneration: 1,
          contributors: [
            expect.objectContaining({
              attachmentGeneration: 1,
              threadId: 'thread_fixture',
            }),
          ],
          layoutDigest: `sha256:${createHash('sha256').update(canonical).digest('hex')}`,
          revision: 3,
          scopeDigest: workerStorageScopeDigest('ws_00000000-0000-73c3-900f-8d310e4ba201'),
          state: 'idle',
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        });
        expect(workerStorageLayoutDigest(LAYOUT)).toBe(binding.layoutDigest);
        expect(binding.targets.map(({ initialized, target }) => ({ initialized, target }))).toEqual(
          [
            { initialized: false, target: '/sandbox' },
            { initialized: false, target: '/workspace' },
          ]
        );

        const attachment = await admitAttachmentFixture(
          coreDb,
          selection(binding),
          'sandbox_successor'
        );
        const reserved = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_1',
          runtimeTargetId: 'target_1',
        });
        expect(
          listWorkerStorageBindings(bindingDb(coreDb), {
            authorizeContributor: allowContributor,
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          })
        ).toHaveLength(1);
        expect(
          listWorkerStorageBindings(bindingDb(coreDb), {
            authorizeContributor: () => false,
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          })
        ).toEqual([]);
        expect(reserved.contributors).toHaveLength(2);
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('rejects cross-Workspace, revoked-audience, and contributor-contaminated review reuse', async () => {
    const coreDb = await createCoreDb();
    try {
      const { reserved: held } = await createHeldBinding(coreDb, {
        ...reservation(),
        agentSessionId: 'session_1',
        threadId: 'thread_1',
      });

      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...selection(held),
          workspaceId: 'ws_00000000-0000-7fee-b878-266b367d3b31',
        })
      ).toThrow('cannot cross Workspaces');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...selection(held),
          authorizeContributor: () => false,
        })
      ).toThrow('audience is no longer authorized');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...selection(held),
          adjudicatedThreadIds: ['thread_1'],
          purpose: 'independent-review',
          threadId: 'review_thread',
        })
      ).toThrow('Independent review cannot reuse contributor storage');
      for (const adjudicatedThreadIds of [[], ['unrelated_thread']]) {
        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...selection(held),
            adjudicatedThreadIds,
            purpose: 'independent-review',
            threadId: 'review_thread',
          })
        ).toThrow('Independent review cannot reuse contributor storage');
      }
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // Only post-retirement history is OPEN; all original history assertions remain below.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: rejects cross-Workspace, revoked-audience, and contributor-contaminated review reuse after retirement',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const { reserved: originalHeld } = await createHeldBinding(coreDb, reservation());
        const binding = await qualifiedRetirementFixture(originalHeld);
        const attachment = await admitAttachmentFixture(
          coreDb,
          selection(binding),
          'sandbox_successor'
        );
        const reserved = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_1',
          runtimeTargetId: 'target_1',
        });
        const attached = await attachment.activate({
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          sandboxBindingRef: 'sandbox_successor',
          storageRef: binding.storageRef,
          targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        });
        const idle = await qualifiedRetirementFixture(attached);

        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...selection(idle),
            workspaceId: 'ws_00000000-0000-7fee-b878-266b367d3b31',
          })
        ).toThrow('cannot cross Workspaces');
        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...selection(idle),
            authorizeContributor: () => false,
          })
        ).toThrow('audience is no longer authorized');
        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...selection(idle),
            adjudicatedThreadIds: ['thread_1'],
            purpose: 'independent-review',
            threadId: 'review_thread',
          })
        ).toThrow('Independent review cannot reuse contributor storage');
        for (const adjudicatedThreadIds of [[], ['unrelated_thread']]) {
          expect(() =>
            selectWorkerStorageBinding(bindingDb(coreDb), {
              ...selection(idle),
              adjudicatedThreadIds,
              purpose: 'independent-review',
              threadId: 'review_thread',
            })
          ).toThrow('Independent review cannot reuse contributor storage');
        }
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('does not disclose one user contributor history to another member of the same Workspace', async () => {
    const coreDb = await createCoreDb();
    try {
      const { reserved: held } = await createHeldBinding(coreDb, {
        ...reservation(),
        agentSessionId: 'session_1',
        threadId: 'thread_1',
      });

      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), {
          ...selection(held),
          authorizeContributor: (contributor) =>
            contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          responsibleUserId: 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          threadId: 'thread_2',
        })
      ).toThrow('audience is no longer authorized');
      expect(
        listWorkerStorageBindings(bindingDb(coreDb), {
          authorizeContributor: (contributor) =>
            contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        })
      ).toEqual([]);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // Only post-retirement history is OPEN; all original history assertions remain below.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: does not disclose one user contributor history to another member of the same Workspace after retirement',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const { reserved: originalHeld } = await createHeldBinding(coreDb, reservation());
        const binding = await qualifiedRetirementFixture(originalHeld);
        const attachment = await admitAttachmentFixture(
          coreDb,
          selection(binding),
          'sandbox_successor'
        );
        const reserved = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_1',
          runtimeTargetId: 'target_1',
        });
        const attached = await attachment.activate({
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          sandboxBindingRef: 'sandbox_successor',
          storageRef: binding.storageRef,
          targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
        });
        const idle = await qualifiedRetirementFixture(attached);

        expect(() =>
          selectWorkerStorageBinding(bindingDb(coreDb), {
            ...selection(idle),
            authorizeContributor: (contributor) =>
              contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
            responsibleUserId: 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
            threadId: 'thread_2',
          })
        ).toThrow('audience is no longer authorized');
        expect(
          listWorkerStorageBindings(bindingDb(coreDb), {
            authorizeContributor: (contributor) =>
              contributor.responsibleUserId === 'usr_00000000-0000-7a71-a8b1-dcc65a83481f',
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          })
        ).toEqual([]);
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('uses CAS to reject competing writers and fences wrong-generation activation and unproved release', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb);
      const attachment = await admitAttachmentFixture(coreDb, selection(binding));
      const competitor = await admitAttachmentFixture(
        coreDb,
        {
          ...selection(binding),
          threadId: 'thread_competing',
        },
        'sandbox_competing'
      );
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      const first = await attachment.reserve({
        ...selection(binding),
        agentSessionId: 'session_1',
        runtimeTargetId: 'target_1',
      });
      await expect(
        competitor.reserve({
          ...selection(binding),
          threadId: 'thread_competing',
          agentSessionId: 'session_competing',
          runtimeTargetId: 'target_1',
        })
      ).rejects.toThrow();

      await expect(
        attachment.activateNative({
          attachmentGeneration: first.attachmentGeneration + 1,
          expectedRevision: first.revision,
          sandboxBindingRef: 'sandbox_1',
          storageRef: binding.storageRef,
          targets: first.targets.map((target) => ({ ...target, initialized: true })),
        })
      ).rejects.toThrow('revision changed');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(first);

      const attached = await attachment.activate({
        attachmentGeneration: first.attachmentGeneration,
        expectedRevision: first.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: binding.storageRef,
        targets: first.targets.map((target) => ({ ...target, initialized: true })),
      });
      await expect(
        attachment.release({
          attachmentGeneration: attached.attachmentGeneration,
          cleanupProved: false,
          expectedRevision: attached.revision,
          sandboxBindingRef: 'sandbox_1',
          storageRef: binding.storageRef,
        })
      ).rejects.toThrow('cleanup is not proved');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: binding.storageRef })
      ).toEqual(attached);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  it('retains the original held binding without a resident when cleanup has no qualified release proof', async () => {
    const coreDb = await createCoreDb();
    try {
      // This proves the Native metadata fence, not physical attachment or ordinary-Turn dispatch.
      const held = await createHeldBinding(coreDb, reservation());
      const attached = await held.activate({
        attachmentGeneration: held.reserved.attachmentGeneration,
        expectedRevision: held.reserved.revision,
        sandboxBindingRef: 'sandbox_1',
        storageRef: held.reserved.storageRef,
        targets: held.reserved.targets.map((target) => ({ ...target, initialized: true })),
      });
      const original = getWorkerStoragePlacement(bindingDb(coreDb), {
        createAttemptId: held.owner.attemptId,
      });
      expect(original).toMatchObject({
        storageRef: attached.storageRef,
        writerGeneration: attached.attachmentGeneration,
        releaseProofRef: null,
      });
      expect(
        bindingDb(coreDb)
          .sqlite.prepare('SELECT COUNT(*) AS count FROM harness_instance_records')
          .get()
      ).toEqual({ count: 0 });

      // Logical resident absence plus a cleanup Boolean cannot authorize writer release.
      const releaseError = await held
        .release({
          attachmentGeneration: attached.attachmentGeneration,
          cleanupProved: true,
          expectedRevision: attached.revision,
          sandboxBindingRef: 'sandbox_1',
          storageRef: attached.storageRef,
        })
        .then(
          () => null,
          (error: unknown) => error
        );
      const reopened = new Database(serverStoragePath(coreDb.dataRoot, 'nanohost'), {
        fileMustExist: true,
        readonly: true,
      });
      try {
        expect(
          getWorkerStorageBinding({ sqlite: reopened }, { storageRef: attached.storageRef })
        ).toEqual(attached);
        expect(
          getWorkerStoragePlacement({ sqlite: reopened }, { createAttemptId: held.owner.attemptId })
        ).toEqual(original);
      } finally {
        reopened.close();
      }
      expect(releaseError).toBeInstanceOf(Error);
      expect(String(releaseError)).toContain('requires qualified release proof');

      const successorInput = {
        ...selection(attached),
        agentSessionId: 'session_unproved_successor',
        runtimeTargetId: 'target_1',
      };
      const successor = await admitAttachmentFixture(coreDb, successorInput, 'sandbox_successor');
      await expect(successor.reserve(successorInput)).rejects.toThrow(
        'Worker storage placement is already held'
      );
      expect(
        getWorkerStoragePlacement(bindingDb(coreDb), { createAttemptId: successor.owner.attemptId })
      ).toBeNull();
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: attached.storageRef })
      ).toEqual(attached);
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // This genuine post-retirement arm remains red until the qualified A6.4 fixture exists.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: successor generation and slot transfer after qualified detach',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const binding = createIdleBinding(coreDb);
        const attachment = await admitAttachmentFixture(coreDb, selection(binding));
        const first = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_1',
          runtimeTargetId: 'target_1',
        });
        const attached = await attachment.activate({
          attachmentGeneration: first.attachmentGeneration,
          expectedRevision: first.revision,
          sandboxBindingRef: 'sandbox_1',
          storageRef: binding.storageRef,
          targets: first.targets.map((target) => ({ ...target, initialized: true })),
        });
        const idle = await qualifiedRetirementFixture(attached);
        const successorInput = {
          ...selection(idle),
          agentSessionId: 'session_2',
          runtimeTargetId: 'target_1',
          threadId: 'thread_2',
        };
        const successorAttachment = await admitAttachmentFixture(
          coreDb,
          successorInput,
          'sandbox_2'
        );
        expect(successorAttachment.owner.attemptId).not.toBe(attachment.owner.attemptId);
        expect(
          requireSchedulerExecutionAttempt(coreDb, successorAttachment.owner.attemptId).queueEntryId
        ).not.toBe(
          requireSchedulerExecutionAttempt(coreDb, attachment.owner.attemptId).queueEntryId
        );
        expect(successorAttachment.owner.placement!.createOperationId).not.toBe(
          attachment.owner.placement!.createOperationId
        );
        expect(successorAttachment.owner.placement!.projection.sandboxBindingRef).toBe('sandbox_2');
        const successor = await successorAttachment.reserve(successorInput);
        expect(
          getWorkerStoragePlacement(bindingDb(coreDb), {
            createAttemptId: successorAttachment.owner.attemptId,
          })
        ).toMatchObject({
          storageRef: successor.storageRef,
          writerGeneration: successor.attachmentGeneration,
          createOperationId: successorAttachment.owner.placement!.createOperationId,
        });
        expect(successor.attachmentGeneration).toBe(first.attachmentGeneration + 1);
        expect(successor.contributors).toHaveLength(first.contributors.length + 1);
        expect(successor.currentWorkSlotRef).not.toBe(first.currentWorkSlotRef);
        const blockedInput = {
          ...selection(successor),
          agentSessionId: 'session_blocked',
          reuseWorkSlotRef: first.currentWorkSlotRef!,
          runtimeTargetId: 'target_1',
          threadId: 'thread_blocked',
        };
        const blockedAttachment = await admitAttachmentFixture(
          coreDb,
          blockedInput,
          'sandbox_blocked'
        );
        await expect(blockedAttachment.reserve(blockedInput)).rejects.toThrow(
          'already has an attachment'
        );
        const successorAttached = await successorAttachment.activate({
          attachmentGeneration: successor.attachmentGeneration,
          expectedRevision: successor.revision,
          sandboxBindingRef: 'sandbox_2',
          storageRef: binding.storageRef,
          targets: successor.targets.map((target) => ({ ...target, initialized: true })),
        });
        const successorIdle = await qualifiedRetirementFixture(successorAttached);
        const transferredInput = {
          ...selection(successorIdle),
          agentSessionId: 'session_3',
          reuseWorkSlotRef: first.currentWorkSlotRef!,
          runtimeTargetId: 'target_1',
          threadId: 'thread_3',
        };
        const transferredAttachment = await admitAttachmentFixture(
          coreDb,
          transferredInput,
          'sandbox_3'
        );
        expect(transferredAttachment.owner.attemptId).not.toBe(successorAttachment.owner.attemptId);
        expect(
          requireSchedulerExecutionAttempt(coreDb, transferredAttachment.owner.attemptId)
            .queueEntryId
        ).not.toBe(
          requireSchedulerExecutionAttempt(coreDb, successorAttachment.owner.attemptId).queueEntryId
        );
        expect(transferredAttachment.owner.placement!.createOperationId).not.toBe(
          successorAttachment.owner.placement!.createOperationId
        );
        expect(transferredAttachment.owner.placement!.projection.sandboxBindingRef).toBe(
          'sandbox_3'
        );
        const transferred = await transferredAttachment.reserve(transferredInput);
        expect(
          getWorkerStoragePlacement(bindingDb(coreDb), {
            createAttemptId: transferredAttachment.owner.attemptId,
          })
        ).toMatchObject({
          storageRef: transferred.storageRef,
          writerGeneration: transferred.attachmentGeneration,
          createOperationId: transferredAttachment.owner.placement!.createOperationId,
        });
        expect(transferred.currentWorkSlotRef).toBe(first.currentWorkSlotRef);
        expect(
          workerStorageWorkSlotRef(
            {
              kind: 'selected',
              storageRef: transferred.storageRef,
              expectedRevision: transferred.revision,
              purpose: 'work',
              goalId: null,
              taskId: null,
            },
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            'thread_3',
            coreDb,
            'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b'
          )
        ).toBe(first.currentWorkSlotRef);
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('preserves target identities and initializes the active set before any retirement', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb);
      const attachment = await admitAttachmentFixture(
        coreDb,
        selection(binding),
        'sandbox_before_image_change'
      );
      const changed = await attachment.reserve({
        ...selection(binding),
        agentSessionId: 'session_before_image_change',
        layout: { ...LAYOUT, targets: [{ target: '/workspace' }, { target: '/data' }] },
        runtimeTargetId: 'target_1',
      });
      expect(changed.layout.targets).toEqual([{ target: '/data' }, { target: '/workspace' }]);
      expect(changed.targets).toEqual([
        expect.objectContaining({ active: true, initialized: false, target: '/data' }),
        expect.objectContaining({ active: false, initialized: false, target: '/sandbox' }),
        expect.objectContaining({ active: true, initialized: false, target: '/workspace' }),
      ]);
      for (const original of binding.targets) {
        expect(changed.targets.find((target) => target.target === original.target)?.volumeRef).toBe(
          original.volumeRef
        );
      }
      const attached = await attachment.activate({
        attachmentGeneration: changed.attachmentGeneration,
        expectedRevision: changed.revision,
        sandboxBindingRef: 'sandbox_before_image_change',
        storageRef: changed.storageRef,
        targets: changed.targets
          .filter((target) => target.active)
          .map((target) => ({ ...target, initialized: true })),
      });
      expect(attached.targets.find((target) => target.target === '/sandbox')).toMatchObject({
        active: false,
        initialized: false,
      });
      expect(attached.targets.find((target) => target.target === '/data')).toMatchObject({
        active: true,
        initialized: true,
      });
      expect(attached.targets.find((target) => target.target === '/workspace')).toMatchObject({
        active: true,
        initialized: true,
      });
    } finally {
      await closeCoreDb(coreDb);
    }
  });

  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // This genuine post-retirement arm remains red until the qualified A6.4 fixture exists.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: adds targets once and retains removed target identities across a compatible image change after qualified retirement',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const binding = createIdleBinding(coreDb);
        const attachment = await admitAttachmentFixture(
          coreDb,
          selection(binding),
          'sandbox_before_image_change'
        );
        const firstReservation = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_before_image_change',
          runtimeTargetId: 'target_1',
        });
        const firstAttachment = await attachment.activate({
          attachmentGeneration: firstReservation.attachmentGeneration,
          expectedRevision: firstReservation.revision,
          sandboxBindingRef: 'sandbox_before_image_change',
          storageRef: binding.storageRef,
          targets: firstReservation.targets.map((target) => ({ ...target, initialized: true })),
        });
        const idle = await qualifiedRetirementFixture(firstAttachment);
        const changedLayout: WorkerStorageLayout = {
          ...LAYOUT,
          targets: [{ target: '/workspace' }, { target: '/data' }],
        };

        const changedInput = {
          ...selection(idle),
          agentSessionId: 'session_after_image_change',
          expectedRevision: idle.revision,
          layout: changedLayout,
          runtimeTargetId: 'target_1',
        };
        const successorAttachment = await admitAttachmentFixture(
          coreDb,
          changedInput,
          'sandbox_after_image_change'
        );
        const originalAttempt = requireSchedulerExecutionAttempt(
          coreDb,
          attachment.owner.attemptId
        );
        const successorAttempt = requireSchedulerExecutionAttempt(
          coreDb,
          successorAttachment.owner.attemptId
        );
        expect(successorAttempt.attemptId).not.toBe(originalAttempt.attemptId);
        expect(successorAttempt.threadId).toBe(originalAttempt.threadId);
        expect(successorAttempt.queueEntryId).not.toBe(originalAttempt.queueEntryId);
        expect(successorAttachment.owner.placement!.createOperationId).not.toBe(
          attachment.owner.placement!.createOperationId
        );
        expect(successorAttachment.owner.placement!.projection.sandboxBindingRef).toBe(
          'sandbox_after_image_change'
        );
        const changed = await successorAttachment.reserve(changedInput);
        expect(
          getWorkerStoragePlacement(bindingDb(coreDb), {
            createAttemptId: successorAttempt.attemptId,
          })
        ).toMatchObject({
          storageRef: changed.storageRef,
          writerGeneration: changed.attachmentGeneration,
          createOperationId: successorAttachment.owner.placement!.createOperationId,
        });
        expect(changed.layout.targets).toEqual([{ target: '/data' }, { target: '/workspace' }]);
        expect(changed.targets).toEqual([
          expect.objectContaining({ active: true, initialized: false, target: '/data' }),
          expect.objectContaining({ active: false, initialized: true, target: '/sandbox' }),
          expect.objectContaining({ active: true, initialized: true, target: '/workspace' }),
        ]);

        const attached = await successorAttachment.activate({
          attachmentGeneration: changed.attachmentGeneration,
          expectedRevision: changed.revision,
          sandboxBindingRef: 'sandbox_after_image_change',
          storageRef: changed.storageRef,
          targets: changed.targets
            .filter(({ active }) => active)
            .map((target) => ({ ...target, initialized: true })),
        });
        expect(attached.targets.find(({ target }) => target === '/sandbox')).toMatchObject({
          active: false,
          initialized: true,
        });
        expect(attached.targets.find(({ target }) => target === '/data')).toMatchObject({
          active: true,
          initialized: true,
        });
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );

  it('fences uncertain attachments and requires explicit authorized purge settlement', async () => {
    const coreDb = await createCoreDb();
    try {
      const binding = createIdleBinding(coreDb);
      const attachment = await admitAttachmentFixture(coreDb, selection(binding));
      const purgeable = createIdleBinding(coreDb, undefined, 'purgeable');
      coreDb.sqlite.exec('PRAGMA query_only = ON');
      const reserved = await attachment.reserve({
        ...selection(binding),
        agentSessionId: 'session_1',
        runtimeTargetId: 'target_1',
      });
      const owner = requireTestNanoHostOwner(coreDb);
      const unknown = await markWorkerStorageAttachmentUnknown(
        coreDb,
        {
          attachmentGeneration: reserved.attachmentGeneration,
          expectedRevision: reserved.revision,
          storageRef: binding.storageRef,
        },
        owner.workerStorageBinding
      );
      expect(unknown.state).toBe('unknown');
      expect(() =>
        selectWorkerStorageBinding(bindingDb(coreDb), { ...selection(unknown) })
      ).toThrow('storage is fenced');
      await expect(
        releaseWorkerStorageAttachment(
          coreDb,
          {
            attachmentGeneration: unknown.attachmentGeneration,
            cleanupProved: true,
            expectedRevision: unknown.revision,
            storageRef: unknown.storageRef,
          },
          owner.workerStorageBinding
        )
      ).rejects.toThrow('requires qualified release proof');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: unknown.storageRef })
      ).toEqual(unknown);

      await expect(
        markWorkerStoragePurgePending(
          coreDb,
          {
            authorizePurge: () => false,
            expectedRevision: purgeable.revision,
            hasSurvivingReferences: () => false,
            storageRef: purgeable.storageRef,
          },
          owner.reserveStoragePurge
        )
      ).rejects.toThrow('purge is not authorized');
      const pending = await markWorkerStoragePurgePending(
        coreDb,
        {
          authorizePurge: () => true,
          expectedRevision: purgeable.revision,
          hasSurvivingReferences: () => false,
          storageRef: purgeable.storageRef,
        },
        owner.reserveStoragePurge
      );
      const settled = await settleWorkerStoragePurge(
        coreDb,
        {
          expectedRevision: pending.revision,
          outcome: 'unknown',
          storageRef: purgeable.storageRef,
        },
        owner.workerStorageBinding
      );
      expect(settled.state).toBe('unknown');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(settled);
      await expect(
        settleWorkerStoragePurge(
          coreDb,
          {
            expectedRevision: pending.revision,
            outcome: 'purged',
            storageRef: purgeable.storageRef,
          },
          owner.workerStorageBinding
        )
      ).rejects.toThrow('revision changed');
      expect(
        getWorkerStorageBinding(bindingDb(coreDb), { storageRef: purgeable.storageRef })
      ).toEqual(settled);
    } finally {
      await closeCoreDb(coreDb);
    }
  });
  // CARRIED(p1-b2): OPEN A6.4/A4.7: no rereadable original retirement proof; successor isolation requires A6.5.
  // This genuine post-retirement arm remains red until the qualified A6.4 fixture exists.
  it.skipIf(process.env.OPENKIT_CARRIED_P1_B2 !== '1')(
    'OPEN A6.4: qualified release of an unknown holder preserves retirement semantics',
    async () => {
      const coreDb = await createCoreDb();
      try {
        const binding = createIdleBinding(coreDb);
        const attachment = await admitAttachmentFixture(coreDb, selection(binding));
        const reserved = await attachment.reserve({
          ...selection(binding),
          agentSessionId: 'session_1',
          runtimeTargetId: 'target_1',
        });
        const owner = requireTestNanoHostOwner(coreDb);
        const unknown = await markWorkerStorageAttachmentUnknown(
          coreDb,
          {
            attachmentGeneration: reserved.attachmentGeneration,
            expectedRevision: reserved.revision,
            storageRef: binding.storageRef,
          },
          owner.workerStorageBinding
        );

        expect(unknown.state).toBe('unknown');
        expect((await qualifiedRetirementFixture(unknown)).state).toBe('idle');
      } finally {
        await closeCoreDb(coreDb);
      }
    }
  );
});
