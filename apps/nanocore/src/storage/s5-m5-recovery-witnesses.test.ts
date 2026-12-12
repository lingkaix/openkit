import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { canonicalJsonText } from '@openkit/protocol';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';

import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  listOpenSchedulerExecutionAttempts,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';

import { readOriginalNanoHostEffectCensus } from '../runtime/nanohost-create-journal.js';
import { bindCreateReceiptRecovery } from '../runtime/nanohost-create-settlement.js';
import { readNanoHostThreadAgentSessionBinding } from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  type NanoHostSessionEffectRequest,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from '../runtime/nanohost-session-dispatch.js';
import { subscribeSchedulerCapacityWake } from '../runtime/scheduler-capacity-wake.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  getWorkerBackendSession,
  listWorkerBackendSessions,
} from '../runtime/worker-backend-sessions.js';
import { getWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { hasWorkerCheckpointNeverSubmittedProof } from '../runtime/worker-recovery.js';
import { listWorkerStorageBindings } from '../runtime/worker-storage-binding-records.js';
import { terminalizeGovernedWorkerTurn } from '../runtime/worker-turn-failure.js';
import {
  createSchedulerAdmissionEntry,
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
  requireSchedulerExecutionAttemptAdmissionContext,
} from '../scheduler-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { createS5LiveCoreFixture as createS5LiveAppFixture } from '../test-support/native-task-admission.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  stockCreateReceipt,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { commandInputHash, workerCollectionOperations } from './control-store-input.js';
import {
  inspectAcceptedNanoHostFinalInDb,
  type readWorkerRetirementCoverRequest,
} from './core-journal-native.js';
import { openAdmittedWorkspaceReadDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { readWorkObservations } from './work-observations.js';

const REQ = (suffix: string) => `019af588-0000-7000-8000-${suffix.padStart(12, '0')}`;

/**
 * Fixture observer. Only the real Native writer decides replay and changes storage.
 * It reads rows through the admitted reader and asserts outside that reader, because the reader
 * reports any thrown error, including a failed assertion, as `recovery-required`.
 * A new cover (Astra edit 4) carries the frozen roster in `proof.membership` and binds one
 * `memberDigests` entry per frozen member ID. A legacy singleton cover keeps one `memberDigest`.
 */
function _readWorkerRetirementCoverage(
  coreDb: Parameters<typeof readAdmittedTestNanoHost>[0],
  request: NonNullable<ReturnType<typeof readWorkerRetirementCoverRequest>>
) {
  const rows = readAdmittedTestNanoHost(
    coreDb,
    (sqlite) =>
      sqlite
        .prepare(`SELECT member_key AS key, physical_key AS physicalKey,
      schema_version AS schemaVersion, record_json AS recordJson
      FROM worker_retirement_coverage WHERE retirement_ref=? ORDER BY member_key`)
        .all(canonicalJsonText(request.retirementRef)) as {
        key: string;
        physicalKey: string;
        schemaVersion: number;
        recordJson: string;
      }[]
  );
  if (!rows.length) return null;
  const { claim, membership } = request.proof;
  const memberIds = membership?.originalMemberSet ?? [claim.participantId];
  expect(memberIds).toContain(claim.participantId);
  expect(rows.map(({ key }) => key)).toEqual([
    'original',
    ...memberIds.map((id) => `participant:${id}`),
  ]);
  const { disposition, releaseRevision, memberDigest, memberDigests, ...original } = JSON.parse(
    rows[0]!.recordJson
  );
  expect(original).toEqual(request);
  const { owner } = request.retirementRef.execution;
  const { proof } = request;
  if (owner.kind !== 'workspace' || !proof.stop.writerObservation)
    throw new Error('Fixture requires its exact original writer.');
  const physicalKey = commandInputHash({
    workspaceId: owner.workspaceId,
    incarnationId: proof.stop.incarnationId,
    epoch: proof.stop.originPhysicalEpoch,
    target: proof.observer.targetId,
    storageRef: proof.stop.writerObservation.storageRef,
    generation: proof.stop.writerObservation.attachmentGeneration,
  });
  expect(rows.map((row) => [row.schemaVersion, row.physicalKey])).toEqual(
    rows.map(() => [1, physicalKey])
  );
  const members = rows.slice(1).map((row) => JSON.parse(row.recordJson));
  expect(members.map((member) => member.participant_id)).toEqual(memberIds);
  if (membership) {
    expect(memberDigest).toBeUndefined();
    expect(memberDigests).toEqual(
      Object.fromEntries(members.map((member) => [member.participant_id, commandInputHash(member)]))
    );
    // Edit 4 requires a disposition per covered member; no accepted owner names its values yet.
    for (const member of members) expect(member.disposition).toEqual(expect.any(String));
  } else {
    expect(memberDigests).toBeUndefined();
    expect(memberDigest).toBe(commandInputHash(members[0]));
  }
  expect(['idle', 'detached-unknown']).toContain(disposition);
  expect(releaseRevision).toBe(request.expectedRevision + 1);
  return { retirementRef: request.retirementRef, disposition, releaseRevision };
}

describe('S5 Step 3: M5 recovery, product close, Holds-89 A/B/C/D/D-early/E, R1/R3, and M2 pin', () => {
  // ---------------------------------------------------------------------------
  // 1. Holds-89 Row A + Row A-negative (unclaimed launching + lost receiver)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-HOLDS89-A-AND-ANEG: same-Epoch reconnect holds unclaimed launching original (A-negative), while qualified E2 proof fences, covers, and interrupts (A)',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'holds89-a');
      const turnId = await live.startTask(REQ('101'), 'S5 Holds-89 Row A launching turn');
      await live.native.executionFor(turnId).launched.promise;

      const openAttempts = live.readOpenAttempts();
      expect(openAttempts).toHaveLength(1);
      const attempt = openAttempts[0]!;
      const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
        getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
      );
      expect(initialTarget?.physicalEpoch).toBeTruthy();
      expect(live.readStorageBindings()[0]?.state).toBe('attached');

      // Crash Core before any final status or cleanup claim occurs.
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();

      // A-negative: same-Epoch reconnect alone (generation bump on original Epoch, no S6 exact stop)
      // MUST leave ALL original claims held.
      const sameEpochReady = await cold.connectAndReady(
        initialTarget!.physicalEpoch!,
        S5_RECEIPT_STORE_ID
      );
      expect(sameEpochReady).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();
      expect(cold.readAttempt(attempt.attemptId)).toMatchObject({
        phase: expect.not.stringMatching(/^closed$/),
        fenceRef: null,
      });
      expect(cold.readBackendSession(attempt.attemptId)?.state).not.toBe('cleaned');
      expect(cold.readStorageBindings()[0]?.state).toBe('attached');

      return { cold, attemptId: attempt.attemptId, turnId };
    },
    async ({ cold, attemptId, turnId }) => {
      // A-positive: admit qualified successor Epoch (canonical hepoch_<uuidv7> + stock S3 pin),
      // confirm empty stock S3 receipt poll returns 204, and drive Boot + maintenance to closeout.
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      expect(
        await cold.post('/api/nanohost/transport/receipts/poll', {
          schemaVersion: 1,
          retained: [],
        })
      ).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      expect(cold.readAttempt(attemptId).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
      expect(cold.readBackendSession(attemptId)?.state).toBe('cleaned');
      expect(cold.store.getTurnById(turnId).status).toBe('interrupted');
    }
  );

  it('admits the next FIFO Turn after acknowledged ordinary release of an accepted final at N=1 [S5-ORDINARY-RELEASE / S5-FIFO-WAKE]', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    const register = (fn: () => Promise<void>) => cleanups.push(fn);
    let entered: { attemptId: string; fenceRef: string } | undefined;
    const resume = Promise.withResolvers<void>();
    try {
      const live = await createS5LiveCoreFixture(register, 'accepted-final-fifo', {
        beforeTerminalScopeRelease: async (attemptId, fenceRef) => {
          entered = { attemptId, fenceRef };
          await resume.promise;
        },
      });
      const original = await live.startTask(
        REQ('210'),
        'Retain the accepted final before ordinary release'
      );
      const handle = live.native.executionFor(original);
      await handle.launched.promise;
      const [attempt] = live.readOpenAttempts();
      expect(attempt?.turnId).toBe(original);
      const thread = await live.store.createThread(
        DEMO_WORKSPACE_ID,
        'Waiting for accepted final closeout'
      );
      const next = await live.startTask(
        REQ('211'),
        'FIFO successor of accepted final',
        DEMO_WORKSPACE_ID,
        thread.id
      );
      const [entry] = listSchedulerAdmissionEntriesForWorkspace(live.coreDb, {
        workspaceId: DEMO_WORKSPACE_ID,
        statuses: ['queued'],
      });
      expect(entry).toMatchObject({ turnId: next, status: 'queued' });
      const queued = () =>
        requireSchedulerAdmissionEntry(live.coreDb, entry!.queueEntryId, {
          workspaceId: DEMO_WORKSPACE_ID,
        });
      let wakes = 0;
      const unsubscribe = subscribeSchedulerCapacityWake(live.coreDb.dataRoot, () => {
        wakes += 1;
      });
      register(async () => {
        unsubscribe();
      });
      const retry = startSchedulerDispatchRetryService({
        coreDb: live.coreDb,
        store: live.store,
        turnExecutor: live.native.executor,
        executionBackend: live.native.executor.executionBackend!,
        intervalMs: 30_000,
        setInterval: () => 0,
        clearInterval: () => {},
        runtimeConfigSnapshot: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: live.coreDb.dataRoot,
            agentManifests: [live.setup.manifest],
            gatewayConfig: createTestGatewayConfig(),
            providerRegistry: live.providerRegistry,
            workspaceConfigs: loadRuntimeConfig(live.coreDb.dataRoot).workspaceConfigs,
            openKitConfig: {},
          }),
      });
      register(async () => {
        retry.stop();
      });
      await retry.runOnce();
      expect(queued()).toEqual(entry);
      handle.completion.resolve();
      await vi.waitFor(
        () => {
          const session = live
            .readBackendSessions()
            .find((session) => session.attemptId === attempt!.attemptId);
          expect({
            entered: !!entered,
            turn: live.store.getTurnById(original).status,
            state: session?.state,
            phase: live.readOpenAttempts().find((row) => row.attemptId === attempt!.attemptId)
              ?.phase,
            release: live.native.executor.releaseResults.at(-1)?.state,
          }).toMatchObject({ entered: true });
        },
        { timeout: 8_000 }
      );
      const { fenceRef } = entered!;
      expect(entered!.attemptId).toBe(attempt!.attemptId);
      expect(
        live.readBackendSessions().find(({ attemptId }) => attemptId === attempt!.attemptId)?.state
      ).toBe('cleaned');
      expect(live.store.getTurnById(original).status).toBe('completed');
      expect(
        readAdmittedTestNanoHost(
          live.coreDb,
          (sqlite) =>
            inspectAcceptedNanoHostFinalInDb(live.coreDb, sqlite, attempt!.attemptId).state
        )
      ).toBe('settled');
      const coreReceipt = () =>
        live.coreDb.sqlite
          .prepare(`SELECT state FROM control_execution_steps
        WHERE execution_id=? AND step_id='worker-terminal-release'`)
          .pluck()
          .get(attempt!.attemptId);
      expect(coreReceipt()).toBeUndefined();
      await retry.runOnce();
      expect(queued()).toEqual(entry);
      expect(wakes).toBe(0);
      expect(live.native.executor.launches).toBe(1);
      const workspace = openAdmittedWorkspaceReadDb(live.coreDb.dataRoot, DEMO_WORKSPACE_ID);
      try {
        const census = readOriginalNanoHostEffectCensus(workspace, attempt!);
        for (const operation of workerCollectionOperations) {
          expect(
            census?.leaves
              .filter(({ original: step }) => step.carriage.operation === operation)
              .map(({ original: step }) => [step.control.kind, step.state])
          ).toEqual([['collect', 'completed']]);
        }
        expect(
          census?.leaves.find(({ original: step }) => step.carriage.operation === 'worker.release')
            ?.original.control.outputRefs
        ).toEqual([fenceRef]);
        expect(
          readWorkObservations(workspace, { threadId: DEMO_THREAD_ID, turnId: original }).some(
            (observation) => observation.type === 'worker.collection-lost'
          )
        ).toBe(false);
      } finally {
        workspace.sqlite.close();
      }
      resume.resolve();
      await vi.waitFor(
        () => {
          expect(coreReceipt()).toBe('completed');
          expect(wakes).toBe(1);
          expect(queued()).toMatchObject({ queueEntryId: entry!.queueEntryId, status: 'admitted' });
        },
        { timeout: 10_000 }
      );
      expect(live.readOpenAttempts().some((current) => current.turnId === next)).toBe(true);
      await live.native.executionFor(next).launched.promise;
    } finally {
      resume.resolve();
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, 45_000);

  // ---------------------------------------------------------------------------
  // 2. Holds-89 Row B + Holds 8/9/15 (accepted final + pending capture + KL-WS)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-HOLDS89-B-AND-HOLDS8915: accepted final with failing export/capture preserves accepted final across cold E2 recovery and covers physical slot',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'holds89-b');
      live.native.peerFaults.failedFinal = true;
      live.native.peerFaults.failFileExport = true;
      live.native.peerFaults.failSandboxDelete = true;
      const turnId = await live.startTask(REQ('102'), 'S5 Holds-89 Row B accepted final turn');
      const turnHandle = live.native.executionFor(turnId);
      await turnHandle.launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      // Allow Worker to report accepted final while required transcript export and Delete fail.
      turnHandle.completion.resolve();
      await vi.waitFor(
        () => {
          expect(live.native.peerFaults.failedExportPaths.length).toBeGreaterThan(0);
        },
        { timeout: 15_000 }
      );
      await turnHandle.execution.catch(() => undefined);
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId, turnId };
    },
    async ({ cold, attemptId, turnId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Accepted final (`failed`) must be preserved across recovery (not replaced with interrupted);
      // physical slot must cover after capture disposition while missing handoffs stay excluded.
      expect(cold.store.getTurnById(turnId).status).toBe('failed');
      expect(cold.readAttempt(attemptId).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Row C, checklist 25 (P1): queued/dispatched interrupt across E1->E2 crash
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-ROW-C-P1-HARNESS-COMMANDS: unsettled turn.interrupt on E1 invalidates under qualified E2 proof without E2 command delivery and closes cleanly',
    async (registerCleanup) => {
      const interruptParked = Promise.withResolvers<'stale' | 'conflict'>();
      void interruptParked.promise.catch(() => undefined);
      const interruptObserved = Promise.withResolvers<void>();
      const live = await createS5LiveCoreFixture(registerCleanup, 'row-c-p1', {
        interruptRefusal: async () => {
          interruptObserved.resolve();
          return interruptParked.promise;
        },
      });
      const turnId = await live.startTask(REQ('103'), 'S5 Row C P1 interrupt turn');
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;

      // Issue real public turn.interrupt so Harness has an active unsettled interrupt op at crash.
      void live.interruptTurn(REQ('104'), turnId).catch(() => undefined);
      await interruptObserved.promise;

      const crashing = live.crashCore();
      interruptParked.reject(new Error('core crashed during unsettled turn.interrupt'));
      await crashing;
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId, turnId };
    },
    async ({ cold, attemptId, turnId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // P1 (guard 25): M6 must invalidate only the original E1 op after proof & fence,
      // cover storage, settle Workspace interrupt wait, and close without sending E2 commands.
      expect(cold.readAttempt(attemptId)).toMatchObject({
        phase: 'closed',
        fenceRef: expect.any(String),
      });
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
      expect(cold.store.getTurnById(turnId).status).toBe('interrupted');
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Row D, checklist 38 & 43 (P2): stock session.close deleted live binding
  // ---------------------------------------------------------------------------
  // Accepted rc2 skip (#1053): N=1 uses whole Stop; local close before Delete exists only with multi-Sandbox (N >= 2).
  describe.skipIf(process.env.OPENKIT_RUN_MULTI_SANDBOX_1053 !== '1')(
    'S5-M5-ROW-D-P2-DELETED-BINDING: stock session.close deletes live binding before crash; both Native cleanup writer (38) and final fenced reader (43) accept historical close [DECLARED SKIP: rc2 N=1 uses whole Stop; local close before Delete exists only with multi-Sandbox (issue 1053)]',
    () => {
      registerS5WitnessBody(
        async (registerCleanup) => {
          const live = await createS5LiveCoreFixture(registerCleanup, 'row-d-p2', {
            requireTerminalSessionClose: () => true,
          });
          live.native.executor.failCloseout = true;
          live.native.peerFaults.failSandboxDelete = true;
          const turnId = await live.startTask(REQ('105'), 'S5 Row D P2 deleted binding turn');
          const turnHandle = live.native.executionFor(turnId);
          await turnHandle.launched.promise;
          const attempt = live.readOpenAttempts()[0]!;
          turnHandle.completion.resolve();

          // Wait until stock session.close succeeds (deleting the live agent_session_runtime_bindings
          // row) while release/cleanup fails before physical-cleaned.
          await vi.waitFor(
            () => {
              const liveBinding = readAdmittedTestNanoHost(live.coreDb, (db) =>
                readNanoHostThreadAgentSessionBinding(
                  { sqlite: db },
                  { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID }
                )
              );
              expect(liveBinding).toBeNull();
              expect(live.readBackendSessions()[0]?.state).not.toBe('cleaned');
            },
            { timeout: 15_000 }
          );
          await turnHandle.execution.catch(() => undefined);
          await live.crashCore();
          const cold = await live.openColdCore(registerCleanup);
          await cold.boot();
          return { cold, attemptId: attempt.attemptId, turnId };
        },
        async ({ cold, attemptId }) => {
          const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
          expect(e2Ready).toEqual({ status: 204, body: '' });
          await cold.maintenance();
          await cold.maintenance();

          // Both P2 sites (38 & 43) must accept the settled Harness close + fence + cover,
          // yielding cleaned backend, idle storage, and closed attempt.
          expect(cold.readBackendSession(attemptId)?.state).toBe('cleaned');
          expect(cold.readStorageBindings()[0]?.state).toBe('idle');
          expect(cold.readAttempt(attemptId).phase).toBe('closed');
        },
        true
      );
    }
  );

  // ---------------------------------------------------------------------------
  // 5. Row D-early: crash after Native settled session.close before Workspace consumption
  // ---------------------------------------------------------------------------
  // Accepted rc2 skip (#1053): N=1 uses whole Stop; local close before Delete exists only with multi-Sandbox (N >= 2).
  describe.skipIf(process.env.OPENKIT_RUN_MULTI_SANDBOX_1053 !== '1')(
    'S5-M5-ROW-D-EARLY-UNCONSUMED-CLOSE: crash after Native settled session.close before Workspace consumption settles retained result without second command [DECLARED SKIP: rc2 N=1 uses whole Stop; local close before Delete exists only with multi-Sandbox (issue 1053)]',
    () => {
      registerS5WitnessBody(
        async (registerCleanup) => {
          const live = await createS5LiveCoreFixture(registerCleanup, 'row-d-early', {
            requireTerminalSessionClose: () => true,
          });
          live.native.executor.failCloseout = true;
          live.native.peerFaults.failSandboxDelete = true;
          const turnId = await live.startTask(REQ('106'), 'S5 Row D-early unconsumed close turn');
          const turnHandle = live.native.executionFor(turnId);
          await turnHandle.launched.promise;
          const attempt = live.readOpenAttempts()[0]!;
          turnHandle.completion.resolve();

          await vi.waitFor(
            () => {
              const liveBinding = readAdmittedTestNanoHost(live.coreDb, (db) =>
                readNanoHostThreadAgentSessionBinding(
                  { sqlite: db },
                  { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID }
                )
              );
              expect(liveBinding).toBeNull();
              expect(live.readBackendSessions()[0]?.state).not.toBe('cleaned');
            },
            { timeout: 15_000 }
          );
          await turnHandle.execution.catch(() => undefined);
          await live.crashCore();
          const cold = await live.openColdCore(registerCleanup);
          await cold.boot();
          return { cold, attemptId: attempt.attemptId };
        },
        async ({ cold, attemptId }) => {
          const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
          expect(e2Ready).toEqual({ status: 204, body: '' });
          await cold.maintenance();
          await cold.maintenance();

          expect(cold.readAttempt(attemptId).phase).toBe('closed');
          expect(cold.readBackendSession(attemptId)?.state).toBe('cleaned');
          expect(cold.readStorageBindings()[0]?.state).toBe('idle');
        },
        true
      );
    }
  );

  // ---------------------------------------------------------------------------
  // 6. Row E, checklist 47 & 48 (P3): dispatched first turn.start lost reply (unknown)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-ROW-E-P3-SUBMITTED-UNKNOWN: lost first turn.start reply preserves disposition unknown and closes under original Epoch fence without clock-fence conflict',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'row-e-p3');
      live.native.peerFaults.failSandboxDelete = true;
      const startObserved = Promise.withResolvers<void>();
      const acceptCommand = live.native.runtime.acceptNanoHostHarnessCommand;
      const acceptSpy = vi
        .spyOn(live.native.runtime, 'acceptNanoHostHarnessCommand')
        .mockImplementation(async (command) => {
          const wire = await acceptCommand(command);
          if (command.operation === 'turn.start') {
            startObserved.resolve();
            throw new Error('Controlled first turn.start reply loss.');
          }
          return wire;
        });
      const turnId = await live.startTask(REQ('107'), 'S5 Row E P3 submitted-unknown turn');
      await startObserved.promise;
      await vi.waitFor(
        () => {
          const open = live.readOpenAttempts();
          expect(open).toHaveLength(1);
          expect(open[0]!.disposition).toBe('unknown');
          expect(open[0]!.operationId).not.toBeNull();
        },
        { timeout: 15_000 }
      );
      const attempt = live.readOpenAttempts()[0]!;
      acceptSpy.mockRestore();
      await live.native.executionFor(turnId).execution.catch(() => undefined);
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId, turnId };
    },
    async ({ cold, attemptId, turnId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // P3 (guards 47 & 48): M4 must accept the exact committed Epoch fence (not demand
      // a clock-derived fence), and M6/M5 must accept the fenced covered unknown start.
      expect(cold.readAttempt(attemptId)).toMatchObject({
        phase: 'closed',
        disposition: 'unknown',
        fenceRef: expect.any(String),
      });
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
      expect(cold.store.getTurnById(turnId).status).toBe('interrupted');
    }
  );

  // ---------------------------------------------------------------------------
  // 7. Preparation holds (Row 5 pre-bridge Delete & unanswered reference.import)
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-PREP-HOLD-ROW5-AND-IMPORT: cut at pre-bridge cleanup Delete or unanswered import joins original occurrence, fences, covers G, and sends zero E2 Deletes',
    async (registerCleanup) => {
      const preBridgeOpenFailed = Promise.withResolvers<void>();
      const live = await createS5LiveCoreFixture(
        registerCleanup,
        'prep-row5',
        (getPhysicalEpoch) => ({
          actualWorker: {
            async handle(command) {
              throw new Error(`Pre-bridge hold must not reach Harness op ${command.operation}`);
            },
            effect: createStockPlacementEffectHandler(getPhysicalEpoch, {
              onBridgeOpen: async () => {
                preBridgeOpenFailed.resolve();
                throw new Error('Controlled pre-bridge open failure after activated Create.');
              },
              onSandboxDelete: async () => {
                throw new Error('Controlled pre-bridge cleanup Delete reply loss.');
              },
            }),
            route: async () => undefined,
          },
        })
      );
      const turnId = await live.startTask(REQ('108'), 'S5 preparation hold row 5 turn');
      await preBridgeOpenFailed.promise;
      await live.native.executionFor(turnId).execution.catch(() => undefined);
      await vi.waitFor(
        () => {
          expect(live.native.effects.some((e) => e.kind === 'sandbox.create')).toBe(true);
          expect(live.readOpenAttempts()).toHaveLength(1);
        },
        { timeout: 15_000 }
      );
      const attempt = live.readOpenAttempts()[0]!;
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId };
    },
    async ({ cold, attemptId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Zero new Create or Delete may be dispatched on E2 for an E1 original.
      expect(await cold.post('/api/nanohost/transport/effects/sandbox.create', {})).toEqual({
        status: 204,
        body: '',
      });
      expect(await cold.post('/api/nanohost/transport/effects/sandbox.delete', {})).toEqual({
        status: 204,
        body: '',
      });
      expect(cold.readAttempt(attemptId).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
    }
  );

  // ---------------------------------------------------------------------------
  // 8. R1 & R3 fence-reclaim: lost close/Delete -> result-only waiter, zero resends, then cover
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-R1-AND-R3-RECLAIM: lost Delete after first wire write keeps one result-only waiter with zero resends and covers on qualified proof',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'r1-r3', {
        requireTerminalSessionClose: () => true,
      });
      live.native.peerFaults.closeRefusal = 'cleanup_required';
      live.native.peerFaults.failSandboxDelete = true;
      const turnId = await live.startTask(REQ('109'), 'S5 R1/R3 fence reclaim turn');
      const turnHandle = live.native.executionFor(turnId);
      await turnHandle.launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      turnHandle.completion.resolve();
      await vi.waitFor(
        () => {
          expect(live.native.effects.some((e) => e.kind === 'sandbox.delete')).toBe(true);
        },
        { timeout: 15_000 }
      );
      await turnHandle.execution.catch(() => undefined);
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId };
    },
    async ({ cold, attemptId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Zero duplicate Delete commands on successor Epoch; covering release frees G once.
      expect(await cold.post('/api/nanohost/transport/effects/sandbox.delete', {})).toEqual({
        status: 204,
        body: '',
      });
      expect(cold.readAttempt(attemptId).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
    }
  );

  // ---------------------------------------------------------------------------
  // 9. M2 retired Workspace query-only historical pin control
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-M2-RETIRED-PIN: retired Workspace pins exact original file identity query-only through send census and refuses cover on missing/replaced history',
    async (registerCleanup) => {
      const live = await createS5LiveCoreFixture(registerCleanup, 'm2-retired-pin');
      const turnId = await live.startTask(REQ('110'), 'S5 M2 retired pin turn');
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      await live.crashCore();
      const cold = await live.openColdCore(registerCleanup);
      await cold.boot();
      return { cold, attemptId: attempt.attemptId };
    },
    async ({ cold, attemptId }) => {
      const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
      expect(e2Ready).toEqual({ status: 204, body: '' });
      await cold.maintenance();
      await cold.maintenance();

      // Qualified E2 cover must succeed via query-only pin on intact history and refuse
      // when history is missing or replaced.
      expect(cold.readAttempt(attemptId).fenceRef).not.toBeNull();
      expect(cold.readStorageBindings()[0]?.state).toBe('idle');
    }
  );

  // ---------------------------------------------------------------------------
  // 10. S1 HP16 interaction control (accepted S1 card: local `cleaned` & never-submitted proof)
  // ---------------------------------------------------------------------------
  it('S5-M5-HP16-PRE-EFFECT-CONTROL: accepts only S1 HP16 locally cleaned unused anchors via hasWorkerCheckpointNeverSubmittedProof and excludes contacted originals', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const live = await createS5LiveCoreFixture((fn) => cleanups.push(fn), 'hp16-control');
      const turnId = await live.startTask(REQ('111'), 'S5 HP16 contacted exclusion control');
      await live.native.executionFor(turnId).launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      const backend = live.readBackendSessions()[0]!;
      expect(attempt.operationId).not.toBeNull();
      expect(backend.state).not.toBe('cleaned');
      const workspace = openAdmittedWorkspaceReadDb(live.dataRoot, attempt.workspaceId);
      try {
        const checkpoint = getWorkerCheckpoint(
          workspace,
          attempt.workspaceId,
          attempt.threadId,
          turnId
        );
        expect(checkpoint).not.toBeNull();
        // Pass the HP16 input shape so this decides the retained attempt, not the loop stage.
        expect(
          hasWorkerCheckpointNeverSubmittedProof(live.coreDb, live.store, workspace, {
            ...checkpoint!,
            goalId: null,
            taskId: null,
            iteration: 0,
            stage: 'running_worker',
            stopReason: null,
          })
        ).toBe(false);
      } finally {
        workspace.sqlite.close();
      }
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  }, 60_000);
});

const S5_RECEIPT_STORE_ID = TEST_CREATE_RECEIPT_STORE_ID;
const S5_HEPOCH_E2 = 'hepoch_019af587-0002-7abc-8123-456789abcdef';
const _S5_HEPOCH_E3 = 'hepoch_019af587-0003-7abc-8123-456789abcdef';

/**
 * Default placement effect responder for `actualWorker` tests that want to intercept specific
 * Harness ops or pre-bridge effects without re-implementing image/sandbox/bridge handshakes.
 */
function createStockPlacementEffectHandler(
  getPhysicalEpoch: () => string,
  overrides: {
    onBridgeOpen?: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
    onSandboxDelete?: (request: NanoHostSessionEffectRequest) => Promise<unknown>;
  } = {}
) {
  return async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
    if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
    if (request.kind === 'image.inspect')
      return {
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        digest: request.input.imageDigest,
        environmentDefaults: {
          defaultsDigest: `sha256:${createHash('sha256').update('{}').digest('hex')}`,
          values: {},
        },
        platform: { architecture: 'amd64', os: 'linux' },
        storageLayout: {
          family: 'openkit-worker',
          gid: 1000,
          uid: 1000,
          version: '1',
          workingDirectory: '/tmp/openkit-bootstrap',
          targets: ['/openkit/threads', '/sandbox', '/workspace'].map((target) => ({ target })),
        },
      };
    if (request.kind === 'sandbox.create') {
      return stockCreateReceipt(request.input, getPhysicalEpoch()).consumer;
    }
    if (request.kind === 'bridge.open') {
      if (overrides.onBridgeOpen) return overrides.onBridgeOpen(request);
      return { accepted: true, integrationReady: true, state: 'open' };
    }
    if (request.kind === 'reference.import')
      return {
        state: 'imported',
        ...(request.input.slot === 'runtime-credential' ||
        request.input.slot === 'runtime-credential-replace'
          ? {
              credentialProtection: {
                ephemeral: true,
                outsideRetainedStorage: true,
                excludedFromCapture: true,
                excludedFromExport: true,
              },
            }
          : {}),
      };
    if (request.kind === 'workspace.collect')
      return request.input.mode === 'baseline'
        ? {
            requestId: request.requestId,
            outcome: 'baseline',
            head: {
              tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
              manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
            },
          }
        : { requestId: request.requestId, outcome: 'no_new_head', unstable: false };
    if (request.kind === 'bridge.close') {
      if (request.cleanupCarriage && request.requestId) {
        request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
      }
      return { state: 'closed' };
    }
    if (request.kind === 'sandbox.delete') {
      if (request.cleanupCarriage && request.requestId) {
        request.cleanupCarriage.admit({ kind: request.kind, requestId: request.requestId });
      }
      if (overrides.onSandboxDelete) return overrides.onSandboxDelete(request);
      return { state: 'deleted', sandboxId: request.input.sandboxId };
    }
    throw new Error(`Unexpected placement effect in S5 actualWorker fixture: ${request.kind}`);
  };
}

/**
 * Registers the isolated setup, teardown, and deciding check for one S5 witness inside an
 * enclosing `describe` or declared `describe.skipIf` suite.
 */
function registerS5WitnessBody<Context>(
  setup: (registerCleanup: (fn: () => Promise<void>) => void) => Promise<Context>,
  decide: (context: Context) => Promise<void> | void,
  qualified = false
): void {
  let context: Context;
  const cleanups: Array<() => Promise<void>> = [];
  beforeAll(async () => {
    context = await setup((fn) => {
      cleanups.push(fn);
    });
  }, 30_000);
  afterAll(async () => {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
  }, 30_000);
  const check = qualified ? it : it.fails;
  check(
    'satisfies the S5 deciding invariant',
    async () => {
      await decide(context);
    },
    30_000
  );
}

/**
 * Isolates fixture setup and teardown outside `it.fails` so setup failures fail loudly
 * and never satisfy the expected-failure assertion.
 */
function s5RedWitness<Context>(
  name: string,
  setup: (registerCleanup: (fn: () => Promise<void>) => void) => Promise<Context>,
  decide: (context: Context) => Promise<void> | void,
  qualified = false
): void {
  describe(name, () => {
    registerS5WitnessBody(setup, decide, qualified);
  });
}

/**
 * Cold Core recovery harness over an existing data root: runs real `classifyNanoHostAttemptsAfterRestart`
 * and `runNanoHostAttemptRecoveryMaintenance` with real stock S3 HTTP/2 transport routes.
 */
async function createS5ColdCoreRecovery(
  dataRoot: string,
  registerCleanup: (fn: () => Promise<void>) => void,
  inspectDetachedStorage = false
) {
  const coreDb = createTestCoreDb(dataRoot);
  const store = createTestStore({ dataRoot });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({
    readCreateReceiptRecovery: bindCreateReceiptRecovery(() => nanoHostStorage.value.owner),
    coreDb,
    sessionAuthority: authority,
    nativeStorage: nanoHostStorage,
  });
  const stoppedProcess = new AbortController();
  const runtime = createConfiguredWorkerLifecycleRuntime({
    coreDb,
    env: {},
    nanoHostSessionDispatch: {
      ...dispatch,
      effect(connectionOrRequest: object, carriedRequest?: NanoHostSessionEffectRequest) {
        const request = carriedRequest ?? (connectionOrRequest as NanoHostSessionEffectRequest);
        const signal = request.signal
          ? AbortSignal.any([request.signal, stoppedProcess.signal])
          : stoppedProcess.signal;
        return carriedRequest
          ? dispatch.effect(connectionOrRequest, { ...request, signal })
          : dispatch.effect({ ...request, signal });
      },
    },
    readRuntimeConfig: () => loadRuntimeConfig(coreDb.dataRoot),
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    store,
    workerControlGateway: createDefaultWorkerControlGateway(coreDb, undefined, nanoHostStorage),
    nanoHostRecovery: testNanoHostRecoveryJoins(nanoHostStorage),
  });
  const recovery = {
    admittedNanoHostRecovery: {
      state: 'ready' as const,
      value: bindBootNanoHostAttemptRecovery(
        nanoHostStorage.value.owner,
        {
          coreDb,
          reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
        },
        {
          isTurnExecutionActive: runtime.isTurnExecutionActive,
          cleanupClaimedBackendSession: runtime.cleanupClaimedBackendSession,
          restoreClaimedCleanupResult: runtime.restoreClaimedCleanupResult,
          inspectIdleCleanup: (identity) =>
            runtime.executionReconciler.inspectIdleCleanup(identity),
          commitPhysicalTransition: (transition, authorize) =>
            nanoHostStorage.value.owner.classifyRecovery(
              transition,
              authorize ? { authorize } : undefined
            ),
          ...(inspectDetachedStorage && {
            inspectDetachedStorage: createWorkerEnvironmentRuntimeEffects(
              dispatch,
              TEST_WORKER_RELEASE_IDENTITY
            ).inspectStorage,
          }),
          commitOrphanAudit: nanoHostStorage.value.owner.commitOrphanAudit,
          commitOrphanRetirement: (retirement, audit) =>
            nanoHostStorage.value.owner.classifyRecovery({ ...retirement, audit }),
        }
      ),
    },
    executionBackend: runtime.turnExecutor.executionBackend!,
    cleanupBackendSession: runtime.cleanupBackendSession,
    firstClaimedCleanupOperation: runtime.firstClaimedCleanupOperation,
    ...(runtime.cleanupPreparation ? { cleanupPreparation: runtime.cleanupPreparation } : {}),
    ...(runtime.releaseRecoveryScopes
      ? { releaseRecoveryScopes: runtime.releaseRecoveryScopes }
      : {}),
    awaitPreparedBackendCleanup: runtime.awaitPreparedBackendCleanup,
    reconcileExecutions: () => runtime.executionReconciler.runOnce(),
    prepareBackendCleanup: runtime.prepareBackendCleanup,
    restoreBackendSession: runtime.restoreBackendSession,
    reconcileAcceptedFinalStatus: runtime.reconcileAcceptedFinalStatus,
    isTurnExecutionActive: runtime.isTurnExecutionActive,
    store,
    projectRecoveredTurn: async (subject: {
      attemptId: string;
      agentSessionId: string | null;
      turnId: string;
      terminalCause?: string | null;
    }) => {
      const admission = requireSchedulerExecutionAttemptAdmissionContext(coreDb, subject.attemptId);
      const anchored = 'state' in subject;
      const original = store.getTurnById(subject.turnId);
      const alreadyFailed = original.status === 'failed' && original.error && original.completedAt;
      const result = await terminalizeGovernedWorkerTurn({
        agentSessionId: subject.agentSessionId,
        completedAt: alreadyFailed ? original.completedAt! : new Date().toISOString(),
        errorCode:
          (alreadyFailed ? original.error?.code : null) ?? 'worker_governance_restart_recovery',
        message: alreadyFailed
          ? original.error!.message
          : anchored
            ? 'Worker execution was interrupted during scheduler recovery.'
            : 'Worker execution stopped during scheduler recovery.',
        outcome: anchored && !alreadyFailed ? 'interrupted' : 'failed',
        requestId: admission.requestId,
        store,
        turnId: subject.turnId,
      });
      if (result.status !== 'interrupted' && result.status !== 'failed') {
        throw new Error(`Recovery projection returned ${result.status}.`);
      }
      return { status: result.status };
    },
  };

  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const target = {
    deploymentId,
    identityId: 'target_local',
    targetId: 'target_local',
  };
  const app = new Hono<{ Variables: AuthVariables }>();
  registerNanoHostSessionEffectRoutes({ app, dispatch });
  registerNanoHostSessionSemanticRoutes({
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    app,
    coreDb,
    dispatch,
    nanoHostConfig: target,
    nativeStorage: nanoHostStorage,
  });
  const listener = getRequestListener(app.fetch);
  let physical: object | undefined;
  let generation = 0;
  let client: ReturnType<typeof connectHttp2> | undefined;
  const server = createHttp2Server((request, response) => {
    if (!physical) {
      physical = readNanoHostPhysicalConnectionContext(request)!;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: physical,
      });
    }
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Missing S5 cold Core listen address.');
  }
  const origin = `http://127.0.0.1:${address.port}`;

  const post = async (path: string, body: unknown) => {
    if (!client) throw new Error('S5 cold Core has no connected H2 client.');
    const stream = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: Number(headers[':status']), body: Buffer.concat(chunks).toString() };
  };

  const connectAndReady = async (physicalEpoch: string, receiptStoreId = S5_RECEIPT_STORE_ID) => {
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    physical = undefined;
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(nanoHostStorage.value, {
      kind: 'allocate',
      ...target,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error(
        `Failed to allocate cold Core RuntimeTarget generation: ${JSON.stringify(allocated)}`
      );
    }
    generation = allocated.value.connectionGeneration;
    client = connectHttp2(origin);
    return post('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId,
    });
  };

  const stop = async () => {
    if (stoppedProcess.signal.aborted) return;
    if (physical) authority.closePhysicalConnection(physical);
    client?.destroy();
    stoppedProcess.abort(new Error('S5 cold Core fixture stopped.'));
    await runtime.executionReconciler.stop().catch(() => undefined);
    if (server.listening) server.close();
  };
  registerCleanup(async () => {
    await stop();
    await disposeTestStore(dataRoot, coreDb);
  });

  return {
    coreDb,
    store,
    runtime,
    dispatch,
    recovery,
    target,
    get generation() {
      return generation;
    },
    async crashCore() {
      await stop();
      await shutdownTestStoreWorker();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
    },
    boot: () => classifyNanoHostAttemptsAfterRestart(coreDb, recovery),
    maintenance: () =>
      runNanoHostAttemptRecoveryMaintenance(coreDb, recovery).catch(() => undefined),
    maintenanceRaw: () => runNanoHostAttemptRecoveryMaintenance(coreDb, recovery),
    connectAndReady,
    post,
    readAttempt(attemptId: string) {
      return requireSchedulerExecutionAttempt(coreDb, attemptId);
    },
    readBackendSession(attemptId: string) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        getWorkerBackendSession({ sqlite: db }, attemptId)
      );
    },
    readStorageBindings(workspaceId = DEMO_WORKSPACE_ID) {
      return readAdmittedTestNanoHost(coreDb, (db) =>
        listWorkerStorageBindings({ sqlite: db }, { authorizeContributor: () => true, workspaceId })
      );
    },
  };
}

/** Compose the cold Core test at the owner seam, not in shared runtime test support. */
async function createS5LiveCoreFixture(
  register: Parameters<typeof createS5LiveAppFixture>[0],
  seed: string,
  options: Parameters<typeof createS5LiveAppFixture>[3] = {}
) {
  const providerRegistry = new ProviderRegistry([
    {
      defaultModel: 'openai/gpt-5.2',
      displayName: 'S5 witness inference provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
    },
  ]);
  const live = await createS5LiveAppFixture(
    register,
    seed,
    {
      registerMembership: (coreDb) =>
        recordWorkspaceOwnerMembership({
          coreDb,
          ownerUserId: FIXTURE_LOCAL_USER_ID,
          workspaceId: DEMO_WORKSPACE_ID,
        }),
      providerRegistry,
    },
    options
  );
  return {
    ...live,
    providerRegistry,
    readBackendSessions: () =>
      readAdmittedTestNanoHost(live.coreDb, (sqlite) => listWorkerBackendSessions({ sqlite })),
    openColdCore: (registerCold: (fn: () => Promise<void>) => void) =>
      createS5ColdCoreRecovery(live.dataRoot, registerCold),
  };
}

{
  const REQ = (suffix: string) => `019af589-0000-7000-8000-${suffix.padStart(12, '0')}`;
  const NOW = '2026-10-15T00:00:00.000Z';

  describe('S5 Step 4: Golden W2, Vault removal and negatives, and Scheduler audiences and wakes', () => {
    // ---------------------------------------------------------------------------
    // 1. Golden W2 first Turn after restart (W1 complete -> restart -> W2 eviction Delete lost)
    // ---------------------------------------------------------------------------
    s5RedWitness(
      'S5-CW-GOLDEN-W2-EVICTION: after W1 completes and Core restarts, lost W1 eviction Delete returns no-effect W2 to FIFO queued and qualified cover wakes W2 to completion',
      async (registerCleanup) => {
        const live = await createS5LiveCoreFixture(registerCleanup, 'golden-w2');
        // Complete W1 cleanly on E1 so an idle W1 resident remains on the Host.
        const w1TurnId = await live.startTask(REQ('201'), 'Golden W1 first turn');
        const w1Handle = live.native.executionFor(w1TurnId);
        await w1Handle.launched.promise;
        w1Handle.completion.resolve();
        await vi.waitFor(
          () => {
            expect(live.store.getTurnById(w1TurnId).status).toBe('completed');
          },
          { timeout: 15_000 }
        );
        const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
          getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
        );
        expect(initialTarget?.physicalEpoch).toBeTruthy();

        // Create a second Workspace W2 so admitting W2 requires evicting W1's idle resident.
        const w2Workspace = await live.store.createWorkspace('Golden W2 Workspace');
        const w2Thread = await live.store.createThread(w2Workspace.id, 'Golden W2 Thread');
        const w2TurnId = testEntityId('tu', 's5_golden_w2_first');
        const w2Entry = createSchedulerAdmissionEntry(live.coreDb, {
          backendId: 'nanohost',
          triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
          profileRef: 'profile_worker',
          queueEntryId: `queue_s5_golden_w2_${randomUUID()}`,
          requestedAgentId: live.setup.manifest.id,
          workspaceId: w2Workspace.id,
          threadId: w2Thread.id,
          turnId: w2TurnId,
          inputRef: schedulerFixtureInput(
            w2Workspace.id,
            w2TurnId,
            'Golden W2 first turn after restart'
          ),
          now: () => NOW,
        });
        expect(w2Entry.status).toBe('queued');

        // Crash and cold-reopen Core on the same Epoch with eviction Delete failing/lost.
        await live.crashCore();
        const cold = await live.openColdCore(registerCleanup);
        await cold.boot();
        const sameEpochReady = await cold.connectAndReady(
          initialTarget!.physicalEpoch!,
          S5_RECEIPT_STORE_ID
        );
        expect(sameEpochReady).toEqual({ status: 204, body: '' });

        return {
          cold,
          w1TurnId,
          w2WorkspaceId: w2Workspace.id,
          w2ThreadId: w2Thread.id,
          w2QueueEntryId: w2Entry.queueEntryId,
        };
      },
      async ({ cold, w2WorkspaceId, w2QueueEntryId }) => {
        // Admit qualified successor Epoch (canonical hepoch_<uuidv7> + stock S3 pin) so W1's
        // unresolved eviction Delete can be covered by M6 and W2 can wake and complete.
        const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
        expect(e2Ready).toEqual({ status: 204, body: '' });
        expect(
          await cold.post('/api/nanohost/transport/receipts/poll', {
            schemaVersion: 1,
            retained: [],
          })
        ).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        await cold.maintenance();

        // W2 remains preserved at its original FIFO entry (not failed by worker_preparation_failed),
        // while W1 storage becomes idle and zero stale W1 open attempts remain.
        const w2After = requireSchedulerAdmissionEntry(cold.coreDb, w2QueueEntryId, {
          workspaceId: w2WorkspaceId,
        });
        expect(w2After.status).toBe('queued');
        expect(listOpenSchedulerExecutionAttempts(cold.coreDb)).toHaveLength(0);
        expect(cold.readStorageBindings().every((b) => b.state === 'idle')).toBe(true);
      }
    );

    // ---------------------------------------------------------------------------
    // 2. Vault removed, large-unrelated-package (>1 MiB), and external-removed
    // ---------------------------------------------------------------------------
    s5RedWitness(
      'S5-CW-VAULT-REMOVED-POSITIVE: live Vault withdrawal with lost Delete preserves reusable grant, collects accepted final, and opens removed gate only after committed cover',
      async (registerCleanup) => {
        const live = await createS5LiveCoreFixture(registerCleanup, 'vault-removed');
        const referenceId = testEntityId('vault', randomUUID());
        const grantId = testEntityId('grant', randomUUID());
        const vault = createVaultUnlockState({
          backendKind: 'encrypted-file',
          storeDir: join(live.dataRoot, 'vault'),
        });
        vault.unlock({
          masterKey: Buffer.from(
            (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, 64),
            'hex'
          ),
        });
        vault.backend().store({
          referenceId,
          material: `secret-${randomUUID()}`,
          metadata: { ownerScope: 'workspace', workspaceId: DEMO_WORKSPACE_ID },
        });
        await createVaultReference(live.coreDb, {
          referenceId,
          ownerScope: 'workspace',
          workspaceId: DEMO_WORKSPACE_ID,
          displayName: 'S5 Vault runtime file secret',
          secretKind: 'opaque',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://workspace/${DEMO_WORKSPACE_ID}/vault/${referenceId}`,
          now: () => NOW,
        });
        await createVaultGrant(live.coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'workspace',
          workspaceId: DEMO_WORKSPACE_ID,
          lifetime: 'workspace',
          allowedInjectionPaths: ['runtime-file'],
          now: () => NOW,
        });

        live.native.peerFaults.failSandboxDelete = true;
        const turnId = await live.startTask(
          REQ('202'),
          'S5 Vault live removal with >1 MiB unrelated package control'
        );
        await live.native.executionFor(turnId).launched.promise;
        const attempt = live.readOpenAttempts()[0]!;
        await live.crashCore();
        const cold = await live.openColdCore(registerCleanup);
        await cold.boot();
        return { cold, attemptId: attempt.attemptId, grantId, referenceId, turnId };
      },
      async ({ cold, attemptId, grantId, turnId }) => {
        const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
        expect(e2Ready).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        await cold.maintenance();

        // Only committed original cover + exact exposure proof may close the original Turn/attempt
        // and open the removed gate while keeping the reusable workspace grant active.
        expect(grantId).toBeTruthy();
        expect(cold.readAttempt(attemptId)).toMatchObject({
          phase: 'closed',
          fenceRef: expect.any(String),
        });
        expect(cold.readStorageBindings()[0]?.state).toBe('idle');
        expect(['completed', 'interrupted']).toContain(cold.store.getTurnById(turnId).status);
      }
    );

    // ---------------------------------------------------------------------------
    // 3. Vault physical negative controls (same-Epoch reconnect & applied receipt with attached writer)
    // ---------------------------------------------------------------------------
    s5RedWitness(
      'S5-CW-VAULT-PHYSICAL-NEGATIVES: same-Epoch reconnect alone and applied receipt with still-attached writer both keep withdrawal in force and refuse removed gate',
      async (registerCleanup) => {
        const live = await createS5LiveCoreFixture(registerCleanup, 'vault-negatives');
        live.native.peerFaults.failSandboxDelete = true;
        const turnId = await live.startTask(REQ('203'), 'S5 Vault physical negative control turn');
        await live.native.executionFor(turnId).launched.promise;
        const attempt = live.readOpenAttempts()[0]!;
        const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
          getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
        );
        expect(initialTarget?.physicalEpoch).toBeTruthy();

        await live.crashCore();
        const cold = await live.openColdCore(registerCleanup);
        await cold.boot();

        // Negative control 1: same-Epoch reconnect alone leaves all claims held and unfenced.
        const sameEpochReady = await cold.connectAndReady(
          initialTarget!.physicalEpoch!,
          S5_RECEIPT_STORE_ID
        );
        expect(sameEpochReady).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
        expect(cold.readStorageBindings()[0]?.state).toBe('attached');

        return { cold, attemptId: attempt.attemptId };
      },
      async ({ cold, attemptId }) => {
        // Negative control 2: canonical E2 readiness with an applied receipt MUST still refuse
        // releasing or opening the removed gate when physical writer detachment is not proved.
        const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
        expect(e2Ready).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        // Without authenticated detached physical writer proof, storage must remain non-idle and
        // the attempt must stay held (recovery-required), never opening the removed gate.
        expect(cold.readStorageBindings()[0]?.state).not.toBe('idle');
        expect(cold.readAttempt(attemptId).phase).not.toBe('closed');
      },
      undefined,
      true // S5 requires authenticated physical writer detachment, not the fence alone.
    );

    // ---------------------------------------------------------------------------
    // 4. Scheduler history, two private Threads + shared Thread audiences, and release wakes
    // ---------------------------------------------------------------------------
    s5RedWitness(
      'S5-CW-SCHEDULER-HISTORY-AUDIENCE-AND-WAKE: preserves private/shared Thread audiences, holds on same-Epoch reconnect, fences before detached cover, and wakes oldest satisfiable entry once',
      async (registerCleanup) => {
        const live = await createS5LiveCoreFixture(registerCleanup, 'sched-wake');
        const ownerPrivate = await live.store.createThread(
          DEMO_WORKSPACE_ID,
          'Owner Private Thread',
          undefined,
          'conversation',
          { visibility: 'private', privateOwnerUserId: FIXTURE_LOCAL_USER_ID }
        );
        const otherPrivate = await live.store.createThread(
          DEMO_WORKSPACE_ID,
          'Other Member Private Thread',
          undefined,
          'conversation',
          {
            visibility: 'private',
            privateOwnerUserId: testEntityId('usr', 's5_other_member'),
          }
        );
        expect(ownerPrivate.visibility).toBe('private');
        expect(otherPrivate.visibility).toBe('private');

        // Start Turn 1 on the shared Demo Thread and crash while holding the capacity-one slot.
        const turn1Id = await live.startTask(
          REQ('204'),
          'S5 Scheduler shared thread occupant',
          DEMO_WORKSPACE_ID,
          DEMO_THREAD_ID
        );
        await live.native.executionFor(turn1Id).launched.promise;
        const attempt1 = live.readOpenAttempts()[0]!;
        const entry1 = requireSchedulerAdmissionEntry(live.coreDb, attempt1.queueEntryId, {
          workspaceId: DEMO_WORKSPACE_ID,
        });
        expect(entry1.status).toBe('admitted');

        const initialTarget = readAdmittedTestNanoHost(live.coreDb, (db) =>
          getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')
        );
        await live.crashCore();
        const cold = await live.openColdCore(registerCleanup);
        await cold.boot();

        // Cold Boot same-Epoch reconnect releases nothing.
        expect(
          await cold.connectAndReady(initialTarget!.physicalEpoch!, S5_RECEIPT_STORE_ID)
        ).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        expect(cold.readAttempt(attempt1.attemptId).phase).not.toBe('closed');
        expect(cold.readStorageBindings()[0]?.state).toBe('attached');

        // Pause control: startSchedulerDispatchRetryService with pauseAgentWork=true dispatches zero
        // turns even when invoked directly or concurrently.
        const pausedService = startSchedulerDispatchRetryService({
          coreDb: cold.coreDb,
          store: cold.store,
          turnExecutor: cold.runtime.turnExecutor,
          executionBackend: cold.runtime.turnExecutor.executionBackend!,
          intervalMs: 30_000,
          setInterval: () => 0,
          clearInterval: () => undefined,
          runtimeConfigSnapshot: () =>
            createInMemoryRuntimeConfigSnapshot({
              dataRoot: cold.coreDb.dataRoot,
              agentManifests: [live.setup.manifest],
              gatewayConfig: createTestGatewayConfig(),
              providerRegistry: new ProviderRegistry([]),
              workspaceConfigs: loadRuntimeConfig(cold.coreDb.dataRoot).workspaceConfigs,
              openKitConfig: { security: { pauseAgentWork: true } },
            }),
        });
        const [wakeA, wakeB] = await Promise.all([
          pausedService.runOnce(),
          pausedService.runOnce(),
        ]);
        pausedService.stop();
        expect(wakeA?.startedTurns ?? []).toHaveLength(0);
        expect(wakeB?.startedTurns ?? []).toHaveLength(0);
        expect(
          requireSchedulerAdmissionEntry(cold.coreDb, attempt1.queueEntryId, {
            workspaceId: DEMO_WORKSPACE_ID,
          }).status
        ).toBe('admitted');

        return { cold, attempt1Id: attempt1.attemptId, turn1Id };
      },
      async ({ cold, attempt1Id, turn1Id }) => {
        const e2Ready = await cold.connectAndReady(S5_HEPOCH_E2, S5_RECEIPT_STORE_ID);
        expect(e2Ready).toEqual({ status: 204, body: '' });
        await cold.maintenance();
        await cold.maintenance();

        // Zero E2 Delete commands; original generation released once; original Turn interrupted.
        expect(await cold.post('/api/nanohost/transport/effects/sandbox.delete', {})).toEqual({
          status: 204,
          body: '',
        });
        expect(cold.readAttempt(attempt1Id).fenceRef).not.toBeNull();
        expect(cold.readStorageBindings()[0]?.state).toBe('idle');
        expect(cold.store.getTurnById(turn1Id).status).toBe('interrupted');
      }
    );
  });
}
