// Contract: docs/core/security.md (cross-Workspace access and identifier guessing: deny by default, foreign and missing children indistinguishable).
import { describe, expect, it } from 'vitest';
import { createApp as createNanoCoreApp } from './app.js';
import { recordWorkspaceApplyResult } from './runtime/workspace-apply-results.js';
import {
  listWorkspaceReconciliationRecords,
  recordWorkspaceReconciliationRecord,
} from './runtime/workspace-reconciliation-records.js';
import { getWorkspaceSyncReview } from './runtime/workspace-sync-records.js';
import { recordWorkspaceSyncReview } from './storage/workspace-stage-review-records.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './test-support/local-user.js';
import {
  openTestTaskApp,
  prepareTestWorkerEnvironment,
  TEST_WORKER_IMAGE,
} from './test-support/native-turn.js';
import { invoke, operationRequest } from './test-support/operation-request.js';
import {
  createCoreDb,
  createDemoStore,
  jsonHeaders,
  openTestWorkspaceDb,
  useServerRouteFixtures,
  workspaceSyncReviewRouteItem,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb } from './test-support/store.js';
import { finalStatusScript, runTask } from './test-support/task-turn-case.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { recordTestWorkspaceReviewMaterialization } from './test-support/workspace-sync.js';

useServerRouteFixtures();

describe('foreign and missing child lineage', () => {
  it('denies foreign and missing workspace review child lineage before reads or decisions', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const authorizedWorkspace = store
      .listWorkspaces()
      .find((workspace) => workspace.kind === 'personal');
    const foreignWorkspace = await store.createWorkspace('Foreign workspace review owner');
    const app = createNanoCoreApp({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
    });
    const baseReview = workspaceSyncReviewRouteItem();
    const reviewId = 'swr_foreign_child_lineage';
    const changeSetId = 'wcs_foreign_child_lineage';
    const artifactId = 'ar_00000000-0000-7b6d-9518-3dc583c8d4e3';
    const review = {
      ...baseReview,
      artifactId,
      changeSet: {
        ...baseReview.changeSet,
        artifactIds: [artifactId],
        id: changeSetId,
        inputSnapshotId: 'wis_foreign_child_lineage',
        materializationRecordId: 'wmr_foreign_child_lineage',
        workspaceId: foreignWorkspace.id,
      },
      review: {
        ...baseReview.review,
        actionCenterRowId: `workspace-review:${reviewId}`,
        changeSetId,
        id: reviewId,
        workspaceId: foreignWorkspace.id,
      },
    } satisfies Parameters<typeof recordWorkspaceSyncReview>[1]['item'];

    if (!authorizedWorkspace) {
      throw new Error('Expected the local Quick Chat Workspace fixture.');
    }

    try {
      const foreignDb = openTestWorkspaceDb(coreDb, foreignWorkspace.id);
      try {
        recordTestWorkspaceReviewMaterialization(foreignDb, review);
        recordWorkspaceSyncReview(foreignDb, { item: review });
      } finally {
        closeTestCoreDb(foreignDb);
      }

      const foreignRead = await app.request(
        ...operationRequest(
          'sync.review-read',
          { workspaceId: authorizedWorkspace.id, reviewId: reviewId },
          undefined
        )
      );
      const missingRead = await app.request(
        ...operationRequest(
          'sync.review-read',
          { workspaceId: authorizedWorkspace.id, reviewId: 'swr_missing_child_lineage' },
          undefined
        )
      );
      const foreignDecision = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: authorizedWorkspace.id, reviewId: reviewId },
          {
            method: 'POST',
            body: JSON.stringify({
              decision: 'needs_refinement',
              requestId: 'foreign-review-child-lineage',
            }),
            headers: jsonHeaders(),
          }
        )
      );
      const missingDecision = await app.request(
        ...operationRequest(
          'sync.review-decide',
          { workspaceId: authorizedWorkspace.id, reviewId: 'swr_missing_child_lineage' },
          {
            method: 'POST',
            body: JSON.stringify({
              decision: 'needs_refinement',
              requestId: 'missing-review-child-lineage',
            }),
            headers: jsonHeaders(),
          }
        )
      );
      const foreignReadBody = await foreignRead.json();
      const missingReadBody = await missingRead.json();
      const foreignDecisionBody = await foreignDecision.json();
      const missingDecisionBody = await missingDecision.json();

      expect.soft(foreignRead.status).toBe(403);
      expect.soft(missingRead.status).toBe(403);
      expect.soft(foreignReadBody).toEqual(missingReadBody);
      expect.soft(foreignReadBody).toMatchObject({ code: 'workspace_access_denied' });
      expect.soft(foreignDecision.status).toBe(403);
      expect.soft(missingDecision.status).toBe(403);
      expect.soft(foreignDecisionBody).toEqual(missingDecisionBody);
      expect.soft(foreignDecisionBody).toMatchObject({ code: 'workspace_access_denied' });

      const persistedDb = openTestWorkspaceDb(coreDb, foreignWorkspace.id);
      try {
        expect(
          getWorkspaceSyncReview(persistedDb, foreignWorkspace.id, reviewId)?.review.status
        ).toBe('pending');
      } finally {
        closeTestCoreDb(persistedDb);
      }
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('denies foreign and missing workspace recovery child lineage without resolving the owner', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const authorizedWorkspace = store
      .listWorkspaces()
      .find((workspace) => workspace.kind === 'personal');
    const foreignWorkspace = await store.createWorkspace('Foreign workspace recovery owner');
    const app = createNanoCoreApp({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
    });
    const reconciliationRecordId = 'wrr_foreign_child_lineage';
    const timestamp = '2026-07-19T00:00:00.000Z';

    if (!authorizedWorkspace) {
      throw new Error('Expected the local Quick Chat Workspace fixture.');
    }

    try {
      const foreignDb = openTestWorkspaceDb(coreDb, foreignWorkspace.id);
      try {
        recordWorkspaceReconciliationRecord(foreignDb, {
          id: reconciliationRecordId,
          workspaceId: foreignWorkspace.id,
          triggerReason: 'restart',
          affectedRecordIds: ['wmr_foreign_child_lineage'],
          backendHandleSummary: {
            backendKind: 'openshell',
            handleId: 'bwh_foreign_child_lineage',
            workerSessionId: 'session_foreign_child_lineage',
            cleanupStatus: 'pending',
          },
          backendReachability: { status: 'unavailable', checkedAt: timestamp, detail: null },
          collectedOutputManifestIds: [],
          evidenceBundleIds: [],
          stateBefore: 'ready',
          stateAfter: 'requires-human',
          quarantineRefs: [],
          requiredHumanDecision: 'inspect_recovery',
          retentionDecision: 'retain-backend',
          startedAt: timestamp,
          finishedAt: null,
        });
      } finally {
        closeTestCoreDb(foreignDb);
      }

      const decide = (recordId: string, requestId: string) =>
        app.request(
          ...operationRequest(
            'sync.recovery-decide',
            { workspaceId: authorizedWorkspace.id, reconciliationRecordId: recordId },
            {
              method: 'POST',
              body: JSON.stringify({ decision: 'quarantine', requestId }),
              headers: jsonHeaders(),
            }
          )
        );
      const foreignDecision = await decide(
        reconciliationRecordId,
        'foreign-recovery-child-lineage'
      );
      const missingDecision = await decide(
        'wrr_missing_child_lineage',
        'missing-recovery-child-lineage'
      );
      const foreignBody = await foreignDecision.json();
      const missingBody = await missingDecision.json();

      expect.soft(foreignDecision.status).toBe(403);
      expect.soft(missingDecision.status).toBe(403);
      expect.soft(foreignBody).toEqual(missingBody);
      expect.soft(foreignBody).toMatchObject({ code: 'workspace_access_denied' });

      const persistedDb = openTestWorkspaceDb(coreDb, foreignWorkspace.id);
      try {
        expect(
          listWorkspaceReconciliationRecords(persistedDb, foreignWorkspace.id).find(
            (record) => record.id === reconciliationRecordId
          )?.stateAfter
        ).toBe('requires-human');
      } finally {
        closeTestCoreDb(persistedDb);
      }
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('denies foreign and missing workspace apply-result child lineage', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const authorizedWorkspace = store
      .listWorkspaces()
      .find((workspace) => workspace.kind === 'personal');
    const foreignWorkspace = await store.createWorkspace('Foreign workspace apply-result owner');
    const app = createNanoCoreApp({
      coreDb,
      dataRoot: coreDb.dataRoot,
      store,
    });
    const applyResultId = 'war_foreign_child_lineage';

    if (!authorizedWorkspace) {
      throw new Error('Expected the local Quick Chat Workspace fixture.');
    }

    try {
      const foreignDb = openTestWorkspaceDb(coreDb, foreignWorkspace.id);
      try {
        recordWorkspaceApplyResult(foreignDb, {
          requestId: 'record-foreign-apply-result-child-lineage',
          result: {
            appliedAt: '2026-07-19T00:00:00.000Z',
            appliedPaths: [],
            changeSetId: 'wcs_foreign_apply_result_child_lineage',
            commitIds: [],
            conflictRecords: [],
            id: applyResultId,
            reviewId: 'swr_foreign_apply_result_child_lineage',
            skippedPaths: [],
            status: 'applied',
            verification: [],
            workspaceId: foreignWorkspace.id,
          },
        });
      } finally {
        closeTestCoreDb(foreignDb);
      }

      const foreignRead = await app.request(
        ...operationRequest(
          'sync.apply-result-read',
          { workspaceId: authorizedWorkspace.id, applyResultId: applyResultId },
          undefined
        )
      );
      const missingRead = await app.request(
        ...operationRequest(
          'sync.apply-result-read',
          { workspaceId: authorizedWorkspace.id, applyResultId: 'war_missing_child_lineage' },
          undefined
        )
      );
      const foreignBody = await foreignRead.json();
      const missingBody = await missingRead.json();

      expect.soft(foreignRead.status).toBe(403);
      expect.soft(missingRead.status).toBe(403);
      expect.soft(foreignBody).toEqual(missingBody);
      expect.soft(foreignBody).toMatchObject({ code: 'workspace_access_denied' });
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('denies foreign and missing Agent Environment Package snapshot child lineage', async () => {
    const fixture = await openTestTaskApp();
    const { app } = fixture;
    const personal = (await invoke(app, 'workspace.list', {})).items.find(
      ({ workspace }) => workspace.kind === 'personal'
    );
    if (!personal) throw new Error('Expected the local Quick Chat Workspace.');
    await prepareTestWorkerEnvironment(fixture, TEST_WORKER_IMAGE);
    const { ids, sandbox } = await runTask(
      fixture,
      finalStatusScript({ status: 'completed', stopReason: 'completed' })
    );
    const { snapshotId } = sandbox.aep;
    const workspaceId = personal.workspace.id;
    expect(ids.workspaceId).not.toBe(workspaceId);
    expect(
      await invoke(app, 'environment.snapshot-read', { workspaceId: ids.workspaceId, snapshotId })
    ).toMatchObject({
      workspaceId: ids.workspaceId,
      snapshotId,
      turnId: ids.turnId,
    });

    const foreignRead = await app.request(
      ...operationRequest('environment.snapshot-read', { workspaceId, snapshotId }, {})
    );
    const missingRead = await app.request(
      ...operationRequest(
        'environment.snapshot-read',
        { workspaceId, snapshotId: 'aep_missing_child_lineage' },
        {}
      )
    );
    const foreignBody = await foreignRead.json();
    const missingBody = await missingRead.json();

    expect.soft(foreignRead.status).toBe(403);
    expect.soft(missingRead.status).toBe(403);
    expect.soft(foreignBody).toEqual(missingBody);
    expect.soft(foreignBody).toMatchObject({ code: 'workspace_access_denied' });
    expect.soft(JSON.stringify(foreignBody)).not.toContain(snapshotId);
  }, 90_000);
});
