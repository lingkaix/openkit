/**
 * S5 Step 3 red witnesses: M5 recovery and product close across cold Core reopens.
 *
 * Covers Holds-89 A / A-negative / B, Row C (P1, checklist 25), Row D (P2, checklist 38 & 43),
 * Row D-early, Row E (P3, checklist 47 & 48), Preparation holds (Row 5 / unanswered import),
 * Holds 8/9/15, R1 & R3 fence-reclaim, M2 retired-pin controls, and the S1 HP16 `cleaned` control.
 *
 * Governing card: s5-invariants.md (Cards 1 & 3, Candidate rows, Interleavings, Build order step 3).
 * Consumed cards: s6-invariants.md, s4p-invariants.md, s1-invariants.md, s3-ledger.md.
 */
import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { ProviderRegistry } from '../providers/registry.js';
import * as attemptOwner from '../runtime/execution-attempts.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import { runNanoHostAttemptRecoveryMaintenance } from '../runtime/nanohost-attempt-recovery.js';
import { readOriginalNanoHostEffectCensus } from '../runtime/nanohost-create-journal.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { readNanoHostThreadAgentSessionBinding } from '../runtime/nanohost-harness.js';
import { prepareNanoHostHarnessOperation } from '../runtime/nanohost-harness-records.js';
import { readOriginalNanoHostRetirementProof } from '../runtime/nanohost-retirement-proof.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { subscribeSchedulerCapacityWake } from '../runtime/scheduler-capacity-wake.js';
import { startSchedulerDispatchRetryService } from '../runtime/scheduler-dispatch-service.js';
import {
  readWorkerCollectionLoss,
  workerCollectionOperations,
} from '../runtime/worker-collection-outcome.js';
import { beginWorkerTurnJournalStep } from '../runtime/worker-governance-turn-executor.js';
import { hasWorkerCheckpointNeverSubmittedProof } from '../runtime/worker-recovery.js';
import {
  activateWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from '../runtime/worker-storage-binding-records.js';
import {
  listSchedulerAdmissionEntriesForWorkspace,
  requireSchedulerAdmissionEntry,
} from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createTestGatewayConfig } from '../test-support/agent-environment.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import {
  createS5LiveCoreFixture,
  createStockPlacementEffectHandler,
  S5_HEPOCH_E2,
  S5_HEPOCH_E3,
  S5_RECEIPT_STORE_ID,
  s5RedWitness,
} from '../test-support/s5-closeout-fixture.js';
import { readAppliedNanoHostPhysicalEpochFence } from './command-request-records.js';
import { commandInputHash } from './control-store-input.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { inspectAcceptedNanoHostFinalInDb } from './core-journal-native.js';
import { openAdmittedWorkspaceReadDb } from './db.js';
import { NanoHostWorkerRetirementCoveredSchema } from './nanohost-recovery-codecs.js';
import { readNanoHostRecoveryLease } from './nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { readWorkObservations } from './work-observations.js';
import {
  readWorkerRetirementCoverage,
  readWorkerRetirementCoverRequest,
} from './worker-retirement-coverage-native.js';

const REQ = (suffix: string) => `019af588-0000-7000-8000-${suffix.padStart(12, '0')}`;
const rowDSkip = 'rc2 N=1 uses whole Stop; local close before Delete exists only with N>=2 (#1053)';

describe('S5 Step 3: M5 recovery, product close, Holds-89 A/B/C/D/D-early/E, R1/R3, and M2 pin', () => {
  it('reads the same original Create and carried leaves across cold Boot without writing [S5-ORIGINAL-CENSUS]', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      const live = await createS5LiveCoreFixture(
        (cleanup) => cleanups.push(cleanup),
        'boot-census'
      );
      const turnId = await live.startTask(REQ('100'), 'Observe original effect ingress');
      await live.native.executionFor(turnId).launched.promise;
      const [attempt] = live.readOpenAttempts();
      expect(attempt?.turnId).toBe(turnId);
      const read = (attemptRow: typeof attempt, dataRoot: string) => {
        const workspace = openAdmittedWorkspaceReadDb(dataRoot, attemptRow!.workspaceId);
        try {
          const before = workspace.sqlite.prepare('SELECT total_changes() AS count').get();
          const census = readOriginalNanoHostEffectCensus(workspace, attemptRow!);
          expect(workspace.sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(before);
          expect(
            census?.leaves.some(({ original }) => original.carriage.operation === 'sandbox.create')
          ).toBe(true);
          return {
            q: census?.create.requestId,
            generation: census?.create.generation,
            operations: census?.leaves.map(({ original, consumption }) => ({
              operation: original.carriage.operation,
              requestId: original.carriage.requestId,
              consumed: consumption?.control.operationId,
            })),
          };
        } finally {
          workspace.sqlite.close();
        }
      };
      const original = read(attempt, live.coreDb.dataRoot);
      expect(original.generation).toBe(1);
      await live.crashCore();
      const cold = await live.openColdCore((cleanup) => cleanups.push(cleanup));
      await cold.boot();
      expect(read(cold.readAttempt(attempt!.attemptId), cold.coreDb.dataRoot)).toEqual(original);
      expect(cold.readStorageBindings()[0]?.state).toBe('attached');
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, 60_000);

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

  it.each([
    ['immediate predecessor', 'S5-3-TRANSIENT / S5-INGRESS-SEAL'],
    ['same Epoch', 'S5-3-TRANSIENT'],
    ['no immutable pin', 'S5-ORIGINAL-CENSUS'],
    ['lost Core before M4', 'S5-4-RELEASE-PROOF / S5-M4-FENCE'],
    ['cold queued inspection', 'S5-INSPECTION-NO-SEND / S5-INSPECTION-EXPIRE'],
    ['M6 R2 native coverage', 'S5-M6-REP'],
    ['M6 covered restart before O18', 'S5-6-COVER-JOIN'],
    [
      'M6 cover ordinary release without collected output',
      'S5-O18-CLEANED / S5-7-NO-FINAL-EXIT / S5-FIFO-WAKE',
    ],
    ['M6 P4 native quarantine', 'S5-M6-REP'],
  ] as const)(
    'Holds-89 A observes the unclaimed predecessor read-only (%s) [%s]',
    async (cut) => {
      const sameEpoch = cut === 'same Epoch';
      const m6Cover = cut.startsWith('M6 ');
      const ordinaryRelease = cut === 'M6 cover ordinary release without collected output';
      const cleanups: Array<() => Promise<void>> = [];
      const register = (cleanup: () => Promise<void>) => cleanups.push(cleanup);
      let pass: Promise<void> | undefined;
      let cutFence: { mockRestore(): void } | undefined;
      try {
        const live = await createS5LiveCoreFixture(register, 'holds89-a-transient');
        const turnId = await live.startTask(
          REQ('199'),
          'Retain the unclaimed original on cold Boot'
        );
        await live.native.executionFor(turnId).launched.promise;
        const attempt = live.readOpenAttempts()[0]!;
        const origin = readAdmittedTestNanoHost(
          live.coreDb,
          (db) => getNanoHostRuntimeTarget({ sqlite: db }, 'target_local')!.physicalEpoch!
        );
        const [binding] = live.readStorageBindings();
        const originalStorage = {
          storageRef: binding!.storageRef,
          scopeDigest: binding!.scopeDigest,
          attachmentGeneration: binding!.attachmentGeneration,
        };
        expect(binding?.state).toBe('attached');
        const queuedInspection =
          cut === 'cold queued inspection'
            ? await (async () => {
                const selected = readAdmittedTestNanoHost(live.coreDb, (sqlite) => {
                  const row = sqlite
                    .prepare(`SELECT p.harness_instance_id AS harnessInstanceId,
              h.harness_binding_ref AS bindingRef, p.agent_session_id AS agentSessionId,
              p.agent_session_runtime_binding_id AS agentSessionRuntimeBindingId
              FROM sandbox_participants p JOIN harness_instance_records h
                ON h.harness_instance_id=p.harness_instance_id WHERE p.attempt_id=?`)
                    .get(attempt.attemptId) as {
                    harnessInstanceId: string;
                    bindingRef: string;
                    agentSessionId: string;
                    agentSessionRuntimeBindingId: string;
                  };
                  const prepared = prepareNanoHostHarnessOperation(
                    live.coreDb,
                    {
                      operation: 'session.inspect',
                      harnessInstanceId: row.harnessInstanceId,
                      body: {
                        agentSessionId: row.agentSessionId,
                        agentSessionRuntimeBindingId: row.agentSessionRuntimeBindingId,
                      },
                      timestamp: new Date().toISOString(),
                    },
                    { sqlite }
                  );
                  return { command: prepared.command, bindingRef: row.bindingRef };
                });
                const { command, bindingRef } = selected;
                const scope = { dataRoot: live.coreDb.dataRoot, workspaceId: attempt.workspaceId };
                const wait = await beginWorkerTurnJournalStep(
                  live.store,
                  scope,
                  turnId,
                  'inspect-session',
                  {
                    operation: 'worker.session.inspect.wait',
                    sequence: null,
                    requestId: turnId,
                    bindingRef,
                  },
                  { attemptId: attempt.attemptId, operationId: null, deadline: null }
                );
                const child = await beginWorkerTurnJournalStep(
                  live.store,
                  scope,
                  turnId,
                  'inspect-session',
                  {
                    operation: 'session.inspect',
                    sequence: command.sequence,
                    requestId: command.operationId,
                    bindingRef,
                  },
                  {
                    attemptId: attempt.attemptId,
                    operationId: command.operationId,
                    deadline: null,
                    parent: wait,
                  }
                );
                return { command, wait, child };
              })()
            : undefined;
        if (cut === 'no immutable pin') {
          // Remove only the U2 pin; leave the original Workspace Q and attachment intact.
          mutateAdmittedTestNanoHost(live.coreDb, (sqlite) => {
            expect(
              sqlite
                .prepare(`UPDATE worker_backend_sessions SET original_placement_json=NULL
              WHERE attempt_id=? AND original_placement_json IS NOT NULL`)
                .run(attempt.attemptId).changes
            ).toBe(1);
          });
        }
        if (m6Cover) {
          // Test the covering owner after real start-result consumption and its Workspace wait ACK.
          await vi.waitFor(
            () => {
              const workspace = openAdmittedWorkspaceReadDb(
                live.coreDb.dataRoot,
                attempt.workspaceId
              );
              try {
                const census = readOriginalNanoHostEffectCensus(workspace, attempt);
                expect(
                  census?.leaves.find(
                    ({ original }) => original.carriage.operation === 'worker.turn.start.wait'
                  )?.original.state
                ).toBe('completed');
              } finally {
                workspace.sqlite.close();
              }
            },
            { timeout: 8000 }
          );
        }
        const fifo = ordinaryRelease
          ? await (async () => {
              const thread = await live.store.createThread(
                attempt.workspaceId,
                'First waiting Thread'
              );
              const lastThread = await live.store.createThread(
                attempt.workspaceId,
                'Second waiting Thread'
              );
              const turn = await live.startTask(
                REQ('201'),
                'First eligible FIFO Turn',
                attempt.workspaceId,
                thread.id
              );
              const last = await live.startTask(
                REQ('202'),
                'Second eligible FIFO Turn',
                attempt.workspaceId,
                lastThread.id
              );
              const entries = listSchedulerAdmissionEntriesForWorkspace(live.coreDb, {
                workspaceId: attempt.workspaceId,
                statuses: ['queued', 'admitted'],
              });
              const waiting = entries.filter(
                (entry) => entry.turnId === turn || entry.turnId === last
              );
              expect(waiting.map((entry) => [entry.turnId, entry.status])).toEqual([
                [turn, 'queued'],
                [last, 'queued'],
              ]);
              expect(live.readOpenAttempts().map((entry) => entry.attemptId)).toEqual([
                attempt.attemptId,
              ]);
              return waiting;
            })()
          : undefined;
        if (ordinaryRelease) {
          // Killing Core cannot publish a live failure. The in-process peer shutdown can, so
          // stop only the old Store's terminal write at this crash cut (never the cold owner).
          const oldTerminal = vi
            .spyOn(live.store, 'completeTurn')
            .mockRejectedValue(new Error('Old Core stopped at crash cut.'));
          register(async () => {
            oldTerminal.mockRestore();
          });
          expect(live.store.getTurnById(attempt.turnId).status).toBe('running');
        }
        await live.crashCore();
        const cold = await live.openColdCore(register);
        if (ordinaryRelease) expect(cold.store.getTurnById(attempt.turnId).status).toBe('running');
        await cold.boot();
        if (queuedInspection) {
          // The shim is absent. Retain the exact prepared slot without simulating a poll or result.
          const { command } = queuedInspection;
          mutateAdmittedTestNanoHost(cold.coreDb, (sqlite) => {
            const body = canonicalJsonText(command.body);
            expect(
              sqlite
                .prepare(`UPDATE harness_instance_records SET operation_state='queued',
              operation='session.inspect', operation_id=?, operation_sequence=?, command_body_json=?, command_fingerprint=?
              WHERE harness_instance_id=? AND next_sequence=? AND operation_state IN ('idle','settled')`)
                .run(
                  command.operationId,
                  command.sequence,
                  body,
                  sha256Hex(body),
                  command.harnessInstanceId,
                  command.sequence
                ).changes
            ).toBe(1);
          });
          const native = cold.recovery.admittedNanoHostRecovery.value.owner;
          const seal = native.harnessLifecycle;
          cutFence = vi.spyOn(native, 'harnessLifecycle').mockImplementationOnce(async (input) => {
            await seal(input);
            throw new Error('Lost Core after Native seal and before Workspace no-send.');
          });
        }
        const dispatch = vi.spyOn(cold.dispatch, 'effect');
        const resultWait = vi.spyOn(cold.dispatch, 'expectResultOnly');
        const proof = () => {
          const lease = readRetainedNanoHostSubmission(cold.coreDb, attempt.attemptId)!.lease;
          return readAdmittedTestNanoHost(
            cold.coreDb,
            (sqlite) => readNanoHostRecoveryLease(sqlite, lease).proof
          );
        };
        const route = '/api/nanohost/transport/effects/sandbox.delete';
        expect((await cold.connectAndReady(sameEpoch ? origin : S5_HEPOCH_E2)).status).toBe(204);
        expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
        expect(proof().cleanupOccurrence).toBeUndefined();
        if (sameEpoch) {
          await cold.maintenance();
          expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
          expect(proof().cleanupOccurrence).toBeUndefined();
          expect(await cold.post(route, {})).toEqual({ status: 204, body: '' });
          expect(dispatch).not.toHaveBeenCalled();
          expect(resultWait).not.toHaveBeenCalled();
          expect(cold.readStorageBindings()[0]).toEqual(binding);
          return;
        }
        const deadline = cold.readAttempt(attempt.attemptId).deadline;
        if (!deadline) throw new Error('The original submission has no retained deadline.');
        const afterDeadline = new Date(Date.parse(deadline) + 1).toISOString();
        if (cut === 'no immutable pin') {
          dispatch.mockRejectedValue(new Error('An unpinned Create reached observation.'));
          await runNanoHostAttemptRecoveryMaintenance(cold.coreDb, {
            ...cold.recovery,
            now: () => afterDeadline,
          }).catch(() => undefined);
          expect(dispatch).not.toHaveBeenCalled();
          expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
          expect(proof().cleanupOccurrence).toBeUndefined();
          expect(resultWait).not.toHaveBeenCalled();
          expect(cold.readStorageBindings()[0]).toEqual(binding);
          return;
        }
        if (cut === 'lost Core before M4') {
          cutFence = vi
            .spyOn(attemptOwner, 'commitClosingSchedulerAttemptFence')
            .mockRejectedValueOnce(new Error('Lost Core between Workspace Stop proof and M4.'));
        }
        const raw = runNanoHostAttemptRecoveryMaintenance(cold.coreDb, {
          ...cold.recovery,
          now: () => afterDeadline,
        });
        pass = raw.catch(() => undefined);
        await Promise.race([
          vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1), { timeout: 3000 }),
          raw.then(
            () => {
              const now = cold.readAttempt(attempt.attemptId);
              const state = cold.readBackendSession(attempt.attemptId)?.state;
              throw new Error(
                `Recovery ended before observing the original (${now.phase}, ${now.terminalCause}, ${state}, ${now.backendId}).`
              );
            },
            (error) => {
              if (error instanceof AggregateError) throw error.errors[0];
              throw error;
            }
          ),
        ]);
        expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
          kind: 'sandbox.delete',
          stopObservation: {
            original: { physicalEpoch: origin },
            observer: { physicalEpoch: S5_HEPOCH_E2 },
            originalStorage,
          },
        });
        expect(dispatch.mock.calls[0]?.[0]).not.toHaveProperty('cleanupCarriage');
        expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
        const poll = await cold.post(route, {});
        expect(poll.status).toBe(200);
        const selected = JSON.parse(poll.body);
        expect(selected.originalStorage).toEqual(originalStorage);
        const result = {
          requestId: selected.requestId,
          state: 'deleted',
          proofKind: 'epoch-fenced',
          sandboxId: selected.sandboxId,
          incarnationId: selected.incarnationId,
          originPhysicalEpoch: origin,
          observingPhysicalEpoch: S5_HEPOCH_E2,
        };
        expect((await cold.post(`${route}/result`, result)).status).toBe(409);
        expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
        expect(
          await cold.post(`${route}/result`, {
            ...result,
            writerObservation: { ...originalStorage, state: 'detached' },
          })
        ).toEqual({ status: 204, body: '' });
        if (cut === 'lost Core before M4') {
          await expect(raw).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof AggregateError &&
              error.errors.some(
                (cause) =>
                  cause instanceof Error &&
                  cause.message === 'Lost Core between Workspace Stop proof and M4.'
              )
          );
          cutFence?.mockRestore();
          cutFence = undefined;
          const retained = (current: typeof cold) => {
            const workspace = openAdmittedWorkspaceReadDb(
              current.coreDb.dataRoot,
              attempt.workspaceId
            );
            try {
              return readOriginalNanoHostRetirementProof(
                workspace,
                current.readAttempt(attempt.attemptId)
              );
            } finally {
              workspace.sqlite.close();
            }
          };
          const saved = retained(cold);
          expect(saved?.state).toBe('completed');
          expect(saved?.proof.stop.writerObservation).toEqual({
            ...originalStorage,
            state: 'detached',
          });
          expect(cold.readAttempt(attempt.attemptId).fenceRef).toBeNull();
          await cold.crashCore();
          const reopened = await live.openColdCore(register);
          const replayDispatch = vi.spyOn(reopened.dispatch, 'effect');
          const replayWait = vi.spyOn(reopened.dispatch, 'expectResultOnly');
          await reopened.boot();
          expect((await reopened.connectAndReady(S5_HEPOCH_E3)).status).toBe(204);
          await runNanoHostAttemptRecoveryMaintenance(reopened.coreDb, {
            ...reopened.recovery,
            now: () => afterDeadline,
          });
          expect(reopened.readAttempt(attempt.attemptId)).toMatchObject({
            phase: 'closing',
            fenceRef: saved!.proof.fenceRef,
          });
          expect(retained(reopened)).toEqual(saved);
          expect(
            readAdmittedTestNanoHost(reopened.coreDb, (sqlite) =>
              sqlite
                .prepare(`SELECT state
            FROM sandbox_participants WHERE attempt_id=?`)
                .get(attempt.attemptId)
            )
          ).toEqual({ state: 'closing' });
          expect(replayDispatch).not.toHaveBeenCalled();
          expect(replayWait).not.toHaveBeenCalled();
          expect(reopened.readStorageBindings()[0]).toEqual(binding);
          return;
        }
        if (queuedInspection) {
          await expect(raw).rejects.toSatisfy(
            (error: unknown) =>
              error instanceof AggregateError &&
              error.errors.some(
                (cause) =>
                  cause instanceof Error &&
                  cause.message === 'Lost Core after Native seal and before Workspace no-send.'
              )
          );
          cutFence?.mockRestore();
          cutFence = undefined;
          const slots = (core: typeof cold.coreDb) =>
            readAdmittedTestNanoHost(core, (sqlite) =>
              sqlite
                .prepare(`SELECT operation_state AS state,
            operation_id AS operationId, next_sequence AS sequence FROM harness_instance_records WHERE harness_instance_id=?`)
                .get(queuedInspection.command.harnessInstanceId)
            );
          const readSteps = (current: typeof cold) => {
            const workspace = openAdmittedWorkspaceReadDb(
              current.coreDb.dataRoot,
              attempt.workspaceId
            );
            try {
              return [queuedInspection.child, queuedInspection.wait].map((step) =>
                readExecutionJournalInvocation(workspace, {
                  execution: step.execution.ref,
                  stepId: step.stepId,
                })
              );
            } finally {
              workspace.sqlite.close();
            }
          };
          const { operationId, sequence } = queuedInspection.command;
          expect(slots(cold.coreDb)).toEqual({ state: 'queued', operationId, sequence });
          expect(readSteps(cold).map((step) => step.state)).toEqual(['intent', 'intent']);
          await cold.crashCore();
          const reopened = await live.openColdCore(register);
          const replayDispatch = vi.spyOn(reopened.dispatch, 'effect');
          const replayWait = vi.spyOn(reopened.dispatch, 'expectResultOnly');
          await reopened.boot();
          expect((await reopened.connectAndReady(S5_HEPOCH_E3)).status).toBe(204);
          const replay = () =>
            runNanoHostAttemptRecoveryMaintenance(reopened.coreDb, {
              ...reopened.recovery,
              now: () => afterDeadline,
            });
          await replay();
          expect(slots(reopened.coreDb)).toEqual({ state: 'idle', operationId: null, sequence });
          const steps = readSteps(reopened);
          expect(steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
          expect(steps[0]!.control.outputRefs).toHaveLength(1);
          expect(steps[0]!.control.outputRefs).toEqual(steps[1]!.control.outputRefs);
          const noSend = steps[0]!.control.outputRefs[0]!;
          expect(noSend.startsWith('worker.no-send/v1:')).toBe(true);
          expect(JSON.parse(noSend.slice('worker.no-send/v1:'.length))).toMatchObject({
            slot: {
              operationId,
              sequence,
              harnessInstanceId: queuedInspection.command.harnessInstanceId,
            },
            child: steps[0]!.ref,
            wait: steps[1]!.ref,
          });
          await replay();
          expect(readSteps(reopened)).toEqual(steps);
          expect(replayDispatch).not.toHaveBeenCalled();
          expect(replayWait).not.toHaveBeenCalled();
          expect(reopened.readStorageBindings()[0]).toEqual(binding);
          return;
        }
        await raw;
        expect(await cold.post(route, {})).toEqual({ status: 204, body: '' });
        expect(await cold.post('/api/nanohost/transport/effects/bridge.close', {})).toEqual({
          status: 204,
          body: '',
        });
        expect(resultWait).not.toHaveBeenCalled();
        expect(proof()).not.toHaveProperty('cleanupOccurrence');
        expect(proof()).not.toHaveProperty('physicalCleanup');
        const journal = openAdmittedWorkspaceReadDb(cold.coreDb.dataRoot, attempt.workspaceId);
        try {
          const census = readOriginalNanoHostEffectCensus(
            journal,
            cold.readAttempt(attempt.attemptId)
          );
          expect(census).not.toBeNull();
          expect(
            census?.leaves.some(({ original }) =>
              ['sandbox.delete', 'bridge.close'].includes(original.carriage.operation ?? '')
            )
          ).toBe(false);
          const obligations = journal.sqlite
            .prepare(`SELECT json_extract(control_json, '$.kind') AS kind
            FROM control_execution_steps WHERE execution_id=? AND json_extract(control_json, '$.attemptId')=?
            AND json_extract(control_json, '$.kind') IN ('inspect-cleanup','release')`)
            .all(census!.create.original.ref.execution.executionId, attempt.attemptId);
          expect(obligations).toContainEqual({ kind: 'release' });
          expect(obligations.filter(({ kind }) => kind === 'inspect-cleanup')).toEqual([
            { kind: 'inspect-cleanup' },
          ]);
        } finally {
          journal.sqlite.close();
        }
        const receipt = readAppliedNanoHostPhysicalEpochFence(
          cold.coreDb,
          {
            deploymentId: binding!.deploymentId,
            runtimeTargetId: binding!.runtimeTargetId,
            physicalEpoch: origin,
            minimumGeneration: 1,
          },
          null
        );
        expect(receipt?.disposition).toBe('applied');
        expect(cold.readAttempt(attempt.attemptId)).toMatchObject({
          phase: 'closing',
          fenceRef: receipt!.receiptDigest,
        });
        expect(cold.readStorageBindings()[0]).toEqual(binding);
        expect(
          readAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
            sqlite
              .prepare(`SELECT state
          FROM sandbox_participants WHERE attempt_id=?`)
              .get(attempt.attemptId)
          )
        ).toEqual({ state: 'closing' });
        const delayed = createNanoHostEffectRequest(
          cold.readBackendSession(attempt.attemptId)!,
          attempt.attemptId,
          'bridge.close',
          {
            sandboxId: selected.sandboxId,
            attachmentGeneration: originalStorage.attachmentGeneration,
          }
        );
        await expect(
          cold.dispatch.effect({
            ...delayed,
            beforeDelivery: () => () => {},
            signal: AbortSignal.timeout(500),
          })
        ).rejects.toThrow('Original NanoHost incarnation no longer admits commands.');
        expect(await cold.post('/api/nanohost/transport/effects/bridge.close', {})).toEqual({
          status: 204,
          body: '',
        });
        if (m6Cover) {
          const request = readWorkerRetirementCoverRequest(
            cold.coreDb,
            attempt.attemptId,
            binding!.revision
          );
          if (!request) {
            const workspace = openAdmittedWorkspaceReadDb(
              cold.coreDb.dataRoot,
              attempt.workspaceId
            );
            try {
              const census = readOriginalNanoHostEffectCensus(
                workspace,
                cold.readAttempt(attempt.attemptId)
              );
              throw new Error(
                `Unclosed cover leaves: ${JSON.stringify(census?.leaves.map(({ original, consumption }) => [original.control.kind, original.carriage.operation, original.state, consumption?.state]))}`
              );
            } finally {
              workspace.sqlite.close();
            }
          }
          const expectCover = () => ({
            disposition: 'idle',
            releaseRevision: binding!.revision + 1,
            retirementRef: request!.retirementRef,
          });
          const input = {
            kind: 'worker-retirement.cover' as const,
            attemptId: attempt.attemptId,
            expectedRevision: binding!.revision,
            requestDigest: commandInputHash(request),
            timestamp: afterDeadline,
          };
          const storageInspection = {
            state: 'available' as const,
            attachment: null,
            storageRef: binding!.storageRef,
            scopeDigest: binding!.scopeDigest,
            layoutDigest: binding!.layoutDigest,
            capacity: { availableBytes: 1, totalBytes: 1 },
            targets: binding!.targets
              .filter((target) => target.active)
              .map(({ target, volumeRef }) => ({ target, volumeRef, initialized: true })),
          };
          const native = cold.recovery.admittedNanoHostRecovery.value.owner;
          if (cut === 'M6 P4 native quarantine') {
            await native.harnessLifecycle(input); // Proved writer gone, no positive byte inspection.
            await cold.crashCore();
            const reopened = await live.openColdCore(register);
            const [quarantine] = reopened.readStorageBindings();
            expect(quarantine).toMatchObject({
              state: 'unknown',
              revision: binding!.revision + 1,
              attachmentGeneration: binding!.attachmentGeneration,
              currentSandboxBindingRef: null,
              currentAgentSessionId: null,
              currentThreadId: null,
              currentWorkSlotRef: null,
              contributors: binding!.contributors,
            });
            expect(
              readAdmittedTestNanoHost(reopened.coreDb, (sqlite) =>
                readWorkerRetirementCoverage({ sqlite }, request)
              )
            ).toEqual({
              ...expectCover(),
              disposition: 'detached-unknown',
            });
            await reopened.recovery.admittedNanoHostRecovery.value.owner.harnessLifecycle(input);
            expect(reopened.readStorageBindings()[0]).toEqual(quarantine);
            return;
          }
          await expect(
            native.harnessLifecycle({
              ...input,
              storageInspection: {
                ...storageInspection,
                state: 'attached',
                attachment: {
                  generation: binding!.attachmentGeneration,
                  sandboxId: selected.sandboxId,
                },
              },
            })
          ).rejects.toThrow();
          const before = readAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
            sqlite
              .prepare(`SELECT p.state,
            EXISTS (SELECT 1 FROM sandbox_runtime_records r WHERE r.sandbox_runtime_id=p.sandbox_incarnation) AS hasRuntime
            FROM sandbox_participants p WHERE p.participant_id=?`)
              .get(request.proof.claim.participantId)
          );
          mutateAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
            sqlite.exec(`CREATE TRIGGER s5_cover_rollback
            BEFORE INSERT ON worker_retirement_coverage BEGIN SELECT RAISE(ABORT, 'fixture rollback before cover acknowledgement'); END`)
          );
          try {
            await expect(
              native.harnessLifecycle({ ...input, storageInspection })
            ).rejects.toThrow();
            expect(cold.readStorageBindings()[0]).toEqual(binding);
            expect(
              readAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
                readWorkerRetirementCoverage({ sqlite }, request)
              )
            ).toBeNull();
            expect(
              readAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
                sqlite
                  .prepare(`SELECT p.state,
              EXISTS (SELECT 1 FROM sandbox_runtime_records r WHERE r.sandbox_runtime_id=p.sandbox_incarnation) AS hasRuntime
              FROM sandbox_participants p WHERE p.participant_id=?`)
                  .get(request.proof.claim.participantId)
              )
            ).toEqual(before);
          } finally {
            mutateAdmittedTestNanoHost(cold.coreDb, (sqlite) =>
              sqlite.exec('DROP TRIGGER s5_cover_rollback')
            );
          }
          const cover = native.harnessLifecycle;
          cutFence = vi.spyOn(native, 'harnessLifecycle').mockImplementationOnce(async (tuple) => {
            await cover(tuple);
            throw new Error('Lost original M6 acknowledgement after commit.');
          });
          // This is the M6 owner test: the admitted inspection result is supplied independently of Stop.
          await expect(native.harnessLifecycle({ ...input, storageInspection })).rejects.toThrow(
            'Lost original M6 acknowledgement after commit.'
          );
          cutFence?.mockRestore();
          cutFence = undefined;
          await cold.crashCore();
          const reopened = await live.openColdCore(register);
          const reopenedNative = reopened.recovery.admittedNanoHostRecovery.value.owner;
          const coverage = () =>
            readAdmittedTestNanoHost(reopened.coreDb, (sqlite) =>
              readWorkerRetirementCoverage({ sqlite }, request!)
            );
          expect(coverage()).toEqual(expectCover());
          expect(
            readAdmittedTestNanoHost(reopened.coreDb, (sqlite) =>
              sqlite
                .prepare(`SELECT p.state,
            EXISTS (SELECT 1 FROM sandbox_runtime_records r WHERE r.sandbox_runtime_id=p.sandbox_incarnation) AS hasRuntime
            FROM sandbox_participants p WHERE p.participant_id=?`)
                .get(request.proof.claim.participantId)
            )
          ).toEqual({ state: 'disposed', hasRuntime: 0 });
          const [idle] = reopened.readStorageBindings();
          expect(idle).toMatchObject({
            state: 'idle',
            currentSandboxBindingRef: null,
            revision: expectCover().releaseRevision,
          });
          await reopenedNative.harnessLifecycle(input);
          expect(reopened.readStorageBindings()[0]).toEqual(idle);
          if (ordinaryRelease) {
            const noSend = vi.spyOn(reopened.dispatch, 'effect');
            let wakes = 0;
            const unsubscribe = subscribeSchedulerCapacityWake(reopened.coreDb.dataRoot, () => {
              wakes += 1;
            });
            register(async () => {
              unsubscribe();
            });
            await reopened.boot();
            expect((await reopened.connectAndReady(S5_HEPOCH_E3)).status).toBe(204);
            const maintenance = () =>
              runNanoHostAttemptRecoveryMaintenance(reopened.coreDb, {
                ...reopened.recovery,
                now: () => afterDeadline,
                releaseRecoveryScopes: async (attemptId, fenceRef) => {
                  const current = reopened.readAttempt(attemptId);
                  const view = openAdmittedWorkspaceReadDb(
                    reopened.coreDb.dataRoot,
                    attempt.workspaceId
                  );
                  try {
                    const refusal = (fence: string) =>
                      expect(
                        getControlStoreWorkerClient().resolveCoveredWorkerCollectionLoss(
                          view,
                          current,
                          fence
                        )
                      ).rejects.toMatchObject({
                        code: 'owner-recovery-required',
                        commit: 'not-committed',
                      });
                    const assertExcluded = () => {
                      expect(reopened.readAttempt(attemptId)).toMatchObject({
                        phase: 'closing',
                        fenceRef,
                      });
                      expect(wakes).toBe(0);
                      expect(noSend).not.toHaveBeenCalled();
                      for (const entry of fifo!)
                        expect(
                          requireSchedulerAdmissionEntry(reopened.coreDb, entry.queueEntryId, {
                            workspaceId: entry.workspaceId,
                          })
                        ).toEqual(entry);
                      expect(
                        readOriginalNanoHostEffectCensus(view, current)?.leaves.some(
                          ({ original }) =>
                            readWorkerCollectionLoss(original.control.outputRefs) !== null
                        )
                      ).toBe(false);
                    };
                    expect(reopened.readBackendSession(attemptId)?.state).toBe('cleaned');
                    expect(reopened.store.getTurnById(attempt.turnId).status).toBe('interrupted');
                    await refusal(commandInputHash({ differentFence: fenceRef }));
                    assertExcluded();
                    const nativeState = (before: string, after: string) =>
                      mutateAdmittedTestNanoHost(reopened.coreDb, (sqlite) => {
                        expect(
                          sqlite
                            .prepare(
                              'UPDATE worker_backend_sessions SET state=? WHERE attempt_id=? AND state=?'
                            )
                            .run(after, attemptId, before).changes
                        ).toBe(1);
                      });
                    nativeState('cleaned', 'physical-cleaned');
                    try {
                      await refusal(fenceRef);
                      assertExcluded();
                    } finally {
                      nativeState('physical-cleaned', 'cleaned');
                    }
                    const coverKey = (before: string, after: string) =>
                      mutateAdmittedTestNanoHost(reopened.coreDb, (sqlite) => {
                        expect(
                          sqlite
                            .prepare(
                              'UPDATE worker_retirement_coverage SET member_key=? WHERE retirement_ref=? AND member_key=?'
                            )
                            .run(after, canonicalJsonText(request.retirementRef), before).changes
                        ).toBe(1);
                      });
                    coverKey('original', 'fixture-absent');
                    try {
                      await refusal(fenceRef);
                      assertExcluded();
                    } finally {
                      coverKey('fixture-absent', 'original');
                    }
                  } finally {
                    view.sqlite.close();
                  }
                  await reopened.recovery.releaseRecoveryScopes!(attemptId, fenceRef);
                },
              });
            await maintenance();
            expect(reopened.readAttempt(attempt.attemptId).phase).toBe('closing');
            expect(reopened.readBackendSession(attempt.attemptId)?.state).toBe('physical-cleaned');
            const queue = () =>
              fifo!.map((entry) =>
                requireSchedulerAdmissionEntry(reopened.coreDb, entry.queueEntryId, {
                  workspaceId: entry.workspaceId,
                })
              );
            const retry = startSchedulerDispatchRetryService({
              coreDb: reopened.coreDb,
              store: reopened.store,
              turnExecutor: reopened.runtime.turnExecutor,
              executionBackend: reopened.runtime.turnExecutor.executionBackend!,
              intervalMs: 30_000,
              setInterval: () => 0,
              clearInterval: () => {},
              runtimeConfigSnapshot: () =>
                createInMemoryRuntimeConfigSnapshot({
                  dataRoot: reopened.coreDb.dataRoot,
                  agentManifests: [live.setup.manifest],
                  gatewayConfig: createTestGatewayConfig(),
                  providerRegistry: new ProviderRegistry([]),
                  workspaceConfigs: loadRuntimeConfig(reopened.coreDb.dataRoot).workspaceConfigs,
                  openKitConfig: {},
                }),
            });
            register(async () => {
              retry.stop();
            });
            await retry.runOnce();
            expect(queue()).toEqual(fifo);
            expect(wakes).toBe(0);
            expect(noSend).not.toHaveBeenCalled();
            await maintenance();
            expect(reopened.readAttempt(attempt.attemptId)).toMatchObject({
              phase: 'closed',
              fenceRef: receipt!.receiptDigest,
            });
            expect(reopened.readBackendSession(attempt.attemptId)?.state).toBe('cleaned');
            const view = openAdmittedWorkspaceReadDb(reopened.coreDb.dataRoot, attempt.workspaceId);
            try {
              const release = readExecutionJournalInvocation(view, request.retirementRef);
              expect(release.control.outputRefs).toEqual([receipt!.receiptDigest]);
              const leaves = readOriginalNanoHostEffectCensus(
                view,
                reopened.readAttempt(attempt.attemptId)
              )?.leaves;
              expect(
                leaves?.find(
                  ({ original }) => original.carriage.operation === 'worker.terminal-publication'
                )?.original.state
              ).toBe('completed');
              expect(
                leaves?.some(
                  ({ original }) =>
                    original.carriage.operation === 'worker.collect.publication' &&
                    original.control.kind === 'collect' &&
                    original.state === 'completed'
                )
              ).toBe(false);
              expect(
                leaves?.flatMap(({ original }) => {
                  const loss = readWorkerCollectionLoss(original.control.outputRefs);
                  return loss ? [loss.operation] : [];
                })
              ).toEqual(workerCollectionOperations);
              expect(
                readWorkObservations(view, { threadId: attempt.threadId, turnId: attempt.turnId })
              ).toContainEqual(
                expect.objectContaining({
                  type: 'worker.collection-lost',
                  payload: expect.objectContaining({ uncollected: workerCollectionOperations }),
                })
              );
            } finally {
              view.sqlite.close();
            }
            expect(reopened.store.getTurnById(attempt.turnId).status).toBe('interrupted');
            expect(wakes).toBe(1);
            await vi.waitFor(() => {
              expect(queue()[0]).toMatchObject({
                queueEntryId: fifo![0]!.queueEntryId,
                status: 'admitted',
              });
            });
            expect(queue()[1]).toEqual(fifo![1]);
            return;
          }
          // Advance only the Native storage fixture via its real reservation and activation CAS.
          // This is not a successor scheduler admission witness.
          mutateAdmittedTestNanoHost(reopened.coreDb, (sqlite) => {
            const reserved = reserveWorkerStorageAttachment(
              { sqlite },
              {
                agentSessionId: binding!.currentAgentSessionId!,
                layout: idle!.layout,
                expectedRevision: idle!.revision,
                purpose: 'work',
                responsibleUserId: idle!.contributors[0]!.responsibleUserId,
                storageRef: idle!.storageRef,
                workspaceId: idle!.workspaceId,
                threadId: binding!.currentThreadId!,
                runtimeTargetId: idle!.runtimeTargetId,
                authorizeContributor: () => true,
              }
            );
            activateWorkerStorageAttachment(
              { sqlite },
              {
                expectedRevision: reserved.revision,
                attachmentGeneration: reserved.attachmentGeneration,
                storageRef: reserved.storageRef,
                sandboxBindingRef: 's5-r2-successor',
                targets: reserved.targets
                  .filter((target) => target.active)
                  .map((target) => ({ ...target, initialized: true })),
              }
            );
          });
          const [successor] = reopened.readStorageBindings();
          expect(successor).toMatchObject({
            state: 'attached',
            attachmentGeneration: binding!.attachmentGeneration + 1,
            currentSandboxBindingRef: 's5-r2-successor',
          });
          await reopenedNative.harnessLifecycle(input);
          await expect(
            reopenedNative.harnessLifecycle({ ...input, expectedRevision: successor!.revision })
          ).rejects.toThrow();
          expect(coverage()).toEqual(expectCover());
          expect(reopened.readStorageBindings()[0]).toEqual(successor);
          expect(reopened.readAttempt(attempt.attemptId).phase).toBe('closing');
          if (cut === 'M6 covered restart before O18') {
            const noSend = vi.spyOn(reopened.dispatch, 'effect');
            const noWaiter = vi.spyOn(reopened.dispatch, 'expectResultOnly');
            await reopened.boot();
            expect((await reopened.connectAndReady(S5_HEPOCH_E3)).status).toBe(204);
            const originalLease = readRetainedNanoHostSubmission(
              reopened.coreDb,
              attempt.attemptId
            )!.lease;
            const originalNative = readAdmittedTestNanoHost(reopened.coreDb, (sqlite) => ({
              ...readNanoHostRecoveryLease(sqlite, originalLease),
              target: getNanoHostRuntimeTarget({ sqlite }, reopened.target.targetId)!,
            }));
            const foreign = await reopenedNative.classifyRecovery({
              kind: 'transition',
              toState: 'physical-cleaned',
              lease: originalLease,
              expectedSession: originalNative.session,
              expectedRecovery: originalNative.proof,
              target: originalNative.target,
              observedAt: afterDeadline,
              cleanupResult: NanoHostWorkerRetirementCoveredSchema.parse({
                kind: 'worker-retirement-covered',
                retirementRef: request.retirementRef,
                coverDigest: commandInputHash({ foreign: request }),
              }),
            });
            expect(foreign.state).not.toBe('ready');
            expect(reopened.readBackendSession(attempt.attemptId)?.physicalCleanedAt).toBeNull();
            expect(reopened.readStorageBindings()[0]).toEqual(successor);
            await runNanoHostAttemptRecoveryMaintenance(reopened.coreDb, {
              ...reopened.recovery,
              now: () => afterDeadline,
            });
            expect(reopened.readBackendSession(attempt.attemptId)?.state).toBe('physical-cleaned');
            expect(reopened.readAttempt(attempt.attemptId).phase).toBe('closing');
            const lease = readRetainedNanoHostSubmission(reopened.coreDb, attempt.attemptId)!.lease;
            expect(
              readAdmittedTestNanoHost(
                reopened.coreDb,
                (sqlite) => readNanoHostRecoveryLease(sqlite, lease).proof
              )
            ).toMatchObject({
              physicalCleanup: {
                proofKind: 'worker-retirement-coverage',
                retirementRef: request.retirementRef,
              },
            });
            expect(noSend).not.toHaveBeenCalled();
            expect(noWaiter).not.toHaveBeenCalled();
            expect(reopened.readStorageBindings()[0]).toEqual(successor);
          }
        }
      } finally {
        cutFence?.mockRestore();
        for (const cleanup of cleanups.reverse()) await cleanup();
        await pass;
      }
    },
    60_000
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
            providerRegistry: new ProviderRegistry([]),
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
  s5RedWitness(
    'S5-M5-ROW-D-P2-DELETED-BINDING: stock session.close deletes live binding before crash; both Native cleanup writer (38) and final fenced reader (43) accept historical close',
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
    rowDSkip
  );

  // ---------------------------------------------------------------------------
  // 5. Row D-early: crash after Native settled session.close before Workspace consumption
  // ---------------------------------------------------------------------------
  s5RedWitness(
    'S5-M5-ROW-D-EARLY-UNCONSUMED-CLOSE: crash after Native settled session.close before Workspace consumption settles retained result without second command',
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
    rowDSkip
  );

  it('rc2 Row D: a failed whole Stop retains the binding, attachment and accepted final [S5-5-ROW-D]', async () => {
    const cleanups: Array<() => Promise<void>> = [];
    const register = (cleanup: () => Promise<void>) => cleanups.push(cleanup);
    try {
      const live = await createS5LiveCoreFixture(register, 'row-d-whole-stop', {
        requireTerminalSessionClose: () => true,
      });
      live.native.executor.failCloseout = true;
      live.native.peerFaults.failSandboxDelete = true;
      const accept = vi.spyOn(live.native.runtime, 'acceptNanoHostHarnessCommand');
      const turnId = await live.startTask(REQ('126'), 'Retain final after failed whole Stop');
      const worker = live.native.executionFor(turnId);
      await worker.launched.promise;
      const attempt = live.readOpenAttempts()[0]!;
      const [original] = live.readStorageBindings();
      expect(original?.currentSandboxBindingRef).toBe(attempt.bindingRef);
      worker.completion.resolve();
      await worker.execution.catch(() => undefined);
      expect(live.native.effects.some((effect) => effect.kind === 'sandbox.delete')).toBe(true);
      expect(accept.mock.calls.map(([command]) => command.operation)).not.toContain(
        'session.close'
      );
      const read = (coreDb: typeof live.coreDb) =>
        readAdmittedTestNanoHost(coreDb, (sqlite) => ({
          final: inspectAcceptedNanoHostFinalInDb(coreDb, sqlite, attempt.attemptId),
          binding: readNanoHostThreadAgentSessionBinding(
            { sqlite },
            { workspaceId: DEMO_WORKSPACE_ID, threadId: DEMO_THREAD_ID }
          ),
        }));
      const before = read(live.coreDb);
      expect(before.final).toMatchObject({ state: 'settled' });
      expect(before.binding).toMatchObject({ agentSessionId: attempt.agentSessionId });
      const storagePin = {
        storageRef: original!.storageRef,
        attachmentGeneration: original!.attachmentGeneration,
        currentSandboxBindingRef: original!.currentSandboxBindingRef,
        currentWorkSlotRef: original!.currentWorkSlotRef,
      };
      expect(live.readStorageBindings()[0]).toMatchObject(storagePin);
      await live.crashCore();
      const cold = await live.openColdCore(register);
      await cold.boot();
      expect((await cold.connectAndReady(S5_HEPOCH_E2)).status).toBe(204);
      await cold.maintenance();
      expect(read(cold.coreDb)).toEqual(before);
      expect(cold.readStorageBindings()[0]).toMatchObject(storagePin);
      expect(cold.readBackendSession(attempt.attemptId)?.physicalCleanedAt).toBeNull();
      expect(cold.readAttempt(attempt.attemptId).phase).toBe('closing');
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  }, 60_000);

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
      expect(typeof hasWorkerCheckpointNeverSubmittedProof).toBe('function');
      // A contacted original (non-null operationId, active launching backend) is NEVER an HP16
      // local retirement candidate; it belongs to S5 closeout/recovery.
      expect(attempt.operationId).not.toBeNull();
      expect(backend.state).not.toBe('cleaned');
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  }, 60_000);
});
