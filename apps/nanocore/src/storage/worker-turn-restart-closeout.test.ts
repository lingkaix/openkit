// Contract: docs/core/runtime-model.md and docs/core/storage.md: post-restart
// resumeAcceptedFinalStatus completes closeout across all terminal statuses, redacts echoed
// route hashes in items and stored control_product_entries bodies, holds on artifact or
// terminal faults with zero completed worker-terminal-release steps, and replays idempotently.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { workspaceIdForOwner } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as attempts from '../runtime/execution-attempt-records.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import { WorkerGovernanceTurnExecutor } from '../runtime/worker-governance-turn-executor.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { readRetainedBodyBytes } from '../test-support/retained-body-observation.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  recordExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from './nanohost-worker-binding.js';
import { nativeProductScope } from './workspace-file-records.js';

describe('worker post-restart closeout resumption', () => {
  it.each([
    {
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
      routeHashEcho: true,
    },
    {
      artifactRecoveryRequired: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      artifactCollectionInvalid: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      turnStatus: 'completed',
    },
    {
      artifactCollectionInvalid: true,
      finalStatus: 'completed',
      stopReason: 'completed',
      terminalProjectionFailure: 'turn',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'blocked',
      stopReason: 'length',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'blocked',
      stopReason: 'budget_exhausted',
      turnStatus: 'completed',
    },
    {
      finalStatus: 'cancelled',
      stopReason: 'aborted',
      turnStatus: 'interrupted',
    },
    {
      finalStatus: 'interrupted',
      stopReason: 'aborted',
      turnStatus: 'interrupted',
    },
    {
      finalStatus: 'failed',
      stopReason: 'error',
      turnStatus: 'failed',
    },
    {
      finalStatus: 'degraded',
      stopReason: 'error',
      turnStatus: 'failed',
    },
    {
      finalStatus: 'lost',
      stopReason: 'error',
      turnStatus: 'failed',
    },
  ] as const)(
    'resumes the normal closeout path after restart for $finalStatus/$stopReason',
    async (testCase) => {
      const { finalStatus, stopReason, turnStatus } = testCase;
      const requestId = '00000000-0000-4000-8000-000000000254';
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-completion-gate-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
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
        'Wait for durable worker completion'
      );
      const launchId = testEntityId('launch', 'as_completion_gate_1');
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const sandboxBindingRef = 'lease-binding:completion-gate';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId,
        requestId,
        sandboxBindingRef,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const backend = new FakeWorkerGovernanceBackend();
      backend.artifactRecoveryRequired = 'artifactRecoveryRequired' in testCase;
      backend.artifactCollectionInvalid = 'artifactCollectionInvalid' in testCase;
      if ('routeHashEcho' in testCase) {
        backend.assistantText = `Echo ${[17, 34, 51].map((byte) => Buffer.alloc(32, byte).toString('base64url')).join(' ')}.`;
      }
      const completion = new Promise<void>(() => {});
      let reportWaiterStarted!: () => void;
      const waiterStarted = new Promise<void>((resolve) => {
        reportWaiterStarted = resolve;
      });
      let awaitedEnvironmentPackage: AgentEnvironmentPackage | null = null;
      let awaitedLeaseId: string | null = null;
      const awaitWorkerCompletion = vi.fn(
        async (environmentPackage: AgentEnvironmentPackage, leaseId: string) => {
          awaitedEnvironmentPackage = environmentPackage;
          awaitedLeaseId = leaseId;
          reportWaiterStarted();
          await completion;
        }
      );
      const executor = await createAdmittedModeledWorkerExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        awaitWorkerCompletion,
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:03.000Z',
      });
      const execution = executor.startTurn(store, turn.id, 'Wait for durable worker completion', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      });

      const firstBoundary = await Promise.race([
        waiterStarted.then(() => 'waiter-started' as const),
        execution.then(() => 'execution-finished' as const),
      ]);

      expect(firstBoundary).toBe('waiter-started');
      expect(awaitWorkerCompletion).toHaveBeenCalledTimes(1);
      expect(awaitedEnvironmentPackage).toMatchObject({ snapshotId: packageSnapshotId });
      expect(awaitedLeaseId).toBe(testEntityId('attempt', `lease_${turn.id}`));
      expect(backend.calls).toEqual(['materialize', 'submit']);
      const session = await readAdmittedBackendSession(
        coreDb,
        testEntityId('attempt', `lease_${turn.id}`)
      );
      if (!awaitedEnvironmentPackage || !session) {
        throw new Error('Restart fixture did not reach the durable launch boundary.');
      }
      const original = readRetainedNanoHostSubmission(coreDb, session.attemptId);
      const admittedOwner = currentAdmittedTestNanoHostOwner(coreDb);
      if (!original || !admittedOwner) throw new Error('Restart fixture has no original grant.');
      const lineage = nanoHostWorkerLineage(original);
      const acceptedAt = '2026-07-15T00:00:04.000Z';
      const terminalData = {
        status: finalStatus,
        stopReason,
        ...(finalStatus === 'failed'
          ? {
              diagnostics: {
                failureCause: 'DeepSeek model returned a completed response with no content.',
              },
            }
          : {}),
      };
      await admittedOwner.workerControlFinalStatus({
        lineage,
        sandboxBindingRef,
        tokenHash: 'a'.repeat(64),
        payload: { sequence: 1, terminalData, acceptedAt, eventAcceptedAt: acceptedAt },
      });
      const readback = (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [
          session.attemptId,
          null,
        ])
      ).readback;
      if (readback?.state !== 'settled') throw new Error('Restart fixture has no committed final.');
      const finalEvent = JSON.stringify(
        buildWorkerCanonicalTerminalEventRecord({ lineage, sequence: 1, data: terminalData })
      );
      const collectTranscript = backend.collectTranscript.bind(backend);
      vi.spyOn(backend, 'collectTranscript').mockImplementation(async (...args) => {
        const transcript = await collectTranscript(...args);
        return {
          ...transcript,
          eventsJsonl: [transcript.eventsJsonl?.trimEnd(), finalEvent, '']
            .filter((line) => line !== undefined)
            .join('\n'),
        };
      });
      const reopensStore = finalStatus === 'failed' || 'routeHashEcho' in testCase;
      const reopenedCoreDb = reopensStore ? openCoreDb(dataRoot) : coreDb;
      const reopenedStore = reopensStore ? await createDemoStore({ dataRoot }) : store;
      const restartedOwner = currentAdmittedTestNanoHostOwner(reopenedCoreDb);
      if (!restartedOwner) throw new Error('Restart fixture has no admitted NanoHost owner.');
      const { releaseTerminalScopes: _scopeRelease, ...restartJoins } =
        testWorkerExecutorNanoHostJoins({ value: { owner: restartedOwner } });
      const restartedExecutor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(reopenedCoreDb.dataRoot, () => 0n),
        backend,
        coreDb: reopenedCoreDb,
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:04.000Z',
        ...restartJoins,
      });

      if ('artifactRecoveryRequired' in testCase || 'artifactCollectionInvalid' in testCase) {
        const cleanupSession = vi.spyOn(backend, 'cleanupSession');
        const terminalEvents = () =>
          store.getTurnEvents(turn.id).filter((event) => event.event === 'turn.completed');
        const readSession = async () => {
          const retained = await readAdmittedBackendSession(coreDb, session.attemptId);
          if (!retained) throw new Error('Restart recovery lost the original backend session.');
          return retained;
        };
        const executionRef = readback.grant.execution;
        const readExclusions = () =>
          coreDb.sqlite
            .prepare('SELECT exclusion_refs_json FROM control_executions WHERE id = ?')
            .pluck()
            .get(executionRef.executionId);
        const releaseReceipts = async () =>
          (
            await createExecutionStepJournalReader(coreDb, executionRef.owner).readEndedSteps(
              executionRef
            )
          ).filter(
            (step) => step.ref.stepId === 'worker-terminal-release' && step.state === 'completed'
          ).length;
        const exclusions = readExclusions();
        expect(exclusions).toEqual(expect.any(String));
        expect(JSON.parse(String(exclusions)).length).toBeGreaterThan(0);
        const expectHeld = async () => {
          expect(
            (
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [
                session.attemptId,
                null,
              ])
            ).readback
          ).toEqual(readback);
          expect(store.getTurnById(turn.id)).toMatchObject({ status: 'running' });
          expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, session.attemptId)
          ).toMatchObject({
            phase: 'closing',
            fenceRef: null,
          });
          expect(readExclusions()).toEqual(exclusions);
          expect(terminalEvents()).toHaveLength(0);
          expect(await releaseReceipts()).toBe(0);
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);
        };
        const resume = async () => {
          const recovery = restartedExecutor.resumeAcceptedFinalStatus(
            store,
            awaitedEnvironmentPackage,
            await readSession(),
            readback
          );
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(true);
          return recovery;
        };

        const missing = 'artifactRecoveryRequired' in testCase;
        await expect(resume()).rejects.toThrow(
          missing
            ? 'Restored Worker Artifact collection requires recovery.'
            : 'Invalid Worker Artifact collection.'
        );
        await expectHeld();
        expect(cleanupSession).not.toHaveBeenCalled();

        backend.artifactRecoveryRequired = false;
        backend.artifactCollectionInvalid = false;
        if ('terminalProjectionFailure' in testCase) {
          const fault = new Error('injected restart Turn persistence failure');
          const writer = vi
            .spyOn(getControlStoreWorkerClient(), 'terminal')
            .mockRejectedValueOnce(fault);
          try {
            await expect(resume()).rejects.toThrow(fault.message);
            expect(writer).toHaveBeenCalledOnce();
            expect(writer.mock.calls[0]?.[1]).toMatchObject({
              turn: { record: { id: turn.id, status: 'completed' } },
              products: expect.not.arrayContaining([expect.objectContaining({ kind: 'launch' })]),
            });
            await expectHeld();
          } finally {
            writer.mockRestore();
          }
        }

        const expectCompleted = async () => {
          expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
          expect(store.getTurnLineage(turn)?.launchId).toBe(launchId);
          expect(await readSession()).toMatchObject({ state: 'cleaned' });
          expect(terminalEvents()).toEqual([
            expect.objectContaining({
              data: expect.objectContaining({ type: 'turn-completed', stopReason: 'completed' }),
            }),
          ]);
          expect(cleanupSession).toHaveBeenCalledOnce();
          expect(cleanupSession).toHaveBeenCalledWith(expect.any(Object));
          expect(backend.calls.filter((call) => call === 'submit')).toHaveLength(1);
          expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);
        };
        await expect(resume()).resolves.toBe(turnStatus);
        await expectCompleted();
        await expect(resume()).resolves.toBe(turnStatus);
        await expectCompleted();
        return;
      }

      const recovery = restartedExecutor.resumeAcceptedFinalStatus(
        reopenedStore,
        awaitedEnvironmentPackage,
        session,
        readback
      );
      expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(true);
      await expect(recovery).resolves.toBe(turnStatus);
      expect(restartedExecutor.isTurnExecutionActive(turn.id)).toBe(false);

      expect(backend.calls).toEqual([
        'materialize',
        'submit',
        'collectEvidence',
        'collectTranscript',
        'collectWorkspaceChanges',
        'cleanupSession',
      ]);
      if (reopenedCoreDb !== coreDb) reopenedCoreDb.sqlite.close();
      const durableStore = reopensStore ? await createDemoStore({ dataRoot }) : store;
      if ('routeHashEcho' in testCase) {
        expect(
          durableStore.listThreadItems(workspaceIdForOwner(turn.owner), turn.threadId)
        ).toContainEqual(
          expect.objectContaining({
            type: 'assistant-message',
            text: 'Echo [redacted] [redacted] [redacted].',
          })
        );
        const historyDb = openTestWorkspaceDb(coreDb);
        const scope = nativeProductScope(dataRoot, turn.owner);
        const history = (
          historyDb.sqlite
            .prepare(
              "SELECT content_json FROM control_product_entries WHERE kind='item' AND turn_id=? ORDER BY sequence"
            )
            .all(turn.id) as { content_json: string }[]
        )
          .map((row) =>
            readRetainedBodyBytes(scope.contentMount.root, JSON.parse(row.content_json)).toString(
              'utf8'
            )
          )
          .join('\n');
        historyDb.sqlite.close();
        for (const byte of [17, 34, 51]) {
          expect(history).not.toContain(Buffer.alloc(32, byte).toString('base64url'));
        }
      }
      expect(durableStore.getTurnLineage(turn)?.launchId).toBe(launchId);
      expect(durableStore.getTurnById(turn.id)).toMatchObject({ status: turnStatus });
      if (finalStatus === 'failed') {
        expect(durableStore.getTurnById(turn.id).error).toEqual({
          code: 'worker_governance_turn_failed',
          message: 'DeepSeek model returned a completed response with no content.',
        });
        for (const canary of [
          ['sk', 'reviewerSyntheticToken123'].join('-'),
          '/private/customer/project/payroll.txt',
          'CONFIDENTIAL_PROMPT_CANARY',
        ]) {
          expect(durableStore.getTurnById(turn.id).error?.message).not.toContain(canary);
        }
      }
      if (stopReason === 'aborted') {
        expect(durableStore.getTurnById(turn.id).status).toBe('interrupted');
        expect(durableStore.getTurnLineage(turn)?.launchId).toBe(launchId);
      }
      expect(
        durableStore.getTurnEvents(turn.id).find((event) => event.event === 'turn.completed')
      ).toMatchObject({ data: { stopReason } });
      expect(
        await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
      ).toMatchObject({ state: 'cleaned' });
    }
  );
});
