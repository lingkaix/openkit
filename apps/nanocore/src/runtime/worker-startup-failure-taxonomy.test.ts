// Contract: docs/core/sandbox.md and docs/core/fault-tolerance.md: NanoHost session.open startup
// refusals surface exact adapter, baseline, and Git fetch failure taxonomy and structured
// explanations without fabricating completion.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedSandboxRuntimeRecords,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  dispatchNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from '../test-support/nanohost-harness.js';
import { retainPreparedTestNanoHostSubmission } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  acceptSchedulerExecutionObservation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { commandInputHash } from './idempotent-command.js';
import * as harnessRecords from './nanohost-harness.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-binding-records.js';

describe('worker startup failure taxonomy on session.open refusal', () => {
  it.each([
    'deepseek_unqualified',
    'opencode_suspended',
    'retained_baseline_unavailable',
    'retained_baseline_conflict',
    'git_fetch_commit_unavailable',
    'git_fetch_tls_failed',
    'git_fetch_transport_failed',
    'git_fetch_http_refused',
  ] as const)(
    'reattaches selected storage or surfaces startup failure: %s',
    async (startupRefused) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-startup-failure-'));
      const coreDb = createTestCoreDb(dataRoot);
      const userId = ensureLocalUser(coreDb);
      const workspaceId = 'ws_00000000-0000-7395-a40f-79180b090159';
      const threadId = 'th_00000000-0000-7915-a6f9-62c39f405597';
      const turnId = testEntityId('tu', 'turn_idle_eviction_a');
      const launchId = testEntityId('launch', 'as_idle_eviction_a');
      const snapshotId = 'snapshot_idle_eviction_a';
      const attemptId = testEntityId('attempt', `lease-${snapshotId}`);
      const sandboxBindingRef = 'lease-binding:idle-eviction-a';
      const store = new FsStore({ dataRoot: coreDb.dataRoot });
      onTestFinished(async () => {
        await disposeTestStore(dataRoot);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });
      const fixture = createDemoWorkspaceForUser(userId);
      await store.importWorkspaceSnapshot({
        workspace: {
          ...fixture.workspace,
          id: workspaceId,
          counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
        },
        threads: [{ ...fixture.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
        turns: [],
        knowledge: [],
        artifacts: [],
        itemRevisions: [],
        turnEvents: [],
        ...notebookImportFixture({ workspaceId, knowledge: [], userId }),
      });
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
      const config = loadRuntimeConfig(coreDb.dataRoot);
      await publishNativeTaskFixturePolicy(coreDb, config);
      const agentSetup =
        startupRefused === 'deepseek_unqualified'
          ? createTestAgentSetup({ adapter: 'deepseek' })
          : startupRefused === 'opencode_suspended'
            ? createTestAgentSetup({ adapter: 'opencode' })
            : createTestAgentSetup();
      const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      await recordTestNativeRuntimeTarget(coreDb, 'target_idle_eviction', {
        identityId: 'identity_idle_eviction',
        allocationAt: '2026-09-06T00:00:00.000Z',
        readyAt: '2026-09-06T00:00:00.000Z',
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
      });

      const expectResultOnly = vi.fn(async () => {
        throw new Error('Unexpected live result-only cleanup registration.');
      });
      let integrationRef = '';
      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        if (request.kind === 'bridge.close' || request.kind === 'sandbox.delete') {
          const records = await readAdmittedSandboxRuntimeRecords(coreDb, 'target_idle_eviction');
          expect(records.length).toBeGreaterThanOrEqual(0);
        }
        if (request.kind === 'image.acquire') return { digest: request.input.imageReference };
        if (request.kind === 'image.inspect') {
          return {
            releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
            digest: request.input.imageDigest,
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              values: {},
            },
            platform: { architecture: 'amd64', os: 'linux' },
            storageLayout: {
              family: 'openkit-worker',
              gid: 1000,
              targets: [
                { target: '/openkit/threads' },
                { target: '/sandbox' },
                { target: '/workspace' },
              ],
              uid: 1000,
              version: '1',
              workingDirectory: '/tmp/openkit-bootstrap',
            },
          };
        }
        if (request.kind === 'sandbox.create') {
          return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
        }
        if (request.kind === 'bridge.open') {
          const sandboxIdentity = createHash('sha256')
            .update(`${String(request.input.incarnationId)}\0${attemptId}`)
            .digest('hex')
            .slice(0, 24);
          integrationRef = `integration-binding-${sandboxIdentity}`;
          return { accepted: true, integrationReady: true, state: 'open' };
        }
        if (request.kind === 'workspace.collect') {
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
        }
        if (request.kind === 'reference.import') return { state: 'imported' };
        return { state: 'deleted' };
      };
      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: createModeledNanoHostObjectExchange({ effect: peerEffect }),
        expectResultOnly,
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('Unexpected semantic route.');
        },
      };
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        env: {},
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
        readRuntimeConfig: () => config,
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend & {
            requireAttemptId(packageSnapshotId: string): string;
          };
        }
      ).backend;
      backend.requireAttemptId = (packageSnapshotId) =>
        testEntityId('attempt', `lease-${packageSnapshotId}`);

      const basePackage = await resolveAgentEnvironmentPackage({
        coreDb,
        captureCoverage: { scope: 'server', value: 'off' },
        launchId,
        agentSetup,
        backend: { kind: 'openshell' },
        createdAt: '2026-08-21T00:00:00.000Z',
        requestId: `request:${turnId}`,
        triggerActor: { kind: 'user', id: userId },
        turn: {
          completedAt: null,
          configVersion: null,
          durationMs: null,
          error: null,
          id: turnId,
          items: [],
          startedAt: '2026-08-21T00:00:00.000Z',
          status: 'running',
          threadId,
          triggerActor: { kind: 'user', id: userId },
          owner: { kind: 'workspace', workspaceId },
        },
        turnInput: 'Run fixture',
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      delete basePackage.runtime.environment;
      const firstPackage = AgentEnvironmentPackageSchema.parse({
        ...basePackage,
        runtime: {
          ...basePackage.runtime,
          image: { kind: 'reference', pullPolicy: 'never', ref: `sha256:${'1'.repeat(64)}` },
        },
        extensions: {
          ...basePackage.extensions,
          openkit: {
            ...(basePackage.extensions.openkit as Record<string, unknown>),
            workerStorage: {
              workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
            },
          },
        },
        snapshotId,
      });

      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: firstPackage.scope.requestId,
        requestedAgentId: firstPackage.agent.agentId,
        workspaceId,
        threadId,
        turnId,
        text: 'Run fixture',
        triggerActor: { kind: 'user', id: userId },
      });
      await store.createTurn(
        workspaceId,
        threadId,
        'Run fixture',
        { kind: 'user', id: userId },
        null,
        {
          turnId,
          status: 'pending',
          agentId: firstPackage.agent.agentId,
          executorKind: 'worker',
          captureCoverage: { scope: 'server', value: 'off' },
          agentAdmission: {
            threadId,
            scopeKind: 'chat',
            scopeRef: threadId,
            originalKey: `chat:${turnId}`,
          },
        }
      );
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId, listMembers: true },
        async () => {
          recordTestExecutionAttempt(coreDb, {
            attemptId,
            backendId: 'nanohost',
            bindingRef: sandboxBindingRef,
            deadline: '2099-01-01T00:00:00.000Z',
            entry,
            inputRef: snapshotId,
            launchId,
            now: () => new Date().toISOString(),
          });
        }
      );
      const planned = await backend.planSession(firstPackage);
      const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          environmentPackage: firstPackage,
          createdAt: firstPackage.createdAt,
        });
        const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
        const journalIntents = await prepareWorkerTurnJournalIntents(
          workspaceDb,
          firstPackage,
          attempt,
          {
            backendKind: planned.backendKind,
            targetId: planned.runtimeTargetId,
            allocationRef: attempt.bindingRef,
          }
        );
        await store.updateTurn(turnId, { agentId: firstPackage.agent.agentId }, { journalIntents });
      } finally {
        closeTestCoreDb(workspaceDb);
      }
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: planned,
        backendVersion: '0.0.99',
        backendLineage: { kind: 'reference', imageRef: `sha256:${'1'.repeat(64)}` },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });

      const firstMaterialization = await backend.materialize(firstPackage, {
        sandboxBindingRef,
        workspaceRoots: [],
      });
      expect(firstMaterialization.retainedStorage).toMatchObject({
        storageRef: expect.any(String),
        workSlotRef: expect.any(String),
        attachmentGeneration: expect.any(Number),
      });

      const session = await readAdmittedBackendSession(coreDb, attemptId);
      const owner = currentAdmittedTestNanoHostOwner(coreDb);
      if (owner && session?.state === 'materializing') {
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
      }
      if (owner && session && session.workspaceHandoffState !== 'complete') {
        await owner.backendSession({ kind: 'handoff', attemptId });
      }
      const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: session!.runtimeTargetId,
      });
      const placement = {
        runtimeTargetId: target!.targetId,
        identityId: target!.identityId,
        deploymentId: session!.deploymentId,
        physicalEpoch: session!.originPhysicalEpoch,
        connectionGeneration: target!.connectionGeneration,
        workspaceId,
        threadId,
        launchId,
      };
      const queued = Promise.withResolvers<void>();
      const originalQueue = harnessRecords.queueNanoHostHarnessOperation;
      const queueSpy = vi
        .spyOn(harnessRecords, 'queueNanoHostHarnessOperation')
        .mockImplementation(async (...args) => {
          const sequence = await originalQueue(...args);
          queued.resolve();
          return sequence;
        });
      onTestFinished(() => queueSpy.mockRestore());

      let launchError: unknown;
      const launch = (async () => {
        const wsForPrepare = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          await backend.prepareLaunch(firstMaterialization, wsForPrepare);
        } finally {
          closeTestCoreDb(wsForPrepare);
        }
        retainPreparedTestNanoHostSubmission(coreDb, {
          admission: entry,
          attemptId,
          targetId: placement.runtimeTargetId,
          generation: String(placement.connectionGeneration),
          observedAt: new Date().toISOString(),
          authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
        });
        const submission = requireSchedulerExecutionAttempt(coreDb, attemptId);
        const observation = await backend.submit({
          ...schedulerExecutionCorrelation(submission),
          deadline: submission.deadline!,
        });
        expect(acceptSchedulerExecutionObservation(coreDb, observation)).not.toBeNull();
        return observation;
      })();
      void launch.catch((error) => {
        launchError = error;
      });

      const settleNext = async (
        operation: 'session.open',
        body: Readonly<Record<string, unknown>>,
        disposition: 'refused'
      ) => {
        const dispatchNext = async () => ({
          command: integrationRef
            ? await dispatchNanoHostHarnessOperation(coreDb, {
                sandboxIntegrationBindingRef: integrationRef,
              })
            : null,
          integrationRef,
        });
        let polled = await dispatchNext();
        for (let i = 0; !polled.command && !launchError && i < 100; i += 1) {
          await Promise.race([queued.promise, new Promise((resolve) => setTimeout(resolve, 25))]);
          polled = await dispatchNext();
        }
        if (launchError) throw launchError;
        const { command } = polled;
        if (!command || command.operation !== operation) {
          throw new Error(`Expected queued ${operation} Harness command.`);
        }
        await runtime.acceptNanoHostHarnessCommand(command);
        const result = {
          body,
          disposition,
          harnessInstanceId: command.harnessInstanceId,
          operationId: command.operationId,
          schemaVersion: 2 as const,
          sequence: command.sequence,
        };
        await settleNanoHostHarnessOperation(coreDb, {
          result,
          sandboxIntegrationBindingRef: integrationRef,
          timestamp: '2026-09-06T00:00:01.000Z',
        });
        await runtime.acceptNanoHostHarnessResult(result);
      };

      if (startupRefused === 'deepseek_unqualified') {
        const rejected = expect(launch).rejects.toMatchObject({
          reasonCode: 'unsupported',
          message: expect.stringMatching(
            /DeepSeek Worker pin cannot prove Turn completion; select another Worker agent for this request/
          ),
        });
        await settleNext('session.open', { reasonCode: 'unsupported' }, 'refused');
        await rejected;
        return;
      }

      if (startupRefused === 'opencode_suspended') {
        const rejected = expect(launch).rejects.toMatchObject({
          reasonCode: 'dependency_failed',
          message: expect.stringContaining(
            'Exact reopen requires inspection of the retained suspended execution claim.'
          ),
        });
        await settleNext(
          'session.open',
          { reasonCode: 'dependency_failed', retainedSessionWork: 'suspended' },
          'refused'
        );
        await rejected;
        return;
      }

      const observedFailure =
        startupRefused === 'git_fetch_http_refused'
          ? ({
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
            } as const)
          : undefined;
      const explanation =
        startupRefused === 'git_fetch_http_refused'
          ? ' Repository access returned HTTP 403; the source of the refusal is not established. Ask an authorized operator to inspect sandbox network policy and upstream access separately, then start a new Task only after cleanup and storage admission allow it. The incomplete slot stays in place.'
          : startupRefused === 'retained_baseline_conflict'
            ? ' The retained checkout and requested commit differ; choose a fresh work environment for the requested commit, or restore the source configuration to the retained checkout’s original commit before reusing it.'
            : startupRefused === 'git_fetch_commit_unavailable'
              ? ' The configured Git remote does not serve the requested commit; publish that commit or select one the remote serves, then start a new Task. The incomplete slot stays in place.'
              : startupRefused === 'git_fetch_tls_failed'
                ? ' The worker could not trust the configured Git remote during fetch. Repair the sandbox trust bundle, then start a new Task. The incomplete slot stays in place.'
                : startupRefused === 'git_fetch_transport_failed'
                  ? ' The worker could not complete the Git fetch transport. This covers a subprocess, timeout, or transport failure and is not proof that the remote lacks the commit. The incomplete slot stays in place.'
                  : '';
      const observedRejection = launch.catch((error: unknown) => error);
      const rejected = expect(launch).rejects.toMatchObject({
        message: `NanoHost Harness session.open refused: dependency_failed (workspace_materialization: ${startupRefused}).${explanation}`,
        ...(observedFailure ? { explanation: observedFailure } : {}),
      });
      await settleNext(
        'session.open',
        {
          reasonCode: 'dependency_failed',
          startupFailure: {
            stage: 'workspace_materialization',
            reason: startupRefused,
            ...(observedFailure ? { explanation: observedFailure } : {}),
          },
        },
        'refused'
      );
      await rejected;
      if (observedFailure) {
        expect(await observedRejection).toHaveProperty('explanation', observedFailure);
      }
    },
    60_000
  );
});
