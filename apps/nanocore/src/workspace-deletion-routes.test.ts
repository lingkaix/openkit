import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import {
  createNanoHostHarnessRuntime,
  openNanoHostAgentSessionBinding,
} from './runtime/nanohost-harness.js';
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
  readWorkspaceSnapshotMetadata,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  withVerifiedWorkspaceBackupBundle,
} from './storage/workspace-backup-bundle.js';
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
import { submitTestNanoHostWorkerLease } from './test-support/nanohost-worker-lease.js';
import { recordTestNativeRuntimeTarget } from './test-support/native-environment.js';
import { operationRequest } from './test-support/operation-request.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import {
  admittedWorkerStoragePurgeDecisions,
  createWorkerEnvironmentOperations,
} from './worker-environments/worker-environment-operations.js';
import {
  existingWorkspaceDeletionClosureRoot,
  verifyWorkspaceDeletionClosure,
  WORKSPACE_DELETION_LEGAL_HOLD_OWNERS,
} from './workspace-deletion-evidence.js';
import * as deletionRequestOwner from './workspace-deletion-request.js';
import {
  createWorkspaceDeletionRequest,
  readWorkspaceDeletionRequest,
  workspaceDeletionStagingRelativePath,
  writeWorkspaceDeletionRequest,
} from './workspace-deletion-request.js';
import {
  ensureUserQuickChatWorkspace,
  recordWorkspaceOwnerMembership,
} from './workspace-membership.js';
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
        coreDb.sqlite
          .prepare('SELECT * FROM workspace_members WHERE workspace_id = ?')
          .all(workspaceId),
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

it.each([
  ['requested', false],
  ['fenced', false],
  ['requested', true],
] as const)('rechecks deletion authority in %s (personal=%s)', async (phase, personal) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deletion-current-credential-'));
  const coreDb = openCoreDb(dataRoot);
  let gateway: ReturnType<typeof createDefaultWorkerMcpGateway> | undefined;
  let responsePromise: Promise<Response> | undefined;
  let releaseClose = () => {};
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const userId = ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    if (personal) await ensureUserQuickChatWorkspace({ coreDb, store, userId });
    const workspace = personal
      ? store.getWorkspace(quickChatWorkspaceIdForUser(userId))
      : await store.createWorkspace('Current deletion credential');
    if (!personal) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
    }
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: phase === 'requested' ? 'workspace' : 'server-admin',
      workspaceIds: phase === 'requested' ? [workspace.id] : [],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    gateway = createDefaultWorkerMcpGateway(coreDb);
    const closeWorkspace = gateway.closeWorkspace.bind(gateway);
    const heldClose = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const close = vi.spyOn(gateway, 'closeWorkspace').mockImplementationOnce(async (id) => {
      await heldClose;
      await closeWorkspace(id);
    });
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      workerMcpGateway: gateway,
    });
    // Admission must be idle so the real public freeze reaches the awaited MCP boundary.
    const request = createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${workspace.id}:1`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: 1,
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      requestId: randomUUID(),
      workspaceId: workspace.id,
    });
    if (phase === 'fenced') {
      writeWorkspaceDeletionRequest(dataRoot, { ...request, phase });
    }
    const before = readWorkspaceDeletionRequest(dataRoot, workspace.id, request.requestId);
    responsePromise = Promise.resolve(
      app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            headers: { authorization: `Bearer ${token.secret}` },
            body: JSON.stringify({
              confirmation: request.confirmation,
              expectedRegistryRevision: request.expectedRegistryRevision,
              requestId: request.requestId,
            }),
          }
        )
      )
    );
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(workspace.id), {
      timeout: 10_000,
    });
    revokeOpenKitAccessTokenRecord(coreDb, token.tokenId);
    releaseClose();
    const response = await responsePromise;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'recovery_required' });
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, request.requestId)).toEqual(before);
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      true
    );
    expect(
      coreDb.sqlite
        .prepare(
          'SELECT owner_user_id, status, revision FROM workspace_registry WHERE workspace_id = ?'
        )
        .get(workspace.id)
    ).toEqual({
      owner_user_id: 'usr_00000000-0000-7000-8000-000000000001',
      status: 'active',
      revision: 1,
    });
    expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(true);
    expect(existsSync(join(dataRoot, 'server', 'exports', 'workspaces', workspace.id))).toBe(false);
  } finally {
    releaseClose();
    await responsePromise;
    await gateway?.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

it('resumes an exact fenced request after its registry transition without ordinary membership authority', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-deletion-fenced-restart-'));
  const coreDb = openCoreDb(dataRoot);
  const gateway = createDefaultWorkerMcpGateway(coreDb);
  try {
    applyMigrations(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const workspace = await store.createWorkspace('Fenced deletion restart');
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: workspace.id,
    });
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      scope: 'workspace',
      workspaceIds: [workspace.id],
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    const app = createApp({
      coreDb,
      dataRoot,
      mode: 'server',
      store,
      turnExecutor: new SimulatedTurnExecutor({ coreDb }),
      workerMcpGateway: gateway,
      releaseIdentity: {
        releaseTag: null,
        sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      },
    });
    const command = {
      confirmation: `permanently-delete-workspace:${workspace.id}:1`,
      expectedRegistryRevision: 1,
      requestId: randomUUID(),
    };
    const originalWrite = deletionRequestOwner.writeWorkspaceDeletionRequest;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    let interrupted = false;
    try {
      phaseWrite.mockImplementation((root, record) => {
        if (record.workspaceId === workspace.id && record.phase === 'exported') {
          interrupted = true;
          throw new Error('Injected failure after the real cut and Core transition.');
        }
        return originalWrite(root, record);
      });
      const interruptedResponse = await app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: workspace.id },
          {
            headers: { authorization: `Bearer ${token.secret}` },
            body: JSON.stringify(command),
          }
        )
      );
      expect(interruptedResponse.status).toBe(409);
      expect(await interruptedResponse.json()).toMatchObject({ code: 'recovery_required' });
    } finally {
      phaseWrite.mockRestore();
    }
    expect(interrupted).toBe(true);
    const request = readWorkspaceDeletionRequest(dataRoot, workspace.id, command.requestId);
    expect(request.phase).toBe('fenced');
    const backup = await readWorkspaceSnapshotMetadata({
      ...WORKSPACE_BACKUP_POLICY,
      dataRoot,
      workspaceId: workspace.id,
      backupId: request.recoveryBackupId!,
    });
    expect(request.recoveryBackupManifestDigest).toBe(backup.manifestDigest);
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual({ status: 'deleting', revision: 2 });
    expect(
      resolveWorkspaceMembershipRelation(
        coreDb,
        workspace.id,
        'usr_00000000-0000-7000-8000-000000000001'
      )
    ).toBeNull();
    // The pre-transition cut digest remains binding after Core CAS and before phase publication.
    const backupRoot = join(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspace.id,
      request.recoveryBackupId!
    );
    const backupBytes = () =>
      ['manifest.json', 'seal.json'].map((name) => [name, readFileSync(join(backupRoot, name))]);
    const beforeBackupBytes = backupBytes();
    const terminalFacts = () => [
      coreDb.sqlite
        .prepare('SELECT * FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id),
      coreDb.sqlite
        .prepare(
          'SELECT COUNT(*) AS count FROM audit_events WHERE workspace_id = ? AND request_id = ?'
        )
        .get(workspace.id, request.requestId),
      coreDb.sqlite
        .prepare('SELECT COUNT(*) AS count FROM idempotency_requests WHERE request_id = ?')
        .get(request.requestId),
    ];
    const beforeTerminalFacts = terminalFacts();
    const wrongDigest = `sha256:${'0'.repeat(64)}`;
    expect(request.recoveryBackupManifestDigest).not.toBe(wrongDigest);
    const substituted = { ...request, recoveryBackupManifestDigest: wrongDigest };
    writeWorkspaceDeletionRequest(dataRoot, substituted);
    const retainedPath = join(
      dataRoot,
      'server',
      'exports',
      'workspace-deletions',
      workspace.id,
      request.requestId,
      'request.json'
    );
    const substitutedBytes = readFileSync(retainedPath);
    const refused = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          headers: { authorization: `Bearer ${token.secret}` },
          body: JSON.stringify(command),
        }
      )
    );
    expect(refused.status).toBe(409);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, request.requestId)).toEqual(
      substituted
    );
    expect(readFileSync(retainedPath)).toEqual(substitutedBytes);
    expect(terminalFacts()).toEqual(beforeTerminalFacts);
    expect(backupBytes()).toEqual(beforeBackupBytes);
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      true
    );
    writeWorkspaceDeletionRequest(dataRoot, request);
    const response = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          headers: { authorization: `Bearer ${token.secret}` },
          body: JSON.stringify({
            confirmation: request.confirmation,
            expectedRegistryRevision: request.expectedRegistryRevision,
            requestId: request.requestId,
          }),
        }
      )
    );
    expect(response.status).toBe(200);
    expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, request.requestId)).toMatchObject({
      initiatingUserId: 'usr_00000000-0000-7000-8000-000000000001',
      originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      phase: 'cleaned',
    });
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspace.id)).toBe(
      true
    );
    expect(existsSync(join(dataRoot, 'workspaces', workspace.id))).toBe(false);
  } finally {
    await closeRetrievalServices();
    await gateway.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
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
                agent_session_id, backend_type, source_kind, summary,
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

it('refuses direct Active deletion without disturbing a busy AgentSession', async () => {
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
    const sessionId = testEntityId('as', 'session_workspace_deletion_blocker');
    await store.createAgentSession({
      agentId: 'agent_codex_host',
      createdAt: timestamp,
      id: sessionId,
      message: null,
      status: 'busy',
      threadId: thread.id,
      updatedAt: timestamp,
      workspaceId: workspace.id,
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

    expect(store.getAgentSession(sessionId).status).toBe('busy');
  } finally {
    await workerMcpGateway.close();
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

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
             attempt_id, workspace_id, thread_id, turn_id, agent_session_id,
             package_snapshot_id, backend_kind, deployment_id, backend_session_id,
             runtime_target_id, origin_physical_epoch, backend_lineage_json, sandbox_binding_ref,
             staging_directory_ref, workspace_handoff_state, state,
             physical_cleaned_at, created_at, updated_at
           ) VALUES (
             'attempt_00000000-0000-7000-8000-000000000971', ?, 'th_00000000-0000-7000-8000-000000000971',
             'tu_00000000-0000-7578-82f0-b9b0663a3388', 'as_00000000-0000-7000-8000-000000000971',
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
      await store.createAgentSession({
        id: environmentPackage.scope.agentSessionId,
        agentId: environmentPackage.agent.agentId,
        workspaceId: workspace.id,
        threadId: thread.id,
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        status: 'idle',
        message: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const target = await recordTestNativeRuntimeTarget(coreDb);
      await createNanoHostHarnessRuntime(nanoHostStorage.value.owner, {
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
        sandboxRuntimeId: 'sandbox-runtime-deletion-idle',
        runtimeTargetId: target.targetId,
        timestamp,
      });
      const binding = {
        agentSessionCompatibilityKey: 'd'.repeat(64),
        agentSessionId: environmentPackage.scope.agentSessionId,
        agentSessionRuntimeBindingId: 'binding-deletion-idle',
        effectiveSetupGeneration: 1,
        harnessInstanceId: 'harness-deletion-idle',
        threadId: thread.id,
        workspaceId: workspace.id,
      };
      await openNanoHostAgentSessionBinding(nanoHostStorage.value.owner, { ...binding, timestamp });
      const { harnessInstanceId, ...sessionOpen } = binding;
      mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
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
          owner
        );
        const command = dispatchNanoHostHarnessOperation(
          coreDb,
          { sandboxIntegrationBindingRef: 'integration-binding-deletion-idle' },
          { owner }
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
          owner
        );
      });
      const path = join(
        dataRoot,
        'workspaces',
        workspace.id,
        'runtime',
        'agent-sessions',
        environmentPackage.scope.agentSessionId,
        'aep-snapshots',
        `${environmentPackage.snapshotId}.json`
      );
      retainedPackage = { path, bytes: readFileSync(path) };
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(
              'SELECT lifecycle_state, native_handle_state FROM agent_session_runtime_bindings'
            )
            .get()
        )
      ).toEqual({ lifecycle_state: 'open', native_handle_state: 'ready' });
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

    const response = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspace.id}:1`,
            expectedRegistryRevision: 1,
            requestId,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status, await response.clone().text()).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({
      code: 'workspace_blocked',
      details: {
        workspaceId: workspace.id,
        operation: 'delete',
        retryable: false,
        blockers: expect.any(Array),
      },
    });
    expect(refusal.details.blockers.length).toBeGreaterThan(0);
    expect(JSON.stringify(refusal)).not.toContain(dataRoot);
    if (retainedPackage) expect(readFileSync(retainedPackage.path)).toEqual(retainedPackage.bytes);
    expect(
      existsSync(
        join(dataRoot, 'server', 'exports', 'workspace-deletions', workspace.id, requestId)
      )
    ).toBe(false);
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual({ revision: 1, status: 'active' });
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
    rmSync(dataRoot, { force: true, recursive: true });
  }
});

function insertDeletionQuiescenceLease(
  coreDb: ReturnType<typeof openCoreDb>,
  input: {
    agentSessionId?: string;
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
  const agentSessionId = input.agentSessionId ?? testEntityId('as', `session_${input.suffix}`);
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
      agentSessionId,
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

it('lets deletion proceed for five closed failed attempts with exact fences and matching cleaned backend proof', async () => {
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

    const response = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspace.id}:1`,
            expectedRegistryRevision: 1,
            requestId,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      deletion: { phase: 'cleaned', status: 'deleted', workspaceId: workspace.id },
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

    const response = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspace.id}:1`,
            expectedRegistryRevision: 1,
            requestId,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status, await response.clone().text()).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({
      code: 'workspace_blocked',
      details: {
        workspaceId: workspace.id,
        operation: 'delete',
        retryable: false,
        blockers: expect.any(Array),
      },
    });
    expect(refusal.details.blockers.length).toBeGreaterThan(0);
    expect(JSON.stringify(refusal)).not.toContain(dataRoot);
    expect(
      existsSync(
        join(dataRoot, 'server', 'exports', 'workspace-deletions', workspace.id, requestId)
      )
    ).toBe(false);
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual({ revision: 1, status: 'active' });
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

    const response = await app.request(
      ...operationRequest(
        'workspace.delete',
        { workspaceId: workspace.id },
        {
          body: JSON.stringify({
            confirmation: `permanently-delete-workspace:${workspace.id}:1`,
            expectedRegistryRevision: 1,
            requestId: fixture.requestId,
          }),
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }
      )
    );

    expect(response.status, await response.clone().text()).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({
      code: 'workspace_blocked',
      details: {
        workspaceId: workspace.id,
        operation: 'delete',
        retryable: false,
        blockers: expect.any(Array),
      },
    });
    expect(refusal.details.blockers.length).toBeGreaterThan(0);
    expect(JSON.stringify(refusal)).not.toContain(dataRoot);
    expect(
      existsSync(
        join(dataRoot, 'server', 'exports', 'workspace-deletions', workspace.id, fixture.requestId)
      )
    ).toBe(false);
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(workspace.id)
    ).toEqual({ revision: 1, status: 'active' });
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
    const requestId = '00000000-0000-4000-8000-000000000016';
    createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${workspace.id}:1`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: 1,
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
    const now = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, created_at, updated_at, kind, status, disabled_at
        ) VALUES ('usr_00000000-0000-768a-8658-44c33d82c1f5', 'Admin', 'admin@example.com', false, ?, ?, 'human', 'active', NULL)`
      )
      .run(now, now);
    const admin = createOpenKitAccessTokenRecord(coreDb, {
      expiresAt: '2999-01-01T00:00:00.000Z',
      ownerUserId: 'usr_00000000-0000-768a-8658-44c33d82c1f5',
      scope: 'server-admin',
      workspaceIds: [],
    });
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
    const originalWrite = deletionRequestOwner.writeWorkspaceDeletionRequest;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    let interrupted = false;
    try {
      phaseWrite.mockImplementation((root, record) => {
        const retained = originalWrite(root, record);
        if (retained.workspaceId === deletingWorkspace.id && retained.phase === 'exported') {
          interrupted = true;
          throw new Error('Injected failure after the genuine post-transition phase.');
        }
        return retained;
      });
      const stopped = await app.request(
        ...operationRequest(
          'workspace.delete',
          { workspaceId: deletingWorkspace.id },
          {
            headers: { authorization: `Bearer ${admin.secret}` },
            body: JSON.stringify({
              confirmation: `permanently-delete-workspace:${deletingWorkspace.id}:1`,
              expectedRegistryRevision: 1,
              requestId: deletingRequestId,
            }),
          }
        )
      );
      expect(stopped.status).toBe(409);
      expect(await stopped.json()).toMatchObject({ code: 'recovery_required' });
    } finally {
      phaseWrite.mockRestore();
    }
    expect(interrupted).toBe(true);
    const deletingRequest = readWorkspaceDeletionRequest(
      dataRoot,
      deletingWorkspace.id,
      deletingRequestId
    );
    expect(deletingRequest.phase).toBe('exported');
    const backup = await readWorkspaceSnapshotMetadata({
      ...WORKSPACE_BACKUP_POLICY,
      dataRoot,
      workspaceId: deletingWorkspace.id,
      backupId: deletingRequest.recoveryBackupId!,
    });
    expect(deletingRequest.recoveryBackupManifestDigest).toBe(backup.manifestDigest);
    expect(
      coreDb.sqlite
        .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
        .get(deletingWorkspace.id)
    ).toEqual({ status: 'deleting', revision: 2 });
    const releaseMutation = getControlStoreWorkerClient().enterWorkspaceMutation(
      dataRoot,
      workspace.id
    );
    if (!releaseMutation) {
      throw new Error('Expected the active Workspace mutation to be admitted.');
    }
    createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${workspace.id}:1`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: 1,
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
    expect(readWorkspaceDeletionRequest(dataRoot, deletingWorkspace.id, deletingRequestId)).toEqual(
      deletingRequest
    );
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
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const deletingWorkspace = await store.createWorkspace('Deleting registry fixture');
    const deletedWorkspace = await store.createWorkspace('Deleted registry fixture');
    for (const workspace of [deletingWorkspace, deletedWorkspace]) {
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      coreDb.sqlite.transaction(() =>
        beginWorkspaceDeletion({
          coreDb,
          expectedRegistryRevision: 1,
          originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
          workspaceId: workspace.id,
        })
      )();
    }
    coreDb.sqlite.transaction(() =>
      completeWorkspaceDeletion({
        coreDb,
        expectedRegistryRevision: 2,
        originalOwnerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: deletedWorkspace.id,
      })
    )();
    const requestId = '00000000-0000-4000-8000-000000000030';
    const request = createWorkspaceDeletionRequest(dataRoot, {
      confirmation: `permanently-delete-workspace:${deletedWorkspace.id}:1`,
      createdAt: new Date().toISOString(),
      expectedRegistryRevision: 1,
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

it.each(['export', 'closure', 'staged-contradiction'] as const)(
  'handles the %s crash boundary without duplicating or committing contradictory state',
  async (crashPoint) => {
    const dataRoot = mkdtempSync(
      join(tmpdir(), `openkit-workspace-deletion-${crashPoint}-resume-`)
    );
    const backupParent = mkdtempSync(join(tmpdir(), 'openkit-deletion-before-cut-'));
    const coreDb = openCoreDb(dataRoot);
    const originalWrite = deletionRequestOwner.writeWorkspaceDeletionRequest;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    try {
      applyMigrations(coreDb);
      await openAdmittedTestNanoHost(coreDb);
      ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace(`${crashPoint} crash fixture`);
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      const canonicalRoot = join(dataRoot, 'workspaces', workspace.id);
      const originalRoot = join(backupParent, 'workspace');
      cpSync(canonicalRoot, originalRoot, { recursive: true });
      const app = createApp({
        coreDb,
        dataRoot,
        mode: 'local',
        store,
        turnExecutor: new SimulatedTurnExecutor({ coreDb }),
        releaseIdentity: {
          releaseTag: null,
          sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        },
      });
      const requestId = {
        export: '00000000-0000-4000-8000-000000000021',
        closure: '00000000-0000-4000-8000-000000000022',
        'staged-contradiction': '00000000-0000-4000-8000-000000000026',
      }[crashPoint];
      const input = {
        confirmation: `permanently-delete-workspace:${workspace.id}:1`,
        expectedRegistryRevision: 1,
        requestId,
      };
      const remove = () =>
        app.request(
          ...operationRequest(
            'workspace.delete',
            { workspaceId: workspace.id },
            { body: JSON.stringify(input) }
          )
        );
      const stopPhase = {
        export: 'exported',
        closure: 'closure-sealed',
        'staged-contradiction': 'staged',
      }[crashPoint];
      let injected = false;
      // The real public delete produces and retains the cut before this one-shot return fault.
      phaseWrite.mockImplementation((root, record) => {
        const retained = originalWrite(root, record);
        if (!injected && retained.phase === stopPhase) {
          injected = true;
          throw new Error('Injected failure after retaining the genuine deletion phase.');
        }
        return retained;
      });
      await remove();
      phaseWrite.mockRestore();
      expect(injected).toBe(true);
      const request = readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId);
      expect(request.phase).toBe(stopPhase);
      expect(request.recoveryBackupId).toEqual(expect.any(String));
      const backup = await readWorkspaceSnapshotMetadata({
        ...WORKSPACE_BACKUP_POLICY,
        dataRoot,
        workspaceId: workspace.id,
        backupId: request.recoveryBackupId!,
      });
      expect(backup.manifestDigest).toBe(request.recoveryBackupManifestDigest);
      const wrongBackupId = allocateEntityId('wsbak');
      writeWorkspaceDeletionRequest(dataRoot, { ...request, recoveryBackupId: wrongBackupId });
      const wrongBinding = await remove();
      expect(wrongBinding.status).toBe(409);
      expect(
        existsSync(join(dataRoot, 'server', 'backups', 'workspaces', workspace.id, wrongBackupId))
      ).toBe(false);
      expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual({
        ...request,
        recoveryBackupId: wrongBackupId,
      });
      writeWorkspaceDeletionRequest(dataRoot, request);
      if (crashPoint === 'staged-contradiction')
        cpSync(originalRoot, canonicalRoot, { recursive: true });
      const response = await remove();
      if (crashPoint === 'staged-contradiction') {
        expect(response.status).toBe(409);
        expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toEqual(request);
        expect(existsSync(canonicalRoot)).toBe(true);
        expect(existsSync(join(dataRoot, request.stagingRelativePath!))).toBe(true);
        expect(
          coreDb.sqlite
            .prepare('SELECT status, revision FROM workspace_registry WHERE workspace_id = ?')
            .get(workspace.id)
        ).toEqual({ revision: 2, status: 'deleting' });
        return;
      }
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
      expect(readWorkspaceDeletionRequest(dataRoot, workspace.id, requestId)).toMatchObject({
        closureId: `wsclose_delete_${requestId}`,
        recoveryBackupId: request.recoveryBackupId,
        recoveryBackupManifestDigest: backup.manifestDigest,
      });
      expect(
        (
          await readWorkspaceSnapshotMetadata({
            ...WORKSPACE_BACKUP_POLICY,
            dataRoot,
            workspaceId: workspace.id,
            backupId: request.recoveryBackupId!,
          })
        ).manifestDigest
      ).toBe(backup.manifestDigest);
    } finally {
      phaseWrite.mockRestore();
      coreDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      rmSync(dataRoot, { force: true, recursive: true });
      rmSync(backupParent, { force: true, recursive: true });
    }
  }
);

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
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'recovery_required',
        message: expect.stringContaining('retained backup and deletion closure'),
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
    expect(unboundRecovery.status).toBe(409);
    expect(await unboundRecovery.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('retained backup and deletion closure'),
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
          buildId: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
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
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id,
          joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, 'usr_00000000-0000-7d56-82f8-ec994b63859b', 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(workspace.id, nowIso, nowIso, nowIso);
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_invitations (
          invitation_id, workspace_id, invitee_user_id, inviter_user_id,
          status, expires_at, accepted_at, declined_at, revoked_at, revision, created_at, updated_at
        ) VALUES (
          'inv_00000000-0000-74df-bb9f-c7268d65b989', ?, 'usr_00000000-0000-7a9e-8345-2bce44a3dce0', 'usr_00000000-0000-7000-8000-000000000001',
          'pending', '2099-01-01T00:00:00.000Z', NULL, NULL, NULL, 1, ?, ?
        )`
      )
      .run(workspace.id, nowIso, nowIso);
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
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT status
           FROM workspace_members WHERE workspace_id = ? AND user_id = 'usr_00000000-0000-7000-8000-000000000001'`
        )
        .get(workspace.id)
    ).toEqual({ status: 'active' });
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT status, removed_at
           FROM workspace_members WHERE workspace_id = ? AND user_id = 'usr_00000000-0000-7d56-82f8-ec994b63859b'`
        )
        .get(workspace.id)
    ).toEqual({ removed_at: expect.any(String), status: 'removed' });
    expect(
      coreDb.sqlite
        .prepare(
          `SELECT status, revoked_at
           FROM workspace_invitations WHERE invitation_id = 'inv_00000000-0000-74df-bb9f-c7268d65b989'`
        )
        .get()
    ).toEqual({ revoked_at: expect.any(String), status: 'revoked' });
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
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('retained backup and deletion closure'),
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
      members: f.coreDb.sqlite
        .prepare('SELECT * FROM workspace_members ORDER BY workspace_id,user_id')
        .all(),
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
    expect(recovery.status).toBe(409);
    expect(await recovery.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('retained backup and deletion closure'),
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
    predecessor_fenced, ready, fresh_empty, physical_epoch, observed_at, slot_count
  ) VALUES ('delete-target', 'delete-identity', 'delete-deployment', 1, 1, 1, 1, ?, ?, 1)`)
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
  const reserved = reserveWorkerStorageAttachment(db, {
    storageRef: binding.storageRef,
    expectedRevision: binding.revision,
    runtimeTargetId: binding.runtimeTargetId,
    workspaceId: f.workspace.id,
    agentSessionId: 'former-session',
    responsibleUserId: contributor.responsibleUserId,
    threadId: contributor.threadId,
    purpose: 'work',
    layout: binding.layout,
    authorizeContributor: () => true,
  });
  // No Host materialization took place; release the exact unmaterialized reservation.
  releaseWorkerStorageAttachment(db, {
    storageRef: reserved.storageRef,
    expectedRevision: reserved.revision,
    attachmentGeneration: reserved.attachmentGeneration,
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

it.each([
  'idle',
  'reserved',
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
    if (['idle', 'reserved', 'attached', 'unknown', 'purge-pending'].includes(shape)) {
      db.sqlite
        .prepare(`UPDATE worker_storage_bindings SET state = ?,
        current_agent_session_id = ?, current_thread_id = ?, current_work_slot_ref = ?`)
        .run(
          shape,
          ...(['reserved', 'attached'].includes(shape)
            ? ['writer', 'private-thread', 'private-slot']
            : [null, null, null])
        );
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

it.each(['retained', 'unreadable', 'already-removed-staging'])(
  'keeps deleted retry for inspection without cleanup proof: %s',
  async (shape) => {
    const f = await nativeDeletionRouteFixture();
    const write = deletionRequestOwner.writeWorkspaceDeletionRequest;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    let db: ReturnType<typeof deletionStorageFixture>['db'] | undefined;
    let restoreRead: (() => void) | undefined;
    try {
      phaseWrite.mockImplementation((root, record) => {
        const result = write(root, record);
        if (result.phase === 'deleted')
          throw new Error('Stop after genuine tombstone publication.');
        return result;
      });
      const interrupted = await f.invoke();
      expect(interrupted.status).toBe(409);
      phaseWrite.mockRestore();
      const retained = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
      expect(retained.phase).toBe('deleted');
      const stagingRoot = join(f.dataRoot, retained.stagingRelativePath!);
      expect(existsSync(stagingRoot)).toBe(true);
      ({ db } = deletionStorageFixture(f));
      if (shape === 'already-removed-staging') rmSync(stagingRoot, { recursive: true });
      await shutdownControlStoreWorkerClient();
      await reopenAdmittedTestNanoHost(f.coreDb);
      if (shape === 'unreadable') restoreRead = unavailableDeletionStorageRead(f, 'bindings');
      // Rebuild serving composition from retained files after the native owner shuts down.
      const restarted = createApp({
        coreDb: f.coreDb,
        dataRoot: f.dataRoot,
        store: new FsStore({ dataRoot: f.dataRoot }),
        mode: 'local',
      });
      for (let retry = 0; retry < 2; retry++) {
        const response = await restarted.request(
          ...operationRequest(
            'workspace.delete',
            { workspaceId: f.workspace.id },
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                requestId: f.requestId,
                confirmation: retained.confirmation,
                expectedRegistryRevision: retained.expectedRegistryRevision,
              }),
            }
          )
        );
        expect(response.status, await response.clone().text()).toBe(409);
        expect(await response.json()).toMatchObject({
          code: 'recovery_required',
          message: expect.stringMatching(/purge.*cannot.*deleting or deleted/i),
        });
        expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(
          retained
        );
        expect(existsSync(stagingRoot)).toBe(shape !== 'already-removed-staging');
      }
      // Retained-target cleanup is not available after deletion; do not manufacture purge proof.
      restoreRead?.();
      restoreRead = undefined;
      const binding = db.sqlite
        .prepare('SELECT storage_ref, revision FROM worker_storage_bindings')
        .get() as { storage_ref: string; revision: number };
      const purge = deletionStoragePurgeFixture(f);
      const refusedPurge = await purge.purge(binding.storage_ref, binding.revision);
      expect(refusedPurge.status).toBe(403);
      expect(purge.purgeStorage).not.toHaveBeenCalled();
      expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(
        retained
      );
    } finally {
      phaseWrite.mockRestore();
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

it.each(['fenced', 'closure-sealed', 'staged', 'deleted'] as const)(
  'refuses unproved Worker storage before destruction after phase publication: %s',
  async (phase) => {
    const f = await nativeDeletionRouteFixture();
    const write = deletionRequestOwner.writeWorkspaceDeletionRequest;
    const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
    let db: ReturnType<typeof deletionStorageFixture>['db'] | undefined;
    try {
      phaseWrite.mockImplementation((root, record) => {
        const result = write(root, record);
        // Publish genuine earlier phases; then model late discovery of retained storage.
        if (result.phase === phase && !db) ({ db } = deletionStorageFixture(f));
        return result;
      });
      const response = await f.invoke();
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'recovery_required' });
      expect(db).toBeDefined();
      const retained = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
      expect(retained.phase).toBe(phase === 'fenced' ? 'blocked' : phase);
      expect(retained.cleanedAt).toBeNull();
      if (phase === 'fenced') {
        expect(
          getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, f.workspace.id)
        ).toBe(false);
        const thread = await f.store.createThread(f.workspace.id, 'Usable after refused deletion');
        expect(thread.owner).toEqual({ kind: 'workspace', workspaceId: f.workspace.id });
      }
      const staged = ['staged', 'deleted'].includes(phase);
      expect(existsSync(join(f.dataRoot, 'workspaces', f.workspace.id))).toBe(!staged);
      expect(
        existsSync(
          join(f.dataRoot, workspaceDeletionStagingRelativePath(f.workspace.id, f.requestId))
        )
      ).toBe(staged);
      expect(
        f.coreDb.sqlite
          .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
          .get(f.workspace.id)
      ).toEqual({
        status: phase === 'fenced' ? 'active' : phase === 'deleted' ? 'deleted' : 'deleting',
      });
    } finally {
      phaseWrite.mockRestore();
      db?.sqlite.close();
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
  'refuses unproved Worker storage on an active %s retry (cut=%s) without holding ordinary work',
  async (phase, cut) => {
    const f = await nativeDeletionRouteFixture();
    const { db } = deletionStorageFixture(f);
    try {
      const request = createWorkspaceDeletionRequest(f.dataRoot, {
        confirmation: `permanently-delete-workspace:${f.workspace.id}:1`,
        createdAt: new Date().toISOString(),
        expectedRegistryRevision: 1,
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
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(f.dataRoot, f.workspace.id, {
        deletionRequestId: f.requestId,
        revision: 1,
      });
      const response = await f.invoke();
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'recovery_required',
        message: expect.stringMatching(/inspect.*cleanup.*new deletion request/i),
      });
      expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId).phase).toBe(
        'blocked'
      );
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
      const chained = () =>
        f.app.request(
          ...operationRequest('workspace.archive', {
            workspaceId: f.workspace.id,
            deleteAfter: true,
          })
        );
      const refused = await chained();
      expect(refused.status).toBe(409);
      expect((await refused.json()).message).toMatch(/purge.*only.*active.*contributor/i);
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
        expect(await chained()).toMatchObject({ status: 409 });
      }
    } finally {
      db.sqlite.close();
      await shutdownControlStoreWorkerClient();
      f.coreDb.sqlite.close();
      rmSync(f.dataRoot, { recursive: true, force: true });
    }
  }
);

it('resumes exact deleted request after repairing a read fault over owner-proved absence', async () => {
  const f = await nativeDeletionRouteFixture();
  const thread = await f.store.createThread(f.workspace.id, 'Proved cleanup before deletion');
  const { db, binding } = deletionStorageFixture(f, {
    responsibleUserId: f.actorId,
    threadId: thread.id,
  });
  const purge = deletionStoragePurgeFixture(f);
  const write = deletionRequestOwner.writeWorkspaceDeletionRequest;
  const phaseWrite = vi.spyOn(deletionRequestOwner, 'writeWorkspaceDeletionRequest');
  let restoreRead: (() => void) | undefined;
  try {
    const idle = getWorkerStorageBinding(db, { storageRef: binding.storageRef })!;
    const purged = await purge.purge(idle.storageRef, idle.revision);
    expect(purged.status, await purged.clone().text()).toBe(200);
    expect(await purged.json()).toMatchObject({ outcome: 'purged' });
    const proved = getWorkerStorageBinding(db, { storageRef: idle.storageRef })!;
    expect(proved.state).toBe('purged');
    phaseWrite.mockImplementation((root, record) => {
      const result = write(root, record);
      if (result.phase === 'deleted') throw new Error('Stop after genuine tombstone publication.');
      return result;
    });
    expect((await f.invoke()).status).toBe(409);
    phaseWrite.mockRestore();
    const retained = readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId);
    expect(retained.phase).toBe('deleted');
    const stagingRoot = join(f.dataRoot, retained.stagingRelativePath!);
    await shutdownControlStoreWorkerClient();
    await reopenAdmittedTestNanoHost(f.coreDb);
    restoreRead = unavailableDeletionStorageRead(f, 'bindings');
    const restarted = createApp({
      coreDb: f.coreDb,
      dataRoot: f.dataRoot,
      store: new FsStore({ dataRoot: f.dataRoot }),
      mode: 'local',
    });
    const retry = () =>
      restarted.request(
        ...operationRequest(
          'workspace.delete',
          {
            workspaceId: f.workspace.id,
          },
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              requestId: f.requestId,
              confirmation: retained.confirmation,
              expectedRegistryRevision: retained.expectedRegistryRevision,
            }),
          }
        )
      );
    const refused = await retry();
    expect(refused.status).toBe(409);
    expect((await refused.json()).message).toMatch(/repair.*ledger-read fault/i);
    expect(readWorkspaceDeletionRequest(f.dataRoot, f.workspace.id, f.requestId)).toEqual(retained);
    expect(existsSync(stagingRoot)).toBe(true);
    expect((await purge.purge(proved.storageRef, proved.revision)).status).toBe(403);
    expect(purge.purgeStorage).toHaveBeenCalledTimes(1);
    // Restore only the read fault: the purge owner already published the deciding proof above.
    restoreRead();
    restoreRead = undefined;
    const resumed = await retry();
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    expect(await resumed.json()).toMatchObject({ deletion: { phase: 'cleaned' } });
    expect(existsSync(stagingRoot)).toBe(false);
  } finally {
    phaseWrite.mockRestore();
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
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'recovery_required',
      message: expect.stringContaining('retained backup and deletion closure'),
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
