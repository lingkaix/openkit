import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import * as attemptActionOwners from './runtime/execution-attempt-records.js';
import {
  readExecutionJournalRoot,
  settleExecutionJournalStep,
  writeExecutionJournalIntent,
} from './runtime/execution-journal.js';
import { runSchedulerRecoveryMaintenance } from './runtime/scheduler-restart-recovery.js';
import { createConfiguredWorkerLifecycleRuntime } from './runtime/turn-executor-factory.js';
import { recordWorkerBackendSessionMaterializing } from './runtime/worker-backend-sessions.js';
import { prepareWorkerTurnJournalIntents } from './runtime/worker-governance-turn-executor.js';
import {
  cancelSchedulerAdmissionEntry,
  createSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
  findNextDispatchableSchedulerAdmissionEntry,
  listQueuedSchedulerAdmissionEntries,
  listSchedulerAdmissionEntriesForWorkspace,
  readSchedulerAdmissionPagesForWorkspace,
  requireSchedulerAdmissionEntry,
  retryDeniedSchedulerAdmissionEntry,
} from './scheduler-records';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './storage/db';
import { applyMigrations, applyScopedMigrations } from './storage/migrate';
import { readNanoHostRecoveryLease } from './storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './storage/nanohost-submitted-lease.js';
import { resolveAdmittedNanoHostWorkerBinding } from './storage/nanohost-worker-binding.js';
import {
  currentAdmittedTestNanoHostOwner,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from './test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from './test-support/agent-environment.js';
import { createDemoStore } from './test-support/demo-store.js';
import { testEntityId } from './test-support/entity-ids.js';
import { recordTestExecutionAttempt } from './test-support/execution-attempt.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  postTestNativeWorkerHeartbeat,
  readTestNanoHostWorkerLease,
  removeTestNativeWorkerAnchor,
  seedTestNanoHostHeartbeat,
  submitTestNanoHostWorkerLease,
} from './test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from './test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from './test-support/release-identity.js';
import { schedulerFixtureInput as fixtureSchedulerInput } from './test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

/**
 * Creates an isolated migrated Core database for scheduler tests.
 *
 * @returns Open Core database handle.
 */
function createMigratedCoreDb() {
  const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-scheduler-')));
  applyMigrations(coreDb);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
  });
  return coreDb;
}

/** Seeds the current physical Epoch required by backend-anchor fixtures. */
async function seedBackendRuntimeTarget(
  coreDb: ReturnType<typeof createMigratedCoreDb>
): Promise<void> {
  await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
    deploymentId: 'deployment-test',
    identityId: 'identity-test',
    allocationAt: '2026-07-05T00:00:00.000Z',
    readyAt: '2026-07-05T00:00:01.000Z',
  });
}

/**
 * Establishes prepared and submitted Native authority for record-owner regressions.
 * @param coreDb Database owning the admission and attempt.
 * @param fixtureKey Fixture label used to allocate and retain exact canonical lineage.
 * @returns Prepared attempt with its admitted Native binding.
 */
function createPreparedAttempt(
  coreDb: ReturnType<typeof createMigratedCoreDb>,
  fixtureKey: string,
  submitted = true
) {
  const attemptId = testEntityId('attempt', fixtureKey);
  const suffix = fixtureKey.replace('lease_', '');
  const entry = createSchedulerRecordAdmission(coreDb, suffix);
  return recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId,
    launchId: testEntityId('launch', `session_${suffix}`),
    inputRef: 'pkg_demo',
    bindingRef: `lease-binding:${attemptId}`,
    sessionCompatibilityKey: `sha256:${suffix}`,
    now: () => '2026-07-05T00:00:02.000Z',
    ...(submitted ? { operationId: `fixture-submit:${attemptId}` } : {}),
  });
}

/** Retains the same scheduler request for either fixture contract. */
function createSchedulerRecordAdmission(
  coreDb: ReturnType<typeof createMigratedCoreDb>,
  suffix: string
) {
  return createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    queueEntryId: `queue_${suffix}`,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: testEntityId('th', `thread_${suffix}`),
    turnId: testEntityId('tu', `turn_${suffix}`),
    inputRef: fixtureSchedulerInput(
      'ws_00000000-0000-7000-8000-000000000001',
      testEntityId('tu', `turn_${suffix}`),
      `Run Native attempt ${suffix}`
    ),
    requestedAgentId: 'agent_worker',
    now: () => '2026-07-05T00:00:00.000Z',
  });
}

/** Observes exact admission and attempt bytes when terminal ownership is contradictory. */
function terminalAccountingSnapshot(
  coreDb: ReturnType<typeof createMigratedCoreDb>,
  suffix: string
): Record<string, unknown> {
  return {
    admission: coreDb.sqlite
      .prepare('SELECT * FROM scheduler_admission_entries WHERE queue_entry_id = ?')
      .get(`queue_${suffix}`),
    attempt: observeExecutionAttempts(coreDb).find(
      (attempt) => attempt.attempt_id === testEntityId('attempt', `lease_${suffix}`)
    ),
  };
}

const terminalAccountingCorruptions: ReadonlyArray<{
  readonly apply: (coreDb: ReturnType<typeof createMigratedCoreDb>, suffix: string) => void;
  readonly expectedError: RegExp;
  readonly name: string;
}> = [
  {
    apply: (coreDb, suffix) => {
      coreDb.sqlite.pragma('foreign_keys = OFF');
      try {
        coreDb.sqlite
          .prepare('DELETE FROM scheduler_admission_entries WHERE queue_entry_id = ?')
          .run(`queue_${suffix}`);
      } finally {
        coreDb.sqlite.pragma('foreign_keys = ON');
      }
    },
    expectedError: /admission/i,
    name: 'missing admission',
  },
];

/** Observes the Core attempt phase without projecting the retired grant or physical accounting. */
function observeExecutionAttempts(
  coreDb: ReturnType<typeof openCoreDb>
): Record<string, unknown>[] {
  const present = coreDb.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='scheduler_execution_attempts'"
    )
    .get();
  return present
    ? (coreDb.sqlite
        .prepare('SELECT * FROM scheduler_execution_attempts ORDER BY rowid')
        .all() as Record<string, unknown>[])
    : [];
}

/** Exercises the current attempt closeout owner, never the deleted SessionLease grant action. */
function completeTerminalAttempt(
  coreDb: ReturnType<typeof openCoreDb>,
  turn: Parameters<typeof attemptActionOwners.markSchedulerAttemptForTerminalTurn>[1]
) {
  return attemptActionOwners.markSchedulerAttemptForTerminalTurn(coreDb, turn);
}

describe('scheduler records', () => {
  it('retains v1 admission and only the non-secret presented administrator token id across reopen', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scheduler-token-'));
    onTestFinished(() => rmSync(dataRoot, { force: true, recursive: true }));
    const first = openCoreDb(dataRoot);
    let retainedRow: unknown;
    try {
      applyMigrations(first);
      const input = {
        backendId: 'nanohost',
        queueEntryId: 'queue_admin_token',
        serverAdminTokenId: 'token_admin_1',
        triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-768a-8658-44c33d82c1f5' },
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
        turnId: testEntityId('tu', 'turn_1'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          testEntityId('tu', 'turn_1'),
          'Run task'
        ),
        requestedAgentId: 'assistant',
        workspaceRoots: [
          {
            id: 'repo',
            sourceKind: 'host-dir' as const,
            sourcePath: '/host/project',
            workerPath: '/workspace/project',
            access: 'read-write' as const,
          },
        ],
      };
      createSchedulerAdmissionEntry(first, input);
      expect(
        first.sqlite
          .prepare('SELECT schema_version AS schemaVersion FROM scheduler_admission_entries')
          .get()
      ).toEqual({ schemaVersion: 1 });
      first.sqlite
        .prepare(`UPDATE scheduler_admission_entries
        SET trigger_actor_json = ?, workspace_roots_json = ? WHERE queue_entry_id = ?`)
        .run(
          JSON.stringify({ ...input.triggerActor, description: 'Retained actor annotation.' }),
          JSON.stringify(
            input.workspaceRoots.map((root) => ({
              ...root,
              description: 'Retained root annotation.',
            }))
          ),
          input.queueEntryId
        );
      retainedRow = first.sqlite
        .prepare(`SELECT schema_version AS schemaVersion,
        trigger_actor_json, workspace_roots_json FROM scheduler_admission_entries`)
        .get();
      expect(createSchedulerAdmissionEntry(first, input)).toMatchObject({
        triggerActor: input.triggerActor,
        workspaceRoots: input.workspaceRoots,
      });
      expect(() =>
        createSchedulerAdmissionEntry(first, {
          ...input,
          serverAdminTokenId: 'token_admin_2',
        })
      ).toThrow('conflicts with its retained input');
    } finally {
      first.sqlite.close();
    }
    const reopened = openCoreDb(dataRoot);
    try {
      expect(listQueuedSchedulerAdmissionEntries(reopened)[0]).toMatchObject({
        serverAdminTokenId: 'token_admin_1',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-768a-8658-44c33d82c1f5' },
        workspaceRoots: [
          {
            id: 'repo',
            sourceKind: 'host-dir',
            sourcePath: '/host/project',
            workerPath: '/workspace/project',
            access: 'read-write',
          },
        ],
      });
      expect(listQueuedSchedulerAdmissionEntries(reopened)[0]?.triggerActor).not.toHaveProperty(
        'description'
      );
      expect(
        listQueuedSchedulerAdmissionEntries(reopened)[0]?.workspaceRoots[0]
      ).not.toHaveProperty('description');
      expect(
        reopened.sqlite
          .prepare(`SELECT schema_version AS schemaVersion,
        trigger_actor_json, workspace_roots_json FROM scheduler_admission_entries`)
          .get()
      ).toEqual(retainedRow);
      expect(
        reopened.sqlite
          .prepare('SELECT server_admin_token_id FROM scheduler_admission_entries')
          .get()
      ).toEqual({ server_admin_token_id: 'token_admin_1' });
    } finally {
      reopened.sqlite.close();
    }
  });

  it('refuses an unknown admission version before JSON decode, replay or status changes', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-scheduler-version-'));
    onTestFinished(() => rmSync(dataRoot, { force: true, recursive: true }));
    const coreDb = openCoreDb(dataRoot);
    const input = {
      backendId: 'nanohost',
      queueEntryId: 'queue_unknown_version',
      triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' },
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: testEntityId('th', 'thread_unknown_version'),
      turnId: testEntityId('tu', 'turn_unknown_version'),
      inputRef: fixtureSchedulerInput(
        'ws_00000000-0000-7000-8000-000000000001',
        testEntityId('tu', 'turn_unknown_version'),
        'Keep retained admission unchanged'
      ),
      requestedAgentId: 'assistant',
    };
    try {
      applyMigrations(coreDb);
      createSchedulerAdmissionEntry(coreDb, input);
      coreDb.sqlite
        .prepare(`UPDATE scheduler_admission_entries
        SET schema_version = 2, trigger_actor_json = '{', workspace_roots_json = '{'
        WHERE queue_entry_id = ?`)
        .run(input.queueEntryId);

      expect(() => requireSchedulerAdmissionEntry(coreDb, input.queueEntryId)).toThrow(
        'Unsupported retained record format.'
      );
      expect(() => listQueuedSchedulerAdmissionEntries(coreDb)).toThrow(
        'Unsupported retained record format.'
      );
      expect(() =>
        createSchedulerAdmissionEntry(coreDb, {
          ...input,
          inputRef: { ...input.inputRef, digest: sha256Hex('Changed input') },
        })
      ).toThrow('Unsupported retained record format.');
      expect(() =>
        denySchedulerAdmissionEntry(coreDb, {
          queueEntryId: input.queueEntryId,
          denialReason: 'invalid-request',
        })
      ).toThrow('Unsupported retained record format.');
      expect(() => cancelSchedulerAdmissionEntry(coreDb, input)).toThrow(
        'Unsupported retained record format.'
      );
      expect(
        coreDb.sqlite
          .prepare(`SELECT schema_version AS schemaVersion, status,
        trigger_actor_json, workspace_roots_json FROM scheduler_admission_entries`)
          .get()
      ).toEqual({
        schemaVersion: 2,
        status: 'queued',
        trigger_actor_json: '{',
        workspace_roots_json: '{',
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('persists admission queue entries in committed FIFO order without priority policy', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_automation',
        workspaceId: 'ws_00000000-0000-7b97-bc3d-37f962735158',
        threadId: testEntityId('th', 'thread_b'),
        turnId: testEntityId('tu', 'turn_b'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7b97-bc3d-37f962735158',
          testEntityId('tu', 'turn_b'),
          'Run automation work'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:02.000Z',
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_goal_fresh',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        workspaceId: 'ws_00000000-0000-7509-8702-098e8909b075',
        threadId: testEntityId('th', 'thread_goal'),
        turnId: testEntityId('tu', 'turn_goal'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7509-8702-098e8909b075',
          testEntityId('tu', 'turn_goal'),
          'Run fresh Goal work'
        ),
        requestedAgentId: 'agent_worker',
        workerStorageChoice: {
          goalId: 'goal_fresh',
          kind: 'fresh',
          taskId: 'task_fresh',
        },
        now: () => '2026-07-05T00:00:04.000Z',
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_interactive',
        triggerActor: {
          kind: 'automation',
          id: 'auto_00000000-0000-7618-af97-ff26fae216d4',
          responsibleUserId: 'usr_00000000-0000-7852-8b54-762f114b9c0a',
        },
        workspaceId: 'ws_00000000-0000-7159-b04f-df2eaa9abaf0',
        threadId: testEntityId('th', 'thread_a'),
        turnId: testEntityId('tu', 'turn_a'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7159-b04f-df2eaa9abaf0',
          testEntityId('tu', 'turn_a'),
          'Run interactive work'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        workspaceCwd: '/workspace/project',
        workspaceRoots: [
          {
            access: 'read-write',
            id: 'repo',
            sourceKind: 'host-dir',
            sourcePath: '/host/project',
            workerPath: '/workspace/project',
          },
        ],
        workerStorageChoice: {
          adjudicatedThreadIds: [testEntityId('th', 'thread_predecessor')],
          expectedRevision: 7,
          goalId: 'goal_a',
          kind: 'selected',
          purpose: 'work',
          reuseWorkSlotRef: 'wsl_predecessor',
          storageRef: 'wst_00000000-0000-77ec-b7e9-3fa6a72e99a1',
          taskId: 'task_a',
        },
        now: () => '2026-07-05T00:00:03.000Z',
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_maintenance',
        workspaceId: 'ws_00000000-0000-7700-9168-e31a19301e5a',
        threadId: testEntityId('th', 'thread_c'),
        turnId: testEntityId('tu', 'turn_c'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7700-9168-e31a19301e5a',
          testEntityId('tu', 'turn_c'),
          'Run maintenance work'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:01.000Z',
      });

      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).map((entry) => entry.queueEntryId)
      ).toEqual(['queue_automation', 'queue_goal_fresh', 'queue_interactive', 'queue_maintenance']);
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_interactive'
        )?.inputRef.digest
      ).toBe(sha256Hex('Run interactive work'));
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_interactive'
        )?.triggerActor
      ).toEqual({
        kind: 'automation',
        id: 'auto_00000000-0000-7618-af97-ff26fae216d4',
        responsibleUserId: 'usr_00000000-0000-7852-8b54-762f114b9c0a',
      });
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_interactive'
        )?.workspaceCwd
      ).toBe('/workspace/project');
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_interactive'
        )?.workspaceRoots
      ).toEqual([
        {
          access: 'read-write',
          id: 'repo',
          sourceKind: 'host-dir',
          sourcePath: '/host/project',
          workerPath: '/workspace/project',
        },
      ]);
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_interactive'
        )?.workerStorageChoice
      ).toEqual({
        adjudicatedThreadIds: [testEntityId('th', 'thread_predecessor')],
        expectedRevision: 7,
        goalId: 'goal_a',
        kind: 'selected',
        purpose: 'work',
        reuseWorkSlotRef: 'wsl_predecessor',
        storageRef: 'wst_00000000-0000-77ec-b7e9-3fa6a72e99a1',
        taskId: 'task_a',
      });
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).find(
          (entry) => entry.queueEntryId === 'queue_goal_fresh'
        )?.workerStorageChoice
      ).toEqual({ goalId: 'goal_fresh', kind: 'fresh', taskId: 'task_fresh' });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects malformed persisted Worker storage choices instead of changing admission intent', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_bad_storage_choice',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_bad_storage_choice'),
        turnId: testEntityId('tu', 'turn_bad_storage_choice'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_bad_storage_choice'),
          'Reject malformed storage choice'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });
      coreDb.sqlite
        .prepare(
          `UPDATE scheduler_admission_entries
           SET worker_storage_choice_json = ?
           WHERE queue_entry_id = ?`
        )
        .run(
          JSON.stringify({ kind: 'fresh', storageRef: 'wst_00000000-0000-74af-9710-256527cd7cc8' }),
          'queue_bad_storage_choice'
        );

      expect(() => listQueuedSchedulerAdmissionEntries(coreDb)).toThrow(
        'Scheduler Worker storage choice is invalid'
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('rejects a second non-terminal admission entry for the same turn', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_one',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_demo'),
        turnId: testEntityId('tu', 'turn_demo'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_demo'),
          'Run first queued turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });

      expect(() =>
        createSchedulerAdmissionEntry(coreDb, {
          backendId: 'nanohost',
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          queueEntryId: 'queue_two',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: testEntityId('th', 'thread_demo'),
          turnId: testEntityId('tu', 'turn_demo'),
          inputRef: fixtureSchedulerInput(
            'ws_00000000-0000-7000-8000-000000000001',
            testEntityId('tu', 'turn_demo'),
            'Run duplicate queued turn'
          ),
          requestedAgentId: 'agent_worker',
          profileRef: null,
          now: () => '2026-07-05T00:00:01.000Z',
        })
      ).toThrow('conflicts with its retained input');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('records typed denials without leaving the entry queued', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_denied',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_demo'),
        turnId: testEntityId('tu', 'turn_demo'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_demo'),
          'Run denied turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });

      const denied = denySchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue_denied',
        denialReason: 'queue-full',
      });

      expect(denied.status).toBe('denied');
      expect(denied.denialReason).toBe('queue-full');
      expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('requeues denied scheduler admissions for explicit retry', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_retry_denied',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7814-ae85-578d000c895b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_demo'),
        turnId: testEntityId('tu', 'turn_demo'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_demo'),
          'Run denied turn again'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });
      denySchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue_retry_denied',
        denialReason: 'authority-denied',
      });

      const retried = retryDeniedSchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue_retry_denied',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      expect(retried.status).toBe('queued');
      expect(retried.denialReason).toBeNull();
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).map((entry) => entry.queueEntryId)
      ).toEqual(['queue_retry_denied']);
      expect(
        listSchedulerAdmissionEntriesForWorkspace(coreDb, {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          statuses: ['queued'],
        })
      ).toEqual([
        expect.objectContaining({
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7814-ae85-578d000c895b' },
        }),
      ]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('cancels human-actionable scheduler admissions', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: 'queue_cancel',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7814-ae85-578d000c895b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_demo'),
        turnId: testEntityId('tu', 'turn_demo'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_demo'),
          'Cancel this turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });

      const cancelled = cancelSchedulerAdmissionEntry(coreDb, {
        queueEntryId: 'queue_cancel',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      });

      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.denialReason).toBeNull();
      expect(listQueuedSchedulerAdmissionEntries(coreDb)).toEqual([]);
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(terminalAccountingCorruptions)(
    'refuses Native terminal inspection without changing either owner for $name',
    async ({ apply, expectedError, name }) => {
      const coreDb = createMigratedCoreDb();
      const suffix = `terminal_corrupt_${name.replaceAll(' ', '_')}`;

      try {
        await openAdmittedTestNanoHost(coreDb);
        const original = createPreparedAttempt(coreDb, `lease_${suffix}`);
        const correlation = attemptActionOwners.schedulerExecutionCorrelation(original);
        apply(coreDb, suffix);
        const before = terminalAccountingSnapshot(coreDb, suffix);

        const backend = createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
        }).turnExecutor.executionBackend!;
        await expect(backend.inspect(correlation)).rejects.toThrow(expectedError);
        expect(terminalAccountingSnapshot(coreDb, suffix)).toEqual(before);
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('inspects the exact Native attempt when admission and attempt agree', async () => {
    const coreDb = createMigratedCoreDb();

    try {
      await openAdmittedTestNanoHost(coreDb);
      const original = createPreparedAttempt(coreDb, 'lease_terminal_inspect_control');
      const correlation = attemptActionOwners.schedulerExecutionCorrelation(original);

      const backend = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
      }).turnExecutor.executionBackend!;
      await expect(backend.inspect(correlation)).resolves.toMatchObject({
        attemptId: correlation.attemptId,
      });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('blocks attempt closeout until the backend session is durably cleaned', async () => {
    const coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-scheduler-cleanup-')));
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);

    try {
      await createDemoStore({ dataRoot: coreDb.dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      });
      const {
        value: { owner },
      } = await openAdmittedTestNanoHost(coreDb);
      const entry = createSchedulerRecordAdmission(coreDb, 'cleanup_barrier');
      const workspace = openWorkspaceDb(coreDb.dataRoot, entry.workspaceId);
      onTestFinished(() => workspace.sqlite.close());
      const pkg = await recordTestAgentEnvironmentPackage(workspace, {
        suffix: 'cleanup_barrier',
        triggerActor: entry.triggerActor,
        workspaceInputIds: [],
      });
      const attemptId = testEntityId('attempt', 'lease_cleanup_barrier');
      const prepared = await submitTestNanoHostWorkerLease(
        coreDb,
        entry,
        `lease-binding:${attemptId}`,
        {
          launchId: pkg.scope.launchId,
          packageSnapshotId: pkg.snapshotId,
          workerControlTokenHash: 'a'.repeat(64),
          workerInferenceTokenHash: 'b'.repeat(64),
          workerCapabilityTokenHash: 'c'.repeat(64),
        },
        { attemptId, observedAt: '2026-07-05T00:00:02.000Z' }
      );
      const placement = owner.readRuntimeTarget(`test-target-${entry.turnId}`);
      if (placement.state !== 'ready' || !placement.value)
        throw new Error('Fixture has no admitted RuntimeTarget.');
      const target = placement.value;
      const anchor = readAdmittedTestNanoHost(
        coreDb,
        (sqlite) =>
          readNanoHostRecoveryLease(
            sqlite,
            readRetainedNanoHostSubmission(coreDb, attemptId)!.lease
          ).session
      );
      const [original] = await prepareWorkerTurnJournalIntents(workspace, pkg, prepared, {
        backendKind: anchor.backendKind,
        targetId: target.targetId,
        allocationRef: anchor.sandboxBindingRef,
      });
      if (!original) throw new Error('Cleanup barrier fixture has no original journal intent.');
      const cleanup = {
        ...original,
        stepId: 'fixture-original-cleanup',
        control: {
          ...original.control,
          invocationId: 'fixture-original-cleanup',
          kind: 'inspect-cleanup' as const,
        },
        carriage: { ...original.carriage, operation: 'worker.inspect-cleanup' },
      };
      workspace.sqlite.transaction(() => {
        const invocation = writeExecutionJournalIntent(workspace, cleanup);
        settleExecutionJournalStep(workspace, {
          ref: invocation.ref,
          expectedExecutionRevision: readExecutionJournalRoot(workspace, invocation.ref.execution)
            .revision,
          state: 'completed',
          outputRefs: [anchor.backendSessionId],
          nextPhase: 'open',
          terminalCause: null,
          exclusionRefs: cleanup.execution.exclusionRefs,
          span: {
            ...cleanup.span,
            endTimeUnixNano: cleanup.span.startTimeUnixNano,
            status: { code: 'OK' },
          },
        });
      })();

      expect(
        await closeOwnedExecutionAttempt(coreDb, {
          attemptId: testEntityId('attempt', 'lease_cleanup_barrier'),
          firstTerminalCause: 'turn-failed',
          outcome: 'failed',
        })
      ).toMatchObject({ state: 'pending', fenceRef: null });
      completeTerminalAttempt(coreDb, {
        id: testEntityId('tu', 'turn_cleanup_barrier'),
        status: 'failed',
        threadId: testEntityId('th', 'thread_cleanup_barrier'),
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_cleanup_barrier')
        )?.phase
      );

      const commitCleanupStage = async (
        toState: 'cleanup-pending' | 'physical-cleaned',
        observedAt: string
      ) => {
        const { lease } = readRetainedNanoHostSubmission(coreDb, prepared.attemptId)!;
        const { session, proof } = readAdmittedTestNanoHost(coreDb, (sqlite) =>
          readNanoHostRecoveryLease(sqlite, lease)
        );
        const result = await owner.classifyRecovery({
          kind: 'transition',
          lease,
          target,
          expectedSession: session,
          expectedRecovery: proof,
          toState,
          observedAt,
          ...(toState === 'physical-cleaned'
            ? {
                cleanupResult: {
                  kind: 'workspace-cleaned' as const,
                  step: { execution: cleanup.execution.ref, stepId: cleanup.stepId },
                  invocationId: cleanup.control.invocationId,
                },
              }
            : {}),
        });
        if (result.state !== 'ready')
          throw new Error(`Native cleanup ${toState} was not acknowledged: ${result.reason}`);
      };
      await commitCleanupStage('cleanup-pending', '2026-07-05T00:00:10.000Z');
      await commitCleanupStage('physical-cleaned', '2026-07-05T00:00:11.000Z');
      completeTerminalAttempt(coreDb, {
        id: testEntityId('tu', 'turn_cleanup_barrier'),
        status: 'failed',
        threadId: testEntityId('th', 'thread_cleanup_barrier'),
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      });
      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_cleanup_barrier')
        )?.phase
      );
      await owner.backendSession({
        kind: 'transition',
        fromState: 'physical-cleaned',
        attemptId: testEntityId('attempt', 'lease_cleanup_barrier'),
        toState: 'cleaned',
      });
      completeTerminalAttempt(coreDb, {
        id: testEntityId('tu', 'turn_cleanup_barrier'),
        status: 'failed',
        threadId: testEntityId('th', 'thread_cleanup_barrier'),
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      });
      expect(
        await closeOwnedExecutionAttempt(coreDb, {
          attemptId: testEntityId('attempt', 'lease_cleanup_barrier'),
          firstTerminalCause: 'turn-failed',
          outcome: 'failed',
        })
      ).toMatchObject({ state: 'released' });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_cleanup_barrier')
        )?.phase
      ).toBe('closed');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['releasing'] as const)(
    'holds exclusion for %s NanoHost observations that are missing their durable backend anchor',
    async (status) => {
      const coreDb = createMigratedCoreDb();

      try {
        await openAdmittedTestNanoHost(coreDb);
        createPreparedAttempt(coreDb, `lease_missing_anchor_${status}`);
        beginOwnedAttemptCloseout(coreDb, {
          attemptId: testEntityId('attempt', `lease_missing_anchor_${status}`),
          now: () => '2026-07-05T00:00:10.000Z',
          firstTerminalCause: 'worker-final-status',
        });

        expect(
          await closeOwnedExecutionAttempt(coreDb, {
            attemptId: testEntityId('attempt', `lease_missing_anchor_${status}`),
            firstTerminalCause: 'turn-failed',
            outcome: 'failed',
          })
        ).toMatchObject({ state: 'pending', fenceRef: null });
        expect(['open', 'closing']).toContain(
          observeExecutionAttempts(coreDb).find(
            (attempt) =>
              attempt.attempt_id === testEntityId('attempt', `lease_missing_anchor_${status}`)
          )?.phase
        );
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('preserves closing exclusion while backend cleanup is incomplete', async () => {
    const coreDb = createMigratedCoreDb();

    try {
      const prepared = createPreparedAttempt(coreDb, 'lease_cleanup_grace', false);
      await seedBackendRuntimeTarget(coreDb);
      const {
        value: { owner },
      } = await openAdmittedTestNanoHost(coreDb);
      await recordWorkerBackendSessionMaterializing(coreDb, {
        backendLineage: { imageRef: 'openkit/worker-codex:dev', kind: 'reference' },
        backendVersion: '0.0.99',
        identity: {
          launchId: testEntityId('launch', 'session_cleanup_grace'),
          backendKind: 'openshell',
          backendSessionId: 'sbxi_019af584-0000-7000-8000-000000000967',
          deploymentId: 'deployment-test',
          packageSnapshotId: 'pkg_demo',
          runtimeTargetId: 'runtime-target-test',
          stagingDirectoryRef: 'server/runtime/worker-backend-sessions/pkg_demo',
          transientProviderInstanceId: null,
        },
        lineage: {
          threadId: testEntityId('th', 'thread_cleanup_grace'),
          turnId: testEntityId('tu', 'turn_cleanup_grace'),
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
        now: () => '2026-07-05T00:00:03.000Z',
        sandboxBindingRef: `lease-binding:${testEntityId('attempt', 'lease_cleanup_grace')}`,
      });
      attemptActionOwners.recordSchedulerExecutionOperation(coreDb, {
        attemptId: prepared.attemptId,
        operationId: `fixture-submit:${prepared.attemptId}`,
        submission: true,
        now: () => '2026-07-05T00:00:02.000Z',
      });
      beginOwnedAttemptCloseout(coreDb, {
        attemptId: testEntityId('attempt', 'lease_cleanup_grace'),
        now: () => '2026-07-05T00:00:10.000Z',
        firstTerminalCause: 'worker-final-status',
      });
      const held = new Map();

      await runSchedulerRecoveryMaintenance(coreDb, {
        executionBackend: createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
          nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
        }).turnExecutor.executionBackend!,
        held,
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        now: () => '2026-07-05T00:05:11.000Z',
      });
      await owner.backendSession({
        kind: 'transition',
        fromState: 'materializing',
        attemptId: testEntityId('attempt', 'lease_cleanup_grace'),
        toState: 'cleanup-pending',
      });
      await owner.backendSession({
        kind: 'transition',
        fromState: 'cleanup-pending',
        attemptId: testEntityId('attempt', 'lease_cleanup_grace'),
        toState: 'physical-cleaned',
      });
      await owner.backendSession({
        kind: 'transition',
        fromState: 'physical-cleaned',
        attemptId: testEntityId('attempt', 'lease_cleanup_grace'),
        toState: 'cleaned',
      });
      await runSchedulerRecoveryMaintenance(coreDb, {
        executionBackend: createConfiguredWorkerLifecycleRuntime({
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          env: {},
          nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }),
        }).turnExecutor.executionBackend!,
        held,
        projectRecoveredTurn: async () => ({ status: 'failed' as const }),
        now: () => '2026-07-05T00:05:12.000Z',
      });
      expect(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_cleanup_grace')
        )?.phase
      ).toBe('closing');
    } finally {
      coreDb.sqlite.close();
    }
  });

  it.each(['completed', 'interrupted', 'cancelled', 'failed'] as const)(
    'closes the exact attempt for %s product turns after complete cleanup',
    async (turnStatus) => {
      const coreDb = createMigratedCoreDb();
      const suffix = `turn_${turnStatus}`;

      try {
        createPreparedAttempt(coreDb, `lease_${suffix}`);
        completeTerminalAttempt(coreDb, {
          id: testEntityId('tu', `turn_${suffix}`),
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          threadId: testEntityId('th', `thread_${suffix}`),
          status: turnStatus,
        });

        await releaseModeledAttempt(coreDb, testEntityId('attempt', `lease_${suffix}`));
        const attemptId = testEntityId('attempt', `lease_${suffix}`);
        // The terminal product outcome and fence are projected from the Core lifecycle steps
        // (`execution-attempt-records.ts`); the attempt row no longer carries them.
        const first = attemptActionOwners.requireSchedulerExecutionAttempt(coreDb, attemptId);
        expect(first.phase).toBe('closed');
        expect(first.terminalCause).toEqual(expect.any(String));
        expect(first.outcomeRef).toBe(`turn:${testEntityId('tu', `turn_${suffix}`)}:${turnStatus}`);
        /** Projects only closed-core facts; evidence, diagnostics and timestamps may refine. */
        const protectedFacts = (db: typeof coreDb) => {
          const row = attemptActionOwners.requireSchedulerExecutionAttempt(db, attemptId);
          expect(row.disposition).toBe('unknown');
          expect(row.operationId).toBe(`fixture-submit:${attemptId}`);
          expect(row.fenceRef).toBe(`self-check:${attemptId}`);
          const rows = observeExecutionAttempts(db);
          expect(rows.filter((candidate) => candidate.phase !== 'closed')).toEqual([]);
          expect(rows.map((candidate) => candidate.attempt_id)).toEqual([attemptId]);
          return {
            attemptId: row.attemptId,
            phase: row.phase,
            firstTerminalCause: row.terminalCause,
            outcomeRef: row.outcomeRef,
            disposition: row.disposition,
            fenceRef: row.fenceRef,
          };
        };
        const protectedFirst = protectedFacts(coreDb);
        // Product closeout replay protects these facts without freezing lawful evidence refinement.
        for (const lateStatus of [
          turnStatus,
          turnStatus === 'completed' ? 'failed' : 'completed',
        ]) {
          try {
            completeTerminalAttempt(coreDb, {
              id: testEntityId('tu', `turn_${suffix}`),
              owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
              threadId: testEntityId('th', `thread_${suffix}`),
              status: lateStatus,
            });
          } catch (error) {
            expect(error).toBeInstanceOf(Error);
          }
          expect(protectedFacts(coreDb)).toEqual(protectedFirst);
        }
        const reopened = openCoreDb(coreDb.dataRoot);
        try {
          for (const lateStatus of [
            turnStatus,
            turnStatus === 'completed' ? 'failed' : 'completed',
          ]) {
            try {
              completeTerminalAttempt(reopened, {
                id: testEntityId('tu', `turn_${suffix}`),
                owner: {
                  kind: 'workspace',
                  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
                },
                threadId: testEntityId('th', `thread_${suffix}`),
                status: lateStatus,
              });
            } catch (error) {
              expect(error).toBeInstanceOf(Error);
            }
            expect(protectedFacts(reopened)).toEqual(protectedFirst);
          }
        } finally {
          reopened.sqlite.close();
        }
      } finally {
        coreDb.sqlite.close();
      }
    }
  );

  it('keeps a non-terminal Turn attempt open', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createPreparedAttempt(coreDb, 'lease_turn_running');
      completeTerminalAttempt(coreDb, {
        id: testEntityId('tu', 'turn_turn_running'),
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        threadId: testEntityId('th', 'thread_turn_running'),
        status: 'running',
      });

      expect(['open', 'closing']).toContain(
        observeExecutionAttempts(coreDb).find(
          (attempt) => attempt.attempt_id === testEntityId('attempt', 'lease_turn_running')
        )?.phase
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('skips queued entries whose Thread already owns a live attempt', () => {
    const coreDb = createMigratedCoreDb();

    try {
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_thread_first',
        requestId: 'request_first',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_shared'),
        turnId: testEntityId('tu', 'turn_thread_first'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_thread_first'),
          'Run first shared-thread turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:01.000Z',
      });

      const first = findNextDispatchableSchedulerAdmissionEntry(coreDb)!;
      expect(first.queueEntryId).toBe('queue_thread_first');
      attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry: first,
        attemptId: 'attempt_00000000-0000-7fb6-b1e2-8a89e0747cd8',
        preparationInput: { admission: first },
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_thread_second',
        requestId: 'request_second',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_shared'),
        turnId: testEntityId('tu', 'turn_thread_second'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_thread_second'),
          'Run second shared-thread turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:03.000Z',
      });
      createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: 'queue_thread_other',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: testEntityId('th', 'thread_other'),
        turnId: testEntityId('tu', 'turn_thread_other'),
        inputRef: fixtureSchedulerInput(
          'ws_00000000-0000-7000-8000-000000000001',
          testEntityId('tu', 'turn_thread_other'),
          'Run other thread turn'
        ),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:04.000Z',
      });

      const second = findNextDispatchableSchedulerAdmissionEntry(coreDb)!;
      expect(second.queueEntryId).toBe('queue_thread_other');
      attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry: second,
        attemptId: 'attempt_00000000-0000-7513-9184-4604f787d87e',
        preparationInput: { admission: second },
      });
      expect(
        listQueuedSchedulerAdmissionEntries(coreDb).map((entry) => entry.queueEntryId)
      ).toEqual(['queue_thread_second']);
      expect(findNextDispatchableSchedulerAdmissionEntry(coreDb)).toBeNull();
      expect(requireSchedulerAdmissionEntry(coreDb, 'queue_thread_second').status).toBe('queued');
    } finally {
      coreDb.sqlite.close();
    }
  });
});

/** Models settled product barriers and exercises the real Native release consumer over retained physical proof. */
async function closeOwnedExecutionAttempt(
  db: ReturnType<typeof openCoreDb>,
  input: { attemptId: string; firstTerminalCause: string; outcome?: string; now?: () => string }
) {
  const closing = attemptActionOwners.markSchedulerExecutionAttemptClosing(db, {
    attemptId: input.attemptId,
    cause: input.firstTerminalCause,
    ...(input.outcome ? { outcomeRef: input.outcome } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  const correlation = attemptActionOwners.schedulerExecutionCorrelation(closing);
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const owner = currentAdmittedTestNanoHostOwner(db);
  const backend = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb: db,
    env: {},
    ...(owner ? { nanoHostRecovery: testNanoHostRecoveryJoins({ value: { owner } }) } : {}),
  }).turnExecutor.executionBackend!;
  const result = await backend.release({ ...correlation, proof });
  if (result.state === 'released')
    attemptActionOwners.closeSchedulerExecutionAttemptWithFence(db, {
      correlation,
      proof,
      fenceRef: result.fenceRef!,
    });
  return result;
}

/** Revokes authority without release; terminal product state does not supply a fence. */
function beginOwnedAttemptCloseout(
  db: ReturnType<typeof openCoreDb>,
  input: { attemptId: string; firstTerminalCause: string; outcome?: string; now?: () => string }
) {
  return attemptActionOwners.markSchedulerExecutionAttemptClosing(db, {
    attemptId: input.attemptId,
    cause: input.firstTerminalCause,
    ...(input.outcome ? { outcomeRef: input.outcome } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
}

/** Only this explicit simulator fixture owns vacuous output/physical barriers; no Native absence is treated as proof. */
async function releaseModeledAttempt(
  db: ReturnType<typeof openCoreDb>,
  attemptId: string
): Promise<void> {
  const closing = attemptActionOwners.requireSchedulerExecutionAttempt(db, attemptId);
  const correlation = attemptActionOwners.schedulerExecutionCorrelation(closing);
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const result = await new SimulatedTurnExecutor({ coreDb: db }).release({ ...correlation, proof });
  attemptActionOwners.closeSchedulerExecutionAttemptWithFence(db, {
    correlation,
    proof,
    fenceRef: result.fenceRef!,
  });
}

describe('bounded original scheduler authority readers', () => {
  it('keeps the original admission snapshot when a queued storage reference moves behind the read cursor', () => {
    const coreDb = createMigratedCoreDb();
    const writer = openCoreDb(coreDb.dataRoot);
    onTestFinished(() => {
      writer.sqlite.close();
      coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    expect(coreDb.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(writer.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const storageRef = 'storage_snapshot_survivor';
    const admissionInput = {
      backendId: 'nanohost',
      triggerActor: { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' },
      workspaceId,
      requestedAgentId: 'agent_worker',
      now: () => '2026-07-05T00:00:01.000Z',
    };
    const fillers: ReturnType<typeof requireSchedulerAdmissionEntry>[] = [];
    for (let index = 0; index < 128; index += 1) {
      const entry = createSchedulerAdmissionEntry(coreDb, {
        ...admissionInput,
        queueEntryId: `queue_snapshot_f${String(index).padStart(3, '0')}`,
        threadId: testEntityId('th', `snapshot-filler-${index}`),
        turnId: testEntityId('tu', `snapshot-filler-${index}`),
        inputRef: fixtureSchedulerInput(
          workspaceId,
          testEntityId('tu', `snapshot-filler-${index}`),
          'Retain the selected storage.'
        ),
      });
      // Real attempt admission avoids queued accumulation without bypassing the queue cap.
      attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry,
        attemptId: testEntityId('attempt', `snapshot-filler-${index}`),
        preparationInput: { admission: entry },
      });
      fillers.push(requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId));
    }
    const selectedInput = {
      ...admissionInput,
      workerStorageChoice: {
        expectedRevision: 1,
        goalId: null,
        kind: 'selected' as const,
        purpose: 'work' as const,
        storageRef,
        taskId: null,
      },
    };
    const original = createSchedulerAdmissionEntry(coreDb, {
      ...selectedInput,
      queueEntryId: 'queue_snapshot_z',
      threadId: testEntityId('th', 'snapshot-original'),
      turnId: testEntityId('tu', 'snapshot-original'),
      inputRef: fixtureSchedulerInput(
        workspaceId,
        testEntityId('tu', 'snapshot-original'),
        'Retain the selected storage.'
      ),
    });
    const replacementId = 'queue_snapshot_a';
    let crossed = false;
    const prepare = coreDb.sqlite.prepare.bind(coreDb.sqlite);
    // Delegate every SQL operation and its exact result. Only schedule a real WAL commit
    // after the first inventory SELECT finishes, independent of LIMIT or page API shape.
    const observation = vi.spyOn(coreDb.sqlite, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (
        sql.includes('FROM scheduler_admission_entries') &&
        sql.includes('ORDER BY enqueued_at ASC, queue_entry_id ASC')
      ) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, 'all').mockImplementation((...parameters) => {
          const rows = all(...parameters);
          if (!crossed) {
            crossed = true;
            writer.sqlite
              .transaction(() => {
                const replacement = createSchedulerAdmissionEntry(writer, {
                  ...selectedInput,
                  queueEntryId: replacementId,
                  threadId: testEntityId('th', 'snapshot-replacement'),
                  turnId: testEntityId('tu', 'snapshot-replacement'),
                  inputRef: fixtureSchedulerInput(
                    workspaceId,
                    testEntityId('tu', 'snapshot-replacement'),
                    'Retain the selected storage.'
                  ),
                });
                expect(replacement.status).toBe('queued');
                expect(requireSchedulerAdmissionEntry(writer, original.queueEntryId).status).toBe(
                  'queued'
                );
                cancelSchedulerAdmissionEntry(writer, {
                  queueEntryId: original.queueEntryId,
                  workspaceId,
                });
              })
              .immediate();
          }
          return rows;
        });
      }
      return statement;
    });
    let observed: ReturnType<typeof listSchedulerAdmissionEntriesForWorkspace>;
    try {
      observed = listSchedulerAdmissionEntriesForWorkspace(coreDb, {
        workspaceId,
        statuses: ['queued', 'denied', 'admitted'],
      });
    } finally {
      observation.mockRestore();
    }
    expect(crossed).toBe(true);
    expect(requireSchedulerAdmissionEntry(writer, replacementId)).toMatchObject({
      status: 'queued',
      workerStorageChoice: { kind: 'selected', storageRef },
    });
    expect(requireSchedulerAdmissionEntry(writer, original.queueEntryId).status).toBe('cancelled');
    // Persistent Worker Volumes, Purge: no surviving references. The real purge caller
    // treats any queued selected-storage row as a refusal; a mixed absence is not proof.
    expect(
      observed
        .filter(
          (entry) =>
            entry.status === 'queued' &&
            entry.workerStorageChoice?.kind === 'selected' &&
            entry.workerStorageChoice.storageRef === storageRef
        )
        .map((entry) => entry.queueEntryId)
    ).toEqual([original.queueEntryId]);
    expect(observed).toEqual([...fillers, original]);
  });

  it('reads all admitted enqueue/id ties across three pages and keeps the original decoder refusal', () => {
    const coreDb = createMigratedCoreDb();
    onTestFinished(() => {
      coreDb.sqlite.close();
      rmSync(coreDb.dataRoot, { recursive: true, force: true });
    });
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const expected: ReturnType<typeof requireSchedulerAdmissionEntry>[] = [];
    for (let index = 0; index < 257; index += 1) {
      const entry = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        queueEntryId: `queue_page_${String(256 - index).padStart(3, '0')}`,
        workspaceId,
        threadId: testEntityId('th', `page-thread-${index}`),
        turnId: testEntityId('tu', `page-turn-${index}`),
        inputRef: fixtureSchedulerInput(
          workspaceId,
          testEntityId('tu', `page-turn-${index}`),
          `Original admission ${index}`
        ),
        requestedAgentId: 'agent_worker',
        now: () =>
          index === 0
            ? '2026-07-05T00:00:02.000Z'
            : index === 256
              ? '2026-07-05T00:00:00.000Z'
              : '2026-07-05T00:00:01.000Z',
      });
      // The actual admission/attempt owners leave no queued accumulation or queue-cap bypass.
      attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry,
        attemptId: testEntityId('attempt', `page-attempt-${index}`),
        preparationInput: { admission: entry },
      });
      expected.push(requireSchedulerAdmissionEntry(coreDb, entry.queueEntryId));
    }
    expected.sort((left, right) =>
      left.enqueuedAt < right.enqueuedAt
        ? -1
        : left.enqueuedAt > right.enqueuedAt
          ? 1
          : left.queueEntryId < right.queueEntryId
            ? -1
            : 1
    );
    const input = { workspaceId, statuses: ['admitted'] as const };
    const before = coreDb.sqlite
      .prepare('SELECT * FROM scheduler_admission_entries ORDER BY queue_entry_id')
      .all();
    const pages: Array<typeof expected> = [];
    for (const page of readSchedulerAdmissionPagesForWorkspace(coreDb, input)) {
      expect(coreDb.sqlite.inTransaction).toBe(false);
      pages.push([...page]);
    }
    expect(pages.map((page) => page.length)).toEqual([128, 128, 1]);
    expect(pages.flat()).toEqual(expected);
    expect(listSchedulerAdmissionEntriesForWorkspace(coreDb, input)).toEqual(expected);
    expect(
      coreDb.sqlite
        .prepare('SELECT * FROM scheduler_admission_entries ORDER BY queue_entry_id')
        .all()
    ).toEqual(before);
    const closing = readSchedulerAdmissionPagesForWorkspace(coreDb, input);
    expect(closing.next().done).toBe(false);
    expect(coreDb.sqlite.inTransaction).toBe(false);
    expect(coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)')).toEqual([
      expect.objectContaining({ busy: 0 }),
    ]);
    closing.return(undefined);
    expect(coreDb.sqlite.inTransaction).toBe(false);
    expect(coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)')).toEqual([
      expect.objectContaining({ busy: 0 }),
    ]);

    // Declared post-setup corruption of the last real row: retained version refusal must
    // precede JSON decoding, including when only the third page contains that row.
    const last = expected.at(-1)!;
    coreDb.sqlite
      .prepare(
        'UPDATE scheduler_admission_entries SET schema_version=2, trigger_actor_json=? WHERE queue_entry_id=?'
      )
      .run('{', last.queueEntryId);
    const corrupt = coreDb.sqlite
      .prepare('SELECT * FROM scheduler_admission_entries WHERE queue_entry_id=?')
      .get(last.queueEntryId);
    const failed = readSchedulerAdmissionPagesForWorkspace(coreDb, input);
    expect(failed.next().value).toHaveLength(128);
    expect(failed.next().value).toHaveLength(128);
    expect(() => failed.next()).toThrow('Unsupported retained record format');
    expect(() => listSchedulerAdmissionEntriesForWorkspace(coreDb, input)).toThrow(
      'Unsupported retained record format'
    );
    expect(coreDb.sqlite.inTransaction).toBe(false);
    expect(
      coreDb.sqlite
        .prepare('SELECT * FROM scheduler_admission_entries WHERE queue_entry_id=?')
        .get(last.queueEntryId)
    ).toEqual(corrupt);
  });
});

const schedulerStart = '2026-07-05T00:00:02.000Z';
const schedulerHeartbeatOne = '2026-07-05T00:00:10.000Z';
const schedulerHeartbeatTwo = '2026-07-05T00:00:20.000Z';
const schedulerPastStartup = '2026-07-05T00:26:00.000Z';
const staleAdmittedHeartbeat = {
  domain: { code: 'worker_control_sequence_stale' },
};

async function admittedSchedulerCase() {
  const coreDb = createMigratedCoreDb();
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
    rmSync(coreDb.dataRoot, { recursive: true, force: true });
  });
  const storage = await openAdmittedTestNanoHost(coreDb);
  const { owner } = storage.value;
  const runtime = createConfiguredWorkerLifecycleRuntime({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    coreDb,
    env: {},
    nanoHostRecovery: { owner: { state: 'ready', value: owner } },
  });
  const submit = async (fixtureKey: string, packageSnapshotId = 'pkg_demo') => {
    const suffix = fixtureKey.replace('lease_', '');
    const admission = createSchedulerRecordAdmission(coreDb, suffix);
    const attemptId = testEntityId('attempt', fixtureKey);
    const sandboxBindingRef = `lease-binding:${attemptId}`;
    const launchId = testEntityId('launch', `session_${suffix}`);
    const tokenHash = 'a'.repeat(64);
    const original = await submitTestNanoHostWorkerLease(
      coreDb,
      admission,
      sandboxBindingRef,
      {
        launchId,
        packageSnapshotId,
        workerControlTokenHash: tokenHash,
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      {
        attemptId,
        observedAt: schedulerStart,
        exclusionRefs: [`thread:${admission.threadId}`, `turn:${admission.turnId}`],
      }
    );
    const lineage = {
      workspaceId: admission.workspaceId,
      threadId: admission.threadId,
      turnId: admission.turnId,
      launchId,
      packageSnapshotId,
    };
    const read = () => readTestNanoHostWorkerLease(coreDb, attemptId);
    const postHeartbeat = (sequence: number, observedAt: string) =>
      postTestNativeWorkerHeartbeat(owner, {
        sandboxBindingRef,
        lineage,
        tokenHash,
        sequence,
        observedAt,
      });
    return {
      attemptId,
      original,
      read,
      postHeartbeat,
      async heartbeat(sequence: number, observedAt: string) {
        const ack = await postHeartbeat(sequence, observedAt);
        return { ack, attempt: await read() };
      },
      resolve(now: string, altered: { sandboxBindingRef?: string; threadId?: string } = {}) {
        const input = {
          sandboxBindingRef: altered.sandboxBindingRef ?? sandboxBindingRef,
          lineage: { ...lineage, threadId: altered.threadId ?? lineage.threadId },
        };
        return readAdmittedTestNanoHost(coreDb, (sqlite) =>
          resolveAdmittedNanoHostWorkerBinding(coreDb, sqlite, input, now)
        );
      },
      close(cause: string) {
        return beginOwnedAttemptCloseout(coreDb, {
          attemptId,
          firstTerminalCause: cause,
          now: () => schedulerHeartbeatOne,
        });
      },
      core: () => attemptActionOwners.requireSchedulerExecutionAttempt(coreDb, attemptId),
    };
  };
  const executionBackend = runtime.turnExecutor.executionBackend!;
  return {
    coreDb,
    submit,
    executionBackend,
    release(attempt: ReturnType<typeof beginOwnedAttemptCloseout>) {
      return executionBackend.release({
        ...attemptActionOwners.schedulerExecutionCorrelation(attempt),
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
      });
    },
  };
}

describe('admitted NanoHost scheduler replacements', () => {
  it('R01 accepts lease heartbeats and advances heartbeat deadlines', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat');
    const { attempt } = await f.heartbeat(4, schedulerHeartbeatOne);
    expect(attempt).toMatchObject({
      attemptId: testEntityId('attempt', 'lease_heartbeat'),
      lastAcceptedHeartbeatAt: schedulerHeartbeatOne,
      lastWorkerSequence: 4,
      heartbeatDeadline: '2026-07-05T00:00:40.000Z',
    });
  });

  it('R02 treats a repeated heartbeat sequence as an idempotent retry', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_retry');
    const first = await f.heartbeat(4, schedulerHeartbeatOne);
    const retry = await f.heartbeat(4, schedulerHeartbeatTwo);
    expect(retry.ack.duplicate).toBe(true);
    expect(retry.attempt).toEqual(first.attempt);
  });

  it('R03 treats a concurrent same-sequence heartbeat winner as an idempotent retry', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_concurrent_retry');
    // The contender is pending while the competing observation is acknowledged.
    const { promise, resolve } = Promise.withResolvers<void>();
    const retry = promise.then(() => f.postHeartbeat(4, '2026-07-05T00:00:11.000Z'));
    const winner = await f.postHeartbeat(4, schedulerHeartbeatOne);
    expect(winner.duplicate).toBe(false);
    resolve();
    await expect(retry).resolves.toMatchObject({ duplicate: true });
    expect(await f.read()).toMatchObject({
      lastAcceptedHeartbeatAt: schedulerHeartbeatOne,
      heartbeatDeadline: '2026-07-05T00:00:40.000Z',
      lastWorkerSequence: 4,
    });
  });

  it('R04 classifies a concurrent newer heartbeat winner as a stale sequence', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_concurrent_newer');
    const { promise, resolve } = Promise.withResolvers<void>();
    const stale = promise.then(() => f.postHeartbeat(4, '2026-07-05T00:00:11.000Z'));
    await expect(f.postHeartbeat(5, schedulerHeartbeatOne)).resolves.toMatchObject({
      duplicate: false,
    });
    resolve();
    await expect(stale).rejects.toMatchObject(staleAdmittedHeartbeat);
    expect((await f.read()).lastWorkerSequence).toBe(5);
  });

  it('R05 rejects heartbeat sequences older than the last accepted sequence', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_stale_sequence');
    const { attempt: accepted } = await f.heartbeat(4, schedulerHeartbeatOne);
    await expect(f.heartbeat(3, schedulerHeartbeatTwo)).rejects.toMatchObject(
      staleAdmittedHeartbeat
    );
    expect(await f.read()).toMatchObject({
      heartbeatDeadline: accepted.heartbeatDeadline,
      lastAcceptedHeartbeatAt: accepted.lastAcceptedHeartbeatAt,
      lastWorkerSequence: accepted.lastWorkerSequence,
    });
  });

  it('R06 advances a lease only for a newer heartbeat sequence', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_newer_sequence');
    await f.heartbeat(4, schedulerHeartbeatOne);
    expect((await f.heartbeat(5, schedulerHeartbeatTwo)).attempt).toMatchObject({
      heartbeatDeadline: '2026-07-05T00:00:50.000Z',
      lastAcceptedHeartbeatAt: schedulerHeartbeatTwo,
      lastWorkerSequence: 5,
    });
  });

  it('R07 does not revive a lease that starts releasing before the heartbeat update', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_heartbeat_race');
    f.close('worker-final-status');
    await expect(f.heartbeat(4, schedulerHeartbeatOne)).rejects.toMatchObject({
      domain: { code: 'worker_control_lease_not_live' },
    });
    expect(f.core().phase).toBe('closing');
  });

  it('R08 refuses expired Native heartbeats without reviving closed attempts or releasing unknown execution', async () => {
    const { coreDb, submit } = await admittedSchedulerCase();
    const expired = submit('lease_expired');
    const terminal = submit('lease_terminal', 'pkg_terminal');
    await expired.heartbeat(1, schedulerHeartbeatOne);
    terminal.close('turn-completed');
    await releaseModeledAttempt(coreDb, terminal.attemptId);
    expect(expired.resolve('2026-07-05T00:01:00.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
    expect(expired.core()).toMatchObject({
      phase: 'open',
      disposition: 'unknown',
      fenceRef: null,
      operationId: expired.original.operationId,
    });
    expect(terminal.core().phase).toBe('closed');
  });

  it('R09 holds exclusion for active NanoHost observations that are missing their durable backend anchor', async () => {
    const fixture = await admittedSchedulerCase();
    const f = await fixture.submit('lease_missing_anchor_active');
    await f.heartbeat(1, schedulerHeartbeatOne);
    removeTestNativeWorkerAnchor(fixture.coreDb, f.attemptId);
    await expect(fixture.release(f.close('turn-failed'))).resolves.toMatchObject({
      state: 'pending',
      fenceRef: null,
    });
    expect(['open', 'closing']).toContain(f.core().phase);
  });

  it('R10 classifies NanoHost startup timeout before any accepted process', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_startup_timeout');
    expect(f.resolve(schedulerPastStartup)).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
    expect(f.core()).toMatchObject({ phase: 'open', disposition: 'unknown', fenceRef: null });
  });

  it('R11 retains the native fence when an anchored startup times out', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_anchored_startup_timeout');
    expect(f.resolve(schedulerPastStartup)).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
    expect(f.core()).toMatchObject({ phase: 'open', disposition: 'unknown', fenceRef: null });
  });

  it('R12 does not fail startup deadlines after the first heartbeat is accepted', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_started');
    await f.heartbeat(1, schedulerHeartbeatOne);
    for (let sequence = 2; sequence <= 78; sequence += 1) {
      await f.heartbeat(
        sequence,
        new Date(Date.parse(schedulerHeartbeatOne) + (sequence - 1) * 20_000).toISOString()
      );
    }
    expect(f.resolve(schedulerPastStartup)).toMatchObject({ status: 'accepted' });
    expect(['open', 'closing']).toContain(f.core().phase);
  });

  it('R13 revokes a closing attempt without dropping exclusion', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_releasing');
    f.close('worker-final-status');
    expect(f.core().phase).toBe('closing');
    expect(f.resolve('2026-07-05T00:00:11.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
  });

  it('R14 preserves exclusion for an unanchored closing attempt after Native timeout', async () => {
    const fixture = await admittedSchedulerCase();
    const { coreDb, submit, executionBackend } = fixture;
    const workspace = openWorkspaceDb(coreDb.dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      applyScopedMigrations(workspace);
    } finally {
      workspace.sqlite.close();
    }
    const stale = submit('lease_recovery_stale');
    const release = submit('lease_recovery_release', 'pkg_release');
    const startup = submit('lease_recovery_startup', 'pkg_startup');
    await stale.heartbeat(1, schedulerHeartbeatOne);
    expect(stale.resolve(schedulerPastStartup)).toMatchObject({ status: 'rejected' });
    removeTestNativeWorkerAnchor(coreDb, release.attemptId);
    const closing = release.close('worker-final-status');
    await runSchedulerRecoveryMaintenance(coreDb, {
      executionBackend,
      held: new Map(),
      projectRecoveredTurn: async () => ({ status: 'failed' as const }),
      now: () => schedulerPastStartup,
    });
    expect(startup.resolve(schedulerPastStartup)).toMatchObject({ status: 'rejected' });
    expect(release.core().phase).toBe('closing');
    await expect(fixture.release(closing)).resolves.toMatchObject({
      state: 'pending',
      fenceRef: null,
    });
  });

  it('R15 resolves live route credentials through the exact durable attempt', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_binding');
    expect(f.resolve(schedulerHeartbeatOne)).toMatchObject({ status: 'accepted' });
    expect(f.core()).toMatchObject({
      phase: 'open',
      turnId: testEntityId('tu', 'turn_binding'),
      launchId: testEntityId('launch', 'session_binding'),
      bindingRef: `lease-binding:${testEntityId('attempt', 'lease_binding')}`,
    });
  });

  it('R16 rejects an expired lease token binding at request time', async () => {
    const { coreDb, submit } = await admittedSchedulerCase();
    const f = submit('lease_binding_expired');
    expect(f.resolve('2026-07-05T02:01:00.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
    // The retained heartbeat is still live across this boundary. The original grant cannot renew.
    await seedTestNanoHostHeartbeat(coreDb, {
      attemptId: f.attemptId,
      heartbeatTimeoutMs: 30_000,
      workerSequence: 1,
      now: () => '2026-07-05T01:59:59.000Z',
    });
    expect(f.resolve('2026-07-05T02:00:01.000Z')).toMatchObject({ status: 'accepted' });
    expect(f.resolve('2026-07-05T02:00:02.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
  });

  it('R17 rejects a lease token binding after its startup deadline', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_binding_startup_timeout');
    expect(f.resolve(schedulerPastStartup)).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
  });

  it('R18 rejects a started lease token binding after its heartbeat deadline', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_binding_heartbeat_timeout');
    await f.heartbeat(1, schedulerHeartbeatOne);
    expect(f.resolve('2026-07-05T00:00:41.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
  });

  it('R19 rejects missing, mismatched, and non-live lease token bindings', async () => {
    const f = await (await admittedSchedulerCase()).submit('lease_binding_rejected');
    expect(
      f.resolve(schedulerHeartbeatOne, { sandboxBindingRef: 'lease-binding:missing' })
    ).toEqual({ status: 'rejected', reason: 'binding-not-found' });
    expect(
      f.resolve(schedulerHeartbeatOne, { threadId: testEntityId('th', 'thread_other') })
    ).toEqual({ status: 'rejected', reason: 'lineage-mismatch' });
    f.close('completed');
    expect(f.resolve('2026-07-05T00:00:11.000Z')).toEqual({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
  });

  it('S4P W5 — arbitrates cancel vs claim and requeue vs later pass with a single transition, typed loser and no partial journal', () => {
    const coreDb = createMigratedCoreDb();
    try {
      const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
      const triggerActor = {
        kind: 'user' as const,
        id: 'usr_00000000-0000-7000-8000-000000000001',
      };
      const attemptCount = (queueEntryId: string) =>
        coreDb.sqlite
          .prepare('SELECT COUNT(*) FROM scheduler_execution_attempts WHERE queue_entry_id = ?')
          .pluck()
          .get(queueEntryId) as number;
      const journalCount = (turnId: string) =>
        coreDb.sqlite
          .prepare('SELECT COUNT(*) FROM control_executions WHERE work_id = ?')
          .pluck()
          .get(turnId) as number;

      // 1. Cancel wins against claim: claim gets typed refusal, zero attempts and zero journal rows.
      const turnCancelWins = testEntityId('tu', 's4p-w5-cancel-wins');
      const cancelWins = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor,
        queueEntryId: 'queue_s4p_w5_cancel_wins',
        workspaceId,
        threadId: testEntityId('th', 's4p-w5-thread-1'),
        turnId: turnCancelWins,
        inputRef: fixtureSchedulerInput(workspaceId, turnCancelWins, 'Cancel before claim'),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:00.000Z',
      });
      expect(
        cancelSchedulerAdmissionEntry(coreDb, {
          queueEntryId: cancelWins.queueEntryId,
          workspaceId,
        })
      ).toMatchObject({ queueEntryId: cancelWins.queueEntryId, status: 'cancelled' });
      expect(() =>
        attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
          entry: cancelWins,
          preparationInput: { admission: cancelWins },
          now: () => '2026-07-05T00:00:01.000Z',
        })
      ).toThrow();
      expect(requireSchedulerAdmissionEntry(coreDb, cancelWins.queueEntryId).status).toBe(
        'cancelled'
      );
      expect(attemptCount(cancelWins.queueEntryId)).toBe(0);
      expect(journalCount(turnCancelWins)).toBe(0);

      // 2. Claim wins against cancel: cancel returns null/loser while the single claimed attempt stays open.
      const turnClaimWins = testEntityId('tu', 's4p-w5-claim-wins');
      const claimWins = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        triggerActor,
        queueEntryId: 'queue_s4p_w5_claim_wins',
        workspaceId,
        threadId: testEntityId('th', 's4p-w5-thread-2'),
        turnId: turnClaimWins,
        inputRef: fixtureSchedulerInput(workspaceId, turnClaimWins, 'Claim before cancel'),
        requestedAgentId: 'agent_worker',
        profileRef: null,
        now: () => '2026-07-05T00:00:02.000Z',
      });
      const firstAttempt = attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry: claimWins,
        preparationInput: { admission: claimWins },
        now: () => '2026-07-05T00:00:03.000Z',
      });
      expect(() =>
        cancelSchedulerAdmissionEntry(coreDb, {
          queueEntryId: claimWins.queueEntryId,
          workspaceId,
        })
      ).toThrow('cannot be cancelled');
      expect(() =>
        attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
          entry: claimWins,
          preparationInput: { admission: claimWins },
          now: () => '2026-07-05T00:00:04.000Z',
        })
      ).toThrow();
      expect(requireSchedulerAdmissionEntry(coreDb, claimWins.queueEntryId).status).toBe(
        'admitted'
      );
      expect(attemptCount(claimWins.queueEntryId)).toBe(1);
      expect(journalCount(turnClaimWins)).toBe(1);

      // 3. Requeue vs later pass: one no-effect requeue returns the entry to queued; a stale second
      // requeue is a no-op/loser after the later pass claims a fresh attempt, leaving no partial journal.
      const closed = attemptActionOwners.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
        attemptId: firstAttempt.attemptId,
        noOutstandingEffects: true,
        cause: 'worker-busy',
        requeue: true,
        now: () => '2026-07-05T00:00:05.000Z',
      });
      expect(closed.phase).toBe('closed');
      expect(requireSchedulerAdmissionEntry(coreDb, claimWins.queueEntryId).status).toBe('queued');

      const freshEntry = requireSchedulerAdmissionEntry(coreDb, claimWins.queueEntryId);
      const secondAttempt = attemptActionOwners.createSchedulerExecutionAttempt(coreDb, {
        entry: freshEntry,
        preparationInput: { admission: freshEntry },
        now: () => '2026-07-05T00:00:06.000Z',
      });
      expect(secondAttempt.attemptId).not.toBe(firstAttempt.attemptId);
      expect(requireSchedulerAdmissionEntry(coreDb, claimWins.queueEntryId).status).toBe(
        'admitted'
      );

      // Stale requeue replay on the already-closed first attempt must not bounce the new claim back to queued.
      const staleRequeue = attemptActionOwners.closeSchedulerExecutionAttemptWithoutEffects(
        coreDb,
        {
          attemptId: firstAttempt.attemptId,
          noOutstandingEffects: true,
          cause: 'stale-worker-busy',
          requeue: true,
          now: () => '2026-07-05T00:00:07.000Z',
        }
      );
      expect(staleRequeue.phase).toBe('closed');
      expect(requireSchedulerAdmissionEntry(coreDb, claimWins.queueEntryId).status).toBe(
        'admitted'
      );
      expect(
        attemptActionOwners.requireSchedulerExecutionAttempt(coreDb, secondAttempt.attemptId).phase
      ).toBe('open');
      expect(attemptCount(claimWins.queueEntryId)).toBe(2);
      expect(journalCount(turnClaimWins)).toBe(2);
    } finally {
      coreDb.sqlite.close();
    }
  });
});
