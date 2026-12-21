// Contract: docs/core/context-package.md and docs/core/runtime-model.md: worker Context
// Package preparation classifies Turn causes, snapshots explicitly selected Artifacts,
// enforces Material inclusion precedence and live Policy-author/Knowledge/overview rechecks,
// preserves historical Knowledge revisions and pre-Turn Thread retrieval references, and gates
// null Knowledge strictly to exact Chat-subordinate Task identities.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getArtifactReview } from '../artifact-reviews.js';
import * as operationAuthorizer from '../auth/operation-authorizer.js';
import { isThreadVisible } from '../auth/thread-visibility.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import * as knowledgeOverviewReader from '../context/knowledge-overview.js';
import * as materialSourceReader from '../context/material-source-files.js';
import { admitModelRequest } from '../context/model-request-admission.js';
import { parseWorkerContextPackageTrace } from '../context/worker-context-package.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { artifactFilePayloadPath } from '../storage/artifacts/file-records.js';
import { withCanonicalFileWriteAdmission } from '../storage/canonical-write-capacity.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { retrieveWorkspaceKnowledge } from '../storage/index-rebuild.js';
import { testWorkerExecutorNanoHostJoins } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import {
  createAppWithLocalIdentity as createApp,
  createAppWithWorkspaceAuthority,
} from '../test-support/app.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { knowledgeOperationRequest } from '../test-support/knowledge-operation.js';
import { knowledgePageFixture } from '../test-support/knowledge-page.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { operationRequest } from '../test-support/operation-request.js';
import { writeManagedThreadPolicyFixture } from '../test-support/resource-policy.js';
import { closeTestCoreDb } from '../test-support/store.js';
import {
  createWorkerContextExecutorFixture,
  expectedTaskModeTurnId,
} from '../test-support/worker-context-executor.js';
import {
  createAdmittedModeledWorkerExecutor,
  createAssignedTurn,
  DEFAULT_WORKER_THREAD_ID,
  DEFAULT_WORKER_WORKSPACE_ID,
  FakeWorkerGovernanceBackend,
  openTestWorkspaceDb,
  turnRuntimeSha256,
} from '../test-support/worker-governance-executor.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  createPlacementTestAccount,
} from '../test-support/workspace-membership-location.js';
import {
  excludeThreadMaterial,
  getWorkspaceMaterialRevision,
  saveWorkspaceMaterialRevision,
  selectQueuedThreadMaterialRevision,
} from '../workspace-materials.js';
import * as attempts from './execution-attempt-records.js';
import { readGoalTaskPolicyContext, requiredTaskTurn } from './goal-task-policy-context.js';
import { commandInputHash } from './idempotent-command.js';
import { dispatchOpenkitWorkTool } from './openkit-work-mcp.js';
import {
  createWorkerCheckpointContextDiagnostics,
  getWorkerCheckpoint,
  upsertWorkerCheckpoint,
} from './worker-checkpoints.js';
import {
  prepareWorkerTurnContextPackage,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';

async function prepareNullKnowledgeTaskContext(name: string, turnId: string) {
  const fixture = await createWorkerContextExecutorFixture(name, {
    turnId,
    originatingThreadId: DEFAULT_WORKER_THREAD_ID,
  });
  const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
  const checkpoint = getWorkerCheckpoint(
    workspaceDb,
    workspaceIdForOwner(fixture.turn.owner),
    fixture.turn.threadId,
    fixture.turn.id
  )!;
  await upsertWorkerCheckpoint(workspaceDb, {
    diagnosticsSummary: null,
    goalId: null,
    iteration: checkpoint.iteration,
    requestId: checkpoint.requestId,
    requestInputHash: checkpoint.requestInputHash,
    stage: 'preparing',
    taskId: null,
    threadId: fixture.turn.threadId,
    turnId: fixture.turn.id,
    workspaceId: workspaceIdForOwner(fixture.turn.owner),
  });

  try {
    return await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!,
      {
        launchId: testEntityId('launch', 'launch_00000000-0000-77fe-a8c9-41ee91fa0b94'),
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    );
  } finally {
    closeTestCoreDb(workspaceDb);
    await shutdownControlStoreWorkerClient();
    await closeRetrievalServices();
    closeTestCoreDb(fixture.coreDb);
    rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
  }
}

describe('worker Context Package source selection and live rechecks', () => {
  it.each(['ordinary', 'task', 'unresolved', 'contradictory'] as const)(
    'classifies Worker context from its native Turn cause (%s)',
    async (cause) => {
      const turnId =
        cause === 'ordinary'
          ? undefined
          : cause === 'task' || cause === 'contradictory'
            ? expectedTaskModeTurnId(
                'task.start',
                LOCAL_USER_ID,
                DEFAULT_WORKER_WORKSPACE_ID,
                DEFAULT_WORKER_THREAD_ID,
                '00000000-0000-4000-8000-000000000270'
              )
            : allocateEntityId('tu');
      const fixture = await createWorkerContextExecutorFixture(`native-cause-${cause}`, {
        ...(turnId ? { turnId } : {}),
        ...(cause === 'contradictory'
          ? { turnStartReceipt: { input: 'Prepare worker context', profileId: 'profile_worker' } }
          : {}),
      });
      const db = openTestWorkspaceDb(fixture.coreDb);
      onTestFinished(async () => {
        closeTestCoreDb(db);
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
      });

      const lineage = {
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        launchId: fixture.launchId,
        packageSnapshotId: `aepsnap_${fixture.turn.id}_${fixture.launchId}`,
      };
      const input = { coreDb: fixture.coreDb, db, lineage };
      if (cause === 'ordinary') {
        expect(
          getWorkerCheckpoint(db, lineage.workspaceId, lineage.threadId, lineage.turnId)
        ).not.toBeNull();
        expect(readGoalTaskPolicyContext({ ...input, store: fixture.store })).toBeNull();
        // Receipt retention is not the lifetime of this native ordinary Turn's cause.
        vi.setSystemTime(new Date(Date.now() + 8 * 24 * 60 * 60 * 1000));
        try {
          expect(readGoalTaskPolicyContext({ ...input, store: fixture.store })).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      } else {
        if (cause === 'task') expect(requiredTaskTurn(input)?.turnId).toBe(lineage.turnId);
        if (cause === 'contradictory') expect(() => requiredTaskTurn(input)).toThrow();
        expect(() => readGoalTaskPolicyContext({ ...input, store: fixture.store })).toThrow(
          'Goal Task Policy context requires current exact owner facts.'
        );
      }
    }
  );

  it('submits one live Artifact proposal through the accepted Context Package trace', async () => {
    const fixture = await createWorkerContextExecutorFixture('artifact-review');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const {
      launchId,
      coreDb,
      material,
      materialContentDigest,
      requestId,
      revision,
      sandboxBindingRef,
      store,
      turn,
      workerRequest,
    } = fixture;
    const artifactBytes = Buffer.from('# Proposed material revision\n', 'utf8');
    const backend = new FakeWorkerGovernanceBackend();
    let artifactId: string | undefined;
    const launch = backend.submit.bind(backend);
    vi.spyOn(backend, 'submit').mockImplementation(async (input) => {
      const environmentPackage = backend.lastPackage!;
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        const result = await dispatchOpenkitWorkTool(
          {
            coreDb,
            store,
            workspaceDb,
            environmentPackage,
            fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
            captureArtifact: async () => ({
              byteLength: artifactBytes.byteLength,
              contentDigest: turnRuntimeSha256(artifactBytes),
              source: Readable.from([artifactBytes]),
              remove: async () => {},
              credentialCheckValues: (await backend.collectTranscript()).credentialCheckValues!,
            }),
          },
          'work_artifact_submit',
          {
            requestId: 'request_material_submission',
            path: `${environmentPackage.workspace.outputs[0]!.path}/report.md`,
            kind: 'report',
            mediaType: 'text/markdown',
            title: 'Governed worker report',
            materialProposal: {
              baseContentDigest: materialContentDigest,
              baseRevisionId: revision.revisionId,
              materialId: material.materialId,
            },
          }
        );
        artifactId = result.structuredContent.artifactId as string;
      } finally {
        closeTestCoreDb(workspaceDb);
      }
      return launch(input);
    });
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    await executor.startTurn(store, turn.id, workerRequest, {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId,
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });

    const packageSnapshotId = backend.lastPackage?.snapshotId;
    expect(packageSnapshotId).toBeTruthy();
    expect(artifactId).toEqual(expect.any(String));
    expect(store.getArtifact(workspaceIdForOwner(turn.owner), artifactId!)).toMatchObject({
      content: {
        format: 'file',
        mediaType: 'text/markdown',
        byteLength: artifactBytes.byteLength,
      },
      contentDigest: turnRuntimeSha256(artifactBytes),
      origin: {
        kind: 'turn-output',
        requestId: 'request_material_submission',
        threadId: turn.threadId,
        turnId: turn.id,
      },
      status: 'ready',
      version: 1,
    });
    expect(
      readFileSync(
        artifactFilePayloadPath(
          join(coreDb.dataRoot, 'workspaces', workspaceIdForOwner(turn.owner)),
          artifactId!,
          1
        )
      )
    ).toEqual(artifactBytes);
    const workspaceDb = openTestWorkspaceDb(coreDb);
    try {
      expect(getArtifactReview(workspaceDb, artifactId!, 1)).toMatchObject({
        artifactId,
        artifactVersion: 1,
        decision: null,
        materialProposal: {
          baseContentDigest: materialContentDigest,
          baseRevisionId: revision.revisionId,
          materialId: material.materialId,
        },
        sourceAgentId: turn.agentId,
        sourceThreadId: turn.threadId,
        sourceTurnId: turn.id,
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    const app = createAppWithWorkspaceAuthority({ coreDb, dataRoot: coreDb.dataRoot, store });
    const applied = await app.request('/api/app/operations/artifact.review.decide', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': 'apply_exact_file_proposal',
      },
      body: JSON.stringify({
        workspaceId: workspaceIdForOwner(turn.owner),
        artifactId,
        artifactVersion: 1,
        decision: 'accepted',
      }),
    });
    expect(applied.status, await applied.clone().text()).toBe(200);
    const verifyDb = openTestWorkspaceDb(coreDb);
    try {
      const appliedReview = getArtifactReview(verifyDb, artifactId!, 1);
      expect(appliedReview.appliedMaterialRevisionId).not.toBeNull();
      expect(
        getWorkspaceMaterialRevision(
          verifyDb,
          material.materialId,
          appliedReview.appliedMaterialRevisionId!
        ).content
      ).toBe(artifactBytes.toString('utf8'));
    } finally {
      closeTestCoreDb(verifyDb);
    }
  });

  it('refuses an overview whose selected evidence becomes unavailable during awaited source verification before package publication', async () => {
    const fixture = await createWorkerContextExecutorFixture('overview-revoked-publication');
    const workspaceId = workspaceIdForOwner(fixture.turn.owner);
    const notebook = fixture.notebook;
    const baseRevision = notebook.publishedRevision();
    const admitted = await knowledgeOverviewReader.prepareKnowledgeOverview({
      coreDb: fixture.coreDb,
      store: fixture.store,
      workspaceId,
      threadId: fixture.turn.threadId,
      turnId: fixture.turn.id,
      actor: fixture.turn.triggerActor,
    });
    const projection = JSON.parse(
      admitted.text.slice('<knowledge_overviews>'.length, -'</knowledge_overviews>'.length)
    );
    expect(projection.overviews).toContainEqual(
      expect.objectContaining({
        scope: `workspace:${workspaceId}`,
        notebookRevision: baseRevision,
        content: notebook.readRevision(baseRevision).files['index.md'],
      })
    );
    expect(() => admitted.assertCurrent()).not.toThrow();
    const manifestPath = join(fixture.packageRoot, 'package.json');
    let revoked = false;
    const prepareMaterial = materialSourceReader.prepareMaterialSourceInput;
    const verification = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const prepared = await prepareMaterial(...args);
        return {
          ...prepared,
          source: {
            ...prepared.source,
            open: async function* (signal) {
              for await (const chunk of prepared.source.open(signal)) {
                if (!revoked) {
                  expect(existsSync(fixture.packageRoot)).toBe(true);
                  expect(existsSync(manifestPath)).toBe(false);
                  rmSync(
                    join(
                      fixture.coreDb.dataRoot,
                      'workspaces',
                      workspaceId,
                      'knowledge',
                      'notebook.git'
                    ),
                    { recursive: true, force: true }
                  );
                  revoked = true;
                }
                yield chunk;
              }
            },
          },
        };
      });
    const backend = new FakeWorkerGovernanceBackend();
    const submit = vi.spyOn(backend, 'submit');
    onTestFinished(async () => {
      verification.mockRestore();
      submit.mockRestore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    await expect(
      executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'source_unavailable', status: 503 });
    expect(revoked).toBe(true);
    expect(existsSync(manifestPath)).toBe(false);
    expect(existsSync(fixture.tracePath)).toBe(false);
    expect(backend.calls).not.toContain('materialize');
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['validation', 'launch'] as const)(
    'refuses an overview revoked during awaited %s before later disclosure',
    async (boundary) => {
      const fixture = await createWorkerContextExecutorFixture(`overview-revoked-${boundary}`);
      let current = true;
      const overview = vi
        .spyOn(knowledgeOverviewReader, 'prepareKnowledgeOverview')
        .mockResolvedValue({
          text: 'Bounded overview from a source admitted at preparation.',
          assertCurrent: () => {
            if (!current) throw new Error('Overview source revoked.');
          },
        });
      const backend = new FakeWorkerGovernanceBackend();
      const barrier =
        boundary === 'validation'
          ? vi.spyOn(backend, 'validatePackage').mockImplementation(async () => {
              current = false;
              return [];
            })
          : vi.spyOn(backend, 'prepareLaunch').mockImplementation(async () => {
              current = false;
            });
      const submit = vi.spyOn(backend, 'submit');
      onTestFinished(async () => {
        overview.mockRestore();
        barrier.mockRestore();
        submit.mockRestore();
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
      });

      const storage = await admitTestNativeEnvironmentForRoot(
        fixture.coreDb,
        createTestAgentSetup().manifest
      );
      const executor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => '2026-07-15T00:00:03.000Z',
        ...testWorkerExecutorNanoHostJoins(storage),
      });
      const attemptId = testEntityId('attempt', `lease_${fixture.turn.id}`);

      const started = executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId,
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      });
      if (boundary === 'validation') {
        await expect(started).rejects.toMatchObject({ code: 'source_unavailable', status: 503 });
        expect(backend.calls).not.toContain('materialize');
      } else {
        const failure = await started.then(
          () => undefined,
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(AggregateError);
        expect((failure as AggregateError).errors).toEqual([
          expect.objectContaining({ code: 'source_unavailable', status: 503 }),
          expect.objectContaining({
            code: 'recovery_required',
            message: 'Admitted NanoHost cleanup requires recovery.',
          }),
        ]);
        expect(backend.calls).toContain('materialize');
        expect(attempts.requireSchedulerExecutionAttempt(fixture.coreDb, attemptId)).toMatchObject({
          phase: 'closed',
          disposition: 'not_accepted',
          operationId: null,
          deadline: null,
          fenceRef: null,
        });
      }
      expect(submit).not.toHaveBeenCalled();
    }
  );

  it('prepares the bounded scope overview and tells the Worker where to read it', async () => {
    const fixture = await createWorkerContextExecutorFixture('knowledge-overview');
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const notebook = fixture.notebook;
    const revision = notebook.publishedRevision();
    const index = notebook.readRevision(revision).files['index.md']!;
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    await executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
      attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
      launchId: fixture.launchId,
      agentSetup: createTestAgentSetup(),
      requestId: fixture.requestId,
      sandboxBindingRef: fixture.sandboxBindingRef,
      triggerActor: fixture.turn.triggerActor,
      workspaceRoots: [],
    });
    const overview = readFileSync(join(fixture.packageRoot, 'knowledge-overview.md'), 'utf8');
    const projection = JSON.parse(
      overview.slice('<knowledge_overviews>'.length, -'</knowledge_overviews>'.length)
    );
    expect(projection.overviews).toEqual([
      expect.objectContaining({
        scope: `workspace:${workspaceIdForOwner(fixture.turn.owner)}`,
        path: 'index.md',
        notebookRevision: revision,
        contentDigest: turnRuntimeSha256(Buffer.from(index)),
        truncated: false,
        content: index,
      }),
    ]);
    const trace = parseWorkerContextPackageTrace(
      JSON.parse(readFileSync(fixture.tracePath, 'utf8')),
      readFileSync(join(fixture.packageRoot, 'package.json'))
    );
    expect(trace.fileInventory).toContainEqual({
      path: 'knowledge-overview.md',
      byteLength: Buffer.byteLength(overview),
      contentDigest: turnRuntimeSha256(Buffer.from(overview)),
    });
    expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(
      fixture.workerRequest
    );
    expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(fixture.workerRequest);
    expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain(
      `${workerSessionInputPaths(fixture.launchId).contextRoot}/knowledge-overview.md`
    );
    expect(backend.lastPackage?.extensions?.openkit?.turnInput).toContain('knowledge_ask');
  });

  it('accepts the exact Artifact Review follow-up request through the Context Package boundary', async () => {
    const artifactContent = 'Redo this exact Artifact.';
    const workerRequest = JSON.stringify({
      kind: 'artifact-review-follow-up',
      workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
      reviewId: 'arev_00000000-0000-725e-9350-18e29b99fc35',
      artifactId: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
      artifactVersion: 1,
      contentDigest: `sha256:${createHash('sha256').update(artifactContent).digest('hex')}`,
      artifactContent,
      artifactMediaType: 'text/plain',
      sourceThreadId: DEFAULT_WORKER_THREAD_ID,
      sourceTurnId: testEntityId('tu', 'tu_source_review'),
      sourceAgentId: 'agent_codex_host',
      materialProposal: null,
      decision: 'redo',
      feedback: 'Address the missing evidence.',
      decisionRequestId: '00000000-0000-4000-8000-000000000270',
      workerRequestId: '00000000-0000-4000-8000-000000000270',
    });
    const fixture = await createWorkerContextExecutorFixture('artifact-follow-up', {
      workerRequest,
      prepareThread: async (store, threadId) => {
        const source = await createAssignedTurn(
          store,
          DEFAULT_WORKER_WORKSPACE_ID,
          threadId,
          'Produce the reviewed Artifact.',
          testEntityId('tu', 'tu_source_review')
        );
        const createdAt = source.startedAt ?? '2026-07-14T00:00:00.000Z';
        await store.createArtifact({
          id: 'ar_00000000-0000-7f52-a2ff-8f9bfabc26a1',
          workspaceId: DEFAULT_WORKER_WORKSPACE_ID,
          threadId: source.threadId,
          turnId: source.id,
          kind: 'report',
          title: 'Reviewed Artifact',
          status: 'ready',
          summary: null,
          version: 1,
          content: { format: 'text', body: artifactContent },
          contentDigest: turnRuntimeSha256(Buffer.from(artifactContent, 'utf8')),
          lastMutationRequestId: 'source_artifact_review',
          origin: {
            kind: 'turn-output',
            threadId: source.threadId,
            turnId: source.id,
            requestId: 'source_artifact_review',
          },
          createdAt,
          updatedAt: createdAt,
        });
        await store.updateTurn(source.id, { status: 'completed', completedAt: source.startedAt! });
      },
    });
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const fileAdmission = new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n);
    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission,
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    await executor.startTurn(fixture.store, fixture.turn.id, workerRequest, {
      attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
      launchId: fixture.launchId,
      agentSetup: createTestAgentSetup(),
      requestId: fixture.requestId,
      sandboxBindingRef: fixture.sandboxBindingRef,
      triggerActor: fixture.turn.triggerActor,
      workspaceRoots: [],
    });
    expect(readFileSync(join(fixture.packageRoot, 'instructions.md'), 'utf8')).toBe(workerRequest);
  });

  it('snapshots only explicitly selected Artifact versions with bounded delivered text', async () => {
    const fixture = await createWorkerContextExecutorFixture('selected-artifact');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    onTestFinished(async () => {
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const admission = new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n);
    const original = 'Selected original text. '.repeat(300);
    const recordedAt = '2026-10-17T00:00:00.000Z';
    const makeArtifact = (id: string, body: string) =>
      withCanonicalFileWriteAdmission(admission, () =>
        fixture.store.createArtifact({
          id,
          workspaceId: workspaceIdForOwner(fixture.turn.owner),
          threadId: null,
          turnId: null,
          kind: 'file',
          title: id,
          status: 'ready',
          summary: null,
          version: 1,
          content: { format: 'text', body },
          contentDigest: turnRuntimeSha256(Buffer.from(body, 'utf8')),
          lastMutationRequestId: id,
          origin: {
            kind: 'imported',
            sourceKind: 'direct-import',
            sourceId: id,
            sourceDigest: turnRuntimeSha256(Buffer.from(body, 'utf8')),
            actor: { kind: 'user', id: LOCAL_USER_ID },
            requestId: id,
            recordedAt,
          },
          createdAt: recordedAt,
          updatedAt: recordedAt,
        })
      );
    const selected = makeArtifact(allocateEntityId('ar'), original);
    makeArtifact(allocateEntityId('ar'), 'UNSELECTED PRIVATE MARKER');
    const request = JSON.parse(fixture.workerRequest);
    request.contextRefs.push({
      kind: 'artifact',
      id: selected.id,
      artifactVersion: selected.version,
    });

    const prepared = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: JSON.stringify(request),
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      },
      admission
    );
    const sources = prepared.packageFiles.sourceFiles?.filter(
      (source) => source.source.kind === 'artifact'
    );
    expect(sources).toHaveLength(1);
    expect(sources![0]).toMatchObject({
      source: { artifactVersion: 1, reference: { objectId: selected.id } },
      originalDigest: selected.contentDigest,
      byteLength: Buffer.byteLength(original),
      projection: { kind: 'excerpt', byteLength: 2_048, truncated: true },
    });
    expect(
      prepared.packageFiles.fileInventory.some((file) => file.path.startsWith('originals/'))
    ).toBe(false);
    expect(readFileSync(join(fixture.packageRoot, sources![0]!.packagePath), 'utf8')).toBe(
      original.slice(0, 2_048)
    );
    request.contextRefs[1].artifactVersion = 2;
    await expect(
      prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(
          workspaceDb,
          workspaceIdForOwner(fixture.turn.owner),
          fixture.turn.threadId,
          fixture.turn.id
        )!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: JSON.stringify(request),
          workspaceId: workspaceIdForOwner(fixture.turn.owner),
        },
        admission
      )
    ).rejects.toThrow('Artifact');
  });

  it('refuses a Material policy author revoked across real source preparation while the Worker stays eligible', async () => {
    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const originatingThreadId = DEFAULT_WORKER_THREAD_ID;
    const fixture = await createWorkerContextExecutorFixture('material-policy-author-recheck', {
      skipInitialKnowledgeSelection: true,
      originatingThreadId,
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        workspaceId,
        originatingThreadId,
        '00000000-0000-4000-8000-000000000270'
      ),
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const authorId = allocateEntityId('usr');
    const timestamp = new Date().toISOString();
    createPlacementTestAccount(fixture.coreDb, authorId);
    admitPlacementTestMember(fixture.coreDb, workspaceId, authorId, new Date(timestamp));
    writeManagedThreadPolicyFixture({
      dataRoot: fixture.coreDb.dataRoot,
      workspaceId,
      threadId: fixture.turn.threadId,
      userId: LOCAL_USER_ID,
      operations: ['thread.read'],
      agentId: fixture.turn.agentId!,
    });
    const policy = fixture.store.getWorkspaceResourceAccess(workspaceId);
    const permission = policy.statements.find((statement) => statement.kind === 'permission')!;
    const authoredPolicy = {
      ...policy,
      statements: [
        ...policy.statements,
        { ...permission, id: `${permission.id}-caller`, grant: { kind: 'ordinary' as const } },
      ].map((statement) => ({
        ...statement,
        author: { kind: 'human' as const, id: authorId },
        authority: { kind: 'human' as const, userId: authorId },
      })),
    };
    const path = join(
      fixture.coreDb.dataRoot,
      'workspaces',
      workspaceId,
      'config',
      'workspace.jsonc'
    );
    const config = parseJsoncObject(readFileSync(path, 'utf8'));
    const workspace = config.workspace as Record<string, unknown>;
    writeFileSync(
      path,
      JSON.stringify({
        ...config,
        workspace: {
          ...workspace,
          policy: { ...(workspace.policy as Record<string, unknown>), mediation: authoredPolicy },
        },
      })
    );
    const policyInput = { coreDb: fixture.coreDb, workspaceId, policy: authoredPolicy };
    const thread = fixture.store.getThread(workspaceId, fixture.turn.threadId);
    const worker = {
      kind: 'agent' as const,
      userId: LOCAL_USER_ID,
      agentId: fixture.turn.agentId!,
      processId: fixture.launchId,
    };
    const app = createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      mode: 'local',
    });
    const actualPrepare = materialSourceReader.prepareMaterialSourceInput;
    let revoked = false;
    const preparation = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const result = await actualPrepare(...args);
        const response = await app.request(
          ...operationRequest(
            'user.disable',
            { targetUserId: authorId },
            { body: JSON.stringify({ requestId: randomUUID() }) }
          )
        );
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({
          user: { userId: authorId, status: 'disabled' },
        });
        revoked = true;
        return result;
      });
    onTestFinished(async () => {
      preparation.mockRestore();
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    expect(operationAuthorizer.readCurrentWorkspacePolicy(policyInput)).toEqual(authoredPolicy);
    expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
    expect(
      isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', worker)
    ).toBe(true);
    const result = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId,
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    ).then(
      () => 'prepared',
      (error: unknown) => error
    );
    expect(revoked).toBe(true);
    expect(preparation).toHaveBeenCalledOnce();
    expect(
      operationAuthorizer.currentWorkspaceAuthority(
        fixture.coreDb,
        workspaceId,
        { kind: 'user', id: LOCAL_USER_ID },
        'thread.read',
        true
      )
    ).not.toBeNull();
    expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
    expect(
      isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', worker)
    ).toBe(true);
    expect(() => operationAuthorizer.readCurrentWorkspacePolicy(policyInput)).toThrow(
      'Workspace Policy author no longer has current authority.'
    );
    expect(result).toMatchObject({ code: 'source_unavailable', status: 503 });
  }, 60_000);

  it.each([
    {
      name: 'allowed verified candidate fits',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 12_000,
      reason: null,
    },
    {
      name: 'worker policy precedes budget',
      sensitivity: 'internal',
      denied: true,
      excluded: false,
      budget: 4_500,
      reason: 'policy_excluded',
    },
    {
      name: 'verified candidate exceeds remaining budget',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 4_500,
      reason: 'budget_exceeded',
    },
    {
      name: 'restricted sensitivity precedes policy and budget',
      sensitivity: 'restricted',
      denied: true,
      excluded: false,
      budget: 4_500,
      reason: 'sensitive_content',
    },
    {
      name: 'explicit exclusion precedes restricted sensitivity',
      sensitivity: 'restricted',
      denied: true,
      excluded: true,
      budget: 4_500,
      reason: 'explicit_scope_excluded',
    },
    {
      name: 'malformed current policy is unavailable',
      sensitivity: 'internal',
      denied: false,
      excluded: false,
      budget: 12_000,
      reason: 'source_unavailable',
    },
  ] as const)(
    'Material predicate order: $name',
    async ({ name, sensitivity, denied, excluded, budget, reason }) => {
      const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
      const originatingThreadId = DEFAULT_WORKER_THREAD_ID;
      const fixture = await createWorkerContextExecutorFixture(`material-predicate-${name}`, {
        materialContent: 'MATERIAL_PREDICATE_PRIVATE '.repeat(300),
        materialSensitivity: sensitivity,
        maxContextTokens: budget,
        skipInitialKnowledgeSelection: true,
        originatingThreadId,
        turnId: expectedTaskModeTurnId(
          'conversation.submit.task',
          LOCAL_USER_ID,
          workspaceId,
          originatingThreadId,
          '00000000-0000-4000-8000-000000000270'
        ),
      });
      const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
      onTestFinished(async () => {
        closeTestCoreDb(workspaceDb);
        await shutdownControlStoreWorkerClient();
        await closeRetrievalServices();
        closeTestCoreDb(fixture.coreDb);
        rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
      });

      expect(() =>
        admitModelRequest({
          payload: { request: fixture.workerRequest, materials: [], sources: [], knowledge: [] },
          contextWindowTokens: budget,
          outputReserveTokens: undefined,
        })
      ).not.toThrow();
      if (excluded) {
        excludeThreadMaterial(workspaceDb, {
          acceptedAt: '2026-07-18T00:00:03.000Z',
          expectedBindingState: 'bound',
          expectedInclusionState: 'included',
          expectedQueuedRevisionId: fixture.revision.revisionId,
          materialId: fixture.material.materialId,
          requestId: 'material-predicate-exclusion',
          threadId: fixture.turn.threadId,
        });
      }
      if (denied) {
        writeManagedThreadPolicyFixture({
          dataRoot: fixture.coreDb.dataRoot,
          workspaceId,
          threadId: fixture.turn.threadId,
          userId: LOCAL_USER_ID,
          operations: ['thread.read'],
        });
        const thread = fixture.store.getThread(workspaceId, fixture.turn.threadId);
        expect(isThreadVisible(fixture.store, thread, LOCAL_USER_ID)).toBe(true);
        expect(
          isThreadVisible(fixture.store, thread, LOCAL_USER_ID, false, 'thread.read', {
            kind: 'agent',
            userId: LOCAL_USER_ID,
            agentId: fixture.turn.agentId!,
            processId: fixture.launchId,
          })
        ).toBe(false);
      }
      if (reason === 'source_unavailable') {
        const path = join(
          fixture.coreDb.dataRoot,
          'workspaces',
          workspaceId,
          'config',
          'workspace.jsonc'
        );
        const config = parseJsoncObject(readFileSync(path, 'utf8'));
        writeFileSync(
          path,
          JSON.stringify({
            ...config,
            workspace: {
              ...(config.workspace as Record<string, unknown>),
              policy: { mediation: { schemaVersion: 999, statements: [] } },
            },
          })
        );
      }
      const preparation = prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      );
      if (reason === 'source_unavailable') {
        await expect(preparation).rejects.toMatchObject({
          code: 'source_unavailable',
          status: 503,
        });
        return;
      }
      const prepared = await preparation;
      if (reason === null) {
        expect(prepared.materialExclusions).toEqual([]);
        expect(prepared.packageFiles.materialSelections).toEqual([
          expect.objectContaining({
            materialId: fixture.material.materialId,
            revisionId: fixture.revision.revisionId,
          }),
        ]);
      } else {
        expect(prepared.materialExclusions).toEqual([
          {
            materialId: fixture.material.materialId,
            revisionId: fixture.revision.revisionId,
            sensitivity,
            reason,
          },
        ]);
        expect(prepared.packageFiles.materialSelections).toEqual([]);
        expect(
          prepared.packageFiles.sourceFileInputs?.some(
            (entry) => entry.source.kind === 'material'
          ) ?? false
        ).toBe(false);
        expect(
          prepared.packageFiles.files.some((file) =>
            Buffer.from(file.bytes).includes('MATERIAL_PREDICATE_PRIVATE')
          )
        ).toBe(false);
      }
    },
    60_000
  );

  it('refuses a superseded Material selection before acceptance', async () => {
    const fixture = await createWorkerContextExecutorFixture('material-selection-superseded');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    onTestFinished(async () => {
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const prepared = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    );
    const original = prepared.packageFiles.sourceFileInputs?.find(
      (entry) => entry.source.kind === 'material'
    );
    expect(original).toBeDefined();
    if (!original) throw new Error('The prepared Material supplier is missing.');
    const content = 'A later queued revision.';
    saveWorkspaceMaterialRevision(workspaceDb, {
      acceptedAt: '2026-07-18T01:00:03.000Z',
      actor: { kind: 'user', id: LOCAL_USER_ID },
      content,
      contentDigest: turnRuntimeSha256(Buffer.from(content, 'utf8')),
      expectedRevisionId: fixture.revision.revisionId,
      materialId: fixture.material.materialId,
      requestId: 'request_supersede_prepared_material',
    });
    await expect(original.open(new AbortController().signal).next()).rejects.toThrow(
      'Current Material source is unavailable.'
    );
  }, 60_000);

  it('delivers a bounded Material excerpt and the exact admitted original without bytes-per-token guessing', async () => {
    const fixture = await createWorkerContextExecutorFixture('binding-budget', {
      materialContent: 'B'.repeat(5_000),
      maxContextTokens: 8_000,
    });
    const {
      launchId,
      coreDb,
      material,
      requestId,
      revision,
      sandboxBindingRef,
      store,
      tracePath,
      turn,
      workerRequest,
    } = fixture;
    const backend = new FakeWorkerGovernanceBackend();
    const launchSpy = vi.spyOn(backend, 'submit');
    const originalChunks: Buffer[] = [];
    const prepareSpy = vi.spyOn(backend, 'prepareLaunch').mockImplementation(async () => {
      const workspaceDb = openTestWorkspaceDb(coreDb);
      try {
        expect(selectQueuedThreadMaterialRevision(workspaceDb, turn.threadId)).toBeNull();
      } finally {
        closeTestCoreDb(workspaceDb);
      }
      const original = backend.lastContext?.contextPackageSources?.find(
        (entry) =>
          entry.source.kind === 'material' &&
          entry.source.reference.objectId === material.materialId &&
          entry.source.revisionId === revision.revisionId
      );
      expect(original).toMatchObject({
        byteLength: 5_000,
        originalDigest: fixture.materialContentDigest,
      });
      if (!original) throw new Error('The exact live Material supplier is missing.');
      for await (const chunk of original.open(new AbortController().signal)) {
        expect(chunk.byteLength).toBeLessThanOrEqual(65_536);
        originalChunks.push(Buffer.from(chunk));
      }
    });
    onTestFinished(async () => {
      prepareSpy.mockRestore();
      launchSpy.mockRestore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(coreDb);
      rmSync(coreDb.dataRoot, { force: true, recursive: true });
    });

    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        backend,
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    await executor.startTurn(store, turn.id, workerRequest, {
      attemptId: testEntityId('attempt', `lease_${turn.id}`),
      launchId,
      agentSetup: createTestAgentSetup(),
      requestId,
      sandboxBindingRef,
      triggerActor: turn.triggerActor,
      workspaceRoots: [],
    });
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(
      parseWorkerContextPackageTrace(
        JSON.parse(readFileSync(tracePath, 'utf8')),
        readFileSync(join(fixture.packageRoot, 'package.json'))
      )
    ).toMatchObject({
      materialExclusions: [],
      materialSelections: [
        {
          materialId: material.materialId,
          revisionId: revision.revisionId,
          contentDigest: fixture.materialContentDigest,
          projection: {
            kind: 'excerpt',
            byteLength: 2_048,
            representationByteLength: 5_000,
            representationDigest: fixture.materialContentDigest,
            truncated: true,
            availability: 'incomplete',
          },
        },
      ],
      sourceFiles: [
        {
          source: { kind: 'material', revisionId: revision.revisionId },
          byteLength: 5_000,
          originalDigest: fixture.materialContentDigest,
        },
      ],
    });
    const reopenedDb = openTestWorkspaceDb(coreDb);
    try {
      expect(selectQueuedThreadMaterialRevision(reopenedDb, turn.threadId)).toBeNull();
    } finally {
      closeTestCoreDb(reopenedDb);
    }
    const contextRoot = join(
      coreDb.dataRoot,
      'workspaces',
      workspaceIdForOwner(turn.owner),
      'threads',
      turn.threadId,
      'turns',
      turn.id,
      'context-package'
    );
    expect(
      readFileSync(
        join(
          contextRoot,
          'workspace',
          'materials',
          material.materialId,
          `${revision.revisionId}.md`
        ),
        'utf8'
      )
    ).toBe('B'.repeat(2_048));
    expect(prepareSpy).toHaveBeenCalledOnce();
    const originalBytes = Buffer.concat(originalChunks);
    expect(originalBytes.toString('utf8')).toBe('B'.repeat(5_000));
    expect(turnRuntimeSha256(originalBytes)).toBe(fixture.materialContentDigest);
    expect(existsSync(join(contextRoot, 'originals'))).toBe(false);
  }, 60_000);

  it('prepares multiple selected Knowledge pages without synchronous ordinary Notebook body reads', async () => {
    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const pages = Array.from({ length: 2 }, (_, index) =>
      knowledgePageFixture(
        {
          id: `prepared-worker-${index}`,
          title: `Prepare worker context ${index}`,
          content: `Prepare worker context guidance ${index}.`,
          createdAt: '2026-07-18T00:00:00.000Z',
          updatedAt: '2026-07-18T00:00:00.000Z',
        },
        { kind: 'workspace', workspaceId }
      )
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-knowledge-pages', {
      knowledge: pages,
      skipInitialKnowledgeSelection: true,
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    onTestFinished(async () => {
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const notebookRevision = fixture.notebook.publishedRevision();
    const knowledgeBaseId = readDefaultKnowledgeBaseId({
      dataRoot: fixture.coreDb.dataRoot,
      scope: { kind: 'workspace', workspaceId },
    });
    const retrieval = await retrieveWorkspaceKnowledge({
      access: {
        actor: fixture.turn.triggerActor,
        coreDb: fixture.coreDb,
        outputThreadId: fixture.turn.threadId,
        outputTurnId: fixture.turn.id,
        store: fixture.store,
      },
      caller: 'task-mode',
      dataRoot: fixture.coreDb.dataRoot,
      limit: 2,
      pinnedReferences: [],
      query: 'Prepare worker context',
      traceId: fixture.retrievalTraceRef.objectId,
      workspaceId,
    });
    expect(retrieval.retrievalTraceRef).toEqual(fixture.retrievalTraceRef);
    expect(retrieval.notebookRevision).toBe(notebookRevision);
    expect(retrieval.selected).toHaveLength(2);
    expect(retrieval.selected.map((entry) => entry.reference.objectId)).toEqual(
      pages.map((page) => page.id)
    );
    for (const [index, page] of pages.entries()) {
      expect(retrieval.selected[index]).toMatchObject({
        reference: {
          objectId: page.id,
          scopeId: `page/workspace/${workspaceId}/${knowledgeBaseId}`,
        },
        revision: notebookRevision,
        contentDigest: turnRuntimeSha256(Buffer.from(page.content)),
        sourceReferences: [],
      });
    }
    const checkpoint = getWorkerCheckpoint(
      workspaceDb,
      workspaceId,
      fixture.turn.threadId,
      fixture.turn.id
    )!;
    await upsertWorkerCheckpoint(workspaceDb, {
      diagnosticsSummary: createWorkerCheckpointContextDiagnostics({
        contextDigest: commandInputHash(fixture.workerRequest),
        contextRefs: [{ kind: 'item', id: fixture.contextItemId }],
        knowledgeSelectionInput: { retrievalTraceRef: fixture.retrievalTraceRef },
        repositoryResourceId: 'repo_default',
      }),
      goalId: null,
      iteration: checkpoint.iteration,
      requestId: checkpoint.requestId,
      requestInputHash: checkpoint.requestInputHash,
      stage: 'preparing',
      taskId: null,
      threadId: fixture.turn.threadId,
      turnId: fixture.turn.id,
      workspaceId,
    });
    const reads = vi.spyOn(KnowledgeNotebook.prototype, 'readRevision');
    let prepared: Awaited<ReturnType<typeof prepareWorkerTurnContextPackage>>;
    let bodyReads: unknown[];
    let navigationReads: number;
    try {
      prepared = await prepareWorkerTurnContextPackage(
        fixture.coreDb,
        workspaceDb,
        fixture.store,
        getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
        {
          launchId: fixture.launchId,
          requestId: fixture.requestId,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          workerRequest: fixture.workerRequest,
          workspaceId,
        },
        new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
      );
      bodyReads = reads.mock.calls.filter(
        ([, paths]) =>
          paths === undefined || paths.some((path) => !['index.md', 'log.md'].includes(path))
      );
      navigationReads = reads.mock.calls.length - bodyReads.length;
    } finally {
      reads.mockRestore();
    }
    expect(prepared.knowledgeSelectionInput).toEqual({
      retrievalTraceRef: fixture.retrievalTraceRef,
    });
    expect(prepared.knowledgeExclusions).toEqual([]);
    expect(prepared.packageFiles.knowledgeSelections).toHaveLength(2);
    const delivered = prepared.packageFiles.files.filter((file) =>
      file.path.startsWith('knowledge/pages/')
    );
    expect(delivered.map((file) => file.path)).toEqual(
      pages.map((page) => `knowledge/pages/${page.id}.md`)
    );
    for (const [index, page] of pages.entries()) {
      const bytes = Buffer.from(page.content);
      const digest = turnRuntimeSha256(bytes);
      expect(prepared.packageFiles.knowledgeSelections[index]).toEqual({
        knowledgeBaseId,
        knowledgePageId: page.id,
        notebookRevision,
        contentDigest: digest,
        packagePath: `knowledge/pages/${page.id}.md`,
        sourceRefs: [],
        projection: {
          kind: 'body',
          sourceRevision: notebookRevision,
          representationId: 'original-utf8',
          representationDigest: digest,
          representationByteLength: bytes.byteLength,
          deliveredDigest: digest,
          ranges: [{ start: 0, end: bytes.byteLength }],
          byteLength: bytes.byteLength,
          truncated: false,
          availability: 'available',
        },
      });
      expect(Buffer.from(delivered[index]!.bytes)).toEqual(bytes);
      expect(readFileSync(join(fixture.packageRoot, `knowledge/pages/${page.id}.md`))).toEqual(
        bytes
      );
    }
    expect(
      bodyReads,
      `Reserved navigation reads during preparation: ${navigationReads}`
    ).toHaveLength(0);
  }, 60_000);

  it('refuses selected Knowledge restricted during real Material source preparation', async () => {
    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const page = knowledgePageFixture(
      {
        id: 'prepared-worker-authority',
        title: 'Prepare worker context',
        content: 'Prepare worker context with currently authorized Knowledge.',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-knowledge-restricted', {
      knowledge: [page],
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    const notebook = fixture.notebook;
    const originalRevision = notebook.publishedRevision();
    const originalIndex = notebook.readRevision(originalRevision, ['index.md']).files['index.md'];
    const app = createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      mode: 'local',
      store: fixture.store,
    });
    const prepareMaterial = materialSourceReader.prepareMaterialSourceInput;
    let restricted = false;
    const preparation = vi
      .spyOn(materialSourceReader, 'prepareMaterialSourceInput')
      .mockImplementation(async (...args) => {
        const prepared = await prepareMaterial(...args);
        const response = await app.request(
          ...knowledgeOperationRequest(
            'knowledge.notebook.update',
            { workspaceId },
            {
              body: JSON.stringify({
                requestId: randomUUID(),
                baseRevision: originalRevision,
                changes: [
                  {
                    path: page.path,
                    content: page.content.replace(
                      'sensitivity: "normal"',
                      'sensitivity: "confidential"'
                    ),
                  },
                ],
                summary: 'Restrict selected Knowledge during Worker preparation.',
              }),
            }
          )
        );
        expect(response.status, await response.clone().text()).toBe(200);
        restricted = true;
        return prepared;
      });
    onTestFinished(async () => {
      preparation.mockRestore();
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const result = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId,
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    ).then(
      () => 'prepared',
      (error: unknown) => error
    );
    expect(preparation).toHaveBeenCalledOnce();
    expect(restricted, String((result as Error).cause ?? result)).toBe(true);
    expect(result).toMatchObject({
      code: 'workspace_access_denied',
      status: 403,
      message: 'Knowledge trace or source is unavailable.',
    });
    const currentRevision = fixture.notebook.publishedRevision();
    expect(currentRevision).not.toBe(originalRevision);
    expect(notebook.readRevision(currentRevision, [page.path]).files[page.path]).toContain(
      'sensitivity: "confidential"'
    );
    expect(notebook.readRevision(originalRevision, [page.path]).files[page.path]).toBe(
      page.content
    );
    expect(notebook.readRevision(currentRevision, ['index.md']).files['index.md']).toBe(
      originalIndex
    );
    expect(existsSync(join(fixture.packageRoot, 'package.json'))).toBe(false);
    expect(existsSync(fixture.tracePath)).toBe(false);
  }, 60_000);

  it('prepares selected historical Knowledge bytes after a readable current publication', async () => {
    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const page = knowledgePageFixture(
      {
        id: 'historical-worker-guidance',
        title: 'Prepare worker context',
        content: 'Prepare worker context with original historical guidance.',
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('prepared-historical-knowledge', {
      knowledge: [page],
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    onTestFinished(async () => {
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const originalRevision = fixture.notebook.publishedRevision();
    const currentContent = page.content.replace(
      'original historical guidance',
      'new current guidance'
    );
    const app = createApp({
      coreDb: fixture.coreDb,
      dataRoot: fixture.coreDb.dataRoot,
      mode: 'local',
      store: fixture.store,
    });
    const response = await app.request(
      ...knowledgeOperationRequest(
        'knowledge.notebook.update',
        { workspaceId },
        {
          body: JSON.stringify({
            requestId: randomUUID(),
            baseRevision: originalRevision,
            changes: [{ path: page.path, content: currentContent }],
            summary: 'Publish new readable guidance after Task selection.',
          }),
        }
      )
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const currentRevision = fixture.notebook.publishedRevision();
    expect(currentRevision).not.toBe(originalRevision);
    expect(fixture.notebook.readRevision(currentRevision, [page.path]).files[page.path]).toBe(
      currentContent
    );
    const prepared = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId,
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    );
    expect(prepared.knowledgeSelectionInput).toEqual({
      retrievalTraceRef: fixture.retrievalTraceRef,
    });
    expect(prepared.knowledgeExclusions).toEqual([]);
    expect(prepared.packageFiles.knowledgeSelections).toEqual([
      expect.objectContaining({
        knowledgePageId: page.id,
        notebookRevision: originalRevision,
        contentDigest: page.contentDigest,
        projection: expect.objectContaining({
          deliveredDigest: page.contentDigest,
          kind: 'body',
          truncated: false,
        }),
      }),
    ]);
    expect(readFileSync(join(fixture.packageRoot, `knowledge/pages/${page.id}.md`), 'utf8')).toBe(
      page.content
    );
  }, 60_000);

  it('retains the selected notebook revision when the real package producer excludes Knowledge', async () => {
    const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
    const page = knowledgePageFixture(
      {
        id: 'package-budget-guidance',
        title: 'Prepare worker context',
        content: 'Prepare worker context guidance. '.repeat(200),
        createdAt: '2026-07-18T00:00:00.000Z',
        updatedAt: '2026-07-18T00:00:00.000Z',
      },
      { kind: 'workspace', workspaceId }
    );
    const fixture = await createWorkerContextExecutorFixture('knowledge-exclusion-revision', {
      knowledge: [page],
      maxContextTokens: 4_500,
    });
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    onTestFinished(async () => {
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const notebook = fixture.notebook;
    const notebookRevision = notebook.publishedRevision();
    const prepared = await prepareWorkerTurnContextPackage(
      fixture.coreDb,
      workspaceDb,
      fixture.store,
      getWorkerCheckpoint(workspaceDb, workspaceId, fixture.turn.threadId, fixture.turn.id)!,
      {
        launchId: fixture.launchId,
        requestId: fixture.requestId,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workerRequest: fixture.workerRequest,
        workspaceId,
      },
      new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n)
    );
    expect(prepared.packageFiles.knowledgeSelections).toEqual([]);
    expect(prepared.knowledgeExclusions).toEqual([
      {
        knowledgeBaseId: readDefaultKnowledgeBaseId({
          dataRoot: fixture.coreDb.dataRoot,
          scope: { kind: 'workspace', workspaceId },
        }),
        knowledgePageId: page.id,
        notebookRevision,
        contentDigest: page.contentDigest,
        reason: 'budget_exceeded',
      },
    ]);
  }, 60_000);

  it('persists the exact pre-Turn Thread retrieval reference through the Context Package bridge', async () => {
    const fixture = await createWorkerContextExecutorFixture('thread-retrieval-trace', {
      retrievalTraceOwner: 'thread-before-turn',
    });
    onTestFinished(async () => {
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const backend = new FakeWorkerGovernanceBackend();
    const executor = await createAdmittedModeledWorkerExecutor(
      {
        fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
        backend,
        coreDb: fixture.coreDb,
        createLaunchId: () => fixture.launchId,
        environmentBackend: { kind: 'openshell' },
        now: () => new Date().toISOString(),
      },
      true,
      'owner'
    );

    await executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
      attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
      launchId: fixture.launchId,
      agentSetup: createTestAgentSetup(),
      requestId: fixture.requestId,
      sandboxBindingRef: fixture.sandboxBindingRef,
      triggerActor: fixture.turn.triggerActor,
      workspaceRoots: [],
    });

    const contextTrace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    expect(contextTrace.knowledgeSelectionInput).toEqual({
      retrievalTraceRef: fixture.retrievalTraceRef,
    });
    expect(
      existsSync(
        join(
          fixture.coreDb.dataRoot,
          'workspaces',
          workspaceIdForOwner(fixture.turn.owner),
          'threads',
          fixture.turn.threadId,
          'retrieval-traces',
          `${fixture.retrievalTraceRef.objectId}.json`
        )
      )
    ).toBe(true);
    expect(
      existsSync(
        join(
          fixture.coreDb.dataRoot,
          'workspaces',
          workspaceIdForOwner(fixture.turn.owner),
          'threads',
          fixture.turn.threadId,
          'turns',
          fixture.turn.id,
          'retrieval-traces',
          `${fixture.retrievalTraceRef.objectId}.json`
        )
      )
    ).toBe(false);
  });

  it('fails closed when a direct Task checkpoint lacks its governed Knowledge selection', async () => {
    const fixture = await createWorkerContextExecutorFixture('task-knowledge-missing');
    const workspaceDb = openTestWorkspaceDb(fixture.coreDb);
    try {
      const checkpoint = getWorkerCheckpoint(
        workspaceDb,
        workspaceIdForOwner(fixture.turn.owner),
        fixture.turn.threadId,
        fixture.turn.id
      )!;
      await upsertWorkerCheckpoint(workspaceDb, {
        diagnosticsSummary: null,
        goalId: null,
        iteration: checkpoint.iteration,
        requestId: checkpoint.requestId,
        requestInputHash: checkpoint.requestInputHash,
        stage: 'preparing',
        taskId: null,
        threadId: fixture.turn.threadId,
        turnId: fixture.turn.id,
        workspaceId: workspaceIdForOwner(fixture.turn.owner),
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }

    const backend = new FakeWorkerGovernanceBackend();
    const launchSpy = vi.spyOn(backend, 'submit');
    onTestFinished(async () => {
      launchSpy.mockRestore();
      await shutdownControlStoreWorkerClient();
      await closeRetrievalServices();
      closeTestCoreDb(fixture.coreDb);
      rmSync(fixture.coreDb.dataRoot, { force: true, recursive: true });
    });

    const executor = new WorkerGovernanceTurnExecutor({
      fileAdmission: new FileStorageAdmission(fixture.coreDb.dataRoot, () => 0n),
      backend,
      coreDb: fixture.coreDb,
      createLaunchId: () => fixture.launchId,
      environmentBackend: { kind: 'openshell' },
      now: () => '2026-07-15T00:00:03.000Z',
      readNanoHostEnvironment: (
        await admitTestNativeEnvironmentForRoot(fixture.coreDb, createTestAgentSetup().manifest)
      ).value.owner.readSnapshot,
    });

    await expect(
      executor.startTurn(fixture.store, fixture.turn.id, fixture.workerRequest, {
        attemptId: testEntityId('attempt', `lease_${fixture.turn.id}`),
        launchId: fixture.launchId,
        agentSetup: createTestAgentSetup(),
        requestId: fixture.requestId,
        sandboxBindingRef: fixture.sandboxBindingRef,
        triggerActor: fixture.turn.triggerActor,
        workspaceRoots: [],
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(launchSpy).not.toHaveBeenCalled();
    expect(existsSync(fixture.tracePath)).toBe(false);
  });

  it.each([
    {
      name: 'direct-task',
      turnId: expectedTaskModeTurnId(
        'task.start',
        LOCAL_USER_ID,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'actor-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        'usr_00000000-0000-7427-8a95-7db43f754796',
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'workspace-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        'ws_00000000-0000-71f5-922f-6fd42f52f580',
        DEFAULT_WORKER_THREAD_ID,
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'thread-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        DEFAULT_WORKER_WORKSPACE_ID,
        testEntityId('th', 'th_00000000-0000-78ce-b458-8347d12d1da2'),
        '00000000-0000-4000-8000-000000000270'
      ),
    },
    {
      name: 'request-mismatch',
      turnId: expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        '00000000-0000-4000-8000-000000000271'
      ),
    },
  ])('rejects null Knowledge for $name identity', async ({ name, turnId }) => {
    await expect(prepareNullKnowledgeTaskContext(`chat-identity-${name}`, turnId)).rejects.toThrow(
      'Worker Context Package Task Knowledge selection authority is contradictory.'
    );
  });

  it('permits null Knowledge only for the exact Chat-subordinate Task identity', async () => {
    const prepared = await prepareNullKnowledgeTaskContext(
      'chat-identity-exact',
      expectedTaskModeTurnId(
        'conversation.submit.task',
        LOCAL_USER_ID,
        DEFAULT_WORKER_WORKSPACE_ID,
        DEFAULT_WORKER_THREAD_ID,
        '00000000-0000-4000-8000-000000000270'
      )
    );
    expect(prepared.knowledgeSelectionInput).toBeNull();
    expect(prepared.packageFiles.knowledgeSelections).toEqual([]);
    expect(prepared.knowledgeExclusions).toEqual([]);
  });
});
