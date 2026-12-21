// Contract: docs/core/runtime-model.md, docs/core/workspace.md, and docs/core/credentials.md:
// replacement preserves accepted capture, source, storage targets and Turn history; exposed
// credential generations stay retained across live capture and replacement; observation handoff,
// baseline gating, lifecycle collection barriers, and unfinished prior Turn replay stay exact.
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import {
  WORKER_OBSERVATION_SOURCE_MAX_BYTES,
  WorkerCanonicalEventRecordSchema,
  workerSessionInputPaths,
} from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createDefaultWorkerControlGateway } from '../app.js';
import { currentWorkerLineageWorkspaceAuthority } from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { createOperationInvocation } from '../operation-composition.js';
import { PolicyInterception } from '../policy/interception.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import type { CoreDb } from '../storage/db.js';
import { readWorkObservations } from '../storage/work-observations.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import {
  currentAdmittedTestNanoHostStorage,
  readAdmittedNanoHostNamed,
  readAdmittedResidentWorker,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { dispatchNanoHostHarnessOperation } from '../test-support/nanohost-harness.js';
import { seedTestWorkerControlReceipt } from '../test-support/nanohost-worker-lease.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  createModeledNanoHostObjectExchange,
  stockReleasedWriterInspection,
  TEST_CREATE_RECEIPT_STORE_ID,
} from '../test-support/stock-nanohost-peer.js';
import { closeTestCoreDb, createTestWorkspaceDb } from '../test-support/store.js';
import { admitTestThreadRun } from '../test-support/thread-session-report.js';
import {
  admitSupplyResident,
  publishResidentWorkerFinal,
} from '../test-support/worker-supply-resident.js';
import { createVaultGrant } from '../vault/vault-grants.js';
import {
  advanceActiveVaultReferenceVersion,
  createVaultReference,
} from '../vault/vault-references.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import {
  type CreateVaultInjectionReceiptInput,
  createVaultInjectionReceipt,
  listVaultInjectionReceipts,
} from '../vault-injection-receipts.js';
import { recordAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import {
  resolveAgentEnvironmentPackage,
  resolveAgentEnvironmentPackageMetadataAsync,
} from './agent-environment.js';
import {
  buildSchedulerRetirementSelection,
  requireSchedulerExecutionAttempt,
} from './execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
} from './execution-attempts.js';
import type {
  NanoHostSessionDispatch,
  NanoHostSessionEffectRequest,
} from './nanohost-session-dispatch.js';
import { dispatchOpenkitWorkTool } from './openkit-work-mcp.js';
import { createConfiguredWorkerLifecycleRuntime } from './turn-executor-factory.js';
import {
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-sessions.js';
import { WorkerControlGateway } from './worker-control-gateway.js';
import { prepareWorkerControlObservation } from './worker-control-records.js';
import type {
  WorkerArtifactCapture,
  WorkerGovernanceBackend,
} from './worker-governance-backend.js';
import type { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { prepareWorkerTurnJournalIntents } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';
import { hasOriginalWorkspaceCaptureSource } from './workspace-reconciliation-records.js';
import {
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  type WorkspaceCollectionIdentity,
} from './workspace-snapshot-chain.js';

function sessionCompatibilityDigest(environmentPackage: AgentEnvironmentPackage): string {
  return (
    environmentPackage.extensions.openkit as {
      sessionWorkspace: SessionWorkspaceMaterializationPlan;
    }
  ).sessionWorkspace.compatibilityKey.digest;
}

describe('worker capture continuity, observation handoff, and lifecycle collection barriers', () => {
  it('R0-P9: replacement preserves accepted capture, source, storage targets and Turn history', async () => {
    const label = 'restart_after_accepted_capture';
    const previousTargetId = `target_${label}`;
    const candidate = Buffer.from(
      'diff --git a/file.txt b/file.txt\nnew file mode 100644\n--- /dev/null\n+++ b/file.txt\n@@ -0,0 +1 @@\n+retained\n'
    );
    const staging = mkdtempSync(join(tmpdir(), 'restart-capture-'));
    let historyDb: ReturnType<typeof createTestWorkspaceDb> | undefined;
    let run: ReturnType<typeof admitTestThreadRun>;
    let captureIdentity: WorkspaceCollectionIdentity | undefined;
    onTestFinished(() => {
      if (historyDb) closeTestCoreDb(historyDb);
      rmSync(staging, { recursive: true, force: true });
    });

    const resident = await admitSupplyResident(label, {
      configurePackage: async (pkg, core) => {
        const { workspaceId, threadId, turnId, triggerActor } = pkg.scope;
        await new FsStore({ dataRoot: core.dataRoot }).createTurn(
          workspaceId,
          threadId,
          'Capture Workspace changes',
          triggerActor,
          null,
          { turnId, status: 'pending', executorKind: 'worker', agentId: pkg.agent.agentId }
        );
      },
      beforeFinalStatus: async ({ coreDb: core, environmentPackage: pkg }) => {
        const { workspaceId, threadId, turnId, launchId } = pkg.scope;
        const participant = (await readAdmittedResidentWorker(core, pkg.scope))!;
        expect(participant).toMatchObject({ id: launchId, occupiedTurnId: turnId });
        const db = createTestWorkspaceDb(core.dataRoot, workspaceId);
        historyDb = db;
        run = admitTestThreadRun(db, threadId, turnId, launchId, {
          attemptId: participant.runId!,
          environmentPackageSnapshotId: pkg.snapshotId,
          retainedStorage: participant.retainedStorage!,
        });
      },
      onCollection: async ({ input }) => {
        if (input.mode === 'baseline') {
          return {
            outcome: 'baseline',
            head: { tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', manifest: '2'.repeat(40) },
          };
        }
        const stagingPath = join(staging, 'complete');
        writeFileSync(stagingPath, candidate);
        return {
          outcome: 'candidate',
          head: { tree: '3'.repeat(40), manifest: '4'.repeat(40) },
          previousHead: input.previousHead,
          acceptedBase: input.acceptedBase,
          unstable: false,
          byteLength: candidate.length,
          sha256: `sha256:${createHash('sha256').update(candidate).digest('hex')}`,
          stagingPath,
        };
      },
      beforeResidentRelease: async ({ backend, environmentPackage, session, effects }) => {
        await backend.collectWorkspaceChanges!(environmentPackage.snapshotId, true);
        const collectionId = effects.find(
          (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'capture'
        )?.input.collectionId as string;
        const collector = backend as unknown as {
          workspaceCollectionIdentity(
            session: unknown,
            id: string
          ): Promise<WorkspaceCollectionIdentity>;
        };
        captureIdentity = await collector.workspaceCollectionIdentity(session, collectionId);
      },
    });
    try {
      run!.report(resident.readyDigest);
      run!.finish();
      const coreDb = resident.coreDb;
      const original = resident.environmentPackage;
      const readAccepted = () => {
        const db = createTestWorkspaceDb(coreDb.dataRoot, original.scope.workspaceId);
        try {
          return readWorkspaceCollection(db, captureIdentity!);
        } finally {
          closeTestCoreDb(db);
        }
      };
      const accepted = readAccepted();
      expect(accepted).toMatchObject({ candidate });
      const source = {
        workspaceId: original.scope.workspaceId,
        packageSnapshotId: original.snapshotId,
      };
      await expect(hasOriginalWorkspaceCaptureSource(coreDb.dataRoot, source)).resolves.toBe(true);

      const target = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.runtime-target', {
        targetId: previousTargetId,
      }))!;
      await transitionTestNativeRuntimeTargetFields('close', coreDb, {
        targetId: target.targetId,
        closedGeneration: target.connectionGeneration,
        authoritativeGeneration: null,
        observedAt: new Date().toISOString(),
      });
      const generation = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
        deploymentId: target.deploymentId,
        identityId: target.identityId,
        targetId: target.targetId,
        observedAt: new Date().toISOString(),
      });
      const nextEpoch = 'hepoch_019af584-0002-7abc-8123-456789abcdef';
      await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
        ...generation,
        physicalEpoch: nextEpoch,
        predecessorFenced: true,
        freshEmpty: true,
        ready: true,
        observedAt: new Date().toISOString(),
      });

      const coldStore = new FsStore({ dataRoot: coreDb.dataRoot });
      const proof = readThreadResumeProof(
        historyDb!,
        original.scope.workspaceId,
        original.scope.threadId
      )!;
      const storageRef = proof.retainedStorage.storageRef;
      const readStorage = async () =>
        (
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-storage-binding', {
            workspaceId: original.scope.workspaceId,
          })
        ).find((binding) => binding.storageRef === storageRef);
      const storageBefore = (await readStorage())!;
      const history = coldStore.getTurnEvents(original.scope.turnId);

      const effects: NanoHostSessionEffectRequest[] = [];
      const peerEffect = async (request: NanoHostSessionEffectRequest): Promise<unknown> => {
        effects.push(request);
        if (request.kind === 'storage.inspect') {
          return stockReleasedWriterInspection(request, storageBefore);
        }
        throw new Error(`Unexpected NanoHost effect: ${request.kind}`);
      };
      const storageOwner = currentAdmittedTestNanoHostStorage(coreDb)!;
      const sessionDispatch: NanoHostSessionDispatch = {
        effect: async (requestOrConnection, carriedRequest) =>
          peerEffect(carriedRequest ?? (requestOrConnection as NanoHostSessionEffectRequest)),
        objectExchange: createModeledNanoHostObjectExchange({
          effect: peerEffect,
          sharedLifecycle: {
            coreDb,
            storage: storageOwner,
            targetId: target.targetId,
            identityId: target.identityId,
            deploymentId: target.deploymentId,
            physicalEpoch: nextEpoch,
            connectionGeneration: generation.connectionGeneration,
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
      const runtime = createConfiguredWorkerLifecycleRuntime({
        releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
        coreDb,
        store: coldStore,
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        nanoHostRecovery: testNanoHostRecoveryJoins({ state: 'ready', value: storageOwner }),
        env: {},
        workerControlGateway: new WorkerControlGateway(),
        nanoHostSessionDispatch: sessionDispatch,
      });
      const backend = (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend;

      const successorLaunchId = testEntityId('launch', `${label}_next`);
      const successorTurnId = testEntityId('tu', `${label}_next`);
      const successorAttemptId = testEntityId('attempt', `${label}_next`);
      const successorTurn = await coldStore.createTurn(
        original.scope.workspaceId,
        original.scope.threadId,
        'Successor replacement turn',
        original.scope.triggerActor,
        null,
        {
          turnId: successorTurnId,
          status: 'pending',
          executorKind: 'worker',
          agentId: original.agent.agentId,
        }
      );
      const successorPkg: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
        ...original,
        snapshotId: `snapshot_${label}_next`,
        scope: {
          ...original.scope,
          launchId: successorLaunchId,
          turnId: successorTurnId,
        },
      });
      const successorEntry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:${successorAttemptId}`,
        requestId: original.scope.requestId,
        requestedAgentId: original.agent.agentId,
        workspaceId: original.scope.workspaceId,
        threadId: original.scope.threadId,
        turnId: successorTurn.id,
        text: 'Successor replacement turn',
        triggerActor: original.scope.triggerActor,
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: original.scope.workspaceId, listMembers: true },
        async () => {
          const created = await createSchedulerExecutionAttemptAsync(coreDb, {
            attemptId: successorAttemptId,
            entry: successorEntry,
            preparationInput: { admission: successorEntry },
            now: () => new Date().toISOString(),
          });
          await bindSchedulerExecutionAttemptSession(coreDb, {
            attemptId: created.attemptId,
            launchId: successorLaunchId,
            now: () => new Date().toISOString(),
          });
          const retirementSelection = buildSchedulerRetirementSelection(
            successorEntry,
            successorPkg,
            null,
            null
          );
          await finalizeSchedulerExecutionAttemptInput(coreDb, {
            attemptId: created.attemptId,
            inputRef: successorPkg.snapshotId,
            bindingRef: `binding_${label}_next`,
            ...(retirementSelection ? { retirementSelection } : {}),
            now: () => new Date().toISOString(),
          });
        }
      );

      await expect(
        backend.prepareHarnessContinuity!({
          admissionLaunchId: successorLaunchId,
          admissionAttemptId: successorAttemptId,
          environmentPackage: successorPkg,
          sessionCompatibilityKey: sessionCompatibilityDigest(successorPkg),
          launchId: original.scope.launchId,
          threadId: original.scope.threadId,
          workspaceId: original.scope.workspaceId,
          reuseAllowed: false,
        }),
        'the qualified predecessor must retire'
      ).resolves.toBe('closed');
      expect(effects.map(({ kind }) => kind)).toEqual(['storage.inspect']);
      expect(await readStorage()).toMatchObject({
        state: 'idle',
        currentSandboxBindingRef: null,
        attachmentGeneration: storageBefore.attachmentGeneration,
        targets: storageBefore.targets,
      });
      expect(coldStore.getTurnEvents(original.scope.turnId)).toEqual(history);
      expect(readAccepted()).toEqual(accepted);
      await expect(hasOriginalWorkspaceCaptureSource(coreDb.dataRoot, source)).resolves.toBe(true);
    } finally {
      await resident.cleanup();
    }
  }, 60_000);

  it.each(['ordinary', 'replacement'] as const)(
    'retains every exposed generation across live capture and replacement (%s)',
    async (mode) => {
      const material = randomUUID() + randomUUID();
      const successorMaterial = randomUUID() + randomUUID();
      const targetPath = `/sandbox/${randomUUID()}`;
      let output = '';
      const referenceId = testEntityId('vault', randomUUID());
      const grantId = testEntityId('grant', randomUUID());
      const label = `credential_capture_${mode}`;
      const interception = new PolicyInterception();
      const exportEntered = Promise.withResolvers<void>();
      const releaseExport = Promise.withResolvers<void>();
      const captureDirs: string[] = [];
      let vault: ReturnType<typeof createVaultUnlockState> | undefined;
      let workspaceDb: ReturnType<typeof createTestWorkspaceDb> | undefined;
      onTestFinished(() => {
        releaseExport.resolve();
        vault?.lock();
        if (workspaceDb) closeTestCoreDb(workspaceDb);
        for (const dir of captureDirs) rmSync(dir, { recursive: true, force: true });
      });

      let store: FsStore;
      let resolution: Parameters<typeof resolveAgentEnvironmentPackage>[0];
      const pending: NonNullable<
        Parameters<WorkerGovernanceBackend['materialize']>[1]
      >['runtimeFileCredentials'] = [];
      const pendingReceipts: CreateVaultInjectionReceiptInput[] = [];
      let originalProof: Awaited<
        ReturnType<NonNullable<WorkerGovernanceBackend['deliverCredentialBinding']>>
      >;
      let artifactExports = 0;
      let core: CoreDb;
      const protection = {
        ephemeral: true,
        outsideRetainedStorage: true,
        excludedFromCapture: true,
        excludedFromExport: true,
      } as const;
      const importResult = async (
        request: NanoHostSessionEffectRequest
      ): Promise<Record<string, unknown>> => ({
        state: 'imported',
        ...(String(request.input.slot).startsWith('runtime-credential')
          ? { credentialProtection: protection }
          : {}),
      });
      const effects: NanoHostSessionEffectRequest[] = [];
      const f = await admitSupplyResident(label, {
        effects,
        oneShotExposedStop: true,
        policyInterception: interception,
        vaultBackend: () => vault!.backend(),
        onImport: importResult,
        configurePackage: async (pkg, coreDb) => {
          core = coreDb;
          store = new FsStore({ dataRoot: coreDb.dataRoot });
          const { workspaceId, threadId, turnId, launchId, triggerActor } = pkg.scope;
          const turn = await store.createTurn(
            workspaceId,
            threadId,
            'Capture synthetic output',
            triggerActor,
            null,
            {
              turnId,
              executorKind: 'worker',
              agentId: pkg.agent.agentId,
              status: 'pending',
              captureCoverage: { scope: 'server', value: 'on' },
            }
          );
          vault = createVaultUnlockState({
            backendKind: 'encrypted-file',
            storeDir: join(coreDb.dataRoot, 'vault'),
          });
          vault.unlock({
            masterKey: Buffer.from(
              randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
              'hex'
            ),
          });
          vault.backend().store({ referenceId, material, metadata: { ownerScope: 'server' } });
          await createVaultReference(coreDb, {
            referenceId,
            ownerScope: 'server',
            displayName: 'Synthetic capture source',
            secretKind: 'opaque',
            backendKind: 'encrypted-file',
            backendLocator: `encrypted-file://server/vault/${referenceId}`,
          });
          await createVaultGrant(coreDb, {
            grantId,
            vaultReferenceId: referenceId,
            ownerScope: 'server',
            lifetime: 'launch',
            targetLaunchId: launchId,
            allowedInjectionPaths: ['runtime-file'],
          });
          await createTestQueueEntry(coreDb, {
            backendId: 'nanohost',
            queueEntryId: `queue:${testEntityId('attempt', `lease_${label}`)}`,
            requestId: pkg.scope.requestId,
            requestedAgentId: pkg.agent.agentId,
            turnId,
            threadId,
            workspaceId,
            text: 'Capture synthetic output',
            triggerActor,
          });
          resolution = {
            coreDb,
            captureCoverage: { scope: 'server', value: 'on' },
            launchId,
            agentSetup: createTestAgentSetup({
              agentId: pkg.agent.agentId,
              credentialDeclarations: [
                {
                  id: 'static_file',
                  vaultGrantId: grantId,
                  visibility: 'runtime-file',
                  targetPath,
                },
              ],
            }),
            backend: { kind: 'openshell' },
            turn,
            turnInput: 'Capture synthetic output',
            triggerActor,
            requestId: pkg.scope.requestId,
            workspaceCwd: '/workspace',
            workspaceRoots: [],
            vaultBackend: () => vault!.backend(),
            runtimeFileCredentialSink: (value) => pending!.push(value),
            credentialReceiptSink: (value) => pendingReceipts.push(value),
          };
          const preview = await resolveAgentEnvironmentPackageMetadataAsync(resolution);
          pkg.snapshotId = preview.snapshotId;
          pkg.scope = preview.scope;
          pkg.credentials = preview.credentials;
          pkg.vault = preview.vault;
          pkg.control = preview.control;
          pkg.observability.captureCoverage = { scope: 'server', value: 'on' };
          const outputRoot = `${workerSessionInputPaths(launchId).root}/outputs`;
          output = `${outputRoot}/${randomUUID()}`;
          pkg.workspace.outputs = [
            {
              id: 'turn-output',
              path: outputRoot,
              registerAsArtifacts: true,
              retention: 'sync-on-turn-end',
            },
          ];
          workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
        },
        materializationContext: async ({ environmentPackage: pkg }) => {
          const produced = await resolveAgentEnvironmentPackage(resolution);
          expect(produced.snapshotId === pkg.snapshotId).toBe(true);
          await recordAgentEnvironmentPackageSnapshot(workspaceDb!, {
            environmentPackage: pkg,
            createdAt: new Date().toISOString(),
          });
          return { runtimeFileCredentials: pending };
        },
        beforeSubmit: async ({ backend, environmentPackage: pkg }) => {
          const supply = pending![0]!;
          originalProof = await backend.deliverCredentialBinding!(
            pkg.snapshotId,
            supply.planId,
            supply.receiptId,
            material,
            1,
            async () => {
              expect(
                currentWorkerLineageWorkspaceAuthority(
                  core,
                  { ...pkg.scope, packageSnapshotId: pkg.snapshotId },
                  'vault.use',
                  true
                ) !== null
              ).toBe(true);
            }
          );
          expect(listVaultInjectionReceipts(core)).toEqual([]);
        },
        onExport: async (request) => {
          if (request.input.purpose !== 'artifact-submission') {
            throw new Error('Unexpected export before the capture assertion.');
          }
          artifactExports += 1;
          exportEntered.resolve();
          await releaseExport.promise;
          const bytes = Buffer.from(
            mode === 'ordinary' ? 'Synthetic ordinary report.' : successorMaterial
          );
          const directory = mkdtempSync(join(core.dataRoot, 'capture-'));
          captureDirs.push(directory);
          const stagingPath = join(directory, 'complete');
          writeFileSync(stagingPath, bytes);
          return {
            stagingPath,
            byteLength: bytes.length,
            sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          };
        },
        beforeFinalStatus: async ({ backend, environmentPackage: pkg, turnExecutor }) => {
          const { workspaceId, threadId, turnId, launchId } = pkg.scope;
          const resident = await readAdmittedResidentWorker(core, { workspaceId, threadId });
          expect(resident?.runId).toBe(testEntityId('attempt', `lease_${label}`));
          admitTestThreadRun(workspaceDb!, threadId, turnId, launchId, {
            environmentPackageSnapshotId: pkg.snapshotId,
            attemptId: resident!.runId!,
            retainedStorage: resident!.retainedStorage!,
          });
          expect(originalProof.materialVersion).toBe(1);
          await createVaultInjectionReceipt(core, {
            ...pendingReceipts[0]!,
            backendSummary: JSON.stringify(originalProof),
          });
          const capture = (
            backend as WorkerGovernanceBackend & { captureArtifact: WorkerArtifactCapture }
          ).captureArtifact;
          let captureCompleted = false;
          let comparedOriginal = false;
          let comparedSuccessor = false;
          let publicationRefusalCode: unknown;
          const publicInput = {
            coreDb: core,
            store,
            workspaceDb: workspaceDb!,
            environmentPackage: pkg,
            captureArtifact: async (request: Parameters<WorkerArtifactCapture>[0]) => {
              const captured = await capture(request);
              captureCompleted = true;
              comparedOriginal = captured.credentialCheckValues.sensitiveValues.includes(material);
              comparedSuccessor =
                captured.credentialCheckValues.sensitiveValues.includes(successorMaterial);
              return captured;
            },
            fileAdmission: new FileStorageAdmission(core.dataRoot, () => 0n),
          };
          const before = store.listArtifacts(pkg.scope.workspaceId).length;
          const publication = dispatchOpenkitWorkTool(publicInput, 'work_artifact_submit', {
            requestId: randomUUID(),
            path: output,
            kind: 'report',
            title: 'Synthetic capture',
            mediaType: 'text/plain',
          });
          const observed = publication.then(
            () => true,
            (error: unknown) => {
              publicationRefusalCode =
                typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
              return false;
            }
          );
          await Promise.race([
            exportEntered.promise,
            publication.then(
              () => {
                throw new Error('Publication completed before the held export.');
              },
              (error: unknown) => {
                throw new Error(
                  `Publication refused before the held export (${error instanceof Error ? error.message : String(error)}).`
                );
              }
            ),
          ]);
          if (mode === 'replacement') {
            const rotated = vault!.backend().rotate({ referenceId, material: successorMaterial });
            await advanceActiveVaultReferenceVersion(core, {
              expectedWriterGeneration: 0,
              referenceId,
              currentVersion: rotated.currentVersion,
            });
            const invoke = createOperationInvocation({
              coreDb: core,
              store,
              turnExecutor,
              repositoryWorkspaceDb: (id) => createTestWorkspaceDb(core.dataRoot, id),
              inflightCommands: new WeakMap(),
              policyInterception: interception,
              readRuntimePolicy: () =>
                loadRuntimeConfig(core.dataRoot).openKitConfig.policy?.mediation,
            });
            const replaced = await invoke(
              'vault.binding-replace',
              {
                workspaceId: pkg.scope.workspaceId,
                bindingThreadId: pkg.scope.threadId,
                planId: pending![0]!.planId,
                expectedReceiptId: originalProof.receiptId,
                materialVersion: 2,
                requestId: randomUUID(),
              },
              {
                kind: 'public',
                actor: {
                  kind: 'local',
                  userId:
                    pkg.scope.triggerActor.kind === 'user'
                      ? pkg.scope.triggerActor.id
                      : pkg.scope.triggerActor.responsibleUserId!,
                },
              }
            );
            if (!('materialVersion' in replaced)) {
              throw new Error('File binding replacement requires its material-version receipt.');
            }
            expect(replaced.materialVersion).toBe(2);
          }
          releaseExport.resolve();
          expect(await observed, 'replacement value reached actual Artifact publication').toBe(
            mode === 'ordinary'
          );
          expect(store.listArtifacts(pkg.scope.workspaceId).length).toBe(
            before + (mode === 'ordinary' ? 1 : 0)
          );
          expect(captureCompleted, 'actual Native capture did not complete').toBe(true);
          expect(comparedOriginal, 'capture lost the original exposed generation').toBe(true);
          expect(comparedSuccessor, 'capture returned stale comparison evidence').toBe(
            mode === 'replacement'
          );
          if (mode === 'replacement') expect(publicationRefusalCode).toBe('invalid_request');
          expect(artifactExports).toBe(1);
        },
      });
      try {
        expect(artifactExports).toBe(1);
        expect(listVaultInjectionReceipts(f.coreDb)).toHaveLength(mode === 'replacement' ? 2 : 1);
      } finally {
        releaseExport.resolve();
        await f.cleanup();
      }
    },
    60_000
  );

  it.each(['retained', 'missing', 'committed', 'oversized-cleanup'] as const)(
    'hands off only uncommitted accepted observation source (%s)',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-observation-bridge-'));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const bytes = Buffer.from('exact source');
      let metadata!: ReturnType<typeof WorkerCanonicalEventRecordSchema.parse>;
      let source = Buffer.alloc(0);
      let sourcePath = '';
      let serial = 0;

      const f = await admitSupplyResident(`observation_bridge_${mode}`, {
        ...(mode === 'committed' ? { finalSequence: 2 } : {}),
        configurePackage: async (pkg, coreDb) => {
          pkg.observability.captureCoverage = { scope: 'server', value: 'on' };
          await new FsStore({ dataRoot: coreDb.dataRoot }).createTurn(
            pkg.scope.workspaceId,
            pkg.scope.threadId,
            'Capture exact observation',
            pkg.scope.triggerActor,
            null,
            {
              turnId: pkg.scope.turnId,
              status: 'pending',
              agentId: pkg.agent.agentId,
              executorKind: 'worker',
              captureCoverage: { scope: 'server', value: 'on' },
            }
          );
        },
        beforeFinalStatus: async ({ coreDb, environmentPackage: pkg, session }) => {
          const { workspaceId, threadId, turnId, launchId, requestId } = pkg.scope;
          const participant = (await readAdmittedResidentWorker(coreDb, pkg.scope))!;
          const t1Db = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
          try {
            admitTestThreadRun(t1Db, threadId, turnId, launchId, {
              attemptId: participant.runId!,
              environmentPackageSnapshotId: pkg.snapshotId,
              retainedStorage: participant.retainedStorage!,
            });
          } finally {
            closeTestCoreDb(t1Db);
          }
          const lineage = {
            workspaceId,
            threadId,
            turnId,
            launchId,
            requestId,
            packageSnapshotId: pkg.snapshotId,
          };
          metadata = WorkerCanonicalEventRecordSchema.parse({
            schemaVersion: 1,
            kind: 'event',
            lineage,
            sequence: 0,
            event: {
              type: 'observation.recorded',
              data: {
                observationId: 'bridge-source',
                sourceRef: 'bridge-source',
                sourceSequence: 0,
                observedAt: pkg.createdAt,
                fact: {
                  kind: 'assistant',
                  runtimeOriginRef: null,
                  phase: 'updated',
                  messageRef: 'bridge-message',
                  representation: 'delta',
                },
                content: {
                  state: 'expected',
                  mediaType: 'text/plain',
                  boundary: 'assistant.text',
                  bytes: bytes.length,
                  chunkCount: 1,
                  sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
                },
              },
            },
          });
          const chunk = WorkerCanonicalEventRecordSchema.parse({
            schemaVersion: 1,
            kind: 'event',
            lineage,
            sequence: 1,
            event: {
              type: 'observation.content.chunk',
              data: {
                observationId: 'bridge-source',
                chunkIndex: 0,
                byteOffset: 0,
                encoding: 'base64',
                data: bytes.toString('base64'),
              },
            },
          });
          if (mode === 'committed') {
            const resident = session as
              | { liveRouteTokens: [string, string, string] | null }
              | undefined;
            if (!resident?.liveRouteTokens) {
              throw new Error('Original observation has no admitted route.');
            }
            const storageOwner = currentAdmittedTestNanoHostStorage(coreDb)!;
            const gateway = createDefaultWorkerControlGateway(coreDb, undefined, {
              state: 'ready',
              value: storageOwner,
            });
            for (const record of [metadata, chunk]) {
              expect(
                await gateway.appendEvent({
                  authorization: `Bearer ${resident.liveRouteTokens[0]}`,
                  lineage,
                  record,
                })
              ).toMatchObject({ accepted: true, nextExpectedSequence: record.sequence + 1 });
            }
          } else {
            await prepareWorkerControlObservation(coreDb, metadata);
            await seedTestWorkerControlReceipt(coreDb, {
              acceptedAt: pkg.createdAt,
              lineage,
              operation: 'event_append',
              record: metadata,
              recordKey: String(metadata.sequence),
              sequence: metadata.sequence,
            });
          }
          source = Buffer.from(`${JSON.stringify(metadata)}\n${JSON.stringify(chunk)}\n`);
        },
        onExport: async (request) => {
          if (request.input.presence === 'optional' && mode === 'missing') {
            return { state: 'absent' };
          }
          const payload = request.input.presence === 'optional' ? source : Buffer.from('\n');
          const directory = join(root, String(serial++));
          mkdirSync(directory);
          const stagingPath = join(directory, 'complete');
          if (request.input.presence === 'optional' && mode === 'oversized-cleanup') {
            const byteLength = WORKER_OBSERVATION_SOURCE_MAX_BYTES + 1;
            writeFileSync(stagingPath, '');
            truncateSync(stagingPath, byteLength);
            const digest = createHash('sha256');
            for await (const chunk of createReadStream(stagingPath)) digest.update(chunk);
            sourcePath = stagingPath;
            return { stagingPath, byteLength, sha256: `sha256:${digest.digest('hex')}` };
          }
          writeFileSync(stagingPath, payload);
          if (request.input.presence === 'optional') sourcePath = stagingPath;
          return {
            stagingPath,
            byteLength: payload.length,
            sha256: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
          };
        },
        beforeResidentRelease: async ({ backend, coreDb, environmentPackage, effects }) => {
          if (mode === 'oversized-cleanup') {
            const workspaceDb = createTestWorkspaceDb(
              coreDb.dataRoot,
              environmentPackage.scope.workspaceId
            );
            try {
              await expect(
                backend.collectTranscript!(environmentPackage.snapshotId, true, workspaceDb)
              ).rejects.toThrow();
            } finally {
              closeTestCoreDb(workspaceDb);
            }
            expect(
              effects.filter(
                (effect) => effect.kind === 'file.export' && effect.input.presence === 'optional'
              )
            ).toHaveLength(1);
            expect(existsSync(sourcePath)).toBe(true);
            return;
          }
          const transcriptDb = createTestWorkspaceDb(
            coreDb.dataRoot,
            environmentPackage.scope.workspaceId
          );
          let transcript: Awaited<ReturnType<NonNullable<typeof backend.collectTranscript>>>;
          try {
            transcript = await backend.collectTranscript!(
              environmentPackage.snapshotId,
              true,
              transcriptDb
            );
          } finally {
            closeTestCoreDb(transcriptDb);
          }
          const exports = effects.filter(
            (effect) => effect.kind === 'file.export' && effect.input.presence === 'optional'
          );
          if (mode === 'committed') {
            expect(exports).toEqual([]);
            expect(transcript.observationSources ?? []).toEqual([]);
          } else {
            expect(exports).toHaveLength(1);
            expect(exports[0]!.input).toMatchObject({
              slot: 'session',
              presence: 'optional',
              finalStatusAccepted: true,
              terminalBarrierProved: true,
              relativePath: `${environmentPackage.scope.threadId}/${environmentPackage.control.adapter.targetRuntime}/capture/${environmentPackage.scope.turnId}/runtime/observations/0.jsonl`,
            });
            expect(transcript.observationSources ?? []).toEqual(
              mode === 'retained' ? [{ metadata, sourcePath }] : []
            );
            if (mode === 'retained') expect(readFileSync(sourcePath)).toEqual(source);
          }
          const db = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
          try {
            const rows = readWorkObservations(db, environmentPackage.scope);
            expect(
              rows.some(
                (row) =>
                  row.type === 'runtime.observed' && row.payload.observationId === 'bridge-source'
              )
            ).toBe(true);
            expect(rows.filter((row) => row.type === 'content.published')).toHaveLength(
              mode === 'committed' ? 1 : 0
            );
          } finally {
            closeTestCoreDb(db);
          }
          expect(transcript.eventsJsonl).toBe('\n');
          expect(transcript.itemsJsonl).toBe('\n');
        },
      });
      try {
        if (mode === 'oversized-cleanup') {
          expect(existsSync(dirname(sourcePath))).toBe(false);
        }
      } finally {
        await f.cleanup();
      }
    },
    60_000
  );

  it('exports accepted final status while retaining a running Harness without process absence claims', async () => {
    const root = mkdtempSync(join(tmpdir(), 'openkit-resident-export-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const bytes = Buffer.from('\n');
    let serial = 0;
    const f = await admitSupplyResident('export_barrier', {
      onExport: async () => {
        const directory = join(root, String(serial++));
        mkdirSync(directory);
        const stagingPath = join(directory, 'complete');
        writeFileSync(stagingPath, bytes);
        return {
          stagingPath,
          sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          byteLength: bytes.length,
        };
      },
      beforeResidentRelease: async ({ backend, coreDb, environmentPackage, effects }) => {
        const transcriptDb = createTestWorkspaceDb(
          coreDb.dataRoot,
          environmentPackage.scope.workspaceId
        );
        try {
          await expect(
            backend.collectTranscript!(environmentPackage.snapshotId, true, transcriptDb)
          ).resolves.toMatchObject({ eventsJsonl: '\n', itemsJsonl: '\n' });
        } finally {
          closeTestCoreDb(transcriptDb);
        }
        const exports = effects.filter((request) => request.kind === 'file.export');
        expect(exports).toHaveLength(2);
        for (const request of exports) {
          expect(request.input).toMatchObject({
            finalStatusAccepted: true,
            terminalBarrierProved: true,
          });
          expect(request.input).not.toHaveProperty('processGroupAbsent');
        }
      },
    });
    try {
      expect(f.effects.map((request) => request.kind)).not.toContain('bridge.close');
      expect(f.effects.map((request) => request.kind)).not.toContain('sandbox.delete');
      const resident = await readAdmittedResidentWorker(f.coreDb, f.environmentPackage.scope);
      expect(resident).toMatchObject({
        occupiedTurnId: null,
      });
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it('waits for source-less baseline completion and its durable pair before dispatching the first Turn', async () => {
    let finish!: (result: Record<string, unknown>) => void;
    let arrived!: () => void;
    const entered = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const baseline = new Promise<Record<string, unknown>>((resolve) => {
      finish = resolve;
    });
    let cursorBeforeFinish: ReturnType<typeof readWorkspaceSnapshotCursor> | undefined;
    const f = await admitSupplyResident('baseline_gate', {
      nativeValues: { HELLO_NATIVE: 'hello', EMPTY_NATIVE: '' },
      onCollection: async (request) => {
        expect(request.input).toMatchObject({
          mode: 'baseline',
          acceptedBase: null,
          previousHead: null,
        });
        arrived();
        return await baseline;
      },
      beforeFirstTurn: async ({ coreDb, environmentPackage, integrationRef, effects }) => {
        await entered;
        expect(
          await dispatchNanoHostHarnessOperation(coreDb, {
            sandboxIntegrationBindingRef: integrationRef,
          })
        ).toBeNull();
        expect(
          effects.filter((effect) => effect.kind === 'reference.import').length
        ).toBeGreaterThan(0);
        const storage = (
          await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-storage-binding', {
            workspaceId: environmentPackage.scope.workspaceId,
          })
        )[0]!;
        const db = createTestWorkspaceDb(coreDb.dataRoot, environmentPackage.scope.workspaceId);
        try {
          cursorBeforeFinish = readWorkspaceSnapshotCursor(db, {
            workspaceId: environmentPackage.scope.workspaceId,
            storageRef: storage.storageRef,
            workSlot: workerStorageDefaultWorkSlotRef(
              environmentPackage.scope.workspaceId,
              environmentPackage.scope.threadId
            ),
          });
          expect(cursorBeforeFinish).toBeNull();
        } finally {
          closeTestCoreDb(db);
        }
        finish({
          outcome: 'baseline',
          head: {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
        });
      },
    });
    try {
      const storage = (
        await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.worker-storage-binding', {
          workspaceId: f.environmentPackage.scope.workspaceId,
        })
      )[0]!;
      const db = createTestWorkspaceDb(f.coreDb.dataRoot, f.environmentPackage.scope.workspaceId);
      try {
        const cursor = readWorkspaceSnapshotCursor(db, {
          workspaceId: f.environmentPackage.scope.workspaceId,
          storageRef: storage.storageRef,
          workSlot: workerStorageDefaultWorkSlotRef(
            f.environmentPackage.scope.workspaceId,
            f.environmentPackage.scope.threadId
          ),
        });
        expect(cursor).toEqual({
          acceptedBase: {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
          head: {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
          acceptedCommit: null,
        });
      } finally {
        closeTestCoreDb(db);
      }
    } finally {
      await f.cleanup();
    }
  }, 60_000);

  it.each(['turn-end', 'release', 'successor'] as const)(
    'waits for %s collection before allowing its lifecycle transition',
    { timeout: 60_000 },
    async (boundary) => {
      let finish!: (result: Record<string, unknown>) => void;
      let arrived!: () => void;
      const entered = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const capture = new Promise<Record<string, unknown>>((resolve) => {
        finish = resolve;
      });
      const f = await admitSupplyResident(`capture_${boundary}`, {
        finishAfterLiveCheck: boundary === 'release',
        onCollection: async (request) => {
          if (request.input.mode === 'baseline') {
            return {
              outcome: 'baseline',
              head: { tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', manifest: '2'.repeat(40) },
            };
          }
          expect(request.input.mode).toBe('capture');
          arrived();
          return await capture;
        },
        ...(boundary === 'turn-end'
          ? {
              beforeResidentRelease: async ({
                backend,
                coreDb,
                integrationRef,
                environmentPackage,
                effects,
              }) => {
                let settled = false;
                const operation = backend.collectWorkspaceChanges!(
                  environmentPackage.snapshotId,
                  true
                );
                void operation.then(
                  () => {
                    settled = true;
                  },
                  () => {
                    settled = true;
                  }
                );
                await Promise.race([entered, operation]);
                expect(settled).toBe(false);
                expect(
                  await dispatchNanoHostHarnessOperation(coreDb, {
                    sandboxIntegrationBindingRef: integrationRef,
                  })
                ).toBeNull();
                expect(effects.filter((effect) => effect.kind === 'sandbox.delete')).toHaveLength(
                  0
                );
                finish({ outcome: 'no_new_head', unstable: false });
                await operation;
                expect(settled).toBe(true);
                expect(
                  effects.filter(
                    (effect) =>
                      effect.kind === 'workspace.collect' && effect.input.mode === 'baseline'
                  )
                ).toHaveLength(1);
              },
            }
          : {}),
      });
      if (boundary === 'turn-end') {
        await f.cleanup();
        return;
      }
      const backend = f.backend;
      let settled = false;
      try {
        if (boundary === 'release') {
          await publishResidentWorkerFinal(f.coreDb, f.attemptId);
          const inspection = backend.inspectTerminalHarnessSession(f.session);
          await f.settleNext('session.inspect', {
            childState: 'running',
            cleanupState: 'clean',
            nativeHandleDigest: f.readyDigest,
            nativeHandleState: 'ready',
            state: 'open',
          });
          await inspection;
        }
        const original = f.environmentPackage.scope;
        const successorLaunchId = testEntityId('launch', 'capture_collection_successor');
        const successorTurnId = testEntityId('tu', 'capture_collection_successor');
        const admissionAttemptId = testEntityId('attempt', 'capture_collection_successor');
        let successor: AgentEnvironmentPackage | undefined;
        if (boundary === 'successor') {
          successor = AgentEnvironmentPackageSchema.parse({
            ...f.environmentPackage,
            snapshotId: 'snapshot_capture_collection_successor',
            scope: {
              ...original,
              launchId: successorLaunchId,
              turnId: successorTurnId,
            },
          });
          await f.store.createTurn(
            original.workspaceId,
            original.threadId,
            'Collect before the successor',
            original.triggerActor,
            null,
            {
              turnId: successorTurnId,
              status: 'pending',
              executorKind: 'worker',
              agentId: f.environmentPackage.agent.agentId,
            }
          );
          const successorEntry = await createTestQueueEntry(f.coreDb, {
            backendId: 'nanohost',
            queueEntryId: `queue:${admissionAttemptId}`,
            requestId: original.requestId,
            requestedAgentId: f.environmentPackage.agent.agentId,
            workspaceId: original.workspaceId,
            threadId: original.threadId,
            turnId: successorTurnId,
            text: 'Collect before the successor',
            triggerActor: original.triggerActor,
          });
          await withWorkerWorkspaceMembership(
            f.coreDb,
            { mode: 'workspace', workspaceId: original.workspaceId, listMembers: true },
            async () => {
              const created = await createSchedulerExecutionAttemptAsync(f.coreDb, {
                attemptId: admissionAttemptId,
                entry: successorEntry,
                preparationInput: { admission: successorEntry },
                now: () => new Date().toISOString(),
              });
              await bindSchedulerExecutionAttemptSession(f.coreDb, {
                attemptId: created.attemptId,
                launchId: successorLaunchId,
                now: () => new Date().toISOString(),
              });
              const retirementSelection = buildSchedulerRetirementSelection(
                successorEntry,
                successor!,
                null,
                null
              );
              await finalizeSchedulerExecutionAttemptInput(f.coreDb, {
                attemptId: created.attemptId,
                inputRef: successor!.snapshotId,
                bindingRef: 'lease-binding:capture-collection-successor',
                ...(retirementSelection ? { retirementSelection } : {}),
                now: () => new Date().toISOString(),
              });
            }
          );
        }
        const operation =
          boundary === 'release'
            ? backend.cleanupSession(await backend.planSession(f.environmentPackage), {
                failedCloseout: true,
              })
            : backend.prepareHarnessContinuity!({
                ...(successor
                  ? {
                      admissionLaunchId: successor.scope.launchId,
                      admissionAttemptId,
                    }
                  : {}),
                sessionCompatibilityKey: sessionCompatibilityDigest(f.environmentPackage),
                launchId: f.environmentPackage.scope.launchId,
                environmentPackage: successor ?? f.environmentPackage,
                reuseAllowed: false,
                threadId: f.environmentPackage.scope.threadId,
                workspaceId: f.environmentPackage.scope.workspaceId,
              });
        void operation.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          }
        );
        await Promise.race([entered, operation]);
        expect(settled).toBe(false);
        expect(
          await dispatchNanoHostHarnessOperation(f.coreDb, {
            sandboxIntegrationBindingRef: f.integrationRef,
          })
        ).toBeNull();
        const deleteCount = () =>
          f.effects.filter((effect) => effect.kind === 'sandbox.delete').length;
        expect(deleteCount()).toBe(0);
        finish({ outcome: 'no_new_head', unstable: false });
        if (boundary === 'successor') {
          await f.settleNext('session.close', {
            state: 'closed',
            childState: 'absent',
            privateState: 'absent',
          });
        }
        await operation;
        if (boundary === 'release') expect(deleteCount()).toBe(1);
        expect(settled).toBe(true);
        expect(
          f.effects.filter(
            (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'baseline'
          )
        ).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    }
  );

  it('waits for an unfinished prior Turn collection before reusing the binding and replays its committed receipt', async () => {
    let finish!: (result: Record<string, unknown>) => void;
    let arrived!: () => void;
    const entered = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const capture = new Promise<Record<string, unknown>>((resolve) => {
      finish = resolve;
    });
    const f = await admitSupplyResident('prior_capture', {
      onCollection: async (request) => {
        if (request.input.mode === 'baseline') {
          return {
            outcome: 'baseline',
            head: { tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', manifest: '2'.repeat(40) },
          };
        }
        expect(request.input.collectionId).toMatch(/^turn-end-/);
        arrived();
        return await capture;
      },
      beforeResidentRelease: async ({
        backend,
        coreDb,
        attemptId,
        integrationRef,
        environmentPackage,
      }) => {
        let collectionSettled = false;
        const priorCollection = backend.collectWorkspaceChanges!(
          environmentPackage.snapshotId,
          true
        );
        void priorCollection.then(
          () => {
            collectionSettled = true;
          },
          () => {
            collectionSettled = true;
          }
        );
        try {
          await Promise.race([
            entered,
            priorCollection.then(() => {
              throw new Error('prior Turn collection settled before entering workspace.collect.');
            }),
          ]);
          expect(collectionSettled).toBe(false);
          expect(requireSchedulerExecutionAttempt(coreDb, attemptId).phase).toBe('closing');
          expect(
            await dispatchNanoHostHarnessOperation(coreDb, {
              sandboxIntegrationBindingRef: integrationRef,
            })
          ).toBeNull();
        } finally {
          finish({ outcome: 'no_new_head', unstable: false });
        }
        await priorCollection;
        expect(collectionSettled).toBe(true);
      },
    });
    expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId).phase).toBe('closed');
    const originalScope = f.environmentPackage.scope;
    const nextTurnId = testEntityId('tu', 'prior_capture_next');
    const nextAttemptId = testEntityId('attempt', 'prior_capture_next');
    await f.store.createTurn(
      originalScope.workspaceId,
      originalScope.threadId,
      'Prior capture reuse turn',
      originalScope.triggerActor,
      null,
      {
        turnId: nextTurnId,
        status: 'pending',
        executorKind: 'worker',
        agentId: f.environmentPackage.agent.agentId,
      }
    );
    const nextEntry = await createTestQueueEntry(f.coreDb, {
      backendId: 'nanohost',
      queueEntryId: `queue:${nextAttemptId}`,
      requestId: originalScope.requestId,
      requestedAgentId: f.environmentPackage.agent.agentId,
      workspaceId: originalScope.workspaceId,
      threadId: originalScope.threadId,
      turnId: nextTurnId,
      text: 'Prior capture reuse turn',
      triggerActor: originalScope.triggerActor,
    });
    const nextPkg: AgentEnvironmentPackage = AgentEnvironmentPackageSchema.parse({
      ...f.environmentPackage,
      snapshotId: 'next-package',
      scope: { ...originalScope, turnId: nextTurnId },
    });
    await withWorkerWorkspaceMembership(
      f.coreDb,
      { mode: 'workspace', workspaceId: originalScope.workspaceId, listMembers: true },
      async () => {
        const created = await createSchedulerExecutionAttemptAsync(f.coreDb, {
          attemptId: nextAttemptId,
          entry: nextEntry,
          preparationInput: { admission: nextEntry },
          now: () => new Date().toISOString(),
        });
        await bindSchedulerExecutionAttemptSession(f.coreDb, {
          attemptId: created.attemptId,
          launchId: originalScope.launchId,
          now: () => new Date().toISOString(),
        });
        await finalizeSchedulerExecutionAttemptInput(f.coreDb, {
          attemptId: created.attemptId,
          inputRef: nextPkg.snapshotId,
          bindingRef: f.sandboxBindingRef,
          now: () => new Date().toISOString(),
        });
      }
    );
    try {
      const initialCollections = f.effects.filter(
        (effect) => effect.kind === 'workspace.collect'
      ).length;
      expect(initialCollections).toBe(2);
      const nextMaterialization = await f.backend.materialize(nextPkg, {
        sandboxBindingRef: f.sandboxBindingRef,
        workspaceRoots: [],
        beforeMaterialization: async (identity) => {
          const resolvedIdentity = identity ?? (await f.backend.planSession(nextPkg));
          const wsSnapshotDb = createTestWorkspaceDb(f.dataRoot, originalScope.workspaceId);
          try {
            await recordAgentEnvironmentPackageSnapshot(wsSnapshotDb, {
              environmentPackage: nextPkg,
              createdAt: nextPkg.createdAt,
            });
            const nextAttempt = requireSchedulerExecutionAttempt(f.coreDb, nextAttemptId);
            const journalIntents = await prepareWorkerTurnJournalIntents(
              wsSnapshotDb,
              nextPkg,
              nextAttempt,
              {
                backendKind: resolvedIdentity.backendKind,
                targetId: resolvedIdentity.runtimeTargetId,
                allocationRef: nextAttempt.bindingRef,
              }
            );
            await f.store.updateTurn(
              nextTurnId,
              { agentId: nextPkg.agent.agentId },
              { journalIntents }
            );
          } finally {
            closeTestCoreDb(wsSnapshotDb);
          }
          await recordWorkerBackendSessionMaterializing(f.coreDb, {
            identity: resolvedIdentity,
            backendVersion: '0.0.99',
            backendLineage:
              nextPkg.runtime.image.kind === 'build'
                ? {
                    kind: 'build',
                    buildArgumentsDigest: nextPkg.runtime.image.argumentsDigest,
                    buildContextDigest: nextPkg.runtime.image.contextDigest,
                    buildInputDigest: nextPkg.runtime.image.input.digest,
                    resultingImageDigest:
                      nextPkg.runtime.environment?.imageDigest ?? `sha256:${'a'.repeat(64)}`,
                  }
                : { kind: 'reference', imageRef: nextPkg.runtime.image.ref },
            lineage: {
              workspaceId: originalScope.workspaceId,
              threadId: originalScope.threadId,
              turnId: nextTurnId,
            },
            sandboxBindingRef: f.sandboxBindingRef,
          });
        },
      });
      await transitionWorkerBackendSessionState(f.coreDb, {
        attemptId: nextAttemptId,
        fromState: 'materializing',
        toState: 'materialized',
      });
      await markWorkerBackendWorkspaceHandoffComplete(f.coreDb, {
        attemptId: nextAttemptId,
      });
      const prepareReuse = async () => {
        const wsPrepare = createTestWorkspaceDb(f.dataRoot, originalScope.workspaceId);
        try {
          await f.backend.prepareLaunch(nextMaterialization, wsPrepare);
        } finally {
          closeTestCoreDb(wsPrepare);
        }
      };
      const firstReuse = prepareReuse();
      void firstReuse.catch(() => undefined);
      await Promise.race([
        f.settleNext('session.inspect', {
          childState: 'running',
          cleanupState: 'clean',
          nativeHandleDigest: f.readyDigest,
          nativeHandleState: 'ready',
          state: 'open',
        }),
        firstReuse,
      ]);
      await firstReuse;
      const count = f.effects.length;
      expect(f.effects.filter((effect) => effect.kind === 'workspace.collect')).toHaveLength(
        initialCollections
      );
      // Re-entering reuse replays the prior Turn's committed receipt without another scan.
      const replay = prepareReuse();
      void replay.catch(() => undefined);
      await Promise.race([
        f.settleNext('session.inspect', {
          childState: 'running',
          cleanupState: 'clean',
          nativeHandleDigest: f.readyDigest,
          nativeHandleState: 'ready',
          state: 'open',
        }),
        replay,
      ]);
      await replay;
      expect(f.effects).toHaveLength(count);
      expect(f.effects.filter((effect) => effect.kind === 'workspace.collect')).toHaveLength(
        initialCollections
      );
      expect(
        f.effects.filter(
          (effect) => effect.kind === 'workspace.collect' && effect.input.mode === 'baseline'
        )
      ).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  }, 60_000);
});
