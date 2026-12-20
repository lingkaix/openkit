// Contract: docs/core/work-model.md (Workspace review decisions) and docs/core/fault-tolerance.md (fail closed on contradictory durable owners).
import { createHash } from 'node:crypto';
import { ListHumanAttentionResponseSchema } from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { createArtifactReview } from './artifact-reviews.js';
import { getWorkspaceSyncReview } from './runtime/workspace-sync-records.js';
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
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { recordTestWorkspaceReviewMaterialization } from './test-support/workspace-sync.js';

useServerRouteFixtures();

describe('workspace review decision authority', () => {
  it('records workspace sync decisions idempotently and blocks dual-owner replay', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const workspace = await store.createWorkspace('Durable workspace review decision');
    const app = await createApp({ coreDb, store });
    const timestamp = new Date().toISOString();
    const patchText = 'diff --git a/docs/decision.md b/docs/decision.md\n';
    const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;
    const item: Parameters<typeof recordWorkspaceSyncReview>[1]['item'] = {
      artifactId: 'ar_00000000-0000-7202-81ec-7369f889c26c',
      changeSet: {
        id: 'wcs_durable_review_decision',
        materializationRecordId: 'wmr_durable_review_decision',
        inputSnapshotId: 'wis_durable_review_decision',
        workspaceId: workspace.id,
        resourceId: 'repo_default',
        strategy: 'git',
        base: { commit: 'abc123', contentDigest: null },
        head: { commit: 'def456', contentDigest: null },
        changedPaths: [{ path: 'docs/decision.md', status: 'modified', binary: false }],
        patch: {
          ref: 'artifact://patch',
          digest: patchDigest,
          bytes: Buffer.byteLength(patchText, 'utf8'),
        },
        bundle: null,
        artifactIds: ['ar_00000000-0000-7202-81ec-7369f889c26c'],
        evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-70ed-952e-916850e5a2e7' }],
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
        id: 'swr_durable_review_decision',
        changeSetId: 'wcs_durable_review_decision',
        workspaceId: workspace.id,
        status: 'pending',
        staging: {
          strategy: 'git_worktree',
          ref: 'staging://workspace/wcs_durable_review_decision',
          branch: null,
        },
        diffSummary: { filesChanged: 1, additions: 0, deletions: 0 },
        riskSummary: '1 changed path staged for human review.',
        validation: [
          { command: 'worker', status: 'passed', ref: 'tu_00000000-0000-70ed-952e-916850e5a2e7' },
        ],
        actionCenterRowId: 'workspace-review:swr_durable_review_decision',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    };

    try {
      const workspaceDb = openTestWorkspaceDb(coreDb, workspace.id);
      try {
        recordTestWorkspaceReviewMaterialization(workspaceDb, item);
        recordWorkspaceSyncReview(workspaceDb, { item });
      } finally {
        closeTestCoreDb(workspaceDb);
      }

      const firstRes = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: workspace.id, reviewId: 'swr_durable_review_decision' },
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: 'workspace-sync-review-request-1',
              decision: 'needs_refinement',
              message: 'Please narrow this patch.',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const secondRes = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: workspace.id, reviewId: 'swr_durable_review_decision' },
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: 'workspace-sync-review-request-1',
              decision: 'needs_refinement',
              message: 'Please narrow this patch.',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const actionCenterRes = await app.request(
        ...operationRequest('attention.list', { workspaceId: workspace.id }, undefined)
      );
      const persistedDb = openTestWorkspaceDb(coreDb, workspace.id);
      let persistedStatus: string;
      try {
        persistedStatus =
          getWorkspaceSyncReview(persistedDb, workspace.id, 'swr_durable_review_decision')?.review
            .status ?? 'missing';
      } finally {
        closeTestCoreDb(persistedDb);
      }
      const authorityDb = openTestWorkspaceDb(coreDb, workspace.id);
      const pendingDualOwnerItem = {
        ...item,
        artifactId: 'ar_00000000-0000-7b7f-a621-9b120aa1cd3e',
        changeSet: {
          ...item.changeSet,
          id: 'wcs_pending_dual_owner_review',
          artifactIds: ['ar_00000000-0000-7b7f-a621-9b120aa1cd3e'],
          inputSnapshotId: 'wis_pending_dual_owner_review',
          materializationRecordId: 'wmr_pending_dual_owner_review',
        },
        review: {
          ...item.review,
          id: 'swr_pending_dual_owner_review',
          actionCenterRowId: 'workspace-review:swr_pending_dual_owner_review',
          changeSetId: 'wcs_pending_dual_owner_review',
          staging: {
            ...item.review.staging,
            ref: 'staging://workspace/wcs_pending_dual_owner_review',
          },
        },
      } satisfies Parameters<typeof recordWorkspaceSyncReview>[1]['item'];
      try {
        createArtifactReview(authorityDb, {
          artifactId: item.artifactId,
          artifactVersion: 1,
          contentDigest: artifactDigest(JSON.stringify(item)),
          sourceThreadId: null,
          sourceTurnId: null,
          sourceAgentId: null,
          materialProposal: null,
          createdAt: timestamp,
        });
        recordTestWorkspaceReviewMaterialization(authorityDb, pendingDualOwnerItem);
        recordWorkspaceSyncReview(authorityDb, { item: pendingDualOwnerItem });
        createArtifactReview(authorityDb, {
          artifactId: pendingDualOwnerItem.artifactId,
          artifactVersion: 1,
          contentDigest: artifactDigest(JSON.stringify(pendingDualOwnerItem)),
          sourceThreadId: null,
          sourceTurnId: null,
          sourceAgentId: null,
          materialProposal: null,
          createdAt: timestamp,
        });
      } finally {
        closeTestCoreDb(authorityDb);
      }
      const dualOwnerReplay = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: workspace.id, reviewId: 'swr_durable_review_decision' },
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: 'workspace-sync-review-request-1',
              decision: 'needs_refinement',
              message: 'Please narrow this patch.',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );
      const dualOwnerFreshRequest = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: workspace.id, reviewId: pendingDualOwnerItem.review.id },
          {
            method: 'POST',
            body: JSON.stringify({
              requestId: 'workspace-sync-review-request-2',
              decision: 'needs_refinement',
              message: 'Please narrow this patch.',
            }),
            headers: { 'content-type': 'application/json' },
          }
        )
      );

      expect(firstRes.status).toBe(200);
      expect(secondRes.status).toBe(200);
      expect(await secondRes.json()).toEqual(await firstRes.json());
      expect(persistedStatus).toBe('needs_refinement');
      expect(
        ListHumanAttentionResponseSchema.parse(await actionCenterRes.json()).items.some(
          (row) => row.id === 'workspace-review:swr_durable_review_decision'
        )
      ).toBe(false);
      expect(dualOwnerReplay.status).toBe(409);
      await expect(dualOwnerReplay.json()).resolves.toMatchObject({ code: 'recovery_required' });
      expect(dualOwnerFreshRequest.status).toBe(409);
      await expect(dualOwnerFreshRequest.json()).resolves.toMatchObject({
        code: 'recovery_required',
      });
      const pendingDb = openTestWorkspaceDb(coreDb, workspace.id);
      try {
        expect(
          getWorkspaceSyncReview(pendingDb, workspace.id, pendingDualOwnerItem.review.id)?.review
            .status
        ).toBe('pending');
      } finally {
        closeTestCoreDb(pendingDb);
      }
    } finally {
      closeTestCoreDb(coreDb);
    }
  });
});
