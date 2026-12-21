// Contract: docs/core/workspace-sync.md and docs/core/runtime-model.md: workspace-change
// ingress validates lineage, strategy, snapshots, and patch digests through public
// publishWorkspaceCollections without mutating host Git branches, preserves conflicting
// artifacts untouched, adopts exact orphan artifacts idempotently, and passes failedCloseout
// to cleanup on rejected lineage.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  WorkspaceInputSnapshot,
  WorkspaceMaterializationRecord,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import { deriveEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import { createInMemoryRuntimeConfigSnapshot } from '../config/runtime-config.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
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
import type { WorkerGovernanceWorkspaceChangeRecord } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { getFilesystemWorkspaceStagingRoot } from './workspace-filesystem-staging.js';
import {
  listWorkspaceChangeSets,
  listWorkspaceInputSnapshots,
  listWorkspaceSyncReviews,
  recordWorkspaceInputSnapshots,
  recordWorkspaceMaterializationRecords,
} from './workspace-sync-records.js';

function runTestGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function testGitRefExists(repositoryPath: string, reference: string): boolean {
  try {
    runTestGit(repositoryPath, ['show-ref', '--verify', '--quiet', reference]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates one shared admitted root with real Core/Workspace lineage, matching
 * scheduler attempt, and separately persisted trusted input snapshot and
 * materialization record so public `publishWorkspaceCollections` exercises
 * workspace-change validation rather than 403 authority rejection.
 */
async function createWorkspaceChangeIngressFixture(
  name: string,
  strategy: 'git' | 'filesystem',
  options: {
    readonly inputStrategy?: 'git' | 'filesystem';
    readonly materializationStrategy?: 'git' | 'filesystem';
    readonly persistTrustedMaterialization?: boolean;
  } = {}
) {
  const timestamp = '2026-07-11T00:00:00.000Z';
  const requestId = '00000000-0000-4000-8000-000000000260';
  const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
  const resourceId = 'repo';
  const reviewId = `swr_ingress_${name}`;
  const changeSetId = `wcs_ingress_${name}`;
  const inputSnapshotId = `wis_ingress_${name}`;
  const materializationRecordId = `wmr_ingress_${name}`;
  const repositoryPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-repository-`));
  const stagingRootPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-staging-`));
  const targetRootPath = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-target-`));
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-ingress-${name}-data-`));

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
  const beforeDigest = `sha256:${'1'.repeat(64)}`;
  const afterDigest = `sha256:${'2'.repeat(64)}`;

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

  const executor = new WorkerGovernanceTurnExecutor({
    backend: new FakeWorkerGovernanceBackend(),
    coreDb,
    createLaunchId: () => launchId,
    environmentBackend: { kind: 'openshell' },
    fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
    now: () => timestamp,
  });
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

  const version =
    strategy === 'git'
      ? { commit: baseCommit, contentDigest: null }
      : { commit: null, contentDigest: beforeDigest };
  const inputStrategy = options.inputStrategy ?? strategy;
  const materializationStrategy = options.materializationStrategy ?? strategy;
  const inputSnapshot: WorkspaceInputSnapshot = {
    backend: { capabilitySummary: [], kind: 'openshell', label: 'OpenShell worker backend' },
    base: version,
    createdAt: timestamp,
    generatedFiles: [],
    id: inputSnapshotId,
    ignoredPaths: [],
    pathScope: [resourceId],
    resourceId,
    resourceKind: inputStrategy === 'git' ? 'git_repository' : 'filesystem',
    strategy: inputStrategy,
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
    strategy: materializationStrategy,
    workerSessionId: `session_ingress_${name}`,
    workspaceId,
  };
  if (options.persistTrustedMaterialization !== false) {
    const setupDb = openTestWorkspaceDb(coreDb);
    try {
      recordWorkspaceInputSnapshots(setupDb, [inputSnapshot]);
      recordWorkspaceMaterializationRecords(setupDb, [materializationRecord]);
    } finally {
      closeTestCoreDb(setupDb);
    }
  }

  const record: WorkerGovernanceWorkspaceChangeRecord = {
    changeSet: {
      artifactIds: [],
      base: version,
      bundle: null,
      changedPaths: [{ binary: false, path: 'README.md', status: 'modified' }],
      createdAt: timestamp,
      evidenceRefs: [{ kind: 'worker', ref: turn.id }],
      head:
        strategy === 'git'
          ? { commit: 'f'.repeat(baseCommit.length), contentDigest: null }
          : { commit: null, contentDigest: afterDigest },
      id: changeSetId,
      inputSnapshotId,
      materializationRecordId,
      patch:
        strategy === 'git'
          ? {
              bytes: Buffer.byteLength(patchText, 'utf8'),
              digest: patchDigest,
              ref: 'worker-session://workspace.patch',
            }
          : null,
      redaction: { notes: [], status: 'no-sensitive-content-found' },
      resourceId,
      strategy,
      workspaceId,
    },
    filesystemApply:
      strategy === 'filesystem'
        ? {
            before: {
              contentDigest: beforeDigest,
              createdAt: timestamp,
              entries: [],
              resourceId,
              workspaceId,
            },
            stagingRootPath,
            targetRootPath,
          }
        : null,
    patchPayload:
      strategy === 'git'
        ? {
            bytes: Buffer.byteLength(patchText, 'utf8'),
            digest: patchDigest,
            mediaType: 'text/x-diff',
            text: patchText,
          }
        : null,
    review: {
      actionCenterRowId: `workspace-review:${reviewId}`,
      changeSetId,
      createdAt: timestamp,
      diffSummary: { additions: 1, deletions: 0, filesChanged: 1 },
      id: reviewId,
      riskSummary: 'One changed path staged for human review.',
      staging:
        strategy === 'git'
          ? {
              branch: `openkit/review/${reviewId}`,
              ref: `staging://workspace/${changeSetId}`,
              strategy: 'git_worktree',
            }
          : {
              branch: null,
              ref: `filesystem-staging://${reviewId}`,
              strategy: 'filesystem_staging',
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
    executor,
    inputSnapshot,
    materializationRecord,
    record,
    repositoryPath,
    requestId,
    reviewBranchRef: `refs/heads/openkit/review/${reviewId}`,
    reviewId,
    stagingRootPath,
    store,
    targetRootPath,
    timestamp,
    workspaceId,
    async dispose() {
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { force: true, recursive: true });
      rmSync(repositoryPath, { force: true, recursive: true });
      rmSync(stagingRootPath, { force: true, recursive: true });
      rmSync(targetRootPath, { force: true, recursive: true });
    },
  };
}

function withWorkspaceReadDb<T>(
  fixture: Awaited<ReturnType<typeof createWorkspaceChangeIngressFixture>>,
  read: (db: ReturnType<typeof openTestWorkspaceDb>) => T
): T {
  const db = openTestWorkspaceDb(fixture.coreDb);
  try {
    return read(db);
  } finally {
    closeTestCoreDb(db);
  }
}

describe('worker Workspace-change ingress', () => {
  it.each(['utf8', 'non-utf8'] as const)(
    'retains worker Git evidence without staging a host branch: $0',
    async (format) => {
      const fixture = await createWorkspaceChangeIngressFixture('staged_review_branch', 'git');
      onTestFinished(() => fixture.dispose());

      const stagedBytes =
        format === 'utf8' ? Buffer.from('# Demo\n\nReviewed.\n') : Buffer.from([98, 255, 10]);
      writeFileSync(join(fixture.repositoryPath, 'README.md'), stagedBytes);
      const patchBytes = execFileSync(
        'git',
        ['diff', '--binary', '--full-index', '--no-ext-diff'],
        { cwd: fixture.repositoryPath }
      );
      writeFileSync(join(fixture.repositoryPath, 'README.md'), '# Demo\n');
      const digest = `sha256:${createHash('sha256').update(patchBytes).digest('hex')}`;
      const record: WorkerGovernanceWorkspaceChangeRecord = {
        ...fixture.record,
        changeSet: {
          ...fixture.record.changeSet,
          patch: { ...fixture.record.changeSet.patch!, digest, bytes: patchBytes.length },
        },
        patchPayload: {
          mediaType: 'text/x-diff',
          digest,
          bytes: patchBytes.length,
          text: patchBytes.toString(format === 'utf8' ? 'utf8' : 'base64'),
          ...(format === 'non-utf8' ? { encoding: 'base64' as const } : {}),
        },
      };
      const baseCommit = runTestGit(fixture.repositoryPath, ['rev-parse', 'HEAD']).trim();
      const initialStatus = runTestGit(fixture.repositoryPath, ['status', '--short']);
      const initialWorktrees = runTestGit(fixture.repositoryPath, [
        'worktree',
        'list',
        '--porcelain',
      ]);

      await fixture.executor.publishWorkspaceCollections(
        fixture.store,
        fixture.environmentPackage,
        [record]
      );

      const branchCommit = record.changeSet.head.commit;
      expect(() =>
        runTestGit(fixture.repositoryPath, ['rev-parse', '--verify', fixture.reviewBranchRef])
      ).toThrow();
      expect(
        withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
      ).toEqual([
        expect.objectContaining({
          artifactId: fixture.artifactId,
          patchPayload: record.patchPayload,
        }),
      ]);
      expect(runTestGit(fixture.repositoryPath, ['rev-parse', 'HEAD']).trim()).toBe(baseCommit);
      expect(runTestGit(fixture.repositoryPath, ['status', '--short'])).toBe(initialStatus);
      expect(runTestGit(fixture.repositoryPath, ['worktree', 'list', '--porcelain'])).toBe(
        initialWorktrees
      );
      expect(
        withWorkspaceReadDb(fixture, (db) => listWorkspaceChangeSets(db, fixture.workspaceId))
      ).toEqual([
        expect.objectContaining({
          head: expect.objectContaining({ commit: branchCommit }),
          id: record.changeSet.id,
        }),
      ]);
      const artifact = fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId);
      const body = JSON.stringify(
        {
          changeSet: {
            ...record.changeSet,
            head: { ...record.changeSet.head, commit: branchCommit },
          },
          patchPayload: record.patchPayload,
          review: record.review,
        },
        null,
        2
      );
      expect(artifact).toMatchObject({
        content: { body, format: 'json' },
        contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
        lastMutationRequestId: fixture.requestId,
        origin: {
          kind: 'turn-output',
          requestId: fixture.requestId,
          threadId: fixture.environmentPackage.scope.threadId,
          turnId: fixture.environmentPackage.scope.turnId,
        },
        status: 'ready',
        version: 1,
      });
      expect(
        fixture.store.getTurnEvents(fixture.environmentPackage.scope.turnId).map((event) => ({
          event: event.event,
          requestId: event.requestId,
          type: event.data.type,
        }))
      ).toEqual([
        { event: 'item.created', requestId: fixture.requestId, type: 'item-created' },
        { event: 'item.completed', requestId: fixture.requestId, type: 'item-completed' },
        { event: 'artifact.created', requestId: fixture.requestId, type: 'artifact-created' },
      ]);
    }
  );

  it('accepts equivalent workspace bases with different object key order', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('equivalent_base_key_order', 'git');
    onTestFinished(() => fixture.dispose());

    const record: WorkerGovernanceWorkspaceChangeRecord = {
      ...fixture.record,
      changeSet: {
        ...fixture.record.changeSet,
        base: {
          contentDigest: fixture.record.changeSet.base.contentDigest,
          commit: fixture.record.changeSet.base.commit,
        },
      },
    };

    await fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
      record,
    ]);

    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([
      expect.objectContaining({ review: expect.objectContaining({ id: fixture.reviewId }) }),
    ]);
  });

  it('rejects a workspace review without package request proof before Artifact or Review writes', async () => {
    const fixture = await createWorkspaceChangeIngressFixture(
      'missing_package_request_proof',
      'git'
    );
    const createArtifact = vi.spyOn(fixture.store, 'createArtifact');
    onTestFinished(async () => {
      createArtifact.mockRestore();
      await fixture.dispose();
    });

    fixture.environmentPackage.scope.requestId = null;

    const ingressError = await fixture.executor
      .publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [fixture.record])
      .catch((error: unknown) => error);
    expect(ingressError).toBeInstanceOf(Error);
    expect((ingressError as { status?: number }).status).not.toBe(403);
    expect(createArtifact).not.toHaveBeenCalled();
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([]);
  });

  it('stores worker Git evidence in the owner-independent workspace', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('actor_scope', 'git');
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-actor-scope-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    onTestFinished(async () => {
      await fixture.dispose();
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
    const workspace = store.listWorkspaces().find((candidate) => candidate.kind === 'code');
    if (!workspace) {
      throw new Error('Demo workspace was not created.');
    }
    const thread = store.listThreads(workspace.id)[0];
    if (!thread) {
      throw new Error('Demo thread was not created.');
    }
    const turn = await createAssignedTurn(
      store,
      workspace.id,
      thread.id,
      'Persist workspace review records'
    );
    closeTestCoreDb(openTestWorkspaceDb(coreDb, workspace.id));
    const backend = new FakeWorkerGovernanceBackend();
    const collectWorkspaceChanges = vi
      .spyOn(backend, 'collectWorkspaceChanges')
      .mockImplementation(async () => {
        if (!backend.lastPackage) {
          throw new Error('Workspace package was not materialized.');
        }
        const commit = backend.lastPackage.workspace.inputs[0]?.source.commit;
        if (typeof commit !== 'string') {
          throw new Error('Workspace package did not capture its Git base.');
        }
        const base = { commit, contentDigest: null };
        return [
          {
            ...fixture.record,
            changeSet: {
              ...fixture.record.changeSet,
              base,
              evidenceRefs: [{ kind: 'worker', ref: turn.id }],
              inputSnapshotId: `wis_${backend.lastPackage.snapshotId}_repo`,
              materializationRecordId: `wmr_${backend.lastPackage.snapshotId}_repo`,
              workspaceId: workspace.id,
            },
            review: {
              ...fixture.record.review,
              workspaceId: workspace.id,
            },
          },
        ];
      });
    onTestFinished(() => collectWorkspaceChanges.mockRestore());

    const remoteCatalog = {
      schemaVersion: 1 as const,
      sources: [
        {
          id: 'repo',
          displayName: 'Remote Git source',
          kind: 'git' as const,
          access: 'read-write' as const,
          allowedSlotKinds: ['worktree' as const],
          sensitivity: 'internal' as const,
          status: 'active' as const,
          locator: {
            url: 'https://example.invalid/source.git',
            commit: fixture.record.changeSet.base.commit!,
          },
        },
      ],
    };
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => testEntityId('launch', 'as_actor_scope_1'),
        environmentBackend: { kind: 'openshell' },
        now: () => fixture.timestamp,
        readRuntimeConfig: () =>
          createInMemoryRuntimeConfigSnapshot({
            dataRoot: null,
            agentManifests: [createTestAgentSetup().manifest],
            workspaceDataSourceCatalogs: [
              {
                workspaceId: workspace.id,
                path: 'data-sources.jsonc',
                catalog: remoteCatalog,
              },
            ],
          }),
      },
      true
    );

    let startError: unknown = null;
    try {
      await startWithExecutorAttempt(
        coreDb,
        executor,
        store,
        turn,
        testEntityId('launch', 'as_actor_scope_1'),
        fixture.timestamp,
        'Persist workspace review records',
        {
          agentSetup: createTestAgentSetup(),
          requestId: '00000000-0000-4000-8000-000000000203',
          triggerActor: turn.triggerActor,
          workspaceCwd: null,
          workspaceDataSourceCatalog: remoteCatalog,
          workspaceSourceRefs: { repo: 'repo' },
          workspaceRoots: [
            {
              access: 'read-write',
              id: 'repo',
              sourceKind: 'remote-git',
              sourceCommit: fixture.record.changeSet.base.commit!,
              workerPath: '/workspace/repo',
            },
          ],
        }
      );
    } catch (error) {
      startError = error;
    }

    const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
    try {
      expect.soft(startError).toBeNull();
      expect.soft(listWorkspaceInputSnapshots(workspaceDb, workspace.id)).toHaveLength(1);
      expect.soft(listWorkspaceSyncReviews(workspaceDb, workspace.id)).toEqual([]);
      expect.soft(listWorkspaceChangeSets(workspaceDb, workspace.id)).toEqual([]);
      const evidence = store.getArtifact(
        workspace.id,
        deriveEntityId('ar', ['workspace_changes', turn.id, fixture.reviewId])
      );
      expect(evidence).toMatchObject({
        workspaceId: workspace.id,
        origin: { threadId: turn.threadId, turnId: turn.id },
        title: 'Git work evidence',
        content: { format: 'json' },
      });
      const body = JSON.parse(evidence.content.body);
      expect(body).toMatchObject({
        changeSet: {
          id: fixture.record.changeSet.id,
          workspaceId: workspace.id,
          resourceId: 'repo',
        },
        patchPayload: fixture.record.patchPayload,
      });
      expect(body).not.toHaveProperty('review');
    } finally {
      closeTestCoreDb(workspaceDb);
    }
  });

  it('retains a complete Artifact for exact retry when later ingress persistence fails', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('artifact_compensation', 'git');
    const createArtifact = fixture.store.createArtifact.bind(fixture.store);
    const publication = vi
      .spyOn(fixture.store, 'createArtifact')
      .mockImplementation(async (artifact) => {
        const created = await createArtifact(artifact);
        if (artifact.id === fixture.artifactId) {
          throw new Error('artifact persistence failed after write');
        }
        return created;
      });
    onTestFinished(async () => {
      publication.mockRestore();
      await fixture.dispose();
    });

    await expect(
      fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
        fixture.record,
      ])
    ).rejects.toThrow('artifact persistence failed after write');

    const retainedArtifact = fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId);
    expect(
      (await createDemoStore({ dataRoot: fixture.dataRoot })).getArtifact(
        fixture.workspaceId,
        fixture.artifactId
      )
    ).toEqual(retainedArtifact);
    expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceChangeSets(db, fixture.workspaceId))
    ).toEqual([]);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([]);

    publication.mockRestore();
    await fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
      fixture.record,
    ]);

    expect(fixture.store.listArtifacts(fixture.workspaceId)).toEqual([retainedArtifact]);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([expect.objectContaining({ artifactId: fixture.artifactId })]);
  });

  it('retains a refinement-only candidate without staging a Git review branch', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('refinement_only', 'git');
    onTestFinished(() => fixture.dispose());

    const record: WorkerGovernanceWorkspaceChangeRecord = {
      ...fixture.record,
      review: {
        ...fixture.record.review,
        staging: { ...fixture.record.review.staging, branch: null },
        validation: [
          {
            command: 'workspace-snapshot-apply',
            status: 'failed' as const,
            ref: null,
          },
        ],
      },
    };

    const beforeAuditIds = new Set(
      withWorkspaceReadDb(fixture, (db) =>
        listWorkspaceAuditEvents(db, fixture.workspaceId).map((event) => event.id)
      )
    );
    await expect(
      fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
        record,
      ])
    ).resolves.toBeUndefined();
    expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([
      expect.objectContaining({
        review: expect.objectContaining({ staging: expect.objectContaining({ branch: null }) }),
      }),
    ]);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceChangeSets(db, fixture.workspaceId))
    ).toHaveLength(1);
    expect(
      withWorkspaceReadDb(fixture, (db) =>
        listWorkspaceAuditEvents(db, fixture.workspaceId).filter(
          (event) => !beforeAuditIds.has(event.id)
        )
      )
    ).toEqual([
      expect.objectContaining({
        action: 'workspace.review.stage',
        actor: {
          kind: 'agent',
          id: fixture.environmentPackage.agent.agentId,
          responsibleUserId: LOCAL_USER_ID,
        },
        agentId: fixture.environmentPackage.agent.agentId,
        launchId: fixture.environmentPackage.scope.launchId,
        requestId: fixture.environmentPackage.scope.requestId,
        threadId: fixture.environmentPackage.scope.threadId,
        turnId: fixture.environmentPackage.scope.turnId,
      }),
    ]);
  });

  const rejectedIngressCases: readonly {
    readonly inputStrategy?: 'git' | 'filesystem';
    readonly materializationStrategy?: 'git' | 'filesystem';
    readonly mutate: (
      record: WorkerGovernanceWorkspaceChangeRecord
    ) => WorkerGovernanceWorkspaceChangeRecord;
    readonly name: string;
    readonly strategy: 'git' | 'filesystem';
  }[] = [
    ...(['accepted'] as const).map((status) => ({
      mutate: (record: WorkerGovernanceWorkspaceChangeRecord) => ({
        ...record,
        review: { ...record.review, status },
      }),
      name: `non-pending ${status} review`,
      strategy: 'git' as const,
    })),
    {
      mutate: (record) => ({
        ...record,
        review: {
          ...record.review,
          staging: {
            branch: null,
            ref: `filesystem-staging://${record.review.id}`,
            strategy: 'filesystem_staging',
          },
        },
      }),
      name: 'Git change set with filesystem staging',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        review: {
          ...record.review,
          staging: {
            branch: `openkit/review/${record.review.id}`,
            ref: `staging://workspace/${record.changeSet.id}`,
            strategy: 'git_worktree',
          },
        },
      }),
      name: 'filesystem change set with Git staging',
      strategy: 'filesystem',
    },
    {
      inputStrategy: 'filesystem',
      mutate: (record) => record,
      name: 'change-set and input-snapshot strategy mismatch',
      strategy: 'git',
    },
    {
      materializationStrategy: 'filesystem',
      mutate: (record) => record,
      name: 'change-set and materialization strategy mismatch',
      strategy: 'git',
    },
    {
      mutate: (record) => ({ ...record, filesystemApply: null }),
      name: 'filesystem change set without apply metadata',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: {
                ...record.filesystemApply.before,
                workspaceId: 'ws_00000000-0000-71f5-922f-6fd42f52f580',
              },
            }
          : null,
      }),
      name: 'filesystem before snapshot from another workspace',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: { ...record.filesystemApply.before, resourceId: 'repo_other' },
            }
          : null,
      }),
      name: 'filesystem before snapshot from another resource',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({
        ...record,
        filesystemApply: record.filesystemApply
          ? {
              ...record.filesystemApply,
              before: {
                ...record.filesystemApply.before,
                contentDigest: `sha256:${'9'.repeat(64)}`,
              },
            }
          : null,
      }),
      name: 'filesystem before snapshot with another content digest',
      strategy: 'filesystem',
    },
    {
      mutate: (record) => ({ ...record, patchPayload: null }),
      name: 'Git change set without patch payload',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        changeSet: { ...record.changeSet, patch: null },
      }),
      name: 'Git change set without patch reference',
      strategy: 'git',
    },
    {
      mutate: (record) => ({
        ...record,
        patchPayload: record.patchPayload
          ? { ...record.patchPayload, digest: `sha256:${'8'.repeat(64)}` }
          : null,
      }),
      name: 'Git patch payload that mismatches its reference',
      strategy: 'git',
    },
  ];

  it('retains Git-source output as evidence without a host repository or apply review', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('vendor_git_evidence', 'git');
    onTestFinished(() => fixture.dispose());

    fixture.environmentPackage.workspace = {
      inputs: [{ id: 'repo', access: 'read-write', source: { kind: 'git' } }],
    } as AgentEnvironmentPackage['workspace'];

    await fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
      fixture.record,
    ]);
    expect(
      fixture.store
        .listArtifacts(fixture.workspaceId)
        .find((artifact) => artifact.id === fixture.artifactId)
    ).toMatchObject({ kind: 'diff', title: 'Git work evidence' });
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([]);
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceChangeSets(db, fixture.workspaceId))
    ).toEqual([]);
    expect(testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef)).toBe(false);
  });

  it('reports a non-secret workspace review actionability reason', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('actionability_reason', 'git');
    onTestFinished(() => fixture.dispose());

    const ingressError = await fixture.executor
      .publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
        { ...fixture.record, patchPayload: null },
      ])
      .catch((error: unknown) => error);

    expect(ingressError).toMatchObject({
      message: `Workspace review is not actionable (git_patch_invalid): ${fixture.reviewId}`,
    });
  });

  it.each(rejectedIngressCases)(
    'rejects $name before review effects',
    async ({ inputStrategy, materializationStrategy, mutate, name, strategy }) => {
      const fixture = await createWorkspaceChangeIngressFixture(
        name.replaceAll(/[^a-z0-9]+/gi, '_').toLowerCase(),
        strategy,
        { inputStrategy, materializationStrategy }
      );
      onTestFinished(() => fixture.dispose());

      const ingressError = await fixture.executor
        .publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
          mutate(fixture.record),
        ])
        .catch((error: unknown) => error);

      expect((ingressError as { status?: number })?.status).not.toBe(403);
      expect({
        branchExists: testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef),
        changeSetIds: withWorkspaceReadDb(fixture, (db) =>
          listWorkspaceChangeSets(db, fixture.workspaceId).map((changeSet) => changeSet.id)
        ),
        filesystemStagingExists: withWorkspaceReadDb(fixture, (db) =>
          Boolean(getFilesystemWorkspaceStagingRoot(db, fixture.workspaceId, fixture.reviewId))
        ),
        rejected: ingressError instanceof Error,
        reviewArtifactIds: fixture.store
          .listArtifacts(fixture.workspaceId)
          .filter((artifact) => artifact.id === fixture.artifactId)
          .map((artifact) => artifact.id),
        reviewIds: withWorkspaceReadDb(fixture, (db) =>
          listWorkspaceSyncReviews(db, fixture.workspaceId).map((item) => item.review.id)
        ),
      }).toEqual({
        branchExists: false,
        changeSetIds: [],
        filesystemStagingExists: false,
        rejected: true,
        reviewArtifactIds: [],
        reviewIds: [],
      });
    }
  );

  it('rejects a conflicting pre-existing review artifact without overwriting or deleting it', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('conflicting_artifact', 'git');
    onTestFinished(() => fixture.dispose());

    const body = 'Unrelated artifact content.';
    const existingArtifact = await fixture.store.createArtifact({
      content: { body, format: 'markdown' },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      createdAt: fixture.timestamp,
      id: fixture.artifactId,
      kind: 'diff',
      lastMutationRequestId: fixture.requestId,
      origin: {
        kind: 'turn-output',
        requestId: fixture.requestId,
        threadId: fixture.environmentPackage.scope.threadId,
        turnId: fixture.environmentPackage.scope.turnId,
      },
      status: 'ready',
      summary: 'Existing unrelated artifact.',
      threadId: fixture.environmentPackage.scope.threadId,
      title: 'Existing unrelated artifact',
      turnId: fixture.environmentPackage.scope.turnId,
      updatedAt: fixture.timestamp,
      version: 1,
      workspaceId: fixture.workspaceId,
    });

    const ingressError = await fixture.executor
      .publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [fixture.record])
      .catch((error: unknown) => error);

    expect((ingressError as { status?: number })?.status).not.toBe(403);
    expect(fixture.store.listArtifacts(fixture.workspaceId)).toEqual([existingArtifact]);
    expect({
      artifactUnchanged:
        JSON.stringify(fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId)) ===
        JSON.stringify(existingArtifact),
      branchExists: testGitRefExists(fixture.repositoryPath, fixture.reviewBranchRef),
      changeSetIds: withWorkspaceReadDb(fixture, (db) =>
        listWorkspaceChangeSets(db, fixture.workspaceId).map((changeSet) => changeSet.id)
      ),
      rejected: ingressError instanceof Error,
      reviewIds: withWorkspaceReadDb(fixture, (db) =>
        listWorkspaceSyncReviews(db, fixture.workspaceId).map((item) => item.review.id)
      ),
    }).toEqual({
      artifactUnchanged: true,
      branchExists: false,
      changeSetIds: [],
      rejected: true,
      reviewIds: [],
    });
  });

  it('passes failedCloseout into backend cleanup after rejected Workspace-change lineage', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-governance-failed-closeout-'));
    const coreDb = createTestCoreDb(dataRoot);
    ensureLocalUser(coreDb);
    const fixture = await createWorkspaceChangeIngressFixture(
      'failed_closeout_missing_target',
      'git'
    );
    onTestFinished(async () => {
      await fixture.dispose();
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
      'Fail missing-target handoff'
    );
    const launchId = testEntityId('launch', 'as_failed_closeout_1');
    const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
    const sandboxBindingRef = 'lease-binding:failed-closeout';
    await recordExecutorAttempt(coreDb, {
      launchId,
      packageSnapshotId,
      sandboxBindingRef,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const backend = new FakeWorkerGovernanceBackend();
    vi.spyOn(backend, 'collectWorkspaceChanges').mockResolvedValue([fixture.record]);
    const cleanupSession = vi.spyOn(backend, 'cleanupSession');
    const executor = await createAdmittedModeledWorkerExecutor({
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      backend,
      coreDb,
      createLaunchId: () => launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
    });

    await expect(
      executor.startTurn(store, turn.id, 'Fail missing-target handoff', {
        attemptId: testEntityId('attempt', `lease_${turn.id}`),
        launchId,
        agentSetup: createTestAgentSetup(),
        requestId: '00000000-0000-4000-8000-000000000257',
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toThrow('Workspace review lineage mismatch');
    expect(cleanupSession).toHaveBeenCalledWith(expect.any(Object), { failedCloseout: true });
  });

  it('adopts an exact orphan review artifact without rewriting it', async () => {
    const fixture = await createWorkspaceChangeIngressFixture('exact_orphan_artifact', 'git');
    const review = fixture.record.review;
    const body = JSON.stringify(
      {
        changeSet: fixture.record.changeSet,
        patchPayload: fixture.record.patchPayload,
        review,
      },
      null,
      2
    );
    const orphanArtifact = await fixture.store.createArtifact({
      content: { body, format: 'json' },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      createdAt: fixture.timestamp,
      id: fixture.artifactId,
      kind: 'diff',
      lastMutationRequestId: fixture.requestId,
      origin: {
        kind: 'turn-output',
        requestId: fixture.requestId,
        threadId: fixture.environmentPackage.scope.threadId,
        turnId: fixture.environmentPackage.scope.turnId,
      },
      status: 'ready',
      summary: review.riskSummary,
      threadId: fixture.environmentPackage.scope.threadId,
      title: 'Workspace changes ready for review',
      turnId: fixture.environmentPackage.scope.turnId,
      updatedAt: fixture.timestamp,
      version: 1,
      workspaceId: fixture.workspaceId,
    });
    const createArtifact = vi.spyOn(fixture.store, 'createArtifact');
    onTestFinished(async () => {
      createArtifact.mockRestore();
      await fixture.dispose();
    });

    await fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
      fixture.record,
    ]);
    await fixture.executor.publishWorkspaceCollections(fixture.store, fixture.environmentPackage, [
      fixture.record,
    ]);

    expect(createArtifact.mock.calls.length).toBe(0);
    expect(fixture.store.getArtifact(fixture.workspaceId, fixture.artifactId)).toEqual(
      orphanArtifact
    );
    expect(
      withWorkspaceReadDb(fixture, (db) => listWorkspaceSyncReviews(db, fixture.workspaceId))
    ).toEqual([expect.objectContaining({ artifactId: fixture.artifactId, review })]);
    expect(fixture.store.getTurnEvents(fixture.environmentPackage.scope.turnId)).toEqual([]);
  });
});
