// Contract: docs/core/work-model.md (automatically produced evidence bundles are read-only), docs/core/fault-tolerance.md (runtime evidence is operator-readable) and docs/core/vault.md (use records, grants, plans and receipts are readable without secret material).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ListServerVaultUseRecordsResponseSchema,
  ListWorkspaceEvidenceBundlesResponseSchema,
  ListWorkspaceRuntimeEvidenceResponseSchema,
  ListWorkspaceVaultGrantsResponseSchema,
  ListWorkspaceVaultInjectionPlansResponseSchema,
  ListWorkspaceVaultInjectionReceiptsResponseSchema,
  ListWorkspaceVaultUseRecordsResponseSchema,
} from '@openkit/app-api-schemas';
import { describe, expect, it } from 'vitest';
import { updateWorkerCheckpoint, upsertWorkerCheckpoint } from './runtime/worker-checkpoints.js';
import { recordWorkspaceSyncReview } from './storage/workspace-stage-review-records.js';
import { testEntityId } from './test-support/entity-ids.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import {
  createApp,
  createCoreDb,
  createDemoStore,
  openTestWorkspaceDb,
  useServerRouteFixtures,
  workspaceSyncReviewRouteItem,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb, createTestCoreDb } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { recordTestWorkspaceReviewMaterialization } from './test-support/workspace-sync.js';
import { createVaultGrant } from './vault/vault-grants.js';
import { createVaultReference } from './vault/vault-references.js';
import { createVaultUseRecord } from './vault/vault-use-records.js';
import { createVaultInjectionPlan } from './vault-injection-plans.js';
import { createVaultInjectionReceipt } from './vault-injection-receipts.js';

useServerRouteFixtures();

describe('workspace governance record lists', () => {
  it('keeps workspace evidence bundle access read-only for automatically produced bundles', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-evidence-bundle-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const app = await createApp({ coreDb, dataRoot, store });
    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    const item = workspaceSyncReviewRouteItem();

    try {
      recordTestWorkspaceReviewMaterialization(workspaceDb, item);
      recordWorkspaceSyncReview(workspaceDb, { item });
    } finally {
      closeTestCoreDb(workspaceDb);
    }

    const createRes = await app.request(
      '/api/app/workspaces/ws_00000000-0000-7000-8000-000000000001/evidence-bundles',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }
    );
    const listRes = await app.request(
      ...operationRequest(
        'evidence.bundle-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {}
      )
    );

    expect(createRes.status).toBe(404);
    expect(listRes.status, await listRes.clone().text()).toBe(200);
    expect(ListWorkspaceEvidenceBundlesResponseSchema.parse(await listRes.json())).toMatchObject({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      evidenceBundles: [
        {
          id: 'evb_workspace_materialization_wmr_route_1',
          sourceKind: 'workspace-materialization',
          importStatus: 'promoted',
        },
        {
          id: 'evb_workspace_review_swr_route_1',
          sourceKind: 'workspace-sync-review',
          importStatus: 'promoted',
        },
      ],
    });
    closeTestCoreDb(coreDb);
  });

  it('lists workspace runtime evidence through App API', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-runtime-evidence-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await upsertWorkerCheckpoint(workspaceDb, {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7378-ad6d-2afc4837357e',
        turnId: 'tu_00000000-0000-774a-912b-efa5c1c24c5a',
        requestId: 'req_turn_runtime',
        requestInputHash: 'sha256:tu_00000000-0000-774a-912b-efa5c1c24c5a',
        stage: 'running_worker',
        iteration: 1,
        workerSessionId: testEntityId('launch', 'session_runtime'),
        now: () => '2026-07-07T00:04:00.000Z',
      });
      await updateWorkerCheckpoint(workspaceDb, {
        authorityActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        threadId: 'th_00000000-0000-7378-ad6d-2afc4837357e',
        turnId: 'tu_00000000-0000-774a-912b-efa5c1c24c5a',
        stage: 'completed',
        stopReason: 'completed',
        now: () => '2026-07-07T00:05:00.000Z',
      });
      const app = await createApp({ coreDb, dataRoot, store });

      const res = await app.request(
        ...operationRequest(
          'evidence.runtime-list',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );

      expect(res.status, await res.clone().text()).toBe(200);
      const body = ListWorkspaceRuntimeEvidenceResponseSchema.parse(await res.json());
      expect(body).toMatchObject({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        runtimeEvidence: [
          {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            threadId: 'th_00000000-0000-7378-ad6d-2afc4837357e',
            turnId: 'tu_00000000-0000-774a-912b-efa5c1c24c5a',
            launchId: testEntityId('launch', 'session_runtime'),
            phase: 'checkpoint',
            outcome: 'succeeded',
            stopReason: 'completed',
            requiredFeatures: ['runtime.evidence.v1'],
          },
        ],
      });
    } finally {
      closeTestCoreDb(workspaceDb);
      closeTestCoreDb(coreDb);
    }
  });

  it('lists workspace vault use records through App API without secret material', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-vault-use-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await createVaultUseRecord(workspaceDb, {
        useId: 'vu_00000000-0000-7088-8c72-a637720314d6',
        ownerScope: 'workspace',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        vaultReferenceId: 'vault_00000000-0000-7f73-bffa-d96a61ee4d70',
        materialVersion: 1,
        backendKind: 'encrypted-file',
        resolvingPath: 'grant',
        grantId: 'grant_00000000-0000-7fe9-9377-b84721e910b4',
        launchId: 'launch_00000000-0000-7b98-8803-ea4242ad797b',
        outcome: 'succeeded',
        auditEventId: 'aud_00000000-0000-7226-975d-0d4b5f1fd7ab',
        usedAt: '2026-07-07T00:00:00.000Z',
      });
    } finally {
      closeTestCoreDb(workspaceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });

    const res = await app.request(
      ...operationRequest(
        'vault.use-list',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        {}
      )
    );

    expect(res.status, await res.clone().text()).toBe(200);
    const payload = ListWorkspaceVaultUseRecordsResponseSchema.parse(await res.json());
    expect(payload).toMatchObject({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      vaultUseRecords: [
        {
          useId: 'vu_00000000-0000-7088-8c72-a637720314d6',
          vaultReferenceId: 'vault_00000000-0000-7f73-bffa-d96a61ee4d70',
          grantId: 'grant_00000000-0000-7fe9-9377-b84721e910b4',
          outcome: 'succeeded',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain('ghp_secret');
    closeTestCoreDb(coreDb);
  });

  it('lists server vault use records through App API without secret material', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-server-vault-use-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    await createVaultUseRecord(coreDb, {
      useId: 'vu_00000000-0000-7c95-9a54-b6ca32998c2c',
      ownerScope: 'server',
      workspaceId: null,
      vaultReferenceId: 'vault_00000000-0000-7c76-ac2c-1aa2ef4a94c5',
      materialVersion: 1,
      backendKind: 'encrypted-file',
      resolvingPath: 'provider',
      outcome: 'failed',
      failureCode: 'backend-locked',
      auditEventId: 'aud_00000000-0000-7631-a365-22a9115f9f7c',
      usedAt: '2026-07-07T00:00:00.000Z',
    });
    const app = await createApp({ coreDb, dataRoot, store });

    const res = await app.request(...operationRequest('vault.server-use-list', {}, {}));

    expect(res.status, await res.clone().text()).toBe(200);
    const payload = ListServerVaultUseRecordsResponseSchema.parse(await res.json());
    expect(payload).toMatchObject({
      vaultUseRecords: [
        {
          useId: 'vu_00000000-0000-7c95-9a54-b6ca32998c2c',
          ownerScope: 'server',
          workspaceId: null,
          vaultReferenceId: 'vault_00000000-0000-7c76-ac2c-1aa2ef4a94c5',
          outcome: 'failed',
          failureCode: 'backend-locked',
        },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain(['s', 'k-provider-secret'].join(''));
    closeTestCoreDb(coreDb);
  });

  it('lists workspace vault grant injection metadata through App API', async () => {
    const coreDb = createCoreDb(false);
    const store = await createDemoStore({ dataRoot: coreDb.dataRoot });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const workspace = await store.createWorkspace('Vault injection metadata route');
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://server/vault/vault_00000000-0000-7d14-9747-33948cb59d1e',
      displayName: 'GitHub read token',
      ownerScope: 'server',
      referenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
      secretKind: 'github-token',
    });
    await createVaultGrant(coreDb, {
      allowedInjectionPaths: ['backend-provider'],
      grantId: 'grant_00000000-0000-778f-b367-ab336a86b7a5',
      lifetime: 'turn',
      ownerScope: 'workspace',
      policyDecisionId: 'pd_00000000-0000-7805-bdd7-fc511ebee7d8',
      targetLaunchId: 'launch_00000000-0000-70f4-ad2c-38b33b7fd38c',
      vaultReferenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
      workspaceId: workspace.id,
      now: () => '2026-07-08T00:00:00.000Z',
    });
    await createVaultInjectionPlan(coreDb, {
      backendCapabilityRequirement: 'OpenShell provider attachment.',
      expirationBehavior: 'Expires with turn grant.',
      grantId: 'grant_00000000-0000-778f-b367-ab336a86b7a5',
      injectionVisibility: 'backend-provider',
      packageSnapshotId: 'aepsnap_route',
      planId: 'plan_github_read_route',
      redactionRule: 'Do not expose provider token.',
      revocationBehavior: 'Detach provider.',
      now: () => '2026-07-08T00:01:00.000Z',
    });
    await createVaultInjectionReceipt(coreDb, {
      launchId: 'launch_00000000-0000-70f4-ad2c-38b33b7fd38c',
      backendSummary: 'OpenShell provider github attached.',
      grantId: 'grant_00000000-0000-778f-b367-ab336a86b7a5',
      injectedAt: '2026-07-08T00:02:00.000Z',
      planId: 'plan_github_read_route',
      receiptId: 'receipt_github_read_route',
      revocationStatus: 'active',
    });
    const app = await createApp({ coreDb, store });

    const grants = await app.request(
      ...operationRequest('vault.grant-list', { workspaceId: workspace.id }, {})
    );
    const plans = await app.request(
      ...operationRequest('vault.injection-plan-list', { workspaceId: workspace.id }, {})
    );
    const receipts = await app.request(
      ...operationRequest('vault.injection-receipt-list', { workspaceId: workspace.id }, {})
    );

    expect(grants.status, await grants.clone().text()).toBe(200);
    expect(plans.status, await plans.clone().text()).toBe(200);
    expect(receipts.status, await receipts.clone().text()).toBe(200);
    expect(ListWorkspaceVaultGrantsResponseSchema.parse(await grants.json())).toMatchObject({
      items: [
        {
          grantId: 'grant_00000000-0000-778f-b367-ab336a86b7a5',
          vaultReferenceId: 'vault_00000000-0000-7d14-9747-33948cb59d1e',
        },
      ],
      workspaceId: workspace.id,
    });
    expect(ListWorkspaceVaultInjectionPlansResponseSchema.parse(await plans.json())).toMatchObject({
      items: [
        { grantId: 'grant_00000000-0000-778f-b367-ab336a86b7a5', planId: 'plan_github_read_route' },
      ],
      workspaceId: workspace.id,
    });
    expect(
      ListWorkspaceVaultInjectionReceiptsResponseSchema.parse(await receipts.json())
    ).toMatchObject({
      items: [{ planId: 'plan_github_read_route', receiptId: 'receipt_github_read_route' }],
      workspaceId: workspace.id,
    });
    closeTestCoreDb(coreDb);
  });
});
