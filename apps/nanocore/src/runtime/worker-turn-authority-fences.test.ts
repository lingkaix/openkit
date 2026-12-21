// Contract: docs/core/authority.md and docs/core/runtime-model.md: worker Turns and release
// collection publication enforce live user, server-admin token, workspace/artifact authority,
// and Workspace deletion fences before materialization or output publication.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import * as operationAuthorizer from '../auth/operation-authorizer.js';
import { listWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
  WORKSPACE_MUTATION_LATE_PUBLISHERS,
} from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  readAdmittedBackendSession,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from '../test-support/app.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  recordExecutorAttempt,
  startWithExecutorAttempt,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createPlacementTestAccount } from '../test-support/workspace-membership-location.js';
import type { WorkerGovernanceWorkspaceChangeRecord } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { importWorkerRuntimeProvenance } from './worker-runtime-provenance.js';
import {
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
  listWorkspaceSyncReviews,
  recordWorkspaceInputSnapshots,
  recordWorkspaceMaterializationRecords,
} from './workspace-sync-records.js';

function runTestGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

async function disableUserViaOperation(
  coreDb: CoreDb,
  store: Awaited<ReturnType<typeof createDemoStore>>,
  targetUserId: string
): Promise<void> {
  const app = createApp({ coreDb, dataRoot: coreDb.dataRoot, store });
  const response = await app.request(
    ...operationRequest(
      'user.disable',
      { targetUserId },
      { body: JSON.stringify({ requestId: randomUUID() }) }
    )
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const disabled = await response.json();
  expect(disabled.user.status).toBe('disabled');
}

async function createSharedPublicationFixture(name: string) {
  const timestamp = '2026-07-11T00:00:00.000Z';
  const requestId = '00000000-0000-4000-8000-000000000260';
  const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
  const resourceId = 'repo';
  const reviewId = `swr_ingress_${name}`;
  const changeSetId = `wcs_ingress_${name}`;
  const inputSnapshotId = `wis_ingress_${name}`;
  const materializationRecordId = `wmr_ingress_${name}`;
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-collection-publication-${name}-`));
  const repositoryPath = mkdtempSync(join(tmpdir(), `openkit-collection-repo-${name}-`));

  runTestGit(repositoryPath, ['init', '-b', 'main']);
  runTestGit(repositoryPath, ['config', 'user.email', 'repository@example.invalid']);
  runTestGit(repositoryPath, ['config', 'user.name', 'Repository User']);
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n', 'utf8');
  runTestGit(repositoryPath, ['add', 'README.md']);
  runTestGit(repositoryPath, ['commit', '-m', 'initial']);
  const baseCommit = runTestGit(repositoryPath, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n\nReviewed.\n', 'utf8');
  const patchText = runTestGit(repositoryPath, [
    'diff',
    '--binary',
    '--no-ext-diff',
    '--',
    'README.md',
  ]);
  writeFileSync(join(repositoryPath, 'README.md'), '# Demo\n', 'utf8');
  const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;

  const coreDb = createTestCoreDb(dataRoot);
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });
  const turn = await createAssignedTurn(
    store,
    workspaceId,
    DEFAULT_WORKER_THREAD_ID,
    `Validate ${name}`
  );
  const launchId = testEntityId('launch', `as_ingress_${name}`);
  const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  await recordExecutorAttempt(coreDb, {
    launchId,
    packageSnapshotId,
    requestId,
    sandboxBindingRef,
    threadId: turn.threadId,
    triggerActor: turn.triggerActor,
    turnId: turn.id,
    turnInput: `Validate ${name}`,
    workspaceId,
  });

  const version = { commit: baseCommit, contentDigest: null };
  const inputSnapshot: WorkspaceInputSnapshot = {
    backend: { capabilitySummary: [], kind: 'openshell', label: 'OpenShell worker backend' },
    base: version,
    createdAt: timestamp,
    generatedFiles: [],
    id: inputSnapshotId,
    ignoredPaths: [],
    pathScope: [resourceId],
    resourceId,
    resourceKind: 'git_repository',
    strategy: 'git',
    workspaceId,
    writableRoots: [resourceId],
  };
  const materializationRecord: WorkspaceMaterializationRecord = {
    backendKind: 'openshell',
    base: version,
    createdAt: timestamp,
    id: materializationRecordId,
    inputSnapshotId,
    materializedRootRef: `/workspace/${resourceId}`,
    packageSnapshotId,
    policyDigest: `sha256:${'3'.repeat(64)}`,
    readinessEvidence: [],
    strategy: 'git',
    workerSessionId: `session_ingress_${name}`,
    workspaceId,
  };
  const workspaceDb = openTestWorkspaceDb(coreDb);
  try {
    recordWorkspaceInputSnapshots(workspaceDb, [inputSnapshot]);
    recordWorkspaceMaterializationRecords(workspaceDb, [materializationRecord]);
  } finally {
    closeTestCoreDb(workspaceDb);
  }

  const environmentPackage = {
    agent: { agentId: turn.agentId },
    scope: {
      launchId,
      triggerActor: turn.triggerActor,
      requestId,
      threadId: turn.threadId,
      turnId: turn.id,
      workspaceId,
    },
    snapshotId: packageSnapshotId,
  } as AgentEnvironmentPackage;

  const record: WorkerGovernanceWorkspaceChangeRecord = {
    changeSet: {
      artifactIds: [],
      base: version,
      bundle: null,
      changedPaths: [{ binary: false, path: 'README.md', status: 'modified' }],
      createdAt: timestamp,
      evidenceRefs: [{ kind: 'worker', ref: turn.id }],
      head: { commit: 'f'.repeat(baseCommit.length), contentDigest: null },
      id: changeSetId,
      inputSnapshotId,
      materializationRecordId,
      patch: {
        bytes: Buffer.byteLength(patchText, 'utf8'),
        digest: patchDigest,
        ref: 'worker-session://workspace.patch',
      },
      redaction: { notes: [], status: 'no-sensitive-content-found' },
      resourceId,
      strategy: 'git',
      workspaceId,
    },
    filesystemApply: null,
    patchPayload: {
      bytes: Buffer.byteLength(patchText, 'utf8'),
      digest: patchDigest,
      mediaType: 'text/x-diff',
      text: patchText,
    },
    review: {
      actionCenterRowId: `workspace-review:${reviewId}`,
      changeSetId,
      createdAt: timestamp,
      diffSummary: { additions: 1, deletions: 0, filesChanged: 1 },
      id: reviewId,
      riskSummary: 'One changed path staged for human review.',
      staging: {
        branch: `openkit/review/${reviewId}`,
        ref: `staging://workspace/${changeSetId}`,
        strategy: 'git_worktree',
      },
      status: 'pending',
      updatedAt: timestamp,
      validation: [],
      workspaceId,
    },
  };

  return {
    artifactId: deriveEntityId('ar', ['workspace_changes', turn.id, reviewId]),
    coreDb,
    dataRoot,
    environmentPackage,
    record,
    repositoryPath,
    reviewId,
    store,
    workspaceId,
  };
}

describe('worker Turn authority and Workspace deletion fences', () => {
  it('rejects stale runtime authority before publishing worker output', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-stale-publication-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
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
      'Do not publish stale output'
    );
    const backend = new FakeWorkerGovernanceBackend();
    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      const transcript = { ...(await collectTranscript()) };
      delete transcript.itemsJsonl;
      await disableUserViaOperation(coreDb, store, LOCAL_USER_ID);
      return transcript;
    });
    const runtimeProvenanceImporter = vi.fn(importWorkerRuntimeProvenance);
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_governance_stale_publication_1'),
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
      runtimeProvenanceImporter,
    });

    await expect(
      startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_governance_stale_publication_1'),
        '2026-07-15T00:00:00.000Z',
        'Do not publish stale output',
        {
          agentSetup: createTestAgentSetup({
            requiredCapabilities: [
              'trusted-worker-inference-relay',
              'worker.runtime-provenance.v1',
            ],
          }),
          requestId: '00000000-0000-4000-8000-000000000235',
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        }
      )
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

    expect(backend.calls).toEqual([
      'materialize',
      'submit',
      'collectEvidence',
      'collectTranscript',
      'cleanupSession',
    ]);
    expect(runtimeProvenanceImporter).not.toHaveBeenCalled();
    expect(store.listArtifacts(workspaceIdForOwner(turn.owner))).toEqual([]);
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      expect(listWorkspaceEvidenceBundles(workspaceDb, workspaceIdForOwner(turn.owner))).toEqual(
        []
      );
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    expect(store.getTurnById(turn.id)).toMatchObject({
      error: { code: 'workspace_access_denied' },
      status: 'interrupted',
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(
      testEntityId('launch', 'as_governance_stale_publication_1')
    );
  });

  it.each(['workspace.write', 'artifact.write', 'deletion', 'allowed'] as const)(
    'fences release collection publication with current %s authority',
    async (mode) => {
      const fixture = await createSharedPublicationFixture(`publication_${mode}`);
      const realAuthority = operationAuthorizer.currentWorkerLineageWorkspaceAuthority;
      const authority = vi
        .spyOn(operationAuthorizer, 'currentWorkerLineageWorkspaceAuthority')
        .mockImplementation((db, lineage, operation, effectAuthority, options) =>
          operation === mode
            ? null
            : realAuthority(db, lineage, operation, effectAuthority, options)
        );
      onTestFinished(async () => {
        authority.mockRestore();
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.dataRoot, { force: true, recursive: true });
        rmSync(fixture.repositoryPath, { force: true, recursive: true });
      });

      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
        backend: new FakeWorkerGovernanceBackend(),
        coreDb: fixture.coreDb,
        environmentBackend: { kind: 'openshell' },
      });

      if (mode === 'deletion') {
        await getControlStoreWorkerClient().closeWorkspaceMutations(
          fixture.dataRoot,
          fixture.workspaceId
        );
      }
      const run = executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
        fixture.record,
      ]);
      if (mode === 'allowed') {
        await expect(run).resolves.toBeUndefined();
        expect(fixture.store.listArtifacts(fixture.workspaceId)).toEqual([
          expect.objectContaining({ id: fixture.artifactId }),
        ]);
        const readDb = openTestWorkspaceDb(fixture.coreDb);
        try {
          expect(listWorkspaceSyncReviews(readDb, fixture.workspaceId)).toEqual([
            expect.objectContaining({
              review: expect.objectContaining({ id: fixture.reviewId }),
            }),
          ]);
        } finally {
          closeTestCoreDb(readDb);
        }
        expect(authority.mock.calls.map((call) => [call[2], call[3]])).toEqual([
          ['workspace.write', true],
          ['artifact.write', true],
        ]);
        // The publisher must release its admission after staging.
        await expect(
          getControlStoreWorkerClient().closeWorkspaceMutations(
            fixture.dataRoot,
            fixture.workspaceId
          )
        ).resolves.toBeUndefined();
      } else {
        await expect(run).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
        expect(fixture.store.listArtifacts(fixture.workspaceId)).toEqual([]);
        const readDb = openTestWorkspaceDb(fixture.coreDb);
        try {
          expect(listWorkspaceSyncReviews(readDb, fixture.workspaceId)).toEqual([]);
        } finally {
          closeTestCoreDb(readDb);
        }
      }
    }
  );

  it('rejects worker output after the Workspace deletion fence closes', async () => {
    expect(WORKSPACE_MUTATION_LATE_PUBLISHERS).toEqual(['worker-turn-closeout']);
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-deletion-fence-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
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
      'Do not publish fenced output'
    );
    await recordExecutorAttempt(coreDb, {
      launchId: testEntityId('launch', 'as_governance_deletion_fence_1'),
      packageSnapshotId: `aepsnap_${turn.id}_${testEntityId('launch', 'as_governance_deletion_fence_1')}`,
      requestId: '00000000-0000-4000-8000-000000000236',
      sandboxBindingRef: `lease-binding:${turn.id}`,
      threadId: turn.threadId,
      triggerActor: turn.triggerActor,
      turnId: turn.id,
      turnInput: 'Do not publish fenced output',
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    const backend = new FakeWorkerGovernanceBackend();
    const workspaceId = workspaceIdForOwner(turn.owner);
    const collectTranscript = backend.collectTranscript.bind(backend);
    vi.spyOn(backend, 'collectTranscript').mockImplementation(async () => {
      const transcript = await collectTranscript();
      await getControlStoreWorkerClient().closeWorkspaceMutations(dataRoot, workspaceId);
      return transcript;
    });
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => testEntityId('launch', 'as_governance_deletion_fence_1'),
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    await expect(
      executor.startTurn(store, turn.id, 'Do not publish fenced output', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId: testEntityId('launch', 'as_governance_deletion_fence_1'),
        sandboxBindingRef: `lease-binding:${turn.id}`,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000236',
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });
    expect(store.listArtifacts(workspaceId)).toEqual([]);
    expect(store.getTurnById(turn.id)).toMatchObject({
      error: { code: 'workspace_access_denied' },
      status: 'interrupted',
    });
    expect(backend.collectTranscript).toHaveBeenCalledOnce();
    expect(getControlStoreWorkerClient().isWorkspaceLifecycleClosed(dataRoot, workspaceId)).toBe(
      true
    );
  });

  it.each([false, true])(
    'uses exact server-admin admission for nonmember Worker effects (revoked: %s)',
    async (revoked) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-admin-lineage-'));
      const coreDb = createTestCoreDb(dataRoot);
      ensureLocalUser(coreDb);
      onTestFinished(async () => {
        await shutdownControlStoreWorkerClient();
        closeTestCoreDb(coreDb);
        rmSync(dataRoot, { force: true, recursive: true });
      });

      const timestamp = '2026-07-15T00:00:03.000Z';
      const adminUserId = 'usr_00000000-0000-7916-9acc-f85082f95261';
      createPlacementTestAccount(coreDb, adminUserId);
      createOpenKitAccessTokenRecord(coreDb, {
        expiresAt: '2099-01-01T00:00:00.000Z',
        ownerUserId: adminUserId,
        scope: 'server-admin',
        tokenId: 'token_admin_worker_effect',
        workspaceIds: [],
      });
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: LOCAL_USER_ID,
        workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      });
      const actor = { kind: 'user', id: adminUserId } as const;
      const turn = await store.createTurn(
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        'Run as nonmember administrator',
        actor
      );
      await store.updateTurn(turn.id, { agentId: 'agent_codex_host' });
      const launchId = testEntityId('launch', 'as_admin_worker_effect');
      const sandboxBindingRef = 'lease-binding:admin-worker-effect';
      await recordExecutorAttempt(coreDb, {
        launchId,
        packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
        sandboxBindingRef,
        requestId: '00000000-0000-4000-8000-000000000237',
        threadId: turn.threadId,
        turnId: turn.id,
        turnInput: 'Run as nonmember administrator',
        triggerActor: actor,
        serverAdminTokenId: 'token_admin_worker_effect',
      });
      if (revoked) {
        revokeOpenKitAccessTokenRecord(coreDb, 'token_admin_worker_effect', new Date(timestamp));
      }
      const backend = new FakeWorkerGovernanceBackend();
      const executor = revoked
        ? new WorkerGovernanceTurnExecutor({
            fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
            backend,
            coreDb,
            now: () => timestamp,
            ...testWorkerExecutorNanoHostJoins(
              await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
            ),
          })
        : await createAdmittedModeledWorkerExecutor(
            {
              fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
              backend,
              coreDb,
              now: () => timestamp,
            },
            true
          );

      const execution = executor.startTurn(store, turn.id, 'Run as nonmember administrator', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000237',
        sandboxBindingRef,
        triggerActor: actor,
        workspaceRoots: [],
      });
      if (revoked) {
        await expect(execution).rejects.toMatchObject({
          code: 'workspace_access_denied',
          status: 403,
        });
        expect(backend.calls).toEqual([]);
      } else {
        await expect(execution).resolves.toBeUndefined();
        expect(backend.calls).toContain('submit');
        expect(store.getTurnById(turn.id)).toMatchObject({ status: 'completed' });
      }
    }
  );

  it('rechecks runtime authority before backend materialization', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-prematerialize-authority-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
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
      'Do not materialize stale work'
    );
    const launchId = testEntityId('launch', 'as_prematerialize_authority_1');
    const sandboxBindingRef = 'lease-binding:prematerialize-authority';
    await recordExecutorAttempt(coreDb, {
      launchId,
      packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    await disableUserViaOperation(coreDb, store, LOCAL_USER_ID);
    const backend = new FakeWorkerGovernanceBackend();
    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    await expect(
      executor.startTurn(store, turn.id, 'Do not materialize stale work', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000249',
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

    expect(backend.calls).toEqual([]);
    expect(
      await readAdmittedBackendSession(coreDb, testEntityId('attempt', `lease_${turn.id}`))
    ).toBeNull();
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      expect(listWorkspaceInputSnapshots(workspaceDb, workspaceIdForOwner(turn.owner))).toEqual([]);
      expect(
        listWorkspaceMaterializationRecords(workspaceDb, workspaceIdForOwner(turn.owner))
      ).toEqual([]);
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    expect(store.getTurnById(turn.id)).toMatchObject({
      error: { code: 'workspace_access_denied' },
      status: 'interrupted',
    });
    expect(store.getTurnLineage(turn)?.launchId).toBe(null);
  });
});
