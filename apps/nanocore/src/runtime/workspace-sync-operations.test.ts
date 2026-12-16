import { PROTOCOL_VERSION } from '@openkit/protocol';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { remoteMcpInvocation } from '../test-support/remote-mcp-invocation.js';
// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SYNC_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoreClient } from '../../../../packages/core-client/src/index.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { createBetterAuth } from '../auth/better-auth.js';
import {
  consumeServerBootstrapToken,
  ensureServerBootstrapToken,
} from '../auth/bootstrap-token.js';
import { createBootReadinessSnapshot } from '../bootstrap/readiness.js';
import { commandRequestExpiresAt, commandRequestKey, FsStore } from '../lib/store.js';
import { createOperationInvocation } from '../operation-composition.js';
import { openCoreDb, openWorkspaceDb } from '../storage/db.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { nativeProductScope } from '../storage/workspace-file-records.js';
import { createApp } from '../test-support/app.js';
import { createDemoStore, DEMO_THREAD_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { readOwnerMembershipRows } from '../test-support/workspace-membership-location.js';
import { recordTestWorkspaceReviewMaterialization } from '../test-support/workspace-sync.js';
import {
  buildFilesystemWorkspaceChangeSet,
  createFilesystemSnapshotManifest,
  stageFilesystemWorkspaceChanges,
} from './filesystem-workspace-sync.js';
import { commandInputHash } from './idempotent-command.js';
import { listWorkspaceApplyPlans } from './workspace-apply-plans.js';
import {
  listWorkspaceApplyResults,
  recordWorkspaceApplyResult,
} from './workspace-apply-results.js';
import { recordFilesystemWorkspaceStagingRoot } from './workspace-filesystem-staging.js';
import { stageWorkspaceChangeSet } from './workspace-materializer.js';
import {
  listWorkspaceReconciliationRecords,
  recordWorkspaceReconciliationRecord,
} from './workspace-reconciliation-records.js';
import * as workspaceReviewApplication from './workspace-review-application.js';
import { decideWorkspaceSyncReview } from './workspace-review-application.js';
import {
  getWorkspaceSyncReview,
  listWorkerOutputManifests,
  recordWorkspaceSyncReview,
} from './workspace-sync-records.js';

const routes = [
  {
    id: 'sync.review-list',
    method: 'listWorkspaceSyncReviews',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/reviews',
  },
  {
    id: 'sync.review-read',
    method: 'getWorkspaceSyncReview',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/reviews/{reviewId}',
  },
  {
    id: 'sync.review-decide',
    method: 'submitWorkspaceSyncReviewDecision',
    verb: 'POST',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/reviews/{reviewId}/decision',
  },
  {
    id: 'sync.input-snapshot-list',
    method: 'listWorkspaceInputSnapshots',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/input-snapshots',
  },
  {
    id: 'sync.materialization-list',
    method: 'listWorkspaceMaterializationRecords',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/materialization-records',
  },
  {
    id: 'sync.backend-handle-list',
    method: 'listBackendWorkspaceHandles',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/backend-handles',
  },
  {
    id: 'sync.output-manifest-list',
    method: 'listWorkerOutputManifests',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/output-manifests',
  },
  {
    id: 'sync.change-set-list',
    method: 'listWorkspaceChangeSets',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/change-sets',
  },
  {
    id: 'sync.staged-review-list',
    method: 'listStagedWorkspaceReviews',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/staged-reviews',
  },
  {
    id: 'sync.apply-result-list',
    method: 'listWorkspaceApplyResults',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/apply-results',
  },
  {
    id: 'sync.apply-plan-list',
    method: 'listWorkspaceApplyPlans',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/apply-plans',
  },
  {
    id: 'sync.reconciliation-list',
    method: 'listWorkspaceReconciliationRecords',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/reconciliation-records',
  },
  {
    id: 'sync.recovery-decide',
    method: 'submitWorkspaceRecoveryDecision',
    verb: 'POST',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/reconciliation-records/{reconciliationRecordId}/decision',
  },
  {
    id: 'sync.quarantine-list',
    method: 'listWorkspaceQuarantineRecords',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/quarantine-records',
  },
  {
    id: 'sync.apply-result-read',
    method: 'getWorkspaceApplyResult',
    verb: 'GET',
    path: '/api/app/workspaces/{workspaceId}/workspace-sync/apply-results/{applyResultId}',
  },
] as const;

describe('Workspace synchronization operation cutover', () => {
  it.each(routes)('retires the authorized former $id binding', async ({ verb, path }) => {
    const f = await fixture();
    const url = path
      .replace('{workspaceId}', 'ws_00000000-0000-7000-8000-000000000001')
      .replace('{reviewId}', f.item.review.id)
      .replace('{applyResultId}', 'war_projection')
      .replace('{reconciliationRecordId}', 'wrr_projection');
    const response = await f.app.request(url, {
      method: verb,
      headers: { authorization: `Bearer ${f.issued.secret}` },
      ...(verb === 'POST'
        ? {
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${f.issued.secret}`,
            },
            body: JSON.stringify({
              requestId: 'retirement-proof',
              decision: path.includes('reconciliation') ? 'abandon' : 'rejected',
            }),
          }
        : {}),
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('404 Not Found');
  });
});

/** Complete retained review fixture; no authority is supplied by transport helpers. */
function workspaceSyncReviewRouteItem(): Parameters<typeof recordWorkspaceSyncReview>[1]['item'] {
  const patchText = 'diff --git a/docs/sync.md b/docs/sync.md\n';
  const patchDigest = `sha256:${createHash('sha256').update(patchText).digest('hex')}`;

  return {
    artifactId: 'ar_00000000-0000-7e94-81d0-07c899686379',
    changeSet: {
      artifactIds: ['ar_00000000-0000-7e94-81d0-07c899686379'],
      base: { commit: 'abc123', contentDigest: null },
      bundle: null,
      changedPaths: [{ binary: false, path: 'docs/sync.md', status: 'modified' }],
      createdAt: '2026-07-06T00:00:00.000Z',
      evidenceRefs: [{ kind: 'worker', ref: 'tu_00000000-0000-7134-8501-76dbee7ab54a' }],
      head: { commit: 'def456', contentDigest: null },
      id: 'wcs_route_1',
      inputSnapshotId: 'wis_route_1',
      materializationRecordId: 'wmr_route_1',
      patch: {
        bytes: Buffer.byteLength(patchText, 'utf8'),
        digest: patchDigest,
        ref: 'artifact://route-patch',
      },
      redaction: { notes: [], status: 'redacted' },
      resourceId: 'repo_default',
      strategy: 'git',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
    patchPayload: {
      bytes: Buffer.byteLength(patchText, 'utf8'),
      digest: patchDigest,
      mediaType: 'text/x-diff',
      text: patchText,
    },
    review: {
      actionCenterRowId: 'workspace-review:swr_route_1',
      changeSetId: 'wcs_route_1',
      createdAt: '2026-07-06T00:00:00.000Z',
      diffSummary: { additions: 1, deletions: 0, filesChanged: 1 },
      id: 'swr_route_1',
      riskSummary: '1 changed path staged for route import coverage.',
      staging: {
        branch: null,
        ref: 'staging://workspace/wcs_route_1',
        strategy: 'git_worktree',
      },
      status: 'pending',
      updatedAt: '2026-07-06T00:00:00.000Z',
      validation: [],
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) close();
});

const browserCredentials = {
  email: 'sync-admin@example.com',
  name: 'Sync administrator',
  password: 'test-password-123456',
};

/** Creates explicit current membership, persisted review and recovery rows, and bearer authority. */
async function fixture(
  options: {
    readonly?: boolean;
    accepting?: boolean;
    administrator?: boolean;
    sessionAuth?: boolean;
  } = {}
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-projections-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  if (options.sessionAuth) {
    const bootstrap = ensureServerBootstrapToken(coreDb);
    if (!bootstrap) throw new Error('Fixture must issue initial bootstrap.');
    const consumed = await consumeServerBootstrapToken(coreDb, {
      token: bootstrap.token,
      ownerUserId: allocateEntityId('usr'),
      displayName: browserCredentials.name,
      email: browserCredentials.email,
      password: browserCredentials.password,
      tokenExpiresAt: '2099-01-01T00:00:00.000Z',
    });
    if (consumed.status !== 'consumed') throw new Error('Fixture bootstrap must complete.');
    expect(revokeOpenKitAccessTokenRecord(coreDb, consumed.tokenId)?.status).toBe('revoked');
  }
  ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
  if (options.administrator)
    coreDb.sqlite
      .prepare(
        "INSERT INTO users (id, kind, display_name, email, email_verified, created_at, updated_at, last_seen_at) SELECT 'usr_00000000-0000-7ed5-9b62-226e0a66887f', kind, display_name, 'foreign@local.openkit.invalid', email_verified, created_at, updated_at, last_seen_at FROM users WHERE id = 'usr_00000000-0000-7000-8000-000000000001'"
      )
      .run();
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: options.administrator
      ? 'usr_00000000-0000-7ed5-9b62-226e0a66887f'
      : 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const db = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(db);
  const item = workspaceSyncReviewRouteItem();
  recordTestWorkspaceReviewMaterialization(db, item);
  recordWorkspaceSyncReview(db, { item });
  recordWorkspaceApplyResult(db, {
    requestId: 'seed-apply-result',
    result: {
      id: 'war_projection',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: item.review.id,
      changeSetId: item.changeSet.id,
      status: 'applied',
      appliedPaths: [],
      skippedPaths: [],
      conflictRecords: [],
      verification: [],
      commitIds: [],
      appliedAt: item.review.createdAt,
    },
  });
  recordWorkspaceReconciliationRecord(db, {
    id: 'wrr_projection',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    triggerReason: 'manual',
    affectedRecordIds: [item.changeSet.materializationRecordId],
    backendHandleSummary: {},
    backendReachability: {
      status: 'unavailable',
      checkedAt: item.review.createdAt,
      detail: 'Unavailable',
    },
    collectedOutputManifestIds: [],
    evidenceBundleIds: [],
    stateBefore: 'requires-human',
    stateAfter: 'requires-human',
    quarantineRefs: [],
    requiredHumanDecision: 'inspect_recovery',
    retentionDecision: 'retain-backend',
    startedAt: item.review.createdAt,
    finishedAt: null,
  });
  const issued = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    scope: options.readonly
      ? 'workspace-readonly'
      : options.administrator
        ? 'server-admin'
        : 'workspace',
    workspaceIds: options.administrator ? [] : ['ws_00000000-0000-7000-8000-000000000001'],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const app = createApp({
    coreDb,
    store,
    dataRoot,
    mode: 'server',
    ...(options.sessionAuth
      ? {
          openKitConfig: { server: { publicBaseUrl: 'http://localhost:3000' } },
          auth: createBetterAuth(coreDb, {
            mode: 'server',
            env: {
              BETTER_AUTH_SECRET: 'b8-test-auth-secret-at-least-32-characters',
              BETTER_AUTH_URL: 'http://localhost:3000',
            },
          }),
        }
      : {}),
    ...(options.accepting === false
      ? {
          getBootReadiness: () => ({
            ...createBootReadinessSnapshot(),
            acceptingProductWork: false,
          }),
        }
      : {}),
  });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${issued.secret}` };
  const client = createCoreClient({
    baseUrl: 'http://127.0.0.1',
    headers,
    fetch: (input, init) => app.fetch(new Request(input, init)),
  });
  const http = (
    id: string,
    input: Record<string, unknown>,
    credentials: Record<string, string> = { authorization: headers.authorization }
  ) => {
    const { requestId, ...body } = input;
    return app.request(`/api/app/operations/${id}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...credentials,
        ...(requestId ? { 'x-openkit-request-id': String(requestId) } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  const mcp = async (id: string, input: Record<string, unknown>) => {
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: remoteMcpInvocation(id, input),
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    return {
      isError: body.result.isError ?? false,
      value: JSON.parse(body.result.content[0].text),
    };
  };
  const observed = () => ({
    review: getWorkspaceSyncReview(db, 'ws_00000000-0000-7000-8000-000000000001', item.review.id),
    recovery: listWorkspaceReconciliationRecords(db, 'ws_00000000-0000-7000-8000-000000000001'),
    plans: listWorkspaceApplyPlans(db, 'ws_00000000-0000-7000-8000-000000000001'),
    results: listWorkspaceApplyResults(db, 'ws_00000000-0000-7000-8000-000000000001'),
    receipts: store.listCommandRequests(),
  });
  cleanups.push(() => {
    db.sqlite.close();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return { app, coreDb, db, store, item, http, mcp, client, observed, issued };
}

/** All complete selectors share the existing closed input schemas. */
function inputs() {
  return Object.fromEntries(
    Object.entries(SYNC_OPERATION_DEFINITIONS).map(([id, definition]) => [
      id,
      {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ...('reviewId' in definition.inputSchema.shape ? { reviewId: 'swr_route_1' } : {}),
        ...('applyResultId' in definition.inputSchema.shape
          ? { applyResultId: 'war_projection' }
          : {}),
        ...('reconciliationRecordId' in definition.inputSchema.shape
          ? { reconciliationRecordId: 'wrr_projection' }
          : {}),
        ...(definition.mutating
          ? {
              requestId: `req-${id}`,
              decision: id === 'sync.review-decide' ? 'rejected' : 'abandon',
            }
          : {}),
      },
    ])
  );
}

/** Creates a real foreign-owned filesystem review with staged bytes and exact no-write observations. */
async function foreignFilesystemFixture() {
  const f = await fixture({ administrator: true, sessionAuth: true });
  const targetRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-admin-target-'));
  const workerRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-admin-worker-'));
  const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-admin-staging-'));
  cleanups.push(() => {
    for (const root of [targetRoot, workerRoot, stagingRoot])
      rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(targetRoot, 'review.txt'), 'before\n');
  writeFileSync(join(workerRoot, 'review.txt'), 'after\n');
  const common = {
    createdAt: f.item.review.createdAt,
    resourceId: 'fs_admin',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  };
  const before = await createFilesystemSnapshotManifest({ ...common, rootPath: targetRoot });
  const after = await createFilesystemSnapshotManifest({ ...common, rootPath: workerRoot });
  const changeSet = await buildFilesystemWorkspaceChangeSet({
    beforeRootPath: targetRoot,
    afterRootPath: workerRoot,
    before,
    after,
    changeSetId: 'wcs_admin',
    createdAt: common.createdAt,
    inputSnapshotId: 'wis_admin',
    materializationRecordId: 'wmr_admin',
  });
  await stageFilesystemWorkspaceChanges({ changeSet, sourceRoot: workerRoot, stagingRoot });
  const item = {
    ...f.item,
    artifactId: 'ar_00000000-0000-7259-b0c0-4b07125ffdae',
    changeSet,
    patchPayload: null,
    review: {
      ...f.item.review,
      id: 'swr_admin',
      actionCenterRowId: 'workspace-review:swr_admin',
      changeSetId: changeSet.id,
      staging: {
        branch: null,
        ref: 'filesystem-staging://swr_admin',
        strategy: 'filesystem_staging' as const,
      },
    },
  };
  recordTestWorkspaceReviewMaterialization(f.db, item);
  recordWorkspaceSyncReview(f.db, { item });
  recordFilesystemWorkspaceStagingRoot(f.db, {
    before,
    changeSetId: changeSet.id,
    createdAt: common.createdAt,
    reviewId: item.review.id,
    stagingRootPath: stagingRoot,
    targetRootPath: targetRoot,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  const observedFilesystem = () => ({
    targetBytes: readFileSync(join(targetRoot, 'review.txt')),
    review: getWorkspaceSyncReview(f.db, 'ws_00000000-0000-7000-8000-000000000001', item.review.id),
    plans: listWorkspaceApplyPlans(f.db, 'ws_00000000-0000-7000-8000-000000000001').filter(
      (plan) => plan.reviewId === item.review.id
    ),
    results: listWorkspaceApplyResults(f.db, 'ws_00000000-0000-7000-8000-000000000001').filter(
      (result) => result.reviewId === item.review.id
    ),
    receipts: f.store.listCommandRequests(),
  });
  return { ...f, filesystemItem: item, stagingRoot, targetRoot, observedFilesystem };
}

/** Signs in through the real Web authentication route and returns the authenticated user's cookie. */
async function webSession(f: ReturnType<typeof fixture>) {
  const response = await f.app.request('http://localhost:3000/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
    body: JSON.stringify(browserCredentials),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  expect(cookie).toBeTruthy();
  const body = await response.json();
  const userId: string = body.user.id;
  const session = await f.app.request('http://localhost:3000/api/auth/get-session', {
    headers: { cookie: cookie! },
  });
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ user: { id: userId } });
  return { userId, credentials: { cookie: cookie!, origin: 'http://localhost:3000' } };
}

/** Verifies that authentication and application preserve the foreign owner and every membership row. */
function workspaceOwnership(f: ReturnType<typeof fixture>) {
  return {
    owner: f.coreDb.sqlite
      .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?')
      .get('ws_00000000-0000-7000-8000-000000000001'),
    members: readOwnerMembershipRows(f.coreDb, 'ws_00000000-0000-7000-8000-000000000001'),
  };
}

describe('Workspace synchronization native projections', () => {
  it.each(['acknowledged', 'receipt-refusal'] as const)(
    'preserves native recovery decisions and their separate receipt stage: %s',
    async (boundary) => {
      const f = await fixture();
      const workspaceId = f.db.workspaceId;
      const dataRoot = f.store.getDataRoot()!;
      const client = getControlStoreWorkerClient();
      const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
      const database = `workspace:${scope.path}`;
      // Join the actual writer before retained-format setup and persisted fault DDL.
      await client.close(database);
      const original = listWorkspaceReconciliationRecords(f.db, workspaceId)[0]!;
      const manifests = listWorkerOutputManifests(f.db, workspaceId);
      const matching = manifests.filter((manifest) =>
        original.affectedRecordIds.includes(manifest.materializationRecordId)
      );
      expect(matching.length).toBeGreaterThan(0);
      const extended = {
        ...original,
        futureAnnotation: { note: 'retained operator\nannotation' },
        backendReachability: {
          ...original.backendReachability,
          futureAnnotation: ['retained observation'],
        },
      };
      // Add only inert retained annotations to the record already created by the existing owner fixture.
      f.db.sqlite
        .prepare(`UPDATE workspace_reconciliation_records SET payload_json = ?
          WHERE workspace_id = ? AND reconciliation_record_id = ?`)
        .run(JSON.stringify(extended, null, 2), workspaceId, original.id);
      if (boundary === 'receipt-refusal') {
        // Mutation and the generic original receipt were separate commits before this owner move.
        f.db.sqlite.exec(`CREATE TRIGGER refuse_operator_receipt
          BEFORE INSERT ON idempotency_requests
          WHEN NEW.command_name = 'workspace_sync.recovery.decide'
          BEGIN SELECT RAISE(ABORT, 'operator receipt refused'); END`);
      }
      const before = structuredClone(f.observed());
      const ownership = workspaceOwnership(f);
      await client.open({
        database,
        path: scope.path,
        dataRoot,
        create: false,
        initialize: 'workspace',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      let queryOnlyReads = 0;
      const repositoryWorkspaceDb = (selectedWorkspaceId: string) => {
        const db = openWorkspaceDb(dataRoot, selectedWorkspaceId);
        db.sqlite.pragma('query_only = ON');
        expect(db.sqlite.pragma('query_only', { simple: true })).toBe(1);
        queryOnlyReads += 1;
        return db;
      };
      const invoke = createOperationInvocation({
        coreDb: f.coreDb,
        store: f.store,
        inflightCommands: new WeakMap(),
        repositoryWorkspaceDb,
      });
      const actor = {
        kind: 'token' as const,
        userId: f.issued.record.ownerUserId,
        tokenId: f.issued.record.tokenId,
        tokenScope: 'workspace' as const,
        tokenWorkspaceIds: [workspaceId],
      };
      const context = { kind: 'public' as const, actor };
      const input = {
        workspaceId,
        reconciliationRecordId: original.id,
        requestId: `native-operator-${boundary}`,
        decision: 'resume_collection' as const,
      };
      const pending = invoke('sync.recovery-decide', input, context);
      if (boundary === 'receipt-refusal') await expect(pending).rejects.toThrow();
      const response = boundary === 'acknowledged' ? await pending : undefined;
      expect(queryOnlyReads).toBeGreaterThan(0);
      const records = listWorkspaceReconciliationRecords(f.db, workspaceId);
      expect(records).toHaveLength(1);
      const decided = records[0]!;
      expect(decided).toMatchObject({
        id: original.id,
        affectedRecordIds: original.affectedRecordIds,
        backendHandleSummary: original.backendHandleSummary,
        collectedOutputManifestIds: matching.map((manifest) => manifest.id),
        evidenceBundleIds: original.evidenceBundleIds,
        quarantineRefs: original.quarantineRefs,
        requiredHumanDecision: null,
        retentionDecision: 'teardown-backend',
        startedAt: original.startedAt,
        stateBefore: 'requires-human',
        stateAfter: 'recovered',
        triggerReason: original.triggerReason,
        workspaceId,
      });
      expect(decided.finishedAt).not.toBeNull();
      expect(decided.backendReachability).toMatchObject({
        checkedAt: decided.finishedAt,
        status: 'unknown',
      });
      if (response) expect(response.reconciliationRecord).toEqual(decided);
      const rows = f.db.sqlite
        .prepare('SELECT * FROM workspace_reconciliation_records ORDER BY reconciliation_record_id')
        .all() as Array<{ payload_json: string }>;
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({
        ...extended,
        ...decided,
        backendReachability: { ...extended.backendReachability, ...decided.backendReachability },
      });
      const receipts = f.store
        .listCommandRequests(workspaceId)
        .filter((receipt) => receipt.command === 'workspace_sync.recovery.decide');
      expect(receipts).toHaveLength(boundary === 'acknowledged' ? 1 : 0);
      if (boundary === 'acknowledged')
        expect(receipts[0]).toMatchObject({
          command: 'workspace_sync.recovery.decide',
          requestId: input.requestId,
          scope: { workspaceId, reconciliationRecordId: original.id },
          response: { kind: 'workspace_sync_review', id: original.id },
        });
      const receiptRows = f.db.sqlite
        .prepare(`SELECT * FROM idempotency_requests
          WHERE command_name = 'workspace_sync.recovery.decide' ORDER BY request_key`)
        .all();
      expect(listWorkerOutputManifests(f.db, workspaceId)).toEqual(manifests);
      const after = f.observed();
      expect(after.review).toEqual(before.review);
      expect(after.plans).toEqual(before.plans);
      expect(after.results).toEqual(before.results);
      expect(workspaceOwnership(f)).toEqual(ownership);
      await client.close(database);
      const cold = openWorkspaceDb(dataRoot, workspaceId);
      const coldStore = new FsStore({ dataRoot });
      try {
        cold.sqlite.pragma('query_only = ON');
        expect(listWorkspaceReconciliationRecords(cold, workspaceId)).toEqual(records);
        expect(listWorkerOutputManifests(cold, workspaceId)).toEqual(manifests);
        if (boundary === 'acknowledged') {
          const replay = createOperationInvocation({
            coreDb: f.coreDb,
            store: coldStore,
            inflightCommands: new WeakMap(),
            repositoryWorkspaceDb,
          });
          expect(await replay('sync.recovery-decide', input, context)).toEqual(response);
        }
        expect(
          cold.sqlite
            .prepare(
              'SELECT * FROM workspace_reconciliation_records ORDER BY reconciliation_record_id'
            )
            .all()
        ).toEqual(rows);
        expect(
          cold.sqlite
            .prepare(`SELECT * FROM idempotency_requests
              WHERE command_name = 'workspace_sync.recovery.decide' ORDER BY request_key`)
            .all()
        ).toEqual(receiptRows);
        expect(
          coldStore
            .listCommandRequests(workspaceId)
            .filter((receipt) => receipt.command === 'workspace_sync.recovery.decide')
        ).toEqual(receipts);
      } finally {
        cold.sqlite.close();
      }
    }
  );

  it('resumes collection from a manifest published ahead of its queued native decision', async () => {
    const f = await fixture();
    const workspaceId = f.db.workspaceId;
    const dataRoot = f.store.getDataRoot()!;
    const writer = getControlStoreWorkerClient();
    const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
    const database = `workspace:${scope.path}`;
    const targetRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-current-target-'));
    const workerRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-current-worker-'));
    const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-sync-current-staging-'));
    cleanups.push(() => {
      for (const root of [targetRoot, workerRoot, stagingRoot])
        rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(targetRoot, 'current.txt'), 'before\n');
    writeFileSync(join(workerRoot, 'current.txt'), 'after\n');
    const common = {
      createdAt: f.item.review.createdAt,
      resourceId: 'current_manifest',
      workspaceId,
    };
    const beforeFiles = await createFilesystemSnapshotManifest({ ...common, rootPath: targetRoot });
    const afterFiles = await createFilesystemSnapshotManifest({ ...common, rootPath: workerRoot });
    const changeSet = await buildFilesystemWorkspaceChangeSet({
      beforeRootPath: targetRoot,
      afterRootPath: workerRoot,
      before: beforeFiles,
      after: afterFiles,
      changeSetId: 'wcs_queued_current',
      createdAt: common.createdAt,
      inputSnapshotId: 'wis_queued_current',
      materializationRecordId: 'wmr_queued_current',
    });
    await stageFilesystemWorkspaceChanges({ changeSet, sourceRoot: workerRoot, stagingRoot });
    const review = stageWorkspaceChangeSet(changeSet, {
      createdAt: common.createdAt,
      patchPayload: null,
      reviewId: 'swr_queued_current',
      stagingRef: 'filesystem-staging://swr_queued_current',
    });
    const turn = await f.store.createTurn(
      workspaceId,
      DEMO_THREAD_ID,
      'Retain one candidate for current-manifest recovery.',
      { kind: 'user', id: f.issued.record.ownerUserId },
      null
    );
    const artifactId = allocateEntityId('ar');
    const body = JSON.stringify({ changeSet, patchPayload: null, review });
    const artifact = await f.store.createArtifact({
      id: artifactId,
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
      kind: 'diff',
      title: 'Workspace changes ready for review',
      status: 'ready',
      summary: review.riskSummary,
      version: 1,
      content: { format: 'json', body },
      contentDigest: `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`,
      lastMutationRequestId: 'queued-current-artifact',
      origin: {
        kind: 'turn-output',
        requestId: 'queued-current-artifact',
        threadId: turn.threadId,
        turnId: turn.id,
      },
      createdAt: common.createdAt,
      updatedAt: common.createdAt,
    });
    const item = { artifactId: artifact.id, changeSet, patchPayload: null, review };
    // Shared trusted setup publishes only lineage. The manifest must come from the real StageReview.
    await writer.close(database);
    recordTestWorkspaceReviewMaterialization(f.db, item);
    const original = listWorkspaceReconciliationRecords(f.db, workspaceId)[0]!;
    recordWorkspaceReconciliationRecord(f.db, {
      ...original,
      affectedRecordIds: [...original.affectedRecordIds, changeSet.materializationRecordId],
    });
    const before = structuredClone(f.observed());
    const manifestsBefore = listWorkerOutputManifests(f.db, workspaceId);
    const ownership = workspaceOwnership(f);
    expect(
      manifestsBefore.some(
        (manifest) => manifest.materializationRecordId === changeSet.materializationRecordId
      )
    ).toBe(false);
    await writer.open({
      database,
      path: scope.path,
      dataRoot,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    const resume = await writer.pauseForDataRootBackup(database);
    const decide = writer.workspaceRecoveryDecision.bind(writer);
    const entered = Promise.withResolvers<void>();
    let publicationCompleted = false;
    const observation = vi
      .spyOn(writer, 'workspaceRecoveryDecision')
      .mockImplementation((requestedDatabase, input) => {
        if (
          requestedDatabase === database &&
          input.action === 'decide' &&
          input.reconciliationRecordId === original.id
        ) {
          // Both real requests enter the same held native FIFO, publication first, without an ACK double.
          const publication = writer
            .workspaceStageReview(database, {
              workspaceId,
              staging: {
                before: beforeFiles,
                changeSetId: changeSet.id,
                createdAt: common.createdAt,
                reviewId: review.id,
                stagingRootPath: stagingRoot,
                targetRootPath: targetRoot,
                workspaceId,
              },
              review: { item },
            })
            .then(() => {
              publicationCompleted = true;
            });
          const decision = decide(requestedDatabase, input);
          entered.resolve();
          return Promise.all([publication, decision]).then(([, result]) => result);
        }
        return decide(requestedDatabase, input);
      });
    let delivered = false;
    const response = f
      .http('sync.recovery-decide', {
        workspaceId,
        reconciliationRecordId: original.id,
        requestId: 'queued-current-manifest',
        decision: 'resume_collection',
      })
      .then((result) => {
        delivered = true;
        return result;
      });
    try {
      await entered.promise;
      expect(delivered).toBe(false);
      expect(publicationCompleted).toBe(false);
      expect(f.observed()).toEqual(before);
      expect(listWorkerOutputManifests(f.db, workspaceId)).toEqual(manifestsBefore);
      resume();
      const result = await response;
      expect(result.status).toBe(200);
      expect(publicationCompleted).toBe(true);
      const manifestsAfter = listWorkerOutputManifests(f.db, workspaceId);
      const added = manifestsAfter.filter(
        (manifest) => manifest.materializationRecordId === changeSet.materializationRecordId
      );
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        changedPaths: changeSet.changedPaths,
        inputSnapshotId: changeSet.inputSnapshotId,
        workspaceId,
      });
      expect(manifestsAfter).toHaveLength(manifestsBefore.length + 1);
      const decided = listWorkspaceReconciliationRecords(f.db, workspaceId)[0]!;
      // Storage SQLite Layers and Sync Recovery require current same-database evidence at decision time.
      expect([...decided.collectedOutputManifestIds].sort()).toEqual(
        [...manifestsBefore.map((manifest) => manifest.id), added[0]!.id].sort()
      );
      expect(decided).toMatchObject({
        id: original.id,
        affectedRecordIds: [...original.affectedRecordIds, changeSet.materializationRecordId],
        stateBefore: 'requires-human',
        stateAfter: 'recovered',
        requiredHumanDecision: null,
        retentionDecision: 'teardown-backend',
      });
      expect(await result.json()).toEqual({ reconciliationRecord: decided });
      const after = f.observed();
      expect(after.review).toEqual(before.review);
      expect(after.plans).toEqual(before.plans);
      expect(after.results).toEqual(before.results);
      expect(after.receipts).toHaveLength(before.receipts.length + 1);
      expect(
        after.receipts.filter((receipt) => receipt.command === 'workspace_sync.recovery.decide')
      ).toMatchObject([
        {
          requestId: 'queued-current-manifest',
          scope: { workspaceId, reconciliationRecordId: original.id },
          response: { kind: 'workspace_sync_review', id: original.id },
        },
      ]);
      expect(workspaceOwnership(f)).toEqual(ownership);
      expect(readFileSync(join(targetRoot, 'current.txt'), 'utf8')).toBe('before\n');
    } finally {
      resume();
      await Promise.allSettled([response]);
      observation.mockRestore();
    }
  });

  it.each(['sync.review-list', 'sync.review-decide', 'sync.recovery-decide'])(
    'propagates an unexpected admission exception for %s to the HTTP error handler',
    async (id) => {
      const f = await fixture();
      const fault = new Error('b8-admission-fault');
      const errorHandler = vi.fn((error: Error) => {
        expect(error).toBe(fault);
        return new Response('Admission error handler', { status: 500 });
      });
      f.app.onError(errorHandler);
      // Reads consult the lifecycle close, mutations the full gate; both must propagate.
      for (const gate of ['isWorkspaceMutationClosed', 'isWorkspaceLifecycleClosed'] as const) {
        vi.spyOn(getControlStoreWorkerClient(), gate).mockImplementation(() => {
          throw fault;
        });
      }
      const before = f.observed();
      const response = await f.http(id, inputs()[id]!);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Admission error handler');
      expect(errorHandler).toHaveBeenCalledExactlyOnceWith(fault, expect.anything());
      expect(f.observed()).toEqual(before);
    }
  );

  it.each(['bearer', 'session'] as const)(
    'allows a trusted native administrator %s to apply a foreign Workspace review without membership',
    async (kind) => {
      const f = await foreignFilesystemFixture();
      const item = f.filesystemItem;
      const targetRoot = f.targetRoot;
      const invoke = createOperationInvocation({
        coreDb: f.coreDb,
        store: f.store,
        inflightCommands: new WeakMap(),
        repositoryWorkspaceDb: (workspaceId) =>
          openWorkspaceDb(f.store.getDataRoot()!, workspaceId),
      });
      const actor =
        kind === 'bearer'
          ? {
              kind: 'token' as const,
              userId: 'usr_00000000-0000-7000-8000-000000000001',
              tokenId: f.issued.record.tokenId,
              tokenScope: 'server-admin' as const,
              tokenWorkspaceIds: [],
            }
          : {
              kind: 'session' as const,
              userId: 'usr_00000000-0000-7000-8000-000000000001',
              adminTokenId: f.issued.record.tokenId,
            };
      const result = await invoke(
        'sync.review-decide',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          reviewId: item.review.id,
          requestId: 'admin-apply',
          decision: 'accepted',
        },
        { kind: 'public', actor }
      );
      expect(result.review.status).toBe('accepted');
      expect(result.workspaceApplyResult).toMatchObject({ status: 'applied', commitIds: [] });
      expect(readFileSync(join(targetRoot, 'review.txt'), 'utf8')).toBe('after\n');
      expect(
        f.coreDb.sqlite
          .prepare('SELECT owner_user_id FROM workspace_registry WHERE workspace_id = ?')
          .get('ws_00000000-0000-7000-8000-000000000001')
      ).toMatchObject({ owner_user_id: 'usr_00000000-0000-7ed5-9b62-226e0a66887f' });
    }
  );

  it.each(['bearer', 'session'] as const)(
    'authenticates an administrator %s over HTTP and applies the foreign Workspace without manufacturing membership',
    async (kind) => {
      const f = await foreignFilesystemFixture();
      const session = kind === 'session' ? await webSession(f) : null;
      const userId = session?.userId ?? 'usr_00000000-0000-7000-8000-000000000001';
      const issued = session
        ? createOpenKitAccessTokenRecord(f.coreDb, {
            ownerUserId: userId,
            scope: 'server-admin',
            workspaceIds: [],
            expiresAt: '2099-01-01T00:00:00.000Z',
          })
        : f.issued;
      const credentials = session?.credentials ?? { authorization: `Bearer ${issued.secret}` };
      const ownership = workspaceOwnership(f);
      expect(ownership.owner).toEqual({
        owner_user_id: 'usr_00000000-0000-7ed5-9b62-226e0a66887f',
      });
      expect(ownership.members).toEqual([
        expect.objectContaining({ user_id: 'usr_00000000-0000-7ed5-9b62-226e0a66887f' }),
      ]);
      const owner = vi.spyOn(workspaceReviewApplication, 'decideWorkspaceSyncReview');
      const response = await f.http(
        'sync.review-decide',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          reviewId: f.filesystemItem.review.id,
          requestId: 'http-admin-apply',
          decision: 'accepted',
        },
        credentials
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        review: {
          id: f.filesystemItem.review.id,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          status: 'accepted',
        },
        workspaceApplyResult: {
          reviewId: f.filesystemItem.review.id,
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          status: 'applied',
          commitIds: [],
        },
      });
      expect(owner).toHaveBeenCalledOnce();
      expect(owner.mock.calls[0]?.[0]).toMatchObject({
        authorityActor: { kind: 'user', id: userId },
        requestActor:
          kind === 'bearer'
            ? { kind: 'token', userId, tokenId: issued.record.tokenId, tokenScope: 'server-admin' }
            : { kind: 'session', userId, adminTokenId: issued.record.tokenId },
      });
      const after = f.observedFilesystem();
      expect(after.targetBytes.toString()).toBe('after\n');
      expect(after.plans).toHaveLength(1);
      expect(after.results).toHaveLength(1);
      expect(after.receipts).toEqual([
        expect.objectContaining({
          command: 'workspace_sync.review.decide',
          requestId: 'http-admin-apply',
          scope: {
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            reviewId: f.filesystemItem.review.id,
          },
        }),
      ]);
      expect(workspaceOwnership(f)).toEqual(ownership);
    }
  );

  it.each([
    'non-member bearer',
    'session without its last administrator token',
    'revoked administrator bearer',
  ] as const)(
    'refuses a foreign Workspace apply over HTTP for a %s without changing protected state',
    async (condition) => {
      const f = await foreignFilesystemFixture();
      let credentials = { authorization: `Bearer ${f.issued.secret}` } as Record<string, string>;
      if (condition !== 'revoked administrator bearer') {
        const session = await webSession(f);
        const issued = createOpenKitAccessTokenRecord(f.coreDb, {
          ownerUserId: session.userId,
          scope: condition === 'non-member bearer' ? 'workspace' : 'server-admin',
          workspaceIds:
            condition === 'non-member bearer' ? ['ws_00000000-0000-7000-8000-000000000001'] : [],
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
        if (condition === 'non-member bearer') {
          credentials = { authorization: `Bearer ${issued.secret}` };
        } else {
          expect(
            f.coreDb.sqlite
              .prepare(
                "SELECT token_id FROM openkit_access_tokens WHERE owner_user_id = ? AND scope = 'server-admin' AND revoked_at IS NULL"
              )
              .all(session.userId)
          ).toHaveLength(1);
          revokeOpenKitAccessTokenRecord(f.coreDb, issued.record.tokenId);
          credentials = session.credentials;
          // The cookie remains authenticated after losing its independently derived administrator authority.
          const authenticated = await f.app.request('http://localhost:3000/api/auth/get-session', {
            headers: credentials,
          });
          expect(authenticated.status).toBe(200);
          expect(await authenticated.json()).toMatchObject({ user: { id: session.userId } });
        }
      } else {
        revokeOpenKitAccessTokenRecord(f.coreDb, f.issued.record.tokenId);
      }
      const before = f.observedFilesystem();
      expect(before.targetBytes.toString()).toBe('before\n');
      expect(before.review?.review.status).toBe('pending');
      expect(before.plans).toEqual([]);
      expect(before.results).toEqual([]);
      expect(before.receipts).toEqual([]);
      const ownership = workspaceOwnership(f);
      const owner = vi.spyOn(workspaceReviewApplication, 'decideWorkspaceSyncReview');
      const response = await f.http(
        'sync.review-decide',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          reviewId: f.filesystemItem.review.id,
          requestId: 'denied-http-admin-apply',
          decision: 'accepted',
        },
        credentials
      );
      const revoked = condition === 'revoked administrator bearer';
      expect(response.status).toBe(revoked ? 401 : 403);
      if (!revoked)
        expect(await response.json()).toMatchObject({ code: 'workspace_access_denied' });
      expect(owner).not.toHaveBeenCalled();
      expect(f.observedFilesystem()).toEqual(before);
      expect(workspaceOwnership(f)).toEqual(ownership);
    }
  );

  it.each(['bearer', 'session'] as const)(
    're-evaluates administrator %s authority at the filesystem effect after HTTP admission',
    async (kind) => {
      const f = await foreignFilesystemFixture();
      const session = kind === 'session' ? await webSession(f) : null;
      const issued = session
        ? createOpenKitAccessTokenRecord(f.coreDb, {
            ownerUserId: session.userId,
            scope: 'server-admin',
            workspaceIds: [],
            expiresAt: '2099-01-01T00:00:00.000Z',
          })
        : f.issued;
      const credentials = session?.credentials ?? { authorization: `Bearer ${issued.secret}` };
      const before = f.observedFilesystem();
      const ownership = workspaceOwnership(f);
      const client = getControlStoreWorkerClient();
      const enter = client.enterWorkspaceMutation.bind(client);
      const admission = vi
        .spyOn(client, 'enterWorkspaceMutation')
        .mockImplementation((dataRoot, workspaceId) => {
          const release = enter(dataRoot, workspaceId);
          expect(release).not.toBeNull();
          revokeOpenKitAccessTokenRecord(f.coreDb, issued.record.tokenId);
          return release;
        });
      const owner = vi.spyOn(workspaceReviewApplication, 'decideWorkspaceSyncReview');
      const response = await f.http(
        'sync.review-decide',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          reviewId: f.filesystemItem.review.id,
          requestId: 'effect-time-revocation',
          decision: 'accepted',
        },
        credentials
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'workspace_access_denied' });
      expect(admission).toHaveBeenCalledExactlyOnceWith(
        f.coreDb.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001',
        'ordinary'
      );
      expect(owner).toHaveBeenCalledOnce();
      expect(f.observedFilesystem()).toEqual(before);
      expect(workspaceOwnership(f)).toEqual(ownership);
    }
  );

  it('refuses a non-accepted review decision when its credential is revoked during the scoped SQL hold', async () => {
    const f = await fixture();
    const before = structuredClone(f.observed());
    const ownership = workspaceOwnership(f);
    expect(before.review?.review.status).toBe('pending');
    const writer = getControlStoreWorkerClient();
    const database = `workspace:${f.db.sqlite.name}`;
    const opened = writer.open.bind(writer);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const resume = () => released.resolve();
    const observation = vi.spyOn(writer, 'open').mockImplementation(async (...args) => {
      // Finish the real Workspace open/ACK, then hold before the owner's current-authority recheck.
      await opened(...args);
      const [command] = args;
      if (
        command.database === database &&
        command.path === f.db.sqlite.name &&
        command.initialize === 'workspace'
      ) {
        entered.resolve();
        await released.promise;
      }
    });
    let delivered = false;
    const response = f
      .http('sync.review-decide', {
        ...inputs()['sync.review-decide']!,
        requestId: 'post-hold-review-revocation',
      })
      .then((result) => {
        delivered = true;
        return result;
      });
    try {
      // The non-accepted decision must reach its real native-open boundary after admission.
      await Promise.race([
        entered.promise,
        response.then(() => {
          throw new Error('Review decision settled before its native-open hold.');
        }),
      ]);
      expect(delivered).toBe(false);
      expect(f.observed()).toEqual(before);
      revokeOpenKitAccessTokenRecord(f.coreDb, f.issued.record.tokenId);
      resume();
      const refused = await response;
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
      expect(f.observed()).toEqual(before);
      expect(workspaceOwnership(f)).toEqual(ownership);
    } finally {
      resume();
      await Promise.allSettled([response]);
      observation.mockRestore();
    }
  });

  it('refuses a recovery decision when its credential is revoked during the scoped SQL hold', async () => {
    const f = await fixture();
    const before = structuredClone(f.observed());
    const ownership = workspaceOwnership(f);
    expect(before.recovery).toMatchObject([{ id: 'wrr_projection', stateAfter: 'requires-human' }]);
    const writer = getControlStoreWorkerClient();
    const database = `workspace:${f.db.sqlite.name}`;
    const opened = writer.open.bind(writer);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const resume = () => released.resolve();
    const observation = vi.spyOn(writer, 'open').mockImplementation(async (...args) => {
      // The real Workspace open and ACK finish; only this caller's completion stays pending.
      await opened(...args);
      const [command] = args;
      if (
        command.database === database &&
        command.path === f.db.sqlite.name &&
        command.initialize === 'workspace'
      ) {
        entered.resolve();
        await released.promise;
      }
    });
    let delivered = false;
    const response = f
      .http('sync.recovery-decide', {
        ...inputs()['sync.recovery-decide']!,
        requestId: 'post-hold-recovery-revocation',
      })
      .then((result) => {
        delivered = true;
        return result;
      });
    try {
      // Observe the command's real queued hold after initial admission; no ACK is fabricated.
      await entered.promise;
      expect(delivered).toBe(false);
      expect(f.observed()).toEqual(before);
      revokeOpenKitAccessTokenRecord(f.coreDb, f.issued.record.tokenId);
      resume();
      const refused = await response;
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'workspace_access_denied' });
      expect(f.observed()).toEqual(before);
      expect(workspaceOwnership(f)).toEqual(ownership);
    } finally {
      resume();
      await Promise.allSettled([response]);
      observation.mockRestore();
    }
  });

  it('reaches all fifteen owner outcomes through HTTP, Core Client, CLI and remote MCP with exact replay', async () => {
    const f = await fixture();
    const { operationCatalog } = await import(
      new URL('../../../../skills/openkit-operations.mjs', import.meta.url).href
    );
    const ownedResponses: Record<string, unknown> = {
      'sync.review-list': { items: [f.item] },
      'sync.review-read': f.item,
      'sync.review-decide': {
        review: { id: f.item.review.id, status: 'rejected' },
        workspaceApplyResult: null,
      },
      'sync.input-snapshot-list': { items: [{ id: f.item.changeSet.inputSnapshotId }] },
      'sync.materialization-list': { items: [{ id: f.item.changeSet.materializationRecordId }] },
      'sync.backend-handle-list': {
        items: [{ id: `bwh_${f.item.changeSet.materializationRecordId}` }],
      },
      'sync.output-manifest-list': { items: [{ id: `wom_${f.item.changeSet.id}` }] },
      'sync.change-set-list': { items: [f.item.changeSet] },
      'sync.staged-review-list': { items: [{ id: f.item.review.id, status: 'rejected' }] },
      'sync.apply-result-list': { items: [{ id: 'war_projection', status: 'applied' }] },
      'sync.apply-plan-list': { items: [] },
      'sync.reconciliation-list': {
        items: [{ id: 'wrr_projection', stateAfter: 'requires-human' }],
      },
      'sync.recovery-decide': {
        reconciliationRecord: { id: 'wrr_projection', stateAfter: 'unrecoverable' },
      },
      'sync.quarantine-list': { items: [] },
      'sync.apply-result-read': { id: 'war_projection', status: 'applied' },
    };
    for (const [id, input] of Object.entries(inputs())) {
      const response = await f.http(id, input);
      expect(response.status, id).toBe(200);
      const expected = await response.json();
      expect(expected, id).toMatchObject(ownedResponses[id]);
      const after = f.observed();
      const method = f.client.operations[id as keyof typeof SYNC_OPERATION_DEFINITIONS] as (
        input: unknown
      ) => Promise<unknown>;
      expect(await method(input), id).toEqual(expected);
      const entry = operationCatalog.find((entry: { id: string }) => entry.id === id);
      expect(entry).toBeDefined();
      expect(() => entry.inputSchema.parse({ ...input, unknownField: true })).toThrow();
      expect(await entry.handler({ client: f.client }, entry.inputSchema.parse(input)), id).toEqual(
        expected
      );
      expect(await f.mcp(id, input), id).toEqual({ isError: false, value: expected });
      expect(f.observed(), id).toEqual(after);
    }
    expect(f.observed().review?.review.status).toBe('rejected');
    expect(f.observed().recovery[0]?.stateAfter).toBe('unrecoverable');
    expect(
      f.observed().receipts.filter((row) => row.command.startsWith('workspace_sync.'))
    ).toHaveLength(2);
  });

  it('replays a retained pre-cutover receipt with the exact original decision body', async () => {
    const f = await fixture();
    const input = {
      requestId: 'retained-decision',
      decision: 'rejected' as const,
      message: 'Keep captured intent.',
    };
    const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
    const decided = await decideWorkspaceSyncReview({
      authorityActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      coreDb: f.coreDb,
      decidedAt: f.item.review.createdAt,
      decision: input.decision,
      requestId: input.requestId,
      reviewId: f.item.review.id,
      store: f.store,
      workspaceDb: f.db,
      workspaceId,
    });
    // Preserve an actual pre-cutover receipt fixture, not a new native receipt.
    // Its business decision is genuine; stop the writer before historical SQL installation.
    await shutdownControlStoreWorkerClient();
    const scope = { workspaceId, reviewId: f.item.review.id },
      createdAt = new Date().toISOString();
    f.db.sqlite
      .prepare(`INSERT INTO idempotency_requests
      (schema_version,request_key,command_name,request_id,scope_json,input_hash,response_kind,response_id,response_json,created_at,expires_at)
      VALUES (1,?,'workspace_sync.review.decide',?,?,?,'workspace_sync_review',?,NULL,?,?)`)
      .run(
        commandRequestKey('workspace_sync.review.decide', input.requestId, scope),
        input.requestId,
        JSON.stringify(scope),
        commandInputHash(input),
        decided.review.id,
        createdAt,
        commandRequestExpiresAt(createdAt)
      );
    const before = f.observed();
    const response = await f.http('sync.review-decide', {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.item.review.id,
      ...input,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      review: { id: f.item.review.id, status: 'rejected' },
    });
    expect(f.observed()).toEqual(before);
    const conflict = await f.http('sync.review-decide', {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.item.review.id,
      ...input,
      message: 'Different captured intent.',
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
    expect(f.observed()).toEqual(before);
  });

  it.each(['sync.review-decide', 'sync.recovery-decide'])(
    'refuses changed-input replay for %s through HTTP and MCP without changing owner rows or receipts',
    async (id) => {
      const f = await fixture();
      const input = { ...inputs()[id]!, message: 'Captured decision intent.' };
      const first = await f.http(id, input);
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject(
        id === 'sync.review-decide'
          ? { review: { id: f.item.review.id, status: 'rejected' } }
          : { reconciliationRecord: { id: 'wrr_projection', stateAfter: 'unrecoverable' } }
      );
      const before = f.observed();
      const conflictingInput = { ...input, message: 'Changed decision intent.' };
      const conflict = await f.http(id, conflictingInput);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ code: 'idempotency_key_conflict' });
      expect(f.observed()).toEqual(before);
      expect(await f.mcp(id, conflictingInput)).toMatchObject({
        isError: true,
        value: { code: 'idempotency_key_conflict' },
      });
      expect(f.observed()).toEqual(before);
    }
  );

  it.each(
    ['sync.review-decide', 'sync.recovery-decide'].flatMap((id) =>
      ['readonly', 'closed readiness', 'missing child', 'deletion fence', 'revoked'].map(
        (condition) => ({ id, condition })
      )
    )
  )('denies $condition before $id changes its row or receipt', async ({ id, condition }) => {
    const f = await fixture({
      readonly: condition === 'readonly',
      accepting: condition !== 'closed readiness',
    });
    const input = inputs()[id]!;
    if (condition === 'missing child') {
      if (id === 'sync.review-decide') input.reviewId = 'missing';
      else input.reconciliationRecordId = 'missing';
    }
    if (condition === 'deletion fence')
      await getControlStoreWorkerClient().closeWorkspaceMutations(
        f.coreDb.dataRoot,
        'ws_00000000-0000-7000-8000-000000000001'
      );
    if (condition === 'revoked') {
      revokeOpenKitAccessTokenRecord(f.coreDb, f.issued.record.tokenId);
      const before = f.observed();
      expect((await f.http(id, input)).status).toBe(401);
      const revokedMcp = await f.app.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.issued.secret}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: remoteMcpInvocation(id, input),
        }),
      });
      expect(revokedMcp.status).toBe(401);
      expect(revokedMcp.headers.get('www-authenticate')).toBe('Bearer');
      expect(f.observed()).toEqual(before);
      return;
    }
    const before = f.observed();
    const response = await f.http(id, input);
    const code =
      condition === 'closed readiness'
        ? 'product_work_unavailable'
        : condition === 'deletion fence'
          ? 'workspace_frozen'
          : 'workspace_access_denied';
    const refusal = {
      code,
      ...(condition === 'deletion fence'
        ? {
            details: {
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
              retryable: true,
            },
          }
        : {}),
    };
    expect(response.status).toBe(
      condition === 'closed readiness' ? 503 : condition === 'deletion fence' ? 409 : 403
    );
    expect(await response.json()).toMatchObject(refusal);
    expect(await f.mcp(id, input)).toMatchObject({ isError: true, value: refusal });
    expect(f.observed()).toEqual(before);
  });
});

it.each([
  ['sync.review-decide', 'HTTP'],
  ['sync.review-decide', 'MCP'],
  ['sync.recovery-decide', 'HTTP'],
  ['sync.recovery-decide', 'MCP'],
] as const)(
  'preserves classified native terminal %s refusal through %s without changes',
  async (id, projection) => {
    const f = await fixture();
    const selectors =
      id === 'sync.review-decide'
        ? { reviewId: f.item.review.id }
        : { reconciliationRecordId: 'wrr_projection' };
    const first = await f.http(id, {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ...selectors,
      decision: id === 'sync.review-decide' ? 'rejected' : 'abandon',
      requestId: crypto.randomUUID(),
    });
    expect(first.status).toBe(200);
    const before = structuredClone(f.observed());
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ...selectors,
      decision: id === 'sync.review-decide' ? 'accepted' : 'abandon',
      requestId: crypto.randomUUID(),
    };
    const result = projection === 'HTTP' ? await f.http(id, input) : await f.mcp(id, input);
    expect(f.observed()).toEqual(before);
    const code =
      id === 'sync.review-decide'
        ? 'workspace_sync_review_failed'
        : 'workspace_recovery_decision_failed';
    const message =
      id === 'sync.review-decide'
        ? `Workspace synchronization review is already resolved: ${f.item.review.id}`
        : 'Workspace reconciliation record is already terminal: wrr_projection';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else {
      expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
    }
  }
);

it.each([
  ['sync.review-decide', 'HTTP'],
  ['sync.review-decide', 'MCP'],
  ['sync.recovery-decide', 'HTTP'],
  ['sync.recovery-decide', 'MCP'],
] as const)(
  'preserves classified native unavailable %s refusal through %s without changes',
  async (id, projection) => {
    const f = await fixture();
    if (id === 'sync.recovery-decide')
      f.db.sqlite
        .prepare('DELETE FROM worker_output_manifests WHERE workspace_id = ?')
        .run('ws_00000000-0000-7000-8000-000000000001');
    const before = structuredClone(f.observed());
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: crypto.randomUUID(),
      ...(id === 'sync.review-decide'
        ? { reviewId: f.item.review.id, decision: 'accepted' }
        : { reconciliationRecordId: 'wrr_projection', decision: 'resume_collection' }),
    };
    const result = projection === 'HTTP' ? await f.http(id, input) : await f.mcp(id, input);
    expect(f.observed()).toEqual(before);
    const code =
      id === 'sync.review-decide'
        ? 'workspace_sync_review_failed'
        : 'workspace_recovery_decision_failed';
    const message =
      id === 'sync.review-decide'
        ? 'Git review application is unavailable; publish through the selected vendor MCP.'
        : 'Workspace recovery collection has no durable output manifest: wrr_projection';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else {
      expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
    }
  }
);

it.each(['HTTP', 'MCP'] as const)(
  'preserves classified native retained review integrity refusal through %s without changes',
  async (projection) => {
    const f = await fixture();
    const patchPayload = { ...f.item.patchPayload!, text: 'tampered retained patch' };
    f.db.sqlite
      .prepare(
        'UPDATE staged_workspace_reviews SET patch_payload_json = ? WHERE workspace_id = ? AND review_id = ?'
      )
      .run(
        JSON.stringify(patchPayload),
        'ws_00000000-0000-7000-8000-000000000001',
        f.item.review.id
      );
    const observed = () => ({
      reviews: f.db.sqlite
        .prepare('SELECT * FROM staged_workspace_reviews ORDER BY review_id')
        .all(),
      recovery: listWorkspaceReconciliationRecords(f.db, 'ws_00000000-0000-7000-8000-000000000001'),
      plans: listWorkspaceApplyPlans(f.db, 'ws_00000000-0000-7000-8000-000000000001'),
      results: listWorkspaceApplyResults(f.db, 'ws_00000000-0000-7000-8000-000000000001'),
      receipts: f.store.listCommandRequests(),
    });
    const before = structuredClone(observed());
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.item.review.id,
      decision: 'rejected',
      requestId: crypto.randomUUID(),
    };
    const result =
      projection === 'HTTP'
        ? await f.http('sync.review-decide', input)
        : await f.mcp('sync.review-decide', input);
    expect(observed()).toEqual(before);
    const code = 'workspace_sync_review_failed';
    const message = 'The record could not be processed.';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else {
      expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
    }
  }
);

it.each(['HTTP', 'MCP'] as const)(
  'preserves classified native filesystem identity refusal through %s and its existing preparation plan',
  async (projection) => {
    const f = await foreignFilesystemFixture();
    const heldRoot = `${f.targetRoot}.held`;
    renameSync(f.targetRoot, heldRoot);
    cleanups.push(() => rmSync(heldRoot, { recursive: true, force: true }));
    mkdirSync(f.targetRoot);
    writeFileSync(join(f.targetRoot, 'review.txt'), 'before\n');
    const { plans: beforePlans, ...before } = f.observedFilesystem();
    expect(beforePlans).toEqual([]);
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.filesystemItem.review.id,
      decision: 'accepted',
      requestId: crypto.randomUUID(),
    };
    const result =
      projection === 'HTTP'
        ? await f.http('sync.review-decide', input)
        : await f.mcp('sync.review-decide', input);
    const { plans, ...after } = f.observedFilesystem();
    expect(after).toEqual(before);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.filesystemItem.review.id,
    });
    const code = 'workspace_sync_review_failed';
    const message = 'Filesystem workspace root identity changed after review staging.';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else {
      expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
    }
  }
);

it.each(['HTTP', 'MCP'] as const)(
  'keeps an unknown native Sync failure unclassified through %s without changes',
  async (projection) => {
    const f = await fixture();
    const sentinel = new Error('private native Sync sentinel');
    const owner = vi
      .spyOn(workspaceReviewApplication, 'decideWorkspaceSyncReview')
      .mockRejectedValue(sentinel);
    const errors: Error[] = [];
    f.app.onError((error, c) => {
      errors.push(error);
      return c.text('Internal Server Error', 500);
    });
    const before = structuredClone(f.observed());
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.item.review.id,
      decision: 'rejected',
      requestId: crypto.randomUUID(),
    };
    const result =
      projection === 'HTTP'
        ? await f.http('sync.review-decide', input)
        : await f.mcp('sync.review-decide', input);
    expect(f.observed()).toEqual(before);
    expect(owner).toHaveBeenCalledTimes(1);
    if (result instanceof Response) {
      expect(errors).toEqual([sentinel]);
      expect(result.status).toBe(500);
      expect(await result.text()).toBe('Internal Server Error');
    } else {
      expect(errors).toEqual([]);
      expect(result).toEqual({
        isError: true,
        value: {
          code: 'operation_failed',
          message: 'Operation failed. Inspect the owner outcome before retrying.',
        },
      });
    }
  }
);

it.each([
  ['staging payload', 'HTTP'],
  ['staging payload', 'MCP'],
  ['apply plan', 'HTTP'],
  ['apply plan', 'MCP'],
] as const)(
  'preserves classified native %s refusal through %s without changes',
  async (subject, projection) => {
    const f = await foreignFilesystemFixture();
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.filesystemItem.review.id,
      decision: 'accepted',
      requestId: crypto.randomUUID(),
    };
    if (subject === 'staging payload') {
      f.db.sqlite
        .prepare(
          'UPDATE workspace_filesystem_staging_roots SET before_manifest_json = ? WHERE workspace_id = ? AND review_id = ?'
        )
        .run('{}', 'ws_00000000-0000-7000-8000-000000000001', input.reviewId);
    } else {
      const heldRoot = `${f.targetRoot}.held`;
      renameSync(f.targetRoot, heldRoot);
      cleanups.push(() => rmSync(heldRoot, { recursive: true, force: true }));
      mkdirSync(f.targetRoot);
      writeFileSync(join(f.targetRoot, 'review.txt'), 'before\n');
      expect((await f.http('sync.review-decide', input)).status).toBe(404);
      const plan = f.observedFilesystem().plans[0]!;
      expect(plan.plannedWrites).not.toEqual([]);
      f.db.sqlite
        .prepare(
          'UPDATE workspace_apply_plans SET payload_json = ? WHERE workspace_id = ? AND apply_plan_id = ?'
        )
        .run(
          JSON.stringify({ ...plan, plannedWrites: [] }),
          'ws_00000000-0000-7000-8000-000000000001',
          plan.id
        );
      input.requestId = crypto.randomUUID();
    }
    const observed = () => ({
      ...f.observedFilesystem(),
      staging: f.db.sqlite
        .prepare('SELECT * FROM workspace_filesystem_staging_roots ORDER BY review_id')
        .all(),
    });
    const before = observed();
    const result =
      projection === 'HTTP'
        ? await f.http('sync.review-decide', input)
        : await f.mcp('sync.review-decide', input);
    expect(observed()).toEqual(before);
    const code = 'workspace_sync_review_failed';
    const message =
      subject === 'staging payload'
        ? 'The record could not be processed.'
        : `Workspace apply plan replay conflict: wap_${input.reviewId}`;
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
  }
);

it.each([
  ['symlink', 'HTTP'],
  ['symlink', 'MCP'],
  ['file', 'HTTP'],
  ['file', 'MCP'],
] as const)(
  'preserves the live rollback-root %s guard reason through %s without effects',
  async (kind, projection) => {
    const f = await foreignFilesystemFixture();
    const rollbackName =
      '.openkit-workspace-rollback-' +
      createHash('sha256')
        .update('ws_00000000-0000-7000-8000-000000000001\0swr_admin')
        .digest('hex');
    const rollbackRoot = join(f.stagingRoot, rollbackName);
    const outside = join(f.targetRoot, 'outside.txt');
    writeFileSync(outside, 'private external bytes');
    if (kind === 'symlink') symlinkSync(f.targetRoot, rollbackRoot);
    else writeFileSync(rollbackRoot, 'not a directory');
    const before = f.observedFilesystem();
    expect(before.review?.review.status).toBe('pending');
    expect(before.receipts).toEqual([]);
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reviewId: f.filesystemItem.review.id,
      decision: 'accepted',
      requestId: crypto.randomUUID(),
    };
    const result =
      projection === 'HTTP'
        ? await f.http('sync.review-decide', input)
        : await f.mcp('sync.review-decide', input);
    const after = f.observedFilesystem();
    expect(after.review).toEqual(before.review);
    expect(after.review?.review.status).toBe('pending');
    expect(after.receipts).toEqual([]);
    expect(after.results).toEqual(before.results);
    expect(after.targetBytes).toEqual(before.targetBytes);
    expect(readFileSync(outside, 'utf8')).toBe('private external bytes');
    const code = 'workspace_sync_review_failed';
    const message = 'Unsafe filesystem rollback root.';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
  }
);

it.each(['HTTP', 'MCP'] as const)(
  'redacts malformed current manifest decoding through %s without changes',
  async (projection) => {
    const f = await fixture();
    const workspaceId = f.db.workspaceId;
    const writer = getControlStoreWorkerClient();
    const database = `workspace:${f.db.sqlite.name}`;
    await writer.close(database);
    const manifest = listWorkerOutputManifests(f.db, workspaceId)[0]!;
    // Deliberate corruption follows valid owner setup and the real writer close; this is no publication path.
    f.db.sqlite
      .prepare(`UPDATE worker_output_manifests SET payload_json = ?
      WHERE workspace_id = ? AND worker_output_manifest_id = ?`)
      .run('{private manifest decoder sentinel', workspaceId, manifest.id);
    const observed = () => ({
      ...f.observed(),
      manifests: f.db.sqlite
        .prepare('SELECT * FROM worker_output_manifests ORDER BY worker_output_manifest_id')
        .all(),
      ownership: workspaceOwnership(f),
    });
    const before = structuredClone(observed());
    const decision = vi.spyOn(writer, 'workspaceRecoveryDecision');
    const input = {
      workspaceId,
      reconciliationRecordId: 'wrr_projection',
      decision: 'resume_collection',
      requestId: 'malformed-current-manifest',
    };
    const result =
      projection === 'HTTP'
        ? await f.http('sync.recovery-decide', input)
        : await f.mcp('sync.recovery-decide', input);
    expect(observed()).toEqual(before);
    expect(decision).toHaveBeenCalledTimes(1);
    expect(decision).toHaveBeenCalledWith(
      database,
      expect.objectContaining({
        action: 'decide',
        reconciliationRecordId: 'wrr_projection',
      })
    );
    const code = 'workspace_recovery_decision_failed';
    const message = 'The record could not be processed.';
    if (result instanceof Response) {
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ protocolVersion: PROTOCOL_VERSION, code, message });
    } else {
      expect(result).toEqual({ isError: true, value: { code, message, status: 404 } });
    }
  }
);

it.each(['stage_verified', 'quarantine'] as const)(
  'refuses unsupported %s through HTTP and MCP without owner, handle, or receipt changes',
  async (decision) => {
    const f = await fixture();
    const before = structuredClone(f.observed());
    const handlesBefore = f.db.sqlite.prepare('SELECT * FROM backend_workspace_handles').all();
    const evidenceBefore = f.db.sqlite.prepare('SELECT * FROM evidence_bundles').all();
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      reconciliationRecordId: 'wrr_projection',
      decision,
      requestId: crypto.randomUUID(),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await f.http('sync.recovery-decide', input);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'workspace_recovery_decision_failed',
        message: expect.stringMatching(/resume_collection.*abandon/),
      });
      expect(await f.mcp('sync.recovery-decide', input)).toMatchObject({
        isError: true,
        value: {
          code: 'workspace_recovery_decision_failed',
          status: 409,
          message: expect.stringMatching(/resume_collection.*abandon/),
        },
      });
      expect(f.observed()).toEqual(before);
      expect(f.db.sqlite.prepare('SELECT * FROM backend_workspace_handles').all()).toEqual(
        handlesBefore
      );
      expect(f.db.sqlite.prepare('SELECT * FROM evidence_bundles').all()).toEqual(evidenceBefore);
    }
  }
);
