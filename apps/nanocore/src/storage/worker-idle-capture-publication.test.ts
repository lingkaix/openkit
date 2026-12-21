import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import type { ExecutionJournalRef } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import type { NanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import type {
  WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import * as captureOwner from '../runtime/workspace-capture-publication.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import {
  admitFactoryRetirementSuccessor,
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryStorageBinding,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { TEST_NANOHOST_PHYSICAL_EPOCH } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileAdmissionError } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';

describe('worker idle capture publication and ambiguity preservation', () => {
  const openRoots: string[] = [];

  afterAll(() => {
    for (const root of openRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const capturePublicationFaults = ['capture-result', 'idle', 'idle-epoch'] as const;
  it.each(capturePublicationFaults)('capture publication: %s', async (fault) => {
    const idleCapture = fault === 'idle' || fault === 'idle-epoch';
    let coreDb = await createNativeFactoryCoreDb('openkit-idle-capture-');
    const dataRoot = coreDb.dataRoot;
    openRoots.push(dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: DEMO_WORKSPACE_ID });
    const manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Capture fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const options = { readRuntimeConfig: () => configuration };
    let native = await createNativeTaskAdmissionFixture(coreDb, store, options);
    let admitted: Awaited<ReturnType<typeof native.admitTurn>> | undefined;
    let journalRef: ExecutionJournalRef | undefined;
    const writeIntent = vi
      .mocked(store.writeWorkspaceExecutionJournalIntent)
      .getMockImplementation();
    if (!writeIntent) throw new Error('Native admission has no real journal observer.');
    const intents = vi
      .spyOn(store, 'writeWorkspaceExecutionJournalIntent')
      .mockImplementation(async (...args) => {
        const invocation = await writeIntent(...args);
        journalRef = invocation.ref.execution;
        return invocation;
      });
    onTestFinished(() => intents.mockRestore());
    let db: ReturnType<typeof openWorkspaceDb> | undefined;
    const workingRoot = mkdtempSync(join(tmpdir(), 'refused-capture-work-'));
    const workingFile = join(workingRoot, 'current.patch');
    let durableCore: ReturnType<typeof openCoreDb> | undefined;
    let durableCapacity: WorkerGovernanceBackend | undefined;
    let idleCollection = false;
    let arrivedStage: string | undefined;
    const candidateResults: { requestId: string; result: Record<string, unknown> }[] = [];
    const assertCandidateJournal = () => {
      // A cleanup boundary can collect separately after a lost capture ACK. Each
      // exact request still has one original result and one consumption tuple.
      const candidates = new Map<string, Record<string, unknown>>();
      for (const candidate of candidateResults) {
        const original = candidates.get(candidate.requestId);
        if (original) expect(candidate.result).toStrictEqual(original);
        else candidates.set(candidate.requestId, candidate.result);
      }
      expect(candidates.size).toBeGreaterThan(0);
      for (const [requestId, result] of candidates) {
        const fingerprint = commandInputHash(result);
        const rows = [coreDb, db!].flatMap((database) => {
          const records = database.sqlite
            .prepare(`SELECT state, control_json FROM control_execution_steps
            WHERE json_extract(invocation_json, '$.carriage.requestId') = ?
              AND json_extract(invocation_json, '$.carriage.operation') = 'workspace.collect'`)
            .all(requestId) as { state: string; control_json: string }[];
          return records.map((row) => ({ ...row, owner: database.scope }));
        });
        const original = rows.filter(
          (row) => JSON.parse(row.control_json).kind !== 'consume-receipt'
        );
        const consumed = rows.filter(
          (row) => JSON.parse(row.control_json).kind === 'consume-receipt'
        );
        expect(original).toHaveLength(1);
        expect(original[0]!.state).toBe('completed');
        expect(JSON.parse(original[0]!.control_json).outputRefs).toEqual([
          fingerprint,
          ...(result.outcome === 'candidate' ? [result.sha256] : []),
        ]);
        expect(consumed).toHaveLength(1);
        expect(consumed[0]!.owner).toBe(original[0]!.owner);
        expect(consumed[0]!.state).toBe('completed');
        expect(JSON.parse(consumed[0]!.control_json).inputRefs).toEqual([fingerprint]);
        expect(JSON.parse(consumed[0]!.control_json).outputRefs).toEqual([fingerprint]);
      }
    };

    const a = Buffer.from(
      'diff --git a/file.txt b/file.txt\nnew file mode 100644\n--- /dev/null\n+++ b/file.txt\n@@ -0,0 +1 @@\n+A\n'
    );
    const b = Buffer.from(
      'diff --git a/file.txt b/file.txt\nnew file mode 100644\n--- /dev/null\n+++ b/file.txt\n@@ -0,0 +1 @@\n+B\n'
    );
    writeFileSync(workingFile, idleCapture ? Buffer.alloc(0) : a);
    onTestFinished(async () => {
      if (durableCore?.sqlite.open) durableCore.sqlite.close();
      if (db?.sqlite.open) db.sqlite.close();
      await admitted?.cleanup();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      rmSync(workingRoot, { recursive: true, force: true });
    });
    const backend = native.executor.executionBackend as WorkerGovernanceBackend & {
      sessionDispatch: NanoHostSessionDispatch;
    };
    const transferExchange = backend.sessionDispatch.objectExchange!;
    const runTransfer = transferExchange.runTransferObject.bind(transferExchange);
    const injected = vi
      .spyOn(transferExchange, 'runTransferObject')
      .mockImplementation(async (request) => {
        if (
          request.operation !== 'workspace.collect' ||
          request.spec.operation !== 'collect' ||
          request.spec.mode === 'baseline' ||
          (idleCapture && !idleCollection)
        ) {
          return await runTransfer(request);
        }
        if (idleCollection) {
          if (!admitted || !durableCapacity) throw new Error('Idle scan lacks its durable reader.');
          expect(await durableCapacity.inspectMaterializationCapacity!(admitted.pkg)).toBe(
            'capacity-saturated'
          );
        }
        const recheck = await request.beforeDelivery?.();
        if (typeof recheck === 'function') recheck();
        native.outside.effects.push({
          kind: 'workspace.collect',
          requestId: request.objectId,
          input: request.spec as unknown as Record<string, unknown>,
        });
        const bytes = readFileSync(workingFile);
        const stagingPath = join(mkdtempSync(join(dataRoot, 'arrived-capture-')), 'complete');
        writeFileSync(stagingPath, bytes);
        arrivedStage = stagingPath;
        const result = {
          outcome: 'candidate',
          head: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
          previousHead: request.spec.lastCaptured,
          acceptedBase: request.spec.acceptedBase,
          unstable: false,
          byteLength: bytes.length,
          sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          stagingPath,
        };
        const { stagingPath: _temporary, ...retained } = result;
        candidateResults.push({ requestId: request.objectId, result: retained });
        await request.consumeResult?.(result);
        return result;
      });
    onTestFinished(() => injected.mockRestore());
    const attemptId = testEntityId('attempt', 'capture_insert_rollback');
    const launchId = testEntityId('launch', 'capture_insert_rollback');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: testEntityId('tu', 'capture_insert_rollback_request').slice(3),
      requestedAgentId: manifest.id,
      workspaceId: DEMO_WORKSPACE_ID,
      threadId: DEMO_THREAD_ID,
      turnId: testEntityId('tu', 'capture_insert_rollback'),
      text: 'Retain the original arrived capture after a local refusal.',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    admitted = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    expect(admitted.pkg.workspace.inputs).toEqual([]);
    const launch = originalLaunch(coreDb, admitted.pkg.scope);
    expect(launch.retainedStorage?.attachmentGeneration).toBeGreaterThan(0);
    const anchor = (await readAdmittedBackendSession(coreDb, attemptId))!;
    expect(anchor.packageSnapshotId).toBe(admitted.pkg.snapshotId);
    db = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);

    if (idleCapture) {
      await admitted.complete();
      if (!journalRef) throw new Error('Completed native Turn has no acknowledged journal.');
      const closedRef = journalRef;
      const reader = createExecutionStepJournalReader(db, closedRef.owner);
      const closed = await reader.readExecution(closedRef);
      const ended = await reader.readEndedSteps(closedRef);
      expect(closed).toMatchObject({ phase: 'closed', openSteps: [], exclusionRefs: [] });
      const completedTurn = store.getTurnById(entry.turnId);
      expect(completedTurn.status).toBe('completed');
      // Observe continuity through the admitted NanoHost named snapshot preserving the current binding requirement.
      const idle = await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-continuity', [
        {
          launchId,
          threadId: entry.threadId,
          workspaceId: entry.workspaceId,
        },
        true,
      ]);
      if (!idle) throw new Error('Completed native Turn has no retained idle binding.');
      const cursor = db.sqlite.prepare('SELECT * FROM workspace_snapshot_cursors').all();
      const receipts = db.sqlite.prepare('SELECT * FROM workspace_snapshot_collections').all();
      durableCore = openCoreDb(dataRoot);
      const durableOwner = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        ...options,
        coreDb: durableCore,
        store,
        nanoHostRecovery: testNanoHostRecoveryJoins({
          value: { owner: currentAdmittedTestNanoHostOwner(coreDb)! },
        }),
      });
      durableCapacity = (durableOwner.turnExecutor as WorkerGovernanceTurnExecutor)
        .executionBackend as WorkerGovernanceBackend;
      // This executor is a second instance on the same root. The retained Sandbox stays refused.
      expect(await durableCapacity.inspectMaterializationCapacity!(admitted.pkg)).toBe(
        'capacity-saturated'
      );
      writeFileSync(workingFile, a);
      idleCollection = true;
      let reserveRefused = false;
      const reserveAsync = native.fileAdmission.reserveAsync.bind(native.fileAdmission);
      // preserveRawWorkspaceCapture reserves metadata capacity off-loop via reserveAsync.
      const refusal = vi
        .spyOn(native.fileAdmission, 'reserveAsync')
        .mockImplementation(async (writes, priorityOrOptions) => {
          if (!reserveRefused && arrivedStage && writes.publicationBytes > 0n) {
            expect(readFileSync(arrivedStage)).toEqual(a);
            reserveRefused = true;
            throw new FileAdmissionError('storage_capacity_unavailable');
          }
          return reserveAsync(writes, priorityOrOptions);
        });
      const beforeIdle = native.effects.length;
      const successor = await admitFactoryRetirementSuccessor(
        coreDb,
        store,
        admitted.pkg,
        `capture_${fault}_successor`
      );
      try {
        await expect(
          backend.prepareHarnessContinuity!({
            launchId,
            threadId: entry.threadId,
            workspaceId: entry.workspaceId,
            ...successor,
            reuseAllowed: false,
          })
        ).rejects.toThrow();
      } finally {
        refusal.mockRestore();
      }
      durableCore.sqlite.close();
      assertCandidateJournal();
      expect(reserveRefused).toBe(true);
      expect(
        native.effects.slice(beforeIdle).filter((effect) => effect.kind === 'workspace.collect')
      ).toHaveLength(1);
      expect(
        native.effects
          .slice(beforeIdle)
          .filter((effect) => ['bridge.close', 'sandbox.delete'].includes(effect.kind))
      ).toEqual([]);
      expect(await reader.readExecution(closedRef)).toStrictEqual(closed);
      expect(await reader.readEndedSteps(closedRef)).toStrictEqual(ended);
      expect(db.sqlite.prepare('SELECT * FROM workspace_snapshot_cursors').all()).toEqual(cursor);
      expect(db.sqlite.prepare('SELECT * FROM workspace_snapshot_collections').all()).toEqual(
        receipts
      );
      writeFileSync(workingFile, b);
      await admitted.cleanup();
      await native.restore();
      await shutdownControlStoreWorkerClient();
      db.sqlite.close();
      coreDb.sqlite.close();
      coreDb = openCoreDb(dataRoot);
      db = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
      const coldStore = await createDemoStore({ dataRoot });
      native = await createNativeTaskAdmissionFixture(coreDb, coldStore, options, native.outside);
      const coldBackend = native.executor.executionBackend as WorkerGovernanceBackend;
      const afterReopen = native.effects.length;
      expect(admitted.pkg.workspace.inputs).toEqual([]);
      expect(await coldBackend.inspectMaterializationCapacity!(admitted.pkg)).toBe(
        'capacity-saturated'
      );
      expect(native.effects.slice(afterReopen)).toEqual([]);
      if (fault === 'idle-epoch') {
        const retainedProof = threadProof(coreDb, admitted.pkg.scope);
        const storageBefore = (await readFactoryStorageBinding(
          coreDb,
          launch.retainedStorage!.storageRef
        ))!;
        expect(storageBefore).toBeTruthy();
        const current = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
          targetId: anchor.runtimeTargetId!,
        }))!;
        expect(anchor.originPhysicalEpoch).toBe(TEST_NANOHOST_PHYSICAL_EPOCH);
        await transitionTestNativeRuntimeTargetFields('close', coreDb, {
          targetId: current.targetId,
          closedGeneration: current.connectionGeneration,
          authoritativeGeneration: null,
          observedAt: new Date().toISOString(),
        });
        const generation = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
          deploymentId: current.deploymentId,
          identityId: current.identityId,
          targetId: current.targetId,
          observedAt: new Date().toISOString(),
        });
        // The outside peer proves a fenced predecessor and ready fresh Epoch B.
        const replacement = await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
          ...generation,
          physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
          predecessorFenced: true,
          freshEmpty: true,
          ready: true,
          observedAt: new Date().toISOString(),
        });
        expect(replacement).toMatchObject({
          physicalEpoch: 'hepoch_019af584-0001-7abc-8123-456789abcdef',
          predecessorFenced: true,
          freshEmpty: true,
          ready: true,
        });
        expect(replacement.connectionGeneration).toBeGreaterThan(current.connectionGeneration);
        await native.restore();
        native.outside.bindings.clear();
        native.outside.integrationBindingRef = undefined;
        native = await createNativeTaskAdmissionFixture(coreDb, coldStore, options, native.outside);
        const incomingThread = await coldStore.createThread(
          entry.workspaceId,
          'Fresh Epoch with unresolved predecessor capture',
          testEntityId('th', 'capture_partial_fresh_epoch')
        );
        const nextAttemptId = testEntityId('attempt', 'capture_partial_fresh_epoch');
        const incomingEntry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${nextAttemptId}`,
          requestId: testEntityId('tu', 'capture_partial_fresh_request').slice(3),
          requestedAgentId: manifest.id,
          workspaceId: entry.workspaceId,
          threadId: incomingThread.id,
          turnId: testEntityId('tu', 'capture_partial_fresh_epoch'),
          text: 'Refuse reuse before the original partial capture has a disposition.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(coldStore, incomingEntry);
        const incoming: { admission?: Awaited<ReturnType<typeof native.admitTurn>> } = {};
        try {
          await expect(
            native
              .admitTurn(incomingEntry, {
                attemptId: nextAttemptId,
                launchId: testEntityId('launch', 'capture_partial_fresh_epoch'),
                candidateLaunchId: testEntityId('launch', 'capture_partial_fresh_epoch'),
              })
              .then((admission) => {
                incoming.admission = admission;
              })
          ).rejects.toThrow();
        } finally {
          await incoming.admission?.cleanup();
        }
        const retained = (await readFactoryStorageBinding(
          coreDb,
          launch.retainedStorage!.storageRef
        ))!;
        expect(retained).toMatchObject({
          attachmentGeneration: storageBefore.attachmentGeneration,
          currentSandboxBindingRef: storageBefore.currentSandboxBindingRef,
          currentWorkSlotRef: storageBefore.currentWorkSlotRef,
          targets: storageBefore.targets,
        });
        expect(['attached', 'unknown']).toContain(retained.state);
        expect(threadProof(coreDb, admitted.pkg.scope)).toEqual(retainedProof);
        expect(originalLaunch(coreDb, admitted.pkg.scope)).toMatchObject({
          retainedStorage: launch.retainedStorage,
        });
        expect(native.effects.slice(afterReopen)).toEqual([]);
      }
      assertCandidateJournal();
      const coldReader = createExecutionStepJournalReader(db, closedRef.owner);
      expect(await coldReader.readExecution(closedRef)).toStrictEqual(closed);
      expect(await coldReader.readEndedSteps(closedRef)).toStrictEqual(ended);
      expect(coldStore.getTurnById(entry.turnId)).toStrictEqual(completedTurn);
      expect(db.sqlite.prepare('SELECT * FROM workspace_snapshot_cursors').all()).toEqual(cursor);
      expect(db.sqlite.prepare('SELECT * FROM workspace_snapshot_collections').all()).toEqual(
        receipts
      );
      return;
    }

    let ambiguousBoundaryReached = false;
    const acceptCapture = captureOwner.publishWorkspaceCapture;
    const captureFault = vi
      .spyOn(captureOwner, 'publishWorkspaceCapture')
      .mockImplementation(async (...args) => {
        await acceptCapture(...args);
        ambiguousBoundaryReached = true;
        throw new Error('Controlled capture-result ambiguity');
      });
    onTestFinished(() => captureFault.mockRestore());
    await expect(admitted.complete()).rejects.toThrow('Controlled capture-result ambiguity');
    captureFault.mockRestore();
    assertCandidateJournal();
    if (!journalRef) throw new Error('Native admission did not acknowledge its real journal.');
    const ended = await createExecutionStepJournalReader(db, journalRef.owner).readEndedSteps(
      journalRef
    );
    expect(ambiguousBoundaryReached).toBe(true);
    expect(
      ended.filter((step) => step.control.kind === 'collect' && step.state === 'failed')
    ).toEqual([]);
    expect(native.executor.releaseResults).toEqual([]);
    const unknown = ended.filter((step) => step.state === 'unknown');
    expect(unknown.length).toBeGreaterThan(0);
    await admitted.cleanup();
    await native.restore();
    await shutdownControlStoreWorkerClient();
    db.sqlite.close();
    coreDb.sqlite.close();
    coreDb = openCoreDb(dataRoot);
    db = openWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    const ambiguousStore = await createDemoStore({ dataRoot });
    native = await createNativeTaskAdmissionFixture(
      coreDb,
      ambiguousStore,
      options,
      native.outside
    );
    const ambiguousBackend = native.executor.executionBackend as WorkerGovernanceBackend;
    const coldEffects = native.effects.length;
    expect(await ambiguousBackend.inspectMaterializationCapacity?.(admitted.pkg)).toBe(
      'capacity-saturated'
    );
    expect(native.effects.slice(coldEffects)).toEqual([]);
    expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
      phase: 'closing',
      fenceRef: null,
    });
    const retained = await createExecutionStepJournalReader(db, journalRef.owner).readEndedSteps(
      journalRef
    );
    for (const original of unknown) {
      expect(retained.find((step) => step.ref.stepId === original.ref.stepId)).toStrictEqual(
        original
      );
    }
  });
});
