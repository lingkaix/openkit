import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  type WorkerCanonicalEventRecord,
  WorkerCanonicalEventRecordSchema,
} from '@openkit/worker-protocol';
import { afterAll, describe, expect, it } from 'vitest';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { FsStore } from '../lib/store.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from '../runtime/execution-attempts.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import { createWorkerControlAcceptedRecordRecorder } from '../runtime/worker-control-records.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-binding-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
  seedTestWorkerControlReceipt,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeFactoryCoreDb } from '../test-support/native-factory-admission.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openWorkspaceDb } from './db.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { readWorkObservations } from './work-observations.js';

const createdRoots: string[] = [];

afterAll(() => {
  for (const root of createdRoots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function sha256Digest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

describe('worker artifact authority recheck after observation source collection', () => {
  it('rechecks current artifact authority after collecting an accepted observation source', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-observation-source-authority-');
    createdRoots.push(coreDb.dataRoot);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    const ownerUserId = ensureLocalUser(coreDb);
    await createDemoStore({ dataRoot: coreDb.dataRoot });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    await shutdownControlStoreWorkerClient();
    const store = new FsStore({ dataRoot: coreDb.dataRoot });
    store.setLiveCaptureCoverage({ scope: 'server', value: 'on' });

    const agentSetup = createTestAgentSetup();
    await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
      deploymentId: 'deployment_fake_executor',
      identityId: 'identity_fake_executor',
      allocationAt: '2026-07-15T00:00:00.000Z',
      readyAt: '2026-07-15T00:00:01.000Z',
    });
    const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    const requestId = '00000000-0000-4000-8000-000000000270';
    const workerRequest = 'Collect accepted observation source before authority revocation';
    const turn = await store.createTurn(
      workspaceId,
      threadId,
      workerRequest,
      { kind: 'user', id: ownerUserId },
      null,
      {
        status: 'pending',
        agentId: agentSetup.manifest.id,
        executorKind: 'worker',
        triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
      }
    );
    const launchId = testEntityId('launch', `as_obs_authority_${turn.id}`);
    const attemptId = testEntityId('attempt', `lease_${turn.id}`);
    const sandboxBindingRef = `lease-binding:${turn.id}`;
    const inputRef = await stageSchedulerStartInput(
      coreDb.dataRoot,
      { workspaceId, threadId, turnId: turn.id },
      requestId,
      workerRequest
    );
    const queued = await admitCoreScheduler(coreDb, {
      mode: 'create',
      entry: {
        backendId: 'nanohost',
        queueEntryId: `queue_${turn.id}`,
        requestId,
        requestedAgentId: agentSetup.manifest.id,
        timestamp: '2026-07-15T00:00:01.000Z',
        triggerActor: { kind: 'user', id: ownerUserId },
        workspaceId,
        threadId,
        turnId: turn.id,
        inputRef,
      },
    });
    if (queued.kind !== 'queue') throw new Error('Expected observation authority queue entry.');
    await createSchedulerExecutionAttemptAsync(coreDb, {
      entry: queued.entry,
      attemptId,
      preparationInput: { turnInput: workerRequest },
      now: () => '2026-07-15T00:00:01.000Z',
    });
    await bindSchedulerExecutionAttemptSession(coreDb, {
      attemptId,
      launchId,
      now: () => '2026-07-15T00:00:01.000Z',
    });
    await finalizeSchedulerExecutionAttemptInput(coreDb, {
      attemptId,
      inputRef: `aepsnap_${turn.id}_${launchId}`,
      bindingRef: sandboxBindingRef,
      now: () => '2026-07-15T00:00:01.000Z',
    });

    let lastPackage: AgentEnvironmentPackage | undefined;
    let lastSandboxBindingRef: string | undefined;
    let metadata!: WorkerCanonicalEventRecord;
    let originalEvents!: WorkerCanonicalEventRecord[];
    const { owner } = nativeStorage.value;

    const backend: WorkerGovernanceBackend = {
      id: 'nanohost',
      describeCapabilities: async () => ({
        capabilities: ['container', 'transcript-sink', 'worker-control'],
        dynamicCapabilities: [],
        kind: 'openshell',
        version: '0.0.63',
      }),
      validatePackage: async () => [],
      planSession: (pkg) => ({
        launchId: pkg.scope.launchId,
        backendKind: 'openshell',
        backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
        deploymentId: 'deployment_fake_executor',
        packageSnapshotId: pkg.snapshotId,
        runtimeTargetId: 'runtime-target-test',
        stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
        transientProviderInstanceId: null,
      }),
      materialize: async (pkg, context) => {
        lastPackage = pkg;
        lastSandboxBindingRef = context?.sandboxBindingRef;
        await context?.beforeMaterialization?.();
        return {
          retainedStorage: {
            attachmentGeneration: 1,
            storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
            workSlotRef: workerStorageDefaultWorkSlotRef(pkg.scope.workspaceId, pkg.scope.threadId),
          },
          backendKind: 'openshell' as const,
          command: {
            argv: pkg.runtime.command.argv,
            workingDirectory: pkg.runtime.command.workingDirectory,
          },
          controlMode: pkg.control.mode,
          packageId: pkg.packageId,
          packageSnapshotId: pkg.snapshotId,
          requiredCapabilities: pkg.backend.requiredCapabilities,
          sandbox: {
            name: backend.planSession(pkg).backendSessionId,
            source: 'openkit/worker-codex:dev',
            state: 'created' as const,
          },
          workspaceInputs: [],
        };
      },
      prepareLaunch: async () => {},
      submit: async (input) => {
        const pkg = lastPackage!;
        // Modeled backend has no live Host T1; record exact launch + finalized package snapshot once.
        admitTestWorkerTurn(store, turn, pkg.scope.launchId, {
          attemptId,
          harnessKind: 'codex',
          environmentPackageSnapshotId: pkg.snapshotId,
        });
        return {
          ...input,
          disposition: 'accepted' as const,
          execution: 'pending' as const,
          fenceRef: null,
          outcomeRef: null,
        };
      },
      inspect: async (input) => ({
        ...input,
        disposition: 'accepted' as const,
        execution: 'terminal' as const,
        fenceRef: null,
        outcomeRef: null,
      }),
      cancel: async (input) => ({
        ...input,
        disposition: 'accepted' as const,
        execution: 'unknown' as const,
        fenceRef: null,
        outcomeRef: null,
      }),
      collectEvidence: async () => [],
      collectTranscript: async () => {
        const pkg = lastPackage!;
        // No provenance requirement can supply an earlier artifact-authority refusal in this case.
        expect(pkg.control.transcript?.runtimeProvenance).toBeUndefined();
        const bytes = Buffer.from('hold');
        metadata = WorkerCanonicalEventRecordSchema.parse({
          schemaVersion: 1,
          kind: 'event',
          lineage: {
            workspaceId: pkg.scope.workspaceId,
            threadId: pkg.scope.threadId,
            turnId: pkg.scope.turnId,
            launchId: pkg.scope.launchId,
            requestId: pkg.scope.requestId,
            packageSnapshotId: pkg.snapshotId,
          },
          sequence: 0,
          event: {
            type: 'observation.recorded',
            data: {
              observationId: 'authority-source',
              sourceRef: 'authority-source',
              sourceSequence: 0,
              observedAt: pkg.createdAt,
              fact: {
                kind: 'assistant',
                runtimeOriginRef: null,
                phase: 'updated',
                messageRef: 'authority-message',
                representation: 'delta',
              },
              content: {
                state: 'expected',
                mediaType: 'text/plain',
                boundary: 'assistant.text',
                bytes: bytes.length,
                chunkCount: 1,
                sha256: sha256Digest(bytes),
              },
            },
          },
        });
        const chunk = WorkerCanonicalEventRecordSchema.parse({
          schemaVersion: 1,
          kind: 'event',
          lineage: metadata.lineage,
          sequence: 1,
          event: {
            type: 'observation.content.chunk',
            data: {
              observationId: 'authority-source',
              chunkIndex: 0,
              byteOffset: 0,
              encoding: 'base64',
              data: bytes.toString('base64'),
            },
          },
        });
        await createWorkerControlAcceptedRecordRecorder(coreDb).prepareObservation!(metadata);
        await seedTestWorkerControlReceipt(coreDb, {
          acceptedAt: pkg.createdAt,
          lineage: metadata.lineage,
          operation: 'event_append',
          record: metadata,
          recordKey: '0',
          sequence: 0,
        });
        originalEvents = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-events', [
          metadata.lineage,
        ]);
        const directory = join(coreDb.dataRoot, 'capture', 'runtime', 'observations');
        mkdirSync(directory, { recursive: true });
        const sourcePath = join(directory, '0.jsonl');
        writeFileSync(sourcePath, `${JSON.stringify(metadata)}\n${JSON.stringify(chunk)}\n`, {
          mode: 0o600,
        });
        // Source I/O and recovery still follow this awaited collection boundary.
        coreDb.sqlite.transaction(() => {
          disableCanonicalUser(coreDb, ownerUserId, new Date('2026-07-15T00:00:02.000Z'));
        })();
        return {
          credentialCheckValues: {
            sensitiveValues: [...(lastSandboxBindingRef ? [lastSandboxBindingRef] : [])],
            loopbackDigests: [
              createHash('sha256').update('a'.repeat(43)).digest('hex'),
              createHash('sha256').update('b'.repeat(43)).digest('hex'),
            ],
            routeTokenHashes: {
              workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
              inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
              capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
            },
          },
          eventsJsonl: `${JSON.stringify(metadata)}\n`,
          observationSources: [{ metadata, sourcePath }],
        };
      },
      collectWorkspaceChanges: async () => [],
      release: async (input) => {
        const { proof: _proof, ...correlation } = input;
        return {
          ...correlation,
          state: 'released' as const,
          fenceRef: `fixture-fence:${input.attemptId}`,
        };
      },
      cleanupSession: async () => {},
    };

    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
      readNanoHostEnvironment: owner.readSnapshot,
      commitNanoHostCloseout: owner.classifyRecovery,
      async admitNanoHostSubmission({
        attemptId: currentAttemptId,
        observedAt = '2026-07-15T00:00:03.000Z',
      }) {
        const currentAttempt = attempts.requireSchedulerExecutionAttempt(coreDb, currentAttemptId);
        if (readRetainedNanoHostSubmission(coreDb, currentAttemptId))
          return { state: 'inspect-original', attempt: currentAttempt };
        const anchor = await readAdmittedBackendSession(coreDb, currentAttemptId);
        if (!anchor || anchor.workspaceHandoffState !== 'complete')
          throw new Error('The modeled Worker has no exact admitted materialization.');
        const target = await owner.readRuntimeTarget(anchor.runtimeTargetId);
        if (target.state !== 'ready' || !target.value)
          throw new Error('The modeled Worker has no admitted RuntimeTarget.');
        const entry = requireSchedulerAdmissionEntry(coreDb, currentAttempt.queueEntryId);
        const placement = {
          runtimeTargetId: target.value.targetId,
          identityId: target.value.identityId,
          deploymentId: anchor.deploymentId,
          physicalEpoch: anchor.originPhysicalEpoch,
          connectionGeneration: target.value.connectionGeneration,
          workspaceId: anchor.workspaceId,
          threadId: anchor.threadId,
          launchId: anchor.launchId,
        };
        retainPreparedTestNanoHostSubmission(coreDb, {
          admission: entry,
          attemptId: currentAttemptId,
          targetId: target.value.targetId,
          generation: String(target.value.connectionGeneration),
          observedAt,
          authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
        });
        await seedTestNanoHostWorkerLaunch(
          coreDb,
          currentAttemptId,
          {
            launchId: anchor.launchId,
            packageSnapshotId: anchor.packageSnapshotId,
            workerControlTokenHash: 'a'.repeat(64),
            workerInferenceTokenHash: 'b'.repeat(64),
            workerCapabilityTokenHash: 'c'.repeat(64),
          },
          observedAt
        );
        return {
          state: 'admitted-now',
          attempt: attempts.requireSchedulerExecutionAttempt(coreDb, currentAttemptId),
        };
      },
    });

    try {
      await expect(
        withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId, memberUserIds: [ownerUserId] },
          () =>
            executor.startTurn(store, turn.id, workerRequest, {
              attemptId,
              launchId,
              agentSetup,
              requestId,
              sandboxBindingRef,
              triggerActor: turn.triggerActor,
              workspaceRoots: [],
            })
        )
      ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-events', [metadata.lineage])
      ).toEqual(originalEvents);
      const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        const rows = readWorkObservations(db, { threadId, turnId: turn.id });
        expect(
          rows.some(
            (row) =>
              row.type === 'runtime.observed' && row.payload.observationId === 'authority-source'
          )
        ).toBe(true);
        expect(rows.filter((row) => row.type === 'content.published')).toEqual([]);
      } finally {
        db.sqlite.close();
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
    }
  }, 60_000);
});
