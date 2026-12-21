// Contract: docs/core/sandbox.md and docs/core/runtime-model.md: retired or quarantined
// Workspace residents report saturated capacity without deleting the predecessor, mutating
// retained storage, or resurrecting deleted projections across proof and corruption faults.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  planSessionWorkspaceMaterialization,
  type SessionWorkspaceMaterializationPlan,
} from '@openkit/config-schema';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { resolveAgentEnvironmentPackage } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import * as nativeAttemptOwners from '../runtime/execution-attempts.js';
import type * as harnessRecords from '../runtime/nanohost-harness.js';
import type { NanoHostSessionEffectRequest } from '../runtime/nanohost-session-dispatch.js';
import * as storageOwners from '../runtime/worker-storage-bindings.js';
import {
  type AdmittedWorkerStorageAttachment,
  getWorkerStorageBinding,
  type WorkerStorageAudienceSelection,
  type WorkerStorageContributor,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';
import * as attemptActionOwners from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateStoppedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readStoppedTestNanoHost,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import {
  admitFactoryNativeEnvironment,
  createNativeFactoryCoreDb,
  publishFactoryAdmission,
  requireWorkerGovernanceBackend,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getWorkspaceRegistryLifecycleFact,
  retireQuarantinedWorkspaceRegistry,
} from '../workspace-sharing.js';
import { openControlStoreProductReadHandle } from './control-store-product-records.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, openWorkspaceReadDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { readThreadResumeProof } from './work-turn-admission-read.js';

type FactoryOutside = NonNullable<Parameters<typeof createNativeTaskAdmissionFixture>[3]>;

type RetirementCheckpoint = {
  acceptedRoot: string;
  healthyWorkspaceId: string;
  healthyThreadId: string;
  first: {
    entry: Awaited<ReturnType<typeof createTestQueueEntry>>;
    attemptId: string;
    launchId: string;
    candidateLaunchId: string;
  };
  pkg: AgentEnvironmentPackage;
  effects: NanoHostSessionEffectRequest[];
};

const extraCheckpointRoots: string[] = [];
let retirementCheckpoint: RetirementCheckpoint | undefined;

function requireRetirementCheckpoint(): RetirementCheckpoint {
  if (!retirementCheckpoint) throw new Error('Retirement checkpoint is absent.');
  return retirementCheckpoint;
}

function cloneFactoryDataRoot(source: string): string {
  const dest = mkdtempSync(join(tmpdir(), 'openkit-retired-workspace-isolation-'));
  rmSync(dest, { recursive: true, force: true });
  cpSync(source, dest, { recursive: true });
  return dest;
}

function captureFactoryRoot(
  coreDb: ReturnType<typeof openCoreDb>,
  workspaceIds: readonly string[]
): string {
  for (const workspaceId of workspaceIds) {
    const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    workspaceDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    workspaceDb.sqlite.close();
  }
  coreDb.sqlite.pragma('wal_checkpoint(TRUNCATE)');
  const root = cloneFactoryDataRoot(coreDb.dataRoot);
  extraCheckpointRoots.push(root);
  return root;
}

function seedFactoryOutside(effects: NanoHostSessionEffectRequest[]): FactoryOutside {
  return {
    bindings: new Map(),
    integrationBindingRef: undefined,
    transcripts: new Map(),
    effects: JSON.parse(JSON.stringify(effects)) as NanoHostSessionEffectRequest[],
    peerFaults: {
      failedFinal: false,
      failFileExport: false,
      closeRefusal: undefined,
      failSandboxDelete: false,
      failedExportPaths: [],
    },
  };
}

async function readFactoryStorageBinding(
  coreDb: ReturnType<typeof openCoreDb>,
  storageRef: string
) {
  return readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', { storageRef });
}

function threadProof(
  core: ReturnType<typeof openCoreDb>,
  scope: { workspaceId: string; threadId: string }
) {
  const db = openWorkspaceReadDb(core.dataRoot, scope.workspaceId);
  try {
    return readThreadResumeProof(db.sqlite, scope.workspaceId, scope.threadId);
  } finally {
    db.sqlite.close();
  }
}

function authorizeWorkerStorageContributorPrefix(
  coreDb: ReturnType<typeof openCoreDb>,
  attemptId: string | undefined,
  readSnapshot: AdmittedWorkerStorageAttachment['readSnapshot'] | undefined,
  authorize: (contributor: WorkerStorageContributor) => boolean = () => true
): WorkerStorageAudienceSelection['authorizeContributors'] {
  return async (contributors) => {
    if (!attemptId || !readSnapshot) {
      throw new Error('Worker storage fixture authorization requires an admitted attempt owner.');
    }
    if (!contributors.length) return { authorizedContributorRefs: [], proof: null };
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const admission = attemptActionOwners.requireSchedulerAdmissionEntry(
      coreDb,
      attempt.queueEntryId
    );
    if (!attempt.launchId || !attempt.inputRef) {
      throw new Error('Worker storage fixture authorization requires a bound package attempt.');
    }
    const workspaceConfig = loadRuntimeConfig(coreDb.dataRoot).workspaceConfigs.find(
      (entry) => entry.workspaceId === attempt.workspaceId
    );
    const policy = workspaceConfig
      ? (workspaceConfig.config.workspace.policy?.mediation ?? { schemaVersion: 1, statements: [] })
      : null;
    const result = await readSnapshot('nanohost.core-workspace-storage-audience', [
      attempt.workspaceId,
      {
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        triggerActor: admission.triggerActor,
        launchId: attempt.launchId,
        packageSnapshotId: attempt.inputRef,
        agentId: admission.requestedAgentId,
      },
      policy,
      contributors.map(({ workspaceId, threadId, contributorRef }) => ({
        workspaceId,
        threadId,
        contributorRef,
      })),
    ]);
    if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
    const audience = result.value;
    const expected: string[] = [];
    for (const contributor of contributors) {
      if (!authorize(contributor)) break;
      expected.push(contributor.contributorRef);
    }
    if (
      expected.length !== audience.authorizedContributorRefs.length ||
      expected.some((ref, index) => audience.authorizedContributorRefs[index] !== ref)
    ) {
      throw new Error(
        'Worker storage fixture authorization predicate disagrees with the current Workspace audience.'
      );
    }
    return audience;
  };
}

/** Runs the shared retirement proof once. Tables stay present so each proof can apply its own fault. */
async function buildRetirementCheckpoint(): Promise<RetirementCheckpoint> {
  const coreDb = await createNativeFactoryCoreDb('openkit-retirement-checkpoint-');
  const dataRoot = coreDb.dataRoot;
  const ownerUserId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  const retiredWorkspaceId = DEMO_WORKSPACE_ID;
  const healthy = await store.createWorkspace('Healthy retirement sibling');
  for (const workspaceId of [retiredWorkspaceId, healthy.id]) {
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  }
  const healthyThread = await store.createThread(healthy.id, 'Healthy worker');
  const manifest = createTestAgentSetup({
    adapter: 'codex',
    agentId: 'agent_retired_scope',
    requiredCapabilities: ['trusted-worker-inference-relay'],
  }).manifest;
  await admitFactoryNativeEnvironment(coreDb, manifest);
  const readRuntimeConfig = () =>
    createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      agentManifests: [manifest],
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Retirement fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, { readRuntimeConfig });
  const attemptId = testEntityId('attempt', 'failure_scope_base_1');
  const launchId = testEntityId('launch', 'failure_scope_base_1');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue:${attemptId}`,
    requestId: testEntityId('tu', 'failure_scope_request_base_1').slice(3),
    requestedAgentId: manifest.id,
    workspaceId: retiredWorkspaceId,
    threadId: DEMO_THREAD_ID,
    turnId: testEntityId('tu', 'failure_scope_base_1'),
    text: 'Inspect exact retirement isolation.',
    triggerActor: { kind: 'user', id: ownerUserId },
  });
  await publishFactoryAdmission(store, entry);
  const admitted = await native.admitTurn(entry, {
    attemptId,
    launchId,
    candidateLaunchId: launchId,
  });
  await admitted.complete();
  expect(threadProof(coreDb, entry)).toMatchObject({
    launchId,
    turnId: entry.turnId,
    nativeHandleDigest: 'a'.repeat(64),
    retainedStorage: expect.any(Object),
  });
  expect(
    await readAdmittedNanoHostNamed(coreDb, 'nanohost.resident-worker', [entry])
  ).toMatchObject({
    id: launchId,
    occupiedTurnId: null,
  });
  const effects = JSON.parse(
    JSON.stringify(native.outside.effects)
  ) as NanoHostSessionEffectRequest[];
  const acceptedRoot = captureFactoryRoot(coreDb, [retiredWorkspaceId, healthy.id]);
  await admitted.cleanup();
  await native.restore();
  await shutdownControlStoreWorkerClient();
  closeTestCoreDb(coreDb);
  rmSync(dataRoot, { recursive: true, force: true });
  return {
    acceptedRoot,
    healthyWorkspaceId: healthy.id,
    healthyThreadId: healthyThread.id,
    first: { entry, attemptId, launchId, candidateLaunchId: launchId },
    pkg: admitted.pkg,
    effects,
  };
}

beforeEach(() => {
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
  });
});

afterAll(() => {
  for (const root of extraCheckpointRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('retired Workspace resident isolation', () => {
  beforeAll(async () => {
    retirementCheckpoint = await buildRetirementCheckpoint();
  }, 180_000);

  it.each([
    'accepted',
    'delete-failed',
    'missing-package',
    'conflicting-package',
    'conflicting-recorded-work-slot',
    'without-projection',
    'without-projection-delete-failed',
    'without-projection-missing-proof',
    'without-projection-corrupt-proof',
    'without-projection-unknown-required-feature',
    'without-projection-conflicting-digest',
    'without-projection-conflicting-snapshot',
    'without-projection-conflicting-storage',
    'without-projection-conflicting-generation',
    'without-projection-conflicting-work-slot',
  ] as const)(
    'preserves native proof and retained storage during same-epoch retirement: %s',
    async (proof) => {
      const retainedOnly = proof.startsWith('without-projection');
      const accepted = proof === 'accepted' || proof === 'without-projection';
      const deleteFailed =
        proof === 'delete-failed' || proof === 'without-projection-delete-failed';
      const savedRetirement = requireRetirementCheckpoint();
      const coreDb = openCoreDb(cloneFactoryDataRoot(savedRetirement.acceptedRoot));
      const dataRoot = coreDb.dataRoot;
      const ownerUserId = ensureLocalUser(coreDb);
      let store = new FsStore({ dataRoot });
      const retiredWorkspaceId = DEMO_WORKSPACE_ID;
      const healthy = { id: savedRetirement.healthyWorkspaceId };
      const healthyThread = { id: savedRetirement.healthyThreadId };
      const retiredAgentSetup = createTestAgentSetup({
        adapter: 'codex',
        agentId: 'agent_retired_scope',
        requiredCapabilities: ['trusted-worker-inference-relay'],
      });
      const manifest = retiredAgentSetup.manifest;
      const snapshot = createInMemoryRuntimeConfigSnapshot({
        ...loadRuntimeConfig(dataRoot),
        agentManifests: [manifest],
        gatewayConfig: createTestGatewayConfig(),
        providerRegistry: new ProviderRegistry([
          {
            id: 'agent-openrouter',
            displayName: 'Retirement fixture',
            kind: 'local',
            models: ['openai/gpt-5.2'],
          },
        ]),
      });
      const retirementOutside = seedFactoryOutside(savedRetirement.effects);
      let native = await createNativeTaskAdmissionFixture(
        coreDb,
        store,
        { readRuntimeConfig: () => snapshot },
        retirementOutside
      );
      const joins: Array<() => Promise<void>> = [];
      const admission = async (index: number, workspaceId: string, threadId: string) => {
        const attemptId = testEntityId('attempt', `failure_scope_${proof}_${index}`);
        const launchId = testEntityId('launch', `failure_scope_${proof}_${index}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `failure_scope_request_${proof}_${index}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId: testEntityId('tu', `failure_scope_${proof}_${index}`),
          text: 'Inspect exact retirement isolation.',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        return { entry, attemptId, launchId, candidateLaunchId: launchId };
      };
      try {
        const first = savedRetirement.first;
        const resident = { pkg: savedRetirement.pkg, cleanup: async () => undefined };
        joins.push(resident.cleanup);
        const original = threadProof(coreDb, first.entry)!;
        expect(original).toMatchObject({
          launchId: first.launchId,
          turnId: first.entry.turnId,
          nativeHandleDigest: 'a'.repeat(64),
          retainedStorage: expect.any(Object),
        });
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, first.attemptId).phase).toBe(
          'closed'
        );
        let alternateWorkSlotRef: string | undefined;
        let alternateContributorRef: string | undefined;
        if (proof === 'conflicting-recorded-work-slot') {
          const contributorThread = await store.createThread(
            retiredWorkspaceId,
            'Eligible alternative storage contributor'
          );
          const attached = (await readFactoryStorageBinding(
            coreDb,
            original.retainedStorage!.storageRef
          ))!;
          const contributor = await admission(3, retiredWorkspaceId, contributorThread.id);
          const contributorTurn = store.getTurnById(contributor.entry.turnId);
          const resolvedContributor = await resolveAgentEnvironmentPackage({
            coreDb,
            agentSetup: retiredAgentSetup,
            backend: { kind: 'openshell' },
            captureCoverage: { scope: 'server', value: 'off' },
            createdAt: new Date().toISOString(),
            launchId: contributor.launchId,
            requestId: contributor.entry.requestId,
            triggerActor: contributor.entry.triggerActor,
            turn: contributorTurn,
            turnInput: contributorTurn.input,
            workspaceCwd: '/workspace',
            workspaceRoots: [],
          });
          const contributorWorkSlotRef = workerStorageDefaultWorkSlotRef(
            retiredWorkspaceId,
            contributorThread.id
          );
          const baseContributor = {
            ...resolvedContributor,
            extensions: {
              ...resolvedContributor.extensions,
              openkit: {
                ...(resolvedContributor.extensions.openkit as Record<string, unknown>),
                workerStorage: { workSlotRef: contributorWorkSlotRef },
              },
            },
          };
          const contributorSessionWorkspace = planSessionWorkspaceMaterialization({
            environmentPackage: baseContributor,
          });
          const contributorPackage = AgentEnvironmentPackageSchema.parse({
            ...baseContributor,
            extensions: {
              ...baseContributor.extensions,
              openkit: {
                ...(baseContributor.extensions.openkit as Record<string, unknown>),
                sessionWorkspace: contributorSessionWorkspace,
              },
            },
          });
          if (!attached.currentSandboxBindingRef)
            throw new Error('The original resident was not attached.');
          const effectsBeforeContributor = [...native.effects];
          await withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'workspace', workspaceId: retiredWorkspaceId },
            () =>
              recordTestExecutionAttempt(coreDb, {
                entry: contributor.entry,
                attemptId: contributor.attemptId,
                launchId: contributor.launchId,
                inputRef: contributorPackage.snapshotId,
                bindingRef: attached.currentSandboxBindingRef!,
                sessionCompatibilityKey: (
                  contributorPackage.extensions.openkit as {
                    sessionWorkspace: SessionWorkspaceMaterializationPlan;
                  }
                ).sessionWorkspace.compatibilityKey.digest,
                retirementSelection: {
                  version: 1 as const,
                  queueEntryId: contributor.entry.queueEntryId,
                  admissionHash: contributor.entry.inputHash,
                  workspaceId: retiredWorkspaceId,
                  threadId: contributorThread.id,
                  turnId: contributor.entry.turnId,
                  launchId: contributor.launchId,
                  packageSnapshotId: contributorPackage.snapshotId,
                  agentId: contributorPackage.agent.agentId,
                  workSlotRef: contributorWorkSlotRef,
                  storageChoice: null,
                  credentialDeclarations: [...contributorPackage.credentials.declarations],
                  capabilityIds: [...contributorPackage.backend.requiredCapabilities],
                  harnessLoginReferenceId: null,
                },
                now: () => new Date().toISOString(),
              })
          );
          const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
          const target = await owner.readRuntimeTarget(attached.runtimeTargetId);
          if (target.state !== 'ready' || !target.value || !target.value.ready)
            throw new Error('The retained storage lacks its ready Native target.');
          const authorizeContributors = authorizeWorkerStorageContributorPrefix(
            coreDb,
            contributor.attemptId,
            owner.readSnapshot,
            (candidate) =>
              candidate.workspaceId === retiredWorkspaceId &&
              candidate.responsibleUserId === ownerUserId
          );
          const shared = await storageOwners.admitWorkerStorageContributor(
            coreDb,
            {
              authorizeContributors,
              expectedRevision: attached.revision,
              layout: attached.layout,
              purpose: 'work',
              responsibleUserId: ownerUserId,
              storageRef: attached.storageRef,
              threadId: contributorThread.id,
              workspaceId: retiredWorkspaceId,
            },
            {
              target: target.value,
              attemptId: contributor.attemptId,
              readSnapshot: owner.readSnapshot,
              write: owner.writeStorageAttachment,
              expectedAttempt: {
                expectedAttemptBackendId: 'nanohost',
                expectedAttemptBindingRef: attached.currentSandboxBindingRef ?? '',
                expectedAttemptInputRef: contributorPackage.snapshotId,
                expectedAttemptLaunchId: contributor.launchId ?? '',
              },
            }
          );
          expect(
            attempts.requireSchedulerExecutionAttempt(coreDb, contributor.attemptId).operationId
          ).toBeNull();
          expect(native.effects).toEqual(effectsBeforeContributor);
          // This preparation only added a contributor to the original generation. It never dispatched.
          expect(
            await nativeAttemptOwners.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
              attemptId: contributor.attemptId,
              cause: 'turn-start-failed',
              noOutstandingEffects: true,
            })
          ).toMatchObject({ phase: 'closed', operationId: null, fenceRef: null });
          const alternate = shared.contributors.find(
            (item) => item.threadId === contributorThread.id
          )!;
          alternateContributorRef = alternate.contributorRef;
          alternateWorkSlotRef = alternate.workSlotRef;
          expect(alternateWorkSlotRef).not.toBe(original.retainedStorage!.workSlotRef);
        }
        let storageBefore = (await readFactoryStorageBinding(
          coreDb,
          original.retainedStorage!.storageRef
        ))!;
        const anchorBefore = (await readAdmittedBackendSession(coreDb, first.attemptId))!;
        const targetBefore = await recordTestNativeRuntimeTarget(coreDb);
        expect(anchorBefore.originPhysicalEpoch).toBe(targetBefore.physicalEpoch);
        const snapshotPath = join(
          dataRoot,
          'workspaces',
          retiredWorkspaceId,
          'runtime/launches',
          original.launchId,
          'aep-snapshots',
          `${resident.pkg.snapshotId}.json`
        );
        const acceptedBytes = readFileSync(snapshotPath);
        const second = await admission(2, healthy.id, healthyThread.id);
        // Fault injection follows a complete native Turn and acknowledged proof; it cannot create a fixture record.
        if (proof === 'missing-package') rmSync(snapshotPath);
        if (proof === 'conflicting-package') {
          const retained = JSON.parse(acceptedBytes.toString('utf8'));
          retained.snapshot.scope.threadId = healthyThread.id;
          retained.contentDigest = createHash('sha256')
            .update(JSON.stringify(retained.snapshot))
            .digest('hex');
          writeFileSync(snapshotPath, JSON.stringify(retained));
        }
        if (proof === 'conflicting-recorded-work-slot') {
          // Continuity Decision: contributor eligibility cannot replace the exact accepted attachment.
          // Named corruption fault: align an existing contributor with the altered historical slot.
          // All recorded Thread/storage joins then agree; only the accepted AEP proves the mismatch.
          const accepted = JSON.parse(acceptedBytes.toString('utf8'));
          expect(accepted.contentDigest).toBe(
            createHash('sha256').update(JSON.stringify(accepted.snapshot)).digest('hex')
          );
          expect(accepted.snapshot.extensions.openkit.workerStorage.workSlotRef).toBe(
            original.retainedStorage!.workSlotRef
          );
          await Promise.all(joins.map((join) => join()));
          await native.restore();
          const outside = native.outside;
          await shutdownControlStoreWorkerClient();
          const contributorChanged = await mutateStoppedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(
                'UPDATE worker_storage_contributors SET thread_id = ? WHERE contributor_ref = ? AND storage_ref = ? AND attachment_generation = ?'
              )
              .run(
                first.entry.threadId,
                alternateContributorRef!,
                original.retainedStorage!.storageRef,
                original.retainedStorage!.attachmentGeneration
              )
          );
          expect(contributorChanged.changes).toBe(1);
          const damaged = openWorkspaceDb(dataRoot, retiredWorkspaceId);
          try {
            for (const [state, path] of [
              ['Running', '$.launch.retainedStorage.workSlotRef'],
              ['SessionReported', '$.retainedStorage.workSlotRef'],
            ] as const) {
              expect(
                damaged.sqlite
                  .prepare(`UPDATE lifecycle_original_commits
                SET intent_json=json_set(intent_json, ?, ?)
                WHERE object_name='Turn' AND request_id=? AND committed_state=?`)
                  .run(path, alternateWorkSlotRef!, first.entry.turnId, state).changes
              ).toBe(1);
            }
          } finally {
            damaged.sqlite.close();
          }
          const corruptedSession = threadProof(coreDb, first.entry)!;
          expect(corruptedSession.retainedStorage).toEqual({
            ...original.retainedStorage,
            workSlotRef: alternateWorkSlotRef,
          });
          storageBefore = (await readStoppedTestNanoHost(coreDb, (sqlite) =>
            getWorkerStorageBinding({ sqlite }, original.retainedStorage!)
          ))!;
          expect(storageBefore.contributors).toContainEqual(
            expect.objectContaining({
              attachmentGeneration: corruptedSession.retainedStorage!.attachmentGeneration,
              contributorRef: alternateContributorRef,
              responsibleUserId: ownerUserId,
              storageRef: corruptedSession.retainedStorage!.storageRef,
              threadId: first.entry.threadId,
              workspaceId: first.entry.workspaceId,
              workSlotRef: corruptedSession.retainedStorage!.workSlotRef,
            })
          );
          expect(readFileSync(snapshotPath)).toEqual(acceptedBytes);
          native = await createNativeTaskAdmissionFixture(
            coreDb,
            store,
            {
              readRuntimeConfig: () => snapshot,
            },
            outside
          );
        }
        const reportKey = `turn-session-report:${first.attemptId}`;
        const readReport = (sqlite: typeof coreDb.sqlite) =>
          sqlite
            .prepare('SELECT intent_json FROM lifecycle_original_commits WHERE original_key=?')
            .pluck()
            .get(reportKey) as string;
        if (proof === 'without-projection-unknown-required-feature') {
          const retained = JSON.parse(acceptedBytes.toString('utf8'));
          retained.requiredFeatures = ['unsupported-cleanup-semantics'];
          writeFileSync(snapshotPath, JSON.stringify(retained));
        }
        let recorded: string;
        const before = openWorkspaceReadDb(dataRoot, retiredWorkspaceId);
        try {
          recorded = readReport(before.sqlite);
          expect(JSON.parse(recorded)).toMatchObject({
            turnId: first.entry.turnId,
            launchId: original.launchId,
            packageSnapshotId: original.packageSnapshotId,
            sessionRef: `sha256:${original.nativeHandleDigest}`,
            retainedStorage: threadProof(coreDb, first.entry)!.retainedStorage,
          });
        } finally {
          before.sqlite.close();
        }
        const retainedBytes = existsSync(snapshotPath) ? readFileSync(snapshotPath) : null;
        if (retainedOnly) {
          for (const join of joins.splice(0)) await join();
          await native.restore();
          await shutdownControlStoreWorkerClient();
          // Simulate a quarantined Workspace without product projections. Keep the exact T1.
          const historical = openWorkspaceDb(dataRoot, retiredWorkspaceId);
          try {
            const report = JSON.parse(recorded);
            switch (proof) {
              case 'without-projection-missing-proof':
                delete report.nativeReceipt;
                break;
              case 'without-projection-corrupt-proof':
                report.sessionRef = 'invalid';
                break;
              case 'without-projection-conflicting-digest':
                report.sessionRef = `sha256:${'b'.repeat(64)}`;
                break;
              case 'without-projection-conflicting-snapshot':
                report.packageSnapshotId += '_other';
                break;
              case 'without-projection-conflicting-storage':
                report.retainedStorage.storageRef = testEntityId(
                  'wst',
                  'unrelated_retirement_storage'
                );
                break;
              case 'without-projection-conflicting-generation':
                report.retainedStorage.attachmentGeneration++;
                break;
              case 'without-projection-conflicting-work-slot':
                report.retainedStorage.workSlotRef = 'unrelated-retirement-slot';
                break;
            }
            if (
              !(accepted || deleteFailed || proof === 'without-projection-unknown-required-feature')
            ) {
              const damaged = JSON.stringify(report);
              expect(damaged).not.toBe(recorded);
              expect(
                historical.sqlite
                  .prepare(
                    'UPDATE lifecycle_original_commits SET intent_json=? WHERE original_key=? AND intent_json=?'
                  )
                  .run(damaged, reportKey, recorded).changes
              ).toBe(1);
              recorded = damaged;
              expect(() => threadProof(coreDb, first.entry)).toThrow();
            }
            // Clear dependent native projections in FK order; original AEP and Core lineage stay intact.
            historical.sqlite.exec(`DELETE FROM control_work_observations;
            DELETE FROM control_product_entries;
            DELETE FROM control_turns;
            DELETE FROM control_threads;
            DELETE FROM control_workspaces;`);
            expect(historical.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
            expect(historical.sqlite.pragma('foreign_key_check')).toEqual([]);
            expect(historical.sqlite.prepare('SELECT id FROM control_workspaces').all()).toEqual(
              []
            );
            expect(historical.sqlite.prepare('SELECT id FROM control_turns').all()).toEqual([]);
          } finally {
            historical.sqlite.close();
          }
        }
        refuseScope(dataRoot, { scope: 'workspace', id: retiredWorkspaceId, check: 'recovery' });
        const registry = getWorkspaceRegistryLifecycleFact(coreDb, retiredWorkspaceId)!;
        coreDb.sqlite.transaction(() =>
          retireQuarantinedWorkspaceRegistry({
            coreDb,
            workspaceId: retiredWorkspaceId,
            expectedRegistryRevision: registry.registryRevision,
          })
        )();
        refuseScope(dataRoot, { scope: 'workspace', id: retiredWorkspaceId, check: 'retired' });
        if (retainedOnly) {
          store = new FsStore({ dataRoot });
          // Terminal replay hydration has its own Main clock; no native work runs in this read window.
          vi.useFakeTimers({ toFake: ['Date'] });
          try {
            vi.setSystemTime(vi.getRealSystemTime() + attempts.EXECUTION_ATTEMPT_BUDGET_MS);
            const originalAttempt = attempts.requireSchedulerExecutionAttempt(
              coreDb,
              first.attemptId
            );
            expect(originalAttempt.phase).toBe('closed');
            expect(Date.parse(originalAttempt.deadline!)).toBeLessThanOrEqual(Date.now());
            native = await createNativeTaskAdmissionFixture(
              coreDb,
              store,
              {
                readRuntimeConfig: () => snapshot,
              },
              native.outside
            );
          } finally {
            vi.useRealTimers();
          }
        }
        const effectsBefore = [...native.effects];
        const sandboxId = effectsBefore.find((effect) => effect.kind === 'sandbox.create')!.input
          .sandboxId;
        let deleteObserved = false;
        const push = native.outside.effects.push.bind(native.outside.effects);
        const physicalPeer = vi
          .spyOn(native.outside.effects, 'push')
          .mockImplementation((...requests) => {
            const count = push(...requests);
            for (const request of requests) {
              if (request.kind === 'sandbox.delete') {
                deleteObserved = true;
                // No Host result exists yet: the old writer must still own its attachment and capacity.
                expect(
                  readTestEvidence(coreDb, (sqlite) =>
                    getWorkerStorageBinding(
                      { sqlite },
                      { storageRef: original.retainedStorage!.storageRef }
                    )
                  )!.currentSandboxBindingRef
                ).not.toBeNull();
                expect(request.input).toMatchObject({
                  sandboxId,
                  leaseId: first.attemptId,
                  packageSnapshotId: resident.pkg.snapshotId,
                  backendSessionId: anchorBefore.backendSessionId,
                });
                if (deleteFailed) throw new Error('Outside peer cannot prove physical deletion.');
              }
            }
            return count;
          });
        const newCommands: harnessRecords.NanoHostHarnessCommand[] = [];
        const accept = native.runtime.acceptNanoHostHarnessCommand;
        const observe = vi
          .spyOn(native.runtime, 'acceptNanoHostHarnessCommand')
          .mockImplementation(async (request) => {
            const command = await accept(request);
            newCommands.push(command);
            return command;
          });
        // Accepted ruling: a non-admitted owner must never enter the writing default recorder.
        const recorder = vi.spyOn(native.executor, 'recordNativeHandleDigest');
        const capacityLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
          if (
            retainedOnly &&
            (accepted || deleteFailed || proof === 'without-projection-unknown-required-feature')
          ) {
            const backend = requireWorkerGovernanceBackend(
              native.runtime.turnExecutor.executionBackend
            );
            const desired = {
              ...resident.pkg,
              scope: {
                ...resident.pkg.scope,
                workspaceId: healthy.id,
                threadId: healthyThread.id,
                launchId: second.launchId,
                turnId: second.entry.turnId,
              },
            };
            // Saved state loaded into this runtime has no process-table Sandbox.
            await expect(backend.inspectMaterializationCapacity!(desired)).resolves.toBe(
              'capacity-saturated'
            );
            expect(native.effects).toEqual(effectsBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(recorder.mock.calls.some(([, id]) => id === original.launchId)).toBe(false);
          }
          if (accepted) {
            // The saved resident is not in this process table, so the successor Turn does not start
            // and the predecessor Sandbox is not deleted.
            await expect(native.admitTurn(second.entry, second)).rejects.toThrow(
              'Native admission returned without its Turn.'
            );
            expect(deleteObserved).toBe(false);
            expect(native.effects).toEqual(effectsBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(store.getTurnById(second.entry.turnId).status).toBe('pending');
            expect((await recordTestNativeRuntimeTarget(coreDb)).physicalEpoch).toBe(
              targetBefore.physicalEpoch
            );
          } else {
            await expect(native.admitTurn(second.entry, second)).rejects.toThrow();
            expect(deleteObserved).toBe(false);
            expect(native.effects).toEqual(effectsBefore);
            expect(await readAdmittedBackendSession(coreDb, first.attemptId)).toEqual(anchorBefore);
            expect(
              await readFactoryStorageBinding(coreDb, original.retainedStorage!.storageRef)
            ).toEqual(storageBefore);
            expect(newCommands.some((command) => command.operation === 'turn.start')).toBe(false);
          }
          expect(recorder.mock.calls.some(([, id]) => id === original.launchId)).toBe(false);
          expect(
            newCommands.some(
              (command) =>
                ['session.open', 'turn.start'].includes(command.operation) &&
                command.body.launchId === original.launchId
            )
          ).toBe(false);
          // Read-only owner observation proves retained native provenance; it grants no executable admission.
          const retainedReader = openControlStoreProductReadHandle(
            workspaceDbPath(dataRoot, retiredWorkspaceId),
            { kind: 'workspace', workspaceId: retiredWorkspaceId }
          );
          try {
            if (retainedOnly) {
              // Cleanup-only reads must not resurrect native or executable authority.
              expect(retainedReader.get('workspace', retiredWorkspaceId)).toBeUndefined();
              expect(retainedReader.get('turn', first.entry.turnId)).toBeUndefined();
            }
            expect(readReport(retainedReader.sqlite)).toEqual(recorded);
          } finally {
            retainedReader.close();
          }
          expect(isScopeAdmitted(dataRoot, 'workspace', retiredWorkspaceId)).toBe(false);
          expect(() => store.getWorkspace(retiredWorkspaceId)).toThrow(
            expect.objectContaining({ code: 'recovery_required' })
          );
          await expect(
            store.createThread(retiredWorkspaceId, 'Must remain retired')
          ).rejects.toMatchObject({ code: 'recovery_required' });
          expect(existsSync(snapshotPath) ? readFileSync(snapshotPath) : null).toEqual(
            retainedBytes
          );
        } finally {
          observe.mockRestore();
          physicalPeer.mockRestore();
          recorder.mockRestore();
          capacityLog.mockRestore();
        }
      } finally {
        for (const join of joins) await join();
        await native.restore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { recursive: true, force: true });
      }
    },
    60_000
  );
});
