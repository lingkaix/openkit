// Contract: docs/core/runtime-model.md and docs/core/harness-sessions.md: terminal Harness
// inspection settles after interrupt/final admission without leaking session-static credentials,
// preserves unrecorded ready proofs before cleanup, and resolves unproved cleanup through whole Stop.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readAdmittedResidentWorker,
  readAdmittedSandboxRuntimeRecords,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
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
import { requireWorkerGovernanceBackend } from '../test-support/native-factory-admission.js';
import { publishNativeTaskFixturePolicy } from '../test-support/native-task-admission.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockCreateReceipt,
  stockExactStopProof,
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  openTestNativeCore,
} from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import {
  publishResidentWorkerFinal,
  publishResidentWorkspaceHandoff,
  standardNanoHostImageInspection,
} from '../test-support/worker-supply-resident.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import { createVaultReference } from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  type CreateVaultInjectionReceiptInput,
  createVaultInjectionReceipt,
} from '../vault-injection-receipts.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadataAsync,
} from './agent-environment.js';
import {
  buildSchedulerRetirementSelection,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
} from './execution-attempts.js';
import { commandInputHash } from './idempotent-command.js';
import * as harnessRecords from './nanohost-harness.js';
import { openNanoHostHarnessHandle } from './nanohost-harness.js';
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
import type {
  WorkerGovernanceBackend,
  WorkerGovernanceRuntimeEnvCredential,
} from './worker-governance-backend.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import { workerTurnTerminalPublication } from './worker-turn-failure.js';

describe('worker Harness terminal settlement and unrecorded proof preservation', () => {
  it.each([
    ['codex', 'interrupt'],
    ['codex', 'failed-closeout'],
    ['codex', 'failed-closeout-refused'],
    ['codex', 'completed'],
    ['codex', 'failed-ready'],
    ['codex', 'failed-ready-unrecorded'],
    ['codex', 'unproved-cleanup'],
    ['codex', 'unproved-cleanup-failed'],
    // pi repeats the same purpose body. Only pi+completed has its own Git and digest oracle.
    ['pi', 'completed'],
  ] as const)(
    'settles %s %s before terminal Harness inspection',
    async (adapterId, purpose) => {
      const completed =
        purpose === 'failed-closeout' ||
        purpose === 'failed-closeout-refused' ||
        purpose === 'completed';
      const dataRoot = mkdtempSync(
        join(tmpdir(), `openkit-harness-settle-${adapterId}-${purpose}-`)
      );
      const coreDb = createTestCoreDb(dataRoot);
      const store = new FsStore({ dataRoot });
      const userId = ensureLocalUser(coreDb);
      const workspaceId = testEntityId('ws', `human_gate_${adapterId}_${purpose}`);
      const threadId = testEntityId('th', `human_gate_${adapterId}_${purpose}`);
      const launchId = testEntityId('launch', `as_human_gate_${adapterId}_${purpose}`);
      const turnId = testEntityId('tu', `turn_human_gate_${adapterId}_${purpose}`);
      const attemptId = testEntityId('attempt', `lease_human_gate_${adapterId}_${purpose}`);
      const sandboxBindingRef = `sandbox-binding:resident-session:${adapterId}:${purpose}`;

      const demo = createDemoWorkspaceForUser(userId);
      await store.importWorkspaceSnapshot({
        workspace: {
          ...demo.workspace,
          id: workspaceId,
          counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
        },
        threads: [{ ...demo.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
        turns: [],
        knowledge: [],
        itemRevisions: [],
        artifacts: [],
        turnEvents: [],
        ...notebookImportFixture({
          workspaceId,
          knowledge: [],
          userId,
        }),
      });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
      await shutdownControlStoreWorkerClient();
      await openTestNativeCore(coreDb);

      const baseSetup = createTestAgentSetup({
        adapter: adapterId,
        runtimeVersion: adapterId === 'pi' ? '0.85.1' : '0.153.4',
      });
      const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, baseSetup.manifest);
      const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      const target = await recordTestNativeRuntimeTarget(
        coreDb,
        `target_human_gate_${adapterId}_${purpose}`,
        {
          identityId: `identity_human_gate_${adapterId}_${purpose}`,
          deploymentId,
          physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
          slotCount: 1,
        }
      );

      const vaultUnlockState = createVaultUnlockState({
        backendKind: 'encrypted-file',
        storeDir: join(dataRoot, 'server', 'vault'),
      });
      vaultUnlockState.unlock({ masterKey: Buffer.alloc(32, 31) });

      let fixtureRepositoryPath: string | null = null;
      const interruptReply = Promise.withResolvers<void>();
      let interruptResult: Promise<
        NonNullable<Awaited<ReturnType<typeof dispatchNanoHostHarnessOperation>>>
      > | null = null;
      let stop: Promise<void> | undefined;
      let integrationRef = '';
      let createdIncarnationId = '';
      const effects: NanoHostSessionEffectRequest[] = [];

      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        effects.push(request);
        if (
          (purpose === 'unproved-cleanup-failed' || purpose === 'failed-closeout-refused') &&
          request.kind === 'sandbox.delete'
        ) {
          throw new Error('sandbox delete failed');
        }
        if (request.kind === 'image.acquire') return { digest: `sha256:${'a'.repeat(64)}` };
        if (request.kind === 'image.inspect') return standardNanoHostImageInspection(request);
        if (request.kind === 'sandbox.create') {
          const receipt = stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
          createdIncarnationId = receipt.consumer.incarnationId;
          return receipt.consumer;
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
        if (request.kind === 'bridge.open') {
          const incarnationId = String(request.input.incarnationId);
          const sandboxIdentity = createHash('sha256')
            .update(`${incarnationId}\0${attemptId}`)
            .digest('hex')
            .slice(0, 24);
          integrationRef = `integration-binding-${sandboxIdentity}`;
          return { accepted: true, integrationReady: true, state: 'open' };
        }
        if (request.kind === 'bridge.close') return { state: 'closed' };
        if (request.kind === 'sandbox.delete') {
          return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
        }
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      };

      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: createModeledNanoHostObjectExchange({
          effect: peerEffect,
          sharedLifecycle: {
            coreDb,
            storage: nativeEnv.value,
            targetId: target.targetId,
            identityId: target.identityId,
            deploymentId,
            physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
            connectionGeneration: target.connectionGeneration,
            receiptStoreId: target.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
            reportCleanupStatus: true,
          },
        }),
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('Unexpected semantic route.');
        },
      };

      const wsDb = createTestWorkspaceDb(dataRoot, workspaceId);
      onTestFinished(() => {
        interruptReply.resolve();
        vaultUnlockState.lock();
        closeTestCoreDb(wsDb);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
        if (fixtureRepositoryPath) {
          rmSync(fixtureRepositoryPath, { recursive: true, force: true });
        }
      });

      try {
        const triggerActor = { kind: 'user' as const, id: userId };
        const turnInput = 'Private dispatch credential fixture';
        const turn = await store.createTurn(workspaceId, threadId, turnInput, triggerActor, null, {
          turnId,
          status: 'pending',
          agentId: baseSetup.manifest.id,
          executorKind: 'worker',
          captureCoverage: { scope: 'server', value: 'off' },
          agentAdmission: {
            threadId,
            scopeKind: 'chat',
            scopeRef: threadId,
            originalKey: `chat:${turnId}`,
          },
        });

        let sourceCatalog: Parameters<
          typeof resolveAgentEnvironmentPackage
        >[0]['workspaceDataSourceCatalog'];
        let gitCommit: string | undefined;
        if (adapterId === 'pi' && purpose === 'completed') {
          fixtureRepositoryPath = mkdtempSync(join(tmpdir(), 'n6-comparable-repository-'));
          execFileSync('git', ['init', '--object-format=sha1', fixtureRepositoryPath], {
            stdio: 'ignore',
          });
          execFileSync(
            'git',
            [
              '-C',
              fixtureRepositoryPath,
              '-c',
              'user.name=Fixture',
              '-c',
              'user.email=fixture@example.invalid',
              'commit',
              '--allow-empty',
              '-m',
              'baseline',
            ],
            { stdio: 'ignore' }
          );
          gitCommit = execFileSync('git', ['-C', fixtureRepositoryPath, 'rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim();
          sourceCatalog = {
            schemaVersion: 1,
            requiredFeatures: [],
            extensions: {},
            sources: [
              {
                access: 'read-write',
                allowedSlotKinds: ['worktree'],
                displayName: 'Remote repository',
                extensions: {},
                id: 'main-repo',
                kind: 'git',
                locator: {
                  url: 'https://git.example.test/openkit/repository.git',
                  commit: gitCommit,
                },
                requiredFeatures: [],
                sensitivity: 'internal',
                status: 'active',
                syncHints: {},
              },
            ],
          };
        }

        const buildRuntimeConfig = () => {
          const base = loadRuntimeConfig(dataRoot);
          return createInMemoryRuntimeConfigSnapshot({
            ...base,
            agentManifests: [baseSetup.manifest],
            ...(sourceCatalog
              ? {
                  workspaceDataSourceCatalogs: [
                    {
                      workspaceId,
                      path: 'data-sources.jsonc',
                      catalog: sourceCatalog,
                    },
                  ],
                }
              : {}),
          });
        };
        await publishNativeTaskFixturePolicy(coreDb, buildRuntimeConfig());

        const referenceId = testEntityId('vault', `dispatch-canary-${adapterId}-${purpose}`);
        const grantId = testEntityId('grant', `dispatch-canary-${adapterId}-${purpose}`);
        vaultUnlockState.backend().store({
          referenceId,
          material: 'private-dispatch-env-canary',
          metadata: { ownerScope: 'server' },
        });
        await createVaultReference(coreDb, {
          referenceId,
          ownerScope: 'server',
          displayName: 'Private dispatch credential fixture',
          secretKind: 'github-token',
          backendKind: 'encrypted-file',
          backendLocator: `encrypted-file://server/vault/${referenceId}`,
        });
        await createVaultGrant(coreDb, {
          grantId,
          vaultReferenceId: referenceId,
          ownerScope: 'server',
          targetAgentId: baseSetup.manifest.id,
          targetLaunchId: launchId,
          allowedInjectionPaths: ['runtime-env'],
          lifetime: 'launch',
        });

        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: null,
          requestedAgentId: baseSetup.manifest.id,
          workspaceId,
          threadId,
          turnId,
          text: turnInput,
          triggerActor,
        });

        const runtimeEnvCredentials: WorkerGovernanceRuntimeEnvCredential[] = [];
        const receipts: CreateVaultInjectionReceiptInput[] = [];
        const credSetup = createTestAgentSetup({
          adapter: adapterId,
          agentId: baseSetup.manifest.id,
          runtimeVersion: adapterId === 'pi' ? '0.85.1' : '0.153.4',
          credentialDeclarations: [
            {
              id: 'dispatch-token',
              vaultGrantId: grantId,
              visibility: 'runtime-env',
              targetEnvVarName: 'GITHUB_TOKEN',
            },
          ],
        });
        const setupWithRepo = gitCommit
          ? {
              ...credSetup,
              manifest: {
                ...credSetup.manifest,
                workspace: {
                  inputs: [{ access: 'read-write' as const, id: 'repo', sourceRef: 'main-repo' }],
                },
              },
            }
          : credSetup;

        const resolution: Parameters<typeof resolveAgentEnvironmentPackage>[0] = {
          captureCoverage: { scope: 'server', value: 'off' },
          launchId,
          agentSetup: setupWithRepo,
          backend: { kind: 'openshell' },
          coreDb,
          createdAt: '2026-09-03T00:00:00.000Z',
          now: () => new Date().toISOString(),
          requestId: null,
          triggerActor,
          turn,
          turnInput,
          workspaceCwd: gitCommit ? '/workspace/openkit' : '/workspace',
          workspaceRoots: gitCommit
            ? [
                {
                  access: 'read-write',
                  id: 'repo',
                  sourceCommit: gitCommit,
                  sourceKind: 'remote-git',
                  workerPath: '/workspace/openkit',
                },
              ]
            : [],
          ...(gitCommit ? { workspaceSourceRefs: { repo: 'main-repo' } } : {}),
          ...(sourceCatalog ? { workspaceDataSourceCatalog: sourceCatalog } : {}),
          readRuntimeConfig: buildRuntimeConfig,
          vaultBackend: () => vaultUnlockState.backend(),
          runtimeEnvCredentialSink: (credential) => runtimeEnvCredentials.push(credential),
          credentialReceiptSink: (receipt) => receipts.push(receipt),
        };
        const baseResolved = await resolveAgentEnvironmentPackage({
          coreDb,
          captureCoverage: { scope: 'server', value: 'off' },
          launchId,
          agentSetup: gitCommit
            ? {
                ...baseSetup,
                manifest: {
                  ...baseSetup.manifest,
                  workspace: {
                    inputs: [{ access: 'read-write' as const, id: 'repo', sourceRef: 'main-repo' }],
                  },
                },
              }
            : baseSetup,
          backend: { kind: 'openshell' },
          createdAt: '2026-09-03T00:00:00.000Z',
          requestId: null,
          triggerActor,
          turn,
          turnInput,
          workspaceCwd: gitCommit ? '/workspace/openkit' : '/workspace',
          workspaceRoots: gitCommit
            ? [
                {
                  access: 'read-write',
                  id: 'repo',
                  sourceCommit: gitCommit,
                  sourceKind: 'remote-git',
                  workerPath: '/workspace/openkit',
                },
              ]
            : [],
          ...(gitCommit ? { workspaceSourceRefs: { repo: 'main-repo' } } : {}),
          ...(sourceCatalog ? { workspaceDataSourceCatalog: sourceCatalog } : {}),
          readRuntimeConfig: buildRuntimeConfig,
        });
        const preview = await resolveAgentEnvironmentPackageMetadataAsync(resolution);
        delete baseResolved.runtime.environment;
        const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
          ...baseResolved,
          snapshotId: preview.snapshotId,
          scope: preview.scope,
          credentials: preview.credentials,
          vault: preview.vault,
          extensions: {
            ...baseResolved.extensions,
            openkit: {
              ...(baseResolved.extensions.openkit as Record<string, unknown>),
              workerStorage: {
                workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
              },
            },
          },
        });
        if (adapterId === 'pi' && purpose === 'completed') {
          const canonicalKey = (
            environmentPackage.extensions.openkit as {
              sessionWorkspace: SessionWorkspaceMaterializationPlan;
            }
          ).sessionWorkspace.compatibilityKey.digest;
          expect(environmentPackage.workspace.inputs[0]?.target).toMatch(
            /^\/workspace\/worktrees\//
          );
          expect(environmentPackage.policy.filesystem?.rules).toContainEqual(
            expect.objectContaining({
              id: 'repo',
              workerPath: environmentPackage.workspace.inputs[0]!.target,
            })
          );
          expect(
            planSessionWorkspaceMaterialization({ environmentPackage }).compatibilityKey.digest
          ).not.toBe(canonicalKey);
        }

        await withWorkerWorkspaceMembership(
          coreDb,
          { mode: 'workspace', workspaceId, listMembers: true },
          async () => {
            const created = await createSchedulerExecutionAttemptAsync(coreDb, {
              attemptId,
              entry,
              preparationInput: { admission: entry },
              now: () => new Date().toISOString(),
            });
            await bindSchedulerExecutionAttemptSession(coreDb, {
              attemptId: created.attemptId,
              launchId,
              now: () => new Date().toISOString(),
            });
            const retirementSelection = buildSchedulerRetirementSelection(
              entry,
              environmentPackage,
              null,
              null
            );
            await finalizeSchedulerExecutionAttemptInput(coreDb, {
              attemptId: created.attemptId,
              inputRef: environmentPackage.snapshotId,
              bindingRef: sandboxBindingRef,
              ...(retirementSelection ? { retirementSelection } : {}),
              now: () => new Date().toISOString(),
            });
          }
        );

        const produced = await resolveAgentEnvironmentPackage(resolution);
        environmentPackage.credentials = produced.credentials;
        environmentPackage.vault = produced.vault;

        const runtime = createConfiguredWorkerLifecycleRuntime({
          readRuntimeConfig: buildRuntimeConfig,
          releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
          coreDb,
          store,
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
          vaultBackend: () => vaultUnlockState.backend(),
          env: {},
          nanoHostSessionDispatch: sessionDispatch,
          workerControlGateway: new WorkerControlGateway(),
        });
        const backend = (
          runtime.turnExecutor as unknown as {
            readonly backend: WorkerGovernanceBackend & {
              interruptTurn(snapshotId: string): Promise<void>;
              inspectTerminalHarnessSession(session: unknown): Promise<void>;
              readonly sessions: Map<string, unknown>;
            };
          }
        ).backend;

        const planned = await backend.planSession(environmentPackage);
        await recordAgentEnvironmentPackageSnapshot(wsDb, {
          environmentPackage,
          createdAt: environmentPackage.createdAt,
        });
        const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
        const journalIntents = await prepareWorkerTurnJournalIntents(
          wsDb,
          environmentPackage,
          attempt,
          {
            backendKind: planned.backendKind,
            targetId: planned.runtimeTargetId,
            allocationRef: attempt.bindingRef,
          }
        );
        await store.updateTurn(turnId, { agentId: baseSetup.manifest.id }, { journalIntents });
        await recordWorkerBackendSessionMaterializing(coreDb, {
          identity: planned,
          backendVersion: '0.0.99',
          backendLineage: {
            kind: 'reference',
            imageRef:
              environmentPackage.runtime.image.kind === 'reference'
                ? environmentPackage.runtime.image.ref
                : `sha256:${'a'.repeat(64)}`,
          },
          lineage: { workspaceId, threadId, turnId },
          sandboxBindingRef,
        });

        if (adapterId === 'pi' && purpose === 'completed') {
          for (const digest of [undefined, 'sha256:invalid']) {
            const invalidPackage = structuredClone(environmentPackage);
            const openkit = invalidPackage.extensions.openkit as Record<string, unknown>;
            if (digest === undefined) delete openkit.sessionWorkspace;
            else {
              const plan = openkit.sessionWorkspace as SessionWorkspaceMaterializationPlan;
              plan.compatibilityKey.digest = digest;
            }
            await expect(
              backend.materialize(invalidPackage, {
                sandboxBindingRef,
                dataRoot,
                workspaceRoots: [],
              })
            ).rejects.toThrow();
            expect(effects).toEqual([]);
            expect(
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
            ).toEqual([]);
          }
        }

        const materialization = await backend.materialize(environmentPackage, {
          sandboxBindingRef,
          dataRoot,
          runtimeEnvCredentials,
          workspaceRoots: [],
        });

        const recordedDigests: string[] = [];
        const run = admitTestThreadRun(wsDb, threadId, turnId, launchId, {
          environmentPackageSnapshotId: environmentPackage.snapshotId,
          attemptId,
          harnessKind: adapterId,
          retainedStorage: materialization.retainedStorage!,
        });
        await backend.bindNativeHandleRecorder?.(environmentPackage.snapshotId, async (digest) => {
          if (purpose === 'failed-ready-unrecorded') throw new Error('recorder failed');
          run.report(digest);
          recordedDigests.push(digest);
        });
        expect(effects.some((effect) => effect.kind === 'reference.import')).toBe(false);

        const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
        const writer =
          adapterId === 'pi' && purpose === 'completed' ? owner.harnessTurnLifecycle : undefined;
        if (writer) {
          await publishResidentWorkspaceHandoff(coreDb, environmentPackage, materialization);
        }
        const currentSession = await readAdmittedBackendSession(coreDb, attemptId);
        if (currentSession?.state === 'materializing') {
          await transitionWorkerBackendSessionState(coreDb, {
            attemptId,
            fromState: 'materializing',
            toState: 'materialized',
          });
        }
        if (currentSession && currentSession.workspaceHandoffState !== 'complete') {
          await owner.backendSession({ kind: 'handoff', attemptId });
        }

        let startedTurns = 0;
        let holdInterruptReply = false;
        const interruptDispatched = Promise.withResolvers<void>();
        const dispatch = (input: Parameters<typeof dispatchNanoHostHarnessOperation>[1]) =>
          writer ? writer.dispatch(input) : dispatchNanoHostHarnessOperation(coreDb, input);

        const settleNext = async (
          operation:
            | 'session.open'
            | 'turn.start'
            | 'turn.interrupt'
            | 'session.inspect'
            | 'session.close',
          body: Readonly<Record<string, unknown>>,
          disposition: 'succeeded' | 'refused' = 'succeeded'
        ) => {
          let command: Awaited<ReturnType<typeof dispatchNanoHostHarnessOperation>> = integrationRef
            ? await dispatch({ sandboxIntegrationBindingRef: integrationRef })
            : null;
          for (let i = 0; !command && i < 160; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            if (integrationRef) {
              command = await dispatch({ sandboxIntegrationBindingRef: integrationRef });
            }
          }
          if (!command || command.operation !== operation) {
            throw new Error(`Expected queued ${operation} Harness command.`);
          }
          const wireCommand = await runtime.acceptNanoHostHarnessCommand(command);
          if (operation === 'session.open') {
            expect(effects.some((effect) => effect.kind === 'reference.import')).toBe(true);
            expect(wireCommand.body).toMatchObject({
              capabilityLoopbackCredential: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
              inferenceLoopbackCredential: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
              resume: null,
              runtimeEnvironment: {
                GITHUB_TOKEN: 'private-dispatch-env-canary',
              },
            });
            expect(command.body).not.toHaveProperty('runtimeEnvironment');
            expect(JSON.stringify(effects)).not.toContain('private-dispatch-env-canary');
            const resident = await readAdmittedResidentWorker(coreDb, { workspaceId, threadId });
            const durableSnapshot = JSON.stringify(resident ?? {});
            expect(durableSnapshot).not.toContain('private-dispatch-env-canary');
            expect(durableSnapshot).not.toContain(
              String(wireCommand.body.inferenceLoopbackCredential)
            );
            expect(durableSnapshot).not.toContain(
              String(wireCommand.body.capabilityLoopbackCredential)
            );
          }
          if (operation === 'turn.start') {
            startedTurns += 1;
            expect(
              effects
                .filter((effect) => effect.kind === 'reference.import')
                .map((effect) => effect.input.slot)
            ).toEqual(Array(startedTurns).fill('package-config'));
            expect(command.body).toMatchObject({
              aepRef: `/openkit/sessions/${launchId}/config/package.json`,
              contextRef: `/openkit/sessions/${launchId}/context`,
            });
            expect(wireCommand.body).not.toHaveProperty('runtimeEnvironment');
          }
          if (operation === 'turn.interrupt' && holdInterruptReply) {
            interruptDispatched.resolve();
            await interruptReply.promise;
          }
          const result = {
            body,
            disposition,
            harnessInstanceId: command.harnessInstanceId,
            operationId: command.operationId,
            schemaVersion: 2 as const,
            sequence: command.sequence,
          };
          const timestamp = new Date().toISOString();
          const settlement = writer
            ? await writer.settle({
                result,
                sandboxIntegrationBindingRef: integrationRef,
                timestamp,
              })
            : await settleNanoHostHarnessOperation(coreDb, {
                result,
                sandboxIntegrationBindingRef: integrationRef,
                timestamp,
              });
          if (writer) {
            expect(settlement).toBe('settled');
            await runtime.acceptNanoHostHarnessResult(result, {
              disposition: 'settled',
              completedAt: timestamp,
            });
          } else {
            await runtime.acceptNanoHostHarnessResult(result);
          }
          return command;
        };

        const launch = (async () => {
          await backend.prepareLaunch(materialization, wsDb);
          retainPreparedTestNanoHostSubmission(coreDb, {
            admission: entry,
            attemptId,
            targetId: target.targetId,
            generation: String(target.connectionGeneration),
            observedAt: new Date().toISOString(),
            authorityRefs: [
              entry.queueEntryId,
              commandInputHash({
                runtimeTargetId: target.targetId,
                identityId: target.identityId,
                deploymentId,
                physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
                connectionGeneration: target.connectionGeneration,
                workspaceId,
                threadId,
                launchId,
              }),
            ],
          });
          const submissionAttempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
          return backend.submit({
            ...schedulerExecutionCorrelation(submissionAttempt),
            deadline: submissionAttempt.deadline!,
          });
        })();
        void launch.catch(() => undefined);

        await Promise.race([
          settleNext('session.open', {
            ...(gitCommit
              ? {
                  workspaceGitBaseline: {
                    commit: gitCommit,
                    tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                  },
                }
              : {}),
            maxActiveTurns: 20,
            nativeHandleDigest: null,
            nativeHandleState: 'pending',
            state: 'open',
          }),
          launch,
        ]);
        await Promise.race([
          settleNext('turn.start', {
            nativeHandleDigest: null,
            nativeHandleState: 'pending',
            state: 'started',
          }),
          launch,
        ]);
        await launch;

        for (const receipt of receipts) {
          await createVaultInjectionReceipt(coreDb, receipt);
        }
        const resident = await readAdmittedResidentWorker(coreDb, { workspaceId, threadId });
        expect(resident).toMatchObject({
          id: launchId,
          occupiedTurnId: turnId,
        });

        const readDurableSandbox = async () => {
          const sandboxes = await readAdmittedSandboxRuntimeRecords(coreDb, target.targetId);
          const incarnation = sandboxes[0]?.incarnationId ?? createdIncarnationId;
          return (
            await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
              environmentPackage.snapshotId,
              incarnation,
            ])
          ).durableSandbox;
        };

        if (
          purpose === 'failed-ready-unrecorded' ||
          purpose === 'unproved-cleanup' ||
          purpose === 'unproved-cleanup-failed'
        ) {
          const identity = await backend.planSession(environmentPackage);
          if (purpose === 'failed-ready-unrecorded') {
            let unrecordedState = 'pending';
            const unrecorded = backend
              .inspectTerminalHarnessSession(backend.sessions.get(environmentPackage.snapshotId))
              .then(
                () => {
                  unrecordedState = 'resolved';
                },
                (error) => {
                  unrecordedState = 'rejected';
                  throw error;
                }
              );
            void unrecorded.catch(() => undefined);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(unrecordedState).toBe('pending');
            await settleNext('session.inspect', {
              childState: 'running',
              cleanupState: 'clean',
              nativeHandleDigest: 'a'.repeat(64),
              nativeHandleState: 'ready',
              state: 'failed',
            });
            await expect(unrecorded).rejects.toThrow(/recorder failed/);
            const readyHandles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
              sandboxBindingRef,
            ]);
            expect(readyHandles.map((h) => h.nativeHandleDigest)).toEqual(['a'.repeat(64)]);
            await expect(backend.cleanupSession(identity)).rejects.toThrow(/could not be recorded/);
            expect(
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
            ).toHaveLength(1);
            expect((await readDurableSandbox())?.cleanupState).toBe('clean');
            expect(effects.map((effect) => effect.kind)).not.toContain('bridge.close');
            expect(effects.map((effect) => effect.kind)).not.toContain('sandbox.delete');
            expect(backend.sessions.has(environmentPackage.snapshotId)).toBe(true);
            return;
          }

          const stopUnproved = backend.interruptTurn(environmentPackage.snapshotId);
          await settleNext('turn.interrupt', { reasonCode: 'cleanup_required' }, 'refused');
          await expect(stopUnproved).rejects.toThrow(/turn.interrupt refused: cleanup_required/);

          const cleanupUnproved = backend.cleanupSession(identity);
          if (purpose === 'unproved-cleanup-failed') {
            await expect(cleanupUnproved).rejects.toThrow(/sandbox delete failed/);
            expect(await readDurableSandbox()).toMatchObject({
              lifecycleState: 'closing',
              drainState: 'draining',
            });
            expect(
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.thread-handle', [
                { workspaceId, threadId },
              ])
            ).not.toBeNull();
          } else {
            await cleanupUnproved;
            expect(
              await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
            ).toEqual([]);
            expect((await readDurableSandbox())?.lifecycleState).toBe('stopped');
          }
          expect(effects.map((effect) => effect.kind)).toEqual([
            'image.acquire',
            'image.inspect',
            'sandbox.create',
            'bridge.open',
            'reference.import',
            'workspace.collect',
            'workspace.collect',
            'bridge.close',
            'sandbox.delete',
          ]);
          return;
        }

        holdInterruptReply = !completed;
        stop = completed ? Promise.resolve() : backend.interruptTurn(environmentPackage.snapshotId);
        void stop.catch(() => undefined);
        interruptResult = completed ? null : settleNext('turn.interrupt', { state: 'interrupted' });
        if (interruptResult) await Promise.race([interruptDispatched.promise, interruptResult]);

        await publishResidentWorkerFinal(coreDb, attemptId, {
          status: completed ? 'completed' : 'interrupted',
          stopReason: completed ? 'completed' : 'aborted',
          evidenceManifestDigests: {},
        });

        let inspectionState = 'pending';
        const inspection = backend
          .inspectTerminalHarnessSession(backend.sessions.get(environmentPackage.snapshotId))
          .then(
            () => {
              inspectionState = 'resolved';
            },
            (error) => {
              inspectionState = 'rejected';
              throw error;
            }
          );
        void inspection.catch(() => undefined);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(inspectionState).toBe('pending');
        let interruptSequence: number | undefined;
        if (!completed) {
          interruptReply.resolve();
          const interrupt = await interruptResult!;
          expect(interrupt.body).toMatchObject({
            launchId,
            leaseId: attemptId,
            purpose: 'interrupt',
            turnId,
          });
          interruptSequence = interrupt.sequence;
        }
        await stop;

        const readyFailed = purpose === 'failed-ready';
        const inspected = await settleNext('session.inspect', {
          childState: 'running',
          cleanupState: 'clean',
          nativeHandleDigest: completed || readyFailed ? 'a'.repeat(64) : null,
          nativeHandleState: completed || readyFailed ? 'ready' : 'pending',
          state: readyFailed ? 'failed' : 'open',
        });
        if (interruptSequence !== undefined) expect(inspected.sequence).toBe(interruptSequence + 1);
        await inspection;
        expect(inspectionState).toBe('resolved');
        expect(backend.sessions.get(environmentPackage.snapshotId)).toMatchObject({
          nativeSessionReusable: false,
          terminalInspectionComplete: true,
        });
        expect(recordedDigests).toEqual(
          completed || purpose === 'failed-ready' ? ['a'.repeat(64)] : []
        );

        const identity = await backend.planSession(environmentPackage);
        const cleanupPromise =
          purpose === 'failed-closeout' || purpose === 'failed-closeout-refused'
            ? backend.cleanupSession(identity, { failedCloseout: true })
            : backend.cleanupSession(identity);
        if (purpose === 'failed-closeout-refused') {
          await expect(cleanupPromise).rejects.toThrow(/sandbox delete failed/);
          expect(await readDurableSandbox()).toMatchObject({
            lifecycleState: 'closing',
            drainState: 'draining',
          });
        } else {
          await cleanupPromise;
        }

        const retainedBinding = purpose === 'failed-closeout-refused';
        const remainingHandles = await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [
          sandboxBindingRef,
        ]);
        expect(remainingHandles).toHaveLength(retainedBinding ? 1 : 0);
        if (retainedBinding) {
          const harnessInstanceId = remainingHandles[0]!.harnessInstanceId;
          await expect(
            openNanoHostHarnessHandle(owner, {
              bindingCompatibilityKey: 'e'.repeat(64),
              launchId: testEntityId('launch', 'as_human_gate_next'),
              harnessHandleId: 'binding_human_gate_next',
              effectiveSetupGeneration: 1,
              harnessInstanceId,
              threadId,
              timestamp: '2026-09-17T00:00:02.000Z',
              workspaceId,
            })
          ).rejects.toThrow('NanoHost Harness is not accepting new work.');
        }

        expect(effects.map((effect) => effect.kind)).toEqual([
          'image.acquire',
          'image.inspect',
          'sandbox.create',
          'bridge.open',
          'reference.import',
          'workspace.collect',
          'workspace.collect',
          'bridge.close',
          'sandbox.delete',
        ]);
        const finalSandbox = await readDurableSandbox();
        if (retainedBinding) {
          expect(finalSandbox?.lifecycleState).not.toBe('stopped');
        } else {
          expect(finalSandbox?.lifecycleState).toBe('stopped');
        }
        if (purpose === 'failed-ready') {
          expect(readThreadResumeProof(wsDb, workspaceId, threadId)).toMatchObject({
            launchId,
            turnId,
            nativeHandleDigest: 'a'.repeat(64),
            retainedStorage: materialization.retainedStorage,
          });
        }
      } finally {
        interruptReply.resolve();
        await Promise.allSettled([interruptResult, stop]);
      }
    },
    60_000
  );

  it.each(['codex'] as const)(
    'keeps a ready %s session.open proof when recording fails, then hands it off before cleanup',
    async (adapterId) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-ready-open-${adapterId}-`));
      const coreDb = createTestCoreDb(dataRoot);
      const store = new FsStore({ dataRoot });
      const userId = ensureLocalUser(coreDb);
      const workspaceId = testEntityId('ws', `ready_open_${adapterId}`);
      const threadId = testEntityId('th', `ready_open_${adapterId}`);
      const launchId = testEntityId('launch', `as_ready_open_${adapterId}`);
      const turnId = testEntityId('tu', `turn_ready_open_${adapterId}`);
      const attemptId = testEntityId('attempt', `lease_ready_open_${adapterId}`);
      const sandboxBindingRef = `sandbox-binding:ready-open:${adapterId}`;
      const readyDigest = 'a'.repeat(64);

      const demo = createDemoWorkspaceForUser(userId);
      await store.importWorkspaceSnapshot({
        workspace: {
          ...demo.workspace,
          id: workspaceId,
          counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
        },
        threads: [{ ...demo.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
        turns: [],
        knowledge: [],
        itemRevisions: [],
        artifacts: [],
        turnEvents: [],
        ...notebookImportFixture({
          workspaceId,
          knowledge: [],
          userId,
        }),
      });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
      await shutdownControlStoreWorkerClient();
      await openTestNativeCore(coreDb);

      const setup = createTestAgentSetup({ adapter: adapterId, runtimeVersion: '0.153.4' });
      const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
      const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
      const target = await recordTestNativeRuntimeTarget(coreDb, `target_ready_open_${adapterId}`, {
        identityId: `identity_ready_open_${adapterId}`,
        deploymentId,
        physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        slotCount: 1,
      });

      const buildRuntimeConfig = () =>
        createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(dataRoot),
          agentManifests: [setup.manifest],
        });
      await publishNativeTaskFixturePolicy(coreDb, buildRuntimeConfig());

      let integrationRef = '';
      let _createdIncarnationId = '';
      const effects: NanoHostSessionEffectRequest[] = [];
      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        effects.push(request);
        if (request.kind === 'image.acquire') return { digest: `sha256:${'a'.repeat(64)}` };
        if (request.kind === 'image.inspect') return standardNanoHostImageInspection(request);
        if (request.kind === 'sandbox.create') {
          const receipt = stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
          _createdIncarnationId = receipt.consumer.incarnationId;
          return receipt.consumer;
        }
        if (request.kind === 'bridge.open') {
          const incarnationId = String(request.input.incarnationId);
          const sandboxIdentity = createHash('sha256')
            .update(`${incarnationId}\0${attemptId}`)
            .digest('hex')
            .slice(0, 24);
          integrationRef = `integration-binding-${sandboxIdentity}`;
          return { accepted: true, integrationReady: true, state: 'open' };
        }
        if (request.kind === 'bridge.close') return { state: 'closed' };
        if (request.kind === 'sandbox.delete') {
          return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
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
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      };

      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: createModeledNanoHostObjectExchange({
          effect: peerEffect,
          sharedLifecycle: {
            coreDb,
            storage: nativeEnv.value,
            targetId: target.targetId,
            identityId: target.identityId,
            deploymentId,
            physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
            connectionGeneration: target.connectionGeneration,
            receiptStoreId: target.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
            reportCleanupStatus: true,
          },
        }),
        async poll() {
          return null;
        },
        async result() {},
        async route() {
          throw new Error('Unexpected semantic route.');
        },
      };

      const wsDb = createTestWorkspaceDb(dataRoot, workspaceId);
      onTestFinished(() => {
        closeTestCoreDb(wsDb);
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      });

      const triggerActor = { kind: 'user' as const, id: userId };
      const turnInput = 'Ready session.open proof';
      const turn = await store.createTurn(workspaceId, threadId, turnInput, triggerActor, null, {
        turnId,
        status: 'pending',
        agentId: setup.manifest.id,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId,
          scopeKind: 'chat',
          scopeRef: threadId,
          originalKey: `chat:${turnId}`,
        },
      });
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: null,
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId,
        turnId,
        text: turnInput,
        triggerActor,
      });

      const resolved = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: setup,
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        createdAt: '2026-09-06T00:00:00.000Z',
        launchId,
        requestId: null,
        triggerActor,
        turn,
        turnInput,
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      delete resolved.runtime.environment;
      const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
        ...resolved,
        snapshotId: `snapshot_ready_open_${adapterId}`,
        extensions: {
          ...resolved.extensions,
          openkit: {
            ...(resolved.extensions.openkit as Record<string, unknown>),
            workerStorage: {
              workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
            },
          },
        },
      });

      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId, listMembers: true },
        async () => {
          const created = await createSchedulerExecutionAttemptAsync(coreDb, {
            attemptId,
            entry,
            preparationInput: { admission: entry },
            now: () => new Date().toISOString(),
          });
          await bindSchedulerExecutionAttemptSession(coreDb, {
            attemptId: created.attemptId,
            launchId,
            now: () => new Date().toISOString(),
          });
          await finalizeSchedulerExecutionAttemptInput(coreDb, {
            attemptId: created.attemptId,
            inputRef: environmentPackage.snapshotId,
            bindingRef: sandboxBindingRef,
            now: () => new Date().toISOString(),
          });
        }
      );

      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store,
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
        readRuntimeConfig: buildRuntimeConfig,
        env: {},
        nanoHostSessionDispatch: sessionDispatch,
        workerControlGateway: new WorkerControlGateway(),
      });
      const backend = (
        runtime.turnExecutor as unknown as {
          readonly backend: WorkerGovernanceBackend & {
            readonly sessions: Map<string, unknown>;
          };
        }
      ).backend;

      const planned = await backend.planSession(environmentPackage);
      await recordAgentEnvironmentPackageSnapshot(wsDb, {
        environmentPackage,
        createdAt: environmentPackage.createdAt,
      });
      const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
      const journalIntents = await prepareWorkerTurnJournalIntents(
        wsDb,
        environmentPackage,
        attempt,
        {
          backendKind: planned.backendKind,
          targetId: planned.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        }
      );
      await store.updateTurn(turnId, { agentId: setup.manifest.id }, { journalIntents });
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: planned,
        backendVersion: '0.0.99',
        backendLineage: {
          kind: 'reference',
          imageRef:
            environmentPackage.runtime.image.kind === 'reference'
              ? environmentPackage.runtime.image.ref
              : `sha256:${'a'.repeat(64)}`,
        },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });

      const materialization = await backend.materialize(environmentPackage, {
        sandboxBindingRef,
        dataRoot,
        workspaceRoots: [],
      });
      await backend.bindNativeHandleRecorder?.(environmentPackage.snapshotId, () => {
        throw new Error('recorder failed');
      });

      const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
      const currentSession = await readAdmittedBackendSession(coreDb, attemptId);
      if (currentSession?.state === 'materializing') {
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
      }
      if (currentSession && currentSession.workspaceHandoffState !== 'complete') {
        await owner.backendSession({ kind: 'handoff', attemptId });
      }

      const launch = (async () => {
        await backend.prepareLaunch(materialization, wsDb);
        retainPreparedTestNanoHostSubmission(coreDb, {
          admission: entry,
          attemptId,
          targetId: target.targetId,
          generation: String(target.connectionGeneration),
          observedAt: new Date().toISOString(),
          authorityRefs: [
            entry.queueEntryId,
            commandInputHash({
              runtimeTargetId: target.targetId,
              identityId: target.identityId,
              deploymentId,
              physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
              connectionGeneration: target.connectionGeneration,
              workspaceId,
              threadId,
              launchId,
            }),
          ],
        });
        const submissionAttempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
        return backend.submit({
          ...schedulerExecutionCorrelation(submissionAttempt),
          deadline: submissionAttempt.deadline!,
        });
      })();
      void launch.catch(() => undefined);

      let command = integrationRef
        ? await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          })
        : null;
      for (let i = 0; !command && i < 160; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (integrationRef) {
          command = await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          });
        }
      }
      if (!command || command.operation !== 'session.open') {
        throw new Error('Expected queued session.open Harness command.');
      }
      expect(command.body).toMatchObject({ resume: null });
      await runtime.acceptNanoHostHarnessCommand(command);
      const result = {
        body: {
          maxActiveTurns: 20,
          nativeHandleDigest: readyDigest,
          nativeHandleState: 'ready',
          state: 'open',
        },
        disposition: 'succeeded' as const,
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
      await expect(launch).rejects.toThrow(/recorder failed/);

      expect(
        (
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
        ).map((h) => h.nativeHandleDigest)
      ).toEqual([readyDigest]);

      const identity = await backend.planSession(environmentPackage);
      await expect(backend.cleanupSession(identity)).rejects.toThrow(/could not be recorded/);
      expect(
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.ready-handles', [sandboxBindingRef])
      ).toHaveLength(1);
      const sandboxes = await readAdmittedSandboxRuntimeRecords(coreDb, target.targetId);
      const durableSandbox = (
        await readAdmittedNanoHostNamed(coreDb, 'nanohost.durable-sandbox', [
          environmentPackage.snapshotId,
          sandboxes[0]!.incarnationId,
        ])
      ).durableSandbox;
      expect(durableSandbox?.cleanupState).toBe('clean');
      expect(effects.map((effect) => effect.kind)).not.toContain('bridge.close');
      expect(effects.map((effect) => effect.kind)).not.toContain('sandbox.delete');
      expect(backend.sessions.has(environmentPackage.snapshotId)).toBe(true);

      const recordedDigests: string[] = [];
      await backend.bindNativeHandleRecorder?.(environmentPackage.snapshotId, (digest) => {
        recordedDigests.push(digest);
      });
      expect(recordedDigests).toEqual([readyDigest]);
      await backend.cleanupSession(identity);
      expect(backend.sessions.has(environmentPackage.snapshotId)).toBe(false);
      expect(effects.map((effect) => effect.kind)).toContain('bridge.close');
      expect(effects.map((effect) => effect.kind)).toContain('sandbox.delete');
      expect(recordedDigests).toEqual([readyDigest]);
    },
    60_000
  );

  async function prepareTerminalInspectionSession(options: {
    readonly label: string;
    readonly proved: string | null;
    readonly resume: string | null;
    readonly bindRecorder: boolean;
  }) {
    const dataRoot = mkdtempSync(join(tmpdir(), `openkit-term-inspect-${options.label}-`));
    const coreDb = createTestCoreDb(dataRoot);
    await openTestNativeCore(coreDb);
    const userId = ensureLocalUser(coreDb);
    const workspaceId = testEntityId('ws', `ws_term_${options.label}`);
    const threadId = testEntityId('th', `th_term_${options.label}`);
    const launchId = testEntityId('launch', `as_term_${options.label}`);
    const turnId1 = testEntityId('tu', `tu_term_${options.label}_1`);
    const attemptId1 = testEntityId('attempt', `att_term_${options.label}_1`);
    const sandboxBindingRef = `binding_term_${options.label}`;
    const store = new FsStore({ dataRoot });
    const demo = createDemoWorkspaceForUser(userId);
    await store.importWorkspaceSnapshot({
      workspace: {
        ...demo.workspace,
        id: workspaceId,
        counts: { threadCount: 1, artifactCount: 0, knowledgeEntryCount: 0 },
      },
      threads: [{ ...demo.thread, id: threadId, owner: { kind: 'workspace', workspaceId } }],
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
      ...notebookImportFixture({
        knowledge: [],
        userId,
        instructionReference: `term-inspect:${options.label}`,
      }),
    });
    await shutdownControlStoreWorkerClient();
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId: userId, workspaceId });
    await shutdownControlStoreWorkerClient();
    await openTestNativeCore(coreDb);

    const setup = createTestAgentSetup({ adapter: 'codex' });
    const nativeEnv = await admitTestNativeEnvironmentForRoot(coreDb, setup.manifest);
    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const target = await recordTestNativeRuntimeTarget(coreDb, `target_term_${options.label}`, {
      identityId: `identity_term_${options.label}`,
      deploymentId,
      physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    });
    const buildRuntimeConfig = () =>
      createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [setup.manifest],
      });
    await publishNativeTaskFixturePolicy(coreDb, buildRuntimeConfig());

    let integrationRef = '';
    const effects: NanoHostSessionEffectRequest[] = [];
    const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
      effects.push(request);
      if (request.kind === 'image.acquire') return { digest: `sha256:${'a'.repeat(64)}` };
      if (request.kind === 'image.inspect') return standardNanoHostImageInspection(request);
      if (request.kind === 'sandbox.create') {
        return stockCreateReceipt(request.input, TEST_NANOHOST_PHYSICAL_EPOCH).consumer;
      }
      if (request.kind === 'bridge.open') {
        const incarnationId = String(request.input.incarnationId);
        const sandboxIdentity = createHash('sha256')
          .update(`${incarnationId}\0${attemptId1}`)
          .digest('hex')
          .slice(0, 24);
        integrationRef = `integration-binding-${sandboxIdentity}`;
        return { accepted: true, integrationReady: true, state: 'open' };
      }
      if (request.kind === 'bridge.close') return { state: 'closed' };
      if (request.kind === 'sandbox.delete') {
        return stockExactStopProof(request.input, TEST_NANOHOST_PHYSICAL_EPOCH);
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
      throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
    };
    const sessionDispatch: NanoHostSessionDispatch = {
      effect: async (requestOrConnection, carriedRequest) =>
        peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
      objectExchange: createModeledNanoHostObjectExchange({
        effect: peerEffect,
        sharedLifecycle: {
          coreDb,
          storage: nativeEnv.value,
          targetId: target.targetId,
          identityId: target.identityId,
          deploymentId,
          physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
          connectionGeneration: target.connectionGeneration,
          receiptStoreId: target.receiptStoreId ?? TEST_CREATE_RECEIPT_STORE_ID,
          reportCleanupStatus: true,
        },
      }),
      async poll() {
        return null;
      },
      async result() {},
      async route() {
        throw new Error('Unexpected semantic route.');
      },
    };
    const wsDb = createTestWorkspaceDb(dataRoot, workspaceId);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(wsDb);
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    });

    const runtime = createConfiguredWorkerLifecycleRuntime({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      coreDb,
      store,
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      nanoHostRecovery: testNanoHostRecoveryJoins(nativeEnv),
      readRuntimeConfig: buildRuntimeConfig,
      env: {},
      nanoHostSessionDispatch: sessionDispatch,
      workerControlGateway: new WorkerControlGateway(),
    });
    const backend = requireWorkerGovernanceBackend(runtime.turnExecutor.executionBackend);
    const settleNext = async (
      expectedOperation: string,
      body: Record<string, unknown>,
      disposition: 'succeeded' | 'refused' = 'succeeded'
    ) => {
      let command = integrationRef
        ? await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          })
        : null;
      for (let i = 0; !command && i < 160; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (integrationRef) {
          command = await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          });
        }
      }
      if (!command || command.operation !== expectedOperation) {
        throw new Error(
          `Expected queued ${expectedOperation} Harness command, got ${command?.operation ?? 'none'}.`
        );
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
      return command;
    };

    const workSlotRef = workerStorageDefaultWorkSlotRef(workspaceId, threadId);
    const triggerActor = { kind: 'user' as const, id: userId };
    const prepareTurn = async (
      turnId: string,
      attemptId: string,
      snapshotId: string,
      reuseBackendSessionId?: string
    ) => {
      const turnInput = `Terminal inspect ${snapshotId}`;
      const turn = await store.createTurn(workspaceId, threadId, turnInput, triggerActor, null, {
        turnId,
        status: 'pending',
        agentId: setup.manifest.id,
        executorKind: 'worker',
        captureCoverage: { scope: 'server', value: 'off' },
        agentAdmission: {
          threadId,
          scopeKind: 'chat',
          scopeRef: threadId,
          originalKey: `chat:${turnId}`,
        },
      });
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${attemptId}`,
        requestId: null,
        requestedAgentId: setup.manifest.id,
        workspaceId,
        threadId,
        turnId,
        text: turnInput,
        triggerActor,
      });
      const resolved = await resolveAgentEnvironmentPackage({
        coreDb,
        agentSetup: setup,
        backend: { kind: 'openshell' },
        captureCoverage: { scope: 'server', value: 'off' },
        createdAt: '2026-09-06T00:00:00.000Z',
        launchId,
        requestId: null,
        triggerActor,
        turn,
        turnInput,
        workspaceCwd: '/workspace',
        workspaceRoots: [],
      });
      delete resolved.runtime.environment;
      const environmentPackage: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
        ...resolved,
        snapshotId,
        extensions: {
          ...resolved.extensions,
          openkit: {
            ...(resolved.extensions.openkit as Record<string, unknown>),
            workerStorage: { workSlotRef },
          },
        },
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId, listMembers: true },
        async () => {
          const created = await createSchedulerExecutionAttemptAsync(coreDb, {
            attemptId,
            entry,
            preparationInput: { admission: entry },
            now: () => new Date().toISOString(),
          });
          await bindSchedulerExecutionAttemptSession(coreDb, {
            attemptId: created.attemptId,
            launchId,
            now: () => new Date().toISOString(),
          });
          await finalizeSchedulerExecutionAttemptInput(coreDb, {
            attemptId: created.attemptId,
            inputRef: environmentPackage.snapshotId,
            bindingRef: sandboxBindingRef,
            now: () => new Date().toISOString(),
          });
        }
      );
      const plannedRaw = await backend.planSession(environmentPackage);
      const planned = reuseBackendSessionId
        ? { ...plannedRaw, backendSessionId: reuseBackendSessionId }
        : plannedRaw;
      await recordAgentEnvironmentPackageSnapshot(wsDb, {
        environmentPackage,
        createdAt: environmentPackage.createdAt,
      });
      const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
      const journalIntents = await prepareWorkerTurnJournalIntents(
        wsDb,
        environmentPackage,
        attempt,
        {
          backendKind: planned.backendKind,
          targetId: planned.runtimeTargetId,
          allocationRef: attempt.bindingRef,
        }
      );
      await store.updateTurn(turnId, { agentId: setup.manifest.id }, { journalIntents });
      await recordWorkerBackendSessionMaterializing(coreDb, {
        identity: planned,
        backendVersion: '0.0.99',
        backendLineage: {
          kind: 'reference',
          imageRef:
            environmentPackage.runtime.image.kind === 'reference'
              ? environmentPackage.runtime.image.ref
              : `sha256:${'a'.repeat(64)}`,
        },
        lineage: { workspaceId, threadId, turnId },
        sandboxBindingRef,
      });
      return { entry, environmentPackage, planned };
    };

    const recordedDigests: string[] = [];
    const recordedStorages: unknown[] = [];
    const turn1 = await prepareTurn(turnId1, attemptId1, `snapshot_term_${options.label}_1`);
    const mat1 = await backend.materialize(turn1.environmentPackage, {
      sandboxBindingRef,
      dataRoot,
      workspaceRoots: [],
    });
    if (options.bindRecorder && options.resume === null) {
      await backend.bindNativeHandleRecorder?.(
        turn1.environmentPackage.snapshotId,
        (digest, storage) => {
          recordedDigests.push(digest);
          recordedStorages.push(storage);
        }
      );
    }
    const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
    const markHandedOff = async (attemptId: string) => {
      const currentSession = await readAdmittedBackendSession(coreDb, attemptId);
      if (currentSession?.state === 'materializing') {
        await transitionWorkerBackendSessionState(coreDb, {
          attemptId,
          fromState: 'materializing',
          toState: 'materialized',
        });
      }
      if (currentSession && currentSession.workspaceHandoffState !== 'complete') {
        await owner.backendSession({ kind: 'handoff', attemptId });
      }
    };
    await markHandedOff(attemptId1);

    const openLaunch = backend.prepareLaunch(mat1, wsDb);
    await settleNext('session.open', {
      maxActiveTurns: 20,
      nativeHandleDigest: options.proved,
      nativeHandleState: options.proved ? 'ready' : 'pending',
      state: 'open',
    });
    await openLaunch;

    let activeTurn = turn1;
    let activeAttemptId = attemptId1;
    if (options.resume !== null) {
      // Carry nativeResume onto a second Turn sharing the unproved pending binding.
      const closingAttempt1 = await markSchedulerExecutionAttemptClosing(coreDb, {
        attemptId: attemptId1,
        cause: 'worker-failed',
        outcomeRef: `turn:${turnId1}:failed`,
        now: () => new Date().toISOString(),
      });
      await closeSchedulerExecutionAttemptWithFence(coreDb, {
        correlation: schedulerExecutionCorrelation(closingAttempt1),
        fenceRef: `fence:${attemptId1}`,
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
        now: () => new Date().toISOString(),
      });
      await store.completeTurn(
        turnId1,
        {
          status: 'failed',
          error: {
            code: 'worker_failed',
            message: 'Initial unproved Turn ended without completion.',
          },
          completedAt: new Date().toISOString(),
        },
        {
          ...(await workerTurnTerminalPublication(
            { dataRoot, workspaceId },
            turnId1,
            'failed',
            attemptId1
          )),
          requestId: null,
          stopReason: 'error',
        }
      );
      const turnId2 = testEntityId('tu', `tu_term_${options.label}_2`);
      const attemptId2 = testEntityId('attempt', `att_term_${options.label}_2`);
      const turn2 = await prepareTurn(
        turnId2,
        attemptId2,
        `snapshot_term_${options.label}_2`,
        turn1.planned.backendSessionId
      );
      await backend.materialize(turn2.environmentPackage, {
        sandboxBindingRef,
        dataRoot,
        workspaceRoots: [],
        nativeResume: {
          digest: options.resume,
          locator: testEntityId('launch', 'as_factory_predecessor'),
        },
      });
      if (options.bindRecorder) {
        await backend.bindNativeHandleRecorder?.(
          turn2.environmentPackage.snapshotId,
          (digest, storage) => {
            recordedDigests.push(digest);
            recordedStorages.push(storage);
          }
        );
      }
      await markHandedOff(attemptId2);
      activeTurn = turn2;
      activeAttemptId = attemptId2;
    }

    if (options.resume === null) {
      retainPreparedTestNanoHostSubmission(coreDb, {
        admission: activeTurn.entry,
        attemptId: activeAttemptId,
        targetId: target.targetId,
        generation: String(target.connectionGeneration),
        observedAt: new Date().toISOString(),
        authorityRefs: [
          activeTurn.entry.queueEntryId,
          commandInputHash({
            runtimeTargetId: target.targetId,
            identityId: target.identityId,
            deploymentId,
            physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
            connectionGeneration: target.connectionGeneration,
            workspaceId,
            threadId,
            launchId,
          }),
        ],
      });
      const submissionAttempt = requireSchedulerExecutionAttempt(coreDb, activeAttemptId);
      const submitTurn = backend.submit({
        ...schedulerExecutionCorrelation(submissionAttempt),
        deadline: submissionAttempt.deadline!,
      });
      await settleNext('turn.start', {
        nativeHandleDigest: options.proved,
        nativeHandleState: options.proved ? 'ready' : 'pending',
        state: 'started',
      });
      await submitTurn;
    }

    const storageBinding = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.sandbox-storage', [
      sandboxBindingRef,
    ]))!;
    recordedDigests.length = 0;
    recordedStorages.length = 0;
    const queue = vi.spyOn(harnessRecords, 'queueNanoHostHarnessOperation');
    onTestFinished(() => {
      queue.mockRestore();
    });
    return {
      coreDb,
      backend,
      effects,
      get operations() {
        return queue.mock.calls.map(([, input]) => input.operation);
      },
      recordedDigests,
      recordedStorages,
      expectedStorage: {
        attachmentGeneration: storageBinding.attachmentGeneration,
        storageRef: storageBinding.storageRef,
        workSlotRef,
      },
      sandboxBindingRef,
      snapshotId: activeTurn.environmentPackage.snapshotId,
      identity: activeTurn.planned,
      settleNext,
    };
  }

  it.each([
    {
      expected: true,
      inspection: { cleanupState: 'clean', digest: 'a'.repeat(64), state: 'open' },
      name: 'keeps a proved binding reusable after an unsuccessful later Turn',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'b'.repeat(64), state: 'open' },
      name: 'refuses reuse when the handle digest changed',
      proved: 'a'.repeat(64),
      recorded: [],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: null, state: 'open' },
      name: 'refuses reuse of a first Turn that ended without completion or proof',
      proved: null,
      recorded: [],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'c'.repeat(64), state: 'open' },
      name: 'records the proof of a first Turn that ended without completion but refuses reuse',
      proved: null,
      recorded: ['c'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'pending', digest: 'a'.repeat(64), state: 'failed' },
      name: 'refuses reuse of a failed binding',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'd'.repeat(64), state: 'failed' },
      name: 'records the ready proof of a failed first binding and refuses reuse',
      proved: null,
      recorded: ['d'.repeat(64)],
      resume: null,
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'b'.repeat(64), state: 'open' },
      name: 'refuses a ready proof that disagrees with the carried resume digest',
      proved: null,
      recorded: [],
      resume: 'a'.repeat(64),
    },
    {
      expected: false,
      inspection: { cleanupState: 'clean', digest: 'a'.repeat(64), state: 'open' },
      name: 'records a first ready proof that agrees with the carried resume and refuses reuse without completion',
      proved: null,
      recorded: ['a'.repeat(64)],
      resume: 'a'.repeat(64),
    },
    {
      expected: 'throws',
      inspection: { cleanupState: 'pending', digest: 'a'.repeat(64), state: 'active' },
      name: 'rejects an inspection that has not reached the Turn barrier',
      proved: 'a'.repeat(64),
      recorded: ['a'.repeat(64)],
      resume: null,
    },
  ] as const)(
    'terminal inspection $name',
    async ({ expected, inspection, name, proved, recorded, resume }) => {
      const slug = createHash('sha256').update(name).digest('hex').slice(0, 12);
      const fixture = await prepareTerminalInspectionSession({
        label: slug,
        proved,
        resume,
        bindRecorder: true,
      });

      const collect = fixture.backend.collectWorkspaceChanges(fixture.snapshotId, true);
      void collect.catch(() => undefined);
      await fixture.settleNext('session.inspect', {
        childState: 'running',
        cleanupState: inspection.cleanupState,
        nativeHandleDigest: inspection.digest,
        nativeHandleState: inspection.digest ? 'ready' : 'pending',
        state: inspection.state,
      });

      if (expected === 'throws') {
        await expect(collect).rejects.toThrow('terminal session inspection is incompatible');
      } else {
        await collect;
      }

      // Any exact ready proof reaches the AgentSession owner whether or not reuse follows.
      expect(fixture.recordedDigests).toEqual(recorded);
      expect(fixture.recordedStorages).toEqual(recorded.map(() => fixture.expectedStorage));
      // Inspection alone never closes the binding; closeout decides that from reusability.
      expect(fixture.operations).toEqual(['session.inspect']);

      const expectedProof = recorded.at(-1) ?? proved;
      const liveBinding = (
        fixture.backend as unknown as {
          sessions: Map<
            string,
            {
              sharedHarness: {
                bindings: Map<string, { nativeHandleDigest: string | null }>;
              };
            }
          >;
        }
      ).sessions
        .get(fixture.snapshotId)
        ?.sharedHarness.bindings.get(fixture.identity.launchId);
      expect(liveBinding?.nativeHandleDigest).toBe(expectedProof);
      if (resume === null) {
        const replayedProofs: string[] = [];
        const replayedStorages: unknown[] = [];
        await fixture.backend.bindNativeHandleRecorder?.(fixture.snapshotId, (digest, storage) => {
          replayedProofs.push(digest);
          replayedStorages.push(storage);
        });
        expect(replayedProofs).toEqual(expectedProof === null ? [] : [expectedProof]);
        expect(replayedStorages).toEqual(expectedProof === null ? [] : [fixture.expectedStorage]);
      }

      if (expected === 'throws') {
        // Active-barrier refusal leaves terminal inspection pending so a retry still dispatches.
        const retryCollect = fixture.backend.collectWorkspaceChanges(fixture.snapshotId, true);
        void retryCollect.catch(() => undefined);
        await fixture.settleNext('session.inspect', {
          childState: 'running',
          cleanupState: inspection.cleanupState,
          nativeHandleDigest: inspection.digest,
          nativeHandleState: inspection.digest ? 'ready' : 'pending',
          state: inspection.state,
        });
        await expect(retryCollect).rejects.toThrow('terminal session inspection is incompatible');
        expect(fixture.operations).toEqual(['session.inspect', 'session.inspect']);
      } else {
        // Completed inspection returns early without dispatching a second session.inspect.
        await fixture.backend.collectWorkspaceChanges(fixture.snapshotId, true);
        expect(fixture.operations).toEqual(['session.inspect']);
        const beforeCleanupEffects = fixture.effects.length;
        await fixture.backend.cleanupSession(fixture.identity);
        const cleanupKinds = fixture.effects
          .slice(beforeCleanupEffects)
          .map((effect) => effect.kind);
        if (expected) {
          expect(cleanupKinds).not.toContain('bridge.close');
          expect(cleanupKinds).not.toContain('sandbox.delete');
        } else {
          expect(cleanupKinds).toContain('bridge.close');
          expect(cleanupKinds).toContain('sandbox.delete');
        }
      }
    },
    60_000
  );

  it('refuses terminal inspection before dispatch when the AgentSession recorder is absent', async () => {
    const fixture = await prepareTerminalInspectionSession({
      label: 'missing_recorder',
      proved: null,
      resume: null,
      bindRecorder: false,
    });

    await expect(fixture.backend.collectWorkspaceChanges(fixture.snapshotId, true)).rejects.toThrow(
      'NanoHost terminal inspection requires its AgentSession recorder before dispatch.'
    );
    expect(fixture.operations).toEqual([]);
    // Refusal before dispatch leaves terminal inspection pending rather than completed.
    await expect(fixture.backend.collectWorkspaceChanges(fixture.snapshotId, true)).rejects.toThrow(
      'NanoHost terminal inspection requires its AgentSession recorder before dispatch.'
    );
    expect(fixture.operations).toEqual([]);
  }, 60_000);
});
