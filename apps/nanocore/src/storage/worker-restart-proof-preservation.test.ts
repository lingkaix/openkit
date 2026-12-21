import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { isRecord } from '@openkit/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { schedulerExecutionCorrelation } from '../runtime/execution-attempt-records.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import type * as harnessRecords from '../runtime/nanohost-harness-records.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import { NanoHostEffectNotEnqueuedError } from '../runtime/nanohost-session-dispatch.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from '../runtime/scheduler-dispatch-loop.js';
import { getWorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import type * as attemptActionOwners from '../scheduler-records.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedSandboxRuntimeRecords,
  readStoppedTestNanoHost,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  recordTestNativeRuntimeTarget,
  transitionTestNativeRuntimeTargetFields,
} from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  cloneFactoryDataRoot,
  createNativeFactoryCoreDb,
  type FactoryOutside,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryResidentWorker,
  readFactoryStorageBinding,
  seedFactoryOutside,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { stockReleasedWriterInspection } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readProduct } from './control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, openWorkspaceReadDb } from './db.js';
import { NATIVE_THREAD_LOGIN_FEATURE } from './native-thread-login.js';

type OrdinaryProofTemplate = {
  root: string;
  first: {
    entry: ReturnType<typeof attemptActionOwners.createSchedulerAdmissionEntry>;
    attemptId: string;
    launchId: string;
  };
  packageSnapshotId: string;
  effects: NanoHostSessionEffectRequest[];
};

describe('worker restart proof preservation across eviction and replacement', () => {
  const createdRoots: string[] = [];
  let ordinaryProofTemplate: OrdinaryProofTemplate | undefined;

  function requireOrdinaryProof(): OrdinaryProofTemplate {
    if (!ordinaryProofTemplate) throw new Error('Ordinary proof checkpoint is absent.');
    return ordinaryProofTemplate;
  }

  function openClonedFactoryCoreDb(source: string) {
    const dest = cloneFactoryDataRoot(source, 'openkit-restart-proof-');
    createdRoots.push(dest);
    return openCoreDb(dest);
  }

  function captureFactoryRoot(
    coreDb: ReturnType<typeof openCoreDb>,
    workspaceIds: readonly string[]
  ) {
    for (const workspaceId of workspaceIds) {
      const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      workspaceDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
      workspaceDb.sqlite.close();
    }
    coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const root = cloneFactoryDataRoot(coreDb.dataRoot, 'openkit-restart-proof-template-');
    createdRoots.push(root);
    return root;
  }

  /** Reads the exact closed Core consumption proof without using the production projection. */
  function requireFixtureHarnessConsumption(
    coreDb: ReturnType<typeof openCoreDb>,
    result: {
      harnessInstanceId: string;
      operationId: string;
      sequence: number;
    }
  ) {
    const harness = readTestEvidence(coreDb, (sqlite) =>
      sqlite
        .prepare(
          'SELECT harness_binding_ref, result_json, result_fingerprint FROM harness_instance_records WHERE harness_instance_id=?'
        )
        .get(result.harnessInstanceId)
    ) as {
      harness_binding_ref: string;
      result_json: string;
      result_fingerprint: string;
    };
    expect(harness).toBeDefined();
    const rows = coreDb.sqlite
      .prepare(`SELECT s.state, s.control_json, s.invocation_json, e.phase
      FROM control_execution_steps s JOIN control_executions e ON e.id = s.execution_id
      WHERE json_extract(s.control_json, '$.definitionVersion') = 'core-harness-consume/v1'
        AND json_extract(s.invocation_json, '$.carriage.bindingRef') = ?
        AND json_extract(s.invocation_json, '$.carriage.requestId') = ?
        AND json_extract(s.invocation_json, '$.carriage.sequence') = ?`)
      .all(harness.harness_binding_ref, result.operationId, result.sequence) as {
      state: string;
      control_json: string;
      invocation_json: string;
      phase: string;
    }[];
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ state: 'completed', phase: 'closed' });
    expect(createHash('sha256').update(harness.result_json).digest('hex')).toBe(
      harness.result_fingerprint
    );
    const { consumerContext: _context, ...original } = JSON.parse(harness.result_json);
    const fingerprint = commandInputHash(original).slice(7);
    const control = JSON.parse(row.control_json);
    expect(control.kind).toBe('consume-receipt');
    expect(control.inputRefs).toEqual([fingerprint]);
    expect(control.outputRefs).toEqual([fingerprint]);
    expect(control.authorityRefs).toHaveLength(1);
    expect(JSON.parse(row.invocation_json).carriage).toEqual({
      operation: 'harness.consume',
      requestId: result.operationId,
      sequence: result.sequence,
      bindingRef: harness.harness_binding_ref,
    });
    return {
      operationId: result.operationId,
      sequence: result.sequence,
      consumerReceipt: control.authorityRefs[0] as string,
    };
  }

  beforeAll(async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-restart-proof-base-');
    const dataRoot = coreDb.dataRoot;
    createdRoots.push(dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
    const threadIds = ['a', 'b'].map((label) => testEntityId('th', `proof_base_${label}`));
    for (const threadId of threadIds) {
      await store.createThread(workspaceId, 'Native continuity', threadId);
    }
    const manifests = ['codex', 'pi'].map(
      (adapter, index) =>
        createTestAgentSetup({
          adapter,
          agentId: `agent_proof_${index}`,
          imageRef: `sha256:${(index ? 'b' : 'a').repeat(64)}`,
          requiredCapabilities: ['trusted-worker-inference-relay'],
        }).manifest
    );
    for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
    const readRuntimeConfig = () =>
      createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: manifests,
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Proof fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
    const attemptId = testEntityId('attempt', 'proof_base_1');
    const launchId = testEntityId('launch', 'proof_base_1');
    const entry = await createTestQueueEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${attemptId}`,
      requestId: testEntityId('tu', 'request_proof_base_1').slice(3),
      requestedAgentId: manifests[0]!.id,
      workspaceId,
      threadId: threadIds[0]!,
      turnId: testEntityId('tu', 'proof_base_1'),
      text: 'Native proof 1',
      triggerActor: { kind: 'user', id: ownerUserId },
    });
    await publishFactoryAdmission(store, entry);
    const admitted = await native.admitTurn(entry, {
      attemptId,
      launchId,
      candidateLaunchId: launchId,
    });
    await admitted.complete();
    await admitted.cleanup();
    await native.restore();
    await shutdownControlStoreWorkerClient();
    const effects = JSON.parse(
      JSON.stringify(native.outside.effects)
    ) as NanoHostSessionEffectRequest[];
    const root = captureFactoryRoot(coreDb, [workspaceId]);
    coreDb.sqlite.close();
    ordinaryProofTemplate = {
      root,
      first: { entry, attemptId, launchId },
      packageSnapshotId: admitted.pkg.snapshotId,
      effects,
    };
  }, 60_000);

  afterAll(async () => {
    await shutdownControlStoreWorkerClient();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    'eviction',
    'missing-fact',
    'cross-thread-missing-fact',
    'cross-thread-admitted-close-replay',
    'cross-thread-pre-naming-recorded',
    'cross-thread-pre-naming-live',
    'cross-thread-pre-naming-unrecorded',
    'cross-thread-pre-naming-conflicting-digest',
    'cross-thread-pre-naming-conflicting-snapshot',
    'cross-thread-pre-naming-conflicting-attachment',
    'known-package-proof-handoff',
    'ignored-package-cross-thread-handoff',
  ] as const)(
    'ordinary admission preserves native proof across eviction or incompatible replacement after restart: %s',
    async (scenario) => {
      const preNaming = scenario.includes('pre-naming');
      const ignored = scenario.startsWith('ignored-package');
      const historicalFirst = preNaming || ignored;
      // Scenarios that change the first Turn must establish their own original state.
      const reuseOrdinaryProof = scenario !== 'cross-thread-admitted-close-replay';
      let coreDb = reuseOrdinaryProof
        ? openClonedFactoryCoreDb(requireOrdinaryProof().root)
        : await createNativeFactoryCoreDb('openkit-restart-proof-fresh-');
      if (!reuseOrdinaryProof) createdRoots.push(coreDb.dataRoot);
      const dataRoot = coreDb.dataRoot;
      const ownerUserId = ensureLocalUser(coreDb);
      let store = reuseOrdinaryProof
        ? new FsStore({ dataRoot })
        : await createDemoStore({ dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
      const threadIds = ['a', 'b'].map((label) =>
        testEntityId('th', `proof_${reuseOrdinaryProof ? 'base' : scenario}_${label}`)
      );
      if (!reuseOrdinaryProof) {
        for (const threadId of threadIds) {
          await store.createThread(workspaceId, 'Native continuity', threadId);
        }
      }
      const manifests = ['codex', 'pi'].map(
        (adapter, index) =>
          createTestAgentSetup({
            adapter,
            agentId: `agent_proof_${index}`,
            imageRef: `sha256:${(index ? 'b' : 'a').repeat(64)}`,
            requiredCapabilities: ['trusted-worker-inference-relay'],
          }).manifest
      );
      if (!reuseOrdinaryProof) {
        for (const manifest of manifests) await admitFactoryNativeEnvironment(coreDb, manifest);
      }
      const readRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: manifests,
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Proof fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
        });
      let native!: Awaited<ReturnType<typeof createNativeTaskAdmissionFixture>>;
      let outside: FactoryOutside;
      if (reuseOrdinaryProof) {
        outside = seedFactoryOutside(requireOrdinaryProof().effects);
      } else {
        native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
        outside = native.outside;
      }
      const commands: harnessRecords.NanoHostHarnessCommand[] = [];
      const results: Parameters<typeof native.runtime.acceptNanoHostHarnessResult>[0][] = [];
      const authorities: string[] = [];
      const observations: Array<() => void> = [];
      const joins: Array<() => Promise<void>> = [];
      let original: ReturnType<typeof threadProof> | undefined;
      let originalPackage: AgentEnvironmentPackage | undefined;
      let originalAttemptId: string | undefined;
      let warmClose:
        | {
            result: (typeof results)[number];
            consumer: ReturnType<typeof requireFixtureHarnessConsumption>;
            thread: ReturnType<FsStore['getThread']>;
          }
        | undefined;
      // Observe the existing effect entry; no response, request identity or history is changed.
      const push = outside.effects.push.bind(outside.effects);
      const effectObservation = vi
        .spyOn(outside.effects, 'push')
        .mockImplementation((...requests) => {
          const length = push(...requests);
          for (const request of requests) {
            if (['bridge.close', 'sandbox.delete'].includes(request.kind)) {
              if (!original) throw new Error('Retirement preceded acknowledged native proof.');
              expect(threadProof(coreDb, first.entry)).toMatchObject({
                nativeHandleDigest: original!.nativeHandleDigest,
                retainedStorage: original!.retainedStorage,
              });
            }
          }
          return length;
        });
      /** Observes every actual command, keeping credentials only as scoped equality hashes. */
      const observe = () => {
        const accept = native.runtime.acceptNanoHostHarnessCommand;
        const command = vi
          .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (request) => {
            const wire = await accept(request);
            commands.push({
              ...wire,
              body: Object.fromEntries(
                [
                  'launchId',
                  'harnessHandleId',
                  'turnId',
                  'leaseId',
                  'packageSnapshotId',
                  'resume',
                ].map((key) => [key, wire.body[key]])
              ),
            });
            if (wire.operation === 'session.open') {
              for (const key of ['capabilityLoopbackCredential', 'inferenceLoopbackCredential']) {
                expect(wire.body[key]).toEqual(expect.any(String));
                authorities.push(createHash('sha256').update(String(wire.body[key])).digest('hex'));
              }
            }
            if (wire.operation === 'turn.start') {
              for (const key of ['workerControlToken', 'inferenceToken', 'capabilityToken']) {
                expect(wire.body[key]).toEqual(expect.any(String));
                authorities.push(createHash('sha256').update(String(wire.body[key])).digest('hex'));
              }
            }
            return wire;
          });
        const acceptResult = native.runtime.acceptNanoHostHarnessResult;
        const result = vi
          .spyOn(native.runtime, 'acceptNanoHostHarnessResult')
          .mockImplementation(async (...args) => {
            await acceptResult(...args);
            results.push(args[0]);
          });
        observations.push(() => {
          command.mockRestore();
          result.mockRestore();
        });
      };
      if (!reuseOrdinaryProof) observe();
      /** Joins and stops the sole peer before disposing its Core controller. */
      const stop = async () => {
        for (const join of joins.splice(0)) await join();
        for (const restore of observations.splice(0)) restore();
        if (native) await native.restore();
        await shutdownControlStoreWorkerClient();
      };
      /** Reopens the joined stopped controller with the same outside incarnation. */
      const restart = async () => {
        coreDb.sqlite.close();
        coreDb = openCoreDb(dataRoot);
        store = new FsStore({ dataRoot });
        // Age only the synchronous Main replay reader; native work always starts with real clocks.
        if (historicalFirst) vi.useFakeTimers({ toFake: ['Date'] });
        try {
          if (historicalFirst) {
            vi.setSystemTime(vi.getRealSystemTime() + attempts.EXECUTION_ATTEMPT_BUDGET_MS);
            const originalAttempt = attempts.requireSchedulerExecutionAttempt(
              coreDb,
              originalAttemptId!
            );
            expect(originalAttempt.phase).toBe('closed');
            expect(Date.parse(originalAttempt.deadline!)).toBeLessThanOrEqual(Date.now());
          }
          native = await createNativeTaskAdmissionFixture(
            coreDb,
            store,
            { readRuntimeConfig },
            outside
          );
        } finally {
          if (historicalFirst) vi.useRealTimers();
        }
        observe();
      };
      const entryFor = async (index: number, agent: number, thread: number) => {
        const turnId = testEntityId('tu', `proof_${scenario}_${index}`);
        const attemptId = testEntityId('attempt', `proof_${scenario}_${index}`);
        const launchId = testEntityId('launch', `proof_${scenario}_${index}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `request_proof_${scenario}_${index}`).slice(3),
          requestedAgentId: manifests[agent]!.id,
          workspaceId,
          threadId: threadIds[thread]!,
          turnId,
          text: `Native proof ${index}`,
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId };
      };
      /** Completes only work actually accepted by the native peer and its release owner. */
      const run = async (
        input: Awaited<ReturnType<typeof entryFor>>,
        resume: { locator: string; digest: string } | null
      ) => {
        const admitted = await native.admitTurn(input.entry, {
          ...input,
          candidateLaunchId: input.launchId,
        });
        joins.push(admitted.cleanup);
        const { pkg } = admitted;
        expect(pkg.scope).toMatchObject({
          workspaceId,
          threadId: input.entry.threadId,
          turnId: input.entry.turnId,
          launchId: input.launchId,
          requestId: input.entry.requestId,
          triggerActor: input.entry.triggerActor,
        });
        const open = commands.find(
          (command) =>
            command.operation === 'session.open' && command.body.launchId === input.launchId
        )!;
        const start = commands.find(
          (command) =>
            command.operation === 'turn.start' && command.body.turnId === input.entry.turnId
        )!;
        expect(open.body.resume).toEqual(resume);
        expect(start.body).toMatchObject({
          launchId: input.launchId,
          harnessHandleId: open.body.harnessHandleId,
          turnId: input.entry.turnId,
          leaseId: input.attemptId,
          packageSnapshotId: pkg.snapshotId,
        });
        expect(commands.indexOf(open)).toBeLessThan(commands.indexOf(start));
        expect(
          (await admitted.complete()).startedTurns.map(({ dispatch }) => dispatch.attempt.attemptId)
        ).toEqual([input.attemptId]);
        expect(store.getTurnById(input.entry.turnId)).toMatchObject({
          status: 'completed',
        });
        expect(originalLaunch(coreDb, input.entry)).toMatchObject({
          launchId: input.launchId,
          packageSnapshotId: pkg.snapshotId,
        });
        const closed = attempts.requireSchedulerExecutionAttempt(coreDb, input.attemptId);
        expect(closed).toMatchObject({
          phase: 'closed',
          fenceRef: expect.any(String),
          inputRef: pkg.snapshotId,
        });
        expect(native.executor.releaseResults).toContainEqual(
          expect.objectContaining({
            ...schedulerExecutionCorrelation(closed),
            state: 'released',
            fenceRef: closed.fenceRef,
          })
        );
        expect(threadProof(coreDb, input.entry)).toMatchObject({
          launchId: input.launchId,
          turnId: input.entry.turnId,
          nativeHandleDigest: 'a'.repeat(64),
          retainedStorage: expect.any(Object),
        });
        return pkg;
      };
      /** Uses the ordinary scheduler and joins its actual preparation without fabricating admission. */
      const dispatch = async (admission: Awaited<ReturnType<typeof entryFor>>) => {
        const config = readRuntimeConfig();
        const input = {
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: native.executor.executionBackend,
          agentManifests: config.agentManifests,
          gatewayConfig: config.gatewayConfig,
          providerRegistry: config.providerRegistry,
          workspaceMcpServerCatalogs: config.workspaceMcpServerCatalogs,
          maxDispatches: 1,
          createAttemptId: () => admission.attemptId,
          createLaunchId: () => admission.launchId,
        };
        const observations = await Promise.allSettled([runSchedulerDispatchLoop(input)]);
        observations.push(
          ...(await Promise.allSettled([...getSchedulerPreparationClaims(coreDb).values()]))
        );
        return observations;
      };
      /** Models outside loss, then submits its fresh report through the actual target owner. */
      const loseEpoch = async (attemptId: string) => {
        const target = await recordTestNativeRuntimeTarget(coreDb);
        expect((await readAdmittedBackendSession(coreDb, attemptId))!.originPhysicalEpoch).toBe(
          target.physicalEpoch
        );
        await stop();
        outside.bindings.clear();
        outside.integrationBindingRef = undefined;
        await transitionTestNativeRuntimeTargetFields('close', coreDb, {
          targetId: target.targetId,
          closedGeneration: target.connectionGeneration,
          authoritativeGeneration: null,
          observedAt: new Date().toISOString(),
        });
        const next = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId: target.deploymentId,
          observedAt: new Date().toISOString(),
        });
        const fresh = await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
          ...next,
          freshEmpty: true,
          predecessorFenced: true,
          ready: true,
          physicalEpoch: 'hepoch_019af584-ffff-7abc-8123-456789abcdef',
          observedAt: new Date().toISOString(),
        });
        expect(fresh.physicalEpoch).not.toBe(target.physicalEpoch);
        await restart();
        const storageExchange = native.sessionDispatch.objectExchange!;
        const ordinaryStorage = storageExchange.runStorageObject.bind(storageExchange);
        vi.spyOn(storageExchange, 'runStorageObject').mockImplementation(async (request) => {
          if (request.operation !== 'storage.inspect') return ordinaryStorage(request);
          const effectRequest: NanoHostSessionEffectRequest = {
            kind: 'storage.inspect',
            requestId: request.objectId,
            input: {
              storageRef: request.spec.storageRef,
              attachmentGeneration: request.spec.attachmentGeneration,
            },
          };
          outside.effects.push(effectRequest);
          return stockReleasedWriterInspection(effectRequest, originalStorage);
        });
      };
      let first!: Awaited<ReturnType<typeof entryFor>>;
      let originalStorage!: NonNullable<ReturnType<typeof getWorkerStorageBinding>>;
      let originalHistory!: ReturnType<FsStore['getTurnEvents']>;
      let resume!: { digest: string; locator: string };
      let snapshotPath!: string;
      let initialBytes!: string;
      try {
        if (reuseOrdinaryProof) {
          const saved = requireOrdinaryProof();
          first = saved.first;
          originalAttemptId = first.attemptId;
          original = threadProof(coreDb, first.entry)!;
          const packageDb = openWorkspaceDb(dataRoot, workspaceId);
          try {
            originalPackage = requireAgentEnvironmentPackageSnapshot(
              packageDb,
              workspaceId,
              saved.packageSnapshotId
            ).snapshot;
          } finally {
            packageDb.sqlite.close();
          }
          // The previous case stopped every opening; read the retained Native proof on a short admitted generation.
          originalStorage = (await readStoppedTestNanoHost(coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, original!.retainedStorage!)
          ))!;
          originalHistory = store.getTurnEvents(first.entry.turnId);
          resume = { digest: original.nativeHandleDigest!, locator: original.launchId };
          snapshotPath = join(
            dataRoot,
            'workspaces',
            workspaceId,
            'runtime/launches',
            original.launchId,
            'aep-snapshots',
            `${originalPackage.snapshotId}.json`
          );
          initialBytes = readFileSync(snapshotPath, 'utf8');
        } else {
          first = await entryFor(1, 0, 0);
          originalAttemptId = first.attemptId;
          originalPackage = await run(first, null);
          original = threadProof(coreDb, first.entry)!;
          originalStorage = (await readFactoryStorageBinding(
            coreDb,
            original.retainedStorage!.storageRef
          ))!;
          originalHistory = store.getTurnEvents(first.entry.turnId);
          resume = { digest: original.nativeHandleDigest!, locator: original.launchId };
          snapshotPath = join(
            dataRoot,
            'workspaces',
            workspaceId,
            'runtime/launches',
            original.launchId,
            'aep-snapshots',
            `${originalPackage!.snapshotId}.json`
          );
          initialBytes = readFileSync(snapshotPath, 'utf8');
          if (scenario === 'cross-thread-admitted-close-replay') {
            const next = await entryFor(2, 1, 1);
            const exchange = native.sessionDispatch.objectExchange!;
            const beforeEffects = [...outside.effects];
            const blockedBridge = vi
              .spyOn(exchange, 'closeSandboxBridge')
              .mockImplementation(async (request) => {
                throw new NanoHostEffectNotEnqueuedError('bridge.close', request.incarnationId);
              });
            const blockedStop = vi
              .spyOn(exchange, 'stopSandboxObject')
              .mockImplementation(async (request) => {
                throw new NanoHostEffectNotEnqueuedError('sandbox.delete', request.deleteRequestId);
              });
            try {
              await dispatch(next);
            } finally {
              blockedBridge.mockRestore();
              blockedStop.mockRestore();
            }
            expect(
              attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, next.entry.turnId)
            ).toContainEqual(
              expect.objectContaining({ attemptId: next.attemptId, threadId: next.entry.threadId })
            );
            expect(
              commands.filter(
                (command) =>
                  command.operation === 'turn.start' && command.body.turnId === next.entry.turnId
              )
            ).toEqual([]);
            expect(outside.effects.slice(beforeEffects.length).map(({ kind }) => kind)).toEqual([
              'workspace.collect',
            ]);
            const close = commands.find(
              (command) =>
                command.operation === 'session.close' &&
                command.body.launchId === original!.launchId
            );
            const result =
              close && results.find((value) => value.operationId === close.operationId);
            if (!close || !result) {
              throw new Error('The admitted attempt did not consume the original close.');
            }
            expect(result).toMatchObject({
              sequence: close.sequence,
              disposition: 'succeeded',
              body: { state: 'closed', privateState: 'absent' },
            });
            warmClose = {
              result,
              consumer: requireFixtureHarnessConsumption(coreDb, result),
              thread: store.getThread(workspaceId, first.entry.threadId),
            };
          }
          await stop();
        }
        const corrupted =
          ['missing-fact', 'cross-thread-missing-fact'].includes(scenario) ||
          /pre-naming-(unrecorded|conflicting-)/.test(scenario);
        // Corrupt only the exact original after real admission and reporting.
        const missingLaunch = scenario.endsWith('missing-fact');
        const edge = missingLaunch ? 'T1' : 'SessionReported';
        const readEvidence = () => {
          const db = openWorkspaceReadDb(dataRoot, workspaceId);
          try {
            return db.sqlite
              .prepare(`SELECT intent_json FROM lifecycle_original_commits
              WHERE request_id=? AND object_name='Turn' AND (edge_id=? OR committed_state=?)`)
              .pluck()
              .get(first.entry.turnId, edge, edge) as string;
          } finally {
            db.sqlite.close();
          }
        };
        let corruptedRecord: string | undefined;
        if (corrupted) {
          const bytes = readEvidence();
          const record = JSON.parse(bytes);
          if (missingLaunch) delete record.launch;
          if (scenario.endsWith('unrecorded')) delete record.nativeReceipt;
          if (scenario.endsWith('conflicting-digest')) {
            record.sessionRef = `sha256:${'e'.repeat(64)}`;
          }
          if (scenario.endsWith('conflicting-snapshot')) record.packageSnapshotId += '_foreign';
          if (scenario.endsWith('conflicting-attachment')) {
            record.retainedStorage.workSlotRef = workerStorageDefaultWorkSlotRef(
              workspaceId,
              threadIds[1]!
            );
          }
          corruptedRecord = JSON.stringify(record);
          expect(corruptedRecord).not.toBe(bytes);
          const db = openWorkspaceDb(dataRoot, workspaceId);
          try {
            expect(
              db.sqlite
                .prepare(`UPDATE lifecycle_original_commits SET intent_json=?
              WHERE request_id=? AND object_name='Turn' AND intent_json=?`)
                .run(corruptedRecord, first.entry.turnId, bytes).changes
            ).toBe(1);
          } finally {
            db.sqlite.close();
          }
          expect(() => threadProof(coreDb, first.entry)).toThrow();
        }
        const known = scenario.startsWith('known-package');
        if (preNaming || known || ignored) {
          const retained = JSON.parse(initialBytes);
          if (preNaming) {
            retained.snapshot.capabilities.routes = [
              'mcp.list_servers',
              'mcp.list_tools',
              'mcp.call_tool',
            ];
          } else if (ignored) {
            // Current admission plus a rehashed addition is corruption, not historical authority.
            retained.snapshot.control.transcript.artifactsPath = '/retired-transcript-artifacts';
          } else {
            retained.snapshot.runtime.command.stdout =
              retained.snapshot.runtime.command.stdout === 'ignore' ? 'pipe' : 'ignore';
          }
          retained.contentDigest = createHash('sha256')
            .update(JSON.stringify(retained.snapshot))
            .digest('hex');
          writeFileSync(snapshotPath, JSON.stringify(retained));
        }
        const retainedBytes = readFileSync(snapshotPath, 'utf8');
        await restart();
        if (scenario === 'cross-thread-admitted-close-replay') {
          // The old consumer and waiter are gone; only receiver-owned durable facts remain.
          // This peer models external close, so replay proves Core bookkeeping, not native absence.
          const close = commands.find(
            (command) =>
              command.operation === 'session.close' && command.body.launchId === original!.launchId
          );
          const result = close && results.find((value) => value.operationId === close.operationId);
          if (!close || !result) throw new Error('Ordinary consumed close evidence is missing.');
          const consumedResult = await readAdmittedNanoHostNamed(
            coreDb,
            'nanohost.core-consumed-result',
            [result]
          );
          expect(consumedResult !== null).toBe(true);
          const retained = readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'SELECT result_json AS resultJson FROM harness_instance_records WHERE harness_instance_id = ?'
              )
              .get(result.harnessInstanceId)
          );
          if (!isRecord(retained) || typeof retained.resultJson !== 'string') {
            throw new Error('Ordinary close receiver receipt is unavailable.');
          }
          const receipt = JSON.parse(retained.resultJson);
          expect(receipt.consumerContext).toEqual({ workspaceId, threadId: first.entry.threadId });
          const consumer = requireFixtureHarnessConsumption(coreDb, result);
          expect(warmClose).toEqual({
            result,
            consumer,
            thread: store.getThread(workspaceId, first.entry.threadId),
          });
          expect(consumer).toMatchObject({
            operationId: close.operationId,
            sequence: close.sequence,
          });
          const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
          try {
            const owner = { kind: 'workspace' as const, workspaceId };
            const ordinary = readProduct(workspaceDb.sqlite, owner, 'thread', first.entry.threadId);
            expect(ordinary?.record.id).toBe(first.entry.threadId);
            if (!ordinary) throw new Error('Canonical ordinary Thread is unavailable.');
            expect(Object.hasOwn(ordinary.record, 'login')).toBe(false);
            expect(ordinary.record.requiredFeatures ?? []).not.toContain(
              NATIVE_THREAD_LOGIN_FEATURE
            );
            const effectsBeforeReplay = [...outside.effects];
            const commandsBeforeReplay = [...commands];
            await expect(
              native.runtime.acceptNanoHostHarnessResult(result)
            ).resolves.toBeUndefined();
            expect(outside.effects).toEqual(effectsBeforeReplay);
            expect(commands).toEqual(commandsBeforeReplay);
            expect(requireFixtureHarnessConsumption(coreDb, result)).toEqual(consumer);
            expect(readProduct(workspaceDb.sqlite, owner, 'thread', first.entry.threadId)).toEqual(
              ordinary
            );
            expect(
              readTestEvidence(coreDb, (sqlite) =>
                sqlite
                  .prepare(
                    'SELECT result_json AS resultJson FROM harness_instance_records WHERE harness_instance_id = ?'
                  )
                  .get(result.harnessInstanceId)
              )
            ).toEqual(retained);
          } finally {
            workspaceDb.sqlite.close();
          }
          return;
        }
        const physicallyAbsent = preNaming && !scenario.endsWith('live');
        if (physicallyAbsent) await loseEpoch(first.attemptId);
        const crossThread =
          scenario.startsWith('cross-thread') ||
          scenario === 'eviction' ||
          scenario === 'ignored-package-cross-thread-handoff';
        if (!crossThread) {
          manifests[0] = {
            ...manifests[0]!,
            runtime: {
              ...manifests[0]!.runtime,
              version: '0.153.5',
            },
          };
          await admitFactoryNativeEnvironment(coreDb, manifests[0]!);
        }
        const second = await entryFor(2, crossThread ? 1 : 0, crossThread ? 1 : 0);
        const negative = corrupted || scenario.endsWith('pre-naming-live') || known || ignored;
        // Decision convergence_d3_restart_interrupt_hold: a predecessor Sandbox is not in this
        // process table, so admission holds it. The new Turn stays pending and nothing is evicted.
        const restartHeld =
          scenario === 'eviction' ||
          scenario === 'cross-thread-missing-fact' ||
          scenario === 'cross-thread-pre-naming-live' ||
          scenario === 'known-package-proof-handoff' ||
          scenario === 'ignored-package-cross-thread-handoff';
        if (restartHeld) {
          const effectsBefore = outside.effects.length;
          const readResident = async () =>
            (await readAdmittedSandboxRuntimeRecords(coreDb, originalStorage.runtimeTargetId)).find(
              (row) => row.sandboxBindingRef === originalStorage.currentSandboxBindingRef
            );
          const residentBefore = await readResident();
          expect(residentBefore).toBeDefined();
          const admission = await native
            .admitTurn(second.entry, { ...second, candidateLaunchId: second.launchId })
            .then((admitted) => {
              joins.push(admitted.cleanup);
              return admitted;
            })
            .catch((error: unknown) => error);
          expect(outside.effects.slice(effectsBefore).map((effect) => effect.kind)).toEqual([]);
          expect(admission).toMatchObject({
            message: 'Native admission returned without its Turn.',
          });
          expect(store.getTurnById(second.entry.turnId).status).toBe('pending');
          expect(await readResident()).toEqual(residentBefore);
          expect(await readFactoryStorageBinding(coreDb, originalStorage.storageRef)).toEqual(
            originalStorage
          );
          if (corruptedRecord !== undefined) {
            expect(readEvidence()).toBe(corruptedRecord);
          } else {
            expect(threadProof(coreDb, first.entry)).toEqual(original);
          }
        } else if (negative) {
          const effectsBefore = [...outside.effects];
          const commandsBefore = [...commands];
          const storageBefore = await readFactoryStorageBinding(
            coreDb,
            originalStorage!.storageRef
          );
          const bindingBefore = readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare('SELECT * FROM harness_handles WHERE launch_id = ?')
              .get(original!.launchId)
          );
          const anchorBefore = await readAdmittedBackendSession(coreDb, first.attemptId);
          for (const observation of await dispatch(second)) {
            if (observation.status === 'rejected') {
              expect(observation.reason).toMatchObject({
                code: 'recovery_required',
                status: 409,
              });
            } else {
              expect(observation.value.startedTurns).toEqual([]);
            }
          }
          expect(store.getTurnById(second.entry.turnId)).toMatchObject({
            status: 'failed',
            error: { code: 'worker_preparation_failed' },
          });
          expect(
            attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, second.entry.turnId)
          ).toEqual([
            expect.objectContaining({
              attemptId: second.attemptId,
              queueEntryId: second.entry.queueEntryId,
              workspaceId,
              threadId: second.entry.threadId,
              turnId: second.entry.turnId,
              backendId: 'nanohost',
              phase: 'closed',
              operationId: null,
              terminalCause: 'turn-start-failed',
            }),
          ]);
          expect(outside.effects).toEqual(effectsBefore);
          expect(commands).toEqual(commandsBefore);
          expect((await readFactoryResidentWorker(coreDb, second.entry))?.id).not.toBe(
            second.launchId
          );
          expect(await readFactoryStorageBinding(coreDb, originalStorage!.storageRef)).toEqual(
            storageBefore
          );
          expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
          expect(
            readTestEvidence(coreDb, (sqlite) =>
              sqlite
                .prepare('SELECT * FROM harness_handles WHERE launch_id = ?')
                .get(original!.launchId)
            )
          ).toEqual(bindingBefore);
          if (corruptedRecord !== undefined) {
            expect(readEvidence()).toBe(corruptedRecord);
          } else {
            expect(threadProof(coreDb, first.entry)).toEqual(original);
          }
        } else {
          const before = outside.effects.length;
          await run(second, crossThread ? null : resume);
          const next = originalLaunch(coreDb, second.entry);
          expect(originalLaunch(coreDb, first.entry)).toMatchObject({
            launchId: original!.launchId,
            retainedStorage: original!.retainedStorage,
          });
          if (crossThread) {
            expect(next.retainedStorage!.storageRef).not.toBe(originalStorage.storageRef);
            expect(
              await readFactoryStorageBinding(coreDb, originalStorage.storageRef)
            ).toMatchObject({
              state: 'idle',
              currentSandboxBindingRef: null,
            });
          } else {
            expect(next.retainedStorage).toEqual({
              ...original!.retainedStorage,
              attachmentGeneration: (await readFactoryStorageBinding(
                coreDb,
                next.retainedStorage!.storageRef
              ))!.attachmentGeneration,
            });
          }
          if (!crossThread) {
            expect(await readFactoryResidentWorker(coreDb, second.entry)).toMatchObject({
              id: second.launchId,
              occupiedTurnId: null,
            });
            expect(threadProof(coreDb, second.entry)).toMatchObject({
              launchId: second.launchId,
              nativeHandleDigest: resume.digest,
            });
          }
          if (physicallyAbsent) {
            const kinds = outside.effects.slice(before).map(({ kind }) => kind);
            expect(kinds.indexOf('storage.inspect')).toBeGreaterThanOrEqual(0);
            expect(kinds.indexOf('storage.inspect')).toBeLessThan(kinds.indexOf('sandbox.create'));
            expect(kinds).not.toContain('bridge.close');
            expect(kinds).not.toContain('sandbox.delete');
          }
          for (const effect of outside.effects) {
            if (
              effect.kind === 'sandbox.create' &&
              (effect.input.storage as { storageRef: string }).storageRef ===
                original!.retainedStorage!.storageRef
            ) {
              expect(effect.input.storage).toMatchObject({
                targets: originalStorage!.targets
                  .filter((target) => target.active)
                  .map(({ target, volumeRef }) => ({ target, volumeRef })),
              });
            }
          }
        }
        expect(readFileSync(snapshotPath, 'utf8')).toBe(retainedBytes);
        expect(store.getTurnEvents(first.entry.turnId)).toEqual(originalHistory);
        expect(store.getTurnById(first.entry.turnId).status).toBe('completed');
        expect(new Set(commands.map((command) => command.operationId)).size).toBe(commands.length);
        expect(new Set(authorities).size).toBe(authorities.length);
        expect(new Set(outside.effects.map((effect) => effect.requestId)).size).toBe(
          outside.effects.length
        );
        for (const command of commands) {
          expect([
            'session.open',
            'session.inspect',
            'session.close',
            'turn.start',
            'turn.end',
          ]).toContain(command.operation);
        }
        for (const effect of outside.effects) {
          expect([
            'image.acquire',
            'image.inspect',
            'storage.inspect',
            'sandbox.create',
            'bridge.open',
            'reference.import',
            'workspace.collect',
            'file.export',
            'bridge.close',
            'sandbox.delete',
          ]).toContain(effect.kind);
        }
      } finally {
        for (const join of joins.splice(0)) await join();
        if (native && vi.isMockFunction(native.executor.startTurn)) {
          for (const result of native.executor.startTurn.mock.results) {
            if (result.type === 'return') await result.value.catch(() => undefined);
          }
        }
        await stop();
        effectObservation.mockRestore();
        coreDb.sqlite.close();
      }
    },
    60_000
  );
});
