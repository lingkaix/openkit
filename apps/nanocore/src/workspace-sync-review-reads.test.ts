// Contract: docs/core/work-model.md (Workspace review and apply records) and docs/core/storage.md (Workspace sync records): reviews list and read from review artifacts, and a durable decision wins over an older artifact snapshot.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { updateWorkspaceSyncReviewDecision } from './runtime/workspace-sync-records.js';
import { recordWorkspaceSyncReview } from './storage/workspace-stage-review-records.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import {
  artifactDigest,
  createApp,
  createCoreDb,
  createDemoStore,
  openTestWorkspaceDb,
  useServerRouteFixtures,
  workspaceSyncReviewRouteItem,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { recordTestWorkspaceReviewMaterialization } from './test-support/workspace-sync.js';

useServerRouteFixtures();

describe('workspace synchronization review reads', () => {
  it('lists and reads workspace synchronization reviews from review artifacts', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const app = await createApp({ coreDb, store });
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Produce workspace review',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      }
    );
    const timestamp = new Date().toISOString();
    const patchText = 'diff --git a/docs/spec.md b/docs/spec.md\n';
    const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
    const workspaceReview = {
      changeSet: {
        id: 'wcs_1',
        materializationRecordId: 'wmr_1',
        inputSnapshotId: 'wis_1',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        resourceId: 'default',
        strategy: 'git',
        base: { commit: 'abc123', contentDigest: null },
        head: { commit: 'def456', contentDigest: null },
        changedPaths: [{ path: 'docs/spec.md', status: 'modified', binary: false }],
        patch: {
          ref: 'artifact://patch',
          digest: patchDigest,
          bytes: Buffer.byteLength(patchText, 'utf8'),
        },
        bundle: null,
        artifactIds: ['ar_00000000-0000-7e93-b881-32f3f8c0b14a'],
        evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' }],
        redaction: { status: 'redacted', notes: [] },
        createdAt: timestamp,
      },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: patchText,
        digest: patchDigest,
        bytes: Buffer.byteLength(patchText, 'utf8'),
      },
      review: {
        id: 'swr_1',
        changeSetId: 'wcs_1',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        status: 'pending',
        staging: {
          strategy: 'git_worktree',
          ref: 'staging://workspace/wcs_1',
          branch: 'openkit/review/swr_1',
        },
        diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
        riskSummary: '1 changed path staged for human review.',
        validation: [
          { command: 'worker', status: 'passed', ref: 'tu_00000000-0000-77e3-bfde-66477d556f64' },
        ],
        actionCenterRowId: 'workspace-review:swr_1',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    };

    await store.createArtifact({
      id: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      kind: 'diff',
      title: 'Workspace changes ready for review',
      status: 'ready',
      summary: workspaceReview.review.riskSummary,
      version: 1,
      content: { format: 'json', body: JSON.stringify(workspaceReview) },
      contentDigest: artifactDigest(JSON.stringify(workspaceReview)),
      lastMutationRequestId: 'workspace-review-artifact-1',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        requestId: 'workspace-review-artifact-1',
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    await store.createArtifact({
      id: 'ar_00000000-0000-7732-af1b-aa93662fc3b3',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      kind: 'report',
      title: 'Regular report',
      status: 'ready',
      summary: null,
      version: 1,
      content: { format: 'markdown', body: '# Report' },
      contentDigest: artifactDigest('# Report'),
      lastMutationRequestId: 'regular-report-artifact-1',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        requestId: 'regular-report-artifact-1',
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      const item = { artifactId: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a', ...workspaceReview };
      recordTestWorkspaceReviewMaterialization(workspaceDb, item);
      recordWorkspaceSyncReview(workspaceDb, {
        item,
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }

    const list = await app.request(
      ...operationRequest(
        'sync.review-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const detail = await app.request(
      ...operationRequest(
        'sync.review-read',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', reviewId: 'swr_1' },
        undefined
      )
    );
    const inputSnapshots = await app.request(
      ...operationRequest(
        'sync.input-snapshot-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const materializations = await app.request(
      ...operationRequest(
        'sync.materialization-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const backendHandles = await app.request(
      ...operationRequest(
        'sync.backend-handle-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const outputManifests = await app.request(
      ...operationRequest(
        'sync.output-manifest-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const changeSets = await app.request(
      ...operationRequest(
        'sync.change-set-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const stagedReviews = await app.request(
      ...operationRequest(
        'sync.staged-review-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        undefined
      )
    );
    const restartedApp = await createApp({
      coreDb,
      store: await createDemoStore({ dataRoot: coreDb.dataRoot }),
    });
    const persistedDetail = await restartedApp.request(
      ...operationRequest(
        'sync.review-read',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', reviewId: 'swr_1' },
        undefined
      )
    );

    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({
      items: [{ artifactId: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a', review: { id: 'swr_1' } }],
    });
    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({
      artifactId: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a',
      changeSet: { changedPaths: [{ path: 'docs/spec.md' }] },
      patchPayload: {
        mediaType: 'text/x-diff',
        text: expect.stringContaining('diff --git a/docs/spec.md b/docs/spec.md'),
      },
      review: { id: 'swr_1' },
    });
    expect(inputSnapshots.status).toBe(200);
    await expect(inputSnapshots.json()).resolves.toMatchObject({
      items: [{ id: 'wis_1', resourceId: 'default', strategy: 'git' }],
    });
    expect(materializations.status).toBe(200);
    await expect(materializations.json()).resolves.toMatchObject({
      items: [{ id: 'wmr_1', inputSnapshotId: 'wis_1', strategy: 'git' }],
    });
    expect(backendHandles.status).toBe(200);
    await expect(backendHandles.json()).resolves.toMatchObject({
      items: [{ id: 'bwh_wmr_1', materializationRecordId: 'wmr_1', backendKind: 'openshell' }],
    });
    expect(outputManifests.status).toBe(200);
    await expect(outputManifests.json()).resolves.toMatchObject({
      items: [{ id: 'wom_wcs_1', materializationRecordId: 'wmr_1', strategy: 'git' }],
    });
    expect(changeSets.status).toBe(200);
    await expect(changeSets.json()).resolves.toMatchObject({
      items: [{ id: 'wcs_1', changedPaths: [{ path: 'docs/spec.md' }] }],
    });
    expect(stagedReviews.status).toBe(200);
    await expect(stagedReviews.json()).resolves.toMatchObject({
      items: [{ id: 'swr_1', changeSetId: 'wcs_1' }],
    });
    expect(persistedDetail.status).toBe(200);
    await expect(persistedDetail.json()).resolves.toMatchObject({
      artifactId: 'ar_00000000-0000-7e93-b881-32f3f8c0b14a',
      review: { id: 'swr_1' },
    });
  });

  it('prefers durable workspace review decisions over older artifact snapshots', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const app = await createApp({ coreDb, store });
    const item = workspaceSyncReviewRouteItem();
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Produce durable workspace review',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      }
    );

    await store.createArtifact({
      id: item.artifactId,
      workspaceId: item.review.workspaceId,
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      kind: 'diff',
      title: 'Workspace changes ready for review',
      status: 'ready',
      summary: item.review.riskSummary,
      version: 1,
      content: { format: 'json', body: JSON.stringify(item) },
      contentDigest: artifactDigest(JSON.stringify(item)),
      lastMutationRequestId: 'durable-workspace-review-artifact-1',
      origin: {
        kind: 'turn-output',
        threadId: 'th_00000000-0000-7000-8000-000000000001',
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
        requestId: 'durable-workspace-review-artifact-1',
      },
      createdAt: item.review.createdAt,
      updatedAt: item.review.updatedAt,
    });

    try {
      const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
      try {
        recordTestWorkspaceReviewMaterialization(workspaceDb, item);
        recordWorkspaceSyncReview(workspaceDb, { item });
        updateWorkspaceSyncReviewDecision(workspaceDb, {
          requestId: 'durable-review-read-precedence',
          reviewId: item.review.id,
          status: 'needs_refinement',
          updatedAt: '2026-07-06T00:01:00.000Z',
          workspaceId: item.review.workspaceId,
        });
      } finally {
        closeTestCoreDb(workspaceDb);
      }

      const list = await app.request(
        ...operationRequest(
          'sync.review-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          undefined
        )
      );
      const detail = await app.request(
        ...operationRequest(
          'sync.review-read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', reviewId: 'swr_route_1' },
          undefined
        )
      );

      expect(list.status).toBe(200);
      await expect(list.json()).resolves.toMatchObject({
        items: [{ review: { id: 'swr_route_1', status: 'needs_refinement' } }],
      });
      expect(detail.status).toBe(200);
      await expect(detail.json()).resolves.toMatchObject({
        review: { id: 'swr_route_1', status: 'needs_refinement' },
      });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
