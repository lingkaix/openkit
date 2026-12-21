import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { ProviderRegistry } from '../providers/registry.js';
import {
  recordAgentEnvironmentPackageSnapshot,
  requireAgentEnvironmentPackageSnapshot,
} from '../runtime/aep-snapshot-ledger.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import { closeSchedulerExecutionAttemptWithoutEffects } from '../runtime/execution-attempts.js';
import * as journalOwners from '../runtime/execution-journal.js';
import {
  readExecutionJournalEndedSteps,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import type { ExecutionStepKind } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { nanoHostIncarnationIdFromBackendSessionId } from '../runtime/nanohost-effect-identity.js';
import { runSchedulerDispatchLoop } from '../runtime/scheduler-dispatch-loop.js';
import {
  WorkerGovernanceCapacityUnavailableError,
  type WorkerGovernanceMaterializationContext,
} from '../runtime/worker-governance-backend.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import {
  type AdmittedWorkerStorageAttachment,
  activateWorkerStorageAttachment,
  createAndReserveWorkerStorageAttachment,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
  type WorkerStorageAudienceSelection,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';
import type { SchedulerWorkerStorageChoice } from '../scheduler-records.js';
import {
  assertAdmittedNanoHostReady,
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { seedTestNanoHostWorkerLaunch } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readAdmittedThreadHandleLaunch,
  readFactoryResidentWorker,
  readFactoryStorageBinding,
  readFactoryWorkspaceBindings,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { stageTestResidentWorker } from '../test-support/poll-worker.js';
import { managedThreadPolicy } from '../test-support/resource-policy.js';
import { fixtureSandboxIdentity as nanoHostSandboxId } from '../test-support/sandbox-identity.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { listWorkspaceExecutionIdsByWorkId } from './control-store-read-metadata.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import {
  type ControlNanoHostTerminalReleaseInput,
  ControlNanoHostTerminalReleaseInputSchema,
} from './core-journal-codecs.js';
import {
  inspectCoreNanoHostTerminalRelease,
  nanoHostTerminalReleaseWorkspaceStep,
  releaseCoreNanoHostTerminalInDb,
} from './core-journal-native.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import {
  type CoreDb,
  openAdmittedWorkspaceReadDb,
  openCoreReadDb,
  openWorkspaceDb,
  type WorkspaceDb,
} from './db.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from './nanohost-worker-binding.js';
import { readPublishedTurnRun } from './work-turn-admission-read.js';

const _NOW = '2026-08-21T00:00:00.000Z';

/** Builds the exact production ControlNanoHostTerminalReleaseInput from durable Core and Workspace state. */
async function buildTerminalReleaseInput(
  coreDb: CoreDb,
  workspaceDb: WorkspaceDb,
  attemptId: string,
  fenceRef: string,
  selectedStorageRef?: string
): Promise<ControlNanoHostTerminalReleaseInput> {
  const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const session = await readAdmittedBackendSession(coreDb, attemptId);
  if (!session?.runtimeTargetId) {
    throw new Error('Expected admitted backend session for terminal release input.');
  }
  const target = await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
    targetId: session.runtimeTargetId,
  });
  if (!target?.physicalEpoch || !target.connectionGeneration) {
    throw new Error('Expected admitted runtime target for terminal release input.');
  }
  const executions = listWorkspaceExecutionIdsByWorkId(workspaceDb, attempt.turnId);
  if (executions.length !== 1) {
    throw new Error(`Expected single Workspace execution for turn ${attempt.turnId}.`);
  }
  const wsRef = {
    owner: { kind: 'workspace' as const, workspaceId: attempt.workspaceId },
    executionId: executions[0]!.id,
  };
  const wsRoot = readExecutionJournalRoot(workspaceDb, wsRef);
  const completed = readExecutionJournalEndedSteps(workspaceDb, wsRoot)
    .filter((step) => step.state === 'completed' && step.control.attemptId === attemptId)
    .map((step) => ({
      step,
      carriage: readExecutionJournalInvocation(workspaceDb, step.ref).carriage,
    }));
  const proof = (kind: ExecutionStepKind, operation: string) => {
    const matches = completed.filter(
      ({ step, carriage }) => carriage.operation === operation && step.control.kind === kind
    );
    if (matches.length !== 1) {
      throw new Error(`Expected single ${kind}/${operation} step for attempt ${attemptId}.`);
    }
    return nanoHostTerminalReleaseWorkspaceStep(matches[0]!.step, matches[0]!.carriage);
  };
  return ControlNanoHostTerminalReleaseInputSchema.parse({
    attemptId,
    fenceRef,
    target: {
      targetId: target.targetId,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      physicalEpoch: target.physicalEpoch,
      connectionGeneration: target.connectionGeneration,
    },
    coveredScopeRefs: [
      `workspace:${attempt.workspaceId}`,
      `thread:${attempt.threadId}`,
      `turn:${attempt.turnId}`,
      `session:${attempt.launchId}`,
      ...(selectedStorageRef ? [selectedStorageRef] : []),
    ],
    workspaceExecutionId: wsRef.executionId,
    workspaceSteps: {
      terminal: proof('terminal-publication', 'worker.terminal-publication'),
      output: proof('collect', 'worker.collect.publication'),
      evidence: proof('collect', 'worker.collect.transcript'),
      collection: proof('collect', 'worker.collect.capture'),
      consume: proof('consume-receipt', 'turn.start'),
      release: proof('release', 'worker.release'),
    },
  });
}

describe('worker selected-slot handoff, shared resident storage choice, and predecessor queueing', () => {
  const createdRoots: string[] = [];

  afterAll(async () => {
    await shutdownControlStoreWorkerClient();
    for (const root of createdRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'carries a resident predecessor handoff slot into a no-choice successor AEP without a storage-bearing session.open',
      false,
    ],
    ['refuses a new incarnation on a warm binding after contributor authority changes', true],
  ] as const)(
    '%s',
    async (_title, loseContributorAuthority) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-selected-slot-');
      const dataRoot = coreDb.dataRoot;
      createdRoots.push(dataRoot);
      const ownerUserId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      const workspaceId = DEMO_WORKSPACE_ID;
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      const setup = createTestAgentSetup({
        imageRef: `sha256:${'6'.repeat(64)}`,
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const manifest: typeof setup.manifest = {
        ...setup.manifest,
        ...(loseContributorAuthority
          ? {}
          : {
              workspace: { inputs: [{ access: 'read-write', id: 'repo', sourceRef: 'main-repo' }] },
            }),
      };
      let workerImage = manifest.runtime.image;
      let protectedSource: string | undefined;
      const readRuntimeConfig = () => {
        const loaded = loadRuntimeConfig(dataRoot);
        const source = protectedSource;
        return createInMemoryRuntimeConfigSnapshot({
          ...loaded,
          workspaceConfigs: loaded.workspaceConfigs.map((entry) => {
            if (!source || entry.workspaceId !== workspaceId) return entry;
            return {
              ...entry,
              config: {
                ...entry.config,
                requiredFeatures: ['openkit.workspace-resource-policy.v1'],
                workspace: {
                  ...entry.config.workspace,
                  policy: {
                    mediation: managedThreadPolicy({
                      workspaceId,
                      threadId: source,
                      userId: ownerUserId,
                    }),
                  },
                },
              },
            };
          }),
          agentManifests: [{ ...manifest, runtime: { ...manifest.runtime, image: workerImage } }],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              id: 'agent-openrouter',
              displayName: 'Selected slot fixture',
              kind: 'local',
              models: ['openai/gpt-5.2'],
            },
          ]),
          workspaceDataSourceCatalogs: [
            {
              workspaceId,
              path: join(dataRoot, 'workspaces', workspaceId, 'data-sources.json'),
              catalog: {
                schemaVersion: 1,
                requiredFeatures: [],
                extensions: {},
                sources: [
                  {
                    access: 'read-write',
                    allowedSlotKinds: ['worktree'],
                    displayName: 'Main repository',
                    id: 'main-repo',
                    kind: 'git',
                    locator: {
                      commit: 'a'.repeat(40),
                      url: 'https://example.invalid/repository.git',
                    },
                    sensitivity: 'internal',
                    status: 'active',
                    vaultGrantRef: null,
                    requiredFeatures: [],
                    extensions: {},
                    syncHints: {},
                  },
                ],
              },
            },
          ],
        });
      };
      const native = await createNativeTaskAdmissionFixture(coreDb, store, {
        readRuntimeConfig,
        workspaceGitBaseline: {
          commit: 'a'.repeat(40),
          tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
        },
      });
      const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
      const joins: Array<() => Promise<void>> = [];
      const thread = async (label: string) =>
        (await store.createThread(workspaceId, label, testEntityId('th', `selected_slot_${label}`)))
          .id;
      const entryFor = async (
        label: string,
        threadId: string,
        choice?: SchedulerWorkerStorageChoice
      ) => {
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:selected-slot-${label}`,
          requestId: testEntityId('tu', `request_selected_slot_${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: testEntityId('tu', `selected_slot_${label}`),
          text: `Continue retained work ${label}`,
          workerStorageChoice: choice,
          triggerActor: { kind: 'user', id: ownerUserId },
          workspaceCwd: null,
          workspaceRoots: loseContributorAuthority
            ? []
            : [
                {
                  access: 'read-write',
                  id: 'repo',
                  sourceKind: 'remote-git',
                  sourceCommit: 'a'.repeat(40),
                  workerPath: '/workspace/legacy-root',
                },
              ],
        });
        await publishFactoryAdmission(store, entry);
        return entry;
      };
      // The public scheduler carries authored source admission; the existing fixture owns the peer.
      const dispatch = (entry: Awaited<ReturnType<typeof entryFor>>) =>
        runSchedulerDispatchLoop({
          coreDb,
          store,
          turnExecutor: native.executor,
          executionBackend: native.executor.executionBackend!,
          ...readRuntimeConfig(),
          maxDispatches: 1,
          createAttemptId: () => testEntityId('attempt', `selected_slot_${entry.turnId}`),
          createLaunchId: () => testEntityId('launch', `selected_slot_${entry.turnId}`),
        });
      const run = async (
        entry: Awaited<ReturnType<typeof entryFor>>,
        expectedSessionId?: string
      ) => {
        const work = native.executionFor(entry.turnId);
        const execution = dispatch(entry);
        let launched = false;
        joins.push(async () => {
          work.completion.resolve();
          await execution.catch(() => undefined);
          if (launched) await work.execution.catch(() => undefined);
        });
        await Promise.race([
          work.launched.promise,
          execution.then((result) => {
            if (!result.startedTurns.length) {
              throw new Error('Expected native selected-slot admission.');
            }
            return work.launched.promise;
          }),
        ]);
        launched = true;
        const attempt = attempts.requireSchedulerExecutionAttempt(
          coreDb,
          testEntityId('attempt', `selected_slot_${entry.turnId}`)
        );
        const sessionId =
          expectedSessionId ?? testEntityId('launch', `selected_slot_${entry.turnId}`);
        const pkg = requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          workspaceId,
          attempt.inputRef!
        ).snapshot;
        expect(pkg.scope).toMatchObject({
          workspaceId,
          threadId: entry.threadId,
          turnId: entry.turnId,
          requestId: entry.requestId,
          launchId: sessionId,
        });
        const start = commands.mock.calls.find(
          ([command]) => command.operation === 'turn.start' && command.body.turnId === entry.turnId
        )![0];
        expect(start.body).toMatchObject({
          launchId: sessionId,
          leaseId: attempt.attemptId,
          packageSnapshotId: pkg.snapshotId,
        });
        work.completion.resolve();
        expect((await execution).startedTurns).toHaveLength(1);
        await work.execution;
        expect(store.getTurnById(entry.turnId).status).toBe('completed');
        const session = originalLaunch(coreDb, entry);
        expect(session.launchId).toBe(sessionId);
        expect(threadProof(coreDb, entry)).toMatchObject({
          launchId: sessionId,
          turnId: entry.turnId,
          nativeHandleDigest: 'a'.repeat(64),
        });
        const closed = attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
        expect(closed).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
        const backend = await readAdmittedBackendSession(coreDb, closed.attemptId);
        if (!backend) throw new Error('Expected the retained materialization identity.');
        return { entry, pkg, session, start, backend };
      };
      const assertWorktree = (pkg: AgentEnvironmentPackage, slot: string) => {
        expect(pkg.workspace.inputs[0]).toMatchObject({
          target: `/workspace/worktrees/${slot}`,
          source: {
            kind: 'git',
            commit: 'a'.repeat(40),
            url: 'https://example.invalid/repository.git',
          },
        });
        expect(pkg.runtime.command.workingDirectory).toBe(`/workspace/worktrees/${slot}`);
      };
      try {
        const p = await thread('p');
        const prior = await run(await entryFor('p', p));
        const original = prior.session.retainedStorage!;
        const selectedWorkSlotRef = original.workSlotRef;
        expect(selectedWorkSlotRef).toBe(workerStorageDefaultWorkSlotRef(workspaceId, p));
        if (loseContributorAuthority) expect(prior.pkg.workspace.inputs).toEqual([]);
        else assertWorktree(prior.pkg, selectedWorkSlotRef);
        const donor = (await readFactoryStorageBinding(coreDb, original.storageRef))!;
        const a = await thread('a');
        if (loseContributorAuthority) {
          const entry = await entryFor('revoked', a);
          const attemptId = testEntityId('attempt', `selected_slot_${entry.turnId}`);
          const backend = native.executor.executionBackend as Pick<
            WorkerGovernanceBackend,
            'materialize'
          >;
          const materialize = backend.materialize.bind(backend);
          const intercepted = vi
            .spyOn(backend, 'materialize')
            .mockImplementationOnce(async (...args) => {
              expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).bindingRef).toBe(
                prior.backend.sandboxBindingRef
              );
              protectedSource = p;
              return materialize(...args);
            });
          const work = native.executionFor(entry.turnId);
          void work.launched.promise.catch(() => undefined);
          void work.execution.catch(() => undefined);
          const before = native.effects.length;
          try {
            await expect(dispatch(entry)).rejects.toMatchObject({ code: 'authorization_denied' });
            expect(intercepted).toHaveBeenCalledOnce();
          } finally {
            protectedSource = undefined;
            intercepted.mockRestore();
          }
          expect(native.effects.slice(before).map(({ kind }) => kind)).not.toContain(
            'sandbox.create'
          );
          expect(store.getTurnById(entry.turnId)).toMatchObject({ status: 'failed' });
          expect(await readAdmittedBackendSession(coreDb, attemptId)).toBeNull();
          const incarnation = nanoHostIncarnationIdFromBackendSessionId(
            prior.backend.backendSessionId
          );
          expect(native.effects.filter(({ kind }) => kind === 'sandbox.delete')).toHaveLength(0);
          const drain = readTestEvidence(coreDb, (sqlite) =>
            sqlite
              .prepare(`SELECT drain_state AS drainState FROM sandbox_runtime_records
            WHERE sandbox_runtime_id=?`)
              .get(incarnation)
          );
          // Exercise the in-process exit on the original contributor Thread and the same image.
          const recovered = await run(await entryFor('after_refusal', p));
          expect(drain).toEqual({ drainState: 'draining' });
          expect(recovered.pkg.runtime.image).toEqual(prior.pkg.runtime.image);
          expect(recovered.backend.sandboxBindingRef).not.toBe(prior.backend.sandboxBindingRef);
          expect(
            native.effects
              .filter(({ kind }) => kind === 'sandbox.delete')
              .map(({ input }) => input.sandboxId)
          ).toEqual([nanoHostSandboxId(incarnation)]);
          return;
        }
        const first = await run(
          await entryFor('a', a, {
            kind: 'selected',
            storageRef: original.storageRef,
            expectedRevision: donor.revision,
            reuseWorkSlotRef: selectedWorkSlotRef,
            purpose: 'work',
            goalId: null,
            taskId: null,
          })
        );
        expect(workerStorageDefaultWorkSlotRef(workspaceId, a)).not.toBe(selectedWorkSlotRef);
        assertWorktree(first.pkg, selectedWorkSlotRef);
        const donorIncarnation = nanoHostIncarnationIdFromBackendSessionId(
          prior.backend.backendSessionId
        );
        const firstIncarnation = nanoHostIncarnationIdFromBackendSessionId(
          first.backend.backendSessionId
        );
        expect(firstIncarnation).not.toBe(donorIncarnation);
        expect(first.backend.sandboxBindingRef).not.toBe(prior.backend.sandboxBindingRef);
        expect(
          native.effects
            .filter(({ kind }) => kind === 'sandbox.delete')
            .map(({ input }) => input.sandboxId)
        ).toEqual([nanoHostSandboxId(donorIncarnation)]);
        expect(
          native.effects.some(
            ({ kind, input }) =>
              kind === 'workspace.collect' &&
              input.sandboxId === nanoHostSandboxId(firstIncarnation) &&
              input.mode !== 'baseline'
          )
        ).toBe(true);
        expect(first.session.retainedStorage).toEqual({
          ...original,
          attachmentGeneration: (await readFactoryStorageBinding(coreDb, original.storageRef))!
            .attachmentGeneration,
        });
        expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toMatchObject({
          state: 'attached',
          currentWorkSlotRef: selectedWorkSlotRef,
          targets: donor.targets,
        });
        const opensBeforeB = commands.mock.calls.filter(
          ([c]) => c.operation === 'session.open'
        ).length;
        const beforeB = await readFactoryStorageBinding(coreDb, original.storageRef);
        const second = await run(await entryFor('b', a), first.session.launchId);
        expect(second.entry.workerStorageChoice).toBeNull();
        assertWorktree(second.pkg, selectedWorkSlotRef);
        expect(second.session.retainedStorage).toEqual(first.session.retainedStorage);
        expect(second.session.launchId).toBe(first.session.launchId);
        expect(second.start.body.harnessHandleId).toBe(first.start.body.harnessHandleId);
        expect(second.pkg.snapshotId).not.toBe(first.pkg.snapshotId);
        expect(second.entry.requestId).not.toBe(first.entry.requestId);
        expect(commands.mock.calls.filter(([c]) => c.operation === 'session.open')).toHaveLength(
          opensBeforeB
        );
        expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toEqual(beforeB);
        const commandWires = await Promise.all(
          commands.mock.results.flatMap((result) =>
            result.type === 'return' ? [result.value] : []
          )
        );
        const startAuthorities = commandWires.flatMap((wire) =>
          wire.operation === 'turn.start'
            ? [createHash('sha256').update(String(wire.body.workerControlToken)).digest('hex')]
            : []
        );
        expect(new Set(startAuthorities).size).toBe(3);
        expect(await readAdmittedThreadHandleLaunch(coreDb, { workspaceId, threadId: a })).toEqual({
          launchId: first.session.launchId,
        });

        const freshChoice = { kind: 'fresh' as const, goalId: null, taskId: null };
        const conflict = await entryFor('fresh_conflict', a, freshChoice);
        const oldSession = await readFactoryResidentWorker(coreDb, first.entry);
        const history = requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          workspaceId,
          second.pkg.snapshotId
        );
        const beforeConflict = [native.effects.length, commands.mock.calls.length];
        const storageBefore = await readFactoryWorkspaceBindings(coreDb, workspaceId);
        await expect(dispatch(conflict)).rejects.toMatchObject({
          code: 'worker_storage_choice_conflict',
        });
        expect(store.getTurnById(conflict.turnId)).toMatchObject({
          status: 'failed',
          error: { code: 'worker_preparation_failed' },
        });
        expect([native.effects.length, commands.mock.calls.length]).toEqual(beforeConflict);
        expect(await readFactoryResidentWorker(coreDb, first.entry)).toEqual(oldSession);
        expect(await readFactoryWorkspaceBindings(coreDb, workspaceId)).toEqual(storageBefore);
        expect(
          requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, second.pkg.snapshotId)
        ).toEqual(history);
        const c = await thread('fresh');
        const fresh = await run(await entryFor('fresh', c, freshChoice));
        expect(fresh.session.retainedStorage!.storageRef).not.toBe(original.storageRef);
        expect(fresh.session.retainedStorage!.workSlotRef).toBe(
          workerStorageDefaultWorkSlotRef(workspaceId, c)
        );
        assertWorktree(fresh.pkg, workerStorageDefaultWorkSlotRef(workspaceId, c));
        // Same-Workspace Thread identity is not an incompatibility. Change the physical image.
        workerImage = {
          kind: 'reference',
          pullPolicy: 'if-not-present',
          ref: `sha256:${'7'.repeat(64)}`,
        };
        const u = await thread('unrelated');
        const unrelated = await run(await entryFor('unrelated', u));
        expect(unrelated.entry.workerStorageChoice).toBeNull();
        expect([original.storageRef, fresh.session.retainedStorage!.storageRef]).not.toContain(
          unrelated.session.retainedStorage!.storageRef
        );
        expect(unrelated.session.retainedStorage!.workSlotRef).toBe(
          workerStorageDefaultWorkSlotRef(workspaceId, u)
        );
        assertWorktree(unrelated.pkg, workerStorageDefaultWorkSlotRef(workspaceId, u));
        expect(
          new Set([
            prior.session.launchId,
            first.session.launchId,
            fresh.session.launchId,
            unrelated.session.launchId,
          ]).size
        ).toBe(4);
        for (const { session } of [prior, first, fresh, unrelated]) {
          const open = commands.mock.calls.find(
            ([command]) =>
              command.operation === 'session.open' && command.body.launchId === session.launchId
          )![0];
          expect(open.body).toMatchObject({ resume: null });
        }
        // Storage reaches the peer through each admitted AEP, never through a Session control body.
        for (const [command] of commands.mock.calls.filter(
          ([c]) => c.operation === 'session.open'
        )) {
          expect(command.body).not.toHaveProperty('storageRef');
          expect(command.body).not.toHaveProperty('workSlotRef');
        }
        expect((await readFactoryStorageBinding(coreDb, original.storageRef))?.state).toBe('idle');
        expect(
          (await readFactoryStorageBinding(coreDb, fresh.session.retainedStorage!.storageRef))
            ?.state
        ).toBe('idle');
      } finally {
        for (const join of joins) await join();
        commands.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      }
    },
    120_000
  );

  it('honors explicit selected and fresh storage on a shared resident contributor', async ({
    signal,
  }) => {
    const coreDb = await createNativeFactoryCoreDb('openkit-shared-choice-');
    createdRoots.push(coreDb.dataRoot);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    const workspaceId = DEMO_WORKSPACE_ID;
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    const setup = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    });
    const readRuntimeConfig = () =>
      createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(coreDb.dataRoot),
        agentManifests: [setup.manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Shared choice fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
    let onBeforeTerminalScopeRelease:
      | ((attemptId: string, fenceRef: string) => Promise<void>)
      | undefined;
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig,
      beforeTerminalScopeRelease: async (attemptId, fenceRef) => {
        await onBeforeTerminalScopeRelease?.(attemptId, fenceRef);
      },
    });
    const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
    const joins: Array<() => Promise<void>> = [];
    const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
    const proceed = Promise.withResolvers<void>();
    const fixtureFinished = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => proceed.resolve(), { once: true });
    onTestFinished(async () => {
      proceed.resolve();
      await fixtureFinished.promise;
    });
    const released = Promise.withResolvers<void>();
    const release = vi.mocked(native.executor.executionBackend!.release).getMockImplementation()!;
    let heldAttempt: string | undefined;
    const acknowledgement = vi
      .spyOn(native.executor.executionBackend!, 'release')
      .mockImplementation(async (...args) => {
        const result = await release(...args);
        if (args[0].attemptId === heldAttempt) {
          expect(result).toMatchObject({ state: 'released', fenceRef: expect.any(String) });
          released.resolve();
          await proceed.promise;
        }
        return result;
      });
    const thread = async (label: string) =>
      (await store.createThread(workspaceId, label, testEntityId('th', `shared_choice_${label}`)))
        .id;
    const entryFor = async (
      label: string,
      threadId: string,
      choice?: SchedulerWorkerStorageChoice
    ) => {
      signal.throwIfAborted();
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:shared-choice-${label}`,
        requestId: testEntityId('tu', `request_shared_choice_${label}`).slice(3),
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId,
        turnId: testEntityId('tu', `shared_choice_${label}`),
        text: `Shared choice ${label}`,
        workerStorageChoice: choice,
        triggerActor: { kind: 'user', id: ownerUserId },
      });
      await publishFactoryAdmission(store, entry);
      return entry;
    };
    const selected = async (storageRef: string, reuseWorkSlotRef?: string) => ({
      kind: 'selected' as const,
      storageRef,
      expectedRevision: (await readFactoryStorageBinding(coreDb, storageRef))!.revision,
      reuseWorkSlotRef,
      purpose: 'work' as const,
      goalId: null,
      taskId: null,
    });
    const admit = async (entry: Awaited<ReturnType<typeof entryFor>>, sessionId?: string) => {
      signal.throwIfAborted();
      const candidate = testEntityId('launch', `shared_choice_${entry.turnId}`);
      const admitted = await native.admitTurn(entry, {
        attemptId: testEntityId('attempt', `shared_choice_${entry.turnId}`),
        launchId: sessionId ?? candidate,
        candidateLaunchId: candidate,
      });
      joins.push(admitted.cleanup);
      return admitted;
    };
    const finish = async (
      entry: Awaited<ReturnType<typeof entryFor>>,
      admitted: Awaited<ReturnType<typeof admit>>
    ) => {
      expect((await admitted.complete()).startedTurns).toHaveLength(1);
      const session = originalLaunch(coreDb, entry);
      expect(session.launchId).toBe(admitted.pkg.scope.launchId);
      expect(threadProof(coreDb, entry)).toMatchObject({
        launchId: session.launchId,
        nativeHandleDigest: 'a'.repeat(64),
      });
      expect(await readFactoryResidentWorker(coreDb, entry)).toMatchObject({
        id: session.launchId,
        occupiedTurnId: null,
      });
      expect(store.getTurnById(entry.turnId).status).toBe('completed');
      const closed = attempts.requireSchedulerExecutionAttempt(coreDb, admitted.attempt.attemptId);
      expect(closed).toMatchObject({ phase: 'closed', fenceRef: expect.any(String) });
      return session;
    };
    const refuse = async (
      label: string,
      threadId: string,
      choice: SchedulerWorkerStorageChoice,
      code: string
    ) => {
      const entry = await entryFor(label, threadId, choice);
      const retained = await readFactoryWorkspaceBindings(coreDb, workspaceId);
      const prior = threadProof(coreDb, entry);
      const before = [native.effects.length, commands.mock.calls.length];
      const launchesBefore = native.executor.launches;
      const observed = native.executionFor(entry.turnId).execution.then(
        () => ({ status: 'fulfilled' as const }),
        (error: unknown) => ({ status: 'rejected' as const, error })
      );
      await expect(admit(entry)).rejects.toMatchObject({ code });
      if (native.executor.launches !== launchesBefore) {
        expect(await observed).toMatchObject({ status: 'rejected', error: { code } });
      }
      const refusedTurn = store.getTurnById(entry.turnId);
      expect(refusedTurn.status).toBe('failed');
      expect(refusedTurn.error).not.toBeNull();
      expect([native.effects.length, commands.mock.calls.length]).toEqual(before);
      expect(await readFactoryWorkspaceBindings(coreDb, workspaceId)).toEqual(retained);
      expect(threadProof(coreDb, entry)).toEqual(prior);
      expect(readPublishedTurnRun(workspaceDb.sqlite, entry)).toBeNull();
    };
    /** Probes the real terminal-release owner decision inside a rolled-back Core transaction. */
    const probeTerminalRelease = async (input: ControlNanoHostTerminalReleaseInput) => {
      const reader = openAdmittedWorkspaceReadDb(coreDb.dataRoot, workspaceId);
      try {
        await assertAdmittedNanoHostReady(coreDb);
        const rollback = Symbol('terminal release probe rollback');
        let decision: ReturnType<typeof releaseCoreNanoHostTerminalInDb> | undefined;
        readTestEvidence(coreDb, (nativeSqlite) => {
          try {
            coreDb.sqlite
              .transaction(() => {
                decision = releaseCoreNanoHostTerminalInDb(coreDb, input, {
                  workspace: reader,
                  native: nativeSqlite,
                  verifyDrainAndRevocation: () => true,
                });
                throw rollback;
              })
              .immediate();
          } catch (error) {
            if (error !== rollback) throw error;
          }
        });
        return decision!;
      } finally {
        reader.sqlite.close();
      }
    };
    try {
      const p = await thread('p');
      const first = await entryFor('first', p);
      const predecessor = await finish(first, await admit(first));
      const original = predecessor.retainedStorage!;
      const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, p);
      expect(original.workSlotRef).toBe(workSlotRef);
      const peer = await thread('peer');
      const peerChoice = await selected(original.storageRef, workSlotRef);
      await refuse(
        'peer_stale',
        peer,
        { ...peerChoice, expectedRevision: peerChoice.expectedRevision - 1 },
        'revision_conflict'
      );
      await refuse(
        'peer_missing',
        peer,
        { ...peerChoice, reuseWorkSlotRef: 'wsl_missing_peer_slot' },
        'authorization_denied'
      );
      // Inject a real admitted storage-selector read failure on the owner's named snapshot.
      const readSnapshot = owner.readSnapshot.bind(owner);
      let injectedReadFault = false;
      const readerFault = vi.spyOn(owner, 'readSnapshot').mockImplementation(((
        name: string,
        params: unknown
      ) => {
        if (name === 'nanohost.storage-binding-by-ref' && !injectedReadFault) {
          injectedReadFault = true;
          return Promise.reject(new Error('Injected admitted selector read failure.'));
        }
        return (readSnapshot as (q: string, p: unknown) => Promise<unknown>)(name, params);
      }) as typeof owner.readSnapshot);
      try {
        await refuse('peer_reader_failure', peer, peerChoice, 'recovery_required');
        expect(injectedReadFault).toBe(true);
      } finally {
        readerFault.mockRestore();
      }
      expect(native.effects.filter((e) => e.kind === 'sandbox.create')).toHaveLength(1);
      expect(native.effects.filter((e) => e.kind === 'sandbox.delete')).toHaveLength(0);
      expect(commands.mock.calls.filter(([c]) => c.operation === 'session.open')).toHaveLength(1);
      const peerEntry = await entryFor('peer', peer, await selected(original.storageRef));
      const peerWork = await admit(peerEntry);
      const peerSession = await finish(peerEntry, peerWork);
      const peerAttempt = attempts.requireSchedulerExecutionAttempt(
        coreDb,
        peerWork.attempt.attemptId
      );
      const peerRelease = await buildTerminalReleaseInput(
        coreDb,
        workspaceDb,
        peerWork.attempt.attemptId,
        peerAttempt.fenceRef!,
        original.storageRef
      );
      const peerSlot = workerStorageDefaultWorkSlotRef(workspaceId, peer);
      expect(peerSession.retainedStorage).toEqual({
        storageRef: original.storageRef,
        workSlotRef: peerSlot,
        attachmentGeneration: (await readFactoryStorageBinding(coreDb, original.storageRef))!
          .attachmentGeneration,
      });
      // Under custody D2, a compatible peer Thread selecting the resident Volume reuses the warm Sandbox.
      expect(native.effects.filter((e) => e.kind === 'sandbox.create')).toHaveLength(1);
      expect(native.effects.filter((e) => e.kind === 'sandbox.delete')).toHaveLength(0);
      // A different real resident makes an accidental warm-storage fallback observable.
      const q = await thread('q');
      const freshChoice = { kind: 'fresh' as const, goalId: null, taskId: null };
      const qEntry = await entryFor('q', q, freshChoice);
      const qWork = await admit(qEntry);
      heldAttempt = qWork.attempt.attemptId;
      const completing = finish(qEntry, qWork);
      await Promise.race([released.promise, qWork.execution]);
      expect(attempts.requireSchedulerExecutionAttempt(coreDb, heldAttempt).phase).toBe('closing');
      const qBinding = (await readFactoryStorageBinding(
        coreDb,
        originalLaunch(coreDb, qWork.pkg.scope).retainedStorage!.storageRef
      ))!;
      expect(qBinding.storageRef).not.toBe(original.storageRef);
      const idleOriginal = (await readFactoryStorageBinding(coreDb, original.storageRef))!;
      expect(idleOriginal.state).toBe('idle');
      const r = await thread('r');
      const other = await entryFor('other', r, await selected(original.storageRef, workSlotRef));
      const beforeBusy = native.effects.length;
      const busyAttempt = testEntityId('attempt', 'shared_choice_busy');
      const busy = await runSchedulerDispatchLoop({
        coreDb,
        store,
        turnExecutor: native.executor,
        executionBackend: native.executor.executionBackend!,
        ...readRuntimeConfig(),
        maxDispatches: 1,
        createAttemptId: () => busyAttempt,
        createLaunchId: () => testEntityId('launch', 'shared_choice_busy'),
      });
      expect(attempts.listSchedulerExecutionAttemptsByTurnId(coreDb, other.turnId)).toHaveLength(0);
      expect(busy).toMatchObject({
        startedTurns: [],
        terminalResult: { status: 'queued', reason: 'thread-busy' },
      });
      const pending = store.getTurnById(other.turnId);
      expect(pending.status).toBe('pending');
      expect(store.getTurnLineage(pending)?.launchId).toBeNull();
      expect(native.effects).toHaveLength(beforeBusy);
      expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toEqual(idleOriginal);
      expect(await readFactoryStorageBinding(coreDb, qBinding.storageRef)).toEqual(qBinding);
      proceed.resolve();
      await completing;
      const otherWork = await admit(other);
      const beforeReplay = await readFactoryStorageBinding(coreDb, original.storageRef);
      const reopened = openCoreReadDb(coreDb.dataRoot);
      try {
        const receipt = inspectCoreNanoHostTerminalRelease(reopened, peerRelease);
        expect(receipt).toMatchObject({ state: 'settled' });
        expect(inspectCoreNanoHostTerminalRelease(reopened, peerRelease)).toEqual(receipt);
        expect(
          inspectCoreNanoHostTerminalRelease(reopened, {
            ...peerRelease,
            coveredScopeRefs: peerRelease.coveredScopeRefs.filter(
              (scope) => scope !== original.storageRef
            ),
          })
        ).toEqual({ state: 'conflict' });
        expect(
          reopened.sqlite
            .prepare(`SELECT COUNT(*) AS count FROM control_execution_steps
          WHERE execution_id=? AND step_id='worker-terminal-release'`)
            .get(peerWork.attempt.attemptId)
        ).toEqual({ count: 1 });
        expect(
          journalOwners.readExecutionJournalRoot(reopened, {
            owner: { kind: 'server' },
            executionId: peerWork.attempt.attemptId,
          }).exclusionRefs
        ).toEqual([]);
        expect(journalOwners.kernelSchedulerScopeIsHeld(reopened, [original.storageRef])).toBe(
          true
        );
        expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toEqual(beforeReplay);
      } finally {
        reopened.sqlite.close();
      }
      const otherSession = await finish(other, otherWork);
      const replaced = (await readFactoryStorageBinding(coreDb, original.storageRef))!;
      expect(otherSession.retainedStorage).toEqual({
        ...original,
        attachmentGeneration: replaced.attachmentGeneration,
      });
      expect(replaced).toMatchObject({
        state: 'attached',
        targets: idleOriginal.targets,
        currentWorkSlotRef: workSlotRef,
        attachmentGeneration: idleOriginal.attachmentGeneration + 1,
        revision: idleOriginal.revision + 1,
      });
      expect((await readFactoryStorageBinding(coreDb, qBinding.storageRef))?.state).toBe('idle');
      const sameChoice = await selected(original.storageRef, workSlotRef);
      const backend = native.executor.executionBackend as WorkerGovernanceBackend;
      expect(await backend.readThreadHandleLaunch!({ workspaceId, threadId: p })).toBeNull();
      const absentP = threadProof(coreDb, first)!;
      const pTurns = store.listThreadTurns(workspaceId, p);
      const pSnapshot = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        workspaceId,
        absentP.packageSnapshotId
      );
      const residentR = await readFactoryResidentWorker(coreDb, { workspaceId, threadId: r });
      const bindingR = await backend.readThreadHandleLaunch!({ workspaceId, threadId: r });
      expect(bindingR).toEqual({ launchId: otherSession.launchId });
      await refuse(
        'own_stale',
        p,
        { ...sameChoice, expectedRevision: sameChoice.expectedRevision - 1 },
        'revision_conflict'
      );
      expect(threadProof(coreDb, first)!).toEqual(absentP);
      expect(originalLaunch(coreDb, first)).toEqual(predecessor);
      expect(await backend.readThreadHandleLaunch!({ workspaceId, threadId: p })).toBeNull();
      expect(await readFactoryResidentWorker(coreDb, { workspaceId, threadId: r })).toEqual(
        residentR
      );
      expect(await backend.readThreadHandleLaunch!({ workspaceId, threadId: r })).toEqual(bindingR);
      for (const turn of pTurns) expect(store.getTurnById(turn.id)).toEqual(turn);
      expect(
        requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, pSnapshot.snapshotId)
      ).toEqual(pSnapshot);
      await refuse(
        'own_missing',
        p,
        { ...sameChoice, reuseWorkSlotRef: 'wsl_missing_selected_slot' },
        'worker_storage_choice_conflict'
      );
      await refuse('native_fresh_conflict', p, freshChoice, 'worker_storage_choice_conflict');
      await refuse(
        'native_other_conflict',
        p,
        await selected(qBinding.storageRef),
        'worker_storage_choice_conflict'
      );
      await refuse(
        'native_slot_conflict',
        p,
        await selected(original.storageRef, peerSlot),
        'worker_storage_choice_conflict'
      );
      const invalidOther = await thread('other-invalid');
      const otherChoice = await selected(qBinding.storageRef, qBinding.currentWorkSlotRef!);
      await refuse(
        'other_stale',
        invalidOther,
        { ...otherChoice, expectedRevision: otherChoice.expectedRevision - 1 },
        'revision_conflict'
      );
      await refuse(
        'other_missing',
        invalidOther,
        { ...otherChoice, reuseWorkSlotRef: 'wsl_missing_other_slot' },
        'authorization_denied'
      );
      const h = await thread('handoff');
      const handoff = await entryFor('handoff', h, await selected(original.storageRef, peerSlot));
      const beforeHandoff = native.effects.length;
      const handoffWork = await admit(handoff);
      let lostReleaseAcknowledgement = false;
      let postReleaseCheck: (() => Promise<void>) | undefined;
      onBeforeTerminalScopeRelease = async (attemptId, fenceRef) => {
        if (attemptId !== handoffWork.attempt.attemptId) return;
        const input = await buildTerminalReleaseInput(
          coreDb,
          workspaceDb,
          attemptId,
          fenceRef,
          original.storageRef
        );
        const execution = { owner: { kind: 'server' as const }, executionId: input.attemptId };
        const root = () => journalOwners.readExecutionJournalRoot(coreDb, execution);
        const before = root();
        expect(before.exclusionRefs).toContain(original.storageRef);
        const held = async (request = input) => {
          expect(await probeTerminalRelease(request)).toMatchObject({
            state: expect.stringMatching(/^(unknown|conflict)$/),
          });
          expect(root()).toEqual(before);
          expect(inspectCoreNanoHostTerminalRelease(coreDb, input)).toEqual({ state: 'absent' });
        };
        await held({ ...input, fenceRef: `${input.fenceRef}:wrong` });
        await held({
          ...input,
          coveredScopeRefs: input.coveredScopeRefs.slice(0, -1).concat(qBinding.storageRef),
        });
        await held({ ...input, coveredScopeRefs: input.coveredScopeRefs.slice(0, -1) });

        const storage = (await readFactoryStorageBinding(coreDb, original.storageRef))!;
        const contributor = storage.contributors.find(
          (entry) =>
            entry.threadId === h &&
            entry.attachmentGeneration === storage.attachmentGeneration &&
            entry.workSlotRef === peerSlot
        )!;
        const change = async (
          sql: string,
          key: string,
          old: string | number,
          wrong: string | number | null
        ) => {
          const set = async (value: typeof wrong) =>
            await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
              expect(sqlite.prepare(sql).run(value, key).changes).toBe(1)
            );
          await set(wrong);
          try {
            await held();
          } finally {
            await set(old);
          }
        };
        await change(
          'UPDATE worker_storage_bindings SET attachment_generation=? WHERE storage_ref=?',
          storage.storageRef,
          storage.attachmentGeneration,
          storage.attachmentGeneration + 1
        );
        await change(
          'UPDATE worker_storage_bindings SET current_sandbox_binding_ref=? WHERE storage_ref=?',
          storage.storageRef,
          storage.currentSandboxBindingRef!,
          'wrong-binding'
        );
        await change(
          'UPDATE worker_storage_contributors SET work_slot_ref=? WHERE contributor_ref=?',
          contributor.contributorRef,
          contributor.workSlotRef,
          workSlotRef
        );
        await change(
          'UPDATE worker_storage_contributors SET thread_id=? WHERE contributor_ref=?',
          contributor.contributorRef,
          contributor.threadId,
          r
        );

        // Exercise the real post-commit / lost-ACK worker kill and W8 readback recovery path.
        const kill = getCoreWriteTestSeams().armKillAfterCommitBeforeReply({
          operation: 'nanohost-terminal-release',
        });
        postReleaseCheck = async () => {
          try {
            const killed = await kill.killed;
            await getCoreWriteTestSeams().awaitWorkerExit(killed.hostIncarnation);
            await vi.waitFor(
              () => expect(getCoreWriteTestSeams().isHostIsolated(killed.hostIndex)).toBe(false),
              { timeout: 15_000 }
            );
            await native.refreshPolicy();
            expect(root().exclusionRefs).toEqual([]);
            expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toEqual(storage);
            lostReleaseAcknowledgement = true;
          } finally {
            kill.disarm();
          }
        };
      };
      const handedOff = await finish(handoff, handoffWork).finally(() => {
        onBeforeTerminalScopeRelease = undefined;
      });
      await postReleaseCheck?.();
      expect(lostReleaseAcknowledgement).toBe(true);
      expect(handedOff.retainedStorage).toEqual({
        storageRef: original.storageRef,
        workSlotRef: peerSlot,
        attachmentGeneration: replaced.attachmentGeneration + 1,
      });
      expect(await readFactoryStorageBinding(coreDb, original.storageRef)).toMatchObject({
        state: 'attached',
        targets: replaced.targets,
        currentWorkSlotRef: peerSlot,
        attachmentGeneration: replaced.attachmentGeneration + 1,
      });
      expect(
        native.effects
          .slice(beforeHandoff)
          .map((e) => e.kind)
          .filter((kind) =>
            ['sandbox.delete', 'image.acquire', 'image.inspect', 'sandbox.create'].includes(kind)
          )
      ).toEqual(['sandbox.delete', 'image.acquire', 'image.inspect', 'sandbox.create']);
      const c = await thread('fresh');
      const fresh = await entryFor('fresh', c, freshChoice);
      const freshSession = await finish(fresh, await admit(fresh));
      expect([original.storageRef, qBinding.storageRef]).not.toContain(
        freshSession.retainedStorage!.storageRef
      );
      expect(freshSession.retainedStorage!.workSlotRef).toBe(
        workerStorageDefaultWorkSlotRef(workspaceId, c)
      );
      expect((await readFactoryStorageBinding(coreDb, original.storageRef))?.state).toBe('idle');
      for (const [command] of commands.mock.calls.filter(([c]) => c.operation === 'session.open')) {
        expect(command.body).toMatchObject({ resume: null });
        expect(command.body).not.toHaveProperty('storageRef');
        expect(command.body).not.toHaveProperty('workSlotRef');
      }
    } finally {
      try {
        proceed.resolve();
        for (const join of joins) await join();
        acknowledgement.mockRestore();
        commands.mockRestore();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        workspaceDb.sqlite.close();
        coreDb.sqlite.close();
      } finally {
        fixtureFinished.resolve();
      }
    }
  }, 90_000);

  it.each([false, true])(
    'keeps the triggering Turn queued through predecessor refusal, retirement failure=%s',
    async (retirementFails) => {
      const coreDb = await createNativeFactoryCoreDb('openkit-predecessor-queue-');
      createdRoots.push(coreDb.dataRoot);
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = 'th_00000000-0000-7000-8000-000000000001';
      const launchId = testEntityId('launch', 'as_queued_predecessor');
      try {
        const ownerUserId = ensureLocalUser(coreDb);
        await createDemoStore({ dataRoot: coreDb.dataRoot });
        await shutdownControlStoreWorkerClient();
        recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
        await shutdownControlStoreWorkerClient();
        const store = new FsStore({ dataRoot: coreDb.dataRoot });
        const target = await recordTestNativeRuntimeTarget(coreDb);
        const nativeStorage = await admitTestNativeEnvironmentForRoot(
          coreDb,
          createTestAgentSetup().manifest
        );
        const { owner } = nativeStorage.value;
        store.getWorkspace(workspaceId);
        const workspaceConfigRoot = join(coreDb.dataRoot, 'workspaces', workspaceId, 'config');
        mkdirSync(workspaceConfigRoot, { recursive: true });
        writeFileSync(
          join(workspaceConfigRoot, 'workspace.jsonc'),
          JSON.stringify({
            schemaVersion: 1,
            workspace: {
              name: 'Demo Workspace',
              policy: { mediation: EMPTY_POLICY_DOCUMENT },
            },
          })
        );
        const configManager = createRuntimeConfigManager({ dataRoot: coreDb.dataRoot });
        await configManager.bindNativePolicyPublication(coreDb);

        const makeAudienceAuthorizer = (lineage: {
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly triggerActor: { readonly kind: 'user'; readonly id: string };
          readonly launchId: string;
          readonly packageSnapshotId: string;
          readonly agentId: string;
        }): WorkerStorageAudienceSelection['authorizeContributors'] => {
          return async (listed) => {
            if (!listed.length) return { authorizedContributorRefs: [], proof: null };
            const policy =
              configManager
                .current()
                .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
                .workspace.policy?.mediation ?? EMPTY_POLICY_DOCUMENT;
            const result = await owner.readSnapshot('nanohost.core-workspace-storage-audience', [
              workspaceId,
              lineage,
              policy,
              listed.map((c) => ({
                workspaceId: c.workspaceId,
                threadId: c.threadId,
                contributorRef: c.contributorRef,
              })),
            ]);
            if (result.state !== 'ready') {
              throw new Error(`NanoHost audience read: ${result.reason}`);
            }
            return result.value;
          };
        };

        // Admit a real predecessor run and idle storage volume through owner interfaces.
        const priorTurnId = testEntityId('tu', 'predecessor_queue_prior');
        const priorAttemptId = testEntityId('attempt', priorTurnId);
        const priorTurn = await store.createTurn(
          workspaceId,
          threadId,
          'Prior resident run',
          { kind: 'user', id: ownerUserId },
          null,
          {
            turnId: priorTurnId,
            status: 'pending',
            agentId: 'agent_codex_host',
            executorKind: 'worker',
          }
        );
        const priorPkg = await resolveAgentEnvironmentPackage({
          coreDb,
          captureCoverage: { scope: 'server', value: 'off' },
          agentSetup: createTestAgentSetup(),
          launchId,
          backend: { kind: 'openshell' },
          createdAt: priorTurn.startedAt!,
          triggerActor: { kind: 'user', id: ownerUserId },
          turn: priorTurn,
          turnInput: 'Prior resident run',
          workspaceCwd: null,
          workspaceRoots: [],
        });
        await stageTestResidentWorker(coreDb, {
          workspaceId,
          threadId,
          principalId: ownerUserId,
          agentId: 'agent_codex_host',
          launchId,
          turnId: priorTurnId,
          packageSnapshotId: priorPkg.snapshotId,
          attachStorage: false,
          closeAttempt: false,
        });
        const priorAttachment: AdmittedWorkerStorageAttachment = {
          attemptId: priorAttemptId,
          target,
          readSnapshot: owner.readSnapshot,
          write: owner.writeStorageAttachment,
          expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
        };
        const priorAuth = makeAudienceAuthorizer({
          workspaceId,
          threadId,
          turnId: priorTurnId,
          triggerActor: { kind: 'user', id: ownerUserId },
          launchId,
          packageSnapshotId: priorPkg.snapshotId,
          agentId: 'agent_codex_host',
        });
        const createdVolume = await createAndReserveWorkerStorageAttachment(
          coreDb,
          {
            workspaceId,
            threadId,
            launchId,
            purpose: 'work',
            goalId: null,
            taskId: null,
            responsibleUserId: ownerUserId,
            runtimeTargetId: target.targetId,
            layout: {
              family: 'openkit-worker',
              version: '1',
              platform: { os: 'linux', architecture: 'amd64' },
              uid: 1000,
              gid: 1000,
              workingDirectory: '/tmp/openkit-bootstrap',
              targets: [
                { target: '/openkit/threads' },
                { target: '/sandbox' },
                { target: '/workspace' },
              ],
            },
            ...testVolumeAllocation(target.physicalEpoch!, new Date().toISOString()),
            deploymentId: target.deploymentId,
            authorizeContributors: priorAuth,
          },
          priorAttachment
        );
        const activatedVolume = await activateWorkerStorageAttachment(
          coreDb,
          {
            storageRef: createdVolume.storageRef,
            createOriginPhysicalEpoch: target.physicalEpoch!,
            expectedRevision: createdVolume.revision,
            attachmentGeneration: createdVolume.attachmentGeneration,
            sandboxBindingRef: createdVolume.currentSandboxBindingRef!,
            targets: createdVolume.targets.map((entry) => ({ ...entry, initialized: true })),
          },
          priorAttachment
        );
        const reserved = await releaseWorkerStorageAttachment(
          coreDb,
          {
            storageRef: activatedVolume.storageRef,
            expectedRevision: activatedVolume.revision,
            attachmentGeneration: activatedVolume.attachmentGeneration,
            sandboxBindingRef: activatedVolume.currentSandboxBindingRef!,
            cleanupProved: true,
            proofKind: 'idle-deleted',
            workspaceCleanupReadbackVerified: true,
          },
          owner.releaseIdleSandboxStorage
        );
        const wsDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          await recordAgentEnvironmentPackageSnapshot(wsDb, {
            environmentPackage: priorPkg,
            createdAt: priorTurn.startedAt!,
          });
          const run = admitTestThreadRun(wsDb, threadId, priorTurnId, launchId, {
            harnessKind: 'codex',
            attemptId: priorAttemptId,
            environmentPackageSnapshotId: priorPkg.snapshotId,
            retainedStorage: {
              storageRef: reserved.storageRef,
              workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
              attachmentGeneration: reserved.attachmentGeneration,
            },
          });
          run.report('a'.repeat(64));
          run.finish();
        } finally {
          closeTestCoreDb(wsDb);
        }
        await store.completeTurn(priorTurnId, 'Prior done', 'completed');
        await closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
          attemptId: priorAttemptId,
          noOutstandingEffects: true,
          cause: 'completed',
          now: () => new Date().toISOString(),
        });

        const initialProof = threadProof(coreDb, { workspaceId, threadId });
        expect(initialProof).toMatchObject({ launchId, nativeHandleDigest: 'a'.repeat(64) });

        let visible = true;
        let refused = false;
        const effects: string[] = [];
        const calls: string[] = [];
        let lastPackage: AgentEnvironmentPackage | undefined;
        let lastContext: WorkerGovernanceMaterializationContext | undefined;

        const backend: WorkerGovernanceBackend = {
          id: 'nanohost',
          describeCapabilities: async () => ({
            capabilities: ['container', 'transcript-sink', 'worker-control'],
            dynamicCapabilities: [],
            kind: 'openshell',
            version: '0.0.63',
          }),
          validatePackage: async () => [],
          readThreadHandleLaunch: async () => (visible ? { launchId } : null),
          prepareHarnessContinuity: async (input) => {
            if (input.reuseAllowed) {
              return refused
                ? ('sandbox-replacement-required' as const)
                : ('replacement-required' as const);
            }
            if (!refused) {
              refused = true;
              effects.push('predecessor-close-refused');
              throw new WorkerGovernanceCapacityUnavailableError(
                'Settled predecessor close needs retirement.'
              );
            }
            effects.push('sandbox-retirement');
            if (retirementFails) throw new Error('Sandbox retirement failed.');
            visible = false;
            return 'closed' as const;
          },
          planSession: (pkg) => ({
            launchId: pkg.scope.launchId,
            backendKind: 'openshell',
            backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
            deploymentId: target.deploymentId,
            packageSnapshotId: pkg.snapshotId,
            runtimeTargetId: target.targetId,
            stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
            transientProviderInstanceId: null,
          }),
          materialize: async (pkg, context) => {
            calls.push('materialize');
            lastPackage = pkg;
            lastContext = context;
            await context?.beforeMaterialization?.();
            const attempt = attempts
              .listSchedulerExecutionAttemptsForTurn(coreDb, pkg.scope)
              .find((row) => row.phase === 'open' && row.launchId === pkg.scope.launchId);
            const choice = context?.workerStorageChoice;
            if (!attempt || !context?.sandboxBindingRef || choice?.kind !== 'selected') {
              throw new Error('Successor has no original selected attachment.');
            }
            const authorizeContributors = makeAudienceAuthorizer({
              workspaceId: pkg.scope.workspaceId,
              threadId: pkg.scope.threadId,
              turnId: pkg.scope.turnId,
              triggerActor: { kind: 'user', id: ownerUserId },
              launchId: pkg.scope.launchId,
              packageSnapshotId: pkg.snapshotId,
              agentId: pkg.agent.agentId,
            });
            const attachment: AdmittedWorkerStorageAttachment = {
              attemptId: attempt.attemptId,
              target,
              readSnapshot: owner.readSnapshot,
              write: owner.writeStorageAttachment,
              expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
            };
            const selected = await reserveWorkerStorageAttachment(
              coreDb,
              {
                ...choice,
                ...testVolumeAllocation(
                  target.physicalEpoch!,
                  new Date().toISOString(),
                  context.sandboxBindingRef,
                  backend.planSession(pkg).backendSessionId
                ),
                launchId: pkg.scope.launchId,
                authorizeContributors,
                layout: reserved.layout,
                responsibleUserId: ownerUserId,
                runtimeTargetId: target.targetId,
                threadId: pkg.scope.threadId,
                workspaceId: pkg.scope.workspaceId,
              },
              attachment
            );
            const active = await activateWorkerStorageAttachment(
              coreDb,
              {
                storageRef: selected.storageRef,
                createOriginPhysicalEpoch: target.physicalEpoch!,
                expectedRevision: selected.revision,
                attachmentGeneration: selected.attachmentGeneration,
                sandboxBindingRef: context.sandboxBindingRef,
                targets: selected.targets.map((entry) => ({ ...entry, initialized: true })),
              },
              attachment
            );
            return {
              identity: backend.planSession(pkg),
              materializationEvidence: [],
              workspaceInputs: [],
              retainedStorage: {
                storageRef: active.storageRef,
                workSlotRef: active.currentWorkSlotRef!,
                attachmentGeneration: active.attachmentGeneration,
              },
            };
          },
          prepareLaunch: async (materialization) => {
            calls.push('prepareLaunch');
            const pkg = lastPackage!;
            const attempt = attempts
              .listSchedulerExecutionAttemptsForTurn(coreDb, pkg.scope)
              .find((a) => a.phase === 'open')!;
            const ws = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
            try {
              admitTestThreadRun(ws, pkg.scope.threadId, pkg.scope.turnId, pkg.scope.launchId, {
                attemptId: attempt.attemptId,
                harnessKind: 'codex',
                environmentPackageSnapshotId: pkg.snapshotId,
                retainedStorage: materialization.retainedStorage!,
              });
            } finally {
              closeTestCoreDb(ws);
            }
          },
          submit: async (input) => {
            calls.push('submit');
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
            return {
              credentialCheckValues: {
                sensitiveValues: [
                  ...(lastContext?.sandboxBindingRef ? [lastContext.sandboxBindingRef] : []),
                ],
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
              itemsJsonl: `${JSON.stringify({
                schemaVersion: 1,
                kind: 'item',
                lineage: {
                  workspaceId: pkg.scope.workspaceId,
                  threadId: pkg.scope.threadId,
                  turnId: pkg.scope.turnId,
                  launchId: pkg.scope.launchId,
                  packageSnapshotId: pkg.snapshotId,
                  requestId: pkg.scope.requestId,
                },
                sequence: 1,
                item: {
                  type: 'assistant-message',
                  status: 'completed',
                  text: 'Completed successor after predecessor retirement',
                },
              })}\n`,
            };
          },
          collectWorkspaceChanges: async () => [],
          release: async (input) => {
            const { proof: _proof, ...correlation } = input;
            return {
              ...correlation,
              state: 'released' as const,
              fenceRef: `worker-backend:${input.attemptId}:released`,
            };
          },
          cleanupSession: async () => {},
        };

        const finals = new Map<string, string>();
        const executor = new WorkerGovernanceTurnExecutor({
          now: () => new Date().toISOString(),
          fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
          backend: {
            ...backend,
            collectTranscript: async (snapshotId) => {
              const transcript = await backend.collectTranscript(snapshotId);
              const final = finals.get(snapshotId);
              if (!final) return transcript;
              return {
                ...transcript,
                eventsJsonl: [transcript.eventsJsonl?.trimEnd(), final, '']
                  .filter((line) => line !== undefined)
                  .join('\n'),
              };
            },
          },
          coreDb,
          readNanoHostEnvironment: owner.readSnapshot,
          commitNanoHostCloseout: owner.classifyRecovery,
          async awaitWorkerCompletion(pkg, attemptId) {
            const original = readRetainedNanoHostSubmission(coreDb, attemptId);
            if (!original) throw new Error('Modeled completion has no original Core grant.');
            const lineage = nanoHostWorkerLineage(original);
            const acceptedAt = new Date().toISOString();
            const terminalData = { status: 'completed', stopReason: 'completed' } as const;
            await owner.workerControlFinalStatus({
              lineage,
              sandboxBindingRef: original.lease.grant.bindingRef!,
              tokenHash: 'a'.repeat(64),
              payload: {
                terminalData,
                acceptedAt,
                eventAcceptedAt: acceptedAt,
                sequence: 1,
              },
            });
            const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
              lineage,
            ]);
            if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
            finals.set(
              pkg.snapshotId,
              JSON.stringify(
                buildWorkerCanonicalTerminalEventRecord({
                  lineage,
                  sequence: 1,
                  data: terminalData,
                })
              )
            );
            return accepted;
          },
          async admitNanoHostSubmission({ attemptId, observedAt = new Date().toISOString() }) {
            const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
            if (readRetainedNanoHostSubmission(coreDb, attemptId))
              return { state: 'inspect-original', attempt };
            const anchor = await readAdmittedBackendSession(coreDb, attemptId);
            if (!anchor || anchor.workspaceHandoffState !== 'complete')
              throw new Error('The modeled Worker has no exact admitted materialization.');
            const decision = await owner.firstSubmission({ attemptId, observedAt });
            if (decision.state !== 'admitted-now') return decision;
            await seedTestNanoHostWorkerLaunch(
              coreDb,
              attemptId,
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
              attempt: attempts.requireSchedulerExecutionAttempt(coreDb, attemptId),
            };
          },
        });
        const incomingText = 'Continue after the MCP binding change';
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: 'queue_refused_predecessor',
          requestId: '00000000-0000-4000-8000-000000000291',
          workspaceId,
          threadId,
          turnId: testEntityId('tu', 'turn_binding_change'),
          text: incomingText,
          requestedAgentId: 'agent_codex_host',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        const receiptCreatedAt = new Date().toISOString();
        const receiptScope = { actorId: ownerUserId, workspaceId, threadId };
        await store.createTurn(
          entry.workspaceId,
          entry.threadId,
          incomingText,
          entry.triggerActor,
          undefined,
          {
            turnId: entry.turnId,
            status: 'pending',
            agentId: entry.requestedAgentId,
            executorKind: 'worker',
            commandReceipt: {
              key: commandRequestKey('turn.start', entry.requestId!, receiptScope),
              command: 'turn.start',
              requestId: entry.requestId!,
              scope: receiptScope,
              inputHash: commandInputHash('fixture:binding-change'),
              responseKind: 'turn',
              createdAt: receiptCreatedAt,
              expiresAt: commandRequestExpiresAt(receiptCreatedAt),
            },
          }
        );
        const dispatch = {
          coreDb,
          store,
          turnExecutor: executor,
          executionBackend: executor.executionBackend,
          agentManifests: [createTestAgentSetup().manifest],
          gatewayConfig: createTestGatewayConfig(),
          providerRegistry: new ProviderRegistry([
            {
              baseUrl: 'http://127.0.0.1:11434/v1',
              defaultModel: 'openai/gpt-5.2',
              displayName: 'Scheduler fixture provider',
              id: 'agent-openrouter',
              kind: 'local',
              models: ['openai/gpt-5.2'],
              modelMetadata: { 'openai/gpt-5.2': { temperature: false } },
            },
          ]),
        };
        try {
          expect((await runSchedulerDispatchLoop(dispatch)).terminalResult).toEqual({
            status: 'queued',
            reason: 'backend-busy',
          });
          expect(store.getTurnById(entry.turnId)).toMatchObject({ status: 'pending' });
          expect(store.getTurnLineage(store.getTurnById(entry.turnId))?.launchId).toBeNull();
          expect(visible).toBe(true);
          expect(threadProof(coreDb, { workspaceId, threadId })).toEqual(initialProof);
          expect(calls).toEqual([]);
          const firstAttempt = coreDb.sqlite
            .prepare('SELECT * FROM scheduler_execution_attempts WHERE turn_id = ?')
            .get(entry.turnId) as { attempt_id: string };
          expect(firstAttempt).toMatchObject({
            phase: 'closed',
            disposition: 'not_accepted',
            operation_id: null,
            terminal_cause: 'backend-busy',
          });
          expect(
            coreDb.sqlite
              .prepare('SELECT status FROM scheduler_admission_entries WHERE queue_entry_id = ?')
              .get(entry.queueEntryId)
          ).toEqual({ status: 'queued' });
          const next = runSchedulerDispatchLoop(dispatch);
          if (retirementFails) {
            await expect(next).rejects.toMatchObject({ code: 'recovery_required' });
            expect(store.getTurnById(entry.turnId)).toMatchObject({
              status: 'failed',
              error: { code: 'worker_preparation_failed' },
            });
            expect(calls).toEqual([]);
            await runSchedulerDispatchLoop(dispatch);
            expect(effects).toEqual(['predecessor-close-refused', 'sandbox-retirement']);
          } else {
            expect((await next).startedTurns[0]?.dispatch.entry.turnId).toBe(entry.turnId);
            await vi.waitFor(
              () => expect(store.getTurnById(entry.turnId).status).toBe('completed'),
              {
                timeout: 8_000,
              }
            );
            expect(lastContext?.nativeResume).toEqual({
              digest: 'a'.repeat(64),
              locator: launchId,
            });
            expect(visible).toBe(false);
            expect(store.getTurnLineage(store.getTurnById(entry.turnId))?.launchId).toBe(
              lastPackage!.scope.launchId
            );
            expect(effects).toEqual(['predecessor-close-refused', 'sandbox-retirement']);
            expect(calls.filter((call) => call === 'submit')).toHaveLength(1);
          }
          const attemptRows = coreDb.sqlite
            .prepare('SELECT * FROM scheduler_execution_attempts WHERE turn_id = ? ORDER BY rowid')
            .all(entry.turnId) as { attempt_id: string; turn_id: string; queue_entry_id: string }[];
          expect(attemptRows).toHaveLength(2);
          expect(attemptRows[1]!.attempt_id).not.toBe(firstAttempt.attempt_id);
          expect(attemptRows.map((attempt) => attempt.turn_id)).toEqual([
            entry.turnId,
            entry.turnId,
          ]);
          expect(attemptRows.map((attempt) => attempt.queue_entry_id)).toEqual([
            entry.queueEntryId,
            entry.queueEntryId,
          ]);
          expect(
            store.listThreadTurns(entry.workspaceId, entry.threadId).map((turn) => turn.id)
          ).toEqual([priorTurnId, entry.turnId]);
        } finally {
          await vi.waitFor(() => expect(executor.isTurnExecutionActive(entry.turnId)).toBe(false));
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    }
  );
});
