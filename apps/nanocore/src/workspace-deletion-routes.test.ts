import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import { allocateEntityId, canonicalJsonText } from '@openkit/protocol';
import * as durableBytes from '@openkit/storage';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import {
  ApiCallError,
  parseWorkspaceSharingError,
} from '../../../packages/core-client/src/index.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import type { AuthVariables } from './auth/middleware.js';
import { disableCanonicalUser } from './auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from './config/knowledge-base.js';
import { SimulatedTurnExecutor } from './lib/simulator.js';
import { FsStore, quickChatWorkspaceIdForUser } from './lib/store.js';
import { registerOperationJsonRoutes } from './operation-json-routes.js';
import { closeRetrievalServices } from './retrieval-service.js';
import {
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './runtime/execution-attempt-records.js';
import {
  NANO_HOST_HEARTBEAT_BUDGET_MS,
  nanoHostStartupDeadline,
} from './runtime/nanohost-attempt-clocks.js';
import { openNanoHostHarnessHandle } from './runtime/nanohost-harness.js';
import {
  dispatchNanoHostHarnessOperation,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  settleNanoHostHarnessOperation,
} from './runtime/nanohost-harness-records.js';
import { createDefaultWorkerMcpGateway } from './runtime/worker-mcp-gateway.js';
import {
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  listWorkerStorageBindings,
  releaseWorkerStorageAttachment,
  reserveWorkerStorageAttachment,
} from './runtime/worker-storage-binding-records.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { FileStorageAdmission } from './storage/artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import {
  openCoreDb,
  openWorkspaceDb,
  readWorkspaceLifecycle,
  serverStoragePath,
} from './storage/db.js';
import { workspaceDbPath } from './storage/fs-layout.js';
import { retrieveWorkspaceKnowledge } from './storage/index-rebuild.js';
import { applyMigrations, applyScopedMigrations } from './storage/migrate.js';
import { WORKSPACE_BACKUP_POLICY } from './storage/workspace-backup.js';
import {
  WORKSPACE_BACKUP_MANIFEST_FILE,
  withVerifiedWorkspaceBackupBundle,
} from './storage/workspace-backup-bundle.js';
import { archiveWorkspace } from './storage/workspace-lifecycle.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from './test-support/agent-environment.js';
import { createAppWithLocalIdentity as createApp } from './test-support/app.js';
import { testEntityId } from './test-support/entity-ids.js';
import { serializeKnowledgePageFixture } from './test-support/knowledge-page.js';
import { ensureLocalUser } from './test-support/local-user.js';
import {
  joinTestHarnessRun,
  testNanoHostParticipantOwner,
} from './test-support/nanohost-harness.js';
import { submitTestNanoHostWorkerLease } from './test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from './test-support/native-environment.js';
import { operationRequest } from './test-support/operation-request.js';
import { createTestHarnessOnReadySandbox } from './test-support/sandbox-volume-fixture.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import {
  admitPlacementTestMember,
  readAllOwnerMembershipRows,
  readOwnerInvitationRows,
  readOwnerMembershipRow,
  readOwnerMembershipRows,
  runPlacementMembershipSql,
} from './test-support/workspace-membership-location.js';
import {
  admittedWorkerStoragePurgeDecisions,
  createWorkerEnvironmentOperations,
} from './worker-environments/worker-environment-operations.js';
import * as deletionEvidence from './workspace-deletion-evidence.js';
import {
  existingWorkspaceDeletionClosureRoot,
  verifyWorkspaceDeletionClosure,
  WORKSPACE_DELETION_LEGAL_HOLD_OWNERS,
} from './workspace-deletion-evidence.js';
import {
  createWorkspaceDeletionRequest,
  readWorkspaceDeletionRequest,
  workspaceDeletionStagingRelativePath,
  writeWorkspaceDeletionRequest,
} from './workspace-deletion-request.js';
import { ensureUserQuickChatWorkspace } from './workspace-membership.js';
import {
  beginWorkspaceDeletion,
  completeWorkspaceDeletion,
  listActiveWorkspaceIdsForActor,
  resolveWorkspaceMembershipRelation,
} from './workspace-sharing.js';

it.each(['workspace', 'server-admin'] as const)(
  'refuses personal home deletion before effects for a %s credential',
  async (scope) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-personal-deletion-'));
    const coreDb = openCoreDb(dataRoot);
    const gateway = createDefaultWorkerMcpGateway(coreDb);
    const close = vi.spyOn(gateway, 'closeWorkspace');
    try {
      applyMigrations(coreDb);
      const userId = ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      await ensureUserQuickChatWorkspace({ coreDb, store, userId });
      const workspaceId = quickChatWorkspaceIdForUser(userId);
      const token = createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId: userId,
        scope,
        workspaceIds: scope === 'workspace' ? [workspaceId] : [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const app = createApp({
        coreDb,
        dataRoot,
        mode: 'server',
        store,
        workerMcpGateway: gateway,
        nanoHostStorage: await openAdmittedTestNanoHost(coreDb),
      });
      const headers = {
        authorization: `Bearer ${token.secret}`,
        'content-type': 'application/json',
      };
      const readable = await app.request(
        ...operationRequest('workspace.read', { workspaceId }, { headers })
      );
      expect(readable.status).toBe(200);
      // Preserve full retained authority and files, not only the directory's existence.
      const authority = () => [
        coreDb.sqlite
          .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
          .get(workspaceId),
        readOwnerMembershipRows(coreDb, workspaceId),
      ];
      const homeRoot = join(dataRoot, 'workspaces', workspaceId);
      const homeBytes = () =>
        readdirSync(homeRoot, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && !entry.name.endsWith('-shm'))
          .map((entry) => join(entry.parentPath, entry.name))
          .sort()
          .map((path) => [path, readFileSync(path)]);
      const beforeAuthority = authority();
      const beforeBytes = homeBytes();
      const requestId = randomUUID();
      const response = await app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId },
          {
            headers,
            method: 'POST',
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${workspaceId}:1`,
              expectedRegistryRevision: 1,
              requestId,
            }),
          }
        )
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'workspace_lifecycle_conflict',
        message: expect.stringContaining('workspace.archive'),
      });
      const chained = await app.request(
        ...operationRequest('workspace.archive', { workspaceId, deleteAfter: true }, { headers })
      );
      expect(chained.status, await chained.clone().text()).toBe(409);
      const error = await chained.json();
      expect(error).toMatchObject({
        code: 'workspace_deletion_blocked',
        details: { holdRecordIds: [] },
      });
      expect(
        parseWorkspaceSharingError(new ApiCallError(chained.status, error.message, error))
      ).not.toBeNull();
      expect(close).not.toHaveBeenCalled();
      expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspaceId)).toBe(
        false
      );
      expect(authority()).toEqual(beforeAuthority);
      expect(homeBytes()).toEqual(beforeBytes);
      expect(
        existsSync(
          join(dataRoot, 'server', 'exports', 'workspace-deletions', workspaceId, requestId)
        )
      ).toBe(false);
      expect(existsSync(join(dataRoot, 'server', 'exports', 'workspaces', workspaceId))).toBe(
        false
      );
    } finally {
      close.mockRestore();
      await gateway.close();
      await shutdownControlStoreWorkerClient();
      coreDb.sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
);

it.each(['workspace', 'server-admin'] as const)(
  'rechecks a %s credential at the W8 commit after sealing the cut',
  async (scope) => {
    const f = await nativeDeletionRouteFixture();
    const original = durableBytes.copyVerifiedFile;
    const copy = vi.spyOn(durableBytes, 'copyVerifiedFile');
    try {
      const archived = await archiveDeletionFixture(f);
      const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
      const before = readFileSync(selected);
      const token = createOpenKitAccessTokenRecord(f.coreDb, {
        ownerUserId: f.actorId,
        scope,
        workspaceIds: scope === 'workspace' ? [f.workspace.id] : [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const app = createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        mode: 'server',
        releaseIdentity: deletionRouteReleaseIdentity(),
        store: f.store,
        turnExecutor: new SimulatedTurnExecutor({ coreDb: f.coreDb }),
      });
      let revoked = false;
      copy.mockImplementation(async (input) => {
        const result = await original(input);
        if (input.sourcePath === selected && !input.destinationPath && !revoked) {
          revokeOpenKitAccessTokenRecord(f.coreDb, token.tokenId);
          revoked = true;
        }
        return result;
      });
      const response = await invokeDeletionWithToken(f, app, token.secret, archived.revision);
      expect(revoked, await response.clone().text()).toBe(true);
      expect(response.status, await response.clone().text()).toBe(403);
      expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
      expect(readFileSync(selected)).toEqual(before);
      expect(deletionReceipts(f)).toEqual([]);
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
      ).toBe(true);
      expect(
        readdirSync(join(f.dataRoot, 'server/backups/workspaces', f.workspace.id))
      ).toHaveLength(1);
      expect(
        readdirSync(join(f.dataRoot, 'server/exports/workspace-closures', f.workspace.id))
      ).toHaveLength(1);
    } finally {
      copy.mockRestore();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { force: true, recursive: true });
    }
  }
);

it('replays only the exact W8 owner request after restart without ordinary membership authority', async () => {
  const f = await nativeDeletionRouteFixture();
  const remove = vi
    .spyOn(durableBytes, 'removeIdentifiedCanonicalEntry')
    .mockRejectedValue(new Error('Stop after the durable W8 commit.'));
  try {
    const archived = await archiveDeletionFixture(f);
    const token = createOpenKitAccessTokenRecord(f.coreDb, {
      ownerUserId: f.actorId,
      scope: 'workspace',
      workspaceIds: [f.workspace.id],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const servingApp = () =>
      createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        mode: 'server',
        releaseIdentity: deletionRouteReleaseIdentity(),
        store: new FsStore({ dataRoot: f.dataRoot }),
        turnExecutor: new SimulatedTurnExecutor({ coreDb: f.coreDb }),
      });
    const interrupted = await invokeDeletionWithToken(
      f,
      servingApp(),
      token.secret,
      archived.revision
    );
    expect(interrupted.status, await interrupted.clone().text()).toBe(200);
    const { deletion } = await interrupted.json();
    expect(deletion).toMatchObject({ phase: 'deleted', requestId: f.requestId });
    const receipt = deletionReceipts(f);
    expect(receipt).toHaveLength(1);
    const terminal = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id);
    expect(terminal).toMatchObject({ state: 'deleted', revision: archived.revision + 1 });
    expect(resolveWorkspaceMembershipRelation(f.coreDb, f.workspace.id, f.actorId)).toBeNull();
    const source = join(f.dataRoot, 'workspaces', f.workspace.id);
    const sourceBytes = stagedDeletionBytes(source);
    const backup = join(
      f.dataRoot,
      'server/backups/workspaces',
      f.workspace.id,
      deletion.recoveryBackupId
    );
    const backupBytes = stagedDeletionBytes(backup);
    await verifyW8Backup(f, backup, deletionBackupDigest(receipt));
    await shutdownControlStoreWorkerClient();
    await reopenAdmittedTestNanoHost(f.coreDb);
    const restarted = servingApp();
    const refused = await invokeDeletionWithToken(
      f,
      restarted,
      token.secret,
      archived.revision + 1
    );
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'idempotency_key_conflict' });
    expect(deletionReceipts(f)).toEqual(receipt);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(terminal);
    expect(stagedDeletionBytes(source)).toEqual(sourceBytes);
    expect(stagedDeletionBytes(backup)).toEqual(backupBytes);
    remove.mockRestore();
    const replay = await invokeDeletionWithToken(f, restarted, token.secret, archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual({ deletion: { ...deletion, phase: 'cleaned' } });
    expect(deletionReceipts(f)).toEqual(receipt);
    expect(stagedDeletionBytes(backup)).toEqual(backupBytes);
    expect(existsSync(source)).toBe(false);
    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
    ).toBe(true);
  } finally {
    remove.mockRestore();
    await closeRetrievalServices();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { force: true, recursive: true });
  }
});

it('keeps every durable legal-hold schema in the deletion-owner inventory', () => {
  const repositoryRoot = join(import.meta.dirname, '..', '..', '..');
  const schemaRoots = [
    join(repositoryRoot, 'apps', 'nanocore', 'src', 'storage', 'schema'),
    join(repositoryRoot, 'packages', 'app-api-schemas', 'src'),
  ];
  const carriers = schemaRoots
    .flatMap((root) =>
      (readdirSync(root, { recursive: true }) as string[])
        .filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'))
        .filter((path) => readFileSync(join(root, path), 'utf8').includes("'legal-hold'"))
        .map((path) => relative(repositoryRoot, join(root, path)))
    )
    .sort();

  expect(carriers).toEqual([
    'apps/nanocore/src/storage/schema/evidence-bundles.ts',
    'packages/app-api-schemas/src/evidence-bundles.ts',
    'packages/app-api-schemas/src/workspace-sync.ts',
  ]);
  expect(WORKSPACE_DELETION_LEGAL_HOLD_OWNERS).toEqual([
    'evidence-bundle',
    'workspace-quarantine-record',
  ]);
});

it.each(WORKSPACE_DELETION_LEGAL_HOLD_OWNERS)(
  'blocks deletion before effects for a legal hold owned by %s',
  async (owner) => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-hold-'));
    const coreDb = openCoreDb(dataRoot);
    try {
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Legal hold fixture');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        applyScopedMigrations(workspaceDb);
        const timestamp = new Date().toISOString();
        if (owner === 'evidence-bundle') {
          workspaceDb.sqlite
            .prepare(
              `INSERT INTO evidence_bundles (
                evidence_bundle_id, workspace_id, thread_id, goal_id, turn_id,
                launch_id, backend_type, source_kind, summary,
                raw_evidence_refs_json, redacted_evidence_refs_json, content_digests_json,
                retention_class, sensitivity_class, import_status, required_features_json, created_at
              ) VALUES (
                'ev_hold', ?, NULL, NULL, NULL, NULL, NULL, 'test', 'Legal hold',
                '[]', '[]', '[]', 'legal-hold', 'product-safe', 'verified', '[]', ?
              )`
            )
            .run(workspace.id, timestamp);
        } else {
          workspaceDb.sqlite
            .prepare(
              `INSERT INTO workspace_quarantine_records (
                quarantine_record_id, workspace_id, failure_kind, resolution,
                payload_json, created_at, updated_at, resolved_at
              ) VALUES ('quarantine_hold', ?, 'schema_failure', 'pending', ?, ?, ?, NULL)`
            )
            .run(
              workspace.id,
              JSON.stringify({
                id: 'quarantine_hold',
                workspaceId: workspace.id,
                lifecycleRecordIds: [],
                failureKind: 'schema_failure',
                storageRef: 'evidence/quarantine/quarantine_hold.json',
                retentionClass: 'legal-hold',
                requiredHumanDecision: 'Release legal hold.',
                resolution: 'pending',
                createdAt: timestamp,
                updatedAt: timestamp,
                resolvedAt: null,
              }),
              timestamp,
              timestamp
            );
        }
      } finally {
        workspaceDb.sqlite.close();
      }
      const app = createApp({
        nanoHostStorage: await openAdmittedTestNanoHost(coreDb),
        releaseIdentity: { releaseTag: null, sourceCommit: '1'.repeat(40) },
        coreDb,
        dataRoot,
        mode: 'local',
        store,
        turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      });
      const requestId =
        owner === 'evidence-bundle'
          ? '00000000-0000-4000-8000-000000000013'
          : '00000000-0000-4000-8000-000000000014';
      const deleteFrom = (revision: number) =>
        app.request(
          ...operationRequest(
            'workspace.delete',
            { workspaceId: workspace.id },
            {
              body: JSON.stringify({
                confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
                expectedRegistryRevision: revision,
                requestId,
              }),
            }
          )
        );
      const direct = await deleteFrom(1);
      expect(direct.status).toBe(409);
      expect(await direct.json()).toMatchObject({
        code: 'workspace_lifecycle_conflict',
        message: expect.stringContaining('workspace.archive'),
      });
      const archive = await app.request(
        ...operationRequest('workspace.archive', { workspaceId: workspace.id })
      );
      expect(archive.status, await archive.clone().text()).toBe(200);
      expect(await archive.json()).toMatchObject({ state: 'archived' });
      const before = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
      const response = await deleteFrom(before.revision);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'workspace_deletion_blocked',
        details: {
          holdRecordIds: [owner === 'evidence-bundle' ? 'ev_hold' : 'quarantine_hold'],
        },
      });
      expect(
        existsSync(
          join(dataRoot, 'server', 'exports', 'workspace-deletions', workspace.id, requestId)
        )
      ).toBe(false);
      expect(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)).toEqual(before);
    } finally {
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { force: true, recursive: true });
    }
  }
);

it('refuses direct Active deletion without disturbing an occupied Worker run', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-route-'));
  const coreDb = openCoreDb(dataRoot);
  const workerMcpGateway = createDefaultWorkerMcpGateway(coreDb);
  const closeWorkspaceMcpSessions = vi.spyOn(workerMcpGateway, 'closeWorkspace');

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Deletion fixture');
    const app = createApp({
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      workerMcpGateway,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const thread = await store.createThread(
      workspace.id,
      'Deletion quiescence blocker',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001' }
    );
    const timestamp = new Date().toISOString();
    const sessionId = testEntityId('launch', 'session_workspace_deletion_blocker');
    const target = await recordTestNativeRuntimeTarget(coreDb);
    const writer = (await openAdmittedTestNanoHost(coreDb)).value.owner;
    const sandboxRuntimeId = testEntityId('sbxi', 'deletion-busy');
    const harnessInstanceId = 'harness-deletion-busy';
    await createTestHarnessOnReadySandbox(coreDb, writer, {
      sandboxRuntimeId,
      harnessInstanceId,
      runtimeTargetId: target.targetId,
      adapterId: 'codex',
      adapterVersion: 'test',
      timestamp,
      originPhysicalEpoch: target.physicalEpoch!,
      sandboxBindingRef: 'deletion-busy',
      sandboxIntegrationBindingRef: 'integration-deletion-busy',
      harnessBindingRef: 'harness-binding-deletion-busy',
      harnessCompatibilityKey: 'a'.repeat(64),
      sandboxCompatibilityKey: 'b'.repeat(64),
      imageDigest: `sha256:${'f'.repeat(64)}`,
    });
    const handle = {
      harnessInstanceId,
      harnessHandleId: 'handle-deletion-busy',
      bindingCompatibilityKey: 'c'.repeat(64),
      effectiveSetupGeneration: 1,
      workspaceId: workspace.id,
      threadId: thread.id,
      launchId: sessionId,
      timestamp,
    };
    await openNanoHostHarnessHandle(writer, handle);
    const turnId = testEntityId('tu', 'deletion-busy');
    const attemptId = testEntityId('attempt', 'deletion-busy');
    mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
      joinTestHarnessRun(sqlite, {
        ...handle,
        sandboxRuntimeId,
        turnId,
        attemptId,
        originalLaunchRef: 'deletion-busy-launch',
        harnessSequence: 1,
      });
      testNanoHostParticipantOwner.settleParticipantRun(sqlite, {
        incarnationId: sandboxRuntimeId,
        harnessId: harnessInstanceId,
        handleId: handle.harnessHandleId,
        sequence: 1,
        timestamp,
        originalKey: 'deletion-busy-start',
        result: { operation: 'turn.start', turnId, attemptId },
      });
    });

    const requestId = '00000000-0000-4000-8000-000000000010';
    const confirmation = `permanently-delete-workspace:${workspace.id}:1`;
    const input = { confirmation, expectedRegistryRevision: 1, requestId };
    const remove = (value: typeof input = input) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify(value),
            headers: { 'content-type': 'application/json' },
            method: 'POST',
          }
        )
      );
    const requestRoot = join(
      dataRoot,
      'server',
      'exports',
      'workspace-deletions',
      workspace.id,
      requestId
    );
    const beforeRegistry = coreDb.sqlite
      .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
      .get(workspace.id);
    const beforeReceipts = coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all();
    const beforeAudits = coreDb.sqlite.prepare('SELECT * FROM audit_events').all();
    const sourceRoot = join(dataRoot, 'workspaces', workspace.id);
    const sourceInode = lstatSync(sourceRoot).ino;
    const response = await remove();
    expect(response.status).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    expect(JSON.stringify(refusal)).not.toContain(dataRoot);
    expect(closeWorkspaceMcpSessions).not.toHaveBeenCalled();
    expect(existsSync(requestRoot)).toBe(false);
    expect(
      coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual(beforeRegistry);
    expect(coreDb.sqlite.prepare('SELECT * FROM idempotency_requests').all()).toEqual(
      beforeReceipts
    );
    expect(coreDb.sqlite.prepare('SELECT * FROM audit_events').all()).toEqual(beforeAudits);
    expect(lstatSync(sourceRoot).ino).toBe(sourceInode);
    expect(store.getThread(workspace.id, thread.id)).toEqual(thread);

    expect(
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'SELECT participant_state, occupied_turn_id, occupied_attempt_id FROM harness_residency WHERE launch_id=? AND run_occurrence_id=?'
          )
          .get(sessionId, attemptId)
      )
    ).toEqual({
      participant_state: 'claimed',
      occupied_turn_id: turnId,
      occupied_attempt_id: attemptId,
    });
  } finally {
    await workerMcpGateway.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

/** Checks direct B1 refusal and then the W4 or W5 guard on the same retained work. */
async function expectDeletionDrainRefusal(input: {
  app: ReturnType<typeof createApp>;
  coreDb: ReturnType<typeof openCoreDb>;
  workspaceId: string;
  requestId: string;
  guard: 'W4' | 'W5';
}) {
  const { app, coreDb, workspaceId, requestId, guard } = input;
  const before = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)!;
  const remove = (revision: number) =>
    app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId },
        {
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
            expectedRegistryRevision: revision,
            requestId,
          }),
        }
      )
    );
  const direct = await remove(before.revision);
  expect(direct.status, await direct.clone().text()).toBe(409);
  expect(await direct.json()).toMatchObject({
    code: 'workspace_lifecycle_conflict',
    message: expect.stringContaining('workspace.archive'),
  });
  const archive = await app.request(
    ...operationRequest('workspace.archive', { workspaceId, deleteAfter: true })
  );
  const observed = readWorkspaceLifecycle(coreDb.sqlite, workspaceId)!;
  if (guard === 'W4') {
    expect(archive.status, await archive.clone().text()).toBe(409);
    const refusal = await archive.json();
    expect(refusal).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('retry workspace.archive'),
      details: { children: expect.arrayContaining([expect.stringMatching(/^(sandbox|agent):/)]) },
    });
    expect(JSON.stringify(refusal)).not.toContain(coreDb.dataRoot);
    expect(observed).toEqual(before);
  } else {
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archiving' });
    expect(observed).toMatchObject({ state: 'archiving', revision: before.revision + 1 });
    const refused = await remove(observed.revision);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.unarchive'),
    });
  }
  expect(
    coreDb.sqlite
      .prepare('SELECT request_id FROM idempotency_requests WHERE request_id = ?')
      .all(requestId)
  ).toEqual([]);
  for (const area of [
    ['server', 'backups', 'workspaces'],
    ['server', 'exports', 'workspace-closures'],
  ])
    expect(existsSync(join(coreDb.dataRoot, ...area, workspaceId))).toBe(false);
}

it.each([
  ['scheduler recovery evidence', '00000000-0000-4000-8000-000000000027'],
  ['physical worker cleanup', '00000000-0000-4000-8000-000000000028'],
  ['approved apply plan', '00000000-0000-4000-8000-000000000029'],
  ['idle ready native binding', '00000000-0000-4000-8000-000000000037'],
] as const)('refuses deletion while %s remains nonterminal', async (blocker, requestId) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-quiescence-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace(`${blocker} fixture`);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const timestamp = new Date().toISOString();
    let retainedPackage: { path: string; bytes: Buffer } | null = null;
    if (blocker === 'scheduler recovery evidence') {
      const recovery = insertDeletionQuiescenceLease(coreDb, {
        recoveryState: 'needs-evidence',
        status: 'closing',
        suffix: 'deletion_recovery',
        workspaceId: workspace.id,
      });
      retainDeletionQuiescenceBackend(coreDb, {
        ...recovery,
        physicalCleanedAt: timestamp,
        state: 'cleaned',
        suffix: 'deletion_recovery',
      });
    } else if (blocker === 'physical worker cleanup') {
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `INSERT INTO worker_backend_sessions (
             attempt_id, workspace_id, thread_id, turn_id, launch_id,
             package_snapshot_id, backend_kind, deployment_id, backend_session_id,
             runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             staging_directory_ref, workspace_handoff_state, state,
             physical_cleaned_at, created_at, updated_at
           ) VALUES (
             'attempt_00000000-0000-7000-8000-000000000971', ?, 'th_00000000-0000-7000-8000-000000000971',
             'tu_00000000-0000-7578-82f0-b9b0663a3388', 'launch_00000000-0000-7000-8000-000000000971',
             'package_deletion_backend', 'test', 'deployment_deletion_backend',
             'backend_deletion_backend', 'target_deletion_backend', ?,
             '{"imageRef":"openkit/test:deletion"}', 'sandbox_deletion_backend',
             'server/runtime/deletion-backend',
             'complete', 'physical-cleaned', ?, ?, ?
           )`
          )
          .run(workspace.id, 'a'.repeat(64), timestamp, timestamp, timestamp)
      );
    } else if (blocker === 'idle ready native binding') {
      const suffix = 'deletion_idle_native';
      const thread = await store.createThread(workspace.id, 'Idle native resident');
      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      let environmentPackage: Awaited<ReturnType<typeof recordTestAgentEnvironmentPackage>>;
      try {
        applyScopedMigrations(workspaceDb);
        environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
          coreDb,
          suffix,
          threadId: thread.id,
          triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
          workspaceInputIds: [],
        });
      } finally {
        workspaceDb.sqlite.close();
      }
      const target = await recordTestNativeRuntimeTarget(coreDb);
      const sandboxRuntimeId = testEntityId('sbxi', 'deletion-idle');
      await createTestHarnessOnReadySandbox(coreDb, nanoHostStorage.value.owner, {
        maxActiveTurns: 1,
        adapterId: 'codex',
        adapterVersion: 'test',
        harnessBindingRef: 'harness-binding-deletion-idle',
        harnessCompatibilityKey: 'b'.repeat(64),
        harnessInstanceId: 'harness-deletion-idle',
        imageDigest: `sha256:${'f'.repeat(64)}`,
        originPhysicalEpoch: target.physicalEpoch!,
        sandboxBindingRef: 'sandbox-binding-deletion-idle',
        sandboxCompatibilityKey: 'c'.repeat(64),
        sandboxIntegrationBindingRef: 'integration-binding-deletion-idle',
        sandboxRuntimeId,
        runtimeTargetId: target.targetId,
        timestamp,
      });
      const binding = {
        bindingCompatibilityKey: 'd'.repeat(64),
        launchId: environmentPackage.scope.launchId,
        harnessHandleId: 'binding-deletion-idle',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-deletion-idle',
        threadId: thread.id,
        workspaceId: workspace.id,
      };
      await openNanoHostHarnessHandle(nanoHostStorage.value.owner, { ...binding, timestamp });
      const { harnessInstanceId, ...sessionOpen } = binding;
      mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
        joinTestHarnessRun(sqlite, {
          ...binding,
          sandboxRuntimeId,
          timestamp,
          harnessSequence: 1,
          originalLaunchRef: 'deletion-idle-launch',
          turnId: environmentPackage.scope.turnId,
          attemptId: testEntityId('attempt', 'deletion-idle'),
        });
        const owner = { sqlite };
        const queued = {
          body: { ...sessionOpen, adapterId: 'codex', resume: null },
          harnessInstanceId,
          operation: 'session.open' as const,
          timestamp,
        };
        queueNanoHostHarnessOperation(
          coreDb,
          { ...queued, prepared: prepareNanoHostHarnessOperation(coreDb, queued, owner) },
          owner,
          testNanoHostParticipantOwner
        );
        const command = dispatchNanoHostHarnessOperation(
          coreDb,
          { sandboxIntegrationBindingRef: 'integration-binding-deletion-idle' },
          { owner, participantOwner: testNanoHostParticipantOwner }
        )!;
        expect(command).not.toBeNull();
        settleNanoHostHarnessOperation(
          coreDb,
          {
            sandboxIntegrationBindingRef: 'integration-binding-deletion-idle',
            timestamp,
            result: {
              schemaVersion: 2,
              harnessInstanceId: command.harnessInstanceId,
              operationId: command.operationId,
              sequence: command.sequence,
              disposition: 'succeeded',
              body: {
                state: 'open',
                maxActiveTurns: 1,
                nativeHandleState: 'ready',
                nativeHandleDigest: 'a'.repeat(64),
              },
            },
          },
          owner,
          testNanoHostParticipantOwner
        );
      });
      const path = join(
        dataRoot,
        'workspaces',
        workspace.id,
        'runtime',
        'launches',
        environmentPackage.scope.launchId,
        'aep-snapshots',
        `${environmentPackage.snapshotId}.json`
      );
      retainedPackage = { path, bytes: readFileSync(path) };
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT participant_state, occupied_turn_id, native_handle_state FROM harness_residency'
            )
            .get()
        )
      ).toEqual({
        participant_state: 'claimed',
        occupied_turn_id: null,
        native_handle_state: 'ready',
      });
    } else {
      const workspaceDb = openWorkspaceDb(dataRoot, workspace.id);
      try {
        applyScopedMigrations(workspaceDb);
        workspaceDb.sqlite
          .prepare(
            `INSERT INTO workspace_apply_plans (
               apply_plan_id, workspace_id, review_id, change_set_id, strategy,
               approval_state, payload_json, created_at, updated_at
             ) VALUES (
               'apply_plan_deletion', ?, 'review_deletion', 'change_deletion',
               'replace', 'approved', '{}', ?, ?
             )`
          )
          .run(workspace.id, timestamp, timestamp);
      } finally {
        workspaceDb.sqlite.close();
      }
    }
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    await expectDeletionDrainRefusal({
      app,
      coreDb,
      workspaceId: workspace.id,
      requestId,
      guard:
        blocker === 'physical worker cleanup' || blocker === 'idle ready native binding'
          ? 'W4'
          : 'W5',
    });
    if (retainedPackage) expect(readFileSync(retainedPackage.path)).toEqual(retainedPackage.bytes);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

function insertDeletionQuiescenceLease(
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    launchId?: string;
    packageSnapshotId?: string;
    recoveryState: string;
    retainedReleased?: boolean;
    status: string;
    suffix: string;
    threadId?: string;
    turnId?: string;
    workspaceId: string;
  }
): {
  workerRecovery: string;
} {
  const timestamp = new Date().toISOString();
  const threadId = input.threadId ?? testEntityId('th', `thread_${input.suffix}`);
  const turnId = input.turnId ?? testEntityId('tu', `turn_${input.suffix}`);
  const launchId = input.launchId ?? testEntityId('launch', `session_${input.suffix}`);
  const packageSnapshotId = input.packageSnapshotId ?? `package_${input.suffix}`;
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_${input.suffix}`,
    triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
    workspaceId: input.workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(input.workspaceId, turnId, 'Deletion quiescence fixture'),
    requestedAgentId: 'agent_codex_host',
    now: () => timestamp,
  });
  const attempt = submitTestNanoHostWorkerLease(
    coreDb,
    entry,
    `sandbox_${input.suffix}`,
    {
      launchId,
      packageSnapshotId,
      workerControlTokenHash: randomBytes(32).toString('hex'),
      workerInferenceTokenHash: randomBytes(32).toString('hex'),
      workerCapabilityTokenHash: randomBytes(32).toString('hex'),
    },
    {
      attemptId: testEntityId('attempt', `lease_${input.suffix}`),
      // The deletion probe loads historical closeouts. Only the unproved current lease holds scope.
      ...(input.retainedReleased ? { exclusionRefs: [] } : {}),
    }
  );
  markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId: attempt.attemptId,
    cause:
      input.status === 'failed'
        ? 'turn-failed'
        : input.status === 'lost'
          ? 'restart-native-recovery'
          : 'native-liveness-expired',
    outcomeRef: `turn:${turnId}:failed`,
    now: () => timestamp,
  });
  const startupDeadline = nanoHostStartupDeadline(attempt);
  const workerRecovery = canonicalJsonText({
    version: 1,
    sessionCompatibilityKey: 'c'.repeat(64),
    startupDeadline,
    heartbeatTimeoutMs: NANO_HOST_HEARTBEAT_BUDGET_MS,
    heartbeatDeadline: startupDeadline,
    lastAcceptedHeartbeatAt: null,
    lastWorkerSequence: null,
    workerProcessKeyHash: null,
    recoveryState: input.recoveryState,
    recoveryDeadline: null,
  });
  return { workerRecovery };
}

function retainDeletionQuiescenceBackend(
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    physicalCleanedAt: string | null;
    state: string;
    suffix: string;
    workerRecovery: string;
  }
): void {
  const attemptId = testEntityId('attempt', `lease_${input.suffix}`);
  mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    const result = sqlite
      .prepare(`UPDATE worker_backend_sessions
        SET state = ?, physical_cleaned_at = ?, worker_recovery_json = ? WHERE attempt_id = ?`)
      .run(input.state, input.physicalCleanedAt, input.workerRecovery, attemptId);
    if (result.changes !== 1) throw new Error('Fixture is missing its admitted backend session.');
  });
}

function deletionFixtureRecoveryState(coreDb: ReturnType<typeof openCoreDb>, attemptId: string) {
  return readAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        "SELECT json_extract(worker_recovery_json, '$.recoveryState') FROM worker_backend_sessions WHERE attempt_id = ?"
      )
      .pluck()
      .get(attemptId)
  );
}

/**
 * Models completed closeout before testing deletion's independent retained cleanup evidence check.
 * This backend double owns no physical process, output stream or live route; all six modeled barriers settle.
 * Malformed private rows are introduced only after this exact fence, never used to manufacture its proof.
 */
async function closeDeletionQuiescenceAttempt(
  coreDb: ReturnType<typeof openCoreDb>,
  suffix: string
): Promise<void> {
  const attempt = markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId: testEntityId('attempt', `lease_${suffix}`),
    cause: 'turn-failed',
  });
  const correlation = schedulerExecutionCorrelation(attempt);
  const proof = {
    terminalHandoff: true,
    output: true,
    evidence: true,
    outsideWorkspaceCollection: true,
    integrationDrain: true,
    routesRevoked: true,
  } as const;
  const released = await new SimulatedTurnExecutor({ coreDb }).release({ ...correlation, proof });
  closeSchedulerExecutionAttemptWithFence(coreDb, {
    correlation,
    proof,
    fenceRef: released.fenceRef!,
  });
}

it('keeps W5 closed for five cleaned legacy attempts without Workspace generation proof', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-cleaned-failed-'));
  const coreDb = openCoreDb(dataRoot);
  const requestId = '00000000-0000-4000-8000-000000000030';
  const physicalCleanedAt = '2026-09-10T00:00:00.000Z';
  const suffixes = [
    'cleaned_failed_1',
    'cleaned_failed_2',
    'cleaned_failed_3',
    'cleaned_failed_4',
    'cleaned_failed_5',
  ];

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Failed cleaned lease fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    for (const suffix of suffixes) {
      const recovery = insertDeletionQuiescenceLease(coreDb, {
        recoveryState: 'needs-evidence',
        retainedReleased: true,
        status: 'failed',
        suffix,
        workspaceId: workspace.id,
      });
      retainDeletionQuiescenceBackend(coreDb, {
        ...recovery,
        physicalCleanedAt,
        state: 'cleaned',
        suffix,
      });
      await closeDeletionQuiescenceAttempt(coreDb, suffix);
    }
    const app = createApp({
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    await expectDeletionDrainRefusal({
      app,
      coreDb,
      workspaceId: workspace.id,
      requestId,
      guard: 'W5',
    });
    expect(
      suffixes.map((suffix) => {
        const attemptId = testEntityId('attempt', `lease_${suffix}`);
        const { phase, fenceRef } = requireSchedulerExecutionAttempt(coreDb, attemptId);
        return { phase, fenceRef, recoveryState: deletionFixtureRecoveryState(coreDb, attemptId) };
      })
    ).toEqual(
      suffixes.map((suffix) => ({
        recoveryState: 'needs-evidence',
        phase: 'closed',
        fenceRef: `self-check:${testEntityId('attempt', `lease_${suffix}`)}`,
      }))
    );
    expect(
      readAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            `SELECT state, physical_cleaned_at AS physicalCleanedAt
           FROM worker_backend_sessions
           WHERE attempt_id IN (${suffixes.map(() => '?').join(', ')})
           ORDER BY rowid`
          )
          .all(...suffixes.map((suffix) => testEntityId('attempt', `lease_${suffix}`)))
      )
    ).toEqual(suffixes.map(() => ({ physicalCleanedAt, state: 'cleaned' })));
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('refuses deletion when one of five failed attempts remains closing without release proof', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-sibling-unproved-'));
  const coreDb = openCoreDb(dataRoot);
  const requestId = '00000000-0000-4000-8000-000000000037';
  const physicalCleanedAt = '2026-09-10T00:00:00.000Z';
  const suffixes = ['sibling_1', 'sibling_2', 'sibling_3', 'sibling_4', 'sibling_unproved'];

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Sibling unproved lease fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    for (const suffix of suffixes) {
      const unproved = suffix === 'sibling_unproved';
      const recovery = insertDeletionQuiescenceLease(coreDb, {
        recoveryState: 'needs-evidence',
        retainedReleased: !unproved,
        status: 'failed',
        suffix,
        workspaceId: workspace.id,
      });
      retainDeletionQuiescenceBackend(coreDb, {
        ...recovery,
        physicalCleanedAt: unproved ? null : physicalCleanedAt,
        state: unproved ? 'launching' : 'cleaned',
        suffix,
      });
      if (!unproved) await closeDeletionQuiescenceAttempt(coreDb, suffix);
    }
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    await expectDeletionDrainRefusal({
      app,
      coreDb,
      workspaceId: workspace.id,
      requestId,
      guard: 'W4',
    });
    expect(
      suffixes.map((suffix) => {
        const attemptId = testEntityId('attempt', `lease_${suffix}`);
        const { phase, fenceRef } = requireSchedulerExecutionAttempt(coreDb, attemptId);
        return { phase, fenceRef, recoveryState: deletionFixtureRecoveryState(coreDb, attemptId) };
      })
    ).toEqual(
      suffixes.map((suffix) => ({
        recoveryState: 'needs-evidence',
        phase: suffix === 'sibling_unproved' ? 'closing' : 'closed',
        fenceRef:
          suffix === 'sibling_unproved'
            ? null
            : `self-check:${testEntityId('attempt', `lease_${suffix}`)}`,
      }))
    );
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it.each([
  {
    backend: 'missing' as const,
    leaseStatus: 'failed',
    name: 'a closed failed needs-evidence attempt has no backend row',
    requestId: '00000000-0000-4000-8000-000000000031',
    suffix: 'missing_backend',
  },
  {
    backend: 'mismatched-thread' as const,
    leaseStatus: 'failed',
    name: 'a closed failed needs-evidence attempt has mismatched thread lineage',
    requestId: '00000000-0000-4000-8000-000000000032',
    suffix: 'mismatch_thread',
  },
  {
    backend: 'physical-cleaned' as const,
    leaseStatus: 'failed',
    name: 'a closed failed needs-evidence attempt is only physical-cleaned',
    requestId: '00000000-0000-4000-8000-000000000033',
    suffix: 'physical_cleaned',
  },
  {
    backend: 'cleaned-without-timestamp' as const,
    leaseStatus: 'failed',
    name: 'a closed failed needs-evidence attempt is cleaned without physical_cleaned_at',
    requestId: '00000000-0000-4000-8000-000000000034',
    suffix: 'cleaned_no_ts',
  },
  {
    backend: 'cleaned' as const,
    leaseStatus: 'lost',
    name: 'a closing unknown attempt has matching cleaned backend proof',
    requestId: '00000000-0000-4000-8000-000000000035',
    suffix: 'lost_cleaned',
  },
  {
    backend: 'cleaned' as const,
    leaseStatus: 'stale',
    name: 'a closing expired attempt has matching cleaned backend proof',
    requestId: '00000000-0000-4000-8000-000000000036',
    suffix: 'stale_cleaned',
  },
])('refuses deletion when $name', async (fixture) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-unproved-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace(`${fixture.suffix} fixture`);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const recovery = insertDeletionQuiescenceLease(coreDb, {
      recoveryState: 'needs-evidence',
      status: fixture.leaseStatus,
      suffix: fixture.suffix,
      workspaceId: workspace.id,
    });
    // Establish an intact private cleanup observation before any deliberate corruption.
    retainDeletionQuiescenceBackend(coreDb, {
      ...recovery,
      physicalCleanedAt: new Date().toISOString(),
      state: 'cleaned',
      suffix: fixture.suffix,
    });
    if (fixture.leaseStatus === 'failed') {
      await closeDeletionQuiescenceAttempt(coreDb, fixture.suffix);
      const { phase, fenceRef, disposition, terminalCause } = requireSchedulerExecutionAttempt(
        coreDb,
        testEntityId('attempt', `lease_${fixture.suffix}`)
      );
      expect({ phase, fenceRef, disposition, cause: terminalCause }).toEqual({
        phase: 'closed',
        fenceRef: `self-check:${testEntityId('attempt', `lease_${fixture.suffix}`)}`,
        disposition: 'unknown',
        cause: 'turn-failed',
      });
    }
    const attemptId = testEntityId('attempt', `lease_${fixture.suffix}`);
    // The recovery classification lives in the same NanoHost row this fault removes.
    const recoveryBeforeRemovingBackend =
      fixture.backend === 'missing' ? deletionFixtureRecoveryState(coreDb, attemptId) : undefined;
    if (fixture.backend === 'missing') {
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite.prepare('DELETE FROM worker_backend_sessions WHERE attempt_id = ?').run(attemptId)
      );
    } else if (fixture.backend === 'mismatched-thread') {
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare('UPDATE worker_backend_sessions SET thread_id = ? WHERE attempt_id = ?')
          .run(
            testEntityId('th', `thread_other_${fixture.suffix}`),
            testEntityId('attempt', `lease_${fixture.suffix}`)
          )
      );
    } else if (fixture.backend === 'physical-cleaned') {
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            "UPDATE worker_backend_sessions SET state = 'physical-cleaned' WHERE attempt_id = ?"
          )
          .run(testEntityId('attempt', `lease_${fixture.suffix}`))
      );
    } else if (fixture.backend === 'cleaned-without-timestamp') {
      mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
        sqlite
          .prepare(
            'UPDATE worker_backend_sessions SET physical_cleaned_at = NULL WHERE attempt_id = ?'
          )
          .run(testEntityId('attempt', `lease_${fixture.suffix}`))
      );
    }
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    await expectDeletionDrainRefusal({
      app,
      coreDb,
      workspaceId: workspace.id,
      requestId: fixture.requestId,
      guard:
        fixture.backend === 'physical-cleaned' || fixture.backend === 'cleaned-without-timestamp'
          ? 'W4'
          : 'W5',
    });
    const currentRecovery = deletionFixtureRecoveryState(coreDb, attemptId);
    if (fixture.backend === 'missing') expect(currentRecovery).toBeUndefined();
    expect({
      ...coreDb.sqlite
        .prepare('SELECT phase FROM scheduler_execution_attempts WHERE attempt_id = ?')
        .get(attemptId),
      recoveryState:
        fixture.backend === 'missing' ? recoveryBeforeRemovingBackend : currentRecovery,
    }).toEqual({
      recoveryState: 'needs-evidence',
      phase: fixture.leaseStatus === 'failed' ? 'closed' : 'closing',
    });
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('terminates a pre-transition deletion request when its original owner is disabled at boot', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-disabled-boot-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Disabled owner deletion fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const revision = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision;
    const requestId = '00000000-0000-4000-8000-000000000016';
    createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: revision,
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      requestId,
      workspaceId: workspace.id,
    });
    coreDb.sqlite.transaction(() =>
      disableCanonicalUser(coreDb, 'usr_00000000-0000-7000-8000-000000000001')
    )();

    createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase).toBe('blocked');
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      false
    );
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('terminates a pre-transition deletion request when its owner is disabled in the running app', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-disabled-live-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const admin = createDeletionRouteAdministrator(
      coreDb,
      'usr_00000000-0000-768a-8658-44c33d82c1f5'
    );
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Live disabled owner deletion fixture');
    const deletingWorkspace = await store.createWorkspace('Post-transition disabled owner fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: deletingWorkspace.id,
    });
    const requestId = '00000000-0000-4000-8000-000000000023';
    const deletingRequestId = '00000000-0000-4000-8000-000000000025';
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
    });
    const headers = { authorization: `Bearer ${admin.secret}` };
    const archive = await app.request(
      ...operationRequest('workspace.archive', { workspaceId: deletingWorkspace.id }, { headers })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    const archived = readWorkspaceLifecycle(coreDb.sqlite, deletingWorkspace.id)!;
    expect(archived.state).toBe('archived');
    const remove = vi
      .spyOn(durableBytes, 'removeIdentifiedCanonicalEntry')
      .mockRejectedValueOnce(new Error('Keep the committed W8 predecessor on disk.'));
    let deletion: { phase: string; requestId: string; recoveryBackupId: string; closureId: string };
    try {
      const stopped = await app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: deletingWorkspace.id },
          {
            headers,
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${deletingWorkspace.id}:${archived.revision}`,
              expectedRegistryRevision: archived.revision,
              requestId: deletingRequestId,
            }),
          }
        )
      );
      expect(stopped.status, await stopped.clone().text()).toBe(200);
      ({ deletion } = await stopped.json());
      expect(deletion).toMatchObject({ phase: 'deleted', requestId: deletingRequestId });
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      remove.mockRestore();
    }
    const terminalBytes = () => [
      stagedDeletionBytes(join(dataRoot, 'workspaces', deletingWorkspace.id)),
      stagedDeletionBytes(
        join(dataRoot, 'server/backups/workspaces', deletingWorkspace.id, deletion.recoveryBackupId)
      ),
      stagedDeletionBytes(
        join(
          dataRoot,
          'server/exports/workspace-closures',
          deletingWorkspace.id,
          deletion.closureId
        )
      ),
    ];
    const terminalFacts = () => ({
      lifecycle: readWorkspaceLifecycle(coreDb.sqlite, deletingWorkspace.id),
      receipt: coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(deletingRequestId),
    });
    const before = terminalFacts();
    expect(before.lifecycle).toMatchObject({ state: 'deleted', revision: archived.revision + 1 });
    expect(before.receipt).toHaveLength(1);
    const retained = terminalBytes();
    const releaseMutation = getControlStoreWorkerClient().enterWorkspaceMutation(
      dataRoot,
      workspace.id
    );
    if (!releaseMutation) {
      throw new Error('Expected the active Workspace mutation to be admitted.');
    }
    const revision = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision;
    createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: revision,
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      requestId,
      workspaceId: workspace.id,
    });

    const responsePromise = app.request(
      ...operationRequest(
        'user.disable',
        { targetUserId: 'usr_00000000-0000-7000-8000-000000000001' },
        {
          body: JSON.stringify({ requestId: '00000000-0000-4000-8000-000000000024' }),
          headers: {
            authorization: `Bearer ${admin.secret}`,
            'content-type': 'application/json',
          },
          method: 'POST',
        }
      )
    );
    try {
      await vi.waitFor(() =>
        expect(
          getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)
        ).toBe(true)
      );
      expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase).toBe(
        'requested'
      );
    } finally {
      releaseMutation();
    }
    const response = await responsePromise;

    expect(response.status, await response.clone().text()).toBe(200);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase).toBe('blocked');
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      false
    );
    expect(terminalFacts()).toEqual(before);
    expect(terminalBytes()).toEqual(retained);
    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, deletingWorkspace.id)
    ).toBe(true);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('keeps the mutation fence closed without rewriting conflicting deletion requests at boot', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-conflict-boot-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Conflicting deletion fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const requestIds = [
      '00000000-0000-4000-8000-000000000019',
      '00000000-0000-4000-8000-000000000020',
    ];
    for (const requestId of requestIds) {
      createWorkspaceDeletionRequest(dataRoot, {
        confirmation: `permanently-delete-workspace:${workspace.id}:1`,
        createdAt: new Date().toISOString(),
        expectedRegistryRevision: 1,
        originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
        requestId,
        workspaceId: workspace.id,
      });
    }
    coreDb.sqlite.transaction(() =>
      disableCanonicalUser(coreDb, 'usr_00000000-0000-7000-8000-000000000001')
    )();

    createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    expect(
      requestIds.map(
        (requestId) => readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId).phase
      )
    ).toEqual(['requested', 'requested']);
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      true
    );
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('restores registry-owned boot fences without relying on a nonterminal request', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-registry-boot-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    const ownerUserId = ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const deletingWorkspace = await store.createWorkspace('Deleting registry fixture');
    const deletedWorkspace = await store.createWorkspace('Deleted registry fixture');
    await openAdmittedTestNanoHost(coreDb);
    let deletedBoundRevision = 0;
    for (const workspace of [deletingWorkspace, deletedWorkspace]) {
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
      await archiveWorkspace(
        { coreDb, store, workspaceId: workspace.id },
        { kind: 'session', userId: ownerUserId },
        false
      );
      const revision = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision;
      if (workspace.id === deletedWorkspace.id) deletedBoundRevision = revision;
      coreDb.sqlite.transaction(() =>
        beginWorkspaceDeletion({
          coreDb,
          expectedRegistryRevision: revision,
          originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          workspaceId: workspace.id,
        })
      )();
    }
    coreDb.sqlite.transaction(() =>
      completeWorkspaceDeletion({
        coreDb,
        expectedRegistryRevision: deletedBoundRevision + 1,
        originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: deletedWorkspace.id,
      })
    )();
    const requestId = '00000000-0000-4000-8000-000000000030';
    const request = createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${deletedWorkspace.id}:${deletedBoundRevision}`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: deletedBoundRevision,
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      requestId,
      workspaceId: deletedWorkspace.id,
    });
    writeWorkspaceDeletionRequest(dataRoot, {
      ...request,
      cleanedAt: new Date().toISOString(),
      closureDigest: 'closure-digest',
      closureId: `wsclose_delete_${requestId}`,
      commandReceiptKey: 'workspace-delete-receipt',
      phase: 'cleaned',
      recoveryBackupId: allocateEntityId('wsbak'),
      recoveryBackupManifestDigest: 'export-digest',
      stagingRelativePath: workspaceDeletionStagingRelativePath(deletedWorkspace.id, requestId),
      terminalAuditEventId: testEntityId('aud', 'workspace-delete-audit'),
    });

    createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });

    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, deletingWorkspace.id)
    ).toBe(true);
    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, deletedWorkspace.id)
    ).toBe(true);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it.each(['before-closure', 'after-closure', 'replaced-database'] as const)(
  'preserves the W8 source and exact terminal result across a %s fault',
  async (cut) => {
    const f = await nativeDeletionRouteFixture();
    const seal = deletionEvidence.createWorkspaceDeletionClosure;
    const sealSpy = vi.spyOn(deletionEvidence, 'createWorkspaceDeletionClosure');
    const copy = durableBytes.copyVerifiedFile;
    const copySpy = vi.spyOn(durableBytes, 'copyVerifiedFile');
    const remove = vi.spyOn(durableBytes, 'removeIdentifiedCanonicalEntry');
    try {
      const archived = await archiveDeletionFixture(f);
      const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
      const source = join(f.dataRoot, 'workspaces', f.workspace.id);
      const sourceBytes = stagedDeletionBytes(source);
      const closureParent = join(f.dataRoot, 'server/exports/workspace-closures', f.workspace.id);
      const backupParent = join(f.dataRoot, 'server/backups/workspaces', f.workspace.id);
      let selectedMoved = false;
      let interrupted = false;
      if (cut === 'replaced-database') {
        const original = join(f.dataRoot, 'exact-archived-database');
        // Substitute the selected inode after binding it and before the final ownership check.
        sealSpy.mockImplementationOnce((input) => {
          const result = seal(input);
          renameSync(selected, original);
          writeFileSync(selected, readFileSync(original));
          selectedMoved = true;
          return result;
        });
      } else if (cut === 'before-closure') {
        sealSpy.mockImplementationOnce(() => {
          interrupted = true;
          throw new Error('Stop after staging the verified backup and before sealing the closure.');
        });
      } else {
        copySpy.mockImplementation(async (input) => {
          const result = await copy(input);
          if (input.sourcePath === selected && !input.destinationPath && !interrupted) {
            interrupted = true;
            throw new Error('Stop after publishing the verified backup and closure.');
          }
          return result;
        });
      }
      const refused = await f.invoke(archived.revision);
      expect(refused.ok, await refused.clone().text()).toBe(false);
      expect(interrupted || selectedMoved).toBe(true);
      if (selectedMoved) {
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({
          code: 'workspace_lifecycle_conflict',
          message: expect.stringContaining('database identity changed'),
        });
      }
      expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
      expect(deletionReceipts(f)).toEqual([]);
      expect(stagedDeletionBytes(source)).toEqual(sourceBytes);
      expect(remove).not.toHaveBeenCalled();
      if (selectedMoved) renameSync(join(f.dataRoot, 'exact-archived-database'), selected);
      const retained =
        cut === 'before-closure'
          ? []
          : [closureParent, backupParent].map((parent) => {
              const entries = readdirSync(parent);
              expect(entries).toHaveLength(1);
              const path = join(parent, entries[0]!);
              const bytes = stagedDeletionBytes(path);
              expect(bytes.length).toBeGreaterThan(0);
              return { path, bytes };
            });
      if (cut === 'before-closure') expect(existsSync(closureParent)).toBe(false);
      sealSpy.mockRestore();
      copySpy.mockRestore();
      const response = await f.invoke(archived.revision);
      expect(response.status, await response.clone().text()).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ deletion: { phase: 'cleaned', requestId: f.requestId } });
      const receipt = deletionReceipts(f);
      expect(receipt).toHaveLength(1);
      const backupRoot = join(
        f.dataRoot,
        'server/backups/workspaces',
        f.workspace.id,
        result.deletion.recoveryBackupId
      );
      const backupBytes = stagedDeletionBytes(backupRoot);
      await verifyW8Backup(f, backupRoot, deletionBackupDigest(receipt));
      for (const item of retained) expect(stagedDeletionBytes(item.path)).toEqual(item.bytes);
      expect(existsSync(source)).toBe(false);
      remove.mockClear();
      const replay = await f.invoke(archived.revision);
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toEqual(result);
      expect(deletionReceipts(f)).toEqual(receipt);
      expect(stagedDeletionBytes(backupRoot)).toEqual(backupBytes);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      sealSpy.mockRestore();
      copySpy.mockRestore();
      remove.mockRestore();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { force: true, recursive: true });
    }
  }
);

it('refuses W8 when a distinct administrator disables the original owner after the final cut', async () => {
  const f = await nativeDeletionRouteFixture();
  const original = durableBytes.copyVerifiedFile;
  const copy = vi.spyOn(durableBytes, 'copyVerifiedFile');
  const reap = vi.spyOn(durableBytes, 'removeIdentifiedCanonicalEntry');
  try {
    const archived = await archiveDeletionFixture(f);
    const admin = createDeletionRouteAdministrator(f.coreDb, allocateEntityId('usr'));
    const app = createApp({
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      mode: 'server',
      store: f.store,
      releaseIdentity: deletionRouteReleaseIdentity(),
      turnExecutor: new SimulatedTurnExecutor({ coreDb: f.coreDb }),
    });
    const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
    const root = join(f.dataRoot, 'workspaces', f.workspace.id);
    const before = stagedDeletionBytes(root);
    let disabled = false;
    copy.mockImplementation(async (input) => {
      const result = await original(input);
      if (input.sourcePath === selected && !input.destinationPath && !disabled) {
        expect(
          readdirSync(join(f.dataRoot, 'server/exports/workspace-closures', f.workspace.id))
        ).toHaveLength(1);
        expect(
          f.coreDb.sqlite.transaction(() => disableCanonicalUser(f.coreDb, f.actorId)).immediate()
        ).toMatchObject({ changed: true });
        expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
        disabled = true;
      }
      return result;
    });
    const response = await invokeDeletionWithToken(f, app, admin.secret, archived.revision);
    expect(disabled).toBe(true);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'workspace_deletion_blocked' });
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
    expect(deletionReceipts(f)).toEqual([]);
    expect(
      f.coreDb.sqlite
        .prepare("SELECT 1 FROM audit_events WHERE request_id = ? AND action = 'workspace.delete'")
        .all(f.requestId)
    ).toEqual([]);
    expect(stagedDeletionBytes(root)).toEqual(before);
    expect(reap).not.toHaveBeenCalled();
  } finally {
    copy.mockRestore();
    reap.mockRestore();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 120_000);

it('preserves private Thread ownership only in the sealed W8 backup', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-private-deletion-backup-'));
  const coreDb = openCoreDb(dataRoot);
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const ownerUserId = 'usr_00000000-0000-7000-8000-000000000001';
    const privateOwnerUserId = testEntityId('usr', 'deletion-private-history-owner');
    const now = Date.now();
    coreDb.sqlite
      .prepare(`INSERT INTO users (
      id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
    ) VALUES (?, 'Private owner', 'private-owner@example.test', false, ?, ?, 'human', 'active', NULL)`)
      .run(privateOwnerUserId, now, now);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Private deletion backup');
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId: workspace.id });
    const privateThread = await store.createThread(
      workspace.id,
      'Private history',
      undefined,
      'conversation',
      { visibility: 'private', privateOwnerUserId }
    );
    const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      releaseIdentity: {
        releaseTag: null,
        sourceCommit,
      },
    });
    const requestId = '00000000-0000-4000-8000-000000000974';
    const remove = (revision: number) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify({
              requestId,
              expectedRegistryRevision: revision,
              confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
            }),
          }
        )
      );
    const direct = await remove(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision);
    expect(direct.status).toBe(409);
    expect(await direct.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    const archive = await app.request(
      ...operationRequest('workspace.archive', { workspaceId: workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const revision = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision;
    const deleted = await remove(revision);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const result = await deleted.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned' } });
    expect(JSON.stringify(result)).not.toContain(privateThread.id);
    const readReceipt = () =>
      coreDb.sqlite
        .prepare(
          "SELECT response_json FROM idempotency_requests WHERE request_id = ? AND command_name = 'workspace.lifecycle-delete'"
        )
        .pluck()
        .get(requestId) as string;
    const receipt = readReceipt();
    const backup = join(
      dataRoot,
      'server/backups/workspaces',
      workspace.id,
      result.deletion.recoveryBackupId
    );
    const manifestPath = join(backup, WORKSPACE_BACKUP_MANIFEST_FILE);
    const manifestBytes = readFileSync(manifestPath);
    for (const deletionRequestId of [requestId, '00000000-0000-4000-8000-000000000975']) {
      const refused = await app.request(
        ...operationRequest(
          'workspace.deleted-recover',
          { workspaceId: workspace.id },
          { body: JSON.stringify({ deletionRequestId, requestId: randomUUID() }) }
        )
      );
      // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
      expect(refused.status).toBe(501);
      expect(await refused.json()).toMatchObject({
        code: 'convergence_removed',
        message: expect.stringContaining('removed mechanism B-1'),
      });
      expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(false);
      expect(readReceipt()).toBe(receipt);
    }
    await withVerifiedWorkspaceBackupBundle(
      {
        ...WORKSPACE_BACKUP_POLICY,
        bundleRoot: backup,
        stagingParent: dataRoot,
        admission: new FileStorageAdmission(dataRoot, () => 0n),
        expectedRelease: { version: 'source', buildId: sourceCommit },
      },
      async (bundle) => {
        expect(bundle.manifestDigest).toBe(JSON.parse(receipt).recoveryBackupManifestDigest);
        const chunks: Uint8Array[] = [];
        for await (const chunk of bundle.readFile('db/workspace.sqlite')) chunks.push(chunk);
        const path = join(dataRoot, 'private-retention.sqlite');
        writeFileSync(path, Buffer.concat(chunks));
        const sqlite = new Database(path, { readonly: true, fileMustExist: true });
        try {
          const row = sqlite
            .prepare('SELECT record_json FROM control_threads WHERE id = ?')
            .pluck()
            .get(privateThread.id);
          expect(JSON.parse(String(row))).toEqual(
            expect.objectContaining({
              id: privateThread.id,
              visibility: 'private',
              privateOwnerUserId,
            })
          );
        } finally {
          sqlite.close();
        }
      }
    );
    const replay = await remove(revision);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(readReceipt()).toBe(receipt);
    expect(readFileSync(manifestPath)).toEqual(manifestBytes);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

it('retains a Thread-owned retrieval trace in the verified operational deletion recovery backup', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-retrieval-trace-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Deletion retrieval trace fixture');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const thread = await store.createThread(workspace.id, 'Deletion trace owner');
    const repositoryWorkspaceDb = (workspaceId: string) => {
      const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
      applyScopedMigrations(workspaceDb);
      return workspaceDb;
    };
    const app = createApp({
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
      coreDb,
      dataRoot,
      mode: 'local',
      repositoryWorkspaceDb,
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });
    const notebookResponse = await app.request(
      ...operationRequest('knowledge.notebook.list', { workspaceId: workspace.id })
    );
    expect(notebookResponse.status, await notebookResponse.clone().text()).toBe(200);
    const { notebookRevision } = await notebookResponse.json();
    const pageResponse = await app.request(
      ...operationRequest(
        'knowledge.notebook.create',
        {
          workspaceId: workspace.id,
          baseRevision: notebookRevision,
          requestId: '00000000-0000-4000-8000-000000000904',
          path: 'deletion-recovery-trace' + '.md',
          content: serializeKnowledgePageFixture(
            {
              title: 'Deletion recovery trace',
              content: 'Retain this retrieval trace in the verified recovery export.',
              sourceReferences: [],
              createdAt: '2026-10-19T00:00:00.000Z',
              updatedAt: '2026-10-19T00:00:00.000Z',
            },
            { kind: 'workspace', workspaceId: workspace.id }
          ),
          summary: 'Publish explicit full-page fixture',
        },
        { headers: { 'x-openkit-request-id': '00000000-0000-4000-8000-000000000904' } }
      )
    );
    expect(pageResponse.status, await pageResponse.clone().text()).toBe(200);
    expect((await pageResponse.json()).changedPageIds).toEqual(['deletion-recovery-trace']);
    const page = { id: 'deletion-recovery-trace' };
    const traceId = 'krt_00000000-0000-7c9e-a8c7-f3f6e7618033';
    const retrieval = await retrieveWorkspaceKnowledge({
      access: {
        store,
        coreDb,
        actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        outputThreadId: thread.id,
      },
      caller: 'task-mode',
      dataRoot,
      pinnedReferences: [
        {
          scopeId: `page/workspace/${workspace.id}/${readDefaultKnowledgeBaseId({ dataRoot, scope: { kind: 'workspace', workspaceId: workspace.id } })}`,
          objectId: page.id,
        },
      ],
      query: 'Deletion recovery trace',
      traceId,
      workspaceId: workspace.id,
    });
    expect(retrieval.retrievalTraceRef).toEqual({
      scopeId: `retrieval-trace/thread/${workspace.id}/${thread.id}`,
      objectId: traceId,
    });
    const traceRelativePath = `threads/${thread.id}/retrieval-traces/${traceId}.json`;
    const sourceTrace = JSON.parse(
      readFileSync(join(dataRoot, 'workspaces', workspace.id, traceRelativePath), 'utf8')
    );
    const unboundRequestId = '00000000-0000-4000-8000-000000000903';
    const requestId = '00000000-0000-4000-8000-000000000902';
    const remove = (revision: number) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
              expectedRegistryRevision: revision,
              requestId,
            }),
          }
        )
      );
    const direct = await remove(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision);
    expect(direct.status).toBe(409);
    expect(await direct.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    const archive = await app.request(
      ...operationRequest('workspace.archive', { workspaceId: workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const response = await remove(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision);
    expect(response.status, await response.clone().text()).toBe(200);
    const deleted = await response.json();
    expect(deleted).toMatchObject({
      deletion: { phase: 'cleaned', status: 'deleted', workspaceId: workspace.id },
    });
    const readReceipt = () =>
      coreDb.sqlite
        .prepare(
          "SELECT response_json FROM idempotency_requests WHERE request_id = ? AND command_name = 'workspace.lifecycle-delete'"
        )
        .pluck()
        .get(requestId) as string;
    const receipt = readReceipt();
    const deletion = JSON.parse(receipt);
    expect(deletion).toMatchObject({
      recoveryBackupId: deleted.deletion.recoveryBackupId,
      recoveryBackupManifestDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    const unboundRecovery = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({ deletionRequestId: unboundRequestId, requestId: randomUUID() }),
        }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(unboundRecovery.status).toBe(501);
    expect(await unboundRecovery.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(false);
    expect(readReceipt()).toBe(receipt);
    const exportedTrace = await withVerifiedWorkspaceBackupBundle(
      {
        ...WORKSPACE_BACKUP_POLICY,
        bundleRoot: join(
          dataRoot,
          'server/backups/workspaces',
          workspace.id,
          deletion.recoveryBackupId
        ),
        stagingParent: join(dataRoot, 'server', 'backups'),
        admission: new FileStorageAdmission(dataRoot, () => 0n),
        expectedRelease: {
          version: 'source',
          buildId: deletionRouteReleaseIdentity().sourceCommit,
        },
      },
      async (bundle) => {
        expect(bundle.manifestDigest).toBe(deletion.recoveryBackupManifestDigest);
        expect(bundle.manifest.inventory.map((entry) => entry.path)).toContain(traceRelativePath);
        const chunks: Uint8Array[] = [];
        for await (const chunk of bundle.readFile(traceRelativePath)) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
    );
    expect(exportedTrace).toEqual(sourceTrace);
    expect(JSON.stringify(exportedTrace)).not.toContain('"score"');
  } finally {
    await closeRetrievalServices();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('terminates ordinary Workspace authority and retains exact Core tombstone lineage', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-deletion-terminal-'));
  const coreDb = openCoreDb(dataRoot);

  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Terminal deletion fixture');
    const app = createApp({
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
      coreDb,
      dataRoot,
      mode: 'local',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const priorExportResponse = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: workspace.id },
        {
          method: 'POST',
        }
      )
    );
    expect(priorExportResponse.status, await priorExportResponse.clone().text()).toBe(200);
    const priorExport = (await priorExportResponse.json()) as { exportId: string };

    // Deletion's exact operational backup must preserve private owners without granting the caller private access.
    const privateThread = await store.createThread(
      workspace.id,
      'Private recovery history',
      undefined,
      'administration',
      {
        visibility: 'private',
        privateOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      }
    );
    const now = Date.now();
    for (const [userId, email] of [
      ['usr_00000000-0000-7d56-82f8-ec994b63859b', 'member@example.com'],
      ['usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'invitee@example.com'],
    ] as const) {
      coreDb.sqlite
        .prepare(
          `INSERT INTO users (
            id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
          ) VALUES (?, ?, ?, false, ?, ?, 'human', 'active', NULL)`
        )
        .run(userId, userId, email, now, now);
    }
    const nowIso = new Date(now).toISOString();
    admitPlacementTestMember(
      coreDb,
      workspace.id,
      'usr_00000000-0000-7d56-82f8-ec994b63859b',
      new Date(nowIso)
    );
    runPlacementMembershipSql(coreDb, workspace.id, (db) => {
      db.prepare(
        `INSERT INTO workspace_invitations (
          invitation_id, workspace_id, invitee_user_id, inviter_user_id,
          status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
        ) VALUES (
          'inv_00000000-0000-74df-bb9f-c7268d65b989', ?, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'usr_00000000-0000-7000-8000-000000000001',
          'pending', '2099-01-01T00:00:00.000Z', NULL, NULL, NULL, 1, ?, ?
        )`
      ).run(workspace.id, nowIso, nowIso);
    });
    expect(privateThread.privateOwnerUserId).toBe('usr_00000000-0000-7000-8000-000000000001');
    const canonicalWorkspaceRoot = join(dataRoot, 'workspaces', workspace.id);
    const requestId = '00000000-0000-4000-8000-000000000011';
    const remove = (revision: number) =>
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${workspace.id}:${revision}`,
              expectedRegistryRevision: revision,
              requestId,
            }),
          }
        )
      );
    const direct = await remove(readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!.revision);
    expect(direct.status).toBe(409);
    expect(await direct.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    const archive = await app.request(
      ...operationRequest('workspace.archive', { workspaceId: workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(coreDb.sqlite, workspace.id)!;
    const response = await remove(archived.revision);

    expect(response.status, await response.clone().text()).toBe(200);
    const deleted = await response.json();
    expect(deleted).toEqual({
      deletion: {
        closureId: expect.any(String),
        phase: 'cleaned',
        recoveryBackupId: expect.any(String),
        requestId,
        retainedStaging: false,
        status: 'deleted',
        workspaceId: workspace.id,
      },
    });
    const readReceipt = () =>
      coreDb.sqlite
        .prepare(
          "SELECT response_json FROM idempotency_requests WHERE request_id = ? AND command_name = 'workspace.lifecycle-delete'"
        )
        .pluck()
        .get(requestId) as string;
    const receipt = readReceipt();
    const completedRequest = JSON.parse(receipt);
    expect(completedRequest.recoveryBackupId).toBe(deleted.deletion.recoveryBackupId);
    expect(completedRequest.closureId).toBe(deleted.deletion.closureId);
    const workspaceExportsRoot = join(dataRoot, 'server', 'exports', 'workspaces', workspace.id);
    expect(existsSync(join(workspaceExportsRoot, priorExport.exportId))).toBe(true);
    const workspaceBackupsRoot = join(dataRoot, 'server', 'backups', 'workspaces', workspace.id);
    expect(readdirSync(workspaceBackupsRoot).filter((entry) => entry !== 'objects')).toEqual([
      completedRequest.recoveryBackupId,
    ]);
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT owner_user_id, lifecycle_state AS status, revision
           FROM workspace_registry WHERE workspace_id = ?`
        )
        .get(workspace.id)
    ).toEqual({
      owner_user_id: 'usr_00000000-0000-7000-8000-000000000001',
      revision: archived.revision + 1,
      status: 'deleted',
    });
    // P04: membership lives in the selected Workspace generation. W8 commits Deleted, then reclaims
    // that exact generation, so no online member or invitation fact remains. The original owner stays
    // on the Core registry (above) and in the sealed closure (verifyClosure below).
    for (const userId of [
      'usr_00000000-0000-7000-8000-000000000001',
      'usr_00000000-0000-7d56-82f8-ec994b63859b',
    ])
      expect(readOwnerMembershipRow(coreDb, workspace.id, userId)).toBeUndefined();
    expect(readOwnerInvitationRows(coreDb, workspace.id)).toEqual([]);
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM audit_events
           WHERE workspace_id = ? AND request_id = ? AND outcome = 'succeeded'`
        )
        .get(workspace.id, requestId)
    ).toEqual({ count: 1 });
    expect(
      coreDb.sqlite
        .prepare('SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?')
        .get(requestId)
    ).toEqual({ count: 1 });
    expect(
      resolveWorkspaceMembershipRelation(
        coreDb,
        workspace.id,
        'usr_00000000-0000-7000-8000-000000000001'
      )
    ).toBeNull();
    expect(
      listActiveWorkspaceIdsForActor(coreDb, 'usr_00000000-0000-7000-8000-000000000001')
    ).not.toContain(workspace.id);

    const closureRoot = existingWorkspaceDeletionClosureRoot(
      dataRoot,
      workspace.id,
      completedRequest.closureId
    );
    const verifyClosure = () =>
      verifyWorkspaceDeletionClosure({
        closureRoot,
        workspaceId: workspace.id,
        originalOwnerUserId: privateThread.privateOwnerUserId!,
        sourceRegistryRevision: archived.revision,
        requestId,
        closureId: completedRequest.closureId,
        recoveryBackupId: completedRequest.recoveryBackupId,
        recoveryBackupManifestDigest: completedRequest.recoveryBackupManifestDigest,
      });
    expect(verifyClosure().manifestDigest).toBe(completedRequest.closureDigest);
    expect(lstatSync(closureRoot).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(closureRoot, 'workspace-closure.json')).mode & 0o777).toBe(0o600);
    const unexpected = join(closureRoot, 'unexpected.txt');
    writeFileSync(unexpected, 'not inventoried');
    expect(verifyClosure).toThrow();
    rmSync(unexpected);
    expect(verifyClosure().manifestDigest).toBe(completedRequest.closureDigest);
    const refused = await app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: workspace.id },
        { body: JSON.stringify({ deletionRequestId: requestId, requestId: randomUUID() }) }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(refused.status).toBe(501);
    expect(await refused.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    const replay = await remove(archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(deleted);
    expect(readReceipt()).toBe(receipt);
    expect(existsSync(canonicalWorkspaceRoot)).toBe(false);
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

/** Builds one ordinary project through the same public Store and membership owners as the existing route cases. */
async function nativeDeletionRouteFixture(admitNanoHost = true) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deletion-native-route-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  if (admitNanoHost) await openAdmittedTestNanoHost(coreDb);
  const actorId = ensureLocalUser(coreDb);
  const store = new FsStore({ dataRoot });
  const workspace = await store.createWorkspace('Native deletion route');
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: actorId, workspaceId: workspace.id });
  const app = createApp({
    coreDb,
    dataRoot,
    store,
    mode: 'local',
    releaseIdentity: {
      releaseTag: null,
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    },
    turnExecutor: new SimulatedTurnExecutor({ coreDb }),
  });
  const requestId = randomUUID();
  const invoke = (expectedRegistryRevision = 1) =>
    app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspace.id}:${expectedRegistryRevision}`,
            expectedRegistryRevision,
            requestId,
          }),
        }
      )
    );
  return { dataRoot, coreDb, workspace, requestId, invoke, app, store, actorId };
}

/** Seeds the original independent administrator and creates its real server-admin token. */
function createDeletionRouteAdministrator(coreDb: ReturnType<typeof openCoreDb>, adminId: string) {
  const now = Date.now();
  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
        id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
      ) VALUES (?, 'Admin', 'admin@example.com', false, ?, ?, 'human', 'active', NULL)`
    )
    .run(adminId, now, now);
  return createOpenKitAccessTokenRecord(coreDb, {
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownerUserId: adminId,
    scope: 'server-admin',
    workspaceIds: [],
  });
}

/** Submits the exact route request with the supplied current credential. */
function invokeDeletionWithToken(
  f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>,
  app: ReturnType<typeof createApp>,
  secret: string,
  expectedRegistryRevision: number
) {
  return app.request(
    ...operationRequest(
      'workspace.delete',
      { workspaceId: f.workspace.id },
      {
        headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify({
          confirmation: `permanently-delete-workspace:${f.workspace.id}:${expectedRegistryRevision}`,
          expectedRegistryRevision,
          requestId: f.requestId,
        }),
      }
    )
  );
}

/** Reads the retained writes for the exact W8 request. */
function deletionReceipts(f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>) {
  return f.coreDb.sqlite
    .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
    .all(f.requestId);
}

/** Gives sealed route fixtures a release identity that independent verification can check. */
function deletionRouteReleaseIdentity() {
  return {
    releaseTag: null,
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  };
}

/** Reads the digest bound by W8 rather than relying on the public backup ID alone. */
function deletionBackupDigest(receipts: unknown[]): string {
  expect(receipts).toHaveLength(1);
  const { response_json } = receipts[0] as { response_json: string };
  const { recoveryBackupManifestDigest } = JSON.parse(response_json);
  expect(recoveryBackupManifestDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  return recoveryBackupManifestDigest;
}

/** Verifies the sealed backup against the digest published by W8. */
async function verifyW8Backup(
  f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>,
  bundleRoot: string,
  manifestDigest: string
) {
  await withVerifiedWorkspaceBackupBundle(
    {
      ...WORKSPACE_BACKUP_POLICY,
      bundleRoot,
      stagingParent: f.dataRoot,
      admission: new FileStorageAdmission(f.dataRoot, () => 0n),
      expectedRelease: {
        version: 'source',
        buildId: deletionRouteReleaseIdentity().sourceCommit,
      },
    },
    async (bundle) => expect(bundle.manifestDigest).toBe(manifestDigest)
  );
}

/** Selects the current Archived predecessor through the API before a deletion fault is injected. */
async function archiveDeletionFixture(f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>) {
  const archive = await f.app.request(
    ...operationRequest('workspace.archive', { workspaceId: f.workspace.id })
  );
  expect(archive.status, await archive.clone().text()).toBe(200);
  expect(await archive.json()).toMatchObject({ state: 'archived' });
  return readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)!;
}

/** Exact regular-file bytes after native close and rename; no live WAL/SHM exclusions. */
function stagedDeletionBytes(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(root, path), readFileSync(path).toString('base64')] as const;
    })
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

it('refuses legacy reactivation with query-only Main and preserves the exact W8 tuple', async () => {
  const f = await nativeDeletionRouteFixture();
  try {
    const sibling = await f.store.createWorkspace('Healthy beside terminal deletion');
    recordWorkspaceOwnerMembership({
      coreDb: f.coreDb,
      workspaceId: sibling.id,
      ownerUserId: f.actorId,
    });
    const archived = await archiveDeletionFixture(f);
    const deleted = await f.invoke(archived.revision);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const result = await deleted.json();
    const tuple = () => ({
      registry: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry ORDER BY workspace_id')
        .all(),
      members: readAllOwnerMembershipRows(f.coreDb),
      audit: f.coreDb.sqlite
        .prepare('SELECT * FROM audit_events WHERE workspace_id = ? ORDER BY audit_event_id')
        .all(f.workspace.id),
      receipts: f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(f.requestId),
    });
    const terminal = tuple();
    const recoveryRequestId = randomUUID();
    f.coreDb.sqlite.pragma('query_only = ON');
    expect(f.coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    const recovery = await f.app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: f.workspace.id },
        { body: JSON.stringify({ deletionRequestId: f.requestId, requestId: recoveryRequestId }) }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(recovery.status).toBe(501);
    expect(await recovery.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    expect(tuple()).toEqual(terminal);
    expect(
      f.coreDb.sqlite
        .prepare('SELECT 1 FROM idempotency_requests WHERE request_id = ?')
        .get(recoveryRequestId)
    ).toBeUndefined();
    const replay = await f.invoke(archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(tuple()).toEqual(terminal);
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(false);
    const siblingThread = await f.store.createThread(sibling.id, 'Still writable');
    expect(f.store.getThread(sibling.id, siblingThread.id)).toEqual(siblingThread);
  } finally {
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 120_000);

it('commits W8 with Main Core query-only and replays the exact retained result after native shutdown', async () => {
  const f = await nativeDeletionRouteFixture();
  try {
    f.coreDb.sqlite.pragma('query_only = ON');
    expect(f.coreDb.sqlite.pragma('query_only', { simple: true })).toBe(1);
    expect(() =>
      f.coreDb.sqlite
        .prepare('UPDATE workspace_registry SET revision = revision WHERE workspace_id = ?')
        .run(f.workspace.id)
    ).toThrowError(expect.objectContaining({ code: 'SQLITE_READONLY' }));
    const direct = await f.invoke();
    expect(direct.status).toBe(409);
    expect(await direct.json()).toMatchObject({
      code: 'workspace_lifecycle_conflict',
      message: expect.stringContaining('workspace.archive'),
    });
    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)!;
    const response = await f.invoke(archived.revision);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(body.deletion).toMatchObject({ phase: 'cleaned', retainedStaging: false });
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(false);
    const terminal = () => ({
      registry: readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id),
      audit: f.coreDb.sqlite
        .prepare(
          "SELECT * FROM audit_events WHERE workspace_id = ? AND action = 'workspace.delete'"
        )
        .all(f.workspace.id),
      receipts: f.coreDb.sqlite
        .prepare(
          "SELECT * FROM idempotency_requests WHERE request_id = ? AND command_name = 'workspace.lifecycle-delete'"
        )
        .all(f.requestId) as { response_json: string }[],
    });
    const committed = terminal();
    expect(committed.registry).toMatchObject({ state: 'deleted', revision: archived.revision + 1 });
    expect(committed.audit).toHaveLength(1);
    expect(committed.audit[0]).toMatchObject({
      audit_event_id: expect.any(String),
      request_id: f.requestId,
    });
    expect(committed.receipts).toEqual([
      expect.objectContaining({
        request_key: expect.any(String),
        request_id: f.requestId,
        response_kind: 'storage-receipt',
        response_id: f.workspace.id,
      }),
    ]);
    const result = JSON.parse(committed.receipts[0]!.response_json);
    const closureRoot = existingWorkspaceDeletionClosureRoot(
      f.dataRoot,
      f.workspace.id,
      result.closureId
    );
    const closure = verifyWorkspaceDeletionClosure({
      closureRoot,
      workspaceId: f.workspace.id,
      originalOwnerUserId: f.actorId,
      sourceRegistryRevision: archived.revision,
      requestId: f.requestId,
      closureId: result.closureId,
      recoveryBackupId: result.recoveryBackupId,
      recoveryBackupManifestDigest: result.recoveryBackupManifestDigest,
    });
    expect(closure.manifestDigest).toBe(result.closureDigest);
    await shutdownControlStoreWorkerClient();
    // Replay returns W8 truth with the writer still fenced and no new Audit or receipt.
    const replay = await f.invoke(archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(terminal()).toEqual(committed);
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(false);
  } finally {
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 30_000);

it('retains the Archived generation and sealed evidence after a W8 receipt failure', async () => {
  const f = await nativeDeletionRouteFixture();
  try {
    const archive = await f.app.request(
      ...operationRequest('workspace.archive', { workspaceId: f.workspace.id })
    );
    expect(archive.status, await archive.clone().text()).toBe(200);
    expect(await archive.json()).toMatchObject({ state: 'archived' });
    const archived = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)!;
    const workspaceRoot = join(f.dataRoot, 'workspaces', f.workspace.id);
    const originalBytes = stagedDeletionBytes(workspaceRoot);
    expect(originalBytes.length).toBeGreaterThan(0);
    // Stop the actual W8 savepoint after its registry update. No receipt or authority is fabricated.
    f.coreDb.sqlite.exec(`CREATE TRIGGER deletion_route_receipt_failure
      BEFORE INSERT ON idempotency_requests WHEN NEW.command_name = 'workspace.lifecycle-delete'
      BEGIN SELECT RAISE(ABORT, 'injected route terminal receipt failure'); END`);
    f.coreDb.sqlite.pragma('query_only = ON');
    const failed = await f.invoke(archived.revision);
    expect(failed.ok).toBe(false);
    const sql = () => ({
      registry: readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id),
      audit: f.coreDb.sqlite
        .prepare(
          "SELECT * FROM audit_events WHERE workspace_id = ? AND action = 'workspace.delete'"
        )
        .all(f.workspace.id),
      receipt: f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(f.requestId),
    });
    const rolledBack = sql();
    expect(rolledBack).toEqual({ registry: archived, audit: [], receipt: [] });
    expect(stagedDeletionBytes(workspaceRoot)).toEqual(originalBytes);
    const backupParent = join(f.dataRoot, 'server', 'backups', 'workspaces', f.workspace.id);
    const closureParent = join(
      f.dataRoot,
      'server',
      'exports',
      'workspace-closures',
      f.workspace.id
    );
    const retained = [backupParent, closureParent].map((parent) => {
      const entries = readdirSync(parent);
      expect(entries).toHaveLength(1);
      const path = join(parent, entries[0]!);
      const bytes = stagedDeletionBytes(path);
      expect(bytes.length).toBeGreaterThan(0);
      return { path, bytes };
    });
    expect((await f.invoke(archived.revision)).ok).toBe(false);
    expect(sql()).toEqual(rolledBack);
    expect(stagedDeletionBytes(workspaceRoot)).toEqual(originalBytes);
    for (const { path, bytes } of retained) expect(stagedDeletionBytes(path)).toEqual(bytes);
    const repair = openCoreDb(f.dataRoot);
    try {
      repair.sqlite.exec('DROP TRIGGER deletion_route_receipt_failure');
    } finally {
      repair.sqlite.close();
    }
    const retry = await f.invoke(archived.revision);
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({
      deletion: { phase: 'cleaned', requestId: f.requestId },
    });
    expect(existsSync(workspaceRoot)).toBe(false);
    const committed = sql();
    expect(committed.registry).toMatchObject({ state: 'deleted', revision: archived.revision + 1 });
    expect(committed.audit).toHaveLength(1);
    expect(committed.receipt).toHaveLength(1);
    for (const { path, bytes } of retained) expect(stagedDeletionBytes(path)).toEqual(bytes);
  } finally {
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 30_000);

/** Seeds retained Core facts, including an audience the current actor cannot inspect. */
function deletionStorageFixture(
  f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>,
  contributor = { responsibleUserId: 'removed-user', threadId: 'private-thread' }
) {
  const db = {
    sqlite: new Database(serverStoragePath(f.dataRoot, 'nanohost'), { fileMustExist: true }),
  };
  db.sqlite
    .prepare(`INSERT INTO nanohost_runtime_targets (
    target_id, identity_id, deployment_id, connection_generation,
    predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count, lifecycle_state
  ) VALUES ('delete-target', 'delete-identity', 'delete-deployment', 1, 1, 1, 1, ?, ?, 1, 'Online')`)
    .run('a'.repeat(64), '2026-11-18T00:00:00.000Z');
  const binding = createWorkerStorageBinding(db, {
    workspaceId: f.workspace.id,
    runtimeTargetId: 'delete-target',
    deploymentId: 'delete-deployment',
    layout: {
      family: null,
      version: null,
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    },
  });
  const sandboxBindingRef = 'delete-fixture-sandbox';
  const reserved = reserveWorkerStorageAttachment(db, {
    storageRef: binding.storageRef,
    expectedRevision: binding.revision,
    runtimeTargetId: binding.runtimeTargetId,
    workspaceId: f.workspace.id,
    sandboxBindingRef,
    launchId: 'former-session',
    responsibleUserId: contributor.responsibleUserId,
    threadId: contributor.threadId,
    purpose: 'work',
    layout: binding.layout,
    authorizeContributor: () => true,
  });
  // Seed the retained contributor with no live writer; no Host effect ran in this fixture.
  releaseWorkerStorageAttachment(db, {
    storageRef: reserved.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
    sandboxBindingRef,
    cleanupProved: true,
  });
  return { db, binding };
}

/** Uses real public admission and the existing purge owner; only the Host effect is a private fixture. */
function deletionStoragePurgeFixture(f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>) {
  const unused = async () => {
    throw new Error('Not exercised.');
  };
  const purgeStorage = vi.fn(
    async (input: { authorize: () => boolean; binding: { storageRef: string } }) => {
      expect(input.authorize()).toBe(true);
      return { state: 'purged' as const, storageRef: input.binding.storageRef };
    }
  );
  const owner = currentAdmittedTestNanoHostOwner(f.coreDb);
  if (!owner) throw new Error('Purge fixture has no admitted NanoHost owner.');
  const operations = createWorkerEnvironmentOperations({
    coreDb: f.coreDb,
    store: f.store,
    // The App composition: the admitted owner decides both purge transitions.
    purgeDecisions: admittedWorkerStoragePurgeDecisions(f.coreDb, owner),
    runtimeEffects: {
      inspectImage: unused,
      prepareImage: unused,
      recoverImageEffect: unused,
      inspectStorage: unused,
      purgeStorage,
    },
  });
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (context, next) => {
    context.set('actor', { kind: 'local', userId: f.actorId });
    await next();
  });
  registerOperationJsonRoutes({
    app,
    coreDb: f.coreDb,
    store: f.store,
    requestStore: () => f.store,
    workerEnvironmentServices: { operations },
  });
  return {
    purgeStorage,
    purge: (storageRef: string, expectedRevision: number) =>
      app.request(
        ...operationRequest(
          'worker-environment.purge',
          {
            workspaceId: f.workspace.id,
            storageRef,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              confirmation: `purge-worker-environment:${storageRef}:${expectedRevision}`,
              expectedRevision,
              requestId: randomUUID(),
              storageRef,
            }),
          }
        )
      ),
  };
}

/** Makes only the selected private ledger read unavailable until the fixture repairs the fault. */
function unavailableDeletionStorageRead(
  f: Awaited<ReturnType<typeof nativeDeletionRouteFixture>>,
  table: 'bindings' | 'contributors'
): () => void {
  const worker = getControlStoreWorkerClient();
  const readAdmitted = worker.readAdmittedNanoHost.bind(worker);
  const read = vi.spyOn(worker, 'readAdmittedNanoHost').mockImplementation((dataRoot, query) => {
    if (dataRoot !== f.dataRoot) return readAdmitted(dataRoot, query);
    return readAdmitted(dataRoot, (sqlite) => {
      const prepare = sqlite.prepare.bind(sqlite);
      const fault = vi.spyOn(sqlite, 'prepare').mockImplementation((sql) => {
        if (sql.includes(`worker_storage_${table}`))
          throw new Error('Injected Worker storage ledger read failure.');
        return prepare(sql);
      });
      try {
        return query(sqlite);
      } finally {
        fault.mockRestore();
      }
    });
  });
  return () => read.mockRestore();
}

it('rechecks Worker storage absence at the W8 commit after sealing the deletion cut', async () => {
  const f = await nativeDeletionRouteFixture();
  const original = durableBytes.copyVerifiedFile;
  let restoreRead: (() => void) | undefined;
  const inspect = vi.spyOn(durableBytes, 'copyVerifiedFile');
  try {
    const archived = await archiveDeletionFixture(f);
    const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
    const sourceBytes = readFileSync(selected);
    inspect.mockImplementation(async (input) => {
      const result = await original(input);
      if (input.sourcePath === selected && !input.destinationPath && !restoreRead)
        restoreRead = unavailableDeletionStorageRead(f, 'bindings');
      return result;
    });
    const refused = await f.invoke(archived.revision);
    expect(restoreRead).toBeDefined();
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('administration.cleanup-read'),
    });
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
    expect(readFileSync(selected)).toEqual(sourceBytes);
    expect(
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(f.requestId)
    ).toEqual([]);
    inspect.mockRestore();
    restoreRead?.();
    restoreRead = undefined;
    const retry = await f.invoke(archived.revision);
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({
      deletion: { phase: 'cleaned', requestId: f.requestId },
    });
  } finally {
    inspect.mockRestore();
    restoreRead?.();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

// V1/SC-36: Attached covers the live writer; there is no separate Reserved shape.
// W8/V5/V6 (lifecycle-contract.json): detached idle Volumes proceed through W8 -> V5/V6;
// unproved, attached, corrupt, or unreadable storage states refuse W8 before destruction.
it.each([
  'attached',
  'unknown',
  'purge-pending',
  'purged-with-invalid-proof',
  'unsupported-schema',
  'invalid-targets',
  'orphan-contributor',
  'unreadable-bindings',
  'unreadable-contributors',
])('refuses deletion before destruction for unproved Worker storage: %s', async (shape) => {
  const f = await nativeDeletionRouteFixture();
  const before = await archiveDeletionFixture(f);
  const { db, binding } = deletionStorageFixture(f);
  let restoreRead: (() => void) | undefined;
  try {
    if (['attached', 'unknown', 'purge-pending'].includes(shape)) {
      db.sqlite
        .prepare(`UPDATE worker_storage_bindings SET state = ?,
        current_work_slot_ref = CASE WHEN ? = 'attached' THEN (
          SELECT work_slot_ref FROM worker_storage_contributors
          WHERE storage_ref = worker_storage_bindings.storage_ref
            AND attachment_generation = worker_storage_bindings.attachment_generation
            AND reservation_launch_id IS NOT NULL
        ) END, current_sandbox_binding_ref = ?`)
        .run(shape, shape, shape === 'attached' ? 'delete-fixture-sandbox' : null);
      expect(
        listWorkerStorageBindings(db, {
          workspaceId: f.workspace.id,
          authorizeContributor: () => false,
        })
      ).toEqual([]);
    } else {
      db.sqlite
        .prepare("UPDATE worker_storage_bindings SET state = 'purged', purged_at = ?")
        .run(binding.createdAt);
      if (shape === 'purged-with-invalid-proof')
        db.sqlite.exec("UPDATE worker_storage_bindings SET purged_at = 'invalid'");
      if (shape === 'unsupported-schema')
        db.sqlite.exec('UPDATE worker_storage_bindings SET schema_version = 999');
      if (shape === 'invalid-targets')
        db.sqlite.exec("UPDATE worker_storage_bindings SET targets_json = 'invalid'");
      if (shape === 'orphan-contributor') {
        // Model lost ledger rows without deleting the surviving retained lineage through FK cascade.
        db.sqlite.pragma('foreign_keys = OFF');
        db.sqlite.exec('DELETE FROM worker_storage_bindings');
      }
      if (shape === 'unreadable-bindings')
        restoreRead = unavailableDeletionStorageRead(f, 'bindings');
      if (shape === 'unreadable-contributors')
        restoreRead = unavailableDeletionStorageRead(f, 'contributors');
    }
    const response = await f.invoke(before.revision);
    expect(response.status, await response.clone().text()).toBe(409);
    const error = await response.json();
    expect(error).toMatchObject({ code: 'recovery_required' });
    expect(error.message).toContain('workspace.unarchive');
    expect(error.message).toContain('administration.cleanup-read');
    expect(error.message).toContain('worker-environment.purge');
    expect(error.message).toMatch(/purge.*only.*active.*contributor/i);
    expect(error.message).toMatch(/cleanup.*unavailable.*after-v0.1.0/i);
    expect(JSON.stringify(error)).not.toContain(binding.storageRef);
    expect(JSON.stringify(error)).not.toContain('private-thread');
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(before);
    expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(true);
    expect(
      getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
    ).toBe(true);
    expect(
      existsSync(
        join(f.dataRoot, workspaceDeletionStagingRelativePath(f.workspace.id, f.requestId))
      )
    ).toBe(false);
    expect(
      existsSync(
        join(f.dataRoot, 'server/exports/workspace-deletions', f.workspace.id, f.requestId)
      )
    ).toBe(false);
  } finally {
    restoreRead?.();
    db.sqlite.close();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

it.each(['retained', 'unreadable', 'already-removed-root'] as const)(
  'replays a terminal W8 receipt without authorizing unrelated cleanup: %s',
  async (shape) => {
    const f = await nativeDeletionRouteFixture();
    const remove = vi
      .spyOn(durableBytes, 'removeIdentifiedCanonicalEntry')
      .mockRejectedValueOnce(new Error('Stop before physical W8 reaping.'));
    let db: ReturnType<typeof deletionStorageFixture>['db'] | undefined;
    let restoreRead: (() => void) | undefined;
    try {
      const archived = await archiveDeletionFixture(f);
      const interrupted = await f.invoke(archived.revision);
      expect(interrupted.status, await interrupted.clone().text()).toBe(200);
      const { deletion } = await interrupted.json();
      expect(deletion).toMatchObject({ phase: 'deleted', requestId: f.requestId });
      expect(remove).toHaveBeenCalledTimes(1);
      remove.mockRestore();
      const receipt = deletionReceipts(f);
      const canonical = join(f.dataRoot, 'workspaces', f.workspace.id);
      const original = join(f.dataRoot, 'retired-tree');
      const originalBytes = stagedDeletionBytes(canonical);
      renameSync(canonical, original);
      if (shape !== 'already-removed-root') {
        mkdirSync(canonical);
        writeFileSync(join(canonical, 'unowned'), 'unowned replacement');
      }
      const storage = deletionStorageFixture(f);
      db = storage.db;
      const binding = getWorkerStorageBinding(db, { storageRef: storage.binding.storageRef })!;
      await shutdownControlStoreWorkerClient();
      await reopenAdmittedTestNanoHost(f.coreDb);
      if (shape === 'unreadable') restoreRead = unavailableDeletionStorageRead(f, 'bindings');
      for (let retry = 0; retry < 2; retry++) {
        const response = await f.invoke(archived.revision);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({
          deletion: {
            ...deletion,
            phase: shape === 'already-removed-root' ? 'cleaned' : 'deleted',
          },
        });
        expect(deletionReceipts(f)).toEqual(receipt);
        expect(stagedDeletionBytes(original)).toEqual(originalBytes);
        if (shape === 'already-removed-root') expect(existsSync(canonical)).toBe(false);
        else expect(readFileSync(join(canonical, 'unowned'), 'utf8')).toBe('unowned replacement');
      }
      restoreRead?.();
      restoreRead = undefined;
      const purge = deletionStoragePurgeFixture(f);
      expect((await purge.purge(binding.storageRef, binding.revision)).status).toBe(403);
      expect(purge.purgeStorage).not.toHaveBeenCalled();
      expect(getWorkerStorageBinding(db, { storageRef: binding.storageRef })).toEqual(binding);
      expect(deletionReceipts(f)).toEqual(receipt);
    } finally {
      remove.mockRestore();
      restoreRead?.();
      db?.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it.each([true, false])(
  'requires admitted empty Worker storage evidence before Workspace deletion (owner %s)',
  async (admitted) => {
    const f = await nativeDeletionRouteFixture();
    try {
      const archived = await archiveDeletionFixture(f);
      if (!admitted) await shutdownControlStoreWorkerClient();
      const response = await f.invoke(archived.revision);
      if (admitted) {
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
      } else {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'recovery_required',
          message: expect.stringMatching(/Worker storage absence cannot be proved/),
        });
        expect(f.store.getWorkspace(f.workspace.id).id).toBe(f.workspace.id);
        expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
      }
    } finally {
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it('admits deletion with proved purged Worker storage without disclosing hidden contributors', async () => {
  const f = await nativeDeletionRouteFixture();
  const { db, binding } = deletionStorageFixture(f);
  try {
    db.sqlite
      .prepare("UPDATE worker_storage_bindings SET state = 'purged', purged_at = ?")
      .run(binding.createdAt);
    const archived = await archiveDeletionFixture(f);
    const response = await f.invoke(archived.revision);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
  } finally {
    db.sqlite.close();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

it('replays a cleaned W8 receipt without rewriting it when Worker storage is later recorded', async () => {
  const f = await nativeDeletionRouteFixture();
  let db: ReturnType<typeof deletionStorageFixture>['db'] | undefined;
  try {
    const archived = await archiveDeletionFixture(f);
    const first = await f.invoke(archived.revision);
    expect(first.status, await first.clone().text()).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({ deletion: { phase: 'cleaned', requestId: f.requestId } });
    const receipts = () =>
      f.coreDb.sqlite
        .prepare('SELECT * FROM idempotency_requests WHERE request_id = ?')
        .all(f.requestId);
    const retained = receipts();
    expect(retained).toHaveLength(1);
    const terminal = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id);
    const storage = deletionStorageFixture(f);
    db = storage.db;
    const laterBinding = getWorkerStorageBinding(db, { storageRef: storage.binding.storageRef });
    expect(laterBinding).toMatchObject({ state: 'idle', attachmentGeneration: 1 });
    const replay = await f.invoke(archived.revision);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(receipts()).toEqual(retained);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(terminal);
    expect(getWorkerStorageBinding(db, { storageRef: storage.binding.storageRef })).toEqual(
      laterBinding
    );
  } finally {
    db?.sqlite.close();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

it.each(['before-capture', 'after-seal'] as const)(
  'refuses newly retained Worker storage before the W8 commit: %s',
  async (cut) => {
    const f = await nativeDeletionRouteFixture();
    const original = durableBytes.copyVerifiedFile;
    const copy = vi.spyOn(durableBytes, 'copyVerifiedFile');
    let storage: ReturnType<typeof deletionStorageFixture> | undefined;
    try {
      const archived = await archiveDeletionFixture(f);
      const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
      const source = stagedDeletionBytes(join(f.dataRoot, 'workspaces', f.workspace.id));
      if (cut === 'before-capture') {
        storage = deletionStorageFixture(f);
        // W8 admits clean detached idle Volumes for post-commit V5/V6 reaping; an attached Volume
        // present before capture is unproved and must refuse before sealing closure evidence.
        storage.db.sqlite
          .prepare(`UPDATE worker_storage_bindings SET state = 'attached',
            current_work_slot_ref = (
              SELECT work_slot_ref FROM worker_storage_contributors
              WHERE storage_ref = worker_storage_bindings.storage_ref
                AND attachment_generation = worker_storage_bindings.attachment_generation
                AND reservation_launch_id IS NOT NULL
            ), current_sandbox_binding_ref = 'delete-fixture-sandbox'`)
          .run();
      } else
        copy.mockImplementation(async (input) => {
          const result = await original(input);
          if (input.sourcePath === selected && !input.destinationPath && !storage)
            storage = deletionStorageFixture(f);
          return result;
        });
      const response = await f.invoke(archived.revision);
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'recovery_required',
        message: expect.stringContaining('administration.cleanup-read'),
      });
      expect(storage).toBeDefined();
      const { db, binding } = storage!;
      expect(getWorkerStorageBinding(db, { storageRef: binding.storageRef })).toMatchObject({
        state: cut === 'before-capture' ? 'attached' : 'idle',
        attachmentGeneration: 1,
      });
      expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
      expect(deletionReceipts(f)).toEqual([]);
      expect(stagedDeletionBytes(join(f.dataRoot, 'workspaces', f.workspace.id))).toEqual(source);
      for (const area of ['server/backups/workspaces', 'server/exports/workspace-closures']) {
        const evidence = join(f.dataRoot, area, f.workspace.id);
        if (cut === 'after-seal') expect(readdirSync(evidence)).toHaveLength(1);
        else expect(existsSync(evidence)).toBe(false);
      }
    } finally {
      copy.mockRestore();
      storage?.db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it.each([
  ['requested', false],
  ['fenced', false],
  ['fenced', true],
] as const)(
  'refuses direct deletion on an active %s legacy retry (cut=%s) without holding ordinary work',
  async (phase, cut) => {
    const f = await nativeDeletionRouteFixture();
    const { db } = deletionStorageFixture(f);
    try {
      const beforeLifecycle = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)!;
      expect(beforeLifecycle).toMatchObject({ state: 'active' });
      const request = createWorkspaceDeletionRequest(f.dataRoot, {
        confirmation: `permanently-delete-workspace:${f.workspace.id}:${beforeLifecycle.revision}`,
        createdAt: new Date().toISOString(),
        expectedRegistryRevision: beforeLifecycle.revision,
        originalOwnerUserId: f.actorId,
        initiatingUserId: f.actorId,
        requestId: f.requestId,
        workspaceId: f.workspace.id,
      });
      writeWorkspaceDeletionRequest(f.dataRoot, {
        ...request,
        phase,
        recoveryBackupManifestDigest: cut ? 'retained-cut-digest' : null,
      });
      const before = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
      const response = await f.invoke();
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'workspace_lifecycle_conflict',
        message: expect.stringContaining('workspace.archive'),
      });
      expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(before);
      expect(deletionReceipts(f)).toEqual([]);
      expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(beforeLifecycle);
      expect(
        getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
      ).toBe(false);
      const thread = await f.store.createThread(f.workspace.id, 'Ordinary work remains usable');
      expect(thread.owner).toEqual({ kind: 'workspace', workspaceId: f.workspace.id });
      const sibling = await f.store.createWorkspace('Unaffected sibling');
      const siblingThread = await f.store.createThread(sibling.id, 'Unaffected ordinary work');
      expect(siblingThread.owner).toEqual({ kind: 'workspace', workspaceId: sibling.id });
    } finally {
      db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it.each([false, true])(
  'keeps purge remediation within existing contributor authority: visible=%s',
  async (visible) => {
    const f = await nativeDeletionRouteFixture();
    const thread = visible
      ? await f.store.createThread(f.workspace.id, 'Authorized cleanup')
      : null;
    const { db, binding } = deletionStorageFixture(
      f,
      thread ? { responsibleUserId: f.actorId, threadId: thread.id } : undefined
    );
    const purge = deletionStoragePurgeFixture(f);
    try {
      const direct = await f.invoke();
      expect(direct.status).toBe(409);
      expect(await direct.json()).toMatchObject({
        code: 'workspace_lifecycle_conflict',
        message: expect.stringContaining('workspace.archive'),
      });
      expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toMatchObject({
        state: 'active',
      });
      const current = getWorkerStorageBinding(db, { storageRef: binding.storageRef })!;
      const result = await purge.purge(current.storageRef, current.revision);
      expect(result.status, await result.clone().text()).toBe(visible ? 200 : 404);
      if (visible) {
        expect(await result.json()).toMatchObject({ outcome: 'purged' });
        expect(purge.purgeStorage).toHaveBeenCalledTimes(1);
        expect(getWorkerStorageBinding(db, { storageRef: current.storageRef })).toMatchObject({
          state: 'purged',
          purgedAt: expect.any(String),
        });
        const archived = await archiveDeletionFixture(f);
        const retried = await f.invoke(archived.revision);
        expect(retried.status, await retried.clone().text()).toBe(200);
        expect(await retried.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
      } else {
        expect(purge.purgeStorage).not.toHaveBeenCalled();
        expect(getWorkerStorageBinding(db, { storageRef: current.storageRef })?.state).toBe('idle');
        expect((await f.invoke()).status).toBe(409);
      }
    } finally {
      db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it('commits and replays the exact W8 request after repairing a read fault over owner-proved absence', async () => {
  const f = await nativeDeletionRouteFixture();
  const thread = await f.store.createThread(f.workspace.id, 'Proved cleanup before deletion');
  const { db, binding } = deletionStorageFixture(f, {
    responsibleUserId: f.actorId,
    threadId: thread.id,
  });
  const purge = deletionStoragePurgeFixture(f);
  let restoreRead: (() => void) | undefined;
  try {
    const idle = getWorkerStorageBinding(db, { storageRef: binding.storageRef })!;
    const purged = await purge.purge(idle.storageRef, idle.revision);
    expect(purged.status, await purged.clone().text()).toBe(200);
    expect(await purged.json()).toMatchObject({ outcome: 'purged' });
    const proved = getWorkerStorageBinding(db, { storageRef: idle.storageRef })!;
    expect(proved.state).toBe('purged');
    const archived = await archiveDeletionFixture(f);
    const source = join(f.dataRoot, 'workspaces', f.workspace.id);
    const bytes = stagedDeletionBytes(source);
    await shutdownControlStoreWorkerClient();
    await reopenAdmittedTestNanoHost(f.coreDb);
    restoreRead = unavailableDeletionStorageRead(f, 'bindings');
    const refused = await f.invoke(archived.revision);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect((await refused.json()).message).toMatch(/repair.*ledger-read fault/i);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(archived);
    expect(deletionReceipts(f)).toEqual([]);
    expect(stagedDeletionBytes(source)).toEqual(bytes);
    expect(purge.purgeStorage).toHaveBeenCalledTimes(1);
    restoreRead();
    restoreRead = undefined;
    const resumed = await f.invoke(archived.revision);
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    const result = await resumed.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned', requestId: f.requestId } });
    expect(existsSync(source)).toBe(false);
    const receipt = deletionReceipts(f);
    expect(receipt).toHaveLength(1);
    const replay = await f.invoke(archived.revision);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(deletionReceipts(f)).toEqual(receipt);
    expect((await purge.purge(proved.storageRef, proved.revision)).status).toBe(403);
    expect(purge.purgeStorage).toHaveBeenCalledTimes(1);
    expect(getWorkerStorageBinding(db, { storageRef: proved.storageRef })).toEqual(proved);
  } finally {
    restoreRead?.();
    db.sqlite.close();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
});

it('replays an exact W8 deletion after cold restart without opening its retired Workspace writer', async () => {
  const f = await nativeDeletionRouteFixture();
  const reload = vi.spyOn(f.store, 'reloadRecoveredWorkspace');
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    const archived = await archiveDeletionFixture(f);
    const selected = workspaceDbPath(f.dataRoot, f.workspace.id);
    const deleted = await f.invoke(archived.revision);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const result = await deleted.json();
    expect(result).toMatchObject({ deletion: { phase: 'cleaned' } });
    const committed = readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id);
    await shutdownControlStoreWorkerClient();
    await reopenAdmittedTestNanoHost(f.coreDb);
    posts.mockClear();
    const refused = await f.app.request(
      ...operationRequest(
        'workspace.deleted-recover',
        { workspaceId: f.workspace.id },
        { body: JSON.stringify({ deletionRequestId: f.requestId, requestId: randomUUID() }) }
      )
    );
    // 09c3dc729 removed B-1: deleted-Workspace recovery refuses before its first effect.
    expect(refused.status).toBe(501);
    expect(await refused.json()).toMatchObject({
      code: 'convergence_removed',
      message: expect.stringContaining('removed mechanism B-1'),
    });
    const response = await f.invoke(archived.revision);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(readWorkspaceLifecycle(f.coreDb.sqlite, f.workspace.id)).toEqual(committed);
    expect(reload).not.toHaveBeenCalled();
    expect(
      posts.mock.calls.filter(
        ([message]) => message?.operation === 'open' && message.path === selected
      )
    ).toHaveLength(0);
  } finally {
    posts.mockRestore();
    reload.mockRestore();
    await shutdownControlStoreWorkerClient();
    f.coreDb.sqlite.close();
    rmSync(f.dataRoot, { recursive: true, force: true });
  }
}, 120_000);
