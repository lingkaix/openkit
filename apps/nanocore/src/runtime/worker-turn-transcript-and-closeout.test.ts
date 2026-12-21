// Contract: docs/core/runtime-model.md and docs/core/storage.md: worker Turns reconcile live
// transcript events, persist diagnostics and failed/blocked/aborted terminal status, hold and
// resume accepted finals on closeout faults, and preserve single terminal outcomes under
// notification, workspace-open, and post-commit write failures.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceIdForOwner } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerCanonicalEventRecord,
  WorkerCanonicalEventRecordSchema,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { workspaceDbPath } from '../storage/fs-layout.js';
import { readPublishedTurnRun } from '../storage/work-turn-admission-read.js';
import { verifyAndMigrateExistingScopedDatabases } from '../storage/workspace-storage-migration.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createAppWithWorkspaceAuthority } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { seedTestWorkerControlReceipt } from '../test-support/nanohost-worker-lease.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { operationRequest } from '../test-support/operation-request.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  observeAcceptedCloseoutFault,
  openTestWorkspaceDb,
  recordExecutorAttempt,
  remoteGitInputFixture,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import * as attempts from './execution-attempt-records.js';
import { listWorkspaceRuntimeEvidence } from './runtime-evidence.js';
import { getWorkerCheckpoint } from './worker-checkpoints.js';
import {
  sessionCompatibilityKeyFromPackage,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceChangeSets,
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
  listWorkspaceSyncReviews,
} from './workspace-sync-records.js';

function readOriginalTurnRun(
  dataRoot: string,
  turn: Pick<ReturnType<FsStore['getTurnById']>, 'id' | 'threadId'>
) {
  return readPublishedTurnRun(workspaceDbPath(dataRoot, DEFAULT_WORKER_WORKSPACE_ID), {
    workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    threadId: turn.threadId,
    turnId: turn.id,
  });
}

describe('worker Turn transcript reconciliation and terminal closeout', () => {
  it('closes Harness length as a blocked Task after fencing with zero successor launches', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-native-length-seam-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      ownerUserId: LOCAL_USER_ID,
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store);
    const setup = createTestAgentSetup({
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const nanoHostStorage = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const fenceEntered = Promise.withResolvers<void>();
    const permitFence = Promise.withResolvers<void>();
    const executionBackend = native.executor.executionBackend!;
    const release = executionBackend.release;
    executionBackend.release = async (...args) => {
      fenceEntered.resolve();
      await permitFence.promise;
      return release.apply(executionBackend, args);
    };
    const app = createAppWithWorkspaceAuthority({
      coreDb,
      dataRoot,
      store,
      nanoHostStorage,
      fileAdmission: native.fileAdmission,
      turnExecutor: native.executor,
      workerControlGateway: native.workerControlGateway,
      agentManifests: [setup.manifest],
      openKitConfig: { defaults: { defaultAgentId: setup.manifest.id } },
    });
    const requestId = '0190f4c8-0000-7000-8000-000000000698';
    const submit = () =>
      app.request(
        ...operationRequest(
          'task.start',
          {
            workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
            threadId: DEFAULT_WORKER_THREAD_ID,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ requestId, input: 'One bounded attempt.' }),
          }
        )
      );
    try {
      const accepted = await submit();
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const original = await accepted.json();
      await native.executor.launched.promise;
      const lineage = native.executor.nativeLineage!;
      const data = {
        status: 'blocked',
        stopReason: 'length',
        evidenceManifestDigests: {},
      } as const;
      native.outside.transcripts
        .get(lineage.turnId)!
        .events.push(buildWorkerCanonicalTerminalEventRecord({ lineage, sequence: 1, data }));
      expect(
        (
          await native.workerControlGateway.recordFinalStatus({
            authorization: `Bearer ${native.executionFor(original.turn.id).workerControlToken}`,
            tokenFamily: 'worker-control',
            lineage,
            sequence: 1,
            ...data,
          })
        ).accepted
      ).toBe(true);
      for (const harness of native.outside.bindings.values()) {
        for (const binding of harness.values()) {
          if (binding.turnId === lineage.turnId) binding.state = 'completed';
        }
      }
      await Promise.race([
        fenceEntered.promise,
        delay(15_000).then(() => {
          throw new Error('Expected release fence was not reached.');
        }),
      ]);
      expect(readOriginalTurnRun(dataRoot, original.turn)?.launch.launchId).toBe(lineage.launchId);
      const db = openTestWorkspaceDb(coreDb);
      try {
        expect(
          getWorkerCheckpoint(
            db,
            DEFAULT_WORKER_WORKSPACE_ID,
            original.turn.threadId,
            original.turn.id
          )
        ).not.toBeNull();
        permitFence.resolve();
        await vi.waitFor(() => {
          expect(store.getTurnById(original.turn.id).status).toBe('completed');
          expect(
            attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
              workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
              threadId: original.turn.threadId,
              turnId: original.turn.id,
            })[0]
          ).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        });
        await native.executionFor(original.turn.id).executionSettled;
        native.executor.completion.resolve();
      } finally {
        closeTestCoreDb(db);
      }
      expect(store.getTurnById(original.turn.id).status).toBe('completed');
      const replay = await submit();
      expect(replay.status, await replay.clone().text()).toBe(202);
      const collectedDb = openTestWorkspaceDb(coreDb);
      try {
        expect(
          getWorkerCheckpoint(
            collectedDb,
            DEFAULT_WORKER_WORKSPACE_ID,
            original.turn.threadId,
            original.turn.id
          )
        ).toBeNull();
      } finally {
        closeTestCoreDb(collectedDb);
      }
      expect(await replay.json()).toMatchObject({
        state: 'blocked',
        turn: { id: original.turn.id, status: 'completed' },
      });
      expect(store.getTurnEvents(original.turn.id)).toContainEqual(
        expect.objectContaining({
          event: 'turn.completed',
          data: expect.objectContaining({ stopReason: 'length' }),
        })
      );
      const attempt = attempts.listSchedulerExecutionAttemptsForTurn(coreDb, {
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
        threadId: original.turn.threadId,
        turnId: original.turn.id,
      });
      expect(attempt).toHaveLength(1);
      expect(attempt[0]).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
      expect(native.executor.launches).toBe(1);
      expect(readOriginalTurnRun(dataRoot, original.turn)?.launch.launchId).toBe(
        attempt[0]!.launchId
      );
    } finally {
      permitFence.resolve();
      native.executor.completion.resolve();
      if (native.executor.launches) await Promise.allSettled([native.executor.execution]);
      await native.restore();
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    }
  });

  it.each([
    { expectedStatus: 'completed', mode: 'exact' },
    { expectedStatus: 'failed', mode: 'missing' },
    { expectedStatus: 'failed', mode: 'many-missing' },
    { expectedStatus: 'failed', mode: 'invalid-json' },
    { expectedStatus: 'failed', mode: 'conflict' },
    { expectedStatus: 'failed', mode: 'artifact-invalid' },
  ] as const)(
    'reconciles $mode transcript events against durable live acceptance',
    async ({ expectedStatus, mode }) => {
      const appLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-live-events-${mode}-`));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        appLog.mockRestore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        `Reconcile ${mode} worker events`
      );
      const backend = new FakeWorkerGovernanceBackend();
      backend.artifactCollectionInvalid = mode === 'artifact-invalid';
      backend.eventsJsonlFactory = async (environmentPackage) => {
        if (mode === 'invalid-json') {
          return '{private-transcript-payload\n';
        }
        const lineage: WorkerLineage = {
          launchId: environmentPackage.scope.launchId,
          packageSnapshotId: environmentPackage.snapshotId,
          requestId: environmentPackage.scope.requestId,
          threadId: environmentPackage.scope.threadId,
          turnId: environmentPackage.scope.turnId,
          workspaceId: environmentPackage.scope.workspaceId,
        };
        const transcriptRecord = WorkerCanonicalEventRecordSchema.parse({
          event: { data: { status: 'private-transcript-payload' }, type: 'worker.heartbeat' },
          kind: 'event',
          lineage,
          schemaVersion: 1,
          sequence: 0,
        });

        if (mode !== 'missing' && mode !== 'many-missing') {
          const acceptedRecord: WorkerCanonicalEventRecord =
            mode === 'conflict'
              ? WorkerCanonicalEventRecordSchema.parse({
                  ...transcriptRecord,
                  event: { data: { status: 'different' }, type: 'worker.heartbeat' },
                })
              : transcriptRecord;
          await seedTestWorkerControlReceipt(coreDb, {
            acceptedAt: '2026-07-15T00:00:00.000Z',
            lineage,
            operation: 'event_append',
            record: acceptedRecord,
            recordKey: String(acceptedRecord.sequence),
            sequence: acceptedRecord.sequence,
          });
        }

        return mode === 'many-missing'
          ? Array.from({ length: 40 }, (_, sequence) =>
              JSON.stringify({ ...transcriptRecord, sequence })
            ).join('\n')
          : `${JSON.stringify(transcriptRecord)}\n`;
      };
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          backend,
          coreDb,
          createLaunchId: () => testEntityId('launch', `as_governance_live_events_${mode}`),
          environmentBackend: { kind: 'openshell' },
          now: () => '2026-07-15T00:00:01.000Z',
        },
        mode === 'exact'
      );
      const requestId = {
        conflict: '00000000-0000-4000-8000-000000000233',
        exact: '00000000-0000-4000-8000-000000000231',
        missing: '00000000-0000-4000-8000-000000000232',
        'many-missing': '00000000-0000-4000-8000-000000000235',
        'invalid-json': '00000000-0000-4000-8000-000000000236',
        'artifact-invalid': '00000000-0000-4000-8000-000000000234',
      }[mode];
      const run = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', `as_governance_live_events_${mode}`),
        '2026-07-15T00:00:00.000Z',
        `Reconcile ${mode} worker events`,
        {
          agentSetup: createTestAgentSetup(),
          requestId,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );

      if (mode === 'exact') {
        await expect(run).resolves.toBeUndefined();
      } else if (mode === 'artifact-invalid') {
        await expect(run).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
        expect(backend.calls.at(-1)).toBe('cleanupSession');
      } else {
        await expect(run).rejects.toThrow('Worker transcript event reconciliation failed');
        const diagnosticCode =
          mode === 'conflict'
            ? 'worker_transcript_live_event_conflict'
            : mode === 'invalid-json'
              ? 'worker_transcript_invalid_json'
              : 'worker_transcript_live_event_missing';
        const sequences =
          mode === 'many-missing'
            ? `${JSON.stringify(Array.from({ length: 32 }, (_, sequence) => sequence))}; omittedSequences=8`
            : mode === 'invalid-json'
              ? '[]'
              : '[0]';
        const detail = `${diagnosticCode}; rejectedEventSequences=${sequences}`;
        expect(store.getTurnById(turn.id).error).toMatchObject({
          code: 'worker_governance_turn_failed',
          message: expect.stringContaining(detail),
        });
        expect(appLog).toHaveBeenCalledWith(expect.stringContaining(detail));
        expect((await createDemoStore({ dataRoot })).getTurnById(turn.id).error).toEqual(
          store.getTurnById(turn.id).error
        );
        expect(appLog.mock.calls.flat().join(' ')).not.toContain('private-transcript-payload');
        expect(store.getTurnById(turn.id).error?.message).not.toContain(
          'private-transcript-payload'
        );
      }
      expect(store.getTurnById(turn.id).status).toBe(expectedStatus);
    }
  );

  it('imports worker transcript records and tears down the materialized backend session', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-records-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Run in OpenShell'
    );
    await store.updateTurn(turn.id, { agentId: 'agent_opencode_host' });
    const completedAt = new Date(
      new Date(turn.startedAt ?? Date.now()).getTime() + 1000
    ).toISOString();
    const gitInput = remoteGitInputFixture();
    const agentSetup = createTestAgentSetup({
      agentId: 'agent_opencode_host',
      displayName: 'OpenCode Agent',
      provider: {
        model: 'gpt-5-codex',
        origin: 'server-providers',
        providerId: 'agent-openrouter',
        secretRef: null,
      },
    });
    const backend = new FakeWorkerGovernanceBackend({
      sandboxName: testEntityId('sbxi', 'sandbox_governance_1'),
    });
    const cleanupSession = vi.spyOn(backend, 'cleanupSession');
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_governance_1'),
        environmentBackend: { kind: 'openshell' },
        now: () => completedAt,
        readRuntimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: null,
            agentManifests: [agentSetup.manifest],
            workspaceDataSourceCatalogs: [
              {
                workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
                path: 'data-sources.jsonc',
                catalog: gitInput.workspaceDataSourceCatalog,
              },
            ],
          }),
      },
      true
    );

    await startWithExecutorAttempt(
      coreDb,
      executor,
      store,
      turn,
      testEntityId('launch', 'as_governance_1'),
      completedAt,
      'Run in OpenShell',
      {
        agentSetup,
        requestId: '00000000-0000-4000-8000-000000000201',
        triggerActor: {
          kind: 'automation',
          id: 'auto_00000000-0000-7e2e-a60f-87453e67b1c8',
          responsibleUserId: LOCAL_USER_ID,
        },
        workspaceCwd: null,
        ...gitInput,
      }
    );

    expect(backend.calls).toEqual([
      'materialize',
      'submit',
      'collectEvidence',
      'collectTranscript',
      'collectWorkspaceChanges',
      'cleanupSession',
    ]);
    expect(cleanupSession).toHaveBeenCalledOnce();
    expect(cleanupSession.mock.calls[0]).toHaveLength(1);
    expect(backend.lastPackage?.extensions.openkit).toMatchObject({
      turnInput: 'Run in OpenShell',
    });
    expect(backend.lastPackage?.scope.triggerActor).toEqual({
      kind: 'automation',
      id: 'auto_00000000-0000-7e2e-a60f-87453e67b1c8',
      responsibleUserId: LOCAL_USER_ID,
    });
    expect(backend.lastPackage?.agent).toEqual({
      agentId: 'agent_opencode_host',
      capabilityRequests: [],
      displayName: 'OpenCode Agent',
      instructions: [],
      profileId: 'default',
      profileKind: null,
      runtimeKind: 'codex',
      runtimeVersion: 'test',
    });
    expect(backend.lastPackage?.llm.routes[0]?.model).toBe('openai/gpt-5.2');
    const expectedWorktree = `/workspace/worktrees/${workerStorageDefaultWorkSlotRef(
      workspaceIdForOwner(turn.owner),
      turn.threadId
    )}`;
    expect(backend.lastPackage?.runtime.command.workingDirectory).toBe(expectedWorktree);
    expect(backend.lastContext?.workspaceRoots).toEqual([
      expect.objectContaining({
        id: 'repo',
        sourceKind: 'remote-git',
        workerPath: '/workspace/openkit',
      }),
    ]);
    expect(store.getTurnById(turn.id)).toMatchObject({
      agentId: 'agent_opencode_host',
      agentProfileId: 'default',
      status: 'completed',
      completedAt,
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(testEntityId('launch', 'as_governance_1'));
    expect(backend.lastPackage?.snapshotId).toBe(
      `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`
    );
    expect(sessionCompatibilityKeyFromPackage(backend.lastPackage!)).toMatch(
      /^sha256:[0-9a-f]{64}$/
    );
    expect(store.getTurnById(turn.id)).not.toHaveProperty('environmentPackageSnapshot');
    expect(
      store
        .listThreadItems(DEFAULT_WORKER_WORKSPACE_ID, DEFAULT_WORKER_THREAD_ID)
        .filter((item) => item.type === 'assistant-message')
    ).toEqual([
      expect.objectContaining({
        text: 'Governed worker completed the task.',
        status: 'completed',
      }),
    ]);
    expect(store.listArtifacts(DEFAULT_WORKER_WORKSPACE_ID)).toEqual([]);
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      expect(listWorkspaceInputSnapshots(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([
        expect.objectContaining({
          id: expect.stringMatching(/^wis_/),
          resourceId: 'repo',
          strategy: 'git',
        }),
      ]);
      expect(listWorkspaceMaterializationRecords(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual(
        [
          expect.objectContaining({
            id: expect.stringMatching(/^wmr_/),
            inputSnapshotId: expect.stringMatching(/^wis_/),
            materializedRootRef: expectedWorktree,
            workerSessionId: testEntityId('sbxi', 'sandbox_governance_1'),
          }),
        ]
      );
      expect(listBackendWorkspaceHandles(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([
        expect.objectContaining({
          cleanupStatus: 'cleaned',
          packageSnapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`,
          workerSessionId: testEntityId('sbxi', 'sandbox_governance_1'),
        }),
      ]);
      expect(
        listWorkspaceRuntimeEvidence(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID).filter(
          (record) => record.phase === 'teardown'
        )
      ).toEqual([
        expect.objectContaining({
          launchId: testEntityId('launch', 'as_governance_1'),
          backendType: 'openshell',
          backendVersion: '0.0.63',
          outcome: 'succeeded',
          phase: 'teardown',
          placement: 'local',
          stopReason: 'completed',
          summary: 'Worker backend teardown succeeded.',
          threadId: DEFAULT_WORKER_THREAD_ID,
          turnId: turn.id,
          workerImage: 'openkit/worker-codex:dev',
        }),
      ]);
      expect(listWorkspaceChangeSets(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([]);
      expect(listWorkspaceSyncReviews(workspaceDb, DEFAULT_WORKER_WORKSPACE_ID)).toEqual([]);
      expect(
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          DEFAULT_WORKER_WORKSPACE_ID,
          `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`
        )
      ).toMatchObject({
        snapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_1')}`,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
        turnId: turn.id,
        launchId: testEntityId('launch', 'as_governance_1'),
        agentId: 'agent_opencode_host',
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }
  });

  it.each(['failed', 'completed', 'over-16-kib'] as const)(
    'preserves accepted diagnostics in one failure closeout log: %s',
    async (kind) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-failure-log-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onTestFinished(async () => {
        log.mockRestore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Inspect failure diagnostics'
      );
      const diagnostics = {
        ...(kind === 'over-16-kib'
          ? Object.fromEntries(
              Array.from({ length: 17 }, (_, index) => [`summary${index}`, 'x'.repeat(1000)])
            )
          : {}),
        timeline: JSON.stringify({
          startedAt: '2026-10-05T00:00:00.000Z',
          entries: Array.from({ length: 8 }, (_, ms) => ({
            label: 'heartbeat',
            reason: 'accepted',
            ms,
            durationMs: 0,
          })),
          dropped: 0,
        }),
      };
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          awaitWorkerCompletion: async () => ({
            acceptedAt: '2026-07-15T00:00:03.000Z',
            status: kind === 'completed' ? 'completed' : 'failed',
            stopReason: kind === 'completed' ? 'completed' : 'error',
            diagnostics,
          }),
          backend: new FakeWorkerGovernanceBackend(),
          coreDb,
          createLaunchId: () => testEntityId('launch', 'as_failure_log'),
          environmentBackend: { kind: 'openshell' },
          now: () => '2026-07-15T00:00:03.000Z',
        },
        'publish'
      );

      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_failure_log'),
        '2026-07-15T00:00:00.000Z',
        'Inspect failure diagnostics',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000253',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
      const failureRecords = log.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((record) => record.event === 'worker.turn.failed');
      if (kind === 'completed') {
        expect(failureRecords).toHaveLength(0);
      } else {
        expect(failureRecords).toHaveLength(1);
        const record = failureRecords[0];
        expect(record).toMatchObject({
          event: 'worker.turn.failed',
          turnId: turn.id,
          status: 'failed',
          diagnostics: { timeline: diagnostics.timeline },
        });
        expect(record.diagnostics).toEqual(diagnostics);
        expect(record).not.toHaveProperty('droppedDiagnostics');
        if (kind === 'over-16-kib') {
          const bytes = Buffer.byteLength(JSON.stringify(diagnostics));
          expect(bytes).toBeGreaterThan(16 * 1024);
          expect(bytes).toBeLessThan(64 * 1024);
          expect(Object.keys(diagnostics).at(-1)).toBe('timeline');
        }
      }
    }
  );

  it.each([
    'none',
    'native-cause',
    'native-summary',
    'stream-failed',
    'unsupported-feature',
    'unsupported-later-success',
    'unsupported-other-package',
    'unknown-code',
  ] as const)(
    'collects durable outputs and preserves a failed worker status with %s inference',
    async (inference) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-failed-status-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Observe failed worker status'
      );
      const launchId = testEntityId('launch', 'as_failed_status_1');
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = 'lease-binding:failed-status';
      const requestId = '00000000-0000-4000-8000-000000000253';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId,
        requestId,
        sandboxBindingRef,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const backend = new FakeWorkerGovernanceBackend();
      const executor = await createAdmittedModeledWorkerExecutor(
        {
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          awaitWorkerCompletion: async () => {
            backend.calls.push('awaitWorkerCompletion');
            if (
              inference !== 'none' &&
              inference !== 'native-cause' &&
              inference !== 'native-summary'
            ) {
              const workspaceDb = openTestWorkspaceDb(coreDb, workspaceIdForOwner(turn.owner));
              try {
                const call = await startCapabilityCall({
                  callId: 'cap_00000000-0000-7f2b-b135-926773b575d9',
                  workspaceDb,
                  workspaceId: workspaceIdForOwner(turn.owner),
                  threadId: turn.threadId,
                  turnId: turn.id,
                  launchId,
                  packageSnapshotId:
                    inference === 'unsupported-other-package' ? 'aepsnap_other' : packageSnapshotId,
                  authorityActor: { kind: 'user', id: LOCAL_USER_ID },
                  capabilityId: 'llm.responses',
                  family: 'llm',
                  operation: 'responses',
                  serviceRef: 'worker-inference-gateway',
                  redactionClass: 'metadata-only',
                  now: new Date('2026-07-15T00:00:01Z'),
                });
                await finishCapabilityCall({
                  workspaceDb,
                  callId: call.id,
                  status: 'failed',
                  errorCode: inference.startsWith('unsupported-')
                    ? 'unsupported_gateway_feature'
                    : inference === 'unknown-code'
                      ? 'unknown-internal-detail'
                      : 'worker_inference_stream_failed',
                });
                if (inference === 'unsupported-later-success') {
                  const retry = await startCapabilityCall({
                    ...call.context,
                    callId: 'cap_00000000-0000-7158-864b-fa1dd313e4c0',
                    workspaceDb,
                    now: new Date('2026-07-15T00:00:02Z'),
                  });
                  await finishCapabilityCall({
                    workspaceDb,
                    callId: retry.id,
                    status: 'succeeded',
                  });
                }
              } finally {
                closeTestCoreDb(workspaceDb);
              }
            }
            return {
              acceptedAt: '2026-07-15T00:00:03.000Z',
              status: 'failed' as const,
              stopReason: 'error',
              ...(inference === 'native-cause'
                ? {
                    diagnostics: {
                      failureCause: 'DeepSeek model returned a completed response with no content.',
                    },
                  }
                : inference === 'native-summary'
                  ? { diagnostics: { native: 'Native setup failed' } }
                  : {}),
            };
          },
          backend,
          coreDb,
          createLaunchId: () => launchId,
          environmentBackend: { kind: 'openshell' },
          now: () => '2026-07-15T00:00:03.000Z',
        },
        'publish'
      );

      await expect(
        executor.startTurn(store, turn.id, 'Observe failed worker status', {
          attemptId: testEntityId('attempt', `lease_${turn.id}`),
          launchId,
          agentSetup: createTestAgentSetup(),
          requestId,
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
      ).resolves.toBeUndefined();
      expect(backend.calls).toEqual([
        'materialize',
        'submit',
        'awaitWorkerCompletion',
        'collectEvidence',
        'collectTranscript',
        'collectWorkspaceChanges',
        'cleanupSession',
      ]);
      expect(store.getTurnById(turn.id).status).toBe('failed');
      const expectedError = {
        code:
          inference === 'unsupported-feature'
            ? 'unsupported_gateway_feature'
            : 'worker_governance_turn_failed',
        message:
          inference === 'unsupported-feature'
            ? 'The Gateway cannot preserve the requested features for the selected model route. Choose a compatible model route and start a new Task in the same Thread to continue its native conversation. If you need a fresh native conversation, start the Task in a new Thread.'
            : inference === 'native-cause'
              ? 'DeepSeek model returned a completed response with no content.'
              : inference === 'native-summary'
                ? 'Native setup failed'
                : 'Worker reported terminal status: failed.' +
                  (inference === 'stream-failed'
                    ? ' Last worker inference stream failed before completion.'
                    : ''),
      };
      expect(store.getTurnById(turn.id).error).toEqual(expectedError);
      if (inference === 'native-cause') {
        for (const canary of [
          ['sk', 'reviewerSyntheticToken123'].join('-'),
          '/private/customer/project/payroll.txt',
          'CONFIDENTIAL_PROMPT_CANARY',
        ]) {
          expect(store.getTurnById(turn.id).error?.message).not.toContain(canary);
        }
      }
      expect(store.getTurnEvents(turn.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            data: expect.objectContaining({
              stopReason: 'error',
              type: 'turn-completed',
              turn: expect.objectContaining({ error: expectedError }),
            }),
            event: 'turn.completed',
          }),
        ])
      );
    }
  );

  it('keeps the interrupted Turn and original launch after an aborted final', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-retained-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Interrupt a resident worker'
    );
    const launchId = testEntityId('launch', 'as_retained_1');
    const sandboxBindingRef = 'lease-binding:retained';
    await recordExecutorAttempt(coreDb, {
      requestId: '00000000-0000-4000-8000-000000000256',
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        awaitWorkerCompletion: async () => ({
          acceptedAt: '2026-07-15T00:00:03.000Z',
          status: 'interrupted' as const,
          stopReason: 'aborted',
        }),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        now: () => '2026-07-15T00:00:03.000Z',
      },
      'publish'
    );

    await executor.startTurn(store, turn.id, 'Interrupt a resident worker', {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId: '00000000-0000-4000-8000-000000000256',
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });

    expect(store.getTurnById(turn.id)).toMatchObject({
      error: { code: 'worker_governance_turn_cancelled' },
      status: 'interrupted',
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
    expect(backend.calls.at(-1)).toBe('cleanupSession');
  });

  it.each([{ cleanupMessage: null }])(
    'persists primary HTTP facts with cleanup diagnostic $cleanupMessage',
    async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-primary-fetch-failure-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Observe failed fetch'
      );
      const backend = new FakeWorkerGovernanceBackend();
      const explanation = {
        code: 'git_fetch_http_refused',
        stage: 'workspace_materialization',
        operation: 'git.fetch',
        dependency: 'git_remote',
        producer: 'worker-shim',
        observedAt: '2026-09-22T00:00:00.000Z',
        basis: 'direct_observation',
        subprocess: 'exit',
        httpStatus: 403,
        enforcement: 'unavailable',
        evidence: { availability: 'partial', outputTruncated: false },
      } as const;
      const primaryError = Object.assign(
        new Error('Repository access returned HTTP 403; attribution unavailable.'),
        { explanation }
      );
      vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
        await attempts.acceptSchedulerExecutionObservation(coreDb, await backend.inspect(input));
        throw primaryError;
      });
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_fetch_failure'),
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-06-16T00:00:00.000Z',
      });

      const execution = startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_fetch_failure'),
        '2026-06-15T23:59:59.000Z',
        'Observe failed fetch',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000205',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
      await expect(execution).rejects.toThrow('Repository access returned HTTP 403');
      expect(store.getTurnById(turn.id)).toMatchObject({
        status: 'failed',
        error: { explanation },
      });
      expect(store.getTurnEvents(turn.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'turn.completed',
            data: expect.objectContaining({
              turn: expect.objectContaining({ error: expect.objectContaining({ explanation }) }),
            }),
          }),
        ])
      );
      expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
    }
  );

  it('fails with one terminal outcome when workspace storage cannot be opened', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-workspace-open-fail-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Fail workspace storage open'
    );
    await recordExecutorAttempt(coreDb, {
      launchId: testEntityId('launch', 'as_workspace_open_fail_1'),
      packageSnapshotId: `aepsnap_${turn.id}_as_workspace_open_fail_1`,
      sandboxBindingRef: `lease-binding:${turn.id}`,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const healthy = await store.createWorkspace('Healthy quarantine control');
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId: healthy.id });
    const {
      value: { owner },
    } = await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest);
    await shutdownControlStoreWorkerClient();
    rmSync(workspaceDbPath(dataRoot, DEFAULT_WORKER_WORKSPACE_ID), { force: true });
    mkdirSync(workspaceDbPath(dataRoot, DEFAULT_WORKER_WORKSPACE_ID), { recursive: true });
    await verifyAndMigrateExistingScopedDatabases(dataRoot);
    const reopenedStore = new FsStore({ dataRoot });
    const executor = new WorkerGovernanceTurnExecutor({
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend: new FakeWorkerGovernanceBackend(),
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_workspace_open_fail_1'),
      environmentBackend: { kind: 'openshell' },
      readNanoHostEnvironment: owner.readSnapshot,
    });

    await expect(
      executor.startTurn(store, turn.id, 'Fail workspace storage open', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId: testEntityId('launch', 'as_workspace_open_fail_1'),
        sandboxBindingRef: `lease-binding:${turn.id}`,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000208',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toThrow();

    expect(scopeAdmissionFailures(dataRoot)).toContainEqual({
      scope: 'workspace',
      id: workspaceIdForOwner(turn.owner),
      check: 'database',
    });
    const app = createAppWithWorkspaceAuthority({
      coreDb,
      dataRoot,
      store: reopenedStore,
      turnExecutor: executor,
    });
    const refused = await app.request(
      ...operationRequest('workspace.read', {
        workspaceId: workspaceIdForOwner(turn.owner),
      })
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('quarantined'),
    });
    const available = await app.request(
      ...operationRequest('workspace.read', { workspaceId: healthy.id })
    );
    expect(available.status).toBe(200);
    expect(await available.json()).toMatchObject({ id: healthy.id });
    expect(
      lstatSync(workspaceDbPath(dataRoot, workspaceIdForOwner(turn.owner))).isDirectory()
    ).toBe(true);
    expect(readdirSync(workspaceDbPath(dataRoot, workspaceIdForOwner(turn.owner)))).toEqual([]);
    const progress = await app.request(
      ...operationRequest(
        'thread.create',
        { workspaceId: healthy.id },
        { body: JSON.stringify({ name: 'Healthy progress', requestId: randomUUID() }) }
      )
    );
    expect(progress.status).toBe(200);
  });

  it('preserves and resumes the accepted final after the shared terminal write fails', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Fail completed turn persistence'
    );
    const client = getControlStoreWorkerClient();
    const terminal = client.terminal.bind(client);
    const updateTurnSpy = vi
      .spyOn(client, 'terminal')
      .mockImplementation(async (database, input) => {
        if (input.turn.record.status === 'completed') {
          throw new Error('completed turn persistence failed');
        }
        return await terminal(database, input);
      });
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', 'as_completed_turn_persistence_fail_1'),
        environmentBackend: { kind: 'openshell' },
      },
      true
    );
    const closeout = observeAcceptedCloseoutFault(coreDb, store, turn.id, backend, executor);

    try {
      await expect(
        startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', 'as_completed_turn_persistence_fail_1'),
          new Date().toISOString(),
          'Fail completed turn persistence',
          {
            agentSetup: createTestAgentSetup(),
            requestId: '00000000-0000-4000-8000-000000000211',
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        )
      ).rejects.toThrow('completed turn persistence failed');

      expect(store.getTurnLineage(turn)?.launchId).toBe(
        testEntityId('launch', 'as_completed_turn_persistence_fail_1')
      );
      expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
      await closeout.expectHeld();
    } finally {
      updateTurnSpy.mockRestore();
    }
    await closeout.retryAndReplay();
  });

  it('fails terminally when the backend rejects without an error value', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-admitted-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Reject without an error value'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const collectEvidenceSpy = vi.spyOn(backend, 'collectEvidence').mockRejectedValue(undefined);
    const executor = await createAdmittedModeledWorkerExecutor({
      now: () => new Date().toISOString(),
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      coreDb,
      backend,
      createLaunchId: () => testEntityId('launch', 'as_falsey_rejection_1'),
      environmentBackend: { kind: 'openshell' },
    });
    let rejected = false;

    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_falsey_rejection_1'),
        new Date().toISOString(),
        'Reject without an error value',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000101',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
    } catch {
      rejected = true;
    } finally {
      collectEvidenceSpy.mockRestore();
    }

    expect({
      rejected,
      status: store.getTurnById(turn.id).status,
      terminalEvents: store
        .getTurnEvents(turn.id)
        .filter((event) => event.event === 'turn.completed'),
    }).toEqual({
      rejected: true,
      status: 'failed',
      terminalEvents: [
        expect.objectContaining({ data: expect.objectContaining({ stopReason: 'error' }) }),
      ],
    });
  });

  it('keeps one terminal outcome when completion notification fails before persistence', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-terminal-notify-fail-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
    });

    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
    });
    const turn = await createAssignedTurn(
      store,
      DEFAULT_WORKER_WORKSPACE_ID,
      DEFAULT_WORKER_THREAD_ID,
      'Fail completion notification'
    );
    const unsubscribe = store.addTurnListener(turn.id, (event) => {
      if (event.data.type === 'turn-completed' && event.data.stopReason === 'completed') {
        throw new Error('completion notification failed before persistence');
      }
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        coreDb,
        backend: new FakeWorkerGovernanceBackend(),
        createLaunchId: () => testEntityId('launch', 'as_terminal_notify_fail_1'),
        environmentBackend: { kind: 'openshell' },
      },
      true
    );
    let failure: unknown = null;

    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_terminal_notify_fail_1'),
        new Date().toISOString(),
        'Fail completion notification',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000102',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      );
    } catch (error) {
      failure = error;
    } finally {
      unsubscribe();
    }

    const durableStore = await createDemoStore({ dataRoot });
    const durableTurn = durableStore.getTurnById(turn.id);
    const terminalEvents = durableStore
      .getTurnEvents(turn.id)
      .filter((event) => event.event === 'turn.completed');

    expect(failure).toBeInstanceOf(Error);
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      data: { turn: { status: durableTurn.status } },
    });
  });

  it.each(['turn', 'turn-event'] as const)(
    'terminalizes after the failed %s write reports an after-write failure',
    async (failurePoint) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-governance-${failurePoint}-fail-`));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const turn = await createAssignedTurn(
        store,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        `Fail ${failurePoint} persistence`
      );
      const backend = new FakeWorkerGovernanceBackend();
      const requestId =
        failurePoint === 'turn'
          ? '00000000-0000-4000-8000-000000000104'
          : '00000000-0000-4000-8000-000000000105';
      const collectEvidenceSpy = vi
        .spyOn(backend, 'collectEvidence')
        .mockRejectedValue(new Error('worker execution failed'));
      let restoreFailure = (): void => {};
      let injected = false;

      if (failurePoint === 'turn') {
        const client = getControlStoreWorkerClient();
        const terminal = client.terminal.bind(client);
        const spy = vi.spyOn(client, 'terminal').mockImplementation(async (database, input) => {
          const committed = await terminal(database, input);
          if (!injected && input.turn.record.status === 'failed') {
            injected = true;
            throw new Error('failed Turn persistence reported failure after write');
          }
          return committed;
        });
        restoreFailure = () => spy.mockRestore();
      } else {
        const emitTurnEvent = store.emitTurnEvent.bind(store);
        const spy = vi.spyOn(store, 'emitTurnEvent').mockImplementation((id, event) => {
          const emitted = emitTurnEvent(id, event);
          if (
            !injected &&
            event.data.type === 'turn-completed' &&
            event.data.turn.status === 'failed'
          ) {
            injected = true;
            throw new Error('failed Turn event reported failure after write');
          }
          return emitted;
        });
        restoreFailure = () => spy.mockRestore();
      }

      const executor = await createAdmittedModeledWorkerExecutor({
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        coreDb,
        backend,
        createLaunchId: () => testEntityId('launch', `as_${failurePoint}_fail_1`),
        environmentBackend: { kind: 'openshell' },
      });
      let failure: unknown = null;

      try {
        await startWithExecutorAttempt(
          coreDb,
          executor,
          store,
          turn,
          testEntityId('launch', `as_${failurePoint}_fail_1`),
          new Date().toISOString(),
          `Fail ${failurePoint} persistence`,
          {
            agentSetup: createTestAgentSetup(),
            requestId,
            triggerActor: turn.triggerActor,
            workspaceRoots: [],
          }
        );
      } catch (error) {
        failure = error;
      } finally {
        restoreFailure();
        collectEvidenceSpy.mockRestore();
      }
      expect(injected).toBe(true);
      const durableStore = await createDemoStore({ dataRoot });
      expect(failure).toBeInstanceOf(AggregateError);
      expect(durableStore.getTurnById(turn.id)).toMatchObject({ status: 'failed' });
      expect(
        durableStore.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed')
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ stopReason: 'error' }),
        }),
      ]);
    }
  );
});
